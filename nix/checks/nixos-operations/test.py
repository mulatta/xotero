import hashlib
import json
import math
import re
import shlex
from datetime import timedelta
from time import perf_counter

base = "http://localhost:8189"
client = "-H 'Xotero-Client: 1'"
migration_version = 1000
legacy_initial_checksum = (
    "0b2cb5a424dbba7403dc07cfc8a0a181472aea304bb87a496681b4589ee50f81ad"
    "5a2a5dbdf9762cd6bc74da343135a8"
)
migration_checksum = (
    "38a382dd37831ec4b0d3f9793aedc020bcfe3bb3e353bd9cccedf460333cc3d483"
    "2802ee8114ee82f5bf1daaf359827b"
)
later_version = 1001
later_checksum = (
    "e6edea6bd4fc7a638e4d76f92c9ed91ebd2d6398de667eef3187881518a3ed88bc"
    "0d2188adbf7fc22176305deaa381b3"
)
catalog_checksum = "6cb37a56cbc1e730d1c864201c719704866d06aeba4348c870a4bf0566673161"
first_generation_checksum = (
    "037c294575e16df8ee0c07e3aff5b996d5912ab48c898f3cffc0411811a7e9c51f"
    "4f004ac0e6f3fecdd583045f0f827b"
)
init_password_file = "/tmp/xotero-init-password"
init_args = (
    "init",
    "--username",
    "alice",
    "--display-name",
    "Alice",
    "--password-file",
    init_password_file,
    "--oidc-issuer",
    "https://id.example.test",
    "--oidc-subject",
    "alice-subject",
)
passwords = {
    "alice": "alice restores the operations check",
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
    machine.fail(f"curl -s --max-time 2 {base}/health/live")


def http_code(path, token):
    return machine.succeed(
        f"curl -s -o /dev/null -w '%{{http_code}}' {client} "
        f"-H 'Authorization: Bearer {token}' {base}{path}"
    ).strip()


def get_json(path, token):
    raw = machine.succeed(
        f"curl -s -w '\\n%{{http_code}}' {client} "
        f"-H 'Authorization: Bearer {token}' '{base}{path}'"
    )
    body, _, status = raw.rpartition("\n")
    assert status == "200", f"GET {path} must return 200, got {status}: {body}"
    return json.loads(body)


def auth_post(path, body):
    raw = machine.succeed(
        f"curl -sS --max-time 10 -w '\\n%{{http_code}}' -H 'Content-Type: application/json' "
        f"{client} -d {shlex.quote(json.dumps(body))} {base}{path}"
    )
    body, _, status = raw.rpartition("\n")
    return status, body


def log_in(username):
    status, body = auth_post(
        "/v1/auth/login",
        {"username": username, "password": passwords[username], "remember": False},
    )
    assert status == "200", (status, body)
    session = json.loads(body)
    assert session["accessToken"].startswith("xoa"), session
    return session


def bearer(session):
    return f"-H 'Authorization: Bearer {session['accessToken']}'"


def issue_key(session, library):
    scope = [{"library": library, "write": True, "files": True}]
    created = machine.succeed(
        f"curl -fsS --max-time 10 {bearer(session)} {client} "
        "-H 'Content-Type: application/json' "
        f"-d {shlex.quote(json.dumps({'name': 'operations', 'libraries': scope}))} "
        f"{base}/v1/me/keys"
    )
    return json.loads(created)["token"]


def journal_cursor():
    output = machine.succeed("journalctl -n0 --show-cursor -q")
    return output.strip().split("cursor: ", 1)[1]


def unit_journal(cursor):
    machine.succeed("journalctl --sync")
    return machine.succeed(
        f"journalctl -u xotero.service -o cat --no-pager --after-cursor {shlex.quote(cursor)}"
    )


def start_xotero():
    machine.succeed("systemctl start xotero.service")
    machine.wait_for_unit("xotero.service")
    machine.wait_for_open_port(8189)


machine.wait_for_unit("postgresql.target")
machine.wait_for_unit("rustfs.service")
machine.succeed("aws s3 mb s3://xotero")
machine.succeed(
    f"printf %s {shlex.quote(passwords['alice'])} > {init_password_file} "
    f"&& chown xotero {init_password_file} && chmod 400 {init_password_file}"
)
expected_state = f"[{migration_version}, {later_version}]|true"
runtime_env = (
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
    ledger = psql(
        "select version, encode(checksum, 'hex') from _sqlx_migrations order by version"
    )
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
    assert ledger == (
        f"{migration_version}|{migration_checksum}\n{later_version}|{later_checksum}"
    ), ledger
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


def bucket_listing():
    listing = machine.succeed(
        "curl -fsS --aws-sigv4 aws:amz:us-east-1:s3 --user rustfsadmin:rustfsadmin "
        "'http://localhost:9000/xotero?list-type=2'"
    )
    assert "<IsTruncated>false</IsTruncated>" in listing, listing
    return listing


def assert_baseline_rejected(database, commands, diagnostic):
    before = database_manifest(database)
    schema_before = schema_dump(database)
    bucket_before = bucket_listing()
    for args in commands:
        status, output = run_with_database_env(
            "XOTERO_DATABASE_URL", *args, database=database, env=runtime_env
        )
        assert status == 1 and diagnostic in output, (database, args, status, output)
        assert "xotero listening" not in output, (database, args, output)
        assert database_manifest(database) == before, (database, args)
        assert schema_dump(database) == schema_before, (database, args)
        assert bucket_listing() == bucket_before, (database, args)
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
    assert_baseline_rejected(
        database, all_commands, "belongs to the first generation of xotero"
    )
    psql(
        """insert into _sqlx_migrations (version, description, success, checksum, execution_time)
           select version, 'historical fixture', true, decode('00','hex'), 0
           from generate_series(2, 26) version""",
        database,
    )
    assert_baseline_rejected(
        database, all_commands, "belongs to the first generation of xotero"
    )

    witness_key = "2" * 64
    machine.succeed(
        f"printf 'retirement witness' | aws s3 cp - s3://xotero/{witness_key}"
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
    unknown_version = later_version + 1
    psql(
        f"update _sqlx_migrations set version = {unknown_version} where version = {later_version}",
        database,
    )
    assert_baseline_rejected(database, all_commands, "unsupported migration history")
    psql(
        f"update _sqlx_migrations set version = {later_version} where version = {unknown_version}",
        database,
    )
    psql(
        "update _sqlx_migrations set checksum = decode('00','hex') "
        f"where version = {migration_version}",
        database,
    )
    assert_baseline_rejected(database, all_commands, "invalid migration checksum")
    psql(
        f"update _sqlx_migrations set checksum=decode('{migration_checksum}', 'hex'), success=false "
        f"where version = {migration_version}",
        database,
    )
    assert_baseline_rejected(database, all_commands, "incomplete migration")
    psql("update _sqlx_migrations set success=true", database)
    status, output = run_with_database_env(
        "XOTERO_DATABASE_URL", *gc_args, database=database, env=runtime_env
    )
    assert status == 0, output
    assert psql("select count(*) from blob_retirements", database) == "0"
    machine.fail(f"aws s3api head-object --bucket xotero --key {witness_key}")

with subtest("a database of the first generation is refused and left unchanged"):
    database = "first_generation"
    recreate_database(database)
    machine.succeed(
        f"printf '%s' {shlex.quote(ledger_ddl)} | "
        f"sudo -u xotero psql -X -v ON_ERROR_STOP=1 -d {database}"
    )
    psql(
        f"""insert into _sqlx_migrations (version, description, success, checksum, execution_time)
            values (1, 'baseline', true, decode('{first_generation_checksum}', 'hex'), 0);
            create table library (id bigint primary key, version bigint not null, kind text not null);
            insert into library values (1, 7, 'personal');
            create table object (library_id bigint not null references library, kind text not null,
                key text not null, version bigint not null, data jsonb not null,
                primary key (library_id, kind, key));
            insert into object values (1, 'item', 'AAAA2222', 7, '{{"title": "kept"}}');
            create table bootstrap_state (name text primary key);
            insert into bootstrap_state values ('identity'), ('instance-admin');""",
        database,
    )
    assert_baseline_rejected(database, all_commands, "first generation of xotero")
    assert psql("select data->>'title' from object", database) == "kept"


with subtest("baseline installation requires public as the current schema"):
    database = "nonpublic_baseline"
    recreate_database(database)
    psql("create schema legacy", database)
    psql(f"alter database {database} set search_path = legacy, public", database)
    assert psql("select current_schema()", database) == "legacy"
    assert_baseline_rejected(
        database, all_commands, "the database schema must resolve to public"
    )
    assert (
        psql("select to_regclass('public._sqlx_migrations') is null", database) == "t"
    )
    assert (
        psql("select to_regclass('legacy._sqlx_migrations') is null", database) == "t"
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
    registered = re.search(
        r"First administrator registered as user ([0-9a-f-]{36})\.", output
    )
    assert registered, output
    assert migration_state("first_install") == expected_state
    assert (
        psql(
            "select l.kind from personal_libraries p join library l on l.id=p.library_id "
            f"where p.user_id='{registered[1]}'",
            "first_install",
        )
        == "personal"
    )
    assert (
        psql(
            f"select count(*) from instance_admins where user_id='{registered[1]}'",
            "first_install",
        )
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
    status, output = run_with_database_env("XOTERO_DATABASE_URL", *init_args)
    assert status == 0, output
    alice_library = psql(
        "select p.library_id from personal_libraries p join users u on u.id=p.user_id "
        "where u.username='alice'"
    )
    alice_libraries = {
        "account": psql("select id from users where username='alice'"),
        "libraries": [
            {
                "id": alice_library,
                "kind": "personal",
                "group": None,
                "role": None,
                "head": 0,
                "write": True,
                "files": True,
                "write_files": True,
            }
        ]
    }
    machine.succeed("systemctl reset-failed xotero.service")
    start_xotero()
    start = machine.succeed("systemctl show -p ExecStart --value xotero.service")
    assert " serve ;" in start, start
    assert not machine.succeed(
        "systemctl show -p ExecStartPre --value xotero.service"
    ).strip()
    credential = issue_key(log_in("alice"), alice_library)
    listed = get_json("/v1/libraries", credential)
    epoch = listed["epoch"]
    assert re.fullmatch(r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}", epoch), epoch
    alice_libraries["epoch"] = epoch
    assert re.fullmatch(r"[0-9a-f]{16}", listed["build"]), listed
    alice_libraries["build"] = listed["build"]
    assert listed == alice_libraries


with subtest("the scheduled collector deletes a due retired blob beside the server"):
    timer = machine.succeed(
        "systemctl show -p ActiveState -p TimersCalendar xotero-gc.timer"
    )
    assert "ActiveState=active" in timer, timer
    assert "OnCalendar=*-*-* *:00:00" in timer, timer
    retired_key = "3" * 64
    machine.succeed(
        f"printf 'scheduled witness' | aws s3 cp - s3://xotero/{retired_key}"
    )
    psql(
        f"insert into blob_retirements (blob_key, not_before) values ('{retired_key}', now())"
    )
    machine.succeed("systemctl start xotero-gc.service")
    assert (
        psql(f"select count(*) from blob_retirements where blob_key='{retired_key}'")
        == "0"
    )
    machine.fail(f"aws s3api head-object --bucket xotero --key {retired_key}")
    machine.succeed("systemctl is-active xotero.service")
    assert http_code("/v1/libraries", credential) == "200"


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
        f"""insert into uploads (expires_at, size, account_id, library_id, sha256)
           values (now() + interval '1 hour', 5, gen_random_uuid(), '{alice_library}',
                   repeat('a', 64))"""
    )
    before = identity_snapshot("xotero")
    pending = "select to_jsonb(p)::text from uploads p"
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
    assert http_code("/v1/libraries", credential) == "200"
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
    assert http_code("/v1/libraries", credential) == "200"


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
    assert http_code("/v1/libraries", credential) == "200"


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
            f"curl -fsS --max-time 30 -H 'Authorization: Bearer {credential}' "
            f"{client} {base}/v1/libraries > {response}"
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
                f"jq -e --arg id {alice_library} '.libraries[0].id == $id' {response}",
                timeout=timedelta(seconds=5),
            )
            machine.succeed("systemctl stop xotero.service")
        assert_port_closed()
        if outcome == "expired":
            serve_with_database_deadlines()
        else:
            start_xotero()


with subtest("ordinary authenticated reads record serial and concurrent latency"):
    path = "/v1/libraries"
    url = base + path
    key_before = get_json(path, credential)
    assert key_before == alice_libraries
    database_before = database_manifest("xotero")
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
            "-H",
            "Xotero-Client: 1",
            "-H",
            f"Authorization: Bearer {credential}",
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
    assert get_json(path, credential) == key_before
    assert database_manifest("xotero") == database_before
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
    url = f"{base}/v1/libraries"
    curl = [
        "curl",
        "--silent",
        "--show-error",
        "-H",
        "Xotero-Client: 1",
        "-H",
        f"Authorization: Bearer {credential}",
    ]
    healthy = shlex.join(
        [*curl, "--max-time", "5", "--write-out", "\n%{http_code}", url]
    )

    def healthy_key():
        body, _, status = machine.succeed(healthy).rpartition("\n")
        assert status == "200", status
        return json.loads(body)

    key_before = healthy_key()
    assert key_before == alice_libraries
    database_before = database_manifest("xotero")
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
            f"jq -s -e --arg id {alice_library} "
            "'length == 10 and all(.[]; .libraries[0].id == $id)' "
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
    assert database_manifest("xotero") == database_before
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
                "resumed_http_status": 200,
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
                f"curl -sS --max-time 25 -o /dev/null {client} "
                f"-H 'Authorization: Bearer {credential}' -w "
                "'%{http_code} %{time_total} %{size_download} %header{retry-after}' "
                f"{base}/v1/libraries"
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
        assert http_code("/v1/libraries", credential) == "200"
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


with subtest("unit journal keeps routing evidence without secrets or content"):
    cursor = journal_cursor()

    session = log_in("alice")
    database_key = issue_key(session, alice_library)
    assert http_code("/v1/libraries", database_key) == "200"

    machine.succeed("journalctl --sync")
    journal = machine.succeed("journalctl -u xotero.service -o cat --no-pager")
    leaked = [
        label
        for label, secret in (
            ("access token", session["accessToken"]),
            ("refresh token", session["refreshToken"]),
            ("password", passwords["alice"]),
            ("everyday API key", credential),
            ("database API key", database_key),
        )
        if secret in journal
    ]
    assert not leaked, leaked
    routed = re.sub(r"\x1b\[[0-9;]*m", "", unit_journal(cursor)).splitlines()
    assert any(
        "request" in line and "method=POST" in line and "path=/v1/me/keys" in line
        for line in routed
    ), routed


with subtest("an operator restores a backup by following the documentation"):
    dump, objects = "/var/tmp/xotero.dump", "/var/tmp/xotero-bucket"
    stop, restored = README["stop"], README["restored"]

    def attach(text):
        key = hashlib.sha256(text.encode()).hexdigest()
        machine.succeed(f"printf %s {text} | aws s3 cp - s3://xotero/{key}")
        psql(
            f"""insert into files (library_id, attachment_id, sha256, size, content_type)
               values ('{alice_library}', gen_random_uuid(), '{key}', {len(text)}, 'text/plain')"""
        )
        return key

    kept, lost = attach("kept"), attach("lost")
    machine.succeed(stop)
    machine.succeed(README["dump"].replace("xotero.dump", dump))
    machine.succeed(f"aws s3 sync s3://xotero {objects}")
    machine.succeed(README["startAgain"])
    machine.wait_for_open_port(8189)

    later = attach("later")
    psql("update api_keys set revoked_at = now()")
    assert http_code("/v1/libraries", credential) in ("401", "403")
    machine.succeed(stop)
    machine.succeed(f"aws s3 rm s3://xotero/{kept}")
    machine.succeed(f"rm {objects}/{lost} && aws s3 rm s3://xotero/{lost}")

    machine.succeed(README["dropDatabase"], README["createDatabase"])
    machine.succeed(README["restore"].replace("xotero.dump", dump))
    machine.succeed(f"aws s3 sync --exclude {README['mark']} {objects} s3://xotero")
    cursor = journal_cursor()
    machine.succeed("systemctl start --no-block xotero.service")
    machine.wait_until_succeeds(
        "test $(systemctl show -p ExecMainStatus --value xotero.service) = 78"
    )
    assert "Run xotero restored before the server starts" in unit_journal(cursor)
    assert_port_closed()

    status, output = machine.execute(f"{restored} 2>&1 < /dev/null")
    assert status == 1 and README["lateUploads"] in output, (status, output)
    answers = f"{README['passwords']} {README['lateUploads']}"
    status, output = machine.execute(f"{restored} {answers} 2>&1 < /dev/null")
    assert status == 1 and lost in output and kept not in output, (status, output)
    answers += f" {README['missingFiles']}"
    foreign = json.dumps({"database": "of another installation", "number": 1})
    machine.succeed(f"printf %s '{foreign}' | aws s3 cp - s3://xotero/xotero-mark")
    names = 'It names "of another installation".'
    waits = "4" * 64
    machine.succeed(f"printf 'waits' | aws s3 cp - s3://xotero/{waits}")
    psql(
        f"insert into blob_retirements (blob_key, not_before) values ('{waits}', now())"
    )
    waiting = psql("select count(*) from blob_retirements")
    cursor = journal_cursor()
    machine.succeed("systemctl start xotero.service")
    machine.wait_for_open_port(8189)
    machine.succeed(f"systemctl start xotero-gc.service && {stop}")
    machine.succeed("journalctl --sync")
    for unit in ("xotero", "xotero-gc"):
        journal = machine.succeed(
            f"journalctl -u {unit}.service -o cat --after-cursor {shlex.quote(cursor)}"
        )
        assert names in journal and README["takeOver"] in journal, journal
        assert f"Keys that wait for their delete: {waiting}." in journal, journal
    machine.succeed(f"aws s3api head-object --bucket xotero --key {waits}")
    status, output = machine.execute(f"{restored} {answers} 2>&1 < /dev/null")
    assert status == 1 and names in output, (status, output)
    output = machine.succeed(f"{restored} {answers} {README['takeOver']} 2>&1")
    assert f"{README['takeOver']} replaces that mark" in output, output
    assert 'administrators: "alice"' in output, output
    machine.succeed(README["startAgain"])
    machine.wait_for_open_port(8189)

    assert http_code("/v1/libraries", credential) in ("401", "403")
    credential = issue_key(log_in("alice"), alice_library)
    assert get_json("/v1/libraries", credential)["epoch"] != epoch
    missing = "select string_agg(sha256, ',') from files where missing"
    assert psql(missing) == lost
    queued = f"select count(*) from blob_retirements where blob_key = '{later}'"
    assert psql(queued) == "1"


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
