import json
import sys
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from origin_links import UI_ORIGIN, launch_browser
from playwright.sync_api import Page, Request, Response, expect, sync_playwright

ASSET_ORIGIN = "https://third.example.test"
CSL_PATH = "/csl/"
STATIC_PATH = "/static/web-library/"
CITEPROC_PATH = STATIC_PATH + "js/citeproc.js"
MLA = "modern-language-association"
TURABIAN = "turabian-notes-bibliography"
PARENT = "chicago-notes-bibliography-subsequent-author-title-17th-edition"
ITEMS = "/xotero/web/api/users/101/items"
CREDENTIALS = {"authorization", "cookie", "x-xotero-csrf", "zotero-api-key"}
TITLES = ["First Source", "Second Source"]
FIRST_ENTRY = "Adams, Alice. First Source. North Press, 2018."


def copy(page: Page, dialog_name: str, button_name: str) -> dict:
    page.evaluate("navigator.clipboard.writeText('w10 before copy')")
    dialog = page.get_by_role("dialog", name=dialog_name, exact=True)
    dialog.get_by_role("button", name=button_name, exact=True).click()
    return page.evaluate(
        """async () => {
            const deadline = performance.now() + 5000;
            let item;
            do {
                [item] = await navigator.clipboard.read();
                if (item?.types.includes("text/html")) break;
                if (performance.now() >= deadline) throw Error("Missing HTML on clipboard");
                await new Promise(requestAnimationFrame);
            } while (true);
            const payload = {};
            for (const type of ["text/plain", "text/html"]) {
                const bytes = await (await item.getType(type)).arrayBuffer();
                payload[type] = new TextDecoder("utf-8", {fatal: true}).decode(bytes);
            }
            const doc = new DOMParser().parseFromString(payload["text/html"], "text/html");
            const texts = selector => Array.from(doc.querySelectorAll(selector), el => el.textContent);
            return {
                ...payload,
                htmlText: doc.body.textContent,
                entries: texts(".csl-entry"),
                italics: texts("i, em"),
            };
        }""",
    )


def verify_citation(page: Page, dialog_name: str, expected: str, italics: list[str]):
    dialog = page.get_by_role("dialog", name=dialog_name, exact=True)
    expect(dialog.get_by_role("figure")).to_have_text(expected)
    clipboard = copy(page, dialog_name, dialog_name)
    assert clipboard["text/plain"] == expected, clipboard
    assert clipboard["htmlText"].strip() == expected, clipboard
    assert clipboard["italics"] == italics, clipboard
    return clipboard


def verify_bibliography(page: Page, second_entry: str):
    dialog = page.get_by_role("dialog", name="Bibliography", exact=True)
    entries = [FIRST_ENTRY, second_entry]
    expect(dialog.locator(".csl-entry")).to_have_text(entries)
    clipboard = copy(page, "Bibliography", "Copy to Clipboard")
    assert " ".join(clipboard["text/plain"].split()) == " ".join(entries), clipboard
    assert clipboard["entries"] == entries, clipboard
    assert clipboard["italics"] == TITLES, clipboard
    assert " ".join(clipboard["htmlText"].split()) == " ".join(entries), clipboard
    return clipboard


