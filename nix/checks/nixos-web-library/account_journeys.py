import json
import tempfile
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from credentials import device_cookie
from origin_links import chromium_launch_options
from playwright.sync_api import Browser, Page, expect, sync_playwright
from session_journeys import (
    API,
    AUTHORIZE,
    AUTHORIZE_URL,
    PASSWORD,
    TLS,
    USERNAME,
    Network,
    log_in,
    refreshed,
    scalar,
    subtest_step,
)

ACCOUNT = API + "/xotero/account"
TOKEN = API + "/xotero/auth/token"
REFRESH = API + "/xotero/auth/refresh"
KEYS = API + "/xotero/me/keys"
NEW_PASSWORD = "a new long password for the account check"
KEY_NAME = "Account check key"
REFRESH_KEY = "xotero.account.refreshToken"
SHOTS = Path("/tmp/account-shots")
REPORT = Path("/tmp/account-journeys.json")
START = "Sign in to see your sessions and API keys."
SIGNED_OUT = "You are signed out."
ENDED = "Your session has ended. Sign in again to continue."
CHANGED = "Your password is changed and every session has ended"


def shot(page: Page, name: str) -> None:
    page.screenshot(path=SHOTS / f"{name}.png", full_page=True)


def announced(page: Page, text: str) -> None:
    expect(page.get_by_role("status").filter(has_text=text)).to_be_visible()


def sign_in(page: Page, password: str, *, remember: bool) -> None:
    page.get_by_role("button", name="Sign in").click()
    expect(page).to_have_url(AUTHORIZE_URL)
    query = parse_qs(urlsplit(page.url).query)
    assert query["redirect_uri"] == [ACCOUNT], query
    with page.expect_response(lambda r: r.url == TOKEN) as exchanged:
        log_in(page, password, remember=remember)
    assert exchanged.value.status == 200, exchanged.value.status
    expect(page).to_have_url(ACCOUNT)
    expect(page.get_by_role("heading", name="Sessions")).to_be_visible()
    stored = page.evaluate(
        "([key]) => [sessionStorage.getItem(key) !== null, localStorage.length]",
        [REFRESH_KEY],
    )
    assert stored == [True, 0], stored


def data_status(key: str, user: int) -> int:
    request = urllib.request.Request(
        f"{API}/users/{user}/items?limit=1",
        headers={"Zotero-API-Key": key, "Zotero-API-Version": "3"},
    )
    try:
        with urllib.request.urlopen(request, context=TLS) as response:
            return response.status
    except urllib.error.HTTPError as error:
        return error.code


