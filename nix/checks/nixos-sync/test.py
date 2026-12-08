import base64
import hashlib
import json
import shlex
import xml.etree.ElementTree as ET
from urllib.parse import parse_qs, urlencode, urlsplit

base = "http://localhost:8189"
auth = "-H 'Zotero-API-Key: testtoken' -H 'Zotero-API-Version: 3'"
readonly = "-H 'Zotero-API-Key: readonlytoken' -H 'Zotero-API-Version: 3'"
oidc_issuer = "https://id.example.test"
oidc_subject = "owner-subject"
oidc = (
    f"-H 'X-Xotero-OIDC-Issuer: {oidc_issuer}' "
    f"-H 'X-Xotero-OIDC-Subject: {oidc_subject}'"
)


def http_code(args):
    return machine.succeed(f"curl -s -o /dev/null -w '%{{http_code}}' {args}").strip()


psql, restart_xotero = bind_xotero_helpers(machine)


def library_version():
    return machine.succeed(
        f"curl -sf -D - -o /dev/null '{base}/users/1/items?format=versions&since=0' {auth} "
        f"| grep -i last-modified-version | tr -d '\\r' | cut -d' ' -f2"
    ).strip()


def assert_attachment(item_key, expected_md5, expected_body, scratch):
    headers = f"/tmp/{scratch}.headers"
    machine.succeed(
        f"curl -sf -D {headers} -o /dev/null "
        f"{base}/users/1/items/{item_key}/file {auth}"
    )
    machine.succeed(f"grep -iq 'zotero-file-md5: {expected_md5}' {headers}")
    location = machine.succeed(
        f"grep -i '^location:' {headers} | tr -d '\\r' | awk '{{print $2}}'"
    ).strip()
    actual_body = machine.succeed(f"curl -sf '{location}'").strip()
    assert actual_body == expected_body, (expected_body, actual_body)


machine.wait_for_unit("postgresql.service")
machine.wait_for_unit("rustfs.service")
machine.wait_for_open_port(9000)
machine.wait_for_unit("xotero.service")
machine.wait_for_open_port(8189)

machine.succeed("aws s3 mb s3://zotero")

with subtest("the module deploys a working service backed by postgres"):
    assert http_code(f"{base}/keys/current {auth}") == "200"
    machine.succeed(
        f"""curl -sf {base}/keys/current {auth} |
        jq -e '.access.groups == {{
          "all":{{"library":true,"write":true}}
        }}'"""
    )
    machine.succeed(
        f"""curl -sf {base}/keys/current {readonly} |
        jq -e '.access.groups == {{
          "all":{{"library":true,"write":false}}
        }}'"""
    )

with subtest("bootstrap OIDC identity owns the default personal library"):
    assert (
        psql(
            f"""select user_id = 1
                from external_identities
                where issuer = '{oidc_issuer}' and subject = '{oidc_subject}'"""
        )
        == "t"
    )
    assert (
        psql(
            """select count(*) = 1
               from external_identities
               where user_id = 1"""
        )
        == "t"
    )
    assert psql("select library_id from personal_libraries where user_id = 1") == "1"

with subtest("login session hands out the key only after authorization"):
    machine.succeed(f"curl -sf -X POST {base}/keys/sessions -d '{{}}' > /tmp/sess")
    token = machine.succeed("jq -r .sessionToken /tmp/sess").strip()
    login_url = machine.succeed("jq -r .loginURL /tmp/sess").strip()
    assert token and f"session={token}" in login_url, login_url
    machine.succeed(f"curl -sf '{login_url}' | grep -qi 'Authorize'")
    machine.succeed(
        f"curl -sf {base}/keys/sessions/{token} | jq -e '.status == \"pending\"'"
    )
    machine.succeed(f"curl -sf {base}/keys/sessions/{token} | jq -e '.apiKey == null'")
    restart_xotero()
    machine.succeed(
        f"curl -sf {base}/keys/sessions/{token} | jq -e '.status == \"pending\"'"
    )
    assert (
        http_code(
            f"-X POST {base}/login -H 'Origin: https://evil.example' {oidc} -d 'session={token}'"
        )
        == "403"
    )
    rejected_identities = (
        "",
        f"-H 'X-Xotero-OIDC-Issuer: {oidc_issuer}'",
        f"-H 'X-Xotero-OIDC-Subject: {oidc_subject}'",
        (
            f"-H 'X-Xotero-OIDC-Issuer: {oidc_issuer}' "
            f"-H 'X-Xotero-OIDC-Issuer: {oidc_issuer}' "
            f"-H 'X-Xotero-OIDC-Subject: {oidc_subject}'"
        ),
        (
            f"-H 'X-Xotero-OIDC-Issuer: {oidc_issuer}' "
            f"-H 'X-Xotero-OIDC-Subject: {oidc_subject}' "
            f"-H 'X-Xotero-OIDC-Subject: {oidc_subject}'"
        ),
        "-H 'X-Auth-Request-Email: owner@mulatta.io'",
        (
            f"-H 'X-Xotero-OIDC-Issuer: {oidc_issuer}' "
            "-H 'X-Xotero-OIDC-Subject: unknown-subject'"
        ),
        (
            "-H 'X-Xotero-OIDC-Issuer: https://other-id.example.test' "
            f"-H 'X-Xotero-OIDC-Subject: {oidc_subject}'"
        ),
    )
    for identity_headers in rejected_identities:
        assert (
            http_code(f"-X POST {base}/login {identity_headers} -d 'session={token}'")
            == "403"
        )
        machine.succeed(
            f"curl -sf {base}/keys/sessions/{token} "
            "| jq -e '.status == \"pending\" and .apiKey == null'"
        )

    machine.succeed(f"curl -sf -X POST {base}/login {oidc} -d 'session={token}'")
    machine.succeed(f"curl -sf {base}/keys/sessions/{token} > /tmp/completed-session")
    login_key = machine.succeed("jq -r .apiKey /tmp/completed-session").strip()
    assert len(login_key) == 24
    assert set(login_key) <= set("23456789ABCDEFGHIJKLMNPQRSTUVWXYZ"), login_key
    assert login_key != "testtoken"
    machine.succeed(
        'jq -e \'.status == "completed" and .userID == 1 and .username == "xotero"\' '
        "/tmp/completed-session"
    )

    restart_xotero()
    machine.succeed(f"curl -sf {base}/keys/sessions/{token} > /tmp/restarted-session")
    assert machine.succeed("jq -r .apiKey /tmp/restarted-session").strip() == login_key
    machine.succeed(
        'jq -e \'.status == "completed" and .userID == 1 and .username == "xotero"\' '
        "/tmp/restarted-session"
    )
    machine.succeed(
        f"""curl -sf -H 'Zotero-API-Key: {login_key}' {base}/keys/current |
        jq -e '. == {{
          "key":"{login_key}",
          "userID":1,
          "username":"xotero",
          "displayName":"xotero",
          "access":{{
            "user":{{
              "library":true,"files":true,"notes":true,"write":true
            }},
            "groups":{{"all":{{"library":true,"write":true}}}}
          }}
        }}'"""
    )
    assert http_code(f"-X DELETE {base}/keys/sessions/{token}") == "409"

    machine.succeed(
        f"curl -sf -X POST {base}/keys/sessions -d '{{}}' > /tmp/cancel-session"
    )
    cancel_token = machine.succeed("jq -r .sessionToken /tmp/cancel-session").strip()
    assert http_code(f"-X DELETE {base}/keys/sessions/{cancel_token}") == "204"
    machine.succeed(
        f"curl -sf {base}/keys/sessions/{cancel_token} | jq -e '.status == \"cancelled\"'"
    )
    assert http_code(f"-X DELETE {base}/keys/sessions/{cancel_token}") == "409"

with subtest("the login consent endpoint validates the session token"):
    assert http_code(f"{base}/login") == "400"
    assert http_code(f"{base}/login?session=nope") == "404"
    assert http_code(f"-X POST {base}/login {oidc} -d 'session=nope'") == "404"
    assert http_code(f"{base}/keys/sessions/nope") == "404"


def fetch_public(path):
    status = machine.succeed(
        f"curl -sS -D /tmp/public.h -o /tmp/public.b -w '%{{http_code}}' '{base}{path}'"
    )
    return int(status), machine.succeed("cat /tmp/public.h").lower()


def public_json(path):
    status, headers = fetch_public(path)
    assert status == 200 and "content-type: application/json" in headers, (
        path,
        status,
        headers,
    )
    return json.loads(machine.succeed("cat /tmp/public.b"))


with subtest("public metadata and templates follow the pinned schema"):
    status, head = fetch_public("/schema")
    assert status == 200 and "content-type: application/json" in head, (status, head)
    machine.succeed("cmp /tmp/public.b /etc/xotero-test/zotero-schema.json")
    with open(pinned_schema, "rb") as schema_file:
        schema = json.load(schema_file)
    assert f"zotero-schema-version: {schema['version']}" in head, head
    french = schema["locales"]["fr-FR"]

    listed = public_json("/itemTypes?locale=fr")
    assert {"itemType": "book", "localized": french["itemTypes"]["book"]} in listed
    assert {"field": "title", "localized": "Title"} in public_json("/itemFields")
    assert public_json("/creatorFields?locale=fr-FR") == [
        {"field": "firstName", "localized": "First"},
        {"field": "lastName", "localized": "Last"},
        {"field": "name", "localized": "Name"},
    ]
    assert public_json("/itemTypeFields?itemType=book")[0] == {
        "field": "title",
        "localized": "Title",
    }
    assert public_json("/itemTypeCreatorTypes?itemType=book&locale=fr-FR")[0] == {
        "creatorType": "author",
        "localized": french["creatorTypes"]["author"],
    }

    book = public_json("/items/new?itemType=book")
    assert book["itemType"] == "book" and book["title"] == ""
    assert book["creators"] == [
        {"creatorType": "author", "firstName": "", "lastName": ""}
    ]
    assert public_json("/items/new?itemType=note") == {
        "itemType": "note",
        "note": "",
        "tags": [],
        "collections": [],
        "relations": {},
    }
    for mode in ("imported_file", "imported_url", "linked_url"):
        template = public_json(f"/items/new?itemType=attachment&linkMode={mode}")
        assert list(template)[:2] == ["itemType", "linkMode"], mode
        assert template["itemType"] == "attachment" and template["linkMode"] == mode

    highlight = public_json("/items/new?itemType=annotation&annotationType=highlight")
    assert highlight["annotationType"] == "highlight"
    assert highlight["annotationSortIndex"] == "00000|000000|00000"
    assert highlight["annotationPosition"] == {"pageIndex": 0, "rects": []}

    stamp = f"zotero-schema-version: {schema['version']}"
    for args in (f"{base}/users/1/items {auth}", f"{base}/users/1/items"):
        head = machine.succeed(f"curl -sS -o /dev/null -D - {args}").lower()
        assert stamp in head, (args, head)
    for key, expected in (
        ("testtoken", "200"),
        ("readonlytoken", "200"),
        ("nope", "403"),
    ):
        assert http_code(f"-H 'Zotero-API-Key: {key}' {base}/itemTypes") == expected, (
            key
        )

    # dataserver routes before it authenticates, so an unknown path is 404
    # whatever the key, while a known data route still needs one.
    for args in ("", " -H 'Zotero-API-Key: nope'", f" {auth}"):
        assert http_code(f"{base}/itemTypez{args}") == "404", args
        assert http_code(f"{base}/users/1/nothing{args}") == "404", args
    assert http_code(f"{base}/users/1/items") == "403"


with subtest("groups endpoint returns empty upstream listing shapes"):
    machine.succeed(f"curl -sf {base}/users/1/groups {auth} | jq -e '. == []'")
    machine.succeed(
        f"curl -sf '{base}/users/1/groups?format=versions' {auth} | jq -e '. == {{}}'"
    )

with subtest("the api key is required off the bootstrap paths"):
    assert http_code(f"{base}/keys/current -H 'Zotero-API-Version: 3'") == "403"

with subtest("a read-only key reads but cannot write"):
    assert (
        http_code(f"'{base}/users/1/items?format=versions&since=0' {readonly}") == "200"
    )
    machine.succeed(
        f"curl -sf {base}/keys/current {readonly} | jq -e '.access.user.write == null'"
    )
    machine.succeed(
        f"curl -sf {base}/keys/current {auth} | jq -e '.access.user.write == true'"
    )
    assert (
        http_code(
            f"-X POST {base}/users/1/items {readonly} "
            f"-H 'If-Unmodified-Since-Version: 0' "
            f'-d \'[{{"key":"RDNLY222","itemType":"book"}}]\''
        )
        == "403"
    )
    assert (
        http_code(f"-X DELETE '{base}/users/1/items?itemKey=ITEM2223' {readonly}")
        == "403"
    )

with subtest("an item round-trips through write and read"):
    machine.succeed(
        f"curl -sf -X POST {base}/users/1/items {auth} "
        f"-H 'If-Unmodified-Since-Version: 0' "
        f'-d \'[{{"key":"ITEM2223","itemType":"book","title":"t"}}]\' '
        f'| jq -e \'.successful."0".key == "ITEM2223"\''
    )
    machine.succeed(
        f"curl -sf '{base}/users/1/items?format=versions&since=0' {auth} | jq -e '.ITEM2223'"
    )
    machine.succeed(
        f"curl -sf '{base}/users/1/items?itemKey=ITEM2223&format=json' {auth} "
        f"| jq -e '.[0].data.itemType == \"book\"'"
    )

with subtest("a stale write is rejected with 412"):
    assert (
        http_code(
            f"-X POST {base}/users/1/items {auth} "
            f"-H 'If-Unmodified-Since-Version: 0' "
            f'-d \'[{{"key":"ITEMSTAL","itemType":"book"}}]\''
        )
        == "412"
    )

with subtest("an explicit-key write without a version reports a per-object 428"):
    before = library_version()
    machine.succeed(
        f"curl -sf -X POST {base}/users/1/items {auth} "
        f"""-d '[{{"key":"NPRECN22","itemType":"book"}}]' """
        f"""| jq -e '.failed."0".code == 428 and .successful == {{}}'"""
    )
    assert library_version() == before

with subtest("a malformed object key reports a per-object 400"):
    before = library_version()
    bad_key = "HASOABC2"
    machine.succeed(
        f"curl -sf -X POST {base}/users/1/items {auth} "
        f"-H 'If-Unmodified-Since-Version: {before}' "
        f"""-d '[{{"key":"{bad_key}","itemType":"book"}}]' """
        """| jq -e '.failed."0".code == 400 and .successful == {}'"""
    )
    assert library_version() == before
    machine.succeed(
        f"curl -sf '{base}/users/1/items?itemKey={bad_key}&format=json' {auth} "
        "| jq -e '. == []'"
    )

with subtest("an empty batch does not bump the library version"):
    before = library_version()
    machine.succeed(
        f"curl -sf -X POST {base}/users/1/items {auth} "
        f"-H 'If-Unmodified-Since-Version: {before}' -d '[]' | jq -e .successful"
    )
    assert library_version() == before, library_version()

with subtest("attachment data is emitted with linkMode first"):
    machine.succeed(
        f"curl -sf -X POST {base}/users/1/items {auth} "
        f"-H 'If-Unmodified-Since-Version: {library_version()}' "
        f'-d \'[{{"key":"ATTACH22","itemType":"attachment",'
        f'"linkMode":"imported_file","filename":"t.pdf",'
        f'"contentType":"application/pdf"}}]\' | jq -e .successful'
    )
    first_key = machine.succeed(
        f"curl -sf '{base}/users/1/items?itemKey=ATTACH22&format=json' {auth} "
        f"| jq -r '.[0].data | keys_unsorted[0]'"
    ).strip()
    assert first_key == "linkMode", first_key

with subtest("personal attachment metadata has no enclosure before file registration"):
    attachment = f"{base}/users/1/items/ATTACH22"
    item = json.loads(machine.succeed(f"curl -sf {attachment} {auth}"))
    assert "enclosure" not in item["links"], item["links"]

with subtest("an attachment file uploads to S3 and downloads via a presigned URL"):
    md5 = "5d41402abc4b2a76b9719d911017c592"
    token = machine.succeed(
        f"curl -sf -X POST {base}/users/1/items/ATTACH22/file {auth} "
        f"-H 'If-None-Match: *' "
        f"-d 'md5={md5}&filename=t.pdf&filesize=5&mtime=1700000000000' "
        f"| jq -r .uploadKey"
    ).strip()
    assert token and token != "ATTACH22", token
    machine.succeed(
        f"printf hello | curl -sf -X POST {base}/uploads/{token} --data-binary @-"
    )
    item = json.loads(machine.succeed(f"curl -sf {attachment} {auth}"))
    assert "enclosure" not in item["links"], item["links"]
    machine.succeed(
        f"curl -sf -X POST {base}/users/1/items/ATTACH22/file {auth} "
        f"-H 'If-None-Match: *' -d 'upload={token}'"
    )
    assert http_code(f"{base}/users/1/items/ATTACH22/file {auth}") == "302"
    location = machine.succeed(
        f"curl -sf -D /tmp/dlhdr -o /dev/null {base}/users/1/items/ATTACH22/file {auth} "
        f"&& grep -i '^location:' /tmp/dlhdr | tr -d '\\r' | awk '{{print $2}}'"
    ).strip()
    machine.succeed(f"grep -iq 'zotero-file-md5: {md5}' /tmp/dlhdr")
    assert location.split("/", 3)[2] == "127.0.0.1:9000", location
    assert (
        machine.succeed(f"curl -sf -D /tmp/pdf-object-hdr {shlex.quote(location)}")
        == "hello"
    )
    machine.succeed(
        "grep -Eiq '^content-type: application/pdf[[:space:]]*$' /tmp/pdf-object-hdr"
    )

with subtest("registered personal attachments expose enclosures with file access"):
    listing = f"{base}/users/1/items?itemKey=ATTACH22"
    expected = {
        "href": f"{attachment}/file",
        "title": "t.pdf",
        "length": 5,
        "type": "application/pdf",
    }
    item = json.loads(machine.succeed(f"curl -sf {attachment} {auth}"))
    page = json.loads(machine.succeed(f"curl -sf '{listing}' {auth}"))
    assert item["links"]["enclosure"] == expected, item["links"]
    assert [entry["links"]["enclosure"] for entry in page] == [expected], page
    batch = json.loads(
        machine.succeed(f"curl -sf '{base}/users/1/items/top?itemKey=ATTACH22' {auth}")
    )
    assert [entry["links"]["enclosure"] for entry in batch] == [expected], batch
    assert set(batch[0]) == {"key", "version", "data", "links"}, batch

    metadata_key = "attachment-metadata-only"
    metadata_auth = f"-H 'Zotero-API-Key: {metadata_key}' -H 'Zotero-API-Version: 3'"
    key_hash = hashlib.sha256(metadata_key.encode()).hexdigest()
    psql(
        f"""with reader as (
                insert into api_keys (user_id, name, token_hash)
                values (1, 'Attachment metadata reader', decode('{key_hash}', 'hex'))
                returning id
            )
            insert into api_key_user_permissions (api_key_id, library, files)
            select id, true, false from reader"""
    )
    assert http_code(f"{attachment}/file {metadata_auth}") == "403"
    item = json.loads(machine.succeed(f"curl -sf {attachment} {metadata_auth}"))
    page = json.loads(machine.succeed(f"curl -sf '{listing}' {metadata_auth}"))
    batch = json.loads(
        machine.succeed(
            f"curl -sf '{base}/users/1/items/top?itemKey=ATTACH22' {metadata_auth}"
        )
    )
    assert item["key"] == "ATTACH22" and "enclosure" not in item["links"], item
    assert [entry["key"] for entry in page] == ["ATTACH22"], page
    assert "enclosure" not in page[0]["links"], page
    assert batch == [{field: item[field] for field in ("key", "version", "data")}], batch

with subtest("browser attachment URL authorizes direct RustFS range reads"):
    file_path = f"{base}/users/1/items/ATTACH22/file"
    view_path = f"{file_path}/view/url"
    status = machine.succeed(
        f"curl -sS -D /tmp/attachment-view.headers -o /tmp/attachment-view.url "
        f"-w '%{{http_code}}' {view_path} {auth}"
    ).strip()
    assert status == "200", status
    machine.succeed(
        "grep -Eiq '^content-type: text/plain[[:space:]]*$' /tmp/attachment-view.headers"
    )
    machine.succeed(
        "grep -Eiq '^cache-control: no-store[[:space:]]*$' /tmp/attachment-view.headers"
    )
    machine.fail("grep -qi '^location:' /tmp/attachment-view.headers")
    view_url = machine.succeed("cat /tmp/attachment-view.url").strip()
    view = urlsplit(view_url)
    redirect = urlsplit(location)
    assert (view.scheme, view.netloc, view.path) == (
        redirect.scheme,
        redirect.netloc,
        redirect.path,
    )
    query = parse_qs(view.query)
    assert query["X-Amz-Expires"] == parse_qs(redirect.query)["X-Amz-Expires"] == ["120"]
    assert query["X-Amz-Signature"]
    target = shlex.quote(view_url)
    assert (
        machine.succeed(
            f"curl -sf -D /tmp/attachment-range.headers -H 'Range: bytes=0-2' {target} "
            "-w '\\n%{http_code}'"
        )
        == "hel\n206"
    )
    machine.succeed(
        "grep -Eiq '^content-range: bytes 0-2/5[[:space:]]*$' /tmp/attachment-range.headers"
    )
    for header in (
        "content-type: application/pdf",
        "content-length: 3",
        "accept-ranges: bytes",
    ):
        machine.succeed(f"grep -Eiq '^{header}[[:space:]]*$' /tmp/attachment-range.headers")
    received = machine.succeed(
        f"curl -sS -D /tmp/storage-get.headers {target} -w '\\n%{{http_code}}'"
    )
    assert received == "hello\n200"
    for header in ("content-type: application/pdf", "content-length: 5"):
        machine.succeed(f"grep -Eiq '^{header}[[:space:]]*$' /tmp/storage-get.headers")
    assert http_code(f"-I {target}") == "403"
    status = machine.succeed(
        f"curl -sS -H 'Range: bytes=99-100' -D /tmp/storage-error.headers "
        f"-o /tmp/storage-error.xml -w '%{{http_code}}' {target}"
    ).strip()
    assert status == "416"
    machine.succeed(
        "grep -Fqi 'content-type: application/xml' /tmp/storage-error.headers"
    )
    machine.fail("grep -qi '^content-range:' /tmp/storage-error.headers")
    assert (
        ET.fromstring(machine.succeed("cat /tmp/storage-error.xml")).findtext("Code")
        == "InvalidRange"
    )
    assert (
        machine.succeed(
            f"curl -sS -I -o /tmp/attachment-head.headers -w '%{{http_code}}' {file_path} {auth}"
        ).strip()
        == "302"
    )
    machine.succeed(f"grep -iq '^zotero-file-md5: {md5}' /tmp/attachment-head.headers")
    machine.succeed(
        "grep -iq '^location: http://127.0.0.1:9000/' /tmp/attachment-head.headers"
    )
    assert http_code(f"-I {view_path} {auth}") == "200"
    assert http_code(view_path) == "403"
    assert http_code(f"{base}/users/2/items/ATTACH22/file/view/url {auth}") == "403"
    assert http_code(f"{base}/users/1/items/MISSING2/file/view/url {auth}") == "404"
    assert (
        http_code(f"-X PATCH '{file_path}?algorithm=xdelta' {auth} --data-binary delta")
        == "405"
    )

with subtest(
    "a Zotero ZIP attachment preserves original metadata and compressed bytes"
):
    machine.succeed(
        f"curl -sf -X POST {base}/users/1/items {auth} "
        f"-H 'If-Unmodified-Since-Version: {library_version()}' "
        '-d \'[{"key":"ZIPATT22","itemType":"attachment",'
        '"linkMode":"imported_file","contentType":"text/plain"}]\' '
        "| jq -e .successful"
    )
    machine.succeed(
        "printf 'compressed hello' >/tmp/zipped.txt "
        "&& zip -jq /tmp/ZIPATT22.zip /tmp/zipped.txt"
    )
    original_md5 = machine.succeed("md5sum /tmp/zipped.txt | cut -d' ' -f1").strip()
    zip_md5 = machine.succeed("md5sum /tmp/ZIPATT22.zip | cut -d' ' -f1").strip()
    zip_size = machine.succeed("stat -c %s /tmp/ZIPATT22.zip").strip()
    machine.succeed(
        f"curl -sf -X POST {base}/users/1/items/ZIPATT22/file {auth} "
        f"-H 'If-None-Match: *' "
        f"-d 'md5={original_md5}&filename=zipped.txt&filesize={zip_size}"
        f"&mtime=1700000000004&zipMD5={zip_md5}&zipFilename=ZIPATT22.zip' "
        "> /tmp/zip-auth.json"
    )
    machine.succeed("jq -e '.contentType == \"application/zip\"' /tmp/zip-auth.json")
    zip_token = machine.succeed("jq -r .uploadKey /tmp/zip-auth.json").strip()
    machine.succeed(
        f"curl -s -X POST {base}/users/1/items/ZIPATT22/file {auth} "
        f"-H 'If-None-Match: *' "
        f"-d 'md5={original_md5}&filename=zipped.txt&filesize={zip_size}"
        f"&mtime=1700000000004&zipMD5={zip_md5}' "
        "-o /dev/null -w '%{http_code}' | grep -qx 400"
    )
    machine.succeed(
        f"curl -s -X POST {base}/users/1/items/ZIPATT22/file {auth} "
        f"-H 'If-None-Match: *' "
        f"-d 'md5={original_md5}&filename=zipped.txt&filesize={zip_size}"
        "&mtime=1700000000004&zipFilename=ZIPATT22.zip' "
        "-o /dev/null -w '%{http_code}' | grep -qx 400"
    )
    restart_xotero()
    machine.succeed(
        "cp /tmp/ZIPATT22.zip /tmp/corrupt.zip "
        "&& printf X | dd of=/tmp/corrupt.zip bs=1 conv=notrunc"
    )
    machine.fail("cmp -s /tmp/ZIPATT22.zip /tmp/corrupt.zip")
    machine.succeed(
        f"curl -s -X POST {base}/uploads/{zip_token} "
        "--data-binary @/tmp/corrupt.zip -o /dev/null -w '%{http_code}' "
        "| grep -qx 400"
    )
    machine.succeed(
        f"curl -sf -X POST {base}/uploads/{zip_token} --data-binary @/tmp/ZIPATT22.zip"
    )
    restart_xotero()
    machine.succeed(
        f"curl -sf -X POST {base}/users/1/items/ZIPATT22/file {auth} "
        f"-H 'If-None-Match: *' -d 'upload={zip_token}'"
    )
    zip_location = machine.succeed(
        f"curl -sf -D /tmp/ziphdr -o /dev/null "
        f"{base}/users/1/items/ZIPATT22/file {auth} "
        "&& grep -i '^location:' /tmp/ziphdr | tr -d '\\r' | awk '{print $2}'"
    ).strip()
    machine.succeed(f"grep -iq 'zotero-file-md5: {zip_md5}' /tmp/ziphdr")
    machine.succeed(f"grep -iq 'zotero-file-size: {zip_size}' /tmp/ziphdr")
    machine.succeed("grep -iq 'zotero-file-compressed: Yes' /tmp/ziphdr")
    zip_view_url = machine.succeed(
        f"curl -sf {base}/users/1/items/ZIPATT22/file/view/url {auth}"
    ).strip()
    for zip_url in (zip_location, zip_view_url):
        assert parse_qs(urlsplit(zip_url).query)["response-content-type"] == [
            "application/zip"
        ]
        machine.succeed(
            f"curl -sf -D /tmp/zip-object-hdr {shlex.quote(zip_url)} -o /tmp/downloaded.zip"
        )
        machine.succeed(
            "grep -Eiq '^content-type: application/zip[[:space:]]*$' /tmp/zip-object-hdr"
        )
        machine.fail("grep -iq '^content-encoding:' /tmp/zip-object-hdr")
        machine.succeed("cmp /tmp/ZIPATT22.zip /tmp/downloaded.zip")
    assert machine.succeed("unzip -p /tmp/downloaded.zip zipped.txt").strip() == (
        "compressed hello"
    )
    item = json.loads(machine.succeed(f"curl -sf {base}/users/1/items/ZIPATT22 {auth}"))
    assert item["links"]["enclosure"] == {
        "href": f"{base}/users/1/items/ZIPATT22/file",
        "type": "text/plain",
    }, item["links"]
    machine.succeed(
        f"curl -sf '{base}/users/1/items?itemKey=ZIPATT22&format=json' {auth} "
        f'| jq -e \'.[0].data.md5 == "{original_md5}" '
        'and .[0].data.filename == "zipped.txt"\''
    )
    assert (
        psql(
            """select md5 || ':' || blob_md5 || ':' || compressed::text
               from file where library_id = 1 and item_key = 'ZIPATT22'"""
        )
        == f"{original_md5}:{zip_md5}:true"
    )

