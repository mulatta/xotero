import json
import sys
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from group_navigation import sign_in_group_user
from guest_sql import sql
from origin_links import UI_ORIGIN, is_successful_api_write, launch_browser, web_get
from playwright.sync_api import Browser, Page, Response, expect, sync_playwright

KEY = "TRSHBK22"
TITLE = "Book for Trash and Restore"


def observe_other_group_version(page: Page, api_origin: str, version: int) -> None:
    group_item = api_origin + "/xotero/web/api/groups/909/items/GRPBQQK2"
    group_version = str(version + 100)
    page.route(
        group_item,
        lambda route: route.fulfill(
            status=204,
            headers={
                "Access-Control-Allow-Origin": UI_ORIGIN,
                "Access-Control-Allow-Credentials": "true",
                "Access-Control-Expose-Headers": "Last-Modified-Version",
                "Last-Modified-Version": group_version,
            },
        ),
    )
    version_after_group_edit = page.evaluate(
        """async url => {
            const response = await fetch(url, {method: "PATCH"});
            return [response.status, response.headers.get("Last-Modified-Version")];
        }""",
        group_item,
    )
    assert version_after_group_edit == [204, group_version], version_after_group_edit
    page.unroute(group_item)


def check_group_trash(browser: Browser, api_origin: str) -> None:
    version = int(
        sql(f"""
        insert into object (library_id, kind, key, version, data)
        select library_id, 'item', '{KEY}', l.version, jsonb_build_object(
            'key', '{KEY}', 'version', l.version, 'itemType', 'book',
            'title', '{TITLE}', 'deleted', 0)
        from groups g join library l on l.id = g.library_id
        where g.id = 910 returning version;
    """)
    )
    page = sign_in_group_user(browser, api_origin, "owner", 202)
    items = api_origin + "/xotero/web/api/groups/910/items"
    tree = page.get_by_role("navigation", name="collection tree")
    group = tree.locator('[role="treeitem"][data-key="g910"]')
    book = page.locator(f'[role="row"][data-key="{KEY}"]')
    for deleted in (1, 0, 1):
        if deleted:
            group.click()
            action = "Move To Trash"
        else:
            action = "Restore to Library"
        book.get_by_text(TITLE, exact=True).click()
        with page.expect_response(
            lambda r: r.request.method == "POST" and r.url.partition("?")[0] == items
        ) as saved:
            page.get_by_title(action, exact=True).click()
        response = saved.value
        assert response.status == 200, response.status
        assert response.request.post_data_json == [{"key": KEY, "deleted": deleted}]
        assert response.request.header_value("if-unmodified-since-version") == str(
            version
        )
        version += 1
        assert int(response.headers["last-modified-version"]) == version
        assert response.json()["successful"]["0"]["data"]["deleted"] == deleted
        expect(book).to_have_count(0)
        if deleted:
            if group.get_attribute("aria-expanded") == "false":
                group.get_by_title("Expand", exact=True).click()
            tree.locator(f'[id="{group.get_attribute("aria-owns")}"]').get_by_role(
                "treeitem", name="Trash", exact=True
            ).click()
    with page.expect_response(
        lambda r: r.url.partition("?")[0] == items + "/trash"
    ) as listing:
        page.reload()
    assert listing.value.header_value("last-modified-version") == str(version)
    observe_other_group_version(page, api_origin, version)
    book.get_by_text(TITLE, exact=True).click()
    with page.expect_response(
        lambda r: r.request.method == "DELETE" and r.url.partition("?")[0] == items
    ) as removed:
        page.get_by_title("Delete Permanently", exact=True).click()
    response = removed.value
    assert response.status == 204, response.status
    assert response.header_value("last-modified-version") == str(version + 1)
    assert response.request.header_value("if-unmodified-since-version") == str(version)
    assert parse_qs(urlsplit(response.url).query)["itemKey"] == [KEY]
    expect(book).to_have_count(0)
    deleted_items = web_get(
        page, items.removesuffix("/items") + f"/deleted?since={version}", "include"
    )
    assert deleted_items["items"] == [KEY]


