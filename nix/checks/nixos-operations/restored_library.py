import sys

from playwright.sync_api import expect, sync_playwright


def check_restored_library(origin):
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            executable_path="/run/current-system/sw/bin/chromium",
            args=[
                "--proxy-server=http://127.0.0.1:9",
                "--proxy-bypass-list=localhost",
            ],
        )
        context = browser.new_context(service_workers="block")
        page = context.new_page()
        page.goto(origin)
        page.get_by_role("button", name="Sign in").click()
        grid = page.locator('.items-table[role="grid"]')
        for attempt in range(2):
            if attempt:
                page.reload()
            expect(page.get_by_role("button", name="Sign out")).to_be_visible()
            expect(grid.get_by_text("Preserved book", exact=True)).to_be_visible()
            for key in ("ATTACH22", "OPSZIP22", "OPSRPL22"):
                expect(grid.locator(f'[role="row"][data-key="{key}"]')).to_be_visible()
        browser.close()


if __name__ == "__main__":
    check_restored_library(sys.argv[1])
