import json
import os
import re
import sys
import tempfile
from hashlib import md5, sha256
from pathlib import Path
from time import monotonic, sleep
from urllib.parse import parse_qs, urlencode, urlsplit

from column_order import check_column_order
from origin_links import UI_ORIGIN, check_session_read, launch_browser, web_get
from parent_attachment import FILENAME, check_parent_upload
from personal_notes import EDITOR_PATH
from playwright.sync_api import (
    APIRequestContext,
    Browser,
    Locator,
    Page,
    Response,
    Route,
    expect,
    sync_playwright,
)
from psycopg import Connection, connect
from replace_file import check_replacement


def check_navigation(page: Page, api_origin: str) -> None:
    api = api_origin + "/xotero/web/api"
    personal_url = UI_ORIGIN + "/reader/library"
    group_root = UI_ORIGIN + "/groups/909/reading_group"
    group_url = group_root + "/library"
    group_items_path = "/groups/909/items/top"
    bundle_url = UI_ORIGIN + "/static/web-library/zotero-web-library"
    stylesheet_url = bundle_url + ".css"
    script_url = bundle_url + ".js"
    tree = page.get_by_role("navigation", name="collection tree")
    personal = tree.locator('[role="treeitem"][data-key="u101"]')
    group = tree.get_by_role("treeitem", name="Reading Group", exact=True)
    rows = page.locator('#zotero-web-library [role="row"][data-key]:visible')
    personal_book = rows.and_(page.locator('[data-key="PARENT22"]'))
    personal_control = rows.and_(page.locator('[data-key="PRVREAD2"]'))
    group_book = rows.and_(page.locator('[data-key="GRPBQQK2"]'))
    group_attachment = rows.and_(page.locator('[data-key="GRPTQP22"]'))
    file_path = "/groups/909/items/GRPTQP22/file"
    group_items = {
        "GRPBQQK2": "Shared reading",
        "GRPFIELD": "Field notes",
        "GRPTQP22": "Group attachment",
    }
    row_keys = "rows => rows.map(row => row.dataset.key)"
    group_views = []
    filtered_views = []

    def get(path: str, **filters: str):
        def matches(response: Response) -> bool:
            url, _, query_string = response.url.partition("?")
            query = parse_qs(query_string)
            return (
                response.request.method == "GET"
                and url == api + path
                and query.get("format", ["json"]) == ["json"]
                and all(query.get(key) == [value] for key, value in filters.items())
            )

        return matches

    def asset(url: str):
        def matches(response: Response) -> bool:
            return response.url == url and response.request.method == "GET"

        return matches

    def content_type(response: Response) -> str:
        return response.headers.get("content-type", "").split(";", 1)[0]

    with page.expect_response(asset(stylesheet_url)) as stylesheet:
        page.goto(UI_ORIGIN)
    page.evaluate("sessionStorage.setItem('includeUserGroups', 'true')")
    with (
        page.expect_response(get("/users/101/groups")) as discovery,
        page.expect_response(get("/users/101/items/top")) as listing,
        page.expect_response(asset(script_url)) as script,
    ):
        page.get_by_role("button", name="Sign in").click()
    assert stylesheet.value.status == script.value.status == 200
    assert content_type(stylesheet.value) == "text/css"
    assert content_type(script.value) in {"text/javascript", "application/javascript"}

    discovered = discovery.value
    assert discovered.status == 200
    assert parse_qs(urlsplit(discovered.url).query) == {
        "format": ["json"],
        "start": ["0"],
        "limit": ["100"],
        "sort": ["dateModified"],
        "direction": ["desc"],
    }
    group_entries = discovered.json()
    groups = {entry["id"]: entry["data"]["name"] for entry in group_entries}
    expected_groups = {909: "Reading Group"}
    if api_origin != UI_ORIGIN:
        expected_groups[808] = "Origin links"
    assert groups == expected_groups, groups
    [reading_group] = [entry for entry in group_entries if entry["id"] == 909]
    group_links = reading_group["links"]
    assert group_links["self"]["href"] == api + "/groups/909"
    assert group_links["alternate"] == {
        "href": UI_ORIGIN + "/library/groups/909",
        "type": "text/html",
    }, group_links
    group_nodes = tree.locator('[role="treeitem"][data-key^="g"]')
    expect(group_nodes).to_have_count(len(groups))
    visible_groups = group_nodes.evaluate_all(
        "nodes => nodes.map(node => node.dataset.key)"
    )
    assert set(visible_groups) == {f"g{group_id}" for group_id in groups}
    expect(group).to_have_attribute("data-key", "g909")

    assert listing.value.status == 200
    personal_items = listing.value.json()
    personal_keys = [item["key"] for item in personal_items]
    assert "PARENT22" in personal_keys and group_items.keys().isdisjoint(personal_keys)
    [control] = [item for item in personal_items if item["key"] == "PRVREAD2"]
    assert control["data"]["title"] == "Personal reading"
    assert control["data"]["tags"] == [{"tag": "Fieldwork"}]

    def personal_view() -> list[str]:
        expect(page).to_have_url(personal_url)
        expect(personal).to_have_attribute("aria-selected", "true")
        expect(personal_book.get_by_text("First source", exact=True)).to_be_visible()
        expect(
            personal_control.get_by_text("Personal reading", exact=True)
        ).to_be_visible()
        expect(rows).to_have_count(len(personal_keys))
        keys = rows.evaluate_all(row_keys)
        assert keys == personal_keys, keys
        return keys

    personal_view()
    group_reload_assets = []
    for action in ("open", "reload"):
        with page.expect_response(get(group_items_path)) as fetched:
            if action == "open":
                group.click()
            else:
                with (
                    page.expect_response(asset(stylesheet_url)) as reloaded_stylesheet,
                    page.expect_response(asset(script_url)) as reloaded_script,
                ):
                    document = page.reload()
                assert document is not None and document.status == 200
                assert document.url == group_url
                for current, initial in (
                    (reloaded_stylesheet.value, stylesheet.value),
                    (reloaded_script.value, script.value),
                ):
                    assert current.status in {200, 304}, (current.url, current.status)
                    if current.status == 200:
                        assert content_type(current) == content_type(initial)
                    group_reload_assets.append(
                        {
                            "url": current.url,
                            "status": current.status,
                            "contentType": content_type(current),
                            "initialContentType": content_type(initial),
                        }
                    )
                assert page.evaluate(
                    """url => [...document.styleSheets]
                        .some(sheet => sheet.href === url && sheet.cssRules.length > 0)""",
                    stylesheet_url,
                )
        response = fetched.value
        assert response.status == 200
        entries = response.json()
        items = sorted((item["key"], item["data"]["title"]) for item in entries)
        assert len(items) == len(group_items) and dict(items) == group_items, items
        attachment = next(item for item in entries if item["key"] == "GRPTQP22")
        assert attachment["links"].get("enclosure") == {
            "href": api + file_path,
            "type": "text/plain",
            "title": "group-notes.txt",
            "length": 11,
        }, attachment["links"]
        expect(page).to_have_url(group_url)
        expect(group).to_have_attribute("aria-selected", "true")
        expect(rows).to_have_count(len(group_items))
        expect(rows.get_by_text("Field notes", exact=True)).to_be_visible()
        title = group_book.get_by_text("Shared reading", exact=True)
        expect(title).to_be_visible()
        assert sorted(rows.evaluate_all(row_keys)) == [key for key, _ in items]
        group_views.append(
            {
                "action": action,
                "url": page.url,
                "request": response.url,
                "status": response.status,
                "items": items,
                "visibleKey": group_book.get_attribute("data-key"),
                "visibleTitle": title.inner_text(),
            }
        )

    search = page.locator('#zotero-web-library input.search-input[type="search"]')
    tag = page.locator('#zotero-web-library [data-tag="Fieldwork"]')
    for name, apply_filter, filters, suffix, expected_key in (
        (
            "search",
            lambda: search.fill("reading"),
            {"q": "reading", "qmode": "titleCreatorYear"},
            "/search/reading/titleCreatorYear",
            "GRPBQQK2",
        ),
        (
            "tag",
            tag.click,
            {"tag": "Fieldwork"},
            "/tags/Fieldwork",
            "GRPFIELD",
        ),
    ):
        filtered_url = ""
        for step, action in (("apply", apply_filter), ("reload", page.reload)):
            with page.expect_response(get(group_items_path, **filters)) as fetched:
                document = action()
                if step == "reload":
                    assert document is not None and document.ok
            response = fetched.value
            assert response.status == 200, (response.url, response.status)
            assert response.header_value("total-results") == "1"
            items = [(item["key"], item["data"]["title"]) for item in response.json()]
            assert items == [(expected_key, group_items[expected_key])], items
            expect(rows).to_have_count(1)
            expect(rows).to_have_attribute("data-key", expected_key)
            expect(
                rows.get_by_text(group_items[expected_key], exact=True)
            ).to_be_visible()
            if step == "apply":
                path = re.escape(group_root + suffix)
                expect(page).to_have_url(
                    re.compile(path + r"(?:/library|/item-list)?$")
                )
                filtered_url = page.url
            else:
                expect(page).to_have_url(filtered_url)
            filtered_views.append(
                {
                    "filter": name,
                    "step": step,
                    "url": page.url,
                    "request": response.url,
                    "status": response.status,
                    "items": items,
                    "visibleKeys": rows.evaluate_all(row_keys),
                }
            )
        page.go_back()
        expect(page).to_have_url(group_url)
        expect(group).to_have_attribute("aria-selected", "true")
        expect(rows).to_have_count(len(group_items))

    page.go_back()
    restored_keys = personal_view()
    back_url = page.url

    group.click()
    expect(page).to_have_url(group_url)
    tag.click()
    expect(rows).to_have_count(1)
    expect(rows).to_have_attribute("data-key", "GRPFIELD")
    combined = group_root + "/tags/Fieldwork/search/reading/titleCreatorYear"
    for action in (lambda: search.fill("reading"), page.reload):
        with page.expect_response(
            get(
                group_items_path, tag="Fieldwork", q="reading", qmode="titleCreatorYear"
            )
        ) as empty:
            action()
        response = empty.value
        assert response.status == 200 and response.json() == []
        assert response.header_value("total-results") == "0"
        expect(page).to_have_url(combined)
        expect(search).to_have_value("reading")
        expect(rows).to_have_count(0)
    with page.expect_response(get(group_items_path, tag="Fieldwork")) as cleared:
        search.fill("")
    response = cleared.value
    assert response.status == 200 and response.header_value("total-results") == "1"
    assert "q" not in parse_qs(urlsplit(response.url).query)
    assert [item["key"] for item in response.json()] == ["GRPFIELD"]
    expect(search).to_have_value("")
    expect(page).to_have_url(group_root + "/tags/Fieldwork")
    expect(rows).to_have_count(1)
    expect(rows).to_have_attribute("data-key", "GRPFIELD")
    expect(rows.get_by_text("Field notes", exact=True)).to_be_visible()
    tag.click()
    expect(page).to_have_url(group_root + "/item-list")
    expect(rows).to_have_count(len(group_items))

    with page.expect_response(get(file_path + "/view/url")) as view:
        group_attachment.get_by_text("Group attachment", exact=True).click()
    assert view.value.status == 200
    assert view.value.header_value("cache-control") == "no-store"
    signed_url = view.value.text()
    storage = urlsplit(signed_url)
    assert (storage.scheme, storage.netloc, storage.path) == (
        "http",
        "127.0.0.1:9000",
        "/zotero/group-notes.txt",
    )
    download = page.get_by_role("button", name="Download Attachment", exact=True)
    expect(download).to_have_attribute(
        "href", re.compile(r"^http://127\.0\.0\.1:9000/zotero/group-notes\.txt\?")
    )
    with page.context.expect_event(
        "response",
        predicate=lambda response: (
            response.request.method == "GET" and response.url == signed_url
        ),
    ) as downloaded:
        download.click()
    assert downloaded.value.status == 200
    body = downloaded.value.body()
    assert body == b"group notes", body
    downloaded.value.frame.page.close()

    [shared] = [item for item in entries if item["key"] == "GRPBQQK2"]
    assert shared["library"]["links"]["alternate"] == group_links["alternate"]
    for item, path, library, row in (
        (control, "/users/101/items/PRVREAD2", personal, personal_control),
        (shared, "/groups/909/items/GRPBQQK2", group, group_book),
    ):
        links = item["links"]
        assert links["self"]["href"] == api + path, links
        assert links.get("alternate") == {
            "href": UI_ORIGIN + "/library" + path,
            "type": "text/html",
        }, links
        document = page.goto(links["alternate"]["href"])
        assert document is not None and document.ok
        expect(library).to_have_attribute("aria-selected", "true")
        expect(row).to_have_attribute("aria-selected", "true")

    page.get_by_title("Column Selector", exact=True).click()
    page.locator('[role="menuitemcheckbox"][data-field="createdByUser"]').click()
    expect(group_book.get_by_text("Zoe Owner", exact=True)).to_be_visible()
    expect(rows.get_by_text("Reader", exact=True)).to_be_visible()
    check_column_order(
        page,
        group_book,
        api + group_items_path,
        "Added By",
        "addedBy",
        ["GRPFIELD", "GRPBQQK2", "GRPTQP22"],
    )
    page.get_by_role("columnheader", name="Title", exact=True).click()
    page.goto(back_url)
    assert personal_view() == restored_keys

    Path("/tmp/web-library-group-navigation.json").write_text(
        json.dumps(
            {
                "discovery": discovered.url,
                "groups": groups,
                "visibleGroupKeys": visible_groups,
                "personalListing": listing.value.url,
                "personalKeys": personal_keys,
                "groupViews": group_views,
                "groupReloadAssets": group_reload_assets,
                "filteredViews": filtered_views,
                "backUrl": back_url,
                "backKeys": restored_keys,
                "download": {
                    "view": view.value.url,
                    "viewStatus": view.value.status,
                    "storagePath": storage.path,
                    "status": downloaded.value.status,
                    "bytes": len(body),
                },
            }
        )
        + "\n"
    )


