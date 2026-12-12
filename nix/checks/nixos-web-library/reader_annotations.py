import json
import sys
import tempfile

from origin_links import UI_ORIGIN, launch_browser, web_get
from pdf_reader import (
    PDF_KEY,
    SECOND_PAGE,
    SERVER_ERROR,
    TITLE,
    assert_page,
    matches,
    posted_annotation,
    saves_comment,
    watch_item_deletions,
)
from playwright.sync_api import Page, Response, expect, sync_playwright


def check_annotations(popup: Page, api_origin: str) -> None:
    items = f"{api_origin}/xotero/web/api/users/101/items"
    deletions: list[list[str]] = []
    watch_item_deletions(popup, items, deletions)
    reader = popup.frame_locator(".reader-wrapper iframe")
    viewer = reader.frame_locator("#primary-view iframe")
    reader.get_by_role("tab", name="Show Thumbnails").click()
    reader.locator('#thumbnailsView [data-page-index="1"]').click()
    assert_page(viewer, 2, SECOND_PAGE, [0, 0, 255])
    reader.get_by_role("tab", name="Show Annotations").click()
    page = viewer.locator('.page[data-page-number="2"]')
    canvas = page.locator(".canvasWrapper canvas")
    canvas.scroll_into_view_if_needed()
    box = canvas.bounding_box()
    assert box is not None

    def point(x: int, y: int) -> tuple[float, float]:
        return box["x"] + x * box["width"] / 300, box["y"] + y * box["height"] / 420

    def saved(response: Response, kind: str) -> dict:
        assert response.status == 200, response.status
        sent = posted_annotation(response)
        assert sent["annotationType"] == kind and sent["parentItem"] == PDF_KEY
        batch = response.json()
        assert not batch["failed"] and set(batch["successful"]) == {"0"}
        item = batch["successful"]["0"]
        assert item["key"] == sent["key"] and item["version"] > 0
        assert item["data"]["annotationType"] == kind
        position = json.loads(sent["annotationPosition"])
        assert position["pageIndex"] == 1 and sent["annotationPageLabel"] == "2"
        assert json.loads(item["data"]["annotationPosition"]) == position
        return item

    checks = []
    for tool, word, x in (("highlight", "Second", 57), ("underline", "reader", 118)):
        reader.locator(f"button.toolbar-button.{tool}").click()
        with popup.expect_response(lambda r: matches(r, items, "POST")) as created:
            popup.mouse.dblclick(*point(x, 50))
        marked = saved(created.value, tool)
        assert marked["data"]["annotationText"] == word
        [[left, bottom, right, top]] = json.loads(marked["data"]["annotationPosition"])[
            "rects"
        ]
        assert left < x < right and bottom < 370 < top
        checks.append(marked)

    reader.locator("button.toolbar-button.ink").click()
    with popup.expect_response(lambda r: matches(r, items, "POST")) as created:
        popup.mouse.move(*point(40, 105))
        popup.mouse.down()
        popup.mouse.move(*point(63, 139), steps=6)
        popup.mouse.move(*point(98, 92), steps=9)
        popup.mouse.up()
    sketch = saved(created.value, "ink")
    ink = json.loads(sketch["data"]["annotationPosition"])
    assert ink["width"] > 0
    [path] = ink["paths"]
    assert len(path) >= 6 and len(path) % 2 == 0
    assert abs(path[0] - 40) < 3 and abs(path[1] - 315) < 3
    assert abs(path[-2] - 98) < 3 and abs(path[-1] - 328) < 3
    xs, ys = path[::2], path[1::2]
    assert min(xs) > 37 and max(xs) < 101 and min(ys) > 278 and max(ys) < 331
    assert any(
        abs(x - 63) < 5 and abs(y - 281) < 5 for x, y in zip(xs, ys, strict=True)
    ), path

    reader.locator("button.toolbar-button.text").click()
    with popup.expect_response(lambda r: matches(r, items, "POST")) as created:
        popup.mouse.click(*point(75, 298))
    text = saved(created.value, "text")
    entry = page.locator(f'textarea.textAnnotation[data-id="{text["key"]}"]')
    comment = "Page margin"
    with popup.expect_response(
        lambda r: saves_comment(r, items, text["key"], comment)
    ) as edited:
        entry.fill(comment)
    assert edited.value.status == 200
    result = edited.value.json()
    assert not result["failed"] and set(result["successful"]) == {"0"}
    written = result["successful"]["0"]
    assert written["key"] == text["key"] and written["version"] > text["version"]
    changes = edited.value.request.post_data_json
    assert isinstance(changes, list)
    [change] = changes
    text_position = json.loads(written["data"]["annotationPosition"])
    assert text_position == json.loads(change["annotationPosition"])
    assert text_position["pageIndex"] == 1 and text_position["fontSize"] > 0
    [[left, bottom, right, top]] = text_position["rects"]
    assert left < 75 < right and bottom < 122 < top
    assert written["data"]["annotationType"] == "text"
    assert written["data"]["annotationComment"] == comment

    popup.reload()
    assert_page(viewer, 2, SECOND_PAGE, [0, 0, 255])
    reader.get_by_role("tab", name="Show Annotations").click()
    children = web_get(popup, f"{items}/{PDF_KEY}/children", "include")
    stored = {item["key"]: item for item in children}
    checks.extend((sketch, written))
    assert len({item["key"] for item in checks}) == 4
    for item in checks:
        key = item["key"]
        row = reader.locator(f'[data-sidebar-annotation-id="{key}"]')
        expect(row).to_be_visible()
        current = stored[key]["data"]
        assert current["parentItem"] == PDF_KEY
        assert current["annotationType"] == item["data"]["annotationType"]
        assert json.loads(current["annotationPosition"]) == json.loads(
            item["data"]["annotationPosition"]
        )
        if current["annotationType"] in ("highlight", "underline"):
            assert current["annotationText"] == item["data"]["annotationText"]
            expect(
                row.get_by_text(current["annotationText"], exact=True)
            ).to_be_visible()
    assert stored[written["key"]]["data"]["annotationComment"] == comment
    expect(entry).to_have_value(comment)
    stroke = page.locator(".annotationOverlay svg path[stroke]")
    expect(stroke).to_be_visible()
    painted = stroke.bounding_box()
    surface = canvas.bounding_box()
    assert painted is not None and surface is not None
    assert abs((painted["x"] - surface["x"]) * 300 / surface["width"] - 40) < 3
    assert abs((painted["y"] - surface["y"]) * 420 / surface["height"] - 92) < 3
    assert abs(painted["width"] * 300 / surface["width"] - 58) < 4
    assert abs(painted["height"] * 420 / surface["height"] - (max(ys) - min(ys))) < 4
    assert not deletions, deletions
    expect(popup.get_by_text(SERVER_ERROR)).to_have_count(0)


def check_reader_tools(api_origin: str) -> None:
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        library = browser.new_page(
            service_workers="block", color_scheme="light", locale="en-US"
        )
        library.goto(UI_ORIGIN)
        library.get_by_role("button", name="Sign in").click()
        with library.expect_popup() as opened:
            library.locator(f'[role="row"][data-key="{PDF_KEY}"]').get_by_text(
                TITLE, exact=True
            ).dblclick()
        check_annotations(opened.value, api_origin)
        browser.close()


if __name__ == "__main__":
    check_reader_tools(sys.argv[1])
