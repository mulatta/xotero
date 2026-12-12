import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import (
    Browser,
    BrowserContext,
    Page,
    Playwright,
    expect,
    sync_playwright,
)

UI_ORIGIN = "https://library.example.test"
API_ORIGIN = "https://api.example.test"
SESSION = API_ORIGIN + "/xotero/web/session"
ITEMS = API_ORIGIN + "/xotero/web/api/users/101/items"
SEEDED_TITLE = sys.argv[1]
RESULT = Path("/tmp/web-library-reference.json")
expect.set_options(timeout=20_000)


def launch(playwright: Playwright, data: str) -> Browser:
    db = Path(data) / "pki/nssdb"
    db.mkdir(parents=True)
    certutil = ["certutil", "-d", f"sql:{db}"]
    subprocess.run([*certutil, "-N", "--empty-password"], check=True)
    subprocess.run(
        [*certutil, "-A", "-n", "reference", "-t", "C,,"]
        + ["-i", "/etc/xotero-reference/ca.pem"],
        check=True,
    )
    return playwright.chromium.launch(
        executable_path="/run/current-system/sw/bin/chromium",
        env=os.environ | {"XDG_DATA_HOME": data},
        args=[
            "--proxy-server=http://127.0.0.1:9",
            "--proxy-bypass-list=library.example.test;api.example.test;id.example.test",
        ],
    )


def save(page: Page, title: str) -> int:
    return page.evaluate(
        """async ([url, title]) => (await fetch(url, {
            method: "POST",
            credentials: "include",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify([{itemType: "book", title}]),
        })).status""",
        [ITEMS, title],
    )


def open_library(context: BrowserContext) -> Page:
    page = context.new_page()
    page.goto(UI_ORIGIN + "/")
    expect(page.get_by_text(SEEDED_TITLE, exact=True)).to_be_visible()
    return page


def signed_out(context: BrowserContext, path: str = "/") -> Page:
    page = context.new_page()
    page.goto(UI_ORIGIN + path)
    expect(page.get_by_role("button", name="Sign in")).to_be_visible()
    return page


def sign_in_at_identity_provider(page: Page) -> None:
    hops: list[str] = []
    page.on(
        "response",
        lambda r: hops.append(
            f"{r.status} {r.request.method} {r.url.partition('?')[0]}"
        ),
    )
    page.on("requestfailed", lambda r: hops.append(f"failed {r.url} {r.failure}"))
    page.get_by_role("button", name="Sign in").click()
    page.wait_for_url(re.compile(r"^https://id\.example\.test/"))
    page.locator("#login").fill("reader")
    page.locator("#password").fill("reader-password")
    page.locator("#submit-login").click()
    try:
        book = page.locator('[role="row"][data-key="REFBQQK2"]')
        expect(book.get_by_text(SEEDED_TITLE, exact=True)).to_be_visible()
        expect(book).to_have_attribute("aria-selected", "true")
    except AssertionError:
        print("\n".join(hops), page.url, page.content()[:2000], sep="\n", flush=True)
        raise


def sign_in_with_proxy_login(page: Page) -> int:
    with page.expect_response(
        lambda r: r.url == SESSION and r.request.method == "POST"
    ) as login:
        page.get_by_role("button", name="Sign in").click()
    return login.value.status


def open_another_link_during_sign_in(page: Page, path: str) -> None:
    start = API_ORIGIN + "/oauth2/start?*"
    page.route(start, lambda route: route.fulfill(status=204), times=1)
    with page.expect_response(start):
        page.get_by_role("button", name="Sign in").click()
    destination = UI_ORIGIN + path
    page.goto(destination)
    expect(page.get_by_role("button", name="Sign in")).to_be_visible()
    expect(page).to_have_url(destination)


result: dict[str, object] = {}
with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
    browser = launch(playwright, data)
    context = browser.new_context(service_workers="block")
    first = signed_out(context, "/library/users/101/items/REFBQQK2")
    idle = signed_out(context, "/library/users/202")
    open_another_link_during_sign_in(idle, "/library/users/101")
    open_another_link_during_sign_in(idle, "/groups/909/library/items/GRPBQQK2")

    sign_in_at_identity_provider(first)
    result["firstTabSave"] = save(first, "Saved from the first tab")
    assert result["firstTabSave"] == 200, result

    second = open_library(context)
    result["secondTabSave"] = save(second, "Saved from a second tab")
    assert result["secondTabSave"] == 200, result

    [tag] = second.evaluate(
        """async url => (await fetch(url, { credentials: "include" })).json()""",
        API_ORIGIN + "/xotero/web/api/users/101/tags",
    )
    assert tag["tag"] == "100%, R&D / A+B"
    with second.expect_response(
        lambda r: (
            r.url.startswith(ITEMS + "/top?")
            and parse_qs(urlsplit(r.url).query).get("tag") == [tag["tag"]]
        )
    ) as filtered:
        second.goto(tag["links"]["alternate"]["href"])
    assert filtered.value.status == 200
    rows = second.locator('[role="row"][data-key]:visible')
    expect(rows).to_have_count(1)
    expect(rows).to_have_attribute("data-key", "REFBQQK2")

    result["idleTabSignIn"] = sign_in_with_proxy_login(idle)
    assert result["idleTabSignIn"] == 200, result
    expect(idle.get_by_text(SEEDED_TITLE, exact=True)).to_be_visible()
    result["firstTabSaveAfterAnotherSignIn"] = save(first, "Saved after rotation")
    assert result["firstTabSaveAfterAnotherSignIn"] == 200, result

    stale_state = context.storage_state()
    other_library = UI_ORIGIN + "/library/users/202/items/REFBQQK2"
    second.goto(other_library)
    expect(
        second.get_by_text("Sign in with the account that owns this library.")
    ).to_be_visible()
    expect(second.get_by_text(SEEDED_TITLE, exact=True)).to_have_count(0)
    with second.expect_response(SESSION + "/logout") as logout:
        second.get_by_role("button", name="Sign out").click()
    result["secondTabSignOut"] = logout.value.status
    assert result["secondTabSignOut"] == 204, result
    expect(second.get_by_role("button", name="Sign in")).to_be_visible()
    expect(second).to_have_url(other_library)
    result["firstTabSaveAfterSignOut"] = save(first, "Saved after sign-out")
    assert result["firstTabSaveAfterSignOut"] == 401, result
    with first.expect_response(SESSION + "/logout") as logout:
        first.get_by_role("button", name="Sign out").click()
    result["revokedTabSignOut"] = logout.value.status
    assert result["revokedTabSignOut"] == 403, result
    expect(first.get_by_role("button", name="Sign in")).to_be_visible()

    stale = browser.new_context(storage_state=stale_state, service_workers="block")
    returning = signed_out(stale)
    result["staleCookieSignIn"] = sign_in_with_proxy_login(returning)
    assert result["staleCookieSignIn"] == 200, result
    expect(returning.get_by_text(SEEDED_TITLE, exact=True)).to_be_visible()
    result["staleCookieSave"] = save(returning, "Saved after a stale cookie")
    assert result["staleCookieSave"] == 200, result

    stale.clear_cookies(name="__Host-xotero-session")
    returning.reload()
    expect(returning.get_by_role("button", name="Sign in")).to_be_visible()
    result["lostSessionCookieSignIn"] = sign_in_with_proxy_login(returning)
    assert result["lostSessionCookieSignIn"] == 200, result
    expect(returning.get_by_text(SEEDED_TITLE, exact=True)).to_be_visible()
    RESULT.write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result), flush=True)
    browser.close()
