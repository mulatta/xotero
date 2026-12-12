import json
import sys
import tempfile
from urllib.parse import parse_qs, urlsplit

from group_navigation import sign_in_group_user
from guest_sql import sql
from origin_links import UI_ORIGIN, launch_browser, web_get
from playwright.sync_api import Browser, Locator, Page, expect, sync_playwright

KEY = "CLTRSH22"
NAME = "Collection to discard"


def delete_permanently(page: Page, url: str, keys: list[str], version: int) -> None:
    key = keys[0]
    row = page.locator(f'[role="row"][data-key="{key}"]')
    row.click()
    expect(row).to_have_attribute("aria-selected", "true")
    with page.expect_response(
        lambda r: r.request.method == "DELETE" and r.url.partition("?")[0] == url
    ) as removed:
        page.get_by_title("Delete Permanently", exact=True).click()
    response = removed.value
    assert response.status == 204, response.status
    assert parse_qs(urlsplit(response.url).query)["collectionKey"] == [",".join(keys)]
    assert response.request.header_value("x-xotero-csrf")
    assert response.request.header_value("if-unmodified-since-version") is None
    assert int(response.headers["last-modified-version"]) == version + 1
    expect(row).to_have_count(0)
    deleted = web_get(
        page, url.removesuffix("/collections") + f"/deleted?since={version}", "include"
    )
    assert sorted(deleted["collections"]) == sorted(keys)
    remaining = web_get(page, url, "include")
    assert set(keys).isdisjoint(entry["key"] for entry in remaining)


def check_group_collections(browser: Browser, api_origin: str) -> None:
    viewer = sign_in_group_user(browser, api_origin, "viewer", 303)
    node = viewer.locator('[role="treeitem"][data-key="g910"]')
    node.click()
    expect(viewer.get_by_text("Read-only book", exact=True).first).to_be_visible()
    node.hover()
    expect(node.get_by_title("Add Collection", exact=True)).to_have_count(0)
    viewer.context.close()

    page = sign_in_group_user(browser, api_origin, "owner", 202)
    url = api_origin + "/xotero/web/api/groups/910/collections"
    tree = page.get_by_role("navigation", name="collection tree")
    group = tree.locator('[role="treeitem"][data-key="g910"]')
    group.click()
    expect(page.get_by_text("Read-only book", exact=True).first).to_be_visible()

    def submit_name(name: str, parent: str | bool) -> dict:
        field = tree.get_by_role("textbox", name="New Collection")
        field.fill(name)
        with page.expect_response(
            lambda r: r.request.method == "POST" and r.url.partition("?")[0] == url
        ) as posted:
            field.press("Enter")
        response = posted.value
        assert response.status == 200, response.status
        batch = response.json()
        assert not batch["failed"] and set(batch["successful"]) == {"0"}
        created = batch["successful"]["0"]
        assert created["data"]["name"] == name
        assert created["data"]["parentCollection"] == parent
        return created

    group.hover()
    group.get_by_title("Add Collection", exact=True).click()
    root = submit_name("Shared papers", False)
    key = root["key"]
    parent = tree.locator(f'[role="treeitem"][data-collection-key="{key}"]')
    parent.get_by_text("Shared papers", exact=True).dblclick()
    title = tree.get_by_role("textbox", name="Rename Collection")
    title.fill("Shared books")
    with page.expect_response(
        lambda r: (
            r.request.method == "PATCH" and r.url.partition("?")[0] == url + "/" + key
        )
    ) as renamed:
        title.press("Enter")
    assert renamed.value.status == 204, renamed.value.status
    assert renamed.value.request.header_value("if-unmodified-since-version") == str(
        root["version"]
    )
    expect(parent.get_by_text("Shared books", exact=True)).to_be_visible()
    parent.hover()
    parent.get_by_title("More", exact=True).click()
    page.get_by_text("New Subcollection", exact=True).filter(visible=True).click()
    child = submit_name("First editions", key)
    keys = [key, child["key"]]

    def open_group() -> Locator:
        if group.get_attribute("aria-expanded") == "false":
            group.get_by_title("Expand", exact=True).click()
        return tree.locator(f'[id="{group.get_attribute("aria-owns")}"]')

    def check_tree() -> None:
        page.reload()
        open_group()
        expect(parent.get_by_text("Shared books", exact=True)).to_be_visible()
        if parent.get_attribute("aria-expanded") == "false":
            parent.get_by_title("Expand", exact=True).click()
        nested = tree.locator(f'[id="{parent.get_attribute("aria-owns")}"]')
        expect(nested.get_by_text("First editions", exact=True)).to_be_visible()

    def move_child(destination: str | bool, version: int) -> int:
        child_key = child["key"]
        node = tree.locator(f'[role="treeitem"][data-collection-key="{child_key}"]')
        node.hover()
        node.get_by_title("More", exact=True).click()
        page.get_by_text("Move Collection", exact=True).filter(visible=True).click()
        picker = page.get_by_role("dialog", name="Select Collection")
        library = picker.locator('[role="treeitem"][data-key="g910"]')
        if destination:
            if library.get_attribute("aria-expanded") == "false":
                library.get_by_title("Expand", exact=True).click()
            picker.locator(f'[data-collection-key="{destination}"]').click()
        else:
            library.click()
        child_url = url + "/" + child_key
        with page.expect_response(
            lambda r: (
                r.request.method == "PATCH" and r.url.partition("?")[0] == child_url
            )
        ) as moved:
            picker.get_by_role("button", name="Move", exact=True).click()
        response = moved.value
        assert response.status == 204, response.status
        assert response.request.post_data_json == {"parentCollection": destination}
        assert response.request.header_value("if-unmodified-since-version") == str(
            version
        )
        expect(picker).to_have_count(0)
        saved = web_get(page, child_url, "include")
        assert saved["version"] == int(response.headers["last-modified-version"])
        assert saved["data"]["parentCollection"] == destination
        return saved["version"]

    def change_trash(deleted: int, version: int) -> int:
        if deleted:
            parent.click()
            parent.hover()
            parent.get_by_title("More", exact=True).click()
            action = page.get_by_text("Delete", exact=True).filter(visible=True)
        else:
            page.locator(f'[role="row"][data-key="{key}"]').click()
            action = page.get_by_title("Restore to Library", exact=True)
        with page.expect_response(
            lambda r: r.request.method == "POST" and r.url.partition("?")[0] == url
        ) as saved:
            action.click()
        response = saved.value
        assert response.status == 200, response.status
        assert response.request.post_data_json == [
            {"key": k, "deleted": deleted} for k in keys
        ]
        assert response.request.header_value("if-unmodified-since-version") == str(
            version
        )
        assert response.json()["success"] == {"0": key, "1": child["key"]}
        if deleted:
            expect(parent).to_have_count(0)
            open_group().get_by_role("treeitem", name="Trash", exact=True).click()
        return int(response.headers["last-modified-version"])

    check_tree()
    top = move_child(False, child["version"])
    nested = move_child(key, top)
    check_tree()
    trashed = change_trash(1, nested)
    restored = change_trash(0, trashed)
    check_tree()
    trashed = change_trash(1, restored)
    delete_permanently(page, url, keys, trashed)


