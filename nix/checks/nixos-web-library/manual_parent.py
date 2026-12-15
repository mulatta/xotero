import json
import subprocess
import sys
import tempfile

from credentials import api_url
from group_navigation import sign_in_group_user
from guest_sql import sql
from item_links import pick_book
from origin_links import launch_browser, web_get
from playwright.sync_api import Locator, Page, expect, sync_playwright

ATTACHMENT = "PARENTF2"
LINK = "PARENTW2"
TARGET = "PARENTT2"
SOURCE_LIST = "PARSET22"
DEST_LIST = "PARSET33"

URL = "https://papers.example.test/article"
ACCESSED = "2025-01-02T03:04:05Z"


def seed(library_id: int) -> None:
    payload = f"Study text {library_id}"
    blob = f"manual-parent-{library_id}.txt"
    subprocess.run(
        ["aws", "s3", "cp", "-", f"s3://zotero/{blob}"],
        input=payload.encode(),
        check=True,
    )
    sql(f"""
        insert into object (library_id, kind, key, version, data)
        select id, 'collection', key, version, jsonb_build_object(
            'key', key, 'version', version, 'name', name, 'parentCollection', false)
        from library cross join (values
            ('{SOURCE_LIST}', 'Original set'), ('{DEST_LIST}', 'Destination {library_id}')
        ) sets(key, name)
        where id = {library_id};

        insert into object (library_id, kind, key, version, data)
        select id, 'item', key, version, jsonb_build_object(
            'key', key, 'version', version, 'tags', '[]'::jsonb,
            'collections', jsonb_build_array(collection)) || fields
        from library cross join (values
            ('{TARGET}', '{DEST_LIST}', jsonb_build_object(
                'itemType', 'book', 'title', 'A parent book', 'creators', '[]'::jsonb)),
            ('{ATTACHMENT}', '{SOURCE_LIST}', jsonb_build_object(
                'itemType', 'attachment', 'title', 'article.txt', 'filename', 'article.txt',
                'contentType', 'text/plain', 'accessDate', '{ACCESSED}',
                'linkMode', 'imported_file', 'md5', md5('{payload}'))),
            ('{LINK}', '{SOURCE_LIST}', jsonb_build_object(
                'itemType', 'attachment', 'title', 'Online article', 'url', '{URL}',
                'accessDate', '{ACCESSED}', 'linkMode', 'linked_url'))
        ) fixture(key, collection, fields)
        where id = {library_id};

        insert into file (library_id, item_key, md5, blob_md5, filename, filesize,
                          mtime, version, blob_key)
        select id, '{ATTACHMENT}', md5('{payload}'), md5('{payload}'), 'article.txt',
               {len(payload)}, 1, version, '{blob}'
        from library where id = {library_id};
    """)


def select_attachment(page: Page, library: str, key: str) -> Locator:
    page.locator(f'[role="treeitem"][data-key="{library}"]').click()
    page.locator(f'[role="row"][data-key="{key}"]').click()
    return page.get_by_role("toolbar", name="items toolbar").get_by_role(
        "button", name="More", exact=True
    )


def change_parent(
    page: Page, parent: str, title: str, library: str, library_id: int
) -> Locator:
    page.reload()
    if parent == TARGET:
        tree = page.get_by_role("navigation", name="collection tree")
        current = tree.locator(f'[role="treeitem"][data-key="{library}"]')
        expect(current).to_be_visible()
        expect(current).to_have_attribute("aria-expanded", "true")
        tree.get_by_role(
            "treeitem", name=f"Destination {library_id}", exact=True
        ).click()
    page.locator(f'[role="row"][data-key="{parent}"]').click()
    page.get_by_role("tab", name="Attachments", exact=True).click()
    pane = page.get_by_role("tabpanel", name="Attachments", exact=True)
    pane.get_by_text(title, exact=True).hover()
    pane.get_by_title("Attachment Options").click()
    page.get_by_role("menuitem", name="Change Parent Item").click()
    dialog = page.get_by_role("dialog", name="Change Parent Item")
    expect(dialog).to_be_visible()
    return dialog


def close(page: Page, dialog: Locator) -> None:
    expect(dialog).to_be_hidden()
    expect(page.locator(".modal-backdrop.loading")).to_have_count(0)


def check_file(page: Page, items: str, library_id: int) -> None:
    url = web_get(
        page, f"{items}/{ATTACHMENT}/file/view/url", "include", json_body=False
    )
    assert web_get(page, url, "omit", json_body=False) == f"Study text {library_id}"


