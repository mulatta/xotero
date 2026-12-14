import json
import re
import sys
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from credentials import CREDENTIAL_HEADERS, api_path, check_read, sign_in
from group_navigation import sign_in_group_page
from origin_links import UI_ORIGIN, launch_browser
from playwright.sync_api import Page, Request, Response, expect, sync_playwright

ASSET_ORIGIN = "https://third.example.test"
CSL_PATH = "/csl/"
STATIC_PATH = "/static/web-library/"
CITEPROC_PATH = STATIC_PATH + "js/citeproc.js"
CITEPROC_URL = UI_ORIGIN + CITEPROC_PATH
MLA = "modern-language-association"
TURABIAN = "turabian-notes-bibliography"
PARENT = "chicago-notes-bibliography-subsequent-author-title-17th-edition"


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


def verify_bibliography(page: Page, entries: list[str], titles: list[str]):
    dialog = page.get_by_role("dialog", name="Bibliography", exact=True)
    expect(dialog.locator(".csl-entry")).to_have_text(entries)
    clipboard = copy(page, "Bibliography", "Copy to Clipboard")
    assert " ".join(clipboard["text/plain"].split()) == " ".join(entries), clipboard
    assert clipboard["entries"] == entries, clipboard
    assert clipboard["italics"] == titles, clipboard
    assert " ".join(clipboard["htmlText"].split()) == " ".join(entries), clipboard
    return clipboard


