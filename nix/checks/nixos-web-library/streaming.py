import hashlib
import subprocess

from origin_links import UI_ORIGIN
from playwright.sync_api import BrowserContext, Page, expect

TOPIC = "/users/101"


def sign_in(page: Page, title: str) -> None:
    page.goto(UI_ORIGIN)
    page.get_by_role("button", name="Sign in").click()
    expect(page.get_by_text(title, exact=True)).to_be_visible()


def item_version(page: Page, url: str) -> int:
    return page.evaluate(
        """async url => {
            const response = await fetch(url, {credentials: "include", cache: "no-store"});
            if (!response.ok) throw new Error(String(response.status));
            return (await response.json()).version;
        }""",
        url,
    )


def rename(page: Page, url: str, version: int, title: str) -> int:
    status, library_version = page.evaluate(
        """async ({url, version, title}) => {
            const response = await fetch(url, {
                method: "PATCH",
                credentials: "include",
                headers: {
                    "Content-Type": "application/json",
                    "If-Unmodified-Since-Version": String(version),
                    "X-Xotero-CSRF": sessionStorage.getItem("csrfToken"),
                },
                body: JSON.stringify({title}),
            });
            return [response.status, response.headers.get("Last-Modified-Version")];
        }""",
        {"url": url, "version": version, "title": title},
    )
    assert status == 204, status
    return int(library_version)


def roll_back_item_update(item_key: str) -> None:
    subprocess.run(
        [
            "sudo",
            "-u",
            "xotero",
            "psql",
            "-v",
            "ON_ERROR_STOP=1",
            "-v",
            f"item_key={item_key}",
            "-d",
            "xotero",
        ],
        input="""
            begin;
            with advanced as (
                update library set version = version + 100
                from personal_libraries
                where library.id = personal_libraries.library_id and user_id = 101
                returning library.id, library.version
            )
            update object set version = advanced.version,
                data = jsonb_set(object.data, '{title}', '"Rolled back title"')
            from advanced
            where library_id = advanced.id and kind = 'item' and key = :'item_key';
            rollback;
        """,
        text=True,
        check=True,
    )


def open_native_stream(page: Page, endpoint: str) -> None:
    page.evaluate(
        """endpoint => {
            const socket = new WebSocket(endpoint);
            const state = window.sessionStream = {frames: [], closeCode: null};
            socket.onmessage = ({data}) => state.frames.push(JSON.parse(data));
            socket.onclose = ({code}) => { state.closeCode = code; };
            socket.onopen = () => {
                const request = JSON.stringify({action: "createSubscriptions", subscriptions: []});
                socket.send(request);
                socket.send(request);
            };
        }""",
        endpoint,
    )
    page.wait_for_function(
        """window.sessionStream.frames.filter(frame => frame.event === "subscriptionsCreated")
            .length === 2"""
    )


def expire_session(context: BrowserContext, api_origin: str) -> None:
    [cookie] = [
        cookie
        for cookie in context.cookies(api_origin)
        if cookie["name"] == "__Host-xotero-session"
    ]
    digest = hashlib.sha256(cookie["value"].encode()).hexdigest()
    result = subprocess.run(
        [
            "sudo",
            "-u",
            "xotero",
            "psql",
            "-v",
            "ON_ERROR_STOP=1",
            "-qAt",
            "-d",
            "xotero",
        ],
        input=f"""
            update web_sessions set expires_at = created_at + interval '1 microsecond'
            where token_hash = decode('{digest}', 'hex') and revoked_at is null
            returning user_id;
        """,
        text=True,
        capture_output=True,
        check=False,
    )
    assert result.returncode == 0 and result.stdout.strip() == "101"
