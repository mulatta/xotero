import json
import re
import subprocess
import sys
import tempfile
from urllib.parse import quote

from playwright.sync_api import (
    Locator,
    Page,
    Request,
    Response,
    expect,
    sync_playwright,
)

from origin_links import (
    UI_ORIGIN,
    NetworkResponse,
    launch_browser,
    matches_search,
    response_record,
)

ITEMS_PATH = "/xotero/web/api/users/101/items"


def _fill_identifier(page: Page, identifier: str) -> Locator:
    add = page.get_by_role("button", name="Add By Identifier")
    field = page.get_by_role("dialog", name="Add By Identifier").get_by_role("textbox")
    add.click()
    field.fill(identifier)
    return field


def _save_isbn(page: Page, api_origin: str, isbn: str, fields: dict[str, str]) -> dict:
    service_url = "https://translation.example.test/search"
    field = _fill_identifier(page, isbn)

    def matches_write(request: Request) -> bool:
        return (
            request.method == "POST"
            and request.url.split("?", 1)[0] == api_origin + ITEMS_PATH
        )

    with page.expect_response(lambda r: matches_write(r.request)) as write:
        with page.expect_response(
            lambda r: r.url == service_url and r.request.method == "POST"
        ) as lookup:
            field.press("Enter")
        assert lookup.value.request.post_data == isbn
        if lookup.value.status != 200:
            alert = (
                "Zotero could not recognize the specified identifier. "
                "Please verify the identifier and try again."
            )
            expect(page.get_by_role("listitem").filter(has_text=alert)).to_be_visible()
            assert not any(matches_write(request) for request in page.requests())
            raise AssertionError(
                f"{lookup.value.url} returned {lookup.value.status}. "
                f"Visible alert: {alert} No personal item POST."
            )
        translated = lookup.value.json()
        assert len(translated) == 1, translated
        assert {name: translated[0].get(name) for name in fields} == fields, translated

    assert write.value.ok, write.value.status
    batch = write.value.json()
    assert not batch["failed"] and not batch["unchanged"], batch
    assert set(batch["successful"]) == {"0"}, batch
    item = batch["successful"]["0"]
    assert {name: item["data"].get(name) for name in fields} == fields, item
    return item


def _add_identifier(
    page: Page, api_origin: str, identifier: str, article: str, item_type: str
) -> dict:
    service_url = "https://translation.example.test/search"
    field = _fill_identifier(page, identifier)
    with (
        page.expect_response(
            lambda r: (
                r.request.method == "POST"
                and r.url.split("?")[0] == api_origin + ITEMS_PATH
            )
        ) as write,
        page.expect_response(service_url) as lookup,
    ):
        field.press("Enter")
    assert lookup.value.request.post_data == identifier.removeprefix("arXiv:")
    assert lookup.value.status == 200, lookup.value.status
    assert lookup.value.json()[0]["title"] == article
    assert write.value.ok, write.value.status
    batch = write.value.json()
    assert not batch["failed"] and set(batch["successful"]) == {"0"}, batch
    item = batch["successful"]["0"]
    assert item["data"]["itemType"] == item_type
    assert item["data"]["title"] == article
    page.reload()
    row = page.locator(f'[role="row"][data-key="{item["key"]}"]')
    expect(row.get_by_text(article, exact=True)).to_be_visible()
    return item["data"]


def check_pmid(api_origin: str) -> None:
    network: list[NetworkResponse] = []

    def record(response: Response) -> None:
        entry = response_record(response)
        if entry is not None:
            network.append(entry)

    service_url = "https://translation.example.test/search"
    article = "Local identifier lookup article"
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        context = browser.new_context(service_workers="block")
        page = context.new_page()
        page.goto(UI_ORIGIN + "/")
        page.get_by_role("button", name="Sign in").click()
        add = page.get_by_role("button", name="Add By Identifier")
        field = page.get_by_role("dialog", name="Add By Identifier").get_by_role(
            "textbox"
        )
        context.on("response", record)
        add.click()
        field.fill("12345672")
        with page.expect_response(service_url) as missing:
            field.press("Enter")
        assert missing.value.request.post_data == "12345672"
        assert missing.value.status == 501, missing.value.status
        expect(
            page.get_by_role("listitem").filter(
                has_text="Zotero could not recognize the specified identifier. "
                "Please verify the identifier and try again.",
            )
        ).to_be_visible()
        assert not any(
            r["method"] == "POST" and r["path"] == ITEMS_PATH for r in network
        )
        page.reload()
        _add_identifier(page, api_origin, "12345671", article, "journalArticle")
        browser.close()


