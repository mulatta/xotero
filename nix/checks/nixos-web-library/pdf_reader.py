import hashlib
import json
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from origin_links import UI_ORIGIN, launch_browser
from playwright.sync_api import FrameLocator, Response, expect, sync_playwright

PDF_KEY = "WEBPDF22"
ANNOTATION_KEY = "WEBANN22"
TITLE = "Reader fixture"
FILENAME = "reader-fixture.pdf"
STORAGE_URL = f"http://127.0.0.1:9000/zotero/{FILENAME}"
FIRST_PAGE = "First reader page"
SECOND_PAGE = "Second reader page"
ANNOTATION = "Stored reader annotation"


def pdf_fixture() -> bytes:
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [4 0 R 6 0 R] /Count 2 >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    for title, color in [(FIRST_PAGE, "1 0 0"), (SECOND_PAGE, "0 0 1")]:
        stream_number = len(objects) + 2
        objects.append(
            (
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 420] "
                f"/Resources << /Font << /F1 3 0 R >> >> /Contents {stream_number} 0 R >>"
            ).encode("ascii")
        )
        stream = (
            f"{color} rg 120 185 60 50 re f\n"
            f"0 g BT /F1 18 Tf 30 365 Td ({title}) Tj ET\n"
        ).encode("ascii")
        objects.append(
            f"<< /Length {len(stream)} >>\nstream\n".encode("ascii")
            + stream
            + b"endstream"
        )
    pdf = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, contents in enumerate(objects, 1):
        offsets.append(len(pdf))
        pdf.extend(f"{number} 0 obj\n".encode("ascii") + contents + b"\nendobj\n")
    xref = len(pdf)
    pdf.extend(f"xref\n0 {len(offsets) + 1}\n0000000000 65535 f \n".encode("ascii"))
    for offset in offsets:
        pdf.extend(f"{offset:010d} 00000 n \n".encode("ascii"))
    pdf.extend(
        f"trailer\n<< /Size {len(offsets) + 1} /Root 1 0 R >>\n"
        f"startxref\n{xref}\n%%EOF\n".encode("ascii")
    )
    return bytes(pdf)


def seed_reader(pdf: bytes, digest: str) -> None:
    subprocess.run(
        [
            "aws",
            "s3",
            "cp",
            "-",
            f"s3://zotero/{FILENAME}",
            "--content-type",
            "application/pdf",
        ],
        input=pdf,
        check=True,
    )
    subprocess.run(
        ["sudo", "-u", "xotero", "psql", "-v", "ON_ERROR_STOP=1", "-d", "xotero"],
        input=f"""
            begin;
            insert into object (library_id, kind, key, version, data)
            select library_id, 'item', '{PDF_KEY}', 0, jsonb_build_object(
                'key', '{PDF_KEY}', 'version', 0, 'itemType', 'attachment',
                'linkMode', 'imported_file', 'title', '{TITLE}',
                'filename', '{FILENAME}', 'contentType', 'application/pdf',
                'md5', '{digest}', 'tags', jsonb_build_array())
            from personal_libraries where user_id = 101;
            insert into object (library_id, kind, key, version, data)
            select library_id, 'item', '{ANNOTATION_KEY}', 0, jsonb_build_object(
                'key', '{ANNOTATION_KEY}', 'version', 0, 'itemType', 'annotation',
                'parentItem', '{PDF_KEY}', 'annotationType', 'highlight',
                'annotationIsExternal', false, 'annotationText', '{FIRST_PAGE}',
                'annotationComment', '{ANNOTATION}', 'annotationColor', '#ffd400',
                'annotationPageLabel', '1', 'annotationSortIndex', '00000|000000|00000',
                'annotationPosition', '{{"pageIndex":0,"rects":[[30,362,160,383]]}}',
                'dateModified', '2000-01-01T00:00:00Z', 'tags', jsonb_build_array())
            from personal_libraries where user_id = 101;
            insert into file (library_id, item_key, md5, blob_md5, filename,
                              filesize, mtime, version, blob_key)
            select library_id, '{PDF_KEY}', '{digest}', '{digest}', '{FILENAME}',
                   {len(pdf)}, 1, 0, '{FILENAME}'
            from personal_libraries where user_id = 101;
            commit;
        """,
        text=True,
        check=True,
    )


