import base64
import hashlib
import json
import shlex
from urllib.parse import parse_qs, urlencode, urlsplit

base = "http://localhost:8189"
auth = "-H 'Zotero-API-Key: testtoken' -H 'Zotero-API-Version: 3'"


psql, _ = bind_xotero_helpers(machine)

machine.wait_for_unit("postgresql.service")
machine.wait_for_unit("rustfs.service")
machine.wait_for_open_port(9000)
machine.wait_for_unit("xotero.service")
machine.wait_for_open_port(8189)

machine.succeed("aws s3 mb s3://zotero")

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


seed_historical_listing(101)
seed_historical_listing(303)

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
