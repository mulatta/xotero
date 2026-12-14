import json
import re
import sys
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from credentials import REFRESH_PATH, api_path, check_write, sign_in, write_proof
from origin_links import UI_ORIGIN, launch_browser, navigation_response
from playwright.sync_api import Page, Request, Response, expect, sync_playwright

INITIAL = "Transcribe the first page."
EDITED = "Transcribe the first page and its margin."
API_PATH = api_path("/")
FONT_PATH = "/static/web-library/fonts/36AC02_5_0.woff2"
EDITOR_ROOT = "/static/web-library/note-editor/"
EDITOR_PATH = EDITOR_ROOT + "editor.html"


def check_personal_note(page: Page, api_origin: str, receipt: dict) -> None:
    items_url = api_origin + API_PATH + "users/101/items"
    template_url = api_origin + API_PATH + "items/new"

    def is_note_template(response: Response) -> bool:
        return (
            response.request.method == "GET"
            and response.url.partition("?")[0] == template_url
            and parse_qs(urlsplit(response.url).query).get("itemType") == ["note"]
        )

    with page.expect_response(
        lambda r: r.request.method == "GET" and r.url == UI_ORIGIN + FONT_PATH
    ) as font:
        page.goto(UI_ORIGIN)
        sign_in(page)

    response = font.value
    media_type = (response.header_value("content-type") or "").split(";", 1)[0]
    assert response.status == 200 and media_type == "font/woff2", (
        response.url,
        response.status,
        media_type,
    )
    receipt["fontAsset"] = {
        "url": response.url,
        "status": response.status,
        "contentType": media_type,
    }

    button = page.get_by_title("New Standalone Note", exact=True)
    expect(button).to_be_enabled()
    page.wait_for_load_state("networkidle")
    start = len(receipt["requests"])
    with (
        page.expect_response(is_note_template) as template,
        page.expect_response(
            lambda r: (
                r.request.method == "POST" and r.url.partition("?")[0] == items_url
            )
        ) as create,
        page.expect_response(
            lambda r: r.request.method == "GET" and r.url == UI_ORIGIN + EDITOR_PATH
        ) as entry,
        page.expect_response(UI_ORIGIN + EDITOR_ROOT + "editor.js") as script,
        page.expect_response(UI_ORIGIN + EDITOR_ROOT + "editor.css") as stylesheet,
    ):
        button.click()

    assets = {}
    for response, media_types in (
        (entry.value, {"text/html"}),
        (script.value, {"application/javascript", "text/javascript"}),
        (stylesheet.value, {"text/css"}),
    ):
        media_type = (response.header_value("content-type") or "").split(";", 1)[0]
        assert response.status == 200 and media_type in media_types, (
            response.url,
            response.status,
            media_type,
        )
        assets[urlsplit(response.url).path] = {
            "status": response.status,
            "contentType": media_type,
        }
    receipt["editorAssets"] = assets

    assert template.value.status == 200, template.value.text()
    assert template.value.json()["itemType"] == "note"
    assert create.value.status == 200, create.value.text()
    payload = create.value.request.post_data_json
    assert isinstance(payload, list), payload
    [submitted] = payload
    assert submitted["itemType"] == "note" and submitted["note"] == "", submitted
    batch = create.value.json()
    assert set(batch["successful"]) == {"0"} and not batch["failed"], batch
    created = batch["successful"]["0"]
    key = created["key"]
    assert re.fullmatch(r"[2-9A-NP-Z]{8}", key), key
    assert batch["success"]["0"] == key and created["data"]["note"] == "", batch
    version = created["version"]
    assert create.value.header_value("last-modified-version") == str(version)
    receipt.update(key=key, createdVersion=version, saves=[])

    frame = page.frame_locator(f'iframe[src="{EDITOR_PATH}"]')
    editor = frame.locator('.ProseMirror[contenteditable="true"]')
    note_url = UI_ORIGIN + f"/reader/items/{key}/library"
    item_url = items_url + f"/{key}"
    expect(page).to_have_url(note_url)

    def is_note_read(response: Response) -> bool:
        return (
            response.request.method == "GET"
            and response.url.partition("?")[0] == items_url
            and parse_qs(urlsplit(response.url).query).get("itemKey") == [key]
        )

    for text in (INITIAL, EDITED):
        expect(editor).to_be_visible()
        proof = write_proof(page)
        with page.expect_response(
            lambda r: (
                r.request.method == "PATCH" and r.url.partition("?")[0] == item_url
            )
        ) as save:
            editor.click()
            editor.press("Control+a")
            page.keyboard.insert_text(text)

        response = save.value
        assert response.status == 204, (response.status, response.text())
        assert response.request.header_value("if-unmodified-since-version") == str(
            version
        )
        assert response.request.header_value("origin") == UI_ORIGIN
        check_write(response.request, proof)
        payload = response.request.post_data_json
        assert isinstance(payload, dict) and isinstance(payload.get("note"), str), (
            payload
        )
        html = payload["note"]
        version += 1
        assert response.header_value("last-modified-version") == str(version)
        expect(editor).to_have_text(text)

        response, body = navigation_response(page, page.reload, is_note_read)
        assert response.status == 200, body
        assert response.header_value("cache-control") == "no-store"
        [saved] = json.loads(body)
        assert (saved["key"], saved["version"]) == (key, version), saved
        assert saved["data"]["itemType"] == "note", saved
        assert saved["data"]["note"] == html, saved
        expect(page).to_have_url(note_url)
        expect(editor).to_have_text(text)
        page.wait_for_load_state("networkidle")
        receipt["saves"].append({"version": version, "html": html, "text": text})

    requests = receipt["requests"][start:]
    api_requests = [
        (m, u)
        for m, u in requests
        if u.startswith(api_origin + "/")
        and not urlsplit(u).path.startswith("/xotero/")
    ]
    assert not any(
        urlsplit(u).path.startswith(("/users/", "/groups/", "/items/"))
        for _, u in requests
        if not u.startswith(api_origin + "/")
    ), requests
    assert [
        (m, u.partition("?")[0])
        for m, u in api_requests
        if m in {"POST", "PATCH", "PUT", "DELETE"}
    ] == [
        ("POST", items_url),
        ("PATCH", item_url),
        ("PATCH", item_url),
    ], api_requests
    assert sum(u.partition("?")[0] == template_url for _, u in api_requests) == 1, (
        api_requests
    )
    assert (
        sum(
            m == "GET"
            and u.partition("?")[0] == items_url
            and parse_qs(urlsplit(u).query).get("itemKey") == [key]
            for m, u in api_requests
        )
        == 2
    ), api_requests
    renewals = [u for m, u in requests if (m, u) == ("POST", api_origin + REFRESH_PATH)]
    assert len(renewals) == len(receipt["saves"]), requests


if __name__ == "__main__":
    report: dict = {"requests": [], "responses": [], "failed": [], "pageErrors": []}

    def record(request: Request) -> None:
        report["requests"].append((request.method, request.url))

    try:
        with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
            browser = launch_browser(playwright, data)
            context = browser.new_context(service_workers="block")
            page = context.new_page()
            page.on("request", record)
            page.on(
                "response",
                lambda r: report["responses"].append(
                    (r.request.method, r.url, r.status)
                ),
            )
            page.on(
                "requestfailed", lambda r: report["failed"].append((r.url, r.failure))
            )
            page.on("pageerror", lambda error: report["pageErrors"].append(str(error)))
            check_personal_note(page, sys.argv[1], report)
            browser.close()
    finally:
        Path("/tmp/web-library-personal-notes.json").write_text(
            json.dumps(report, indent=2) + "\n"
        )