def check_isbn(api_origin: str) -> None:
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        page = browser.new_page(service_workers="block")
        page.goto(UI_ORIGIN)
        page.get_by_role("button", name="Sign in").click()

        isbn = "9780000000019"
        title = "Local ISBN book"
        fields = {"itemType": "book", "title": title, "ISBN": isbn}
        book = _save_isbn(page, api_origin, isbn, fields)
        key, version = book["key"], book["version"]
        assert isinstance(key, str) and key, book
        assert isinstance(version, int) and version > 0, book

        library = page.locator("#zotero-web-library")
        search_input = library.locator('input.search-input[type="search"]')
        search_path = f"/reader/search/{quote(title, safe='')}/titleCreatorYear"
        search_url = re.escape(UI_ORIGIN + search_path)
        with page.expect_response(
            lambda r: matches_search(
                r, api_origin, ITEMS_PATH, title, "titleCreatorYear"
            )
        ) as title_search:
            search_input.fill(title)
        assert title_search.value.ok, title_search.value.status
        expect(page).to_have_url(re.compile(search_url + r"(?:/|$)"))
        with page.expect_response(
            lambda r: matches_search(
                r, api_origin, ITEMS_PATH, title, "titleCreatorYear"
            )
        ) as reloaded_search:
            document = page.reload()
        assert document is not None and document.ok
        result = reloaded_search.value
        assert result.ok, (result.url, result.status, result.text())
        items = result.json()
        assert len(items) == 1, items
        saved = items[0]
        assert saved["key"] == key and saved["version"] == version, saved
        assert {name: saved["data"].get(name) for name in fields} == fields, saved
        row = library.locator(f'[role="row"][data-key="{key}"]')
        expect(row.get_by_text(title, exact=True)).to_be_visible()
        print(json.dumps({"apiOrigin": api_origin, "key": key, "version": version}))
        browser.close()


def check_doi_arxiv(api_origin: str) -> None:
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        page = browser.new_page(service_workers="block")
        page.goto(UI_ORIGIN)
        page.get_by_role("button", name="Sign in").click()
        doi = "10.1234/local-fixture"
        unit = "identifier-translation.service"
        service_url = "https://translation.example.test/search"
        subprocess.run(["systemctl", "stop", unit], check=True)
        try:
            field = _fill_identifier(page, doi)
            with page.expect_event(
                "requestfailed",
                lambda request: request.url == service_url and request.method == "POST",
            ) as failed:
                field.press("Enter")
            assert failed.value.post_data == doi
            notice = page.get_by_role("listitem").filter(
                has_text="An error occurred while looking up the specified identifier. "
                "Please try again later."
            )
            expect(notice).to_be_visible()
            expect(notice.get_by_role("banner")).to_have_text("Error")
            assert not any(
                request.method == "POST"
                and request.url.partition("?")[0] == api_origin + ITEMS_PATH
                for request in page.requests()
            )
        finally:
            subprocess.run(["systemctl", "start", unit], check=True)
        subprocess.run(
            [
                "curl",
                "-sS",
                "--retry",
                "5",
                "--retry-connrefused",
                "-o",
                "/dev/null",
                "http://127.0.0.1:1971/",
            ],
            check=True,
        )
        page.reload()
        journal = _add_identifier(
            page, api_origin, doi, "Local DOI article", "journalArticle"
        )
        assert journal["DOI"] == doi, journal
        preprint = _add_identifier(
            page, api_origin, "arXiv:2401.00001", "Local preprint", "preprint"
        )
        assert preprint["url"] == "https://arxiv.org/abs/2401.00001", preprint
        browser.close()


if __name__ == "__main__":
    scenarios = {
        "--identifier": check_pmid,
        "--isbn": check_isbn,
        "--doi-arxiv": check_doi_arxiv,
    }
    scenarios[sys.argv[1]](sys.argv[2])
