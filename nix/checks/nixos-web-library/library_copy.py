import hashlib
import io
import subprocess
import sys
import tempfile
import zipfile
from urllib.parse import parse_qs

from credentials import CREDENTIAL_HEADERS, api_url, check_write, is_auth_request
from group_navigation import sign_in_group_user
from guest_sql import sql
from journey_metrics import STORAGE_ORIGIN
from origin_links import launch_browser, web_get
from playwright.sync_api import Page, Request, Response, expect, sync_playwright

BOOK = "CPYBQQK2"
NOTE = "CPYNPTE2"
FULL = "CPYFULL2"
TEXT = "CPYTEXT2"
FILE = "CPYFILE2"
SOURCE = "CPYSRCE2"
PAYLOAD = b"Words in the attachment"

ZIPPED = "CPYZPP22"
ZIP_TEXT = b"The second source."


def seed(library_id: int, chart: bytes) -> bytes:
    chart_md5 = hashlib.md5(chart, usedforsecurity=False).hexdigest()
    subprocess.run(
        ["aws", "s3", "cp", "-", "s3://zotero/copy-chart.png"], input=chart, check=True
    )
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as z:
        z.writestr(
            zipfile.ZipInfo("text.txt"), ZIP_TEXT, compress_type=zipfile.ZIP_DEFLATED
        )
    data = buf.getvalue()
    digest = hashlib.md5(data, usedforsecurity=False).hexdigest()
    subprocess.run(
        ["aws", "s3", "cp", "-", "s3://zotero/second-source.zip"],
        input=data,
        check=True,
    )
    subprocess.run(
        ["aws", "s3", "cp", "-", "s3://zotero/copy-source.txt"],
        input=PAYLOAD,
        check=True,
    )
    sql(f"""
        begin;
        insert into library (id,kind) values (108,'group');
        insert into groups (id,library_id,owner_user_id,name,library_editing,file_editing)
        values (908,108,202,'File Group','members','members');
        insert into group_memberships (group_id,user_id,role)
            values (908,202,'owner'),(908,101,'member'),(910,101,'member');
        insert into object(library_id,kind,key,version,data)
        select id,'item',key,version,jsonb_strip_nulls(jsonb_build_object(
            'key',key,'version',version,'itemType',fixture.kind,'title',title,
            'note',note,'parentItem',parent,'creators','[]'::jsonb,
            'tags','[]'::jsonb,'relations','{{}}'::jsonb))
        from library cross join (values
            ('{BOOK}','book','A book to copy',null,null),
            ('{NOTE}','note',null,'<p>Copy this note</p>','{BOOK}'),
            ('{FULL}','book','A book with a file',null,null),
            ('CPYLATE2','book','A book that changed',null,null),
            ('CPYNST22','book','A book with a chart',null,null),
            ('CPYFIG22','note',null,'<p>Figure<img data-attachment-key="CPYIMG23"></p>','CPYNST22'),
            ('{TEXT}','note',null,'<p>Mixed note<img data-attachment-key="CPYIMG22"><img data-attachment-key="CPYIMG22"></p>','{FULL}')
        ) fixture(key,kind,title,note,parent) where id={library_id};
        insert into object(library_id,kind,key,version,data)
        select id,'item',key,version,jsonb_strip_nulls(jsonb_build_object(
            'key',key,'version',version,'itemType','attachment',
            'title','Copy source','filename','source.txt','linkMode','imported_file','parentItem',parent,
            'contentType','text/plain','mtime',1234567890000,'md5',md5('{PAYLOAD.decode()}'),
            'tags','[]'::jsonb,'relations','{{}}'::jsonb))
        from library cross join (values ('{FILE}','{FULL}'),('{SOURCE}',null)) fixture(key,parent)
        where id={library_id};
        insert into file (library_id,item_key,md5,blob_md5,filename,filesize,mtime,version,blob_key)
        select library_id,key,data->>'md5',data->>'md5','source.txt',{len(PAYLOAD)},1234567890000,version,'copy-source.txt'
        from object where library_id={library_id} and kind='item' and key in ('{FILE}','{SOURCE}');
        insert into object(library_id,kind,key,version,data)
            select library_id,kind,'{ZIPPED}', version, data || jsonb_build_object(
                'key','{ZIPPED}','title','Compressed source','filename','text.txt','md5',md5('{ZIP_TEXT.decode()}'))
            from object where library_id={library_id} and kind='item' and key='{FILE}';
        insert into file (library_id,item_key,md5,blob_md5,filename,filesize,mtime,version,blob_key,compressed)
            select library_id,key,data->>'md5','{digest}','text.txt',{len(data)},1234567890000,version,'second-source.zip',true
            from object where library_id={library_id} and kind='item' and key='{ZIPPED}';
        insert into object(library_id,kind,key,version,data)
        select id,'item',key,version,jsonb_strip_nulls(jsonb_build_object(
            'key',key,'version',version,'itemType',fixture.kind,'title',title,'note',note,
            'parentItem',parent,'tags','[]'::jsonb,'relations','{{}}'::jsonb))
        from library cross join (values
            ('CPYREV22','book','A group book',null,null),
            ('CPYRNT22','note',null,'<p>Group fieldwork</p>','CPYREV22')
        ) fixture(key,kind,title,note,parent) where id=100;
        insert into object(library_id,kind,key,version,data)
        select 100,o.kind,'CPYFILE2',l.version,o.data || jsonb_build_object('parentItem','CPYREV22','version',l.version)
        from object o join library l on l.id=100
        where o.library_id={library_id} and o.kind='item' and o.key='{FILE}';
        insert into file (library_id,item_key,md5,blob_md5,filename,filesize,mtime,version,blob_key)
        select library_id,key,data->>'md5',data->>'md5','source.txt',{len(PAYLOAD)},1234567890000,version,'copy-source.txt'
        from object where library_id=100 and kind='item' and key='{FILE}';
        insert into object(library_id,kind,key,version,data)
        select id,'item',child,version,jsonb_build_object(
            'key',child,'version',version,'itemType','attachment','filename','chart.png',
            'linkMode','embedded_image','parentItem',parent,'contentType','image/png',
            'mtime',1234567890000,'md5','{chart_md5}')
        from library cross join (values ('CPYIMG22','{TEXT}'), ('CPYIMG23','CPYFIG22')) images(child,parent)
        where id={library_id};
        insert into file (library_id,item_key,md5,blob_md5,filename,filesize,mtime,version,blob_key)
        select library_id,key,data->>'md5',data->>'md5','chart.png',{len(chart)},1234567890000,version,'copy-chart.png'
        from object where library_id={library_id} and kind='item' and key in ('CPYIMG22','CPYIMG23');
        commit;
    """)
    return data


