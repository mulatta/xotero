import json
import os
import subprocess
import sys
import tempfile
import time
from collections import Counter
from pathlib import Path
from typing import TypedDict
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import Request, Route, WebSocketRoute, expect, sync_playwright

origin = "https://library.example.test"
config_path = "/xotero/web/config"
session_path = "/xotero/web/session"
library_path = "/xotero/web/api/users/101"
private_list_paths = {library_path + "/items", library_path + "/items/top"}
title = sys.argv[1]


class NetworkResponse(TypedDict):
    method: str
    path: str
    resource: str
    status: int


network: list[NetworkResponse] = []
external: list[str] = []
page_errors: list[str] = []


def local(url: str) -> bool:
    return url.startswith(origin + "/")


def record(request: Request, status: int) -> None:
    network.append(
        {
            "method": request.method,
            "path": urlsplit(request.url).path,
            "resource": request.resource_type,
            "status": status,
        }
    )


try:
    with tempfile.TemporaryDirectory() as browser_data, sync_playwright() as playwright:
        cert_db = Path(browser_data) / "pki/nssdb"
        cert_db.mkdir(parents=True)
        db_arg = f"sql:{cert_db}"
        subprocess.run(["certutil", "-N", "--empty-password", "-d", db_arg], check=True)
        subprocess.run(
            [
                "certutil",
                "-A",
                "-d",
                db_arg,
                "-n",
                "Web Library fixture",
                "-t",
                "C,,",
                "-i",
                "/run/web-library-tls/ca.pem",
            ],
            check=True,
        )
        browser = playwright.chromium.launch(
            executable_path="/run/current-system/sw/bin/chromium",
            env=os.environ | {"XDG_DATA_HOME": browser_data},
        )
        context = browser.new_context(service_workers="block")
        signed_url = ""
        context.on(
            "response", lambda response: record(response.request, response.status)
        )

        def filter_request(route: Route) -> None:
            if route.request.url == signed_url:
                headers = route.request.all_headers()
                assert {"authorization", "cookie", "zotero-api-key"}.isdisjoint(headers)
                route.continue_()
            elif local(route.request.url):
                route.continue_()
            else:
                external.append(route.request.url.partition("?")[0])
                route.abort()

        def reject_websocket(route: WebSocketRoute) -> None:
            external.append(route.url)
            route.close()

        context.route("**/*", filter_request)
        context.route_web_socket("**/*", reject_websocket)
        page = context.new_page()
        page.on("pageerror", lambda error: page_errors.append(str(error)))
        document = page.goto(origin + "/")
        assert document is not None and document.ok
        expect(page.get_by_role("button", name="Sign in")).to_be_visible()
        assert (
            page.evaluate(
                "async path => (await fetch(path, {cache: 'no-store'})).status",
                library_path + "/items",
            )
            == 401
        )

        with (
            page.expect_response(
                lambda response: (
                    response.url == origin + session_path
                    and response.request.method == "POST"
                )
            ) as login,
            page.expect_response(
                lambda response: response.url == origin + config_path and response.ok
            ) as config_response,
            page.expect_response(
                lambda response: (
                    local(response.url)
                    and urlsplit(response.url).path in private_list_paths
                )
            ) as listing,
        ):
            page.get_by_role("button", name="Sign in").click()

        assert login.value.ok
        assert config_response.value.headers["cache-control"] == "no-store"
        configured = config_response.value.json()
        assert configured == {
            "userID": 101,
            "apiKey": "",
            "apiConfig": {
                "apiAuthorityPart": "library.example.test",
                "apiScheme": "https",
                "apiPath": "xotero/web/api/",
                "credentials": "same-origin",
            },
        }
        host_config = page.locator("#zotero-web-library-config").text_content()
        assert host_config is not None
        upstream_config = json.loads(host_config)
        assert upstream_config["userId"] == str(configured["userID"])
        assert "userID" not in upstream_config
        assert upstream_config["apiConfig"] == configured["apiConfig"]
        assert upstream_config["apiKey"] == ""
        cookies = {cookie["name"]: cookie for cookie in context.cookies()}
        session = cookies["__Host-xotero-session"]
        assert session["secure"] and session["httpOnly"]
        response = listing.value
        assert response.ok, (response.url, response.status, response.text())
        assert response.headers["cache-control"] == "no-store"
        headers = response.request.all_headers()
        assert "__Host-xotero-session=" in headers["cookie"]
        assert "zotero-api-key" not in headers and "authorization" not in headers
        assert "key" not in parse_qs(urlsplit(response.url).query)
        assert any(item["data"]["title"] == title for item in response.json())
        expect(
            page.locator("#zotero-web-library").get_by_text(title, exact=True)
        ).to_be_visible()
        page.wait_for_load_state("networkidle")
        assert not page_errors, page_errors
        assert not external, external
        boot_responses = Counter((entry["path"], entry["status"]) for entry in network)
        assert boot_responses[(urlsplit(response.url).path, 200)] == 1, boot_responses
        for pathname in (
            "/static/web-library/zotero-web-library.css",
            "/static/web-library/zotero-web-library.js",
            library_path + "/collections",
        ):
            assert boot_responses[(pathname, 200)], boot_responses
        page.screenshot(path="/tmp/web-library.png")

        view_path = library_path + "/items/WEBATT22/file/view/url"
        signed_url = page.evaluate(
            """async path => {
                const res = await fetch(path);
                if (res.status !== 200) throw new Error('View URL status ' + res.status);
                return res.text();
            }""",
            view_path,
        )
        parts = urlsplit(signed_url)
        assert (parts.scheme, parts.netloc, parts.path) == (
            "http",
            "127.0.0.1:9000",
            "/zotero/notes.txt",
        )
        ranged = page.evaluate(
            """async url => {
                const res = await fetch(url, {
                    credentials: 'omit', headers: { Range: 'bytes=1-3' }
                });
                return [res.status, res.headers.get('Content-Range'), await res.text()];
            }""",
            signed_url,
        )
        assert ranged == [206, "bytes 1-3/5", "ote"], ranged
        ttl = int(parse_qs(parts.query)["X-Amz-Expires"][0])
        assert ttl == 4
        time.sleep(ttl + 1)
        storage_page = context.new_page()
        expired = storage_page.goto(signed_url)
        assert expired is not None and expired.status == 403
        assert b"AccessDenied" in expired.body()
        storage_page.close()

        with page.expect_response(
            lambda response: response.url == origin + session_path + "/logout"
        ) as logout:
            page.get_by_role("button", name="Sign out").click()
        assert logout.value.status == 204
        expect(page.get_by_role("button", name="Sign in")).to_be_visible()
        assert (
            page.evaluate(
                "async url => (await fetch(url, {cache: 'no-store'})).status",
                response.url,
            )
            == 401
        )
        expect(page.get_by_text(title, exact=True)).to_have_count(0)
        assert not page_errors, page_errors
        assert not external, external
        browser.close()
finally:
    receipt = {"network": network, "external": external, "pageErrors": page_errors}
    Path("/tmp/web-library-network.json").write_text(
        json.dumps(receipt, indent=2) + "\n"
    )
    print(json.dumps(receipt), flush=True)