with subtest("re-authorizing the same file returns exists:1 (dedup)"):
    machine.succeed(
        f"curl -sf -X POST {base}/users/1/items/ATTACH22/file {auth} "
        f"-H 'If-None-Match: *' "
        f"-d 'md5=5d41402abc4b2a76b9719d911017c592&filename=t.pdf&filesize=5&mtime=1700000000000' "
        f"| jq -e '.exists == 1'"
    )

with subtest("an unregistered replacement cannot change the live attachment"):
    old_md5 = "5d41402abc4b2a76b9719d911017c592"
    world_md5 = "7d793037a0760186574b0282f2f435e7"
    abandoned = machine.succeed(
        f"curl -sf -X POST {base}/users/1/items/ATTACH22/file {auth} "
        f"-H 'If-Match: {old_md5}' "
        f"-d 'md5={world_md5}&filename=t.pdf&filesize=5&mtime=1700000000001' "
        f"| jq -r .uploadKey"
    ).strip()
    assert (
        psql(
            f"""select count(*) = 1
                       and bool_and(position('{abandoned}' in row_to_json(p)::text) = 0)
                from pending_uploads p
                where library_id = 1 and item_key = 'ATTACH22'
                  and state = 'authorized'"""
        )
        == "t"
    )

    psql(
        """update pending_uploads set state = 'uploading'
           where library_id = 1 and item_key = 'ATTACH22'"""
    )
    restart_xotero()
    assert (
        psql(
            "select state || ':' || (expires_at = 'infinity'::timestamptz)::text "
            "from pending_uploads where item_key = 'ATTACH22'"
        )
        == "discarded:true"
    )
    assert http_code(f"-X POST {base}/uploads/{abandoned} --data-binary world") == "409"
    assert (
        http_code(
            f"-X POST {base}/users/1/items/ATTACH22/file {auth} -d 'upload={abandoned}'"
        )
        == "400"
    )
    assert_attachment("ATTACH22", old_md5, "hello", "interrupted-candidate-cleanup")
    abandoned = machine.succeed(
        f"curl -sf -X POST {base}/users/1/items/ATTACH22/file {auth} "
        f"-H 'If-Match: {old_md5}' "
        f"-d 'md5={world_md5}&filename=t.pdf&filesize=5&mtime=1700000000001' "
        "| jq -r .uploadKey"
    ).strip()
    machine.succeed(
        f"printf world | curl -sf -X POST {base}/uploads/{abandoned} --data-binary @-"
    )
    assert (
        http_code(f"-X POST {base}/uploads/{abandoned} --data-binary 'world'") == "409"
    )

    assert_attachment("ATTACH22", old_md5, "hello", "replacement-before-restart")

    restart_xotero()
    assert_attachment("ATTACH22", old_md5, "hello", "replacement-after-restart")
    displaced_blob = psql(
        "select blob_key from file where library_id = 1 and item_key = 'ATTACH22'"
    )
    assert (
        http_code(
            f"-X POST {base}/users/1/items/ATTACH22/file {auth} "
            f"-H 'If-Match: {old_md5}' -d 'upload={abandoned}'"
        )
        == "204"
    )
    assert (
        psql(
            """select count(*) from pending_uploads
               where library_id = 1 and item_key = 'ATTACH22'
                 and expires_at <> 'infinity'::timestamptz"""
        )
        == "0"
    )
    assert_attachment("ATTACH22", world_md5, "world", "replacement-registered")
    assert (
        psql(
            f"select state = 'queued' and not_before > clock_timestamp() "
            f"from blob_retirements where blob_key = '{displaced_blob}'"
        )
        == "t"
    )
    machine.succeed(f"aws s3api head-object --bucket zotero --key '{displaced_blob}'")

with subtest("expired upload candidates are deleted before their rows"):
    world_md5 = "7d793037a0760186574b0282f2f435e7"
    trash_md5 = "30639096bfe4ec4b9f17696ef1d02b9f"
    expired_token = machine.succeed(
        f"curl -sf -X POST {base}/users/1/items/ATTACH22/file {auth} "
        f"-H 'If-Match: {world_md5}' "
        f"-d 'md5={trash_md5}&filename=t.pdf&filesize=5&mtime=1700000000002' "
        f"| jq -r .uploadKey"
    ).strip()
    machine.succeed(
        f"printf trash | curl -sf -X POST {base}/uploads/{expired_token} --data-binary @-"
    )
    expired_blob = psql(
        """select blob_key from pending_uploads
           where library_id = 1 and item_key = 'ATTACH22' and state = 'uploaded'"""
    )
    machine.succeed(f"aws s3api head-object --bucket zotero --key '{expired_blob}'")
    psql(
        """update pending_uploads
           set created_at = now() - interval '2 hours',
               expires_at = now() - interval '1 hour'
           where library_id = 1 and item_key = 'ATTACH22' and state = 'uploaded'"""
    )
    restart_xotero()
    assert (
        psql(
            "select count(*) from pending_uploads where expires_at <> 'infinity'::timestamptz"
        )
        == "0"
    )
    machine.fail(f"aws s3api head-object --bucket zotero --key '{expired_blob}'")
    assert_attachment("ATTACH22", world_md5, "world", "expired-candidate-cleanup")
    psql(
        """insert into pending_uploads (
               token_hash, library_id, authorizer_key_hash, bootstrap_user_id,
               item_key, blob_key, md5, upload_md5, filename, filesize, mtime,
               created_at, expires_at
           )
           select decode(lpad(to_hex(i), 64, '0'), 'hex'), 1,
                  decode(repeat('00', 32), 'hex'), 1,
                  'GC' || lpad(i::text, 6, '0'),
                  'libraries/1/uploads/gc-' || i,
                  '00000000000000000000000000000000',
                  '00000000000000000000000000000000', 'gc', 0, 0,
                  now() - interval '2 hours', now() - interval '1 hour'
           from generate_series(1, 33) as i"""
    )
    restart_xotero()
    assert (
        psql(
            "select count(*) from pending_uploads where expires_at <> 'infinity'::timestamptz"
        )
        == "0"
    )

with subtest("serial replacements compare-and-swap the registered md5"):
    world_md5 = "7d793037a0760186574b0282f2f435e7"
    first_md5 = "8b04d5e3775d298e78455efc5ca404d5"
    other_md5 = "795f3202b17cb6bc3d4b771d8c6c9eaf"
    version_before = int(library_version())

    first_token = machine.succeed(
        f"curl -sf -X POST {base}/users/1/items/ATTACH22/file {auth} "
        f"-H 'If-Match: {world_md5}' "
        f"-d 'md5={first_md5}&filename=t.pdf&filesize=5&mtime=1700000000002' "
        f"| jq -r .uploadKey"
    ).strip()
    other_token = machine.succeed(
        f"curl -sf -X POST {base}/users/1/items/ATTACH22/file {auth} "
        f"-H 'If-Match: {world_md5}' "
        f"-d 'md5={other_md5}&filename=t.pdf&filesize=5&mtime=1700000000003' "
        f"| jq -r .uploadKey"
    ).strip()
    machine.succeed(
        f"printf first | curl -sf -X POST {base}/uploads/{first_token} --data-binary @-"
    )
    machine.succeed(
        f"printf other | curl -sf -X POST {base}/uploads/{other_token} --data-binary @-"
    )

    assert (
        http_code(
            f"-X POST {base}/users/1/items/ATTACH22/file {auth} "
            f"-H 'If-Match: {world_md5}' -d 'upload={first_token}'"
        )
        == "204"
    )
    version_after_first = int(library_version())
    assert version_after_first == version_before + 1

    stale_code = machine.succeed(
        f"curl -s -D /tmp/stale-registration.headers -o /dev/null "
        f"-w '%{{http_code}}' -X POST "
        f"{base}/users/1/items/ATTACH22/file {auth} "
        f"-H 'If-Match: {world_md5}' -d 'upload={other_token}'"
    ).strip()
    assert stale_code == "412", stale_code
    machine.succeed(
        "grep -i '^last-modified-version:' /tmp/stale-registration.headers "
        f"| tr -d '\\r' | awk '{{print $2}}' | grep -qx '{version_after_first}'"
    )
    assert int(library_version()) == version_after_first
    assert (
        http_code(
            f"-X POST {base}/users/1/items/ATTACH22/file {auth} "
            f"-H 'If-Match: {world_md5}' -d 'upload={other_token}'"
        )
        == "400"
    )
    assert int(library_version()) == version_after_first
    assert_attachment("ATTACH22", first_md5, "first", "replacement-race-winner")
    machine.succeed(
        f"curl -sf '{base}/users/1/items?itemKey=ATTACH22&format=json' {auth} "
        f'| jq -e \'.[0].data.md5 == "{first_md5}" '
        f"and .[0].data.version == {version_after_first}'"
    )

    # Registration tokens are single-use. Upstream returns 400 after removing
    # a completed upload key.
    assert (
        http_code(
            f"-X POST {base}/users/1/items/ATTACH22/file {auth} "
            f"-H 'If-Match: {world_md5}' -d 'upload={first_token}'"
        )
        == "400"
    )
    assert int(library_version()) == version_after_first

with subtest("a file authorization without a precondition header is 428"):
    assert (
        http_code(
            f"-X POST {base}/users/1/items/ATTACH22/file {auth} "
            f"-d 'md5=deadbeef&filename=t.pdf&filesize=5&mtime=1'"
        )
        == "428"
    )

with subtest("uploading bytes that do not match the declared md5 is rejected"):
    version = library_version()
    psql(
        f"""insert into object (library_id, kind, key, version, data)
            values (1, 'item', 'BADHASH2', {version},
                    '{{"key":"BADHASH2","version":{version},
                       "itemType":"attachment","linkMode":"imported_file",
                       "filename":"b"}}')"""
    )
    bad = machine.succeed(
        f"curl -sf -X POST {base}/users/1/items/BADHASH2/file {auth} "
        f"-H 'If-None-Match: *' -d 'md5=00000000000000000000000000000000&filename=b&filesize=5&mtime=1' "
        f"| jq -r .uploadKey"
    ).strip()
    code = machine.succeed(
        f"printf hello | curl -s -o /dev/null -w '%{{http_code}}' "
        f"-X POST {base}/uploads/{bad} --data-binary @-"
    ).strip()
    assert code == "400", code
    psql("delete from object where library_id = 1 and key = 'BADHASH2'")

with subtest("registering without a prior upload is rejected"):
    version = library_version()
    psql(
        f"""insert into object (library_id, kind, key, version, data)
            values (1, 'item', 'NQUPLQAD', {version},
                    '{{"key":"NQUPLQAD","version":{version},
                       "itemType":"attachment","linkMode":"imported_file",
                       "filename":"n"}}')"""
    )
    tok = machine.succeed(
        f"curl -sf -X POST {base}/users/1/items/NQUPLQAD/file {auth} "
        f"-H 'If-None-Match: *' -d 'md5=5d41402abc4b2a76b9719d911017c592&filename=n&filesize=5&mtime=1' "
        f"| jq -r .uploadKey"
    ).strip()
    assert (
        http_code(
            f"-X POST {base}/users/1/items/NQUPLQAD/file {auth} "
            f"-H 'If-None-Match: *' -d 'upload={tok}'"
        )
        == "400"
    )
    psql("delete from object where library_id = 1 and key = 'NQUPLQAD'")

with subtest("non-alphanumeric keys are rejected from the file endpoint"):
    assert (
        http_code(
            f"-X POST {base}/users/1/items/bad..key/file {auth} "
            f"-H 'If-None-Match: *' -d 'md5=x&filename=t&filesize=1&mtime=1'"
        )
        == "400"
    )

with subtest("annotations round-trip as ordinary items"):
    machine.succeed(
        f"curl -sf -X POST {base}/users/1/items {auth} "
        f"-H 'If-Unmodified-Since-Version: {library_version()}' "
        f'-d \'[{{"key":"ANNQT223","itemType":"annotation",'
        f'"annotationType":"highlight","annotationText":"marked",'
        f'"parentItem":"ATTACH22"}}]\' '
        f'| jq -e \'.successful."0".data.annotationText == "marked"\''
    )
    machine.succeed(
        f"curl -sf '{base}/users/1/items?itemKey=ANNQT223&format=json' {auth} "
        f"| jq -e '.[0].data.annotationType == \"highlight\"'"
    )
    # Like linkMode, annotationType must be emitted first: the client's fromJSON
    # rejects an annotation ("annotationType must be set before other annotation
    # properties") if it sees other annotation* fields first.
    first_key = machine.succeed(
        f"curl -sf '{base}/users/1/items?itemKey=ANNQT223&format=json' {auth} "
        f"| jq -r '.[0].data | keys_unsorted[0]'"
    ).strip()
    assert first_key == "annotationType", first_key

with subtest("full-text content uploads, lists versions, and downloads"):
    version = library_version()
    machine.succeed(
        f"curl -sf -X POST {base}/users/1/fulltext {auth} "
        f"-H 'Content-Type: application/json' "
        f"-H 'If-Unmodified-Since-Version: {version}' "
        f'-d \'[{{"key":"ATTACH22","content":"hello world",'
        f'"indexedChars":11,"totalChars":11,"indexedPages":1,"totalPages":1}}]\' '
        f'| jq -e \'.successful."0".key == "ATTACH22"\''
    )
    machine.succeed(
        f"curl -sf '{base}/users/1/fulltext?format=versions&since=0' {auth} | jq -e '.ATTACH22'"
    )
    item_v = machine.succeed(
        f"curl -sf -D - -o /dev/null '{base}/users/1/items/ATTACH22/fulltext' {auth} "
        f"| grep -i last-modified-version | tr -d '\\r' | cut -d' ' -f2"
    ).strip()
    list_v = machine.succeed(
        f"curl -sf '{base}/users/1/fulltext?format=versions&since=0' {auth} | jq -r '.ATTACH22'"
    ).strip()
    assert item_v == list_v, f"{item_v} != {list_v}"
    machine.succeed(
        f"curl -sf '{base}/users/1/items/ATTACH22/fulltext' {auth} "
        f"| jq -e '.content == \"hello world\" and .totalPages == 1'"
    )

with subtest("stored attachment full-text PUT honors read-only access"):
    item_url = f"{base}/users/1/items/ATTACH22/fulltext"
    assert http_code(f"-X PUT {item_url} {readonly} -d '{{}}'") == "403"
    assert http_code(f"{base}/users/1/items/ATTACH22/file {auth}") == "302"
    assert (
        http_code(
            f"-X PUT {item_url} {auth} -H 'Content-Type: application/json' "
            """-d '{"content":"hello world","indexedPages":1,"totalPages":1}'"""
        )
        == "204"
    )
    machine.succeed(
        f"curl -sf {item_url} {readonly} "
        """| jq -e '. == {"content":"hello world","indexedPages":1,"totalPages":1}'"""
    )

with subtest("a stale full-text write is rejected with 412"):
    batch = """-H 'Content-Type: application/json' -d '[{"key":"ATTACH22","content":"x"}]'"""
    assert (
        http_code(
            f"-X POST {base}/users/1/fulltext {readonly} "
            f"-H 'If-Unmodified-Since-Version: {library_version()}' {batch}"
        )
        == "403"
    )
    assert (
        http_code(
            f"-X POST {base}/users/1/fulltext {auth} "
            f"-H 'If-Unmodified-Since-Version: 0' {batch}"
        )
        == "412"
    )

with subtest("the query API filters, searches, sorts and paginates items"):
    version = library_version()
    machine.succeed(
        f"curl -sf -X POST {base}/users/1/items {auth} "
        f"-H 'If-Unmodified-Since-Version: {version}' "
        f'-d \'[{{"key":"QBQQK223","itemType":"book","title":"Borrow Checker",'
        f'"creators":[{{"lastName":"Klabnik","firstName":"Steve"}}],'
        f'"tags":[{{"tag":"rustlang"}},{{"tag":"systems"}}]}},'
        f'{{"key":"QART2223","itemType":"journalArticle","title":"Unrelated",'
        f'"tags":[{{"tag":"rustlang"}}]}}]\' | jq -e .successful'
    )

    def keys(qs):
        return machine.succeed(
            f"curl -sf '{base}/users/1/items?{qs}' {auth} | jq -r '[.[].key]|sort|join(\",\")'"
        ).strip()

    assert keys("q=borrow") == "QBQQK223", keys("q=borrow")
    assert keys("q=klabnik") == "QBQQK223", keys("q=klabnik")
    assert "QBQQK223" in keys("itemType=book")
    assert "QART2223" not in keys("itemType=book")
    assert "QART2223" in keys("itemType=-book")
    assert keys("tag=rustlang&tag=systems") == "QBQQK223"
    assert keys("tag=rustlang") == "QART2223,QBQQK223"
    assert keys("q=world") == ""
    assert keys("q=world&qmode=everything") == "ATTACH22"

with subtest("the query API reports Total-Results and a next-page Link"):
    headers = machine.succeed(
        f"curl -sf -D - -o /dev/null '{base}/users/1/items?limit=1&sort=title&direction=asc' {auth}"
    ).lower()
    assert "total-results:" in headers, headers
    assert 'rel="next"' in headers, headers
    assert "localhost:8189" in headers, headers

with subtest("a read-only key can drive the query API"):
    assert http_code(f"'{base}/users/1/items?q=borrow' {readonly}") == "200"

with subtest("convenience listings: top, trash, collection items and tags"):
    version = library_version()
    machine.succeed(
        f"curl -sf -X POST {base}/users/1/items {auth} "
        f"-H 'If-Unmodified-Since-Version: {version}' "
        f'-d \'[{{"key":"TQPITEM3","itemType":"book","title":"Shelf Book",'
        f'"collections":["CQLLXXXX"],"tags":[{{"tag":"shelf"}}]}},'
        f'{{"key":"CHILDNQ3","itemType":"note","note":"child","parentItem":"TQPITEM3"}},'
        f'{{"key":"TRASHED3","itemType":"book","title":"Gone","deleted":1}}]\' '
        f"| jq -e .successful"
    )

    def path_keys(p):
        return machine.succeed(
            f"curl -sf '{base}{p}' {auth} | jq -r '[.[].key]|sort|join(\",\")'"
        ).strip()

    top = path_keys("/users/1/items/top")
    assert "TQPITEM3" in top, top
    assert "CHILDNQ3" not in top, top
    assert "TRASHED3" not in top, top
    trash = path_keys("/users/1/items/trash")
    assert trash == "TRASHED3", trash
    assert path_keys("/users/1/collections/CQLLXXXX/items") == "TQPITEM3"
    machine.succeed(
        f"curl -sf {base}/users/1/tags {auth} "
        f"| jq -e '.[] | select(.tag == \"shelf\") | .numItems == 1'"
    )

with subtest("Web Library can load tags for top-level items"):
    request = f"'{base}/users/1/items/top/tags?sort=title&itemQ=Shelf' {auth}"
    assert http_code(request) == "200"
    machine.succeed(
        f"curl -sf {request} | jq -e 'map({{tag, meta}}) == "
        '[{"tag":"shelf","meta":{"type":0,"numItems":1}}]' + "'"
    )

with subtest("top filtering covers parentItem:false and the versions view"):
    version = library_version()
    machine.succeed(
        f"curl -sf -X POST {base}/users/1/items {auth} "
        f"-H 'If-Unmodified-Since-Version: {version}' "
        f'-d \'[{{"key":"TQPFALS3","itemType":"book","title":"pf",'
        f'"parentItem":false}}]\' | jq -e .successful'
    )
    top = machine.succeed(
        f"curl -sf '{base}/users/1/items/top' {auth} | jq -r '[.[].key]|join(\"\\n\")'"
    )
    assert "TQPFALS3" in top, top
    top_v = machine.succeed(
        f"curl -sf '{base}/users/1/items/top?format=versions&since=0' {auth} | jq -e 'has(\"CHILDNQ3\")|not'"
    )
    machine.succeed(
        f"curl -sf '{base}/users/1/items?format=versions&since=0' {auth} | jq -e '.CHILDNQ3'"
    )

with subtest("malformed (non-array) item data does not 500 the query API"):
    version = library_version()
    machine.succeed(
        f"curl -sf -X POST {base}/users/1/items {auth} "
        f"-H 'If-Unmodified-Since-Version: {version}' "
        f'-d \'[{{"key":"MALFQRM3","itemType":"book","title":"weird",'
        f'"creators":"notarray","tags":"x","collections":"y"}}]\' | jq -e .successful'
    )
    assert http_code(f"{base}/users/1/tags {auth}") == "200"
    assert http_code(f"'{base}/users/1/items?q=zzz' {auth}") == "200"
    assert http_code(f"'{base}/users/1/items?q=zzz&qmode=everything' {auth}") == "200"
    assert http_code(f"'{base}/users/1/items?tag=zzz' {auth}") == "200"
    assert http_code(f"{base}/users/1/collections/y/items {auth}") == "200"
    version = library_version()
    machine.succeed(
        f"curl -sf -X POST {base}/users/1/items {auth} "
        f"-H 'If-Unmodified-Since-Version: {version}' "
        f'-d \'[{{"key":"BADTAGS3","itemType":"book","title":"bt",'
        f'"tags":[{{"tag":"good"}},123,"junk"]}}]\' | jq -e .successful'
    )
    machine.succeed(
        f"curl -sf {base}/users/1/tags {auth} "
        f"| jq -e '.[] | select(.tag == \"good\") | .numItems == 1'"
    )

with subtest("Total-Results stays correct past the last page"):

    def total_results(qs):
        return machine.succeed(
            f"curl -sf -D - -o /dev/null '{base}/users/1/items?{qs}' {auth} "
            f"| grep -i total-results | tr -d '\\r' | cut -d' ' -f2"
        ).strip()

    total = total_results("limit=1")
    assert int(total) > 0, total
    assert total_results("limit=1&start=100000") == total, total

with subtest("query API: OR filters, descending sort and includeTrashed"):
    version = library_version()
    machine.succeed(
        f"curl -sf -X POST {base}/users/1/items {auth} "
        f"-H 'If-Unmodified-Since-Version: {version}' "
        f'-d \'[{{"key":"CQVRA223","itemType":"book","title":"Aaa","tags":[{{"tag":"aa"}}]}},'
        f'{{"key":"CQVRB223","itemType":"journalArticle","title":"Bbb","tags":[{{"tag":"bb"}}]}},'
        f'{{"key":"CQVRT223","itemType":"book","title":"Ccc","deleted":1,'
        f'"tags":[{{"tag":"aa"}}]}}]\' | jq -e .successful'
    )

    def first(qs):
        return machine.succeed(
            f"curl -sf '{base}/users/1/items?{qs}' {auth} | jq -r '.[0].key'"
        ).strip()

    def kset(qs):
        return machine.succeed(
            f"curl -sf '{base}/users/1/items?{qs}' {auth} | jq -r '[.[].key]|sort|join(\",\")'"
        ).strip()

    both = kset("tag=aa||bb&itemType=book||journalArticle")
    assert "CQVRA223" in both and "CQVRB223" in both, both
    assert first("tag=aa||bb&sort=title&direction=desc") == "CQVRB223"
    assert first("tag=aa&sort=title&direction=desc&includeTrashed=1") == "CQVRT223"
    assert "CQVRT223" not in kset("tag=aa")

with subtest("sort=date orders by extracted year, not raw freeform text"):
    version = library_version()
    machine.succeed(
        f"curl -sf -X POST {base}/users/1/items {auth} "
        f"-H 'If-Unmodified-Since-Version: {version}' "
        f'-d \'[{{"key":"DATE2QLD","itemType":"book","title":"old","date":"circa 1850",'
        f'"tags":[{{"tag":"era"}}]}},'
        f'{{"key":"DATE2MID","itemType":"book","title":"mid","date":"January 1960",'
        f'"tags":[{{"tag":"era"}}]}},'
        f'{{"key":"DATE2NEW","itemType":"book","title":"new","date":"2020-05-01",'
        f'"tags":[{{"tag":"era"}}]}}]\' | jq -e .successful'
    )
    order = machine.succeed(
        f"curl -sf '{base}/users/1/items?tag=era&sort=date&direction=asc' {auth} "
        f"| jq -r '[.[].key]|join(\",\")'"
    ).strip()
    assert order == "DATE2QLD,DATE2MID,DATE2NEW", order

with subtest("collection top items are served as a plain-text key list"):
    # The sync client fetches collections/<key>/items/top?format=keys when
    # restoring a deleted collection, parsing the body as newline-split keys.
    body = machine.succeed(
        f"curl -sf '{base}/users/1/collections/CQLLXXXX/items/top?format=keys' {auth}"
    ).strip()
    assert body == "TQPITEM3", repr(body)
    headers = machine.succeed(
        f"curl -sf -D - -o /dev/null '{base}/users/1/collections/CQLLXXXX/items/top?format=keys' {auth}"
    ).lower()
    assert "content-type: text/plain" in headers, headers
    assert "last-modified-version:" in headers, headers

with subtest("a versions read with nothing newer returns 200 + empty map, not 304"):
    v = library_version()
    # format=versions reads must NOT 304: the client's getVersions sends no
    # If-Modified-Since-Version header and treats a 304 as "no data", which then
    # mismatches its library-version check and loops the sync forever. Return 200
    # with an empty {} map plus the version header instead.
    for path in [
        f"items?format=versions&since={v}",
        f"items/top?format=versions&since={v}",
        f"collections?format=versions&since={v}",
        f"searches?format=versions&since={v}",
        f"fulltext?format=versions&since={v}",
    ]:
        assert http_code(f"'{base}/users/1/{path}' {auth}") == "200", path
        machine.succeed(f"curl -sf '{base}/users/1/{path}' {auth} | jq -e '. == {{}}'")
    machine.succeed(
        f"curl -sf -D /tmp/empty-versions.headers -o /dev/null "
        f"'{base}/users/1/items?format=versions&since={v}' {auth}"
    )
    machine.succeed(
        f"grep -iq 'last-modified-version: {v}' /tmp/empty-versions.headers"
    )
    # settings still 304s — getSettings sends the If-Modified-Since-Version header
    # and handles a 304 itself.
    assert (
        http_code(f"{base}/users/1/settings -H 'If-Modified-Since-Version: {v}' {auth}")
        == "304"
    )

with subtest("collections round-trip through write, read, versions and delete"):
    machine.succeed(
        f"curl -sf -X POST {base}/users/1/collections {auth} "
        f"-H 'If-Unmodified-Since-Version: {library_version()}' "
        f'-d \'[{{"key":"CQLL2223","name":"Papers"}}]\' '
        f'| jq -e \'.successful."0".key == "CQLL2223"\''
    )
    machine.succeed(
        f"curl -sf '{base}/users/1/collections?collectionKey=CQLL2223&format=json' {auth} "
        f"| jq -e '.[0].data.name == \"Papers\"'"
    )
    machine.succeed(
        f"curl -sf '{base}/users/1/collections?format=versions&since=0' {auth} | jq -e '.CQLL2223'"
    )
    machine.succeed(
        f"curl -sf -X DELETE '{base}/users/1/collections?collectionKey=CQLL2223' {auth} "
        f"-H 'If-Unmodified-Since-Version: {library_version()}'"
    )
    machine.succeed(
        f"curl -sf '{base}/users/1/deleted?since=0' {auth} | jq -e '.collections | index(\"CQLL2223\")'"
    )

