import json
import sys
import tempfile
from pathlib import Path

from item_tags import sql
from origin_links import UI_ORIGIN, launch_browser
from playwright.sync_api import Page, Response, expect, sync_playwright

KEY = "TRSHBK22"
TITLE = "Book for Trash and Restore"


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
        if (
            response.ok
            and response.url.startswith(api)
            and response.request.method in {"POST", "PATCH", "PUT", "DELETE"}
        ):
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

    page.on("response", record)
    page.goto(UI_ORIGIN)
    page.get_by_role("button", name="Sign in").click()
    expect(book.get_by_text(TITLE, exact=True)).to_be_visible()
    expect(personal).to_have_attribute("aria-selected", "true")

    for action, deleted in (("Move To Trash", 1), ("Restore to Library", 0)):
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
            if bool(deleted) == (route == "trash"):
                [item] = matches
                check_book(item, version, deleted)
                expect(book.get_by_text(TITLE, exact=True)).to_be_visible()
            else:
                assert matches == [], matches
                expect(book).to_have_count(0)
            listings[route] = [item["key"] for item in matches]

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


if __name__ == "__main__":
    receipt: list[dict] = []
    try:
        with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
            browser = launch_browser(playwright, data)
            context = browser.new_context(service_workers="block")
            check_item_trash(context.new_page(), sys.argv[1], receipt)
            browser.close()
    finally:
        Path("/tmp/web-library-item-trash.json").write_text(
            json.dumps(receipt, indent=2) + "\n"
        )
