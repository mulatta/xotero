import contextlib
import os
import pathlib
import re
import socket
import subprocess
import sys
import tempfile
import time

from playwright.sync_api import (
    Browser,
    Locator,
    Page,
    Route,
    ViewportSize,
    expect,
    sync_playwright,
)

ORIGIN = "https://localhost:8443"
PASSWORD = "correct horse battery"
NEW_PASSWORD = "a much longer passphrase"
WIDE = ViewportSize(width=1280, height=900)
NARROW = ViewportSize(width=320, height=640)
LONGEST_TAB_WALK = 80
LAST_USE = re.compile(r"Last used\s*[A-Z][a-z]{2} \d")
PASSWORD_DATE = re.compile(r"You last changed your password on [A-Z][a-z]{2} \d")
ASKED = re.compile(
    r"signed in on [A-Z][a-z]{2} \d.* and was last used on [A-Z][a-z]{2} \d"
)
NAMELESS = "Unknown device"

out = pathlib.Path(sys.argv[1])
work = pathlib.Path(tempfile.mkdtemp(prefix="account-page-"))
server_env = {
    "PATH": os.environ["PATH"],
    "NO_COLOR": "1",
    "XOTERO_BIND": "127.0.0.1:8189",
    "XOTERO_PUBLIC_URL": ORIGIN,
    "XOTERO_DATABASE_URL": f"postgres:///xotero?host={work}&user=postgres",
    "XOTERO_S3_ENDPOINT": "http://127.0.0.1:9",
    "XOTERO_S3_REGION": "us-east-1",
    "XOTERO_S3_BUCKET": "unused",
    "XOTERO_S3_ACCESS_KEY": "unused",
    "XOTERO_S3_SECRET_KEY": "unused",
}


def run(*command: str) -> str:
    done = subprocess.run(
        command, check=False, env=server_env, capture_output=True, text=True
    )
    assert done.returncode == 0, (command, done.stdout, done.stderr)
    return done.stdout


def change_sessions(change: str) -> None:
    run(
        *("psql", "--host", str(work), "--username=postgres", "--dbname=xotero"),
        *("--set=ON_ERROR_STOP=1", "--command", f"update sessions set {change}"),
    )


@contextlib.contextmanager
def running(name: str, *command: str):
    with (
        open(out / f"{name}.log", "wb") as log,
        subprocess.Popen(command, env=server_env, stdout=log, stderr=log) as process,
    ):
        try:
            yield
        finally:
            process.terminate()


def wait_for(ready) -> None:
    deadline = time.monotonic() + 30
    while not ready():
        assert time.monotonic() < deadline, "a service did not start"
        time.sleep(0.1)


def listens(port: int) -> bool:
    with socket.socket() as probe:
        return probe.connect_ex(("127.0.0.1", port)) == 0


def accepts(directory: pathlib.Path) -> bool:
    asked = ["pg_isready", "--quiet", "--host", directory]
    return subprocess.run(asked, check=False).returncode == 0


@contextlib.contextmanager
def services():
    data, key, certificate = work / "data", work / "key.pem", work / "cert.pem"
    run("initdb", "--pgdata", str(data), "--username=postgres", "--auth=trust")
    run(
        *("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2"),
        *("-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"),
        *("-keyout", str(key), "-out", str(certificate)),
    )
    listener = f"OPENSSL-LISTEN:8443,bind=127.0.0.1,fork,reuseaddr,verify=0,cert={certificate},key={key}"
    postgres = ("postgres", "-D", str(data), "-k", str(work), "-c", "listen_addresses=")
    with running("postgres", *postgres):
        wait_for(lambda: accepts(work))
        run("createdb", "--host", str(work), "--username=postgres", "xotero")
        password = work / "password"
        password.write_text(PASSWORD)
        run("xotero", "migrate")
        run(
            *("xotero", "init", "--username", "owner", "--display-name", "Owner"),
            *("--password-file", str(password)),
        )
        with (
            running("xotero", "xotero", "serve"),
            running("proxy", "socat", listener, "TCP:127.0.0.1:8189"),
        ):
            wait_for(lambda: listens(8189) and listens(8443))
            yield


