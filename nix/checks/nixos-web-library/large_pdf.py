import hashlib
import json
import random
import subprocess
import sys
import tempfile
from itertools import pairwise
from pathlib import Path

from origin_links import UI_ORIGIN, launch_persistent_context
from playwright.sync_api import Request, Response, expect, sync_playwright

KEY = "LRGPDF22"
COLLECTION_KEY = "LRGCQQ22"
COLLECTION = "Large PDF fixture"
TITLE = "Large reader fixture"
FILENAME = "large-reader-fixture.pdf"
STORAGE_URL = f"http://127.0.0.1:9000/zotero/{FILENAME}"
PAGES = 10
IMAGE_WIDTH = 1275
IMAGE_HEIGHT = 1650
CLOCK_TOLERANCE_MS = 50
PAINTED = """() => {
    const reader = document.querySelector(".reader-wrapper iframe")?.contentDocument;
    const viewer = reader?.querySelector("#primary-view iframe")?.contentDocument;
    const canvas = viewer?.querySelector('.page[data-page-number="1"] .canvasWrapper canvas');
    if (!canvas?.width || !canvas.height) return false;
    const [red, green, blue] = canvas.getContext("2d").getImageData(
        canvas.width >> 1, canvas.height >> 1, 1, 1
    ).data;
    return red === 255 && green === 0 && blue === 0
        ? performance.timeOrigin + performance.now()
        : false;
}"""


