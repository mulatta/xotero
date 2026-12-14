import hashlib
import json
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from credentials import (
    CREDENTIAL_HEADERS,
    LOGOUT_PATH,
    UNSIGNED_REFUSED,
    api_url,
    check_write,
    proof_headers,
    sign_in,
    stored_refresh,
    write_proof,
)
from origin_links import (
    INCLUDE_GROUPS,
    UI_ORIGIN,
    launch_browser,
    navigation_response,
    web_get,
)
from playwright.sync_api import (
    BrowserContext,
    FrameLocator,
    Page,
    Request,
    Response,
    expect,
    sync_playwright,
)

PDF_KEY = "WEBPDF22"
ANNOTATION_KEY = "WEBANN22"
TITLE = "Reader fixture"
FILENAME = "reader-fixture.pdf"
STORAGE_URL = f"http://127.0.0.1:9000/zotero/{FILENAME}"
FIRST_PAGE = "First reader page"
SECOND_PAGE = "Second reader page"
ANNOTATION = "Stored reader annotation"
READER_ROOT = UI_ORIGIN + "/static/web-library/reader/"
SERVER_ERROR = "Received error from Zotero server"
GROUP_ID = 911
GROUP_PDF_KEY = "GRPPDF22"
GROUP_FILENAME = "group-reader-fixture.pdf"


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
    psql(
        f"""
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
        """
    )


def seed_group_reader(pdf: bytes, digest: str) -> None:
    subprocess.run(
        ["aws", "s3", "cp", "-", f"s3://zotero/{GROUP_FILENAME}"],
        input=pdf,
        check=True,
    )
    psql(f"""
        begin;
        insert into library (id, kind) values ({GROUP_ID}, 'group');
        insert into groups (id, library_id, owner_user_id, name)
            values ({GROUP_ID}, {GROUP_ID}, 202, 'Reader group');
        insert into group_memberships (group_id, user_id, role)
            values ({GROUP_ID}, 202, 'owner'), ({GROUP_ID}, 101, 'member');
        insert into object (library_id, kind, key, version, data)
            values ({GROUP_ID}, 'item', '{GROUP_PDF_KEY}', 0, jsonb_build_object(
                'key', '{GROUP_PDF_KEY}', 'version', 0, 'itemType', 'attachment',
                'linkMode', 'imported_file', 'title', '{TITLE}',
                'filename', '{GROUP_FILENAME}', 'contentType', 'application/pdf',
                'md5', '{digest}', 'tags', jsonb_build_array()));
        insert into file (library_id, item_key, md5, blob_md5, filename,
                          filesize, mtime, version, blob_key)
            values ({GROUP_ID}, '{GROUP_PDF_KEY}', '{digest}', '{digest}',
                    '{GROUP_FILENAME}', {len(pdf)}, 1, 0, '{GROUP_FILENAME}');
        insert into object (library_id, kind, key, version, created_by_user_id, data)
            select {GROUP_ID}, 'item', key, version, 202,
                   jsonb_set(data, '{{parentItem}}', '"{GROUP_PDF_KEY}"')
            from object join personal_libraries using (library_id)
            where user_id = 101 and kind = 'item' and key = '{ANNOTATION_KEY}';
        commit;
    """)