def check_personal_collection(browser: Browser, api_origin: str) -> None:
    version = int(
        sql(f"""
        insert into object (library_id, kind, key, version, data)
        select library_id, 'collection', '{KEY}', version, jsonb_build_object(
            'key', '{KEY}', 'version', version, 'name', '{NAME}', 'parentCollection', false)
        from personal_libraries join library on library_id = id where user_id = 101
        returning version
        """)
    )
    url = api_origin + "/xotero/web/api/users/101/collections"
    page = browser.new_page(service_workers="block")
    page.goto(UI_ORIGIN)
    page.get_by_role("button", name="Sign in").click()
    node = page.locator(f'[role="treeitem"][data-collection-key="{KEY}"]')
    node.get_by_text(NAME, exact=True).click()
    node.hover()
    node.get_by_title("More", exact=True).click()
    with page.expect_response(
        lambda r: r.request.method == "POST" and r.url.partition("?")[0] == url
    ) as saved:
        page.get_by_text("Delete", exact=True).filter(visible=True).click()
    response = saved.value
    assert response.status == 200, (response.status, response.text())
    assert response.request.post_data_json == [{"key": KEY, "deleted": 1}]
    assert response.json()["success"] == {"0": KEY}, response.text()
    assert response.headers["last-modified-version"] == str(version + 1)
    expect(node).to_have_count(0)
    with page.expect_response(
        lambda r: r.request.method == "GET" and r.url.partition("?")[0] == url
    ) as listing:
        page.reload()
    assert listing.value.ok, listing.value.status
    regular = [
        row["key"] for row in listing.value.json() if not row["data"].get("deleted")
    ]
    assert "WEBCLL23" in regular and KEY not in regular, regular
    library = page.get_by_role("treeitem", name="My Library", exact=True)
    if library.get_attribute("aria-expanded") == "false":
        library.get_by_title("Expand", exact=True).click()
    expect(page.locator('[data-collection-key="WEBCLL23"]').first).to_be_visible()
    expect(node).to_have_count(0)
    stored = json.loads(
        sql(f"""
        select jsonb_build_array(o.version, l.version, o.deleted, o.data->>'name')
        from object o join personal_libraries using (library_id) join library l on l.id=o.library_id
        where user_id=101 and o.kind='collection' and o.key='{KEY}'
        """)
    )
    assert stored == [version + 1, version + 1, True, NAME], stored
    tree = page.get_by_role("navigation", name="collection tree")
    tree.get_by_role("treeitem", name="Trash", exact=True).click()
    delete_permanently(page, url, [KEY], version + 1)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        if sys.argv[2:] == ["--group"]:
            check_group_collections(browser, sys.argv[1])
        else:
            check_personal_collection(browser, sys.argv[1])
        browser.close()
