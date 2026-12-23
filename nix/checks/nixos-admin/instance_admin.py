import concurrent.futures
import contextlib
import http.client
import json
import os
import pathlib
import selectors
import shutil
import signal
import subprocess
import tempfile
import uuid

import psycopg

root = pathlib.Path(tempfile.mkdtemp(prefix="checkpoint13-"))
print(
    "CHECKPOINT13_RESOURCES " + json.dumps({"pid": os.getpid(), "root": str(root)}),
    flush=True,
)
databases = []
processes = []
logs = []
receipts = {}
owner_password = root / "owner-password"
owner_password.write_text("the owner signs in with this password\n")


def connect(database, **kwargs):
    return psycopg.connect(
        host="127.0.0.1",
        user="xotero",
        dbname=database,
        options="-c statement_timeout=20000 -c lock_timeout=15000",
        **kwargs,
    )


def sql(database, statement, params=None):
    with connect(database, autocommit=True) as connection:
        cursor = connection.execute(statement, params)
        return cursor.fetchall() if cursor.description is not None else []


def database(name):
    name = "checkpoint13_" + name
    subprocess.run(
        ["sudo", "-u", "postgres", "createdb", "-O", "xotero", name], check=True
    )
    databases.append(name)
    return name


def migrate(database):
    subprocess.run(
        ["xotero", "migrate"],
        check=True,
        executable=shutil.which("xotero"),
        env={"XOTERO_DATABASE_URL": "postgres://xotero@127.0.0.1/" + database},
    )


def init_admin(database, subject="owner"):
    return subprocess.run(
        [
            "xotero",
            "init",
            "--username",
            "owner",
            "--display-name",
            "Owner",
            "--password-file",
            str(owner_password),
            "--oidc-issuer",
            "https://id.example.test",
            "--oidc-subject",
            subject,
        ],
        env={"XOTERO_DATABASE_URL": "postgres://xotero@127.0.0.1/" + database},
        executable=shutil.which("xotero"),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        timeout=45,
    )


def prepare_first_admin(database):
    migrate(database)
    result = init_admin(database)
    assert result.returncode == 0, result.stdout
    return sql(database, "select id from users where username='owner'")[0][0]


def fixture_id(number):
    return uuid.UUID(int=number)


def start(
    database,
    expect_failure=False,
    **extra,
):
    environment = (
        os.environ
        | {
            "XOTERO_DATABASE_URL": "postgres://xotero@127.0.0.1/" + database,
            "XOTERO_BIND": "127.0.0.1:8189",
            "XOTERO_S3_ENDPOINT": "http://127.0.0.1:9000",
            "XOTERO_S3_ACCESS_KEY": "rustfsadmin",
            "XOTERO_S3_SECRET_KEY": "rustfsadmin",
            "RUST_LOG": "info",
        }
        | extra
    )
    process = subprocess.Popen(
        ["xotero", "serve"],
        env=environment,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        bufsize=0,
    )
    processes.append(process)
    lines = []
    with selectors.DefaultSelector() as selector:
        selector.register(process.stdout, selectors.EVENT_READ)
        while True:
            assert selector.select(45), ("startup timeout", lines)
            line = process.stdout.readline()
            if not line:
                assert expect_failure and process.wait(timeout=10) != 0, lines
                break
            lines.append(line.decode())
            if "xotero listening" in lines[-1]:
                assert not expect_failure, lines
                break
    logs.extend(lines)
    print(
        "STARTUP "
        + json.dumps(
            {
                "database": database,
                "failed": expect_failure,
                "lines": lines,
            }
        ),
        flush=True,
    )
    if process.poll() is None:
        port = int(environment["XOTERO_BIND"].rsplit(":", 1)[1])
        with contextlib.closing(
            http.client.HTTPConnection("127.0.0.1", port, timeout=10)
        ) as client:
            client.request("GET", "/v1/libraries", headers={"Xotero-Client": "1"})
            response = client.getresponse()
            assert response.status == 401
            response.read()
        process.send_signal(signal.SIGINT)
        assert process.wait(timeout=15) == 0
    return process


def reachable(database):
    return sql(database, "select count(*) from xotero_reachable_admins()")[0][0]


def wait_edges(database, predicate):
    """Observe exact lock graph; timeout guards failure, not release timing."""
    with connect(database, autocommit=True) as observer:
        observer.execute("set statement_timeout='15s'")
        observer.execute(
            """do $$
            declare deadline timestamptz := clock_timestamp()+interval '10 seconds';
            begin loop
              exit when ("""
            + predicate
            + """);
              if clock_timestamp()>deadline then raise exception 'missing lock edge'; end if;
              perform pg_stat_clear_snapshot();
            end loop; end $$"""
        )


