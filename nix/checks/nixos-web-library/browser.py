import base64
import hashlib
import json
import re
import subprocess
import sys
import tempfile
from collections import Counter
from datetime import UTC, datetime
from pathlib import Path
from time import monotonic, sleep
from typing import TypedDict
from urllib.parse import parse_qs, quote, urlencode, urlsplit
from urllib.request import Request as ApiRequest
from urllib.request import urlopen

from origin_links import launch_browser
from playwright.sync_api import (
    Locator,
    Page,
    Request,
    Response,
    WebSocketRoute,
    expect,
    sync_playwright,
)

ui_origin = "https://library.example.test"
api_origin = sys.argv[-1]
cross_origin = ui_origin != api_origin
third_origin = "https://third.example.test"
config_path = "/xotero/web/config"
session_path = "/xotero/web/session"
library_path = "/xotero/web/api/users/101"
private_list_paths = {library_path + "/items", library_path + "/items/top"}
items_path = library_path + "/items"
storage_origin = "http://127.0.0.1:9000"
storage_post_url = storage_origin + "/zotero"
private_headers = {"authorization", "cookie", "zotero-api-key", "x-xotero-csrf"}
template_path = "/xotero/web/api/items/new"


class NetworkResponse(TypedDict):
    method: str
    origin: str
    path: str
    resource: str
    status: int


network: list[NetworkResponse] = []
external: list[str] = []
performance: dict[str, dict[str, float] | int] = {}
page_errors: list[str] = []
edit: dict[str, int | str] = {}
collection: dict[str, int | str] = {}
subcollection: dict[str, int | str] = {}
search: dict[str, list[str] | str] = {}
fulltext: dict[str, object] = {}
trash_keys: dict[str, list[str]] = {}
routing: dict[str, int | str | None] = {}
upload_receipt: dict[str, int | str] = {}


def record(response: Response) -> None:
    request = response.request
    url = urlsplit(request.url)
    if url.scheme not in {"http", "https"}:
        return
    origin = f"{url.scheme}://{url.netloc}"
    network.append(
        {
            "method": request.method,
            "origin": origin,
            "path": url.path,
            "resource": request.resource_type,
            "status": response.status,
        }
    )


def preflight_count() -> int:
    if not cross_origin:
        return 0
    return len(Path("/var/log/nginx/web-preflight.log").read_text().splitlines())


def matches_search(response: Response, term: str, mode: str) -> bool:
    url = urlsplit(response.url)
    query = parse_qs(url.query)
    return (
        response.url.startswith(api_origin + "/")
        and response.request.method == "GET"
        and url.path == items_path + "/top"
        and query.get("q") == [term]
        and query.get("qmode") == [mode]
        and query.get("format", ["json"]) == ["json"]
    )


def post_file(
    page: Page, path: str, form: dict, csrf: str | None, if_match: str | None = None
) -> dict:
    return page.evaluate(
        """async ({url, body, csrf, ifMatch}) => {
            const headers = {"Content-Type": "application/x-www-form-urlencoded"};
            if (ifMatch === null) headers["If-None-Match"] = "*";
            else headers["If-Match"] = ifMatch;
            if (csrf !== null) headers["X-Xotero-CSRF"] = csrf;
            const response = await fetch(new Request(url, {
                method: "POST", credentials: "include", headers, body,
            }));
            return {
                status: response.status, body: await response.text(),
                version: response.headers.get("Last-Modified-Version"),
            };
        }""",
        {
            "url": api_origin + path,
            "body": urlencode(form),
            "csrf": csrf,
            "ifMatch": if_match,
        },
    )


def signed_post(page: Page, policy: dict, payload: bytes, prefix: str | None = None):
    return page.request.post(
        policy["url"],
        headers={"Content-Type": policy["contentType"], "Origin": ui_origin},
        data=(prefix or policy["prefix"]).encode()
        + payload
        + policy["suffix"].encode(),
        max_redirects=0,
    )


def file_view(page: Page, file_path: str) -> dict:
    return page.evaluate(
        """async url => {
            const response = await fetch(url, {credentials: "include", cache: "no-store"});
            return {status: response.status, body: await response.text()};
        }""",
        api_origin + file_path + "/view/url",
    )


def assert_uploaded_bytes(page: Page, file_path: str, expected: bytes) -> str:
    view = file_view(page, file_path)
    assert view["status"] == 200, view["status"]
    url = view["body"]
    assert urlsplit(url).netloc == urlsplit(storage_origin).netloc
    downloaded = page.request.get(url, max_redirects=0)
    assert downloaded.status == 200, downloaded.status
    assert downloaded.body() == expected
    return urlsplit(url).path


def upload_native_file(page: Page, csrf: str) -> None:
    payload = b"w9\x00\x80\xff\n"
    filename = "w9.bin"
    before = len(network)
    page.get_by_title("New Item", exact=True).click()
    expect(page.get_by_text("Upload File", exact=True)).to_be_visible()
    with (
        page.expect_response(
            lambda r: (
                r.url.split("?", 1)[0] == api_origin + template_path
                and parse_qs(urlsplit(r.url).query).get("linkMode") == ["imported_file"]
            )
        ) as template,
        page.expect_response(
            lambda r: (
                r.url.split("?", 1)[0] == api_origin + items_path
                and r.request.method == "POST"
            )
        ) as created,
        page.expect_response(
            lambda r: (
                r.url.startswith(api_origin + items_path + "/")
                and r.url.endswith("/file")
                and r.request.method == "POST"
                and (r.request.post_data or "").startswith("md5=")
            )
        ) as approved,
        page.expect_response(
            lambda r: r.url == storage_post_url and r.request.method == "POST"
        ) as stored,
        page.expect_response(
            lambda r: (
                r.url.startswith(api_origin + items_path + "/")
                and r.url.endswith("/file")
                and r.request.method == "POST"
                and (r.request.post_data or "").startswith("upload=")
            )
        ) as registered,
    ):
        page.locator(".btn-file input[type=file][data-no-toggle]").set_input_files(
            {
                "name": filename,
                "mimeType": "application/octet-stream",
                "buffer": payload,
            }
        )
    assert template.value.status == 200
    assert created.value.status == 200
    batch = created.value.json()
    assert set(batch["successful"]) == {"0"} and not batch["failed"], batch
    item = batch["successful"]["0"]
    assert item["data"]["filename"] == filename
    assert not item["data"].get("parentItem")
    key = item["key"]
    file_path = f"{items_path}/{key}/file"
    assert approved.value.status == 200
    assert approved.value.url == registered.value.url == api_origin + file_path
    approval_form = parse_qs(approved.value.request.post_data or "")
    assert set(approval_form) == {"md5", "filename", "filesize", "mtime"}
    assert approval_form["md5"] == [
        hashlib.md5(payload, usedforsecurity=False).hexdigest()
    ]
    assert approval_form["filename"] == [filename]
    assert approval_form["filesize"] == [str(len(payload))]
    policy = approved.value.json()
    assert parse_qs(registered.value.request.post_data or "") == {
        "upload": [policy["uploadKey"]]
    }
    assert stored.value.status == 201
    assert registered.value.status == 204
    assert registered.value.headers["last-modified-version"].isdigit()
    for response in (approved.value, registered.value):
        headers = response.request.all_headers()
        assert {"cookie", "x-xotero-csrf"} <= headers.keys()
        assert {"authorization", "zotero-api-key"}.isdisjoint(headers)
    assert private_headers.isdisjoint(stored.value.request.all_headers())
    assert stored.value.headers["access-control-allow-origin"] == ui_origin
    writes = [
        (entry["origin"], entry["path"], entry["status"])
        for entry in network[before:]
        if entry["method"] == "POST"
    ]
    assert writes == [
        (api_origin, items_path, 200),
        (api_origin, file_path, 200),
        (storage_origin, "/zotero", 201),
        (api_origin, file_path, 204),
    ], writes
    blob_path = assert_uploaded_bytes(page, file_path, payload)
    replay = signed_post(page, policy, b"x" * len(payload))
    assert replay.status == 201, replay.status
    assert assert_uploaded_bytes(page, file_path, payload) == blob_path
    upload_receipt.update(
        key=key,
        storage=stored.value.status,
        registration=registered.value.status,
        version=int(registered.value.headers["last-modified-version"]),
    )

    md5 = approval_form["md5"][0]
    mtime = int(approval_form["mtime"][0])
    renamed_filename = "w9 renamed.bin"
    form = {
        "md5": md5,
        "filename": renamed_filename,
        "filesize": len(payload),
        "mtime": mtime + 1,
    }
    before = len(network)
    assert post_file(page, file_path, form, None, md5)["status"] == 403
    renamed = post_file(page, file_path, form, csrf, md5)
    assert renamed["status"] == 200, renamed
    assert json.loads(renamed["body"]) == {"exists": 1}
    version = int(renamed["version"])
    assert version == int(upload_receipt["version"]) + 1
    wrong_filename = {**form, "filename": "unwanted.bin"}
    stale_md5 = "0" * 32
    stale = post_file(
        page, file_path, {**wrong_filename, "md5": stale_md5}, csrf, stale_md5
    )
    assert stale["status"] == 412, stale
    assert stale["version"] == str(version)
    wrong_size = post_file(
        page, file_path, {**wrong_filename, "filesize": len(payload) - 1}, csrf, md5
    )
    assert wrong_size["status"] == 400, wrong_size
    repeated = post_file(page, file_path, {**form, "mtime": mtime + 2}, csrf, md5)
    assert repeated == renamed, repeated
    assert all(
        entry["origin"] != storage_origin or entry["method"] != "POST"
        for entry in network[before:]
    )
    document = page.reload()
    assert document is not None and document.ok
    [saved] = page.evaluate(
        """async path => {
            const response = await fetch(path, {cache: "no-store", credentials: "include"});
            if (!response.ok) throw new Error(String(response.status));
            return response.json();
        }""",
        f"{api_origin}{items_path}?itemKey={key}",
    )
    assert saved["data"]["filename"] == renamed_filename, saved
    assert saved["data"]["md5"] == md5
    assert saved["data"]["mtime"] == mtime + 1
    assert saved["version"] == version == saved["data"]["version"]
    assert assert_uploaded_bytes(page, file_path, payload) == blob_path
    upload_receipt["renamedVersion"] = version


