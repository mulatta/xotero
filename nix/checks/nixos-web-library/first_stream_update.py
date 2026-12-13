import json
import sys
import tempfile
from urllib.parse import parse_qs, urlsplit

from native_stream import acknowledge, check_delta, update
from origin_links import UI_ORIGIN, launch_browser
from playwright.sync_api import (
    APIResponse,
    Page,
    Request,
    Response,
    Route,
    WebSocket,
    WebSocketRoute,
    expect,
    sync_playwright,
)
from streaming import rename, sign_in

TOPIC = "/users/404"
EMPTY = "No items in this view"
TITLE = "First streamed book"


def is_update(frame: str | bytes) -> bool:
    return json.loads(frame)["event"] == "topicUpdated"


def observe(page: Page, endpoint: str) -> tuple[WebSocket, list[dict[str, object]]]:
    frames: list[dict[str, object]] = []
    acknowledged = []

    def attach(socket: WebSocket) -> None:
        socket.on("framereceived", lambda frame: frames.append(json.loads(frame)))
        acknowledged.append(
            socket.expect_event(
                "framereceived",
                predicate=lambda frame: json.loads(frame) == acknowledge(TOPIC),
            )
        )

    page.on("websocket", attach)
    with page.expect_websocket() as connection:
        page.goto(UI_ORIGIN)
    socket = connection.value
    assert socket.url == endpoint, socket.url
    with acknowledged[0]:
        pass
    return socket, frames


def check_empty(response: APIResponse | Response) -> None:
    assert response.ok, response.status
    assert response.headers["last-modified-version"] == "0", response.headers
    assert response.json() == []


def create_book(page: Page, items: str) -> tuple[str, int]:
    status, version, payload = page.evaluate(
        """async ({url, title}) => {
            const csrfToken = sessionStorage.getItem("csrfToken");
            if (!csrfToken) throw new Error("Missing writer CSRF token");
            const response = await fetch(url, {
                credentials: "include",
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "X-Xotero-CSRF": csrfToken,
                },
                body: JSON.stringify([{itemType: "book", title}]),
            });
            return [response.status, response.headers.get("Last-Modified-Version"), await response.json()];
        }""",
        {"url": items, "title": TITLE},
    )
    assert status == 200, (status, payload)
    committed = int(version)
    assert committed == 1, version
    created = payload["successful"]["0"]
    assert created["data"]["title"] == TITLE, created
    return created["key"], committed


