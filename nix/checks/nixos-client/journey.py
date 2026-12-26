import contextlib
import os
import pathlib
import re
import subprocess
import sys
import time

from playwright.sync_api import Page, expect, sync_playwright

CLIENT = "https://library.example.test"
FILE = "http://127.0.0.1:9000/xotero/none"
OWN_SCRIPT = (
    "fetch(document.querySelector('script[src]').src).then((own) => own.status)"
)
WORKER_STATE = """async (patience) => {
  const end = performance.now() + patience;
  let state = "absent";
  while (state !== "activated" && performance.now() < end) {
    await new Promise((done) => setTimeout(done, 100));
    const found = await navigator.serviceWorker.getRegistration();
    state = (found?.active ?? found?.waiting ?? found?.installing)?.state ?? "absent";
  }
  return state;
}"""
PATIENCE = 60_000
WORKER_PATIENCE = 300_000
SYSTEMS = {
    "first": "/run/booted-system",
    "next": "/run/booted-system/specialisation/next",
}

name = sys.argv[1]
home = pathlib.Path("/root/journey") / name
profile = home / "profile"
started = time.monotonic()
faults: list[str] = []


def run(*command: str) -> None:
    subprocess.run(command, check=True)


def say(what: str) -> None:
    print(f"{name}: {what} after {time.monotonic() - started:.0f} s")


def install(system: str) -> None:
    run(f"{SYSTEMS[system]}/bin/switch-to-configuration", "test")


def trust_the_authority() -> None:
    os.environ["HOME"] = str(home)
    for store in (profile, home / ".pki/nssdb"):
        store.mkdir(parents=True)
        database = f"sql:{store}"
        run("certutil", "-N", "-d", database, "--empty-password")
        run(
            *("certutil", "-A", "-d", database, "-n", "test", "-t", "C,,"),
            *("-i", os.environ["TEST_CA"]),
        )


@contextlib.contextmanager
def visited(playwright):
    context = getattr(playwright, name).launch_persistent_context(str(profile))
    context.set_default_timeout(PATIENCE)
    page = context.new_page()
    page.on("pageerror", lambda error: faults.append(str(error)))
    page.on("console", heard)
    page.goto(CLIENT)
    try:
        yield page
    finally:
        context.close()


def heard(message) -> None:
    if message.type == "error":
        say(f"the page logged {message.text!r}")
    refused = re.search("Content.Security.Policy", message.text)
    if refused and "/favicon.ico" not in message.text:
        faults.append(message.text)


def shows_the_library(page: Page) -> None:
    expect(page.get_by_role("heading", name="My library")).to_be_visible(
        timeout=PATIENCE
    )


def build(page: Page) -> str:
    return page.locator("meta[name=build]").get_attribute("content") or ""


def sign_in(page: Page) -> None:
    page.get_by_role("button", name="Sign in").click()
    page.wait_for_url(re.compile(r"^https://api\.example\.test/v1/auth/authorize\?"))
    page.get_by_label("Username").fill("alice")
    page.get_by_label("Password").fill("correct horse battery")
    page.get_by_label("Remember this device").check()
    page.get_by_role("button", name="Sign in").click()


install("first")
trust_the_authority()
with sync_playwright() as playwright:
    with visited(playwright) as page:
        sign_in(page)
        shows_the_library(page)
        expect(page.get_by_text("Nothing waits for the server")).to_be_visible(
            timeout=PATIENCE
        )
        state = page.evaluate(WORKER_STATE, WORKER_PATIENCE)
        assert state == "activated", f"the worker is still {state}"
        first = build(page)
        assert page.evaluate("async (file) => (await fetch(file)).status", FILE) == 403
        say("signed in")

    run("systemctl", "stop", "nginx.service")
    with visited(playwright) as page:
        shows_the_library(page)
        assert build(page) == first
        say("started offline")

        run("systemctl", "start", "nginx.service")
        install("next")
        shows_the_library(page)
        assert build(page) == first
        assert page.evaluate(OWN_SCRIPT) == 200
        page.evaluate(
            "navigator.serviceWorker.getRegistration().then((found) => found.update())"
        )
        expect(page.get_by_role("heading", name="An update is ready")).to_be_visible(
            timeout=PATIENCE
        )
        assert build(page) == first
        page.get_by_role("button", name="Update now").click()
        expect(page.locator("meta[name=build]")).not_to_have_attribute(
            "content", first, timeout=PATIENCE
        )
        shows_the_library(page)
        say("updated")

assert not faults, faults