def choose(
    page: Page, key: str, destination: str, *, allowed: bool, source: str = "u101"
) -> None:
    page.locator(f'[role="treeitem"][data-key="{source}"]').click()
    page.locator(f'[role="row"][data-key="{key}"]').click()
    page.get_by_role("toolbar", name="items toolbar").get_by_role(
        "button", name="Add To Collection", exact=True
    ).click()
    dialog = page.get_by_role("dialog", name="Select Collection")
    dialog.locator(f'[role="treeitem"][data-key="{destination}"]').click()
    add = dialog.get_by_role("button", name="Add", exact=True)
    if allowed:
        add.click()
    else:
        expect(add).to_be_disabled()
        page.keyboard.press("Escape")
    expect(dialog).to_be_hidden()


def check_file_requests(
    requests: list[Request], api_origin: str, stored: set[str]
) -> None:
    uploads = 0
    downloads = 0
    authorized = set()
    registered = set()
    for request in requests:
        url = request.url.partition("?")[0]
        if url.startswith(STORAGE_ORIGIN + "/"):
            assert not CREDENTIAL_HEADERS.intersection(request.all_headers())
            uploads += request.method == "POST"
            downloads += request.method == "GET"
        elif (
            request.method == "POST"
            and url.startswith(f"{api_url(api_origin)}/")
            and url.endswith("/file")
        ):
            check_write(request)
            headers = request.all_headers()
            fields = parse_qs(request.post_data or "", strict_parsing=True)
            if "upload" in fields:
                assert url in authorized
                registered.add(url)
            else:
                assert headers.get("if-none-match") == "*" and "if-match" not in headers
                authorized.add(url)
    assert registered.isdisjoint(stored)
    assert authorized == registered | stored
    assert uploads == len(registered) == 3
    assert downloads >= uploads


