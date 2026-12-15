import hashlib
import json
import statistics
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

from credentials import api_url, sign_in
from large_pdf import large_pdf
from origin_links import UI_ORIGIN, launch_browser
from playwright.sync_api import Page, Request, expect, sync_playwright

STORAGE_URL = "http://127.0.0.1:9000/zotero"
REPORT = Path("/tmp/web-library-upload-timing.json")
SEED = b"Upload timing seed\n"
FIXTURES = {
    "small": ("UPLDSM22", "upload-timing.txt", "text/plain"),
    "medium": ("UPLDMD22", "upload-timing.pdf", "application/pdf"),
    "large": ("UPLDLG22", "upload-timing.pdf", "application/pdf"),
}
METRICS = (
    "gapMs",
    "deliveryMs",
    "copyMs",
    "extractMs",
    "gapNetMs",
    "untilSentMs",
    "postMs",
    "postNetMs",
)
MARKS = f"""(() => {{
    const fetch = window.fetch;
    window.fetch = function (input, ...rest) {{
        if (String(input) === {json.dumps(STORAGE_URL)}) {{
            performance.mark("upload-timing-fetch");
        }}
        return fetch.call(this, input, ...rest);
    }};
    const json = Response.prototype.json;
    Response.prototype.json = function () {{
        const parsed = json.call(this);
        if (this.url.split("?")[0].endsWith("/file")) {{
            parsed.then(() => performance.mark("upload-timing-json"), () => {{}});
        }}
        return parsed;
    }};
}})()"""
RESOURCE_ENTRIES = """([fileUrl, storageUrl]) => performance
    .getEntriesByType("resource")
    .filter(entry => entry.name.split("?")[0] === fileUrl || entry.name === storageUrl)
    .map(entry => ({
        name: entry.name.split("?")[0],
        start: entry.startTime,
        end: entry.responseEnd,
    }))
    .sort((a, b) => a.start - b.start)"""
MARK_TIMES = """names => names.map(
    name => performance.getEntriesByName(name, "mark").map(mark => mark.startTime)
)"""


def seed() -> None:
    digest = hashlib.md5(SEED, usedforsecurity=False).hexdigest()
    for key, filename, mime in FIXTURES.values():
        subprocess.run(
            ["aws", "s3", "cp", "-", f"s3://zotero/upload-timing/{key}"],
            input=SEED,
            check=True,
        )
        subprocess.run(
            ["sudo", "-u", "xotero", "psql", "-v", "ON_ERROR_STOP=1", "-d", "xotero"],
            input=f"""
                begin;
                insert into object (library_id, kind, key, version, data)
                select library_id, 'item', '{key}', 0, jsonb_build_object(
                    'key', '{key}', 'version', 0, 'itemType', 'attachment',
                    'linkMode', 'imported_file', 'title', '{filename}',
                    'filename', '{filename}', 'contentType', '{mime}',
                    'md5', '{digest}', 'collections', jsonb_build_array(),
                    'tags', jsonb_build_array())
                from personal_libraries where user_id = 101;
                insert into file (library_id, item_key, md5, blob_md5, filename,
                                  filesize, mtime, version, blob_key)
                select library_id, '{key}', '{digest}', '{digest}', '{filename}',
                       {len(SEED)}, 1, 0, 'upload-timing/{key}'
                from personal_libraries where user_id = 101;
                commit;
            """,
            text=True,
            check=True,
        )


def span(request: Request) -> tuple[float, float]:
    timing = request.timing
    assert timing["responseEnd"] >= 0, (request.url, timing)
    return timing["startTime"], timing["startTime"] + timing["responseEnd"]


