import subprocess

from credentials import proof_headers, sign_in, write_proof
from origin_links import UI_ORIGIN
from playwright.sync_api import Page, expect

TOPIC = "/users/101"


def sign_in_to_library(page: Page, title: str, username: str = "reader") -> None:
    page.goto(UI_ORIGIN)
    sign_in(page, username)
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
        """async ({url, version, title, proof}) => {
            const response = await fetch(url, {
                method: "PATCH",
                credentials: "include",
                headers: {
                    "Content-Type": "application/json",
                    "If-Unmodified-Since-Version": String(version),
                    ...proof,
                },
                body: JSON.stringify({title}),
            });
            return [response.status, response.headers.get("Last-Modified-Version")];
        }""",
        {
            "url": url,
            "version": version,
            "title": title,
            "proof": proof_headers(write_proof(page)),
        },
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
                const request = JSON.stringify({
                    action: "createSubscriptions", subscriptions: [{apiKey: "xotero-session"}],
                });
                socket.send(request);
                socket.send(request);
            };
        }""",
        endpoint,
    )
    page.wait_for_function(
        """() => window.sessionStream.frames.filter(frame => frame.event === "subscriptionsCreated")
            .length === 2"""
    )
