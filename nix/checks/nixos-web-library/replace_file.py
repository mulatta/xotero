import hashlib
import json
import sys
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from origin_links import UI_ORIGIN, launch_browser, web_get
from playwright.sync_api import Page, Response, expect, sync_playwright

STORAGE = "http://127.0.0.1:9000/zotero"
ORIGINAL = b"w9\x00\x80\xff\n"
REPLACEMENT = b"Personal attachment replacement\n"
FILENAME = "w9-replacement.txt"
MIME = "text/plain"
PRIVATE_HEADERS = {"authorization", "cookie", "x-xotero-csrf", "zotero-api-key"}


def check_replacement(
    page: Page, item_url: str, key: str, original_bytes: bytes
) -> dict:
    file_url = item_url + "/file"
    old_md5 = hashlib.md5(original_bytes, usedforsecurity=False).hexdigest()
    new_md5 = hashlib.md5(REPLACEMENT, usedforsecurity=False).hexdigest()
    row = page.locator(f'[role="row"][data-key="{key}"]')
    expect(row).to_be_visible()
    original = web_get(page, item_url, "include")
    expect(row.get_by_text(original["data"]["title"], exact=True)).to_be_visible()
    assert original["data"]["md5"] == old_md5
    assert original["links"].get("enclosure", {}).get("href") == file_url, (
        "Registered attachment lacks its file enclosure"
    )
    row.click()
    upload = page.locator('.upload-new input[type="file"]')
    expect(page.get_by_text("Upload New", exact=True)).to_be_visible()

    writes: list[Response] = []

    def record(response: Response) -> None:
        if response.request.method in {"POST", "PATCH", "PUT", "DELETE"}:
            writes.append(response)

    page.on("response", record)
    with page.expect_response(
        lambda r: (
            r.url.partition("?")[0] == file_url
            and r.request.method == "POST"
            and (r.request.post_data or "").startswith("upload=")
        )
    ):
        upload.set_input_files(
            {"name": FILENAME, "mimeType": MIME, "buffer": REPLACEMENT}
        )
    page.remove_listener("response", record)
    observed = [(r.request.method, r.url.partition("?")[0], r.status) for r in writes]
    assert observed == [
        ("PATCH", item_url, 204),
        ("POST", file_url, 200),
        ("POST", STORAGE, 201),
        ("POST", file_url, 204),
    ], observed
    metadata, approval, storage, registration = writes
    patch = metadata.request.post_data_json
    assert {k: patch[k] for k in ("filename", "title", "contentType")} == {
        "filename": FILENAME,
        "title": FILENAME,
        "contentType": MIME,
    }
    assert metadata.request.header_value("if-unmodified-since-version") == str(
        original["version"]
    )
    for response in (approval, registration):
        headers = response.request.all_headers()
        assert headers.get("if-match") == old_md5
        assert "if-none-match" not in headers
        assert {"cookie", "x-xotero-csrf"} <= headers.keys()
        assert {"authorization", "zotero-api-key"}.isdisjoint(headers)
    form = approval.request.post_data
    fields = parse_qs(form or "")
    assert set(fields) == {"md5", "filename", "filesize", "mtime"}
    assert fields["md5"] == [new_md5]
    assert fields["filename"] == [FILENAME]
    assert fields["filesize"] == [str(len(REPLACEMENT))]
    assert parse_qs(registration.request.post_data or "") == {
        "upload": [approval.json()["uploadKey"]]
    }
    assert PRIVATE_HEADERS.isdisjoint(storage.request.all_headers())
    assert storage.headers["access-control-allow-origin"] == UI_ORIGIN
    version = int(registration.headers["last-modified-version"])
    assert (
        version > int(metadata.headers["last-modified-version"]) > original["version"]
    )

    stale_status, stale_version = page.evaluate(
        """async ({url, oldMd5, body}) => {
            const response = await fetch(url, {
                method: "POST",
                headers: {
                    "Content-Type": "application/x-www-form-urlencoded",
                    "If-Match": oldMd5,
                },
                body,
            });
            return [response.status, response.headers.get("Last-Modified-Version")];
        }""",
        {"url": file_url, "oldMd5": old_md5, "body": form},
    )
    assert stale_status == 412, stale_status
    assert stale_version == str(version)

    item = web_get(page, item_url, "include")
    assert item["key"] == key and item["version"] == version
    assert item["data"]["md5"] == new_md5
    assert item["data"]["filename"] == item["data"]["title"] == FILENAME
    assert item["data"]["contentType"] == MIME
    assert item["links"]["enclosure"] == {
        "href": file_url,
        "type": MIME,
        "title": FILENAME,
        "length": len(REPLACEMENT),
    }

    with page.expect_response(
        lambda r: (
            r.url.partition("?")[0] == file_url + "/view/url"
            and r.request.method == "GET"
        )
    ) as view:
        page.reload()
        expect(row).to_have_attribute("aria-selected", "true")
        expect(row.get_by_text(FILENAME, exact=True)).to_be_visible()
    assert view.value.status == 200, view.value.status
    assert view.value.headers["cache-control"] == "no-store"
    signed_url = view.value.text()
    assert signed_url.startswith(STORAGE + "/")
    download = page.get_by_role("button", name="Download Attachment", exact=True)
    expect(download).to_have_attribute("href", signed_url)
    with page.context.expect_event(
        "response",
        predicate=lambda r: r.url == signed_url and r.request.method == "GET",
    ) as downloaded:
        download.click()
    assert downloaded.value.status == 200, downloaded.value.status
    assert PRIVATE_HEADERS.isdisjoint(downloaded.value.request.all_headers())
    assert downloaded.value.body() == REPLACEMENT
    return {
        "key": key,
        "version": version,
        "writes": [
            [method, urlsplit(url).path, status] for method, url, status in observed
        ],
        "stale": stale_status,
        "download": downloaded.value.status,
        "downloadBytes": len(REPLACEMENT),
    }


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        context = browser.new_context(service_workers="block")
        page = context.new_page()
        page.goto(UI_ORIGIN)
        page.get_by_role("button", name="Sign in", exact=True).click()
        item_url = f"{sys.argv[1]}/xotero/web/api/users/101/items/{sys.argv[2]}"
        evidence = check_replacement(page, item_url, sys.argv[2], ORIGINAL)
        Path("/tmp/web-library-replace-file.json").write_text(json.dumps(evidence))
        browser.close()
