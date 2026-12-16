import hashlib
import json
import re
import ssl
import subprocess
import time
import urllib.request
from typing import Any, TypedDict
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import (
    APIResponse,
    BrowserContext,
    Locator,
    Page,
    Request,
    expect,
)

Proof = str

AUTHORIZE_PATH = "/xotero/auth/authorize"
TOKEN_PATH = "/xotero/auth/token"
REFRESH_PATH = "/xotero/auth/refresh"
LOGOUT_PATH = "/xotero/auth/logout"
LOGIN_PATH = "/xotero/auth/login"
AUTHORIZE_URL = re.compile(r"^https://[^/]+" + re.escape(AUTHORIZE_PATH) + r"(\?|$)")
REFRESH_KEY = "xotero.refreshToken"
SIGNED_OUT = "You are signed out."
ENDED = "Your session has ended. Sign in again to continue."
CREDENTIAL_HEADERS = frozenset({"authorization", "cookie", "zotero-api-key"})
READ_CREDENTIALS = frozenset({"authorization"})
WRITE_CREDENTIALS = READ_CREDENTIALS
FORGED_PROOF: Proof = "xoa" + "0" * 64
PROOF_REFUSED = 401
UNSIGNED_REFUSED = 403
INVALID_TOKEN = 'Bearer error="invalid_token"'
DEVICE_COOKIE = "xotero_device"
DEVICE_TOKEN = re.compile(r"xod[0-9a-f]{64}")
DEVICE_SECONDS = 180 * 24 * 60 * 60
TLS = ssl.create_default_context(cafile="/run/web-library-tls/ca.pem")

_tokens: dict[Page, Proof] = {}
_issued: set[Proof] = set()


class PageHead(TypedDict):
    status: int
    headers: dict[str, str]


class PageResponse(PageHead):
    body: str


def api_path(path: str = "") -> str:
    return path


def api_url(api_origin: str, path: str = "") -> str:
    return api_origin + path


def is_auth_request(url: str) -> bool:
    return urlsplit(url).path.startswith("/xotero/auth/")


def url_origin(url: str) -> str:
    parts = urlsplit(url)
    return f"{parts.scheme}://{parts.netloc}"


def password(username: str) -> str:
    return f"{username} opens the web library check"


def _track(page: Page) -> None:
    if page in _tokens:
        return
    _tokens[page] = ""

    def seen(request: Request) -> None:
        token = request.headers.get("authorization", "").removeprefix("Bearer ")
        if token.startswith("xoa") and token not in _issued | {FORGED_PROOF}:
            _issued.add(token)
            _tokens[page] = token

    page.on("request", seen)


def sign_in(page: Page, username: str = "reader") -> None:
    _track(page)
    form = page.get_by_label("Username")
    start = page.get_by_role("button", name="Sign in")
    expect(form.or_(start)).to_be_visible()
    if not form.is_visible():
        start.click()
    expect(page).to_have_url(AUTHORIZE_URL)
    form.fill(username)
    page.get_by_label("Password", exact=True).fill(password(username))
    with page.expect_response(
        lambda response: urlsplit(response.url).path == TOKEN_PATH
    ) as exchanged:
        page.get_by_role("button", name="Log in").click()
    assert exchanged.value.status == 200, exchanged.value.status


def account_menu(page: Page) -> Locator:
    return page.get_by_role("navigation", name="Site navigation").get_by_role("button")


def sign_out(page: Page) -> None:
    account_menu(page).click()
    page.get_by_role("menuitem", name="Sign out", exact=True).click()


