import argparse
import json
import re
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from origin_links import UI_ORIGIN, launch_browser
from playwright.sync_api import expect, sync_playwright


def books(fmt: str, body: bytes) -> list[tuple[str, str, str]]:
    text = body.decode("utf-8-sig")
    result = []
    if fmt == "csljson":
        rows = json.loads(text)
        assert isinstance(rows, list)
        for row in rows:
            assert row["type"] == "book"
            (author,) = row["author"]
            ((year,),) = row["issued"]["date-parts"]
            result.append(
                (row["title"], f"{author['family']}, {author['given']}", str(year))
            )
    elif fmt == "ris":
        fields = {}
        for line in text.splitlines():
            if not line.strip():
                continue
            tag, value = line.split("  -", 1)
            if tag == "ER":
                assert fields["TY"] == "BOOK"
                result.append(
                    (fields.get("TI") or fields["T1"], fields["AU"], fields["PY"])
                )
                fields = {}
            else:
                fields[tag] = value.strip()
        assert not fields
    else:
        for record in re.split(r"(?m)^@", text.strip())[1:]:
            assert record.startswith("book{"), record
            fields = dict(
                re.findall(r"(?im)^\s*(title|author|year)\s*=\s*\{(.*)\},?\s*$", record)
            )
            result.append(
                (
                    fields["title"].translate(str.maketrans("", "", "{}")),
                    fields["author"],
                    fields["year"],
                )
            )
    return sorted(result)


def main(api_origin: str, csl_only: bool) -> None:
    expected = [
        ("First source", "Reed, Alex", "1994"),
        ("Second source", "Shaw, Alex", "2007"),
    ]
    endpoint = api_origin + "/xotero/web/api/users/101/items"
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        page = browser.new_page(service_workers="block")
        page.goto(UI_ORIGIN + "/")
        page.get_by_role("button", name="Sign in").click()
        first = page.locator('[role="row"][data-key="PARENT22"]')
        second = page.locator('[role="row"][data-key="PARENT33"]')
        first.get_by_text("First source", exact=True).click()
        second.get_by_text("Second source", exact=True).click(modifiers=["Control"])
        expect(first).to_have_attribute("aria-selected", "true")
        expect(second).to_have_attribute("aria-selected", "true")
        page.evaluate(
            """endpoint => {
                const fetch = window.fetch.bind(window);
                window.exportBodies = new Map();
                window.fetch = async (...args) => {
                    const response = await fetch(...args);
                    if (response.url.split("?")[0] === endpoint) {
                        window.exportBodies.set(response.url, response.clone().arrayBuffer());
                    }
                    return response;
                };
            }""",
            endpoint,
        )
        for label, fmt, ext, mime in [
            ("RIS", "ris", "ris", "application/x-research-info-systems"),
            ("CSL-JSON", "csljson", "json", "application/json"),
            ("BibTeX", "bibtex", "bib", "application/x-bibtex"),
        ]:
            if csl_only and fmt != "csljson":
                continue
            page.get_by_role("button", name="Export", exact=True).click()
            with (
                page.expect_download() as saved,
                page.expect_response(
                    lambda r: (
                        r.request.method == "GET"
                        and r.url.partition("?")[0] == endpoint
                        and "format" in parse_qs(urlsplit(r.url).query)
                    )
                ) as fetched,
            ):
                page.get_by_role("menuitem", name=label, exact=True).click()
            response = fetched.value
            assert response.status == 200, (fmt, response.status)
            params = parse_qs(urlsplit(response.url).query)
            assert params["format"] == [fmt], params
            assert params["itemKey"] == ["PARENT22,PARENT33"], params
            assert params["includeTrashed"] == ["1"], params
            headers = response.all_headers()
            assert headers["content-type"] == mime
            assert (
                headers["content-disposition"]
                == f'attachment; filename="library.{ext}"'
            )
            download = saved.value
            assert download.suggested_filename == f"export-data.{ext}"
            path = Path(data, download.suggested_filename)
            download.save_as(path)
            body = path.read_bytes()
            wire = page.evaluate(
                "async url => Array.from(new Uint8Array(await window.exportBodies.get(url)))",
                response.url,
            )
            assert body and body == bytes(wire), fmt
            actual = books(fmt, body)
            assert actual == expected, (fmt, actual)
            if fmt == "csljson":
                ids = sorted(row["id"] for row in json.loads(body))
                assert ids == [
                    f"{api_origin}/users/101/items/{key}"
                    for key in ("PARENT22", "PARENT33")
                ], ids
            print(download.suggested_filename, len(body), actual)
        browser.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("api_origin")
    parser.add_argument("--csl-only", action="store_true")
    args = parser.parse_args()
    main(args.api_origin, args.csl_only)