with subtest("saved searches round-trip through write, read and delete"):
    machine.succeed(
        f"curl -sf -X POST {base}/users/1/searches {auth} "
        f"-H 'If-Unmodified-Since-Version: {library_version()}' "
        f'-d \'[{{"key":"SRCH2223","name":"Recent","conditions":[]}}]\' '
        f'| jq -e \'.successful."0".key == "SRCH2223"\''
    )
    machine.succeed(
        f"curl -sf '{base}/users/1/searches?searchKey=SRCH2223&format=json' {auth} "
        f"| jq -e '.[0].data.name == \"Recent\"'"
    )
    machine.succeed(
        f"curl -sf -X DELETE '{base}/users/1/searches?searchKey=SRCH2223' {auth} "
        f"-H 'If-Unmodified-Since-Version: {library_version()}'"
    )
    machine.succeed(
        f"curl -sf '{base}/users/1/deleted?since=0' {auth} | jq -e '.searches | index(\"SRCH2223\")'"
    )

with subtest("settings round-trip through write, read and delete"):
    machine.succeed(
        f"curl -sf -X POST {base}/users/1/settings {auth} "
        f"-H 'If-Unmodified-Since-Version: {library_version()}' "
        f'-d \'{{"tagColors":{{"value":[{{"name":"x","color":"#fff"}}]}}}}\' '
    )
    machine.succeed(
        f"curl -sf {base}/users/1/settings {auth} "
        f'| jq -e \'.tagColors.value[0].name == "x" and (.tagColors.version | type == "number")\''
    )
    assert (
        http_code(
            f"-X POST {base}/users/1/settings {auth} "
            f"-H 'If-Unmodified-Since-Version: 0' -d '{{\"k\":{{\"value\":1}}}}'"
        )
        == "412"
    )
    machine.succeed(
        f"curl -sf -X DELETE '{base}/users/1/settings?settingKey=tagColors' {auth} "
        f"-H 'If-Unmodified-Since-Version: {library_version()}'"
    )
    machine.succeed(
        f"curl -sf {base}/users/1/settings {auth} | jq -e '.tagColors == null'"
    )
    machine.succeed(
        f"curl -sf '{base}/users/1/deleted?since=0' {auth} | jq -e '.settings | index(\"tagColors\")'"
    )

with subtest("personal bulk settings accept an omitted version guard"):

    def write_personal_setting(path, method, body, guard):
        data = f"-d {shlex.quote(body)}" if body is not None else ""
        header = (
            f"-H 'If-Unmodified-Since-Version: {guard}'" if guard is not None else ""
        )
        url = shlex.quote(f"{base}{path}")
        return http_code(f"-X {method} {url} {auth} {data} {header}")

    def read_personal_settings_json(path):
        url = shlex.quote(f"{base}{path}")
        return json.loads(machine.succeed(f"curl -sf {url} {auth}"))

    verify_bulk_settings(
        "/users/1",
        write_personal_setting,
        read_personal_settings_json,
        lambda: int(library_version()),
    )

with subtest("deleted tag feed returns tag names as strings"):
    creation = machine.succeed(
        f"curl -sS -w '\\nTASK19_HTTP_STATUS=%{{http_code}}' "
        f"-X POST {base}/users/1/items {auth} "
        f"-H 'If-Unmodified-Since-Version: {library_version()}' "
        f'-d \'[{{"key":"TAGDEL23","itemType":"book","title":"tagged",'
        f'"tags":[{{"tag":"gone-tag"}},{{"tag":"keep-tag"}}]}},'
        f'{{"key":"NTEDEL23","itemType":"note","note":"visible",'
        f'"tags":[{{"tag":"gone-tag"}},{{"tag":"note-only"}}]}},'
        f'{{"key":"ANNDEL23","itemType":"annotation","annotationType":"highlight",'
        f'"annotationText":"visible","tags":[{{"tag":"gone-tag"}}]}},'
        f'{{"key":"DELITM23","itemType":"book","title":"deleted"}}]\''
    ).strip()
    creation_body, creation_status = creation.rsplit("\nTASK19_HTTP_STATUS=", 1)
    assert creation_status == "200", creation
    print("TASK19_CREATE", creation_status, creation_body, flush=True)
    machine.succeed(
        f"printf '%s' {shlex.quote(creation_body)} "
        f'| jq -e \'(.successful | keys | sort) == ["0","1","2","3"] '
        f"and (.failed | length) == 0'"
    )
    notes_writer_token = "task19-nonotes-write"
    notes_writer_hash = machine.succeed(
        f"printf '%s' {shlex.quote(notes_writer_token)} | sha256sum | cut -d' ' -f1"
    ).strip()
    notes_writer_id_output = psql(
        "insert into api_keys (user_id,name,token_hash) "
        f"values (1,'task19 no-notes writer',decode('{notes_writer_hash}','hex')) returning id"
    )
    notes_writer_ids = [
        line for line in notes_writer_id_output.splitlines() if line.isdecimal()
    ]
    assert len(notes_writer_ids) == 1 and int(notes_writer_ids[0]) > 0, (
        notes_writer_id_output
    )
    notes_writer_id = notes_writer_ids[0]
    psql(
        "insert into api_key_user_permissions (api_key_id,library,notes,write,files) "
        f"values ({notes_writer_id},true,false,true,false)"
    )
    notes_writer_auth = (
        f"-H 'Zotero-API-Key: {notes_writer_token}' -H 'Zotero-API-Version: 3'"
    )
    no_notes_items = machine.succeed(
        f"curl -sf '{base}/users/1/items?itemKey=NTEDEL23,ANNDEL23&format=json' "
        f"{notes_writer_auth}"
    ).strip()
    print("TASK19_NO_NOTES_VISIBLE_ITEMS", no_notes_items, flush=True)
    machine.succeed(
        f"printf '%s' {shlex.quote(no_notes_items)} "
        f'| jq -e \'map(.key) == ["ANNDEL23"] '
        f'and .[0].data.tags[0].tag == "gone-tag"\''
    )
    aggregate_before = machine.succeed(
        f"curl -sf {base}/users/1/tags {notes_writer_auth}"
    ).strip()
    print("TASK19_NO_NOTES_AGGREGATE_TAGS_BEFORE", aggregate_before, flush=True)
    machine.succeed(
        f"printf '%s' {shlex.quote(aggregate_before)} "
        f'| jq -e \'any(.[]; .tag == "gone-tag" and .numItems == 3) '
        f'and any(.[]; .tag == "keep-tag" and .numItems == 1) '
        f'and any(.[]; .tag == "note-only" and .numItems == 1)\''
    )
    since = library_version()
    assert int(since) > 0
    stale_tag_status = http_code(
        f"-X DELETE '{base}/users/1/tags?tags=gone-tag' {auth} "
        f"-H 'If-Unmodified-Since-Version: 0'"
    )
    assert stale_tag_status == "412", stale_tag_status
    print("TASK19_STALE_TAG_DELETE", stale_tag_status, "since", since, flush=True)
    tag_status = machine.succeed(
        f"curl -sS -D /tmp/task19-tag-delete.headers -o /dev/null "
        f"-w '%{{http_code}}' -X DELETE '{base}/users/1/tags?tags=gone-tag' "
        f"{notes_writer_auth} "
        f"-H 'If-Unmodified-Since-Version: {since}'"
    ).strip()
    tag_version = machine.succeed(
        "grep -i '^last-modified-version:' /tmp/task19-tag-delete.headers "
        "| tr -d '\\r' | awk '{print $2}'"
    ).strip()
    assert tag_status == "204" and tag_version == str(int(since) + 1), (
        tag_status,
        since,
        tag_version,
    )
    print(
        "TASK19_TAG_DELETE",
        tag_status,
        "before",
        since,
        "after",
        tag_version,
        flush=True,
    )
    no_notes_items_after = machine.succeed(
        f"curl -sf '{base}/users/1/items?itemKey=NTEDEL23,ANNDEL23&format=json' "
        f"{notes_writer_auth}"
    ).strip()
    print("TASK19_NO_NOTES_VISIBLE_ITEMS_AFTER", no_notes_items_after, flush=True)
    machine.succeed(
        f"printf '%s' {shlex.quote(no_notes_items_after)} "
        f'| jq -e \'map(.key) == ["ANNDEL23"] and .[0].data.tags == [] '
        f'and .[0].data.annotationText == "visible"\''
    )
    book = machine.succeed(
        f"curl -sf '{base}/users/1/items?itemKey=TAGDEL23&format=json' {auth}"
    ).strip()
    print("TASK19_BOOK_AFTER_TAG_DELETE", book, flush=True)
    machine.succeed(
        f"printf '%s' {shlex.quote(book)} "
        f'| jq -e \'.[0].data.tags == [{{"tag":"keep-tag"}}]\''
    )
    for key in ("NTEDEL23", "ANNDEL23"):
        item = machine.succeed(
            f"curl -sf '{base}/users/1/items?itemKey={key}&format=json' {auth}"
        ).strip()
        print("TASK19_VISIBLE_ITEM", key, item, flush=True)
        if key == "NTEDEL23":
            machine.succeed(
                f"printf '%s' {shlex.quote(item)} "
                f'| jq -e \'.[0].key == "NTEDEL23" '
                f'and .[0].data.tags == [{{"tag":"note-only"}}] '
                f'and .[0].data.note == "visible"\''
            )
        else:
            machine.succeed(
                f"printf '%s' {shlex.quote(item)} "
                f'| jq -e \'.[0].key == "ANNDEL23" '
                f"and .[0].data.tags == [] "
                f'and .[0].data.annotationText == "visible"\''
            )
    aggregate_tags = machine.succeed(
        f"curl -sf {base}/users/1/tags {notes_writer_auth}"
    ).strip()
    print("TASK19_AGGREGATE_TAGS", aggregate_tags, flush=True)
    machine.succeed(
        f"printf '%s' {shlex.quote(aggregate_tags)} "
        f'| jq -e \'all(.[]; .tag != "gone-tag") '
        f'and any(.[]; .tag == "keep-tag" and .numItems == 1) '
        f'and any(.[]; .tag == "note-only" and .numItems == 1)\''
    )
    delete_since = library_version()
    item_delete_status = machine.succeed(
        f"curl -sS -D /tmp/task19-item-delete.headers -o /dev/null "
        f"-w '%{{http_code}}' -X DELETE '{base}/users/1/items?itemKey=DELITM23' {auth} "
        f"-H 'If-Unmodified-Since-Version: {delete_since}'"
    ).strip()
    item_delete_version = machine.succeed(
        "grep -i '^last-modified-version:' /tmp/task19-item-delete.headers "
        "| tr -d '\\r' | awk '{print $2}'"
    ).strip()
    assert item_delete_status == "204" and item_delete_version == str(
        int(delete_since) + 1
    ), (
        item_delete_status,
        delete_since,
        item_delete_version,
    )
    print(
        "TASK19_ITEM_DELETE",
        item_delete_status,
        "before",
        delete_since,
        "after",
        item_delete_version,
        flush=True,
    )
    deleted_response = machine.succeed(
        f"curl -sS -w '\\nTASK19_HTTP_STATUS=%{{http_code}}' "
        f"'{base}/users/1/deleted?since={since}' {auth}"
    ).strip()
    deleted_feed, deleted_status = deleted_response.rsplit("\nTASK19_HTTP_STATUS=", 1)
    assert deleted_status == "200", deleted_status
    print("TASK19_DELETED_FEED", deleted_status, deleted_feed, flush=True)
    machine.succeed(
        f"printf '%s' {shlex.quote(deleted_feed)} | jq -e '.tags == [\"gone-tag\"]'"
    )
    machine.succeed(
        f"printf '%s' {shlex.quote(deleted_feed)} | jq -e '.items == [\"DELITM23\"]'"
    )
    machine.succeed(
        f"printf '%s' {shlex.quote(deleted_feed)} "
        f"| jq -e '.collections == [] and .searches == [] and .settings == []'"
    )
    machine.succeed(
        f"printf '%s' {shlex.quote(deleted_feed)} "
        f'| jq -e \'.tags == ["gone-tag"] and .items == ["DELITM23"] '
        f"and .collections == [] and .searches == [] and .settings == []'"
    )
    malformed_since = machine.succeed(
        f"curl -sS -w '\\nTASK19_HTTP_STATUS=%{{http_code}}' "
        f"'{base}/users/1/deleted?since=not-a-number' {auth}"
    ).strip()
    malformed_body, malformed_status = malformed_since.rsplit(
        "\nTASK19_HTTP_STATUS=", 1
    )
    assert malformed_status == "200", malformed_status
    print("TASK19_MALFORMED_SINCE", malformed_status, malformed_body, flush=True)
    machine.succeed(
        f"printf '%s' {shlex.quote(malformed_body)} "
        f'| jq -e \'(.tags | index("gone-tag")) != null '
        f'and (.items | index("DELITM23")) != null\''
    )

with subtest("a gzip-compressed write body is decoded"):
    machine.succeed(
        f'printf \'%s\' \'[{{"key":"GZIP2223","itemType":"book","title":"zipped"}}]\' '
        f"| gzip | curl -sf -X POST {base}/users/1/items {auth} "
        f"-H 'If-Unmodified-Since-Version: {library_version()}' "
        f"-H 'Content-Encoding: gzip' --data-binary @- | jq -e .successful"
    )
    machine.succeed(
        f"curl -sf '{base}/users/1/items?itemKey=GZIP2223&format=json' {auth} "
        f"| jq -e '.[0].data.title == \"zipped\"'"
    )

with subtest("PATCH updates items and is gated by the read-only key"):
    machine.succeed(
        f"curl -sf -X PATCH {base}/users/1/items {auth} "
        f"-H 'If-Unmodified-Since-Version: {library_version()}' "
        f'-d \'[{{"key":"GZIP2223","itemType":"book","title":"patched"}}]\' '
        f'| jq -e \'.successful."0".data.title == "patched"\''
    )
    assert (
        http_code(
            f"-X PATCH {base}/users/1/items {readonly} "
            f'-H \'If-Unmodified-Since-Version: 0\' -d \'[{{"key":"X","itemType":"book"}}]\''
        )
        == "403"
    )

with subtest("PATCH merges: a partial update keeps unspecified fields"):
    machine.succeed(
        f"curl -sf -X POST {base}/users/1/items {auth} "
        f"-H 'If-Unmodified-Since-Version: {library_version()}' "
        f'-d \'[{{"key":"MERGEIT2","itemType":"book","title":"orig","tags":[{{"tag":"keep"}}]}}]\' '
        f"| jq -e .successful"
    )
    machine.succeed(
        f"curl -sf -X PATCH {base}/users/1/items {auth} "
        f"-H 'If-Unmodified-Since-Version: {library_version()}' "
        f'-d \'[{{"key":"MERGEIT2","title":"new"}}]\''
    )
    machine.succeed(
        f"curl -sf '{base}/users/1/items?itemKey=MERGEIT2&format=json' {auth} "
        f'| jq -e \'.[0].data.title=="new" and .[0].data.itemType=="book" '
        f'and .[0].data.tags[0].tag=="keep"\''
    )

with subtest("POST also merges: a partial upload keeps unspecified fields"):
    # The sync client uploads only an existing object's changed fields via POST
    # (e.g. just lastRead after opening an attachment). A full replace would drop
    # itemType/linkMode and corrupt the attachment, so POST must merge too.
    machine.succeed(
        f"curl -sf -X POST {base}/users/1/items {auth} "
        f"-H 'If-Unmodified-Since-Version: {library_version()}' "
        f'-d \'[{{"key":"PMERGEAT","itemType":"attachment","linkMode":"imported_file",'
        f'"filename":"f.pdf","contentType":"application/pdf"}}]\' | jq -e .successful'
    )
    machine.succeed(
        f"curl -sf -X POST {base}/users/1/items {auth} "
        f"-H 'If-Unmodified-Since-Version: {library_version()}' "
        f'-d \'[{{"key":"PMERGEAT","lastRead":1700000000,"tags":[]}}]\''
    )
    machine.succeed(
        f"curl -sf '{base}/users/1/items?itemKey=PMERGEAT&format=json' {auth} "
        f'| jq -e \'.[0].data.itemType=="attachment" and .[0].data.linkMode=="imported_file" '
        f'and .[0].data.filename=="f.pdf" and .[0].data.lastRead==1700000000\''
    )

with subtest("deletes are recorded in the deletion log"):
    machine.succeed(
        f"curl -sf -X DELETE '{base}/users/1/items?itemKey=ITEM2223' {auth} "
        f"-H 'If-Unmodified-Since-Version: {library_version()}'"
    )
    machine.succeed(
        f"curl -sf '{base}/users/1/deleted?since=0' {auth} | jq -e '.items | index(\"ITEM2223\")'"
    )

with subtest("request journal keeps routing evidence without secrets or content"):
    form_marker = "XOTERO_JOURNAL_FORM_SECRET_9A6C1D"
    upload_marker = "XOTERO_JOURNAL_UPLOAD_SECRET_7F3C9A"
    json_marker = "XOTERO_JOURNAL_JSON_SECRET_4D8E2B"

    machine.succeed(
        f"curl -sf -X POST {base}/keys/sessions -d '{{}}' > /tmp/journal-session"
    )
    session_token = machine.succeed("jq -r .sessionToken /tmp/journal-session").strip()
    login_url = machine.succeed("jq -r .loginURL /tmp/journal-session").strip()
    machine.succeed(f"curl -sf -o /dev/null '{login_url}'")
    machine.succeed(
        f"curl -sf -o /dev/null -X POST {base}/login {oidc} "
        f"--data-urlencode 'session={session_token}' "
        f"--data-urlencode 'marker={form_marker}'"
    )
    machine.succeed(
        f"curl -sf {base}/keys/sessions/{session_token} | jq -e '.status == \"completed\"'"
    )

    version = library_version()
    psql(
        f"""insert into object (library_id, kind, key, version, data)
            values (1, 'item', 'LOGSEC22', {version},
                    '{{"key":"LOGSEC22","version":{version},
                       "itemType":"attachment","linkMode":"imported_file",
                       "filename":"journal.bin"}}')"""
    )
    upload_token = machine.succeed(
        f"curl -sf -X POST {base}/users/1/items/LOGSEC22/file {auth} "
        f"-H 'If-None-Match: *' "
        f"-d 'md5=3978e97fe9bc4ee5211880f2f0c103db"
        f"&filename=journal.bin&filesize=35&mtime=1700000000010' "
        f"| jq -r .uploadKey"
    ).strip()
    machine.succeed(
        f"printf '%s' '{upload_marker}' | "
        f"curl -sf -X POST {base}/uploads/{upload_token} --data-binary @-"
    )

    machine.succeed(
        f"curl -sf -X POST {base}/users/1/items {auth} "
        f"-H 'Content-Type: application/json' "
        f"-H 'If-Unmodified-Since-Version: {library_version()}' "
        f'--data \'[{{"key":"LGSEC223","itemType":"book",'
        f'"title":"{json_marker}"}}]\' | jq -e .successful'
    )

    machine.succeed("journalctl --sync")
    journal = machine.succeed("journalctl -u xotero.service --no-pager")
    leaked = [
        label
        for label, secret in (
            ("session token", session_token),
            ("upload token", upload_token),
            ("login form", form_marker),
            ("attachment body", upload_marker),
            ("JSON body", json_marker),
            ("API key", "testtoken"),
            ("login API key", login_key),
        )
        if secret in journal
    ]
    assert not leaked, leaked
    leaked_fields = [field for field in ("want_md5", "got_md5") if field in journal]
    assert not leaked_fields, leaked_fields
    journal_lines = journal.splitlines()
    assert any(
        "request" in line
        and "method=POST" in line
        and "path=/users/1/items/LOGSEC22/file" in line
        for line in journal_lines
    )
    assert any(
        "request" in line
        and "method=GET" in line
        and "path=/keys/sessions/{token}" in line
        for line in journal_lines
    )
    assert any(
        "request" in line and "method=POST" in line and "path=/uploads/{token}" in line
        for line in journal_lines
    )

fixture_origin = "https://library.example.test"
listing_key = "listing-fixture-key"
listing_auth = f"-H 'Zotero-API-Key: {listing_key}' -H 'Zotero-API-Version: 3'"
with open(f"{contract_data}/listing-seed.json") as fixture_file:
    listing_seed = json.load(fixture_file)

psql("insert into users (id, username, display_name) values (101, 'alice', 'Alice')")
psql(
    f"insert into library (id, version, kind) values (101, {listing_seed['library_version_start']}, 'personal')"
)
psql("insert into personal_libraries (user_id, library_id) values (101, 101)")
psql(
    f"insert into library (id, version, kind) values (303, {listing_seed['library_version_start']}, 'group')"
)
psql(
    """begin;
       insert into groups (id, library_id, owner_user_id, name)
       values (303, 303, 101, 'Research group');
       insert into group_memberships (group_id, user_id, role) values (303, 101, 'owner');
       commit"""
)
psql(
    f"""insert into api_keys (id, user_id, name, token_hash)
        values (7101, 101, 'listing fixture',
                decode('{hashlib.sha256(listing_key.encode()).hexdigest()}', 'hex'));
        insert into api_key_user_permissions (api_key_id, library, notes, write, files)
        values (7101, true, true, true, true);
        insert into api_key_group_permissions (api_key_id, user_id, group_id, library, write)
        values (7101, 101, 303, true, true)"""
)


def listing_get(url, request_auth=listing_auth):
    machine.succeed("rm -f /tmp/listing.headers /tmp/listing.body")
    status = machine.succeed(
        f"curl -s -g -D /tmp/listing.headers -o /tmp/listing.body -w '%{{http_code}}' "
        f"{shlex.quote(url)} {request_auth}"
    ).strip()
    raw = machine.succeed("base64 -w0 /tmp/listing.headers")
    headers = {}
    for line in base64.b64decode(raw).decode().replace("\r", "").split("\n")[1:]:
        if ":" in line:
            name, value = line.split(":", 1)
            headers[name.strip().lower()] = value.strip()
    body = base64.b64decode(machine.succeed("base64 -w0 /tmp/listing.body")).decode()
    return int(status), headers, body


def seed_historical_listing(library_id):
    version = listing_seed["library_version_start"]
    kinds = {"/collections": "collection", "/searches": "search", "/items": "item"}
    records = {}
    for write in listing_seed["writes"]:
        version += 1
        kind = kinds[write["path_suffix"]]
        for fields in write["body"]:
            key = fields["key"]
            data = records.get((kind, key), {}) | fields | {"version": version}
            records[kind, key] = data
    snapshot = json.dumps([
        {"kind": kind, "key": key, "version": data["version"], "data": data}
        for (kind, key), data in records.items()
    ]).replace("'", "''")
    psql(
        f"""begin;
            insert into object (library_id, kind, key, version, data)
            select {library_id}, kind, key, version, data
            from jsonb_to_recordset('{snapshot}') as record(
                kind text, key text, version bigint, data jsonb
            );
            update library set version = {version} where id = {library_id};
            commit"""
    )


def listing_keys(fmt, body):
    if fmt == "keys":
        return [] if body == "\n" else body.split("\n")[:-1]
    parsed = json.loads(body)
    return [o["key"] for o in parsed] if isinstance(parsed, list) else list(parsed)


listing_sets = (
    [
        f"{o}.{f}"
        for o in (
            "items",
            "items-top",
            "items-trash",
            "item-children",
            "collection-items",
            "collection-items-top",
        )
        for f in ("json", "keys", "versions")
    ]
    + [
        f"{o}.list.{f}"
        for o in ("collections", "searches")
        for f in ("json", "keys", "versions")
    ]
    + [
        "items.stable-page",
        "items.since-refresh",
        "item.get",
        "collection.get",
        "search.get",
        "failure.absent-object",
        "items.selected-details",
        "items.query-title",
        "items.tag-or",
        "items.trash-selected",
        "tags.library",
        "tags.items",
        "tags.top",
        "tags.collection",
        "tags.trash",
        "unsupported.unknown-format",
        "unsupported.atom",
        "unsupported.invalid-sort",
    ]
)


def check_listing_fixtures(scope, suffixes):
    with open(f"{contract_data}/{scope}.json") as fixture_file:
        fixtures = {e["contract"]: e for e in json.load(fixture_file)}
    for suffix in suffixes:
        cid = f"{scope}.{suffix}"
        entry = fixtures[cid]
        request, expected = entry["request"], entry["response"]

        def localize(value):
            return json.loads(json.dumps(value).replace(fixture_origin, base))

        query = urlencode(request["query"], doseq=True)
        status, headers, body = listing_get(f"{base}{request['path']}?{query}")
        assert status == expected["status"], (cid, status, expected["status"], body)
        for name, value in expected["headers"].items():
            assert headers.get(name.lower()) == localize(value), (
                cid,
                name,
                headers.get(name.lower()),
                localize(value),
            )
        for name in ("Link", "Total-Results"):
            if name not in expected["headers"]:
                assert name.lower() not in headers, (cid, name, headers[name.lower()])
        want = localize(expected["body"])
        if isinstance(want, str):
            assert body == want, (cid, body, want)
        else:
            assert json.loads(body) == want, (cid, json.loads(body), want)

        if "sequence" in entry:
            fmt = request["query"].get("format", "json")
            url = f"{base}{request['path']}?" + urlencode(
                {**request["query"], "start": 0}, doseq=True
            )
            seen, link = [], ""
            while url:
                status, headers, body = listing_get(url)
                assert status == 200, (cid, url, status)
                seen += listing_keys(fmt, body)
                link = headers.get("link", "")
                url = next(
                    (
                        part.split(">")[0].lstrip(" <")
                        for part in link.split(", <")
                        if 'rel="next"' in part
                    ),
                    None,
                )
            assert seen == entry["sequence"], (cid, seen, entry["sequence"])
            assert 'rel="next"' not in link, (cid, link)


with subtest("catalog tag exclusions and item type unions match fixtures"):
    records = [
        {
            "key": "NBKK2222",
            "version": 17,
            "itemType": "book",
            "title": "Systems book",
            "dateModified": "2025-01-03T00:00:00Z",
            "tags": [{"tag": "systems", "type": 0}],
        },
        {
            "key": "NJUR2222",
            "version": 16,
            "itemType": "journalArticle",
            "title": "History article",
            "dateModified": "2025-01-02T00:00:00Z",
            "tags": [{"tag": "history", "type": 0}],
        },
        {
            "key": "NATCH222",
            "version": 15,
            "itemType": "attachment",
            "linkMode": "linked_file",
            "title": "Linked attachment",
            "dateModified": "2025-01-01T00:00:00Z",
        },
    ]
    snapshot = json.dumps(records)
    original_version = listing_seed["library_version_start"]
    for scope, library_id in (("personal", 101), ("private-group", 303)):
        psql(
            f"""begin;
                insert into object (library_id, kind, key, version, data)
                select {library_id}, 'item', entry->>'key', (entry->>'version')::bigint, entry
                from jsonb_array_elements('{snapshot}') as seed(entry);
                update library set version = 18 where id = {library_id};
                commit;"""
        )
        try:
            check_listing_fixtures(scope, ("items.tag-negation", "items.types"))
        finally:
            psql(
                f"""begin;
                    delete from object where library_id = {library_id} and kind = 'item'
                      and key in ('NBKK2222', 'NJUR2222', 'NATCH222');
                    update library set version = {original_version} where id = {library_id};
                    commit;"""
            )


