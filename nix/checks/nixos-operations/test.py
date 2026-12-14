import base64
import hashlib
import io
import json
import math
import re
import shlex
import zipfile
from datetime import timedelta
from time import perf_counter
from urllib.parse import urlencode, urlsplit

base = "http://localhost:8189"
recovery = "recoverytoken"
fixture_key = "RestoreOps23456789Ab"
restore_read_key = "RestoreRead23456789Ab"
migration_version = 1
legacy_initial_checksum = (
    "0b2cb5a424dbba7403dc07cfc8a0a181472aea304bb87a496681b4589ee50f81ad"
    "5a2a5dbdf9762cd6bc74da343135a8"
)
migration_checksum = (
    "ecafbd6598216cefc3ec3b7c397d60ca29b4abf1675a3f8cba274b930a6013f915"
    "c8201160e38454c67d1acff155ab39"
)
catalog_checksum = "748b23ebacfb1c65c4aa94d08a6f916503aa0b57746ce4296f1a45beaec7f70d"
init_args = (
    "init",
    "--username",
    "alice",
    "--display-name",
    "Alice",
    "--oidc-issuer",
    "https://id.example.test",
    "--oidc-subject",
    "alice-subject",
)


def restored_pdf_fixture() -> bytes:
    stream = b"BT /F1 16 Tf 30 100 Td (Restored fixture attachment) Tj ET\n"
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 160] "
        b"/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        f"<< /Length {len(stream)} >>\nstream\n".encode() + stream + b"endstream",
    ]
    pdf = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, contents in enumerate(objects, 1):
        offsets.append(len(pdf))
        pdf.extend(f"{number} 0 obj\n".encode() + contents + b"\nendobj\n")
    xref = len(pdf)
    size = len(objects) + 1
    pdf.extend(f"xref\n0 {size}\n0000000000 65535 f \n".encode())
    for offset in offsets:
        pdf.extend(f"{offset:010d} 00000 n \n".encode())
    pdf.extend(
        f"trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    )
    return bytes(pdf)


attachment = restored_pdf_fixture()
before_replacement = b"%PDF-1.4\nBefore replacement\n"
replacement = b"%PDF-1.4\nReplacement attachment\n"
archive_content = b"Preserved compressed attachment\n"
archive_stream = io.BytesIO()
with zipfile.ZipFile(archive_stream, "w") as archive:
    archive.writestr(zipfile.ZipInfo("preserved.txt"), archive_content)
archive_bytes = archive_stream.getvalue()
api_headers = "-H 'Zotero-API-Version: 3' -H 'Zotero-Schema-Version: 42'"
passwords = {
    "alice": "alice restores the operations check",
    "restore-outsider": "the outsider restores the operations check",
}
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


def run_with_database_env(variable, *args, database="xotero", env=()):
    xotero = machine.succeed("command -v xotero").strip()
    url = f"postgresql://xotero@localhost/{database}?host=/run/postgresql"
    command = shlex.join([*env, f"{variable}={url}", xotero, *args])
    return machine.execute(f"timeout 30s sudo -u xotero env -i {command} 2>&1")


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


def migration_state(database="xotero"):
    return psql(
        "select coalesce(json_agg(version order by version), '[]')::text || '|' "
        "|| coalesce(bool_and(success)::text, '') from _sqlx_migrations",
        database,
    )


def schema_dump(database, *options):
    command = shlex.join(
        [
            "sudo",
            "-u",
            "xotero",
            "pg_dump",
            "--schema-only",
            "--no-owner",
            "--no-privileges",
            *options,
            database,
        ]
    )
    return "\n".join(
        line
        for line in machine.succeed(command).splitlines()
        if not line.startswith(("\\restrict ", "\\unrestrict "))
    )


def catalog_digest(dump):
    parts = re.split(r"^-- Name: (.*)\n--\n", dump, flags=re.MULTILINE)[1:]
    objects = sorted(
        name
        + "\n"
        + "\n".join(
            line
            for line in definition.splitlines()
            if line and not line.startswith(("--", "SET "))
        )
        for name, definition in zip(parts[::2], parts[1::2])
    )
    return hashlib.sha256("\n".join(objects).encode()).hexdigest()


def identity_snapshot(database):
    return {
        table: psql(
            f"select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text), '[]') from {table} t",
            database,
        )
        for table in identity_tables
    }


def database_manifest(database):
    user_schema = (
        "schemaname <> 'information_schema' and not starts_with(schemaname, 'pg_')"
    )
    tables = psql(
        "select format('%I.%I', schemaname, tablename) from pg_catalog.pg_tables "
        f"where {user_schema} order by schemaname, tablename",
        database,
    ).splitlines()
    data = {}
    for table in tables:
        data[table] = psql(
            f"select count(*) || ':' || encode(sha256(convert_to(coalesce("
            f"string_agg(to_jsonb(r)::text, chr(10) order by to_jsonb(r)::text), ''), "
            f"'UTF8')), 'hex') from {table} r",
            database,
        )
    sequences = psql(
        "select format('%I.%I', schemaname, sequencename) || ':' || "
        "coalesce(last_value::text, 'unused') from pg_catalog.pg_sequences "
        f"where {user_schema} order by schemaname, sequencename",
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
    bucket,
    headers,
    prefix="/users/101",
    item="ATTACH22",
    content=attachment,
    *,
    database=None,
):
    url = machine.succeed(
        f"curl -fsS --max-time 10 {api_headers} {headers} "
        f"{base}{prefix}/items/{item}/file/view/url"
    ).strip()
    target = urlsplit(url)
    endpoint = "127.0.0.1:9000" if bucket == "zotero" else "restore:9000"
    assert target.netloc == endpoint, target.netloc
    blob_key = target.path.removeprefix(f"/{bucket}/")
    assert target.path.startswith(f"/{bucket}/libraries/1/uploads/"), target.path
    if database is None:
        database = "restored_library" if bucket == "restored-library" else "xotero"
    assert blob_key == psql(
        f"select blob_key from file where item_key='{item}'", database
    )
    digest = machine.succeed(
        f"curl -fsS --max-time 10 {shlex.quote(url)} -o /tmp/restored-attachment "
        "&& sha256sum /tmp/restored-attachment"
    ).split()[0]
    assert digest == hashlib.sha256(content).hexdigest(), digest


def set_password(username):
    path = f"/tmp/{username}-password"
    machine.succeed(
        f"printf %s {shlex.quote(passwords[username])} > {path} "
        f"&& chown xotero {path} && chmod 400 {path}"
    )
    status, output = run_with_database_env(
        "XOTERO_DATABASE_URL",
        "user",
        "set-password",
        "--username",
        username,
        "--password-file",
        path,
    )
    assert status == 0, output
    machine.succeed(f"rm {path}")


def auth_post(path, body):
    raw = machine.succeed(
        f"curl -sS --max-time 10 -w '\\n%{{http_code}}' -H 'Content-Type: application/json' "
        f"-d {shlex.quote(json.dumps(body))} {base}{path}"
    )
    body, _, status = raw.rpartition("\n")
    return status, body


def log_in(username):
    status, body = auth_post(
        "/xotero/auth/login",
        {"username": username, "password": passwords[username], "remember": False},
    )
    assert status == "200", (status, body)
    session = json.loads(body)
    assert session["accessToken"].startswith("xoa"), session
    return session


def bearer(session):
    return f"-H 'Authorization: Bearer {session['accessToken']}'"


def assert_token_refused(session, path):
    head = machine.succeed(
        f"curl -sS --max-time 10 -o /dev/null -D - {api_headers} {bearer(session)} "
        f"{base}{path}"
    ).lower()
    assert head.startswith("http/1.1 401"), head
    assert 'www-authenticate: bearer error="invalid_token"' in head, head
    assert "location:" not in head, head


def verify_restored_session(backed_up):
    prefix = "/users/101"
    for item, content in (
        ("ATTACH22", attachment),
        ("RSTZIP22", archive_bytes),
        ("RSTRPL22", replacement),
    ):
        signed_attachment("restored-library", bearer(backed_up), prefix, item, content)
        if item == "RSTZIP22":
            digest = machine.succeed(
                "unzip -p /tmp/restored-attachment preserved.txt "
                "> /tmp/expanded-attachment && sha256sum /tmp/expanded-attachment"
            ).split()[0]
            assert digest == hashlib.sha256(archive_content).hexdigest(), digest
    status, body = auth_post(
        "/xotero/auth/refresh", {"refreshToken": backed_up["refreshToken"]}
    )
    assert status == "200", (status, body)
    renewed = json.loads(body)
    assert renewed["accessToken"] != backed_up["accessToken"], renewed
    signed_attachment("restored-library", bearer(renewed), prefix)
    fresh = log_in("alice")
    for item, content in (
        ("ATTACH22", attachment),
        ("RSTZIP22", archive_bytes),
        ("RSTRPL22", replacement),
    ):
        redirect = machine.succeed(
            f"curl -sS --max-time 10 -o /dev/null -w '%{{http_code}}|%{{redirect_url}}' "
            f"{api_headers} {bearer(fresh)} {base}{prefix}/items/{item}/file"
        )
        status, _, url = redirect.partition("|")
        target = urlsplit(url)
        assert status == "302", redirect
        assert target.netloc == "restore:9000", target.netloc
        assert target.path.startswith("/restored-library/"), target.path
        digest = machine.succeed(
            f"curl -fsS --max-time 10 {shlex.quote(url)} | sha256sum"
        ).split()[0]
        assert digest == hashlib.sha256(content).hexdigest(), item
    forged = {"accessToken": "xoa" + "0" * 64}
    assert_token_refused(forged, f"{prefix}/items/ATTACH22/file/view/url")
    status, body = auth_post(
        "/xotero/auth/logout", {"refreshToken": fresh["refreshToken"]}
    )
    assert status == "204", (status, body)
    assert_token_refused(fresh, f"{prefix}/items/ATTACH22/file/view/url")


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


keyless.start()
machine.wait_for_unit("postgresql.service")
machine.wait_for_unit("rustfs.service")
machine.succeed("aws s3 mb s3://zotero")
expected_state = f"[{migration_version}]|true"
runtime_env = (
    "XOTERO_LOGIN_KDF_KEY_FILE=/etc/xotero-test/kdf",
    "XOTERO_S3_REGION=us-east-1",
    "XOTERO_S3_ACCESS_KEY=rustfsadmin",
    "XOTERO_S3_SECRET_KEY=rustfsadmin",
)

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
    started = perf_counter()
    status, output = run_with_database_env("XOTERO_DATABASE_URL", "migrate")
    print(f"M03_MIGRATE_FRESH seconds={perf_counter() - started:.6f}")
    assert status == 0, f"first migrate must exit 0, got {status}: {output}"
    assert migration_state() == expected_state, migration_state()
    assert_port_closed()

    schema = schema_dump("xotero", "--exclude-table=public._sqlx_migrations")
    ledger = psql("select version, encode(checksum, 'hex') from _sqlx_migrations")
    seeds = psql(
        """select jsonb_build_object(
            'library', (select coalesce(jsonb_agg(to_jsonb(l) order by id), '[]') from library l),
            'storage_policy', (select jsonb_agg(to_jsonb(p)) from storage_policy p)
        )"""
    )
    for suffix, content in (
        ("sql", schema),
        ("ledger.txt", ledger),
        ("seeds.json", seeds),
    ):
        name = f"/tmp/xotero-baseline-{suffix}"
        machine.succeed(f"printf '%s\\n' {shlex.quote(content)} > {name}")
        machine.copy_from_machine(name)
    assert catalog_digest(schema) == catalog_checksum, catalog_digest(schema)
    assert ledger == f"{migration_version}|{migration_checksum}", ledger
    assert json.loads(seeds) == {
        "library": [],
        "storage_policy": [{"singleton": True, "max_issued_presign_ttl": 0}],
    }
    assert all(rows == "[]" for rows in identity_snapshot("xotero").values())

    before = database_manifest("xotero")
    status, output = run_with_database_env("XOTERO_DATABASE_URL", "migrate")
    assert status == 0, output
    assert database_manifest("xotero") == before
    status, output = run_with_database_env(
        "XOTERO_DATABASE_URL", "serve", env=runtime_env
    )
    assert status == 78 and "Run xotero init first" in output, (status, output)
    status, output = run_with_database_env(
        "XOTERO_DATABASE_URL", "maintenance", "gc", "--once", env=runtime_env
    )
    assert status == 0, output
    assert database_manifest("xotero") == before
    assert_port_closed()

    recreate_database("legacy_database_url")
    run_with_database_env("DATABASE_URL", "migrate", database="legacy_database_url")
    assert (
        psql("select to_regclass('_sqlx_migrations') is null", "legacy_database_url")
        == "t"
    ), "xotero must not use DATABASE_URL as a migration target"

    status, output = run_with_database_env("XOTERO_DATABASE_URL", "bogus")
    assert status == 2, f"unknown subcommand must exit 2, got {status}:\n{output}"
    assert "migrate" in output, f"usage must list migrate:\n{output}"
    assert "maintenance gc --once" in output, (
        f"usage must list maintenance gc --once:\n{output}"
    )


def assert_baseline_rejected(database, commands, diagnostic):
    before = database_manifest(database)
    schema_before = schema_dump(database)
    objects = "aws s3api list-objects-v2 --bucket zotero"
    bucket_before = json.loads(machine.succeed(objects))
    for args in commands:
        status, output = run_with_database_env(
            "XOTERO_DATABASE_URL", *args, database=database, env=runtime_env
        )
        assert status == 1 and diagnostic in output, (database, args, status, output)
        assert "xotero listening" not in output, (database, args, output)
        assert database_manifest(database) == before, (database, args)
        assert schema_dump(database) == schema_before, (database, args)
        assert json.loads(machine.succeed(objects)) == bucket_before, (database, args)
        assert_port_closed()


gc_args = ("maintenance", "gc", "--once")
all_commands = (("migrate",), init_args, ("serve",), gc_args)
with subtest("incompatible databases are rejected before writes or listening"):
    database = "baseline_rejection"
    recreate_database(database)
    assert_baseline_rejected(database, (gc_args,), "database schema is not installed")
    psql("create table library (id bigint primary key)", database)
    assert_baseline_rejected(database, all_commands, "unversioned application schema")
    psql("insert into library values (1)", database)
    assert_baseline_rejected(database, all_commands, "unversioned application schema")

    ledger_ddl = schema_dump("xotero", "--table=public._sqlx_migrations")
    machine.succeed(
        f"printf '%s' {shlex.quote(ledger_ddl)} | "
        f"sudo -u xotero psql -X -v ON_ERROR_STOP=1 -d {database}"
    )
    assert_baseline_rejected(database, all_commands, "unversioned application schema")
    psql(
        f"""insert into _sqlx_migrations (version, description, success, checksum, execution_time)
            values (1, 'init', true, decode('{legacy_initial_checksum}', 'hex'), 0);
            create table bootstrap_state (name text primary key);
            insert into bootstrap_state values ('instance-admin');""",
        database,
    )
    assert_baseline_rejected(database, all_commands, "invalid migration checksum")
    psql(
        """insert into _sqlx_migrations (version, description, success, checksum, execution_time)
           select version, 'historical fixture', true, decode('00','hex'), 0
           from generate_series(2, 26) version""",
        database,
    )
    assert_baseline_rejected(database, all_commands, "invalid migration checksum")

    witness_key = "libraries/1/uploads/22222222222222222222222222222222"
    machine.succeed(
        f"printf 'retirement witness' | aws s3 cp - s3://zotero/{witness_key}"
    )
    with subtest("relations outside public also prevent baseline installation"):
        psql(
            """create schema legacy;
               alter table public._sqlx_migrations set schema legacy;
               drop table public.library, public.bootstrap_state;""",
            database,
        )
        assert_baseline_rejected(
            database, all_commands, "unversioned application schema"
        )
        psql(
            """drop table legacy._sqlx_migrations;
               create table legacy.library (id bigserial primary key);
               insert into legacy.library default values;""",
            database,
        )
        assert_baseline_rejected(
            database, all_commands, "unversioned application schema"
        )
        psql(
            """drop table legacy.library;
               create table legacy.inventory (sku text primary key);
               insert into legacy.inventory values ('fixture');""",
            database,
        )
        assert_baseline_rejected(
            database, all_commands, "unversioned application schema"
        )

    recreate_database(database)
    status, output = run_with_database_env(
        "XOTERO_DATABASE_URL", "migrate", database=database
    )
    assert status == 0, output
    status, output = run_with_database_env(
        "XOTERO_DATABASE_URL", *init_args, database=database
    )
    assert status == 0, output
    psql(
        f"insert into blob_retirements (blob_key, not_before) values ('{witness_key}', now())",
        database,
    )
    unknown_version = migration_version + 1
    psql(f"update _sqlx_migrations set version = {unknown_version}", database)
    assert_baseline_rejected(database, all_commands, "unsupported migration history")
    psql(f"update _sqlx_migrations set version = {migration_version}", database)
    psql("update _sqlx_migrations set checksum = decode('00','hex')", database)
    assert_baseline_rejected(database, all_commands, "invalid migration checksum")
    psql(
        f"update _sqlx_migrations set checksum=decode('{migration_checksum}', 'hex'), success=false",
        database,
    )
    assert_baseline_rejected(database, all_commands, "incomplete migration")
    psql("update _sqlx_migrations set success=true", database)
    status, output = run_with_database_env(
        "XOTERO_DATABASE_URL", *gc_args, database=database, env=runtime_env
    )
    assert status == 0, output
    assert psql("select state from blob_retirements", database) == "deleted"
    machine.fail(f"aws s3api head-object --bucket zotero --key {witness_key}")


with subtest("baseline installation requires public as the current schema"):
    database = "nonpublic_baseline"
    recreate_database(database)
    psql("create schema legacy", database)
    psql(f"alter database {database} set search_path = legacy, public", database)
    assert psql("select current_schema()", database) == "legacy"
    assert_baseline_rejected(
        database, all_commands, "the database schema must resolve to public"
    )
    assert psql("select to_regclass('public._sqlx_migrations') is null", database) == "t"
    assert psql("select to_regclass('legacy._sqlx_migrations') is null", database) == "t"


with subtest("a misplaced trigram extension cannot leave a partial baseline"):
    database = "misplaced_trigram"
    recreate_database(database)
    machine.succeed(
        f"sudo -u postgres psql -X -v ON_ERROR_STOP=1 -d {database} "
        "-c 'create schema fixture; create extension pg_trgm with schema fixture'"
    )
    status, output = run_with_database_env(
        "XOTERO_DATABASE_URL", "migrate", database=database
    )
    assert status == 1 and "pg_trgm must be installed in the public schema" in output, (
        status,
        output,
    )
    assert psql("select to_regclass('public._sqlx_migrations') is null", database) == "t"
    assert psql("select to_regclass('public.library') is null", database) == "t"
    assert (
        psql("select extnamespace::regnamespace from pg_extension where extname='pg_trgm'", database)
        == "fixture"
    )


with subtest("transactional DDL failure leaves an empty ledger that init can retry"):
    database = "baseline_retry"
    recreate_database(database)
    fault = """create schema fixture;
        create function fixture.reject_baseline() returns event_trigger language plpgsql as $$
        begin
            if exists (select 1 from pg_event_trigger_ddl_commands()
                       where object_identity = 'public.library') then
                raise exception 'fixture baseline DDL failure';
            end if;
        end $$;
        create event trigger reject_baseline on ddl_command_end
            when tag in ('CREATE TABLE') execute function fixture.reject_baseline();"""
    machine.succeed(
        f"sudo -u postgres psql -X -v ON_ERROR_STOP=1 -d {database} -c {shlex.quote(fault)}"
    )
    status, output = run_with_database_env(
        "XOTERO_DATABASE_URL", "migrate", database=database
    )
    assert status == 1 and "fixture baseline DDL failure" in output, (status, output)
    assert migration_state(database) == "[]|"
    assert (
        psql(
            "select string_agg(relname, ',' order by relname) from pg_class "
            "where relnamespace='public'::regnamespace and relkind in ('r','S')",
            database,
        )
        == "_sqlx_migrations"
    )
    assert_baseline_rejected(database, (gc_args,), "database schema is not installed")
    before = database_manifest(database)
    status, output = run_with_database_env(
        "XOTERO_DATABASE_URL", "serve", database=database
    )
    assert status == 78 and "Run xotero init first" in output, (status, output)
    assert database_manifest(database) == before
    assert_port_closed()
    machine.succeed(
        f"sudo -u postgres psql -X -v ON_ERROR_STOP=1 -d {database} "
        "-c 'drop event trigger reject_baseline; drop schema fixture cascade'"
    )
    status, output = run_with_database_env(
        "XOTERO_DATABASE_URL", *init_args, database=database
    )
    assert status == 0, output
    assert migration_state(database) == expected_state
    assert psql("select count(*) from instance_admins", database) == "1"
    assert_port_closed()


with subtest("first administrator is registered separately before serving"):
    recreate_database("xotero")
    machine.succeed("systemctl start --no-block xotero.service")
    machine.wait_until_succeeds(
        "test $(systemctl show -p ExecMainStatus --value xotero.service) = 78"
    )
    assert (
        machine.succeed("systemctl show -p NRestarts --value xotero.service").strip()
        == "0"
    )
    assert psql("select to_regclass('_sqlx_migrations') is null") == "t"
    assert_port_closed()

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
        "XOTERO_DATABASE_URL", *init_args, database="failed_install"
    )
    assert status == 1 and "write administrator registration" in output, (
        status,
        output,
    )
    assert "fixture-private-identity" not in output
    assert identity_snapshot("failed_install") == before_failure
    psql("drop trigger reject_init_audit on audit_events", "failed_install")
    status, output = run_with_database_env(
        "XOTERO_DATABASE_URL", *init_args, database="failed_install"
    )
    assert status == 0, output
    assert psql("select count(*) from instance_admins", "failed_install") == "1"

    recreate_database("first_install")
    status, output = run_with_database_env(
        "XOTERO_DATABASE_URL", *init_args, database="first_install"
    )
    assert status == 0, output
    assert "First administrator registered as user 1." in output, output
    assert migration_state("first_install") == expected_state
    assert (
        psql(
            "select library_id from personal_libraries where user_id=1", "first_install"
        )
        == "1"
    )
    assert (
        psql("select count(*) from instance_admins where user_id=1", "first_install")
        == "1"
    )
    before = identity_snapshot("first_install")
    status, output = run_with_database_env(
        "XOTERO_DATABASE_URL", *init_args, database="first_install"
    )
    assert status == 78 and "already registered" in output, (status, output)
    assert identity_snapshot("first_install") == before
    assert_port_closed()

    status, output = run_with_database_env("XOTERO_DATABASE_URL", "migrate")
    assert status == 0, output
    psql("alter table users alter column id restart with 101")
    status, output = run_with_database_env("XOTERO_DATABASE_URL", *init_args)
    assert status == 0, output
    machine.succeed("systemctl reset-failed xotero.service")
    start_xotero()
    start = machine.succeed("systemctl show -p ExecStart --value xotero.service")
    assert " serve ;" in start, start
    assert not machine.succeed(
        "systemctl show -p ExecStartPre --value xotero.service"
    ).strip()
    assert http_code("/keys/current", recovery) == "200"


