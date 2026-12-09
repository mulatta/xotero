import subprocess
import sys
import tempfile

from origin_links import UI_ORIGIN, launch_browser
from playwright.sync_api import FileChooser, Page, Response, expect, sync_playwright

IMPORT_URL = "https://translation.example.test/import"
TITLE = "Local RIS import book"
RIS = f"TY  - BOOK\r\nTI  - {TITLE}\r\nER  -\r\n".encode()
INVALID = b"This plain text is not a bibliographic record."


def choose_file(page: Page) -> FileChooser:
    with page.expect_file_chooser() as chooser:
        page.locator(
            'input[type="file"][title="Import from a File (BibTeX, RIS, etc.)"]'
        ).click()
    return chooser.value


def check_translation(response: Response, payload: bytes, status: int) -> None:
    assert response.request.method == "POST"
    assert response.request.post_data_buffer == payload
    assert response.request.header_value("origin") == UI_ORIGIN
    assert response.header_value("access-control-allow-origin") == UI_ORIGIN
    assert response.status == status, response.status


def check_file_import(api_origin: str) -> None:
    items_url = api_origin + "/xotero/web/api/users/101/items"
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        page = browser.new_context(service_workers="block").new_page()
        page.goto(UI_ORIGIN)
        with page.expect_response(
            lambda response: (
                response.request.method == "GET"
                and response.url.partition("?")[0] in {items_url, items_url + "/top"}
                and response.ok
            )
        ):
            page.get_by_role("button", name="Sign in").click()
        writes: list[str] = []
        page.on(
            "request",
            lambda request: (
                writes.append(request.url) if request.method == "POST" else None
            ),
        )

        unit = "identifier-translation.service"
        subprocess.run(["systemctl", "stop", unit], check=True)
        try:
            with page.expect_event(
                "requestfailed",
                lambda request: request.url == IMPORT_URL and request.method == "POST",
            ) as failed:
                choose_file(page).set_files(
                    {"name": "book.ris", "mimeType": "text/plain", "buffer": RIS}
                )
            assert failed.value.post_data_buffer == RIS
            notice = page.get_by_role("listitem").filter(
                has_text="Unable to communicate with Zotero servers. "
                "Please check your connection and try again."
            )
            expect(notice).to_be_visible()
            expect(notice.get_by_role("banner")).to_have_text("Error")
            assert writes == [IMPORT_URL], writes
            expect(page.get_by_text(TITLE, exact=True)).to_have_count(0)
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

        invalid_file = choose_file(page)
        with page.expect_response(IMPORT_URL) as invalid:
            invalid_file.set_files(
                {"name": "invalid.ris", "mimeType": "text/plain", "buffer": INVALID}
            )
        check_translation(invalid.value, INVALID, 500)
        notice = page.get_by_role("listitem").filter(
            has_text="No suitable translators found"
        )
        expect(notice).to_be_visible()
        expect(notice.get_by_role("banner")).to_have_text("Error")
        assert writes == [IMPORT_URL, IMPORT_URL], writes

        with (
            page.expect_response(IMPORT_URL) as translation,
            page.expect_response(
                lambda response: (
                    response.request.method == "POST"
                    and response.url.split("?")[0] == items_url
                )
            ) as save,
        ):
            choose_file(page).set_files(
                {"name": "book.ris", "mimeType": "text/plain", "buffer": RIS}
            )
        check_translation(translation.value, RIS, 200)
        assert save.value.ok, save.value.status
        batch = save.value.json()
        assert not batch["failed"] and set(batch["successful"]) == {"0"}, batch
        item = batch["successful"]["0"]
        assert item["data"]["title"] == TITLE and item["data"]["itemType"] == "book"
        assert writes == [IMPORT_URL, IMPORT_URL, IMPORT_URL, save.value.url], writes

        row = page.locator(f'[role="row"][data-key="{item["key"]}"]')
        expect(row.get_by_text(TITLE, exact=True)).to_be_visible()
        page.reload()
        expect(row.get_by_text(TITLE, exact=True)).to_be_visible()
        browser.close()


if __name__ == "__main__":
    check_file_import(sys.argv[1])