with subtest("personal and private-group item PATCH success match fixtures"):
    original_version = listing_seed["library_version_start"]
    for scope, library_id in (("personal", 101), ("private-group", 303)):
        with open(f"{contract_data}/{scope}.json") as fixture_file:
            entry = next(
                item for item in json.load(fixture_file)
                if item["contract"] == f"{scope}.item.patch"
            )
        request, expected = entry["request"], entry["response"]
        assert request["method"] == "PATCH" and not request["query"], request
        key = request["body"]["key"]
        version = request["body"]["version"]
        seed = {"key": key, "version": version, "itemType": "book",
                "title": "Original research", "date": "2024"}
        payload = json.dumps(seed).replace("'", "''")
        psql(
            f"""begin;
                insert into object (library_id, kind, key, version, data)
                values ({library_id}, 'item', '{key}', {version}, '{payload}');
                update library set version = {version} where id = {library_id};
                commit;"""
        )
        try:
            extra_headers = " ".join(
                f"-H {shlex.quote(f'{name}: {value}')}"
                for name, value in request["headers"].items()
                if name.lower() not in {"zotero-api-key", "zotero-api-version"}
            )
            url = f"{base}{request['path']}"
            status, headers, body = listing_get(
                url, f"{listing_auth} -X PATCH {extra_headers} "
                f"--data-binary {shlex.quote(json.dumps(request['body']))}",
            )
            changed_version = expected["headers"]["Last-Modified-Version"]
            assert status == expected["status"] and body == "" and expected["body"] is None, (
                scope, status, body
            )
            assert headers.get("last-modified-version") == changed_version, (scope, headers)
            assert headers.get("content-type") == expected["headers"].get("Content-Type"), headers
            status, headers, body = listing_get(url)
            patched = seed | {"version": int(changed_version), "title": request["body"]["title"]}
            assert status == 200 and headers.get("last-modified-version") == changed_version, (
                scope, status, headers
            )
            assert json.loads(body)["data"] == patched, (scope, body)
            assert psql(
                f"""select version = {changed_version} and not exists (
                        select 1 from deletion
                        where library_id = {library_id} and kind = 'item' and key = '{key}'
                    ) from library where id = {library_id}"""
            ) == "t", scope
        finally:
            psql(
                f"""begin;
                    delete from object where library_id = {library_id}
                      and kind = 'item' and key = '{key}';
                    delete from deletion where library_id = {library_id}
                      and kind = 'item' and key = '{key}';
                    update library set version = {original_version} where id = {library_id};
                    commit;"""
            )


with subtest("personal and private-group item PUT and DELETE success match fixtures"):
    original_version = listing_seed["library_version_start"]
    for scope, library_id in (("personal", 101), ("private-group", 303)):
        with open(f"{contract_data}/{scope}.json") as fixture_file:
            fixtures = {item["contract"]: item for item in json.load(fixture_file)}
        for operation in ("put", "delete"):
            entry = fixtures[f"{scope}.item.{operation}"]
            request, expected = entry["request"], entry["response"]
            assert request["method"] == operation.upper() and not request["query"], request
            key = request["path"].rsplit("/", 1)[1]
            version = int(request["headers"]["If-Unmodified-Since-Version"])
            seed = json.dumps({
                "key": key, "version": version, "itemType": "book",
                "title": "Original research", "abstractNote": "Removed by replacement",
            }).replace("'", "''")
            psql(
                f"""begin;
                    insert into object (library_id, kind, key, version, data) values
                      ({library_id}, 'item', '{key}', {version}, '{seed}'),
                      ({library_id}, 'collection', 'CQLL2222', {version},
                       '{{"key":"CQLL2222","name":"Research"}}');
                    update library set version = {version} where id = {library_id};
                    commit;"""
            )
            try:
                extra_headers = " ".join(
                    f"-H {shlex.quote(f'{name}: {value}')}"
                    for name, value in request["headers"].items()
                    if name.lower() not in {"zotero-api-key", "zotero-api-version"}
                )
                payload = request["body"]
                body_arg = (
                    f"--data-binary {shlex.quote(json.dumps(payload))}"
                    if payload is not None else ""
                )
                status, headers, body = listing_get(
                    f"{base}{request['path']}",
                    f"{listing_auth} -X {request['method']} {extra_headers} {body_arg}",
                )
                assert status == expected["status"] and body == "" and expected["body"] is None, (
                    scope, operation, status, body
                )
                for name in ("Content-Type", "Last-Modified-Version"):
                    assert headers.get(name.lower()) == expected["headers"].get(name), (
                        scope, operation, headers
                    )
                state = json.loads(psql(
                    f"""select jsonb_build_object('library', l.version,
                        'item', o.version, 'data', o.data, 'deleted', d.version)
                        from library l
                        left join object o on o.library_id = l.id
                          and o.kind = 'item' and o.key = '{key}'
                        left join deletion d on d.library_id = l.id
                          and d.kind = 'item' and d.key = '{key}'
                        where l.id = {library_id}"""
                ))
                new_version = int(expected["headers"]["Last-Modified-Version"])
                if operation == "put":
                    assert state == {
                        "library": new_version, "item": new_version,
                        "data": payload | {"version": new_version}, "deleted": None,
                    }, (scope, state)
                else:
                    assert state == {
                        "library": new_version, "item": None, "data": None, "deleted": new_version,
                    }, (scope, state)
            finally:
                psql(
                    f"""begin;
                        delete from object where library_id = {library_id}
                          and ((kind = 'item' and key = '{key}')
                            or (kind = 'collection' and key = 'CQLL2222'));
                        delete from deletion where library_id = {library_id}
                          and kind = 'item' and key = '{key}';
                        update library set version = {original_version} where id = {library_id};
                        commit;"""
                )


def check_named_object_writes(kind, original_fields):
    original_version = listing_seed["library_version_start"]
    for scope, library_id in (("personal", 101), ("private-group", 303)):
        with open(f"{contract_data}/{scope}.json") as fixture_file:
            fixtures = {item["contract"]: item for item in json.load(fixture_file)}
        for operation in ("put", "patch", "delete"):
            entry = fixtures[f"{scope}.{kind}.{operation}"]
            request, expected = entry["request"], entry["response"]
            assert request["method"] == operation.upper() and not request["query"], request
            key = request["path"].rsplit("/", 1)[1]
            version = int(request["headers"]["If-Unmodified-Since-Version"])
            seed_data = {
                "key": key,
                "version": version,
                "name": "Original research",
                **original_fields,
            }
            seed = json.dumps(seed_data).replace("'", "''")
            psql(
                f"""begin;
                    insert into object (library_id, kind, key, version, data) values
                      ({library_id}, '{kind}', '{key}', {version}, '{seed}');
                    update library set version = 18 where id = {library_id};
                    commit;"""
            )
            try:
                extra_headers = " ".join(
                    f"-H {shlex.quote(f'{name}: {value}')}"
                    for name, value in request["headers"].items()
                    if name.lower() not in {"zotero-api-key", "zotero-api-version"}
                )
                payload = request["body"]
                body_arg = (
                    f"--data-binary {shlex.quote(json.dumps(payload))}"
                    if payload is not None else ""
                )
                status, headers, body = listing_get(
                    f"{base}{request['path']}",
                    f"{listing_auth} -X {request['method']} {extra_headers} {body_arg}",
                )
                assert status == expected["status"] and body == "" and expected["body"] is None, (
                    scope, operation, status, body
                )
                for name in ("Content-Type", "Last-Modified-Version"):
                    assert headers.get(name.lower()) == expected["headers"].get(name), (
                        scope, operation, headers
                    )
                state = json.loads(psql(
                    f"""select jsonb_build_object('library', l.version,
                        'object_version', o.version, 'data', o.data, 'deleted', d.version)
                        from library l
                        left join object o on o.library_id = l.id
                          and o.kind = '{kind}' and o.key = '{key}'
                        left join deletion d on d.library_id = l.id
                          and d.kind = '{kind}' and d.key = '{key}'
                        where l.id = {library_id}"""
                ))
                new_version = int(expected["headers"]["Last-Modified-Version"])
                if operation == "put":
                    assert state == {
                        "library": new_version,
                        "object_version": new_version,
                        "data": payload | {"version": new_version},
                        "deleted": None,
                    }, (scope, operation, state)
                elif operation == "patch":
                    patched = seed_data | {
                        "name": payload["name"],
                        "version": new_version,
                    }
                    assert state == {
                        "library": new_version,
                        "object_version": new_version,
                        "data": patched,
                        "deleted": None,
                    }, (scope, operation, state)
                else:
                    assert state == {
                        "library": new_version,
                        "object_version": None,
                        "data": None,
                        "deleted": new_version,
                    }, (scope, operation, state)
            finally:
                psql(
                    f"""begin;
                        delete from object where library_id = {library_id}
                          and kind = '{kind}' and key = '{key}';
                        delete from deletion where library_id = {library_id}
                          and kind = '{kind}' and key = '{key}';
                        update library set version = {original_version} where id = {library_id};
                        commit;"""
                )


with subtest("personal and private-group collection PUT, PATCH, and DELETE success match fixtures"):
    check_named_object_writes("collection", {
        "parentCollection": False,
        "relations": {"dc:relation": "https://example.org/collection"},
        "dateModified": "2025-01-01T00:00:00Z",
    })

with subtest("personal and private-group search PUT, PATCH, and DELETE success match fixtures"):
    check_named_object_writes("search", {
        "conditions": [{"condition": "tag", "operator": "is", "value": "research"}],
    })


def send_setting_fixture(request, credentials):
    extra_headers = " ".join(
        f"-H {shlex.quote(f'{name}: {header_value}')}"
        for name, header_value in request["headers"].items()
        if name.lower() not in {"zotero-api-key", "zotero-api-version"}
    )
    payload = request["body"]
    body_arg = (
        f"-H 'Content-Type:' --data-binary {shlex.quote(json.dumps(payload))}"
        if payload is not None else ""
    )
    query = urlencode(request["query"], doseq=True)
    url = f"{base}{request['path']}"
    if query:
        url = f"{url}?{query}"
    return listing_get(
        url,
        f"{credentials} -X {request['method']} {extra_headers} {body_arg}",
    )


def check_setting_fixture(entry, credentials=listing_auth):
    cid = entry["contract"]
    expected = entry["response"]
    status, headers, body = send_setting_fixture(entry["request"], credentials)
    assert status == expected["status"], (cid, status, body)
    for name in ("Content-Type", "Last-Modified-Version"):
        assert headers.get(name.lower()) == expected["headers"].get(name), (cid, headers)
    actual_body = json.loads(body) if body else None
    assert actual_body == expected["body"], (cid, actual_body)


def setting_state(library_id, key):
    return json.loads(psql(
        f"""select jsonb_build_object('library', l.version,
            'version', s.version, 'value', s.value, 'deleted', d.version)
            from library l
            left join setting s on s.library_id = l.id and s.key = '{key}'
            left join deletion d on d.library_id = l.id
              and d.kind = 'setting' and d.key = '{key}'
            where l.id = {library_id}"""
    ))


with subtest("personal and private-group settings read and single writes match fixtures"):
    original_version = listing_seed["library_version_start"]
    for scope, library_id in (("personal", 101), ("private-group", 303)):
        with open(f"{contract_data}/{scope}.json") as fixture_file:
            fixtures = {item["contract"]: item for item in json.load(fixture_file)}
        original = fixtures[f"{scope}.setting.get"]["response"]["body"]
        value = json.dumps(original["value"]).replace("'", "''")
        version = original["version"]
        read_version = int(fixtures[f"{scope}.settings.read"]["response"]["headers"]["Last-Modified-Version"])
        for suffix, method in (
            ("settings.read", "GET"), ("setting.get", "GET"),
            ("setting.put", "PUT"), ("setting.delete", "DELETE"),
        ):
            cid = f"{scope}.{suffix}"
            entry = fixtures[cid]
            request, expected = entry["request"], entry["response"]
            assert request["method"] == method and not request["query"], request
            starting_version = read_version if method == "GET" else version
            psql(
                f"""begin;
                    insert into setting (library_id, key, version, value)
                    values ({library_id}, 'tagColors', {version}, '{value}');
                    update library set version = {starting_version} where id = {library_id};
                    commit;"""
            )
            try:
                check_setting_fixture(entry)
                state = setting_state(library_id, "tagColors")
                if method == "GET":
                    target = {"library": read_version, **original, "deleted": None}
                elif method == "PUT":
                    written = int(expected["headers"]["Last-Modified-Version"])
                    target = {"library": written, "version": written,
                              "value": request["body"]["value"], "deleted": None}
                else:
                    deleted = int(expected["headers"]["Last-Modified-Version"])
                    target = {"library": deleted, "version": None, "value": None,
                              "deleted": deleted}
                assert state == target, (cid, state)
            finally:
                psql(
                    f"""begin;
                        delete from setting where library_id = {library_id} and key = 'tagColors';
                        delete from deletion where library_id = {library_id}
                          and kind = 'setting' and key = 'tagColors';
                        update library set version = {original_version} where id = {library_id};
                        commit;"""
                )


with subtest("personal and private-group setting rejections match fixtures"):
    member_key = "fixture-member-key"
    member_auth = f"-H 'Zotero-API-Key: {member_key}' -H 'Zotero-API-Version: 3'"
    member_hash = hashlib.sha256(member_key.encode()).hexdigest()
    psql(
        f"""begin;
            insert into group_memberships (group_id, user_id, role) values (303, 1, 'member');
            insert into api_keys (id, user_id, name, token_hash)
            values (7109, 1, 'setting fixture member', decode('{member_hash}', 'hex'));
            insert into api_key_user_permissions (api_key_id, library) values (7109, true);
            insert into api_key_group_permissions (api_key_id, user_id, group_id, library, write)
            values (7109, 1, 303, true, true);
            commit;"""
    )
    original_version = listing_seed["library_version_start"]
    try:
        for scope, library_id in (("personal", 101), ("private-group", 303)):
            with open(f"{contract_data}/{scope}.json") as fixture_file:
                fixtures = {item["contract"]: item for item in json.load(fixture_file)}
            color = fixtures[f"{scope}.setting.get"]["response"]["body"]["value"]
            cases = [
                ("setting-missing", "tagColors", 18, None, None, listing_auth),
                ("setting-stale", "tagColors", 19, 18, color, listing_auth),
            ]
            if scope == "private-group":
                cases.append(
                    ("admin-only-setting", "attachmentRenameTemplate", 18, 17,
                     "{{ creator }}", member_auth)
                )
            for suffix, key, starting_version, setting_version, value, credentials in cases:
                cid = f"{scope}.failure.{suffix}"
                entry = fixtures[cid]
                request = entry["request"]
                assert request["path"].rsplit("/", 1)[1] == key and not request["query"], request
                if setting_version is not None:
                    payload = json.dumps(value).replace("'", "''")
                    psql(
                        f"""insert into setting (library_id, key, version, value)
                            values ({library_id}, '{key}', {setting_version}, '{payload}');"""
                    )
                try:
                    psql(f"update library set version = {starting_version} where id = {library_id}")
                    before = {"library": starting_version, "version": setting_version,
                              "value": value, "deleted": None}
                    assert setting_state(library_id, key) == before, cid
                    check_setting_fixture(entry, credentials)
                    assert setting_state(library_id, key) == before, cid
                finally:
                    psql(
                        f"""begin;
                            delete from setting where library_id = {library_id} and key = '{key}';
                            delete from deletion where library_id = {library_id}
                              and kind = 'setting' and key = '{key}';
                            update library set version = {original_version} where id = {library_id};
                            commit;"""
                    )
    finally:
        psql(
            """begin;
                delete from api_keys where id = 7109;
                delete from group_memberships where group_id = 303 and user_id = 1;
                commit;"""
        )


with subtest("personal and private-group bulk settings record fixture response media types"):
    original_version = listing_seed["library_version_start"]
    for scope, library_id in (("personal", 101), ("private-group", 303)):
        with open(f"{contract_data}/{scope}.json") as fixture_file:
            fixtures = {item["contract"]: item for item in json.load(fixture_file)}
        posted = fixtures[f"{scope}.settings.bulk.post"]["request"]["body"]["tagColors"]
        version, posted_value = posted["version"], posted["value"]
        for suffix, method, seed_value in (
            ("post", "POST", []), ("delete", "DELETE", posted_value),
        ):
            cid = f"{scope}.settings.bulk.{suffix}"
            entry = fixtures[cid]
            request, expected = entry["request"], entry["response"]
            assert request["method"] == method, request
            assert request["query"] == ({"settingKey": "tagColors"} if method == "DELETE" else {}), request
            seed = json.dumps(seed_value).replace("'", "''")
            psql(
                f"""begin;
                    insert into setting (library_id, key, version, value)
                    values ({library_id}, 'tagColors', {version}, '{seed}');
                    update library set version = {version} where id = {library_id};
                    commit;"""
            )
            try:
                status, headers, body = send_setting_fixture(request, listing_auth)
                assert status == expected["status"] == 204 and body == "" and expected["body"] is None, (
                    cid, status, body
                )
                assert headers.get("last-modified-version") == expected["headers"]["Last-Modified-Version"], (
                    cid, headers
                )
                written = int(expected["headers"]["Last-Modified-Version"])
                expected_state = (
                    {"library": written, "version": written, "value": posted_value, "deleted": None}
                    if method == "POST"
                    else {"library": written, "version": None, "value": None, "deleted": written}
                )
                state = setting_state(library_id, "tagColors")
                assert state == expected_state, (cid, state)
                print(
                    "A06_BULK_SETTING_MEDIA " + json.dumps({
                        "contract": cid,
                        "expected": expected["headers"]["Content-Type"],
                        "observed": headers.get("content-type"),
                    }, sort_keys=True),
                    flush=True,
                )
            finally:
                psql(
                    f"""begin;
                        delete from setting where library_id = {library_id} and key = 'tagColors';
                        delete from deletion where library_id = {library_id}
                          and kind = 'setting' and key = 'tagColors';
                        update library set version = {original_version} where id = {library_id};
                        commit;"""
                )


with subtest("personal listings match the 22a fixtures"):
    seed_historical_listing(101)
    check_listing_fixtures("personal", listing_sets)

with subtest("private-group listings match the 22a fixtures"):
    seed_historical_listing(303)
    check_listing_fixtures("private-group", listing_sets)

with subtest("single-item PATCH rejections match the 22a fixtures"):
    def rejection_state(library_id):
        return json.loads(psql(
            f"""select jsonb_build_object(
                    'library', l.version, 'item', o.version, 'data', o.data,
                    'deleted', coalesce(
                        (select jsonb_agg(to_jsonb(d) order by d.kind, d.key)
                         from deletion d where d.library_id = l.id), '[]'::jsonb))
                from library l join object o on o.library_id = l.id
                where l.id = {library_id} and o.kind = 'item' and o.key = 'BQQK2222'"""
        ))

    for scope, library_id in (("personal", 101), ("private-group", 303)):
        with open(f"{contract_data}/{scope}.json") as fixture_file:
            fixtures = {item["contract"]: item for item in json.load(fixture_file)}
        before = rejection_state(library_id)
        assert before["library"] == before["item"] == 18, (scope, before)
        for suffix in ("stale-object", "absent-condition", "malformed-object"):
            cid = f"{scope}.failure.{suffix}"
            entry = fixtures[cid]
            request, expected = entry["request"], entry["response"]
            assert request["method"] == "PATCH" and not request["query"], request
            extra_headers = " ".join(
                f"-H {shlex.quote(f'{name}: {value}')}"
                for name, value in request["headers"].items()
                if name.lower() not in {"zotero-api-key", "zotero-api-version"}
            )
            payload = shlex.quote(json.dumps(request["body"]))
            status, headers, body = listing_get(
                f"{base}{request['path']}",
                f"{listing_auth} -X PATCH {extra_headers} "
                f"-H 'Content-Type: application/json' --data-binary {payload}",
            )
            assert status == expected["status"] and json.loads(body) == expected["body"], (
                cid, status, body
            )
            for name in ("Content-Type", "Last-Modified-Version"):
                assert headers.get(name.lower()) == expected["headers"].get(name), (cid, headers)
            assert rejection_state(library_id) == before, cid


with subtest("tag-and item listings match the 22a fixtures"):
    payload = json.dumps({
        "key": "TAND2222",
        "version": 18,
        "itemType": "book",
        "title": "Both tags",
        "tags": [{"tag": "systems", "type": 0}, {"tag": "history", "type": 0}],
    })
    for scope, library_id in (("personal", 101), ("private-group", 303)):
        psql(
            f"""insert into object (library_id, kind, key, version, data)
                values ({library_id}, 'item', 'TAND2222', 18, '{payload}')"""
        )
        try:
            check_listing_fixtures(scope, ("items.tag-and",))
        finally:
            psql(
                f"""delete from object
                    where library_id = {library_id} and kind = 'item' and key = 'TAND2222'"""
            )


with subtest("filtered item listing baseline records p95 and statement counts"):
    book_rows = [
        item
        for write in listing_seed["writes"]
        if write["path_suffix"] == "/items"
        for item in write["body"]
        if item.get("itemType") == "book" and "Book" in item.get("title", "")
    ]
    filtered_listing_keys = [
        item["key"] for item in sorted(book_rows, key=lambda item: item["title"])
    ]
    filtered_listing_probe = r"""
import json
import math
import os
import re
import subprocess
import time
from urllib.parse import urlencode
from urllib.request import Request, urlopen

headers = {"Zotero-API-Key": "listing-fixture-key", "Zotero-API-Version": "3"}
scopes = (("personal", "/users/101"), ("private-group", "/groups/303"))
limits = (1, 25)
shapes = [(name, path, limit) for name, path in scopes for limit in limits]
expected_keys = EXPECTED_KEYS
samples = {(name, limit): [] for name, path, limit in shapes}

def fetch(name, path, limit):
    params = {"q": "Book", "itemType": "book", "sort": "title",
              "direction": "asc", "limit": limit}
    request = Request(f"http://localhost:8189{path}/items?{urlencode(params)}",
                      headers=headers)
    started = time.perf_counter_ns()
    with urlopen(request, timeout=10) as response:
        status = response.status
        total = response.headers.get("Total-Results")
        body = response.read()
    elapsed = (time.perf_counter_ns() - started) / 1_000_000
    keys = [row["key"] for row in json.loads(body)]
    assert status == 200 and total == str(len(expected_keys)), (name, limit, status, total)
    assert keys == expected_keys[:limit], (name, limit, keys, expected_keys[:limit])
    return elapsed

def set_statement_logging(enabled):
    setting = "set" if enabled else "reset"
    for sql in (f"alter system {setting} log_statement = 'all'"
                if enabled else "alter system reset log_statement",
                "select pg_reload_conf()"):
        subprocess.run(["sudo", "-u", "postgres", "psql", "-v", "ON_ERROR_STOP=1",
                        "-Atc", sql], check=True, stdout=subprocess.DEVNULL)

def journal(*args):
    subprocess.run(["journalctl", "--sync"], check=True)
    return subprocess.check_output(["journalctl", "-u", "postgresql", "-o", "cat",
                                    *args], text=True)

build_id = subprocess.check_output(
    ["systemctl", "show", "xotero.service", "--property=ExecStart", "--value"],
    text=True,
).strip()
print("A01_FILTERED_LISTING_ENV", json.dumps({
    "cpu_count": os.cpu_count(), "load_average": os.getloadavg(),
    "build_id": build_id, "expected_total": len(expected_keys),
}, sort_keys=True), flush=True)

for _ in range(5):
    for shape in shapes:
        fetch(*shape)
for _ in range(30):
    for name, path, limit in shapes:
        samples[name, limit].append(fetch(name, path, limit))

set_statement_logging(True)
try:
    counts = {}
    for name, path, limit in shapes:
        cursor = journal("-n", "1", "--show-cursor").rsplit("-- cursor: ", 1)[1].strip()
        fetch(name, path, limit)
        lines = journal("--after-cursor", cursor).splitlines()
        statements = [line for line in lines
                      if re.search(r"LOG:\s+(?:execute .*:|statement:)", line)]
        assert statements, (name, limit, lines)
        counts[name, limit] = len(statements)
finally:
    set_statement_logging(False)

for name, path in scopes:
    assert counts[name, 1] == counts[name, 25], (name, counts[name, 1], counts[name, 25])
for name, path, limit in shapes:
    times = sorted(samples[name, limit])
    assert len(times) == 30, (name, limit, len(times))
    p95 = times[math.ceil(0.95 * len(times)) - 1]
    print("A01_FILTERED_LISTING", name, "limit", limit, "samples", len(times),
          "http_p95_ms", round(p95, 3), "http_min_ms", round(times[0], 3),
          "http_max_ms", round(times[-1], 3), "postgres_statements",
          counts[name, limit], flush=True)
"""
    filtered_listing_probe = filtered_listing_probe.replace(
        "EXPECTED_KEYS", repr(filtered_listing_keys)
    )
    print(
        machine.succeed(
            "python3 -u -c " + shlex.quote(filtered_listing_probe),
            timeout=180,
        )
    )

with subtest("indexed attachments match the full-text search fixtures"):
    for scope, prefix, library_id, key in (
        ("personal", "/users/101", 101, "FTMAT222"),
        ("private-group", "/groups/303", 303, "FTMAT223"),
    ):
        attachment = json.dumps({
            "key": key,
            "version": 18,
            "itemType": "attachment",
            "linkMode": "linked_file",
            "title": "Indexed document",
            "contentType": "text/plain",
        })
        psql(
            f"""insert into object (library_id, kind, key, version, data)
                values ({library_id}, 'item', '{key}', 18, '{attachment}')"""
        )
        try:
            query = f"{base}{prefix}/items?format=json&q=mathematics&qmode=everything"
            status, headers, body = listing_get(query)
            assert status == 200 and json.loads(body) == [], (prefix, status, body)
            assert headers["total-results"] == "0", headers

            payload = shlex.quote(json.dumps({"content": "notes on mathematics"}))
            assert http_code(
                f"-X PUT {base}{prefix}/items/{key}/fulltext {listing_auth} "
                f"-H 'Content-Type: application/json' --data-binary {payload}"
            ) == "204"
            check_listing_fixtures(scope, ["items.query-fulltext"])
        finally:
            psql(
                f"""begin;
                    delete from fulltext where library_id = {library_id} and item_key = '{key}';
                    delete from object where library_id = {library_id} and kind = 'item' and key = '{key}';
                    update library set version = 18 where id = {library_id};
                    commit;"""
            )


with subtest("personal My Publications listing fixtures"):
    psql(
        """update object set data = data || '{"inPublications":true}'::jsonb
           where library_id = 101 and kind = 'item' and key = 'BQQK2222'"""
    )
    check_listing_fixtures("personal", [
        "publications-top.json", "publications-top.keys", "tags.publications",
    ])
    psql(
        """update object set data = data - 'inPublications'
           where library_id = 101 and kind = 'item' and key = 'BQQK2222'"""
    )

with subtest("personal and private-group item listings respect trash filters"):
    all_keys = {
        item["key"]
        for write in listing_seed["writes"]
        if write["path_suffix"] == "/items"
        for item in write["body"]
    }
    trash_keys = {"TRSH2222"}
    active_keys = all_keys - trash_keys
    for prefix in ("/users/101", "/groups/303"):
        for suffix, expected_keys in (
            ("/items?format=keys", active_keys),
            ("/items?format=keys&includeTrashed=0", active_keys),
            ("/items?format=keys&includeTrashed=1", all_keys),
            ("/items/trash?format=keys&includeTrashed=1", trash_keys),
        ):
            status, headers, body = listing_get(f"{base}{prefix}{suffix}")
            assert status == 200, (prefix, suffix, status)
            assert sorted(listing_keys("keys", body)) == sorted(expected_keys), (
                prefix,
                suffix,
                body,
            )
            assert headers["total-results"] == str(len(expected_keys)), (
                prefix,
                suffix,
                headers,
            )

with subtest(
    "a concurrent item write leaves the in-flight listing and its version consistent"
):
    snapshot_probe = '''
import json
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from urllib.request import Request, urlopen

import psycopg

base, key = sys.argv[1:]


def listing(since):
    request = Request(
        f"{base}/users/101/items?since={since}",
        headers={"Zotero-API-Key": key, "Zotero-API-Version": "3"},
    )
    with urlopen(request, timeout=30) as response:
        assert response.status == 200, response.status
        return (
            int(response.headers["Total-Results"]),
            int(response.headers["Last-Modified-Version"]),
            json.load(response),
        )


old = listing(17)
total, version, [parent] = old
assert (total, version, parent["key"], parent["meta"]["numChildren"]) == (1, 18, "BQQK2222", 1), old

with psycopg.connect("dbname=xotero host=/run/postgresql", autocommit=True) as db:
    with db.transaction():
        db.execute("create schema xotero")
        db.execute("create table xotero.library as select * from public.library")
        db.execute("create table xotero.snapshot_items (like public.object including generated)")
        db.execute("""
            insert into xotero.snapshot_items (library_id, kind, key, version, data)
            select library_id, kind, key, version, data from public.object where library_id = 101
        """)
        db.execute("""
            create view xotero.object as select i.* from xotero.snapshot_items i
            cross join pg_advisory_xact_lock_shared(22022)
        """)
    try:
        with ThreadPoolExecutor(max_workers=1) as client:
            with db.transaction():
                db.execute("select pg_advisory_xact_lock(22022)")
                pending = client.submit(listing, 17)
                deadline = time.monotonic() + 20
                while not db.execute("""
                    select exists (select from pg_locks where locktype = 'advisory' and not granted
                                   and pg_backend_pid() = any(pg_blocking_pids(pid)))
                """).fetchone()[0]:
                    if pending.done():
                        raise AssertionError(("listing bypassed gate", pending.result()))
                    assert time.monotonic() < deadline, "listing did not wait for writer"
                    time.sleep(0.02)
                db.execute("update xotero.library set version = 19 where id = 101")
                db.execute("""
                    insert into xotero.snapshot_items (library_id, kind, key, version, data)
                    values (101, 'item', 'SNAP2222', 19,
                            '{"key":"SNAP2222","version":19,"itemType":"note","parentItem":"BQQK2222"}')
                """)
            first = pending.result()
        assert first == old, (first, old)
        total, version, body = listing(17)
        by_key = {item["key"]: item for item in body}
        assert (total, version, set(by_key)) == (2, 19, {"BQQK2222", "SNAP2222"}), (total, version, body)
        assert by_key["BQQK2222"]["meta"]["numChildren"] == 2, body
        assert by_key["SNAP2222"]["version"] == 19, body
        refresh = listing(first[1])
        assert refresh == (1, 19, [by_key["SNAP2222"]]), refresh
    finally:
        db.execute("drop schema xotero cascade")
'''
    machine.succeed(
        "sudo -u xotero python3 -c " + shlex.join([snapshot_probe, base, listing_key]),
        timeout=60,
    )