def check_clipboard(api_origin: str, receipt: dict) -> None:
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        context = browser.new_context(service_workers="block")
        context.grant_permissions(
            ["clipboard-read", "clipboard-write"], origin=UI_ORIGIN
        )
        external = receipt["external"]

        def check_destination(request: Request) -> None:
            url = urlsplit(request.url)
            origin = f"{url.scheme}://{url.netloc}"
            if url.scheme in {"http", "https"} and origin not in {
                UI_ORIGIN,
                api_origin,
                ASSET_ORIGIN,
            }:
                external.append(origin + url.path)

        context.on("request", check_destination)
        page = context.new_page()
        page.on("pageerror", lambda error: receipt["pageErrors"].append(str(error)))
        page.goto(UI_ORIGIN + "/")
        with page.expect_response(
            lambda response: (
                response.request.method == "GET"
                and urlsplit(response.url).path in {ITEMS, ITEMS + "/top"}
            )
        ) as listing:
            page.get_by_role("button", name="Sign in").click()
        response = listing.value
        assert response.url.startswith(api_origin + "/"), response.url
        assert response.ok, response.status
        headers = response.request.all_headers()
        assert "__Host-xotero-session=" in headers.get("cookie", "")
        assert (CREDENTIALS & headers.keys()) == {"cookie"}
        assert "key" not in parse_qs(urlsplit(response.url).query)
        receipt["itemRead"] = {
            "path": urlsplit(response.url).path,
            "status": response.status,
            "sessionCookie": True,
        }

        requests = []
        responses = []

        def record_collection_asset_request(request: Request) -> None:
            if request.url.startswith(ASSET_ORIGIN + "/"):
                requests.append(request)

        def record_collection_asset_response(response: Response) -> None:
            if response.url.startswith(ASSET_ORIGIN + "/"):
                responses.append(response)

        page.on("request", record_collection_asset_request)
        page.on("response", record_collection_asset_response)
        collection = page.get_by_role("treeitem", name="Bibliography scope", exact=True)
        collection.click()
        expect(page.get_by_text("First Source", exact=True)).to_be_visible()
        collection.hover()
        collection.get_by_title("More", exact=True).click()
        page.get_by_role("menuitem", name="Create Bibliography", exact=True).click()
        receipt["collectionBibliography"] = verify_bibliography(
            page, "Baker, Ben, et al. Second Source. South Press, 2022."
        )
        page.keyboard.press("Escape")
        expect(page.get_by_role("dialog", name="Bibliography")).to_be_hidden()
        page.remove_listener("request", record_collection_asset_request)
        page.remove_listener("response", record_collection_asset_response)

        page.get_by_role("treeitem", name="Citation fixtures", exact=True).click()
        first = page.locator('[role="row"][data-key="CITEAAA2"]')
        second = page.locator('[role="row"][data-key="CITEBBB2"]')
        excluded = page.locator('[role="row"][data-key="CITECCC2"]')
        expect(excluded).to_be_visible()
        first.click()
        second.click(modifiers=["Control"])
        for row in [first, second]:
            expect(row).to_have_attribute("aria-selected", "true")
        expect(excluded).not_to_have_attribute("aria-selected", "true")

        page.on("request", lambda request: requests.append(request))
        page.on("response", lambda response: responses.append(response))
        page.get_by_role("button", name="Create Citations", exact=True).click()
        receipt["mlaCitation"] = verify_citation(
            page, "Copy Citation", "(Adams; Baker et al.)", []
        )
        page.keyboard.press("Escape")
        expect(page.get_by_role("dialog", name="Copy Citation")).to_be_hidden()
        page.get_by_role("button", name="Create Bibliography", exact=True).click()
        receipt["mlaBibliography"] = verify_bibliography(
            page, "Baker, Ben, et al. Second Source. South Press, 2022."
        )

        bibliography = page.get_by_role("dialog", name="Bibliography")
        bibliography.get_by_role("combobox", name="Citation Style").click()
        page.get_by_role(
            "option", name="Turabian 9th edition (notes and bibliography)", exact=True
        ).click()
        receipt["turabianBibliography"] = verify_bibliography(
            page,
            "Baker, Ben, Cara Clark, and Dan Davis. Second Source. South Press, 2022.",
        )
        bibliography.get_by_role("button", name="Citations", exact=True).click()
        receipt["turabianCitation"] = verify_citation(
            page,
            "Copy Note",
            "Alice Adams, First Source (North Press, 2018); "
            "Ben Baker, Cara Clark, and Dan Davis, Second Source (South Press, 2022).",
            TITLES,
        )

        assets = set()
        for request in requests:
            url = urlsplit(request.url)
            origin = f"{url.scheme}://{url.netloc}"
            assert request.method == "GET", (request.method, origin, url.path)
            if origin == ASSET_ORIGIN:
                assert (
                    url.path.startswith(CSL_PATH)
                    or url.path == CITEPROC_PATH
                    or url.path.startswith(STATIC_PATH + "locales/")
                ), url.path
                assert CREDENTIALS.isdisjoint(request.all_headers()), url.path
                assert not url.query, url.path
                assets.add(url.path)
            elif origin == UI_ORIGIN and url.path.startswith(STATIC_PATH + "icons/"):
                assert url.path.endswith(".svg"), url.path
            else:
                assert origin == api_origin, (origin, url.path)
                assert url.path.startswith(ITEMS + "/") or url.path == ITEMS, url.path
                assert parse_qs(url.query).get("format", ["json"]) == ["json"], url.path

        assert {
            CSL_PATH + MLA,
            CSL_PATH + TURABIAN,
            CSL_PATH + PARENT,
            CITEPROC_PATH,
            STATIC_PATH + "locales/locales-en-US.xml",
        } <= assets, assets
        for response in responses:
            if response.url.startswith(ASSET_ORIGIN + "/"):
                assert response.status == 200, (response.url, response.status)
                path = urlsplit(response.url).path
                receipt["assets"].append(path)
                if path == CITEPROC_PATH:
                    media_type = (response.header_value("content-type") or "").split(
                        ";", 1
                    )[0]
                    assert media_type in {
                        "application/javascript",
                        "text/javascript",
                    }, (
                        response.url,
                        media_type,
                    )
                    receipt["citeprocAsset"] = {
                        "url": response.url,
                        "status": response.status,
                        "contentType": media_type,
                    }
        assert set(receipt["assets"]) == assets
        assert not external, external
        assert not receipt["pageErrors"], receipt["pageErrors"]
        browser.close()


if __name__ == "__main__":
    result = {"apiOrigin": sys.argv[1], "assets": [], "external": [], "pageErrors": []}
    try:
        check_clipboard(sys.argv[1], result)
    finally:
        Path("/tmp/web-library-citation-clipboard.json").write_text(
            json.dumps(result, indent=2) + "\n"
        )
