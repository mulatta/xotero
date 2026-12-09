import hashlib
import json
import sys
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright


def check_restored_downloads(origin, files):
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            executable_path="/run/current-system/sw/bin/chromium",
            args=[
                "--proxy-server=http://127.0.0.1:9",
                "--proxy-bypass-list=localhost;restore",
            ],
        )
        context = browser.new_context(accept_downloads=True, service_workers="block")
        page = context.new_page()
        session = origin + "/xotero/web/session"
        response = page.goto(session)
        assert response is not None and response.ok
        challenge = response.json()["csrfToken"]
        user = page.evaluate(
            """async ({session, challenge}) => {
                const response = await fetch(session, {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: {
                        'X-Xotero-CSRF': challenge,
                        'X-Xotero-OIDC-Issuer': 'https://id.example.test',
                        'X-Xotero-OIDC-Subject': 'alice-subject',
                    },
                });
                if (!response.ok) throw new Error(String(response.status));
                return (await response.json()).userID;
            }""",
            {"session": session, "challenge": challenge},
        )
        assert user == 101
        for item, digest in files:
            path = f"/xotero/web/api/users/101/items/{item}/file"
            page.evaluate(
                """path => {
                    const link = document.createElement('a');
                    link.href = path;
                    link.textContent = 'Download restored attachment';
                    document.body.replaceChildren(link);
                }""",
                path,
            )
            with page.expect_download() as pending:
                page.get_by_role("link", name="Download restored attachment").click()
            download = pending.value
            target = urlsplit(download.url)
            assert target.netloc == "restore:9000", target.netloc
            assert target.path.startswith("/restored-library/"), target.path
            assert hashlib.sha256(download.path().read_bytes()).hexdigest() == digest, (
                item
            )
        browser.close()


if __name__ == "__main__":
    check_restored_downloads(sys.argv[1], json.loads(sys.argv[2]))