def upload(page: Page, items: str, key: str, path: Path) -> dict[str, Any]:
    file_url = f"{items}/{key}/file"
    page.reload()
    row = page.locator(f'[role="row"][data-key="{key}"]')
    row.click()
    expect(row).to_have_attribute("aria-selected", "true")
    expect(page.get_by_text("Upload New", exact=True)).to_be_visible()
    page.evaluate(
        "() => { performance.clearResourceTimings();"
        " performance.clearMarks();"
        " performance.setResourceTimingBufferSize(1000); }"
    )
    requests: list[Request] = []

    def listener(request: Request) -> None:
        requests.append(request)

    page.context.on("request", listener)
    with (
        page.expect_response(
            lambda r: (
                r.url.partition("?")[0] == f"{items}/{key}"
                and r.request.method == "PATCH"
            )
        ) as patched,
        page.expect_response(
            lambda r: (
                r.url.partition("?")[0] == file_url
                and r.request.method == "POST"
                and (r.request.post_data or "").startswith("upload=")
            )
        ) as registered,
    ):
        page.locator('.upload-new input[type="file"]').set_input_files(path)
    page.context.remove_listener("request", listener)
    patched.value.finished()
    registered.value.finished()

    def posts(url: str, body: str | None = None) -> list[Request]:
        return [
            r
            for r in requests
            if r.method == "POST"
            and r.url.partition("?")[0] == url
            and (body is None or (r.post_data or "").startswith(body))
        ]

    authorizations = posts(file_url, "md5=")
    storages = posts(STORAGE_URL)
    registrations = posts(file_url, "upload=")
    authorization, storage = authorizations[0], storages[0]
    statuses = []
    for request in (authorization, storage, registrations[0], patched.value.request):
        response = request.response()
        assert response is not None, request.url
        response.finished()
        statuses.append(response.status)
    auth_start, auth_end = span(authorization)
    storage_start, storage_end = span(storage)
    register_start, register_end = span(registrations[0])
    entries = page.evaluate(RESOURCE_ENTRIES, [file_url, STORAGE_URL])
    file_entries = [entry for entry in entries if entry["name"] == file_url]
    storage_entries = [entry for entry in entries if entry["name"] == STORAGE_URL]
    auth_entry, storage_entry = file_entries[0], storage_entries[0]
    parsed, called = page.evaluate(
        MARK_TIMES, ["upload-timing-json", "upload-timing-fetch"]
    )
    in_gap = []
    for request in requests:
        if request in (authorization, storage):
            continue
        start = request.timing["startTime"]
        end = span(request)[1] if request.timing["responseEnd"] >= 0 else None
        if start < storage_start and (end is None or end > auth_end):
            in_gap.append([request.method, request.url.partition("?")[0]])
    return {
        "bytes": path.stat().st_size,
        "gapMs": round(storage_entry["start"] - auth_entry["end"], 1),
        "deliveryMs": round(parsed[0] - auth_entry["end"], 1),
        "copyMs": round(called[0] - parsed[0], 1),
        "extractMs": round(storage_entry["start"] - called[0], 1),
        "gapNetMs": round(storage_start - auth_end, 1),
        "untilSentMs": round(
            storage_start + storage.timing["requestStart"] - auth_end, 1
        ),
        "postMs": round(storage_entry["end"] - storage_entry["start"], 1),
        "postNetMs": round(storage_end - storage_start, 1),
        "storageRequestStartMs": round(storage.timing["requestStart"], 1),
        "storageResponseStartMs": round(storage.timing["responseStart"], 1),
        "authorizationMs": round(auth_end - auth_start, 1),
        "registrationMs": round(register_end - register_start, 1),
        "authorizations": len(authorizations),
        "storagePosts": len(storages),
        "storageOptions": sum(
            r.method == "OPTIONS" and r.url == STORAGE_URL for r in requests
        ),
        "registrations": len(registrations),
        "fileEntries": len(file_entries),
        "storageEntries": len(storage_entries),
        "statuses": statuses,
        "inGap": in_gap,
        "clean": (
            len(authorizations) == len(storages) == len(registrations) == 1
            and len(file_entries) == 2
            and len(storage_entries) == 1
            and len(parsed) == len(called) == 1
            and statuses == [200, 201, 204, 204]
            and storage_entry["start"] >= auth_entry["end"]
        ),
    }


def summarize(samples: list[dict[str, Any]]) -> dict[str, Any]:
    measured = [s for s in samples if s["clean"] and not s["warmup"]]
    summary: dict[str, Any] = {
        "samples": len(measured),
        "unclean": sum(not s["clean"] for s in samples),
    }
    for metric in METRICS:
        values = [float(s[metric]) for s in measured]
        if values:
            summary[metric] = {
                "min": min(values),
                "median": round(statistics.median(values), 1),
                "max": max(values),
            }
    return summary


def run(api_origin: str, counts: dict[str, int]) -> dict[str, Any]:
    seed()
    items = api_url(api_origin, "/users/101/items")
    large = large_pdf()
    samples: dict[str, list[dict[str, Any]]] = {size: [] for size in FIXTURES}
    with (
        tempfile.TemporaryDirectory() as data,
        tempfile.TemporaryDirectory() as files,
        sync_playwright() as playwright,
    ):
        browser = launch_browser(playwright, data)
        context = browser.new_context(service_workers="block")
        context.add_init_script(MARKS)
        page = context.new_page()
        page.goto(UI_ORIGIN)
        sign_in(page)
        for number in range(max(counts.values())):
            for size, (key, filename, _) in FIXTURES.items():
                if number >= counts[size]:
                    continue
                path = Path(files) / filename
                marker = f"Upload timing sample {number}\n".encode()
                path.write_bytes(
                    marker
                    if size == "small"
                    else large[: len(large) // 4 if size == "medium" else None]
                    + b"%"
                    + marker
                )
                sample = upload(page, items, key, path)
                sample["warmup"] = number == 0
                samples[size].append(sample)
                print(size, json.dumps(sample), flush=True)
        browser.close()
    return {
        "summary": {size: summarize(found) for size, found in samples.items()},
        "samples": samples,
    }


if __name__ == "__main__":
    report = run(sys.argv[1], dict(zip(FIXTURES, map(int, sys.argv[2:]), strict=True)))
    REPORT.write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report["summary"]), flush=True)
