import hashlib
import itertools
import json
import os
import re
import secrets
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable
from pathlib import Path
from typing import TypedDict
from urllib.parse import parse_qs, urlsplit

from journey_metrics import STORAGE_ORIGIN
from playwright.sync_api import (
    Browser,
    BrowserContext,
    Page,
    Playwright,
    Request,
    Response,
    WebSocket,
    expect,
    sync_playwright,
)

UI_ORIGIN = "https://library.example.test"
CREDENTIALS = {"authorization", "cookie", "x-xotero-csrf", "zotero-api-key"}
BLOB_KEY = "origin-links/WEBFULL2"
JOURNAL_DIR = Path("/tmp/web-library-requests")
browser_launches = itertools.count()


class NetworkResponse(TypedDict):
    method: str
    origin: str
    path: str
    resource: str
    status: int


def response_record(response: Response) -> NetworkResponse | None:
    request = response.request
    url = urlsplit(request.url)
    if url.scheme not in {"http", "https"}:
        return None
    return {
        "method": request.method,
        "origin": f"{url.scheme}://{url.netloc}",
        "path": url.path,
        "resource": request.resource_type,
        "status": response.status,
    }


def is_successful_api_write(response: Response, api_prefix: str) -> bool:
    return (
        response.ok
        and response.url.startswith(api_prefix)
        and response.request.method in {"POST", "PATCH", "PUT", "DELETE"}
    )


def navigation_response(
    page: Page,
    navigate: Callable[[], Response | None],
    matches: Callable[[Response], bool],
) -> tuple[Response, str]:
    requests: set[Request] = set()

    def remember(request: Request) -> None:
        if committed.is_done() and request.redirected_from is None:
            requests.add(request)

    with (
        page.expect_response(
            lambda r: r.request.is_navigation_request() and r.frame == page.main_frame
        ) as document,
        page.expect_event(
            "framenavigated",
            lambda frame: document.is_done() and frame == page.main_frame,
        ) as committed,
    ):
        page.on("request", remember)
        try:
            with page.expect_response(
                lambda r: r.request in requests and matches(r)
            ) as pending:
                result = navigate()
                assert result is not None and result.ok, page.url
        finally:
            page.remove_listener("request", remember)
    response = pending.value
    return response, response.text()


def check_session_read(request: Request, api_origin: str) -> None:
    assert request.method == "GET" and request.url.startswith(api_origin + "/")
    headers = request.all_headers()
    assert "__Host-xotero-session=" in headers.get("cookie", "")
    assert (CREDENTIALS & headers.keys()) == {"cookie"}
    assert "key" not in parse_qs(urlsplit(request.url).query, keep_blank_values=True)


def open_stored_file(
    page: Page, file_url: str, action: Callable[[], None], expected: bytes
) -> tuple[Response, Response]:
    with (
        page.expect_response(
            lambda r: (
                r.request.method == "GET"
                and r.url.partition("?")[0] == file_url + "/view/url"
            )
        ) as view,
        page.context.expect_page() as preview,
        page.context.expect_event(
            "response",
            predicate=lambda r: (
                r.request.method == "GET" and r.url.startswith(STORAGE_ORIGIN + "/")
            ),
        ) as stored,
    ):
        action()
    assert (
        view.value.status == 200
        and view.value.header_value("cache-control") == "no-store"
    )
    query = parse_qs(urlsplit(view.value.url).query, keep_blank_values=True)
    assert query.get("format", ["json"]) == ["json"]
    check_session_read(view.value.request, file_url.partition("/xotero/web/api/")[0])
    response = stored.value
    assert response.status == 200, response.status
    assert response.url == view.value.text()
    headers = response.request.all_headers()
    assert CREDENTIALS.isdisjoint(headers) and "referer" not in headers
    preview.value.wait_for_url(
        lambda url: url == response.url, wait_until="domcontentloaded"
    )
    assert preview.value.evaluate("window.opener === null")
    assert response.body() == expected
    preview.value.close()
    return view.value, response


def matches_search(
    response: Response, api_origin: str, items_path: str, term: str, mode: str
) -> bool:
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


