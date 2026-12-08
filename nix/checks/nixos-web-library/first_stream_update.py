import json
import math
import sys
import tempfile
from time import monotonic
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


def wait_for_frame(
    socket: WebSocket, frames: list[dict[str, object]], expected: dict[str, object]
) -> None:
    if expected not in frames:
        socket.wait_for_event(
            "framereceived", predicate=lambda frame: json.loads(frame) == expected
        )


def observe(page: Page, endpoint: str) -> tuple[WebSocket, list[dict[str, object]]]:
    frames: list[dict[str, object]] = []

    def attach(socket: WebSocket) -> None:
        socket.on("framereceived", lambda frame: frames.append(json.loads(frame)))

    page.on("websocket", attach)
    with page.expect_websocket() as connection:
        page.goto(UI_ORIGIN)
    socket = connection.value
    assert socket.url == endpoint, socket.url
    wait_for_frame(socket, frames, acknowledge(TOPIC))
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

        item_key, committed = create_book(writer, items)
        first_update = update(TOPIC, committed)
        wait_for_frame(ready_socket, ready_frames, first_update)
        wait_for_frame(loading_socket, loading_frames, first_update)
        print(
            json.dumps({"loadedFrames": ready_frames, "heldFrames": loading_frames}),
            flush=True,
        )

        loading.evaluate("() => new Promise(requestAnimationFrame)")
        assert not loading_deltas, [request.url for request in loading_deltas]
        with loading.expect_response(matches_top) as initial:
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
        with ordered.expect_response(matches_top) as released:
            route.fulfill(response=pending)
        released.value.finished()
        ordered.unroute(is_top_url, hold_ordered)
        expect(ordered.get_by_text(latest_title, exact=True)).to_be_visible()
        assert [delta_since(req) for req in ordered_deltas] == [[str(committed)]]
        response = ordered_deltas[0].response()
        assert response is not None
        check_delta(response, item_key, latest_title, version)

        for notice in (version, committed):
            socket.send(json.dumps(update(TOPIC, notice)))
        ordered.evaluate(
            "() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))"
        )
        assert [delta_since(req) for req in ordered_deltas] == [[str(committed)]]
        expect(ordered.get_by_text(latest_title, exact=True)).to_be_visible()
        ordered.close()
        print(
            json.dumps(
                {"orderedFrames": [version, version, committed], "deltaRounds": 1}
            ),
            flush=True,
        )

        def track_reads(observer: Page) -> list[Request]:
            requests: list[Request] = []

            def record(request: Request) -> None:
                if request.method == "GET" and request.url.startswith(
                    api_origin + "/xotero/web/api"
                ):
                    requests.append(request)

            observer.on("request", record)
            return requests

        modes = ("candidate", "baseline")
        measurements: dict[str, list[float]] = {mode: [] for mode in modes}
        request_counts: dict[str, list[int]] = {mode: [] for mode in modes}
        write_ms: dict[str, list[float]] = {mode: [] for mode in modes}
        order: list[tuple[str, ...]] = []

        def measure(mode: str, pair: int, warmups: int) -> None:
            nonlocal latest_title, version
            observer = context.new_page()
            if mode == "baseline":
                observer.route(
                    UI_ORIGIN + "/static/web-library/zotero-web-library.js",
                    lambda route: route.fulfill(
                        content_type="application/javascript",
                        path="/etc/xotero-test/baseline-web-library.js",
                    ),
                )
            deltas = track_deltas(observer)
            requests = track_reads(observer)
            observe(observer, endpoint)
            expect(observer.get_by_text(latest_title, exact=True)).to_be_visible()
            for index in range(warmups + 5):
                deltas.clear()
                requests.clear()
                latest_title = f"Initialized stream {pair} {mode} {index}"
                started = monotonic()
                previous = version
                version = rename(writer, item, previous, latest_title)
                write_elapsed = (monotonic() - started) * 1000
                expect(observer.get_by_text(latest_title, exact=True)).to_be_visible()
                elapsed = (monotonic() - started) * 1000
                assert [delta_since(req) for req in deltas] == [[str(previous)]]
                if index >= warmups:
                    measurements[mode].append(elapsed)
                    write_ms[mode].append(write_elapsed)
                    request_counts[mode].append(len(requests))
                for request in list(requests):
                    response = request.response()
                    assert response is not None
                    response.finished()
            observer.close()

        for pair in range(6):
            first = (pair + (api_origin != UI_ORIGIN)) % 2
            arm_order = (modes[first], modes[1 - first])
            order.append(arm_order)
            for mode in arm_order:
                measure(mode, pair, warmups=5 if pair == 0 else 1)

        def p95(samples: list[float]) -> float:
            return sorted(samples)[math.ceil(0.95 * len(samples)) - 1]

        baseline = p95(measurements["baseline"])
        candidate = p95(measurements["candidate"])
        print(
            "FIRST_STREAM_TIMING "
            + json.dumps(
                {
                    "origin": api_origin,
                    "samples_ms": measurements,
                    "api_gets": request_counts,
                    "write_ms": write_ms,
                    "pair_order": order,
                    "baseline_p95_ms": baseline,
                    "candidate_p95_ms": candidate,
                }
            ),
            flush=True,
        )
        assert sorted(request_counts["baseline"]) == sorted(request_counts["candidate"])
        assert candidate <= baseline * 1.2 or candidate - baseline <= 50
        browser.close()


if __name__ == "__main__":
    check_first_update(sys.argv[1])
