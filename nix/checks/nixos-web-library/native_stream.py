import json
import subprocess
import sys
import tempfile
from collections.abc import Callable, Generator
from contextlib import contextmanager
from time import monotonic
from urllib.parse import parse_qs, urlsplit

from origin_links import UI_ORIGIN, launch_browser
from playwright.sync_api import (
    BrowserContext,
    Page,
    Response,
    Route,
    WebSocket,
    expect,
    sync_playwright,
)
from streaming import (
    TOPIC,
    expire_session,
    item_version,
    open_native_stream,
    rename,
    roll_back_item_update,
    sign_in,
)

OWNER_TOPIC = "/users/202"
CONNECTED = {"event": "connected", "retry": 10000}
SUBSCRIBE = {"action": "createSubscriptions", "subscriptions": []}
LISTENERS = """
    select pid from pg_stat_activity
    where datname = current_database() and usename = 'xotero'
      and backend_type = 'client backend' and state = 'idle'
      and query = 'LISTEN "xotero_personal_item_version"'
"""


def acknowledge(topic: str) -> dict[str, object]:
    return {
        "event": "subscriptionsCreated",
        "subscriptions": [{"topics": [topic]}],
        "errors": [],
    }


def update(topic: str, version: int) -> dict[str, object]:
    return {"event": "topicUpdated", "topic": topic, "version": version}


def postgres(query: str) -> str:
    return subprocess.check_output(
        [
            "sudo",
            "-u",
            "postgres",
            "psql",
            "-XqAt",
            "-v",
            "ON_ERROR_STOP=1",
            "-d",
            "xotero",
        ],
        input=query,
        text=True,
        timeout=5,
    ).strip()


@contextmanager
def listener_outage() -> Generator[None]:
    [listener] = postgres(LISTENERS).splitlines()
    limit = int(postgres("select rolconnlimit from pg_roles where rolname = 'xotero'"))
    try:
        postgres("alter role xotero connection limit 0")
        assert postgres(f"select pg_terminate_backend({int(listener)}, 3000)") == "t"
        assert not postgres(LISTENERS)
        yield
        assert not postgres(LISTENERS)
    finally:
        postgres(f"alter role xotero connection limit {limit}")


def check_handshakes(
    anonymous: BrowserContext, signed_in: BrowserContext, url: str
) -> None:
    headers = {
        "Connection": "Upgrade",
        "Upgrade": "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
    }
    for context, origin, status in (
        (anonymous, UI_ORIGIN, 401),
        (signed_in, "https://third.example.test", 403),
    ):
        response = context.request.get(url, headers=headers | {"Origin": origin})
        assert response.status == status, (origin, response.status)


def sign_in_for_stream(page: Page, api_origin: str) -> None:
    page.goto(UI_ORIGIN)
    with page.expect_response(
        lambda response: response.url == api_origin + "/xotero/web/session"
        and response.request.method == "POST"
    ) as establishment:
        page.get_by_role("button", name="Sign in").click()
    assert establishment.value.ok, establishment.value.status
    expect(page.get_by_role("button", name="Sign out")).to_be_visible()


def sign_in_owner(page: Page, api_origin: str) -> None:
    def login(route: Route) -> None:
        request = route.request
        if request.method == "POST":
            route.continue_(
                headers=request.headers | {"authorization": "Bearer fixture-owner-auth"}
            )
        else:
            route.continue_()

    session = api_origin + "/xotero/web/session"
    page.route(session, login)
    sign_in_for_stream(page, api_origin)
    page.unroute(session, login)


def check_duplicate(page: Page, endpoint: str, topic: str, version: int) -> None:
    page.goto(UI_ORIGIN)
    open_native_stream(page, endpoint)
    frames = page.evaluate("window.sessionStream.frames")
    assert frames[0] == CONNECTED, frames
    assert [frame for frame in frames if frame["event"] == "subscriptionsCreated"] == [
        acknowledge(topic),
        acknowledge(topic),
    ], frames
    assert stream_updates(page) == [update(topic, version)], frames


def stream_updates(page: Page) -> list[dict[str, object]]:
    return page.evaluate(
        'window.sessionStream.frames.filter(frame => frame.event === "topicUpdated")'
    )


def check_delta(response: Response, item_key: str, title: str, version: int) -> None:
    assert response.ok, response.status
    headers = response.request.all_headers()
    assert "__Host-xotero-session=" in headers.get("cookie", "")
    assert "authorization" not in headers and "zotero-api-key" not in headers
    assert int(response.headers["last-modified-version"]) == version
    assert any(
        item["key"] == item_key and item["data"]["title"] == title
        for item in response.json()
    )