def check_item_trash(page: Page, api_origin: str, receipt: list[dict]) -> None:
    version = int(
        sql(f"""
        insert into object (library_id, kind, key, version, data)
        select id, 'item', '{KEY}', version, jsonb_build_object(
            'key', '{KEY}', 'version', version, 'itemType', 'book',
            'title', '{TITLE}', 'deleted', 0)
        from library join personal_libraries on library_id = id
        where user_id = 101 returning version;
    """)
    )
    api = api_origin + "/xotero/web/api/"
    items = api + "users/101/items"
    tree = page.get_by_role("navigation", name="collection tree")
    personal = tree.locator('[role="treeitem"][data-key="u101"]')
    trash = tree.get_by_role("treeitem", name="Trash", exact=True)
    rows = page.locator('#zotero-web-library [role="row"][data-key]:visible')
    book = rows.and_(page.locator(f'[data-key="{KEY}"]'))
    writes: list[Response] = []

    def record(response: Response) -> None:
        if is_successful_api_write(response, api):
            writes.append(response)

    def check_book(item: dict, version: int, deleted: int) -> None:
        assert item["key"] == KEY and item["version"] == version, item
        data = item["data"]
        assert (data["key"], data["version"], data["title"], data["deleted"]) == (
            KEY,
            version,
            TITLE,
            deleted,
        ), data

    def reload_listings(version: int, deleted: int | None) -> dict[str, list[str]]:
        listings = {}
        for node, route, endpoint, control in (
            (personal, "library", "top", "WEBBOOK2"),
            (trash, "trash", "trash", "WEBTRSH2"),
        ):
            node.click()
            url = UI_ORIGIN + f"/reader/{route}"
            expect(page).to_have_url(url)
            with page.expect_response(
                lambda r, endpoint=endpoint: (
                    r.request.method == "GET"
                    and r.url.partition("?")[0] == f"{items}/{endpoint}"
                )
            ) as reloaded:
                page.reload()
            listing = reloaded.value
            assert listing.status == 200, (listing.url, listing.status)
            assert listing.header_value("last-modified-version") == str(version)
            expect(page).to_have_url(url)
            expect(node).to_have_attribute("aria-selected", "true")
            expect(rows.and_(page.locator(f'[data-key="{control}"]'))).to_be_visible()
            matches = [item for item in listing.json() if item["key"] == KEY]
            if deleted is not None and bool(deleted) == (route == "trash"):
                [item] = matches
                check_book(item, version, deleted)
                expect(book.get_by_text(TITLE, exact=True)).to_be_visible()
            else:
                assert matches == [], matches
                expect(book).to_have_count(0)
            listings[route] = [item["key"] for item in matches]
        return listings

    page.on("response", record)
    page.goto(UI_ORIGIN)
    page.get_by_role("button", name="Sign in").click()
    expect(book.get_by_text(TITLE, exact=True)).to_be_visible()
    expect(personal).to_have_attribute("aria-selected", "true")

    for action, deleted in (
        ("Move To Trash", 1),
        ("Restore to Library", 0),
        ("Move To Trash", 1),
    ):
        if deleted:
            personal.click()
        book.get_by_text(TITLE, exact=True).click()
        expect(book).to_have_attribute("aria-selected", "true")
        with page.expect_response(
            lambda r: r.request.method == "POST" and r.url.partition("?")[0] == items
        ) as saved:
            page.get_by_title(action, exact=True).click()
        response = saved.value
        assert response.status == 200, (response.status, response.text())
        assert response.request.post_data_json == [{"key": KEY, "deleted": deleted}]
        old_version = response.request.header_value("if-unmodified-since-version")
        assert old_version == str(version), old_version
        previous_version = version
        version += 1
        assert response.header_value("last-modified-version") == str(version)
        result = response.json()
        assert result["success"] == {"0": KEY}, result
        assert result["failed"] == result["unchanged"] == {}, result
        assert set(result["successful"]) == {"0"}, result
        check_book(result["successful"]["0"], version, deleted)
        expect(book).to_have_count(0)

        listings = reload_listings(version, deleted)

        page.wait_for_load_state("networkidle")
        assert writes == [response], [
            (r.request.method, r.url, r.status) for r in writes
        ]
        writes.clear()
        stored = json.loads(
            sql(f"""
            select jsonb_build_array(object.version, library.version, data->'version',
                data->'title', data->'deleted', deleted, exists (
                    select 1 from deletion where deletion.library_id = object.library_id
                    and deletion.kind = object.kind and deletion.key = object.key))
            from object join personal_libraries using (library_id)
            join library on library.id = object.library_id
            where user_id = 101 and object.kind = 'item' and object.key = '{KEY}'
        """)
        )
        assert stored == [
            version,
            version,
            version,
            TITLE,
            deleted,
            bool(deleted),
            False,
        ], stored
        receipt.append(
            {
                "action": action,
                "method": response.request.method,
                "url": response.url,
                "status": response.status,
                "request": response.request.post_data_json,
                "oldVersion": previous_version,
                "newVersion": version,
                "keysAfterReload": listings,
                "storedVersion": stored[0],
                "storedDeleted": stored[5],
                "tombstone": stored[6],
            }
        )

    other_rows_query = f"""
        select kind, key, version, deleted from object
        join personal_libraries using (library_id)
        where user_id = 101 and (kind, key) <> ('item', '{KEY}') order by kind, key
    """
    before = sql(other_rows_query)
    item_state_query = f"""
        select jsonb_build_array(to_jsonb(o), l.version, to_jsonb(d))
        from personal_libraries p join library l on l.id = p.library_id
        join object o on o.library_id = l.id and o.kind = 'item' and o.key = '{KEY}'
        left join deletion d on d.library_id = l.id and d.kind = o.kind and d.key = o.key
        where p.user_id = 101
    """
    before_delete = sql(item_state_query)
    item, library_version, tombstone = json.loads(before_delete)
    assert item["deleted"] and item["version"] == library_version == version
    assert tombstone is None
    csrf = page.evaluate('sessionStorage.getItem("csrfToken")')
    denied_writes = {}
    for trial, expected_version, token, expected_status in (
        ("staleDelete", version - 1, csrf, 412),
        ("wrongCsrfDelete", version, "incorrect-csrf", 403),
    ):
        status, current = page.evaluate(
            """async ([url, version, csrf]) => {
                const response = await fetch(new Request(url, {
                    method: "DELETE", credentials: "include",
                    headers: {"If-Unmodified-Since-Version": String(version), "X-Xotero-CSRF": csrf},
                }));
                return [response.status, response.headers.get("Last-Modified-Version")];
            }""",
            [f"{items}?format=json&itemKey={KEY}", expected_version, token],
        )
        assert status == expected_status, (trial, status)
        if status == 412:
            assert current == str(version), current
        assert sql(item_state_query) == before_delete, trial
        denied_writes[trial] = status
    book.get_by_text(TITLE, exact=True).click()
    expect(book).to_have_attribute("aria-selected", "true")
    with page.expect_response(lambda r: r.request.method == "DELETE") as removed:
        page.get_by_title("Delete Permanently", exact=True).click()
    response = removed.value
    request = response.request
    location = urlsplit(request.url)
    query = parse_qs(location.query)
    assert request.url.partition("?")[0] == items and query == {
        "format": ["json"],
        "itemKey": [KEY],
    }, request.url
    assert request.post_data is None
    old_version = request.header_value("if-unmodified-since-version")
    print(
        "Native DELETE",
        location.path,
        query,
        "version",
        old_version,
        "status",
        response.status,
        flush=True,
    )
    assert response.status == 204
    assert old_version == str(version), old_version
    assert request.header_value("x-xotero-csrf")
    assert "__Host-xotero-session=" in (request.header_value("cookie") or "")
    version += 1
    assert response.header_value("last-modified-version") == str(version)
    expect(book).to_have_count(0)
    listings = reload_listings(version, None)
    read_status = page.evaluate(
        """async url => (await fetch(url, {cache: "no-store", credentials: "include"})).status""",
        f"{items}/{KEY}",
    )
    assert read_status == 404, read_status
    tombstones = page.evaluate(
        """async url => {
        const response = await fetch(url, {cache: "no-store", credentials: "include"});
        if (!response.ok) throw new Error(String(response.status));
        return response.json();
    }""",
        api + f"users/101/deleted?since={version - 1}",
    )
    assert tombstones["items"] == [KEY], tombstones
    assert writes == [response]
    page.context.clear_cookies()
    denied = page.evaluate(
        """async ([url, version]) => (await fetch(url, {
        method: "DELETE", credentials: "include",
        headers: {"If-Unmodified-Since-Version": String(version)}
    })).status""",
        [items + "?itemKey=WEBTRSH2", version],
    )
    assert denied == 401, denied
    assert sql(other_rows_query) == before
    stored = sql(f"""
        select l.version, d.version, count(o.key) from personal_libraries p
        join library l on l.id = p.library_id
        join deletion d on d.library_id = l.id and d.kind = 'item' and d.key = '{KEY}'
        left join object o on o.library_id = l.id and o.kind = d.kind and o.key = d.key
        where p.user_id = 101 group by l.version, d.version
    """)
    assert stored == f"{version}|{version}|0", stored
    receipt.append(
        {
            "action": "Delete Permanently",
            "method": request.method,
            "query": query,
            "status": response.status,
            "newVersion": version,
            "keysAfterReload": listings,
            "freshGet": read_status,
            "tombstones": tombstones["items"],
            "anonymousDelete": denied,
            **denied_writes,
        }
    )


