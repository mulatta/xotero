import json
import subprocess
import sys
import tempfile
from pathlib import Path

from origin_links import UI_ORIGIN, launch_browser
from playwright.sync_api import Page, Request, expect, sync_playwright

ITEM = "MEMBK222"
REMAINING_ITEM = "MEMBK333"
SOURCE = "WEBCLL23"
TARGET = "MEMBER22"


def sql(query: str) -> str:
    return subprocess.check_output(
        [
            "sudo",
            "-u",
            "xotero",
            "psql",
            "-XqAt",
            "-v",
            "ON_ERROR_STOP=1",
            "-d",
            "xotero",
        ],
        input=query,
        text=True,
    ).strip()


def stored_item() -> dict[str, object]:
    return json.loads(
        sql(f"""
            select jsonb_build_object('itemVersion', object.version,
                'libraryVersion', library.version, 'collections', data->'collections')
            from object join personal_libraries using (library_id)
            join library on library.id = object.library_id
            where user_id = 101 and object.kind = 'item' and object.key = '{ITEM}'
        """)
    )


def check_membership(
    page: Page,
    api_origin: str,
    actions: list[dict[str, object]],
    writes: list[Request],
) -> None:
    sql(f"""
        begin;
        insert into object (library_id, kind, key, version, data)
        select library_id, 'item', fixture.key, 0, jsonb_build_object(
            'key', fixture.key, 'version', 0, 'itemType', 'book',
            'title', fixture.title, 'collections', jsonb_build_array(fixture.collection))
        from personal_libraries
        cross join (values ('{ITEM}', 'Membership fixture book', '{SOURCE}'),
                           ('{REMAINING_ITEM}', 'Book already in destination', '{TARGET}'))
            fixture(key, title, collection)
        where user_id = 101;
        insert into object (library_id, kind, key, version, data)
        select library_id, 'collection', '{TARGET}', 0, jsonb_build_object(
            'key', '{TARGET}', 'version', 0, 'name', 'Membership destination',
            'parentCollection', false)
        from personal_libraries where user_id = 101;
        commit;
    """)
    initial = stored_item()
    assert initial["collections"] == [SOURCE], initial
    version = int(str(initial["libraryVersion"]))
    items_url = api_origin + "/xotero/web/api/users/101/items"
    listing_url = (
        api_origin + f"/xotero/web/api/users/101/collections/{TARGET}/items/top"
    )

    page.goto(UI_ORIGIN)
    page.get_by_role("button", name="Sign in", exact=True).click()
    row = page.locator(f'[role="row"][data-key="{ITEM}"]')
    remaining_row = page.locator(f'[role="row"][data-key="{REMAINING_ITEM}"]')
    row.click()
    expect(row).to_have_attribute("aria-selected", "true")
    tree = page.get_by_role("navigation", name="collection tree")
    target = tree.locator(f'[data-collection-key="{TARGET}"]')

    def record_write(request: Request) -> None:
        if request.method in {"POST", "PUT", "PATCH", "DELETE"}:
            writes.append(request)

    page.on("request", record_write)
    for action, collections, listed_keys in (
        ("add", [SOURCE, TARGET], [ITEM, REMAINING_ITEM]),
        ("remove", [SOURCE], [REMAINING_ITEM]),
    ):
        evidence: dict[str, object] = {"action": action}
        actions.append(evidence)
        start = len(writes)
        if action == "add":
            page.get_by_title("Add To Collection", exact=True).click()
            picker = page.get_by_role("dialog", name="Select Collection")
            library = picker.locator('[role="treeitem"][aria-level="1"]')
            if library.get_attribute("aria-expanded") == "false":
                library.get_by_title("Expand", exact=True).click()
            picker.locator(f'[data-collection-key="{TARGET}"]').click()
            button = picker.get_by_role("button", name="Add", exact=True)
        else:
            row.click()
            expect(row).to_have_attribute("aria-selected", "true")
            button = page.get_by_title("Remove From Collection", exact=True)

        with page.expect_response(
            lambda r: (
                r.request.method == "POST" and r.url.partition("?")[0] == items_url
            )
        ) as saved:
            button.click()
        response = saved.value
        request = response.request
        body = request.post_data_json
        condition = request.header_value("if-unmodified-since-version")
        evidence.update(status=response.status, body=body, previousVersion=condition)
        assert body == [{"key": ITEM, "collections": collections}], evidence
        assert condition == str(version), evidence
        assert response.status == 200, (evidence, response.text())
        batch = response.json()
        evidence["response"] = batch
        assert batch["success"] == {"0": ITEM}, batch
        assert batch["unchanged"] == batch["failed"] == {}, batch
        assert list(batch["successful"]) == ["0"], batch
        version += 1
        item = batch["successful"]["0"]
        assert response.header_value("last-modified-version") == str(version), batch
        assert (item["key"], item["version"], item["data"]["collections"]) == (
            ITEM,
            version,
            collections,
        ), batch

        stored = stored_item()
        evidence["stored"] = stored
        assert stored == {
            "itemVersion": version,
            "libraryVersion": version,
            "collections": collections,
        }, stored

        if action == "add":
            expect(page.get_by_role("dialog", name="Select Collection")).to_be_hidden()
            target.click()
            expect(row).to_be_visible()
        expect(target).to_have_attribute("aria-selected", "true")
        with page.expect_response(
            lambda r: (
                r.request.method == "GET" and r.url.partition("?")[0] == listing_url
            )
        ) as listing:
            document = page.reload()
        assert document is not None and document.ok, page.url
        expect(target).to_have_attribute("aria-selected", "true")
        fetched = listing.value
        evidence["reloadStatus"] = fetched.status
        assert fetched.status == 200, (fetched.url, fetched.status, fetched.text())
        keys = [item["key"] for item in fetched.json()]
        evidence["reloadedKeys"] = keys
        assert sorted(keys) == listed_keys, keys
        assert fetched.header_value("total-results") == str(len(listed_keys)), keys
        expect(remaining_row).to_be_visible()
        if action == "add":
            expect(row).to_be_visible()
        else:
            expect(row).to_have_count(0)
            tree.locator(f'[data-collection-key="{SOURCE}"]').click()
            expect(row).to_be_visible()

        page.wait_for_load_state("networkidle")
        evidence["requestCount"] = len(writes) - start
        assert writes[start:] == [request], evidence


if __name__ == "__main__":
    api_origin = sys.argv[1]
    actions: list[dict[str, object]] = []
    writes: list[Request] = []
    try:
        with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
            browser = launch_browser(playwright, data)
            context = browser.new_context(service_workers="block")
            check_membership(context.new_page(), api_origin, actions, writes)
            browser.close()
    finally:
        receipt = {
            "uiOrigin": UI_ORIGIN,
            "apiOrigin": api_origin,
            "actions": actions,
            "writes": [{"method": r.method, "url": r.url} for r in writes],
        }
        Path("/tmp/web-library-collection-membership.json").write_text(
            json.dumps(receipt) + "\n"
        )
