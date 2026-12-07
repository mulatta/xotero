import hashlib
import json
import ssl
import subprocess
import sys
import tempfile
from contextlib import closing
from http.client import HTTPSConnection
from time import monotonic
from urllib.parse import parse_qs, urlsplit

from origin_links import UI_ORIGIN, launch_browser
from playwright.sync_api import (
    BrowserContext,
    Page,
    Request,
    Response,
    WebSocket,
    expect,
    sync_playwright,
)

TOPIC = "/users/101"
SUBSCRIBE = {"action": "createSubscriptions", "subscriptions": []}


def upgrade_status(endpoint: str, origin: str, cookies: str = "") -> int:
    target = urlsplit(endpoint)
    headers = {
        "Connection": "Upgrade",
        "Upgrade": "websocket",
        "Origin": origin,
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version": "13",
    }
    if cookies:
        headers["Cookie"] = cookies
    tls = ssl.create_default_context(cafile="/run/web-library-tls/ca.pem")
    with closing(HTTPSConnection(target.netloc, context=tls, timeout=10)) as connection:
        connection.request("GET", target.path, headers=headers)
        with connection.getresponse() as response:
            return response.status


def check_upgrade(
    endpoint: str, context: BrowserContext, api_origin: str
) -> dict[str, int]:
    cookies = "; ".join(
        f"{cookie['name']}={cookie['value']}" for cookie in context.cookies(api_origin)
    )
    accepted = upgrade_status(endpoint, UI_ORIGIN, cookies)
    assert accepted == 101, accepted
    no_session = upgrade_status(endpoint, UI_ORIGIN)
    assert no_session == 401, no_session
    wrong_origin = upgrade_status(endpoint, "https://third.example.test", cookies)
    assert wrong_origin == 403, wrong_origin
    return {"accepted": accepted, "noSession": no_session, "wrongOrigin": wrong_origin}


def subscriptions() -> int:
    return int(
        subprocess.check_output(
            ["redis-cli", "--raw", "PUBSUB", "NUMSUB", TOPIC], text=True
        ).splitlines()[1]
    )


def observe(
    page: Page, url: str, mode: str
) -> tuple[WebSocket, list[dict[str, object]]]:
    sent = []
    received = []
    sockets = []

    def attach(socket):
        sockets.append(socket)
        socket.on("framesent", lambda frame: sent.append(json.loads(frame)))
        socket.on("framereceived", lambda frame: received.append(json.loads(frame)))

    page.on("websocket", attach)
    with page.expect_websocket() as connection:
        page.goto(f"{UI_ORIGIN}/?stream={mode}")
    socket = connection.value
    assert socket.url == url, socket.url
    if mode == "baseline":
        if not socket.is_closed():
            socket.wait_for_event("close")
        assert [frame["event"] for frame in received] == ["connected"], received
        assert subscriptions() == 0
    else:
        if not any(frame["event"] == "subscriptionsCreated" for frame in received):
            socket.wait_for_event(
                "framereceived",
                predicate=lambda frame: (
                    json.loads(frame)["event"] == "subscriptionsCreated"
                ),
            )
        assert [frame["event"] for frame in received] == [
            "connected",
            "subscriptionsCreated",
        ], received
        assert received[1] == {
            "event": "subscriptionsCreated",
            "subscriptions": [{"topics": [TOPIC]}],
            "errors": [],
        }, received
        assert not socket.is_closed()
    assert sockets == [socket], sockets
    assert sent == [SUBSCRIBE], sent
    return socket, received


def sign_in(page: Page, title: str) -> None:
    page.goto(UI_ORIGIN)
    page.get_by_role("button", name="Sign in").click()
    expect(page.get_by_text(title, exact=True)).to_be_visible()


def item_version(page: Page, url: str) -> int:
    return page.evaluate(
        """async url => {
            const response = await fetch(url, {credentials: "include", cache: "no-store"});
            if (!response.ok) throw new Error(String(response.status));
            return (await response.json()).version;
        }""",
        url,
    )


