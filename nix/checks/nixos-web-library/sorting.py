import json
import re
import sys
import tempfile
from urllib.parse import parse_qs, urlsplit

from column_order import check_column_order
from origin_links import UI_ORIGIN, launch_browser, navigation_response, web_get
from playwright.sync_api import Page, Response, expect, sync_playwright

api_origin = sys.argv[1]
listing = api_origin + "/xotero/web/api/users/101/collections/SRTCQ222/items/top"
by_title = ["SRTBK222", "SRTBK333", "SRTBK444"]
by_creator = ["SRTBK444", "SRTBK222", "SRTBK333"]


def collection_listing(response: Response) -> bool:
    return (
        response.request.method == "GET" and response.url.partition("?")[0] == listing
    )


def check_paging(page: Page) -> None:
    collection = "PAGCQQ22"
    endpoint = (
        api_origin + f"/xotero/web/api/users/101/collections/{collection}/items/top"
    )
    digits = str.maketrans("0123456789", "23456789AB")
    keys = ["PAGB" + f"{i:04d}".translate(digits) for i in range(1, 81)]

    def listing_format(response: Response, format_: str = "json") -> bool:
        url = urlsplit(response.url)
        query = parse_qs(url.query)
        return (
            response.request.method == "GET"
            and response.url.partition("?")[0] == endpoint
            and query.get("format", ["json"]) == [format_]
        )

    def check_page(response: Response, start: int) -> int:
        query = parse_qs(urlsplit(response.url).query)
        assert response.ok, (response.url, response.status)
        assert query.get("start", ["0"]) == [str(start)], query
        assert query["sort"] == ["title"] and query["direction"] == ["asc"], query
        assert response.headers["total-results"] == str(len(keys))
        limit = int(query["limit"][0])
        assert limit > 0, query
        actual = [item["key"] for item in response.json()]
        assert actual == keys[start : start + limit], (response.url, actual)
        return start + len(actual)

    with page.expect_response(listing_format) as first:
        page.get_by_role("treeitem", name="Paging fixtures", exact=True).click()
    boundary = check_page(first.value, 0)
    assert 5 < boundary < len(keys)
    table = page.locator('.items-table[role="grid"]')
    body = table.locator(".items-table-body")
    rows = body.locator('[role="row"][data-key]')
    expect(table).to_have_attribute("aria-rowcount", str(len(keys)))
    first_row = table.locator(f'[role="row"][data-key="{keys[0]}"]')
    expect(first_row).to_be_visible()
    box = first_row.bounding_box()
    assert box is not None
    body.hover()
    with page.expect_response(listing_format) as second:
        page.mouse.wheel(0, (boundary - 5) * box["height"])
    assert check_page(second.value, boundary) > boundary + 1

    for index in range(boundary - 2, boundary + 2):
        row = table.locator(f'[role="row"][data-key="{keys[index]}"]')
        expect(row).to_be_in_viewport()
        expect(row).to_have_attribute("aria-rowindex", str(index + 1))

    rendered = rows.evaluate_all(
        "(rows) => rows.map(row => [Number(row.getAttribute('aria-rowindex')), row.dataset.key])"
    )
    positions = [position for position, _ in rendered]
    assert positions == sorted(set(positions)), rendered
    assert all(keys[position - 1] == key for position, key in rendered), rendered

    key = keys[boundary]
    selected = table.locator(f'[role="row"][data-key="{key}"]')
    selected.click()
    permalink = UI_ORIGIN + f"/reader/collections/{collection}/items/{key}/collection"
    expect(page).to_have_url(permalink)
    expect(selected).to_have_attribute("aria-selected", "true")

    def reload_selection(url: str) -> None:
        with page.expect_response(
            lambda response: listing_format(response, "keys")
        ) as lookup:
            document = page.reload()
        assert document is not None and document.ok
        assert lookup.value.ok
        assert lookup.value.text().splitlines() == keys
        expect(page).to_have_url(url)
        expect(table).to_have_attribute("aria-rowcount", str(len(keys)))

    def check_selected_row() -> None:
        reload_selection(permalink)
        expect(selected).to_be_in_viewport()
        expect(selected).to_have_attribute("aria-selected", "true")
        expect(selected).to_have_attribute("aria-rowindex", str(boundary + 1))

    check_selected_row()
    page.add_init_script(f"""
        if (location.href === {json.dumps(permalink)}) {{
            const schedule = window.setTimeout;
            window.setTimeout = (callback, delay, ...args) =>
                schedule(callback, delay === 0 ? 250 : delay, ...args);
        }}
    """)
    check_selected_row()

    previous = table.locator(f'[role="row"][data-key="{keys[boundary - 1]}"]')
    previous.click(modifiers=["Control"])
    selected_rows = body.locator('[role="row"][data-key][aria-selected="true"]')
    expect(selected_rows).to_have_count(2)
    selected_keys = {key, keys[boundary - 1]}
    path = urlsplit(page.url).path.split("/")
    assert set(path[path.index("items") + 1].split(",")) == selected_keys, path
    reload_selection(page.url)
    body.hover()
    page.mouse.wheel(0, -len(keys) * box["height"])
    expect(first_row).to_be_in_viewport()
    page.mouse.wheel(0, (boundary - 5) * box["height"])
    for row in (previous, selected):
        expect(row).to_be_in_viewport()
        expect(row).to_have_attribute("aria-selected", "true")
    expect(selected_rows).to_have_count(2)
    assert (
        set(selected_rows.evaluate_all("rows => rows.map(row => row.dataset.key)"))
        == selected_keys
    )


