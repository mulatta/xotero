import base64
import hashlib
import io
import json
import math
import shlex
import zipfile
from datetime import timedelta
from urllib.parse import urlsplit

base = "http://localhost:8189"
recovery = "recoverytoken"
historical = "HistoricalOps23456789Ab"
attachment = b"%PDF-1.4\nFixture attachment\n"
archive_content = b"Preserved compressed attachment\n"
archive_stream = io.BytesIO()
with zipfile.ZipFile(archive_stream, "w") as archive:
    archive.writestr(zipfile.ZipInfo("preserved.txt"), archive_content)
archive_bytes = archive_stream.getvalue()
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


def run_with_database_env(variable, *args, database="xotero"):
    xotero = machine.succeed("command -v xotero").strip()
    url = f"postgresql://xotero@localhost/{database}?host=/run/postgresql"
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
            "serve",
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


def database_manifest(database):
    tables = psql(
        "select tablename from pg_catalog.pg_tables where schemaname = 'public' "
        "order by tablename",
        database,
    ).splitlines()
    data = {}
    for table in tables:
        identifier = '"' + table.replace('"', '""') + '"'
        data[table] = psql(
            f"select count(*) || ':' || encode(sha256(convert_to(coalesce("
            f"string_agg(to_jsonb(r)::text, chr(10) order by to_jsonb(r)::text), ''), "
            f"'UTF8')), 'hex') from {identifier} r",
            database,
        )
    sequences = psql(
        "select sequencename || ':' || coalesce(last_value::text, 'unused') "
        "from pg_sequences where schemaname = 'public' order by sequencename",
        database,
    ).splitlines()
    return data, sequences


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


def signed_attachment(
    bucket, headers, prefix="/users/101", item="ATTACH22", content=attachment
):
    url = machine.succeed(
        f"curl -fsS --max-time 10 {api_headers} {headers} "
        f"{base}{prefix}/items/{item}/file/view/url"
    ).strip()
    target = urlsplit(url)
    endpoint = "restore:9000" if bucket == "restored-library" else "127.0.0.1:9000"
    assert target.netloc == endpoint, target.netloc
    assert target.path == f"/{bucket}/{item}", target.path
    digest = machine.succeed(
        f"curl -fsS --max-time 10 {shlex.quote(url)} -o /tmp/restored-attachment "
        "&& sha256sum /tmp/restored-attachment"
    ).split()[0]
    assert digest == hashlib.sha256(content).hexdigest(), digest


def verify_restored_session():
    session = f"{base}/xotero/web/session"
    cookies = "-b /tmp/restored-cookies -c /tmp/restored-cookies"
    headers = f"-H 'Origin: {base}'"
    challenge = json.loads(
        machine.succeed(f"curl -fsS --max-time 10 {cookies} {headers} {session}")
    )["csrfToken"]
    login = json.loads(
        machine.succeed(
            f"curl -fsS --max-time 10 -X POST {cookies} {headers} "
            "-H 'X-Xotero-OIDC-Issuer: https://id.example.test' "
            "-H 'X-Xotero-OIDC-Subject: alice-subject' "
            f"-H {shlex.quote(f'X-Xotero-CSRF: {challenge}')} {session}"
        )
    )
    assert login["userID"] == 101
    signed_attachment(
        "restored-library", f"{cookies} {headers}", "/xotero/web/api/users/101"
    )
    signed_attachment(
        "restored-library",
        f"{cookies} {headers}",
        "/xotero/web/api/users/101",
        "OPSZIP22",
        archive_bytes,
    )
    digest = machine.succeed(
        "unzip -p /tmp/restored-attachment preserved.txt > /tmp/expanded-attachment "
        "&& sha256sum /tmp/expanded-attachment"
    ).split()[0]
    assert digest == hashlib.sha256(archive_content).hexdigest(), digest
    machine.succeed("rm /tmp/restored-cookies")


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

with subtest("M03 compares schema application, readiness, and restart S3 traffic"):
    status, report = machine.execute(
        "python3 /etc/xotero-test/m03-benchmark.py 2>&1", timeout=timedelta(minutes=10)
    )
    print(report)
    assert status == 0, "M03 comparison failed"