with subtest("the scheduled collector deletes a due retired blob beside the server"):
    timer = machine.succeed(
        "systemctl show -p ActiveState -p TimersCalendar xotero-gc.timer"
    )
    assert "ActiveState=active" in timer, timer
    assert "OnCalendar=*-*-* *:00:00" in timer, timer
    retired_key = "libraries/1/uploads/33333333333333333333333333333333"
    machine.succeed(
        f"printf 'scheduled witness' | aws s3 cp - s3://zotero/{retired_key}"
    )
    psql(
        f"insert into blob_retirements (blob_key, not_before) values ('{retired_key}', now())"
    )
    machine.succeed("systemctl start xotero-gc.service")
    assert (
        psql(f"select state from blob_retirements where blob_key='{retired_key}'")
        == "deleted"
    )
    machine.fail(f"aws s3api head-object --bucket zotero --key {retired_key}")
    machine.succeed("systemctl is-active xotero.service")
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
            "systemd-run",
            "--wait",
            "--pipe",
            "--collect",
            "--uid=xotero",
            "--expand-environment=no",
            "--setenv=XOTERO_DATABASE_URL=postgres://xotero@127.0.0.1/external_install",
        ]
        machine.fail(shlex.join([*run_init, xotero_binary, *init_args]))
        assert (
            psql("select to_regclass('_sqlx_migrations') is null", "external_install")
            == "t"
        )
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
                    *init_args,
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
    manifest = database_manifest("xotero")
    status, output = run_with_database_env(
        "XOTERO_DATABASE_URL",
        *gc_args,
        env=(*runtime_env, "PGOPTIONS=-c default_transaction_read_only=on"),
    )
    assert status == 0, output
    assert database_manifest("xotero") == manifest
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
    assert psql(pending) == uploads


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


