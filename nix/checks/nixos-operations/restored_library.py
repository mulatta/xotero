import hashlib
import json
import sys
from urllib.parse import urlsplit

from playwright.sync_api import Page, expect, sync_playwright


def launch(playwright):
    return playwright.chromium.launch(
        executable_path="/run/current-system/sw/bin/chromium",
        args=[
            "--proxy-server=http://127.0.0.1:9",
            "--proxy-bypass-list=localhost;restore",
            "--unsafely-treat-insecure-origin-as-secure=http://restore:9000",
        ],
    )


def new_page(browser):
    context = browser.new_context(service_workers="block", ignore_https_errors=True)
    return context, context.new_page()


def sign_in(page: Page, origin, username, password):
    tokens = []

    def seen(request):
        token = request.headers.get("authorization", "").removeprefix("Bearer ")
        if token.startswith("xoa") and token not in tokens:
            tokens.append(token)

    page.on("request", seen)
    page.goto(origin)
    form = page.get_by_label("Username")
    start = page.get_by_role("button", name="Sign in")
    expect(form.or_(start)).to_be_visible()
    if not form.is_visible():
        start.click()
    form.fill(username)
    page.get_by_label("Password", exact=True).fill(password)
    with page.expect_response(
        lambda response: urlsplit(response.url).path == "/xotero/auth/token"
    ) as exchanged:
        page.get_by_role("button", name="Log in").click()
    assert exchanged.value.status == 200, exchanged.value.status
    expect(page.get_by_role("navigation", name="Site navigation").get_by_role("button")).to_be_visible()
    assert tokens, "the page sent no access token"
    return tokens


def fetch(page, url, token, **options):
    return page.evaluate(
        """async ({url, token, options}) => {
            const response = await fetch(url, {
                ...options, credentials: 'omit', cache: 'no-store',
                headers: {Authorization: 'Bearer ' + token},
            });
            return {
                status: response.status,
                text: await response.text(),
                headers: Object.fromEntries(response.headers),
            };
        }""",
        {"url": url, "token": token, "options": options},
    )


def check_outsider(browser, origin, api_origin, password, files):
    context, page = new_page(browser)
    token = sign_in(page, origin, "restore-outsider", password)[-1]
    current = fetch(page, f"{api_origin}/keys/current", token)
    assert current["status"] == 200, current
    assert json.loads(current["text"])["userID"] == 4242, current
    own = fetch(page, f"{api_origin}/users/4242/items", token)
    assert [own["status"], json.loads(own["text"])] == [200, []], own
    for key, _ in files:
        path = f"{api_origin}/users/101/items/{key}/file/view/url"
        result = fetch(page, path, token, redirect="error")
        assert [
            result["status"],
            result["text"] == "user access denied",
            "location" in result["headers"],
        ] == [403, True, False], (key, result)
    context.close()


def check_restored_viewer(context, page, grid, api_origin, digest):
    key = "RSTRPDF2"
    view_url = f"{api_origin}/users/101/items/{key}/file/view/url"

    def restored_object(response):
        url = urlsplit(response.url)
        return url.netloc == "restore:9000" and url.path.startswith(
            "/restored-library/"
        )

    failures = []
    responses = []
    popups = []

    def target(url):
        parts = urlsplit(url)
        return parts.netloc, parts.path

    context.on("page", lambda popup: popups.append(popup))
    context.on("requestfailed", lambda r: failures.append((target(r.url), r.failure)))
    context.on("response", lambda r: responses.append((target(r.url), r.status)))
    row = grid.locator(f'[role="row"][data-key="{key}"]')
    try:
        with (
            page.expect_popup() as opened,
            context.expect_event(
                "response",
                predicate=lambda r: (
                    r.url.partition("?")[0] == view_url and r.request.frame.page != page
                ),
            ) as issued,
            context.expect_event("response", predicate=restored_object) as fetched,
        ):
            row.get_by_text("Restore viewer PDF", exact=True).dblclick()
    except Exception:
        print(
            "RESTORED_READER",
            [target(popup.url) for popup in popups],
            failures,
            responses[-30:],
            file=sys.stderr,
        )
        raise
    popup = opened.value
    assert f"/items/{key}/" in urlsplit(popup.url).path
    response = fetched.value
    assert issued.value.request.frame == popup.main_frame
    assert issued.value.ok and issued.value.text() == response.url
    assert response.request.frame == popup.main_frame and response.status == 200
    assert hashlib.sha256(response.body()).hexdigest() == digest
    viewer = popup.frame_locator(".reader-wrapper iframe").frame_locator(
        "#primary-view iframe"
    )
    first_page = viewer.locator('.page[data-page-number="1"]')
    expect(first_page.locator(".textLayer")).to_contain_text(
        "Restored fixture attachment"
    )
    expect(first_page.locator(".canvasWrapper canvas")).to_be_visible()
    popup.close()


def check_restored_library(origin, api_origin, files, passwords):
    with sync_playwright() as playwright:
        browser = launch(playwright)
        context, page = new_page(browser)
        sign_in(page, origin, "alice", passwords["alice"])
        grid = page.locator('.items-table[role="grid"]')
        for attempt in range(2):
            if attempt:
                page.reload()
            expect(page.get_by_role("navigation", name="Site navigation").get_by_role("button")).to_be_visible()
            expect(grid.get_by_text("Preserved book", exact=True)).to_be_visible()
            for key, _ in files:
                expect(grid.locator(f'[role="row"][data-key="{key}"]')).to_be_visible()
        for key, digest in files:
            row = grid.locator(f'[role="row"][data-key="{key}"]')
            view_url = f"{api_origin}/users/101/items/{key}/file/view/url"
            row.click()
            link = page.get_by_role("button", name="Download Attachment", exact=True)
            with (
                page.expect_response(
                    lambda response, view_url=view_url: (
                        response.request.method == "GET"
                        and response.url.partition("?")[0] == view_url
                    )
                ) as view,
                page.expect_download() as pending,
            ):
                link.click()
            assert view.value.status == 200, view.value.status
            signed_url = view.value.text()
            target = urlsplit(signed_url)
            assert target.netloc == "restore:9000", target.netloc
            assert target.path.startswith("/restored-library/"), target.path
            download = pending.value
            assert len(context.pages) == 1
            assert download.url == signed_url, key
            assert hashlib.sha256(download.path().read_bytes()).hexdigest() == digest, (
                key
            )
        check_restored_viewer(context, page, grid, api_origin, dict(files)["ATTACH22"])
        check_outsider(
            browser, origin, api_origin, passwords["restore-outsider"], files
        )
        browser.close()


if __name__ == "__main__":
    check_restored_library(
        sys.argv[1], sys.argv[2], json.loads(sys.argv[3]), json.loads(sys.argv[4])
    )