with subtest("xotero requires an explicit command"):
    binary = shlex.quote(machine.succeed("command -v xotero").strip())
    status, output = machine.execute(f"env -i {binary} 2>&1")
    assert status == 2 and "serve" in output, (status, output)
    status, output = machine.execute(f"env -i {binary} --help")
    assert status == 0 and "serve" in output, (status, output)
    assert_port_closed()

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

    status, output = run_with_database_env("XOTERO_DATABASE_URL", "migrate")
    assert status == 0, (
        f"second migrate must be a no-op exiting 0, got {status}:\n{output}"
    )
    assert migration_state() == expected_state, "second migrate must not change history"
    assert identity_snapshot("xotero") == reference, "second migrate must not bootstrap"
    assert_port_closed()

    machine.succeed(
        "sudo -u xotero pg_dump --schema-only --no-owner --no-privileges "
        "--exclude-table=public._sqlx_migrations migration_reference "
        "> /tmp/xotero-schema-reference.sql"
    )
    ledger = psql(
        "select version, encode(checksum, 'hex') from _sqlx_migrations order by version",
        "migration_reference",
    )
    seeds = psql(
        """select jsonb_build_object(
            'library', (select jsonb_agg(to_jsonb(l) order by id) from library l),
            'storage_policy', (select jsonb_agg(to_jsonb(p)) from storage_policy p)
        )""",
        "migration_reference",
    )
    for name, content in (
        ("xotero-schema-reference-ledger.txt", ledger),
        ("xotero-schema-reference-seeds.json", seeds),
    ):
        machine.succeed(f"printf '%s\n' {shlex.quote(content)} > /tmp/{name}")
        machine.copy_from_machine(f"/tmp/{name}")
    machine.copy_from_machine("/tmp/xotero-schema-reference.sql")

    recreate_database("legacy_database_url")
    run_with_database_env("DATABASE_URL", "migrate", database="legacy_database_url")
    assert psql(
        "select to_regclass('_sqlx_migrations') is null", "legacy_database_url"
    ) == "t", "xotero must not use DATABASE_URL as a migration target"

    status, output = run_with_database_env("XOTERO_DATABASE_URL", "bogus")
    assert status == 2, f"unknown subcommand must exit 2, got {status}:\n{output}"
    assert "migrate" in output, f"usage must list migrate:\n{output}"
    assert "maintenance gc --once" in output, (
        f"usage must list maintenance gc --once:\n{output}"
    )


with subtest("migration distinguishes historical index drift from a DDL error"):
    database = "migration_drift"
    init_sql = "/etc/xotero-test/current-migrations/0001_init.sql"
    initialize = (
        f"sudo -u xotero psql -X -v ON_ERROR_STOP=1 -d {database} -f {init_sql}"
    )
    index_sql = "select pg_get_indexdef('public.object_version_idx'::regclass)"
    control_index = psql(index_sql, "migration_reference")
    assert control_index.endswith("(library_id, kind, version)"), control_index
    seed = """insert into object (library_id, kind, key, version, data)
              values (1, 'item', 'DRIFTBK2', 0, '{"itemType":"book","title":"Drift witness"}')"""
    witness = "select data from object where library_id=1 and key='DRIFTBK2'"
    no_history = "select to_regclass('_sqlx_migrations') is null"
    recreate_database(database)
    try:
        machine.succeed(initialize)
        psql(
            f"{seed}; drop index object_version_idx; "
            "create index object_version_idx on object (library_id, key)",
            database,
        )
        assert psql(no_history, database) == "t"
        drift_index = psql(index_sql, database)
        assert drift_index.endswith("(library_id, key)"), drift_index
        initial_data = psql(witness, database)
        assert json.loads(initial_data) == {
            "itemType": "book",
            "title": "Drift witness",
        }

        status, output = run_with_database_env(
            "XOTERO_DATABASE_URL", "migrate", database=database
        )
        assert status == 1, output
        assert "public.object_version_idx must be a valid non-partial B-tree" in output
        assert "review and correct the index before retrying migration" in output
        assert migration_state(database).startswith("25|"), migration_state(database)
        assert psql(index_sql, database) == drift_index
        assert psql(witness, database) == initial_data
        assert_port_closed()

        psql(
            "drop index object_version_idx; create index object_version_idx "
            "on object (library_id, kind, version) include (key)",
            database,
        )
        repaired_index = psql(index_sql, database)
        assert repaired_index.endswith("(library_id, kind, version) INCLUDE (key)")
        status, output = run_with_database_env(
            "XOTERO_DATABASE_URL", "migrate", database=database
        )
        assert status == 0, output
        assert migration_state(database) == expected_state
        assert psql(index_sql, database) == repaired_index
        assert psql(witness, database) == initial_data

        recreate_database(database)
        machine.succeed(initialize)
        psql(f"{seed}; alter table object drop column version", database)
        assert psql(no_history, database) == "t"
        status, output = run_with_database_env(
            "XOTERO_DATABASE_URL", "migrate", database=database
        )
        assert status == 1, output
        assert "apply migrations" in output, output
        assert 'column "version" does not exist' in output, output
        assert migration_state(database) == "0||0"
        assert psql(witness, database) == initial_data
        assert_port_closed()
        print(
            "O04_MIGRATION_DRIFT clean=canonical index=rejected "
            "retry=compatible missing_column=rejected"
        )
    finally:
        machine.succeed(f"sudo -u postgres dropdb --if-exists {database}")


