"""Operator-facing migration command and unit ordering coverage."""

import hashlib
import json
import shlex
from datetime import timedelta

base = "http://localhost:8189"
recovery = "recoverytoken"
historical = "HistoricalOps23456789Ab"
api_headers = "-H 'Zotero-API-Version: 3' -H 'Zotero-Schema-Version: 42'"
identity_tables = [
    "users",
    "external_identities",
    "personal_libraries",
    "api_keys",
    "bootstrap_state",
    "instance_admins",
    "audit_events",
]


def psql(sql, database="xotero"):
    return machine.succeed(
        f"sudo -u xotero psql -v ON_ERROR_STOP=1 -At -d {database} -c {shlex.quote(sql)}"
    ).strip()


def recreate_database(name):
    machine.succeed(f"sudo -u postgres dropdb --if-exists {name}")
    machine.succeed(f"sudo -u postgres createdb -O xotero {name}")


def sqlx_migrate(database, source):
    url = f"postgresql://xotero@localhost/{database}?host=/run/postgresql"
    machine.succeed(
        f"sudo -u xotero env DATABASE_URL={shlex.quote(url)} "
        f"sqlx migrate run --source {source}"
    )


def run_with_database_env(variable, *args):
    xotero = machine.succeed("command -v xotero").strip()
    url = "postgresql://xotero@localhost/xotero?host=/run/postgresql"
    command = shlex.join([f"{variable}={url}", xotero, *args])
    return machine.execute(f"sudo -u xotero env -i {command} 2>&1")


def run_duplicate_server():
    xotero = machine.succeed("command -v xotero").strip()
    unit = "xotero-duplicate"
    properties = machine.succeed("systemctl cat xotero.service").splitlines()
    keep = ("Environment=", "LoadCredential=", "User=", "Group=")
    credentials = f"/run/credentials/{unit}.service"
    settings = [
        f"--property={line.replace('%d', credentials)}"
        for line in properties
        if line.startswith(keep) and "XOTERO_BIND=" not in line
    ]
    command = shlex.join(
        [
            "systemd-run",
            "--wait",
            "--pipe",
            "--quiet",
            "--collect",
            f"--unit={unit}",
            *settings,
            "--setenv=XOTERO_BIND=127.0.0.1:8190",
            "timeout",
            "8s",
            xotero,
        ]
    )
    return machine.execute(f"{command} 2>&1")


def current_version():
    return int(
        machine.succeed(
            "ls /etc/xotero-test/current-migrations | sed -n 's/^0*\\([0-9]*\\)_.*/\\1/p' "
            "| sort -n | tail -1"
        ).strip()
    )


def migration_state(database="xotero"):
    return psql(
        "select coalesce(max(version), 0), bool_and(success), count(*) from _sqlx_migrations",
        database,
    )


def identity_snapshot(database):
    return {
        table: psql(
            f"select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text), '[]') from {table} t",
            database,
        )
        for table in identity_tables
    }


def assert_port_closed():
    listeners = machine.succeed("ss -ltnH")
    assert ":8189 " not in listeners, f"nothing may listen on 8189:\n{listeners}"
    machine.fail(f"curl -s --max-time 2 {base}/keys/current")


def http_code(path, token):
    return machine.succeed(
        f"curl -s -o /dev/null -w '%{{http_code}}' {api_headers} "
        f"-H 'Zotero-API-Key: {token}' {base}{path}"
    ).strip()


def get_json(path, token):
    raw = machine.succeed(
        f"curl -s -w '\\n%{{http_code}}' {api_headers} "
        f"-H 'Zotero-API-Key: {token}' '{base}{path}'"
    )
    body, _, status = raw.rpartition("\n")
    assert status == "200", f"GET {path} must return 200, got {status}: {body}"
    return json.loads(body)


def journal_cursor():
    output = machine.succeed("journalctl -n0 --show-cursor -q")
    return output.strip().split("cursor: ", 1)[1]


def unit_journal(cursor):
    return machine.succeed(
        f"journalctl -u xotero.service -o cat --no-pager --after-cursor {shlex.quote(cursor)}"
    )


def start_xotero():
    machine.succeed("systemctl start xotero.service")
    machine.wait_for_unit("xotero.service")
    machine.wait_for_open_port(8189)