def check_member_removal(member: Page, owner: Page, api_origin: str) -> None:
    api = api_origin + "/xotero/web/api"
    item = api + "/groups/909/items/GRPBQQK2"
    file = api + "/groups/909/items/GRPATT22/file"
    session = api_origin + "/xotero/web/session"
    owner.goto(UI_ORIGIN)
    owner.evaluate(
        """async ([url, bearer]) => {
            const options = { credentials: "include", redirect: "error" };
            const challenge = await fetch(url, options);
            if (!challenge.ok) throw new Error("Owner challenge " + challenge.status);
            const {csrfToken} = await challenge.json();
            const login = await fetch(url, {...options, method: "POST", headers: {
                Authorization: "Bearer " + bearer, "X-Xotero-CSRF": csrfToken
            }});
            if (!login.ok) throw new Error("Owner login " + login.status);
            sessionStorage.setItem("csrfToken", (await login.json()).csrfToken);
        }""",
        [session, Path("/run/web-library-tls/owner-token").read_text().strip()],
    )
    for page, user_id in ((member, 101), (owner, 202)):
        config = web_get(page, api_origin + "/xotero/web/config", "include")
        assert config["userID"] == user_id

    def personal_access() -> None:
        for page, path, title in (
            (owner, "/users/202/items/PRIVATE2", "Owner reading"),
            (member, "/users/101/items/PARENT22", "First source"),
        ):
            assert web_get(page, api + path, "include")["data"]["title"] == title

    def shared_access(page: Page) -> None:
        assert web_get(page, item, "include")["data"]["title"] == "Shared reading"
        page.evaluate(
            """async url => {
                const options = {credentials: "include", cache: "no-store", redirect: "manual"};
                const download = await fetch(url, options);
                if (download.type !== "opaqueredirect") throw new Error("Missing file redirect");
                const view = await fetch(url + "/view/url", options);
                if (view.status !== 200) throw new Error("File view " + view.status);
                const data = await fetch(await view.text(), {credentials: "omit"});
                if (data.status !== 200 || await data.text() !== "group notes")
                    throw new Error("Unexpected attachment content");
            }""",
            file,
        )

    def session_cookie(page: Page) -> str:
        return next(
            cookie["value"]
            for cookie in page.context.cookies(api_origin)
            if cookie["name"] == "__Host-xotero-session"
        )

    def denied_access(page: Page, expected: int) -> None:
        for url in (item, file, file + "/view/url"):
            with page.expect_request(
                lambda request, url=url: request.url == url and request.method == "GET"
            ) as sent:
                status, disclosed = page.evaluate(
                    """async url => {
                        const response = await fetch(url, {
                            cache: "no-store", redirect: "manual", credentials: "include"
                        });
                        const body = await response.text();
                        return [response.status, response.headers.has("Location") ||
                            ["Shared reading", "GRPBQQK2", "X-Amz-Signature"].some(s => body.includes(s))];
                    }""",
                    url,
                )
            check_session_read(sent.value, api_origin)
            assert status == expected and not disclosed, (url, status)

    personal_access()
    shared_access(member)
    shared_access(owner)
    previous = member.context.storage_state()
    retired = session_cookie(member)
    with member.expect_response(
        lambda r: r.url == session + "/logout" and r.request.method == "POST"
    ) as logout:
        member.get_by_role("button", name="Sign out").click()
    assert logout.value.status == 204
    expect(member.get_by_role("button", name="Sign in")).to_be_visible()
    browser = member.context.browser
    assert browser is not None
    stale = browser.new_context(storage_state=previous, service_workers="block")
    replay = stale.new_page()
    replay.goto(UI_ORIGIN)
    expect(replay.get_by_role("button", name="Sign in")).to_be_visible()
    assert session_cookie(replay) == retired
    denied_access(replay, 401)
    stale.close()
    shared_access(owner)
    sign_in_group_page(member, api_origin, "reader", 101)
    assert session_cookie(member) != retired
    member.locator('[role="treeitem"][data-key="g909"]').click()
    book = member.locator('[role="row"][data-key="GRPBQQK2"]')
    expect(book).to_contain_text("Shared reading")
    book.click()
    expect(book).to_have_attribute("aria-selected", "true")
    personal_access()
    shared_access(member)
    group = web_get(owner, api + "/groups/909", "include")
    assert group["data"]["owner"] == 202
    status = owner.evaluate(
        """async url => {
            const options = {credentials: "include", redirect: "error"};
            const metadata = await fetch(url, options);
            if (!metadata.ok) throw new Error("Management GET " + metadata.status);
            const etag = metadata.headers.get("etag");
            if (!etag) throw new Error("Management GET missing ETag");
            return (await fetch(url + "/members/101", {...options, method: "DELETE",
                headers: {"If-Match": etag, "X-Xotero-CSRF": sessionStorage.getItem("csrfToken")}
            })).status;
        }""",
        api_origin + "/xotero/groups/909",
    )
    assert status == 204, ("owner DELETE member", status)

    requested: list[str] = []
    member.on("request", lambda r: requested.append(r.url.partition("?")[0]))
    with (
        member.expect_response(
            lambda r: (
                r.request.method == "GET"
                and r.url.partition("?")[0] == api + "/groups/909/settings/tagColors"
            )
        ) as settings,
        member.expect_response(
            lambda response: (
                response.url.partition("?")[0] == api + "/users/101/groups"
                and response.request.method == "GET"
            )
        ) as discovery,
    ):
        member.reload()
    assert settings.value.status == 403
    check_session_read(settings.value.request, api_origin)
    assert discovery.value.status == 200
    assert {group["id"] for group in discovery.value.json()} == (
        set() if api_origin == UI_ORIGIN else {808}
    )
    alert = member.get_by_role("alert")
    expect(alert).to_contain_text("You do not have access to this group.")
    expect(member.get_by_text("Shared reading", exact=True)).to_have_count(0)
    alert.get_by_role("link", name="Open My Library").click()
    tree = member.get_by_role("navigation", name="collection tree")
    expect(tree.locator('[role="treeitem"][data-key="u101"]')).to_have_attribute(
        "aria-selected", "true"
    )
    expect(tree.locator('[role="treeitem"][data-key="g909"]')).to_have_count(0)
    assert api + "/groups/909/collections" not in requested
    denied_access(member, 403)
    shared_access(owner)
    personal_access()