with subtest("first administrator is registered separately before serving"):
    recreate_database("xotero")
    machine.succeed("systemctl start --no-block xotero.service")
    machine.wait_until_succeeds(
        "test $(systemctl show -p ExecMainStatus --value xotero.service) = 78"
    )
    assert machine.succeed(
        "systemctl show -p NRestarts --value xotero.service"
    ).strip() == "0"
    assert psql("select to_regclass('_sqlx_migrations') is null") == "t"
    assert_port_closed()

    arguments = (
        "init", "--username", "alice", "--display-name", "Alice",
        "--oidc-issuer", "https://id.example.test", "--oidc-subject", "alice-subject",
    )
    recreate_database("failed_install")
    status, output = run_with_database_env(
        "XOTERO_DATABASE_URL", "migrate", database="failed_install"
    )
    assert status == 0, output
    psql(
        """create function reject_init_audit() returns trigger language plpgsql as $$
           begin raise exception 'fixture-private-identity'; end $$;
           create trigger reject_init_audit before insert on audit_events
           for each row execute function reject_init_audit();""",
        "failed_install",
    )
    before_failure = identity_snapshot("failed_install")
    status, output = run_with_database_env(
        "XOTERO_DATABASE_URL", *arguments, database="failed_install"
    )
    assert status == 1 and "write administrator registration" in output, (status, output)
    assert "fixture-private-identity" not in output
    assert identity_snapshot("failed_install") == before_failure
    psql("drop trigger reject_init_audit on audit_events", "failed_install")
    status, output = run_with_database_env(
        "XOTERO_DATABASE_URL", *arguments, database="failed_install"
    )
    assert status == 0, output
    assert psql("select count(*) from instance_admins", "failed_install") == "1"

    recreate_database("first_install")
    status, output = run_with_database_env(
        "XOTERO_DATABASE_URL", *arguments, database="first_install"
    )
    assert status == 0, output
    assert "First administrator registered as user 1." in output, output
    assert migration_state("first_install") == expected_state
    assert psql(
        "select library_id from personal_libraries where user_id=1", "first_install"
    ) == "2"
    assert psql("select count(*) from instance_admins where user_id=1", "first_install") == "1"
    before = identity_snapshot("first_install")
    status, output = run_with_database_env(
        "XOTERO_DATABASE_URL", *arguments, database="first_install"
    )
    assert status == 78 and "already registered" in output, (status, output)
    assert identity_snapshot("first_install") == before
    assert_port_closed()

    status, output = run_with_database_env("XOTERO_DATABASE_URL", "migrate")
    assert status == 0, output
    psql("alter table users alter column id restart with 101")
    status, output = run_with_database_env("XOTERO_DATABASE_URL", *arguments)
    assert status == 0, output
    psql("update personal_libraries set library_id=1 where user_id=101")
    machine.succeed("systemctl reset-failed xotero.service")
    start_xotero()
    start = machine.succeed("systemctl show -p ExecStart --value xotero.service")
    assert " serve ;" in start, start
    assert not machine.succeed(
        "systemctl show -p ExecStartPre --value xotero.service"
    ).strip()
    assert http_code("/keys/current", recovery) == "200"