def log_in(api_origin: str, username: str) -> dict[str, Any]:
    request = urllib.request.Request(
        api_origin + LOGIN_PATH,
        data=json.dumps(
            {"username": username, "password": password(username), "remember": False}
        ).encode(),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(request, context=TLS, timeout=30) as response:
        return json.load(response)


def write_proof(page: Page) -> Proof:
    _track(page)
    if not _tokens[page]:
        with page.expect_request(
            lambda request: "authorization" in request.headers
        ) as sent:
            page.evaluate(
                """async () => {
                    const origin = JSON.parse(
                        document.getElementById("xotero-host-config").textContent
                    ).apiOrigin;
                    await fetch(origin + "/keys/current", {cache: "no-store"});
                }"""
            )
        _tokens[page] = sent.value.headers["authorization"].removeprefix("Bearer ")
    proof = _tokens[page]
    assert proof.startswith("xoa"), proof
    return proof


def proof_headers(proof: Proof) -> dict[str, str]:
    return {"Authorization": "Bearer " + proof}


def stored_refresh(page: Page) -> str:
    token = page.evaluate(
        "key => sessionStorage.getItem(key) ?? localStorage.getItem(key)",
        REFRESH_KEY,
    )
    assert isinstance(token, str) and token.startswith("xor"), token
    return token


class Requester:
    def __init__(self, page: Page) -> None:
        self.page = page

    def _signed(self, options: dict[str, Any]) -> dict[str, Any]:
        headers = dict(options.get("headers") or {})
        if not any(name.lower() == "authorization" for name in headers):
            headers |= proof_headers(write_proof(self.page))
        return options | {"headers": headers}

    def fetch(self, url: str, **options: Any) -> APIResponse:
        return self.page.request.fetch(url, **self._signed(options))

    def get(self, url: str, **options: Any) -> APIResponse:
        return self.page.request.get(url, **self._signed(options))

    def head(self, url: str, **options: Any) -> APIResponse:
        return self.page.request.head(url, **self._signed(options))

    def post(self, url: str, **options: Any) -> APIResponse:
        return self.page.request.post(url, **self._signed(options))

    def put(self, url: str, **options: Any) -> APIResponse:
        return self.page.request.put(url, **self._signed(options))

    def patch(self, url: str, **options: Any) -> APIResponse:
        return self.page.request.patch(url, **self._signed(options))

    def delete(self, url: str, **options: Any) -> APIResponse:
        return self.page.request.delete(url, **self._signed(options))


def requester(page: Page) -> Requester:
    return Requester(page)


def fetch_in_page(
    page: Page,
    url: str,
    method: str,
    headers: dict[str, str],
    body: str | None = None,
) -> PageResponse:
    return page.evaluate(
        """async ({url, method, headers, body}) => {
            const response = await fetch(new Request(url, {
                method, credentials: "omit", headers, body: body ?? undefined,
            }));
            return {
                status: response.status,
                body: await response.text(),
                headers: Object.fromEntries(response.headers),
            };
        }""",
        {"url": url, "method": method, "headers": headers, "body": body},
    )


def fetch_head_in_page(
    page: Page,
    url: str,
    method: str,
    headers: dict[str, str],
    body: str | None = None,
) -> PageHead:
    return page.evaluate(
        """async ({url, method, headers, body}) => {
            const response = await fetch(new Request(url, {
                method, credentials: "omit", headers, body: body ?? undefined,
            }));
            await response.arrayBuffer();
            return {status: response.status, headers: Object.fromEntries(response.headers)};
        }""",
        {"url": url, "method": method, "headers": headers, "body": body},
    )


def start_fetch_in_page(
    page: Page,
    url: str,
    method: str,
    headers: dict[str, str],
    body: str,
) -> None:
    page.evaluate(
        """({url, method, headers, body}) => {
            window.pendingFetchStatus = fetch(new Request(url, {
                method, credentials: "omit", headers, body,
            })).then(async response => {
                await response.arrayBuffer();
                return response.status;
            });
        }""",
        {"url": url, "method": method, "headers": headers, "body": body},
    )


def started_fetch_status(page: Page) -> int:
    return page.evaluate("window.pendingFetchStatus")


def json_body(value: object) -> str:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def _bearer(headers: dict[str, str]) -> Proof:
    scheme, _, token = headers["authorization"].partition(" ")
    assert scheme == "Bearer" and token.startswith("xoa"), headers["authorization"]
    return token


def device_cookie(context: BrowserContext, api_origin: str) -> None:
    cookies = context.cookies()
    names = [cookie["name"] for cookie in cookies]
    assert names == [DEVICE_COOKIE], names
    cookie = cookies[0]
    assert DEVICE_TOKEN.fullmatch(cookie["value"])
    attributes = (
        cookie["domain"],
        cookie["path"],
        cookie["httpOnly"],
        cookie["secure"],
        cookie["sameSite"],
    )
    assert attributes == (
        urlsplit(api_origin).hostname,
        "/xotero",
        True,
        True,
        "Strict",
    ), attributes
    left = cookie["expires"] - time.time()
    assert DEVICE_SECONDS - 3600 < left <= DEVICE_SECONDS, left


def check_read(request: Request, api_origin: str) -> None:
    assert request.method == "GET" and request.url.startswith(api_origin + "/")
    headers = request.all_headers()
    assert (CREDENTIAL_HEADERS & headers.keys()) == READ_CREDENTIALS, headers.keys()
    _bearer(headers)
    assert "key" not in parse_qs(urlsplit(request.url).query, keep_blank_values=True)


def check_write(request: Request, proof: Proof | None = None) -> None:
    headers = request.all_headers()
    assert (CREDENTIAL_HEADERS & headers.keys()) == WRITE_CREDENTIALS, headers.keys()
    token = _bearer(headers)
    if proof is not None:
        assert token == proof


def check_refused(status: int, headers: dict[str, str]) -> None:
    assert status == PROOF_REFUSED, status
    assert headers.get("www-authenticate") == INVALID_TOKEN, headers


def _sql(query: str) -> str:
    return subprocess.check_output(
        ["sudo", "-u", "xotero", "psql", "-XqAt", "-v", "ON_ERROR_STOP=1"]
        + ["-d", "xotero"],
        input=query,
        text=True,
    ).strip()


def session_id(page: Page) -> int:
    digest = hashlib.sha256(stored_refresh(page).encode()).hexdigest()
    return int(
        _sql(
            "select session_id from refresh_tokens "
            f"where token_hash = decode('{digest}', 'hex')"
        )
    )


def expire_session(page: Page, user_id: int) -> None:
    expired = _sql(f"""
        update sessions set expires_at = created_at + interval '1 microsecond',
                            access_expires_at = created_at + interval '1 microsecond'
        where id = {session_id(page)} and revoked_at is null
        returning user_id;
    """)
    assert expired == str(user_id), expired


def revoke_sessions(user_id: int) -> None:
    _sql(
        "update sessions set revoked_at = clock_timestamp() "
        f"where user_id = {user_id} and revoked_at is null"
    )