def seed_links(payload: bytes) -> None:
    subprocess.run(
        ["aws", "s3", "cp", "-", f"s3://zotero/{BLOB_KEY}"], input=payload, check=True
    )
    digest = hashlib.md5(payload, usedforsecurity=False).hexdigest()
    subprocess.run(
        ["sudo", "-u", "xotero", "psql", "-v", "ON_ERROR_STOP=1", "-d", "xotero"],
        input=f"""
            begin;
            insert into library (id, kind) values (88, 'group');
            insert into groups (id, library_id, owner_user_id, name)
                values (808, 88, 101, 'Origin links');
            insert into group_memberships (group_id, user_id, role)
                values (808, 101, 'owner');
            insert into object (library_id, kind, key, version, data)
                select library_id, 'item', 'WEBBQQK2', 0, jsonb_build_object(
                    'key', 'WEBBQQK2', 'itemType', 'book', 'version', 0)
                from personal_libraries where user_id = 101;
            insert into object (library_id, kind, key, version, data)
                select library_id, 'item', child.key, 0, jsonb_build_object(
                    'key', child.key, 'itemType', 'note', 'parentItem', 'WEBBQQK2',
                    'note', child.key, 'version', 0)
                from personal_libraries
                cross join (values ('WEBCHLD2'), ('WEBCHLD3')) child(key)
                where user_id = 101;
            insert into file (library_id, item_key, md5, blob_md5, filename,
                              filesize, mtime, version, blob_key)
                select library_id, 'WEBFULL2', '{digest}', '{digest}', 'sample.pdf',
                       {len(payload)}, 1, 0, '{BLOB_KEY}'
                from personal_libraries where user_id = 101;
            commit;
        """,
        text=True,
        check=True,
    )


def web_get(page: Page, url: str, credentials: str, *, json_body: bool = True):
    return page.evaluate(
        """async ({url, credentials, jsonBody}) => {
            const response = await fetch(url, {credentials, redirect: "error"});
            if (response.status !== 200) throw new Error(response.status + " for " + url);
            return jsonBody ? response.json() : response.text();
        }""",
        {"url": url, "credentials": credentials, "jsonBody": json_body},
    )


class RequestJournal:
    def __init__(self) -> None:
        flags = [argument[2:] for argument in sys.argv[1:] if argument.startswith("--")]
        journey = "-".join([Path(sys.argv[0]).stem, *flags])
        launch = next(browser_launches)
        self.path = JOURNAL_DIR / f"{journey}.{os.getpid()}.{launch}.jsonl"

    def append(self, entry: dict[str, object]) -> None:
        if JOURNAL_DIR.is_dir():
            with self.path.open("a") as journal:
                journal.write(json.dumps(entry) + "\n")

    def request(self, request: Request) -> None:
        timing = request.timing
        now = time.time() * 1000
        start = timing["startTime"] if timing["startTime"] > 0 else now
        end = start + timing["responseEnd"] if timing["responseEnd"] >= 0 else now
        self.append(
            {
                "method": request.method,
                "url": request.url,
                "start": start,
                "end": max(start, end),
            }
        )

    def websocket(self, socket: WebSocket) -> None:
        now = time.time() * 1000
        self.append({"method": "GET", "url": socket.url, "start": now, "end": now})

    def watch_page(self, page: Page) -> None:
        page.on("websocket", self.websocket)

    def watch(self, context: BrowserContext) -> BrowserContext:
        context.on("requestfinished", self.request)
        context.on("requestfailed", self.request)
        context.on("page", self.watch_page)
        return context


class ChromiumLaunchOptions(TypedDict):
    executable_path: str
    env: dict[str, str | float | bool]
    args: list[str]


def chromium_launch_options(
    browser_data: str, *extra_args: str
) -> ChromiumLaunchOptions:
    db = Path(browser_data) / "pki/nssdb"
    db.mkdir(parents=True)
    certutil = ["certutil", "-d", f"sql:{db}"]
    subprocess.run([*certutil, "-N", "--empty-password"], check=True)
    subprocess.run(
        [
            *certutil,
            "-A",
            "-n",
            "Web Library fixture",
            "-t",
            "C,,",
            "-i",
            "/run/web-library-tls/ca.pem",
        ],
        check=True,
    )
    return ChromiumLaunchOptions(
        executable_path="/run/current-system/sw/bin/chromium",
        env=os.environ | {"XDG_DATA_HOME": browser_data},
        args=[
            "--proxy-server=http://127.0.0.1:9",
            "--proxy-bypass-list=library.example.test;api.example.test;third.example.test;translation.example.test;recognizer.example.test",
            *extra_args,
        ],
    )