def large_pdf() -> bytes:
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    kids = []
    for number in range(1, PAGES + 1):
        page = len(objects) + 1
        kids.append(f"{page} 0 R")
        objects.append(
            (
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
                f"/Resources << /Font << /F1 3 0 R >> /XObject << /Im {page + 1} 0 R >> >> "
                f"/Contents {page + 2} 0 R >>"
            ).encode("ascii")
        )
        pixels = random.Random(number).randbytes(IMAGE_WIDTH * IMAGE_HEIGHT)
        objects.append(
            (
                f"<< /Type /XObject /Subtype /Image /Width {IMAGE_WIDTH} "
                f"/Height {IMAGE_HEIGHT} /ColorSpace /DeviceGray /BitsPerComponent 8 "
                f"/Length {len(pixels)} >>\nstream\n"
            ).encode("ascii")
            + pixels
            + b"\nendstream"
        )
        stream = (
            "q 612 0 0 792 0 0 cm /Im Do Q\n"
            "1 0 0 rg 256 346 100 100 re f\n"
            f"0 g BT /F1 18 Tf 72 740 Td (Large reader page {number}) Tj ET\n"
        ).encode("ascii")
        objects.append(
            f"<< /Length {len(stream)} >>\nstream\n".encode("ascii")
            + stream
            + b"endstream"
        )
    objects[1] = (f"<< /Type /Pages /Kids [{' '.join(kids)}] /Count {PAGES} >>").encode(
        "ascii"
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


def seed(pdf: bytes) -> None:
    digest = hashlib.md5(pdf, usedforsecurity=False).hexdigest()
    subprocess.run(
        ["aws", "s3", "cp", "-", f"s3://zotero/{FILENAME}"]
        + ["--content-type", "application/pdf"],
        input=pdf,
        check=True,
    )
    subprocess.run(
        ["sudo", "-u", "xotero", "psql", "-v", "ON_ERROR_STOP=1", "-d", "xotero"],
        input=f"""
            begin;
            insert into object (library_id, kind, key, version, data)
            select library_id, 'collection', '{COLLECTION_KEY}', 0, jsonb_build_object(
                'key', '{COLLECTION_KEY}', 'version', 0, 'name', '{COLLECTION}',
                'parentCollection', false)
            from personal_libraries where user_id = 101;
            insert into object (library_id, kind, key, version, data)
            select library_id, 'item', '{KEY}', 0, jsonb_build_object(
                'key', '{KEY}', 'version', 0, 'itemType', 'attachment',
                'linkMode', 'imported_file', 'title', '{TITLE}',
                'filename', '{FILENAME}', 'contentType', 'application/pdf',
                'md5', '{digest}', 'collections', jsonb_build_array('{COLLECTION_KEY}'),
                'tags', jsonb_build_array())
            from personal_libraries where user_id = 101;
            insert into file (library_id, item_key, md5, blob_md5, filename,
                              filesize, mtime, version, blob_key)
            select library_id, '{KEY}', '{digest}', '{digest}', '{FILENAME}',
                   {len(pdf)}, 1, 0, '{FILENAME}'
            from personal_libraries where user_id = 101;
            commit;
        """,
        text=True,
        check=True,
    )


def direct_transfers(pdf: bytes, count: int) -> list[float]:
    url = subprocess.run(
        ["aws", "s3", "presign", f"s3://zotero/{FILENAME}"],
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()
    timings = []
    for _ in range(count):
        size, seconds = subprocess.run(
            ["curl", "--fail", "--silent", "--output", "/dev/null"]
            + ["--write-out", "%{size_download} %{time_total}", url],
            capture_output=True,
            text=True,
            check=True,
        ).stdout.split()
        assert int(size) == len(pdf), size
        timings.append(round(float(seconds) * 1000, 1))
    return timings


def matches(response: Response, url: str) -> bool:
    return response.url.split("?", 1)[0] == url and response.request.method == "GET"


def phases(clicked: float, issued: Response, download: Response, painted: float):
    [[signing_start, signing_end]] = issued.request.frame.evaluate(
        """url => performance.getEntriesByName(url, 'resource').map(entry => [
            performance.timeOrigin + entry.startTime,
            performance.timeOrigin + entry.responseEnd,
        ])""",
        issued.url,
    )
    transfer = download.request.timing
    marks = [
        clicked,
        signing_start,
        signing_end,
        transfer["startTime"],
        transfer["startTime"] + transfer["responseStart"],
        transfer["startTime"] + transfer["responseEnd"],
        painted,
    ]
    assert all(
        later - earlier >= -CLOCK_TOLERANCE_MS for earlier, later in pairwise(marks)
    ), marks
    return {
        "totalMs": round(painted - clicked, 1),
        "readerBootMs": round(marks[1] - marks[0], 1),
        "signedUrlMs": round(marks[2] - marks[1], 1),
        "handoffMs": round(marks[3] - marks[2], 1),
        "firstByteMs": round(marks[4] - marks[3], 1),
        "transferMs": round(marks[5] - marks[3], 1),
        "renderMs": round(marks[6] - marks[5], 1),
    }


def open_reader(api_origin: str, pdf: bytes, opens: int) -> dict[str, object]:
    view_url = f"{api_origin}/xotero/web/api/users/101/items/{KEY}/file/view/url"
    expect.set_options(timeout=60000)
    measured: list[dict[str, object]] = []
    with tempfile.TemporaryDirectory() as data, sync_playwright() as playwright:
        context = launch_persistent_context(
            playwright,
            data,
            args=["--disk-cache-size=268435456"],
            service_workers="block",
            color_scheme="light",
            locale="en-US",
        )
        completed: list[Request] = []
        context.on("requestfinished", lambda request: completed.append(request))
        storage: list[str] = []
        context.on(
            "request",
            lambda request: (
                storage.append(request.url)
                if request.url.split("?", 1)[0] == STORAGE_URL
                else None
            ),
        )
        library = context.new_page()
        library.goto(UI_ORIGIN)
        library.get_by_role("button", name="Sign in").click()
        tree = library.get_by_role("navigation", name="collection tree")
        tree.locator(f'[data-collection-key="{COLLECTION_KEY}"]').get_by_text(
            COLLECTION, exact=True
        ).click()
        row = library.locator(f'[role="row"][data-key="{KEY}"]').get_by_text(
            TITLE, exact=True
        )
        expect(row).to_be_visible()
        library.wait_for_load_state("networkidle")
        headers: dict[str, str | None] = {}
        for _ in range(opens):
            completed.clear()
            requested = len(storage)
            library.evaluate(
                """() => document.addEventListener("dblclick", () => {
                    window.largePdfClick = performance.timeOrigin + performance.now();
                }, {capture: true, once: true})"""
            )
            with (
                context.expect_event(
                    "response",
                    predicate=lambda r: (
                        matches(r, view_url) and r.request.frame.page != library
                    ),
                ) as issued,
                context.expect_event(
                    "response",
                    predicate=lambda r: (
                        matches(r, STORAGE_URL) and r.request.frame.page != library
                    ),
                ) as download,
                library.expect_popup() as opened,
            ):
                row.dblclick()
            popup = opened.value
            painted = popup.wait_for_function(
                PAINTED, polling=20, timeout=120000
            ).json_value()
            clicked = library.evaluate("window.largePdfClick")
            for request in (issued.value.request, download.value.request):
                if request not in completed:
                    assert request.failure is None, request.failure
                    context.wait_for_event(
                        "requestfinished",
                        predicate=lambda r, expected=request: r == expected,
                    )
            assert issued.value.status == 200, issued.value.status
            assert issued.value.text() == download.value.url
            assert download.value.status == 200, download.value.status
            assert download.value.header_value("content-length") == str(len(pdf))
            assert download.value.request.header_value("range") is None
            headers = {
                name: download.value.header_value(name)
                for name in ("cache-control", "etag", "last-modified", "expires")
            }
            transferred = max(0, download.value.request.sizes()["responseBodySize"])
            measured.append(
                {
                    **phases(clicked, issued.value, download.value, painted),
                    "signedUrl": download.value.url,
                    "storageRequests": len(storage) - requested,
                    "transferredBytes": transferred,
                    "fromNetwork": transferred >= len(pdf),
                }
            )
            popup.close()
        context.close()
    urls = [entry.pop("signedUrl") for entry in measured]
    for entry, url, previous in zip(measured, urls, [None, *urls]):
        entry["signedUrlChanged"] = previous is not None and url != previous
        if previous is None:
            assert entry["fromNetwork"], entry
        else:
            assert not entry["signedUrlChanged"], entry
            assert entry["transferredBytes"] == 0, entry
    return {
        "apiOrigin": api_origin,
        "pdfBytes": len(pdf),
        "pages": PAGES,
        "storageHeaders": headers,
        "distinctSignedUrls": len(set(urls)),
        "opens": measured,
    }


if __name__ == "__main__":
    payload = large_pdf()
    seed(payload)
    receipt = open_reader(sys.argv[1], payload, int(sys.argv[2]))
    receipt["curlTransferMs"] = direct_transfers(payload, 5)
    text = json.dumps(receipt)
    Path("/tmp/web-library-large-pdf.json").write_text(text + "\n")
    print(text, flush=True)