def other_library(library_id: int) -> str:
    return sql(f"""
        select jsonb_agg(to_jsonb(o) order by library_id, key)
        from object o where library_id <> {library_id} and kind = 'item'
        and key in ('{ATTACHMENT}', '{LINK}', '{TARGET}')
    """)


def check_parent(
    page: Page, items: str, library: str, library_id: int, key: str
) -> None:
    web = key == LINK
    title = "Online article" if web else "article.txt"

    def item(item_key: str) -> dict:
        data = web_get(page, f"{items}/{item_key}", "include")["data"]
        stored = json.loads(
            sql(f"""
                select data from object where library_id = {library_id}
                and kind = 'item' and key = '{item_key}'
            """)
        )
        for field in (
            "version",
            "title",
            "itemType",
            "collections",
            "parentItem",
            "url",
            "accessDate",
            "md5",
            "filename",
            "linkMode",
        ):
            assert data.get(field) == stored.get(field), (
                field,
                data.get(field),
                stored.get(field),
            )
        return data

    before = other_library(library_id)

    def child() -> dict:
        assert other_library(library_id) == before
        data = item(key)
        assert data["title"] == title
        assert data["accessDate"] == ACCESSED
        if web:
            assert data["linkMode"] == "linked_url"
            assert data["url"] == URL
        else:
            assert data["linkMode"] == "imported_file"
            assert data["filename"] == title
        return data

    select_attachment(page, library, key).click()
    page.get_by_role("menuitem", name="Create Parent Item").click()
    dialog = page.get_by_role("dialog", name="Create Parent Item")
    dialog.get_by_role("button", name="Manual Entry").click()
    close(page, dialog)
    created = child()
    parent = created["parentItem"]
    assert not created.get("collections")
    data = item(parent)
    assert data["collections"] == [SOURCE_LIST]
    if web:
        assert data["itemType"] == "webpage" and data["title"] == title
        assert data["url"] == URL and data["accessDate"] == ACCESSED
    else:
        assert data["itemType"] == "document" and data["title"] == "article"
        assert not data.get("url") and not data.get("accessDate")

    dialog = change_parent(page, parent, title, library, library_id)
    pick_book(page, dialog, items, "A parent book")
    dialog.get_by_role("button", name="Select", exact=True).click()
    close(page, dialog)
    moved = child()
    assert moved["parentItem"] == TARGET and not moved.get("collections")
    assert moved["version"] > created["version"]
    assert not web_get(page, f"{items}/{parent}/children", "include")

    dialog = change_parent(page, TARGET, title, library, library_id)
    standalone = dialog.get_by_role("button", name="Convert to Standalone Attachment")
    if web:
        expect(standalone).to_have_count(0)
        page.keyboard.press("Escape")
    else:
        standalone.click()
    close(page, dialog)
    after = child()
    if web:
        assert after == moved
    else:
        assert not after.get("parentItem") and after["collections"] == [DEST_LIST]
        assert after["version"] > moved["version"]
        assert created["md5"] == moved["md5"] == after["md5"]
        page.reload()
        expect(page.locator(f'[role="row"][data-key="{key}"]')).to_be_visible()


if __name__ == "__main__":
    api_origin = sys.argv[1]
    group = "--group" in sys.argv
    if group:
        library_id, library, scope, actor, user = (
            100,
            "g910",
            "groups/910",
            "owner",
            202,
        )
    else:
        library_id = int(
            sql("select library_id from personal_libraries where user_id=101")
        )
        library, scope, actor, user = "u101", "users/101", "reader", 101

    seed(library_id)
    if not group:
        seed(22)
    with sync_playwright() as p, tempfile.TemporaryDirectory() as d:
        browser = launch_browser(p, d)
        items = f"{api_url(api_origin)}/{scope}/items"
        if group:
            viewer = sign_in_group_user(browser, api_origin, "viewer", 303)
            select_attachment(viewer, library, ATTACHMENT).click()
            expect(viewer.get_by_role("menuitem", name="View File")).to_be_visible()
            expect(
                viewer.get_by_role("menuitem", name="Create Parent Item")
            ).to_have_count(0)
            viewer.context.close()
        page = sign_in_group_user(browser, api_origin, actor, user)
        check_file(page, items, library_id)
        check_parent(page, items, library, library_id, ATTACHMENT)
        check_file(page, items, library_id)
        check_parent(page, items, library, library_id, LINK)
        browser.close()
