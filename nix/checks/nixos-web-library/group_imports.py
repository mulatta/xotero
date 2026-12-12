import json
import sys
import tempfile
from urllib.parse import parse_qs, urlsplit

from file_import import IMPORT_URL, import_ris
from group_navigation import sign_in_group_user
from guest_sql import sql
from identifiers import SEARCH_URL, add_doi_arxiv, add_identifier
from origin_links import CREDENTIALS, launch_browser
from playwright.sync_api import Request, expect, sync_playwright


def items() -> dict:
    rows = sql("""
        select coalesce(jsonb_object_agg(o.key, to_jsonb(o)), '{}')
        from object o join groups using (library_id)
        where groups.id = 910 and o.kind = 'item'
    """)
    return json.loads(rows)


def other_items() -> str:
    return sql("""
        select jsonb_agg(to_jsonb(o) order by o.library_id, o.key)
        from object o
        where o.kind = 'item'
          and o.library_id <> (select library_id from groups where id = 910)
    """)


def check_imports(api_origin: str) -> None:
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        viewer = sign_in_group_user(browser, api_origin, "viewer", 303)
        viewer.locator('[role="treeitem"][data-key="g910"]').click()
        expect(
            viewer.locator('[role="row"][data-key="GRPBQQK2"]').get_by_text(
                "Read-only book", exact=True
            )
        ).to_be_visible()
        expect(viewer.get_by_role("button", name="Add By Identifier")).to_have_count(0)
        expect(
            viewer.get_by_title("Import from a File (BibTeX, RIS, etc.)", exact=True)
        ).to_have_count(0)
        viewer.context.close()
        page = sign_in_group_user(browser, api_origin, "owner", 202)
        group = page.locator('[role="treeitem"][data-key="g910"]')
        group.click()
        if group.get_attribute("aria-expanded") == "false":
            group.get_by_title("Expand", exact=True).click()
        page.get_by_role("treeitem", name="Field library", exact=True).click()
        endpoint = f"{api_origin}/xotero/web/api/groups/910/items"
        others = other_items()
        before = items()
        writes: list[Request] = []

        def record(request: Request) -> None:
            if request.method in {"GET", "HEAD", "OPTIONS"}:
                return
            if request.method == "POST" and request.url in {SEARCH_URL, IMPORT_URL}:
                return
            writes.append(request)

        page.on("request", record)
        journal, preprint = add_doi_arxiv(page, endpoint)
        article = add_identifier(
            page,
            endpoint,
            "12345671",
            "Local identifier lookup article",
            "journalArticle",
        )
        isbn = "9780000000019"
        monograph = add_identifier(page, endpoint, isbn, "Local ISBN book", "book")
        assert monograph["ISBN"] == isbn
        book = import_ris(page, endpoint)
        after = items()
        saved = [journal, preprint, article, monograph, book]
        assert len(after) == len(before) + len(saved)
        assert len(writes) == len(saved), len(writes)
        for request, item in zip(writes, saved, strict=True):
            assert (
                request.method == "POST" and request.url.partition("?")[0] == endpoint
            )
            assert "key" not in parse_qs(
                urlsplit(request.url).query, keep_blank_values=True
            )
            headers = request.all_headers()
            assert (CREDENTIALS & headers.keys()) == {"cookie", "x-xotero-csrf"}
            assert (
                "__Host-xotero-session=" in headers["cookie"]
                and headers["x-xotero-csrf"]
            )
            records = request.post_data_json
            assert isinstance(records, list)
            (posted,) = records
            assert posted["title"] == item["title"]
            assert posted["collections"] == item["collections"]
            assert item["collections"] == ["LQQKUP22"]
            key = item["key"]
            assert key not in before
            stored = after.pop(key)
            assert stored["created_by_user_id"] == 202
            assert stored["version"] == item["version"]
            for field in ("key", "title", "itemType", "collections", "version"):
                assert stored["data"][field] == item[field], (field, key)
        assert after == before
        assert other_items() == others
        browser.close()


if __name__ == "__main__":
    check_imports(sys.argv[1])
