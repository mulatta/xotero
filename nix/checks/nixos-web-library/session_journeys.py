import hashlib
import json
import re
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from credentials import account_menu, device_cookie
from origin_links import INCLUDE_GROUPS, chromium_launch_options
from pdf_reader import FIRST_PAGE, SERVER_ERROR, pdf_fixture, psql
from playwright.sync_api import (
    Browser,
    BrowserContext,
    ConsoleMessage,
    Error,
    Page,
    Request,
    WebSocketRoute,
    expect,
    sync_playwright,
)

UI = "https://library.example.test"
API = "https://api.example.test"
STORAGE = "http://127.0.0.1:9000"
STREAM = "wss://api.example.test/xotero/web/stream"
AUTHORIZE = API + "/xotero/auth/authorize"
AUTHORIZE_URL = re.compile("^" + re.escape(AUTHORIZE) + r"(\?|$)")
USERNAME = "ines"
DISPLAY_NAME = "Ines"
ACCOUNT = API + "/xotero/account"
PASSWORD = "a long password for the session check"
SEEDED_TITLE = "Seeded session book"
PDF_TITLE = "Session reader PDF"
PDF_FILENAME = "session-reader.pdf"
GROUP_ID = 912
GROUP_TITLE = "Shared group book"
CREDENTIALS = {"authorization", "cookie", "zotero-api-key"}
SHOTS = Path("/tmp/session-shots")
REPORT = Path("/tmp/session-journeys.json")
TLS = ssl.create_default_context(cafile="/run/web-library-tls/ca.pem")
SIGNED_OUT = "You are signed out."
ENDED = "Your session has ended. Sign in again to continue."


class Network:
    def __init__(self) -> None:
        self.pending: list[Request] = []
        self.requests: list[dict[str, object]] = []
        self.sockets: list[str] = []
        self.policy_reports: list[dict[str, str]] = []

    def watch(self, context: BrowserContext) -> BrowserContext:
        context.on("requestfinished", self.record)
        context.on("requestfailed", self.record)
        context.on("console", self.console)
        context.on(
            "page",
            lambda page: page.on("websocket", lambda ws: self.sockets.append(ws.url)),
        )
        return context

    def record(self, request: Request) -> None:
        self.pending.append(request)

    def console(self, message: ConsoleMessage) -> None:
        if "Content Security Policy" in message.text:
            page = message.page.url if message.page else ""
            self.policy_reports.append({"page": page, "text": message.text})

    def settle(self) -> None:
        for request in self.pending:
            try:
                headers = sorted(request.all_headers())
            except Error:
                headers = ["<unavailable>"]
            self.requests.append(
                {"method": request.method, "url": request.url, "headers": headers}
            )
        self.pending.clear()

    def violations(self) -> list[dict[str, object]]:
        found = []
        for entry in self.requests:
            url = urlsplit(str(entry["url"]))
            origin = f"{url.scheme}://{url.netloc}"
            headers = set(entry["headers"])
            if (
                (
                    "cookie" in headers
                    and not (origin == API and url.path.startswith("/xotero/"))
                )
                or "<unavailable>" in headers
                or (origin == API and "zotero-api-key" in headers)
                or (origin == STORAGE and not CREDENTIALS.isdisjoint(headers))
                or (origin in (UI, API) and url.path.startswith("/xotero/web/"))
            ):
                found.append(entry)
        return found


class Relay:
    def __init__(self) -> None:
        self.routes: list[WebSocketRoute] = []
        self.subscriptions: list[str] = []
        self.events: list[str] = []

    def handle(self, socket: WebSocketRoute) -> None:
        server = socket.connect_to_server()

        def from_page(message: str | bytes) -> None:
            if isinstance(message, str) and "createSubscriptions" in message:
                for subscription in json.loads(message)["subscriptions"]:
                    self.subscriptions.append(subscription.get("apiKey", ""))
            server.send(message)

        def from_server(message: str | bytes) -> None:
            if isinstance(message, str):
                self.events.append(json.loads(message).get("event", ""))
            socket.send(message)

        socket.on_message(from_page)
        server.on_message(from_server)
        self.routes.append(socket)

    def created(self) -> int:
        return self.events.count("subscriptionsCreated")


