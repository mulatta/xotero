"""End-to-end coverage of the xotero sync API, driven over HTTP against the
nixosModule-deployed service. Grouped by flow rather than per endpoint, since
each run boots a VM."""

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


def psql(sql):
    escaped = sql.replace("'", "'\"'\"'")
    return machine.succeed(
        f"sudo -u xotero psql -v ON_ERROR_STOP=1 -At -d xotero -c '{escaped}'"
    ).strip()


def library_version():
    return machine.succeed(
        f"curl -sf -D - -o /dev/null '{base}/users/1/items?format=versions&since=0' {auth} "
        f"| grep -i last-modified-version | tr -d '\\r' | cut -d' ' -f2"
    ).strip()


def restart_xotero():
    machine.succeed("systemctl reset-failed xotero.service")
    machine.succeed("systemctl restart xotero.service")
    machine.wait_for_unit("xotero.service")
    machine.wait_for_open_port(8189)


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

# Create the attachment bucket in the S3 store before any upload.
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
    # GET /login renders a consent page only — it does NOT authorize, so a
    # prefetch or cross-site GET can't silently grant the key.
    machine.succeed(f"curl -sf '{login_url}' | grep -qi 'Authorize'")
    machine.succeed(
        f"curl -sf {base}/keys/sessions/{token} | jq -e '.status == \"pending\"'"
    )
    machine.succeed(f"curl -sf {base}/keys/sessions/{token} | jq -e '.apiKey == null'")
    restart_xotero()
    machine.succeed(
        f"curl -sf {base}/keys/sessions/{token} | jq -e '.status == \"pending\"'"
    )
    # A cross-site form POST (foreign Origin) is refused even with a valid identity.
    assert (
        http_code(
            f"-X POST {base}/login -H 'Origin: https://evil.example' {oidc} -d 'session={token}'"
        )
        == "403"
    )
    # Authorization requires both stable OIDC claims and their exact configured pair.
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

    # The consent POST (Approve) with the exact identity completes the flow.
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
    assert http_code(f"{base}/login") == "400"  # missing ?session
    assert http_code(f"{base}/login?session=nope") == "404"  # unknown session
    assert http_code(f"-X POST {base}/login {oidc} -d 'session=nope'") == "404"
    assert http_code(f"{base}/keys/sessions/nope") == "404"


def fetch_public(path):
    status = machine.succeed(
        f"curl -sS -D /tmp/public.h -o /tmp/public.b -w '%{{http_code}}' '{base}{path}'"
    )
    return int(status), machine.succeed("cat /tmp/public.h").lower()


def public(path):
    status, headers = fetch_public(path)
    return status, machine.succeed("cat /tmp/public.b"), headers