machine.wait_for_unit("postgresql.service")
machine.wait_for_unit("rustfs.service")
machine.succeed("aws s3 mb s3://zotero")
latest = current_version()
expected_state = f"{latest}|t|{latest}"

with subtest("xotero migrate applies the current schema without serving"):
    assert psql("select to_regclass('_sqlx_migrations') is null") == "t", (
        "fresh database must have no migration history"
    )
    status, output = run_with_database_env("XOTERO_DATABASE_URL", "migrate")
    assert status == 0, f"first migrate must exit 0, got {status}:\n{output}"
    assert migration_state() == expected_state, (
        f"migrate must record versions 1..{latest} as successful, got {migration_state()}"
    )
    assert_port_closed()

    recreate_database("migration_reference")
    sqlx_migrate("migration_reference", "/etc/xotero-test/current-migrations")
    reference = identity_snapshot("migration_reference")
    migrated = identity_snapshot("xotero")
    assert migrated == reference, (
        "migrate must create no identity rows beyond the migrations themselves: "
        f"{migrated} != {reference}"
    )

    status, output = run_with_database_env("DATABASE_URL", "migrate")
    assert status == 0, (
        f"second migrate must be a no-op exiting 0, got {status}:\n{output}"
    )
    assert migration_state() == expected_state, "second migrate must not change history"
    assert identity_snapshot("xotero") == reference, "second migrate must not bootstrap"
    assert_port_closed()

    status, output = run_with_database_env("XOTERO_DATABASE_URL", "bogus")
    assert status == 2, f"unknown subcommand must exit 2, got {status}:\n{output}"
    assert "migrate" in output, f"usage must list migrate:\n{output}"
    assert "maintenance gc --once" in output, (
        f"usage must list maintenance gc --once:\n{output}"
    )

with subtest("unit runs migrate before serving a fresh database"):
    recreate_database("xotero")
    start_xotero()
    pre = machine.succeed("systemctl show -p ExecStartPre --value xotero.service")
    assert " migrate" in pre and "status=0" in pre, (
        f"ExecStartPre migrate must exit 0: {pre}"
    )
    assert migration_state() == expected_state, (
        "fresh unit start must reach current schema"
    )
    assert http_code("/keys/current", recovery) == "200", (
        "recovery key must authenticate"
    )

with subtest("active server excludes another server and migration"):
    psql(
        """insert into pending_uploads
           (token_hash, library_id, authorizer_key_hash, item_key, blob_key,
            md5, upload_md5, filename, filesize, mtime, state)
           values (decode(repeat('11',32),'hex'), 1, decode(repeat('22',32),'hex'),
                   'PENDUL22', 'ops-held-upload', repeat('a',32), repeat('a',32),
                   'pending.pdf', 5, 0,
                   'uploading')"""
    )
    before = identity_snapshot("xotero")
    pending = "select to_jsonb(p)::text from pending_uploads p"
    uploads = psql(pending)
    status, output = run_duplicate_server()
    assert status == 1, (status, output)
    assert "another xotero server or migration is active" in output, output
    status, output = run_with_database_env("XOTERO_DATABASE_URL", "migrate")
    assert status == 1, (status, output)
    assert "another xotero server or migration is active" in output, output
    assert identity_snapshot("xotero") == before
    assert psql(pending) == uploads
    assert migration_state() == expected_state
    assert http_code("/keys/current", recovery) == "200"
    machine.succeed("systemctl stop xotero.service")
    status, output = run_with_database_env("XOTERO_DATABASE_URL", "migrate")
    assert status == 0, (status, output)
    assert psql(pending) == uploads
    start_xotero()
    assert psql("select state from pending_uploads") == "discarded"


with subtest("systemd SIGTERM exits cleanly and preserves committed data"):
    psql(
        "create table shutdown_probe (value text); insert into shutdown_probe values ('saved')"
    )
    cursor = journal_cursor()
    machine.succeed("timeout 25s systemctl stop xotero.service")
    journal = unit_journal(cursor)
    assert "success\nexited\n0\n" in journal, journal
    assert_port_closed()
    start_xotero()
    assert psql("select value from shutdown_probe") == "saved"
    assert http_code("/keys/current", recovery) == "200"