def check_consecutive_deletes(page: Page, api_origin: str) -> None:
    sql("""
        insert into object (library_id, kind, key, version, data)
        select id, 'item', item_key, version, jsonb_build_object(
            'key', item_key, 'version', version, 'itemType', 'book',
            'title', item_key, 'deleted', 1)
        from library join personal_libraries on library_id = id
        cross join (values ('TWQDEL22'), ('TWQDEL23')) as fixture(item_key)
        where user_id = 101
    """)
    items = api_origin + "/xotero/web/api/users/101/items"
    page.goto(UI_ORIGIN)
    page.get_by_role("button", name="Sign in").click()
    with page.expect_response(
        lambda r: r.url.partition("?")[0] == items + "/trash"
    ) as listing:
        page.get_by_role("treeitem", name="Trash", exact=True).click()
    version = int(listing.value.headers["last-modified-version"])
    observe_other_group_version(page, api_origin, version)
    for key in ("TWQDEL22", "TWQDEL23"):
        row = page.locator(f'[role="row"][data-key="{key}"]')
        row.click()
        with page.expect_response(lambda r: r.request.method == "DELETE") as removed:
            page.get_by_title("Delete Permanently", exact=True).click()
        response = removed.value
        assert response.request.header_value("if-unmodified-since-version") == str(
            version
        )
        assert response.status == 204, (key, response.status)
        version += 1
        assert response.header_value("last-modified-version") == str(version)
        expect(row).to_have_count(0)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        if sys.argv[2:] == ["--group"]:
            check_group_trash(browser, sys.argv[1])
        else:
            receipt: list[dict] = []
            try:
                context = browser.new_context(service_workers="block")
                check_item_trash(context.new_page(), sys.argv[1], receipt)
                check_consecutive_deletes(browser.new_page(), sys.argv[1])
            finally:
                Path("/tmp/web-library-item-trash.json").write_text(
                    json.dumps(receipt, indent=2) + "\n"
                )
        browser.close()