try:
    fresh = database("fresh")
    assert start(fresh, expect_failure=True).returncode == 78
    owner = prepare_first_admin(fresh)
    start(fresh)
    assert reachable(fresh) == 1
    assert sql(fresh, "select user_id from instance_admins") == [(owner,)]
    assert sql(
        fresh,
        "select outcome from audit_events where action='bootstrap.instance-admin'",
    ) == [("success",)]
    start(fresh)
    assert sql(
        fresh,
        "select count(*) from audit_events where action='bootstrap.instance-admin' and outcome='success'",
    ) == [(1,)]
    sql(
        fresh,
        "update users set username='renamed', display_name='Changed' where id=%s returning id",
        (owner,),
    )
    sql(fresh, "delete from instance_admins returning user_id")
    sql(fresh, "delete from external_identities returning user_id")
    start(fresh)
    assert sql(
        fresh, "select username, display_name from users where id=%s", (owner,)
    ) == [("renamed", "Changed")]
    assert reachable(fresh) == 0
    assert sql(fresh, "select count(*) from external_identities") == [(0,)]
    assert sql(
        fresh, "select count(*) from bootstrap_state where name='instance-admin'"
    ) == [(1,)]
    receipts["one_shot"] = True

    explicit = database("explicit")
    prepare_first_admin(explicit)
    sql(explicit, "delete from instance_admins")
    start(explicit)
    assert reachable(explicit) == 0
    duplicate_init = init_admin(explicit)
    assert duplicate_init.returncode == 78, duplicate_init.stdout
    assert reachable(explicit) == 0
    receipts["explicit_initialization"] = True

    concurrent_db = database("concurrent")
    migrate(concurrent_db)
    with (
        connect(concurrent_db) as blocker,
        concurrent.futures.ThreadPoolExecutor(max_workers=1) as executor,
    ):
        blocker.execute("select xotero_lock_instance_authority()")
        first = executor.submit(init_admin, concurrent_db)
        wait_edges(
            concurrent_db,
            f"""(select count(*) from pg_stat_activity where
            datname='{concurrent_db}' and {blocker.info.backend_pid}=any(pg_blocking_pids(pid)))=1""",
        )
        duplicate = init_admin(concurrent_db)
        assert duplicate.returncode == 1, duplicate.stdout
        assert sql(concurrent_db, "select count(*) from audit_events") == [(0,)]
        blocker.commit()
        first_result = first.result(timeout=30)
        assert first_result.returncode == 0, first_result.stdout
    start(concurrent_db)
    assert reachable(concurrent_db) == 1
    assert sql(
        concurrent_db,
        "select count(*) from audit_events where action='bootstrap.instance-admin' and outcome='success'",
    ) == [(1,)]
    assert sql(
        concurrent_db,
        "select count(*) from bootstrap_state where name='instance-admin'",
    ) == [(1,)]
    receipts["concurrent_first_bootstrap"] = True

    conflict_db = database("conflict")
    migrate(conflict_db)
    existing, other, preserved_group = (fixture_id(n) for n in (101, 202, 303))
    personal = sql(
        conflict_db, "insert into library(kind) values('personal') returning id"
    )[0][0]
    sql(
        conflict_db,
        """insert into users(id,username,display_name) values
        (%s,'existing','Existing'),(%s,'other','Other') returning id""",
        (existing, other),
    )
    sql(
        conflict_db,
        "insert into personal_libraries(user_id,library_id) values(%s,%s) returning user_id",
        (existing, personal),
    )
    sql(
        conflict_db,
        """insert into external_identities(issuer,subject,user_id)
        values('https://id.example.test','secret-claim-conflict',%s) returning user_id""",
        (other,),
    )
    shared = sql(conflict_db, "insert into library(kind) values('group') returning id")[
        0
    ][0]
    with connect(conflict_db) as fixture:
        fixture.execute(
            """insert into groups(id,library_id,owner_user_id,name,version)
            values(%s,%s,%s,'Preserved private group',7)""",
            (preserved_group, shared, existing),
        )
        fixture.execute(
            """insert into group_memberships(group_id,user_id,role)
            values(%s,%s,'owner'),(%s,%s,'admin')""",
            (preserved_group, existing, preserved_group, other),
        )
    preserved_key = sql(
        conflict_db,
        """insert into api_keys(user_id,name,token_hash)
        values(%s,'Preserved key',decode(repeat('42',32),'hex')) returning id""",
        (existing,),
    )[0][0]
    sql(
        conflict_db,
        """insert into api_key_libraries(api_key_id,library_id,write,files)
        values(%s,%s,true,true),(%s,%s,true,true) returning api_key_id""",
        (preserved_key, personal, preserved_key, shared),
    )
    snapshot = """select jsonb_build_array(
        (select jsonb_agg(to_jsonb(u) order by id) from users u),
        (select jsonb_agg(to_jsonb(l) order by id) from library l),
        (select jsonb_agg(to_jsonb(p) order by user_id) from personal_libraries p),
        (select jsonb_agg(to_jsonb(g) order by id) from groups g),
        (select jsonb_agg(to_jsonb(m) order by group_id,user_id) from group_memberships m),
        (select jsonb_agg(to_jsonb(k) order by id) from api_keys k),
        (select jsonb_agg(to_jsonb(p) order by api_key_id,library_id) from api_key_libraries p))"""
    preserved = sql(conflict_db, snapshot)
    result = init_admin(conflict_db, subject="secret-claim-conflict")
    assert result.returncode == 1, result.stdout
    assert "first administrator registration failed" in result.stdout
    assert "secret-claim-conflict" not in result.stdout
    assert sql(conflict_db, snapshot) == preserved
    assert sql(conflict_db, "select name from bootstrap_state") == []
    assert sql(conflict_db, "select count(*) from instance_admins") == [(0,)]
    assert sql(conflict_db, "select count(*) from audit_events") == [(0,)]
    assert sql(
        conflict_db, "select username,display_name from users where id=%s", (existing,)
    ) == [("existing", "Existing")]
    receipts["populated_init_conflict_atomic"] = True

    race = database("race")
    first = prepare_first_admin(race)
    start(race)
    second, ordinary, unmapped = (fixture_id(n) for n in (202, 303, 404))

    def personal_library(user):
        sql(
            race,
            """with created as (insert into library(kind) values('personal') returning id)
            insert into personal_libraries(user_id,library_id)
            select %s,id from created returning user_id""",
            (user,),
        )

    sql(
        race,
        """insert into users(id,username,display_name,password_hash)
        values(%s,'second','Second','fixture-hash') returning id""",
        (second,),
    )
    personal_library(second)
    sql(
        race,
        """insert into external_identities(issuer,subject,user_id)
        values('https://id.example.test','second',%s) returning user_id""",
        (second,),
    )

    def transition(user, change, request, subject=None):
        with connect(race, autocommit=True, application_name=request) as connection:
            return connection.execute(
                "select xotero_change_authority(%s,%s,%s,%s,%s,%s)",
                (
                    user,
                    change,
                    "https://id.example.test",
                    subject or ("owner" if user == first else "second"),
                    first,
                    uuid.uuid4(),
                ),
            ).fetchone()[0]

    for changes in [
        ("revoke-admin", "revoke-admin"),
        ("disable-user", "revoke-admin"),
        ("disable-user", "disable-user"),
    ]:
        sql(race, "update users set disabled_at=null returning id")
        sql(
            race,
            "insert into instance_admins(user_id) values(%s),(%s) on conflict do nothing returning user_id",
            (first, second),
        )
        sql(
            race,
            """insert into external_identities(issuer,subject,user_id)
            values('https://id.example.test','owner',%s),('https://id.example.test','second',%s)
            on conflict do nothing returning user_id""",
            (first, second),
        )
        with (
            connect(race) as blocker,
            concurrent.futures.ThreadPoolExecutor(max_workers=2) as executor,
        ):
            blocker.execute("select xotero_lock_instance_authority()")
            futures = [
                executor.submit(transition, user, change, request)
                for user, request, change in zip(
                    (first, second), ("race-first", "race-second"), changes
                )
            ]
            wait_edges(
                race,
                f"""(select count(*) from pg_stat_activity
                where application_name in ('race-first','race-second')
                and {blocker.info.backend_pid}=any(pg_blocking_pids(pid)))=2""",
            )
            blocker.commit()
            outcomes = [future.result(timeout=20) for future in futures]
        assert sorted(outcomes) == ["conflict", "success"], outcomes
        assert reachable(race) == 1
        print(
            "AUTHORITY_RACE " + json.dumps({"changes": changes, "outcomes": outcomes}),
            flush=True,
        )
    receipts["serialized_mixed_final_admin"] = True
    sql(
        race,
        "insert into users(id,username,display_name) values(%s,'ordinary','Ordinary') returning id",
        (ordinary,),
    )
    personal_library(ordinary)
    sql(
        race,
        """insert into external_identities(issuer,subject,user_id)
        values('https://id.example.test','identity-a',%s),
              ('https://id.example.test','identity-b',%s) returning user_id""",
        (ordinary, ordinary),
    )
    with (
        connect(race) as blocker,
        concurrent.futures.ThreadPoolExecutor(max_workers=2) as executor,
    ):
        blocker.execute("select xotero_lock_instance_authority()")
        futures = [
            executor.submit(transition, ordinary, "unlink-identity", name, name)
            for name in ("identity-a", "identity-b")
        ]
        wait_edges(
            race,
            f"""(select count(*) from pg_stat_activity where
            application_name in ('identity-a','identity-b')
            and {blocker.info.backend_pid}=any(pg_blocking_pids(pid)))=2""",
        )
        blocker.commit()
        outcomes = [future.result(timeout=25) for future in futures]
    assert outcomes == ["success", "success"], outcomes
    assert sql(
        race, "select count(*) from external_identities where user_id=%s", (ordinary,)
    ) == [(0,)]
    assert (
        transition(ordinary, "unlink-identity", "absent-identity", "identity-a")
        == "noop"
    )
    receipts["identities_are_not_a_sign_in_method"] = True
    assert transition(fixture_id(999), "revoke-admin", "missing") == "missing"
    survivor = sql(race, "select user_id from xotero_reachable_admins()")[0][0]
    assert transition(survivor, "unlink-identity", "last-identity") == "success"
    assert reachable(race) == 1
    assert transition(survivor, "disable-user", "last-enabled") == "conflict"
    assert transition(survivor, "revoke-admin", "last-role") == "conflict"
    assert transition(first, "disable-user", "already-disabled") in ("noop", "conflict")
    assert (
        sql(race, "select count(*) from audit_events where outcome='denied'")[0][0] >= 3
    )
    sql(race, "update users set disabled_at=null returning id")
    sql(
        race,
        "insert into instance_admins(user_id) values(%s),(%s) on conflict do nothing returning user_id",
        (first, second),
    )
    before = sql(race, "select count(*) from audit_events")
    try:
        with connect(race, autocommit=True) as connection:
            connection.execute(
                """select xotero_change_authority(%s,'revoke-admin',null,null,%s,null)""",
                (second, first),
            )
    except psycopg.errors.NotNullViolation:
        pass
    else:
        raise AssertionError("missing audit must reject mutation")
    assert sql(race, "select count(*) from instance_admins") == [(2,)]
    assert sql(race, "select count(*) from audit_events") == before
    receipts["audit_rollback_atomic"] = True

    sql(race, "update users set disabled_at=now() where id=%s returning id", (second,))
    sql(race, "update users set disabled_at=null where id=%s returning id", (ordinary,))
    sql(
        race,
        """insert into external_identities(issuer,subject,user_id)
        values('https://id.example.test','identity-a',%s) returning user_id""",
        (ordinary,),
    )
    sql(
        race,
        """insert into users(id,username,display_name) values
        (%s,'unmapped','Unmapped') returning id""",
        (unmapped,),
    )
    sql(
        race,
        """insert into external_identities(issuer,subject,user_id)
        values('https://id.example.test','unmapped',%s) returning user_id""",
        (unmapped,),
    )
    sql(
        race,
        "insert into instance_admins(user_id) values(%s),(%s) returning user_id",
        (ordinary, unmapped),
    )
    assert reachable(race) == 1
    assert transition(first, "revoke-admin", "unreachable-not-counted") == "conflict"
    sql(
        race,
        "delete from instance_admins where user_id in (%s,%s) returning user_id",
        (ordinary, unmapped),
    )
    sql(race, "update users set disabled_at=null where id=%s returning id", (second,))
    receipts["unreachable_roles_not_counted"] = True

    assert not any("secret-claim-conflict" in line for line in logs), logs
    assert sql(
        conflict_db,
        "select count(*) from audit_events where row_to_json(audit_events)::text like '%secret-claim%'",
    ) == [(0,)]
    receipts["sanitized_durable_audit"] = True
    print("CHECKPOINT13_BOOTSTRAP " + json.dumps(receipts, sort_keys=True), flush=True)
finally:
    for process in processes:
        if process.poll() is None:
            process.send_signal(signal.SIGINT)
            process.wait(timeout=15)
    for name in databases:
        subprocess.run(["sudo", "-u", "postgres", "dropdb", name], check=True)
    owner_password.unlink()
    root.rmdir()
    print(
        "CHECKPOINT13_CLEANUP "
        + json.dumps(
            {
                "databases": databases,
                "processes": [p.pid for p in processes],
                "root_removed": not root.exists(),
            }
        ),
        flush=True,
    )