def psql(script: str) -> None:
    subprocess.run(
        ["sudo", "-u", "xotero", "psql", "-v", "ON_ERROR_STOP=1", "-d", "xotero"],
        input=script,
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


def saves_comment(response: Response, items: str, key: str, comment: str) -> bool:
    if not matches(response, items, "POST"):
        return False
    changes = response.request.post_data_json
    return isinstance(changes, list) and any(
        change.get("key") == key and change.get("annotationComment") == comment
        for change in changes
    )


def watch_item_deletions(
    context: Page | BrowserContext, items: str, keys: list[list[str]]
) -> None:
    def record(request: Request) -> None:
        if request.method == "DELETE" and request.url.partition("?")[0] == items:
            query = parse_qs(urlsplit(request.url).query, keep_blank_values=True)
            keys.append(query.get("itemKey", []))

    context.on("request", record)


def posted_annotation(response: Response) -> dict:
    batch = response.request.post_data_json
    assert isinstance(batch, list)
    [annotation] = batch
    assert annotation["itemType"] == "annotation"
    return annotation


def check_reader(api_origin: str, pdf: bytes, digest: str) -> dict[str, object]:
    items = f"{api_url(api_origin)}/users/101/items"
    attachment = f"{items}/{PDF_KEY}"
    file_url = attachment + "/file"
    view_url = file_url + "/view/url"
    page_setting = f"{api_url(api_origin)}/users/101/settings/lastPageIndex_u_{PDF_KEY}"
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
            == UNSIGNED_REFUSED
        )
        with library.expect_response(
            lambda r: matches(r, items) or matches(r, items + "/top")
        ) as listing:
            sign_in(library)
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
        navigations: list[Response] = []

        def remember_navigation(response: Response) -> None:
            if response.request.is_navigation_request():
                navigations.append(response)

        context.on("response", remember_navigation)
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
            context.expect_event(
                "response", predicate=lambda r: matches(r, READER_ROOT + "reader.js")
            ) as script,
            context.expect_event(
                "response", predicate=lambda r: matches(r, READER_ROOT + "reader.css")
            ) as stylesheet,
            context.expect_event(
                "response",
                predicate=lambda r: matches(
                    r, READER_ROOT + "pdf/build/pdf.worker.mjs"
                ),
            ) as pdf_worker,
            library.expect_popup() as opened,
        ):
            title.dblclick()
        assets = {}
        for asset, media_types in (
            (script.value, {"application/javascript", "text/javascript"}),
            (stylesheet.value, {"text/css"}),
            (pdf_worker.value, {"application/javascript", "text/javascript"}),
        ):
            media_type = (asset.header_value("content-type") or "").split(";", 1)[0]
            assert asset.status == 200 and media_type in media_types, (
                asset.url,
                asset.status,
                media_type,
            )
            assets[urlsplit(asset.url).path] = {
                "status": asset.status,
                "contentType": media_type,
            }
        context.remove_listener("response", remember_navigation)
        popup = opened.value
        entry = next(
            (
                response
                for response in navigations
                if response.frame == popup.main_frame
            ),
            None,
        )
        assert entry is not None, [response.url for response in navigations]
        assert entry.request.method == "GET", entry.url
        entry_url = urlsplit(entry.url)
        assert f"{entry_url.scheme}://{entry_url.netloc}" == UI_ORIGIN, entry.url
        media_type = (entry.header_value("content-type") or "").split(";", 1)[0]
        assert entry.status == 200 and media_type == "text/html", (
            entry.url,
            entry.status,
            media_type,
        )
        assets[entry_url.path] = {"status": entry.status, "contentType": media_type}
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
            assert CREDENTIAL_HEADERS.isdisjoint(stored.request.all_headers())

        reader = popup.frame_locator(".reader-wrapper iframe")
        viewer = reader.frame_locator("#primary-view iframe")
        annotation = reader.locator(f'[data-sidebar-annotation-id="{ANNOTATION_KEY}"]')
        expect(annotation.get_by_text(ANNOTATION, exact=True)).to_be_visible()
        expect(annotation.get_by_text(FIRST_PAGE, exact=True)).to_be_visible()
        assert_page(viewer, 1, FIRST_PAGE, [255, 0, 0])

        deletion_keys: list[list[str]] = []

        watch_item_deletions(popup, items, deletion_keys)
        reader.locator("button.toolbar-button.note").click()
        with popup.expect_response(lambda r: matches(r, items, "POST")) as created:
            viewer.locator('.page[data-page-number="1"] .textLayer').click()
        assert created.value.status == 200, created.value.status
        note = posted_annotation(created.value)
        note_key = note["key"]
        assert note_key != ANNOTATION_KEY
        assert note["annotationType"] == "note"
        assert note["parentItem"] == PDF_KEY
        batch = created.value.json()
        assert not batch["failed"] and set(batch["successful"]) == {"0"}
        assert batch["successful"]["0"]["key"] == note_key
        saved_note = popup.evaluate(
            """async ({url, credentials}) => {
                const response = await fetch(url, {credentials, cache: "no-store"});
                if (!response.ok) throw new Error(String(response.status));
                return response.json();
            }""",
            {"url": f"{items}/{note_key}", "credentials": credentials},
        )
        assert saved_note["key"] == note_key and saved_note["version"] > 0
        for field in ("itemType", "annotationType", "parentItem"):
            assert saved_note["data"][field] == note[field]
        position = json.loads(saved_note["data"]["annotationPosition"])
        assert position == json.loads(note["annotationPosition"])
        assert position["pageIndex"] == 0
        [(left, bottom, right, top)] = position["rects"]
        assert left < right and bottom < top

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
        rejected = popup.evaluate(
            """async ({fileURL, viewURL, credentials, digest, filename}) => {
                const authorize = async () => {
                    const response = await fetch(fileURL, {
                        method: "POST", credentials,
                        headers: {"Content-Type": "application/x-www-form-urlencoded", "If-Match": digest},
                        body: new URLSearchParams({md5: "0".repeat(32), filename, filesize: "9", mtime: "1"}),
                    });
                    if (!response.ok) throw new Error("delta authorization: " + response.status);
                    return (await response.json()).uploadKey;
                };
                const token = await authorize();
                const endpoint = fileURL + "?algorithm=xdelta&upload=" + token;
                const send = (hash, bytes) => fetch(endpoint, {
                    method: "PATCH", credentials, headers: {"If-Match": hash},
                    body: Uint8Array.from(bytes).buffer,
                });
                const malformed = await send(digest, [1, 2, 3]);
                const wrongHash = await send(digest, [
                    214, 195, 196, 0, 0, 0, 15, 9, 0, 9, 1, 0,
                    37, 80, 68, 70, 45, 102, 97, 107, 101, 10,
                ]);
                const stale = await send("0".repeat(32), [1, 2, 3]);
                const signed = await fetch(viewURL, {credentials, redirect: "error"});
                const stored = await fetch(await signed.text(), {
                    credentials: "omit", cache: "no-store", redirect: "error",
                });
                return [malformed.status, wrongHash.status, stale.status, Array.from(new Uint8Array(await stored.arrayBuffer()))];
            }""",
            {
                "fileURL": file_url,
                "viewURL": view_url,
                "credentials": credentials,
                "digest": digest,
                "filename": FILENAME,
            },
        )
        assert rejected[:3] == [400, 409, 412], rejected[:3]
        assert bytes(rejected[3]) == pdf
        popup.evaluate(
            """endpoint => {
                const fetch = window.fetch.bind(window);
                const bodies = window.rotationPatchBodies = new Map();
                window.fetch = async (input, init) => {
                    const response = await fetch(input, init);
                    const method = init?.method ?? input.method;
                    if (method?.toUpperCase() === "PATCH" &&
                        response.url.split("?")[0] === endpoint &&
                        !bodies.has(response.url)) {
                        bodies.set(response.url, response.clone().arrayBuffer());
                    }
                    return response;
                };
            }""",
            file_url,
        )
        with (
            popup.expect_response(
                lambda r: matches(r, UI_ORIGIN + "/static/web-library/xdelta3.wasm")
            ) as wasm,
            popup.expect_response(lambda r: matches(r, file_url, "POST")) as authorize,
            popup.expect_response(lambda r: matches(r, file_url, "PATCH")) as save,
        ):
            rotate.click()
        assert wasm.value.status == 200, wasm.value.status
        wasm_type = (wasm.value.header_value("content-type") or "").split(";", 1)[0]
        assert wasm_type == "application/wasm", (wasm.value.url, wasm_type)
        assets[urlsplit(wasm.value.url).path] = {
            "status": wasm.value.status,
            "contentType": wasm_type,
        }
        assert not fallback, fallback
        assert authorize.value.request.header_value("if-match") == digest
        form = parse_qs(authorize.value.request.post_data or "")
        assert form["filename"] == [FILENAME], form
        assert form["md5"] != [digest], form
        assert authorize.value.status == 200
        assert authorize.value.request.header_value("content-type") == (
            "application/x-www-form-urlencoded"
        )
        assert set(form) == {"filename", "md5", "filesize", "mtime"}, form
        patch = save.value
        assert patch.status == 204, patch.status
        cache_control = patch.header_value("cache-control")
        assert cache_control == "no-store", cache_control
        assert patch.request.header_value("content-type") is None
        assert patch.request.header_value("if-match") == digest
        check_write(patch.request)
        assert parse_qs(urlsplit(patch.url).query) == {
            "algorithm": ["xdelta"],
            "upload": [authorize.value.json()["uploadKey"]],
        }
        popup.wait_for_function(
            "url => window.rotationPatchBodies.has(url)", arg=patch.url
        )
        body_bytes = popup.evaluate(
            "async url => (await window.rotationPatchBodies.get(url)).byteLength",
            patch.url,
        )
        assert body_bytes == 0, body_bytes
        version = int(patch.header_value("last-modified-version") or "0")
        assert version > listed_pdf["version"]
        assert_page(viewer, 1, FIRST_PAGE, [255, 0, 0], rotated=True)

        new_url, replacement_url = navigation_response(
            popup, popup.reload, lambda r: matches(r, view_url)
        )
        assert new_url.status == 200
        assert urlsplit(replacement_url).path != urlsplit(STORAGE_URL).path
        saved = popup.evaluate(
            """async url => {
                const response = await fetch(url, {credentials: "omit", cache: "no-store", redirect: "error"});
                return [response.status, Array.from(new Uint8Array(await response.arrayBuffer()))];
            }""",
            replacement_url,
        )
        assert saved[0] == 200
        new_pdf = bytes(saved[1])
        assert new_pdf != pdf
        new_digest = hashlib.md5(new_pdf, usedforsecurity=False).hexdigest()
        assert new_digest == form["md5"][0]
        assert len(new_pdf) == int(form["filesize"][0])
        stored_item = popup.evaluate(
            """async ({url, credentials}) => (await fetch(url, {credentials})).json()""",
            {"url": attachment, "credentials": credentials},
        )
        assert stored_item["version"] == version
        assert stored_item["data"]["md5"] == new_digest
        assert stored_item["data"]["filename"] == FILENAME
        assert_page(viewer, 1, FIRST_PAGE, [255, 0, 0], rotated=True)
        expect(annotation.get_by_text(ANNOTATION, exact=True)).to_be_visible()
        expect(
            reader.locator(f'[data-sidebar-annotation-id="{note_key}"]')
        ).to_be_visible()
        reader.get_by_role("tab", name="Show Thumbnails").click()
        with popup.expect_response(
            lambda r: (
                matches(r, page_setting, "PUT")
                and r.request.post_data_json == {"value": 1}
            )
        ) as page_saved:
            thumbnails.locator('[data-page-index="1"]').click()
        assert_page(viewer, 2, SECOND_PAGE, [0, 0, 255])
        assert page_saved.value.status == 204, page_saved.value.status
        expect(popup.get_by_text(SERVER_ERROR)).to_have_count(0)
        stored_page = popup.evaluate(
            """async ({url, credentials}) => {
                const response = await fetch(url, {credentials, cache: "no-store"});
                if (!response.ok) throw new Error(String(response.status));
                return response.json();
            }""",
            {"url": page_setting, "credentials": credentials},
        )
        assert stored_page["value"] == 1, stored_page

        reader.locator("button.toolbar-button.area").click()
        canvas = viewer.locator('.page[data-page-number="2"] .canvasWrapper canvas')
        canvas.scroll_into_view_if_needed()
        box = canvas.bounding_box()
        assert box is not None
        with popup.expect_response(lambda r: matches(r, items, "POST")) as area_created:
            popup.mouse.move(
                box["x"] + box["width"] * 120 / 300,
                box["y"] + box["height"] * 185 / 420,
            )
            popup.mouse.down()
            popup.mouse.move(
                box["x"] + box["width"] * 180 / 300,
                box["y"] + box["height"] * 235 / 420,
                steps=8,
            )
            # The pinned reader throttles pointer moves to 50 ms before saving on release.
            popup.wait_for_timeout(75)
            popup.mouse.up()
        assert area_created.value.status == 200, area_created.value.status
        area = posted_annotation(area_created.value)
        area_key = area["key"]
        assert area_key not in {ANNOTATION_KEY, note_key}
        assert area["annotationType"] == "image"
        assert area["parentItem"] == PDF_KEY and area["annotationPageLabel"] == "2"
        geometry = json.loads(area["annotationPosition"])
        assert geometry["pageIndex"] == 1
        [rect] = geometry["rects"]
        assert len(rect) == 4 and all(
            abs(actual - expected) <= 2
            for actual, expected in zip(rect, (120, 185, 180, 235))
        ), geometry
        result = area_created.value.json()
        assert not result["failed"] and set(result["successful"]) == {"0"}
        saved = result["successful"]["0"]
        assert saved["key"] == area_key and saved["version"] > version
        stored_area = popup.evaluate(
            """async ({url, credentials}) => {
                const response = await fetch(url, {credentials, cache: "no-store"});
                if (!response.ok) throw new Error(String(response.status));
                return response.json();
            }""",
            {"url": f"{items}/{area_key}", "credentials": credentials},
        )
        assert stored_area["key"] == area_key
        assert stored_area["version"] == saved["version"]
        for field in (
            "itemType",
            "annotationType",
            "parentItem",
            "annotationColor",
            "annotationPageLabel",
            "annotationSortIndex",
        ):
            assert stored_area["data"][field] == area[field]
        assert json.loads(stored_area["data"]["annotationPosition"]) == geometry
        alternate = stored_area["links"]["alternate"]
        assert alternate == {
            "href": f"{UI_ORIGIN}/library/users/101/items/{PDF_KEY}/annotations/{area_key}",
            "type": "text/html",
        }
        document = popup.goto(alternate["href"])
        assert document is not None and document.ok
        expect(popup).to_have_url(
            f"{UI_ORIGIN}/reader/items/{PDF_KEY}/reader/annotationID/{area_key}"
        )
        reader.get_by_role("tab", name="Show Annotations").click()
        expect(
            reader.locator(f'[data-sidebar-annotation-id="{area_key}"].selected')
        ).to_be_visible()

        revoked = popup.evaluate(
            """async ({fileURL, digest, filename, proof, logout, refreshToken}) => {
                const response = await fetch(fileURL, {
                    method: "POST",
                    headers: {"Content-Type": "application/x-www-form-urlencoded", "If-Match": digest},
                    body: new URLSearchParams({md5: "0".repeat(32), filename, filesize: "9", mtime: "1"}),
                });
                if (!response.ok) throw new Error("delta authorization: " + response.status);
                const {uploadKey} = await response.json();
                const ended = await fetch(new Request(logout, {
                    method: "POST",
                    headers: {"Content-Type": "application/json"},
                    body: JSON.stringify({refreshToken}),
                }));
                const patch = await fetch(new Request(fileURL + "?algorithm=xdelta&upload=" + uploadKey, {
                    method: "PATCH", headers: {...proof, "If-Match": digest},
                    body: Uint8Array.of(1, 2, 3).buffer,
                }));
                return [ended.status, patch.status];
            }""",
            {
                "fileURL": file_url,
                "digest": new_digest,
                "filename": FILENAME,
                "proof": proof_headers(write_proof(popup)),
                "logout": api_origin + LOGOUT_PATH,
                "refreshToken": stored_refresh(popup),
            },
        )
        assert revoked == [204, 401], revoked

        fresh = browser.new_context(
            service_workers="block", color_scheme="light", locale="en-US"
        )
        watch_item_deletions(fresh, items, deletion_keys)
        second = fresh.new_page()
        second.goto(UI_ORIGIN)
        sign_in(second)
        with (
            fresh.expect_event(
                "response", predicate=lambda r: matches(r, page_setting)
            ) as page_read,
            second.expect_popup() as reopened,
        ):
            second.locator(f'[role="row"][data-key="{PDF_KEY}"]').get_by_text(
                TITLE, exact=True
            ).dblclick()
        assert page_read.value.status == 200, page_read.value.status
        assert page_read.value.json()["value"] == 1, page_read.value.json()
        reopened_reader = reopened.value.frame_locator(".reader-wrapper iframe")
        assert_page(
            reopened_reader.frame_locator("#primary-view iframe"),
            2,
            SECOND_PAGE,
            [0, 0, 255],
        )
        reopened_reader.get_by_role("tab", name="Show Thumbnails").click()
        expect(
            reopened_reader.locator('#thumbnailsView [data-page-index="1"]')
        ).to_have_attribute("aria-selected", "true")
        expect(reopened.value.get_by_text(SERVER_ERROR)).to_have_count(0)
        assert not deletion_keys, deletion_keys
        reopened_reader.get_by_role("tab", name="Show Annotations").click()
        note_row = reopened_reader.locator(f'[data-sidebar-annotation-id="{note_key}"]')
        note_row.locator("header").click()
        expect(
            reopened_reader.locator(
                f'[data-sidebar-annotation-id="{note_key}"].selected'
            )
        ).to_be_visible()
        with reopened.value.expect_response(
            lambda r: matches(r, items, "DELETE")
        ) as deleted:
            reopened.value.keyboard.press("Delete")
        assert deleted.value.status == 204, deleted.value.status
        expect(note_row).to_have_count(0)
        stored_keys = [
            item["key"]
            for item in web_get(reopened.value, attachment + "/children", credentials)
        ]
        assert set(stored_keys) == {ANNOTATION_KEY, area_key}, stored_keys

        receipt = {
            "apiOrigin": api_origin,
            "readerAssets": assets,
            "pdfStatus": response.status,
            "rangeStatus": range_read[0],
            "contentRange": range_read[1],
            "pages": [FIRST_PAGE, SECOND_PAGE],
            "annotation": ANNOTATION,
            "createdNoteVersion": saved_note["version"],
            "deletedNoteStatus": deleted.value.status,
            "rotationDegrees": 90,
            "rotationAuthorizationStatus": authorize.value.status,
            "rotationPatchStatus": patch.status,
            "rotationPatchCacheControl": cache_control,
            "rotationPatchBodyBytes": body_bytes,
            "rotationVersion": version,
            "rotatedBytesAfterReload": True,
            "negativeStatuses": [*rejected[:3], revoked[1]],
            "lastPageIndexStatus": page_saved.value.status,
            "reopenedPageIndex": page_read.value.json()["value"],
        }
        browser.close()
        assert deletion_keys == [[note_key]], deletion_keys
    return receipt