def sign_in_group_user(
    browser: Browser, api_origin: str, actor: str, user_id: int
) -> Page:
    page = browser.new_context(service_workers="block").new_page()
    sign_in_group_page(page, api_origin, actor, user_id)
    return page


def sign_in_group_page(page: Page, api_origin: str, actor: str, user_id: int) -> None:
    def login(route: Route) -> None:
        request = route.request
        if request.method == "POST":
            route.continue_(
                headers=request.headers
                | {"authorization": f"Bearer fixture-{actor}-auth"}
            )
        else:
            route.continue_()

    page.route(api_origin + "/xotero/web/session", login)
    page.goto(UI_ORIGIN)
    page.evaluate("sessionStorage.setItem('includeUserGroups', 'true')")
    with page.expect_response(
        lambda r: r.url == api_origin + "/xotero/web/config" and r.ok
    ) as config:
        page.get_by_role("button", name="Sign in").click()
    assert config.value.json()["userID"] == user_id
    page.unroute(api_origin + "/xotero/web/session")


def check_group_edit(
    browser: Browser, api_origin: str, download: APIRequestContext
) -> None:
    api = api_origin + "/xotero/web/api"
    editable_item = api + "/groups/909/items/GRPBQQK2"
    readonly_item = api + "/groups/910/items/GRPBQQK2"

    def open_book(page: Page, group_id: int, title: str) -> Locator:
        tree = page.get_by_role("navigation", name="collection tree")
        tree.locator(f'[role="treeitem"][data-key="g{group_id}"]').click()
        row = page.locator('[role="row"][data-key="GRPBQQK2"]')
        row.get_by_text(title, exact=True).click()
        field = page.locator('[data-key="title"]')
        expect(field.get_by_text(title, exact=True)).to_be_visible()
        return field

    def fresh_item(page: Page, url: str):
        return page.evaluate(
            """async url => {
                const response = await fetch(url, {credentials: "include", cache: "no-store"});
                if (!response.ok) throw new Error(String(response.status));
                return response.json();
            }""",
            url,
        )

    def save_title(page: Page, field: Locator, title: str, version: int) -> int:
        field.locator(".editable").click()
        editor = field.get_by_role("textbox")
        editor.fill(title)
        with page.expect_response(
            lambda r: (
                r.url.partition("?")[0] == editable_item and r.request.method == "PATCH"
            )
        ) as saved:
            editor.press("Enter")
        response = saved.value
        assert response.status == 204, (response.status, response.text())
        assert response.request.header_value("if-unmodified-since-version") == str(
            version
        )
        payload = response.request.post_data_json
        assert isinstance(payload, dict) and payload["title"] == title
        assert response.headers["cache-control"] == "no-store"
        row = page.locator('[role="row"][data-key="GRPBQQK2"]')
        expect(row.get_by_text(title, exact=True)).to_be_visible()
        assert int(response.headers["last-modified-version"]) == version + 1
        return version + 1

    def start_patch(
        page: Page,
        url: str,
        version: int,
        method: str = "PATCH",
        csrf: str | None = None,
        payload: dict[str, object] | str | None = None,
        headers: dict[str, str] | None = None,
    ) -> None:
        page.evaluate(
            """({url, version, method, csrf, payload, headers}) => {
                window.groupEditResponse = fetch(new Request(url, {
                    method,
                    credentials: "include",
                    headers: {
                        "Content-Type": "application/json",
                        "If-Unmodified-Since-Version": String(version),
                        "X-Xotero-CSRF": csrf ?? sessionStorage.getItem("csrfToken"),
                        ...headers
                    },
                    body: typeof payload === "string"
                        ? payload
                        : JSON.stringify(payload ?? {title: "Unexpected write"})
                })).then(response => response.status);
            }""",
            {
                "url": url,
                "version": version,
                "method": method,
                "csrf": csrf,
                "payload": payload,
                "headers": headers,
            },
        )

    def patch_status(page: Page) -> int:
        return page.evaluate("window.groupEditResponse")

    def snapshot(conn: Connection):
        rows = conn.execute(
            """select library.id, object.key, library.version, object.version, data
               from library join object on object.library_id = library.id
               where library.id in (99, 100) and object.kind = 'item'"""
        ).fetchall()
        return {
            (lib, key): (version, item_version, data)
            for lib, key, version, item_version, data in rows
        }

    def check_denied_replacement(db: Connection, page: Page, item_url: str) -> None:
        before = fresh_item(page, item_url)
        uploads = "select token_hash, state from pending_uploads order by token_hash"
        pending = db.execute(uploads).fetchall()
        denied_bytes = b"Denied group replacement\n"
        start_patch(
            page,
            item_url + "/file",
            before["version"],
            method="POST",
            payload=urlencode(
                {
                    "md5": md5(denied_bytes, usedforsecurity=False).hexdigest(),
                    "filename": "denied.txt",
                    "filesize": len(denied_bytes),
                    "mtime": 1,
                }
            ),
            headers={
                "Content-Type": "application/x-www-form-urlencoded",
                "If-Match": before["data"]["md5"],
            },
        )
        assert patch_status(page) == 403
        assert db.execute(uploads).fetchall() == pending
        assert fresh_item(page, item_url) == before

    def set_viewer_role(owner: Page, role: str) -> None:
        group = api_origin + "/xotero/groups/910"
        current = owner.request.get(group)
        assert current.status == 200, current.status
        csrf = owner.evaluate("sessionStorage.getItem('csrfToken')")
        assert csrf
        update = owner.request.put(
            group + "/members/303",
            headers={
                "Origin": UI_ORIGIN,
                "If-Match": current.headers["etag"],
                "X-Xotero-CSRF": csrf,
            },
            data={"role": role},
        )
        assert update.status == 204, update.status

    def check_role_changes(owner: Page, viewer: Page) -> None:
        items = api + "/groups/910/items"
        notes_tab = viewer.get_by_role("tab", name="Notes", exact=True)
        notes = viewer.get_by_role("tabpanel", name="Notes", exact=True)
        add_note = notes.get_by_role("button", name="Add Note", exact=True)
        notes_tab.click()
        expect(notes).to_be_visible()
        expect(add_note).to_have_count(0)

        set_viewer_role(owner, "admin")
        viewer.reload()
        field = open_book(viewer, 910, "Read-only book")
        expect(field.locator(".editable:not(.disabled)")).to_be_visible()
        file_key = check_parent_upload(
            viewer, download, items, "GRPBQQK2", "Read-only book"
        )
        notes_tab.click()
        with viewer.expect_response(
            lambda r: r.request.method == "POST" and r.url.partition("?")[0] == items
        ) as created:
            add_note.click()
        assert created.value.status == 200, created.value.status
        batch = created.value.json()
        assert not batch["failed"] and set(batch["successful"]) == {"0"}
        note = batch["successful"]["0"]
        assert note["data"]["parentItem"] == "GRPBQQK2"
        assert note["data"]["itemType"] == "note"
        note_url = items + "/" + note["key"]
        body = viewer.frame_locator(f'iframe[src="{EDITOR_PATH}"]').locator(
            '.ProseMirror[contenteditable="true"]'
        )
        text = "Group meeting"
        with viewer.expect_response(
            lambda r: (
                r.request.method == "PATCH" and r.url.partition("?")[0] == note_url
            )
        ) as edited:
            body.click()
            viewer.keyboard.insert_text(text)
        assert edited.value.status == 204, edited.value.status
        saved = fresh_item(owner, note_url)
        assert text in saved["data"]["note"]
        assert saved["meta"]["createdByUser"]["id"] == 303
        assert saved["version"] == int(edited.value.headers["last-modified-version"])

        set_viewer_role(owner, "member")
        start_patch(viewer, note_url, saved["version"], payload={"note": "Denied edit"})
        assert patch_status(viewer) == 403
        assert fresh_item(owner, note_url) == saved
        with connect("dbname=xotero host=/run/postgresql", autocommit=True) as db:
            check_denied_replacement(db, viewer, items + "/" + file_key)

        viewer.reload()
        expect(
            open_book(viewer, 910, "Read-only book").locator(".editable.disabled")
        ).to_be_visible()
        notes_tab.click()
        expect(notes.get_by_text(text, exact=True)).to_be_visible()
        expect(add_note).to_have_count(0)
        viewer.get_by_role("tab", name="Attachments", exact=True).click()
        pane = viewer.get_by_role("tabpanel", name="Attachments", exact=True)
        expect(pane.get_by_text(FILENAME, exact=True)).to_be_visible()
        expect(pane.locator('input[type="file"]')).to_have_count(0)

    editor = sign_in_group_user(browser, api_origin, "reader", 101)
    owner = sign_in_group_user(browser, api_origin, "owner", 202)
    viewer = sign_in_group_user(browser, api_origin, "viewer", 303)
    owner_title = "Owner revision"
    editor_title = "Editor revision"
    with connect("dbname=xotero host=/run/postgresql", autocommit=True) as db:
        owner_version = save_title(
            owner, open_book(owner, 909, "Shared reading"), owner_title, 0
        )
        owner_edit = fresh_item(editor, editable_item)
        assert (owner_edit["data"]["title"], owner_edit["version"]) == (
            owner_title,
            owner_version,
        )

        editor_version = save_title(
            editor, open_book(editor, 909, owner_title), editor_title, owner_version
        )
        final = fresh_item(owner, editable_item)
        assert (final["data"]["title"], final["version"]) == (
            editor_title,
            editor_version,
        )
        stored = snapshot(db)
        assert stored[99, "GRPBQQK2"] == (editor_version, editor_version, final["data"])

        expect(
            open_book(viewer, 910, "Read-only book").locator(".editable.disabled")
        ).to_be_visible()
        owner.get_by_role("tab", name="Attachments", exact=True).click()
        owner_attachments = owner.get_by_role(
            "tabpanel", name="Attachments", exact=True
        )
        expect(
            owner_attachments.get_by_text("Shared notes", exact=True)
        ).to_be_visible()
        expect(owner_attachments.locator('input[type="file"]')).to_have_count(1)

        viewer.get_by_role("tab", name="Attachments", exact=True).click()
        viewer_attachments = viewer.get_by_role(
            "tabpanel", name="Attachments", exact=True
        )
        expect(viewer_attachments).to_be_visible()
        expect(viewer_attachments.locator('input[type="file"]')).to_have_count(0)

        viewer.get_by_role("tab", name="Tags", exact=True).click()
        readonly_tags = viewer.get_by_role("tabpanel", name="Tags", exact=True)
        readonly_tag = readonly_tags.get_by_role(
            "listitem", name="Read-only fixture tag", exact=True
        )
        expect(readonly_tag).to_be_visible()
        readonly_tag.hover()
        expect(
            readonly_tags.get_by_role("button", name="Add Tag", exact=True)
        ).to_have_count(0)
        expect(readonly_tag.get_by_role("button", name="remove tag")).to_have_count(0)
        readonly = fresh_item(viewer, readonly_item)
        assert readonly["data"]["tags"] == [{"tag": "Read-only fixture tag"}]
        start_patch(viewer, readonly_item, readonly["version"])
        assert patch_status(viewer) == 403
        start_patch(viewer, readonly_item, readonly["version"], payload={"tags": []})
        assert patch_status(viewer) == 403
        assert fresh_item(viewer, readonly_item) == readonly

        token = next(
            cookie["value"]
            for cookie in editor.context.cookies([api_origin])
            if cookie["name"] == "__Host-xotero-session"
        )
        key_row = db.execute(
            "select api_key_id from web_sessions where token_hash=%s and user_id=101",
            (sha256(token.encode()).digest(),),
        ).fetchone()
        assert key_row is not None
        (key,) = key_row
        db.execute(
            "update api_key_all_groups_permissions set write=false where api_key_id=%s",
            (key,),
        )
        assert fresh_item(editor, editable_item) == final
        start_patch(editor, editable_item, editor_version)
        assert patch_status(editor) == 403
        db.execute(
            "update api_key_all_groups_permissions set write=true where api_key_id=%s",
            (key,),
        )

        check_denied_replacement(db, editor, api + "/groups/909/items/GRPTQP22")

        start_patch(owner, editable_item, editor_version, csrf="0" * 64)
        assert patch_status(owner) == 403
        start_patch(owner, editable_item, owner_version)
        assert patch_status(owner) == 412
        start_patch(owner, editable_item, editor_version, method="POST")
        assert patch_status(owner) == 405
        start_patch(owner, editable_item.replace("GRPBQQK2", "MISSING2"), 0)
        assert patch_status(owner) == 404
        assert snapshot(db) == stored

        with connect("dbname=xotero host=/run/postgresql") as blocker:
            blocker.execute("select id from library where id=99 for update")
            start_patch(editor, editable_item, editor_version)
            deadline = monotonic() + 10
            while True:
                blocked = db.execute(
                    """select exists(select 1 from pg_stat_activity
                       where %s = any(pg_blocking_pids(pid)))""",
                    (blocker.info.backend_pid,),
                ).fetchone()
                if blocked == (True,):
                    break
                assert monotonic() < deadline, (
                    "PATCH did not reach the write transaction"
                )
                sleep(0.05)
            blocker.execute(
                "delete from group_memberships where group_id=909 and user_id=101"
            )
        assert patch_status(editor) == 403
        start_patch(editor, editable_item, editor_version)
        assert patch_status(editor) == 403
        assert fresh_item(owner, editable_item) == final
        assert snapshot(db) == stored

        group_tag = "Group edit fixture tag"
        owner.reload()
        open_book(owner, 909, editor_title)
        tags_tab = owner.get_by_role("tab", name="Tags", exact=True)
        tags_tab.click()
        pane = owner.get_by_role("tabpanel", name="Tags", exact=True)
        pane.get_by_role("button", name="Add Tag", exact=True).click()
        tag_editor = pane.get_by_role("textbox", name="Tag Name", exact=True).and_(
            pane.locator("input")
        )
        tag_editor.fill(group_tag)
        with owner.expect_response(
            lambda r: (
                r.url.partition("?")[0] == editable_item and r.request.method == "PATCH"
            )
        ) as tagged:
            tag_editor.press("Enter")
        response = tagged.value
        assert response.status == 204, response.status
        assert response.request.header_value("if-unmodified-since-version") == str(
            editor_version
        )
        tag_version = editor_version + 1
        assert int(response.headers["last-modified-version"]) == tag_version
        original_tags = [{"tag": "Existing group tag"}]
        assert final["data"]["tags"] == original_tags
        expected_tags = original_tags + [{"tag": group_tag}]
        payload = response.request.post_data_json
        assert isinstance(payload, dict) and payload["tags"] == expected_tags

        owner.reload()
        open_book(owner, 909, editor_title)
        tags_tab.click()
        expect(pane.get_by_role("listitem", name=group_tag, exact=True)).to_be_visible()
        saved = fresh_item(owner, editable_item)
        assert saved["data"]["tags"] == expected_tags
        updated = snapshot(db)
        assert updated[99, "GRPBQQK2"] == (tag_version, tag_version, saved["data"])
        assert updated[100, "GRPBQQK2"] == stored[100, "GRPBQQK2"]

        visible_tag = pane.get_by_role("listitem", name=group_tag, exact=True)
        visible_tag.hover()
        with owner.expect_response(
            lambda r: (
                r.url.partition("?")[0] == editable_item and r.request.method == "PATCH"
            )
        ) as untagged:
            visible_tag.get_by_role("button", name="remove tag").click()
        response = untagged.value
        assert response.status == 204, response.status
        assert response.request.header_value("if-unmodified-since-version") == str(
            tag_version
        )
        untagged_version = tag_version + 1
        assert int(response.headers["last-modified-version"]) == untagged_version
        payload = response.request.post_data_json
        assert isinstance(payload, dict) and payload["tags"] == original_tags

        owner.reload()
        open_book(owner, 909, editor_title)
        tags_tab.click()
        expect(pane.get_by_role("button", name="Add Tag", exact=True)).to_be_visible()
        expect(visible_tag).to_have_count(0)
        expect(
            pane.get_by_role("listitem", name="Existing group tag", exact=True)
        ).to_be_visible()
        saved = fresh_item(owner, editable_item)
        assert saved["data"]["tags"] == original_tags
        cleared = snapshot(db)
        assert cleared[99, "GRPBQQK2"] == (
            untagged_version,
            untagged_version,
            saved["data"],
        )
        assert cleared[100, "GRPBQQK2"] == stored[100, "GRPBQQK2"]

    uploader = sign_in_group_user(browser, api_origin, "owner", 202)
    uploader.get_by_role("navigation", name="collection tree").locator(
        '[role="treeitem"][data-key="g909"]'
    ).click()
    check_parent_upload(
        uploader,
        download,
        api + "/groups/909/items",
        "GRPBQQK2",
        editor_title,
        ("GRPATT22", "Shared notes"),
    )
    uploader.context.close()

    attachment = sign_in_group_user(browser, api_origin, "owner", 202)
    tree = attachment.get_by_role("navigation", name="collection tree")
    tree.locator('[role="treeitem"][data-key="g909"]').click()
    sibling_url = api + "/groups/909/items/GRPATT22"
    sibling_before = fresh_item(attachment, sibling_url)
    replacement = check_replacement(
        attachment, api + "/groups/909/items/GRPTQP22", "GRPTQP22", b"group notes"
    )
    assert fresh_item(attachment, sibling_url) == sibling_before

    check_role_changes(attachment, viewer)

    Path("/tmp/web-library-group-edit.json").write_text(
        json.dumps(
            {
                "apiOrigin": api_origin,
                "ownerVersion": owner_version,
                "editorVersion": editor_version,
                "storedTitle": editor_title,
                "readOnlyPatch": 403,
                "readGrantOnlyPatch": 403,
                "invalidCsrfPatch": 403,
                "stalePatch": 412,
                "singleItemPost": 405,
                "missingItemPatch": 404,
                "fileEditingDeniedAuthorization": 403,
                "inFlightRevocation": 403,
                "afterRevocation": 403,
                "databaseUnchangedByDenials": True,
                "groupFileReplacement": replacement,
                "adminChildNoteAndUpload": True,
                "demotedNoteAndFileWrites": 403,
            }
        )
        + "\n"
    )


if __name__ == "__main__":
    editing = sys.argv[2:] == ["--edit"]
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        if editing:
            os.environ["XDG_CACHE_HOME"] = data
            os.environ["XDG_CONFIG_HOME"] = data
        browser = launch_browser(playwright, data)
        if editing:
            download = playwright.request.new_context()
            check_group_edit(browser, sys.argv[1], download)
            download.dispose()
        else:
            context = browser.new_context(service_workers="block")
            member = context.new_page()
            check_navigation(member, sys.argv[1])
            owner = browser.new_context(service_workers="block")
            check_member_removal(member, owner.new_page(), sys.argv[1])
        browser.close()