def check_first_update(api_origin: str) -> None:
    endpoint = f"wss://{urlsplit(api_origin).netloc}/xotero/web/stream"
    items = f"{api_origin}/xotero/web/api{TOPIC}/items"
    top = items + "/top"

    def is_top_url(url: str) -> bool:
        return url.partition("?")[0] == top

    def matches_top(response: Response) -> bool:
        return response.request.method == "GET" and is_top_url(response.url)

    def delta_since(request: Request) -> list[str] | None:
        if request.method == "GET" and request.url.partition("?")[0] == items:
            return parse_qs(urlsplit(request.url).query, keep_blank_values=True).get(
                "since"
            )
        return None

    def track_deltas(page: Page) -> list[Request]:
        deltas: list[Request] = []

        def record(request: Request) -> None:
            if delta_since(request) is not None:
                deltas.append(request)

        page.on("request", record)
        return deltas

    def login(route: Route) -> None:
        if route.request.method == "POST":
            route.continue_(
                headers=route.request.headers
                | {"authorization": "Bearer fixture-first-stream-auth"}
            )
        else:
            route.continue_()

    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        context = browser.new_context(service_workers="block")
        writer = context.new_page()
        session = api_origin + "/xotero/web/session"
        writer.route(session, login)
        sign_in(writer, EMPTY)
        writer.unroute(session, login)

        ready = context.new_page()
        ready_deltas = track_deltas(ready)
        with ready.expect_response(matches_top) as initial:
            ready_socket, ready_frames = observe(ready, endpoint)
        check_empty(initial.value)
        expect(ready.get_by_text(EMPTY, exact=True)).to_be_visible()

        loading = context.new_page()
        loading_deltas = track_deltas(loading)
        held: list[tuple[Route, APIResponse]] = []

        def hold(route: Route) -> None:
            if route.request.method == "GET":
                held.append((route, route.fetch()))
                loading.evaluate("window.initialItemListHeld = true")
            else:
                route.continue_()

        loading.route(is_top_url, hold)
        loading_socket, loading_frames = observe(loading, endpoint)
        loading.wait_for_function("window.initialItemListHeld === true")
        [(route, pending)] = held
        check_empty(pending)

        navigations: list[str] = []
        for observer in (ready, loading):
            observer.on("framenavigated", lambda frame: navigations.append(frame.url))

        with (
            ready_socket.expect_event(
                "framereceived", predicate=is_update
            ) as ready_update,
            loading_socket.expect_event(
                "framereceived", predicate=is_update
            ) as loading_update,
        ):
            item_key, committed = create_book(writer, items)
        first_update = update(TOPIC, committed)
        assert json.loads(ready_update.value) == first_update, ready_update.value
        assert json.loads(loading_update.value) == first_update, loading_update.value
        print(
            json.dumps({"loadedFrames": ready_frames, "heldFrames": loading_frames}),
            flush=True,
        )

        loading.evaluate("() => new Promise(requestAnimationFrame)")
        assert not loading_deltas, [request.url for request in loading_deltas]
        with (
            loading.expect_request(lambda request: delta_since(request) is not None),
            loading.expect_response(matches_top) as initial,
        ):
            route.fulfill(response=pending)
        loading.unroute(is_top_url, hold)
        check_empty(initial.value)

        for observer, deltas in ((ready, ready_deltas), (loading, loading_deltas)):
            expect(observer.get_by_text(TITLE, exact=True)).to_be_visible()
            assert [delta_since(request) for request in deltas] == [["0"]], [
                request.url for request in deltas
            ]
            response = deltas[0].response()
            assert response is not None
            check_delta(response, item_key, TITLE, committed)
        assert not navigations, navigations
        print(
            json.dumps({"loadedSince": 0, "heldSince": 0, "title": TITLE}), flush=True
        )
        ready.close()
        loading.close()

        ordered = context.new_page()
        ordered_deltas = track_deltas(ordered)
        intercepted: list[WebSocketRoute] = []

        def intercept(socket: WebSocketRoute) -> None:
            server = socket.connect_to_server()

            def forward(message: str | bytes) -> None:
                packet = json.loads(message)
                if packet["event"] != "topicUpdated":
                    socket.send(message)
                if packet == acknowledge(TOPIC):
                    ordered.evaluate("window.firstStreamSubscribed = true")

            server.on_message(forward)
            intercepted.append(socket)

        held.clear()
        ordered.route_web_socket(endpoint, intercept)

        def hold_ordered(route: Route) -> None:
            if route.request.method == "GET":
                held.append((route, route.fetch()))
                ordered.evaluate("window.initialItemListHeld = true")
            else:
                route.continue_()

        ordered.route(is_top_url, hold_ordered)
        ordered.goto(UI_ORIGIN)
        ordered.wait_for_function(
            "window.initialItemListHeld && window.firstStreamSubscribed"
        )
        [(route, pending)] = held
        assert pending.headers["last-modified-version"] == str(committed)
        [socket] = intercepted
        item = f"{items}/{item_key}"
        latest_title = "First stream ordered update"
        version = rename(writer, item, committed, latest_title)
        assert version > committed
        for notice in (version, version, committed):
            socket.send(json.dumps(update(TOPIC, notice)))
        ordered.evaluate(
            "() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))"
        )
        with ordered.expect_request_finished(lambda request: request == route.request):
            route.fulfill(response=pending)
        ordered.unroute(is_top_url, hold_ordered)
        expect(ordered.get_by_text(latest_title, exact=True)).to_be_visible()
        assert [delta_since(req) for req in ordered_deltas] == [[str(committed)]], [
            req.url for req in ordered_deltas
        ]
        response = ordered_deltas[0].response()
        assert response is not None
        check_delta(response, item_key, latest_title, version)

        for notice in (version, committed):
            socket.send(json.dumps(update(TOPIC, notice)))
        ordered.evaluate(
            "() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))"
        )
        assert [delta_since(req) for req in ordered_deltas] == [[str(committed)]], [
            req.url for req in ordered_deltas
        ]
        expect(ordered.get_by_text(latest_title, exact=True)).to_be_visible()
        ordered.close()
        print(
            json.dumps(
                {"orderedFrames": [version, version, committed], "deltaRounds": 1}
            ),
            flush=True,
        )

        browser.close()


if __name__ == "__main__":
    check_first_update(sys.argv[1])
