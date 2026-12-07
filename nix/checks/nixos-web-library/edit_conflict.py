import json
import re
import sys
import tempfile
from collections import Counter
from contextlib import ExitStack
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from origin_links import UI_ORIGIN, launch_browser
from playwright.sync_api import Page, Response, expect, sync_playwright

KEY = "EDITBK22"
ORIGINAL = "Book before concurrent edits"
WINNER = "Title saved by editor A"
STALE = "Title attempted by editor B"
CONFLICT = (
    "The library was modified remotely and has been reloaded to show current data."
)


def check_book(response: Response, title: str, version: int) -> None:
    assert response.status == 200, (response.url, response.status, response.text())
    books = [item for item in response.json() if item["key"] == KEY]
    assert len(books) == 1, books
    book = books[0]
    assert book["version"] == book["data"]["version"] == version, book
    assert book["data"]["title"] == title, book


def check_conflict(a: Page, b: Page, api_origin: str, version: int) -> None:
    api = api_origin + "/xotero/web/"
    library = api + "api/users/101"
    items = library + "/items"
    listing = items + "/top"
    target = items + f"/{KEY}"
    recovery_reads = {
        items: 200,
        listing: 200,
        listing + "/tags": 200,
        library + "/collections": 200,
        library + "/settings/tagColors": 404,
    }
    traffic: dict[str, list[Response]] = {"A": [], "B": []}
    report: dict[str, object] = {"apiOrigin": api_origin, "initialVersion": version}

    def matches(response: Response, method: str, url: str) -> bool:
        return (
            response.request.method == method and response.url.partition("?")[0] == url
        )

    def operations(responses: list[Response]) -> Counter[tuple[str, str, int]]:
        return Counter(
            (response.request.method, response.url.partition("?")[0], response.status)
            for response in responses
            if response.url.startswith(api) and response.request.method != "OPTIONS"
        )

    stream = f"wss://{urlsplit(api_origin).netloc}/xotero/web/stream"
    try:
        a.on("response", lambda response: traffic["A"].append(response))
        b.on("response", lambda response: traffic["B"].append(response))
        cookies = set()
        for page in (a, b):
            page.route_web_socket(stream, lambda route: route.close())
            page.goto(UI_ORIGIN)
            with page.expect_response(lambda r: matches(r, "GET", listing)) as loaded:
                page.get_by_role("button", name="Sign in").click()
            check_book(loaded.value, ORIGINAL, version)
            cookies.add(
                next(
                    cookie["value"]
                    for cookie in page.context.cookies(api_origin)
                    if cookie["name"] == "__Host-xotero-session"
                )
            )
            row = page.locator(f'[role="row"][data-key="{KEY}"]')
            row.get_by_text(ORIGINAL, exact=True).click()
            title = page.locator('[data-key="title"]')
            expect(title.get_by_text(ORIGINAL, exact=True)).to_be_visible()
            page.wait_for_load_state("networkidle")
        assert len(cookies) == 2

        start_a, start_b = len(traffic["A"]), len(traffic["B"])
        for page, draft, status in ((a, WINNER, 204), (b, STALE, 412)):
            title = page.locator('[data-key="title"]')
            expect(title.get_by_text(ORIGINAL, exact=True)).to_be_visible()
            title.locator(".editable").click()
            editor = title.get_by_role("textbox")
            editor.fill(draft)
            with ExitStack() as wait:
                if page is b:
                    for url in recovery_reads:
                        wait.enter_context(
                            page.expect_response(
                                lambda r, url=url: matches(r, "GET", url)
                            )
                        )
                saved = wait.enter_context(
                    page.expect_response(lambda r: matches(r, "PATCH", target))
                )
                editor.press("Enter")
                response = saved.value
                assert response.status == status, (response.status, response.text())
            assert response.headers["last-modified-version"] == str(version + 1)
            request = response.request
            assert request.header_value("if-unmodified-since-version") == str(version)
            patch = request.post_data_json
            assert isinstance(patch, dict) and set(patch) == {
                "title",
                "dateModified",
            }, patch
            assert patch["title"] == draft, patch
            assert re.fullmatch(
                r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", patch["dateModified"]
            ), patch
            if page is a:
                expect(title.get_by_text(WINNER, exact=True)).to_be_visible()

        notice = b.get_by_role("listitem").filter(has_text=CONFLICT)
        expect(notice).to_be_visible()
        report["notice"] = notice.inner_text()
        title_b = b.locator('[data-key="title"]').get_by_text(WINNER, exact=True)
        expect(title_b).to_be_visible()
        expect(b.locator(f'[role="row"][data-key="{KEY}"]')).to_have_attribute(
            "aria-selected", "true"
        )
        report["recoveredTitle"] = title_b.inner_text()
        assert operations(traffic["A"][start_a:]) == {("PATCH", target, 204): 1}
        recovery = traffic["B"][start_b:]
        assert operations(recovery) == {
            ("PATCH", target, 412): 1,
            **{("GET", url, status): 1 for url, status in recovery_reads.items()},
        }, operations(recovery)
        assert matches(recovery[0], "PATCH", target), recovery[0].url
        detail = next(r for r in recovery if matches(r, "GET", items))
        assert parse_qs(urlsplit(detail.url).query)["itemKey"] == [KEY]
        check_book(detail, WINNER, version + 1)
        check_book(
            next(r for r in recovery if matches(r, "GET", listing)), WINNER, version + 1
        )

        with b.expect_response(
            lambda r: matches(r, "GET", listing)
            and parse_qs(urlsplit(r.url).query).get("format") == ["json"]
        ) as reloaded:
            b.reload()
        check_book(reloaded.value, WINNER, version + 1)
        expect(title_b).to_be_visible()
        report["reloadedTitle"] = title_b.inner_text()
    finally:
        report["network"] = {
            editor: [
                {
                    "method": r.request.method,
                    "url": r.url,
                    "status": r.status,
                    "ifUnmodifiedSinceVersion": r.request.header_value(
                        "if-unmodified-since-version"
                    ),
                    "lastModifiedVersion": r.headers.get("last-modified-version"),
                    "patch": r.request.post_data
                    if r.request.method == "PATCH"
                    else None,
                }
                for r in responses
                if r.url.startswith(api)
            ]
            for editor, responses in traffic.items()
        }
        Path("/tmp/web-library-edit-conflict.json").write_text(
            json.dumps(report, indent=2)
        )


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        try:
            a, b = (
                browser.new_context(service_workers="block").new_page()
                for _ in range(2)
            )
            check_conflict(a, b, sys.argv[1], int(sys.argv[2]))
        finally:
            browser.close()