class Visitor:
    """Uses a page with the keyboard only."""

    def __init__(self, page: Page, name: str):
        self.page = page
        self.name = name
        self.faults: list[str] = []
        page.on("pageerror", lambda error: self.faults.append(str(error)))
        page.on("console", self.heard)

    def heard(self, message) -> None:
        refused = re.search("Content.Security.Policy", message.text)
        if refused and "/favicon.ico" not in message.text:
            self.faults.append(message.text)

    def button(self, name: str) -> Locator:
        return self.page.get_by_role("button", name=re.compile("^" + re.escape(name)))

    def device(self, name: str) -> Locator:
        heading = self.page.get_by_role("heading", name=re.compile(f"^{name}"))
        return self.page.get_by_role("listitem").filter(has=heading)

    def reach(self, target: Locator) -> None:
        expect(target).to_be_visible()
        for _ in range(LONGEST_TAB_WALK):
            if target.evaluate("node => node === document.activeElement"):
                return
            self.page.keyboard.press("Tab")
        raise AssertionError(f"the keyboard does not reach {target}")

    def press(self, target: Locator, key: str = "Enter") -> None:
        self.reach(target)
        self.page.keyboard.press(key)

    def fill(self, label: str, text: str) -> None:
        self.reach(self.page.get_by_label(label, exact=True))
        self.page.keyboard.type(text)

    def says(self, text: str) -> None:
        said = self.page.get_by_role("status").filter(has_text=text)
        expect(said).to_be_visible()

    def shot(self, state: str) -> None:
        for size, viewport in (("wide", WIDE), ("narrow", NARROW)):
            self.page.set_viewport_size(viewport)
            overflow = self.page.evaluate(
                "document.documentElement.scrollWidth - document.documentElement.clientWidth"
            )
            assert overflow <= 0, (state, size, overflow)
            self.page.screenshot(
                path=out / f"{self.name}-{state}-{size}.png",
                full_page=not self.page.get_by_role("dialog").is_visible(),
            )
        self.page.set_viewport_size(WIDE)


SIGN_IN = """async ([username, password, remember]) => {
  const response = await fetch("/v1/auth/login", {
    method: "POST",
    headers: {"Content-Type": "application/json", "Xotero-Client": "1"},
    body: JSON.stringify({username, password, remember}),
  });
  return (await response.json()).accessToken;
}"""
CONTACT = """async (token) => {
  const response = await fetch("/v1/libraries", {
    headers: {Authorization: "Bearer " + token, "Xotero-Client": "1"},
  });
  const text = await response.text();
  return [response.status, text.includes("delete_copy")];
}"""


class Device:
    """Stands for the client, which does not exist yet, in another browser."""

    def __init__(
        self,
        browser: Browser,
        username: str,
        remember: bool,
        agent: str | None = None,
    ):
        self.context = browser.new_context(ignore_https_errors=True, user_agent=agent)
        self.page = self.context.new_page()
        self.page.goto(ORIGIN + "/v1/auth/accept")
        self.token = self.page.evaluate(SIGN_IN, [username, PASSWORD, remember])

    def contact(self) -> tuple[int, bool]:
        status, told = self.page.evaluate(CONTACT, self.token)
        return status, told


def accept_invitation(visitor: Visitor, username: str) -> None:
    invited = run(
        *("xotero", "user", "invite", "--username", username),
        *("--display-name", username),
    )
    link = next(
        line.removeprefix("link: ")
        for line in invited.splitlines()
        if line.startswith("link: ")
    )
    page = visitor.page
    page.goto(ORIGIN + "/v1/auth/accept")
    expect(page.get_by_text("This page needs the whole link")).to_be_visible()
    page.goto("about:blank")
    page.goto(ORIGIN + link)
    expect(page).to_have_url(ORIGIN + "/v1/auth/accept")
    visitor.fill("New password", PASSWORD)
    visitor.fill("Repeat the new password", PASSWORD + "s")
    visitor.press(visitor.button("Set password"))
    expect(page.get_by_role("alert")).to_have_text(
        "The two passwords are not the same."
    )
    page.keyboard.press("Shift+Tab")
    page.keyboard.press("ControlOrMeta+A")
    page.keyboard.type(PASSWORD)
    visitor.shot("invitation")
    visitor.press(visitor.button("Set password"))
    visitor.says("Your password is set.")


