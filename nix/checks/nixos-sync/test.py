import hashlib
import json
import shlex

base = "http://localhost:8189"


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

with subtest("tag page size does not add PostgreSQL queries per tag"):
    tag_count_fixture = [{
        "key": "R2BENCH2",
        "itemType": "book",
        "title": "Tag count fixture",
        "tags": [{"tag": f"r2 benchmark {n:02}"} for n in range(25)],
    }]
    tag_count_version = psql("select version from library where id = 101").strip()
    machine.succeed(
        f"printf %s {shlex.quote(json.dumps(tag_count_fixture))} | curl -sf "
        f"-X POST {base}/users/101/items {listing_auth} "
        f"-H 'If-Unmodified-Since-Version: {tag_count_version}' "
        "-H 'Content-Type: application/json' --data-binary @- "
        "| jq -e '(.successful | length) == 1'"
    )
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
