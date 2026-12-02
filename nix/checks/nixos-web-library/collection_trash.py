import json
import sys
import tempfile

from item_tags import sql
from origin_links import UI_ORIGIN, launch_browser
from playwright.sync_api import expect, sync_playwright

KEY = "CLTRSH22"
NAME = "Collection to discard"


def main(api_origin: str) -> None:
    version = int(
        sql(f"""
        insert into object (library_id, kind, key, version, data)
        select library_id, 'collection', '{KEY}', version, jsonb_build_object(
            'key', '{KEY}', 'version', version, 'name', '{NAME}', 'parentCollection', false)
        from personal_libraries join library on library_id = id where user_id = 101
        returning version
        """)
    )
    url = api_origin + "/xotero/web/api/users/101/collections"
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        page = browser.new_page(service_workers="block")
        page.goto(UI_ORIGIN)
        page.get_by_role("button", name="Sign in").click()
        node = page.locator(f'[role="treeitem"][data-collection-key="{KEY}"]')
        node.get_by_text(NAME, exact=True).click()
        node.hover()
        node.get_by_title("More", exact=True).click()
        with page.expect_response(
            lambda r: r.request.method == "POST" and r.url.partition("?")[0] == url
        ) as saved:
            page.get_by_text("Delete", exact=True).filter(visible=True).click()
        response = saved.value
        assert response.status == 200, (response.status, response.text())
        assert response.request.post_data_json == [{"key": KEY, "deleted": 1}]
        assert response.json()["success"] == {"0": KEY}, response.text()
        assert response.headers["last-modified-version"] == str(version + 1)
        expect(node).to_have_count(0)
        with page.expect_response(
            lambda r: r.request.method == "GET" and r.url.partition("?")[0] == url
        ) as listing:
            page.reload()
        assert listing.value.ok, listing.value.status
        regular = [
            row["key"] for row in listing.value.json() if not row["data"].get("deleted")
        ]
        assert "WEBCLL23" in regular and KEY not in regular, regular
        library = page.get_by_role("treeitem", name="My Library", exact=True)
        if library.get_attribute("aria-expanded") == "false":
            library.get_by_title("Expand", exact=True).click()
        expect(page.locator('[data-collection-key="WEBCLL23"]').first).to_be_visible()
        expect(node).to_have_count(0)
        browser.close()
    stored = json.loads(
        sql(f"""
        select jsonb_build_array(o.version, l.version, o.deleted, o.data->>'name')
        from object o join personal_libraries using (library_id) join library l on l.id=o.library_id
        where user_id=101 and o.kind='collection' and o.key='{KEY}'
        """)
    )
    assert stored == [version + 1, version + 1, True, NAME], stored


if __name__ == "__main__":
    main(sys.argv[1])