def check_clipboard(api_origin: str, receipt: dict, group: bool) -> None:
    if group:
        items = api_path("/groups/910/items")
        scope = "Group sources"
        keys = ("PARENT22", "PARENT33", "GRPBQQK2")
        titles = ["Coral Reefs", "Tidal Pools"]
        mla = [
            "Baker, Alex. Coral Reefs. Island Press, 2009.",
            "Miller, Alex. Tidal Pools. Island Press, 2014.",
        ]
        turabian = [
            "Baker, Alex. Coral Reefs. Portland: Island Press, 2009.",
            "Miller, Alex. Tidal Pools. Portland: Island Press, 2014.",
        ]
        citation = "(Baker; Miller)"
        note = (
            "Alex Baker, Coral Reefs (Portland: Island Press, 2009); "
            "Alex Miller, Tidal Pools (Portland: Island Press, 2014)."
        )
    else:
        items = api_path("/users/101/items")
        scope = "Bibliography scope"
        keys = ("CITEAAA2", "CITEBBB2", "CITECCC2")
        titles = ["First Source", "Second Source"]
        mla = [
            "Adams, Alice. First Source. North Press, 2018.",
            "Baker, Ben, et al. Second Source. South Press, 2022.",
        ]
        turabian = [
            mla[0],
            "Baker, Ben, Cara Clark, and Dan Davis. Second Source. South Press, 2022.",
        ]
        citation = "(Adams; Baker et al.)"
        note = (
            "Alice Adams, First Source (North Press, 2018); "
            "Ben Baker, Cara Clark, and Dan Davis, Second Source (South Press, 2022)."
        )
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
        if group:
            sign_in_group_page(page, api_origin, "viewer", 303)
            expect(page.get_by_text("Private reading", exact=True)).to_be_visible()
            root = page.locator('[role="treeitem"][data-key="g910"]')
        else:
            page.goto(UI_ORIGIN + "/")
            root = page.get_by_role("treeitem", name="Citation fixtures", exact=True)
        with page.expect_response(
            lambda response: (
                response.request.method == "GET"
                and urlsplit(response.url).path in {items, items + "/top"}
            )
        ) as listing:
            if group:
                root.click()
            else:
                sign_in(page)
        if group:
            expect(root).to_have_attribute("aria-expanded", "true")
        response = listing.value
        assert response.ok, response.status
        check_read(response.request, api_origin)
        receipt["itemRead"] = {
            "path": urlsplit(response.url).path,
            "status": response.status,
            "accessToken": True,
        }

        requests = []
        responses = []

        def record_collection_asset_request(request: Request) -> None:
            if (
                request.url.startswith(ASSET_ORIGIN + "/")
                or request.url == CITEPROC_URL
            ):
                requests.append(request)

        def record_collection_asset_response(response: Response) -> None:
            if (
                response.url.startswith(ASSET_ORIGIN + "/")
                or response.url == CITEPROC_URL
            ):
                responses.append(response)

        page.on("request", record_collection_asset_request)
        page.on("response", record_collection_asset_response)
        collection = page.get_by_role("treeitem", name=scope, exact=True)
        collection.click()
        first = page.locator(f'[role="row"][data-key="{keys[0]}"]')
        expect(
            first.get_by_text("Coral reefs" if group else "First Source", exact=True)
        ).to_be_visible()
        collection.hover()
        collection.get_by_title("More", exact=True).click()
        expect(page.get_by_role("menuitem", name=re.compile(r"\S"))).to_have_text(
            [
                "Rename",
                "New Subcollection",
                "Move Collection",
                "Delete",
                "Create Bibliography",
            ]
        )
        if group:
            expect(
                page.get_by_role("menuitem", name="Rename", exact=True)
            ).to_be_disabled()
        top_url = (
            f"{api_origin}{items.removesuffix('/items')}/collections/CITESC22/items/top"
        )
        with page.expect_response(
            lambda response: (
                response.request.method == "GET"
                and response.url.partition("?")[0] == top_url
                and parse_qs(urlsplit(response.url).query).get("format") == ["keys"]
            )
        ) as selected:
            page.get_by_role("menuitem", name="Create Bibliography", exact=True).click()
        assert selected.value.status == 200
        check_read(selected.value.request, api_origin)
        assert sorted(selected.value.text().split()) == sorted(keys[:2])
        receipt["collectionBibliography"] = verify_bibliography(page, mla, titles)
        page.keyboard.press("Escape")
        expect(page.get_by_role("dialog", name="Bibliography")).to_be_hidden()
        page.remove_listener("request", record_collection_asset_request)
        page.remove_listener("response", record_collection_asset_response)

        root.click()
        second = page.locator(f'[role="row"][data-key="{keys[1]}"]')
        excluded = page.locator(f'[role="row"][data-key="{keys[2]}"]')
        expect(excluded).to_be_visible()
        first.click()
        second.click(modifiers=["Control"])
        for row in [first, second]:
            expect(row).to_have_attribute("aria-selected", "true")
        expect(excluded).not_to_have_attribute("aria-selected", "true")

        page.on("request", lambda request: requests.append(request))
        page.on("response", lambda response: responses.append(response))
        page.get_by_role("button", name="Create Citations", exact=True).click()
        receipt["mlaCitation"] = verify_citation(page, "Copy Citation", citation, [])
        page.keyboard.press("Escape")
        expect(page.get_by_role("dialog", name="Copy Citation")).to_be_hidden()
        page.get_by_role("button", name="Create Bibliography", exact=True).click()
        receipt["mlaBibliography"] = verify_bibliography(page, mla, titles)

        bibliography = page.get_by_role("dialog", name="Bibliography")
        bibliography.get_by_role("combobox", name="Citation Style").click()
        page.get_by_role(
            "option", name="Turabian 9th edition (notes and bibliography)", exact=True
        ).click()
        receipt["turabianBibliography"] = verify_bibliography(page, turabian, titles)
        bibliography.get_by_role("button", name="Citations", exact=True).click()
        receipt["turabianCitation"] = verify_citation(page, "Copy Note", note, titles)

        assets = set()
        for request in requests:
            url = urlsplit(request.url)
            origin = f"{url.scheme}://{url.netloc}"
            assert request.method == "GET", (request.method, origin, url.path)
            if origin == ASSET_ORIGIN or origin + url.path == CITEPROC_URL:
                assert (
                    url.path.startswith(CSL_PATH)
                    or url.path == CITEPROC_PATH
                    or url.path.startswith(STATIC_PATH + "locales/")
                ), url.path
                assert CREDENTIAL_HEADERS.isdisjoint(request.all_headers()), url.path
                assert not url.query, url.path
                assets.add(origin + url.path)
            elif origin == UI_ORIGIN and url.path.startswith(STATIC_PATH + "icons/"):
                assert url.path.endswith(".svg"), url.path
            else:
                check_read(request, api_origin)
                assert url.path.startswith(items + "/") or url.path == items, url.path
                assert parse_qs(url.query).get("format", ["json"]) == ["json"], url.path

        assert {
            ASSET_ORIGIN + CSL_PATH + MLA,
            ASSET_ORIGIN + CSL_PATH + TURABIAN,
            ASSET_ORIGIN + CSL_PATH + PARENT,
            CITEPROC_URL,
            ASSET_ORIGIN + STATIC_PATH + "locales/locales-en-US.xml",
        } <= assets, assets
        for response in responses:
            url = urlsplit(response.url)
            asset = f"{url.scheme}://{url.netloc}{url.path}"
            if response.url.startswith(ASSET_ORIGIN + "/") or asset == CITEPROC_URL:
                assert response.status == 200, (response.url, response.status)
                receipt["assets"].append(asset)
                if asset == CITEPROC_URL:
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
    group = sys.argv[2:] == ["--group"]
    result = {"apiOrigin": sys.argv[1], "assets": [], "external": [], "pageErrors": []}
    try:
        check_clipboard(sys.argv[1], result, group)
    finally:
        Path(
            "/tmp/web-library-group-citations.json"
            if group
            else "/tmp/web-library-citation-clipboard.json"
        ).write_text(json.dumps(result, indent=2) + "\n")