with subtest("single object GET and HEAD use the authorized library and object version"):
    object_probe = r'''
import http.client
import json
import socket
import sys
from urllib.parse import urlsplit

address, key = sys.argv[1:]
server = urlsplit(address)
host, port = server.hostname or "", server.port or 0
assert host and port, address
personal = "/users/101"
group = "/groups/303"


def request(path, method="GET", token=key, extra=None, body=None):
    headers = {"Zotero-API-Key": token, "Zotero-API-Version": "3"}
    headers.update(extra or {})
    if method == "HEAD":
        headers.update({"Host": server.netloc, "Connection": "close"})
        fields = "".join(f"{name}: {value}\r\n" for name, value in headers.items())
        with socket.create_connection((host, port), timeout=10) as connection:
            connection.sendall(f"HEAD {path} HTTP/1.1\r\n{fields}\r\n".encode())
            with connection.makefile("rb") as stream:
                status = int(stream.readline().split()[1])
                response_headers = http.client.parse_headers(stream)
                return (
                    status,
                    {k.lower(): v for k, v in response_headers.items()},
                    stream.read(),
                )
    connection = http.client.HTTPConnection(host, port, timeout=10)
    try:
        connection.request(method, path, body, headers)
        response = connection.getresponse()
        return (
            response.status,
            {k.lower(): v for k, v in response.getheaders()},
            response.read(),
        )
    finally:
        connection.close()


path = personal + "/items/BQQK2222"
status, _, body = request(path)
assert status == 200, (path, status, body)
assert json.loads(body)["data"]["title"] == "Private research", body

status, group_headers, group_body = request(group + "/items/BQQK2222")
assert status == 200, (status, group_body)
assert json.loads(group_body)["data"]["title"] == "Private research", group_body
status, library_headers, _ = request(personal + "/items?format=versions")
assert status == 200, status
status, _, body = request(
    personal + "/items",
    "PATCH",
    extra={
        "Content-Type": "application/json",
        "If-Unmodified-Since-Version": library_headers["last-modified-version"],
    },
    body=json.dumps([{"key": "BQQK2222", "title": "Personal research"}]),
)
assert status == 200, (status, body)

for prefix, kind, library_id, title in (
    (personal, "user", 101, "Personal research"),
    (group, "group", 303, "Private research"),
):
    for plural, singular, object_key in (
        ("items", "item", "BQQK2222"),
        ("collections", "collection", "CQLL2222"),
        ("searches", "search", "SRCH2222"),
    ):
        collection = f"{prefix}/{plural}"
        path = f"{collection}/{object_key}"
        status, headers, body = request(path)
        assert status == 200, (path, status, body)
        obj = json.loads(body)
        version = headers["last-modified-version"]
        assert obj["key"] == object_key, obj
        assert obj["version"] == int(version), obj
        assert obj["library"]["id"] == library_id and obj["library"]["type"] == kind, (
            obj
        )
        assert obj["links"]["self"]["href"] == address + path, obj
        assert headers["content-type"] == "application/json", headers
        assert "total-results" not in headers and "link" not in headers, headers
        if plural == "items":
            assert obj["data"]["title"] == title, obj
        if plural == "searches":
            assert "meta" not in obj, obj

        status, batch_headers, body = request(
            f"{collection}?{singular}Key={object_key}"
        )
        assert status == 200, (status, body)
        assert int(batch_headers["last-modified-version"]) >= int(version), (
            batch_headers
        )
        selected = obj if plural == "items" else {
            "key": object_key,
            "version": int(version),
            "data": obj["data"],
        }
        assert json.loads(body) == [selected], body
        status, _, body = request(f"{collection}?limit=100")
        assert status == 200, (status, body)
        assert [entry for entry in json.loads(body) if entry["key"] == object_key] == [
            obj
        ], obj

        status, head, body = request(path, "HEAD")
        assert (status, head["last-modified-version"], head["content-type"], body) == (
            200,
            version,
            headers["content-type"],
            b"",
        ), (path, status, head, body)
        assert "total-results" not in head and "link" not in head, head

        for cursor in (str(int(version) - 1), version, str(int(version) + 1), "invalid"):
            status, fresh, body = request(
                path, extra={"If-Modified-Since-Version": cursor}
            )
            assert (status, fresh["last-modified-version"], json.loads(body)) == (
                200,
                version,
                obj,
            )

        for method in ("GET", "HEAD"):
            status, missing, body = request(
                f"{collection}/MISSING2",
                method,
                extra={"If-Modified-Since-Version": "99999"},
            )
            assert status == 404 and "last-modified-version" not in missing, (
                status,
                missing,
                body,
            )
            assert request(f"{collection}/invalid", method)[0] == 404, path
            assert request(path, method, token="testtoken")[0] == 403, path

status, headers, body = request(group + "/items/BQQK2222")
assert (status, headers["last-modified-version"], body) == (
    200,
    group_headers["last-modified-version"],
    group_body,
)

note = "/users/1/items/NTEDEL23"
status, _, body = request(note, token="testtoken")
assert status == 200 and json.loads(body)["data"]["itemType"] == "note", (status, body)
for method in ("GET", "HEAD"):
    status, headers, body = request(
        note,
        method,
        token="task19-nonotes-write",
        extra={"If-Modified-Since-Version": "99999"},
    )
    assert status == 404 and "last-modified-version" not in headers, (
        status,
        headers,
        body,
    )
'''
    machine.succeed("python3 -c " + shlex.join([object_probe, base, listing_key]))

with subtest(
    "single settings use object versions and isolate personal and group writes"
):

    def setting_request(
        path, method="GET", data=None, version=None, credentials=listing_auth
    ):
        condition = (
            f"-H 'If-Unmodified-Since-Version: {version}'"
            if version is not None
            else ""
        )
        payload = (
            f"--data-binary {shlex.quote(json.dumps(data))}" if data is not None else ""
        )
        status = machine.succeed(
            f"curl -sS -D /tmp/single-setting.headers -o /tmp/single-setting.body "
            f"-w '%{{http_code}}' -X {method} {credentials} {condition} {payload} {base}{path}"
        ).strip()
        headers = machine.succeed("cat /tmp/single-setting.headers")
        modified = next(
            (
                int(line.split(":", 1)[1])
                for line in headers.splitlines()
                if line.lower().startswith("last-modified-version:")
            ),
            None,
        )
        body = machine.succeed("cat /tmp/single-setting.body")
        return int(status), modified, body

    personal = "/users/101/settings"
    group = "/groups/303/settings"
    key = "tagColors"
    personal_setting = f"{personal}/{key}"
    group_setting = f"{group}/{key}"
    personal_colors = [{"name": "personal", "color": "#ff6666"}]
    group_colors = [{"name": "group", "color": "#6666ff"}]

    def seed_setting(path, name, value):
        status, version, _ = setting_request(path)
        assert status == 200, (path, status)
        status, written, _ = setting_request(
            path, "POST", {name: {"value": value}}, version
        )
        assert (status, written) == (204, version + 1), (path, status, written)
        return written

    personal_version = seed_setting(personal, key, personal_colors)
    group_version = seed_setting(group, key, group_colors)
    library = seed_setting(group, "unrelated", True)

    for path, version, value in (
        (personal_setting, personal_version, personal_colors),
        (group_setting, group_version, group_colors),
    ):
        status, modified, body = setting_request(path)
        assert (status, modified) == (200, version), (path, status, modified, body)
        assert json.loads(body) == {"value": value, "version": version}

    for path in (personal, group):
        status, modified, body = setting_request(f"{path}/missing")
        assert (status, modified) == (404, None), (path, status, modified, body)
        assert "error" in json.loads(body), body
    assert setting_request(group_setting, "PUT", {"value": []})[:2] == (428, None)
    assert setting_request(
        group_setting, "PUT", {"value": group_colors, "version": None}
    )[:2] == (428, None)
    for expected in (-1, "-1", "invalid"):
        status, modified, body = setting_request(
            group_setting, "PUT", {"value": group_colors, "version": expected}
        )
        assert (status, modified) == (
            (400, None) if expected == "invalid" else (412, group_version)
        ), (expected, status, modified, body)
    assert setting_request(group_setting, "PUT", {"value": group_colors}, -1)[:2] == (
        412,
        group_version,
    )
    assert setting_request(
        group_setting, "PUT", {"value": [], "version": group_version}, "invalid"
    )[:2] == (400, None)
    assert setting_request(group_setting, "PUT", {"value": []}, group_version - 1)[
        :2
    ] == (412, group_version)
    assert setting_request(
        group_setting, "PUT", {"value": [], "version": group_version}, group_version + 1
    )[:2] == (400, None)
    assert setting_request(group)[:2] == (200, library)

    assert setting_request(
        group_setting, "PUT", {"value": group_colors}, group_version
    )[:2] == (204, library)
    for expected in (str(group_version), None):
        assert setting_request(
            group_setting,
            "PUT",
            {"value": group_colors, "version": expected},
            group_version,
        ) == (204, library, "")
    assert setting_request(group_setting)[:2] == (200, group_version)

    psql(
        "insert into group_memberships (group_id, user_id, role) values (303, 1, 'member')"
    )
    assert setting_request(group_setting, credentials=readonly)[:2] == (
        200,
        group_version,
    )
    protected_setting = f"{group}/attachmentRenameTemplate"
    assert setting_request(protected_setting, "DELETE", credentials=auth)[:2] == (
        404,
        None,
    )
    assert setting_request(protected_setting, "DELETE", credentials=readonly)[0] == 403
    status, modified, body = setting_request(
        protected_setting, "PUT", {"value": "{{ title }}"}, credentials=auth
    )
    assert (status, modified) == (403, None)
    assert "error" in json.loads(body)
    assert setting_request(
        group_setting,
        "PUT",
        {"value": personal_colors, "version": str(group_version)},
        credentials=auth,
    ) == (204, library + 1, "")
    status, modified, body = setting_request(
        group_setting, "PUT", {"value": group_colors}, group_version
    )
    assert (status, modified) == (412, library + 1), (status, modified, body)
    assert "error" in json.loads(body)
    assert setting_request(group)[:2] == (200, library + 1)
    status, modified, body = setting_request(group_setting)
    assert (status, modified, json.loads(body)) == (
        200,
        library + 1,
        {"value": personal_colors, "version": library + 1},
    )

    assert setting_request(group_setting, "DELETE", credentials=readonly)[0] == 403
    assert setting_request(group_setting, "DELETE") == (204, library + 2, "")
    assert setting_request(group_setting, "DELETE")[:2] == (404, None)
    assert setting_request(group_setting)[:2] == (404, None)
    status, modified, body = setting_request(group)
    assert (status, modified) == (200, library + 2)
    assert key not in json.loads(body)
    status, _, body = setting_request(f"/groups/303/deleted?since={library + 1}")
    assert status == 200 and json.loads(body)["settings"] == [key], (status, body)
    status, modified, body = setting_request(personal_setting)
    assert (status, modified, json.loads(body)) == (
        200,
        personal_version,
        {"value": personal_colors, "version": personal_version},
    )

    assert setting_request(group_setting, "PUT", {"value": group_colors}, 1)[0] == 412
    for expected, status in ((-1, 412), ("-1", 412), ("0.5", 404)):
        assert (
            setting_request(
                group_setting, "PUT", {"value": group_colors, "version": expected}
            )[0]
            == status
        )
    assert setting_request(group)[:2] == (200, library + 2)
    create_body = shlex.quote(json.dumps({"value": group_colors}))
    create = (
        "-sS -o /dev/null -w '%{http_code}\n' -X PUT "
        f"--data-binary {create_body} {base}{group_setting}"
    )
    creates = machine.succeed(
        f"curl --parallel --parallel-immediate {listing_auth} {create} "
        f"--next {auth} {create}"
    )
    assert sorted(creates.split()) == ["204", "428"], creates
    status, modified, body = setting_request(group_setting)
    assert (status, modified, json.loads(body)) == (
        200,
        library + 3,
        {"value": group_colors, "version": library + 3},
    )
    status, _, body = setting_request(f"/groups/303/deleted?since={library + 1}")
    assert status == 200 and json.loads(body)["settings"] == [], (status, body)

    status, modified, body = setting_request(
        personal_setting, "PUT", {"value": []}, personal_version - 1
    )
    assert (status, modified) == (412, personal_version), (status, modified, body)
    assert "error" in json.loads(body), body
    status, modified, body = setting_request(personal_setting)
    assert (status, modified, json.loads(body)) == (
        200,
        personal_version,
        {"value": personal_colors, "version": personal_version},
    )
    assert setting_request(
        personal_setting, "PUT", {"value": []}, personal_version
    ) == (204, personal_version + 1, "")
    assert setting_request(personal_setting, "DELETE") == (
        204,
        personal_version + 2,
        "",
    )
    assert setting_request(
        personal_setting, "PUT", {"value": personal_colors, "version": None}, -1
    ) == (204, personal_version + 3, "")
    assert setting_request(personal_setting, "DELETE", version="invalid") == (
        204,
        personal_version + 4,
        "",
    )
    assert setting_request(group_setting)[:2] == (200, library + 3)
    protected_version = library + 4
    assert setting_request(
        protected_setting, "PUT", {"value": "{{ title }}", "version": 0}
    ) == (204, protected_version, "")
    assert setting_request(protected_setting, "DELETE", credentials=auth)[:2] == (
        403,
        None,
    )
    assert setting_request(protected_setting)[:2] == (200, protected_version)
    assert setting_request(group)[:2] == (200, protected_version)
    assert setting_request(protected_setting, "DELETE") == (
        204,
        protected_version + 1,
        "",
    )
    psql("delete from group_memberships where group_id = 303 and user_id = 1")

with subtest(
    "attachment full-text PUT and index status in personal and group libraries"
):
    for prefix, library_id, content in (
        ("/users/101", 101, "personal wombat"),
        ("/groups/303", 303, "group wombat"),
    ):
        version = int(psql(f"select version from library where id = {library_id}"))
        machine.succeed(
            f"curl -sf -X POST {base}{prefix}/items {listing_auth} "
            f"-H 'If-Unmodified-Since-Version: {version}' "
            """-d '[{"key":"FULTXT22","itemType":"attachment","linkMode":"linked_file"}]' """
            """| jq -e '.successful."0".key == "FULTXT22"'"""
        )
        version += 1
        item_url = f"{base}{prefix}/items/FULTXT22/fulltext"
        index_url = f"{base}{prefix}/fulltext/index"
        assert listing_get(item_url)[0] == 404
        status, _, body = listing_get(index_url)
        assert status == 200 and json.loads(body) == {"status": "indexed"}
        machine.succeed(
            f"curl -sf -X POST {base}{prefix}/fulltext {listing_auth} "
            f"-H 'Content-Type: application/json' "
            f"-H 'If-Unmodified-Since-Version: {version}' "
            """-d '[{"key":"FULTXT22","content":"previous document","indexedPages":1}]' """
            """| jq -e '.successful."0" == {"key":"FULTXT22"} and .failed == {}'"""
        )
        version += 1
        versions_url = f"{base}{prefix}/fulltext?format=versions&since={version}"
        payload = {
            "content": content,
            "indexedChars": len(content),
            "totalChars": len(content),
        }
        put_data = (
            f"-H 'Content-Type: application/json' -d {shlex.quote(json.dumps(payload))}"
        )
        response = (
            machine.succeed(
                f"curl -sS -D - -o /dev/null -w '%{{size_download}}' "
                f"-X PUT {item_url} {listing_auth} {put_data}"
            )
            .lower()
            .splitlines()
        )
        assert response[0].split()[1] == "204", (prefix, response)
        assert f"last-modified-version: {version + 1}" in response, response
        assert response[-1] == "0", response

        def assert_fulltext_version(url, expected_version):
            status, headers, body = listing_get(url)
            assert status == 200
            assert headers["last-modified-version"] == str(expected_version)
            assert json.loads(body) == {"FULTXT22": expected_version}

        assert_fulltext_version(versions_url, version + 1)
        status, headers, body = listing_get(item_url)
        assert status == 200
        assert headers["last-modified-version"] == str(version + 1)
        assert json.loads(body) == payload, body
        status, headers, body = listing_get(index_url)
        assert status == 200 and json.loads(body) == {"status": "indexed"}
        assert "last-modified-version" not in headers
        status, _, body = listing_get(
            f"{base}{prefix}/items?q=wombat&qmode=everything&format=keys"
        )
        assert status == 200 and body.strip() == "FULTXT22"

        for mode, expected in (("titleCreatorYear", []), ("everything", ["FULTXT22"])):
            status, headers, body = listing_get(
                f"{base}{prefix}/items?itemKey=FULTXT22&q=wombat&qmode={mode}&format=json"
            )
            assert status == 200, (prefix, mode, status, body)
            assert headers["last-modified-version"] == str(version + 1), headers
            assert headers["total-results"] == str(len(expected)), headers
            assert listing_keys("json", body) == expected, (mode, body)

        for key in ("MISS2222", "BQQK2222", "LINK2222"):
            target = f"{base}{prefix}/items/{key}/fulltext"
            assert listing_get(target)[0] == 404, key
            assert http_code(f"-X PUT {target} {listing_auth} {put_data}") == "404", key
            assert http_code(f"-X PUT {target} {listing_auth} -d '{{}}'") == "404", key
        assert http_code(f"-X PUT {item_url} {auth} {put_data}") == "403"
        assert http_code(f"-X PUT {item_url} {listing_auth} -d '{{}}'") == "400"
        assert (
            http_code(
                f"-X PUT {item_url} {listing_auth} -H 'Content-Type: application/json' -d '[]'"
            )
            == "400"
        )
        assert http_code(f"{index_url} {auth}") == "403"
        assert_fulltext_version(versions_url, version + 1)
        for sent, expected in (("", ""), (123, "123")):
            scalar_payload = json.dumps(
                {"content": sent, "indexedChars": 0, "totalPages": 0}
            )
            assert (
                http_code(
                    f"-X PUT {item_url} {listing_auth} -H 'Content-Type: application/json' "
                    f"-d {shlex.quote(scalar_payload)}"
                )
                == "204"
            )
            status, _, body = listing_get(item_url)
            assert status == 200 and json.loads(body) == {"content": expected}, body

with subtest("deleting and recreating attachments does not restore full text"):
    for prefix, library_id in (("/users/101", 101), ("/groups/303", 303)):
        items_url = f"{base}{prefix}/items"
        item_url = f"{items_url}/FTDEL222/fulltext"
        index_url = f"{base}{prefix}/fulltext/index"
        versions_url = f"{base}{prefix}/fulltext?format=versions&since=0"
        query_url = f"{items_url}?q=platypus&qmode=everything&format=keys"
        create_data = """-d '[{"key":"FTDEL222","itemType":"attachment","linkMode":"linked_file"}]'"""
        version = int(psql(f"select version from library where id = {library_id}"))
        assert (
            http_code(
                f"-X POST {items_url} {listing_auth} {create_data} "
                f"-H 'If-Unmodified-Since-Version: {version}'"
            )
            == "200"
        )
        assert (
            http_code(
                f"-X PUT {item_url} {listing_auth} -H 'Content-Type: application/json' "
                """-d '{"content":"platypus"}'"""
            )
            == "204"
        )
        version += 2
        assert listing_get(query_url)[2].strip() == "FTDEL222"
        delete_url = f"{items_url}?itemKey=FTDEL222"
        assert (
            http_code(
                f"-X DELETE {delete_url} {auth} -H 'If-Unmodified-Since-Version: {version}'"
            )
            == "403"
        )
        assert (
            http_code(
                f"-X DELETE {delete_url} {listing_auth} "
                f"-H 'If-Unmodified-Since-Version: {version - 1}'"
            )
            == "412"
        )
        status, headers, body = listing_get(item_url)
        assert status == 200 and json.loads(body)["content"] == "platypus", body
        assert headers["last-modified-version"] == str(version)
        assert (
            http_code(
                f"-X DELETE {delete_url} {listing_auth} "
                f"-H 'If-Unmodified-Since-Version: {version}'"
            )
            == "204"
        )
        assert listing_get(query_url)[2].strip() == ""
        status, _, body = listing_get(index_url)
        assert status == 200 and json.loads(body) == {"status": "indexed"}, body
        assert listing_get(item_url)[0] == 404
        assert "FTDEL222" not in json.loads(listing_get(versions_url)[2])
        assert (
            psql(
                f"select count(*) from fulltext where library_id = {library_id} "
                "and item_key = 'FTDEL222'"
            )
            == "0"
        )
        assert (
            http_code(
                f"-X POST {items_url} {listing_auth} {create_data} "
                f"-H 'If-Unmodified-Since-Version: {version + 1}'"
            )
            == "200"
        )
        assert listing_get(item_url)[0] == 404
        assert listing_get(query_url)[2].strip() == ""

with subtest("legacy orphan full text is hidden and cannot attach to new items"):
    psql(
        """insert into fulltext (library_id, item_key, content, version)
           values (303, 'QRPHAN22', 'orphaned text', 1)"""
    )
    status, _, body = listing_get(f"{base}/groups/303/fulltext/index")
    assert status == 200
    assert json.loads(body) == {"status": "indexed"}, body
    items_url = f"{base}/groups/303/items"
    item_url = f"{items_url}/QRPHAN22/fulltext"
    query_url = f"{items_url}?q=orphaned&qmode=everything&format=keys"
    versions_url = f"{base}/groups/303/fulltext?format=versions&since=0"
    assert listing_get(item_url)[0] == 404
    assert "QRPHAN22" not in json.loads(listing_get(versions_url)[2])
    assert listing_get(query_url)[2].strip() == ""
    version = int(psql("select version from library where id = 303"))
    batch = (
        f"-X POST {base}/groups/303/fulltext {listing_auth} "
        "-H 'Content-Type: application/json' "
        """-d '[{"key":"QRPHAN22","content":"orphaned write"}]'"""
    )
    machine.succeed(
        f"curl -sf {batch} -H 'If-Unmodified-Since-Version: {version}' "
        """| jq -e '.successful == {} and .success == {}
                     and .failed."0".key == "QRPHAN22" and .failed."0".code == 400'"""
    )
    assert (
        http_code(
            f"-X POST {items_url} {listing_auth} "
            f"-H 'If-Unmodified-Since-Version: {version}' "
            """-d '[{"key":"QRPHAN22","itemType":"attachment","linkMode":"linked_file"}]'"""
        )
        == "200"
    )
    assert http_code(f"{batch} -H 'If-Unmodified-Since-Version: {version}'") == "412"
    assert listing_get(item_url)[0] == 404
    assert listing_get(query_url)[2].strip() == ""

with subtest("bulk full-text writes report each submission and version each success"):
    for prefix, library_id in (("/users/101", 101), ("/groups/303", 303)):
        version = int(psql(f"select version from library where id = {library_id}"))
        fulltext_url = f"{base}{prefix}/fulltext"
        machine.succeed(
            f"curl -sf -X POST {base}{prefix}/items {listing_auth} "
            f"-H 'If-Unmodified-Since-Version: {version}' "
            """-d '[{"key":"FTBATCH2","itemType":"attachment","linkMode":"linked_file"}]' """
            """| jq -e '.successful."0".key == "FTBATCH2"'"""
        )
        version += 1
        payload = [
            {"key": "FULTXT22", "content": "updated text", "indexedPages": 1},
            {"key": "MISS2222", "content": "no item"},
            {"content": "no key"},
            False,
            {"key": "BQQK2222", "content": "unindexed marmot"},
            {"key": "FTBATCH2", "content": 42, "indexedChars": "2"},
        ]
        data = f"-d {shlex.quote(json.dumps(payload))}"
        write = (
            f"-X POST {fulltext_url} {listing_auth} "
            f"-H 'Content-Type: application/json' "
        )
        baseline = f"{write} -H 'If-Unmodified-Since-Version: {version}'"
        expected_report = {
            "successful": {"0": {"key": "FULTXT22"}, "5": {"key": "FTBATCH2"}},
            "success": {"0": "FULTXT22", "5": "FTBATCH2"},
            "unchanged": {},
            "failed": {
                "1": {
                    "key": "MISS2222",
                    "code": 400,
                    "message": f"Item {library_id}/MISS2222 not found in library",
                },
                "2": {"code": 400, "message": "Item key not provided"},
                "3": {
                    "code": 400,
                    "message": "Invalid value for index 3 in uploaded data; expected JSON full-text object",
                },
                "4": {
                    "key": "BQQK2222",
                    "code": 400,
                    "message": "Full-text content can only be added for attachments",
                },
            },
        }
        machine.succeed(
            f"curl -sf -D /tmp/fulltext-write.headers {baseline} {data} "
            f"| jq -e --argjson expected {shlex.quote(json.dumps(expected_report))} '. == $expected'"
        )
        machine.succeed(
            f"tr -d '\\r' </tmp/fulltext-write.headers | grep -iq '^last-modified-version: {version + 2}$'"
        )
        assert http_code(f"{baseline} {data}") == "412"
        assert http_code(f"{baseline} -d '[]'") == "412"
        assert http_code(f"{write} {data}") == "428"
        current_write = f"{write} -H 'If-Unmodified-Since-Version: {version + 2}'"
        assert http_code(f"{current_write} -d '{{}}'") == "400"
        oversized = shlex.quote(json.dumps([{}] * 11))
        assert http_code(f"{current_write} -d {oversized}") == "413"
        assert (
            http_code(
                f"{current_write.replace('application/json', 'text/plain')} {data}"
            )
            == "400"
        )
        machine.succeed(
            f"curl -sf {current_write} -d '[]' "
            """| jq -e '. == {"successful":{},"success":{},"unchanged":{},"failed":{}}'"""
        )
        status, headers, body = listing_get(f"{fulltext_url}?since={version}")
        assert status == 200 and json.loads(body) == {
            "FULTXT22": version + 1,
            "FTBATCH2": version + 2,
        }, body
        assert headers["last-modified-version"] == str(version + 2)
        for offset, (key, expected) in enumerate(
            (
                ("FULTXT22", {"content": "updated text", "indexedPages": 1}),
                ("FTBATCH2", {"content": "42", "indexedChars": 2}),
            ),
            start=1,
        ):
            status, headers, body = listing_get(f"{base}{prefix}/items/{key}/fulltext")
            assert status == 200 and json.loads(body) == expected, body
            assert headers["last-modified-version"] == str(version + offset)
        assert listing_get(f"{base}{prefix}/items/BQQK2222/fulltext")[0] == 404
        assert (
            listing_get(f"{base}{prefix}/items?q=marmot&qmode=everything&format=keys")[
                2
            ].strip()
            == ""
        )
        machine.succeed(
            f"curl -sf {current_write} -d "
            """'[{"key":"LINK2222","content":"linked URL text"}]' """
            """| jq -e '.successful == {"0":{"key":"LINK2222"}}
                         and .success == {"0":"LINK2222"}
                         and .unchanged == {} and .failed == {}'"""
        )
        status, headers, body = listing_get(f"{fulltext_url}?since={version + 2}")
        assert status == 200 and json.loads(body) == {"LINK2222": version + 3}, body
        assert headers["last-modified-version"] == str(version + 3)
        assert listing_get(f"{base}{prefix}/items/LINK2222/fulltext")[0] == 404