def check_group_denials(page: Page, api_origin: str) -> None:
    writes: list[str] = []

    def record(request: Request) -> None:
        if (
            request.method in {"POST", "PUT", "DELETE", "PATCH"}
            and request.url.startswith(f"{api_url(api_origin)}/")
            and not is_auth_request(request.url)
        ):
            writes.append(request.method)

    def refused(reason: str = "You cannot upload files to this group.") -> None:
        message = page.locator(".messages .message").filter(
            has_text=f"{reason} No items were copied."
        )
        expect(message).to_be_visible()
        message.get_by_role("button").click()
        expect(message).to_be_hidden()
        assert writes == []

    page.on("request", record)
    choose(page, BOOK, "g910", allowed=False)
    choose(page, SOURCE, "g909", allowed=False)
    choose(page, FULL, "g909", allowed=False)
    page.locator('[role="treeitem"][data-key="u101"]').click()
    row = page.locator(f'[role="row"][data-key="{BOOK}"]')
    page.locator(f'[role="row"][data-key="{FULL}"]').click()
    row.click(modifiers=["Control"])
    expect(page.locator('[role="row"][aria-selected="true"]')).to_have_count(2)
    row.drag_to(page.locator('[role="treeitem"][data-key="g909"]'))
    refused()
    choose(page, "CPYNST22", "g909", allowed=True)
    refused()
    late = page.locator('[role="row"][data-key="CPYLATE2"]')
    late.click()
    expect(late).to_have_attribute("aria-selected", "true")
    sql(f"""
        update object set data = data || jsonb_build_object('parentItem', 'CPYLATE2')
        where library_id = (select library_id from personal_libraries where user_id = 101)
        and kind = 'item' and key = '{SOURCE}'
    """)
    late.drag_to(page.locator('[role="treeitem"][data-key="g909"]'))
    refused()
    row.click()
    children = f"{api_url(api_origin)}/users/101/items/{BOOK}/children"
    page.route(children + "**", lambda route: route.fulfill(status=403), times=1)
    with page.expect_response(
        lambda r: (
            r.request.method == "GET"
            and r.url.partition("?")[0] == children
            and r.status == 403
        )
    ):
        row.drag_to(page.locator('[role="treeitem"][data-key="g909"]'))
    refused("Could not check attachments.")
    page.remove_listener("request", record)
    assert (
        sql("""
        select count(*) from object where library_id = 99 and kind = 'item'
        and data->>'title' in ('A book to copy', 'A book with a file', 'A book with a chart', 'A book that changed')
    """)
        == "0"
    )


def download(page: Page, path: str, key: str, content_type: str) -> bytes:
    url = web_get(page, f"{path}/{key}/file/view/url", "include", json_body=False)
    return bytes(
        page.evaluate(
            """async ([url, type]) => {
            const response = await fetch(url, { credentials: "omit", redirect: "error" });
            if(response.status !== 200 || response.headers.get("content-type") !== type) {
                throw new Error("Unexpected file response");
            }
            return Array.from(new Uint8Array(await response.arrayBuffer()));
        }""",
            [url, content_type],
        )
    )


def item_batch(response: Response, path: str) -> list[dict]:
    if response.request.method != "POST" or response.url.partition("?")[0] != path:
        return []
    records = response.request.post_data_json
    assert isinstance(records, list)
    return records