with subtest("server exits after losing its startup lock connection"):
    cursor = journal_cursor()
    unit_pid = "systemctl show -p MainPID --value xotero.service"
    previous = machine.succeed(unit_pid).strip()
    assert previous.isdigit() and previous != "0"
    assert (
        psql(
            "select pg_terminate_backend(pid) from pg_locks "
            "where locktype = 'advisory' and granted and classid = 1481593923 "
            "and objid = 1 and objsubid = 2"
        )
        == "t"
    )
    machine.wait_until_succeeds(
        f"pid=$({unit_pid}); test $pid -gt 0 && test $pid -ne {previous}"
    )
    assert "lost the PostgreSQL startup lock connection" in unit_journal(cursor)
    machine.wait_for_open_port(8189)
    assert http_code("/keys/current", recovery) == "200"


def wait_for_user_lock(mode, granted):
    condition = shlex.quote(
        "select exists(select 1 from pg_locks where relation = 'users'::regclass "
        f"and mode = '{mode}' and granted is {granted})"
    )
    machine.wait_until_succeeds(
        f"sudo -u xotero psql -At -d xotero -c {condition} | grep -qx t",
        timeout=timedelta(seconds=7),
    )


for outcome in ("completed", "expired"):
    with subtest(f"SIGTERM leaves the waiting HTTP request {outcome}"):
        release = f"/tmp/release-draining-{outcome}"
        response = f"/tmp/draining-response-{outcome}"
        barrier = (
            "begin;\nlock table users in access exclusive mode;\n"
            rf"\! while test ! -f {release}; do sleep 0.1; done"
            "\ncommit;\n"
        )
        machine.succeed(f"printf %s {shlex.quote(barrier)} > /tmp/ops-drain-lock.sql")
        machine.succeed(
            f"systemd-run --unit=ops-drain-lock-{outcome} --collect -p RuntimeMaxSec=40s "
            "--setenv=PATH=/run/current-system/sw/bin --uid=xotero "
            "psql -v ON_ERROR_STOP=1 -d xotero -f /tmp/ops-drain-lock.sql"
        )
        wait_for_user_lock("AccessExclusiveLock", "true")
        pending_request = (
            f"curl -fsS --max-time 30 {api_headers} -H 'Zotero-API-Key: {recovery}' "
            f"{base}/keys/current > {response}"
        )
        machine.succeed(
            f"systemd-run --unit=ops-drain-request-{outcome} --collect "
            f"--setenv=PATH=/run/current-system/sw/bin sh -c {shlex.quote(pending_request)}"
        )
        cursor = journal_cursor()
        try:
            wait_for_user_lock("AccessShareLock", "false")
            machine.succeed("systemctl stop --no-block xotero.service")
            machine.wait_until_succeeds(
                "! ss -ltnH | grep -q ':8189 '", timeout=timedelta(seconds=5)
            )
            if outcome == "expired":
                machine.succeed("timeout 25s systemctl stop xotero.service")
                journal = unit_journal(cursor)
                assert (
                    "shutdown timed out while draining HTTP connections" in journal
                ), journal
                assert "exit-code\nexited\n1\n" in journal, journal
                machine.succeed(f"test ! -s {response}")
        finally:
            machine.succeed(f"touch {release}")
        if outcome == "completed":
            machine.wait_until_succeeds(
                f"jq -e '.userID == 101' {response}", timeout=timedelta(seconds=5)
            )
            machine.succeed("systemctl stop xotero.service")
        assert_port_closed()
        start_xotero()


with subtest("liveness stays up while readiness tracks dependencies"):

    def probe_status(path):
        return machine.succeed(
            f"curl -fsS --max-time 4 -o /dev/null -w '%{{http_code}}' {base}{path} || true"
        ).strip()

    def expect_probes(readiness):
        assert probe_status("/health/live") == "204"
        assert probe_status("/health/ready") == readiness

    expect_probes("204")
    machine.succeed("systemctl stop rustfs.service")
    try:
        expect_probes("503")
    finally:
        machine.succeed("systemctl start rustfs.service")
    machine.wait_for_open_port(9000)
    expect_probes("204")

    machine.succeed("systemctl freeze postgresql.service")
    try:
        expect_probes("503")
    finally:
        machine.succeed("systemctl thaw postgresql.service")
    expect_probes("204")