with subtest("full-text writes preserve tabs and newlines in extracted text"):
    text_value = "page" + chr(0) + chr(13) + " α" + chr(9) + "1" + chr(10) + "end" + chr(127)
    clean_value = "page α" + chr(9) + "1" + chr(10) + "end"
    ft_root = f"{base}/users/101"
    ft_item = f"{ft_root}/items/FTBATCH2/fulltext"
    ft_version = int(psql("select version from library where id = 101"))
    for ft_method in ("PUT", "POST"):
        ft_entry = {"key": "FTBATCH2", "content": text_value, "totalPages": 2}
        ft_data = json.dumps(ft_entry if ft_method == "PUT" else [ft_entry])
        ft_target = ft_item if ft_method == "PUT" else f"{ft_root}/fulltext"
        code = http_code(
            f"-X {ft_method} {ft_target} {listing_auth} -H 'Content-Type: application/json' "
            f"-H 'If-Unmodified-Since-Version: {ft_version}' -d {shlex.quote(ft_data)}"
        )
        assert code == ("204" if ft_method == "PUT" else "200"), (ft_method, code)
        ft_version += 1
        ft_status, ft_headers, ft_body = listing_get(ft_item)
        assert ft_status == 200 and ft_headers["last-modified-version"] == str(ft_version)
        assert json.loads(ft_body) == {"content": clean_value, "totalPages": 2}

with subtest("full-text PUT waiting behind item deletion cannot restore deleted text"):
    fulltext_delete_probe = '''
import sys
from concurrent.futures import ThreadPoolExecutor
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import psycopg

from lock_observation import wait_for_blocker

base, key = sys.argv[1:]
headers = {"Zotero-API-Key": key, "Zotero-API-Version": "3"}
items = f"{base}/groups/303/items"
fulltext = f"{items}/FTRACE22/fulltext"

def request(method, url, extra_headers, data=None):
    try:
        with urlopen(Request(url, data=data, headers=headers | extra_headers, method=method),
                     timeout=30) as response:
            return response.status
    except HTTPError as error:
        return error.code

content_type = {"Content-Type": "application/json"}
attachment = b'[{"key":"FTRACE22","itemType":"attachment","linkMode":"linked_file"}]'
with psycopg.connect("dbname=xotero host=/run/postgresql", autocommit=True) as db:
    version = db.execute("select version from library where id=303").fetchone()[0]
    assert request("POST", items, {"If-Unmodified-Since-Version": str(version)}, attachment) == 200
    assert request("PUT", fulltext, content_type, b'{"content":"concurrent platypus"}') == 204
    version += 2
    with ThreadPoolExecutor(max_workers=2) as clients:
        with db.transaction():
            db.execute("""
                select key from object
                where library_id=303 and kind='item' and key='FTRACE22' for update
            """)
            deleted = clients.submit(request, "DELETE", f"{items}?itemKey=FTRACE22",
                                     {"If-Unmodified-Since-Version": str(version)})
            delete_pid = wait_for_blocker(db, deleted, db.info.backend_pid, refresh_snapshot=False)
            updated = clients.submit(request, "PUT", fulltext, content_type,
                                     b'{"content":"unrelated text"}')
            wait_for_blocker(db, updated, delete_pid, refresh_snapshot=False)
        assert deleted.result() == 204
        assert updated.result() == 404
    assert db.execute("select version from library where id=303").fetchone()[0] == version + 1
assert request("GET", fulltext, {}) == 404
assert request("POST", items, {"If-Unmodified-Since-Version": str(version + 1)}, attachment) == 200
assert request("GET", fulltext, {}) == 404
'''
    machine.succeed(
        "cd /etc/xotero-test && sudo -u xotero python3 -c "
        + shlex.join([fulltext_delete_probe, base, listing_key]),
        timeout=60,
    )


with subtest("personal and group batches report independent write outcomes"):
    with open(bulk_outcomes) as fixture_file:
        bulk_fixture = json.load(fixture_file)
    bulk_probe = r"""
import json
import sys
from urllib.error import HTTPError
from urllib.request import Request, urlopen

base, key, fixture = sys.argv[1:]
fixture = json.loads(fixture)


def request(path, method="GET", body=None, version=None, token=key, status=200):
    headers = {"Zotero-API-Key": token, "Zotero-API-Version": "3"}
    if version is not None:
        headers["If-Unmodified-Since-Version"] = str(version)
    if body is not None:
        headers["Content-Type"] = "application/json"
        body = json.dumps(body).encode()
    req = Request(base + path, data=body, headers=headers, method=method)
    try:
        response = urlopen(req, timeout=15)
    except HTTPError as error:
        response = error
    with response:
        data = response.read()
        assert response.status == status, (method, path, status, response.status, data)
        revision = response.headers.get("Last-Modified-Version")
        return (int(revision) if revision is not None else None), data


def report(path, body, version=None, method="POST"):
    revision, data = request(path, method, body, version)
    return revision, json.loads(data)


def read(path, key):
    revision, data = request(f"{path}/{key}")
    return revision, json.loads(data)["data"]


empty = {key: {} for key in ("successful", "success", "unchanged", "failed")}
for prefix in ("/users/101", "/groups/303"):
    path = prefix + "/items"
    initial, _ = request(path + "?format=versions")
    seeded, seed = report(path, fixture["seed"], initial)
    assert seed["success"] == {"0": "SAME2222", "1": "STALE222"}, seed
    assert seeded == initial + 2
    older, older_data = read(path, "SAME2222")
    stale, stale_data = read(path, "STALE222")
    assert older == seeded - 1 and stale == seeded and stale > 1

    batch = [dict(fields) for fields in fixture["request"]]
    for index in fixture["use_seed_version_at"]:
        batch[index]["version"] = next(
            obj["version"] for obj in seed["successful"].values()
            if obj["key"] == batch[index]["key"]
        )
    revision, mixed = report(path, batch, seeded)
    expected = fixture["expected"]
    assert set(mixed) == set(empty)
    assert mixed["success"] == expected["success"]
    assert mixed["unchanged"] == expected["unchanged"]
    assert {i: v["key"] for i, v in mixed["successful"].items()} == expected["successful_keys"]
    assert {i: v["code"] for i, v in mixed["failed"].items()} == expected["failure_codes"]
    assert set(mixed["successful"]) | set(mixed["unchanged"]) | set(mixed["failed"]) == {
        str(i) for i in range(len(batch))
    }
    fresh, data = read(path, "FRESH222")
    assert revision == seeded + 2 and fresh == seeded + 1
    assert mixed["successful"]["0"]["version"] == fresh
    assert mixed["successful"]["0"]["data"] == data
    assert data["title"] == "Spring"
    assert read(path, "STALE222") == (stale, stale_data)
    assert read(path, "SAME2222") == (older, older_data)

    assert request(path, "POST", batch, seeded, status=412)[0] == revision
    assert report(path, []) == (revision, empty)
    assert request(path, "POST", [], seeded, status=412)[0] == revision
    request(path, "POST", batch, "invalid", status=400)
    request(path, "POST", batch, token="testtoken", status=403)

    _, result = report(path, [
        {"key": "FRESH222", "title": "Requires revision"},
        {"key": "EXPLCT22", "itemType": "book"},
        {"key": "HASOABC2", "itemType": "book"},
    ])
    assert {i: v["code"] for i, v in result["failed"].items()} == {
        "0": 428, "1": 428, "2": 400,
    }
    assert result["failed"]["2"]["key"] == "HASOABC2", result
    assert not result["successful"]
    assert read(path, "FRESH222") == (fresh, data)
    updated_title = "Personal summer" if prefix == "/users/101" else "Group summer"
    replacement, valid = report(
        path,
        [
            {"key": "FRESH222", "version": fresh, "title": updated_title},
            None,
            {"itemType": "book", "title": "Generated"},
            {"key": "MISSING2", "version": fresh, "title": "Missing"},
        ],
        method="PATCH",
    )
    assert valid["success"] == {i: v["key"] for i, v in valid["successful"].items()}
    assert set(valid["success"]) == {"0", "2"}
    assert {i: v["code"] for i, v in valid["failed"].items()} == {"1": 400, "3": 404}
    assert replacement == revision + 2
    changed, changed_data = read(path, "FRESH222")
    assert changed == replacement - 1 and changed_data["title"] == updated_title
    assert changed_data["itemType"] == data["itemType"]
    generated, generated_data = read(path, valid["success"]["2"])
    assert generated == replacement and generated_data["title"] == "Generated"
    replay, rejected = report(path, [{"key": "FRESH222", "version": fresh, "title": updated_title}])
    assert replay == replacement and rejected["failed"]["0"]["code"] == 412
    assert read(path, "FRESH222") == (changed, changed_data)

    library, _ = request(path + "?format=versions")
    tagged, _ = report(path, [{"key": "TAGGED22", "itemType": "book", "tags": [{"tag": "frost"}]}], library)
    deleted, _ = request(prefix + "/tags?tags=frost", "DELETE", version=tagged, status=204)
    item_version, current = read(path, "TAGGED22")
    assert item_version == deleted and current["tags"] == [], current
    latest, resent = report(path, [current])
    assert resent == {**empty, "unchanged": {"0": "TAGGED22"}}, resent
    assert latest == deleted + 1 and read(path, "TAGGED22") == (item_version, current)

assert read("/users/101/items", "FRESH222")[1]["title"] == "Personal summer"
assert read("/groups/303/items", "FRESH222")[1]["title"] == "Group summer"

group = "/groups/303/items"
before, _ = request(group + "?format=versions")
revision, gated = report(group, [
    {"key": "DENIED22", "itemType": "attachment", "linkMode": "imported_file"},
    {"key": "GRANTED2", "itemType": "book", "title": "Allowed"},
], before)
assert gated["failed"]["0"]["code"] == 403 and gated["success"] == {"1": "GRANTED2"}
assert revision == before + 1
assert read(group, "GRANTED2")[0] == revision
request(group + "/DENIED22", status=404)
"""
    psql("update groups set file_editing = 'none' where id = 303")
    try:
        machine.succeed(
            "python3 -c " + shlex.join([bulk_probe, base, listing_key, json.dumps(bulk_fixture)])
        )
    finally:
        psql("update groups set file_editing = 'members' where id = 303")

with subtest("single object writes honor version conditions and roll back failures"):
    psql(
        "create function reject_single_object_delete() returns trigger language plpgsql as "
        "$$ begin raise exception 'test tombstone rollback'; end $$; "
        "create trigger reject_single_object_delete before insert on deletion for each row "
        "when (new.key = 'UWRBK222') execute function reject_single_object_delete()"
    )
    psql("update groups set file_editing = 'none' where id = 303")
    write_probe = r'''
import json
import sys
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import psycopg

base, key = sys.argv[1:]
version_header = "Last-Modified-Version"


def request(path, method="GET", body=None, version=None, token=key, status=200):
    headers = {"Zotero-API-Key": token, "Zotero-API-Version": "3"}
    if version is not None:
        headers["If-Unmodified-Since-Version"] = str(version)
    if body is not None:
        headers["Content-Type"] = "application/json"
        body = json.dumps(body).encode()
    req = Request(base + path, data=body, headers=headers, method=method)
    try:
        response = urlopen(req, timeout=15)
    except HTTPError as error:
        response = error
    with response:
        payload = response.read()
        assert status is None or response.status == status, (
            method, path, status, response.status, payload
        )
        version = response.headers.get(version_header)
        return response.status, int(version) if version is not None else None, payload


def current(prefix):
    return request(prefix + "/items?format=versions")[1]


def data(path):
    _, version, raw = request(path)
    return version, json.loads(raw)["data"]


def deleted(prefix, since):
    return json.loads(request(f"{prefix}/deleted?since={since}")[2])


def persisted(library, kind, key):
    with psycopg.connect("dbname=xotero host=/run/postgresql") as db:
        return db.execute(
            """select l.version, o.version, d.version from library l
               left join object o on o.library_id=l.id and o.kind=%s and o.key=%s
               left join deletion d on d.library_id=l.id and d.kind=%s and d.key=%s
               where l.id=%s""",
            (kind, key, kind, key, library),
        ).fetchone()


def changed(path, method, version, body=None, expected=None):
    status, fresh, payload = request(path, method, body, version, status=204)
    assert payload == b"", (method, path, status, payload)
    if expected is not None:
        assert fresh == expected, (method, path, fresh, expected)
    return fresh


prefix = "/users/101"
listing = prefix + "/collections"
root_key = "RTPRNT22"
path = f"{listing}/{root_key}"
created = changed(path, "PUT", 0, {"name": "Root"})
for historical_parent in ({}, {"parentCollection": None}):
    with psycopg.connect("dbname=xotero host=/run/postgresql") as db:
        db.execute(
            """update object set data = (data - 'parentCollection') || %s::jsonb
               where library_id=101 and kind='collection' and key=%s""",
            (json.dumps(historical_parent), root_key),
        )
    version, root = data(path)
    assert version == created and root["parentCollection"] is False, root
    for method in ("POST", "PUT", "PATCH"):
        for body in (
            root,
            root | {"parentCollection": None},
            {k: v for k, v in root.items() if k != "parentCollection"},
        ):
            before = current(prefix)
            if method == "POST":
                _, fresh, raw = request(listing, method, [body])
                assert fresh == before + 1
                assert json.loads(raw) == {
                    "successful": {}, "success": {}, "unchanged": {"0": root_key}, "failed": {}
                }
            else:
                changed(path, method, None, body, expected=before)
            assert persisted(101, "collection", root_key) == (before + 1, created, None)
            assert json.loads(request(f"{listing}?format=versions&since={created}")[2]) == {}

for prefix, library in (("/users/101", 101), ("/groups/303", 303)):
    parent = "PARENT22"
    changed(f"{prefix}/collections/{parent}", "PUT", 0, {"name": "Parent"})
    start = current(prefix)
    for plural, kind, seed, field, removed in (
        ("items", "item", {"itemType": "book", "title": "Seed", "date": "2024"}, "title", "date"),
        ("collections", "collection", {"name": "Seed", "parentCollection": parent}, "name", "parentCollection"),
        ("searches", "search", {
            "name": "Seed",
            "conditions": [{"condition": "tag", "operator": "is", "value": "research"}],
            "deleted": False,
        }, "name", "deleted"),
    ):
        listing = f"{prefix}/{plural}"
        path = listing + "/UWRITE22"
        initial = current(prefix)
        request(path, "PATCH", seed, status=404)
        request(path, "DELETE", seed | {"version": 0}, status=428)
        assert request(path, "PATCH", seed, initial, status=412)[1] is None
        changed(path, "DELETE", 0, expected=initial + 1)
        assert persisted(library, kind, "UWRITE22") == (initial + 1, None, None)
        assert "UWRITE22" not in deleted(prefix, start)[plural]
        created = changed(path, "PUT", None, seed, expected=initial + 2)
        assert data(path) == (created, seed | {"key": "UWRITE22", "version": created})

        _, newer, _ = request(
            listing, "POST", [seed | {"key": "UWRITE23"}], created,
        )
        assert newer == created + 1
        request(path, "PATCH", {field: "No condition"}, status=428)
        request(path, "PATCH", [], created, status=400)
        request(path, "PATCH", {"version": "invalid"}, created, status=400)
        request(path, "PATCH", {field: "Invalid"}, "invalid", status=400)
        request(path, "PATCH", {"version": newer}, created, status=400)
        request(path, "PATCH", {"key": "UWRITE23"}, created, status=409)
        request(path, "DELETE", token="testtoken", version=created, status=403)
        request(path, "DELETE", {"version": created}, status=428)
        assert request(path, "PATCH", {field: "Stale"}, created - 1, status=412)[1] == created
        assert current(prefix) == newer
        assert data(path) == (created, seed | {"key": "UWRITE22", "version": created})

        patched = changed(path, "PATCH", None, {field: "Patched", "version": created})
        assert patched == newer + 1
        assert data(path) == (
            patched, seed | {"key": "UWRITE22", "version": patched, field: "Patched"}
        )
        assert removed in data(path)[1]

        replacement = seed | {field: "Patched"}
        del replacement[removed]
        fresh = changed(path, "PUT", patched, replacement)
        assert fresh == patched + 1
        replaced = data(path)[1]
        if kind == "collection":
            assert replaced["parentCollection"] is False, replaced
        else:
            assert removed not in replaced, replaced
        assert json.loads(request(f"{listing}?format=versions&since={patched}")[2]) == {
            "UWRITE22": fresh
        }
        changed(path, "PATCH", fresh, {field: "Patched"}, expected=fresh)
        assert persisted(library, kind, "UWRITE22") == (fresh + 1, fresh, None)

        barrier = Barrier(2)

        def contender(title):
            barrier.wait(timeout=15)
            return request(path, "PATCH", {field: title}, fresh, status=None)

        with ThreadPoolExecutor(2) as clients:
            first = clients.submit(contender, "First")
            second = clients.submit(contender, "Second")
            responses = [first.result(), second.result()]
        assert sorted(status for status, _, _ in responses) == [204, 412], responses
        winner = "First" if responses[0][0] == 204 else "Second"
        assert all(version == fresh + 2 for _, version, _ in responses), responses
        assert data(path)[1][field] == winner

        _, advanced, _ = request(listing, "POST", [seed | {"key": "UWRITE23"}], fresh + 2)
        assert advanced == fresh + 3
        changed(path, "PATCH", fresh + 2, {field: winner}, expected=advanced)
        assert data(path)[0] == fresh + 2 and current(prefix) == advanced + 1
        changed(path, "PATCH", advanced + 1, {field: "Later condition"}, expected=advanced + 2)

        removed_at = changed(path, "DELETE", advanced + 2, expected=advanced + 3)
        request(path, status=404)
        assert deleted(prefix, removed_at - 1)[plural] == ["UWRITE22"]
        assert request(path, "DELETE", version=removed_at, status=412)[1] is None
        changed(path, "DELETE", 0, expected=removed_at + 1)
        assert deleted(prefix, removed_at)[plural] == []
        restored = changed(path, "PATCH", 0, seed, expected=removed_at + 2)
        assert data(path)[0] == restored
        assert deleted(prefix, removed_at - 1)[plural] == []

        if kind == "collection":
            detached = changed(
                path, "PATCH", restored, {"parentCollection": None}, expected=restored + 1
            )
            assert data(path)[1]["parentCollection"] is False
            with psycopg.connect("dbname=xotero host=/run/postgresql") as db:
                assert db.execute(
                    """select data->'parentCollection' from object
                       where library_id=%s and kind='collection' and key='UWRITE22'""",
                    (library,),
                ).fetchone() == (False,)
            _, attached, raw = request(listing, "POST", [
                {"key": "UWRITE22", "version": detached, "parentCollection": parent}
            ])
            assert attached == detached + 1
            assert json.loads(raw)["successful"]["0"]["data"]["parentCollection"] == parent
            assert persisted(library, kind, "UWRITE22") == (attached, attached, None)
            assert json.loads(request(f"{listing}?format=versions&since={detached}")[2]) == {
                "UWRITE22": attached
            }

    path = prefix + "/items/UWRBK222"
    version = changed(path, "PUT", 0, {"itemType": "book", "title": "Kept"})
    request(path, "DELETE", version=version, status=500)
    assert current(prefix) == version
    assert data(path)[1]["title"] == "Kept"
    assert persisted(library, "item", "UWRBK222") == (version, version, None)

    if prefix == "/users/101":
        personal_item = data(prefix + "/items/UWRITE22")

assert data("/users/101/items/UWRITE22") == personal_item
group = "/groups/303"
before = current(group)
request(
    group + "/items/UFIL2222",
    "PUT",
    {"itemType": "attachment", "linkMode": "imported_file", "title": "PDF"},
    version=0,
    status=403,
)
assert persisted(303, "item", "UFIL2222") == (before, None, None)
'''
    try:
        machine.succeed(
            "sudo -u xotero python3 -c " + shlex.join([write_probe, base, listing_key])
        )
    finally:
        psql(
            "update groups set file_editing = 'members' where id = 303; "
            "drop trigger reject_single_object_delete on deletion; "
            "drop function reject_single_object_delete()"
        )


with subtest("hierarchy DELETE enforces grants and cleans descendants in one version"):
    psql(
        "create function reject_hierarchy_delete() returns trigger language plpgsql as "
        "$$ begin raise exception 'test descendant rollback'; end $$; "
        "create trigger reject_hierarchy_delete before insert on deletion for each row "
        "when (new.library_id = 303 and new.key = 'HZNT2222') "
        "execute function reject_hierarchy_delete()"
    )
    hierarchy_probe = r'''
import hashlib
import json
import sys
from concurrent.futures import ThreadPoolExecutor
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener, urlopen

import psycopg

from lock_observation import wait_for_blocker


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


base, key, no_notes = sys.argv[1:]
opener = build_opener(NoRedirect())
personal = "/users/1"
group = "/groups/303"
fixture_personal = "/users/101"
objects = {
    "HRT22222": {"itemType": "book", "title": "Parent"},
    "HZNT2222": {"itemType": "note", "note": "Child", "parentItem": "HRT22222"},
    "HATT2222": {"itemType": "attachment", "linkMode": "imported_file",
                 "parentItem": "HZNT2222"},
    "HANN2222": {"itemType": "annotation", "parentItem": "HATT2222"},
    "HDIR2222": {"itemType": "attachment", "linkMode": "linked_url",
                 "parentItem": "HRT22222"},
}
other = {"itemType": "book", "title": "Keep", "collections": ["HSUB2222", "HKEEP222", "HCLL2222"]}
collections = {
    "HCLL2222": {"name": "Parent"},
    "HSUB2222": {"name": "Child", "parentCollection": "HCLL2222"},
    "HLEAF222": {"name": "Grandchild", "parentCollection": "HSUB2222"},
    "HKEEP222": {"name": "Keep"},
}


def request(path, method="GET", data=None, version=None, token=key, expected=200):
    headers = {"Zotero-API-Key": token, "Zotero-API-Version": "3"}
    if version is not None:
        headers["If-Unmodified-Since-Version"] = str(version)
    if isinstance(data, (dict, list)):
        headers["Content-Type"] = "application/json"
        data = json.dumps(data).encode()
    if isinstance(data, str):
        headers["Content-Type"] = "application/x-www-form-urlencoded"
        data = data.encode()
    try:
        response = opener.open(Request(base + path, data, headers, method=method), timeout=20)
    except HTTPError as error:
        response = error
    with response:
        body = response.read()
        assert response.status == expected, (method, path, expected, response.status, body)
        return response.headers, body


def version(prefix, token=key):
    headers, _ = request(prefix + "/items?format=versions", token=token)
    return int(headers["Last-Modified-Version"])


def write(prefix, plural, rows, token=key):
    url = prefix + "/" + plural
    _, body = request(url, "POST", [fields | {"key": k} for k, fields in rows.items()],
                      version(prefix, token), token)
    result = json.loads(body)
    assert not result["failed"] and len(result["successful"]) == len(rows), result


def feed(prefix, since, token=key):
    return json.loads(request(f"{prefix}/deleted?since={since}", token=token)[1])


def upload(path, payload, md5=None):
    headers = {"Zotero-API-Key": key, "If-None-Match": "*"}
    if md5 is not None:
        headers = {"Zotero-API-Key": key, "If-Match": md5}
    auth = Request(base + path, urlencode({
        "md5": hashlib.md5(payload).hexdigest(), "filename": "hierarchy.txt",
        "filesize": len(payload), "mtime": 10,
    }).encode(), headers)
    with urlopen(auth, timeout=20) as response:
        token = json.load(response)["uploadKey"]
    request("/uploads/" + token, "POST", payload, expected=201)
    return urlencode({"upload": token})

write(personal, "items", objects, "testtoken")
request(personal + "/settings", "POST", {
    "lastPageIndex_u_HATT2222": {"value": 2},
    "lastPageIndex_u_HDIR2222": {"value": 3},
    "lastPageIndex_g303_HATT2222": {"value": 4},
}, version(personal, "testtoken"), "testtoken", expected=204)
personal_before = version(personal, "testtoken")
personal_root = personal + "/items/HRT22222"
request(personal_root, "DELETE", version=personal_before, token=no_notes, expected=403)
request(personal + "/items?itemKey=HRT22222,HZNT2222", "DELETE",
        version=personal_before, token=no_notes, expected=403)
assert version(personal, "testtoken") == personal_before
assert feed(personal, personal_before, "testtoken")["items"] == []
for k in objects:
    request(personal + "/items/" + k, token="testtoken")

write(group, "items", objects)
write(fixture_personal, "items", {name: objects[name] for name in ("HRT22222", "HZNT2222")})
fixture_root = fixture_personal + "/items/HRT22222"
fixture_version = int(request(fixture_root)[0]["Last-Modified-Version"])
request(fixture_root, "DELETE", version=fixture_version, expected=204)
request(fixture_personal + "/items/HZNT2222", expected=404)
assert sorted(feed(fixture_personal, fixture_version)["items"]) == ["HRT22222", "HZNT2222"]
request(group + "/items/HZNT2222")
write(fixture_personal, "items", {"HRT22222": objects["HRT22222"]})
root = group + "/items/HRT22222"
attachment = group + "/items/HATT2222"
file_url = attachment + "/file"
fulltext = attachment + "/fulltext"
object_version = int(request(root)[0]["Last-Modified-Version"])
body = b"hierarchy bytes"
registered = upload(file_url, body)
request(file_url, "POST", registered, expected=204)
location = request(file_url, expected=302)[0]["Location"]
with urlopen(location, timeout=20) as download:
    assert download.read() == body
request(fulltext, "PUT", {"content": "hierarchy text"}, expected=204)
before = version(group)
request(root, "DELETE", version=object_version, expected=500)
assert version(group) == before
assert feed(group, before)["items"] == []
assert request(file_url, expected=302)[0]["Location"]
assert json.loads(request(fulltext)[1])["content"] == "hierarchy text"
for k in objects:
    request(group + "/items/" + k)

with psycopg.connect("dbname=xotero host=/run/postgresql", autocommit=True) as db:
    blob = db.execute(
        "select blob_key from file where library_id=303 and item_key='HATT2222'"
    ).fetchone()[0]
    assert not db.execute("select 1 from blob_retirements where blob_key=%s", (blob,)).fetchone()
    db.execute("drop trigger reject_hierarchy_delete on deletion")
    with ThreadPoolExecutor(max_workers=2) as clients:
        with db.transaction():
            db.execute("select id from library where id=303 for update")
            denied = clients.submit(request, root, "DELETE", version=object_version, expected=403)
            wait_for_blocker(db, denied, db.info.backend_pid, refresh_snapshot=True)
            db.execute("update groups set file_editing='none' where id=303")
        denied.result()
        request(group + "/items?itemKey=HRT22222,HZNT2222", "DELETE",
                version=before, expected=403)
        assert version(group) == before and feed(group, before)["items"] == []
        assert request(file_url, expected=302)[0]["Location"]
        db.execute("update groups set file_editing='members' where id=303")
        replacement = upload(file_url, b"concurrent replacement", hashlib.md5(body).hexdigest())
        with db.transaction():
            db.execute("""
                select key from object where library_id=303 and kind='item'
                and key='HATT2222' for update
            """)
            deleted = clients.submit(request, root, "DELETE", version=object_version, expected=204)
            delete_pid = wait_for_blocker(db, deleted, db.info.backend_pid, refresh_snapshot=True)
            registration = clients.submit(request, file_url, "POST", replacement, expected=409)
            wait_for_blocker(db, registration, delete_pid, refresh_snapshot=True)
        assert int(deleted.result()[0]["Last-Modified-Version"]) == before + 1
        registration.result()
    assert not db.execute(
        "select 1 from fulltext where library_id=303 and item_key='HATT2222'"
    ).fetchone()
    assert db.execute(
        "select state from blob_retirements where blob_key=%s", (blob,)
    ).fetchone() == ("queued",)
    assert db.execute(
        "select distinct version from deletion where library_id=303 and kind='item' "
        "and key=any(%s)", (list(objects),),
    ).fetchall() == [(before + 1,)]

for k in objects:
    request(group + "/items/" + k, expected=404)
assert sorted(feed(group, before)["items"]) == sorted(objects)
assert feed(group, before + 1)["items"] == []
assert json.loads(request(group + f"/fulltext?since={before - 1}")[1]) == {}
request(file_url, expected=404)
with urlopen(location, timeout=20) as download:
    assert download.read() == body
request(fixture_personal + "/items/HRT22222")

person_before = version(personal, "testtoken")
for k in objects:
    request(personal + "/items/" + k, token="testtoken")
headers, _ = request(personal + "/items?itemKey=HRT22222,HZNT2222,HABSENT2", "DELETE",
                     version=person_before, token="testtoken", expected=204)
assert int(headers["Last-Modified-Version"]) == person_before + 1
person_deleted = feed(personal, person_before, "testtoken")
assert sorted(person_deleted["items"]) == sorted(objects)
assert person_deleted["settings"] == []
settings = json.loads(request(personal + "/settings", token="testtoken")[1])
assert "lastPageIndex_u_HATT2222" not in settings
assert settings["lastPageIndex_u_HDIR2222"]["value"] == 3
assert settings["lastPageIndex_g303_HATT2222"]["value"] == 4

for prefix in (group, fixture_personal):
    write(prefix, "collections", collections)
    write(prefix, "items", {"HMEM2222": other})
unrelated_item = request(fixture_personal + "/items/HMEM2222")[1]
for single, prefix in ((True, group), (False, fixture_personal)):
    before = version(prefix)
    url = prefix + "/collections"
    path = url + "/HCLL2222" if single else url + "?collectionKey=HCLL2222,HSUB2222"
    headers, _ = request(path, "DELETE", version=before, expected=204)
    assert int(headers["Last-Modified-Version"]) == before + 1
    for k in ("HCLL2222", "HSUB2222", "HLEAF222"):
        request(url + "/" + k, expected=404)
    request(url + "/HKEEP222")
    item = json.loads(request(prefix + "/items/HMEM2222")[1])["data"]
    assert item["collections"] == ["HKEEP222"] and item["version"] == before + 1, item
    assert sorted(feed(prefix, before)["collections"]) == ["HCLL2222", "HLEAF222", "HSUB2222"]
    assert feed(prefix, before)["items"] == []
    if single:
        assert request(fixture_personal + "/items/HMEM2222")[1] == unrelated_item
        request(fixture_personal + "/collections/HLEAF222")
'''
    try:
        machine.succeed(
            "cd /etc/xotero-test && sudo -u xotero python3 -c "
            + shlex.join([hierarchy_probe, base, listing_key, notes_writer_token]),
            timeout=120,
        )
    finally:
        psql(
            "update groups set file_editing = 'members' where id = 303; "
            "drop trigger if exists reject_hierarchy_delete on deletion; "
            "drop function reject_hierarchy_delete()"
        )

