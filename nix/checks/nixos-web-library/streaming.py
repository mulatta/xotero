import json
import subprocess
import sys
import tempfile

from origin_links import UI_ORIGIN, launch_browser
from playwright.sync_api import Page, expect, sync_playwright


def subscriptions() -> int:
    return int(
        subprocess.check_output(
            ["redis-cli", "--raw", "PUBSUB", "NUMSUB", "/users/101"], text=True
        ).splitlines()[1]
    )


def observe(page: Page, url: str, mode: str) -> dict[str, object]:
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
            "subscriptions": [{"topics": ["/users/101"]}],
            "errors": [],
        }, received
        assert not socket.is_closed()
    assert sockets == [socket], sockets
    assert sent == [{"action": "createSubscriptions", "subscriptions": []}], sent
    return {
        "url": url,
        "sent": sent,
        "received": received,
        "closed": socket.is_closed(),
    }


def check_streaming(api_origin: str, title: str) -> None:
    api_host = api_origin.removeprefix("https://")
    endpoint = f"wss://{api_host}/xotero/web/stream"
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        context = browser.new_context(service_workers="block")
        baseline = context.new_page()
        baseline.goto(UI_ORIGIN)
        baseline.get_by_role("button", name="Sign in").click()
        expect(baseline.get_by_text(title, exact=True)).to_be_visible()
        red = observe(baseline, endpoint + "-baseline", "baseline")
        print(json.dumps({"red": red}), flush=True)
        baseline.close()

        personal = context.new_page()
        green = observe(personal, endpoint, "personal")
        expect(personal.get_by_text(title, exact=True)).to_be_visible()
        assert subscriptions() == 1
        print(json.dumps({"green": green, "redisSubscribers": 1}), flush=True)
        context.close()
        browser.close()


if __name__ == "__main__":
    check_streaming(sys.argv[1], sys.argv[2])
