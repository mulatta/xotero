import json
from urllib.parse import parse_qs

from origin_links import navigation_response
from playwright.sync_api import Locator, Page, Response, expect


def check_column_order(
    page: Page,
    selected: Locator,
    endpoint: str,
    label: str,
    sort: str,
    ascending: list[str],
) -> None:
    rows = page.locator('.items-table-body [role="row"][data-key]')
    column = page.get_by_role("columnheader", name=label, exact=True)
    selected_url = page.url

    def listing(response: Response) -> bool:
        url, _, query = response.url.partition("?")
        return (
            response.request.method == "GET"
            and url == endpoint
            and parse_qs(query).get("format", ["json"]) == ["json"]
        )

    def check_rows(order: str, keys: list[str]) -> None:
        expect(column).to_have_attribute("aria-sort", order)
        expect(rows).to_have_count(len(keys))
        for index, key in enumerate(keys):
            expect(rows.nth(index)).to_have_attribute("data-key", key)
        expect(selected).to_have_attribute("aria-selected", "true")
        expect(page).to_have_url(selected_url)

    for direction, order, keys in (
        ("asc", "ascending", ascending),
        ("desc", "descending", ascending[::-1]),
    ):
        column.click()
        check_rows(order, keys)
        response, body = navigation_response(page, page.reload, listing)
        assert response.status == 200, (response.url, response.status)
        query = parse_qs(response.url.partition("?")[2])
        assert query["sort"] == [sort] and query["direction"] == [direction], query
        assert [item["key"] for item in json.loads(body)] == keys
        check_rows(order, keys)