def sign_in(visitor: Visitor, username: str, password: str) -> None:
    page = visitor.page
    visitor.press(visitor.button("Sign in"))
    expect(page.get_by_role("heading", name="Sign in to xotero")).to_be_visible()
    expect(page.get_by_role("checkbox")).to_have_count(0)
    visitor.fill("Username", username)
    visitor.fill("Password", password)
    visitor.press(visitor.button("Sign in"))
    expect(page).to_have_url(ORIGIN + "/v1/account")
    expect(page.get_by_role("heading", name="Signed-in devices")).to_be_visible()


def open_order(visitor: Visitor, device: Locator, name: str) -> Locator:
    visitor.press(device.get_by_role("button", name="Delete copy"))
    dialog = visitor.page.get_by_role("dialog", name=f"Delete the copy on {name}?")
    expect(dialog).to_be_visible()
    expect(dialog).to_contain_text(ASKED)
    expect(dialog).to_contain_text("has not sent to xotero are lost")
    expect(dialog.get_by_role("checkbox")).to_be_focused()
    expect(dialog.get_by_role("button", name="Delete the copy")).to_be_disabled()
    return dialog


def confirm_order(visitor: Visitor, device: Locator, name: str) -> None:
    dialog = open_order(visitor, device, name)
    visitor.page.keyboard.press("Space")
    visitor.press(dialog.get_by_role("button", name="Delete the copy"))
    expect(dialog).to_be_hidden()


def give_order(visitor: Visitor, device: Locator, name: str) -> None:
    confirm_order(visitor, device, name)
    visitor.says(f"The order to delete the copy on {name} is given.")
    expect(device).to_contain_text("waits until the device connects")
    expect(device).to_be_focused()


def refuse_stray_input(visitor: Visitor, device: Locator, name: str) -> None:
    dialog = open_order(visitor, device, name)
    visitor.page.keyboard.press("Enter")
    expect(dialog).to_be_visible()
    visitor.press(dialog.get_by_role("button", name="Cancel"))
    expect(dialog).to_be_hidden()
    device.get_by_role("button", name="Delete copy").dblclick()
    expect(dialog).to_be_visible()
    visitor.shot("order")
    visitor.page.keyboard.press("Escape")
    expect(dialog).to_be_hidden()


def withdraw_order(visitor: Visitor, device: Locator, name: str) -> None:
    visitor.press(device.get_by_role("button", name="Withdraw the order"))
    visitor.says(f"The order for {name} is withdrawn. The copy stays.")


def withdraw_without_an_answer(visitor: Visitor, device: Locator) -> None:
    answers = []

    def lose(route: Route) -> None:
        answers.append(route.fetch().status)
        route.abort()

    visitor.page.route("**/copy-order", lose, times=1)
    visitor.press(device.get_by_role("button", name="Withdraw the order"))
    visitor.says("xotero could not be reached. Try again.")
    assert answers == [204], answers


def end_session(visitor: Visitor, device: Locator, name: str) -> None:
    visitor.press(device.get_by_role("button", name="End session"))
    visitor.says(f"The session of {name} is ended.")


def order_after_the_end(visitor: Visitor, browser: Browser, username: str) -> None:
    entry = visitor.device(NAMELESS)
    first = Device(browser, username, True, "Notes")
    visitor.page.reload()
    end_session(visitor, entry, NAMELESS)
    expect(entry).to_contain_text("until you leave this page")
    Device(browser, username, False)
    give_order(visitor, entry, NAMELESS)
    assert first.contact() == (401, True)


def end_forgotten_session(visitor: Visitor, browser: Browser, username: str) -> None:
    Device(browser, username, False, "Notes")
    visitor.page.reload()
    entry = visitor.device(NAMELESS).filter(has_text="Session ends")
    expect(entry).to_be_visible()
    change_sessions("revoked_at = now() where device is null and not remember")
    Device(browser, username, False)
    visitor.press(entry.get_by_role("button", name="End session"))
    visitor.says("xotero no longer has this session, so nothing was changed.")


def lose_session(visitor: Visitor, username: str) -> None:
    page = visitor.page
    change_sessions("revoked_at = coalesce(revoked_at, now())")
    visitor.fill("Name", "Too late")
    visitor.press(visitor.button("Create key"))
    visitor.says("Your session has ended. Sign in again to continue.")
    sign_in(visitor, username, NEW_PASSWORD)
    page.route("**/v1/me/keys", lambda route: route.fulfill(status=401))
    page.reload()
    visitor.says("Your session has ended. Sign in again to continue.")
    page.unroute("**/v1/me/keys")
    sign_in(visitor, username, NEW_PASSWORD)


