import re
import tempfile

from citation_clipboard import ASSET_ORIGIN, PARENT
from credentials import CREDENTIAL_HEADERS, sign_in
from origin_links import UI_ORIGIN, launch_browser
from playwright.sync_api import Page, expect, sync_playwright

TITLE = "Chicago fixture style"
CATALOG = ASSET_ORIGIN + "/csl/catalog.json"


def open_installer(page: Page) -> None:
    page.get_by_role("treeitem", name="Citation fixtures", exact=True).click()
    page.locator('[role="row"][data-key="CITEAAA2"]').click()
    page.get_by_role("button", name="Create Bibliography", exact=True).click()
    dialog = page.get_by_role("dialog", name="Bibliography")
    dialog.get_by_role("combobox", name="Citation Style").click()
    page.get_by_role("option", name=re.compile("other styles available")).click()


with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
    browser = launch_browser(playwright, data)
    page = browser.new_page(service_workers="block")
    page.goto(UI_ORIGIN)
    sign_in(page)
    installer = page.get_by_role("dialog", name="Citation Style Installer")
    search = installer.get_by_role("textbox", name="Search Citation Styles")
    for action in ("Add", "Remove"):
        with page.expect_response(lambda r: r.url == CATALOG) as catalog:
            open_installer(page)
        assert catalog.value.status == 200
        assert catalog.value.json() == [{"name": PARENT, "title": TITLE}]
        assert CREDENTIAL_HEADERS.isdisjoint(catalog.value.request.all_headers())
        search.fill("unlisted fixture")
        expect(installer.get_by_text(TITLE, exact=True)).to_have_count(0)
        search.fill(TITLE)
        row = installer.get_by_role("listitem").filter(has_text=TITLE)
        row.get_by_role("button", name=action, exact=True).click()
        expect(
            row.get_by_role("button", name="Remove" if action == "Add" else "Add")
        ).to_be_visible()
        page.reload()
    browser.close()