def shot(page: Page, name: str) -> None:
    page.screenshot(path=SHOTS / f"{name}.png", full_page=True)


def navigations(page: Page) -> list[str]:
    seen: list[str] = []
    page.on(
        "request",
        lambda request: (
            seen.append(request.url)
            if request.is_navigation_request() and request.frame == page.main_frame
            else None
        ),
    )
    return seen


def scalar(query: str) -> str:
    return subprocess.run(
        [
            "sudo",
            "-u",
            "xotero",
            "psql",
            "-tA",
            "-v",
            "ON_ERROR_STOP=1",
            "-d",
            "xotero",
            "-c",
            query,
        ],
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()


def seed(user: int) -> None:
    pdf = pdf_fixture()
    digest = hashlib.md5(pdf, usedforsecurity=False).hexdigest()
    subprocess.run(
        [
            "aws",
            "s3",
            "cp",
            "-",
            f"s3://zotero/{PDF_FILENAME}",
            "--content-type",
            "application/pdf",
        ],
        input=pdf,
        check=True,
    )
    psql(f"""
        begin;
        insert into object (library_id, kind, key, version, data)
        select library_id, 'item', fixture.key, 0, fixture.data
        from personal_libraries cross join (values
            ('SESBOOK2', jsonb_build_object('key', 'SESBOOK2', 'version', 0,
                'itemType', 'book', 'title', '{SEEDED_TITLE}', 'creators', jsonb_build_array(),
                'tags', jsonb_build_array())),
            ('SESPDF22', jsonb_build_object('key', 'SESPDF22', 'version', 0,
                'itemType', 'attachment', 'linkMode', 'imported_file', 'title', '{PDF_TITLE}',
                'filename', '{PDF_FILENAME}', 'contentType', 'application/pdf',
                'md5', '{digest}', 'tags', jsonb_build_array()))) fixture(key, data)
        where user_id = {user};
        insert into file (library_id, item_key, md5, blob_md5, filename, filesize, mtime, version, blob_key)
        select library_id, 'SESPDF22', '{digest}', '{digest}', '{PDF_FILENAME}', {len(pdf)}, 1, 0,
               '{PDF_FILENAME}'
        from personal_libraries where user_id = {user};
        insert into library (id, kind) values ({GROUP_ID}, 'group');
        insert into groups (id, library_id, owner_user_id, name)
            values ({GROUP_ID}, {GROUP_ID}, 101, 'Shared group');
        insert into group_memberships (group_id, user_id, role)
            values ({GROUP_ID}, 101, 'owner'), ({GROUP_ID}, {user}, 'member');
        insert into object (library_id, kind, key, version, data)
            values ({GROUP_ID}, 'item', 'SESGRP22', 0, jsonb_build_object('key', 'SESGRP22',
                'version', 0, 'itemType', 'book', 'title', '{GROUP_TITLE}',
                'creators', jsonb_build_array(), 'tags', jsonb_build_array()));
        commit;
    """)


def log_in(page: Page, password: str, *, remember: bool) -> None:
    expect(page).to_have_url(AUTHORIZE_URL)
    page.get_by_label("Username").fill(USERNAME)
    page.get_by_label("Password", exact=True).fill(password)
    page.get_by_label("Remember this device").set_checked(remember)
    page.get_by_role("button", name="Log in").click()


def signed_in(page: Page, remember: bool) -> None:
    with page.expect_response(
        lambda r: r.url == API + "/xotero/auth/token"
    ) as exchanged:
        log_in(page, PASSWORD, remember=remember)
    assert exchanged.value.status == 200, exchanged.value.status
    assert exchanged.value.json()["remember"] is remember
    expect(
        page.get_by_role("row").get_by_text(SEEDED_TITLE, exact=True)
    ).to_be_visible()
    assert not {"code", "state"} & set(parse_qs(urlsplit(page.url).query)), page.url
    stored = page.evaluate(
        """() => [sessionStorage, localStorage].map(
            (storage) => storage.getItem("xotero.refreshToken") !== null)"""
    )
    assert stored == [not remember, remember], stored
    assert page.evaluate("() => sessionStorage.getItem('xotero.signIn')") is None


def refreshed(token: str) -> int:
    request = urllib.request.Request(
        API + "/xotero/auth/refresh",
        data=json.dumps({"refreshToken": token}).encode(),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, context=TLS) as response:
            return response.status
    except urllib.error.HTTPError as error:
        return error.code


def new_book(page: Page, user: int) -> str:
    items = f"{API}/users/{user}/items"
    page.get_by_title("New Item", exact=True).click()
    with page.expect_response(
        lambda r: r.url.split("?", 1)[0] == items and r.request.method == "POST"
    ) as created:
        page.get_by_label("New Item Type Picker").get_by_text(
            "Book", exact=True
        ).click()
    assert created.value.status == 200, created.value.status
    return created.value.json()["successful"]["0"]["key"]


def create_from_other_context(page: Page, user: int, title: str) -> None:
    status = page.evaluate(
        """async ([url, title]) => (await fetch(url, {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify([{itemType: "book", title}]),
        })).status""",
        [f"{API}/users/{user}/items", title],
    )
    assert status == 200, status


def item_journeys(page: Page, user: int, report: dict[str, object]) -> Page:
    items = f"{API}/users/{user}/items"
    rows = page.get_by_role("row")
    tree = page.get_by_role("navigation", name="collection tree")
    key = new_book(page, user)
    edited = "Edited session book"
    title_field = page.locator('[data-key="title"]')
    title_field.locator(".editable").click()
    editor = title_field.locator("textarea.editable-control")
    editor.fill(edited)
    with page.expect_response(
        lambda r: (
            r.url.split("?", 1)[0] == f"{items}/{key}" and r.request.method == "PATCH"
        )
    ) as patched:
        editor.press("Enter")
    assert patched.value.status == 204, patched.value.status
    expect(rows.get_by_text(edited, exact=True)).to_be_visible()

    with page.expect_response(
        lambda r: r.url.split("?", 1)[0] == items and r.request.method == "POST"
    ) as trashed:
        page.get_by_title("Move To Trash", exact=True).click()
    assert trashed.value.status == 200, trashed.value.status
    tree.get_by_role("treeitem", name="Trash", exact=True).first.click()
    rows.get_by_text(edited, exact=True).click()
    with page.expect_response(
        lambda r: r.url.split("?", 1)[0] == items and r.request.method == "DELETE"
    ) as deleted:
        page.get_by_title("Delete Permanently", exact=True).click()
    report["deleteStatus"] = deleted.value.status
    assert deleted.value.status == 204, deleted.value.status
    expect(rows.get_by_text(edited, exact=True)).to_have_count(0)

    tree.get_by_title("My Library", exact=True).click()
    expect(rows.get_by_text(SEEDED_TITLE, exact=True)).to_be_visible()
    page.get_by_title("New Item", exact=True).click()
    expect(page.get_by_text("Upload File", exact=True)).to_be_visible()
    with (
        page.expect_response(
            lambda r: r.url.startswith(STORAGE + "/") and r.request.method == "POST"
        ) as stored,
        page.expect_response(
            lambda r: (
                r.url.startswith(items + "/")
                and r.url.endswith("/file")
                and (r.request.post_data or "").startswith("upload=")
            )
        ) as registered,
    ):
        page.locator(".btn-file input[type=file][data-no-toggle]").set_input_files(
            {
                "name": "session.bin",
                "mimeType": "application/octet-stream",
                "buffer": b"session\n",
            }
        )
    assert stored.value.status == 201, stored.value.status
    assert registered.value.status == 204, registered.value.status
    page.keyboard.press("Escape")
    expect(page.get_by_text("Upload File", exact=True)).to_be_hidden()

    with page.expect_popup() as opened:
        rows.get_by_text(PDF_TITLE, exact=True).dblclick()
    reader = opened.value
    viewer = reader.frame_locator(".reader-wrapper iframe").frame_locator(
        "#primary-view iframe"
    )
    expect(viewer.locator('.page[data-page-number="1"] .textLayer')).to_contain_text(
        FIRST_PAGE
    )
    expect(reader.get_by_text(SERVER_ERROR)).to_have_count(0)

    tree.locator(f'[role="treeitem"][data-key="g{GROUP_ID}"]').click()
    expect(rows.get_by_text(GROUP_TITLE, exact=True)).to_be_visible()
    tree.get_by_title("My Library", exact=True).click()
    expect(rows.get_by_text(SEEDED_TITLE, exact=True)).to_be_visible()
    return reader


def framing(
    context: BrowserContext,
    authorize_url: str,
    report: dict[str, object],
    network: "Network",
) -> None:
    probe = context.new_page()
    context.route(
        UI + "/frame-probe",
        lambda route: route.fulfill(
            content_type="text/html",
            body=f'<!doctype html><iframe src="{authorize_url}"></iframe>',
        ),
    )
    with urllib.request.urlopen(authorize_url, context=TLS) as answer:
        policy = answer.headers["content-security-policy"] or ""
    assert "frame-ancestors 'none'" in policy, policy
    messages: list[str] = []
    probe.on("console", lambda message: messages.append(message.text))
    probe.goto(UI + "/frame-probe")
    probe.wait_for_load_state("load")
    probe.wait_for_timeout(2000)
    expect(
        probe.frame_locator("iframe").get_by_role("button", name="Log in")
    ).to_have_count(0)
    report["framingConsole"] = [text for text in messages if "frame" in text]
    report["framedUrl"] = probe.frames[-1].url
    assert report["framedUrl"] == "chrome-error://chromewebdata/", report["framedUrl"]
    network.settle()
    probe.close()


def run(
    browser: Browser, link: str, report: dict[str, object], network: Network
) -> None:
    relay = Relay()
    with subtest_step("1 invite"):
        context = network.watch(browser.new_context())
        page = context.new_page()
        page.goto(API + link)
        page.get_by_label("New password", exact=True).fill(PASSWORD)
        page.get_by_label("Repeat the new password").fill(PASSWORD)
        page.get_by_role("button", name="Set password").click()
        expect(page.get_by_text("Your password is set.")).to_be_visible()
        expect(page.get_by_text("log in with your username")).to_be_visible()
        shot(page, "accept")
        network.settle()
        context.close()

    user = int(scalar(f"select id from users where username = '{USERNAME}'"))
    seed(user)

    with subtest_step("2 login"):
        first = network.watch(browser.new_context())
        first.add_init_script(INCLUDE_GROUPS)
        first.route_web_socket(STREAM, relay.handle)
        page = first.new_page()
        visits = navigations(page)
        page.goto(UI + "/")
        expect(page).to_have_url(AUTHORIZE_URL)
        authorize_url = page.url
        query = parse_qs(urlsplit(authorize_url).query)
        assert query["response_type"] == ["code"] and query[
            "code_challenge_method"
        ] == ["S256"]
        assert query["redirect_uri"] == [UI + "/"], query
        assert len(query["code_challenge"][0]) == 43 and query["state"][0], query
        expect(page.get_by_role("button", name="Log in")).to_be_visible()
        shot(page, "login")
        with page.expect_response(
            lambda r: r.url.startswith(AUTHORIZE) and r.request.method == "POST"
        ) as refused:
            log_in(page, "not the password", remember=False)
        assert refused.value.status == 401, refused.value.status
        expect(page.get_by_role("alert")).to_contain_text("The login did not succeed.")
        shot(page, "login-refused")
        signed_in(page, remember=False)
        shot(page, "signed-in")
        report["firstVisit"] = [
            urlsplit(url)._replace(query="").geturl() for url in visits
        ]

    with subtest_step("9 framing"):
        framing(first, authorize_url, report, network)

    with subtest_step("3 items"):
        reader = item_journeys(page, user, report)

    with subtest_step("4 stream"):
        second = network.watch(browser.new_context())
        other = second.new_page()
        other.goto(UI + "/")
        signed_in(other, remember=True)
        before = len(visits)
        create_from_other_context(other, user, "Streamed book one")
        expect(
            page.get_by_role("row").get_by_text("Streamed book one", exact=True)
        ).to_be_visible(timeout=20000)
        assert len(visits) == before, visits[before:]
        assert relay.created() >= 1 and all(
            key.startswith("xoa") for key in relay.subscriptions
        ), relay.events

    with subtest_step("5 expiry"):
        psql(
            "update sessions set access_expires_at = clock_timestamp() - interval '1 second' "
            f"where user_id = {user} and revoked_at is null;"
        )
        before = len(visits)
        with (
            page.expect_response(
                lambda r: r.url.startswith(API + "/") and r.status == 401
            ) as expired,
            page.expect_response(
                lambda r: r.url == API + "/xotero/auth/refresh"
            ) as renewal,
        ):
            new_book(page, user)
        assert 'error="invalid_token"' in (
            expired.value.header_value("www-authenticate") or ""
        )
        assert renewal.value.status == 200, renewal.value.status
        expect(page.get_by_text(SERVER_ERROR)).to_have_count(0)
        assert len(visits) == before, visits[before:]
        keys, created, open_routes = (
            len(relay.subscriptions),
            relay.created(),
            list(relay.routes),
        )
        for route in open_routes:
            route.close(code=4000, reason="check reconnect")
        deadline = time.monotonic() + 30
        while (
            relay.created() < created + len(open_routes) and time.monotonic() < deadline
        ):
            page.wait_for_timeout(250)
        assert relay.created() >= created + len(open_routes), relay.events
        renewed = relay.subscriptions[keys:]
        assert renewed and all(key.startswith("xoa") for key in renewed), len(renewed)
        assert not set(renewed) & set(relay.subscriptions[:keys])
        create_from_other_context(other, user, "Streamed book two")
        expect(
            page.get_by_role("row").get_by_text("Streamed book two", exact=True)
        ).to_be_visible(timeout=20000)
        report["reconnectedSockets"] = len(open_routes)

    with subtest_step("6 reload"):
        before = len(visits)
        page.reload()
        expect(
            page.get_by_role("row").get_by_text(SEEDED_TITLE, exact=True)
        ).to_be_visible()
        assert not any(AUTHORIZE_URL.match(url) for url in visits[before:]), visits[
            before:
        ]
        forgotten = network.watch(
            browser.new_context(storage_state=first.storage_state())
        )
        fresh = forgotten.new_page()
        fresh.goto(UI + "/")
        expect(fresh).to_have_url(AUTHORIZE_URL)
        network.settle()
        device_cookie(forgotten, API)
        forgotten.close()
        remembered_state = second.storage_state()
        network.settle()
        device_cookie(second, API)
        second.close()
        third = network.watch(browser.new_context(storage_state=remembered_state))
        back = third.new_page()
        back_visits = navigations(back)
        back.goto(UI + "/")
        expect(
            back.get_by_role("row").get_by_text(SEEDED_TITLE, exact=True)
        ).to_be_visible()
        assert not any(AUTHORIZE_URL.match(url) for url in back_visits), back_visits
        account_menu(back).click()
        back.get_by_role("menuitem", name="Account", exact=True).click()
        expect(back).to_have_url(ACCOUNT)
        back.goto(UI + "/")
        expect(
            back.get_by_role("row").get_by_text(SEEDED_TITLE, exact=True)
        ).to_be_visible()

    with subtest_step("7 sign out"):
        token = page.evaluate("() => sessionStorage.getItem('xotero.refreshToken')")
        assert token
        expect(page.get_by_role("button", name="Sign out")).to_have_count(0)
        menu = account_menu(page)
        expect(menu).to_have_text(DISPLAY_NAME)
        page.set_viewport_size({"width": 390, "height": 844})
        page.get_by_role("button", name="Toggle navigation").click()
        mobile = page.locator(".nav-sidebar")
        expect(
            mobile.get_by_role("link", name=DISPLAY_NAME, exact=True)
        ).to_have_attribute("href", ACCOUNT)
        mobile.get_by_role("link", name="Sign out", exact=True).click(trial=True)
        shot(page, "account-menu-mobile")
        page.set_viewport_size({"width": 1280, "height": 720})
        menu.click()
        expect(
            page.get_by_role("menuitem", name="Account", exact=True)
        ).to_have_attribute("href", ACCOUNT)
        shot(page, "account-menu")
        before = len(visits)
        with page.expect_response(
            lambda r: r.url == API + "/xotero/auth/logout"
        ) as logout:
            page.get_by_role("menuitem", name="Sign out", exact=True).click()
        assert logout.value.status == 204, logout.value.status
        expect(page.get_by_role("status")).to_have_text(SIGNED_OUT)
        expect(page.get_by_role("button", name="Sign in")).to_be_visible()
        expect(reader.get_by_role("status")).to_have_text(SIGNED_OUT)
        page.wait_for_timeout(2000)
        assert not any(AUTHORIZE_URL.match(url) for url in visits[before:]), visits[
            before:
        ]
        assert (
            page.evaluate("() => sessionStorage.getItem('xotero.refreshToken')") is None
        )
        assert (
            reader.evaluate("() => sessionStorage.getItem('xotero.refreshToken')")
            is None
        )
        shot(page, "signed-out")
        report["oldRefreshAfterSignOut"] = refreshed(token)
        assert report["oldRefreshAfterSignOut"] == 401

    with subtest_step("8 session ended"):
        psql(
            "update sessions set revoked_at = clock_timestamp() "
            f"where user_id = {user} and revoked_at is null;"
        )
        before = len(back_visits)
        back.get_by_title("New Item", exact=True).click()
        back.get_by_label("New Item Type Picker").get_by_text(
            "Book", exact=True
        ).click()
        expect(back.get_by_role("status")).to_have_text(ENDED)
        expect(back.get_by_role("button", name="Sign in")).to_be_visible()
        back.wait_for_timeout(3000)
        after = back_visits[before:]
        assert len(after) == 1 and not AUTHORIZE_URL.match(after[0]), after
        assert (
            back.evaluate("() => localStorage.getItem('xotero.refreshToken')") is None
        )
        shot(back, "session-ended")

    network.settle()
    for context in (first, third):
        device_cookie(context, API)
    report["subscriptions"] = len(relay.subscriptions)
    report["streamEvents"] = sorted(set(relay.events))


class subtest_step:
    def __init__(self, name: str) -> None:
        self.name = name

    def __enter__(self) -> None:
        self.started = time.monotonic()
        print(f"journey {self.name}", flush=True)

    def __exit__(self, *failure: object) -> None:
        state = "failed" if failure[0] else "passed"
        print(
            f"journey {self.name} {state} in {time.monotonic() - self.started:.1f}s",
            flush=True,
        )


def main() -> None:
    link = sys.argv[1]
    SHOTS.mkdir(parents=True, exist_ok=True)
    report: dict[str, object] = {}
    network = Network()
    try:
        with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
            browser = playwright.chromium.launch(**chromium_launch_options(data))
            run(browser, link, report, network)
            browser.close()
    finally:
        report["requests"] = len(network.requests)
        report["violations"] = network.violations()
        report["policyReports"] = network.policy_reports
        report["sockets"] = sorted(set(network.sockets))
        REPORT.write_text(json.dumps(report, indent=2))
    assert not report["violations"], report["violations"]
    assert report["sockets"] == [STREAM], report["sockets"]
    assert not [
        entry
        for entry in network.policy_reports
        if not entry["page"].endswith("/frame-probe")
    ], network.policy_reports


if __name__ == "__main__":
    main()
