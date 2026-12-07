import json
import re
import subprocess
import sys
import tempfile
from collections.abc import Callable
from pathlib import Path

from origin_links import UI_ORIGIN, launch_browser
from playwright.sync_api import (
    APIResponse,
    Page,
    Playwright,
    Response,
    expect,
    sync_playwright,
)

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


def check_tag_colors(
    playwright: Playwright,
    page: Page,
    api_origin: str,
    receipt: dict[str, str | int | bool],
) -> None:
    settings = api_origin + "/xotero/web/api/users/101/settings"
    url = settings + "/tagColors"
    color = "#FF6666"
    body = {"value": [{"name": "Manuscripts", "color": color}]}
    tag_selector = 'li[data-tag="Manuscripts"][role="button"]'
    origin = {"Origin": UI_ORIGIN}

    def open_menu(target: Page) -> None:
        target.get_by_title("Tag Selector Options", exact=True).click()
        target.get_by_text("Manage Tags", exact=True).filter(visible=True).click()
        row = target.get_by_role("dialog", name="Manage Tags").locator(
            'li[data-tag="Manuscripts"]'
        )
        row.hover()
        row.get_by_title("More", exact=True).click()

    def write(action: Callable[[], None], method: str) -> int:
        with page.expect_response(
            lambda r: r.request.method == method and r.url.partition("?")[0] == url
        ) as saved:
            action()
        response = saved.value
        receipt[method] = response.status
        assert response.status == 204, (response.status, response.text())
        headers = response.request.all_headers()
        assert headers["origin"] == UI_ORIGIN
        assert headers["x-xotero-csrf"] == csrf
        if method == "PUT":
            assert headers["if-unmodified-since-version"] == "0"
            assert response.request.post_data_json == body
        return int(response.headers["last-modified-version"])

    def sign_in(target: Page) -> None:
        target.goto(UI_ORIGIN)
        target.get_by_role("button", name="Sign in").click()
        expect(target.get_by_title("Tag Selector Options", exact=True)).to_be_visible()

    def assert_setting(target: Page, version: int | None) -> None:
        response = target.request.get(url, headers=origin)
        tag = target.locator(tag_selector)
        expect(tag).to_be_visible()
        if version is None:
            assert response.status == 404
            expect(tag.and_(target.locator("[data-color]"))).to_have_count(0)
        else:
            assert response.status == 200
            assert response.json() == {**body, "version": version}
            expect(tag).to_have_attribute("data-color", color.lower())

    def assert_fresh_profile(version: int | None) -> None:
        with tempfile.TemporaryDirectory() as data:
            browser = launch_browser(playwright, data)
            try:
                fresh = browser.new_context(service_workers="block").new_page()
                sign_in(fresh)
                assert_setting(fresh, version)
            finally:
                browser.close()

    sign_in(page)
    csrf = page.evaluate("sessionStorage.getItem('csrfToken')")
    assert csrf
    assert_setting(page, None)
    open_menu(page)
    page.get_by_text("Assign Color", exact=True).filter(visible=True).click()
    version = write(
        page.get_by_role("button", name="Set Color", exact=True).click, "PUT"
    )
    receipt["version"] = version

    proof = {**origin, "X-Xotero-CSRF": csrf}

    def rejected(
        name: str, method: str, target: str, headers: dict[str, str], status: int
    ) -> APIResponse:
        response = page.request.fetch(
            target,
            method=method,
            headers=headers,
            data={"value": []} if method == "PUT" else None,
        )
        receipt[name] = response.status
        assert response.status == status, (name, response.status, response.text())
        return response

    stale = rejected(
        "stalePut", "PUT", url, {**proof, "If-Unmodified-Since-Version": "0"}, 412
    )
    assert stale.headers["last-modified-version"] == str(version)
    rejected("missingVersion", "PUT", url, proof, 428)
    rejected("missingCsrf", "DELETE", url, origin, 403)
    rejected("wrongCsrf", "DELETE", url, {**proof, "X-Xotero-CSRF": "0" * 64}, 403)
    rejected(
        "wrongOrigin",
        "DELETE",
        url,
        {**proof, "Origin": "https://third.example.test"},
        403,
    )
    rejected("otherUser", "DELETE", url.replace("/101/", "/202/"), proof, 403)
    rejected(
        "groupMember", "DELETE", url.replace("/users/101/", "/groups/909/"), proof, 405
    )
    rejected("otherSetting", "PUT", settings + "/other", proof, 405)
    rejected("bulkWrite", "POST", settings, proof, 405)

    session_key = """
        select api_key_id from web_sessions
        where user_id=101 and revoked_at is null order by api_key_id desc limit 1
    """
    sql(
        f"update api_key_user_permissions set write=false where api_key_id=({session_key})"
    )
    try:
        rejected("readOnly", "DELETE", url, proof, 403)
    finally:
        sql(
            f"update api_key_user_permissions set write=true where api_key_id=({session_key})"
        )

    page.reload()
    assert_setting(page, version)
    receipt["assignedAfterReload"] = True
    assert_fresh_profile(version)
    receipt["assignedInFreshProfile"] = True

    open_menu(page)
    deleted_version = write(
        page.get_by_text("Remove Color", exact=True).filter(visible=True).click,
        "DELETE",
    )
    assert deleted_version > version
    receipt["deletedVersion"] = deleted_version
    page.reload()
    assert_setting(page, None)
    receipt["removedAfterReload"] = True
    assert_fresh_profile(None)
    receipt["removedInFreshProfile"] = True