def check_group_annotations(popup: Page, api_origin: str, credentials: str) -> None:
    reader = popup.frame_locator(".reader-wrapper iframe")
    viewer = reader.frame_locator("#primary-view iframe")
    items = f"{api_url(api_origin)}/groups/{GROUP_ID}/items"
    deletions: list[list[str]] = []
    watch_item_deletions(popup, items, deletions)
    other = reader.locator(f'[data-sidebar-annotation-id="{ANNOTATION_KEY}"]')
    expect(other.get_by_text(ANNOTATION, exact=True)).to_be_visible()
    other.locator("header").click()
    expect(
        reader.locator(f'[data-sidebar-annotation-id="{ANNOTATION_KEY}"].selected')
    ).to_be_visible()
    expect(other.locator(".author")).to_have_text("Zoe Owner")
    expect(other.locator("button.more")).to_be_disabled()
    expect(other.locator(".comment [aria-readonly=true]")).to_be_visible()
    popup.keyboard.press("Delete")
    expect(other).to_be_visible()

    reader.locator("button.toolbar-button.note").click()
    with popup.expect_response(lambda r: matches(r, items, "POST")) as created:
        viewer.locator('.page[data-page-number="1"] .textLayer').click()
    assert created.value.status == 200, created.value.status
    batch = created.value.json()
    assert not batch["failed"]
    saved = batch["successful"]["0"]
    key = saved["key"]
    assert saved["data"]["annotationType"] == "note"
    assert saved["data"]["parentItem"] == GROUP_PDF_KEY
    assert saved["meta"]["createdByUser"]["id"] == 101
    assert not deletions, deletions
    own = reader.locator(f'[data-sidebar-annotation-id="{key}"]')
    expect(own.locator("button.more")).to_be_enabled()
    comment = "Review this section"
    with popup.expect_response(
        lambda r: saves_comment(r, items, key, comment)
    ) as edited:
        own.locator(".comment [contenteditable=true]").fill(comment)
    assert edited.value.status == 200, edited.value.status
    changes = edited.value.json()
    assert not changes["failed"], changes["failed"]
    update = changes["successful"]["0"]
    assert update["key"] == key and update["version"] > saved["version"]

    psql(f"update groups set library_editing='admins' where id={GROUP_ID}")
    popup.reload()
    expect(own.get_by_text(comment, exact=True)).to_be_visible()
    expect(own.locator(".comment [aria-readonly=true]")).to_be_visible()
    expect(own.locator("button.more")).to_be_disabled()
    for tool in ("highlight", "underline", "note", "text", "area", "ink"):
        expect(reader.locator(f"button.toolbar-button.{tool}")).to_be_disabled()
    own.locator("header").click()
    expect(
        reader.locator(f'[data-sidebar-annotation-id="{key}"].selected')
    ).to_be_visible()
    popup.keyboard.press("Delete")
    expect(own).to_be_visible()

    psql(f"update groups set library_editing='members' where id={GROUP_ID}")
    popup.reload()
    expect(own.get_by_text(comment, exact=True)).to_be_visible()
    expect(own.locator("button.more")).to_be_enabled()
    expect(other.get_by_text(ANNOTATION, exact=True)).to_be_visible()
    assert not deletions, deletions
    own.locator("header").click()
    expect(
        reader.locator(f'[data-sidebar-annotation-id="{key}"].selected')
    ).to_be_visible()
    with popup.expect_response(
        lambda r: (
            matches(r, items, "DELETE")
            and parse_qs(urlsplit(r.url).query).get("itemKey") == [key]
        )
    ) as deleted:
        popup.keyboard.press("Delete")
    assert deleted.value.status == 204, deleted.value.status
    expect(own).to_have_count(0)
    expect(other.get_by_text(ANNOTATION, exact=True)).to_be_visible()
    assert deletions == [[key]], deletions
    [preserved] = web_get(popup, items + f"/{GROUP_PDF_KEY}/children", credentials)
    assert preserved["key"] == ANNOTATION_KEY
    assert preserved["meta"]["createdByUser"]["id"] == 202
    assert preserved["data"]["annotationComment"] == ANNOTATION
    feed = web_get(
        popup,
        f"{api_url(api_origin)}/groups/{GROUP_ID}/deleted?since={update['version']}",
        credentials,
    )
    assert feed["items"] == [key]