with subtest("public metadata and templates follow the pinned schema"):
    # No API key: Web Library reads these before any library is selected.
    status, head = fetch_public("/schema")
    assert status == 200 and "content-type: application/json" in head, (status, head)
    machine.succeed("cmp /tmp/public.b /etc/xotero-test/zotero-schema.json")
    with open(pinned_schema, "rb") as schema_file:
        schema = json.load(schema_file)
    assert f"zotero-schema-version: {schema['version']}" in head, head
    special = {"note", "attachment", "annotation"}
    regular = [t for t in schema["itemTypes"] if t["itemType"] not in special]
    french = schema["locales"]["fr-FR"]

    status, body, head = public("/itemTypes?locale=fr")
    listed = json.loads(body)
    assert status == 200 and "content-type: application/json" in head
    assert [t["itemType"] for t in listed if t["itemType"] in special] == ["note"]
    assert len(listed) == len(regular) + 1
    assert [t["localized"].encode() for t in listed] == sorted(
        t["localized"].encode() for t in listed
    )
    assert {"itemType": "book", "localized": french["itemTypes"]["book"]} in listed

    status, body, _ = public("/itemTypes?locale=xx-YY")
    assert status == 200
    assert {"itemType": "book", "localized": "Book"} in json.loads(body)

    status, body, _ = public("/itemFields")
    fields = json.loads(body)
    used = {f["field"] for t in schema["itemTypes"] for f in t["fields"]}
    assert {f["field"] for f in fields} == used and len(fields) == len(used)
    assert {"field": "title", "localized": "Title"} in fields

    assert json.loads(public("/creatorFields?locale=fr-FR")[1]) == [
        {"field": "firstName", "localized": "First"},
        {"field": "lastName", "localized": "Last"},
        {"field": "name", "localized": "Name"},
    ]

    for item_type in regular:
        name = item_type["itemType"]
        names = [f["field"] for f in item_type["fields"]]
        primary = [
            c["creatorType"] for c in item_type["creatorTypes"] if c.get("primary")
        ]
        status, body, _ = public(f"/items/new?itemType={name}")
        template = json.loads(body)
        assert status == 200, (name, status, body)
        assert list(template) == [
            "itemType",
            names[0],
            "creators",
            *names[1:],
            "tags",
            "collections",
            "relations",
        ], (name, list(template))
        assert template["creators"] == [
            {"creatorType": primary[0], "firstName": "", "lastName": ""}
        ], name
        assert all(template[field] == "" for field in names), name
        status, body, _ = public(f"/itemTypeFields?itemType={name}")
        assert [f["field"] for f in json.loads(body)] == names, name
        status, body, _ = public(f"/itemTypeCreatorTypes?itemType={name}&locale=fr-FR")
        creators = json.loads(body)
        assert creators[0]["creatorType"] == primary[0], name
        assert {c["creatorType"] for c in creators} == {
            c["creatorType"] for c in item_type["creatorTypes"]
        }, name
        rest = [c["localized"].encode() for c in creators[1:]]
        assert rest == sorted(rest), name

    assert json.loads(public("/items/new?itemType=note")[1]) == {
        "itemType": "note",
        "note": "",
        "tags": [],
        "collections": [],
        "relations": {},
    }
    for mode in ("imported_file", "imported_url", "linked_file", "linked_url"):
        template = json.loads(
            public(f"/items/new?itemType=attachment&linkMode={mode}")[1]
        )
        expected = ["itemType", "linkMode", "title", "accessDate"]
        expected += ["url"] if mode.endswith("_url") else []
        expected += [
            "note",
            "tags",
            "collections",
            "relations",
            "contentType",
            "charset",
        ]
        expected += ["path"] if mode == "linked_file" else []
        expected += ["filename", "md5", "mtime"] if mode.startswith("imported_") else []
        assert list(template) == expected, (mode, list(template))
        assert template["linkMode"] == mode
    assert json.loads(
        public("/items/new?itemType=attachment&linkMode=embedded_image")[1]
    ) == {
        "itemType": "attachment",
        "linkMode": "embedded_image",
        "parentItem": "",
        "contentType": "",
        "filename": "",
        "md5": None,
        "mtime": None,
    }
    for kind in ("highlight", "note", "image", "ink", "underline", "text"):
        template = json.loads(
            public(f"/items/new?itemType=annotation&annotationType={kind}")[1]
        )
        expected = ["itemType", "parentItem", "annotationType"]
        expected += ["annotationText"] if kind in ("highlight", "underline") else []
        expected += [
            "annotationComment",
            "annotationColor",
            "annotationPageLabel",
            "annotationSortIndex",
            "annotationPosition",
            "tags",
        ]
        assert list(template) == expected, (kind, list(template))
        assert template["annotationSortIndex"] == "00000|000000|00000"
        position = {"pageIndex": 0, "rects": []}
        if kind == "ink":
            position = {"pageIndex": 0, "paths": [], "width": 2}
        if kind == "image":
            position |= {"width": 0, "height": 0}
        assert template["annotationPosition"] == position, kind

    stamp = f"zotero-schema-version: {schema['version']}"
    for args in (f"{base}/users/1/items {auth}", f"{base}/users/1/items"):
        head = machine.succeed(f"curl -sS -o /dev/null -D - {args}").lower()
        assert stamp in head, (args, head)
    # A presented key must be valid even where no key is required.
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

    assert public("/itemTypeCreatorTypes?itemType=note")[:2] == (200, "[]")
    for path, message in (
        ("/items/new", "'itemType' not provided"),
        ("/items/new?itemType=nope", "Invalid item type 'nope'"),
        ("/items/new?itemType=attachment", "linkMode required for itemType=attachment"),
        ("/items/new?itemType=attachment&linkMode=nope", "Invalid linkMode 'nope'"),
        (
            "/items/new?itemType=annotation",
            "annotationType required for itemType=annotation",
        ),
        (
            "/items/new?itemType=annotation&annotationType=nope",
            "Invalid annotationType 'nope'",
        ),
        ("/itemTypeFields", "'itemType' not provided"),
        ("/itemTypeFields?itemType=annotation", "Invalid item type 'annotation'"),
        ("/itemTypeCreatorTypes?itemType=nope", "Invalid item type 'nope'"),
    ):
        assert public(path)[:2] == (400, message), (path, public(path)[:2])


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
    for bad in ["HASOABC2", "HAS0ABC2", "SHORTKY", "TOOLONGKY", "lowercs2"]:
        machine.succeed(
            f"curl -sf -X POST {base}/users/1/items {auth} "
            f"-H 'If-Unmodified-Since-Version: {before}' "
            f"""-d '[{{"key":"{bad}","itemType":"book"}}]' """
            f"""| jq -e '.failed."0".code == 400 and .successful == {{}}'"""
        )
    assert library_version() == before
    machine.succeed(
        f"curl -sf '{base}/users/1/items?itemKey=HASOABC2&format=json' {auth} | jq -e '. == []'"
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
    # md5 of "hello"; the upload endpoint verifies the bytes against it.
    md5 = "5d41402abc4b2a76b9719d911017c592"
    # Authorization returns an unguessable upload token (not the item key).
    token = machine.succeed(
        f"curl -sf -X POST {base}/users/1/items/ATTACH22/file {auth} "
        f"-H 'If-None-Match: *' "
        f"-d 'md5={md5}&filename=t.pdf&filesize=5&mtime=1700000000000' "
        f"| jq -r .uploadKey"
    ).strip()
    assert token and token != "ATTACH22", token
    # Bytes are POSTed to the token URL (xotero verifies them and PUTs to S3);
    # registration then commits via the token.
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
    # The 302 carries the md5/mtime headers and a Location that is a pre-signed
    # GET URL pointing straight at the S3 store; follow it (no API key) to read
    # the bytes, the way the stock client downloads from a presigned URL.
    location = machine.succeed(
        f"curl -sf -D /tmp/dlhdr -o /dev/null {base}/users/1/items/ATTACH22/file {auth} "
        f"&& grep -i '^location:' /tmp/dlhdr | tr -d '\\r' | awk '{{print $2}}'"
    ).strip()
    machine.succeed(f"grep -iq 'zotero-file-md5: {md5}' /tmp/dlhdr")
    # The redirect targets the object store directly, not this server.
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

    # Streaming interruption can leave multipart state under this exact key.
    # Restart discards it instead of reusing a candidate with uncertain bytes.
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

    # Uploaded bytes are an immutable candidate. Until registration commits its
    # DB pointer, readers must still receive the old metadata and old bytes.
    assert_attachment("ATTACH22", old_md5, "hello", "replacement-before-restart")

    # Uploaded candidate also survives restart so desktop can finish registration
    # without re-uploading bytes.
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
    # Then: publishing the replacement durably retires the displaced pointer in
    # the same transaction, without deleting its still-valid download bytes.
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
    # Verification happens at the upload step now (the bytes go straight to S3),
    # so a mismatch is refused there rather than at registration.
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
    # Authorize but never PUT the bytes, then try to register: the object was
    # never stored, so registration must refuse rather than commit metadata.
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
    # The item key becomes an object key in the bucket and a path component in
    # URLs, so a key with '.'/'/' (path traversal) must be refused.
    assert (
        http_code(
            f"-X POST {base}/users/1/items/bad..key/file {auth} "
            f"-H 'If-None-Match: *' -d 'md5=x&filename=t&filesize=1&mtime=1'"
        )
        == "400"
    )

with subtest("annotations round-trip as ordinary items"):
    # Highlights/notes are items (itemType annotation/note), so they sync through
    # the same opaque object path rather than any dedicated endpoint.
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
    # The per-item version must equal the value in the versions map, else the
    # client re-downloads content it already holds every sync.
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
    # Seed a couple of distinct items to query over.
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

    # Title and creator search (titleCreatorYear, the default qmode).
    assert keys("q=borrow") == "QBQQK223", keys("q=borrow")
    assert keys("q=klabnik") == "QBQQK223", keys("q=klabnik")
    # Type filter, including negation.
    assert "QBQQK223" in keys("itemType=book")
    assert "QART2223" not in keys("itemType=book")
    assert "QART2223" in keys("itemType=-book")
    # Tags: repeated key is AND, only the book carries both.
    assert keys("tag=rustlang&tag=systems") == "QBQQK223"
    assert keys("tag=rustlang") == "QART2223,QBQQK223"
    # Full-text only matches under qmode=everything (ATTACH22 holds "hello world").
    assert keys("q=world") == ""
    assert keys("q=world&qmode=everything") == "ATTACH22"

with subtest("the query API reports Total-Results and a next-page Link"):
    # Header names come back lower-cased over HTTP/1.1, so match case-insensitively.
    headers = machine.succeed(
        f"curl -sf -D - -o /dev/null '{base}/users/1/items?limit=1&sort=title&direction=asc' {auth}"
    ).lower()
    assert "total-results:" in headers, headers
    assert 'rel="next"' in headers, headers
    # The Link points at the public URL, not the internal bind address.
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

    # Top excludes children (have parentItem) and trashed items.
    top = path_keys("/users/1/items/top")
    assert "TQPITEM3" in top, top
    assert "CHILDNQ3" not in top, top
    assert "TRASHED3" not in top, top
    # Trash returns only trashed items.
    trash = path_keys("/users/1/items/trash")
    assert trash == "TRASHED3", trash
    # Collection membership.
    assert path_keys("/users/1/collections/CQLLXXXX/items") == "TQPITEM3"
    # Tags lists distinct tags with counts; the trashed item's tag is excluded.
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
    # A top-level item may carry parentItem:false rather than omitting it; the
    # /top versions view (the client's parent-first phase) must be top-filtered.
    version = library_version()
    machine.succeed(
        f"curl -sf -X POST {base}/users/1/items {auth} "
        f"-H 'If-Unmodified-Since-Version: {version}' "
        f'-d \'[{{"key":"TQPFALS3","itemType":"book","title":"pf",'
        f'"parentItem":false}}]\' | jq -e .successful'
    )
    # parentItem:false is treated as top-level.
    top = machine.succeed(
        f"curl -sf '{base}/users/1/items/top' {auth} | jq -r '[.[].key]|join(\"\\n\")'"
    )
    assert "TQPFALS3" in top, top
    # /items/top?format=versions returns only top-level keys; the child CHILDNQ3
    # (from the previous subtest) appears in the full versions map but not here.
    top_v = machine.succeed(
        f"curl -sf '{base}/users/1/items/top?format=versions&since=0' {auth} | jq -e 'has(\"CHILDNQ3\")|not'"
    )
    machine.succeed(
        f"curl -sf '{base}/users/1/items?format=versions&since=0' {auth} | jq -e '.CHILDNQ3'"
    )

with subtest("malformed (non-array) item data does not 500 the query API"):
    # data is stored opaquely, so an item can carry a scalar where an array is
    # expected; jsonb_array_elements must not crash the listing/tag endpoints.
    version = library_version()
    machine.succeed(
        f"curl -sf -X POST {base}/users/1/items {auth} "
        f"-H 'If-Unmodified-Since-Version: {version}' "
        f'-d \'[{{"key":"MALFQRM3","itemType":"book","title":"weird",'
        f'"creators":"notarray","tags":"x","collections":"y"}}]\' | jq -e .successful'
    )
    assert http_code(f"{base}/users/1/tags {auth}") == "200"
    # q=zzz forces the creators sub-select to run on the malformed row.
    assert http_code(f"'{base}/users/1/items?q=zzz' {auth}") == "200"
    assert http_code(f"'{base}/users/1/items?q=zzz&qmode=everything' {auth}") == "200"
    assert http_code(f"'{base}/users/1/items?tag=zzz' {auth}") == "200"
    assert http_code(f"{base}/users/1/collections/y/items {auth}") == "200"
    # A tags array whose elements aren't {tag:...} objects must not put a NULL
    # into tag_names and crash /tags (migration 0007 filters them).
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
    # A page past the end still reports the true total, not zero.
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

    # `||` is OR for both tag and itemType.
    both = kset("tag=aa||bb&itemType=book||journalArticle")
    assert "CQVRA223" in both and "CQVRB223" in both, both
    # Descending title sort: Bbb before Aaa, trashed Ccc excluded by default.
    assert first("tag=aa||bb&sort=title&direction=desc") == "CQVRB223"
    # includeTrashed surfaces the trashed item (Ccc sorts first descending).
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
    # Ascending by year: 1850 < 1960 < 2020, despite the leading-character order
    # ("2020" < "January" < "circa") a naive text sort would give.
    order = machine.succeed(
        f"curl -sf '{base}/users/1/items?tag=era&sort=date&direction=asc' {auth} "
        f"| jq -r '[.[].key]|join(\",\")'"
    ).strip()
    assert order == "DATE2QLD,DATE2MID,DATE2NEW", order

with subtest("collection top items are served as a plain-text key list"):
    # The sync client fetches collections/<key>/items/top?format=keys when
    # restoring a deleted collection, parsing the body as newline-split keys.
    # TQPITEM3 (top, in CQLLXXXX) was created by the convenience-listings subtest.
    body = machine.succeed(
        f"curl -sf '{base}/users/1/collections/CQLLXXXX/items/top?format=keys' {auth}"
    ).strip()
    assert body == "TQPITEM3", repr(body)
    headers = machine.succeed(
        f"curl -sf -D - -o /dev/null '{base}/users/1/collections/CQLLXXXX/items/top?format=keys' {auth}"
    ).lower()
    # Plain text (not JSON) plus a version header for the client's 304 handling.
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
    # The version header is still present so the client keeps tracking the library version.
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
    # A stale settings write is a 412.
    assert (
        http_code(
            f"-X POST {base}/users/1/settings {auth} "
            f"-H 'If-Unmodified-Since-Version: 0' -d '{{\"k\":{{\"value\":1}}}}'"
        )
        == "412"
    )
    # DELETE actually removes the setting (regression: it used to be a no-op).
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
    personal_settings_url = f"{base}/users/1/settings"
    delete_bulk_setting = f"-X DELETE '{personal_settings_url}?settingKey=bulkSetting'"
    before_bulk_write = int(library_version())
    bulk_write_status = http_code(
        f"-X POST {personal_settings_url} {auth} "
        """-d '{"bulkSetting":{"value":"saved"}}'"""
    )
    assert bulk_write_status == "204", ("unguarded POST", bulk_write_status)
    bulk_version = int(library_version())
    assert bulk_version == before_bulk_write + 1
    bulk_settings = json.loads(
        machine.succeed(f"curl -sf {personal_settings_url} {auth}")
    )
    assert bulk_settings["bulkSetting"] == {"value": "saved", "version": bulk_version}
    replace_bulk_setting = (
        f"-X POST {personal_settings_url} "
        """-d '{"bulkSetting":{"value":"rejected"}}'"""
    )
    for guard, expected_status in ((before_bulk_write, "412"), ("invalid", "400")):
        header = f"-H 'If-Unmodified-Since-Version: {guard}'"
        for request in (replace_bulk_setting, delete_bulk_setting):
            status = http_code(f"{request} {auth} {header}")
            assert status == expected_status, (request, guard, status)
            assert int(library_version()) == bulk_version
            assert (
                json.loads(machine.succeed(f"curl -sf {personal_settings_url} {auth}"))
                == bulk_settings
            )
    bulk_delete_status = http_code(f"{delete_bulk_setting} {auth}")
    assert bulk_delete_status == "204", ("unguarded DELETE", bulk_delete_status)
    assert int(library_version()) == bulk_version + 1
    assert "bulkSetting" not in json.loads(
        machine.succeed(f"curl -sf {personal_settings_url} {auth}")
    )
    deleted_settings_url = f"{base}/users/1/deleted?since={bulk_version}"
    deleted_settings = json.loads(
        machine.succeed(f"curl -sf '{deleted_settings_url}' {auth}")
    )
    assert deleted_settings["settings"] == ["bulkSetting"]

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
    # Tag deletion stays library-wide: it mutates book, note, and annotation
    # tags while keeping those item records visible and preserving other tags.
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
    # The real client gzips write bodies; exercise the decompression middleware.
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
    # PATCH only the title; itemType and tags must survive.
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
    # POST a partial object: only key + a changed field (mimics lastRead sync).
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

# Task 22a: the personal and private-group libraries are seeded from the
# shared listing dataset through the real API, then every listing contract in
# the 22a set is replayed against the fixtures in checks/contracts/data.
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


with subtest("personal listings match the 22a fixtures"):
    seed_historical_listing(101)
    check_listing_fixtures("personal", listing_sets)

with subtest("private-group listings match the 22a fixtures"):
    seed_historical_listing(303)
    check_listing_fixtures("private-group", listing_sets)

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
import time
from concurrent.futures import ThreadPoolExecutor
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import psycopg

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

def wait_for_blocker(db, pending, blocker):
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        if pending.done():
            raise AssertionError(("request bypassed PostgreSQL lock", pending.result()))
        rows = db.execute(
            "select pid from pg_stat_activity where %s = any(pg_blocking_pids(pid))",
            (blocker,),
        ).fetchall()
        if rows:
            assert len(rows) == 1, rows
            return rows[0][0]
        time.sleep(0.02)
    raise AssertionError(("request never waited for PostgreSQL lock", blocker))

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
            delete_pid = wait_for_blocker(db, deleted, db.info.backend_pid)
            updated = clients.submit(request, "PUT", fulltext, content_type,
                                     b'{"content":"unrelated text"}')
            wait_for_blocker(db, updated, delete_pid)
        assert deleted.result() == 204
        assert updated.result() == 404
    assert db.execute("select version from library where id=303").fetchone()[0] == version + 1
assert request("GET", fulltext, {}) == 404
assert request("POST", items, {"If-Unmodified-Since-Version": str(version + 1)}, attachment) == 200
assert request("GET", fulltext, {}) == 404
'''
    machine.succeed(
        "sudo -u xotero python3 -c "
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
import time
from concurrent.futures import ThreadPoolExecutor
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener, urlopen

import psycopg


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


def wait_for_blocker(db, future, blocker):
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        if future.done():
            raise AssertionError(("request bypassed PostgreSQL lock", future.result()))
        db.execute("select pg_stat_clear_snapshot()")
        rows = db.execute(
            "select pid from pg_stat_activity where %s = any(pg_blocking_pids(pid))", (blocker,),
        ).fetchall()
        if rows:
            assert len(rows) == 1, rows
            return rows[0][0]
        time.sleep(0.02)
    raise AssertionError(("request never waited for PostgreSQL lock", blocker))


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
            wait_for_blocker(db, denied, db.info.backend_pid)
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
            delete_pid = wait_for_blocker(db, deleted, db.info.backend_pid)
            registration = clients.submit(request, file_url, "POST", replacement, expected=409)
            wait_for_blocker(db, registration, delete_pid)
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
            "sudo -u xotero python3 -c "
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
        # Exercise Storage.delete, not the AWS CLI's independent delete implementation.
        # A new abandoned candidate uses an encoded key and the same payload size.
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
    # Run actual Storage through the live upload/registration handlers. This
    # provider controls only wire replies that RustFS cannot deliberately emit.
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
    streaming_probe = r"""
import gzip
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import selectors
import socket
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
import psycopg
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit, parse_qs, unquote, quote
import xml.etree.ElementTree as ET

base = "http://127.0.0.1:8189"
auth = ["-H", "Zotero-API-Key: testtoken"]
root = Path("/run/xotero-checkpoint8")
root.mkdir(mode=0o700)
override = Path("/run/systemd/system/xotero.service.d/checkpoint8.conf")
override.parent.mkdir(parents=True, exist_ok=True)
condition = threading.Condition()
events = []
blocked = {}
blocked_deletes = {}
late = {}
owned = []
unrelated_id = None
cleanup_pass_gate = threading.Event()
cleanup_pass_prefix = "libraries/1/uploads/checkpoint8-pass-"
clock_advanced = False

def sql(statement):
    return subprocess.check_output(
        ["sudo", "-u", "xotero", "psql", "-v", "ON_ERROR_STOP=1", "-At", "-d", "xotero", "-c", statement],
        text=True,
    ).strip()

def event(method, key, size=0):
    with condition:
        events.append((method, key, size))
        condition.notify_all()

def wait_event(predicate, timeout=20):
    with condition:
        assert condition.wait_for(lambda: predicate(events), timeout=timeout), events

def journal_message(stream):
    # journald emits binary MESSAGE fields as JSON byte arrays.
    raw = stream.readline()
    print("JOURNAL_RAW", raw.decode("utf-8").rstrip(), flush=True)
    match json.loads(raw)["MESSAGE"]:
        case str() as message:
            pass
        case list() as data:
            message = bytes(data).decode("utf-8", errors="replace")
        case invalid:
            raise AssertionError(("invalid journal MESSAGE", invalid))
    return re.sub(r"\x1b\[[0-9;]*m", "", message)

class Proxy(BaseHTTPRequestHandler):
    def relay(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        request = urlsplit(self.path)
        key = unquote(request.path.removeprefix("/zotero/"))
        query = parse_qs(request.query)
        if self.command == "DELETE" and not query and key.startswith(cleanup_pass_prefix):
            event("pass-delete", key)
            if sum(row[0] == "pass-delete" for row in events) == 33:
                assert cleanup_pass_gate.wait(30), "cleanup pass barrier not released"
        if self.command == "DELETE" and not request.query and key in blocked_deletes:
            event("held-delete", key)
            assert blocked_deletes[key].wait(30), key
        phase = "initiate" if request.query == "uploads" else "complete"
        gate = late.get((phase, key)) if self.command == "POST" else None
        if gate is not None:
            event("held-" + phase, key)
            assert gate.wait(30), (phase, key)
        backend = http.client.HTTPConnection("127.0.0.1", 9000, timeout=20)
        try:
            backend.request(self.command, self.path, body, dict(self.headers))
            response = backend.getresponse()
            data = response.read()
            headers = response.getheaders()
            status = response.status
        finally:
            backend.close()
        if gate is not None:
            event("late-" + phase, key, status)
        if self.command == "PUT" and "partNumber" in query and key in blocked:
            event("held-part", key, len(body))
            assert blocked[key].wait(30), key
        if self.command == "DELETE":
            event("abort" if "uploadId" in query else "delete", key)
        self.send_response(status)
        for name, value in headers:
            if name.lower() not in ("connection", "transfer-encoding", "content-length"):
                self.send_header(name, value)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass
    do_GET = relay
    do_POST = relay
    do_PUT = relay
    do_DELETE = relay
    def log_message(self, *_args):
        pass

proxy = ThreadingHTTPServer(("127.0.0.1", 0), Proxy)
proxy.daemon_threads = True
thread = threading.Thread(target=proxy.serve_forever, daemon=True)
thread.start()

def configure(deadline=300, maximum=268435456):
    override.write_text(
        "[Service]\n"
        f"Environment=XOTERO_S3_ENDPOINT=http://127.0.0.1:{proxy.server_port}\n"
        f"Environment=XOTERO_UPLOAD_TIMEOUT={deadline}\n"
        f"Environment=XOTERO_UPLOAD_MAX_BYTES={maximum}\n"
    )
    subprocess.run(["systemctl", "daemon-reload"], check=True)
    service_ready("restart")

def service_ready(action):
    cursor = subprocess.check_output(
        ["journalctl", "-u", "xotero", "-n", "1", "--show-cursor", "-o", "cat"], text=True,
    ).rsplit("-- cursor: ", 1)[1].strip()
    journal = subprocess.Popen(
        ["journalctl", "-u", "xotero", "--after-cursor", cursor, "-f", "-o", "json"],
        stdout=subprocess.PIPE, bufsize=0,
    )
    selector = selectors.DefaultSelector()
    selector.register(journal.stdout, selectors.EVENT_READ)
    try:
        subprocess.run(["systemctl", "reset-failed", "xotero"], check=True)
        subprocess.run(["systemctl", action, "xotero"], check=True)
        while True:
            assert selector.select(20), "missing listener readiness event"
            message = journal_message(journal.stdout)
            print("STARTUP_EVENT", message, flush=True)
            if "bind=127.0.0.1:8189" in message:
                break
    finally:
        selector.close()
        journal.terminate()
        journal.wait(timeout=10)
    with socket.create_connection(("127.0.0.1", 8189), timeout=10):
        pass
    pid = subprocess.check_output(["systemctl", "show", "xotero", "-p", "MainPID", "--value"], text=True).strip()
    print("CHECKPOINT8_SERVICE_PID", pid, flush=True)

def curl(path, *args, timeout=30):
    return subprocess.check_output(["curl", "-sS", "--max-time", str(timeout), *args, base + path], text=True)

current = None
def request_upload_key(size, digest, timeout=30):
    precondition = "If-None-Match: *" if current is None else "If-Match: " + current
    return json.loads(curl(
        "/users/1/items/STREAM22/file", *auth, "-X", "POST", "-H", precondition,
        "-d", f"md5={digest}&filename=stream.bin&filesize={size}&mtime=8",
        timeout=timeout,
    ))["uploadKey"]

def authorize(size, digest):
    token = request_upload_key(size, digest)
    key = sql("select blob_key from pending_uploads where token_hash = decode('" +
              hashlib.sha256(token.encode()).hexdigest() + "', 'hex')")
    owned.append(key)
    return token, key

def register(token):
    return curl("/users/1/items/STREAM22/file", *auth, "-X", "POST", "-d", "upload=" + token,
                "-o", "/dev/null", "-w", "%{http_code}")

def headers(connection):
    data = b""
    while b"\r\n\r\n" not in data:
        piece = connection.recv(4096)
        assert piece, data
        data += piece
    return data

def pending(token):
    connection = socket.create_connection(("127.0.0.1", 8189), timeout=10)
    connection.sendall(
        f"POST /uploads/{token} HTTP/1.1\r\nHost: localhost\r\n"
        "Content-Length: 5\r\nExpect: 100-continue\r\nConnection: close\r\n\r\n".encode()
    )
    return connection

def await_state(connection, key, state):
    observed = []
    for notification in connection.notifies(timeout=20):
        observed.append(notification.payload)
        if notification.payload == state + ":" + key:
            return
    raise AssertionError((state, key, observed))

def s3(method, path, data=None):
    result = subprocess.run(
        ["curl", "-sS", "--max-time", "20", "--aws-sigv4", "aws:amz:us-east-1:s3",
         "--user", "rustfsadmin:rustfsadmin", "-X", method, "-w", "\n%{http_code}",
         *(["--data-binary", "@-"] if data is not None else []),
         "http://127.0.0.1:9000/zotero/" + path],
        input=data, capture_output=True, check=True,
    ).stdout
    body, status = result.rsplit(b"\n", 1)
    return body, int(status)

def multipart_ids(key):
    body, status = s3("GET", "?uploads&prefix=" + key)
    assert status == 200, (status, body)
    return [entry.find("{*}UploadId").text for entry in ET.fromstring(body).findall("{*}Upload")
            if entry.find("{*}Key").text == key]

payload = root / "multipart"
payload.write_bytes(b"x" * (32 * 1024 * 1024))
digest = hashlib.md5(payload.read_bytes()).hexdigest()
disconnect_payload = root / "disconnect"
disconnect_payload.write_bytes(b"x" * (16 * 1024 * 1024))
disconnect_digest = hashlib.md5(disconnect_payload.read_bytes()).hexdigest()
subprocess.run(["sudo", "-u", "postgres", "psql", "-v", "ON_ERROR_STOP=1",
                "-c", "create role root login; grant xotero to root"], check=True)
try:
    sql('''
        create function checkpoint8_state_event() returns trigger
        language plpgsql as $$ begin
          if TG_OP = 'DELETE' then
            perform pg_notify('checkpoint8_state', 'deleted:' || old.blob_key);
            return old;
          end if;
          if old.state = 'deleting' and new.state = 'discarded' then
            perform pg_notify('checkpoint8_state', 'cleaned:' || new.blob_key);
          else
            perform pg_notify('checkpoint8_state', new.state || ':' || new.blob_key);
          end if;
          return new;
        end $$;
        create trigger checkpoint8_state_event
        after update of state or delete on pending_uploads
        for each row execute function checkpoint8_state_event()
    ''')
    # A pass spanning the retry interval must not revisit retained identities.
    # Hold the 33rd exact delete: the first batch has already committed cleanup.
    # Advance only this isolated VM's realtime clock, then restore it in finally.
    sql('''
        insert into pending_uploads (
          token_hash, library_id, authorizer_key_hash, bootstrap_user_id,
          item_key, blob_key, md5, upload_md5, filename, filesize, mtime,
          state, created_at, expires_at
        )
        select decode(md5('checkpoint8-pass-' || i) || md5('checkpoint8-pass-' || i), 'hex'),
          1, decode(repeat('00',32), 'hex'), 1, 'STREAM22',
          'libraries/1/uploads/checkpoint8-pass-' || i,
          repeat('0',32), repeat('0',32), 'pass', 0, 0, 'discarded',
          now() - interval '2 hours', 'infinity'::timestamptz
        from generate_series(1,33) as i
    ''')
    try:
        with ThreadPoolExecutor(max_workers=1) as executor:
            startup = executor.submit(configure)
            try:
                wait_event(lambda rows: sum(row[0] == "pass-delete" for row in rows) == 33)
                assert sql(
                    "select count(*) from pending_uploads where blob_key like "
                    "'libraries/1/uploads/checkpoint8-pass-%' and state='discarded'"
                ) == "32"
                subprocess.run(["date", "-s", "+120 seconds"], check=True)
                clock_advanced = True
            finally:
                cleanup_pass_gate.set()
            startup.result(timeout=30)
        deletes = [row[1] for row in events if row[0] == "pass-delete"]
        print("STREAM_CLEANUP_PASS_ATTEMPTS", json.dumps({
            "attempts": len(deletes), "distinct_candidates": len(set(deletes)),
            "realtime_advance_seconds": 120, "listener_ready": True,
        }), flush=True)
        assert len(deletes) == len(set(deletes)) == 33, deletes
        assert sql(
            "select count(*) from pending_uploads where blob_key like "
            "'libraries/1/uploads/checkpoint8-pass-%' "
            "and state='discarded' and expires_at='infinity'::timestamptz"
        ) == "33"
        print("STREAM_CLEANUP_PASS retained=33 attempts=33 realtime_advance_seconds=120 listener_ready=true", flush=True)
    finally:
        if clock_advanced:
            subprocess.run(["date", "-s", "-120 seconds"], check=True)
            clock_advanced = False
        sql("delete from pending_uploads where blob_key like 'libraries/1/uploads/checkpoint8-pass-%'")
    version = sql("select version from library where id=1")
    curl("/users/1/items", *auth, "-X", "POST", "-H", "If-Unmodified-Since-Version: " + version,
         "-d", '[{"key":"STREAM22","itemType":"attachment","linkMode":"imported_file"}]')
    # First four receive 100 only when Hyper's body is polled. Fifth is observed
    # at an actual Pending acquisition poll, carrying its measured body polls.
    for iteration in range(2):
        sockets = []
        tokens = []
        for _ in range(4):
            token, _key = authorize(5, "5d41402abc4b2a76b9719d911017c592")
            tokens.append(token)
            connection = pending(token)
            sockets.append(connection)
            assert headers(connection).startswith(b"HTTP/1.1 100")
        cursor = subprocess.check_output(
            ["journalctl", "-u", "xotero", "-n", "1", "--show-cursor", "-o", "cat"], text=True,
        ).rsplit("-- cursor: ", 1)[1].strip()
        journal = subprocess.Popen(
            ["journalctl", "-u", "xotero", "--after-cursor", cursor, "-f", "-o", "json"],
            stdout=subprocess.PIPE, bufsize=0,
        )
        fifth_token, _key = authorize(5, "5d41402abc4b2a76b9719d911017c592")
        fifth = pending(fifth_token)
        selector = selectors.DefaultSelector()
        selector.register(journal.stdout, selectors.EVENT_READ)
        try:
            while True:
                assert selector.select(10), "missing fifth admission event"
                message = journal_message(journal.stdout)
                print("ADMISSION_EVENT", message, flush=True)
                if "upload_admission_blocked=true" in message:
                    measured_polls = int(re.search(r"upload_body_polls=(\d+)", message)[1])
                    break
            assert measured_polls == 0, measured_polls
            print("STREAM_ADMISSION", json.dumps({"iteration": iteration, "permits": 4, "blocked_acquire_polled": True, "fifth_body_polls": measured_polls}), flush=True)
        finally:
            selector.close()
            journal.terminate()
            journal.wait(timeout=10)
        for connection in sockets:
            connection.close()
        fifth.settimeout(10)
        assert headers(fifth).startswith(b"HTTP/1.1 100")
        fifth.sendall(b"hello")
        assert headers(fifth).startswith(b"HTTP/1.1 201")
        fifth.close()
        for token in tokens:
            assert register(token) == "400"
        assert register(fifth_token) == "204"
        current = "5d41402abc4b2a76b9719d911017c592"
    # A losing claim fails before mutation while another supervisor owns the
    # same token. Its error cannot compensate the successful owner's transfer.
    token, key = authorize(payload.stat().st_size, digest)
    blocked[key] = threading.Event()
    sql('''
        create sequence checkpoint8_claim_order;
        create function checkpoint8_claim_fault() returns trigger language plpgsql as $$
        begin
          if nextval('checkpoint8_claim_order') = 1 then
            perform pg_advisory_xact_lock(818908);
            raise exception 'checkpoint8 injected pre-mutation claim failure';
          end if;
          return null;
        end $$;
        create trigger checkpoint8_claim_fault before update of state on pending_uploads
        for each statement execute function checkpoint8_claim_fault()
    ''')
    holder = psycopg.connect("dbname=xotero user=root host=/run/postgresql", autocommit=True)
    holder.execute("select pg_advisory_lock(818908)")
    cursor = subprocess.check_output(
        ["journalctl", "-u", "postgresql", "-n", "1", "--show-cursor", "-o", "cat"], text=True,
    ).rsplit("-- cursor: ", 1)[1].strip()
    journal = subprocess.Popen(
        ["journalctl", "-u", "postgresql", "--after-cursor", cursor, "-f", "-o", "json"],
        stdout=subprocess.PIPE, bufsize=0,
    )
    selector = selectors.DefaultSelector()
    selector.register(journal.stdout, selectors.EVENT_READ)
    clients = []
    try:
        command = ["curl", "-sS", "-i", "--max-time", "30", "-X", "POST",
                   "--data-binary", "@" + str(payload), "-w", "\n%{http_code}", base + "/uploads/" + token]
        loser = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        clients.append(loser)
        print("CHECKPOINT8_CURL_PID", loser.pid, "losing-claim", flush=True)
        while True:
            assert selector.select(20), "missing losing claim advisory lock wait"
            message = journal_message(journal.stdout)
            if "still waiting" in message and int(sql(
                "select count(*) from pg_stat_activity where usename='xotero' and wait_event_type='Lock'"
            )) > 0:
                break
        winner = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        clients.append(winner)
        print("CHECKPOINT8_CURL_PID", winner.pid, "winning-claim", flush=True)
        wait_event(lambda rows: sum(row[0] == "held-part" and row[1] == key for row in rows) == 2)
        holder.execute("select pg_advisory_unlock(818908)")
        output, error = loser.communicate(timeout=10)
        assert output.rsplit("\n", 1)[-1] == "500", (output, error)
        assert sql(f"select state from pending_uploads where blob_key='{key}'") == "uploading"
        sql("drop trigger checkpoint8_claim_fault on pending_uploads; drop function checkpoint8_claim_fault(); drop sequence checkpoint8_claim_order")
        blocked[key].set()
        output, error = winner.communicate(timeout=20)
        assert output.rsplit("\n", 1)[-1] == "201", (output, error)
        assert register(token) == "204"
        current = digest
        print("STREAM_CLAIM_OWNERSHIP losing_status=500 winner_status=201 registration=204", flush=True)
    finally:
        holder.close()
        blocked[key].set()
        selector.close()
        journal.terminate()
        journal.wait(timeout=10)
        for client in clients:
            if client.poll() is None:
                client.terminate()
            client.communicate(timeout=10)
        sql("drop trigger if exists checkpoint8_claim_fault on pending_uploads; drop function if exists checkpoint8_claim_fault(); drop sequence if exists checkpoint8_claim_order")
    token, _key = authorize(5, "5d41402abc4b2a76b9719d911017c592")
    assert curl("/uploads/" + token, "-X", "POST", "--data-binary", "hello", "-o", "/dev/null", "-w", "%{http_code}") == "201"
    assert register(token) == "204"
    current = "5d41402abc4b2a76b9719d911017c592"
    # Actual backend has accepted two parts, but their completion responses
    # cannot reach the SDK until explicit release. No timer releases this gate.
    for mode in ("locked-deadline", "locked-disconnect", "deadline", "disconnect", "restart"):
        configure(10 if mode in ("deadline", "locked-deadline") else 300)
        transfer_payload = disconnect_payload if mode == "disconnect" else payload
        upload_size = transfer_payload.stat().st_size
        token, key = authorize(upload_size, disconnect_digest if mode == "disconnect" else digest)
        blocked[key] = threading.Event()
        notifications = psycopg.connect("dbname=xotero user=root host=/run/postgresql", autocommit=True)
        notifications.execute("LISTEN checkpoint8_state")
        process = subprocess.Popen(
            ["curl", "-sS", "-i", "--max-time", "30", "-X", "POST",
             *(["-H", "Content-Length: " + str(upload_size)] if mode == "disconnect" else []),
             "--data-binary", "@" + str(transfer_payload), "-w", "\n%{http_code}", base + "/uploads/" + token],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        print("CHECKPOINT8_CURL_PID", process.pid, mode, flush=True)
        holder = None
        lock_journal = None
        lock_selector = None
        try:
            wait_event(lambda rows: sum(row[0] == "held-part" and row[1] == key for row in rows) == 2)
            parts = [row for row in events if row[0] == "held-part" and row[1] == key]
            assert sum(row[2] for row in parts) == 16 * 1024 * 1024, parts
            assert sql(f"select state from pending_uploads where blob_key='{key}'") == "uploading"
            if mode.startswith("locked-"):
                # LISTEN and the exact token row lock precede release of actual
                # backend part responses, so final Uploaded SQL must wait.
                holder = psycopg.connect("dbname=xotero user=root host=/run/postgresql")
                holder.execute("select token_hash from pending_uploads where blob_key=%s for update", (key,))
                cursor = subprocess.check_output(
                    ["journalctl", "-u", "postgresql", "-n", "1", "--show-cursor", "-o", "cat"], text=True,
                ).rsplit("-- cursor: ", 1)[1].strip()
                lock_journal = subprocess.Popen(
                    ["journalctl", "-u", "postgresql", "--after-cursor", cursor, "-f", "-o", "json"],
                    stdout=subprocess.PIPE, bufsize=0,
                )
                lock_selector = selectors.DefaultSelector()
                lock_selector.register(lock_journal.stdout, selectors.EVENT_READ)
                blocked[key].set()
                while True:
                    assert lock_selector.select(20), "missing actual final-state SQL lock wait"
                    message = journal_message(lock_journal.stdout)
                    if "still waiting" in message:
                        waiting = sql(
                            "select count(*) from pg_stat_activity where usename='xotero' "
                            "and wait_event_type='Lock' and query like '%pending_uploads%'"
                        )
                        if int(waiting) > 0:
                            break
                print("STREAM_MARK_WAIT", mode, "actual_sql_wait=true", flush=True)
                if mode == "locked-deadline":
                    output, error = process.communicate(timeout=20)
                    assert output.rsplit("\n", 1)[-1] == "408", (output, error)
                else:
                    process.terminate()
                    process.communicate(timeout=10)
                    # The cancellation resolver must itself reach a lock wait
                    # before fixture unlocks, not race against released marking.
                    while True:
                        assert lock_selector.select(20), "missing cancellation resolver SQL wait"
                        message = journal_message(lock_journal.stdout)
                        if "still waiting" in message:
                            waiting = sql(
                                "select count(*) from pg_stat_activity where usename='xotero' "
                                "and wait_event_type='Lock' and query like '%discarded%'"
                            )
                            if int(waiting) > 0:
                                break
                holder.commit()
                await_state(notifications, key, "discarded")
                print("STREAM_MARK_CANCEL", mode, "state=discarded", flush=True)
            if mode == "disconnect":
                # Hyper only polls keepalive EOF once the HTTP body is consumed.
                # Both held parts now cover the complete declared request body.
                assert sum(row[2] for row in parts) == upload_size
                print("STREAM_DISCONNECT_BODY", json.dumps({
                    "content_length": upload_size, "held_bytes": sum(row[2] for row in parts),
                    "backend_parts_still_held": not blocked[key].is_set(),
                }), flush=True)
                process.terminate()
                process.communicate(timeout=10)
            elif mode == "restart":
                subprocess.run(["systemctl", "stop", "xotero"], check=True)
                assert sql(f"select state from pending_uploads where blob_key='{key}'") == "uploading"
                service_ready("start")
            # Proxy DELETE receipt is not DB completion. Observe committed
            # deletion for quiescent paths, retained cleanup state otherwise.
            await_state(notifications, key, "deleted" if mode.startswith("locked-") else "cleaned")
            assert ("delete", key, 0) in events, events
            if not mode.startswith("locked-"):
                assert ("abort", key, 0) in events, events
            expected_rows = "0" if mode.startswith("locked-") else "1"
            assert sql(f"select count(*) from pending_uploads where blob_key='{key}'") == expected_rows
            assert register(token) == "400"
            if mode == "deadline":
                output, error = process.communicate(timeout=15)
                assert output.rsplit("\n", 1)[-1] == "408", (output, error)
                print(output, flush=True)
            print("STREAM_CLEANUP", json.dumps({"mode": mode, "key": key, "held_parts": 2, "held_bytes": 16777216, "exact_abort": not mode.startswith("locked-"), "durable_cleanup_observed": True, "registration": 400}), flush=True)
        finally:
            blocked[key].set()
            if holder is not None:
                holder.close()
            if notifications is not None:
                notifications.close()
            if lock_selector is not None:
                lock_selector.close()
            if lock_journal is not None:
                lock_journal.terminate()
                lock_journal.wait(timeout=10)
            if process.poll() is None:
                process.terminate()
            process.communicate(timeout=10)
    configure()
    unrelated_key = "checkpoint8-unrelated-" + str(os.getpid())
    receipt, status = s3("POST", unrelated_key + "?uploads")
    assert status == 200, receipt
    unrelated_id = ET.fromstring(receipt).find("{*}UploadId").text
    for phase in ("initiate", "complete"):
        configure(10)
        token, key = authorize(payload.stat().st_size, digest)
        late[(phase, key)] = threading.Event()
        notifications = psycopg.connect("dbname=xotero user=root host=/run/postgresql", autocommit=True)
        notifications.execute("LISTEN checkpoint8_state")
        client = subprocess.Popen(
            ["curl", "-sS", "-i", "--max-time", "30", "-X", "POST", "--data-binary",
             "@" + str(payload), "-w", "\n%{http_code}", base + "/uploads/" + token],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        print("CHECKPOINT8_CURL_PID", client.pid, "late-" + phase, flush=True)
        try:
            wait_event(lambda rows: ("held-" + phase, key, 0) in rows)
            output, error = client.communicate(timeout=20)
            assert output.rsplit("\n", 1)[-1] == "408", (output, error)
            await_state(notifications, key, "cleaned")
            assert sql(f"select state || ':' || (expires_at='infinity'::timestamptz)::text from pending_uploads where blob_key='{key}'") == "discarded:true"
            # First pass has completed durably BEFORE late remote side effect.
            late[(phase, key)].set()
            wait_event(lambda rows: any(row[0] == "late-" + phase and row[1] == key for row in rows))
            result = next(row[2] for row in events if row[0] == "late-" + phase and row[1] == key)
            if phase == "initiate":
                assert result == 200 and len(multipart_ids(key)) == 1
            else:
                # RustFS abort wins against a Complete not yet forwarded.
                assert result >= 400, result
                # Also exercise object reappearance under the uncertain identity;
                # this is explicit fault injection, not a claimed RustFS race.
                assert s3("PUT", key, b"late-completion-object")[1] == 200
            configure()
            await_state(notifications, key, "cleaned")
            assert multipart_ids(key) == []
            assert s3("GET", key)[1] == 404
            assert multipart_ids(unrelated_key) == [unrelated_id]
            assert register(token) == "400"
            configure()
            await_state(notifications, key, "cleaned")
            assert multipart_ids(key) == [] and multipart_ids(unrelated_key) == [unrelated_id]
            print("STREAM_LATE_RECOVERY", json.dumps({"phase": phase, "key": key, "late_status": result,
                  "retained_identity": True, "unrelated_multipart_preserved": True,
                  "second_restart_idempotent": True, "object_reappearance_injected": phase == "complete"}), flush=True)
        finally:
            late[(phase, key)].set()
            notifications.close()
            if client.poll() is None:
                client.terminate()
            client.communicate(timeout=10)
    configure()
    # Exercise accepted maximum over actual pinned Hyper transport, not an
    # artificial Body segmentation. Sparse fixture and streaming digest avoid
    # adding a full-file allocation to the test process.
    boundary = root / "boundary"
    with boundary.open("wb") as file:
        file.truncate(256 * 1024 * 1024)
    with boundary.open("rb") as file:
        boundary_hash = hashlib.file_digest(file, "md5").hexdigest()
    token, key = authorize(boundary.stat().st_size, boundary_hash)
    response = curl("/uploads/" + token, "-X", "POST", "-i",
                    "--data-binary", "@" + str(boundary), "-w", "\n%{http_code}")
    assert response.rsplit("\n", 1)[-1] == "201", response
    assert sql(f"select state from pending_uploads where blob_key='{key}'") == "uploaded"
    notifications = psycopg.connect("dbname=xotero user=root host=/run/postgresql", autocommit=True)
    notifications.execute("LISTEN checkpoint8_state")
    try:
        sql(f"update pending_uploads set created_at=now()-interval '2 hours', expires_at=now()-interval '1 hour' where blob_key='{key}'")
        configure()
        await_state(notifications, key, "deleted")
        assert s3("GET", key)[1] == 404
    finally:
        notifications.close()
        boundary.unlink()
    print("STREAM_TRANSPORT_BOUNDARY bytes=268435456 status=201 verified_hash=" + boundary_hash, response, flush=True)
    compressed = gzip.compress(b"hello", mtime=0)
    token, _key = authorize(5, current)
    result = subprocess.run(
        ["curl", "-sS", "--max-time", "20", "-X", "POST", "-H", "Content-Encoding: gzip",
         "--data-binary", "@-", "-w", "\n%{http_code}", base + "/uploads/" + token],
        input=compressed, capture_output=True, check=True,
    )
    assert result.stdout.rsplit(b"\n", 1)[-1] == b"201", result.stdout
    assert register(token) == "204"
    print("STREAM_GZIP encoded=" + str(len(compressed)) + " decoded=5 status=201 registration=204", flush=True)
    configure()
    expired_token, expired_key = authorize(5, hashlib.md5(b"other").hexdigest())
    assert curl("/uploads/" + expired_token, "-X", "POST", "--data-binary", "other",
                "-o", "/dev/null", "-w", "%{http_code}") == "201"
    assert s3("GET", expired_key) == (b"other", 200)
    held_delete = ("held-delete", expired_key, 0)
    blocked_deletes[expired_key] = threading.Event()
    with psycopg.connect("dbname=xotero user=root host=/run/postgresql", autocommit=True) as notifications:
        notifications.execute("LISTEN checkpoint8_state")
        try:
            sql("update pending_uploads set created_at=now()-interval '2 hours', "
                f"expires_at=now()-interval '1 hour' where blob_key='{expired_key}' and state='uploaded'")
            assert sql("select blob_key from pending_uploads "
                       "where expires_at <= now() and state not in ('uploading', 'deleting')") == expired_key
            started = time.monotonic()
            fresh_token = request_upload_key(5, current, timeout=5)
            elapsed = time.monotonic() - started
            assert elapsed < 5, elapsed
            assert fresh_token and fresh_token != expired_token
            with condition:
                assert held_delete not in events, events
            wait_event(lambda rows: held_delete in rows, timeout=max(0, started + 90 - time.monotonic()))
            time.sleep(10)
        finally:
            blocked_deletes[expired_key].set()
        await_state(notifications, expired_key, "deleted")
    assert ("delete", expired_key, 0) in events, events
    assert sql(f"select count(*) from pending_uploads where blob_key='{expired_key}'") == "0"
    assert s3("GET", expired_key)[1] == 404
    location = curl("/users/1/items/STREAM22/file", *auth, "-f", "-o", "/dev/null", "-w", "%{redirect_url}")
    assert subprocess.check_output(["curl", "-sf", "--max-time", "20", location]) == b"hello"
    assert curl("/uploads/" + fresh_token, "-X", "POST", "--data-binary", "hello",
                "-o", "/dev/null", "-w", "%{http_code}") == "201"
    assert register(fresh_token) == "204"
    print(f"STREAM_APPROVAL approval_seconds={elapsed:.3f} expired_object=404 registration=204", flush=True)
    # Malformed/size/hash failures cannot publish; small pre-network failures
    # remain retryable, while fresh authorization remains usable after cleanup.
    for data, size, expected_hash, encoding, expected in (
        (b"hello", 4, current, "identity", "400"),
        (b"hello", 5, "0" * 32, "identity", "400"),
        (b"not gzip", 5, current, "gzip", "400"),
        (compressed[:-1], 5, current, "gzip", "400"),
        (compressed + b"junk", 5, current, "gzip", "400"),
    ):
        token, _key = authorize(size, expected_hash)
        result = subprocess.run(
            ["curl", "-sS", "-i", "--max-time", "20", "-X", "POST", "-H", "Content-Encoding: " + encoding,
             "--data-binary", "@-", "-w", "\n%{http_code}", base + "/uploads/" + token],
            input=data, capture_output=True, check=True,
        )
        assert result.stdout.decode().rsplit("\n", 1)[-1] == expected, result.stdout
        assert register(token) == "400"
        print("STREAM_FAILURE", size, encoding, expected, result.stdout.decode(), flush=True)
    configure(maximum=4)
    token, _key = authorize(5, current)
    assert curl("/uploads/" + token, "-X", "POST", "--data-binary", "hello", "-o", "/dev/null", "-w", "%{http_code}") == "413"
    assert register(token) == "400"
    print("STREAM_LIMIT max=4 declared=5 status=413 registration=400", flush=True)
    token, _key = authorize(4, current)
    response = curl("/uploads/" + token, "-X", "POST", "-i", "--data-binary", "hello", "-w", "\n%{http_code}")
    assert response.rsplit("\n", 1)[-1] == "413", response
    assert register(token) == "400"
    print("STREAM_LIMIT_PLUS_ONE max=4 declared=4 actual=5 registration=400", response, flush=True)
finally:
    cleanup_pass_gate.set()
    if clock_advanced:
        subprocess.run(["date", "-s", "-120 seconds"], check=True)
    for gate in blocked.values():
        gate.set()
    for gate in late.values():
        gate.set()
    if unrelated_id is not None:
        assert s3("DELETE", unrelated_key + "?uploadId=" + quote(unrelated_id, safe=""))[1] == 204
    override.unlink()
    sql("drop trigger if exists checkpoint8_state_event on pending_uploads; drop function if exists checkpoint8_state_event()")
    subprocess.run(["sudo", "-u", "postgres", "psql", "-v", "ON_ERROR_STOP=1",
                    "-c", "drop role root"], check=True)
    subprocess.run(["systemctl", "daemon-reload"], check=True)
    service_ready("restart")
    proxy.shutdown()
    proxy.server_close()
    thread.join(timeout=10)
    payload.unlink()
    disconnect_payload.unlink()
    (root / "boundary").unlink(missing_ok=True)
    root.rmdir()
    print("CHECKPOINT8_PROBE_CLEANUP", os.getpid(), "root_removed", not root.exists(), flush=True)
"""
    print(machine.succeed("python3 -u -c " + shlex.quote(streaming_probe), timeout=300))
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
    retirement_probe = r"""
import hashlib
import http.client
import json
import os
from pathlib import Path
import selectors
import socket
import subprocess
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlencode, urlsplit, unquote
import psycopg

root = Path("/run/xotero-checkpoint9")
override = Path("/run/systemd/system/xotero.service.d/checkpoint9.conf")
print("CHECKPOINT9_RESOURCES", os.getpid(), str(root), str(override), flush=True)
root.mkdir(mode=0o755)
(root / "kdf").write_text("0123456789abcdef0123456789abcdef")
subprocess.run(["sudo", "-u", "postgres", "psql", "-v", "ON_ERROR_STOP=1",
                "-c", "create role root superuser login"], check=True)
db = psycopg.connect("dbname=xotero user=root host=/run/postgresql", autocommit=True)
clients = []
condition = threading.Condition()
events = []
failures = set()
before_delete = {}
after_delete = {}

def sql(statement, parameters=()):
    return db.execute(statement, parameters)

def scalar(statement, parameters=()):
    return sql(statement, parameters).fetchone()[0]

def event(kind, key, status=0):
    with condition:
        events.append((kind, key, status))
        condition.notify_all()
    print("GC_BACKEND_EVENT", kind, key, status, flush=True)

def await_event(kind, key):
    with condition:
        assert condition.wait_for(
            lambda: any(row[:2] == (kind, key) for row in events), timeout=20
        ), (kind, key, events)

class Proxy(BaseHTTPRequestHandler):
    def relay(self):
        request = urlsplit(self.path)
        key = unquote(request.path.removeprefix("/zotero/"))
        deleting = self.command == "DELETE" and not request.query
        if not deleting:
            event("request-" + self.command, key)
        if deleting:
            event("delete-entered", key)
            gate = before_delete.get(key)
            if gate is not None:
                assert gate.wait(30), key
            if key in failures:
                self.send_response(503)
                self.send_header("Content-Length", "0")
                self.end_headers()
                event("delete-failed", key, 503)
                return
        backend = http.client.HTTPConnection("127.0.0.1", 9000, timeout=20)
        try:
            body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            backend.request(self.command, self.path, body, dict(self.headers))
            response = backend.getresponse()
            data, headers, status = response.read(), response.getheaders(), response.status
        finally:
            backend.close()
        if deleting:
            event("backend-deleted", key, status)
            gate = after_delete.get(key)
            if gate is not None:
                assert gate.wait(30), key
        self.send_response(status)
        for name, value in headers:
            if name.lower() not in ("connection", "transfer-encoding", "content-length"):
                self.send_header(name, value)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            event("collector-disconnected", key)
    do_GET = relay
    do_HEAD = relay
    do_PUT = relay
    do_POST = relay
    do_DELETE = relay
    def log_message(self, *_args):
        pass

proxy = ThreadingHTTPServer(("127.0.0.1", 0), Proxy)
proxy.daemon_threads = True
proxy_thread = threading.Thread(target=proxy.serve_forever, daemon=True)
proxy_thread.start()
print("CHECKPOINT9_PROXY", os.getpid(), proxy.server_port, flush=True)

def request(method, path, body=b"", extra=None, key="testtoken"):
    headers = {"Zotero-API-Key": key, "Content-Type": "application/x-www-form-urlencoded"}
    headers.update(extra or {})
    conn = http.client.HTTPConnection("127.0.0.1", 8189, timeout=30)
    try:
        conn.request(method, path, body, headers)
        response = conn.getresponse()
        return response.status, dict(response.getheaders()), response.read()
    finally:
        conn.close()

def download(url):
    parsed = urlsplit(url)
    conn = http.client.HTTPConnection(parsed.hostname, parsed.port, timeout=20)
    try:
        conn.request("GET", parsed.path + "?" + parsed.query)
        response = conn.getresponse()
        return response.status, response.read()
    finally:
        conn.close()

def create_item(key):
    version = scalar("select version from library where id=1")
    status, _, body = request("POST", "/users/1/items",
        json.dumps([{"key": key, "itemType": "attachment", "linkMode": "imported_file"}]),
        {"If-Unmodified-Since-Version": str(version), "Content-Type": "application/json"})
    assert status == 200 and not json.loads(body)["failed"], (status, body)

def candidate(item, content, prior=None):
    digest = hashlib.md5(content).hexdigest()
    status, _, body = request("POST", f"/users/1/items/{item}/file",
        urlencode({"md5": digest, "filename": "fixture", "filesize": len(content), "mtime": 9}),
        {"If-Match": prior} if prior is not None else {"If-None-Match": "*"})
    assert status == 200, (status, body)
    token = json.loads(body)["uploadKey"]
    assert request("POST", "/uploads/" + token, content)[0] == 201
    blob = scalar("select blob_key from pending_uploads where token_hash=%s",
                  (hashlib.sha256(token.encode()).digest(),))
    return token, blob, digest

def register(item, token):
    return request("POST", f"/users/1/items/{item}/file", urlencode({"upload": token}))[0]

def signed(item, key="testtoken"):
    status, headers, body = request("GET", f"/users/1/items/{item}/file", key=key)
    assert status == 302, (status, body)
    return headers["location"]

def due(blob):
    sql("update blob_retirements set not_before=clock_timestamp()-interval '1 second', "
        "retry_after='-infinity' where blob_key=%s", (blob,))

def queued(blob):
    sql("insert into blob_retirements (blob_key,not_before) "
        "values (%s,clock_timestamp()-interval '1 second')", (blob,))

def gc_start():
    pid = subprocess.check_output(["systemctl", "show", "xotero", "-p", "MainPID", "--value"], text=True).strip()
    executable = os.readlink(f"/proc/{pid}/exe")
    env = dict(os.environ,
        XOTERO_DATABASE_URL="postgresql:///xotero?host=/run/postgresql",
        XOTERO_LOGIN_KDF_KEY_FILE=str(root / "kdf"),
        XOTERO_S3_ENDPOINT=f"http://127.0.0.1:{proxy.server_port}",
        XOTERO_S3_ACCESS_KEY="rustfsadmin", XOTERO_S3_SECRET_KEY="rustfsadmin",
        XOTERO_S3_REGION="us-east-1", XOTERO_S3_BUCKET="zotero",
        XOTERO_UPLOAD_TIMEOUT="10")
    process = subprocess.Popen([executable, "maintenance", "gc", "--once"],
        env=env, user="xotero", group="xotero",
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    clients.append(process)
    print("CHECKPOINT9_GC_PID", process.pid, flush=True)
    return process

def finish(process, expected=0):
    output, _ = process.communicate(timeout=30)
    print("GC_PROCESS_EXIT", process.pid, process.returncode, output, flush=True)
    assert process.returncode == expected, (process.returncode, output)

def gc():
    finish(gc_start())

@contextmanager
def journal(unit):
    cursor = subprocess.check_output(["journalctl", "-u", unit, "-n", "1",
        "--show-cursor", "-o", "cat"], text=True).rsplit("-- cursor: ", 1)[1].strip()
    process = subprocess.Popen(["journalctl", "-u", unit, "--after-cursor", cursor, "-f", "-o", "json"],
        stdout=subprocess.PIPE, bufsize=0)
    print("CHECKPOINT9_JOURNAL_PID", process.pid, unit, flush=True)
    with selectors.DefaultSelector() as selector:
        selector.register(process.stdout, selectors.EVENT_READ)
        def next_message():
            assert selector.select(20), ("missing journal event", unit)
            data = json.loads(process.stdout.readline())["MESSAGE"]
            return data if isinstance(data, str) else bytes(data).decode()
        try:
            yield next_message
        finally:
            process.terminate()
            process.wait(timeout=10)

def blocked(next_message, fragment):
    while True:
        message = next_message()
        if "still waiting" in message:
            rows = sql("select pid, wait_event, query from pg_stat_activity "
                "where usename='xotero' and wait_event_type='Lock' and query like %s",
                ("%" + fragment + "%",)).fetchall()
            if rows:
                print("GC_LOCK_EVENT", json.dumps(rows), flush=True)
                return rows

def configure(ttl):
    override.parent.mkdir(parents=True, exist_ok=True)
    override.write_text("[Service]\nEnvironment=XOTERO_S3_PRESIGN_TTL=" + str(ttl) + "\n")
    subprocess.run(["systemctl", "daemon-reload"], check=True)
    restart()

def restart():
    with journal("xotero") as next_message:
        subprocess.run(["systemctl", "reset-failed", "xotero"], check=True)
        subprocess.run(["systemctl", "restart", "xotero"], check=True)
        while "xotero listening" not in next_message():
            pass
    with socket.create_connection(("127.0.0.1", 8189), timeout=10):
        pass

def bytes_exist(blob):
    return subprocess.run(["aws", "s3api", "head-object", "--bucket", "zotero", "--key", blob], capture_output=True).returncode == 0

def registration_state(item):
    return scalar("select jsonb_build_object('library', (select version from library where id=1), "
        "'file', (select to_jsonb(f) from file f where library_id=1 and item_key=%s), "
        "'object', (select to_jsonb(o) from object o where library_id=1 and key=%s and kind='item'), "
        "'pending', (select coalesce(jsonb_agg(to_jsonb(p) order by token_hash),'[]') "
        "from pending_uploads p where library_id=1 and item_key=%s), "
        "'retirements', (select coalesce(jsonb_agg(to_jsonb(r) order by blob_key),'[]') "
        "from blob_retirements r))", (item, item, item))

def lock_edges(next_message, holder_pid, fragment, count):
    # Recursive edges include soft queue blockers: the second tuple waiter can
    # wait on the first contender rather than directly on the fixture holder.
    while True:
        message = next_message()
        if "still waiting" not in message:
            continue
        rows = sql("with recursive edges(pid, path) as ("
            "select pid, array[pid] from pg_stat_activity where usename='xotero' "
            "and wait_event_type='Lock' and query like %s union all "
            "select b, path || b from edges cross join lateral unnest(pg_blocking_pids(pid)) b "
            "where not b=any(path)) "
            "select a.pid, pg_blocking_pids(a.pid), a.query from pg_stat_activity a "
            "where a.pid in (select path[1] from edges where pid=%s) "
            "and a.wait_event_type='Lock' order by a.pid",
            ("%" + fragment + "%", holder_pid)).fetchall()
        if len(rows) == count:
            print("CHECKPOINT12_LOCK_EDGES", json.dumps(rows), "holder", holder_pid, flush=True)
            return rows

def assert_registered(item, blob, digest, content, version):
    state = registration_state(item)
    assert state["library"] == version
    assert state["file"]["blob_key"] == blob and state["file"]["md5"] == digest
    assert state["file"]["version"] == version
    assert state["object"]["version"] == version
    assert state["object"]["data"]["md5"] == digest
    assert state["object"]["data"]["version"] == version
    assert download(signed(item)) == (200, content)
    return state

def commit_relay(control, directory):
    import pwd
    import struct
    identity = pwd.getpwnam("xotero")
    os.setgid(identity.pw_gid)
    os.setuid(identity.pw_uid)
    sessions = {}
    guard = threading.Lock()
    listener = socket.socket(socket.AF_UNIX)
    listener.bind(str(directory / ".s.PGSQL.5432"))
    listener.listen()
    def exact(sock, length):
        data = b""
        while len(data) < length:
            chunk = sock.recv(length - len(data))
            if not chunk:
                raise EOFError()
            data += chunk
        return data
    def frame(sock):
        header = exact(sock, 5)
        length = struct.unpack("!I", header[1:])[0]
        assert length >= 4, length
        return header[:1], exact(sock, length - 4), header
    def session(client):
        upstream = socket.socket(socket.AF_UNIX)
        state = {"armed": False, "commit": False, "pid": None, "tag": False}
        def frontend():
            try:
                while True:
                    kind, body, header = frame(client)
                    if state["armed"] and kind == b"Q" and body == b"COMMIT\x00":
                        state["commit"] = True
                    upstream.sendall(header + body)
            except (EOFError, OSError):
                upstream.shutdown(socket.SHUT_RDWR)
        try:
            upstream.connect("/run/postgresql/.s.PGSQL.5432")
            header = exact(client, 4)
            startup = exact(client, struct.unpack("!I", header)[0] - 4)
            # sslmode=disable guarantees an authentic, unencrypted startup.
            assert struct.unpack("!I", startup[:4])[0] == 196608
            upstream.sendall(header + startup)
            worker = threading.Thread(target=frontend, daemon=True)
            worker.start()
            while True:
                kind, body, header = frame(upstream)
                if kind == b"K":
                    state["pid"] = struct.unpack("!II", body)[0]
                    with guard:
                        sessions[state["pid"]] = state
                if state["commit"]:
                    if kind == b"C":
                        assert body == b"COMMIT\x00", body
                        state["tag"] = True
                    elif kind == b"Z":
                        assert state["tag"] and body == b"I", (state, body)
                        control.send({"event": "server_commit_completed", "pid": state["pid"],
                            "command_complete_hex": b"COMMIT\x00".hex(),
                            "ready_for_query_hex": body.hex(), "ack_forwarded": False})
                        return
                    else:
                        raise AssertionError(("unexpected COMMIT response", kind, body))
                else:
                    client.sendall(header + body)
        except (EOFError, OSError):
            pass
        except BaseException as error:
            control.send({"error": repr(error), "pid": state["pid"]})
        finally:
            for sock in (client, upstream):
                try:
                    sock.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
                sock.close()
            with guard:
                sessions.pop(state["pid"], None)
    def accept():
        while True:
            client, _ = listener.accept()
            threading.Thread(target=session, args=(client,), daemon=True).start()
    threading.Thread(target=accept, daemon=True).start()
    control.send({"ready": os.getpid()})
    while True:
        pid = control.recv()
        with guard:
            assert pid in sessions, (pid, list(sessions))
            sessions[pid]["armed"] = True
        control.send({"armed": pid})

try:
    for same_token, item in ((False, "RACEDT22"), (True, "RACEST22")):
        create_item(item)
        token, baseline, baseline_md5 = candidate(item, b"race-baseline")
        assert register(item, token) == 204
        contents = [b"race-first", b"race-second"]
        candidates = [candidate(item, contents[0], baseline_md5)]
        candidates.append(candidates[0] if same_token else candidate(item, contents[1], baseline_md5))
        assert all(row[2] != baseline_md5 for row in candidates)
        version = scalar("select version from library where id=1")
        with psycopg.connect("dbname=xotero user=root host=/run/postgresql") as holder:
            holder_pid = holder.info.backend_pid
            if same_token:
                holder.execute("select 1 from pending_uploads where token_hash=%s for update",
                    (hashlib.sha256(candidates[0][0].encode()).digest(),))
                fragment = "from pending_uploads"
            else:
                holder.execute("select version from library where id=1 for update")
                fragment = "select version from library"
            with journal("postgresql") as next_message, ThreadPoolExecutor(max_workers=2) as workers:
                futures = [workers.submit(register, item, row[0]) for row in candidates]
                try:
                    edges = lock_edges(next_message, holder_pid, fragment, 2)
                finally:
                    holder.rollback()
                statuses = [future.result(timeout=20) for future in futures]
        assert sorted(statuses) == ([204, 400] if same_token else [204, 412]), statuses
        winner = statuses.index(204)
        token, blob, digest = candidates[winner]
        state = assert_registered(item, blob, digest, contents[0 if same_token else winner], version + 1)
        for row in candidates:
            assert register(item, row[0]) == 400
        assert registration_state(item) == state
        assert bytes_exist(baseline) and bytes_exist(blob)
        print("CHECKPOINT12_OVERLAP", json.dumps({"same_token": same_token,
            "statuses": statuses, "edges": edges, "before_version": version,
            "after": state, "winner": winner}), flush=True)

    # The service, including any error compensation, uses the observed S3 relay.
    # The PostgreSQL relay preserves peer authentication and per-backend sessions.
    import multiprocessing
    import pwd
    pg_directory = root / "pg"
    pg_override = Path("/run/systemd/system/xotero.service.d/checkpoint12.conf")
    print("CHECKPOINT12_RESOURCES", str(pg_directory), str(pg_override), flush=True)
    pg_directory.mkdir()
    identity = pwd.getpwnam("xotero")
    os.chown(pg_directory, identity.pw_uid, identity.pw_gid)
    parent_control, child_control = multiprocessing.Pipe()
    relay_process = multiprocessing.get_context("fork").Process(
        target=commit_relay, args=(child_control, pg_directory), daemon=True)
    print("CHECKPOINT12_RELAY_CREATING", flush=True)
    relay_process.start()
    print("CHECKPOINT12_RELAY_PID", relay_process.pid, flush=True)
    try:
        assert parent_control.poll(20)
        assert parent_control.recv() == {"ready": relay_process.pid}
        pg_override.write_text("[Service]\n"
            "Environment=\"XOTERO_DATABASE_URL=postgresql:///xotero?host=" + str(pg_directory) +
            "&sslmode=disable&application_name=checkpoint12\"\n"
            f"Environment=XOTERO_S3_ENDPOINT=http://127.0.0.1:{proxy.server_port}\n")
        subprocess.run(["systemctl", "daemon-reload"], check=True)
        restart()
        create_item("ACKLST22")
        token, ack_old, digest = candidate("ACKLST22", b"ack-old")
        assert register("ACKLST22", token) == 204
        token, ack_new, digest = candidate("ACKLST22", b"ack-new", digest)
        before = registration_state("ACKLST22")
        # Positive endpoint control proves the running service traverses relay.
        assert download(signed("ACKLST22")) == (200, b"ack-old")
        assert any(kind == "request-GET" and key == ack_old for kind, key, _ in events)
        with psycopg.connect("dbname=xotero user=root host=/run/postgresql") as holder:
            holder.execute("select version from library where id=1 for update")
            with journal("postgresql") as next_message, ThreadPoolExecutor(max_workers=1) as workers:
                future = workers.submit(register, "ACKLST22", token)
                try:
                    edges = lock_edges(next_message, holder.info.backend_pid, "select version from library", 1)
                    target_pid = edges[0][0]
                    parent_control.send(target_pid)
                    assert parent_control.poll(20)
                    assert parent_control.recv() == {"armed": target_pid}
                finally:
                    holder.rollback()
                assert future.result(timeout=20) == 500
        assert parent_control.poll(20)
        cut = parent_control.recv()
        assert cut.get("event") == "server_commit_completed" and cut["pid"] == target_pid, cut
        after = assert_registered("ACKLST22", ack_new, digest, b"ack-new", before["library"] + 1)
        assert after["pending"] == []
        assert any(row["blob_key"] == ack_old and row["state"] == "queued" for row in after["retirements"])
        assert bytes_exist(ack_old) and bytes_exist(ack_new)
        assert register("ACKLST22", token) == 400
        assert registration_state("ACKLST22") == after
        assert not any(kind == "delete-entered" and key == ack_new for kind, key, _ in events)
        print("CHECKPOINT12_COMMIT_PROXY", json.dumps({"cut": cut, "edges": edges,
            "before": before, "after": after, "http": 500, "retry": 400,
            "candidate_delete": False, "candidate_bytes": True, "service_s3_relay": True}), flush=True)
    finally:
        try:
            pg_override.unlink(missing_ok=True)
            subprocess.run(["systemctl", "daemon-reload"], check=True)
            restart()
        finally:
            relay_process.terminate()
            relay_process.join(timeout=10)
            assert not relay_process.is_alive()
            parent_control.close()
            child_control.close()
            (pg_directory / ".s.PGSQL.5432").unlink(missing_ok=True)
            pg_directory.rmdir()
            print("CHECKPOINT12_RELAY_CLEANUP", relay_process.pid, relay_process.exitcode, flush=True)

    # Given a real registered attachment, partial metadata preserves its pointer
    # and unknown fields, while explicit conversion retires exactly that pointer.
    print("CHECKPOINT10_BEGIN", flush=True)
    create_item("RTCNVR22")
    token, converted, _ = candidate("RTCNVR22", b"conversion-bytes")
    assert register("RTCNVR22", token) == 204
    conversion_url = signed("RTCNVR22")
    def mutate(batch, expected_status=200):
        version = scalar("select version from library where id=1")
        status, headers, body = request("POST", "/users/1/items", json.dumps(batch),
            {"If-Unmodified-Since-Version": str(version), "Content-Type": "application/json"})
        assert status == expected_status, (status, body)
        if status == 200:
            result = json.loads(body)
            assert not result["failed"], result
            fresh = version + len(batch)
            assert int(headers["last-modified-version"]) == fresh
            assert scalar("select version from library where id=1") == fresh
            return fresh, result["successful"]
        return version, None

    partial_version, result = mutate([{"key": "RTCNVR22", "lastRead": 7,
                                      "futureField": {"nested": [3, "preserved"]}}])
    assert result["0"]["data"]["itemType"] == "attachment"
    assert result["0"]["data"]["linkMode"] == "imported_file"
    assert scalar("select blob_key from file where library_id=1 and item_key='RTCNVR22'") == converted
    assert scalar("select count(*) from blob_retirements where blob_key=%s", (converted,)) == 0
    assert download(signed("RTCNVR22")) == (200, b"conversion-bytes")
    conversion_start = scalar("select extract(epoch from clock_timestamp())")
    conversion_version, result = mutate([{"key": "RTCNVR22", "itemType": "book"}])
    assert conversion_version == partial_version + 1
    assert result["0"]["data"]["futureField"] == {"nested": [3, "preserved"]}
    assert scalar("select version from object where library_id=1 and key='RTCNVR22'") == conversion_version
    assert scalar("select count(*) from file where library_id=1 and item_key='RTCNVR22'") == 0
    assert request("GET", "/users/1/items/RTCNVR22/file")[0] == 404
    assert scalar("select count(*) from blob_retirements where blob_key=%s", (converted,)) == 1, \
        "checkpoint10 conversion removed reference without retirement"
    conversion_deadline = scalar("select extract(epoch from not_before) from blob_retirements where blob_key=%s",
                                 (converted,))
    ttl = scalar("select max_issued_presign_ttl from storage_policy")
    assert conversion_deadline >= conversion_start + ttl + 60
    assert download(conversion_url) == (200, b"conversion-bytes")
    print("RETIREMENT_CONVERSION", json.dumps({"version": conversion_version,
          "deadline": str(conversion_deadline), "unknown_json": True, "partial_pointer": True}), flush=True)

    # Given duplicate keys, sequential intermediate conversion still removes the
    # old identity even if the final merged JSON is a stored attachment again.
    create_item("RTDUPL22")
    token, duplicate_blob, _ = candidate("RTDUPL22", b"duplicate-bytes")
    assert register("RTDUPL22", token) == 204
    duplicate_version, result = mutate([
        {"key": "RTDUPL22", "itemType": "book", "futureField": {"kept": True}},
        {"key": "RTDUPL22", "itemType": "attachment"}])
    assert result["0"]["data"]["itemType"] == "book"
    assert result["1"]["data"]["itemType"] == "attachment"
    assert result["1"]["data"]["linkMode"] == "imported_file"
    assert result["1"]["data"]["futureField"] == {"kept": True}
    assert result["0"]["version"] == duplicate_version - 1
    assert result["1"]["version"] == duplicate_version
    assert scalar("select count(*) from file where library_id=1 and item_key='RTDUPL22'") == 0
    assert scalar("select state from blob_retirements where blob_key=%s", (duplicate_blob,)) == "queued"
    print("RETIREMENT_DUPLICATE intermediate_conversion=true per_index_preserved=true", flush=True)

    # Given a shared key, first deletion cannot collect live bytes; last deletion
    # renews grace from its own removal, then once maintenance deletes only once.
    create_item("RTSHRA22")
    create_item("RTSHRB22")
    token, shared_blob, _ = candidate("RTSHRA22", b"shared-removal")
    assert register("RTSHRA22", token) == 204
    sql("insert into file (library_id,item_key,md5,blob_md5,filename,filesize,mtime,version,blob_key) "
        "select library_id,'RTSHRB22',md5,blob_md5,filename,filesize,mtime,version,blob_key "
        "from file where library_id=1 and item_key='RTSHRA22'")
    shared_url = signed("RTSHRB22")
    def remove(keys, expected_status=204):
        version = scalar("select version from library where id=1")
        status, headers, body = request("DELETE", "/users/1/items?itemKey=" + ",".join(keys),
            extra={"If-Unmodified-Since-Version": str(version)})
        assert status == expected_status, (status, body)
        if status == 204:
            assert int(headers["last-modified-version"]) == version + 1
            assert scalar("select version from library where id=1") == version + 1
            for key in keys:
                assert scalar("select version from deletion where library_id=1 and kind='item' and key=%s",
                              (key,)) == version + 1
        return version
    remove(["RTSHRA22"])
    first_deadline = scalar("select not_before from blob_retirements where blob_key=%s", (shared_blob,))
    assert download(shared_url) == (200, b"shared-removal")
    due(shared_blob)
    gc()
    assert bytes_exist(shared_blob) and download(signed("RTSHRB22")) == (200, b"shared-removal")
    # Put deadline back at the first promise; no sleep is needed for strict
    # extension because PostgreSQL clock_timestamp follows the first removal.
    sql("update blob_retirements set not_before=%s where blob_key=%s", (first_deadline, shared_blob))
    last_removal_start = scalar("select extract(epoch from clock_timestamp())")
    remove(["RTSHRB22"])
    last_deadline = scalar("select not_before from blob_retirements where blob_key=%s", (shared_blob,))
    assert last_deadline > first_deadline
    assert last_deadline.timestamp() >= float(last_removal_start + ttl + 60)
    assert download(shared_url) == (200, b"shared-removal")
    gc()
    assert bytes_exist(shared_blob)
    due(shared_blob)
    gc()
    gc()
    assert not bytes_exist(shared_blob)
    assert scalar("select state from blob_retirements where blob_key=%s", (shared_blob,)) == "deleted"
    assert sum(row[:2] == ("backend-deleted", shared_blob) for row in events) == 1
    print("RETIREMENT_SHARED", json.dumps({"first_deadline": str(first_deadline),
          "last_deadline": str(last_deadline), "first_download": True, "deletes": 1}), flush=True)

    # Given a failure after an earlier removal in the same batch, PostgreSQL
    # restores both pointers, JSON, version and the earlier retirement upsert.
    for key in ["RTATMA22", "RTATMB22"]:
        create_item(key)
        token, blob, _ = candidate(key, key.encode())
        assert register(key, token) == 204
        # Stable fixture keys make distinct advisory IDs deterministic, instead
        # of assuming randomly allocated upload keys never hash-collide.
        stable_blob = "checkpoint10-batch-" + key
        subprocess.run(["aws", "s3", "mv", "s3://zotero/" + blob, "s3://zotero/" + stable_blob], check=True)
        sql("update file set blob_key=%s where library_id=1 and item_key=%s", (stable_blob, key))
    before_rows = sql("select item_key,blob_key,version from file where item_key=any(%s) order by item_key",
                      (["RTATMA22", "RTATMB22"],)).fetchall()
    before_objects = sql("select key,data,version from object where library_id=1 and key=any(%s) order by key",
                         (["RTATMA22", "RTATMB22"],)).fetchall()
    sql("create function checkpoint10_fail() returns trigger language plpgsql as $$ "
        "begin if new.key='RTATMB22' then raise exception 'checkpoint10 mutation failure'; end if; "
        "return new; end $$; create trigger checkpoint10_fail before insert on deletion "
        "for each row execute function checkpoint10_fail()")
    rollback_version = remove(["RTATMA22", "RTATMB22"], 500)
    assert scalar("select version from library where id=1") == rollback_version
    assert sql("select item_key,blob_key,version from file where item_key=any(%s) order by item_key",
               (["RTATMA22", "RTATMB22"],)).fetchall() == before_rows
    assert sql("select key,data,version from object where library_id=1 and key=any(%s) order by key",
               (["RTATMA22", "RTATMB22"],)).fetchall() == before_objects
    assert scalar("select count(*) from blob_retirements where blob_key=any(%s)",
                  ([row[1] for row in before_rows],)) == 0
    sql("drop trigger checkpoint10_fail on deletion; drop function checkpoint10_fail()")
    print("RETIREMENT_ROLLBACK pointers_versions_json_queue_restored=true", flush=True)

    sql("create function checkpoint10_fail() returns trigger language plpgsql as $$ "
        "begin if new.key='RTATMB22' then raise exception 'checkpoint10 mutation failure'; end if; "
        "return new; end $$; create trigger checkpoint10_fail before update on object "
        "for each row execute function checkpoint10_fail()")
    rollback_version, _ = mutate([{"key": "RTATMA22", "itemType": "book"},
                                 {"key": "RTATMB22", "itemType": "book"}], 500)
    assert scalar("select version from library where id=1") == rollback_version
    assert sql("select item_key,blob_key,version from file where item_key=any(%s) order by item_key",
               (["RTATMA22", "RTATMB22"],)).fetchall() == before_rows
    assert sql("select key,data,version from object where library_id=1 and key=any(%s) order by key",
               (["RTATMA22", "RTATMB22"],)).fetchall() == before_objects
    assert scalar("select count(*) from blob_retirements where blob_key=any(%s)",
                  ([row[1] for row in before_rows],)) == 0
    sql("drop trigger checkpoint10_fail on object; drop function checkpoint10_fail()")
    print("RETIREMENT_CONVERSION_ROLLBACK earlier_removal_restored=true", flush=True)

    # Given two touched pointers in input order opposite their numeric lock IDs,
    # the complete ordered set precedes any retirement table write. The precise
    # PostgreSQL lock event is subscribed before triggering the HTTP mutation.
    ordered = sql("select item_key,blob_key,hashtext(blob_key) from file "
                  "where item_key=any(%s) order by hashtext(blob_key)",
                  (["RTATMA22", "RTATMB22"],)).fetchall()
    assert ordered[0][2] != ordered[1][2], ordered
    with psycopg.connect("dbname=xotero user=root host=/run/postgresql") as holder:
        holder.execute("select pg_advisory_xact_lock(1481593922,%s)", (ordered[1][2],))
        with journal("postgresql") as next_message, ThreadPoolExecutor(max_workers=1) as workers:
            mutation = workers.submit(mutate, [
                {"key": ordered[1][0], "itemType": "book"},
                {"key": ordered[0][0], "itemType": "book"}])
            waiting = blocked(next_message, "pg_advisory_xact_lock")
            pid = waiting[0][0]
            locks = sql("select objid::bigint,granted from pg_locks where pid=%s "
                        "and locktype='advisory' and classid=1481593922 order by granted desc",
                        (pid,)).fetchall()
            assert (ordered[0][2] % (2**32), True) in locks, locks
            assert (ordered[1][2] % (2**32), False) in locks, locks
            assert scalar("select count(*) from pg_locks where pid=%s "
                          "and relation='blob_retirements'::regclass", (pid,)) == 0
            release = scalar("select extract(epoch from clock_timestamp())")
            holder.commit()
            mutation.result(timeout=20)
    for _, blob, _ in ordered:
        deadline = scalar("select extract(epoch from not_before) from blob_retirements where blob_key=%s",
                          (blob,))
        assert deadline >= release + ttl + 60
    print("RETIREMENT_BATCH_LOCKS", json.dumps({"numeric_ids": [row[2] for row in ordered],
          "complete_before_queue": True, "fresh_after_wait": True}), flush=True)

    # Given orphan/stale file rows, discovery cannot use the attachment join.
    # Their removal still renews the shared original blob's grace.
    # Seed legacy rows without requiring attachment JSON or a live original pointer.
    for key in ["RTARPH22", "RTSTALE2"]:
        sql("insert into file (library_id,item_key,md5,blob_md5,filename,filesize,mtime,version,blob_key) "
            "values (1,%s,%s,%s,'legacy',8,9,%s,%s)",
            (key, hashlib.md5(b"RTATMA22").hexdigest(), hashlib.md5(b"RTATMA22").hexdigest(),
             rollback_version, before_rows[0][1]))
    sql("insert into object (library_id,kind,key,version,data) values "
        "(1,'item','RTSTALE2',%s,'{\"itemType\":\"book\",\"futureField\":true}')", (rollback_version,))
    prior = scalar("select not_before from blob_retirements where blob_key=%s", (before_rows[0][1],))
    mutate([{"key": "RTARPH22", "itemType": "book"}, {"key": "RTSTALE2", "title": "legacy"}])
    assert scalar("select count(*) from file where item_key=any(%s)", (["RTARPH22", "RTSTALE2"],)) == 0
    assert scalar("select not_before from blob_retirements where blob_key=%s", (before_rows[0][1],)) > prior
    print("RETIREMENT_ORPHAN_STALE direct_file_discovery=true removed=true grace_extended=true", flush=True)
    print("CHECKPOINT10_END", flush=True)

    # Given a registered pointer and an issued high-TTL URL, replacement must
    # atomically enqueue old bytes while a lower-TTL restart preserves promise.
    create_item("GCGRAC22")
    token, old, digest = candidate("GCGRAC22", b"old-grace")
    assert register("GCGRAC22", token) == 204
    configure(900)
    old_url = signed("GCGRAC22", "readonlytoken")
    assert "X-Amz-Expires=900" in old_url
    configure(120)
    token, new, _ = candidate("GCGRAC22", b"new-grace", digest)
    retired_after = scalar("select extract(epoch from clock_timestamp())")
    assert register("GCGRAC22", token) == 204
    deadline = scalar("select extract(epoch from not_before) from blob_retirements where blob_key=%s", (old,))
    assert deadline >= retired_after + 960, (deadline, retired_after)
    assert scalar("select max_issued_presign_ttl from storage_policy") == 900
    assert register("GCGRAC22", token) == 400
    gc()
    assert download(old_url) == (200, b"old-grace")
    assert scalar("select state from blob_retirements where blob_key=%s", (old,)) == "queued"
    due(old)
    gc()
    assert not bytes_exist(old) and bytes_exist(new)
    assert scalar("select state from blob_retirements where blob_key=%s", (old,)) == "deleted"
    print("GC_GRACE", json.dumps({"ttl_max": 900, "restart_ttl": 120, "skew": 60,
        "retired_after": str(retired_after), "deadline": str(deadline),
        "old_url_during_grace": 200, "after_explicit_due_gc": "deleted"}), flush=True)

    # Given a rejected pointer mutation, retirement/version/token changes roll
    # back together; no compensation delete may follow a registration error.
    create_item("GCATAM22")
    token, atomic_old, digest = candidate("GCATAM22", b"atomic-old")
    assert register("GCATAM22", token) == 204
    token, atomic_new, _ = candidate("GCATAM22", b"atomic-new", digest)
    version = scalar("select version from library where id=1")
    atomic_before = registration_state("GCATAM22")
    sql("create function checkpoint9_fail() returns trigger language plpgsql as $$ "
        "begin raise exception 'checkpoint9 rollback'; end $$; "
        "create trigger checkpoint9_fail before update on file for each row "
        "when (new.item_key='GCATAM22') execute function checkpoint9_fail()")
    assert register("GCATAM22", token) == 500
    assert scalar("select count(*) from blob_retirements where blob_key=%s", (atomic_old,)) == 0
    assert scalar("select version from library where id=1") == version
    assert scalar("select blob_key from file where item_key='GCATAM22' and library_id=1") == atomic_old
    assert bytes_exist(atomic_old) and bytes_exist(atomic_new)
    assert registration_state("GCATAM22") == atomic_before
    print("CHECKPOINT12_PRECOMMIT_ROLLBACK", json.dumps({"http": 500,
        "before": atomic_before, "after": registration_state("GCATAM22"),
        "old_bytes": True, "candidate_bytes": True}), flush=True)
    sql("drop trigger checkpoint9_fail on file; drop function checkpoint9_fail()")
    assert register("GCATAM22", token) == 204
    print("GC_ATOMIC rollback_pointer_version_queue=true successful_retry=204", flush=True)

    # Given a signer blocked on policy after acquiring target SHARE, retirement
    # waits. Its timestamp must be sampled after that wait, not transaction start.
    token, delayed_new, digest = candidate("GCATAM22", b"delayed-new", hashlib.md5(b"atomic-new").hexdigest())
    with psycopg.connect("dbname=xotero user=root host=/run/postgresql") as holder:
        holder.execute("select singleton from storage_policy for update")
        with journal("postgresql") as next_message, ThreadPoolExecutor(max_workers=2) as workers:
            signer = workers.submit(signed, "GCATAM22")
            blocked(next_message, "update storage_policy")
            publisher = workers.submit(register, "GCATAM22", token)
            blocked(next_message, "select version from library")
            release = scalar("select extract(epoch from clock_timestamp())")
            holder.commit()
            delayed_url = signer.result(timeout=20)
            assert publisher.result(timeout=20) == 204
    deadline = scalar("select extract(epoch from not_before) from blob_retirements where blob_key=%s", (atomic_new,))
    assert deadline >= release + 960, (deadline, release)
    assert download(delayed_url) == (200, b"atomic-new")
    print("GC_DELAYED_SIGNER", json.dumps({"release": str(release), "deadline": str(deadline),
        "old_url": 200, "target_share_held": True}), flush=True)

    # Given a blob lock wait after authority validation, even that later wait
    # must precede the retirement clock.
    token, latest, _ = candidate("GCATAM22", b"after-blob-wait", digest)
    with psycopg.connect("dbname=xotero user=root host=/run/postgresql") as holder:
        holder.execute("select pg_advisory_xact_lock(1481593922,hashtext(%s))", (delayed_new,))
        with journal("postgresql") as next_message, ThreadPoolExecutor(max_workers=1) as workers:
            publisher = workers.submit(register, "GCATAM22", token)
            blocked(next_message, "pg_advisory_xact_lock")
            release = scalar("select extract(epoch from clock_timestamp())")
            holder.commit()
            assert publisher.result(timeout=20) == 204
    deadline = scalar("select extract(epoch from not_before) from blob_retirements where blob_key=%s", (delayed_new,))
    assert deadline >= release + 960
    print("GC_BLOB_WAIT_CLOCK", str(release), str(deadline), flush=True)

    # Given an existing later grace promise, another retirement cannot shorten
    # it even though the currently configured TTL is smaller.
    create_item("GCMNNN22")
    token, monotonic_old, digest = candidate("GCMNNN22", b"monotonic-old")
    assert register("GCMNNN22", token) == 204
    promised_deadline = scalar(
        "insert into blob_retirements (blob_key,not_before) "
        "values (%s,clock_timestamp()+interval '2 hours') returning extract(epoch from not_before)",
        (monotonic_old,))
    token, _, _ = candidate("GCMNNN22", b"monotonic-new", digest)
    assert register("GCMNNN22", token) == 204
    assert scalar("select extract(epoch from not_before) from blob_retirements where blob_key=%s",
                  (monotonic_old,)) == promised_deadline
    print("GC_MONOTONIC_DEADLINE", str(promised_deadline), "unchanged=true", flush=True)

    # Given revocation committed before the locked recheck, even an already
    # middleware-authorized signer returns no new URL.
    key = "checkpoint9-read-key"
    key_id = scalar("insert into api_keys (user_id,name,token_hash) values (1,'gc reader',%s) returning id",
                    (hashlib.sha256(key.encode()).digest(),))
    sql("insert into api_key_user_permissions (api_key_id,library,files) values (%s,true,true)", (key_id,))
    with psycopg.connect("dbname=xotero user=root host=/run/postgresql") as holder:
        holder.execute("update api_key_user_permissions set files=false where api_key_id=%s", (key_id,))
        with journal("postgresql") as next_message, ThreadPoolExecutor(max_workers=1) as workers:
            signer = workers.submit(request, "GET", "/users/1/items/GCATAM22/file", key=key)
            blocked(next_message, "api_key_user_permissions")
            holder.commit()
            status, headers, _ = signer.result(timeout=20)
            assert status == 403 and "location" not in headers, (status, headers)
    print("GC_SIGNER_REVOKED status=403 location=false", flush=True)

    # Given failure only at signing COMMIT, neither a URL nor an uncommitted
    # policy promise may escape. Actual SDK signing happens before this fault.
    sql("create function checkpoint9_sign_commit() returns trigger language plpgsql as $$ "
        "begin raise exception 'checkpoint9 signing commit'; end $$; "
        "create constraint trigger checkpoint9_sign_commit after update on storage_policy "
        "deferrable initially deferred for each row execute function checkpoint9_sign_commit()")
    status, headers, _ = request("GET", "/users/1/items/GCATAM22/file")
    assert status == 500 and "location" not in headers, (status, headers)
    sql("drop trigger checkpoint9_sign_commit on storage_policy; drop function checkpoint9_sign_commit()")
    print("GC_SIGN_COMMIT_FAILURE status=500 location=false", flush=True)

    # Given GC waiting on a blob, a committed new reference in another library
    # (without a matching object row) must be visible to its fresh statement.
    shared_library = scalar("insert into library (kind,version) values ('personal',0) returning id")
    due(atomic_old)
    with psycopg.connect("dbname=xotero user=root host=/run/postgresql") as holder:
        holder.execute("select pg_advisory_xact_lock(1481593922,hashtext(%s))", (atomic_old,))
        with journal("postgresql") as next_message:
            collector = gc_start()
            blocked(next_message, "pg_advisory_xact_lock")
            holder.execute("insert into file (library_id,item_key,blob_key,md5,blob_md5,"
                "filename,filesize,mtime,version) values (%s,'SHARED22',%s,'old','old','fixture',10,9,0)",
                (shared_library, atomic_old))
            holder.commit()
            finish(collector)
    assert bytes_exist(atomic_old)
    assert scalar("select state from blob_retirements where blob_key=%s", (atomic_old,)) == "queued"
    print("GC_FRESH_GLOBAL_REFERENCE library", shared_library, "object_join_absent=true bytes=true", flush=True)
    sql("delete from file where library_id=%s", (shared_library,))
    sql("delete from library where id=%s", (shared_library,))

    # Given a claim committed while publication waits on its earlier library
    # lock, publication must reject before any remote response arrives.
    create_item("GCCLAI22")
    token, claimed, _ = candidate("GCCLAI22", b"claim-race")
    queued(claimed)
    before_delete[claimed] = threading.Event()
    version = scalar("select version from library where id=1")
    with psycopg.connect("dbname=xotero user=root host=/run/postgresql") as holder:
        holder.execute("select id from library where id=1 for update")
        with journal("postgresql") as next_message, ThreadPoolExecutor(max_workers=1) as workers:
            publisher = workers.submit(register, "GCCLAI22", token)
            blocked(next_message, "select version from library")
            collector = gc_start()
            await_event("delete-entered", claimed)
            assert scalar("select state from blob_retirements where blob_key=%s", (claimed,)) == "claimed"
            assert scalar("select count(*) from pg_stat_activity where usename='xotero' "
                          "and state='idle in transaction'") == 0
            holder.commit()
            assert publisher.result(timeout=20) == 400
    assert scalar("select version from library where id=1") == version
    assert bytes_exist(claimed)
    before_delete[claimed].set()
    finish(collector)
    assert not bytes_exist(claimed)
    assert register("GCCLAI22", token) == 400
    print("GC_CLAIM_PUBLICATION committed_claim_before_delete=true publication=400 tombstone=400", flush=True)

    # Given a backend delete failure, the committed claim survives. Retrying a
    # claimed key still checks global references before touching remote bytes.
    due(atomic_new)
    failures.add(atomic_new)
    finish(gc_start(), 1)
    assert bytes_exist(atomic_new)
    assert scalar("select state from blob_retirements where blob_key=%s", (atomic_new,)) == "claimed"
    failures.remove(atomic_new)
    sql("insert into file (library_id,item_key,blob_key,md5,blob_md5,filename,filesize,mtime,version) "
        "values (1,'RETRYREF',%s,'old','old','fixture',10,9,0)", (atomic_new,))
    due(atomic_new)
    gc()
    assert bytes_exist(atomic_new)
    sql("delete from file where library_id=1 and item_key='RETRYREF'")
    gc()
    assert not bytes_exist(atomic_new) and bytes_exist(latest)
    print("GC_DELETE_RETRY failure=503 claim_retained=true live_reference_skipped=true retry=deleted", flush=True)

    # Given real S3 success whose response cannot reach collector, kill only
    # that recorded collector PID. Claimed survives crash and retry is safe.
    due(delayed_new)
    after_delete[delayed_new] = threading.Event()
    collector = gc_start()
    await_event("backend-deleted", delayed_new)
    assert not bytes_exist(delayed_new)
    assert scalar("select state from blob_retirements where blob_key=%s", (delayed_new,)) == "claimed"
    collector.kill()
    finish(collector, -9)
    after_delete[delayed_new].set()
    due(delayed_new)
    gc()
    assert scalar("select state from blob_retirements where blob_key=%s", (delayed_new,)) == "deleted"
    assert bytes_exist(latest) and download(signed("GCATAM22")) == (200, b"after-blob-wait")
    print("GC_CRASH_RETRY backend_success_before_kill=true retry=deleted live_bytes=true", flush=True)

    # Given in-flight Uploading ownership, once maintenance never takes the
    # server startup reset path, even while no registered work remains due.
    create_item("GCUPLD22")
    token, uploading, _ = candidate("GCUPLD22", b"upload-owner")
    sql("update pending_uploads set state='uploading' where blob_key=%s", (uploading,))
    gc()
    assert scalar("select state from pending_uploads where blob_key=%s", (uploading,)) == "uploading"
    sql("update pending_uploads set state='uploaded' where blob_key=%s", (uploading,))
    assert register("GCUPLD22", token) == 204
    print("GC_ONCE_PENDING uploading_unchanged=true registration=204", flush=True)
finally:
    for gate in list(before_delete.values()) + list(after_delete.values()):
        gate.set()
    for process in clients:
        if process.poll() is None:
            process.kill()
        process.communicate(timeout=10)
    sql("drop trigger if exists checkpoint9_fail on file; drop function if exists checkpoint9_fail()")
    sql("drop trigger if exists checkpoint10_fail on deletion; "
        "drop trigger if exists checkpoint10_fail on object; drop function if exists checkpoint10_fail()")
    sql("drop trigger if exists checkpoint9_sign_commit on storage_policy; "
        "drop function if exists checkpoint9_sign_commit()")
    override.unlink(missing_ok=True)
    subprocess.run(["systemctl", "daemon-reload"], check=True)
    restart()
    db.close()
    subprocess.run(["sudo", "-u", "postgres", "psql", "-v", "ON_ERROR_STOP=1",
                    "-c", "drop role root"], check=True)
    proxy.shutdown()
    proxy.server_close()
    proxy_thread.join(timeout=10)
    (root / "kdf").unlink()
    root.rmdir()
    print("CHECKPOINT9_PROBE_CLEANUP", os.getpid(), "root_removed", not root.exists(),
          "proxy_thread_alive", proxy_thread.is_alive(), flush=True)
"""
    print(
        machine.succeed("python3 -u -c " + shlex.quote(retirement_probe), timeout=240)
    )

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
            get_selected(fmt, [], itemKey="SELHIL22", tag="-absent")
            get_selected(fmt, ["SELAAA22"], itemKey=selected, tag=r"\-literal")
            get_selected(fmt, [], itemKey="SELDDD22", includeTrashed=0)
            get_selected(fmt, ["SELDDD22"], itemKey="SELDDD22", includeTrashed=1)
            get_selected(fmt, ["SELBBB22"], itemKey=selected, q="Beta", tag="-excluded")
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

with subtest("deleting a parent reports its children in the same library deletion feed"):
    for prefix in ("/users/101", "/groups/303"):
        for key, data in (
            ("PARENT22", {"itemType": "book", "title": "Parent"}),
            ("CHILD222", {"itemType": "note", "parentItem": "PARENT22", "note": "Child"}),
        ):
            url = f"{base}{prefix}/items/{key}"
            payload = shlex.quote(json.dumps(data))
            assert http_code(f"-X PUT {url} {listing_auth} -H 'If-Unmodified-Since-Version: 0' -d {payload}") == "204"
    parent = f"{base}/users/101/items/PARENT22"
    status, headers, _ = listing_get(parent)
    assert status == 200
    version = int(headers["last-modified-version"])
    assert http_code(f"-X DELETE {parent} {listing_auth} -H 'If-Unmodified-Since-Version: {version}'") == "204"
    assert listing_get(f"{base}/users/101/items/CHILD222")[0] == 404
    status, _, body = listing_get(f"{base}/users/101/deleted?since={version}")
    assert status == 200 and {"PARENT22", "CHILD222"} <= set(json.loads(body)["items"])
    assert listing_get(f"{base}/groups/303/items/CHILD222")[0] == 200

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