def assert_page(
    viewer: FrameLocator,
    number: int,
    title: str,
    color: list[int],
    *,
    rotated: bool = False,
) -> None:
    page = viewer.locator(f'.page[data-page-number="{number}"]')
    expect(page.locator(".textLayer")).to_contain_text(title)
    canvas = page.locator(".canvasWrapper canvas")
    expect(canvas).to_be_visible()
    width, height, pixel = canvas.evaluate(
        """canvas => [
            canvas.width, canvas.height,
            Array.from(canvas.getContext("2d").getImageData(
                Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1
            ).data),
        ]"""
    )
    ratio = 420 / 300 if rotated else 300 / 420
    assert abs(width / height - ratio) < 0.02, (number, width, height)
    assert pixel == color + [255], (number, pixel)


def matches(response: Response, url: str, method: str = "GET") -> bool:
    return response.url.split("?", 1)[0] == url and response.request.method == method


def check_reader(api_origin: str, pdf: bytes, digest: str) -> dict[str, object]:
    items = f"{api_origin}/xotero/web/api/users/101/items"
    attachment = f"{items}/{PDF_KEY}"
    file_url = attachment + "/file"
    view_url = file_url + "/view/url"
    credentials = "same-origin" if api_origin == UI_ORIGIN else "include"
    expect.set_options(timeout=15000)
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        context = browser.new_context(
            service_workers="block", color_scheme="light", locale="en-US"
        )
        library = context.new_page()
        library.goto(UI_ORIGIN)
        assert (
            library.evaluate(
                "async url => (await fetch(url, {credentials: 'include'})).status",
                view_url,
            )
            == 401
        )
        with library.expect_response(
            lambda r: matches(r, items) or matches(r, items + "/top")
        ) as listing:
            library.get_by_role("button", name="Sign in").click()
        assert listing.value.ok, listing.value.status
        [listed_pdf] = [item for item in listing.value.json() if item["key"] == PDF_KEY]
        assert listed_pdf["links"]["enclosure"] == {
            "href": file_url,
            "title": FILENAME,
            "length": len(pdf),
            "type": "application/pdf",
        }
        title = library.locator(f'[role="row"][data-key="{PDF_KEY}"]').get_by_text(
            TITLE, exact=True
        )
        expect(title).to_be_visible()
        with (
            context.expect_event(
                "response",
                predicate=lambda r: (
                    matches(r, view_url) and r.request.frame.page != library
                ),
            ) as issued,
            context.expect_event(
                "response", predicate=lambda r: matches(r, STORAGE_URL)
            ) as download,
            library.expect_popup() as opened,
        ):
            title.dblclick()
        popup = opened.value
        assert f"/items/{PDF_KEY}/" in urlsplit(popup.url).path, urlsplit(
            popup.url
        ).path
        response = download.value
        assert issued.value.status == 200, issued.value.status
        assert issued.value.request.frame == popup.main_frame
        assert issued.value.text() == response.url
        assert response.request.frame == popup.main_frame
        assert response.status == 200, response.status
        assert "X-Amz-Signature" in parse_qs(urlsplit(response.url).query)
        assert response.header_value("content-type") == "application/pdf"
        assert response.body() == pdf

        with popup.expect_response(lambda r: matches(r, STORAGE_URL)) as partial:
            range_read = popup.evaluate(
                """async ({viewURL, credentials}) => {
                    const issued = await fetch(viewURL, {credentials, redirect: "error"});
                    if (!issued.ok) throw new Error("PDF signing returned " + issued.status);
                    const response = await fetch(await issued.text(), {
                        credentials: "omit", cache: "no-store", redirect: "error",
                        headers: {Range: "bytes=0-7"},
                    });
                    return [response.status, response.headers.get("Content-Range"), await response.text()];
                }""",
                {"viewURL": view_url, "credentials": credentials},
            )
        assert range_read == [206, f"bytes 0-7/{len(pdf)}", "%PDF-1.4"], range_read
        for stored in (response, partial.value):
            assert {
                "authorization",
                "cookie",
                "zotero-api-key",
                "x-xotero-csrf",
            }.isdisjoint(stored.request.all_headers())

        reader = popup.frame_locator(".reader-wrapper iframe")
        viewer = reader.frame_locator("#primary-view iframe")
        annotation = reader.locator(f'[data-sidebar-annotation-id="{ANNOTATION_KEY}"]')
        expect(annotation.get_by_text(ANNOTATION, exact=True)).to_be_visible()
        expect(annotation.get_by_text(FIRST_PAGE, exact=True)).to_be_visible()
        assert_page(viewer, 1, FIRST_PAGE, [255, 0, 0])

        reader.get_by_role("tab", name="Show Thumbnails").click()
        thumbnails = reader.locator("#thumbnailsView")
        expect(thumbnails.get_by_role("option")).to_have_count(2)
        expect(thumbnails.locator('[data-page-index="0"]')).to_have_attribute(
            "aria-selected", "true"
        )
        reader.get_by_title("Page Options", exact=True).click()
        rotate = reader.get_by_role("button", name="Rotate Right", exact=True)
        expect(rotate).to_be_enabled()
        fallback = []
        popup.on(
            "console",
            lambda message: (
                fallback.append(message.text)
                if "Falling back to uploading the entire file" in message.text
                else None
            ),
        )
        with (
            popup.expect_response(
                lambda r: matches(r, UI_ORIGIN + "/static/web-library/xdelta3.wasm")
            ) as wasm,
            popup.expect_response(lambda r: matches(r, file_url, "POST")) as authorize,
        ):
            rotate.click()
        assert wasm.value.ok
        assert not fallback, fallback
        assert authorize.value.request.header_value("if-match") == digest
        form = parse_qs(authorize.value.request.post_data or "")
        assert form["filename"] == [FILENAME], form
        assert form["md5"] != [digest], form
        rotation_status = authorize.value.status
        assert rotation_status == 405, rotation_status
        assert_page(viewer, 1, FIRST_PAGE, [255, 0, 0], rotated=True)
        error = popup.locator(".messages .message.error").get_by_text(
            "Received error from Zotero server.", exact=False
        )
        expect(error).to_be_visible()

        with popup.expect_response(lambda r: matches(r, STORAGE_URL)) as reopened:
            popup.reload()
        assert reopened.value.status == 200, reopened.value.status
        assert reopened.value.body() == pdf
        assert_page(viewer, 1, FIRST_PAGE, [255, 0, 0])
        expect(annotation.get_by_text(ANNOTATION, exact=True)).to_be_visible()
        reader.get_by_role("tab", name="Show Thumbnails").click()
        thumbnails.locator('[data-page-index="1"]').click()
        assert_page(viewer, 2, SECOND_PAGE, [0, 0, 255])
        browser.close()
    return {
        "apiOrigin": api_origin,
        "pdfStatus": response.status,
        "rangeStatus": range_read[0],
        "contentRange": range_read[1],
        "pages": [FIRST_PAGE, SECOND_PAGE],
        "annotation": ANNOTATION,
        "rotationDegrees": 90,
        "rotationAuthorizationStatus": rotation_status,
        "originalBytesAfterReload": True,
    }


if __name__ == "__main__":
    payload = pdf_fixture()
    md5 = hashlib.md5(payload, usedforsecurity=False).hexdigest()
    seed_reader(payload, md5)
    receipt = json.dumps(check_reader(sys.argv[1], payload, md5))
    Path("/tmp/web-library-pdf-reader.json").write_text(receipt + "\n")
    print(receipt, flush=True)