def prepare_revoked_upload(page: Page, csrf: str) -> tuple[str, str]:
    response = page.request.post(
        api_origin + items_path,
        headers={"Origin": ui_origin, "X-Xotero-CSRF": csrf},
        data=[
            {
                "itemType": "attachment",
                "linkMode": "imported_file",
                "title": "Unregistered browser attachment",
                "filename": "unregistered.bin",
                "contentType": "application/octet-stream",
            }
        ],
    )
    assert response.status == 200, response.status
    key = response.json()["successful"]["0"]["key"]
    path = f"{items_path}/{key}/file"
    payload = b"hello"
    form = {
        "md5": hashlib.md5(payload, usedforsecurity=False).hexdigest(),
        "filename": "unregistered.bin",
        "filesize": len(payload),
        "mtime": 1,
    }
    assert post_file(page, path, form, None)["status"] == 403
    oversized = post_file(page, path, {**form, "filesize": 256 * 1024 * 1024 + 1}, csrf)
    assert oversized["status"] == 413, oversized["status"]

    def approve() -> dict:
        response = post_file(page, path, form, csrf)
        assert response["status"] == 200, response["status"]
        policy = json.loads(response["body"])
        assert policy["url"] == storage_post_url
        return policy

    policy = approve()
    match = re.search(r'name="Policy"\r\n\r\n([^\r\n]+)', policy["prefix"])
    assert match is not None
    document = json.loads(base64.b64decode(match[1]))
    expires = datetime.fromisoformat(document["expiration"])
    assert 0 < (expires - datetime.now(UTC)).total_seconds() <= 300
    key_condition = next(
        cond["key"]
        for cond in document["conditions"]
        if isinstance(cond, dict) and "key" in cond
    )
    assert ["content-length-range", len(payload), len(payload)] in document[
        "conditions"
    ]
    switched_key = policy["prefix"].replace(
        f'name="key"\r\n\r\n{key_condition}\r\n',
        f'name="key"\r\n\r\n{key_condition}.other\r\n',
    )
    assert switched_key != policy["prefix"]
    assert 400 <= signed_post(page, policy, payload, switched_key).status < 500
    assert 400 <= signed_post(page, policy, payload + b"!").status < 500
    assert signed_post(page, policy, b"wrong").status == 201
    assert post_file(page, path, {"upload": policy["uploadKey"]}, csrf)["status"] == 400
    assert file_view(page, path)["status"] == 404

    policy = approve()
    assert signed_post(page, policy, payload).status == 201
    assert file_view(page, path)["status"] == 404
    upload_receipt["unregisteredKey"] = key
    return path, policy["uploadKey"]


def try_patch(
    page: Page, path: str, headers: dict[str, str], fields: dict[str, str]
) -> int:
    return page.evaluate(
        """async ({path, headers, fields}) => (await fetch(new Request(path, {
            method: "PATCH", credentials: "include",
            headers: {...headers, "Content-Type": "application/json"},
            body: JSON.stringify(fields),
        }))).status""",
        {"path": api_origin + path, "headers": headers, "fields": fields},
    )


def fill_identifier(page: Page, identifier: str) -> Locator:
    add = page.get_by_role("button", name="Add By Identifier")
    field = page.get_by_role("dialog", name="Add By Identifier").get_by_role("textbox")
    add.click()
    field.fill(identifier)
    return field


def save_isbn(page: Page, isbn: str, fields: dict[str, str]) -> dict:
    service_url = "https://translation.example.test/search"
    field = fill_identifier(page, isbn)

    def matches_write(request: Request) -> bool:
        return (
            request.method == "POST"
            and request.url.split("?", 1)[0] == api_origin + items_path
        )

    with page.expect_response(lambda r: matches_write(r.request)) as write:
        with page.expect_response(
            lambda r: r.url == service_url and r.request.method == "POST"
        ) as lookup:
            field.press("Enter")
        assert lookup.value.request.post_data == isbn
        if lookup.value.status != 200:
            alert = (
                "Zotero could not recognize the specified identifier. "
                "Please verify the identifier and try again."
            )
            expect(page.get_by_role("listitem").filter(has_text=alert)).to_be_visible()
            assert not any(matches_write(request) for request in page.requests())
            raise AssertionError(
                f"{lookup.value.url} returned {lookup.value.status}. "
                f"Visible alert: {alert} No personal item POST."
            )
        translated = lookup.value.json()
        assert len(translated) == 1, translated
        assert {name: translated[0].get(name) for name in fields} == fields, translated

    assert write.value.ok, write.value.status
    batch = write.value.json()
    assert not batch["failed"] and not batch["unchanged"], batch
    assert set(batch["successful"]) == {"0"}, batch
    item = batch["successful"]["0"]
    assert {name: item["data"].get(name) for name in fields} == fields, item
    return item


def add_identifier(page: Page, identifier: str, article: str, item_type: str) -> dict:
    service_url = "https://translation.example.test/search"
    field = fill_identifier(page, identifier)
    with (
        page.expect_response(
            lambda r: (
                r.request.method == "POST"
                and r.url.split("?")[0] == api_origin + items_path
            )
        ) as write,
        page.expect_response(service_url) as lookup,
    ):
        field.press("Enter")
    assert lookup.value.request.post_data == identifier.removeprefix("arXiv:")
    assert lookup.value.status == 200, lookup.value.status
    assert lookup.value.json()[0]["title"] == article
    assert write.value.ok, write.value.status
    batch = write.value.json()
    assert not batch["failed"] and set(batch["successful"]) == {"0"}, batch
    item = batch["successful"]["0"]
    assert item["data"]["itemType"] == item_type
    assert item["data"]["title"] == article
    page.reload()
    row = page.locator(f'[role="row"][data-key="{item["key"]}"]')
    expect(row.get_by_text(article, exact=True)).to_be_visible()
    return item["data"]