def check_copy(
    page: Page, api_origin: str, *, with_file: bool, archive: bytes = b""
) -> None:
    api = api_url(api_origin)
    source = f"{api}/users/101/items"
    if with_file:
        book, note, group, library = FULL, TEXT, 908, 108
        title, text = (
            "A book with a file",
            '<p>Mixed note<img data-attachment-key="CPYIMG22"><img data-attachment-key="CPYIMG22"></p>',
        )
    else:
        book, note, group, library = BOOK, NOTE, 909, 99
        title, text = "A book to copy", "<p>Copy this note</p>"
    target = f"{api}/groups/{group}/items"

    def source_updated(response: Response) -> bool:
        return any(p.get("key") == note for p in item_batch(response, source))

    saved = set()

    def file_posted(response: Response) -> bool:
        if (
            response.request.method == "POST"
            and response.url.startswith(target + "/")
            and response.url.partition("?")[0].endswith("/file")
        ):
            if not response.ok:
                return True
            if response.status == 204:
                saved.add(response.url.partition("?")[0])
        return len(saved) == 3

    with page.expect_response(source_updated) as updated:
        if with_file:

            def rewritten(r: Response) -> bool:
                return any(
                    "data-attachment-key" in (entry.get("note") or "")
                    and entry["note"] != text
                    for entry in item_batch(r, target)
                )

            with (
                page.expect_response(rewritten) as patched,
                page.expect_response(file_posted) as registered,
            ):
                choose(page, book, f"g{group}", allowed=True)
            assert registered.value.status == 204
            assert patched.value.status == 200 and not patched.value.json()["failed"]
        else:
            choose(page, book, f"g{group}", allowed=True)
    assert updated.value.status == 200 and not updated.value.json()["failed"]
    page.reload()
    page.locator(f'[role="treeitem"][data-key="g{group}"]').click()
    row = page.get_by_role("row").filter(has_text=title)
    expect(row).to_be_visible()
    key = row.get_attribute("data-key")
    assert key and key != book
    copied = web_get(page, f"{target}/{key}", "include")["data"]
    assert copied["title"] == title and copied["itemType"] == "book"
    children = web_get(page, f"{target}/{key}/children", "include")
    [child] = [item["data"] for item in children if item["data"]["itemType"] == "note"]
    if with_file:
        [embedded] = web_get(page, f"{target}/{child['key']}/children", "include")
        attached = embedded["data"]
        assert attached["parentItem"] == child["key"]
        assert attached["linkMode"] == "embedded_image"
        assert attached["key"] != "CPYIMG22"
        assert child["note"] == text.replace("CPYIMG22", attached["key"])
        original_image = web_get(page, f"{source}/CPYIMG22", "include")["data"]
        assert original_image["md5"] == attached["md5"]
        for items, key_name in ((source, "CPYIMG22"), (target, attached["key"])):
            body = download(page, items, key_name, "image/png")
            assert (
                hashlib.md5(body, usedforsecurity=False).hexdigest() == attached["md5"]
            )
    else:
        assert child["note"] == text
    assert child["parentItem"] == key and child["key"] != note
    for original, duplicate in ((book, copied), (note, child)):
        item = web_get(page, f"{source}/{original}", "include")["data"]
        assert (
            item["relations"]["owl:sameAs"]
            == f"http://zotero.org/groups/{group}/items/{duplicate['key']}"
        )
        assert "owl:sameAs" not in duplicate["relations"]
        if original == note:
            assert item["parentItem"] == book and item["note"] == text
        else:
            assert item["title"] == title
    if with_file:
        [file] = [
            item["data"]
            for item in children
            if item["data"].get("filename") == "source.txt"
        ]
        [zipped] = [
            item["data"]
            for item in children
            if item["data"].get("filename") == "text.txt"
        ]
        assert zipped["parentItem"] == key and zipped["key"] != ZIPPED
        original_zip = web_get(page, f"{source}/{ZIPPED}", "include")["data"]
        assert original_zip["parentItem"] == book
        assert "owl:sameAs" not in original_zip["relations"]
        assert original_zip["mtime"] == zipped["mtime"]
        for items, item in ((source, original_zip), (target, zipped)):
            assert (
                item["md5"] == hashlib.md5(ZIP_TEXT, usedforsecurity=False).hexdigest()
            )
            assert download(page, items, item["key"], "application/zip") == archive
        original = web_get(page, f"{source}/{FILE}", "include")["data"]
        assert "owl:sameAs" not in original["relations"], original["relations"]
        assert file["parentItem"] == key and file["key"] != FILE
        assert original["parentItem"] == book
        for items, item in ((source, original), (target, file)):
            assert item["filename"] == "source.txt" and item["md5"] == original["md5"]
            assert download(page, items, item["key"], "text/plain") == PAYLOAD
        assert not sql(
            f"select item_key from pending_uploads where library_id={library}"
        )
    assert len(children) == (3 if with_file else 1)