def check_title_sort(page: Page) -> None:
    endpoint = api_origin + "/xotero/web/api/users/101/collections/TTLCQ222/items/top"
    ascending = [
        "TTLBBK22",
        "TTLBBK23",
        "TTLBBK24",
        "TTLBBK25",
        "TTLBBK26",
        "TTLBBK27",
        "TTLBBK28",
    ]

    with page.expect_response(
        lambda response: (
            response.request.method == "GET"
            and response.url.partition("?")[0] == endpoint
        )
    ) as opened:
        page.get_by_role("treeitem", name="Title sort fixtures", exact=True).click()

    response = opened.value
    assert response.ok, (response.url, response.status)
    query = parse_qs(urlsplit(response.url).query)
    assert query["sort"] == ["title"] and query["direction"] == ["asc"], query
    actual = [item["key"] for item in response.json()]
    assert actual == ascending, (response.url, actual, ascending)
    rows = page.locator('.items-table[role="grid"] [role="row"][data-key]')
    expect(rows).to_have_count(len(ascending))
    for row, key in enumerate(ascending):
        expect(rows.nth(row)).to_have_attribute("data-key", key)
    expect(rows.nth(5)).to_contain_text("“Willow”")

    limit = 6
    for direction, keys in (("asc", ascending), ("desc", ascending[::-1])):
        for start in (0, limit):
            url = f"{endpoint}?sort=title&direction={direction}&start={start}&limit={limit}"
            items = web_get(page, url, "include")
            actual = [item["key"] for item in items]
            assert actual == keys[start : start + limit], (
                url,
                actual,
                keys[start : start + limit],
            )


def check_collection_creator_search(page: Page) -> None:
    search = page.locator('input.search-input[type="search"]')
    route = re.compile(
        re.escape(
            f"{UI_ORIGIN}/reader/collections/SRTCQ222/search/Moss/titleCreatorYear"
        )
        + r"(?:/(?:item-list|library))?$"
    )
    rows = page.locator('.items-table-body [role="row"][data-key]')

    def matches_search(response: Response) -> bool:
        query = parse_qs(urlsplit(response.url).query)
        return (
            collection_listing(response)
            and query.get("q") == ["Moss"]
            and query.get("qmode") == ["titleCreatorYear"]
            and query.get("format", ["json"]) == ["json"]
        )

    def check_result(response: Response) -> None:
        assert response.status == 200, (response.url, response.status)
        assert [item["key"] for item in response.json()] == ["SRTBK222"]
        expect(page).to_have_url(route)
        expect(search).to_have_value("Moss")
        expect(rows).to_have_count(1)
        expect(rows).to_have_attribute("data-key", "SRTBK222")
        expect(rows.get_by_text("First", exact=True)).to_be_visible()

    with page.expect_response(matches_search) as searched:
        search.fill("Moss")
    check_result(searched.value)
    with page.expect_response(matches_search) as reloaded:
        page.reload()
    check_result(reloaded.value)


with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
    browser = launch_browser(playwright, data)
    page = browser.new_page(service_workers="block")
    page.goto(UI_ORIGIN)
    page.get_by_role("button", name="Sign in").click()
    check_title_sort(page)
    with page.expect_response(collection_listing) as opened:
        page.get_by_role("treeitem", name="Sort fixtures", exact=True).click()

    rows = page.locator('#zotero-web-library [role="row"][data-key]:visible')
    creator = page.get_by_role("columnheader", name="Creator", exact=True)

    def visible_order(expected: list[str]) -> None:
        expect(rows).to_have_count(len(expected))
        for index, key in enumerate(expected):
            expect(rows.nth(index)).to_have_attribute("data-key", key)

    def check_listing(
        response: Response, body: str, sort: str, direction: str, keys: list[str]
    ) -> None:
        query = parse_qs(urlsplit(response.url).query)
        assert response.status == 200, (response.url, response.status)
        assert query["sort"] == [sort] and query["direction"] == [direction], query
        actual = [item["key"] for item in json.loads(body)]
        assert actual == keys, (response.url, actual, keys)

    check_listing(opened.value, opened.value.text(), "title", "asc", by_title)
    visible_order(by_title)
    creator.click()
    expect(creator).to_have_attribute("aria-sort", "ascending")
    visible_order(by_creator)
    creator.click()
    expect(creator).to_have_attribute("aria-sort", "descending")
    descending = by_creator[::-1]
    visible_order(descending)

    reloaded, body = navigation_response(page, page.reload, collection_listing)
    check_listing(reloaded, body, "creator", "desc", descending)
    expect(creator).to_have_attribute("aria-sort", "descending")
    visible_order(descending)
    check_collection_creator_search(page)
    page.go_back()
    visible_order(descending)
    selected = rows.and_(page.locator('[data-key="SRTBK222"]'))
    selected.click()
    expect(selected).to_have_attribute("aria-selected", "true")
    expect(page).to_have_url(
        UI_ORIGIN + "/reader/collections/SRTCQ222/items/SRTBK222/collection"
    )
    by_date = ["SRTBK444", "SRTBK333", "SRTBK222"]
    check_column_order(page, selected, listing, "Date", "date", by_date)
    page.get_by_title("Column Selector", exact=True).click()
    page.locator('[role="menuitemcheckbox"][data-field="year"]').click()
    check_column_order(page, selected, listing, "Year", "date", by_date)

    paging_page = browser.new_page(service_workers="block")
    paging_page.goto(UI_ORIGIN)
    paging_page.get_by_role("button", name="Sign in").click()
    check_paging(paging_page)
    browser.close()