with subtest("group enclosures and browser attachment URLs follow the current read grant"):
    group_items = f"{base}/groups/303/items"
    group_item = f"{group_items}/GRPFILE2"
    group_file = f"{group_item}/file"
    group_reads = (
        group_item,
        f"{group_items}?itemKey=GRPFILE2",
        f"{group_items}/top?itemKey=GRPFILE2",
    )
    group_version = psql("select version from library where id = 303")
    machine.succeed(
        f"curl -sf -X POST {group_items} {listing_auth} "
        f"-H 'If-Unmodified-Since-Version: {group_version}' "
        '-d \'[{"key":"GRPFILE2","itemType":"attachment","linkMode":"imported_file",'
        '"contentType":"text/*"}]\' '
        '| jq -e \'.successful["0"].key == "GRPFILE2"\''
    )

    def read_group_attachment():
        for path in group_reads:
            payload = json.loads(
                machine.succeed(f"curl -sf {shlex.quote(path)} {listing_auth}")
            )
            if isinstance(payload, list):
                (payload,) = payload
            assert payload["key"] == "GRPFILE2", payload
            yield payload

    for item in read_group_attachment():
        assert "enclosure" not in item.get("links", {}), item

    group_token = machine.succeed(
        f"curl -sf -X POST {group_file} {listing_auth} -H 'If-None-Match: *' "
        "-d 'md5=5d41402abc4b2a76b9719d911017c592&filename=group.txt&filesize=5&mtime=9' "
        "| jq -er .uploadKey"
    ).strip()
    machine.succeed(f"curl -sf -X POST {base}/uploads/{group_token} --data-binary hello")
    assert (
        http_code(f"-X POST {group_file} {listing_auth} -d 'upload={group_token}'")
        == "204"
    )
    group_view = f"{group_file}/view/url"
    group_url = machine.succeed(f"curl -sf {group_view} {listing_auth}").strip()
    assert parse_qs(urlsplit(group_url).query)["response-content-type"] == [
        "application/octet-stream"
    ]
    group_download = (
        f"curl -sf -D /tmp/group-object-hdr {shlex.quote(group_url)} "
        "&& grep -Eiq '^content-type: application/octet-stream[[:space:]]*$' "
        "/tmp/group-object-hdr"
    )
    assert machine.succeed(group_download) == "hello"
    expected_enclosure = {
        "href": group_file,
        "title": "group.txt",
        "length": 5,
        "type": "text/*",
    }
    registered = list(read_group_attachment())
    for item in registered:
        assert item.get("links", {}).get("enclosure") == expected_enclosure, item
    assert set(registered[2]) == {"key", "version", "data", "links"}, registered[2]

    group_grant = "where api_key_id = 7101 and group_id = 303"
    psql(
        "update api_key_user_permissions set files = false where api_key_id = 7101; "
        f"update api_key_group_permissions set write = false {group_grant}"
    )
    try:
        assert list(read_group_attachment()) == registered
        assert http_code(f"{group_file} {listing_auth}") == "302"
        assert http_code(f"{group_view} {listing_auth}") == "200"
        psql(f"update api_key_group_permissions set library = false {group_grant}")
        assert http_code(f"{group_view} {listing_auth}") == "403"
        assert http_code(f"-I {group_view} {listing_auth}") == "403"
        assert http_code(f"{group_file} {listing_auth}") == "403"
        for path in group_reads:
            assert http_code(f"{shlex.quote(path)} {listing_auth}") == "403"
        assert machine.succeed(group_download) == "hello"
    finally:
        psql(
            "update api_key_user_permissions set files = true where api_key_id = 7101; "
            f"update api_key_group_permissions set library = true, write = true {group_grant}"
        )

with subtest("storage SDK round-trips small and multipart encoded keys"):
    machine.succeed("printf 'sdk-small' >/tmp/sdk-small")
    machine.succeed("dd if=/dev/zero of=/tmp/sdk-large bs=1M count=9 status=none")
    for item, payload, blob in (
        ("SDKSMALL", "/tmp/sdk-small", "libraries/1/uploads/sdk space+%?#/small"),
        ("SDKLARGE", "/tmp/sdk-large", "libraries/1/uploads/sdk space+%?#/large"),
    ):
        machine.succeed(
            f"curl -sf -X POST {base}/users/1/items {auth} "
            f"-H 'If-Unmodified-Since-Version: {library_version()}' "
            f'-d \'[{{"key":"{item}","itemType":"attachment",'
            '"linkMode":"imported_file","filename":"sdk.bin"}]\' | jq -e .successful'
        )
        digest = machine.succeed(f"md5sum {payload} | cut -d' ' -f1").strip()
        size = machine.succeed(f"stat -c %s {payload}").strip()
        token = machine.succeed(
            f"curl -sf -X POST {base}/users/1/items/{item}/file {auth} "
            "-H 'If-None-Match: *' "
            f"-d 'md5={digest}&filename=sdk.bin&filesize={size}&mtime=1' "
            "| jq -r .uploadKey"
        ).strip()
        psql(
            f"update pending_uploads set blob_key = '{blob}' where item_key = '{item}'"
        )
        upload_response = machine.succeed(
            f"curl -sS --max-time 60 -i -X POST {base}/uploads/{token} "
            f"--data-binary @{payload} -w '\\n%{{http_code}}'"
        )
        assert upload_response.rsplit("\n", 1)[-1] == "201", upload_response
        assert (
            psql(f"select state from pending_uploads where item_key = '{item}'")
            == "uploaded"
        )
        registration = machine.succeed(
            f"curl -sS --max-time 60 -i -X POST {base}/users/1/items/{item}/file {auth} "
            f"-H 'If-None-Match: *' -d 'upload={token}'"
        )
        assert registration.startswith("HTTP/1.1 204"), registration
        location = machine.succeed(
            f"curl -sf -D /tmp/sdk.headers -o /dev/null "
            f"{base}/users/1/items/{item}/file {auth} "
            "&& grep -i '^location:' /tmp/sdk.headers | tr -d '\\r' | awk '{print $2}'"
        ).strip()
        machine.succeed(
            f"curl -sf --max-time 60 -D /tmp/sdk-download.headers "
            f"{shlex.quote(location)} -o /tmp/sdk-download"
        )
        machine.succeed(
            "grep -Eiq '^content-type: application/octet-stream[[:space:]]*$' "
            "/tmp/sdk-download.headers"
        )
        machine.succeed(f"cmp {payload} /tmp/sdk-download")
        print(f"SDK roundtrip {item} size={size} md5={digest} blob={blob}")
        print(upload_response, registration)
        cleanup_token = machine.succeed(
            f"curl -sf -X POST {base}/users/1/items/{item}/file {auth} "
            f"-H 'If-Match: {digest}' "
            f"-d 'md5=00000000000000000000000000000000"
            f"&filename=cleanup.bin&filesize={size}&mtime=2' | jq -r .uploadKey"
        ).strip()
        cleanup_blob = blob + "-cleanup"
        psql(
            f"update pending_uploads set blob_key = '{cleanup_blob}', upload_md5 = '{digest}' "
            f"where item_key = '{item}'"
        )
        machine.succeed(
            f"curl -sf --max-time 60 -X POST {base}/uploads/{cleanup_token} "
            f"--data-binary @{payload}"
        )
        machine.succeed(f"aws s3api head-object --bucket zotero --key '{cleanup_blob}'")
        psql(
            "update pending_uploads set created_at = now() - interval '2 hours', "
            "expires_at = now() - interval '1 hour' "
            f"where item_key = '{item}'"
        )
        restart_xotero()
        assert (
            psql(f"select count(*) from pending_uploads where item_key = '{item}'")
            == "0"
        )
        machine.fail(f"aws s3api head-object --bucket zotero --key '{cleanup_blob}'")

with subtest("provider failures never publish or mark uploads complete"):
    provider = r"""
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.parse import unquote

class Provider(BaseHTTPRequestHandler):
    def reply(self):
        self.rfile.read(int(self.headers.get("Content-Length", "0")))
        mode = Path("/tmp/sdk-provider-mode").read_text()
        status = int(mode) if mode.isdigit() else 200
        body = b""
        if self.command == "GET":
            status = 200
            body = (
                "<ListMultipartUploadsResult><Bucket>zotero</Bucket>"
                "<IsTruncated>false</IsTruncated></ListMultipartUploadsResult>"
            ).encode()
        if status == 200 and self.command == "POST":
            if self.path.endswith("?uploads"):
                key = unquote(self.path.split("?")[0].removeprefix("/zotero/"))
                body = (
                    "<InitiateMultipartUploadResult><Bucket>zotero</Bucket>"
                    f"<Key>{key}</Key><UploadId>sdk-upload</UploadId>"
                    "</InitiateMultipartUploadResult>"
                ).encode()
            else:
                body = b"<Error><Code>InternalError</Code>"
        if self.command == "DELETE":
            status = 204
        self.send_response(status)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("ETag", '"sdk-part"')
        self.end_headers()
        self.wfile.write(body)
        print(self.command, self.path, status, repr(body), flush=True)
    do_POST = reply
    do_PUT = reply
    do_DELETE = reply
    do_GET = reply

HTTPServer(("127.0.0.1", 9000), Provider).serve_forever()
"""
    machine.succeed("systemctl stop rustfs.service")
    try:
        machine.succeed("printf 403 >/tmp/sdk-provider-mode")
        machine.succeed(
            "systemd-run --unit=xotero-sdk-provider "
            "--property=RuntimeMaxSec=180 python3 -u -c " + shlex.quote(provider)
        )
        machine.wait_for_open_port(9000)
        digest = machine.succeed("md5sum /tmp/sdk-large | cut -d' ' -f1").strip()
        for mode in ("403", "503", "malformed"):
            machine.succeed(f"printf %s {mode} >/tmp/sdk-provider-mode")
            token = machine.succeed(
                f"curl -sf -X POST {base}/users/1/items/SDKLARGE/file {auth} "
                f"-H 'If-Match: {digest}' "
                f"-d 'md5={digest}&filename=failed.bin&filesize=9437184&mtime=3' "
                "| jq -r .uploadKey"
            ).strip()
            before = library_version()
            response = machine.succeed(
                f"curl -sS --max-time 60 -i -X POST {base}/uploads/{token} "
                "--data-binary @/tmp/sdk-large -w '\\n%{http_code}'"
            )
            assert response.rsplit("\n", 1)[-1] == "500", (mode, response)
            states = psql(
                "select string_agg(distinct state, ',') from pending_uploads where item_key = 'SDKLARGE'"
            )
            assert states == "discarded", (mode, states)
            assert (
                psql(
                    "select bool_and(expires_at = 'infinity'::timestamptz) "
                    "from pending_uploads where item_key = 'SDKLARGE'"
                )
                == "t"
            )
            registration = machine.succeed(
                f"curl -sS --max-time 60 -i -X POST {base}/users/1/items/SDKLARGE/file {auth} "
                f"-H 'If-Match: {digest}' -d 'upload={token}'"
            )
            assert registration.startswith("HTTP/1.1 400"), (mode, registration)
            assert library_version() == before
            print(f"SDK provider mode={mode} state={states} version={before}")
            print(response, registration)
        wire = machine.succeed("journalctl -u xotero-sdk-provider --no-pager")
        assert "POST /zotero/" in wire and "InternalError" in wire, wire
        print(wire)
    finally:
        machine.succeed("systemctl stop xotero-sdk-provider.service")
        machine.succeed("systemctl start rustfs.service")
        machine.wait_for_open_port(9000)

with subtest(
    "stream admission cancellation deadlines and restart use real PostgreSQL and RustFS"
):
    print(machine.succeed("python3 -u /etc/xotero-test/upload_stream.py", timeout=300))
    assert_attachment(
        "STREAM22", "5d41402abc4b2a76b9719d911017c592", "hello", "stream-live-pointer"
    )
    assert_attachment(
        "ATTACH22",
        "8b04d5e3775d298e78455efc5ca404d5",
        "first",
        "stream-unrelated-pointer",
    )

with subtest(
    "retirement migration preserves populated shared pointers and pending uploads"
):
    machine.succeed("sudo -u postgres createdb checkpoint9_upgrade")
    try:
        machine.succeed(
            "for migration in /etc/xotero-checkpoint9-migrations/00{0,1}*.sql; do "
            'case "$migration" in */0014*) continue;; esac; '
            'sudo -u postgres psql -v ON_ERROR_STOP=1 -d checkpoint9_upgrade -f "$migration"; done'
        )
        seed = """
            insert into library (id, kind, version) values (2, 'personal', 17);
            insert into file (library_id, item_key, md5, blob_md5, filename,
                              filesize, mtime, version, blob_key)
            values (1, 'UPGRADE2', 'original', 'bytes', 'first', 5, 9, 11, 'shared'),
                   (2, 'UPGRADE3', 'original', 'bytes', 'second', 5, 9, 17, 'shared');
            insert into pending_uploads (token_hash, library_id, authorizer_key_hash,
                        item_key, blob_key, md5, upload_md5, filename, filesize, mtime, state)
            values (decode(repeat('11',32),'hex'),1,decode(repeat('22',32),'hex'),
                    'UPGRADE4','pending','original','bytes','pending',5,9,'uploaded');
        """
        machine.succeed(
            "sudo -u postgres psql -v ON_ERROR_STOP=1 -d checkpoint9_upgrade -c "
            + shlex.quote(seed)
        )
        before = machine.succeed(
            "sudo -u postgres psql -At -d checkpoint9_upgrade -c "
            + shlex.quote(
                "select json_agg(f order by library_id)::text from file f; "
                "select row_to_json(p)::text from pending_uploads p"
            )
        )
        machine.succeed(
            "sudo -u postgres psql -v ON_ERROR_STOP=1 -d checkpoint9_upgrade "
            "-f /etc/xotero-checkpoint9-migrations/0014_blob_retirement.sql"
        )
        after = machine.succeed(
            "sudo -u postgres psql -At -d checkpoint9_upgrade -c "
            + shlex.quote(
                "select json_agg(f order by library_id)::text from file f; "
                "select row_to_json(p)::text from pending_uploads p"
            )
        )
        assert before == after, (before, after)
        for invalid in (
            "insert into storage_policy values (false,0)",
            "update storage_policy set max_issued_presign_ttl=-1",
            "insert into blob_retirements (blob_key,not_before) values ('',now())",
            "insert into blob_retirements (blob_key,not_before,state) values ('x',now(),'deleted')",
        ):
            machine.fail(
                "sudo -u postgres psql -v ON_ERROR_STOP=1 -d checkpoint9_upgrade -c "
                + shlex.quote(invalid)
            )
        print("RETIREMENT_UPGRADE shared_file_rows=2 pending_uploaded=1 unchanged=true")
    finally:
        machine.succeed("sudo -u postgres dropdb checkpoint9_upgrade")

with subtest(
    "registered blob retirement observes grace locks claims and durable retry"
):
    print(machine.succeed("python3 -u /etc/xotero-test/blob_retirement.py", timeout=240))

with subtest("selected collection and search queries preserve the key order"):
    for prefix in ("/users/101", "/groups/303"):
        for kind, resource, fixture_keys in (
            ("collection", "collections", ("SRTCLL22", "SRTCLL23", "SRTCLL24")),
            ("search", "searches", ("SRTSRC22", "SRTSRC23", "SRTSRC24")),
        ):
            url = f"{base}{prefix}/{resource}"
            rows: list[dict[str, object]] = [
                {"key": key, "name": f"Ordered {index}", "version": 0}
                for index, key in enumerate(fixture_keys)
            ]
            if kind == "search":
                for row in rows:
                    row["conditions"] = []
            body = shlex.quote(json.dumps(rows))
            result = machine.succeed(
                f"curl -fsS -X POST {listing_auth} --data-binary {body} {url}"
            )
            assert len(json.loads(result)["successful"]) == len(fixture_keys), result

            selected = f"{fixture_keys[2]},ABSENT22,{fixture_keys[0]},{fixture_keys[2]}"
            selection = f"{kind}Key={selected}"
            status, headers, body = listing_get(
                f"{url}?{selection}&{kind}Key={fixture_keys[1]}&sort={kind}KeyList&limit=1"
            )
            assert status == 200, (url, status, body)
            assert headers["total-results"] == "2", headers
            assert [item["key"] for item in json.loads(body)] == [fixture_keys[2]], body
            next_page = next(
                part.split(">")[0].lstrip(" <")
                for part in headers["link"].split(", <")
                if 'rel="next"' in part
            )
            assert parse_qs(urlsplit(next_page).query)[f"{kind}Key"] == [selected]
            status, _, body = listing_get(next_page)
            assert status == 200 and [item["key"] for item in json.loads(body)] == [
                fixture_keys[0]
            ]
            status, headers, body = listing_get(
                f"{url}?{selection}&order={kind}KeyList&sort=desc&format=keys"
            )
            assert status == 200 and body.splitlines() == [
                fixture_keys[0],
                fixture_keys[2],
            ], body
            assert headers["total-results"] == "2", headers
            assert listing_get(f"{url}?sort={kind}KeyList")[0] == 400


with subtest("selected item queries intersect filters and preserve page ordering"):
    for prefix, library_id in (("/users/101", 101), ("/groups/303", 303)):
        rows = [
            {
                "key": "SELAAA22",
                "itemType": "book",
                "title": "Alpha",
                "date": "1843",
                "tags": [{"tag": "selected"}, {"tag": "-literal"}],
                "creators": [{"creatorType": "author", "lastName": "Able"}],
            },
            {
                "key": "SELBBB22",
                "itemType": "book",
                "title": "Beta",
                "date": "1842",
                "tags": [{"tag": "selected"}],
                "creators": [{"creatorType": "author", "lastName": "Baker"}],
            },
            {
                "key": "SELCCC22",
                "itemType": "book",
                "title": "Beta",
                "date": "1842",
                "tags": [{"tag": "selected"}, {"tag": "excluded"}],
            },
            {"key": "SELDDD22", "itemType": "book", "title": "Deleted", "deleted": True, "tags": [{"tag": "selected"}]},
            {
                "key": "SELNTE22",
                "itemType": "note",
                "parentItem": "SELAAA22",
                "note": "Selected note",
            },
            {"key": "SELHIL22", "itemType": "annotation", "annotationType": "highlight"},
        ]
        if library_id == 303:
            rows[0]["title"] = "Alpha group"
        live_version = psql(f"select version from library where id = {library_id}").strip()
        machine.succeed(
            f"printf %s {shlex.quote(json.dumps(rows))} | curl -sf "
            f"-X POST {base}{prefix}/items {listing_auth} "
            f"-H 'If-Unmodified-Since-Version: {live_version}' "
            f"-H 'Content-Type: application/json' --data-binary @- "
            f"| jq -e '(.successful | length) == {len(rows)} and (.failed | length) == 0'"
        )
        version = str(int(live_version) + len(rows))
        selected = "SELCCC22,SELBBB22,SELAAA22,SELAAA22,SELDDD22,ABSENT22"

        def get_selected(fmt, expected, **filters):
            params = urlencode({"format": fmt, **filters}, doseq=True)
            status, headers, body = listing_get(f"{base}{prefix}/items?{params}")
            assert status == 200, (prefix, params, status, body)
            assert headers["last-modified-version"] == version, (params, headers)
            assert headers["content-type"] == (
                "text/plain" if fmt == "keys" else "application/json"
            ), (params, headers)
            assert headers["total-results"] == str(len(expected)), (params, headers)
            assert listing_keys(fmt, body) == expected, (params, body)
            return headers, body

        for fmt in ("json", "keys", "versions"):
            get_selected(
                fmt, ["SELBBB22", "SELAAA22"],
                itemKey=selected, sort="itemKeyList", tag=["selected", "-excluded"],
            )
            get_selected(
                fmt, ["SELAAA22", "SELBBB22"],
                itemKey=selected, sort="itemKeyList", direction="desc",
                tag=["selected", "-excluded"],
            )
            get_selected(
                fmt, ["SELCCC22"], itemKey=selected, tag=["selected", "excluded"]
            )
            get_selected(
                fmt,
                ["SELCCC22", "SELAAA22"],
                itemKey=selected,
                sort="itemKeyList",
                tag="excluded || -literal",
            )
            get_selected(fmt, [], itemKey=selected, itemType="annotation || note")
            get_selected(
                fmt,
                ["SELNTE22", "SELHIL22"],
                itemKey="SELNTE22,SELHIL22",
                itemType="annotation || note",
                sort="itemKeyList",
            )
            get_selected(fmt, [], itemKey="SELHIL22", tag="-absent")
            get_selected(fmt, ["SELAAA22"], itemKey=selected, tag=r"\-literal")
            get_selected(fmt, [], itemKey="SELDDD22", includeTrashed=0)
            get_selected(fmt, ["SELDDD22"], itemKey="SELDDD22", includeTrashed=1)
            get_selected(
                fmt,
                ["SELBBB22"],
                itemKey=selected,
                q="Beta",
                qmode="titleCreatorYear",
                tag="-excluded",
            )
            get_selected(fmt, [], itemKey="invalid", tag="selected")

        status, headers, body = listing_get(
            f"{base}{prefix}/items/top?format=json&itemKey=SELNTE22"
        )
        assert status == 200 and headers["last-modified-version"] == version, (status, headers)
        assert listing_keys("json", body) == ["SELNTE22"], body

        _, body = get_selected("json", ["SELAAA22"], itemKey="SELAAA22")
        payload = json.loads(body)[0]
        assert payload["library"]["id"] == library_id, payload
        assert payload["data"]["title"] == rows[0]["title"], payload
        assert payload["meta"]["numChildren"] == 1, payload
        assert payload["links"]["self"]["href"] == f"{base}{prefix}/items/SELAAA22", payload
        get_selected("keys", ["SELAAA22", "SELBBB22", "SELCCC22"], itemKey=selected, sort="title")
        get_selected("keys", ["SELAAA22", "SELBBB22", "SELCCC22"], itemKey=selected, sort="creator")
        get_selected("keys", ["SELBBB22", "SELCCC22", "SELAAA22"], itemKey=selected, sort="date", direction="asc")

        selected_headers, _ = get_selected(
            "keys",
            ["SELCCC22", "SELBBB22", "SELAAA22"],
            itemKey=selected,
            sort="itemKeyList",
            limit=1,
        )
        assert 'rel="next"' not in selected_headers.get("link", ""), selected_headers

        expected = ["SELAAA22", "SELBBB22", "SELCCC22"]
        page = f"{base}{prefix}/items?tag=selected&format=keys&sort=title&limit=1"
        for index, key in enumerate(expected):
            status, headers, body = listing_get(page)
            assert status == 200 and listing_keys("keys", body) == [key], (page, body)
            assert headers["last-modified-version"] == version, headers
            assert headers["total-results"] == str(len(expected)), headers
            links = [
                part.split(">")[0].lstrip(" <")
                for part in headers.get("link", "").split(", <")
                if 'rel="next"' in part
            ]
            if index == len(expected) - 1:
                assert links == [], links
            else:
                (page,) = links
                assert parse_qs(urlsplit(page).query)["tag"] == ["selected"], page

        params = urlencode({"itemKey": selected, "format": "keys", "start": 100, "tag": ["selected", "-excluded"]}, doseq=True)
        status, headers, body = listing_get(f"{base}{prefix}/items?{params}")
        assert status == 200 and body == "\n", (status, body)
        assert headers["total-results"] == "2", headers
        assert 'rel="next"' not in headers["link"], headers
        first = next(
            part.split(">")[0].lstrip(" <")
            for part in headers["link"].split(", <")
            if 'rel="first"' in part
        )
        status, headers, body = listing_get(first)
        assert status == 200 and headers["total-results"] == "2", (status, headers)
        assert listing_keys("keys", body) == ["SELBBB22", "SELAAA22"], body

    token = "selected-items-no-notes"
    token_hash = hashlib.sha256(token.encode()).hexdigest()
    psql(
        f"""insert into api_keys (id, user_id, name, token_hash)
            values (7102, 101, 'selected items no notes', decode('{token_hash}', 'hex'));
            insert into api_key_user_permissions (api_key_id, library, notes, write, files)
            values (7102, true, false, false, false)"""
    )
    restricted_auth = f"-H 'Zotero-API-Key: {token}' -H 'Zotero-API-Version: 3'"
    status, _, body = listing_get(f"{base}/users/101/items?itemKey=SELAAA22", restricted_auth)
    assert status == 200 and json.loads(body)[0]["meta"]["numChildren"] == 0, (status, body)
    for fmt in ("json", "keys", "versions"):
        status, headers, body = listing_get(
            f"{base}/users/101/items?format={fmt}&itemKey=SELNTE22,SELHIL22",
            restricted_auth,
        )
        assert status == 200 and headers["total-results"] == "1", (status, headers)
        assert listing_keys(fmt, body) == ["SELHIL22"], body
        assert listing_get(
            f"{base}/groups/303/items?format={fmt}&itemKey=SELAAA22",
            restricted_auth,
        )[0] == 403

