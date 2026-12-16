import hashlib
import sys
import tempfile
from urllib.parse import parse_qs, urlsplit

from credentials import api_url, sign_in
from origin_links import UI_ORIGIN, launch_browser, open_stored_file, web_get
from playwright.sync_api import APIRequestContext, Page, Route, expect, sync_playwright

PARENT = "PARENT22"
FILENAME = "Parent attachment.txt"
PAYLOAD = b"A file attached to the selected book.\n"


def check_parent_upload(
    page: Page,
    download: APIRequestContext,
    items: str,
    parent_key: str,
    parent_title: str,
    existing: tuple[str, str] | None = None,
    payload: bytes = PAYLOAD,
) -> str:
    parent = page.locator(f'[role="row"][data-key="{parent_key}"]')
    parent.get_by_text(parent_title, exact=True).click()
    tab = page.get_by_role("tab", name="Attachments", exact=True)
    tab.click()
    attachments = page.get_by_role("list", name="Attachments")
    if existing:
        expect(attachments.get_by_text(existing[1], exact=True)).to_be_visible()

    with page.expect_response(
        lambda response: (
            response.request.method == "POST"
            and response.url.startswith(items + "/")
            and response.url.endswith("/file")
            and (response.request.post_data or "").startswith("upload=")
        )
    ) as registered:
        with page.expect_response(
            lambda response: (
                response.request.method == "POST"
                and response.url.partition("?")[0] == items
            )
        ) as created:
            page.locator('input.add-attachment[type="file"]').set_input_files(
                {"name": FILENAME, "mimeType": "text/plain", "buffer": payload}
            )
        assert created.value.status == 200, created.value.status
        batch = created.value.json()
        assert not batch["failed"] and set(batch["successful"]) == {"0"}, batch
        child = batch["successful"]["0"]
        assert child["data"]["parentItem"] == parent_key
        key = child["key"]
        file_url = f"{items}/{key}/file"
    assert registered.value.url == file_url and registered.value.status == 204
    assert set(parse_qs(registered.value.request.post_data or "")) == {"upload"}

    page.reload()
    expect(parent).to_have_attribute("aria-selected", "true")
    tab.click()
    expect(
        attachments.locator(f'[data-key="{key}"]').get_by_text(FILENAME, exact=True)
    ).to_be_visible()
    children = web_get(page, f"{items}/{parent_key}/children", "include")
    expected_keys = [key, existing[0]] if existing else [key]
    assert sorted(item["key"] for item in children) == sorted(expected_keys)
    saved = next(item for item in children if item["key"] == key)
    assert saved["data"]["parentItem"] == parent_key
    assert saved["data"]["filename"] == FILENAME
    assert (
        saved["data"]["md5"] == hashlib.md5(payload, usedforsecurity=False).hexdigest()
    )
    assert saved["links"]["enclosure"]["href"] == file_url

    signed = web_get(page, file_url + "/view/url", "include", json_body=False)
    storage = urlsplit(signed)
    assert (storage.scheme, storage.netloc) == ("http", "127.0.0.1:9000")
    assert storage.path.startswith("/zotero/")
    assert parse_qs(storage.query).get("X-Amz-Signature")
    response = download.get(signed, max_redirects=0)
    assert response.status == 200, response.status
    assert response.body() == payload
    return key


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        context = browser.new_context(service_workers="block")
        download = playwright.request.new_context()
        page = context.new_page()
        page.goto(UI_ORIGIN)
        sign_in(page)
        key = check_parent_upload(
            page,
            download,
            api_url(sys.argv[1], "/users/101/items"),
            PARENT,
            "First source",
            ("ATTACH22", "First source appendix"),
        )
        file_url = f"{api_url(sys.argv[1])}/users/101/items/{key}/file"
        row = page.get_by_role("list", name="Attachments").locator(
            f'[data-key="{key}"]'
        )
        action = row.get_by_title("Download Attachment", exact=True)

        def release_after_open(route: Route) -> None:
            if len(context.pages) == 1:
                context.wait_for_event("page")
            route.continue_()

        page.route(file_url + "/view/url**", release_after_open, times=1)
        for _ in range(2):
            row.hover()
            open_stored_file(page, file_url, action.click, PAYLOAD)
        download.dispose()
        browser.close()
