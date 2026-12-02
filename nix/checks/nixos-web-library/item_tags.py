import json
import re
import subprocess
import sys
import tempfile

from origin_links import UI_ORIGIN, launch_browser
from playwright.sync_api import Page, Response, expect, sync_playwright

KEY = "TAGBQQK2"
TAG = "To review"


def sql(query: str) -> str:
    return subprocess.check_output(
        [
            "sudo",
            "-u",
            "xotero",
            "psql",
            "-XqAt",
            "-v",
            "ON_ERROR_STOP=1",
            "-d",
            "xotero",
        ],
        input=query,
        text=True,
    ).strip()


def check_item_tags(page: Page, api_origin: str) -> None:
    version = int(
        sql(f"""
        insert into object (library_id, kind, key, version, data)
        select id, 'item', '{KEY}', version, jsonb_build_object(
            'key', '{KEY}', 'version', version, 'itemType', 'book',
            'title', 'Tag editing book', 'tags', '[]'::jsonb)
        from library join personal_libraries on library_id = id
        where user_id = 101 returning version;
    """)
    )
    api = api_origin + "/xotero/web/api/"
    item_url = api + f"users/101/items/{KEY}"
    writes: list[Response] = []

    def record(response: Response) -> None:
        if (
            response.ok
            and response.url.startswith(api)
            and response.request.method in {"POST", "PATCH", "PUT", "DELETE"}
        ):
            writes.append(response)

    page.on("response", record)
    page.goto(UI_ORIGIN)
    page.get_by_role("button", name="Sign in").click()
    row = page.locator(f'[role="row"][data-key="{KEY}"]')
    row.get_by_text("Tag editing book", exact=True).click()
    tags_tab = page.get_by_role("tab", name="Tags", exact=True)
    tags_tab.click()
    pane = page.get_by_role("tabpanel", name="Tags", exact=True)
    add = pane.get_by_role("button", name="Add Tag", exact=True)
    tags = pane.get_by_role("list", name="Tags", exact=True)
    tag = tags.get_by_role("listitem", name=TAG, exact=True)
    expect(pane.get_by_text("0 tags", exact=True)).to_be_visible()

    editor = pane.get_by_role("textbox", name="Tag Name", exact=True)
    for expected_tags in ([{"tag": TAG}], []):
        with page.expect_response(
            lambda r: (
                r.request.method == "PATCH" and r.url.partition("?")[0] == item_url
            )
        ) as saved:
            if expected_tags:
                add.click()
                editor.fill(TAG)
                editor.press("Enter")
            else:
                tag.hover()
                tag.get_by_role("button", name="remove tag").click()
        response = saved.value
        assert response.status == 204, (response.status, response.text())
        headers = response.request.all_headers()
        assert headers["if-unmodified-since-version"] == str(version), headers.keys()
        patch = response.request.post_data_json
        assert isinstance(patch, dict), patch
        assert set(patch) == {"tags", "dateModified"}, patch
        assert patch["tags"] == expected_tags, patch
        assert re.fullmatch(
            r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", patch["dateModified"]
        ), patch
        version += 1
        assert response.headers["last-modified-version"] == str(version)
        page.wait_for_load_state("networkidle")
        page.reload()
        expect(row).to_have_attribute("aria-selected", "true")
        tags_tab.click()
        expect(add).to_be_visible()
        if expected_tags:
            expect(tag).to_be_visible()
            expect(tags.get_by_role("listitem")).to_have_count(1)
        else:
            expect(pane.get_by_text("0 tags", exact=True)).to_be_visible()
            expect(tags).to_have_count(0)
        page.wait_for_load_state("networkidle")
        assert writes == [response], [
            (r.request.method, r.url, r.status) for r in writes
        ]
        writes.clear()
        stored = json.loads(
            sql(f"""
            select jsonb_build_array(version, data->'tags')
            from object join personal_libraries using (library_id)
            where user_id = 101 and kind = 'item' and key = '{KEY}'
        """)
        )
        assert stored == [version, expected_tags], stored


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        context = browser.new_context(service_workers="block")
        check_item_tags(context.new_page(), sys.argv[1])
        browser.close()