with subtest("scoped tags count matching visible items"):
    shared = "r2 shared"
    encoded_tag = "r2 café +/*?#"
    collection_key = "R2CLL222"
    empty_collection = "R2EMPTY2"

    def facet_rows(prefix, suffix, request_auth=listing_auth, **params):
        url = f"{base}{prefix}/{suffix}"
        if params:
            url += "?" + urlencode(params, doseq=True)
        status, headers, body = listing_get(url, request_auth)
        assert status == 200, (url, status, body)
        assert headers["content-type"] == "application/json", headers
        return headers, json.loads(body)

    def facet_counts(rows):
        return {row["tag"]: row["meta"]["numItems"] for row in rows}

    def facet_write(prefix, library_id, endpoint, rows):
        version = psql(f"select version from library where id = {library_id}")
        machine.succeed(
            f"printf %s {shlex.quote(json.dumps(rows))} | curl -sf "
            f"-X POST {base}{prefix}/{endpoint} {listing_auth} "
            f"-H 'If-Unmodified-Since-Version: {version}' "
            "-H 'Content-Type: application/json' --data-binary @- "
            f"| jq -e '(.successful | length) == {len(rows)}'"
        )

    for prefix, library_id, unique in (
        ("/users/101", 101, "r2 personal"),
        ("/groups/303", 303, "r2 group"),
    ):
        facet_write(
            prefix,
            library_id,
            "collections",
            [
                {"key": collection_key, "name": "Tagged collection"},
                {"key": empty_collection, "name": "Empty collection"},
            ],
        )
        facet_write(
            prefix,
            library_id,
            "items",
            [
                {
                    "key": "R2BKAA22",
                    "itemType": "book",
                    "title": "Facet compass",
                    "collections": [collection_key],
                    "tags": [
                        {"tag": shared},
                        {"tag": unique},
                        {"tag": encoded_tag, "type": 1},
                    ],
                },
                {
                    "key": "R2EXTS22",
                    "itemType": "book",
                    "title": "Another book",
                    "tags": [
                        {"tag": shared},
                        {"tag": "r2 excluded"},
                        {"tag": "r2 outside"},
                    ],
                },
                {
                    "key": "R2NTE222",
                    "itemType": "note",
                    "note": "<p>Facet note</p><p>Second paragraph only</p>",
                    "parentItem": "R2BKAA22",
                    "tags": [{"tag": shared}, {"tag": "r2 child"}],
                },
                {
                    "key": "R2FILE22",
                    "itemType": "attachment",
                    "title": "Facet document",
                    "parentItem": "R2BKAA22",
                    "linkMode": "linked_url",
                    "tags": [{"tag": "r2 full text"}],
                },
                {
                    "key": "R2DEL222",
                    "itemType": "book",
                    "title": "Facet trash",
                    "deleted": True,
                    "collections": [collection_key],
                    "tags": [{"tag": shared}, {"tag": "r2 trashed"}],
                },
                {
                    "key": "R2BENCH2",
                    "itemType": "book",
                    "title": "Tag count fixture",
                    "tags": [{"tag": f"r2 benchmark {n:02}"} for n in range(25)],
                },
            ],
        )
        version = psql(f"select version from library where id = {library_id}")
        psql(
            f"insert into fulltext (library_id, item_key, content, version) "
            f"values ({library_id}, 'R2FILE22', 'Lantern', {version})"
        )

        scoped = f"collections/{collection_key}/items"
        expected_top = {shared: 1, unique: 1, encoded_tag: 1}
        headers, rows = facet_rows(
            prefix, f"{scoped}/top/tags", sort="title", itemQ="Facet"
        )
        assert headers["total-results"] == "3", headers
        assert headers["last-modified-version"] == version, headers
        assert facet_counts(rows) == expected_top, rows
        assert next(row for row in rows if row["tag"] == encoded_tag) == {
            "tag": encoded_tag,
            "links": {
                "self": {
                    "href": f"{base}{prefix}/tags/r2+caf%C3%A9+%2B%2F%2A%3F%23",
                    "type": "application/json",
                }
            },
            "meta": {"type": 1, "numItems": 1},
        }, rows
        assert facet_counts(facet_rows(prefix, f"{scoped}/tags")[1]) == {
            **expected_top,
            shared: 2,
            "r2 child": 1,
            "r2 full text": 1,
        }
        assert facet_counts(
            facet_rows(prefix, f"{scoped}/tags", itemQ="Facet note")[1]
        ) == {
            shared: 1,
            "r2 child": 1,
        }
        assert facet_rows(prefix, f"{scoped}/tags", itemQ="Second paragraph only")[1] == []
        assert facet_rows(prefix, f"{scoped}/tags", itemQ="Lantern")[1] == []
        assert facet_counts(
            facet_rows(
                prefix,
                f"{scoped}/tags",
                itemQ="Lantern",
                itemQMode="everything",
            )[1]
        ) == {"r2 full text": 1}
        assert facet_counts(
            facet_rows(prefix, "items/trash/tags", itemQ="Facet")[1]
        ) == {
            shared: 1,
            "r2 trashed": 1,
        }
        assert facet_rows(prefix, "items/tags", itemTag=[shared, "absent"])[1] == []
        assert (
            facet_counts(
                facet_rows(
                    prefix,
                    "items/tags",
                    itemTag=[shared, f"{unique} || r2 outside", "-r2 excluded"],
                )[1]
            )
            == expected_top
        )
        assert facet_counts(
            facet_rows(
                prefix,
                "items/tags",
                itemKey="R2BKAA22,R2EXTS22",
                itemType="book",
                tag=f"{shared} || {unique}",
                q="r2",
                qmode="startswith",
                tagType="0",
            )[1]
        ) == {shared: 2, unique: 1}
        assert facet_counts(
            facet_rows(
                prefix,
                "items/top/tags",
                itemKey="R2DEL222",
                includeTrashed=1,
            )[1]
        ) == {shared: 1, "r2 trashed": 1}
        assert (
            facet_rows(prefix, f"collections/{empty_collection}/items/top/tags")[1]
            == []
        )
        assert (
            listing_get(f"{base}{prefix}/collections/R2MISS22/items/top/tags")[0] == 404
        )

        headers, rows = facet_rows(
            prefix,
            "items/top/tags",
            sort="title",
            itemQ="Facet compass",
            itemTag=[shared, f"{unique} || {encoded_tag}"],
            limit=1,
        )
        assert headers["total-results"] == "3" and len(rows) == 1, (headers, rows)
        next_url = next(
            part.split(">")[0][1:]
            for part in headers["link"].split(", ")
            if 'rel="next"' in part
        )
        assert "itemTag=r2+shared&itemTag=" in next_url and "%2B%2F" in next_url, (
            next_url
        )
        status, next_headers, next_body = listing_get(next_url)
        assert status == 200 and next_headers["total-results"] == "3", next_headers
        assert [row["tag"] for row in json.loads(next_body)] == [unique], next_body
        headers, rows = facet_rows(
            prefix, "items/top/tags", itemQ="Facet compass", start=200
        )
        assert headers["total-results"] == "3" and rows == [], (headers, rows)
        assert listing_get(f"{base}{prefix}/items/tags?tag=a&tag=b")[0] == 400
        assert listing_get(f"{base}{prefix}/items/tags?format=keys")[0] == 400
        assert facet_counts(
            facet_rows(
                prefix,
                "tags",
                itemQ="impossible",
                itemTag="absent",
                tag=shared,
            )[1]
        ) == {shared: 3}

    assert facet_counts(
        facet_rows(
            "/users/101",
            "items/tags",
            restricted_auth,
            tag=shared,
        )[1]
    ) == {shared: 2}
    assert (
        facet_rows("/users/101", "items/tags", restricted_auth, itemQ="Facet note")[1]
        == []
    )
    assert facet_counts(
        facet_rows(
            "/users/101",
            f"collections/{collection_key}/items/tags",
            restricted_auth,
            tag=f"{shared} || r2 child",
        )[1]
    ) == {shared: 1}
    assert facet_counts(
        facet_rows(
            "/users/101",
            "tags",
            restricted_auth,
            tag=f"{shared} || r2 child",
        )[1]
    ) == {shared: 3, "r2 child": 1}
    for suffix in (
        "tags",
        "items/tags",
        "items/top/tags",
        "items/trash/tags",
        f"collections/{collection_key}/items/tags",
        f"collections/{collection_key}/items/top/tags",
    ):
        assert listing_get(f"{base}/groups/303/{suffix}", auth)[0] == 403

    facet_write("/users/101", 101, "items", [
        {"key": "R2UTF222", "itemType": "note", "note": "<p>" + "a" * 75 + "🌻한</p>",
         "tags": [{"tag": "whole character"}]},
        {"key": "R2UTF333", "itemType": "note", "note": "<p>" + "a" * 77 + "🌻</p>",
         "tags": [{"tag": "partial character"}]},
    ])
    assert facet_counts(facet_rows("/users/101", "items/tags", itemQ="🌻")[1]) == {
        "whole character": 1
    }
    assert facet_rows("/users/101", "items/tags", itemQ="🌻한")[1] == []

with subtest("personal publication membership, pages and note permissions"):
    psql(
        """update object set data = data || '{"inPublications":true}'::jsonb
           where library_id = 101 and kind = 'item'
             and key in ('R2BKAA22', 'R2NTE222', 'R2DEL222', 'R2EXTS22')"""
    )
    prefix = "/users/101"
    path = "publications/items"
    params = {"q": "Facet", "includeTrashed": 1}
    _, rows = facet_rows(prefix, f"{path}/top", **params)
    assert [r["key"] for r in rows] == ["R2BKAA22"]
    assert rows[0]["meta"]["numChildren"] == 1
    _, rows = facet_rows(prefix, f"{path}/top", restricted_auth, **params)
    assert [r["key"] for r in rows] == ["R2BKAA22"]
    assert rows[0]["meta"]["numChildren"] == 0
    assert facet_counts(facet_rows(prefix, f"{path}/tags", itemQ="Facet note")[1]) == {
        shared: 1, "r2 child": 1,
    }
    assert facet_rows(prefix, f"{path}/tags", restricted_auth, itemQ="Facet note")[1] == []
    for fmt in ["json", "keys"]:
        url = f"{base}{prefix}/{path}/top?" + urlencode({
            "format": fmt, "sort": "title", "direction": "asc", "limit": 1, "tag": shared,
        })
        for index, key in enumerate(["R2EXTS22", "R2BKAA22"]):
            status, headers, body = listing_get(url)
            assert status == 200 and headers["total-results"] == "2", (status, headers, body)
            assert listing_keys(fmt, body) == [key], body
            next_urls = [
                part.split(">")[0].lstrip(" <") for part in headers.get("link", "").split(",")
                if 'rel="next"' in part
            ]
            if index == 0:
                [url] = next_urls
            else:
                assert next_urls == []
    assert listing_get(f"{base}{prefix}/{path}/top?format=versions")[0] == 400
    for suffix in ["top", "tags"]:
        assert listing_get(f"{base}/groups/303/{path}/{suffix}")[0] == 404
        assert listing_get(f"{base}/users/101/{path}/{suffix}", auth)[0] == 403


with subtest("item children follow parent type, library and note permissions"):
    facet_write("/users/101", 101, "items", [
        {"key": "CHPDF222", "itemType": "attachment", "parentItem": "SELAAA22",
         "contentType": "application/pdf", "linkMode": "imported_file"},
        {"key": "CHANN222", "itemType": "annotation", "parentItem": "CHPDF222",
         "annotationType": "highlight"},
        {"key": "CHIMG222", "itemType": "attachment", "parentItem": "SELNTE22",
         "contentType": "image/png", "linkMode": "embedded_image"},
        {"key": "CHURL222", "itemType": "attachment", "contentType": "application/pdf",
         "linkMode": "linked_url"},
        {"key": "CHEPB222", "itemType": "attachment", "contentType": "application/epub+zip",
         "linkMode": "linked_file"},
        {"key": "CHHTM222", "itemType": "attachment", "contentType": "text/html",
         "linkMode": "imported_url"},
    ])

    psql("""insert into object (library_id, kind, key, version, data) values
        (101, 'item', 'CHSTRAY2', 1, '{"itemType":"annotation","parentItem":"SELAAA22"}'),
        (101, 'item', 'CHQRPH22', 1, '{"itemType":"note","parentItem":"CHMISS22"}')""")

    def children(parent_key, request_auth=listing_auth, **params):
        url = f"{base}/users/101/items/{parent_key}/children?{urlencode(params)}"
        return listing_get(url, request_auth)

    for parent_key, request_auth, expected_child_keys in (
        ("SELAAA22", listing_auth, ["CHPDF222", "SELNTE22"]),
        ("SELAAA22", restricted_auth, ["CHPDF222"]),
        ("SELNTE22", listing_auth, ["CHIMG222"]),
        ("CHPDF222", restricted_auth, ["CHANN222"]),
        ("CHANN222", listing_auth, []),
        ("CHEPB222", listing_auth, []),
        ("CHHTM222", listing_auth, []),
    ):
        status, headers, body = children(parent_key, request_auth)
        assert status == 200 and headers["total-results"] == str(len(expected_child_keys)), (parent_key, status, headers)
        assert sorted(listing_keys("json", body)) == expected_child_keys, (parent_key, body)
    status, headers, body = listing_get(f"{base}/groups/303/items/SELAAA22/children")
    assert status == 200 and headers["total-results"] == "1", (status, headers, body)
    assert listing_keys("json", body) == ["SELNTE22"], body
    assert children("CHIMG222")[0] == 400
    assert children("CHURL222")[0] == 400
    assert children("SELNTE22", restricted_auth)[0] == 404
    assert children("CHMISS22")[0] == 404
    assert listing_get(f"{base}/groups/303/items/CHPDF222/children")[0] == 404

    status, headers, body = children("SELAAA22", format="keys", limit=1, start=2)
    assert status == 200 and headers["total-results"] == "2" and body == "\n", (status, headers, body)
    assert f"{base}/users/101/items/SELAAA22/children?" in headers["link"], headers
    status, headers, body = children("SELAAA22", format="versions", itemKey="SELNTE22,CHANN222")
    assert status == 200 and headers["total-results"] == "1", (status, headers, body)
    assert listing_keys("versions", body) == ["SELNTE22"], body

with subtest("tag page size does not add PostgreSQL queries per tag"):
    tag_cost_probe = r"""
import json
import os
import re
import statistics
import subprocess
import time
from urllib.parse import urlencode
from urllib.request import Request, urlopen

origin = "http://localhost:8189/users/101"
headers = {"Zotero-API-Key": "listing-fixture-key", "Zotero-API-Version": "3"}

def fetch(scope, limit):
    params = {"q": "r2 benchmark", "sort": "title", "limit": limit}
    if scope == "items/top/tags":
        params["itemQ"] = "Tag count fixture"
    before = time.perf_counter_ns()
    with urlopen(Request(f"{origin}/{scope}?{urlencode(params)}", headers=headers), timeout=10) as response:
        status = response.status
        total = response.headers.get("Total-Results")
        body = response.read()
    elapsed_ms = (time.perf_counter_ns() - before) / 1_000_000
    assert status == 200 and total == "25", (scope, limit, status, total)
    rows = json.loads(body)
    assert [(row["tag"], row["meta"]["numItems"]) for row in rows] == [
        (f"r2 benchmark {n:02}", 1) for n in range(limit)
    ], (scope, limit, rows)
    return elapsed_ms

def log_statements(enable):
    command = "alter system set log_statement = 'all'" if enable else "alter system reset log_statement"
    for statement in (command, "select pg_reload_conf()"):
        subprocess.run(["sudo", "-u", "postgres", "psql", "-v", "ON_ERROR_STOP=1",
                        "-Atc", statement], check=True, stdout=subprocess.DEVNULL)

def journal(*args):
    subprocess.run(["journalctl", "--sync"], check=True)
    return subprocess.check_output(["journalctl", "-u", "postgresql", "-o", "cat", *args], text=True)

scopes = ("tags", "items/top/tags")
limits = (1, 25)
samples = {(scope, limit): [] for scope in scopes for limit in limits}
print("R2_TAG_COST_ENV", os.cpu_count(), os.getloadavg(), flush=True)
for scope, limit in samples:
    fetch(scope, limit)
for _ in range(6):
    for (scope, limit), times in samples.items():
        times.append(fetch(scope, limit))

log_statements(True)
try:
    for scope in scopes:
        counts = []
        for limit in limits:
            cursor = journal("-n", "1", "--show-cursor").rsplit("-- cursor: ", 1)[1].strip()
            fetch(scope, limit)
            lines = journal("--after-cursor", cursor).splitlines()
            statements = [line for line in lines if re.search(r"LOG:\s+(?:execute .*:|statement:)", line)]
            counts.append(len(statements))
            assert sum("with facets as (" in line for line in statements) == 1, statements
            times = samples[(scope, limit)]
            print("R2_TAG_COST", scope, limit, "postgres_statements", counts[-1],
                  "http_ms", times, "median_ms", statistics.median(times), flush=True)
        assert counts[0] == counts[1], (scope, counts)
finally:
    log_statements(False)
"""
    print(machine.succeed("python3 -u -c " + shlex.quote(tag_cost_probe), timeout=60))


api_baseline_guest_helpers = r"""
import json
import math
import os
import re
import subprocess
import time
from urllib.request import Request, urlopen

origin = "http://localhost:8189"
headers = {"Zotero-API-Key": "listing-fixture-key", "Zotero-API-Version": "3"}


def timed_request(request):
    started = time.perf_counter_ns()
    with urlopen(request, timeout=10) as response:
        status = response.status
        last_modified = response.headers.get("Last-Modified-Version")
        body = response.read()
    elapsed_ms = (time.perf_counter_ns() - started) / 1_000_000
    return status, last_modified, body, elapsed_ms


def set_statement_logging(enabled):
    sql = ("alter system set log_statement = 'all'" if enabled
           else "alter system reset log_statement")
    for statement in (sql, "select pg_reload_conf()"):
        subprocess.run(["sudo", "-u", "postgres", "psql", "-v", "ON_ERROR_STOP=1",
                        "-Atc", statement], check=True, stdout=subprocess.DEVNULL)


def journal(*args):
    subprocess.run(["journalctl", "--sync"], check=True)
    return subprocess.check_output(["journalctl", "-u", "postgresql", "-o", "cat",
                                    *args], text=True)
"""


with subtest("single-object conditional read and write baseline records p95 and statement counts"):
    single_object_probe = api_baseline_guest_helpers + r"""

scopes = (("personal", "/users/101", 101, "APERF222"),
          ("private-group", "/groups/303", 303, "APERF223"))
shapes = [(name, prefix, library_id, key, operation)
          for name, prefix, library_id, key in scopes
          for operation in ("get", "patch")]
states = {}
samples = {(name, operation): [] for name, prefix, library_id, key, operation in shapes}
patch_counts = {name: 0 for name, prefix, library_id, key in scopes}


def get_object(name, prefix, key, state):
    request = Request(f"{origin}{prefix}/items/{key}", headers=headers)
    status, last_modified, body, elapsed_ms = timed_request(request)
    result = json.loads(body)
    assert status == 200 and last_modified == str(state["version"]), (name, status, last_modified)
    assert result["key"] == key and result["version"] == state["version"], (name, result)
    assert result["data"]["title"] == state["title"], (name, result)
    return elapsed_ms


def patch_object(name, prefix, key, state):
    patch_counts[name] += 1
    title = f"A03 changing title {name} {patch_counts[name]:03}"
    payload = json.dumps({"key": key, "version": state["version"], "title": title}).encode()
    request = Request(
        f"{origin}{prefix}/items/{key}",
        data=payload,
        headers={**headers, "Content-Type": "application/json",
                 "If-Unmodified-Since-Version": str(state["version"])},
        method="PATCH",
    )
    status, last_modified, body, elapsed_ms = timed_request(request)
    next_version = state["version"] + 1
    assert status == 204 and body == b"", (name, status, body)
    assert last_modified == str(next_version), (name, last_modified, next_version)
    state.update(version=next_version, title=title)
    return elapsed_ms


def fetch(shape):
    name, prefix, _, key, operation = shape
    if operation == "get":
        return get_object(name, prefix, key, states[name])
    return patch_object(name, prefix, key, states[name])


build_id = subprocess.check_output(
    ["systemctl", "show", "xotero.service", "--property=ExecStart", "--value"],
    text=True,
).strip()
print("A03_SINGLE_OBJECT_ENV", json.dumps({
    "cpu_count": os.cpu_count(), "load_average": os.getloadavg(),
    "build_id": build_id, "warmups": 5, "samples": 30,
}, sort_keys=True), flush=True)

original_versions = {}
try:
    for name, prefix, library_id, key in scopes:
        original_version = int(subprocess.check_output(
            ["sudo", "-u", "xotero", "psql", "-v", "ON_ERROR_STOP=1", "-At",
             "-d", "xotero", "-c", f"select version from library where id = {library_id}"],
            text=True,
        ).strip())
        states[name] = {"version": original_version, "title": f"A03 seed {name}"}
        seed = json.dumps({
            "key": key, "version": original_version, "itemType": "book",
            "title": states[name]["title"],
        }).replace("'", "''")
        subprocess.run([
            "sudo", "-u", "xotero", "psql", "-v", "ON_ERROR_STOP=1", "-d", "xotero",
            "-c", f"insert into object (library_id, kind, key, version, data) "
                  f"values ({library_id}, 'item', '{key}', {original_version}, '{seed}')",
        ], check=True, stdout=subprocess.DEVNULL)
        original_versions[library_id] = original_version

    for _ in range(5):
        for shape in shapes:
            fetch(shape)
    for _ in range(30):
        for shape in shapes:
            samples[shape[0], shape[4]].append(fetch(shape))

    set_statement_logging(True)
    try:
        statement_counts = {}
        for shape in shapes:
            name, prefix, library_id, key, operation = shape
            cursor = journal("-n", "1", "--show-cursor").rsplit("-- cursor: ", 1)[1].strip()
            fetch(shape)
            lines = journal("--after-cursor", cursor).splitlines()
            statements = [line for line in lines
                          if re.search(r"LOG:\s+(?:execute .*:|statement:)", line)]
            assert statements, (name, operation, lines)
            statement_counts[name, operation] = len(statements)
    finally:
        set_statement_logging(False)

    for name, prefix, library_id, key in scopes:
        state = states[name]
        stored = subprocess.check_output([
            "sudo", "-u", "xotero", "psql", "-v", "ON_ERROR_STOP=1", "-At",
            "-d", "xotero", "-c",
            "select l.version = o.version "
            "and (o.data->>'version')::bigint = o.version "
            f"and o.version = {state['version']} "
            f"and o.data->>'title' = '{state['title']}' "
            "from library l join object o on o.library_id = l.id "
            f"where l.id = {library_id} and o.kind = 'item' and o.key = '{key}'",
        ], text=True).strip()
        assert stored == "t", (name, state, stored)

    for name, prefix, library_id, key, operation in shapes:
        times = sorted(samples[name, operation])
        assert len(times) == 30, (name, operation, len(times))
        p95 = times[math.ceil(0.95 * len(times)) - 1]
        print("A03_SINGLE_OBJECT", name, operation, "samples", len(times),
              "http_p95_ms", round(p95, 3), "http_min_ms", round(times[0], 3),
              "http_max_ms", round(times[-1], 3), "postgres_statements",
              statement_counts[name, operation], "written_version", states[name]["version"],
              flush=True)
finally:
    for name, prefix, library_id, key in scopes:
        if library_id not in original_versions:
            continue
        cleanup = "begin; "
        cleanup += f"delete from object where library_id = {library_id} and kind = 'item' and key = '{key}'; "
        cleanup += f"delete from deletion where library_id = {library_id} and kind = 'item' and key = '{key}'; "
        cleanup += f"update library set version = {original_versions[library_id]} where id = {library_id}; "
        cleanup += "commit"
        subprocess.run(["sudo", "-u", "xotero", "psql", "-v", "ON_ERROR_STOP=1",
                        "-d", "xotero", "-c", cleanup], check=True,
                       stdout=subprocess.DEVNULL)
"""
    print(machine.succeed("python3 -u -c " + shlex.quote(single_object_probe), timeout=180))


with subtest("bulk settings write baseline records p95 and statement counts"):
    bulk_settings_probe = api_baseline_guest_helpers + r"""

scopes = (("personal", "/users/101", 101), ("private-group", "/groups/303", 303))
keys = ("a06BulkSettingA", "a06BulkSettingB")
sql_keys = ", ".join(f"'{key}'" for key in keys)
warmups, sample_count = 5, 30
samples = {name: [] for name, _, _ in scopes}
versions = {}
original_versions = {}
request_counts = {name: 0 for name, _, _ in scopes}


def psql(query):
    return subprocess.check_output(
        ["sudo", "-u", "xotero", "psql", "-v", "ON_ERROR_STOP=1", "-At",
         "-d", "xotero", "-c", query],
        text=True,
    ).strip()


def payload_for(sequence):
    return {key: {"value": f"{key}-{sequence:02d}"} for key in keys}


def post_settings(name, prefix):
    before = versions[name]
    request_counts[name] += 1
    request = Request(
        f"{origin}{prefix}/settings",
        data=json.dumps(payload_for(request_counts[name])).encode(),
        headers={**headers, "Content-Type": "application/json",
                 "If-Unmodified-Since-Version": str(before)},
        method="POST",
    )
    status, last_modified, body, elapsed_ms = timed_request(request)
    assert (status, last_modified, body) == (204, str(before + 1), b""), (
        name, before, status, last_modified, body
    )
    versions[name] = before + 1
    return elapsed_ms


print("A06_BULK_SETTINGS_ENV", json.dumps({
    "cpu_count": os.cpu_count(), "load_average": os.getloadavg(),
    "warmups": warmups, "samples": sample_count,
}, sort_keys=True), flush=True)

try:
    for name, _, library_id in scopes:
        version = int(psql(f"select version from library where id = {library_id}"))
        seed = payload_for(0)
        rows = ", ".join(
            f"({library_id}, '{key}', {version}, '{json.dumps(seed[key]['value'])}')"
            for key in keys
        )
        psql(f"insert into setting (library_id, key, version, value) values {rows}")
        original_versions[library_id] = version
        versions[name] = version

    for _ in range(warmups):
        for name, prefix, _ in scopes:
            post_settings(name, prefix)
    for _ in range(sample_count):
        for name, prefix, _ in scopes:
            samples[name].append(post_settings(name, prefix))

    set_statement_logging(True)
    try:
        statement_counts = {}
        for name, prefix, _ in scopes:
            cursor = journal("-n", "1", "--show-cursor").rsplit("-- cursor: ", 1)[1].strip()
            post_settings(name, prefix)
            lines = journal("--after-cursor", cursor).splitlines()
            statements = [line for line in lines
                          if re.search(r"LOG:\s+(?:execute .*:|statement:)", line)]
            assert statements, (name, lines)
            statement_counts[name] = len(statements)
    finally:
        set_statement_logging(False)

    for name, _, library_id in scopes:
        version = versions[name]
        stored = json.loads(psql(
            f'''select jsonb_build_object('library', l.version,
                'settings', (select jsonb_object_agg(s.key,
                    jsonb_build_object('value', s.value, 'version', s.version))
                    from setting s where s.library_id = l.id and s.key in ({sql_keys})),
                'deleted', (select count(*) from deletion d
                    where d.library_id = l.id and d.kind = 'setting' and d.key in ({sql_keys})))
                from library l where l.id = {library_id}'''
        ))
        assert request_counts[name] == warmups + sample_count + 1, (name, request_counts[name])
        assert version == original_versions[library_id] + request_counts[name], (name, version)
        expected = {
            "library": version,
            "settings": {key: entry | {"version": version}
                         for key, entry in payload_for(request_counts[name]).items()},
            "deleted": 0,
        }
        assert stored == expected, (name, stored)
        times = sorted(samples[name])
        assert len(times) == sample_count, (name, len(times))
        p95 = times[math.ceil(0.95 * len(times)) - 1]
        print("A06_BULK_SETTINGS", name, "sample_requests", len(times),
              "settings_per_request", len(keys), "http_p95_ms", round(p95, 3),
              "http_min_ms", round(times[0], 3), "http_max_ms", round(times[-1], 3),
              "postgres_statements", statement_counts[name], "written_version", version,
              flush=True)
finally:
    for library_id, version in original_versions.items():
        psql(f'''begin;
            delete from setting where library_id = {library_id} and key in ({sql_keys});
            delete from deletion where library_id = {library_id}
              and kind = 'setting' and key in ({sql_keys});
            update library set version = {version} where id = {library_id};
            commit;''')
"""
    print(machine.succeed("python3 -u -c " + shlex.quote(bulk_settings_probe), timeout=180))