deadline_override = "/run/systemd/system/xotero.service.d/database-deadlines.conf"


def serve_with_database_deadlines(statement=None, lock=None):
    settings = [
        f"Environment=XOTERO_DB_{name}_TIMEOUT_SECONDS={seconds}"
        for name, seconds in (("STATEMENT", statement), ("LOCK", lock))
        if seconds is not None
    ]
    if settings:
        machine.succeed(
            "mkdir -p /run/systemd/system/xotero.service.d && "
            f"printf '%s\\n' '[Service]' {shlex.join(settings)} > {deadline_override}"
        )
    else:
        machine.succeed(f"rm -f {deadline_override}")
    machine.succeed("systemctl daemon-reload")
    machine.succeed("systemctl reset-failed xotero.service")
    machine.succeed("systemctl restart xotero.service")
    machine.wait_for_unit("xotero.service")
    machine.wait_for_open_port(8189)


for outcome in ("completed", "expired"):
    with subtest(f"SIGTERM leaves the waiting HTTP request {outcome}"):
        if outcome == "expired":
            serve_with_database_deadlines(statement=60, lock=60)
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
        if outcome == "expired":
            serve_with_database_deadlines()
        else:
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
    serve_with_database_deadlines(statement=60, lock=60)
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
            status, elapsed, size, retry_after = machine.succeed(
                shlex.join(
                    [
                        *curl,
                        "--max-time",
                        "45",
                        "--output",
                        "/dev/null",
                        "--write-out",
                        "%{http_code} %{time_total} %{size_download} %header{retry-after}",
                        url,
                    ]
                )
            ).split(" ")
            outcome = (status, elapsed, size, retry_after)
            assert status == "503" and int(size) == 0, outcome
            assert retry_after.isdigit() and int(retry_after) > 0, outcome
            machine.succeed("journalctl --sync")
            journal = unit_journal(cursor)
            assert any(
                "database connection unavailable" in line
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
                "queued_retry_after_seconds": int(retry_after),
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
    serve_with_database_deadlines()


with subtest("a request behind a held lock answers 503 at the database deadline"):
    for statement, lock, deadline, cause in (
        (None, None, 10, "canceling statement due to lock timeout"),
        (3, 60, 3, "canceling statement due to statement timeout"),
    ):
        serve_with_database_deadlines(statement, lock)
        environment = machine.succeed("systemctl show -p Environment xotero.service")
        for name, seconds in (("STATEMENT", statement), ("LOCK", lock)):
            setting = f"XOTERO_DB_{name}_TIMEOUT_SECONDS="
            if seconds is None:
                assert setting not in environment, environment
            else:
                assert f"{setting}{seconds} " in f"{environment.strip()} ", environment
        release = f"/tmp/release-deadline-{deadline}"
        lock_file = f"/tmp/ops-deadline-lock-{deadline}.sql"
        barrier = (
            "begin;\nlock table users in access exclusive mode;\n"
            rf"\! while test ! -f {release}; do sleep 0.1; done"
            "\ncommit;\n"
        )
        machine.succeed(f"printf %s {shlex.quote(barrier)} > {lock_file}")
        machine.succeed(
            f"systemd-run --unit=ops-deadline-lock-{deadline} --collect -p RuntimeMaxSec=40s "
            "--setenv=PATH=/run/current-system/sw/bin --uid=xotero "
            f"psql -v ON_ERROR_STOP=1 -d xotero -f {lock_file}"
        )
        wait_for_user_lock("AccessExclusiveLock", "true")
        cursor = journal_cursor()
        try:
            status, elapsed, size, retry_after = machine.succeed(
                f"curl -sS --max-time 25 -o /dev/null {api_headers} "
                f"-H 'Zotero-API-Key: {recovery}' -w "
                "'%{http_code} %{time_total} %{size_download} %header{retry-after}' "
                f"{base}/keys/current"
            ).split(" ")
        finally:
            machine.succeed(f"touch {release}")
        outcome = (deadline, status, elapsed, size, retry_after)
        assert status == "503" and int(size) == 0, outcome
        assert retry_after.isdigit() and int(retry_after) > 0, outcome
        assert deadline <= float(elapsed) < deadline + 5, outcome
        machine.succeed("journalctl --sync")
        journal = unit_journal(cursor)
        assert any(
            "database deadline exceeded" in line and cause in line
            for line in journal.splitlines()
        ), journal
        assert http_code("/keys/current", recovery) == "200"
    serve_with_database_deadlines()


with subtest("liveness stays up while readiness tracks dependencies"):

    def probe_status(path):
        return machine.succeed(
            f"curl -sS --max-time 4 -o /dev/null -w '%{{http_code}}' {base}{path}"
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


def post_upload(authorization, content):
    body = (
        authorization["prefix"].encode() + content + authorization["suffix"].encode()
    )
    encoded = base64.b64encode(body).decode()
    content_type = f"Content-Type: {authorization['contentType']}"
    return machine.succeed(
        f"printf %s {shlex.quote(encoded)} | base64 -d | "
        f"curl -s -o /dev/null -w '%{{http_code}}' -H {shlex.quote(content_type)} "
        f"--data-binary @- {shlex.quote(authorization['url'])}"
    ).strip()


def register_attachment(
    item, filename, content, blob, *, compressed=False, replaces=None
):
    path = f"{base}/users/101/items/{item}/file"
    precondition = (
        "If-None-Match: *"
        if replaces is None
        else f"If-Match: {hashlib.md5(replaces).hexdigest()}"
    )
    headers = f"{api_headers} -H 'Zotero-API-Key: {fixture_key}' -H {shlex.quote(precondition)}"
    parameters = {
        "md5": hashlib.md5(content).hexdigest(),
        "filename": filename,
        "filesize": len(blob),
        "mtime": 1700000000000,
    }
    if compressed:
        parameters.update(
            zipMD5=hashlib.md5(blob).hexdigest(), zipFilename=f"{item}.zip"
        )
    authorization = json.loads(
        machine.succeed(
            f"curl -fsS {headers} -d {shlex.quote(urlencode(parameters))} {path}"
        )
    )
    assert post_upload(authorization, blob) == "201", authorization
    token = authorization["uploadKey"]
    machine.succeed(f"curl -fsS {headers} -d {shlex.quote(f'upload={token}')} {path}")


restore_outsider = "RestoreOutsider23456789"
with subtest("the current schema stores sortable items and registered attachments"):
    outsider_hash = hashlib.sha256(restore_outsider.encode()).hexdigest()
    psql(
        f"""insert into users (id, username, display_name)
            values (4242, 'restore-outsider', 'Restore outsider');
            insert into library (id, kind) values (4242, 'personal');
            insert into personal_libraries (user_id, library_id) values (4242, 4242);
            insert into external_identities (issuer, subject, user_id)
            values ('https://id.example.test', 'restore-outsider-subject', 4242);
            with inserted as (
                insert into api_keys (token_hash, user_id, name)
                values (decode('{outsider_hash}', 'hex'), 4242, 'restore outsider') returning id)
            insert into api_key_user_permissions (api_key_id, library, notes, write, files)
            select id, true, true, false, true from inserted"""
    )
    for token, write in ((fixture_key, True), (restore_read_key, False)):
        token_hash = hashlib.sha256(token.encode()).hexdigest()
        psql(
            f"""with inserted as (
                  insert into api_keys (token_hash, user_id, name)
                  values (decode('{token_hash}', 'hex'), 101, 'restore fixture') returning id)
                insert into api_key_user_permissions (api_key_id, library, notes, write, files)
                select id, true, true, {write}, true from inserted"""
        )
    psql("update library set version = 12 where id = 1")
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
    register_attachment("ATTACH22", "preserved.pdf", attachment, attachment)
    items = get_json("/users/101/items?itemKey=QPSITEM2", fixture_key)
    assert [i["data"]["title"] for i in items] == ["Preserved book"], items
    settings = get_json("/users/101/settings", recovery)
    assert settings["tagColors"]["value"] == [{"name": "kept", "color": "#ff0000"}], (
        settings
    )
    signed_attachment("zotero", f"-H 'Zotero-API-Key: {fixture_key}'")
    assert (
        get_json("/users/101/items/ATTACH22/fulltext", fixture_key)["content"]
        == "preserved fulltext"
    )

with subtest("a signed attachment URL survives a temporary storage stall"):
    blob_query = "select blob_key from file where item_key = 'ATTACH22'"
    blob_before = psql(blob_query)
    expect_probes("204")
    machine.succeed("systemctl freeze rustfs.service")
    try:
        expect_probes("503")
        url = machine.succeed(
            f"curl -fsS --max-time 5 {api_headers} -H 'Zotero-API-Key: {fixture_key}' "
            f"{base}/users/101/items/ATTACH22/file/view/url"
        ).strip()
        target = urlsplit(url)
        assert target.netloc == "127.0.0.1:9000", target.netloc
        assert target.path == f"/zotero/{blob_before}", target.path
        status, _ = machine.execute(
            f"curl -fsS --max-time 2 -o /dev/null {shlex.quote(url)}"
        )
        assert status == 28, status
    finally:
        machine.succeed("systemctl thaw rustfs.service")
    expect_probes("204")
    digest = machine.succeed(
        f"curl -fsS --max-time 10 {shlex.quote(url)} -o /tmp/resumed-attachment "
        "&& sha256sum /tmp/resumed-attachment"
    ).split()[0]
    assert digest == hashlib.sha256(attachment).hexdigest(), digest
    assert psql(blob_query) == blob_before


with subtest("creator sorting pages current items"):
    keys = ["QPSITEM2", "BKSECND2", "ATTACH22"]
    for direction, order in (("asc", keys), ("desc", keys[::-1])):
        for start in (0, 2):
            page = get_json(
                f"/users/101/items?sort=creator&direction={direction}&limit=2&start={start}",
                fixture_key,
            )
            assert [item["key"] for item in page] == order[start : start + 2], page


with subtest("restored database and bucket serve registered attachment bytes"):
    restore.start()
    manifest_paths = (
        "/users/101/items?sort=creator&direction=asc",
        "/users/101/settings",
        "/users/101/items/ATTACH22/fulltext",
    )
    psql(
        """insert into object (library_id, kind, key, version, data)
           values (1, 'item', 'RSTZIP22', 12, '{"key":"RSTZIP22","version":12,
           "itemType":"attachment","linkMode":"imported_file","filename":"preserved.txt"}'),
                  (1, 'item', 'RSTRPL22', 12, '{"key":"RSTRPL22","version":12,
           "itemType":"attachment","linkMode":"imported_file","filename":"replacement.pdf"}'),
                  (1, 'item', 'RSTRPDF2', 12, '{"key":"RSTRPDF2","version":12,
           "itemType":"attachment","linkMode":"imported_file","title":"Restore viewer PDF",
           "contentType":"application/pdf","filename":"viewer.pdf"}');"""
    )
    register_attachment("RSTRPDF2", "viewer.pdf", attachment, attachment)
    register_attachment(
        "RSTZIP22", "preserved.txt", archive_content, archive_bytes, compressed=True
    )
    register_attachment(
        "RSTRPL22", "replacement.pdf", before_replacement, before_replacement
    )
    register_attachment(
        "RSTRPL22", "replacement.pdf", replacement, replacement, replaces=before_replacement
    )
    signed_attachment(
        "zotero",
        f"-H 'Zotero-API-Key: {fixture_key}'",
        item="RSTRPL22",
        content=replacement,
    )
    for username in passwords:
        set_password(username)
    backed_up = log_in("alice")
    manifest = {path: get_json(path, fixture_key) for path in manifest_paths}
    machine.succeed("systemctl stop xotero.service")
    restore.wait_for_unit("rustfs.service")
    machine.wait_until_succeeds("curl -s --max-time 2 -o /dev/null http://restore:9000")
    restore_started = perf_counter()
    recreate_database("restored_library")
    machine.succeed("sudo -u xotero pg_dump -Fc xotero > /tmp/library.dump")
    machine.succeed(
        "sudo -u xotero pg_restore --exit-on-error -d restored_library /tmp/library.dump"
    )
    machine.succeed("aws s3 sync s3://zotero /tmp/library-blobs")
    machine.fail("aws --endpoint-url http://restore:9000 s3 ls")
    restore_aws = "env AWS_CONFIG_FILE=/etc/xotero-test/restore-aws-config aws"
    machine.succeed(f"{restore_aws} s3 mb s3://restored-library")
    web_origin = "https://localhost:8190"
    api_origin = "https://localhost:8191"
    reader_cors = {
        "CORSRules": [
            {
                "AllowedOrigins": [web_origin],
                "AllowedMethods": ["GET"],
                "AllowedHeaders": ["Range"],
                "ExposeHeaders": ["Content-Range"],
            }
        ]
    }
    machine.succeed(
        f"{restore_aws} s3api put-bucket-cors --bucket restored-library "
        f"--cors-configuration {shlex.quote(json.dumps(reader_cors))}"
    )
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
    ready_seconds = perf_counter() - restore_started
    assert migration_state("restored_library") == expected_state
    assert {path: get_json(path, fixture_key) for path in manifest_paths} == manifest
    verify_restored_session(backed_up)
    verified_seconds = perf_counter() - restore_started
    for key, filename in (("RSTZIP22", "preserved.txt"), ("RSTRPL22", "replacement.pdf")):
        data = get_json(f"/users/101/items/{key}", fixture_key)["data"]
        assert (data["key"], data["filename"]) == (key, filename)
    browser_files = [
        (item, hashlib.sha256(content).hexdigest())
        for item, content in (
            ("ATTACH22", attachment),
            ("RSTZIP22", archive_bytes),
            ("RSTRPL22", replacement),
        )
    ]
    assert get_json("/users/4242/items", restore_outsider) == []
    for item in ("ATTACH22", "RSTZIP22"):
        path = f"{base}/users/101/items/{item}/file/view/url"
        denied = machine.succeed(
            "curl -sS --max-time 10 -o /dev/null -w '%{http_code}|%{redirect_url}' "
            f"{api_headers} -H 'Zotero-API-Key: {restore_outsider}' {path}"
        )
        assert denied == "403|", (item, denied)
    assert {
        path: get_json(path, restore_read_key) for path in manifest_paths
    } == manifest
    for token, expected in ((restore_read_key, "403"), (fixture_key, "200")):
        status = machine.succeed(
            f"curl -s -o /dev/null -w '%{{http_code}}' {api_headers} "
            f"-H 'Zotero-API-Key: {token}' -X POST -d '[]' {base}/users/101/items"
        ).strip()
        assert status == expected, status

    before = identity_snapshot("restored_library")
    machine.succeed("systemctl restart xotero.service")
    machine.wait_for_open_port(8189)
    assert identity_snapshot("restored_library") == before
    assert {path: get_json(path, fixture_key) for path in manifest_paths} == manifest
    signed_attachment("restored-library", f"-H 'Zotero-API-Key: {fixture_key}'")
    backup_object_sizes = [
        int(size)
        for size in machine.succeed(
            "find /tmp/library-blobs -type f -printf '%s\\n'"
        ).split()
    ]
    dataset = {
        "dump_bytes": int(machine.succeed("stat -c %s /tmp/library.dump")),
        "object_count": len(backup_object_sizes),
        "bucket_bytes": sum(backup_object_sizes),
    }
    print(
        "O06_RESTORE "
        + json.dumps(
            {
                "ready_seconds": round(ready_seconds, 6),
                "verified_seconds": round(verified_seconds, 6),
                "attachment_bytes": len(attachment),
                "compressed_bytes": len(archive_bytes),
                "replacement_bytes": len(replacement),
                "dataset": dataset,
            },
            sort_keys=True,
        ),
        flush=True,
    )
    machine.succeed("systemctl stop xotero.service")
    web_environment = shlex.quote(f"Environment=XOTERO_PUBLIC_URL={api_origin}\n")
    machine.succeed(f"printf %s {web_environment} >> {drop_in}")
    machine.succeed("systemctl daemon-reload")
    start_xotero()
    machine.succeed(
        "install -d -m 750 -g nginx /run/operations-tls",
        "openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 1 -subj /CN=localhost "
        "-addext subjectAltName=DNS:localhost "
        "-keyout /run/operations-tls/key.pem -out /run/operations-tls/cert.pem",
        "chgrp nginx /run/operations-tls/key.pem",
        "chmod 640 /run/operations-tls/key.pem",
    )
    machine.succeed("systemctl start nginx.service")
    machine.wait_for_open_port(8190)
    machine.wait_for_open_port(8191)
    browser_started = perf_counter()
    machine.succeed(
        shlex.join(
            [
                "python3",
                "/etc/xotero-test/restored_library.py",
                web_origin,
                api_origin,
                json.dumps(browser_files),
                json.dumps(passwords),
            ]
        )
    )
    browser_finished = perf_counter()
    journey_seconds = browser_finished - browser_started
    object_sizes = json.loads(
        machine.succeed(
            f"{restore_aws} s3api list-objects-v2 --bucket restored-library "
            "--query 'Contents[].Size' --output json"
        )
    )
    machine.succeed(
        f"{restore_aws} s3 sync s3://restored-library /tmp/restored-library-objects"
    )
    machine.succeed("diff -r -- /tmp/library-blobs /tmp/restored-library-objects")
    print(
        "O06_RESTORE_BROWSER "
        + json.dumps(
            {
                "browser_verified_seconds": round(
                    browser_finished - restore_started, 6
                ),
                "browser_journey_seconds": round(journey_seconds, 6),
                "object_sizes_bytes": sorted(object_sizes),
                "verified_object_copy": True,
            },
            sort_keys=True,
        ),
        flush=True,
    )
    ready_limit = 15
    assert ready_seconds <= ready_limit, (
        f"restore ready in {ready_seconds:.2f} s exceeds {ready_limit} s for {dataset}"
    )
    journey_limit = 25
    assert journey_seconds <= journey_limit, (
        f"restored browser journey in {journey_seconds:.2f} s exceeds "
        f"{journey_limit} s for {dataset}"
    )
    machine.succeed("systemctl stop nginx.service xotero.service")
    machine.succeed(f"rm {drop_in}")
    machine.succeed("systemctl daemon-reload")


with subtest("a newer backup leaves the original database and blobs intact"):
    original_digest = machine.succeed("sha256sum /tmp/library.dump")
    psql(
        """with bumped as (update library set version = version + 1 where id = 1
                            returning id, version)
           insert into setting (library_id, key, version, value)
           select id, 'restoreGeneration', version, '2'::jsonb from bumped""",
        "restored_library",
    )
    machine.succeed("sudo -u xotero pg_dump -Fc restored_library > /tmp/library-next.dump")
    recreate_database("newer_restore")
    machine.succeed(
        "sudo -u xotero pg_restore --exit-on-error -d newer_restore /tmp/library-next.dump"
    )
    witness = "select value from setting where library_id = 1 and key = 'restoreGeneration'"
    assert psql(witness, "newer_restore") == "2"
    assert psql(witness, "xotero") == ""
    assert machine.succeed("sha256sum /tmp/library.dump") == original_digest

    def backed_up_digest(directory, blob_key):
        path = shlex.quote(f"{directory}/{blob_key}")
        return machine.succeed(f"sha256sum {path}").split()[0]

    preserved = {}
    later_files = {}
    for item, content in (
        ("ATTACH22", attachment),
        ("RSTRPDF2", attachment),
        ("RSTZIP22", archive_bytes),
        ("RSTRPL22", replacement),
    ):
        blob_key = psql(
            f"select blob_key from file where item_key = '{item}'", "newer_restore"
        )
        digest = hashlib.sha256(content).hexdigest()
        assert backed_up_digest("/tmp/library-blobs", blob_key) == digest
        preserved[blob_key] = digest
        later_files[item] = content
    machine.succeed(
        f"{restore_aws} s3 sync s3://restored-library /tmp/library-next-blobs"
    )
    for blob_key, digest in preserved.items():
        assert backed_up_digest("/tmp/library-next-blobs", blob_key) == digest
        assert backed_up_digest("/tmp/library-blobs", blob_key) == digest

with subtest("the later backup boots with a separate bucket"):
    later_bucket = "restored-library-next"
    machine.succeed(f"{restore_aws} s3 mb s3://{later_bucket}")
    machine.succeed(f"{restore_aws} s3 sync /tmp/library-next-blobs s3://{later_bucket}")
    later_environment = restored_environment.replace(
        "localhost/restored_library", "localhost/newer_restore"
    ).replace("XOTERO_S3_BUCKET=restored-library", f"XOTERO_S3_BUCKET={later_bucket}")
    machine.succeed(f"printf %s {shlex.quote(later_environment)} > {drop_in}")
    machine.succeed("systemctl daemon-reload")
    try:
        start_xotero()
        settings = get_json("/users/101/settings", fixture_key)
        assert settings["restoreGeneration"]["value"] == 2
        for item, content in later_files.items():
            signed_attachment(
                later_bucket,
                f"-H 'Zotero-API-Key: {fixture_key}'",
                item=item,
                content=content,
                database="newer_restore",
            )
    finally:
        machine.succeed("systemctl stop xotero.service")
        machine.succeed(f"rm {drop_in}")
        machine.succeed("systemctl daemon-reload")
    assert machine.succeed("sha256sum /tmp/library.dump") == original_digest

with subtest("the earlier backup still boots after the later generation"):
    recreate_database("earlier_restore")
    machine.succeed(
        "sudo -u xotero pg_restore --exit-on-error -d earlier_restore /tmp/library.dump"
    )
    earlier_environment = restored_environment.replace(
        "localhost/restored_library", "localhost/earlier_restore"
    )
    machine.succeed(f"printf %s {shlex.quote(earlier_environment)} > {drop_in}")
    machine.succeed("systemctl daemon-reload")
    try:
        start_xotero()
        assert {path: get_json(path, fixture_key) for path in manifest_paths} == manifest
        for item, content in later_files.items():
            signed_attachment(
                "restored-library",
                f"-H 'Zotero-API-Key: {fixture_key}'",
                item=item,
                content=content,
                database="earlier_restore",
            )
    finally:
        machine.succeed("systemctl stop xotero.service")
        machine.succeed(f"rm {drop_in}")
        machine.succeed("systemctl daemon-reload")


oidc = (
    "-H 'X-Xotero-OIDC-Issuer: https://id.example.test' "
    "-H 'X-Xotero-OIDC-Subject: alice-subject'"
)
readonly_recovery = "recoveryreadonly"


def restart_xotero():
    machine.succeed("systemctl reset-failed xotero.service")
    machine.succeed("systemctl restart xotero.service")
    machine.wait_for_unit("xotero.service")
    machine.wait_for_open_port(8189)


def create_login_session():
    return json.loads(
        machine.succeed(f"curl -fsS -X POST {base}/keys/sessions -d '{{}}'")
    )


def poll_login_session(token):
    return json.loads(machine.succeed(f"curl -fsS {base}/keys/sessions/{token}"))


def approve_login_session(token, *fields):
    form = " ".join(
        f"--data-urlencode {shlex.quote(field)}"
        for field in (f"session={token}", *fields)
    )
    return machine.succeed(
        f"curl -s -o /dev/null -w '%{{http_code}}' -X POST {base}/login {oidc} {form}"
    ).strip()


def issue_login_key():
    token = create_login_session()["sessionToken"]
    assert approve_login_session(token) == "200"
    result = poll_login_session(token)
    assert result["status"] == "completed" and result["userID"] == 101, result
    return token, result["apiKey"]


def post_items(token, items):
    version = psql("select version from library where id = 1")
    result = json.loads(
        machine.succeed(
            f"curl -fsS {api_headers} -H 'Zotero-API-Key: {token}' "
            f"-H 'Content-Type: application/json' "
            f"-H 'If-Unmodified-Since-Version: {version}' "
            f"--data {shlex.quote(json.dumps(items))} {base}/users/101/items"
        )
    )
    assert set(result["successful"]) == {str(i) for i in range(len(items))}, result


def create_attachment(token, item, filename):
    post_items(
        token,
        [
            {
                "key": item,
                "itemType": "attachment",
                "linkMode": "imported_file",
                "filename": filename,
            }
        ],
    )


def authorize_upload(token, item, filename, content):
    parameters = {
        "md5": hashlib.md5(content).hexdigest(),
        "filename": filename,
        "filesize": len(content),
        "mtime": 1700000000000,
    }
    return json.loads(
        machine.succeed(
            f"curl -fsS {api_headers} -H 'Zotero-API-Key: {token}' "
            f"-H 'If-None-Match: *' -d {shlex.quote(urlencode(parameters))} "
            f"{base}/users/101/items/{item}/file"
        )
    )


def register_status(token, item, upload):
    return machine.succeed(
        f"curl -s -o /dev/null -w '%{{http_code}}' {api_headers} "
        f"-H 'Zotero-API-Key: {token}' -d 'upload={upload}' "
        f"{base}/users/101/items/{item}/file"
    ).strip()


def body_admission_snapshot():
    return psql(
        """select json_build_array(
               (select json_agg(l order by id) from library l),
               (select json_agg(f order by library_id, item_key) from file f),
               (select count(*) from object),
               (select json_agg(p order by token_hash) from pending_uploads p)
           )"""
    )


with subtest("module-configured keys carry their configured permissions"):
    start_xotero()
    for token, write, status in (
        (recovery, True, "200"),
        (readonly_recovery, False, "403"),
    ):
        access = get_json("/keys/current", token)["access"]
        assert access["groups"] == {"all": {"library": True, "write": write}}, access
        assert access["user"].get("write", False) == write, access
        assert (
            machine.succeed(
                f"curl -s -o /dev/null -w '%{{http_code}}' {api_headers} "
                f"-H 'Zotero-API-Key: {token}' -X POST -d '[]' {base}/users/101/items"
            ).strip()
            == status
        )


with subtest("unit journal keeps routing evidence without secrets or content"):
    form_marker = "XOTERO_JOURNAL_FORM_SECRET_9A6C1D"
    upload_marker = "XOTERO_JOURNAL_UPLOAD_SECRET_7F3C9A"
    json_marker = "XOTERO_JOURNAL_JSON_SECRET_4D8E2B"
    cursor = journal_cursor()

    session = create_login_session()
    session_token = session["sessionToken"]
    machine.succeed(f"curl -fsS -o /dev/null {shlex.quote(session['loginURL'])}")
    assert approve_login_session(session_token, f"marker={form_marker}") == "200"
    completed = poll_login_session(session_token)
    assert completed["status"] == "completed", completed
    login_key = completed["apiKey"]

    create_attachment(login_key, "JRNLSEC2", "journal.bin")
    authorization = authorize_upload(
        login_key, "JRNLSEC2", "journal.bin", upload_marker.encode()
    )
    upload_token = authorization["uploadKey"]
    assert post_upload(authorization, upload_marker.encode()) == "201"
    post_items(
        login_key, [{"key": "LGSEC223", "itemType": "book", "title": json_marker}]
    )

    machine.succeed("journalctl --sync")
    journal = machine.succeed("journalctl -u xotero.service -o cat --no-pager")
    leaked = [
        label
        for label, secret in (
            ("session token", session_token),
            ("upload token", upload_token),
            ("login form", form_marker),
            ("attachment body", upload_marker),
            ("JSON body", json_marker),
            ("recovery key", recovery),
            ("read-only key", readonly_recovery),
            ("login API key", login_key),
        )
        if secret in journal
    ]
    assert not leaked, leaked
    assert not [field for field in ("want_md5", "got_md5") if field in journal]
    routed = re.sub(r"\x1b\[[0-9;]*m", "", unit_journal(cursor)).splitlines()
    for method, path in (
        ("POST", "/users/101/items/JRNLSEC2/file"),
        ("GET", "/keys/sessions/{token}"),
    ):
        assert any(
            "request" in line and f"method={method}" in line and f"path={path}" in line
            for line in routed
        ), (method, path, routed)


with subtest("drop-in key changes reach the deployed unit on restart"):
    psql(
        """insert into users (id, username, display_name) values (202, 'bob', 'Bob');
           with created as (insert into library (kind) values ('personal') returning id)
           insert into personal_libraries (user_id, library_id) select 202, id from created"""
    )
    session_token, login_key = issue_login_key()
    create_attachment(recovery, "RCVR2222", "recovery.txt")
    authorization = authorize_upload(recovery, "RCVR2222", "recovery.txt", b"hello")
    pending = authorization["uploadKey"]
    assert post_upload(authorization, b"hello") == "201"
    override = "/run/systemd/system/xotero.service.d/test-recovery.conf"
    machine.succeed("mkdir -p /run/systemd/system/xotero.service.d")
    try:
        for mode, setting, owner, write in (
            ("removed", "UnsetEnvironment=XOTERO_KEYS", None, None),
            ("restricted", "Environment=XOTERO_KEYS=ro:%d/key-recovery", 101, False),
            ("reassigned", "Environment=XOTERO_RECOVERY_USER_ID=202", 202, True),
        ):
            machine.succeed(
                f"printf '%s\\n' '[Service]' {shlex.quote(setting)} > {override} && "
                "systemctl daemon-reload"
            )
            restart_xotero()
            before = body_admission_snapshot()
            assert register_status(recovery, "RCVR2222", pending) == "403", mode
            assert body_admission_snapshot() == before, mode
            if owner is None:
                assert http_code("/keys/current", recovery) == "403", mode
            else:
                key = get_json("/keys/current", recovery)
                assert key["userID"] == owner, (mode, key)
                assert key["access"]["user"].get("write", False) == write, (mode, key)
            assert http_code("/keys/current", login_key) == "200", mode
            assert poll_login_session(session_token)["apiKey"] == login_key, mode
            assert http_code("/keys/current", "xotero-dev-key") == "403", mode
    finally:
        machine.succeed(f"rm -f {override} && systemctl daemon-reload")
        restart_xotero()
    assert register_status(recovery, "RCVR2222", pending) == "204"
    assert (
        machine.succeed(
            f"curl -fsSL {api_headers} -H 'Zotero-API-Key: {recovery}' "
            f"{base}/users/101/items/RCVR2222/file"
        )
        == "hello"
    )


with subtest("login collisions read the KDF key systemd delivers"):
    kdf_credential = "/run/credentials/xotero.service/login-kdf-key"
    machine.succeed(f"cmp {kdf_credential} /etc/xotero-test/kdf")
    collision_session = create_login_session()["sessionToken"]
    collision_script = f"""
import hashlib
import hmac
import pathlib
alphabet = b"23456789ABCDEFGHIJKLMNPQRSTUVWXYZ"
kdf = pathlib.Path({kdf_credential!r}).read_bytes().rstrip(b"\\r\\n")
key = bytearray()
counter = 0
while len(key) < 24:
    digest = hmac.digest(kdf, b"xotero login api key\\0" + {collision_session!r}.encode()
                         + counter.to_bytes(4, "big"), hashlib.sha256)
    key.extend(alphabet[byte % len(alphabet)] for byte in digest if byte < 231)
    counter += 1
pathlib.Path("/run/xotero-collision").write_bytes(bytes(key[:24]))
"""
    machine.succeed(f"python3 -c {shlex.quote(collision_script)}")
    count = psql("select count(*) from api_keys")
    override = "/run/systemd/system/xotero.service.d/test-collision.conf"
    try:
        machine.succeed(
            f"printf '%s\\n' '[Service]' "
            "'LoadCredential=key-collision:/run/xotero-collision' "
            "'Environment=XOTERO_KEYS=rw:%d/key-collision' "
            f"> {override} && systemctl daemon-reload"
        )
        restart_xotero()
        assert approve_login_session(collision_session) == "409"
        assert psql("select count(*) from api_keys") == count
        assert poll_login_session(collision_session)["status"] == "pending"
    finally:
        machine.succeed(
            f"rm -f {override} /run/xotero-collision && systemctl daemon-reload"
        )
        restart_xotero()


with subtest("keyless OIDC starts without an implicit recovery credential"):
    keyless.wait_for_unit("xotero.service")
    keyless.wait_for_open_port(8189)
    keyless.succeed(
        "! systemctl show xotero.service -p Environment | grep -q XOTERO_KEYS="
    )
    keyless_script = """
import http.client
import json
import pathlib
import urllib.parse

def request(method, path, body=None, headers=None):
    connection = http.client.HTTPConnection("localhost", 8189, timeout=10)
    try:
        connection.request(method, path, body, headers or {})
        response = connection.getresponse()
        data = response.read()
        return response.status, data
    finally:
        connection.close()

for token in ("", "xotero-dev-key", "recoverytoken", "unknown-token"):
    status, _ = request("GET", "/keys/current", headers={"Zotero-API-Key": token})
    assert status == 403
status, data = request("POST", "/keys/sessions")
assert status == 201
session = json.loads(data)["sessionToken"]
status, _ = request("POST", "/login", urllib.parse.urlencode({"session": session}), {
    "Content-Type": "application/x-www-form-urlencoded",
    "X-Xotero-OIDC-Issuer": "https://id.example.test",
    "X-Xotero-OIDC-Subject": "alice-subject",
})
assert status == 200
status, data = request("GET", "/keys/sessions/" + session)
result = json.loads(data)
assert status == 200 and result["status"] == "completed" and result["userID"] == 1
key = result["apiKey"]
status, data = request("GET", "/keys/current", headers={"Zotero-API-Key": key})
assert status == 200 and json.loads(data)["userID"] == 1
pathlib.Path("/run/keyless-replay.json").write_text(json.dumps([session, key]))
print("keyless login, poll, DB-key authentication and dev-key denial passed")
"""
    keyless.succeed(f"python3 -c {shlex.quote(keyless_script)}")
    keyless.succeed("systemctl restart xotero.service")
    keyless.wait_for_unit("xotero.service")
    keyless.wait_for_open_port(8189)
    replay_script = """
import http.client
import json
import pathlib
session, expected = json.loads(pathlib.Path("/run/keyless-replay.json").read_text())
connection = http.client.HTTPConnection("localhost", 8189, timeout=10)
try:
    connection.request("GET", "/keys/sessions/" + session)
    response = connection.getresponse()
    assert response.status == 200
    assert json.loads(response.read())["apiKey"] == expected
finally:
    connection.close()
pathlib.Path("/run/keyless-replay.json").unlink()
print("keyless stable-KDF replay passed")
"""
    keyless.succeed(f"python3 -c {shlex.quote(replay_script)}")


with subtest("failed migrations retry up to the start limit without listening"):
    machine.succeed("systemctl stop xotero.service")
    psql(
        f"update _sqlx_migrations set checksum = decode('00','hex') where version = {migration_version}"
    )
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
    assert journal.count("invalid migration checksum") == burst, journal
    assert journal.count("Main process exited, code=exited, status=1") == burst, journal
    assert "xotero listening" not in journal, journal
    assert_port_closed()
