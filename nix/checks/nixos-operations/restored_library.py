import hashlib
import json
import sys
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


def check_outsider(browser, origin, files):
    context = browser.new_context(service_workers="block")
    page = context.new_page()
    session = origin + "/xotero/web/session"

    def sign_in_as_outsider(route):
        if route.request.method == "POST":
            route.continue_(
                headers=route.request.headers
                | {"authorization": "Bearer fixture-restore-outsider"}
            )
        else:
            route.continue_()

    page.route(session, sign_in_as_outsider)
    page.goto(origin)
    with page.expect_response(
        lambda response: response.url == session and response.request.method == "POST"
    ) as logged_in:
        page.get_by_role("button", name="Sign in").click()
    assert logged_in.value.ok, logged_in.value.status
    expect(page.get_by_role("button", name="Sign out")).to_be_visible()
    identity = page.evaluate(
        """async () => {
            const response = await fetch('/xotero/web/config');
            return [response.status, (await response.json()).userID];
        }"""
    )
    assert identity == [200, 4242], identity
    own = page.evaluate(
        """async () => {
            const response = await fetch('/xotero/web/api/users/4242/items');
            return [response.status, await response.json()];
        }"""
    )
    assert own == [200, []], own
    for key, _ in files:
        path = f"/xotero/web/api/users/101/items/{key}/file/view/url"
        result = page.evaluate(
            """async path => {
                const response = await fetch(path, {redirect: 'error'});
                return [response.status, await response.text() === 'user access denied',
                        response.headers.has('Location')];
            }""",
            path,
        )
        assert result == [403, True, False], (key, result)
    context.close()


def check_restored_library(origin, files):
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            executable_path="/run/current-system/sw/bin/chromium",
            args=[
                "--proxy-server=http://127.0.0.1:9",
                "--proxy-bypass-list=localhost;restore",
            ],
        )
        context = browser.new_context(service_workers="block")
        page = context.new_page()
        page.goto(origin)
        page.get_by_role("button", name="Sign in").click()
        grid = page.locator('.items-table[role="grid"]')
        for attempt in range(2):
            if attempt:
                page.reload()
            expect(page.get_by_role("button", name="Sign out")).to_be_visible()
            expect(grid.get_by_text("Preserved book", exact=True)).to_be_visible()
            for key, _ in files:
                expect(grid.locator(f'[role="row"][data-key="{key}"]')).to_be_visible()
        for key, digest in files:
            row = grid.locator(f'[role="row"][data-key="{key}"]')
            view_url = f"{origin}/xotero/web/api/users/101/items/{key}/file/view/url"
            with page.expect_response(
                lambda response: (
                    response.request.method == "GET"
                    and response.url.partition("?")[0] == view_url
                )
            ) as view:
                row.click()
            assert view.value.status == 200, view.value.status
            signed_url = view.value.text()
            target = urlsplit(signed_url)
            assert target.netloc == "restore:9000", target.netloc
            assert target.path.startswith("/restored-library/"), target.path
            link = page.get_by_role("button", name="Download Attachment", exact=True)
            expect(link).to_have_attribute("href", signed_url)
            with page.expect_download() as pending:
                link.click()
            download = pending.value
            assert download.url == signed_url, key
            assert hashlib.sha256(download.path().read_bytes()).hexdigest() == digest, (
                key
            )
        check_outsider(browser, origin, files)
        browser.close()


if __name__ == "__main__":
    check_restored_library(sys.argv[1], json.loads(sys.argv[2]))