if sys.argv[1] == "--identifier":
    service_url = "https://translation.example.test/search"
    article = "Local identifier lookup article"
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        context = browser.new_context(service_workers="block")
        page = context.new_page()
        page.goto(ui_origin + "/")
        page.get_by_role("button", name="Sign in").click()
        add = page.get_by_role("button", name="Add By Identifier")
        field = page.get_by_role("dialog", name="Add By Identifier").get_by_role(
            "textbox"
        )
        context.on("response", record)
        add.click()
        field.fill("12345672")
        with page.expect_response(service_url) as missing:
            field.press("Enter")
        assert missing.value.request.post_data == "12345672"
        assert missing.value.status == 501, missing.value.status
        expect(
            page.get_by_role("listitem").filter(
                has_text="Zotero could not recognize the specified identifier. "
                "Please verify the identifier and try again.",
            )
        ).to_be_visible()
        assert not any(
            r["method"] == "POST" and r["path"] == items_path for r in network
        )
        page.reload()
        add_identifier(page, "12345671", article, "journalArticle")
        browser.close()
    sys.exit(0)


if sys.argv[1] == "--isbn":
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        page = browser.new_page(service_workers="block")
        page.goto(ui_origin)
        page.get_by_role("button", name="Sign in").click()

        isbn = "9780000000019"
        title = "Local ISBN book"
        fields = {"itemType": "book", "title": title, "ISBN": isbn}
        book = save_isbn(page, isbn, fields)
        key, version = book["key"], book["version"]
        assert isinstance(key, str) and key, book
        assert isinstance(version, int) and version > 0, book

        library = page.locator("#zotero-web-library")
        search_input = library.locator('input.search-input[type="search"]')
        search_path = f"/reader/search/{quote(title, safe='')}/titleCreatorYear"
        search_url = re.escape(ui_origin + search_path)
        with page.expect_response(
            lambda r: matches_search(r, title, "titleCreatorYear")
        ) as title_search:
            search_input.fill(title)
        assert title_search.value.ok, title_search.value.status
        expect(page).to_have_url(re.compile(search_url + r"(?:/|$)"))
        with page.expect_response(
            lambda r: matches_search(r, title, "titleCreatorYear")
        ) as reloaded_search:
            document = page.reload()
        assert document is not None and document.ok
        result = reloaded_search.value
        assert result.ok, (result.url, result.status, result.text())
        items = result.json()
        assert len(items) == 1, items
        saved = items[0]
        assert saved["key"] == key and saved["version"] == version, saved
        assert {name: saved["data"].get(name) for name in fields} == fields, saved
        row = library.locator(f'[role="row"][data-key="{key}"]')
        expect(row.get_by_text(title, exact=True)).to_be_visible()
        print(json.dumps({"apiOrigin": api_origin, "key": key, "version": version}))
        browser.close()
    sys.exit(0)


if sys.argv[1] == "--doi-arxiv":
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        page = browser.new_page(service_workers="block")
        page.goto(ui_origin)
        page.get_by_role("button", name="Sign in").click()
        doi = "10.1234/local-fixture"
        journal = add_identifier(page, doi, "Local DOI article", "journalArticle")
        assert journal["DOI"] == doi, journal
        preprint = add_identifier(
            page, "arXiv:2401.00001", "Local preprint", "preprint"
        )
        assert preprint["url"] == "https://arxiv.org/abs/2401.00001", preprint
        browser.close()
    sys.exit(0)


if sys.argv[1] == "--children":
    actions: list[str] = []
    child_receipt: dict[str, object] = {
        "profile": int(sys.argv[2]),
        "apiOrigin": api_origin,
        "actions": actions,
        "network": network,
        "pageErrors": page_errors,
    }
    try:
        with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
            browser = launch_browser(playwright, data)
            context = browser.new_context(service_workers="block")
            context.on("response", record)
            page = context.new_page()
            page.on("pageerror", lambda error: page_errors.append(str(error)))
            page.goto(ui_origin + "/")
            page.get_by_role("button", name="Sign in").click()
            parent = page.locator('[role="row"][data-key="PARENT22"]')
            parent.get_by_text("First source", exact=True).click()
            actions.append("Select First source")
            expect(parent).to_have_attribute("aria-selected", "true")
            tab = page.get_by_role("tab", name="Attachments", exact=True)
            expect(tab).to_be_visible()
            path = items_path + "/PARENT22/children"
            with page.expect_response(
                lambda r: (
                    r.request.method == "GET"
                    and r.url.split("?", 1)[0] == api_origin + path
                )
            ) as fetched:
                started = monotonic()
                tab.click()
                actions.append("Open Attachments")
            result = fetched.value
            child_receipt["openToResponseMs"] = (monotonic() - started) * 1000
            child_receipt["status"] = result.status
            assert result.status == 200, (result.status, path)
            attachments = page.get_by_role("list", name="Attachments")
            child = attachments.get_by_role("listitem")
            expect(child).to_have_count(1)
            expect(child).to_have_attribute("data-key", "ATTACH22")
            expect(
                child.get_by_text("First source appendix", exact=True)
            ).to_be_visible()
            child_receipt["openToVisibleMs"] = (monotonic() - started) * 1000
            child_receipt["renderedTitle"] = child.inner_text()
            children = [
                (item["key"], item["data"]["parentItem"]) for item in result.json()
            ]
            child_receipt["children"] = children
            assert children == [("ATTACH22", "PARENT22")], children
            assert not page_errors, page_errors
            browser.close()
    finally:
        receipt_json = json.dumps(child_receipt)
        Path(f"/tmp/web-library-children-{sys.argv[2]}.json").write_text(
            receipt_json + "\n"
        )
        print(receipt_json, flush=True)
    sys.exit(0)

title = sys.argv[1]
indexed_term = sys.argv[2]
content = sys.argv[3]
edited_title = title + " edited"

