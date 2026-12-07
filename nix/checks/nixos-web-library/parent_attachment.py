import hashlib
import sys
import tempfile
from urllib.parse import parse_qs, urlsplit

from origin_links import UI_ORIGIN, launch_browser, web_get
from playwright.sync_api import APIRequestContext, Page, expect, sync_playwright

PARENT = "PARENT22"
FILENAME = "Parent attachment.txt"
PAYLOAD = b"A file attached to the selected book.\n"


def check_parent_upload(
    page: Page, download: APIRequestContext, api_origin: str
) -> None:
    items = api_origin + "/xotero/web/api/users/101/items"
    page.goto(UI_ORIGIN)
    page.get_by_role("button", name="Sign in", exact=True).click()
    parent = page.locator(f'[role="row"][data-key="{PARENT}"]')
    parent.get_by_text("First source", exact=True).click()
    tab = page.get_by_role("tab", name="Attachments", exact=True)
    tab.click()
    attachments = page.get_by_role("list", name="Attachments")
    expect(attachments.get_by_text("First source appendix", exact=True)).to_be_visible()

    with (
        page.expect_response(
            lambda response: (
                response.request.method == "POST"
                and response.url.partition("?")[0] == items
            )
        ) as created,
        page.expect_response(
            lambda response: (
                response.request.method == "POST"
                and response.url.startswith(items + "/")
                and response.url.endswith("/file")
                and (response.request.post_data or "").startswith("upload=")
            )
        ) as registered,
    ):
        page.locator('input.add-attachment[type="file"]').set_input_files(
            {"name": FILENAME, "mimeType": "text/plain", "buffer": PAYLOAD}
        )

    assert created.value.status == 200, created.value.status
    batch = created.value.json()
    assert not batch["failed"] and set(batch["successful"]) == {"0"}, batch
    child = batch["successful"]["0"]
    assert child["data"]["parentItem"] == PARENT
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
    children = web_get(page, f"{items}/{PARENT}/children", "include")
    assert sorted(item["key"] for item in children) == sorted(("ATTACH22", key))
    saved = next(item for item in children if item["key"] == key)
    assert saved["data"]["parentItem"] == PARENT
    assert saved["data"]["filename"] == FILENAME
    assert (
        saved["data"]["md5"] == hashlib.md5(PAYLOAD, usedforsecurity=False).hexdigest()
    )
    assert saved["links"]["enclosure"]["href"] == file_url

    signed = web_get(page, file_url + "/view/url", "include", json_body=False)
    storage = urlsplit(signed)
    assert (storage.scheme, storage.netloc) == ("http", "127.0.0.1:9000")
    assert storage.path.startswith("/zotero/")
    assert parse_qs(storage.query).get("X-Amz-Signature")
    response = download.get(signed, max_redirects=0)
    assert response.status == 200, response.status
    assert response.body() == PAYLOAD


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        context = browser.new_context(service_workers="block")
        download = playwright.request.new_context()
        check_parent_upload(context.new_page(), download, sys.argv[1])
        download.dispose()
        browser.close()