def check_native_stream(api_origin: str, item_key: str, title: str) -> None:
    path = "/xotero/web/stream"
    endpoint = f"wss://{api_origin.removeprefix('https://')}{path}"
    api = api_origin + "/xotero/web/api"
    items = f"{api}{TOPIC}/items"
    item = f"{items}/{item_key}"
    owner_item = f"{api}{OWNER_TOPIC}/items/PRIVATE2"
    initial_title = "Native stream initial snapshot"
    updated_title = "Native stream live edit"
    recovered_title = "Native stream edit during listener outage"
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        writer_context = browser.new_context(service_workers="block")
        writer = writer_context.new_page()
        sign_in(writer, title)
        initial = rename(writer, item, item_version(writer, item), initial_title)

        observer_context = browser.new_context(service_workers="block")
        session = observer_context.new_page()
        sign_in(session, initial_title)
        observer = observer_context.new_page()
        sockets: list[WebSocket] = []
        sent: list[dict[str, object]] = []
        frames: list[dict[str, object]] = []

        def attach(socket: WebSocket) -> None:
            sockets.append(socket)
            socket.on("framesent", lambda frame: sent.append(json.loads(frame)))
            socket.on("framereceived", lambda frame: frames.append(json.loads(frame)))

        observer.on("websocket", attach)
        with observer.expect_websocket() as connection:
            observer.goto(UI_ORIGIN)
        socket = connection.value
        assert socket.url == endpoint, socket.url
        snapshot = update(TOPIC, initial)
        if snapshot not in frames:
            socket.wait_for_event(
                "framereceived",
                predicate=lambda frame: json.loads(frame) == snapshot,
                timeout=5000,
            )
        expected = [CONNECTED, acknowledge(TOPIC), snapshot]
        assert frames == expected, frames
        assert sent == [SUBSCRIBE], sent
        expect(observer.get_by_text(initial_title, exact=True)).to_be_visible()
        check_handshakes(browser.new_context(), writer_context, api_origin + path)

        other = browser.new_context(service_workers="block").new_page()
        sign_in_owner(other, api_origin)
        owner_initial = rename(
            other,
            owner_item,
            item_version(other, owner_item),
            "Owner stream initial snapshot",
        )
        check_duplicate(other, endpoint, OWNER_TOPIC, owner_initial)

        navigations = []
        observer.on("framenavigated", lambda frame: navigations.append(frame))

        def delta(since: int) -> Callable[[Response], bool]:
            def matches(response: Response) -> bool:
                return (
                    response.request.method == "GET"
                    and response.url.partition("?")[0] == items
                    and parse_qs(urlsplit(response.url).query).get("since")
                    == [str(since)]
                )

            return matches

        roll_back_item_update(item_key)
        assert rename(writer, item, initial, initial_title) == initial
        assert item_version(writer, item) == initial
        with observer.expect_response(delta(initial)) as live:
            updated = rename(writer, item, initial, updated_title)
        assert updated > initial
        check_delta(live.value, item_key, updated_title, updated)
        expect(observer.get_by_text(updated_title, exact=True)).to_be_visible()
        expected.append(update(TOPIC, updated))
        assert frames == expected, frames
        assert stream_updates(other) == [update(OWNER_TOPIC, owner_initial)]

        with (
            observer.expect_response(delta(updated), timeout=15000) as catch_up,
            listener_outage(),
        ):
            recovered = rename(writer, item, updated, recovered_title)
            assert recovered > updated
            expect(observer.get_by_text(updated_title, exact=True)).to_be_visible()
            assert frames == expected and not socket.is_closed(), frames
            released_at = monotonic()
        check_delta(catch_up.value, item_key, recovered_title, recovered)
        expect(observer.get_by_text(recovered_title, exact=True)).to_be_visible(
            timeout=max(1, (released_at + 5 - monotonic()) * 1000)
        )
        assert monotonic() - released_at <= 5
        expected.append(update(TOPIC, recovered))
        assert frames == expected, frames
        assert sockets == [socket] and not socket.is_closed()
        assert not navigations
        observer_socket_count = len(sockets)
        assert sent == [SUBSCRIBE], sent
        assert stream_updates(other) == [update(OWNER_TOPIC, owner_initial)]
        assert item_version(writer, item) == recovered

        owner_updated = rename(
            other, owner_item, owner_initial, "Owner stream live edit"
        )
        other.wait_for_function(
            """version => window.sessionStream.frames.some(
                frame => frame.event === "topicUpdated" && frame.version === version)""",
            arg=owner_updated,
        )
        assert stream_updates(other) == [
            update(OWNER_TOPIC, owner_initial),
            update(OWNER_TOPIC, owner_updated),
        ]
        assert frames == expected, frames
        assert rename(other, owner_item, owner_updated, "Owner reading") > owner_updated
        other.close()

        duplicate = observer_context.new_page()
        check_duplicate(duplicate, endpoint, TOPIC, recovered)
        expired_context = browser.new_context(service_workers="block")
        expired = expired_context.new_page()
        sign_in_for_stream(expired, api_origin)
        check_duplicate(expired, endpoint, TOPIC, recovered)
        expire_session(expired_context, api_origin)
        session.get_by_role("button", name="Sign out").click()
        expect(session.get_by_role("button", name="Sign in")).to_be_visible()
        assert rename(writer, item, recovered, title) > recovered
        for page in (duplicate, expired):
            page.wait_for_function("window.sessionStream.closeCode === 4403")
            assert stream_updates(page) == [update(TOPIC, recovered)]
        if not socket.is_closed():
            socket.wait_for_event("close")
        assert frames == expected, frames
        print(
            json.dumps(
                {
                    "frames": frames,
                    "liveSince": initial,
                    "recoverySince": updated,
                    "committedDuringOutage": recovered,
                    "observerSocketCount": observer_socket_count,
                    "otherUserVersion": owner_updated,
                    "logoutAndExpiryCloseCode": 4403,
                }
            ),
            flush=True,
        )
        browser.close()


def check_disabled(api_origin: str, title: str) -> None:
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        page = browser.new_context(service_workers="block").new_page()
        sockets: list[str] = []
        page.on("websocket", lambda socket: sockets.append(socket.url))
        page.goto(UI_ORIGIN)
        with page.expect_response(
            lambda response: (
                response.url == api_origin + "/xotero/web/config" and response.ok
            )
        ) as config:
            page.get_by_role("button", name="Sign in").click()
        assert config.value.json()["streamingApiUrl"] == ""
        expect(page.get_by_role("button", name="Sign out")).to_be_visible()
        expect(page.get_by_text(title, exact=True)).to_be_visible()
        assert not sockets, sockets
        browser.close()


if __name__ == "__main__":
    if sys.argv[1] == "--disabled":
        check_disabled(sys.argv[2], sys.argv[3])
    else:
        check_native_stream(*sys.argv[1:])