with subtest("a one-shot install reads only the external database credential"):
    recreate_database("external_install")
    credential_file = "/run/xotero-init-pgpass"
    machine.succeed(
        "umask 077; printf '%s\n' "
        "'127.0.0.1:5432:external_install:xotero:fixture-install-password' > "
        + credential_file
    )
    machine.succeed(
        "sudo -u postgres psql -X -v ON_ERROR_STOP=1 -c "
        + shlex.quote("alter role xotero password 'fixture-install-password'")
    )
    try:
        xotero_binary = machine.succeed("command -v xotero").strip()
        run_init = [
            "systemd-run", "--wait", "--pipe", "--collect", "--uid=xotero",
            "--expand-environment=no",
            "--setenv=XOTERO_DATABASE_URL=postgres://xotero@127.0.0.1/external_install",
        ]
        machine.fail(shlex.join([*run_init, xotero_binary, *arguments]))
        assert psql(
            "select to_regclass('_sqlx_migrations') is null", "external_install"
        ) == "t"
        machine.succeed(
            shlex.join(
                [
                    *run_init,
                    "--unit=xotero-init",
                    "--property=LoadCredential=pgpass:" + credential_file,
                    "--property=RuntimeDirectory=xotero-init",
                    "--property=RuntimeDirectoryMode=0700",
                    "/bin/sh",
                    "-ec",
                    'umask 077; export PGPASSFILE="$RUNTIME_DIRECTORY/pgpass"; '
                    '/run/current-system/sw/bin/cat "$CREDENTIALS_DIRECTORY/pgpass" '
                    '> "$PGPASSFILE"; exec "$@"',
                    "sh",
                    xotero_binary,
                    *arguments,
                ]
            )
        )
        assert psql("select count(*) from instance_admins", "external_install") == "1"
        machine.wait_until_succeeds("test ! -e /run/xotero-init")
    finally:
        machine.succeed(
            "sudo -u postgres psql -X -v ON_ERROR_STOP=1 -c "
            + shlex.quote("alter role xotero password null")
        )
        machine.succeed("rm " + credential_file)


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


with subtest("ordinary authenticated reads record serial and concurrent latency"):
    path = "/keys/current"
    url = base + path
    key_before = get_json(path, recovery)
    assert (key_before["userID"], key_before["username"]) == (101, "alice")
    library_before = psql("select version from library where id = 1")
    saved_before = psql("select value from shutdown_probe")
    pid_command = "systemctl show -p MainPID --value xotero.service"
    pid_before = machine.succeed(pid_command).strip()
    assert pid_before.isdigit() and pid_before != "0"

    warmups, sample_count = 5, 30
    scratch = machine.succeed("mktemp -d /tmp/ops-ordinary.XXXXXX").strip()
    assert scratch.startswith("/tmp/ops-ordinary."), scratch

    def measure_requests(concurrency, count):
        outputs = [f"{scratch}/response-{index}.json" for index in range(count)]
        curl = [
            "curl",
            "--silent",
            "--show-error",
            "--max-time",
            "10",
            "--parallel",
            "--parallel-immediate",
            "--parallel-max",
            str(concurrency),
            "--write-out",
            "%{filename_effective} %{http_code} %{time_total}\n",
            *shlex.split(api_headers),
            "-H",
            f"Zotero-API-Key: {recovery}",
        ]
        commands = ["set -e"]
        for start in range(0, count, concurrency):
            wave = curl.copy()
            for output in outputs[start : start + concurrency]:
                wave.extend(["--output", output, url])
            commands.append(shlex.join(wave))

        responses = [
            line.split() for line in machine.succeed("\n".join(commands)).splitlines()
        ]
        assert len(responses) == count, responses
        assert {output for output, _, _ in responses} == set(outputs), responses
        assert all(status == "200" for _, status, _ in responses), responses
        machine.succeed(
            shlex.join(
                [
                    "jq",
                    "-s",
                    "-e",
                    "--argjson",
                    "expected",
                    json.dumps(key_before),
                    "--argjson",
                    "count",
                    str(count),
                    "length == $count and all(.[]; . == $expected)",
                    *outputs,
                ]
            )
        )
        return [float(seconds) * 1000 for _, _, seconds in responses]

    try:
        print(
            "O01_ORDINARY_ENV",
            json.dumps(
                {
                    "cpu_count": int(machine.succeed("nproc")),
                    "load_average": machine.succeed("cat /proc/loadavg").split()[:3],
                    "warmups": warmups,
                    "samples": sample_count,
                },
                sort_keys=True,
            ),
            flush=True,
        )
        timings = {}
        for concurrency in (1, 5):
            measure_requests(concurrency, warmups)
            timings[concurrency] = sorted(measure_requests(concurrency, sample_count))
    finally:
        machine.succeed(shlex.join(["rm", "-r", scratch]))

    machine.wait_for_open_port(8189)
    assert machine.succeed(pid_command).strip() == pid_before
    assert get_json(path, recovery) == key_before
    assert psql("select version from library where id = 1") == library_before
    assert psql("select value from shutdown_probe") == saved_before
    for concurrency, times in timings.items():
        p95 = times[math.ceil(0.95 * len(times)) - 1]
        print(
            "O01_ORDINARY",
            json.dumps(
                {
                    "offered_concurrency": concurrency,
                    "sample_requests": len(times),
                    "http_p95_ms": round(p95, 3),
                    "http_min_ms": round(times[0], 3),
                    "http_max_ms": round(times[-1], 3),
                },
                sort_keys=True,
            ),
            flush=True,
        )


