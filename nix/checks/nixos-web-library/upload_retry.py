import hashlib
import json
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable
from pathlib import Path
from urllib.parse import urlsplit

from credentials import api_url, check_write, sign_in
from origin_links import UI_ORIGIN, launch_browser, web_get
from playwright.sync_api import Page, Response, expect, sync_playwright

STORAGE = "http://127.0.0.1:9000/zotero"
EVIDENCE = Path("/tmp/web-library-upload-retry")
CLEARED = ("retry-cleared.txt", b"Bytes whose stored object is being deleted.\n")
QUIET_SECONDS = 4
CLEARED_AFTER_SECONDS = 4
SETTLE_SECONDS = 90


def psql(sql: str) -> str:
    return subprocess.run(
        ["sudo", "-u", "xotero", "psql", "-v", "ON_ERROR_STOP=1", "-d", "xotero"]
        + ["-tA", "-c", sql],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()


def mark(key: str, quiet_seconds: int) -> None:
    psql(
        "insert into blob_retirements (blob_key, mark, quiet_until) "
        f"values ('{key}', nextval('blob_retirement_marks'), "
        f"clock_timestamp() + interval '{quiet_seconds} seconds')"
    )


def marked(key: str) -> bool:
    return (
        psql(f"select count(*) from blob_retirements where blob_key = '{key}'") == "1"
    )


def stored(key: str) -> bool:
    head = ["aws", "s3api", "head-object", "--bucket", "zotero", "--key", key]
    return subprocess.run(head, capture_output=True).returncode == 0


def kind(response: Response, items: str) -> str:
    url = response.url.partition("?")[0]
    form = response.request.post_data or ""
    if url == STORAGE:
        return "storage"
    if url == items:
        return "create"
    return "authorize" if form.startswith("md5=") else "register"


def attach(
    page: Page,
    items: str,
    name: str,
    payload: bytes,
    clear_mark: Callable[[float], dict] | None = None,
) -> tuple[dict, list[Response]]:
    responses: list[Response] = []

    def record(response: Response) -> None:
        url = response.url.partition("?")[0]
        if response.request.method == "POST" and (
            url.startswith(items) or url == STORAGE
        ):
            responses.append(response)

    page.on("response", record)
    page.get_by_title("New Item", exact=True).click()
    expect(page.get_by_text("Upload File", exact=True)).to_be_visible()
    with page.expect_response(
        lambda r: r.request.method == "POST" and kind(r, items) == "authorize"
    ) as first:
        page.locator(".btn-file input[type=file][data-no-toggle]").set_input_files(
            {"name": name, "mimeType": "text/plain", "buffer": payload}
        )
    refused_at = first.value.request.timing["startTime"] / 1000
    cleared = clear_mark(refused_at) if clear_mark else None
    errors = page.locator(".messages .message.error")
    deadline = time.monotonic() + SETTLE_SECONDS
    while time.monotonic() < deadline:
        if errors.count() or any(kind(r, items) == "register" for r in responses):
            break
        page.wait_for_timeout(200)
    page.wait_for_timeout(500)
    page.remove_listener("response", record)
    page.keyboard.press("Escape")
    shot = EVIDENCE / f"{Path(name).stem}.png"
    page.screenshot(path=shot)
    created = next(r for r in responses if kind(r, items) == "create")
    key = created.json()["successful"]["0"]["key"]
    start = responses[0].request.timing["startTime"]
    run = {
        "name": name,
        "md5": hashlib.md5(payload, usedforsecurity=False).hexdigest(),
        "key": key,
        "cleared": cleared,
        "requests": [
            {
                "ms": round(r.request.timing["startTime"] - start),
                "kind": kind(r, items),
                "path": urlsplit(r.url).path,
                "status": r.status,
                "retryAfter": r.headers.get("retry-after"),
            }
            for r in responses
        ],
        "errors": errors.all_inner_texts(),
        "item": web_get(page, f"{items}/{key}", "include"),
        "screenshot": shot.name,
    }
    return run, responses


def authorizations(responses: list[Response], items: str) -> list[Response]:
    return [r for r in responses if kind(r, items) == "authorize"]


def check_cleared(
    run: dict, responses: list[Response], items: str, payload: bytes
) -> None:
    approvals = authorizations(responses, items)
    statuses = [r.status for r in approvals]
    assert len(statuses) > 3 and set(statuses[:-1]) == {503}, statuses
    assert statuses[-1] == 200, statuses
    assert all(int(r.headers["retry-after"]) >= 1 for r in approvals[:-1])
    assert len({r.request.post_data for r in approvals}) == 1
    for response in approvals:
        check_write(response.request)
    assert [(r["kind"], r["status"]) for r in run["requests"][-2:]] == [
        ("storage", 201),
        ("register", 204),
    ], run["requests"]
    assert run["cleared"] == {"marked": False, "stored": False}, run["cleared"]
    assert not run["errors"], run["errors"]
    assert run["item"]["data"]["md5"] == run["md5"]
    assert run["item"]["links"]["enclosure"]["length"] == len(payload)
    assert run["downloaded"] is True


if __name__ == "__main__":
    EVIDENCE.mkdir(exist_ok=True)
    items = api_url(sys.argv[1], "/users/101/items")
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        page = browser.new_context(service_workers="block").new_page()
        page.goto(UI_ORIGIN)
        sign_in(page)

        name, payload = CLEARED
        key = hashlib.md5(payload, usedforsecurity=False).hexdigest()
        subprocess.run(
            ["aws", "s3", "cp", "-", f"s3://zotero/{key}"], input=payload, check=True
        )
        mark(key, QUIET_SECONDS)

        def collect(refused_at: float) -> dict:
            page.wait_for_timeout(
                max(0, refused_at + CLEARED_AFTER_SECONDS - time.time()) * 1000
            )
            subprocess.run(["systemctl", "start", "xotero-gc.service"], check=True)
            return {"marked": marked(key), "stored": stored(key)}

        cleared, cleared_responses = attach(page, items, name, payload, collect)
        if cleared["item"]["data"].get("md5"):
            signed = web_get(
                page,
                f"{items}/{cleared['key']}/file/view/url",
                "include",
                json_body=False,
            )
            cleared["downloaded"] = page.request.get(signed).body() == payload

        report = {"cleared": cleared}
        (EVIDENCE / "evidence.json").write_text(json.dumps(report, indent=2) + "\n")
        check_cleared(cleared, cleared_responses, items, CLEARED[1])
        browser.close()
