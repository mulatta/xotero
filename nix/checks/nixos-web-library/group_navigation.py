import json
import sys
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from origin_links import UI_ORIGIN, launch_browser
from playwright.sync_api import Page, Response, expect, sync_playwright


def check_navigation(page: Page, api_origin: str) -> None:
    api = api_origin + "/xotero/web/api"
    personal_url = UI_ORIGIN + "/reader/library"
    group_url = UI_ORIGIN + "/groups/909/reading_group/library"
    tree = page.get_by_role("navigation", name="collection tree")
    personal = tree.locator('[role="treeitem"][data-key="u101"]')
    group = tree.get_by_role("treeitem", name="Reading Group", exact=True)
    rows = page.locator('#zotero-web-library [role="row"][data-key]:visible')
    personal_book = rows.and_(page.locator('[data-key="PARENT22"]'))
    group_book = rows.and_(page.locator('[data-key="GRPBQQK2"]'))
    group_views = []

    def get(path: str):
        def matches(response: Response) -> bool:
            return (
                response.request.method == "GET"
                and response.url.partition("?")[0] == api + path
            )

        return matches

    page.goto(UI_ORIGIN)
    page.evaluate("sessionStorage.setItem('includeUserGroups', 'true')")
    with (
        page.expect_response(get("/users/101/groups")) as discovery,
        page.expect_response(get("/users/101/items/top")) as listing,
    ):
        page.get_by_role("button", name="Sign in").click()
    discovered = discovery.value
    assert discovered.status == 200
    assert parse_qs(urlsplit(discovered.url).query) == {
        "format": ["json"],
        "start": ["0"],
        "limit": ["100"],
        "sort": ["dateModified"],
        "direction": ["desc"],
    }
    groups = {entry["id"]: entry["data"]["name"] for entry in discovered.json()}
    expected_groups = {909: "Reading Group"}
    if api_origin != UI_ORIGIN:
        expected_groups[808] = "Origin links"
    assert groups == expected_groups, groups
    group_nodes = tree.locator('[role="treeitem"][data-key^="g"]')
    expect(group_nodes).to_have_count(len(groups))
    visible_groups = group_nodes.evaluate_all(
        "nodes => nodes.map(node => node.dataset.key)"
    )
    assert set(visible_groups) == {f"g{group_id}" for group_id in groups}
    expect(group).to_have_attribute("data-key", "g909")

    assert listing.value.status == 200
    personal_keys = [item["key"] for item in listing.value.json()]
    assert "PARENT22" in personal_keys and "GRPBQQK2" not in personal_keys

    def personal_view() -> list[str]:
        expect(page).to_have_url(personal_url)
        expect(personal).to_have_attribute("aria-selected", "true")
        expect(personal_book.get_by_text("First source", exact=True)).to_be_visible()
        expect(rows).to_have_count(len(personal_keys))
        keys = rows.evaluate_all("rows => rows.map(row => row.dataset.key)")
        assert keys == personal_keys, keys
        return keys

    personal_view()
    for action in ("open", "reload"):
        with page.expect_response(get("/groups/909/items/top")) as fetched:
            if action == "open":
                group.click()
            else:
                document = page.reload()
                assert document is not None and document.status == 200
                assert document.url == group_url
        response = fetched.value
        assert response.status == 200
        items = [(item["key"], item["data"]["title"]) for item in response.json()]
        assert items == [("GRPBQQK2", "Shared reading")], items
        expect(page).to_have_url(group_url)
        expect(group).to_have_attribute("aria-selected", "true")
        expect(rows).to_have_count(1)
        title = group_book.get_by_text("Shared reading", exact=True)
        expect(title).to_be_visible()
        group_views.append(
            {
                "action": action,
                "url": page.url,
                "request": response.url,
                "status": response.status,
                "items": items,
                "visibleKey": group_book.get_attribute("data-key"),
                "visibleTitle": title.inner_text(),
            }
        )

    page.go_back()
    restored_keys = personal_view()
    Path("/tmp/web-library-group-navigation.json").write_text(
        json.dumps(
            {
                "discovery": discovered.url,
                "groups": groups,
                "visibleGroupKeys": visible_groups,
                "personalListing": listing.value.url,
                "personalKeys": personal_keys,
                "groupViews": group_views,
                "backUrl": page.url,
                "backKeys": restored_keys,
            }
        )
        + "\n"
    )


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        context = browser.new_context(service_workers="block")
        check_navigation(context.new_page(), sys.argv[1])
        browser.close()
