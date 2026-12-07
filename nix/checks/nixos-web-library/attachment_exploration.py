import json
import sys
import tempfile
from pathlib import Path
from time import monotonic

from origin_links import NetworkResponse, launch_browser, response_record
from playwright.sync_api import Response, expect, sync_playwright


def main(profile: int, api_origin: str) -> None:
    ui_origin = "https://library.example.test"
    items_path = "/xotero/web/api/users/101/items"
    network: list[NetworkResponse] = []
    page_errors: list[str] = []

    def record(response: Response) -> None:
        entry = response_record(response)
        if entry is not None:
            network.append(entry)

    actions: list[str] = []
    child_receipt: dict[str, object] = {
        "profile": profile,
        "apiOrigin": api_origin,
        "actions": actions,
        "network": network,
        "pageErrors": page_errors,
    }
    try:
        with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
            browser = launch_browser(playwright, data)
            context = browser.new_context(service_workers="block")
            context.on("response", record)
            page = context.new_page()
            page.on("pageerror", lambda error: page_errors.append(str(error)))
            page.goto(ui_origin + "/")
            page.get_by_role("button", name="Sign in").click()
            parent = page.locator('[role="row"][data-key="PARENT22"]')
            parent.get_by_text("First source", exact=True).click()
            actions.append("Select First source")
            expect(parent).to_have_attribute("aria-selected", "true")
            tab = page.get_by_role("tab", name="Attachments", exact=True)
            expect(tab).to_be_visible()
            path = items_path + "/PARENT22/children"
            with page.expect_response(
                lambda r: (
                    r.request.method == "GET"
                    and r.url.split("?", 1)[0] == api_origin + path
                )
            ) as fetched:
                started = monotonic()
                tab.click()
                actions.append("Open Attachments")
            result = fetched.value
            child_receipt["openToResponseMs"] = (monotonic() - started) * 1000
            child_receipt["status"] = result.status
            assert result.status == 200, (result.status, path)
            attachments = page.get_by_role("list", name="Attachments")
            child = attachments.get_by_role("listitem")
            expect(child).to_have_count(1)
            expect(child).to_have_attribute("data-key", "ATTACH22")
            expect(
                child.get_by_text("First source appendix", exact=True)
            ).to_be_visible()
            child_receipt["openToVisibleMs"] = (monotonic() - started) * 1000
            child_receipt["renderedTitle"] = child.inner_text()
            children = [
                (item["key"], item["data"]["parentItem"]) for item in result.json()
            ]
            child_receipt["children"] = children
            assert children == [("ATTACH22", "PARENT22")], children
            assert not page_errors, page_errors
            browser.close()
    finally:
        receipt_json = json.dumps(child_receipt)
        Path(f"/tmp/web-library-children-{profile}.json").write_text(
            receipt_json + "\n"
        )
        print(receipt_json, flush=True)


if __name__ == "__main__":
    main(int(sys.argv[1]), sys.argv[2])