def check_personal_copy(page: Page, api_origin: str) -> str:
    items = f"{api_url(api_origin)}/users/101/items"
    before = sql(
        "select jsonb_agg(data order by key) from object where library_id=100 and kind='item'"
    )
    with page.expect_response(
        lambda r: (
            r.request.method == "POST"
            and r.url.startswith(items + "/")
            and r.url.partition("?")[0].endswith("/file")
        )
    ) as upload:
        page.locator('[role="treeitem"][data-key="g910"]').click()
        source_row = page.locator('[role="row"][data-key="CPYREV22"]')
        source_row.click()
        expect(
            page.get_by_role("toolbar", name="items toolbar").get_by_role(
                "button", name="Add To Collection", exact=True
            )
        ).to_have_count(0)
        source_row.drag_to(page.locator('[role="treeitem"][data-key="u101"]'))
    assert upload.value.status == 200, upload.value.status
    assert upload.value.json() == {"exists": 1}, upload.value.text()
    page.reload()
    page.locator('[role="treeitem"][data-key="u101"]').click()
    row = page.get_by_role("row").filter(has_text="A group book")
    expect(row).to_be_visible()
    key = row.get_attribute("data-key")
    assert key and key != "CPYREV22"
    data = web_get(page, items + "/" + key, "include")["data"]
    assert (
        data["relations"]["owl:sameAs"] == "http://zotero.org/groups/910/items/CPYREV22"
    )
    children = web_get(page, items + f"/{key}/children", "include")
    assert len(children) == 2
    [note] = [i["data"] for i in children if i["data"]["itemType"] == "note"]
    assert note["note"] == "<p>Group fieldwork</p>"
    assert (
        note["relations"]["owl:sameAs"] == "http://zotero.org/groups/910/items/CPYRNT22"
    )
    [attachment] = [
        i["data"] for i in children if i["data"]["itemType"] == "attachment"
    ]
    assert attachment["parentItem"] == note["parentItem"] == key
    assert "owl:sameAs" not in attachment.get("relations", {})
    assert download(page, items, attachment["key"], "text/plain") == PAYLOAD
    assert (
        sql(
            "select jsonb_agg(data order by key) from object where library_id=100 and kind='item'"
        )
        == before
    )
    stored = upload.value.url.partition("?")[0]
    assert stored == f"{items}/{attachment['key']}/file", stored
    return stored


if __name__ == "__main__":
    api_origin = sys.argv[1]
    personal = int(sql("select library_id from personal_libraries where user_id=101"))
    with sync_playwright() as p, tempfile.TemporaryDirectory() as d:
        browser = launch_browser(p, d)
        fixture = browser.new_page()
        chart = bytes(
            fixture.evaluate("""async () => {
            const canvas=document.createElement('canvas')
            canvas.width=8
            canvas.height=6
            canvas.getContext('2d').fillRect(0,0,8,6)
            const image=await new Promise(resolve=>canvas.toBlob(resolve))
            return Array.from(new Uint8Array(await image.arrayBuffer()))
        }""")
        )
        fixture.close()
        archive = seed(personal, chart)
        page = sign_in_group_user(browser, api_origin, "reader", 101)
        requests: list[Request] = []

        def capture(request: Request) -> None:
            if request.url.startswith(STORAGE_ORIGIN + "/") or request.method == "POST":
                requests.append(request)

        page.on("request", capture)
        check_group_denials(page, api_origin)
        check_copy(page, api_origin, with_file=False)
        check_copy(page, api_origin, with_file=True, archive=archive)
        stored = check_personal_copy(page, api_origin)
        check_file_requests(requests, api_origin, {stored})
        browser.close()