with subtest("unit upgrades a populated v13 database and keeps its rows"):
    machine.succeed("systemctl stop xotero.service")
    recreate_database("xotero")
    sqlx_migrate("xotero", "/etc/xotero-test/v13-migrations")
    assert migration_state() == "13|t|13", "fixture must start at v13"
    token_hash = hashlib.sha256(historical.encode()).hexdigest()
    psql(
        """insert into users (id, username, display_name) values (101, 'alice', 'Alice');
           insert into personal_libraries (user_id, library_id) values (101, 1);
           update library set version = 12 where id = 1;"""
    )
    psql(
        f"""with inserted as (
              insert into api_keys (token_hash, user_id, name)
              values (decode('{token_hash}', 'hex'), 101, 'historical') returning id)
            insert into api_key_user_permissions (api_key_id, library, notes, write, files)
            select id, true, true, true, true from inserted"""
    )
    psql(
        """insert into object (library_id, kind, key, version, data)
           values (1, 'item', 'QPSITEM2', 11,
                   '{"key":"QPSITEM2","version":11,"itemType":"book","title":"Preserved book",
                     "creators":[{"creatorType":"editor","lastName":"Zulu"},{"creatorType":"author","name":"Able"}]}'),
                  (1, 'item', 'BKSECND2', 11,
                   '{"key":"BKSECND2","version":11,"itemType":"book","creators":[{"creatorType":"editor","lastName":"Moss"}]}'),
                  (1, 'item', 'ATTACH22', 11,
                   '{"key":"ATTACH22","version":11,"itemType":"attachment","linkMode":"imported_file","filename":"preserved.pdf"}');
           insert into setting (library_id, key, version, value)
           values (1, 'tagColors', 12, '[{"name":"kept","color":"#ff0000"}]');
           insert into fulltext
           (library_id, item_key, content, indexed_chars, total_chars,
            indexed_pages, total_pages, version)
           values (1, 'ATTACH22', 'preserved fulltext', 18, 18, 1, 1, 11);"""
    )
    start_xotero()
    assert migration_state() == expected_state, "v13 upgrade must reach current schema"
    items = get_json("/users/101/items?itemKey=QPSITEM2", historical)
    assert [i["data"]["title"] for i in items] == ["Preserved book"], (
        f"historical key reads v13 item: {items}"
    )
    settings = get_json("/users/101/settings", recovery)
    assert settings["tagColors"]["value"] == [{"name": "kept", "color": "#ff0000"}], (
        f"v13 setting must survive the upgrade: {settings}"
    )
    fulltext = get_json("/users/101/items/ATTACH22/fulltext", historical)
    assert fulltext["content"] == "preserved fulltext", (
        f"v13 fulltext survives: {fulltext}"
    )

with subtest("creator sorting pages upgraded items and survives a database restore"):
    keys = ["QPSITEM2", "BKSECND2", "ATTACH22"]
    for direction, order in (("asc", keys), ("desc", keys[::-1])):
        for start in (0, 2):
            page = get_json(
                f"/users/101/items?sort=creator&direction={direction}&limit=2&start={start}",
                historical,
            )
            assert [item["key"] for item in page] == order[start : start + 2], page
    recreate_database("restored_library")
    machine.succeed("sudo -u xotero pg_dump -Fc xotero > /tmp/library.dump")
    machine.succeed(
        "sudo -u xotero pg_restore --exit-on-error -d restored_library /tmp/library.dump"
    )
    rows = "select key, data, sort_creator from object order by key"
    assert psql(rows, "restored_library") == psql(rows)


with subtest("failed migrations retry up to the start limit without listening"):
    machine.succeed("systemctl stop xotero.service")
    psql("update _sqlx_migrations set checksum = '\\x00'::bytea where version = 1")
    burst = int(
        machine.succeed("systemctl show -p StartLimitBurst --value xotero.service")
    )
    assert burst > 1
    cursor = journal_cursor()
    machine.fail("systemctl start xotero.service")
    machine.wait_until_succeeds(
        "test $(systemctl show -p Result --value xotero.service) = start-limit-hit"
    )
    journal = unit_journal(cursor)
    assert journal.count("apply migrations") == burst, journal
    assert journal.count("Control process exited, code=exited, status=1") == burst, (
        journal
    )
    assert "xotero listening" not in journal, journal
    assert_port_closed()
