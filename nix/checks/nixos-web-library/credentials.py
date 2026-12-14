import hashlib
import json
import subprocess
from collections.abc import Iterator
from contextlib import contextmanager
from typing import TypedDict
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import (
    APIRequestContext,
    BrowserContext,
    Page,
    Request,
    Route,
)

Proof = str

API_PATH = "/xotero/web/api"
SESSION_PATH = "/xotero/web/session"
SESSION_COOKIE = "__Host-xotero-session"
BROWSER_COOKIE = "__Host-xotero-browser"
PROOF_HEADER = "X-Xotero-CSRF"
CREDENTIAL_HEADERS = frozenset(
    {"authorization", "cookie", "x-xotero-csrf", "zotero-api-key"}
)
READ_CREDENTIALS = frozenset({"cookie"})
WRITE_CREDENTIALS = frozenset({"cookie", "x-xotero-csrf"})
FORGED_PROOF: Proof = "0" * 64
PROOF_REFUSED = 403


class PageHead(TypedDict):
    status: int
    headers: dict[str, str]


class PageResponse(PageHead):
    body: str


def api_path(path: str = "") -> str:
    return API_PATH + path


def api_url(api_origin: str, path: str = "") -> str:
    return api_origin + API_PATH + path


def sign_in(page: Page) -> None:
    page.get_by_role("button", name="Sign in").click()


@contextmanager
def signing_in_as(page: Page, api_origin: str, actor: str) -> Iterator[None]:
    def login(route: Route) -> None:
        request = route.request
        if request.method == "POST":
            route.continue_(
                headers=request.headers
                | {"authorization": f"Bearer fixture-{actor}-auth"}
            )
        else:
            route.continue_()

    session = api_origin + SESSION_PATH
    page.route(session, login)
    try:
        yield
    finally:
        page.unroute(session, login)


def sign_in_by_script(page: Page, api_origin: str, bearer: str) -> None:
    page.evaluate(
        """async ([url, bearer]) => {
            const options = { credentials: "include", redirect: "error" };
            const challenge = await fetch(url, options);
            if (!challenge.ok) throw new Error("Owner challenge " + challenge.status);
            const {csrfToken} = await challenge.json();
            const login = await fetch(url, {...options, method: "POST", headers: {
                Authorization: "Bearer " + bearer, "X-Xotero-CSRF": csrfToken
            }});
            if (!login.ok) throw new Error("Owner login " + login.status);
            sessionStorage.setItem("csrfToken", (await login.json()).csrfToken);
        }""",
        [api_origin + SESSION_PATH, bearer],
    )


def write_proof(page: Page) -> Proof:
    proof = page.evaluate("sessionStorage.getItem('csrfToken')")
    assert isinstance(proof, str) and proof
    return proof


def proof_headers(proof: Proof) -> dict[str, str]:
    return {PROOF_HEADER: proof}


def requester(page: Page) -> APIRequestContext:
    return page.request


def forget_session(page: Page) -> None:
    page.context.clear_cookies()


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
                method, credentials: "include", headers, body: body ?? undefined,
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
                method, credentials: "include", headers, body: body ?? undefined,
            }));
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
                method, credentials: "include", headers, body,
            })).then(response => response.status);
        }""",
        {"url": url, "method": method, "headers": headers, "body": body},
    )


def started_fetch_status(page: Page) -> int:
    return page.evaluate("window.pendingFetchStatus")


def json_body(value: object) -> str:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def check_read(request: Request, api_origin: str) -> None:
    assert request.method == "GET" and request.url.startswith(api_origin + "/")
    headers = request.all_headers()
    assert SESSION_COOKIE + "=" in headers.get("cookie", "")
    assert (CREDENTIAL_HEADERS & headers.keys()) == READ_CREDENTIALS
    assert "key" not in parse_qs(urlsplit(request.url).query, keep_blank_values=True)


def check_write(request: Request, proof: Proof | None = None) -> None:
    headers = request.all_headers()
    assert (CREDENTIAL_HEADERS & headers.keys()) == WRITE_CREDENTIALS, headers.keys()
    assert SESSION_COOKIE + "=" in headers["cookie"]
    assert headers["x-xotero-csrf"]
    if proof is not None:
        assert headers["x-xotero-csrf"] == proof


def check_session_cookies(
    context: BrowserContext, api_origin: str, cross_origin: bool
) -> None:
    cookies = {cookie["name"]: cookie for cookie in context.cookies()}
    for name in (SESSION_COOKIE, BROWSER_COOKIE):
        cookie = cookies[name]
        assert cookie["secure"] and cookie["httpOnly"]
        assert cookie["sameSite"] == ("None" if cross_origin else "Lax")
        assert cookie["domain"] == urlsplit(api_origin).hostname
        assert cookie["path"] == "/"


def session_digest(context: BrowserContext, api_origin: str) -> bytes:
    [token] = [
        cookie["value"]
        for cookie in context.cookies(api_origin)
        if cookie["name"] == SESSION_COOKIE
    ]
    return hashlib.sha256(token.encode()).digest()


def _sql(query: str) -> str:
    return subprocess.check_output(
        ["sudo", "-u", "xotero", "psql", "-XqAt", "-v", "ON_ERROR_STOP=1"]
        + ["-d", "xotero"],
        input=query,
        text=True,
    ).strip()


def expire_session(context: BrowserContext, api_origin: str) -> None:
    digest = session_digest(context, api_origin).hex()
    expired = _sql(f"""
        update web_sessions set expires_at = created_at + interval '1 microsecond'
        where token_hash = decode('{digest}', 'hex') and revoked_at is null
        returning user_id;
    """)
    assert expired == "101", expired


def revoke_sessions(user_id: int) -> None:
    _sql(
        "update web_sessions set revoked_at=clock_timestamp() "
        f"where user_id={user_id} and revoked_at is null"
    )


def session_key_id(user_id: int) -> int:
    return int(
        _sql(f"""
            select api_key_id from web_sessions
            where user_id={user_id} and revoked_at is null
              and expires_at > clock_timestamp()
            order by created_at desc, api_key_id desc limit 1
        """)
    )
