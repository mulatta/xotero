import argparse
import hashlib
import json
import subprocess
import tempfile
from urllib.parse import parse_qs, urlsplit

from group_navigation import sign_in_group_page, sign_in_group_user
from guest_sql import sql
from origin_links import CREDENTIALS, UI_ORIGIN, launch_browser, web_get
from playwright.sync_api import Page, Request, Response, Route, expect, sync_playwright

RECOGNIZER = "https://recognizer.example.test/fixture/recognize"
STORAGE = "http://127.0.0.1:9000"
PDF_WORKER = UI_ORIGIN + "/static/web-library/pdf-worker/worker.js"
TITLE = "Recognized fixture article"
JOURNAL = "Journal of Fixture Studies"
FIXTURES = (("PDFERR22", "unavailable.pdf", 503), ("PDFREC22", "accepted.pdf", 200))


def handmade_pdf(label: str) -> bytes:
    stream = f"BT /F1 18 Tf 40 140 Td (Paperfixture {label} sample) Tj ET\n".encode()
    objects = (
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        (
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] "
            b"/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>"
        ),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"endstream",
    )
    pdf = bytearray(b"%PDF-1.4\n")
    offsets = []
    for index, obj in enumerate(objects, 1):
        offsets.append(len(pdf))
        pdf.extend(b"%d 0 obj\n" % index + obj + b"\nendobj\n")
    xref = len(pdf)
    pdf.extend(b"xref\n0 6\n0000000000 65535 f \n")
    for offset in offsets:
        pdf.extend(b"%010d 00000 n \n" % offset)
    pdf.extend(b"trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % xref)
    return bytes(pdf)


def seed(pdf: bytes, library_id: int) -> None:
    subprocess.run(
        ["aws", "s3", "cp", "-", f"s3://zotero/recognition-{library_id}.pdf"],
        input=pdf,
        check=True,
    )
    digest = hashlib.md5(pdf, usedforsecurity=False).hexdigest()
    for key, filename, _ in FIXTURES:
        sql(f"""
            insert into object (library_id, kind, key, version, data)
            select id, 'item', '{key}', version, jsonb_build_object(
                'key', '{key}', 'version', version, 'itemType', 'attachment',
                'linkMode', 'imported_file', 'title', '{filename}',
                'filename', '{filename}', 'contentType', 'application/pdf',
                'md5', '{digest}', 'collections', '[]'::jsonb)
            from library where id = {library_id};
            insert into file (library_id, item_key, md5, blob_md5, filename,
                              filesize, mtime, version, blob_key)
            select id, '{key}', '{digest}', '{digest}', '{filename}', {len(pdf)},
                   1, version, 'recognition-{library_id}.pdf'
            from library where id = {library_id};
        """)


def snapshot(library_id: int) -> str:
    return sql(f"""
        select jsonb_build_object(
            'version', library.version,
            'items', (select jsonb_agg(to_jsonb(o) order by o.key) from object o
                      where o.library_id = library.id and o.kind = 'item'),
            'files', (select jsonb_agg(to_jsonb(f) order by f.item_key) from file f
                      where f.library_id = library.id))
        from library where id = {library_id}
    """)


def check_renamed_file(
    page: Page,
    item_url: str,
    pdf: bytes,
    before: dict,
    stored: dict,
    response: Response,
    filename: str,
) -> dict:
    key = item_url.rsplit("/", 1)[1]
    child = next(o["data"] for o in stored["items"] if o["key"] == key)
    original = next(f for f in before["files"] if f["item_key"] == key)
    form = parse_qs(response.request.post_data or "")
    assert response.json() == {"exists": 1}
    assert form["filename"] == [filename] and form["md5"] == [original["md5"]], form
    assert form["filesize"] == [str(len(pdf))], form
    assert child["filename"] == filename and child["md5"] == original["md5"], child
    assert child["mtime"] == int(form["mtime"][0]), child
    expected = original | {
        "filename": filename,
        "mtime": child["mtime"],
        "version": child["version"],
    }
    assert stored["files"] == [
        expected if f["item_key"] == key else f for f in before["files"]
    ]
    url = web_get(page, item_url + "/file/view/url", "include", json_body=False)
    content = page.evaluate(
        """async url => {
        const response = await fetch(url, {credentials: "omit"});
        if (!response.ok) throw new Error("Download " + response.status);
        return Array.from(new Uint8Array(await response.arrayBuffer()));
    }""",
        url,
    )
    assert bytes(content) == pdf
    return child


def recognize(
    page: Page, api_origin: str, pdf: bytes, library_id: int, group: bool
) -> None:
    target = "groups/910" if group else "users/101"
    api = api_origin + "/xotero/web/api/"
    items = f"{api}{target}/items"
    denied: list[str] = []
    responses: list[Response] = []
    worker_responses: list[Response] = []
    requests: list[Request] = []

    def check_submission(request: Request) -> None:
        headers = request.all_headers()
        assert CREDENTIALS.isdisjoint(headers), headers.keys()
        label = "group" if group else "personal"
        payload = request.post_data_json
        assert isinstance(payload, dict)
        assert json.dumps(label) in json.dumps(payload["pages"])

    def route_request(route: Route) -> None:
        request = route.request
        url = urlsplit(request.url)
        origin = f"{url.scheme}://{url.netloc}"
        if (
            request.url == RECOGNIZER
            or (origin == STORAGE and request.method == "GET")
            or (
                origin in {UI_ORIGIN, api_origin}
                and url.path.rsplit("/", 1)[-1]
                not in {"search", "web", "import", "recognize"}
            )
        ):
            route.continue_()
        else:
            denied.append(request.url.partition("?")[0])
            print(f"Blocked request: {denied[-1]}", flush=True)
            route.abort()

    def record(response: Response) -> None:
        responses.append(response)
        path = response.url.partition("?")[0]
        if (
            path == RECOGNIZER
            or path.startswith(STORAGE)
            or path.endswith("/file/view/url")
            or (path.startswith(items) and response.request.method != "GET")
        ):
            print(
                f"{response.request.method} {path} HTTP {response.status}", flush=True
            )

    def record_worker(response: Response) -> None:
        if response.url == PDF_WORKER and response.request.method == "GET":
            worker_responses.append(response)

    page.context.route("http*://**", route_request)
    page.context.on("response", record_worker)
    page.on("request", lambda request: requests.append(request))
    page.on("response", record)
    if group:
        sign_in_group_page(page, api_origin, "owner", 202)
        library = page.locator('[role="treeitem"][data-key="g910"]')
        library.click()
        expect(library).to_have_attribute("aria-selected", "true")
    else:
        page.goto(UI_ORIGIN)
        page.get_by_role("button", name="Sign in").click()
    retrieve = page.get_by_title("Retrieve Metadata", exact=True)
    dialog = page.get_by_role("dialog", name="Metadata Retrieval")

    def library_writes() -> list[tuple[str, str]]:
        return [
            (r.method, r.url.partition("?")[0])
            for r in requests
            if r.url.startswith(api) and r.method in {"POST", "PUT", "PATCH", "DELETE"}
        ]

    preflight = [
        "--cacert",
        "/run/web-library-tls/ca.pem",
        "-X",
        "OPTIONS",
        "-H",
        f"Origin: {UI_ORIGIN}",
        RECOGNIZER,
    ]
    unit = "web-library-recognizer.service"
    before = snapshot(library_id)
    subprocess.run(["systemctl", "stop", unit], check=True)
    try:
        status = subprocess.check_output(
            ["curl", "-sS", "-o", "/dev/null", "-w", "%{http_code}", *preflight],
            text=True,
        )
        assert status == "502", status
        requests.clear()
        page.locator('[role="row"][data-key="PDFREC22"]').get_by_text(
            "accepted.pdf", exact=True
        ).click()
        with page.expect_event(
            "requestfailed",
            lambda request: request.url == RECOGNIZER and request.method == "POST",
        ) as failed:
            retrieve.click()
        check_submission(failed.value)
        failed_row = dialog.get_by_role("row", name="accepted.pdf", exact=True)
        expect(failed_row.get_by_text("Error", exact=True)).to_be_visible()
        assert not library_writes()
        assert snapshot(library_id) == before
        dialog.get_by_title("Close Dialog").click()
        expect(dialog).to_be_hidden()
    finally:
        subprocess.run(["systemctl", "start", unit], check=True)
    subprocess.run(
        ["curl", "-fsS", "--retry", "5", "-o", "/dev/null", *preflight], check=True
    )
    page.reload()

    for key, filename, expected_status in FIXTURES:
        before = snapshot(library_id)
        responses.clear()
        requests.clear()
        page.locator(f'[role="row"][data-key="{key}"]').get_by_text(
            filename, exact=True
        ).click()
        with page.expect_response(
            lambda r: r.url == RECOGNIZER and r.request.method == "POST"
        ) as result:
            retrieve.click()
        assert result.value.status == expected_status, result.value.status
        expect(dialog.get_by_label("Metadata retrieval progress")).to_have_attribute(
            "aria-valuenow", "100"
        )
        result_row = dialog.get_by_role("row", name=filename, exact=True)
        if expected_status == 503:
            expect(result_row.get_by_text("Error", exact=True)).to_be_visible()
        else:
            expect(result_row.get_by_role("status", name="Completed")).to_be_visible()
            expect(result_row.get_by_text(TITLE, exact=True)).to_be_visible()
        writes = library_writes()
        stored_pdf = [
            r
            for r in responses
            if r.url.partition("?")[0]
            == f"{STORAGE}/zotero/recognition-{library_id}.pdf"
            and r.ok
        ]
        assert stored_pdf and stored_pdf[-1].body() == pdf
        signed = [
            r
            for r in responses
            if r.url.partition("?")[0] == f"{items}/{key}/file/view/url" and r.ok
        ]
        assert signed and signed[-1].text() == stored_pdf[-1].url
        check_submission(result.value.request)
        if expected_status == 503:
            assert not writes, writes
            assert snapshot(library_id) == before
            print(
                "Recognizer HTTP 503, UI Error, items and files unchanged", flush=True
            )
            dialog.get_by_title("Close Dialog").click()
            expect(dialog).to_be_hidden()
            continue

        write_responses = [
            r
            for r in responses
            if (r.request.method, r.url.partition("?")[0]) in writes
        ]
        writes_seen = [
            (r.request.method, r.url.partition("?")[0], r.status)
            for r in write_responses
        ]
        print(f"Recognizer HTTP 200, library writes: {writes_seen}", flush=True)
        assert write_responses and writes_seen[0] == ("POST", items, 200), writes_seen
        creation = write_responses[0].json()
        assert not creation["failed"], creation["failed"]
        created_parent = creation["successful"]["0"]
        assert created_parent["data"]["tags"] == []
        assert created_parent["meta"]["creatorSummary"] == "Moss", created_parent
        assert created_parent["meta"]["parsedDate"] == "2024", created_parent
        parent_key = created_parent["key"]
        print(f"Created parent {parent_key}", flush=True)
        item_url = f"{items}/{key}"
        assert writes == [
            ("POST", items),
            ("PATCH", item_url),
            ("POST", item_url + "/file"),
        ], writes
        assert writes_seen == [
            ("POST", items, 200),
            ("PATCH", item_url, 204),
            ("POST", item_url + "/file", 200),
        ], writes_seen
        stored = json.loads(snapshot(library_id))
        parents = [
            o["data"] for o in stored["items"] if o["data"].get("title") == TITLE
        ]
        assert len(parents) == 1, parents
        parent = parents[0]
        assert parent["key"] == parent_key, parent
        assert parent["itemType"] == "journalArticle", parent
        assert parent["publicationTitle"] == JOURNAL, parent
        assert parent["date"] == "2024", parent
        assert parent["collections"] == [] and parent["tags"] == [], parent
        assert parent["creators"] == [
            {"creatorType": "author", "firstName": "Ada", "lastName": "Moss"}
        ], parent
        previous = json.loads(before)
        renamed = f"Moss - 2024 - {TITLE}.pdf"
        child = check_renamed_file(
            page, item_url, pdf, previous, stored, write_responses[-1], renamed
        )
        assert child["parentItem"] == parent_key and child["title"] == "PDF", child
        assert [o for o in stored["items"] if o["key"] not in {parent_key, key}] == [
            o for o in previous["items"] if o["key"] != key
        ]

        dialog.get_by_title("Close Dialog").click()
        parent_row = page.locator(f'[role="row"][data-key="{parent_key}"]')
        parent_row.get_by_text(TITLE, exact=True).click()
        toolbar = page.get_by_role("toolbar", name="items toolbar")
        toolbar.get_by_role("button", name="More", exact=True).click()
        responses.clear()
        requests.clear()
        with page.expect_response(
            lambda r, url=items + "/" + parent_key: (
                r.request.method == "DELETE" and r.url.partition("?")[0] == url
            )
        ) as removed:
            page.get_by_role("menuitem", name="Undo Retrieve Metadata").click()
        assert removed.value.status == 204, (removed.value.status, removed.value.text())
        guard = removed.value.request.header_value("if-unmodified-since-version")
        assert guard == str(parent["version"]), (guard, parent["version"])
        headers = removed.value.request.all_headers()
        assert CREDENTIALS & headers.keys() == {"cookie", "x-xotero-csrf"}
        assert (
            "__Host-xotero-session=" in headers["cookie"] and headers["x-xotero-csrf"]
        )
        assert "key" not in parse_qs(
            urlsplit(removed.value.url).query, keep_blank_values=True
        )
        restored_row = page.locator(f'[role="row"][data-key="{key}"]')
        expect(restored_row.get_by_text(filename, exact=True)).to_be_visible()
        expect(parent_row).to_have_count(0)
        writes_after_undo = [
            r
            for r in responses
            if r.url.startswith(api)
            and r.request.method in {"POST", "PATCH", "DELETE", "PUT"}
        ]
        undo = [
            ("PATCH", item_url),
            ("POST", item_url + "/file"),
            ("DELETE", items + "/" + parent_key),
        ]
        assert library_writes() == undo, library_writes()
        assert [
            (r.request.method, r.url.partition("?")[0]) for r in writes_after_undo
        ] == undo
        assert [r.status for r in writes_after_undo] == [204, 200, 204]
        restored = json.loads(snapshot(library_id))
        assert [o for o in restored["items"] if o["key"] != key] == [
            o for o in previous["items"] if o["key"] != key
        ]
        child = check_renamed_file(
            page, item_url, pdf, previous, restored, writes_after_undo[1], filename
        )
        assert not child.get("parentItem") and child["title"] == filename, child
        assert child["collections"] == [], child
        page.reload()
        expect(restored_row.get_by_text(filename, exact=True)).to_be_visible()
        expect(parent_row).to_have_count(0)
        print(
            "Recognized and renamed PDF, undo restored standalone attachment after reload",
            flush=True,
        )
    assert not denied, denied
    assert worker_responses, PDF_WORKER
    worker = worker_responses[0]
    media_type = (worker.header_value("content-type") or "").split(";", 1)[0]
    assert worker.status == 200 and media_type in {
        "text/javascript",
        "application/javascript",
    }, (worker.url, worker.status, media_type)
    print(
        f"PDF_RECOGNITION_WORKER {urlsplit(worker.url).path} {worker.status} {media_type}",
        flush=True,
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("api_origin")
    parser.add_argument("--group", action="store_true")
    args = parser.parse_args()
    api_origin = args.api_origin
    group = args.group
    personal_id = int(
        sql("select library_id from personal_libraries where user_id = 101")
    )
    library_id = (
        int(sql("select library_id from groups where id = 910"))
        if group
        else personal_id
    )
    other_libraries: dict[int, str] = {}
    if group:
        owner_id = int(
            sql("select library_id from personal_libraries where user_id = 202")
        )
        seed(handmade_pdf("owner"), owner_id)
        other_libraries = {i: snapshot(i) for i in (personal_id, owner_id)}
    pdf = handmade_pdf("group" if group else "personal")
    seed(pdf, library_id)
    with (
        tempfile.TemporaryDirectory() as data,
        sync_playwright() as playwright,
        launch_browser(playwright, data) as browser,
    ):
        if group:
            viewer = sign_in_group_user(browser, api_origin, "viewer", 303)
            viewer.locator('[role="treeitem"][data-key="g910"]').click()
            row = viewer.locator('[role="row"][data-key="PDFREC22"]')
            row.get_by_text("accepted.pdf", exact=True).click()
            expect(row).to_have_attribute("aria-selected", "true")
            expect(viewer.get_by_title("Retrieve Metadata", exact=True)).to_have_count(
                0
            )
            viewer.context.close()
        page = browser.new_page(service_workers="block")
        recognize(page, api_origin, pdf, library_id, group)
    for other_id, before in other_libraries.items():
        assert snapshot(other_id) == before, other_id