def run(browser: Browser, report: dict[str, object], network: Network) -> None:
    user = int(scalar(f"select id from users where username = '{USERNAME}'"))

    with subtest_step("a1 signed out"):
        first = network.watch(browser.new_context())
        page = first.new_page()
        page.goto(ACCOUNT)
        announced(page, START)
        expect(page.get_by_role("button", name="Sign in")).to_be_visible()
        shot(page, "account-signed-out")

    sessions = page.locator("#sessions").get_by_role("row")
    with subtest_step("a2 sign in"):
        sign_in(page, PASSWORD, remember=False)
        expect(sessions).to_have_count(1)
        expect(sessions.filter(has_text="This page")).to_have_count(1)
        shot(page, "account-signed-in")

    with subtest_step("a3 revoke another session"):
        second = network.watch(browser.new_context())
        other = second.new_page()
        other.goto(ACCOUNT)
        sign_in(other, PASSWORD, remember=True)
        theirs = other.locator("#sessions").get_by_role("row")
        expect(theirs).to_have_count(2)
        expect(theirs.filter(has_text="This page")).to_contain_text("Yes")
        page.reload()
        expect(sessions).to_have_count(2)
        foreign = sessions.filter(has_not_text="This page")
        with page.expect_response(
            lambda r: r.request.method == "DELETE" and "/xotero/me/sessions/" in r.url
        ) as revoked:
            foreign.get_by_role("button", name="Revoke").click()
        assert revoked.value.status == 204, revoked.value.status
        announced(page, "is revoked.")
        expect(sessions).to_have_count(1)
        expect(sessions.filter(has_text="This page")).to_have_count(1)
        shot(page, "account-other-revoked")
        other.reload()
        announced(other, ENDED)
        expect(other.get_by_role("button", name="Sign in")).to_be_visible()
        assert (
            other.evaluate("([key]) => sessionStorage.getItem(key)", [REFRESH_KEY])
            is None
        )
        shot(other, "account-session-ended")

    keys = page.locator("#keys").get_by_role("row")
    with subtest_step("a4 key"):
        page.get_by_label("Name", exact=True).fill(KEY_NAME)
        scalar(
            "update sessions set access_expires_at = clock_timestamp() - interval '1 second' "
            f"where user_id = {user} and revoked_at is null"
        )
        with (
            page.expect_response(
                lambda r: r.url == KEYS and r.status == 401
            ) as expired,
            page.expect_response(lambda r: r.url == REFRESH) as renewal,
            page.expect_response(
                lambda r: (
                    r.url == KEYS and r.request.method == "POST" and r.status != 401
                )
            ) as created,
        ):
            page.get_by_label("Name", exact=True).press("Enter")
        assert 'error="invalid_token"' in (
            expired.value.header_value("www-authenticate") or ""
        )
        assert renewal.value.status == 200, renewal.value.status
        assert created.value.status == 201, created.value.status
        announced(page, f"The key {KEY_NAME} is created.")
        expect(page.get_by_text("xotero does not show it again")).to_be_visible()
        token = page.get_by_label("New API key").input_value()
        assert len(token) == 64, len(token)
        listed = keys.filter(has_text=KEY_NAME)
        expect(listed).to_have_count(1)
        expect(listed).to_contain_text("Personal library: read")
        storage = page.evaluate(
            "() => JSON.stringify([{...sessionStorage}, {...localStorage}])"
        )
        assert token not in storage, "the new key is in storage"
        report["keyBeforeRevoke"] = data_status(token, user)
        assert report["keyBeforeRevoke"] == 200, report["keyBeforeRevoke"]
        shot(page, "account-key-created")
        page.get_by_role("button", name="Done").click()
        expect(page.get_by_label("New API key")).to_be_hidden()
        with page.expect_response(
            lambda r: r.request.method == "DELETE" and "/xotero/me/keys/" in r.url
        ) as revoked:
            listed.get_by_role("button", name="Revoke").focus()
            page.keyboard.press("Enter")
        assert revoked.value.status == 204, revoked.value.status
        announced(page, f"The key {KEY_NAME} is revoked.")
        expect(listed).to_contain_text("Revoked")
        report["keyAfterRevoke"] = data_status(token, user)
        assert report["keyAfterRevoke"] == 403, report["keyAfterRevoke"]
        shot(page, "account-key-revoked")

    with subtest_step("a5 password"):
        page.get_by_label("Current password").fill("not the password")
        page.get_by_label("New password", exact=True).fill(NEW_PASSWORD)
        page.get_by_label("Repeat the new password").fill(NEW_PASSWORD)
        with page.expect_response(
            lambda r: r.url == API + "/xotero/me/password"
        ) as refused:
            page.get_by_role("button", name="Change password").click()
        assert refused.value.status == 403, refused.value.status
        announced(page, "Invalid current password")
        shot(page, "account-password-refused")
        page.get_by_label("Current password").fill(PASSWORD)
        with page.expect_response(
            lambda r: r.url == API + "/xotero/me/password"
        ) as changed:
            page.get_by_role("button", name="Change password").click()
        assert changed.value.status == 204, changed.value.status
        announced(page, CHANGED)
        expect(page.get_by_role("button", name="Sign in")).to_be_visible()
        assert (
            page.evaluate("([key]) => sessionStorage.getItem(key)", [REFRESH_KEY])
            is None
        )
        shot(page, "account-password-changed")
        page.get_by_role("button", name="Sign in").click()
        with page.expect_response(
            lambda r: r.url.startswith(AUTHORIZE) and r.request.method == "POST"
        ) as old:
            log_in(page, PASSWORD, remember=False)
        assert old.value.status == 401, old.value.status
        expect(page.get_by_role("alert")).to_contain_text("The login did not succeed.")
        shot(page, "account-old-password-refused")
        with page.expect_response(lambda r: r.url == TOKEN) as exchanged:
            log_in(page, NEW_PASSWORD, remember=False)
        assert exchanged.value.status == 200, exchanged.value.status
        expect(page).to_have_url(ACCOUNT)
        expect(sessions).to_have_count(1)

    with subtest_step("a6 sign out"):
        token = page.evaluate("([key]) => sessionStorage.getItem(key)", [REFRESH_KEY])
        assert token
        with page.expect_response(
            lambda r: r.url == API + "/xotero/auth/logout"
        ) as logout:
            page.get_by_role("button", name="Sign out").click()
        assert logout.value.status == 204, logout.value.status
        announced(page, SIGNED_OUT)
        expect(page.get_by_role("button", name="Sign in")).to_be_visible()
        assert (
            page.evaluate("([key]) => sessionStorage.getItem(key)", [REFRESH_KEY])
            is None
        )
        report["refreshAfterSignOut"] = refreshed(token)
        assert report["refreshAfterSignOut"] == 401, report["refreshAfterSignOut"]
        shot(page, "account-signed-out-after")

    network.settle()
    for context, opened in ((first, page), (second, other)):
        device_cookie(context, API)
        assert opened.evaluate("() => localStorage.length") == 0


def main() -> None:
    SHOTS.mkdir(parents=True, exist_ok=True)
    report: dict[str, object] = {}
    network = Network()
    try:
        with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
            browser = playwright.chromium.launch(**chromium_launch_options(data))
            run(browser, report, network)
            browser.close()
    finally:
        report["requests"] = len(network.requests)
        report["violations"] = network.violations()
        report["policyReports"] = network.policy_reports
        REPORT.write_text(json.dumps(report, indent=2))
    assert report["requests"], report
    assert not report["violations"], report["violations"]
    assert not report["policyReports"], report["policyReports"]


if __name__ == "__main__":
    main()