def check_group_page(api_origin: str) -> int:
    page_setting = (
        f"{api_url(api_origin)}/users/101/settings/"
        f"lastPageIndex_g{GROUP_ID}_{GROUP_PDF_KEY}"
    )
    credentials = "same-origin" if api_origin == UI_ORIGIN else "include"
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        browser = launch_browser(playwright, data)
        library = browser.new_context(
            service_workers="block", color_scheme="light", locale="en-US"
        ).new_page()
        library.add_init_script(INCLUDE_GROUPS)
        library.goto(UI_ORIGIN)
        sign_in(library)
        library.get_by_role("navigation", name="collection tree").locator(
            f'[role="treeitem"][data-key="g{GROUP_ID}"]'
        ).click()
        with library.expect_popup() as opened:
            library.locator(f'[role="row"][data-key="{GROUP_PDF_KEY}"]').get_by_text(
                TITLE, exact=True
            ).dblclick()
        popup = opened.value
        reader = popup.frame_locator(".reader-wrapper iframe")
        viewer = reader.frame_locator("#primary-view iframe")
        assert_page(viewer, 1, FIRST_PAGE, [255, 0, 0])
        check_group_annotations(popup, api_origin, credentials)
        reader.get_by_role("tab", name="Show Thumbnails").click()
        with popup.expect_response(
            lambda r: (
                matches(r, page_setting, "PUT")
                and r.request.post_data_json == {"value": 1}
            )
        ) as page_saved:
            reader.locator('#thumbnailsView [data-page-index="1"]').click()
        assert_page(viewer, 2, SECOND_PAGE, [0, 0, 255])
        status = page_saved.value.status
        assert status == 204, status
        expect(popup.get_by_text(SERVER_ERROR)).to_have_count(0)
        stored_page = popup.evaluate(
            """async ({url, credentials}) => {
                const response = await fetch(url, {credentials, cache: "no-store"});
                if (!response.ok) throw new Error(String(response.status));
                return response.json();
            }""",
            {"url": page_setting, "credentials": credentials},
        )
        assert stored_page["value"] == 1, stored_page
        browser.close()
    psql(f"delete from group_memberships where group_id = {GROUP_ID} and user_id = 101")
    return status


if __name__ == "__main__":
    payload = pdf_fixture()
    md5 = hashlib.md5(payload, usedforsecurity=False).hexdigest()
    seed_reader(payload, md5)
    result = check_reader(sys.argv[1], payload, md5)
    seed_group_reader(payload, md5)
    result["groupLastPageIndexStatus"] = check_group_page(sys.argv[1])
    receipt = json.dumps(result)
    Path("/tmp/web-library-pdf-reader.json").write_text(receipt + "\n")
    print(receipt, flush=True)
