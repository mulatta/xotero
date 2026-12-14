import json
import re
import sys
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from credentials import api_url, sign_in
from guest_sql import sql
from origin_links import UI_ORIGIN, launch_browser, web_get
from playwright.sync_api import Page, Response, expect, sync_playwright

COLLECTION = "LNKCQQ22"
BOOK = "LNKBQQK2"
TITLE = "Book behind a library link"
TAG = "100%, R&D / A+B"
OTHER_USER = 202
OWNER_NOTICE = "Sign in with the account that owns this library."
PERSONAL_ROOT = UI_ORIGIN + "/reader"
VIEW = r"(?:/library|/collection|/item-list|/item-details)?$"
REPORT = Path("/tmp/web-library-library-links.json")


def seed() -> None:
    book = {
        "key": BOOK,
        "version": 0,
        "itemType": "book",
        "title": TITLE,
        "creators": [],
        "collections": [COLLECTION],
        "tags": [{"tag": TAG}],
    }
    collection = {
        "key": COLLECTION,
        "version": 0,
        "name": "Linked collection",
        "parentCollection": False,
    }
    sql(f"""
        insert into object (library_id, kind, key, version, data)
        select library_id, fixture.kind, fixture.key, 0, fixture.data::jsonb
        from personal_libraries cross join (values
            ('collection', '{COLLECTION}', '{json.dumps(collection)}'),
            ('item', '{BOOK}', '{json.dumps(book)}')
        ) fixture(kind, key, data)
        where user_id = 101
    """)


def rows(page: Page):
    return page.locator('#zotero-web-library [role="row"][data-key]:visible')


def return_after_sign_in(page: Page, report: dict[str, object]) -> None:
    page.goto(f"{UI_ORIGIN}/library/users/101/collections/{COLLECTION}/items/{BOOK}")
    sign_in(page)
    expect(page).to_have_url(
        re.compile(
            re.escape(f"{PERSONAL_ROOT}/collections/{COLLECTION}/items/{BOOK}") + VIEW
        )
    )
    expect(rows(page)).to_have_count(1)
    book = rows(page).and_(page.locator(f'[data-key="{BOOK}"]'))
    expect(book.get_by_text(TITLE, exact=True)).to_be_visible()
    expect(book).to_have_attribute("aria-selected", "true")
    report["returnUrl"] = page.url


def follow_tag_link(page: Page, api_origin: str, report: dict[str, object]) -> None:
    [tag] = web_get(
        page,
        api_url(api_origin, f"/users/101/collections/{COLLECTION}/items/tags"),
        "omit",
    )
    assert tag["tag"] == TAG, tag
    alternate = tag["links"]["alternate"]
    href = urlsplit(alternate["href"])
    assert alternate["type"] == "text/html", alternate
    assert f"{href.scheme}://{href.netloc}{href.path}" == (
        UI_ORIGIN + "/library/users/101/tags"
    ), alternate
    assert parse_qs(href.query) == {"tag": [TAG]}, alternate
    top = api_url(api_origin, "/users/101/items/top")

    def filtered(response: Response) -> bool:
        url, _, query = response.url.partition("?")
        return (
            response.request.method == "GET"
            and url == top
            and parse_qs(query).get("tag") == [TAG]
        )

    with page.expect_response(filtered) as listing:
        page.goto(alternate["href"])
    assert listing.value.status == 200, listing.value.status
    assert [item["key"] for item in listing.value.json()] == [BOOK]
    expect(page).to_have_url(
        re.compile(re.escape(PERSONAL_ROOT + "/tags/") + "[^/]+" + VIEW)
    )
    selector = page.locator("#zotero-web-library")
    expect(
        selector.get_by_role("button", name=TAG, exact=True, pressed=True)
    ).to_be_visible()
    expect(rows(page)).to_have_count(1)
    expect(rows(page)).to_have_attribute("data-key", BOOK)
    expect(rows(page).get_by_text(TITLE, exact=True)).to_be_visible()
    report["tagLink"] = alternate["href"]
    report["tagUrl"] = page.url


def other_library_notice(page: Page, report: dict[str, object]) -> None:
    link = (
        f"{UI_ORIGIN}/library/users/{OTHER_USER}/collections/{COLLECTION}/items/{BOOK}"
    )
    page.goto(link)
    expect(page.get_by_text(OWNER_NOTICE, exact=True)).to_be_visible()
    expect(page).to_have_url(link)
    expect(page.get_by_role("button", name="Sign out")).to_be_visible()
    expect(page.get_by_role("row")).to_have_count(0)
    expect(page.get_by_text(TITLE, exact=True)).to_have_count(0)
    report["noticeUrl"] = page.url


def check_library_links(api_origin: str) -> None:
    seed()
    report: dict[str, object] = {}
    try:
        with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
            browser = launch_browser(playwright, data)
            page = browser.new_context(service_workers="block").new_page()
            return_after_sign_in(page, report)
            follow_tag_link(page, api_origin, report)
            other_library_notice(page, report)
            browser.close()
    finally:
        REPORT.write_text(json.dumps(report, indent=2) + "\n")


if __name__ == "__main__":
    check_library_links(sys.argv[1])
