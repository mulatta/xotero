import sys
import tempfile
from urllib.parse import parse_qs, urlsplit

from origin_links import UI_ORIGIN, launch_browser
from playwright.sync_api import Response, expect, sync_playwright

api_origin = sys.argv[1]
listing = api_origin + "/xotero/web/api/users/101/collections/SRTCQ222/items/top"
by_title = ["SRTBK222", "SRTBK333", "SRTBK444"]
by_creator = ["SRTBK444", "SRTBK222", "SRTBK333"]


def collection_listing(response: Response) -> bool:
    return (
        response.request.method == "GET" and response.url.partition("?")[0] == listing
    )


with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
    browser = launch_browser(playwright, data)
    page = browser.new_page(service_workers="block")
    page.goto(UI_ORIGIN)
    page.get_by_role("button", name="Sign in").click()
    with page.expect_response(collection_listing) as opened:
        page.get_by_role("treeitem", name="Sort fixtures", exact=True).click()

    rows = page.locator('#zotero-web-library [role="row"][data-key]:visible')
    creator = page.get_by_role("columnheader", name="Creator", exact=True)

    def visible_order(expected: list[str]) -> None:
        expect(rows).to_have_count(len(expected))
        for index, key in enumerate(expected):
            expect(rows.nth(index)).to_have_attribute("data-key", key)

    def check_listing(
        response: Response, sort: str, direction: str, keys: list[str]
    ) -> None:
        query = parse_qs(urlsplit(response.url).query)
        assert response.status == 200, (response.url, response.status)
        assert query["sort"] == [sort] and query["direction"] == [direction], query
        actual = [item["key"] for item in response.json()]
        assert actual == keys, (response.url, actual, keys)

    check_listing(opened.value, "title", "asc", by_title)
    visible_order(by_title)
    creator.click()
    expect(creator).to_have_attribute("aria-sort", "ascending")
    visible_order(by_creator)
    creator.click()
    expect(creator).to_have_attribute("aria-sort", "descending")
    descending = by_creator[::-1]
    visible_order(descending)

    with page.expect_response(collection_listing) as reloaded:
        page.reload()
    check_listing(reloaded.value, "creator", "desc", descending)
    expect(creator).to_have_attribute("aria-sort", "descending")
    visible_order(descending)
    browser.close()