def rename(page: Page, url: str, version: int, title: str) -> int:
    status, library_version = page.evaluate(
        """async ({url, version, title}) => {
            const response = await fetch(url, {
                method: "PATCH",
                credentials: "include",
                headers: {
                    "Content-Type": "application/json",
                    "If-Unmodified-Since-Version": String(version),
                    "X-Xotero-CSRF": sessionStorage.getItem("csrfToken"),
                },
                body: JSON.stringify({title}),
            });
            return [response.status, response.headers.get("Last-Modified-Version")];
        }""",
        {"url": url, "version": version, "title": title},
    )
    assert status == 204, status
    return int(library_version)


def check_delta(
    response: Response, item_key: str, version: int, committed_version: int, title: str
) -> dict[str, object]:
    assert response.status == 200, response.status
    query = parse_qs(urlsplit(response.url).query)
    assert query == {
        "format": ["json"],
        "includeTrashed": ["1"],
        "limit": ["100"],
        "since": [str(version)],
        "start": ["0"],
    }, query
    headers = response.request.all_headers()
    assert "__Host-xotero-session=" in headers.get("cookie", "")
    assert "authorization" not in headers and "zotero-api-key" not in headers
    assert int(response.headers["last-modified-version"]) == committed_version
    assert any(
        row["key"] == item_key and row["data"]["title"] == title
        for row in response.json()
    )
    return {
        "url": response.url,
        "method": response.request.method,
        "status": response.status,
    }


def roll_back_item_update(item_key: str) -> None:
    subprocess.run(
        [
            "sudo",
            "-u",
            "xotero",
            "psql",
            "-v",
            "ON_ERROR_STOP=1",
            "-v",
            f"item_key={item_key}",
            "-d",
            "xotero",
        ],
        input="""
            begin;
            with advanced as (
                update library set version = version + 100
                from personal_libraries
                where library.id = personal_libraries.library_id and user_id = 101
                returning library.id, library.version
            )
            update object set version = advanced.version,
                data = jsonb_set(object.data, '{title}', '"Rolled back title"')
            from advanced
            where library_id = advanced.id and kind = 'item' and key = :'item_key';
            rollback;
        """,
        text=True,
        check=True,
    )


def open_native_stream(page: Page, endpoint: str) -> None:
    page.evaluate(
        """endpoint => {
            const socket = new WebSocket(endpoint);
            const state = window.sessionStream = {frames: [], closeCode: null};
            socket.onmessage = ({data}) => state.frames.push(JSON.parse(data));
            socket.onclose = ({code}) => { state.closeCode = code; };
            socket.onopen = () => {
                const request = JSON.stringify({action: "createSubscriptions", subscriptions: []});
                socket.send(request);
                socket.send(request);
            };
        }""",
        endpoint,
    )
    page.wait_for_function(
        """window.sessionStream.frames.filter(frame => frame.event === "subscriptionsCreated")
            .length === 2"""
    )


def expire_session(context: BrowserContext, api_origin: str) -> None:
    [cookie] = [
        cookie
        for cookie in context.cookies(api_origin)
        if cookie["name"] == "__Host-xotero-session"
    ]
    digest = hashlib.sha256(cookie["value"].encode()).hexdigest()
    result = subprocess.run(
        [
            "sudo",
            "-u",
            "xotero",
            "psql",
            "-v",
            "ON_ERROR_STOP=1",
            "-qAt",
            "-d",
            "xotero",
        ],
        input=f"""
            update web_sessions set expires_at = created_at + interval '1 microsecond'
            where token_hash = decode('{digest}', 'hex') and revoked_at is null
            returning user_id;
        """,
        text=True,
        capture_output=True,
        check=False,
    )
    assert result.returncode == 0 and result.stdout.strip() == "101"