def launch_browser(playwright: Playwright, browser_data: str) -> Browser:
    browser = playwright.chromium.launch(**chromium_launch_options(browser_data))
    journal = RequestJournal()
    new_context, new_page = browser.new_context, browser.new_page

    def watched_context(**options) -> BrowserContext:
        return journal.watch(new_context(**options))

    def watched_page(**options) -> Page:
        page = new_page(**options)
        journal.watch(page.context)
        journal.watch_page(page)
        return page

    browser.new_context = watched_context
    browser.new_page = watched_page
    return browser


def launch_persistent_context(
    playwright: Playwright, browser_data: str, *, args: list[str], **options
) -> BrowserContext:
    context = playwright.chromium.launch_persistent_context(
        Path(browser_data) / "profile",
        **chromium_launch_options(browser_data, *args),
        **options,
    )
    journal = RequestJournal()
    journal.watch(context)
    for page in context.pages:
        journal.watch_page(page)
    return context


def check_links(api_origin: str) -> None:
    assert api_origin != UI_ORIGIN
    payload = b"Web Library fixture " + secrets.token_bytes(48)
    seed_links(payload)
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        context = browser.new_context(service_workers="block")
        page = context.new_page()
        requests: list[str] = []
        page.on("request", lambda request: requests.append(request.url))
        page.goto(UI_ORIGIN)
        with page.expect_response(
            lambda response: (
                response.url.split("?")[0]
                == api_origin + "/xotero/web/api/users/101/collections"
            )
        ) as collections:
            page.get_by_role("button", name="Sign in").click()
        assert collections.value.ok
        expect(page.get_by_title("New Item", exact=True)).to_be_visible()
        page.wait_for_load_state("networkidle")
        assert all(not urlsplit(url).path.endswith("/schema") for url in requests)
        host_config = page.locator("#zotero-web-library-config").text_content()
        assert host_config is not None
        config = json.loads(host_config)["apiConfig"]
        api = (
            f"{config['apiScheme']}://{config['apiAuthorityPart']}/{config['apiPath']}"
        )
        assert api == api_origin + "/xotero/web/api/"
        credentials = config["credentials"]
        children = api + "users/101/items/WEBBQQK2/children"
        with page.expect_response(
            lambda response: (
                response.url.startswith(children + "?")
                and response.request.method == "GET"
            )
        ) as first:
            first_page = web_get(
                page, children + "?limit=1&sort=title&direction=asc", credentials
            )
        assert first.value.header_value("Total-Results") == "2"
        next_link = re.search(
            r'<([^>]+)>; rel="next"', first.value.header_value("Link") or ""
        )
        assert next_link and next_link[1].split("?")[0] == children
        second_page = web_get(page, next_link[1], credentials)
        assert [item["key"] for item in first_page + second_page] == [
            "WEBCHLD2",
            "WEBCHLD3",
        ]
        schema = web_get(page, api + "schema", credentials)
        assert (
            str(schema["version"])
            == collections.value.request.all_headers()["zotero-schema-version"]
        )
        assert any(item["itemType"] == "book" for item in schema["itemTypes"])
        [group] = web_get(page, api + "users/101/groups", credentials)
        group_url = group["links"]["self"]["href"]
        assert group_url == api + "groups/808"
        assert web_get(page, group_url, credentials)["data"]["name"] == "Origin links"
        signed = web_get(
            page,
            api + "users/101/items/WEBFULL2/file/view/url",
            credentials,
            json_body=False,
        )
        url = urlsplit(signed)
        assert (url.scheme, url.netloc, url.path) == (
            "http",
            "127.0.0.1:9000",
            f"/zotero/{BLOB_KEY}",
        )
        assert parse_qs(url.query)["X-Amz-Signature"][0]
        assert context.cookies([signed]) == []
        download = playwright.request.new_context()
        response = download.get(signed, max_redirects=0)
        assert response.status == 200 and response.body() == payload
        download.dispose()
        browser.close()


if __name__ == "__main__":
    check_links(sys.argv[1])