with subtest("ordinary API acquisition timeout under PostgreSQL pool saturation"):
    url = f"{base}/keys/current"
    curl = [
        "curl",
        "--silent",
        "--show-error",
        *shlex.split(api_headers),
        "-H",
        f"Zotero-API-Key: {recovery}",
    ]
    healthy = shlex.join(
        [*curl, "--max-time", "5", "--write-out", "\n%{http_code}", url]
    )

    def healthy_key():
        body, _, status = machine.succeed(healthy).rpartition("\n")
        assert status == "200", status
        return json.loads(body)

    key_before = healthy_key()
    assert key_before["userID"] == 101
    library_before = psql("select version from library where id = 1")
    saved_before = psql("select value from shutdown_probe")
    main_pid_before = machine.succeed(
        "systemctl show -p MainPID --value xotero.service"
    ).strip()
    assert main_pid_before.isdigit() and main_pid_before != "0"
    stop_properties = machine.succeed(
        "systemctl show -p TimeoutStopUSec -p KillSignal xotero.service"
    ).splitlines()

    waiter_pids = """
        select distinct pid from pg_locks
        where database = (select oid from pg_database where datname = current_database())
          and relation = 'users'::regclass and mode = 'AccessShareLock' and not granted
    """
    occupied = shlex.join(
        [
            "sudo",
            "-u",
            "xotero",
            "psql",
            "-v",
            "ON_ERROR_STOP=1",
            "-At",
            "-d",
            "xotero",
            "-c",
            f"select count(*) from ({waiter_pids}) waiting",
        ]
    )
    occupants = f"select coalesce(json_agg(pid order by pid), '[]') from ({waiter_pids}) waiting"
    scratch = machine.succeed("sudo -u xotero mktemp -d /tmp/ops-pool.XXXXXX").strip()
    assert scratch.startswith("/tmp/ops-pool."), scratch
    release = f"{scratch}/release"
    lock_unit = "ops-pool-lock.service"
    request_unit = "ops-pool-waiters.service"
    release_lock = shlex.join(["touch", release])
    try:
        barrier = (
            "begin;\nlock table users in access exclusive mode;\n"
            rf"\! while test ! -f {shlex.quote(release)}; do sleep 0.1; done"
            "\ncommit;\n"
        )
        lock_file = f"{scratch}/lock.sql"
        machine.succeed(f"printf %s {shlex.quote(barrier)} > {shlex.quote(lock_file)}")
        machine.succeed(
            shlex.join(
                [
                    "systemd-run",
                    f"--unit={lock_unit}",
                    "--collect",
                    "-p",
                    "RuntimeMaxSec=75s",
                    "--setenv=PATH=/run/current-system/sw/bin",
                    "--uid=xotero",
                    "psql",
                    "-v",
                    "ON_ERROR_STOP=1",
                    "-d",
                    "xotero",
                    "-f",
                    lock_file,
                ]
            )
        )
        wait_for_user_lock("AccessExclusiveLock", "true")
        waiters = [
            *curl,
            "--fail",
            "--max-time",
            "65",
            "--parallel",
            "--parallel-immediate",
            "--parallel-max",
            "10",
        ]
        for index in range(10):
            waiters.extend(["--output", f"{scratch}/waiter-{index}.json", url])
        machine.succeed(
            shlex.join(
                [
                    "systemd-run",
                    f"--unit={request_unit}",
                    "--collect",
                    "-p",
                    "RuntimeMaxSec=70s",
                    "--setenv=PATH=/run/current-system/sw/bin",
                    *waiters,
                ]
            )
        )
        try:
            machine.wait_until_succeeds(
                f"{occupied} | grep -qx 10", timeout=timedelta(seconds=7)
            )
            blocked_before = json.loads(psql(occupants))
            assert len(blocked_before) == 10, blocked_before
            cursor = journal_cursor()
            status, elapsed, size = machine.succeed(
                shlex.join(
                    [
                        *curl,
                        "--max-time",
                        "45",
                        "--output",
                        "/dev/null",
                        "--write-out",
                        "%{http_code} %{time_total} %{size_download}",
                        url,
                    ]
                )
            ).split()
            assert status == "500" and int(size) == 0, (status, elapsed, size)
            machine.succeed("journalctl --sync")
            journal = unit_journal(cursor)
            assert any(
                "API key authentication" in line
                and "pool timed out while waiting for an open connection" in line
                for line in journal.splitlines()
            ), journal
            assert json.loads(psql(occupants)) == blocked_before
        finally:
            machine.succeed(release_lock)
        machine.wait_until_succeeds(
            "jq -s -e 'length == 10 and all(.[]; .userID == 101)' "
            + shlex.quote(scratch)
            + "/waiter-*.json",
            timeout=timedelta(seconds=10),
        )
    finally:
        machine.succeed(release_lock)
        machine.execute(
            shlex.join(["timeout", "12s", "systemctl", "stop", lock_unit, request_unit])
        )
        machine.succeed(shlex.join(["rm", "-r", scratch]))

    machine.wait_for_open_port(8189)
    assert (
        machine.succeed("systemctl show -p MainPID --value xotero.service").strip()
        == main_pid_before
    )
    assert healthy_key() == key_before
    assert psql("select version from library where id = 1") == library_before
    assert psql("select value from shutdown_probe") == saved_before
    print(
        "O01_POOL_BASELINE",
        json.dumps(
            {
                "pool_waiters": len(blocked_before),
                "queued_http_status": int(status),
                "queued_http_seconds": float(elapsed),
                "queued_response_bytes": int(size),
                "resumed_waiters": 10,
                "recovery_http_status": 200,
                "same_main_pid": True,
                "committed_state_preserved": True,
                "stop_properties": stop_properties,
            },
            sort_keys=True,
        ),
        flush=True,
    )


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
           insert into external_identities (user_id, issuer, subject)
           values (101, 'https://id.example.test', 'alice-subject');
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
    md5 = hashlib.md5(attachment).hexdigest()
    psql(
        "insert into file (library_id, item_key, md5, blob_md5, filename, "
        "filesize, mtime, version, blob_key) "
        f"values (1, 'ATTACH22', '{md5}', '{md5}', "
        f"'preserved.pdf', {len(attachment)}, 1700000000000, 11, 'ATTACH22')"
    )
    machine.succeed(
        f"printf %s {shlex.quote(attachment.decode())} > /tmp/preserved.pdf"
    )
    machine.succeed("aws s3 cp /tmp/preserved.pdf s3://zotero/ATTACH22")
    status, output = run_with_database_env("XOTERO_DATABASE_URL", "migrate")
    assert status == 0, output
    psql("insert into bootstrap_state(name) values ('instance-admin')")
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
    signed_attachment("zotero", f"-H 'Zotero-API-Key: {historical}'")
    fulltext = get_json("/users/101/items/ATTACH22/fulltext", historical)
    assert fulltext["content"] == "preserved fulltext", (
        f"v13 fulltext survives: {fulltext}"
    )