def check_delete_tag(page: Page, api_origin: str) -> None:
    library = api_origin + "/xotero/web/api/users/101"
    version = int(
        sql("""
        select version from library join personal_libraries on library_id=id where user_id=101
    """)
    )
    sql("""
        insert into object (library_id,kind,key,version,data)
        select id,'item',fixture.key,version,jsonb_build_object(
            'key',fixture.key,'version',version,'itemType',fixture.item_type,
            fixture.field,'Shared draft',
            'tags','[{"tag":"Shared draft"},{"tag":"Keep"}]'::jsonb)
        from library join personal_libraries on library_id=id
        cross join (values ('TAGITEM2','book','title'),('TAGNQTE2','note','note'))
            fixture(key,item_type,field)
        where user_id=101
    """)
    page.goto(UI_ORIGIN)
    page.get_by_role("button", name="Sign in").click()
    page.get_by_title("Tag Selector Options", exact=True).click()
    page.get_by_text("Manage Tags", exact=True).filter(visible=True).click()
    row = page.get_by_role("dialog", name="Manage Tags").locator(
        'li[data-tag="Shared draft"]'
    )
    row.hover()
    row.get_by_title("More", exact=True).click()
    endpoint = library + "/tags?tag=Shared%20draft"
    csrf = page.evaluate("sessionStorage.getItem('csrfToken')")
    headers = {
        "Origin": UI_ORIGIN,
        "X-Xotero-CSRF": csrf,
        "If-Unmodified-Since-Version": str(version),
    }

    def stored() -> list[list]:
        return json.loads(
            sql("""
                select jsonb_agg(jsonb_build_array(key,version,data->'tags') order by key)
                from object join personal_libraries using(library_id)
                where user_id=101 and kind='item' and key in ('TAGITEM2','TAGNQTE2')
            """)
        )

    before = stored()
    kept_tags = [{"tag": "Keep"}]
    assert before == [
        [key, version, [{"tag": "Shared draft"}, *kept_tags]]
        for key in ("TAGITEM2", "TAGNQTE2")
    ], before
    for challenge, status in (
        ({"If-Unmodified-Since-Version": str(version - 1)}, 412),
        ({"X-Xotero-CSRF": "incorrect"}, 403),
    ):
        response = page.request.delete(endpoint, headers={**headers, **challenge})
        assert response.status == status, (response.url, response.status)
        assert stored() == before
    session_key = int(
        sql("""
            select api_key_id from web_sessions
            where user_id=101 and revoked_at is null and expires_at > clock_timestamp()
            order by created_at desc, api_key_id desc limit 1
        """)
    )
    grant = (
        f"api_key_id = (select id from api_keys where id={session_key} and user_id=101)"
    )
    sql(f"update api_key_user_permissions set write=false where {grant}")
    try:
        assert page.request.delete(endpoint, headers=headers).status == 403
        assert stored() == before
    finally:
        sql(f"update api_key_user_permissions set write=true where {grant}")
    with page.expect_response(
        lambda r: (
            r.request.method == "DELETE"
            and r.url.partition("?")[0] == library + "/tags"
        )
    ) as removed:
        page.get_by_text("Delete Tag", exact=True).filter(visible=True).click()
    response = removed.value
    assert response.status == 204, (response.url, response.status)
    assert response.request.header_value("if-unmodified-since-version") == str(version)
    assert response.headers["last-modified-version"] == str(version + 1)
    expect(row).to_have_count(0)
    page.reload()
    expect(page.locator('li[data-tag="Keep"]').first).to_be_visible()
    expect(page.locator('li[data-tag="Shared draft"]')).to_have_count(0)
    after = stored()
    assert after == [
        [key, version + 1, kept_tags] for key in ("TAGITEM2", "TAGNQTE2")
    ], after
    changes = page.request.get(
        library + f"/deleted?since={version}", headers={"Origin": UI_ORIGIN}
    )
    assert changes.ok and changes.json()["tags"] == ["Shared draft"]


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        context = browser.new_context(service_workers="block")
        page = context.new_page()
        if sys.argv[2:] == ["--colors"]:
            receipt: dict[str, str | int | bool] = {"apiOrigin": sys.argv[1]}
            try:
                check_tag_colors(playwright, page, sys.argv[1], receipt)
            finally:
                Path("/tmp/web-library-tag-colors.json").write_text(
                    json.dumps(receipt, indent=2) + "\n"
                )
        elif sys.argv[2:] == ["--delete"]:
            check_delete_tag(page, sys.argv[1])
        else:
            check_item_tags(page, sys.argv[1])
        browser.close()
