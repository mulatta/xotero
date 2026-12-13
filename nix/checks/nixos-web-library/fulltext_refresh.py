import argparse
import json
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from urllib.request import Request, urlopen

from origin_links import UI_ORIGIN, launch_browser, matches_search, navigation_response
from playwright.sync_api import Request as BrowserRequest
from playwright.sync_api import Response, Route, expect, sync_playwright

LIBRARY = "/xotero/web/api/users/101"
ITEMS = LIBRARY + "/items"
INDEX = LIBRARY + "/fulltext/index"
FLAG = "zotero-full-text-reindexing"


def store_text(text: str) -> tuple[int, int]:
    data = {"content": text, "indexedChars": len(text), "totalChars": len(text)}
    write = Request(
        "http://127.0.0.1:8189/users/101/items/WEBFULL2/fulltext",
        method="PUT",
        headers={
            "Content-Type": "application/json",
            "Zotero-API-Key": Path("/etc/xotero-test/app-key").read_text().strip(),
            "Zotero-API-Version": "3",
        },
        data=json.dumps(data).encode(),
    )
    with urlopen(write, timeout=10) as response:
        assert response.status == 204
        return response.status, int(response.headers["Last-Modified-Version"])


def check_search(api_origin: str, simulate: bool) -> None:
    term = "venation" if simulate else "microscopy"

    def everything(response: Response) -> bool:
        return matches_search(response, api_origin, ITEMS, term, "everything")

    def signal_rebuild(route: Route) -> None:
        query = parse_qs(urlsplit(route.request.url).query)
        if query.get("q") == [term] and query.get("qmode") == ["everything"]:
            first = route.fetch()
            assert first.status == 200 and first.json() == []
            assert FLAG not in first.headers
            route.fulfill(response=first, headers={**first.headers, FLAG: "1"})
        else:
            route.continue_()

    polls: list[Route] = []
    written = False

    def wait_for_write(route: Route) -> None:
        if written:
            route.continue_()
        else:
            polls.append(route)

    status_requests: list[str] = []
    navigations: list[str] = []
    with (
        tempfile.TemporaryDirectory() as data,
        sync_playwright() as playwright,
        launch_browser(playwright, data) as browser,
    ):
        page = browser.new_page(service_workers="block", locale="en-US")
        page.set_default_timeout(16000)
        library = page.locator("#zotero-web-library")
        rows = library.locator('[role="row"][data-key]:visible')
        search = library.locator('input.search-input[type="search"]')
        page.goto(UI_ORIGIN)
        page.get_by_role("button", name="Sign in").click()
        expect(library.locator('[role="row"][data-key="WEBFULL2"]')).to_be_visible()
        with page.expect_response(
            lambda r: matches_search(r, api_origin, ITEMS, term, "titleCreatorYear")
        ) as title:
            search.fill(term)
        assert title.value.status == 200 and title.value.json() == []
        expect(rows).to_have_count(0)

        def observe_request(request: BrowserRequest) -> None:
            if urlsplit(request.url).path == INDEX:
                status_requests.append(request.url)

            if request.is_navigation_request():
                navigations.append(request.url)

        page.on("request", observe_request)
        if simulate:
            assert api_origin == UI_ORIGIN
            page.route(api_origin + INDEX + "*", wait_for_write)
            page.route(api_origin + ITEMS + "/top*", signal_rebuild, times=1)
        library.get_by_title("Search Mode", exact=True).click()
        with page.expect_response(everything) as empty:
            page.locator('[data-qmode="everything"]').click()
        assert empty.value.status == 200 and empty.value.json() == []
        expect(search).to_have_value(term)
        expect(rows).to_have_count(0)

        if simulate:
            assert empty.value.headers.get(FLAG) == "1"
            expect(
                page.get_by_title("Rebuilding full-text index", exact=True)
            ).to_be_visible()
        else:
            assert FLAG not in empty.value.headers
            assert not status_requests
        _, version = store_text(f"This page mentions {term}.")
        assert int(empty.value.headers["last-modified-version"]) < version

        if simulate:
            with page.expect_response(everything) as refreshed:
                events: list[BrowserRequest | Response] = []
                page.on("request", lambda request: events.append(request))
                page.on("response", lambda response: events.append(response))
                with page.expect_response(
                    lambda r: r.url.partition("?")[0] == api_origin + INDEX
                ) as indexed:
                    written = True
                    for poll in polls:
                        poll.continue_()
                assert (
                    indexed.value.request.method == "GET"
                    and indexed.value.status == 200
                )
                assert indexed.value.json() == {"status": "indexed"}
            response = refreshed.value
            body = response.text()
        else:
            response, body = navigation_response(page, page.reload, everything)

        assert response.status == 200
        assert FLAG not in response.headers
        assert int(response.headers["last-modified-version"]) == version
        assert [item["key"] for item in json.loads(body)] == ["WEBFULL2"]
        expect(search).to_have_value(term)
        expect(rows).to_have_count(1)
        expect(rows).to_have_attribute("data-key", "WEBFULL2")
        expect(rows.get_by_text("Indexed manuscript", exact=True)).to_be_visible()
        if simulate:
            expect(
                page.get_by_title("Full-text index rebuilt", exact=True)
            ).to_be_visible()
            assert events.index(indexed.value) < events.index(response.request)
            assert len(status_requests) == 1 and not navigations, (
                status_requests,
                navigations,
            )
        else:
            assert len(navigations) == 1 and not status_requests, (
                navigations,
                status_requests,
            )


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("api_origin")
    parser.add_argument("--rebuild", action="store_true")
    args = parser.parse_args()
    check_search(args.api_origin, args.rebuild)