with subtest("creator sorting pages upgraded items"):
    keys = ["QPSITEM2", "BKSECND2", "ATTACH22"]
    for direction, order in (("asc", keys), ("desc", keys[::-1])):
        for start in (0, 2):
            page = get_json(
                f"/users/101/items?sort=creator&direction={direction}&limit=2&start={start}",
                historical,
            )
            assert [item["key"] for item in page] == order[start : start + 2], page


with subtest("restored database and bucket serve registered attachment bytes"):
    manifest_paths = (
        "/users/101/items?sort=creator&direction=asc",
        "/users/101/settings",
        "/users/101/items/ATTACH22/fulltext",
    )
    md5 = hashlib.md5(archive_content).hexdigest()
    blob_md5 = hashlib.md5(archive_bytes).hexdigest()
    psql(
        """insert into object (library_id, kind, key, version, data)
           values (1, 'item', 'OPSZIP22', 12, '{"key":"OPSZIP22","version":12,
           "itemType":"attachment","linkMode":"imported_file","filename":"preserved.txt"}');"""
        "insert into file (library_id, item_key, md5, blob_md5, filename, "
        "filesize, mtime, version, blob_key, compressed) "
        f"values (1, 'OPSZIP22', '{md5}', '{blob_md5}', 'preserved.txt', "
        f"{len(archive_bytes)}, 1700000000000, 12, 'OPSZIP22', true);"
    )
    encoded = base64.b64encode(archive_bytes).decode()
    machine.succeed(
        f"printf %s {shlex.quote(encoded)} | base64 -d > /tmp/preserved.zip"
    )
    machine.succeed("aws s3 cp /tmp/preserved.zip s3://zotero/OPSZIP22")
    manifest = {path: get_json(path, historical) for path in manifest_paths}
    machine.succeed("systemctl stop xotero.service")
    recreate_database("restored_library")
    machine.succeed("sudo -u xotero pg_dump -Fc xotero > /tmp/library.dump")
    machine.succeed(
        "sudo -u xotero pg_restore --exit-on-error -d restored_library /tmp/library.dump"
    )
    machine.succeed("aws s3 sync s3://zotero /tmp/library-blobs")
    restore.wait_for_unit("rustfs.service")
    machine.wait_until_succeeds("curl -s --max-time 2 -o /dev/null http://restore:9000")
    machine.fail("aws --endpoint-url http://restore:9000 s3 ls")
    restore_aws = "env AWS_CONFIG_FILE=/etc/xotero-test/restore-aws-config aws"
    machine.succeed(f"{restore_aws} s3 mb s3://restored-library")
    machine.succeed(f"{restore_aws} s3 sync /tmp/library-blobs s3://restored-library")
    original_tables, original_sequences = database_manifest("xotero")
    restored_tables, restored_sequences = database_manifest("restored_library")
    assert restored_tables == original_tables, (
        set(original_tables) ^ set(restored_tables),
        [
            name
            for name in original_tables
            if original_tables[name] != restored_tables.get(name)
        ],
    )
    assert restored_sequences == original_sequences

    drop_in = "/run/systemd/system/xotero.service.d/restore.conf"
    machine.succeed("mkdir -p /run/systemd/system/xotero.service.d")
    restored_environment = (
        "[Service]\n"
        "Environment=XOTERO_DATABASE_URL=postgresql://xotero@localhost/restored_library"
        "?host=/run/postgresql\n"
        "Environment=XOTERO_S3_BUCKET=restored-library\n"
        "Environment=XOTERO_S3_ENDPOINT=http://restore:9000\n"
        "LoadCredential=restore-s3-access:/etc/xotero-test/restore-s3-access\n"
        "LoadCredential=restore-s3-secret:/etc/xotero-test/restore-s3-secret\n"
        "Environment=XOTERO_S3_ACCESS_KEY_FILE=%d/restore-s3-access\n"
        "Environment=XOTERO_S3_SECRET_KEY_FILE=%d/restore-s3-secret\n"
    )
    machine.succeed(f"printf %s {shlex.quote(restored_environment)} > {drop_in}")
    machine.succeed("systemctl daemon-reload")
    start_xotero()
    assert migration_state("restored_library") == expected_state
    assert {path: get_json(path, historical) for path in manifest_paths} == manifest
    verify_restored_session()

    machine.succeed("systemctl stop xotero.service")
    machine.succeed(f"rm {drop_in}")
    machine.succeed("systemctl daemon-reload")


with subtest("failed migrations retry up to the start limit without listening"):
    machine.succeed("systemctl stop xotero.service")
    psql("update _sqlx_migrations set checksum = '\\x00'::bytea where version = 1")
    burst = int(
        machine.succeed("systemctl show -p StartLimitBurst --value xotero.service")
    )
    assert burst > 1
    cursor = journal_cursor()
    machine.succeed("systemctl start --no-block xotero.service")
    machine.wait_until_succeeds(
        "test $(systemctl show -p Result --value xotero.service) = start-limit-hit"
    )
    journal = unit_journal(cursor)
    assert journal.count("apply migrations") == burst, journal
    assert journal.count("Main process exited, code=exited, status=1") == burst, (
        journal
    )
    assert "xotero listening" not in journal, journal
    assert_port_closed()
