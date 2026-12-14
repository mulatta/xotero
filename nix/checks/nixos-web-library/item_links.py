import json
import sys
import tempfile
from urllib.parse import parse_qs, urlsplit

from credentials import api_url
from group_navigation import sign_in_group_user
from guest_sql import sql
from origin_links import launch_browser, web_get
from playwright.sync_api import Locator, Page, Response, expect, sync_playwright

BOOK = "BRANCK22"
REFERENCE = "SRCPQR22"


def seed(library_id: int, library: str) -> None:
    sql(f"""
        insert into object (library_id, kind, key, version, data)
        select id, 'item', key, version, jsonb_build_object(
            'key', key, 'version', version, 'itemType', 'book', 'title', title,
            'creators', '[]'::jsonb, 'tags', '[]'::jsonb, 'relations', '{{}}'::jsonb)
        from library cross join (values
            ('{BOOK}', 'Book in {library}'), ('{REFERENCE}', 'Reference in {library}')
        ) fixture(key, title) where id = {library_id}
    """)


def other_books(library_id: int) -> str:
    return sql(f"""
        select jsonb_agg(to_jsonb(o) order by library_id, key)
        from object o where library_id <> {library_id} and kind = 'item'
        and (key in ('{BOOK}', '{REFERENCE}') or data->>'parentItem'='{BOOK}')
    """)


def open_book(page: Page, library: str) -> None:
    page.locator(f'[role="treeitem"][data-key="{library}"]').click()
    page.locator(f'[role="row"][data-key="{BOOK}"]').get_by_text(
        f"Book in {library}", exact=True
    ).click()


def open_tab(page: Page, name: str) -> Locator:
    page.get_by_role("tab", name=name, exact=True).click()
    return page.get_by_role("tabpanel", name=name, exact=True)


def pick_book(page: Page, dialog: Locator, items: str, title: str) -> None:
    with page.expect_response(
        lambda r: (
            r.url.startswith(items + "/top?")
            and parse_qs(urlsplit(r.url).query).get("q") == [title]
        )
    ) as results:
        dialog.locator('input[type="search"]').fill(title)
    assert results.value.status == 200
    expect(dialog.locator('[role="row"][data-key]')).to_have_count(1)
    dialog.get_by_text(title, exact=True).click()


def check_links(page: Page, api_origin: str, library_id: int, group: bool) -> None:
    library, scope = ("g909", "groups/909") if group else ("u101", "users/101")
    items = f"{api_url(api_origin)}/{scope}/items"
    link = f"https://papers.example.test/{library}"
    title = f"Online source {library}"

    def posted(response: Response) -> bool:
        return (
            response.request.method == "POST"
            and response.url.partition("?")[0] == items
        )

    def check_relations(source: str, target: str | None) -> None:
        item = web_get(page, f"{items}/{source}", "include")["data"]
        stored = json.loads(
            sql(
                f"select data from object where library_id = {library_id} "
                f"and kind = 'item' and key = '{source}'"
            )
        )
        assert item["version"] == stored["version"]
        expected = f"http://zotero.org/{scope}/items/{target}" if target else []
        for book in (item, stored):
            assert book["relations"].get("dc:relation", []) == expected

    before = other_books(library_id)
    open_book(page, library)
    pane = open_tab(page, "Attachments")
    if group:
        expect(pane.locator('input[type="file"]')).to_have_count(0)
    pane.get_by_role("button", name="Add Linked URL").click()
    pane.get_by_label("Link", exact=True).fill(link)
    pane.get_by_label("Title", exact=True).fill(title)
    with page.expect_response(posted) as created:
        pane.get_by_role("button", name="Add", exact=True).click()
    assert created.value.status == 200
    [attachment] = created.value.json()["successful"].values()
    expect(pane.get_by_text(title, exact=True)).to_be_visible()
    page.reload()
    pane = open_tab(page, "Attachments")
    expect(pane.get_by_text(title, exact=True)).to_be_visible()
    [child] = web_get(page, f"{items}/{BOOK}/children", "include")
    assert child["key"] == attachment["key"]
    stored = json.loads(
        sql(f"""
            select data from object where library_id = {library_id}
            and kind = 'item' and data->>'parentItem' = '{BOOK}'
        """)
    )
    for data in (child["data"], stored):
        assert data["key"] == attachment["key"] and data["itemType"] == "attachment"
        assert data["linkMode"] == "linked_url" and data["parentItem"] == BOOK
        assert data["url"] == link and data["title"] == title
    uploads = sql(f"""
        select item_key from file
        where library_id = {library_id} and item_key = '{child["key"]}'
        union all
        select item_key from pending_uploads
        where library_id = {library_id} and item_key = '{child["key"]}'
    """)
    assert not uploads
    assert other_books(library_id) == before

    related = open_tab(page, "Related")
    related.get_by_role("button", name="Add Related Item").click()
    dialog = page.get_by_role("dialog", name="Add Related Items")
    reference = f"Reference in {library}"
    pick_book(page, dialog, items, reference)
    with page.expect_response(posted) as connected:
        dialog.get_by_role("button", name="Add", exact=True).click()
    assert connected.value.status == 200
    assert {item["key"] for item in connected.value.json()["successful"].values()} == {
        BOOK,
        REFERENCE,
    }
    expect(related.get_by_text(reference, exact=True)).to_be_visible()
    check_relations(BOOK, REFERENCE)
    check_relations(REFERENCE, BOOK)
    assert other_books(library_id) == before

    page.reload()
    related = open_tab(page, "Related")
    related.get_by_text(reference, exact=True).click()
    expect(page.locator(f'[role="row"][data-key="{REFERENCE}"]')).to_have_attribute(
        "aria-selected", "true"
    )
    related = open_tab(page, "Related")
    expect(related.get_by_text(f"Book in {library}", exact=True)).to_be_visible()

    def patched(response: Response, key: str) -> bool:
        return (
            response.request.method == "PATCH"
            and response.url.partition("?")[0] == f"{items}/{key}"
        )

    with (
        page.expect_response(lambda r: patched(r, BOOK)) as left,
        page.expect_response(lambda r: patched(r, REFERENCE)) as right,
    ):
        related.get_by_role("button", name="remove related").click()
    assert left.value.status == right.value.status == 204
    expect(related.get_by_text(f"Book in {library}", exact=True)).to_have_count(0)
    check_relations(BOOK, None)
    check_relations(REFERENCE, None)
    assert other_books(library_id) == before


if __name__ == "__main__":
    api_origin = sys.argv[1]
    group = "--group" in sys.argv
    library_id = (
        99
        if group
        else int(sql("select library_id from personal_libraries where user_id=101"))
    )
    seed(library_id, "g909" if group else "u101")
    if group:
        sql(
            "insert into group_memberships (group_id, user_id, role) "
            "values (909, 101, 'member')"
        )
        seed(100, "g910")
    else:
        seed(22, "u202")
    with sync_playwright() as playwright, tempfile.TemporaryDirectory() as directory:
        browser = launch_browser(playwright, directory)
        reader = sign_in_group_user(browser, api_origin, "reader", 101)
        check_links(reader, api_origin, library_id, group)
        if group:
            viewer = sign_in_group_user(browser, api_origin, "viewer", 303)
            open_book(viewer, "g910")
            for tab, button, empty in (
                ("Attachments", "Add Linked URL", "0 attachments"),
                ("Related", "Add Related Item", "0 related items"),
            ):
                pane = open_tab(viewer, tab)
                expect(pane.get_by_text(empty, exact=True)).to_be_visible()
                expect(pane.get_by_role("button", name=button)).to_have_count(0)
        browser.close()
