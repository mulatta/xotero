import json
import sys
import tempfile
from collections import Counter, defaultdict
from hashlib import md5
from urllib.parse import parse_qs, urlsplit

from credentials import api_path, api_url
from group_navigation import sign_in_group_page, sign_in_group_user
from guest_sql import sql
from journey_metrics import route_class
from origin_links import launch_browser, web_get
from personal_notes import EDITOR_PATH
from playwright.sync_api import (
    Locator,
    Page,
    Request,
    Response,
    expect,
    sync_playwright,
)


def check_personal_reads(urls: list[str], api_origin: str) -> None:
    refreshes: dict[str, Counter[str]] = defaultdict(Counter)
    colors = 0
    for url in urls:
        assert url.startswith(api_url(api_origin, "/")), urlsplit(url).netloc
        parts = urlsplit(url)
        path = parts.path.removeprefix(api_path("/users/101/"))
        params = parse_qs(parts.query, keep_blank_values=True)
        if "since" in params:
            (version,) = params["since"]
            refreshes[version][path] += 1
        elif path == "settings/tagColors":
            colors += 1
    for version, paths in refreshes.items():
        assert paths == Counter({"items": 1, "collections": 1, "deleted": 1}), (
            version,
            paths,
        )
    rounds = len(refreshes)
    assert rounds <= 3, refreshes
    assert colors == 2 + rounds, (colors, refreshes)
    assert len(urls) == 19 + 4 * rounds, (len(urls), refreshes)


def paste(page: Page, editor: Locator) -> None:
    page.context.grant_permissions(["clipboard-read", "clipboard-write"])
    editor.click()
    editor.press("Control+End")
    page.evaluate("""async () => {
        const canvas=document.createElement("canvas")
        canvas.width=24
        canvas.height=16
        const c=canvas.getContext("2d")
        c.fillStyle="#2255cc"
        c.fillRect(0,0,24,16)
        const blob=await new Promise(resolve=>canvas.toBlob(resolve))
        await navigator.clipboard.write([new ClipboardItem({"image/png":blob})])
    }""")
    page.keyboard.press("Control+v")


def open_note(page: Page, library: str, editable: bool) -> Locator:
    page.locator(f'[role="treeitem"][data-key="{library}"]').click()
    page.locator('[role="row"][data-key="PICNT222"]').click()
    selector = f'.ProseMirror[contenteditable="{str(editable).lower()}"]'
    editor = page.frame_locator(f'iframe[src="{EDITOR_PATH}"]').locator(selector)
    expect(editor).to_contain_text("A chart")
    return editor


def check_picture(editor: Locator) -> None:
    picture = editor.locator("img[src]")
    expect(picture).to_have_count(1)
    expect(picture).to_have_js_property("naturalWidth", 24)
    expect(picture).to_have_js_property("naturalHeight", 16)


if __name__ == "__main__":
    api_origin = sys.argv[1]
    group = "--group" in sys.argv
    if group:
        lid, lib, scope, actor, user = 100, "g910", "groups/910", "owner", 202
    else:
        lid = int(sql("select library_id from personal_libraries where user_id=101"))
        lib, scope, actor, user = "u101", "users/101", "reader", 101
    sql(f"""
        insert into object (library_id, kind, key, version, data)
        select id,'item','PICNT222',version,jsonb_build_object(
            'key','PICNT222','version',version,'itemType','note','note','<p>A chart</p>',
            'collections','[]'::jsonb,'tags','[]'::jsonb)
        from library where id={lid}
    """)
    with sync_playwright() as p, tempfile.TemporaryDirectory() as tmp:
        browser = launch_browser(p, tmp)
        page = browser.new_context(service_workers="block").new_page()
        reads: list[str] = []

        def record(request: Request) -> None:
            if route_class(request.method, request.url) == "api-read":
                reads.append(request.url)

        if not group:
            page.context.on("request", record)
        sign_in_group_page(page, api_origin, actor, user)
        editor = open_note(page, lib, True)

        items = f"{api_url(api_origin)}/{scope}/items"
        note = items + "/PICNT222"

        def saved(response: Response) -> bool:
            if (
                response.request.method != "PATCH"
                or response.url.partition("?")[0] != note
            ):
                return False
            fields = response.request.post_data_json
            return isinstance(fields, dict) and "data-attachment-key" in fields.get(
                "note", ""
            )

        with page.expect_response(saved) as written:
            paste(page, editor)
        assert written.value.status == 204
        [child] = web_get(page, note + "/children", "include")
        data = child["data"]
        key = data["key"]
        assert data["itemType"] == "attachment"
        assert data["parentItem"] == "PICNT222"
        assert data["linkMode"] == "embedded_image"
        assert data["contentType"] == "image/png"
        payload = web_get(page, note, "include")["data"]["note"]
        assert f'data-attachment-key="{key}"' in payload
        assert "data:image" not in payload
        row = json.loads(
            sql(f"""
            select jsonb_build_array(n.data->>'note',i.data->>'parentItem',f.md5)
            from object n join object i using (library_id)
            join file f on f.library_id=i.library_id and f.item_key=i.key
            where n.library_id={lid} and n.kind='item' and n.key='PICNT222'
            and i.kind='item' and i.key='{key}'
        """)
        )
        assert row == [payload, "PICNT222", data["md5"]]
        url = web_get(page, items + f"/{key}/file/view/url", "include", json_body=False)
        image = page.request.get(url)
        assert image.status == 200 and image.headers["content-type"] == "image/png"
        assert md5(image.body(), usedforsecurity=False).hexdigest() == data["md5"]
        page.reload()
        expect(editor).to_contain_text("A chart")
        check_picture(editor)
        if group:
            viewer = sign_in_group_user(browser, api_origin, "viewer", 303)
            check_picture(open_note(viewer, lib, False))
        browser.close()
        if not group:
            check_personal_reads(reads, api_origin)