def create_key(visitor: Visitor) -> None:
    visitor.fill("Name", "Backup script")
    visitor.press(visitor.button("Create key"))
    token = visitor.page.get_by_label("New API key", exact=True)
    expect(token).to_be_focused()
    entry = visitor.device("Backup script")
    expect(entry).to_contain_text(re.compile(r"Last used\s*Never"))
    used = visitor.page.evaluate(CONTACT, token.input_value())
    assert used == [200, False], used
    visitor.press(visitor.button("Done"))
    visitor.page.reload()
    expect(entry).to_contain_text(LAST_USE)


def journey(browser: Browser, other: Browser, own_name: str, other_name: str) -> None:
    username = own_name.split()[0].lower()
    context = browser.new_context(ignore_https_errors=True, viewport=WIDE)
    page = context.new_page()
    visitor = Visitor(page, username)
    accept_invitation(visitor, username)

    page.goto(ORIGIN + "/v1/account")
    visitor.says("Sign in to see your devices and API keys.")
    visitor.shot("signed-out")
    sign_in(visitor, username, PASSWORD)
    own = visitor.device(own_name)
    expect(own).to_contain_text("This page")
    expect(own.get_by_role("button")).to_have_count(1)
    expect(page.get_by_text(PASSWORD_DATE)).to_be_visible()
    create_key(visitor)

    lost = Device(other, username, True)
    shared = Device(browser, username, False)
    page.reload()
    entry = visitor.device(other_name)
    expect(entry).to_contain_text(LAST_USE)
    unremembered = own.filter(has_not_text="This page")
    expect(unremembered).to_contain_text(re.compile(r"Copy on the device\s*None"))
    expect(unremembered.get_by_role("button", name="Delete copy")).to_have_count(0)
    visitor.shot("devices")

    end_session(visitor, unremembered, own_name)
    expect(unremembered).to_have_count(0)
    assert shared.contact() == (401, False)

    refuse_stray_input(visitor, entry, other_name)
    assert lost.contact() == (200, False)
    give_order(visitor, entry, other_name)
    visitor.shot("waiting")
    withdraw_order(visitor, entry, other_name)
    visitor.shot("withdrawn")
    give_order(visitor, entry, other_name)
    withdraw_without_an_answer(visitor, entry)
    withdraw_order(visitor, entry, other_name)
    assert lost.contact() == (401, False)
    give_order(visitor, entry, other_name)
    assert lost.contact() == (401, True)
    visitor.press(entry.get_by_role("button", name="Withdraw the order"))
    visitor.says("The device already received the order")
    for _ in range(2):
        expect(entry).to_contain_text("has received the order to delete its copy")
        expect(entry.get_by_role("button")).to_have_count(0)
        page.reload()
    visitor.shot("received")
    order_after_the_end(visitor, browser, username)
    end_forgotten_session(visitor, browser, username)

    visitor.fill("Current password", "not the password")
    visitor.fill("New password", NEW_PASSWORD)
    visitor.fill("Repeat the new password", NEW_PASSWORD)
    visitor.press(visitor.button("Change password"))
    visitor.says("Invalid current password")
    expect(page.get_by_label("Current password", exact=True)).to_be_focused()
    page.keyboard.type(PASSWORD)
    change_sessions("access_expires_at = now()")
    visitor.press(visitor.button("Change password"))
    visitor.says("Your password is changed")
    sign_in(visitor, username, NEW_PASSWORD)
    expect(entry).to_contain_text("has received the order to delete its copy")
    lose_session(visitor, username)
    visitor.press(visitor.button("Sign out"))
    visitor.says("You are signed out.")
    page.reload()
    visitor.says("Sign in to see your devices and API keys.")
    assert visitor.faults == [], visitor.faults
    print(f"{own_name}: the journey passed")


def main() -> None:
    names = {"chromium": "Chrome on Linux", "firefox": "Firefox on Linux"}
    with services(), sync_playwright() as playwright:
        browsers = {
            name: getattr(playwright, name).launch(headless=True) for name in names
        }
        for name, other in (("chromium", "firefox"), ("firefox", "chromium")):
            journey(browsers[name], browsers[other], names[name], names[other])
        for browser in browsers.values():
            browser.close()


main()