def check_streaming(api_origin: str, item_key: str, title: str) -> None:
    api_host = api_origin.removeprefix("https://")
    endpoint = f"wss://{api_host}/xotero/web/stream"
    items = f"{api_origin}/xotero/web/api{TOPIC}/items"
    item = f"{items}/{item_key}"
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        writer_context = browser.new_context(service_workers="block")
        writer = writer_context.new_page()
        sign_in(writer, title)
        observer_context = browser.new_context(service_workers="block")
        baseline = observer_context.new_page()
        sign_in(baseline, title)
        upgrades = check_upgrade(endpoint, observer_context, api_origin)
        _, red = observe(baseline, endpoint + "-baseline", "baseline")
        initial_title = "Personal stream baseline write"
        initial_version = rename(
            writer, item, item_version(writer, item), initial_title
        )
        expect(baseline.get_by_text(title, exact=True)).to_be_visible()
        assert [frame["event"] for frame in red] == ["connected"], red
        baseline.reload()
        expect(baseline.get_by_text(initial_title, exact=True)).to_be_visible()
        print(json.dumps({"red": red, "committedVersion": initial_version}), flush=True)
        baseline.goto(UI_ORIGIN)

        personal = observer_context.new_page()
        _, green = observe(personal, endpoint, "personal")
        expect(personal.get_by_text(initial_title, exact=True)).to_be_visible()
        native = observer_context.new_page()
        native.goto(UI_ORIGIN)
        open_native_stream(native, endpoint)
        assert subscriptions() == 1
        assert item_version(writer, item) == initial_version
        roll_back_item_update(item_key)
        rename(writer, item, initial_version, initial_title)
        assert item_version(writer, item) == initial_version

        updated_title = "Personal stream committed write"
        navigations = []
        personal.on("framenavigated", lambda frame: navigations.append(frame))
        observer_requests: list[Request] = []
        personal.on("request", lambda request: observer_requests.append(request))

        def is_refresh(response):
            url = urlsplit(response.url)
            since = parse_qs(url.query).get("since")
            return (
                response.url.split("?", 1)[0] == items
                and response.request.method == "GET"
                and since == [str(initial_version)]
            )

        with personal.expect_response(is_refresh) as refreshed:
            updated_version = rename(writer, item, initial_version, updated_title)
            committed_at = monotonic()
        expect(personal.get_by_text(updated_title, exact=True)).to_be_visible()
        refresh_seconds = monotonic() - committed_at
        delta = check_delta(
            refreshed.value, item_key, initial_version, updated_version, updated_title
        )
        expect(personal.get_by_text(initial_title, exact=True)).to_have_count(0)
        assert not navigations, navigations
        assert green[2:] == [
            {"event": "topicUpdated", "topic": TOPIC, "version": updated_version}
        ], green
        native.wait_for_function(
            """window.sessionStream.frames.some(frame => frame.event === "topicUpdated")"""
        )

        expired_context = browser.new_context(service_workers="block")
        expired = expired_context.new_page()
        sign_in(expired, updated_title)
        open_native_stream(expired, endpoint)
        expire_session(expired_context, api_origin)
        baseline.get_by_role("button", name="Sign out").click()
        expect(baseline.get_by_role("button", name="Sign in")).to_be_visible()
        rejected_version = rename(writer, item, updated_version, title)
        assert rejected_version > updated_version
        for page, versions in [(native, [updated_version]), (expired, [])]:
            page.wait_for_function("window.sessionStream.closeCode === 4403")
            received = page.evaluate(
                """window.sessionStream.frames.filter(frame => frame.event === "topicUpdated")
                    .map(frame => frame.version)"""
            )
            assert received == versions, received
        assert green[2:] == [
            {"event": "topicUpdated", "topic": TOPIC, "version": updated_version}
        ], green
        print(
            json.dumps(
                {
                    "green": green,
                    "createSubscriptions": SUBSCRIBE,
                    "upgradeStatuses": upgrades,
                    "itemDelta": delta,
                    "refreshSeconds": refresh_seconds,
                    "observerDeltas": [
                        request.url
                        for request in observer_requests
                        if request.method == "GET"
                        and "since" in parse_qs(urlsplit(request.url).query)
                    ],
                    "since": initial_version,
                    "committedVersion": updated_version,
                    "loggedOutAndExpiredSkippedVersion": rejected_version,
                    "duplicateSubscriptionDeliveries": 1,
                }
            ),
            flush=True,
        )
        expired_context.close()
        observer_context.close()
        writer_context.close()
        browser.close()


if __name__ == "__main__":
    check_streaming(sys.argv[1], sys.argv[2], sys.argv[3])