try:
    with tempfile.TemporaryDirectory() as browser_data, sync_playwright() as playwright:
        browser = launch_browser(playwright, browser_data)
        context = browser.new_context(service_workers="block")
        signed_url = ""
        context.on("response", record)

        def check_destination(request: Request) -> None:
            if urlsplit(request.url).scheme not in {"http", "https"}:
                return
            if (signed_url and request.url == signed_url) or (
                request.method == "POST" and request.url == storage_post_url
            ):
                headers = request.all_headers()
                assert private_headers.isdisjoint(headers)
                return
            if request.url.startswith((ui_origin + "/", api_origin + "/")):
                return
            if (
                cross_origin
                and request.method == "GET"
                and request.url
                in {
                    third_origin + "/",
                    third_origin + "/probe",
                }
            ):
                return
            external.append(request.url.partition("?")[0])

        def reject_websocket(route: WebSocketRoute) -> None:
            external.append(route.url)
            route.close()

        context.on("request", check_destination)
        context.route_web_socket("**/*", reject_websocket)
        page = context.new_page()
        page.on("pageerror", lambda error: page_errors.append(str(error)))
        document = page.goto(ui_origin + "/")
        assert document is not None and document.ok
        expect(page.get_by_role("button", name="Sign in")).to_be_visible()
        assert (
            page.evaluate(
                "async path => (await fetch(path, {cache: 'no-store', credentials: 'include'})).status",
                api_origin + items_path,
            )
            == 401
        )

        boot_from = len(network)
        boot_preflights = preflight_count()
        with (
            page.expect_response(
                lambda response: (
                    response.url == api_origin + session_path
                    and response.request.method == "POST"
                )
            ) as login,
            page.expect_response(
                lambda response: (
                    response.url == api_origin + config_path and response.ok
                )
            ) as config_response,
            page.expect_response(
                lambda response: (
                    response.url.startswith(api_origin + "/")
                    and urlsplit(response.url).path in private_list_paths
                )
            ) as listing,
            page.expect_response(
                lambda response: (
                    urlsplit(response.url).path == items_path + "/top/tags"
                    and response.request.method == "GET"
                )
            ) as tags,
        ):
            first_page_started = monotonic()
            page.get_by_role("button", name="Sign in").click()

        expect(
            page.locator("#zotero-web-library").get_by_text(title, exact=True)
        ).to_be_visible()
        first_page_ms = (monotonic() - first_page_started) * 1000
        assert tags.value.ok, tags.value.status
        [facet] = tags.value.json()
        assert facet["tag"] == "Manuscripts"
        assert facet["meta"]["numItems"] == 1
        assert (
            facet["links"]["self"]["href"]
            == api_origin + library_path + "/tags/Manuscripts"
        )
        expect(page.locator('[data-tag="Manuscripts"]')).to_be_visible()

        assert login.value.ok
        if cross_origin:
            cors = config_response.value.headers
            assert cors["access-control-allow-origin"] == ui_origin
            assert cors["access-control-allow-credentials"] == "true"
            assert "origin" in [
                part.strip().lower() for part in cors["vary"].split(",")
            ]
        assert config_response.value.headers["cache-control"] == "no-store"
        configured = config_response.value.json()
        assert configured == {
            "userID": 101,
            "apiKey": "",
            "apiConfig": {
                "apiAuthorityPart": urlsplit(api_origin).netloc,
                "apiScheme": "https",
                "apiPath": "xotero/web/api/",
                "credentials": "include" if cross_origin else "same-origin",
            },
        }
        host_config = page.locator("#zotero-web-library-config").text_content()
        assert host_config is not None
        upstream_config = json.loads(host_config)
        assert upstream_config["userId"] == str(configured["userID"])
        assert "userID" not in upstream_config
        assert upstream_config["apiConfig"] == configured["apiConfig"]
        assert upstream_config["apiKey"] == ""
        cookies = {cookie["name"]: cookie for cookie in context.cookies()}
        for name in ("__Host-xotero-session", "__Host-xotero-browser"):
            cookie = cookies[name]
            assert cookie["secure"] and cookie["httpOnly"]
            assert cookie["sameSite"] == ("None" if cross_origin else "Lax")
            assert cookie["domain"] == urlsplit(api_origin).hostname
            assert cookie["path"] == "/"
        response = listing.value
        assert response.ok, (response.url, response.status, response.text())
        assert response.headers["cache-control"] == "no-store"
        headers = response.request.all_headers()
        assert "__Host-xotero-session=" in headers["cookie"]
        assert "zotero-api-key" not in headers and "authorization" not in headers
        assert "key" not in parse_qs(urlsplit(response.url).query)
        assert any(item["data"]["title"] == title for item in response.json())
        page.wait_for_load_state("networkidle")
        assert not page_errors, page_errors
        assert not external, external
        boot_responses = Counter((entry["path"], entry["status"]) for entry in network)
        assert boot_responses[(urlsplit(response.url).path, 200)] == 1, boot_responses
        for pathname in (
            "/static/web-library/zotero-web-library.css",
            "/static/web-library/zotero-web-library.js",
            library_path + "/collections",
        ):
            assert boot_responses[(pathname, 200)], boot_responses
        csrf = page.evaluate("sessionStorage.getItem('csrfToken')")
        assert isinstance(csrf, str) and csrf
        assert csrf not in host_config
        writes_from = len(network)
        performance["firstPageApiRequests"] = sum(
            entry["path"].startswith("/xotero/web/api/")
            and entry["method"] != "OPTIONS"
            for entry in network[boot_from:]
        )
        edit_preflights = preflight_count()
        performance["firstPagePreflights"] = edit_preflights - boot_preflights
        edit_started = monotonic()
        page.get_by_title("New Item", exact=True).click()
        with (
            page.expect_response(
                lambda r: r.url.split("?", 1)[0] == api_origin + template_path
            ) as template,
            page.expect_response(
                lambda r: (
                    r.url.startswith(api_origin + "/")
                    and urlsplit(r.url).path == items_path
                    and r.request.method == "POST"
                )
            ) as create,
        ):
            page.get_by_label("New Item Type Picker").get_by_text(
                "Book", exact=True
            ).click()
        assert template.value.ok and template.value.json()["itemType"] == "book"
        assert parse_qs(urlsplit(template.value.url).query) == {
            "format": ["json"],
            "itemType": ["book"],
        }
        assert create.value.status == 200, create.value.text()
        create_headers = create.value.request.all_headers()
        assert "if-unmodified-since-version" not in create_headers
        create_payload = create.value.request.post_data_json
        assert isinstance(create_payload, list)
        assert create_payload[0]["itemType"] == "book"
        created = create.value.json()
        assert set(created["successful"]) == {"0"} and not created["failed"], created
        book = created["successful"]["0"]
        key = book["key"]
        assert re.fullmatch(r"[2-9A-NP-Z]{8}", key)
        assert book["data"]["title"] == ""
        key_path = f"{items_path}/{key}"
        assert int(create.value.headers["last-modified-version"]) == book["version"]

        library = page.locator("#zotero-web-library")
        row = library.locator(f'[role="row"][data-key="{key}"]')
        committed_title = row.get_by_text(edited_title, exact=True)
        title_field = page.locator('[data-key="title"]')
        title_field.locator(".editable").click()
        editor = title_field.locator("textarea.editable-control")
        editor.fill(edited_title)
        with page.expect_response(
            lambda r: (
                r.url.startswith(api_origin + "/")
                and urlsplit(r.url).path == key_path
                and r.request.method == "PATCH"
            )
        ) as patch:
            save_started = monotonic()
            editor.press("Enter")
        expect(committed_title).to_be_visible()
        edit_visible = monotonic()
        performance["visibleDurationMs"] = {
            "firstPage": first_page_ms,
            "createAndEdit": (edit_visible - edit_started) * 1000,
            "save": (edit_visible - save_started) * 1000,
        }
        assert patch.value.status == 204, patch.value.text()
        patch_headers = patch.value.request.all_headers()
        assert int(patch_headers["if-unmodified-since-version"]) == book["version"]
        patch_payload = patch.value.request.post_data_json
        assert isinstance(patch_payload, dict)
        assert patch_payload["title"] == edited_title
        for headers in (create_headers, patch_headers):
            assert headers["origin"] == ui_origin
            assert headers["x-xotero-csrf"] == csrf
            assert "__Host-xotero-session=" in headers["cookie"]
            assert "zotero-api-key" not in headers and "authorization" not in headers
        version = int(patch.value.headers["last-modified-version"])
        assert version == book["version"] + 1
        page.wait_for_load_state("networkidle")
        performance["editPreflights"] = preflight_count() - edit_preflights
        performance["editApiRequests"] = sum(
            entry["path"].startswith("/xotero/web/api/")
            and entry["method"] != "OPTIONS"
            for entry in network[writes_from:]
        )
        assert performance["firstPageApiRequests"] == 4, performance
        assert performance["editApiRequests"] == 3, performance
        assert performance["firstPagePreflights"] <= (5 if cross_origin else 0), (
            performance
        )
        assert performance["editPreflights"] <= (2 if cross_origin else 0), performance
        timings = {}
        for action, observed in [
            ("firstList", listing.value),
            ("template", template.value),
            ("create", create.value),
            ("edit", patch.value),
        ]:
            observed.finished()
            end = observed.request.timing["responseEnd"]
            assert end >= 0, (action, observed.request.timing)
            timings[action] = end
        performance["requestDurationMs"] = timings
        item_url = page.url
        assert urlsplit(item_url).path == f"/reader/items/{key}/library"
        document = page.reload()
        assert document is not None and document.ok
        expect(committed_title).to_be_visible()
        assert page.url == item_url
        page.wait_for_load_state("networkidle")
        saved_url = f"{api_origin}{items_path}?itemKey={key}"
        before = page.request.get(saved_url, headers={"Origin": ui_origin})
        assert before.status == 200, before.status
        [saved] = before.json()
        assert saved["key"] == key and saved["data"]["title"] == edited_title
        assert saved["version"] == version
        assert before.headers["last-modified-version"] == str(version)
        edit.update(key=key, createdVersion=book["version"], editedVersion=version)

        denied = page.request.patch(
            api_origin + key_path,
            headers={
                "Origin": third_origin,
                "X-Xotero-CSRF": csrf,
                "If-Unmodified-Since-Version": str(version),
            },
            data={"title": "Untrusted origin edit"},
            max_redirects=0,
        )
        edit["untrustedOriginStatus"] = denied.status
        assert denied.status == 403, denied.status
        after = page.request.get(saved_url, headers={"Origin": ui_origin})
        assert after.status == 200, after.status
        assert after.headers["last-modified-version"] == str(version)
        [unchanged] = after.json()
        assert unchanged["key"] == key and unchanged["version"] == version
        assert unchanged["data"] == saved["data"]
        page.screenshot(path="/tmp/web-library.png")

        search_input = library.locator('input.search-input[type="search"]')
        with page.expect_response(
            lambda r: matches_search(r, edited_title, "titleCreatorYear")
        ) as title_search:
            search_input.fill(edited_title)
        result = title_search.value
        assert result.ok, (result.url, result.status, result.text())
        search["matchingKeys"] = [item["key"] for item in result.json()]
        assert search["matchingKeys"] == [key], search

        search_path = f"/reader/search/{quote(edited_title, safe='')}/titleCreatorYear"
        search_url_pattern = re.escape(ui_origin + search_path)
        expect(page).to_have_url(
            re.compile(search_url_pattern + r"(?:/item-list|/library)?$")
        )
        committed_title.click()
        expect(page).to_have_url(
            re.compile(
                search_url_pattern
                + rf"/items/{key}(?:/item-list|/item-details|/library)?$"
            )
        )
        expect(row).to_have_attribute("aria-selected", "true")
        search_url = page.url

        with page.expect_response(
            lambda r: matches_search(r, edited_title, "titleCreatorYear")
        ) as reloaded_search:
            document = page.reload()
        assert document is not None and document.ok
        result = reloaded_search.value
        assert result.ok, (result.url, result.status, result.text())
        assert [item["key"] for item in result.json()] == search["matchingKeys"]
        expect(page).to_have_url(search_url)
        expect(row).to_have_attribute("aria-selected", "true")
        selected_key = library.locator(
            '[role="row"][data-key][aria-selected="true"]'
        ).get_attribute("data-key")
        assert selected_key is not None and selected_key == key
        search["selectedKey"] = selected_key
        expect(committed_title).to_be_visible()
        search["titleAfterReload"] = committed_title.inner_text()
        page.wait_for_load_state("networkidle")

        with page.expect_response(
            lambda r: matches_search(r, indexed_term, "titleCreatorYear")
        ) as indexed_title_search:
            search_input.fill(indexed_term)
        result = indexed_title_search.value
        assert result.status == 200, (result.url, result.status, result.text())
        fulltext["titleSearchKeys"] = [item["key"] for item in result.json()]
        assert fulltext["titleSearchKeys"] == [], fulltext

        library.get_by_title("Search Mode", exact=True).click()
        fulltext_item_path = f"{items_path}/WEBFULL2/fulltext"
        index_path = f"{library_path}/fulltext/index"
        api_key = Path("/etc/xotero-test/app-key").read_text().strip()
        payload = {
            "content": content,
            "indexedChars": len(content),
            "totalChars": len(content),
        }
        write = ApiRequest(
            "http://127.0.0.1:8189/users/101/items/WEBFULL2/fulltext",
            method="PUT",
            headers={
                "Content-Type": "application/json",
                "Zotero-API-Key": api_key,
                "Zotero-API-Version": "3",
            },
            data=json.dumps(payload).encode(),
        )
        with urlopen(write, timeout=10) as write_result:
            fulltext["writeStatus"] = write_result.status
            assert write_result.status == 204
            written_version = int(write_result.headers["Last-Modified-Version"])
            fulltext["writtenVersion"] = written_version
        assert written_version == version + 1, fulltext

        with page.expect_response(
            lambda r: matches_search(r, indexed_term, "everything")
        ) as indexed_search:
            page.locator('[data-qmode="everything"]').click()
        result = indexed_search.value
        fulltext["searchStatus"] = result.status
        assert result.status == 200, (result.url, result.status, result.text())
        headers = result.all_headers()
        fulltext["totalResults"] = headers.get("total-results")
        fulltext["reindexingHeader"] = headers.get("zotero-full-text-reindexing")
        assert fulltext["totalResults"] == "1", fulltext
        assert fulltext["reindexingHeader"] is None, fulltext
        assert headers["last-modified-version"] == str(written_version), fulltext
        matches = result.json()
        fulltext["fulltextSearchKeys"] = [item["key"] for item in matches]
        assert [
            (item["key"], item["data"]["itemType"], item["data"]["title"])
            for item in matches
        ] == [("WEBFULL2", "attachment", "Indexed manuscript")], matches
        result_rows = library.locator('[role="row"][data-key]:visible')
        expect(result_rows).to_have_count(1)
        expect(result_rows).to_have_attribute("data-key", "WEBFULL2")
        attachment_title = result_rows.get_by_text("Indexed manuscript", exact=True)
        expect(attachment_title).to_be_visible()
        fulltext["visibleTitle"] = attachment_title.inner_text()
        fulltext["progressElements"] = page.locator(
            ".fulltext-reindexing-progress, .fulltext-reindexing-popover"
        ).count()
        assert fulltext["progressElements"] == 0, fulltext
        assert all(entry["path"] != index_path for entry in network), network

        fulltext["item"], fulltext["index"] = page.evaluate(
            """async paths => {
                return Promise.all(paths.map(async path => {
                    const response = await fetch(path, {cache: "no-store", credentials: "include"});
                    return {
                        status: response.status,
                        version: response.headers.get("Last-Modified-Version"),
                        data: response.ok ? await response.json() : null,
                    };
                }));
            }""",
            [api_origin + fulltext_item_path, api_origin + index_path],
        )
        assert fulltext["item"] == {
            "status": 200,
            "version": str(written_version),
            "data": payload,
        }, fulltext
        assert fulltext["index"] == {
            "status": 200,
            "version": None,
            "data": {"status": "indexed"},
        }, fulltext

        paging = page.evaluate(
            """async path => {
                const response = await fetch(path, {cache: "no-store", credentials: "include"});
                return {
                    status: response.status, link: response.headers.get("Link"),
                    total: response.headers.get("Total-Results"),
                    version: response.headers.get("Last-Modified-Version")
                };
            }""",
            f"{api_origin}{library_path}/collections?limit=1",
        )
        routing["pagingStatus"] = paging["status"]
        routing["pagingLink"] = paging["link"]
        assert paging["status"] == 200, paging
        assert paging["link"] is not None, paging
        assert "/xotero/web/api/xotero/web/api/" not in paging["link"], paging
        links = re.findall(r"<([^>]+)>", paging["link"])
        assert links and all(
            url.split("?", 1)[0] == api_origin + library_path + "/collections"
            for url in links
        ), paging
        assert paging["total"] == "2", paging
        assert paging["version"] == str(written_version), paging

        assert [
            (entry["method"], entry["path"], entry["status"])
            for entry in network[writes_from:]
            if entry["method"] not in {"GET", "OPTIONS"}
        ] == [("POST", items_path, 200), ("PATCH", key_path, 204)]
        assert (
            sum(
                entry["path"] == template_path and entry["method"] == "GET"
                for entry in network[writes_from:]
            )
            == 1
        )

        with page.expect_response(
            lambda r: (
                r.request.method == "GET"
                and r.url.split("?", 1)[0] == api_origin + items_path + "/top"
            )
        ) as top_listing:
            document = page.goto(ui_origin + "/")
        assert document is not None and document.ok
        assert top_listing.value.status == 200
        library_url = ui_origin + "/reader/library"
        tag_url = ui_origin + "/reader/tags/Manuscripts/library"
        expect(page).to_have_url(library_url)
        rows = library.locator('[role="row"][data-key]:visible')
        expect(rows).to_have_count(4)
        row_keys = "rows => rows.map(row => row.dataset.key)"
        initial_keys = rows.evaluate_all(row_keys)
        assert set(initial_keys) == {key, "WEBATT22", "WEBBOOK2", "WEBFULL2"}
        assert initial_keys == [item["key"] for item in top_listing.value.json()]

        trash = library.get_by_role("treeitem", name="Trash", exact=True)
        trash_listing = api_origin + items_path + "/trash"
        for step, action in (("select", trash.click), ("reload", page.reload)):
            with page.expect_response(
                lambda r: (
                    r.request.method == "GET"
                    and r.url.split("?", 1)[0] == trash_listing
                )
            ) as fetched_trash:
                action()
            result = fetched_trash.value
            assert result.status == 200, (result.url, result.status)
            assert result.header_value("total-results") == "1"
            [trashed] = result.json()
            assert trashed["key"] == "WEBTRSH2"
            expect(page).to_have_url(ui_origin + "/reader/trash")
            expect(trash).to_have_attribute("aria-selected", "true")
            expect(rows).to_have_count(1)
            expect(rows).to_have_attribute("data-key", trashed["key"])
            expect(
                rows.get_by_text(trashed["data"]["title"], exact=True)
            ).to_be_visible()
            trash_keys[step] = rows.evaluate_all(row_keys)

        page.go_back()
        expect(page).to_have_url(library_url)
        expect(rows).to_have_count(len(initial_keys))
        trash_keys["return"] = rows.evaluate_all(row_keys)
        assert trash_keys["return"] == initial_keys

        with page.expect_response(
            lambda r: (
                urlsplit(r.url).path == items_path + "/top"
                and parse_qs(urlsplit(r.url).query).get("tag") == ["Manuscripts"]
            )
        ) as filtered:
            library.locator('[data-tag="Manuscripts"]').click()
        assert filtered.value.ok
        assert [item["key"] for item in filtered.value.json()] == ["WEBBOOK2"]
        expect(page).to_have_url(tag_url)
        expect(rows).to_have_count(1)
        expect(rows).to_have_attribute("data-key", "WEBBOOK2")
        document = page.reload()
        assert document is not None and document.ok, page.url
        expect(page).to_have_url(tag_url)
        expect(rows).to_have_count(1)
        expect(rows).to_have_attribute("data-key", "WEBBOOK2")
        page.go_back()
        expect(page).to_have_url(library_url)
        expect(rows).to_have_count(4)
        assert rows.evaluate_all(row_keys) == initial_keys

        publications = library.get_by_role(
            "treeitem", name="My Publications", exact=True
        )
        publication_path = api_origin + library_path + "/publications/items"
        publication_url = ""
        for step in ("navigate", "reload"):
            with (
                page.expect_response(
                    lambda response: (
                        response.url.split("?", 1)[0] == publication_path + "/top"
                        and response.request.method == "GET"
                        and parse_qs(urlsplit(response.url).query).get(
                            "format", ["json"]
                        )
                        == ["json"]
                    )
                ) as fetched,
                page.expect_response(
                    lambda response: (
                        response.url.split("?", 1)[0] == publication_path + "/tags"
                        and response.request.method == "GET"
                    )
                ) as facets,
            ):
                if step == "navigate":
                    publications.click()
                else:
                    document = page.reload()
                    assert document is not None and document.ok
            listing_response = fetched.value
            assert listing_response.ok, (listing_response.url, listing_response.status)
            assert listing_response.header_value("total-results") == "1"
            assert [item["key"] for item in listing_response.json()] == ["WEBBOOK2"]
            assert facets.value.ok, (facets.value.url, facets.value.status)
            assert [tag["tag"] for tag in facets.value.json()] == ["Manuscripts"]
            if step == "navigate":
                assert urlsplit(page.url).path.split("/")[1:3] == [
                    "reader",
                    "publications",
                ]
                publication_url = page.url
            else:
                expect(page).to_have_url(publication_url)
            expect(publications).to_have_attribute("aria-selected", "true")
            expect(rows).to_have_count(1)
            expect(rows.get_by_text(title, exact=True)).to_be_visible()
            expect(rows).to_have_attribute("data-key", "WEBBOOK2")
            routing[f"publications_{step}"] = rows.get_attribute("data-key")
            expect(library.locator('[data-tag="Manuscripts"]')).to_be_visible()

        root = library.get_by_role("treeitem", name="Web page one", exact=True)
        nested = library.get_by_role("treeitem", name="Web page two", exact=True)
        for node, collection_key, item_key in (
            (root, "WEBCLL23", "WEBBOOK2"),
            (nested, "WEBCLL02", "WEBFULL2"),
        ):
            node.click()
            expect(node).to_have_attribute("aria-selected", "true")
            expect(rows).to_have_count(1)
            expect(rows).to_have_attribute("data-key", item_key)
            collection_url = page.url
            assert urlsplit(collection_url).path.split("/")[1:4] == [
                "reader",
                "collections",
                collection_key,
            ]
            listing_url = (
                f"{api_origin}{library_path}/collections/{collection_key}/items/top"
            )
            with page.expect_response(
                lambda response: (
                    response.url.split("?", 1)[0] == listing_url
                    and response.request.method == "GET"
                )
            ) as fetched:
                document = page.reload()
            assert fetched.value.status == 200
            assert fetched.value.header_value("total-results") == "1"
            entries = fetched.value.json()
            assert [item["key"] for item in entries] == [item_key]
            if item_key == "WEBFULL2":
                assert "enclosure" not in entries[0]["links"], entries[0]["links"]
            assert document is not None and document.ok, page.url
            expect(page).to_have_url(collection_url)
            expect(node).to_have_attribute("aria-selected", "true")
            expect(rows).to_have_count(1)
            expect(rows).to_have_attribute("data-key", item_key)
            if collection_key == "WEBCLL23":
                root_url = collection_url
                root.press("ArrowRight")
                expect(nested).to_be_visible()

        page.go_back()
        expect(page).to_have_url(root_url)
        expect(root).to_have_attribute("aria-selected", "true")
        expect(rows).to_have_count(1)
        expect(rows).to_have_attribute("data-key", "WEBBOOK2")

        with page.expect_response(
            lambda r: (
                r.request.method == "GET"
                and r.url.startswith(api_origin + "/")
                and urlsplit(r.url).path in private_list_paths
            )
        ) as fetched:
            document = page.goto(library_url)
        assert document is not None and document.ok
        assert fetched.value.status == 200
        attachment = next(
            item for item in fetched.value.json() if item["key"] == "WEBATT22"
        )
        file_url = api_origin + items_path + "/WEBATT22/file"
        assert attachment["links"]["enclosure"] == {
            "href": file_url,
            "title": "notes.txt",
            "length": 5,
            "type": "text/plain",
        }, attachment["links"]
        attachment_row = library.locator('[role="row"][data-key="WEBATT22"]')
        with page.expect_response(
            lambda r: (
                r.request.method == "GET"
                and r.url.split("?", 1)[0] == file_url + "/view/url"
            )
        ) as view:
            attachment_row.get_by_text("Browser attachment", exact=True).click()
        assert view.value.status == 200
        assert view.value.header_value("cache-control") == "no-store"
        signed_url = view.value.text()
        download = page.get_by_role("button", name="Download Attachment", exact=True)
        expect(download).to_have_attribute(
            "href", re.compile(r"^http://127\.0\.0\.1:9000/zotero/notes\.txt\?")
        )
        with context.expect_event(
            "response",
            predicate=lambda r: r.request.method == "GET" and r.url == signed_url,
        ) as downloaded:
            download.click()
        assert downloaded.value.status == 200
        assert downloaded.value.body() == b"notes"
        downloaded.value.frame.page.close()

        view_path = library_path + "/items/WEBATT22/file/view/url"
        signed_url = page.evaluate(
            """async path => {
                const res = await fetch(path, {credentials: "include"});
                if (res.status !== 200) throw new Error('View URL status ' + res.status);
                return res.text();
            }""",
            api_origin + view_path,
        )
        parts = urlsplit(signed_url)
        assert (parts.scheme, parts.netloc, parts.path) == (
            "http",
            "127.0.0.1:9000",
            "/zotero/notes.txt",
        )
        ranged = page.evaluate(
            """async url => {
                const res = await fetch(url, {
                    credentials: 'omit', cache: 'no-store', headers: { Range: 'bytes=1-3' }
                });
                return [res.status, res.headers.get('Content-Range'), await res.text()];
            }""",
            signed_url,
        )
        assert ranged == [206, "bytes 1-3/5", "ote"], ranged
        ttl = int(parse_qs(parts.query)["X-Amz-Expires"][0])
        assert ttl == 4
        sleep(ttl + 1)
        storage_page = context.new_page()
        expired = storage_page.goto(signed_url)
        assert expired is not None and expired.status == 403
        assert b"AccessDenied" in expired.body()
        storage_page.close()

        if cross_origin:
            probe = page.evaluate(
                """async url => (await fetch(url, {
                    credentials: "include", mode: "no-cors", cache: "no-store"
                })).type""",
                third_origin + "/probe",
            )
            assert probe == "opaque"
            third = context.new_page()
            document = third.goto(third_origin + "/")
            assert document is not None and document.ok
            assert third.title() == "Third origin"
            denied = third.evaluate(
                """async url => {
                    try {
                        return (await fetch(url, {credentials: "include"})).status;
                    } catch (error) {
                        return error.name;
                    }
                }""",
                api_origin + items_path,
            )
            assert denied == "TypeError", denied
            third.close()

        collections_url = api_origin + library_path + "/collections"
        tree = library.get_by_role("navigation", name="collection tree")
        root = tree.get_by_title("My Library", exact=True)
        root.hover()
        tree.get_by_title("Add Collection", exact=True).click()
        collection_name = title + " collection"
        name_field = tree.get_by_role("textbox", name="New Collection")
        name_field.fill(collection_name)
        with page.expect_response(
            lambda r: (
                r.url.split("?", 1)[0] == collections_url and r.request.method == "POST"
            )
        ) as collection_create:
            name_field.press("Enter")
        assert collection_create.value.status == 200, collection_create.value.status
        batch = collection_create.value.json()
        assert set(batch["successful"]) == {"0"} and not batch["failed"], batch
        created_collection = batch["successful"]["0"]
        collection_key = created_collection["key"]
        assert re.fullmatch(r"[2-9A-NP-Z]{8}", collection_key)
        assert created_collection["data"]["name"] == collection_name
        assert batch["success"]["0"] == collection_key
        assert created_collection["data"]["parentCollection"] is False
        node = tree.locator(f'[data-collection-key="{collection_key}"]')
        expect(node.get_by_text(collection_name, exact=True)).to_be_visible()
        page.reload()
        expect(node.get_by_text(collection_name, exact=True)).to_be_visible()
        collection_path = f"{library_path}/collections/{collection_key}"
        collection_url = api_origin + collection_path
        original_version = created_collection["version"]
        renamed = collection_name + " renamed"
        node.get_by_text(collection_name, exact=True).dblclick()
        rename_field = node.get_by_role("textbox", name="Rename Collection")
        rename_field.fill(renamed)
        with page.expect_response(
            lambda r: (
                r.url.split("?", 1)[0] == collection_url and r.request.method == "PATCH"
            )
        ) as rename:
            rename_field.press("Enter")
        assert rename.value.status == 204, rename.value.status
        assert rename.value.request.post_data_json == {"name": renamed}
        rename_headers = rename.value.request.all_headers()
        assert int(rename_headers["if-unmodified-since-version"]) == original_version
        assert rename_headers["x-xotero-csrf"] == csrf
        assert "__Host-xotero-session=" in rename_headers["cookie"]
        assert {"authorization", "zotero-api-key"}.isdisjoint(rename_headers)
        renamed_version = int(rename.value.headers["last-modified-version"])
        assert renamed_version == original_version + 1
        collection.update(key=collection_key, version=renamed_version)

        def assert_renamed() -> None:
            expect(node.get_by_text(renamed, exact=True)).to_be_visible()
            saved = page.evaluate(
                """async url => {
                    const r = await fetch(url, {cache: "no-store", credentials: "include"});
                    if (!r.ok) throw new Error(String(r.status));
                    return r.json();
                }""",
                collection_url,
            )
            assert saved["key"] == collection_key
            assert saved["data"]["name"] == renamed
            assert saved["version"] == renamed_version

        assert_renamed()
        collection_proof = {
            "X-Xotero-CSRF": csrf,
            "If-Unmodified-Since-Version": str(renamed_version),
        }
        for path, headers, status in [
            (
                collection_path,
                {"If-Unmodified-Since-Version": str(renamed_version)},
                403,
            ),
            (
                collection_path.replace("/users/101/", "/users/202/"),
                collection_proof,
                403,
            ),
            (
                collection_path,
                {
                    **collection_proof,
                    "If-Unmodified-Since-Version": str(original_version),
                },
                412,
            ),
        ]:
            assert try_patch(page, path, headers, {"name": "Rejected rename"}) == status
        page.reload()
        assert_renamed()
        assert (
            sum(
                entry["path"] == collection_path
                and entry["method"] == "PATCH"
                and 200 <= entry["status"] < 300
                for entry in network
            )
            == 1
        )

        parent_key = "WEBCLL23"
        parent = tree.locator(f'[data-collection-key="{parent_key}"]')
        expect(node).to_have_attribute("aria-level", "2")
        move_start = len(network)
        node.hover()
        node.get_by_title("More", exact=True).click()
        page.get_by_text("Move Collection", exact=True).filter(visible=True).click()
        picker = page.get_by_role("dialog", name="Select Collection")
        picker_library = picker.locator('[role="treeitem"][aria-level="1"]')
        if picker_library.get_attribute("aria-expanded") == "false":
            picker_library.get_by_title("Expand", exact=True).click()
        picker.locator(f'[data-collection-key="{parent_key}"]').click()
        with page.expect_response(
            lambda r: (
                r.url.split("?", 1)[0] == collection_url and r.request.method == "PATCH"
            )
        ) as move:
            picker.get_by_role("button", name="Move", exact=True).click()
        assert move.value.status == 204, move.value.status
        assert move.value.request.post_data_json == {"parentCollection": parent_key}
        move_headers = move.value.request.all_headers()
        assert int(move_headers["if-unmodified-since-version"]) == renamed_version
        assert move_headers["x-xotero-csrf"] == csrf
        assert "__Host-xotero-session=" in move_headers["cookie"]
        moved_version = int(move.value.headers["last-modified-version"])
        assert moved_version == renamed_version + 1
        expect(picker).to_have_count(0)

        def assert_nested(name: str, key: str) -> None:
            expect(parent).to_be_visible()
            if parent.get_attribute("aria-expanded") == "false":
                parent.get_by_title("Expand", exact=True).click()
            expect(parent).to_have_attribute("aria-expanded", "true")
            children = tree.locator(f'[id="{parent.get_attribute("aria-owns")}"]')
            nested = children.get_by_role("treeitem", name=name, exact=True)
            expect(nested).to_have_attribute("data-collection-key", key)
            expect(nested).to_have_attribute("aria-level", "3")
            expect(tree.locator(f'[data-collection-key="{key}"]')).to_have_count(1)

        assert_nested(renamed, collection_key)
        page.reload()
        assert_nested(renamed, collection_key)
        mutations = [
            (entry["method"], entry["path"])
            for entry in network[move_start:]
            if entry["method"] in {"POST", "PUT", "PATCH", "DELETE"}
            and 200 <= entry["status"] < 300
        ]
        assert mutations == [("PATCH", collection_path)], mutations
        collection.update(version=moved_version, parent=parent_key)
        collection_proof["If-Unmodified-Since-Version"] = str(moved_version)

        subcollection_start = len(network)
        parent.hover()
        parent.get_by_title("More", exact=True).click()
        page.get_by_text("New Subcollection", exact=True).filter(visible=True).click()
        subcollection_name = title + " subcollection"
        name_field = tree.get_by_role("textbox", name="New Collection")
        name_field.fill(subcollection_name)
        with page.expect_response(
            lambda r: (
                r.url.split("?", 1)[0] == collections_url and r.request.method == "POST"
            )
        ) as subcollection_create:
            name_field.press("Enter")
        result = subcollection_create.value
        subcollection["status"] = result.status
        assert result.status == 200, result.status
        assert result.request.post_data_json == [
            {"name": subcollection_name, "parentCollection": parent_key}
        ]
        batch = result.json()
        assert batch["successful"].keys() == {"0"} and not batch["failed"], batch
        created_subcollection = batch["successful"]["0"]
        subcollection_key = created_subcollection["key"]
        subcollection_version = created_subcollection["version"]
        assert re.fullmatch(r"[2-9A-NP-Z]{8}", subcollection_key)
        assert batch["success"] == {"0": subcollection_key}
        assert created_subcollection["data"]["name"] == subcollection_name
        assert created_subcollection["data"]["parentCollection"] == parent_key
        assert subcollection_version == moved_version + 1
        subcollection.update(
            key=subcollection_key, version=subcollection_version, parent=parent_key
        )
        assert_nested(subcollection_name, subcollection_key)
        page.reload()
        assert_nested(subcollection_name, subcollection_key)
        subcollection["nameAfterReload"] = subcollection_name
        mutations = [
            (entry["method"], entry["path"])
            for entry in network[subcollection_start:]
            if entry["method"] in {"POST", "PUT", "PATCH", "DELETE"}
            and 200 <= entry["status"] < 300
        ]
        assert mutations == [("POST", library_path + "/collections")], mutations

        for target, headers in [
            (collections_url, {}),
            (
                collections_url.replace("/users/101/", "/users/202/"),
                {"X-Xotero-CSRF": csrf},
            ),
        ]:
            denied_create = page.evaluate(
                """async ({target, headers}) => (await fetch(new Request(target, {
                    method: "POST", credentials: "include",
                    headers: {...headers, "Content-Type": "application/json"},
                    body: JSON.stringify([{name: "Denied collection"}])
                }))).status""",
                {"target": target, "headers": headers},
            )
            assert denied_create == 403, denied_create

        wrong_library = key_path.replace("/users/101/", "/users/202/")
        proof = {
            "X-Xotero-CSRF": csrf,
            "If-Unmodified-Since-Version": str(version),
        }
        assert try_patch(page, wrong_library, proof, {"title": "Denied"}) == 403
        root.click()
        upload_native_file(page, csrf)
        revoked_file_path, revoked_upload = prepare_revoked_upload(page, csrf)

        saved_cookies = context.storage_state()
        with page.expect_response(
            lambda response: response.url == api_origin + session_path + "/logout"
        ) as logout:
            page.get_by_role("button", name="Sign out").click()
        assert logout.value.status == 204
        expect(page.get_by_role("button", name="Sign in")).to_be_visible()
        assert (
            page.evaluate(
                "async url => (await fetch(url, {cache: 'no-store', credentials: 'include'})).status",
                response.url,
            )
            == 401
        )
        expect(page.get_by_text(title, exact=True)).to_have_count(0)
        stale = browser.new_context(
            storage_state=saved_cookies, service_workers="block"
        )
        stale.on("response", record)
        stale.on("request", check_destination)
        stale.route_web_socket("**/*", reject_websocket)
        stale_page = stale.new_page()
        stale_page.goto(ui_origin + "/")
        expect(stale_page.get_by_role("button", name="Sign in")).to_be_visible()
        edit["afterLogout"] = try_patch(
            stale_page, key_path, proof, {"title": "Logged out"}
        )
        assert edit["afterLogout"] == 401
        revoked_registration = post_file(
            stale_page, revoked_file_path, {"upload": revoked_upload}, csrf
        )
        assert revoked_registration["status"] == 401, revoked_registration["status"]
        upload_receipt["afterLogout"] = revoked_registration["status"]
        assert (
            try_patch(
                stale_page, collection_path, collection_proof, {"name": "Logged out"}
            )
            == 401
        )
        stale.close()

        with page.expect_response(
            lambda r: r.url == api_origin + session_path and r.request.method == "POST"
        ) as relogin:
            page.get_by_role("button", name="Sign in").click()
        assert relogin.value.ok
        expect(page.get_by_title("New Item", exact=True)).to_be_visible()
        csrf = page.evaluate("sessionStorage.getItem('csrfToken')")
        assert isinstance(csrf, str) and csrf
        assert (
            post_file(page, revoked_file_path, {"upload": revoked_upload}, csrf)[
                "status"
            ]
            == 403
        )
        assert file_view(page, revoked_file_path)["status"] == 404
        proof["X-Xotero-CSRF"] = csrf
        subprocess.run(
            [
                "sudo",
                "-u",
                "xotero",
                "psql",
                "-v",
                "ON_ERROR_STOP=1",
                "-d",
                "xotero",
                "-c",
                (
                    "update web_sessions set revoked_at=clock_timestamp() "
                    "where user_id=101 and revoked_at is null"
                ),
            ],
            check=True,
        )
        edit["afterRevocation"] = try_patch(page, key_path, proof, {"title": "Revoked"})
        assert edit["afterRevocation"] == 401
        collection_proof["X-Xotero-CSRF"] = csrf
        assert (
            try_patch(page, collection_path, collection_proof, {"name": "Revoked"})
            == 401
        )
        assert not page_errors, page_errors
        assert not external, external
        assert (
            sum(
                entry["method"] == "GET" and entry["path"] == index_path
                for entry in network
            )
            == 1
        ), network
        for entry in network:
            if entry["path"].startswith("/xotero/web/"):
                assert entry["origin"] == api_origin, entry
            elif entry["origin"] == storage_origin:
                assert (entry["method"], entry["path"]) in {
                    ("GET", "/zotero/notes.txt"),
                    ("POST", "/zotero"),
                }, entry
            elif entry["origin"] != third_origin:
                assert entry["origin"] == ui_origin, entry
        browser.close()
finally:
    receipt = {
        "network": network,
        "external": external,
        "pageErrors": page_errors,
        "edit": edit,
        "upload": upload_receipt,
        "collection": collection,
        "subcollection": subcollection,
        "search": search,
        "fulltext": fulltext,
        "trashKeys": trash_keys,
        "routing": routing,
        "performance": performance,
    }
    Path("/tmp/web-library-network.json").write_text(
        json.dumps(receipt, indent=2) + "\n"
    )
    print(json.dumps(receipt), flush=True)
