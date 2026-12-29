import concurrent.futures
import contextlib
import hashlib
import http.client
import json
import os
import re
import selectors
import signal
import socket
import subprocess
import threading
import time
import typing
import uuid

import psycopg
from psycopg.types.string import TextLoader

psycopg.adapters.register_loader("uuid", TextLoader)

database = "checkpoint14_web"
print(
    "CHECKPOINT14_RESOURCES " + json.dumps({"database": database, "pid": os.getpid()}),
    flush=True,
)
server = None
server_output = bytearray()
server_log_thread = None
receipts = {}
secrets = []
ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")


def fixture_id(number):
    return str(uuid.UUID(int=number))


def new_group(name, **fields):
    return {"groupID": str(uuid.uuid4()), "name": name, **fields}


def is_id(value):
    return isinstance(value, str) and ID.fullmatch(value) is not None


OWNER, SECOND, DISABLED, ABSENT = (fixture_id(n) for n in (101, 202, 303, 999999))
KEY_GROUP, OWNED_GROUP = (fixture_id(n) for n in (707, 606))


def connect(**kwargs):
    return psycopg.connect(
        host="127.0.0.1",
        user="xotero",
        dbname=database,
        options="-c statement_timeout=20000 -c lock_timeout=15000",
        **kwargs,
    )


def sql(statement, params=None):
    with connect(autocommit=True) as connection:
        cursor = connection.execute(statement, params)
        return cursor.fetchall() if cursor.description is not None else []


def wait_edge(blocker, count=1):
    with connect(autocommit=True) as observer:
        observer.execute(
            """do $$declare deadline timestamptz:=clock_timestamp()+interval '10 seconds';
            begin loop
              exit when (select count(*) from pg_stat_activity where
                """
            + str(blocker)
            + """=any(pg_blocking_pids(pid)))="""
            + str(count)
            + """;
              if clock_timestamp()>deadline then raise exception 'missing exact lock edge'; end if;
              perform pg_stat_clear_snapshot();
            end loop; end$$"""
        )


class Session(typing.NamedTuple):
    access: str
    refresh: str


FORGED = Session("xoa" + "0" * 64, "xor" + "0" * 64)


def call(method, path, headers=(), body=None):
    with contextlib.closing(
        http.client.HTTPConnection("127.0.0.1", 8189, timeout=25)
    ) as client:
        client.putrequest(method, path)
        client.putheader("Xotero-Client", "1")
        for name, value in headers:
            client.putheader(name, value)
        payload = b"" if body is None else json.dumps(body).encode()
        client.putheader("Content-Type", "application/json")
        client.putheader("Content-Length", str(len(payload)))
        client.endheaders(payload)
        response = client.getresponse()
        return response.status, response.read(), response.headers


def password(username):
    return f"{username} opens the administration check"


def set_password(username, url):
    secrets.append(password(username))
    subprocess.run(
        [
            "xotero",
            "user",
            "set-password",
            "--username",
            username,
            "--password-file",
            "/dev/stdin",
        ],
        input=password(username).encode(),
        env=os.environ | {"XOTERO_DATABASE_URL": url},
        check=True,
    )


def invite_and_accept(username, display_name, url, lookup=None):
    invited = subprocess.run(
        [
            "xotero",
            "user",
            "invite",
            "--username",
            username,
            "--display-name",
            display_name,
        ],
        env=os.environ | {"XOTERO_DATABASE_URL": url},
        stdout=subprocess.PIPE,
        check=True,
        text=True,
    ).stdout
    token = next(
        line.split("#", 1)[1]
        for line in invited.splitlines()
        if line.startswith("link: /v1/auth/accept#")
    )
    secrets.extend((token, password(username)))
    status, body, _ = call(
        "POST",
        "/v1/auth/accept",
        body={"token": token, "password": password(username)},
    )
    assert status == 204, (username, status, body)
    return (lookup or sql)(
        """select u.id,p.library_id from users u
        join personal_libraries p on p.user_id=u.id where u.username=%s""",
        (username,),
    )[0]


def access_hash(session):
    return hashlib.sha256(session.access.encode()).digest()


def sign_in(user="owner", user_id=OWNER, lookup=None):
    status, body, _ = call(
        "POST",
        "/v1/auth/login",
        body={"username": user, "password": password(user), "remember": False},
    )
    assert status == 200, (user, status, body)
    issued = json.loads(body)
    session = Session(issued["accessToken"], issued["refreshToken"])
    assert session.access.startswith("xoa") and session.refresh.startswith("xor")
    secrets.extend(session)
    assert (lookup or sql)(
        "select user_id from sessions where access_hash=%s", (access_hash(session),)
    ) == [(user_id,)]
    return session


def presented(session):
    return [("Authorization", "Bearer " + session.access)]


def request(method, path, session=None, extra=(), body=None):
    headers = [] if session is None else presented(session)
    return call(method, path, [*headers, *extra], body)


def keyed(token):
    return [("Authorization", "Bearer " + token)]


def reached(token):
    status, body, _ = request("GET", "/v1/libraries", extra=keyed(token))
    assert status == 200, (status, body)
    return json.loads(body)["libraries"]


def audit_mark():
    return sql("select clock_timestamp()")[0][0]


def end_session(session):
    return (
        "update sessions set revoked_at=clock_timestamp() where access_hash=%s",
        (access_hash(session),),
    )


def expire_session(session):
    return (
        """update sessions set expires_at=created_at+interval '1 microsecond',
        access_expires_at=created_at+interval '1 microsecond' where access_hash=%s""",
        (access_hash(session),),
    )


def sign_out(session):
    return call("POST", "/v1/auth/logout", body={"refreshToken": session.refresh})[
        0
    ]


def refused(response):
    status, _, headers = response
    return (
        status == 401 and headers["WWW-Authenticate"] == 'Bearer error="invalid_token"'
    )


def prebody(method, path, headers, expected):
    with contextlib.closing(
        http.client.HTTPConnection("127.0.0.1", 8189, timeout=5)
    ) as client:
        client.putrequest(method, path)
        client.putheader("Xotero-Client", "1")
        client.putheader("Content-Length", "1048576")
        for name, value in headers:
            client.putheader(name, value)
        client.endheaders()
        response = client.getresponse()
        assert response.status == expected, (method, path, response.status, expected)
        if any(name == "Authorization" for name, _ in headers) and expected == 401:
            assert refused((response.status, b"", response.headers))
        response.read()


try:
    subprocess.run(
        ["sudo", "-u", "postgres", "createdb", "-O", "xotero", database], check=True
    )
    database_url = "postgres://xotero@127.0.0.1/" + database
    subprocess.run(
        ["xotero", "migrate"],
        env=os.environ | {"XOTERO_DATABASE_URL": database_url},
        check=True,
    )
    preserved_key = "23456789ABCDEFGHJKLMNPQR"
    secrets.append(preserved_key)
    sql(
        "insert into users(id,username,display_name) values(%s,'owner','Owner')",
        (OWNER,),
    )
    owner_library = sql("insert into library(kind) values('personal') returning id")[0][
        0
    ]
    sql(
        "insert into personal_libraries(user_id,library_id) values(%s,%s)",
        (OWNER, owner_library),
    )
    sql(
        """insert into external_identities(issuer,subject,user_id)
        values('https://id.example.test','owner',%s)""",
        (OWNER,),
    )
    sql("insert into instance_admins(user_id) values(%s)", (OWNER,))
    sql("insert into bootstrap_state(name) values('identity'),('instance-admin')")
    sql(
        """select xotero_append_audit(%s,%s,'bootstrap.instance-admin','success',
        '11111111-1111-4111-8111-111111111111')""",
        (OWNER, OWNER),
    )
    preserved_key_id = sql(
        """insert into api_keys(user_id,name,token_hash)
        values(%s,'Existing credential',%s) returning id""",
        (OWNER, hashlib.sha256(preserved_key.encode()).digest()),
    )[0][0]
    sql(
        """insert into api_key_libraries(api_key_id,library_id,write,files)
        values(%s,%s,true,true)""",
        (preserved_key_id, owner_library),
    )
    startup_snapshot = """select jsonb_build_array(
        (select jsonb_agg(to_jsonb(u) order by id) from users u),
        (select jsonb_agg(to_jsonb(e) order by issuer,subject) from external_identities e),
        (select jsonb_agg(to_jsonb(p) order by user_id) from personal_libraries p),
        (select jsonb_agg(to_jsonb(a) order by user_id) from instance_admins a),
        (select jsonb_agg(to_jsonb(b) order by name) from bootstrap_state b),
        (select jsonb_agg(to_jsonb(a) order by id) from audit_events a),
        (select jsonb_agg(to_jsonb(k) order by id) from api_keys k),
        (select jsonb_agg(to_jsonb(p) order by api_key_id,library_id) from api_key_libraries p))"""
    preserved = sql(startup_snapshot)
    baseline_checksums = sql(
        "select version,checksum from _sqlx_migrations order by version"
    )
    environment = os.environ | {
        "XOTERO_DATABASE_URL": database_url,
        "XOTERO_BIND": "127.0.0.1:8189",
        "XOTERO_PUBLIC_URL": "https://library.example.test",
        "XOTERO_S3_ENDPOINT": "http://127.0.0.1:9000",
        "XOTERO_S3_ACCESS_KEY": "rustfsadmin",
        "XOTERO_S3_SECRET_KEY": "rustfsadmin",
    }
    server = subprocess.Popen(
        ["xotero", "serve"],
        env=environment,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        bufsize=0,
    )
    assert server.stdout is not None
    with selectors.DefaultSelector() as observer:
        observer.register(server.stdout, selectors.EVENT_READ)
        while True:
            assert observer.select(45), "startup timeout"
            line = server.stdout.readline()
            assert line, server.poll()
            server_output.extend(line)
            if b"xotero listening" in line:
                break

    def drain_server_log(output):
        # Real HTTP/race coverage emits more than a pipe buffer of diagnostics.
        # Drain continuously so log backpressure cannot masquerade as API hangs.
        while chunk := output.read(65536):
            server_output.extend(chunk)

    server_log_thread = threading.Thread(target=drain_server_log, args=(server.stdout,))
    server_log_thread.start()
    assert sql(startup_snapshot) == preserved
    assert (
        sql("select version,checksum from _sqlx_migrations order by version")
        == baseline_checksums
    )
    assert sql("select version from _sqlx_migrations order by version") == [
        (1000,),
        (1001,),
    ]
    assert reached(preserved_key) == [
        {
            "id": owner_library,
            "kind": "personal",
            "group": None,
            "role": None,
            "head": 0,
            "write": True,
            "files": True,
            "write_files": True,
        }
    ]
    receipts["startup_preserves_authority_audit_and_keys"] = True
    sql(
        "insert into users(id,username,display_name) values(%s,'second','Second'),(%s,'disabled','Disabled')",
        (SECOND, DISABLED),
    )
    for user in (SECOND, DISABLED):
        sql(
            """with created as (insert into library(kind) values('personal') returning id)
            insert into personal_libraries(user_id,library_id)
            select %s::uuid,id from created""",
            (user,),
        )
    second_library = sql(
        "select library_id from personal_libraries where user_id=%s", (SECOND,)
    )[0][0]
    sql(
        """insert into external_identities(issuer,subject,user_id) values
        ('https://id.example.test','second',%s),('https://id.example.test','disabled',%s)""",
        (SECOND, DISABLED),
    )
    sql("update users set disabled_at=clock_timestamp() where id=%s", (DISABLED,))
    for user in ("owner", "second"):
        set_password(user, database_url)
    operator = sign_in()
    user_id, library_id = invite_and_accept("provisioned", "Provisioned", database_url)
    created = {"userID": user_id, "libraryID": library_id}
    assert is_id(created["userID"]) and created["libraryID"] != owner_library
    admin_receipts = {"invited_isolated_library": True}
    target = created["userID"]
    target_path = "/v1/admin/users/" + str(target)
    identity = {"issuer": "https://id.example.test", "subject": "provisioned"}
    status, body, _ = request(
        "POST", target_path + "/identities", operator, body=identity
    )
    assert status == 204, (
        "an identity links to an account with a password",
        status,
        body,
    )
    extra_identity = {
        "issuer": "https://id.example.test",
        "subject": "second-exact-identity",
    }
    ordinary = sign_in(user="provisioned", user_id=target)

    key_scope = [{"library": created["libraryID"], "write": False, "files": False}]
    status, body, headers = request(
        "POST",
        "/v1/me/keys",
        ordinary,
        body={"name": "Checkpoint16 read only", "libraries": key_scope},
    )
    assert status == 201, ("checkpoint16 supported ordinary key issuance", status, body)
    managed_key = json.loads(body)
    assert set(managed_key) == {
        "id",
        "name",
        "createdAt",
        "revokedAt",
        "expiresAt",
        "lastUsedAt",
        "libraries",
        "token",
    }
    assert managed_key["libraries"] == key_scope and len(managed_key["token"]) == 64
    secrets.append(managed_key["token"])
    key_receipts = {}

    def key_api(
        method,
        path="/v1/me/keys",
        payload=None,
        credential=None,
        session=ordinary,
    ):
        headers = [] if credential is None else keyed(credential)
        return request(
            method,
            path,
            session if credential is None else None,
            body=payload,
            extra=headers,
        )

    def mint(
        scope,
        name="Scoped child",
        credential=None,
        session=ordinary,
    ):
        status, body, _ = key_api(
            "POST",
            payload={"name": name, "libraries": scope},
            credential=credential,
            session=session,
        )
        assert status == 201, (status, body)
        result = json.loads(body)
        secrets.append(result["token"])
        return result

    assert sql("select token_hash from api_keys where id=%s", (managed_key["id"],)) == [
        (hashlib.sha256(managed_key["token"].encode()).digest(),)
    ]
    for path, session in (
        ("/v1/me/keys", ordinary),
        (target_path + "/keys", operator),
    ):
        status, body, headers = key_api("GET", path, session=session)
        assert status == 200 and headers["Cache-Control"] == "no-store", (status, body)
        listed = json.loads(body)
        assert all(
            set(row)
            == {
                "id",
                "name",
                "createdAt",
                "revokedAt",
                "expiresAt",
                "lastUsedAt",
                "libraries",
            }
            for row in listed
        )
        assert managed_key["id"] in [row["id"] for row in listed]
        assert managed_key["token"].encode() not in body
        assert (
            hashlib.sha256(managed_key["token"].encode()).hexdigest().encode()
            not in body
        )
    assert reached(managed_key["token"]) == [
        {
            "id": created["libraryID"],
            "kind": "personal",
            "group": None,
            "role": None,
            "head": 0,
            "write": False,
            "files": False,
            "write_files": False,
        }
    ]
    assert request("GET", "/v1/libraries", ordinary)[0] == 200
    child = mint(key_scope)
    widened = [{**key_scope[0], "write": True}]
    stronger = mint(widened, name="Unrelated stronger same-user key")
    for payload in (
        {},
        {"name": "Missing scope"},
        {
            "name": "Missing flag",
            "libraries": [{"library": created["libraryID"], "write": False}],
        },
        {"name": "Null", "libraries": None},
        {"name": "Twice", "libraries": key_scope + widened},
        {"name": "Unknown", "libraries": key_scope, "userID": OWNER},
    ):
        assert key_api("POST", payload=payload)[0] == 400
    foreign_scope = [{"library": owner_library, "write": False, "files": False}]
    assert (
        key_api(
            "POST", payload={"name": "Another account", "libraries": foreign_scope}
        )[0]
        == 403
    )
    keys_before = sql("select count(*), count(revoked_at) from api_keys")
    baseline = audit_mark()
    for method, path, payload in (
        ("GET", "/v1/me/keys", None),
        ("POST", "/v1/me/keys", {"name": "From a key", "libraries": key_scope}),
        ("DELETE", "/v1/me/keys/" + str(child["id"]), None),
    ):
        status, body, _ = key_api(
            method, path, payload, credential=managed_key["token"]
        )
        assert status == 403 and b"token" not in body, (method, status, body)
    assert sql("select count(*), count(revoked_at) from api_keys") == keys_before
    assert sql(
        "select action::text,outcome::text from audit_events where occurred_at>%s order by occurred_at",
        (baseline,),
    ) == [
        ("keys.list", "denied"),
        ("keys.create", "denied"),
        ("keys.revoke", "denied"),
    ]
    assert request("DELETE", "/v1/me/keys/current", ordinary)[0] == 403
    assert (
        key_api("GET", target_path + "/keys", credential=managed_key["token"])[0] == 403
    )
    assert key_api("GET", "/v1/admin/users/" + OWNER + "/keys")[0] == 403
    own = mint(foreign_scope, session=operator)
    assert key_api("DELETE", "/v1/me/keys/" + str(own["id"]))[0] == 404
    assert key_api("DELETE", "/v1/me/keys/" + str(child["id"]))[0] == 204
    assert key_api("DELETE", "/v1/me/keys/" + str(child["id"]))[0] == 204
    assert key_api("GET", "/v1/libraries", credential=child["token"])[0] == 401
    assert (
        key_api("DELETE", "/v1/me/keys/current", credential=managed_key["token"])[0]
        == 204
    )
    assert key_api("GET", "/v1/libraries", credential=managed_key["token"])[0] == 401
    key_receipts[
        "supported_named_narrowed_issue_metadata_cross_user_readonly_self_revoke"
    ] = True

    key_group_library = sql("insert into library(kind) values('group') returning id")[
        0
    ][0]
    with connect() as fixture:
        fixture.execute(
            """insert into groups(id,library_id,owner_user_id,name)
            values(%s,%s,%s,'Key scope fixture')""",
            (KEY_GROUP, key_group_library, OWNER),
        )
        fixture.execute(
            """insert into group_memberships(group_id,user_id,role)
            values(%s,%s,'owner'),(%s,%s,'member')""",
            (KEY_GROUP, OWNER, KEY_GROUP, target),
        )
    empty_key = mint([])
    assert reached(empty_key["token"]) == []
    group_scope = [{"library": key_group_library, "write": True, "files": True}]
    group_reach = {
        "id": key_group_library,
        "kind": "group",
        "group": KEY_GROUP,
        "role": None,
        "head": 0,
        "write": True,
        "files": True,
        "write_files": True,
    }
    lowered_reach = {**group_reach, "write": False, "write_files": False}
    group_key = mint(group_scope)
    assert reached(group_key["token"]) == [group_reach]
    assert reached(mint([{**group_scope[0], "write": False}])["token"]) == [
        lowered_reach
    ]
    sql("update groups set library_editing='admins' where id=%s", (KEY_GROUP,))
    for key in (group_key, mint(group_scope, name="Lowered at use")):
        assert reached(key["token"]) == [lowered_reach]
    assert reached(mint(group_scope, session=operator)["token"]) == [group_reach]
    with connect() as fixture:
        fixture.execute(
            "update group_memberships set role='member' where group_id=%s and user_id=%s",
            (KEY_GROUP, OWNER),
        )
        fixture.execute(
            "insert into group_memberships(group_id,user_id,role) values(%s,%s,'owner')",
            (KEY_GROUP, SECOND),
        )
        fixture.execute(
            "update groups set owner_user_id=%s where id=%s", (SECOND, KEY_GROUP)
        )
    sql(
        "delete from group_memberships where group_id=%s and user_id=%s",
        (KEY_GROUP, target),
    )
    assert (
        key_api(
            "POST", payload={"name": "Removed membership", "libraries": group_scope}
        )[0]
        == 403
    )
    assert reached(group_key["token"]) == []
    key_receipts["named_libraries_only_and_flags_lowered_at_use"] = True

    correlations = []
    for method, path, payload, session, status, outcome in (
        ("GET", target_path + "/keys", None, operator, 200, "success"),
        (
            "DELETE",
            target_path + "/keys/" + str(empty_key["id"]),
            None,
            operator,
            204,
            "success",
        ),
        (
            "DELETE",
            target_path + "/keys/" + str(empty_key["id"]),
            None,
            operator,
            204,
            "noop",
        ),
        ("DELETE", target_path + "/keys/" + ABSENT, None, operator, 404, "denied"),
        (
            "POST",
            "/v1/me/keys",
            {"name": "Omitted"},
            ordinary,
            400,
            "denied",
        ),
    ):
        baseline = audit_mark()
        result = key_api(method, path, payload, session=session)
        assert result[0] == status, (result, status)
        events = sql(
            """select action::text,outcome::text,request_id::text,subject_key_id
            from audit_events where occurred_at>%s""",
            (baseline,),
        )
        assert len(events) == 1 and events[0][1] == outcome, events
        assert events[0][0].startswith("keys.")
        correlations.append(events[0][2])
    assert len(set(correlations)) == len(correlations)
    survivor = mint(key_scope)
    with connect(autocommit=True) as ddl:
        ddl.execute("""create function checkpoint16_audit_fail() returns trigger language plpgsql as
            $$begin raise exception 'private-key-audit-failure'; end$$""")
        ddl.execute(
            "create trigger checkpoint16_audit_fail before insert on audit_events for each row execute function checkpoint16_audit_fail()"
        )
    before = (
        sql("select count(*) from api_keys"),
        sql("select count(*) from audit_events"),
    )
    assert (
        key_api("POST", payload={"name": "Rollback", "libraries": key_scope})[0] == 500
    )
    assert key_api("DELETE", "/v1/me/keys/" + str(survivor["id"]))[0] == 500
    assert (
        sql("select count(*) from api_keys"),
        sql("select count(*) from audit_events"),
    ) == before
    assert sql("select revoked_at from api_keys where id=%s", (survivor["id"],)) == [
        (None,)
    ]
    with connect(autocommit=True) as ddl:
        ddl.execute("drop trigger checkpoint16_audit_fail on audit_events")
        ddl.execute("drop function checkpoint16_audit_fail()")
    secrets.append("private-key-audit-failure")
    key_receipts["audit_exact_counts_correlation_noop_missing_and_atomic_rollback"] = (
        True
    )
    for headers, expected in (
        ([], 401),
        (presented(FORGED), 401),
        (keyed(stronger["token"]), 403),
        (keyed("unknown-key"), 401),
    ):
        prebody("POST", "/v1/me/keys", headers, expected)
    key_receipts["prebody_session_forged_token_key_and_invalid_key_denial"] = True

    key_races = []
    for mutation in ("session", "disabled", "role"):
        race = (
            sign_in(user="provisioned", user_id=target)
            if mutation != "role"
            else sign_in()
        )
        actor = target if mutation != "role" else OWNER
        library = created["libraryID"] if mutation != "role" else owner_library
        route = "/v1/me/keys" if mutation != "role" else target_path + "/keys"
        before = sql("select count(*) from api_keys")
        with (
            concurrent.futures.ThreadPoolExecutor(max_workers=1) as executor,
            connect() as blocker,
        ):
            blocker.execute("select id from library where id=%s for update", (library,))
            future = executor.submit(key_api, "GET", route, None, None, race)
            wait_edge(blocker.info.backend_pid)
            edges = sql(
                """select pid,%s=any(pg_blocking_pids(pid)) from pg_stat_activity
                    where %s=any(pg_blocking_pids(pid))""",
                (blocker.info.backend_pid, blocker.info.backend_pid),
            )
            match mutation:
                case "session":
                    blocker.execute(*end_session(race))
                case "disabled":
                    blocker.execute(
                        "update users set disabled_at=clock_timestamp() where id=%s",
                        (actor,),
                    )
                case "role":
                    blocker.execute(
                        "delete from instance_admins where user_id=%s", (OWNER,)
                    )
            blocker.commit()
            result = future.result(timeout=25)
            assert result[0] == 403 if mutation == "role" else refused(result), (
                mutation,
                result,
            )
            key_races.append(
                {
                    "case": mutation,
                    "blocker": blocker.info.backend_pid,
                    "contenders": edges,
                    "status": result[0],
                }
            )
        assert sql("select count(*) from api_keys") == before
        sql("update users set disabled_at=null where id=%s", (actor,))
        sql(
            "insert into instance_admins(user_id) values(%s) on conflict do nothing",
            (OWNER,),
        )
    key_receipts["live_session_disable_and_admin_role_races"] = key_races
    race = sign_in(user="provisioned", user_id=target)
    payload = json.dumps({"name": "After logout", "libraries": key_scope}).encode()
    before = sql("select count(*) from api_keys")
    with contextlib.closing(
        http.client.HTTPConnection("127.0.0.1", 8189, timeout=20)
    ) as client:
        with connect() as blocker:
            blocker.execute(
                "select id from library where id=%s for update", (created["libraryID"],)
            )
            client.putrequest("POST", "/v1/me/keys")
            client.putheader("Xotero-Client", "1")
            client.putheader("Content-Length", str(len(payload)))
            client.putheader("Content-Type", "application/json")
            for name, value in presented(race):
                client.putheader(name, value)
            client.endheaders()
            wait_edge(blocker.info.backend_pid)
            admission_pid = sql(
                "select pid from pg_stat_activity where %s=any(pg_blocking_pids(pid))",
                (blocker.info.backend_pid,),
            )[0][0]
            blocker.commit()
        with connect(autocommit=True) as observer:
            observer.execute(
                """do $$declare deadline timestamptz:=clock_timestamp()+interval '10 seconds';
                begin loop exit when exists(select 1 from pg_stat_activity where pid="""
                + str(admission_pid)
                + """
                and state='idle' and query='COMMIT');
                if clock_timestamp()>deadline then raise exception 'key admission did not commit'; end if;
                perform pg_stat_clear_snapshot(); end loop; end$$"""
            )
        assert sign_out(race) == 204
        client.send(payload)
        response = client.getresponse()
        assert refused((response.status, b"", response.headers)), response.status
        response.read()
    assert sql("select count(*) from api_keys") == before
    key_receipts["supported_logout_between_admission_and_body"] = True
    print("CHECKPOINT16_KEYS " + json.dumps(key_receipts, sort_keys=True), flush=True)

    subprocess.run(
        [
            "curl",
            "--fail-with-body",
            "--silent",
            "--show-error",
            "--max-time",
            "20",
            "--aws-sigv4",
            "aws:amz:us-east-1:s3",
            "--user",
            "rustfsadmin:rustfsadmin",
            "-X",
            "PUT",
            "http://127.0.0.1:9000/xotero",
        ],
        check=True,
    )
    group_receipts = {}
    group_owner = sign_in(user="provisioned", user_id=target)
    status, body, _ = request(
        "POST",
        "/v1/groups",
        group_owner,
        body=new_group("Membership transitions"),
    )
    assert status == 201, (status, body)
    transition_group = json.loads(body)
    transition_path = "/v1/groups/" + str(transition_group["groupID"])
    status, body, _ = request(
        "PUT",
        transition_path + "/members/" + SECOND,
        group_owner,
        body={"role": "member"},
        extra=[("If-Match", '"1"')],
    )
    assert status == 204, ("checkpoint18 supported membership PUT", status, body)
    assert sql(
        "select user_id,role from group_memberships where group_id=%s order by user_id",
        (transition_group["groupID"],),
    ) == sorted([(target, "owner"), (SECOND, "member")])
    transition_gid = transition_group["groupID"]
    transition_lib = transition_group["libraryID"]
    transition_admin = "/v1/admin/groups/" + str(transition_gid)
    transition_member = sign_in(user="second", user_id=SECOND)
    transition_roles = []
    transition_races = []

    for headers, expected in (
        ([], 401),
        (presented(transition_member), 403),
        (presented(FORGED), 401),
    ):
        prebody(
            "PUT",
            transition_path + "/members/" + SECOND,
            [("If-Match", '"2"'), *headers],
            expected,
        )
    transition_races.append(
        {
            "race": "prebody session role and forged token denials",
            "statuses": [401, 403, 401],
        }
    )

    def transition(
        method,
        suffix,
        payload=None,
        session=group_owner,
        expected=204,
        version=None,
        administrative=False,
    ):
        if version is None:
            version = sql("select version from groups where id=%s", (transition_gid,))[
                0
            ][0]
        metadata_before = sql(
            "select version from groups where id=%s", (transition_gid,)
        )[0][0]
        baseline = audit_mark()
        path = (transition_admin if administrative else transition_path) + suffix
        status, body, _ = request(
            method,
            path,
            session,
            body=payload,
            extra=[("If-Match", '"' + str(version) + '"')],
        )
        assert status == expected, (method, path, payload, status, expected, body)
        events = sql(
            """select action::text,outcome::text,subject_user_id,subject_group_id
            from audit_events where occurred_at>%s order by occurred_at""",
            (baseline,),
        )
        assert len(events) == 1 and events[0][3] == transition_gid, events
        metadata_after = sql(
            "select version from groups where id=%s", (transition_gid,)
        )[0][0]
        assert metadata_after in (metadata_before, metadata_before + 1)
        if status != 204:
            assert metadata_after == metadata_before
        expected_subject = None
        if suffix.startswith("/members/"):
            expected_subject = suffix.rsplit("/", 1)[1]
        elif (
            status not in (401, 403, 412)
            and payload is not None
            and set(payload) == {"ownerUserID"}
            and is_id(payload["ownerUserID"])
        ):
            expected_subject = payload["ownerUserID"]
        expected_action = (
            "groups.transfer-owner"
            if suffix == "/owner"
            else ("groups.set-member" if method == "PUT" else "groups.remove-member")
        )
        expected_outcome = (
            "denied"
            if status != 204
            else ("noop" if metadata_after == metadata_before else "success")
        )
        assert events[0] == (
            expected_action,
            expected_outcome,
            expected_subject,
            transition_gid,
        ), events
        transition_roles.append(
            {
                "method": method,
                "path": path,
                "status": status,
                "audit": events[0],
                "metadata": sql(
                    "select version from groups where id=%s", (transition_gid,)
                )[0][0],
            }
        )
        return status

    for payload in (
        {"role": {"admin": None}},
        {"role": {"member": None}},
        {},
        {"role": None},
        {"role": "owner"},
        {"role": "ADMIN"},
        {"role": "member", "extra": True},
    ):
        transition("PUT", "/members/" + SECOND, payload, expected=400)
    for payload in (
        {},
        {"ownerUserID": None},
        {"ownerUserID": 0},
        {"ownerUserID": True},
        {"ownerUserID": 202},
        {"ownerUserID": "202"},
        {"ownerUserID": SECOND.upper()},
        {"ownerUserID": SECOND, "role": "owner"},
    ):
        transition("POST", "/owner", payload, expected=400)
    transition("DELETE", "/members/" + SECOND, {}, expected=413)
    transition("PUT", "/members/" + SECOND, {"role": "member"})
    assert sql("select version from groups where id=%s", (transition_gid,)) == [(2,)]
    transition("PUT", "/members/" + SECOND, {"role": "admin"}, version=1, expected=412)
    transition("PUT", "/members/" + str(target), {"role": "admin"}, expected=409)
    transition("DELETE", "/members/" + str(target), expected=409)
    transition("POST", "/owner", {"ownerUserID": target})
    transition("POST", "/owner", {"ownerUserID": OWNER}, expected=409)
    transition("PUT", "/members/" + ABSENT, {"role": "member"}, expected=404)
    transition("POST", "/owner", {"ownerUserID": ABSENT}, expected=404)
    for method, suffix, payload in (
        ("PUT", "/members/" + OWNER, {"role": "member"}),
        ("DELETE", "/members/" + str(target), None),
        ("POST", "/owner", {"ownerUserID": SECOND}),
    ):
        transition(method, suffix, payload, transition_member, expected=403)
        transition(method, suffix, payload, operator, expected=403)
    transition("PUT", "/members/" + SECOND, {"role": "admin"})
    transition(
        "PUT",
        "/members/" + OWNER,
        {"role": "member"},
        transition_member,
        expected=403,
    )
    transition(
        "POST",
        "/owner",
        {"ownerUserID": SECOND},
        transition_member,
        expected=403,
    )
    transition(
        "DELETE",
        "/members/" + str(target),
        session=transition_member,
        expected=403,
    )
    sql("update users set disabled_at=clock_timestamp() where id=%s", (SECOND,))
    transition("PUT", "/members/" + SECOND, {"role": "member"}, expected=409)
    transition("POST", "/owner", {"ownerUserID": SECOND}, expected=409)
    sql("update users set disabled_at=null where id=%s", (SECOND,))
    transition("POST", "/owner", {"ownerUserID": SECOND})
    assert sql("select owner_user_id from groups where id=%s", (transition_gid,)) == [
        (SECOND,)
    ]
    assert sql(
        "select user_id,role from group_memberships where group_id=%s order by user_id",
        (transition_gid,),
    ) == sorted([(target, "admin"), (SECOND, "owner")])
    transition("DELETE", "/members/" + SECOND, expected=403)
    transition("POST", "/owner", {"ownerUserID": target}, operator, administrative=True)
    transition(
        "PUT", "/members/" + SECOND, {"role": "member"}, operator, administrative=True
    )
    transition("DELETE", "/members/" + OWNER)
    transition(
        "PUT", "/members/" + OWNER, {"role": "member"}, operator, administrative=True
    )
    transition("DELETE", "/members/" + OWNER, session=operator, administrative=True)

    before = sql("select version from groups where id=%s", (transition_gid,))
    with connect(autocommit=True) as ddl:
        ddl.execute("""create function checkpoint18_audit_fail() returns trigger language plpgsql as
            $$begin raise exception 'private-transition-audit-failure'; end$$""")
        ddl.execute(
            "create trigger checkpoint18_audit_fail before insert on audit_events for each row execute function checkpoint18_audit_fail()"
        )
    assert (
        request(
            "POST",
            transition_path + "/owner",
            group_owner,
            body={"ownerUserID": SECOND},
            extra=[("If-Match", '"' + str(before[0][0]) + '"')],
        )[0]
        == 500
    )
    assert sql("select version from groups where id=%s", (transition_gid,)) == before
    assert sql("select owner_user_id from groups where id=%s", (transition_gid,)) == [
        (target,)
    ]
    with connect(autocommit=True) as ddl:
        ddl.execute("drop trigger checkpoint18_audit_fail on audit_events")
        ddl.execute("drop function checkpoint18_audit_fail()")
    secrets.append("private-transition-audit-failure")

    version = before[0][0]
    race_audit = audit_mark()
    with (
        concurrent.futures.ThreadPoolExecutor(max_workers=2) as executor,
        connect() as blocker,
    ):
        blocker.execute(
            "select id from library where id=%s for update", (transition_lib,)
        )
        futures = [
            executor.submit(
                request,
                "POST",
                transition_path + "/owner",
                group_owner,
                body={"ownerUserID": SECOND},
                extra=[("If-Match", '"' + str(version) + '"')],
            ),
            executor.submit(
                request,
                "DELETE",
                transition_path + "/members/" + SECOND,
                group_owner,
                extra=[("If-Match", '"' + str(version) + '"')],
            ),
        ]
        graph = f"""with recursive waiters(pid) as (
                select pid from pg_stat_activity where {blocker.info.backend_pid}=any(pg_blocking_pids(pid))
                union select a.pid from pg_stat_activity a join waiters w
                    on w.pid=any(pg_blocking_pids(a.pid))
                ) select a.pid,pg_blocking_pids(a.pid),a.query,a.wait_event_type
                from pg_stat_activity a join waiters w on a.pid=w.pid
                where a.datname=current_database()"""
        try:
            with connect(autocommit=True) as observer:
                observer.execute(
                    """do $$declare deadline timestamptz:=clock_timestamp()+interval '10 seconds';
                        begin loop
                        exit when (select count(*) from ("""
                    + graph
                    + """) edges
                            where query='select id from library where id=$1 for update' and wait_event_type='Lock')=1;
                        if clock_timestamp()>deadline then raise exception 'missing the transition library waiter'; end if;
                        perform pg_stat_clear_snapshot();
                        end loop; end$$"""
                )
        finally:
            transition_edges = sql(graph)
            print(
                "CHECKPOINT18_LOCK_GRAPH "
                + json.dumps(
                    {
                        "blocker": blocker.info.backend_pid,
                        "library": transition_lib,
                        "edges": transition_edges,
                    }
                ),
                flush=True,
            )
        time.sleep(0.3)
        assert not any(future.done() for future in futures), futures
        transition_edges = sql(graph)
        assert len(transition_edges) == 1, transition_edges
        blocker.commit()
        statuses = [future.result(timeout=25)[0] for future in futures]
    assert statuses.count(204) == 1 and all(
        status in (204, 409, 412, 403) for status in statuses
    ), statuses
    assert sql("select version from groups where id=%s", (transition_gid,)) == [
        (version + 1,)
    ]
    race_events = sql(
        """select action::text,outcome::text,subject_user_id,subject_group_id
        from audit_events where occurred_at>%s order by occurred_at""",
        (race_audit,),
    )
    assert len(race_events) == 2 and sorted(row[1] for row in race_events) == [
        "denied",
        "success",
    ], race_events
    assert sql(
        """select count(*) from groups g join group_memberships m on m.group_id=g.id
        and m.user_id=g.owner_user_id and m.role='owner' join users u on u.id=m.user_id
        and u.disabled_at is null where g.id=%s""",
        (transition_gid,),
    ) == [(1,)]
    transition_races.append(
        {
            "race": "transfer versus removal",
            "statuses": statuses,
            "enabled_owners": 1,
            "edges": transition_edges,
            "audit": race_events,
            "metadata": version + 1,
        }
    )
    if sql("select owner_user_id from groups where id=%s", (transition_gid,)) == [
        (SECOND,)
    ]:
        transition(
            "POST", "/owner", {"ownerUserID": target}, operator, administrative=True
        )
    transition("PUT", "/members/" + SECOND, {"role": "member"})

    for method, suffix, payload in (
        ("PUT", "/members/" + SECOND, {"role": "admin"}),
        ("POST", "/owner", {"ownerUserID": SECOND}),
    ):
        version = sql("select version from groups where id=%s", (transition_gid,))[0][0]
        with (
            concurrent.futures.ThreadPoolExecutor(max_workers=1) as executor,
            connect() as blocker,
        ):
            blocker.execute("select id from users where id=%s for update", (SECOND,))
            future = executor.submit(
                request,
                method,
                transition_path + suffix,
                group_owner,
                body=payload,
                extra=[("If-Match", '"' + str(version) + '"')],
            )
            wait_edge(blocker.info.backend_pid)
            blocker.execute(
                "update users set disabled_at=clock_timestamp() where id=%s", (SECOND,)
            )
            blocker.commit()
            assert future.result(timeout=25)[0] == 409
        sql("update users set disabled_at=null where id=%s", (SECOND,))
        transition_races.append(
            {"race": "target disablement", "method": method, "status": 409}
        )

    explicit18 = mint(
        [
            {"library": second_library, "write": False, "files": False},
            {"library": transition_lib, "write": True, "files": True},
            {"library": key_group_library, "write": True, "files": True},
        ],
        session=transition_member,
    )
    grants = """select library_id,write,files from api_key_libraries
        where api_key_id=%s order by library_id"""
    granted = sql(grants, (explicit18["id"],))
    reach18 = reached(explicit18["token"])
    assert {library["id"] for library in reach18} == {
        second_library,
        transition_lib,
        key_group_library,
    }
    transition("DELETE", "/members/" + SECOND)
    assert sql(grants, (explicit18["id"],)) == granted
    assert reached(explicit18["token"]) == [
        library for library in reach18 if library["id"] != transition_lib
    ]
    assert sql("select revoked_at from api_keys where id=%s", (explicit18["id"],)) == [
        (None,)
    ]
    transition("PUT", "/members/" + SECOND, {"role": "member"})
    assert sql(grants, (explicit18["id"],)) == granted
    assert reached(explicit18["token"]) == reach18

    race_owner = sign_in(user="provisioned", user_id=target)
    version = sql("select version from groups where id=%s", (transition_gid,))[0][0]
    payload = b'{"role":"admin"}'
    with socket.create_connection(("127.0.0.1", 8189), timeout=20) as stream:
        stream.sendall(
            (
                f"PUT {transition_path}/members/{SECOND} HTTP/1.1\r\nHost: localhost\r\n"
                "Xotero-Client: 1\r\n"
                + "".join(
                    f"{name}: {value}\r\n" for name, value in presented(race_owner)
                )
                + f'If-Match: "{version}"\r\n'
                f"Content-Type: application/json\r\nContent-Length: {len(payload)}\r\n"
                "Expect: 100-continue\r\nConnection: close\r\n\r\n"
            ).encode()
        )
        interim = b""
        while not interim.endswith(b"\r\n\r\n"):
            chunk = stream.recv(1)
            assert chunk, "connection ended before management admission"
            interim += chunk
        assert interim.startswith(b"HTTP/1.1 100 "), interim
        with connect() as blocker:
            blocker.execute(*end_session(race_owner))
            stream.sendall(payload)
            wait_edge(blocker.info.backend_pid)
            blocker.commit()
        response = http.client.HTTPResponse(stream)
        response.begin()
        assert refused((response.status, b"", response.headers)), response.status
        response.read()
    assert sql(
        "select role from group_memberships where group_id=%s and user_id=%s",
        (transition_gid, SECOND),
    ) == [("member",)]
    assert sql("select version from groups where id=%s", (transition_gid,)) == [
        (version,)
    ]
    transition_races.append(
        {
            "race": "session revoked during postbody session wait",
            "admission": 100,
            "status": 401,
        }
    )

    version = sql("select version from groups where id=%s", (transition_gid,))[0][0]
    with (
        concurrent.futures.ThreadPoolExecutor(max_workers=1) as executor,
        connect() as blocker,
    ):
        blocker.execute(
            "select user_id from group_memberships where group_id=%s and user_id=%s for update",
            (transition_gid, SECOND),
        )
        future = executor.submit(
            request,
            "PUT",
            transition_path + "/members/" + SECOND,
            group_owner,
            body={"role": "admin"},
            extra=[("If-Match", '"' + str(version) + '"')],
        )
        wait_edge(blocker.info.backend_pid)
        blocked = sql(
            "select pid from pg_stat_activity where %s=any(pg_blocking_pids(pid))",
            (blocker.info.backend_pid,),
        )
        assert len(blocked) == 1, blocked
        assert sql("select pg_cancel_backend(%s)", (blocked[0][0],)) == [(True,)]
        assert future.result(timeout=25)[0] == 503
        blocker.commit()
    assert sql(
        "select role from group_memberships where group_id=%s and user_id=%s",
        (transition_gid, SECOND),
    ) == [("member",)]
    assert sql("select version from groups where id=%s", (transition_gid,)) == [
        (version,)
    ]
    transition("PUT", "/members/" + SECOND, {"role": "admin"}, version=version)
    transition_races.append(
        {
            "race": "cancel exact blocked backend then resume",
            "backend": blocked[0][0],
            "cancelled": 500,
            "retry": 204,
            "partial_mutation": False,
        }
    )

    group_receipts["owner_admin_member_transitions_and_races"] = True
    print(
        "CHECKPOINT18_ROLES " + json.dumps(transition_roles, sort_keys=True), flush=True
    )
    print(
        "CHECKPOINT18_RACES " + json.dumps(transition_races, sort_keys=True), flush=True
    )
    version = sql("select version from groups where id=%s", (transition_gid,))[0][0]
    assert (
        request(
            "DELETE",
            transition_path,
            group_owner,
            extra=[("If-Match", '"' + str(version) + '"')],
        )[0]
        == 204
    )
    status, body, headers = request(
        "POST",
        "/v1/groups",
        group_owner,
        body=new_group("Managed private group"),
    )
    assert status == 201, ("checkpoint17 supported group create", status, body)
    managed_group = json.loads(body)
    assert set(managed_group) == {"groupID", "libraryID"}
    assert is_id(managed_group["groupID"]) and is_id(managed_group["libraryID"])
    gid = managed_group["groupID"]
    glib = managed_group["libraryID"]
    group_path = "/v1/groups/" + str(gid)
    group_admin_path = "/v1/admin/groups/" + str(gid)

    def group_api(
        method,
        path=group_path,
        payload=None,
        session=group_owner,
        version=1,
    ):
        extra = [] if version is None else [("If-Match", '"' + str(version) + '"')]
        return request(method, path, session, body=payload, extra=extra)

    status, body, headers = group_api("GET")
    assert status == 200 and headers["ETag"] == '"1"'
    metadata = json.loads(body)
    assert metadata == {
        "groupID": gid,
        "libraryID": glib,
        "ownerUserID": target,
        "version": 1,
        "name": "Managed private group",
        "description": "",
        "url": "",
        "libraryEditing": "members",
        "fileEditing": "members",
    }
    assert sql(
        "select user_id,role from group_memberships where group_id=%s", (gid,)
    ) == [(target, "owner")]
    assert sql("select kind from library where id=%s", (glib,)) == [("group",)]
    assert group_api("GET", group_admin_path, session=operator)[0] == 200
    assert group_api("GET", session=operator)[0] == 403
    assert (
        group_api("PATCH", payload={"name": "No role elevation"}, session=operator)[0]
        == 403
    )
    assert group_api("DELETE", session=operator)[0] == 403
    assert request("GET", "/v1/groups", group_owner)[0] == 200
    assert request("GET", "/v1/groups", extra=keyed(stronger["token"]))[0] == 403
    assert (
        group_api("PATCH", payload={"name": "No precondition"}, version=None)[0] == 428
    )
    for condition in ("1", "*", 'W/"1"', '"0"', '"-1"', '"1", "2"'):
        assert (
            request(
                "PATCH",
                group_path,
                group_owner,
                body={"name": "Malformed"},
                extra=[("If-Match", condition)],
            )[0]
            == 400
        )
    for payload in (
        {},
        {"name": None},
        {"name": " "},
        {"ownerUserID": OWNER},
        {"members": [OWNER]},
        {"libraryReading": "all"},
        {"type": "PublicOpen"},
        {"libraryEditing": "none"},
        {"fileEditing": "all"},
        {"url": None},
    ):
        assert group_api("PATCH", payload=payload)[0] == 400, payload
    assert (
        group_api(
            "PATCH",
            payload={
                "description": "Policy description",
                "url": "https://example.test/group",
                "libraryEditing": "admins",
                "fileEditing": "admins",
            },
        )[0]
        == 204
    )
    assert group_api("PATCH", payload={"name": "Stale"})[0] == 412
    assert group_api("PATCH", payload={"fileEditing": "admins"}, version=2)[0] == 204
    assert sql("select version from groups where id=%s", (gid,)) == [(2,)]
    group_receipts["supported_create_strict_metadata_versions_no_elevation"] = True

    sql(
        "insert into group_memberships(group_id,user_id,role) values(%s,%s,'member')",
        (gid, SECOND),
    )
    group_member = sign_in(user="second", user_id=SECOND)
    assert group_api("GET", session=group_member)[0] == 200
    assert (
        group_api(
            "PATCH",
            payload={"fileEditing": "members"},
            session=group_member,
            version=2,
        )[0]
        == 403
    )
    assert group_api("DELETE", session=group_member, version=2)[0] == 403
    sql(
        "update group_memberships set role='admin' where group_id=%s and user_id=%s",
        (gid, SECOND),
    )
    assert (
        group_api(
            "PATCH",
            payload={"fileEditing": "members"},
            session=group_member,
            version=2,
        )[0]
        == 204
    )
    assert group_api("DELETE", session=group_member, version=3)[0] == 403
    group_receipts["owner_admin_member_management_matrix"] = True

    with (
        concurrent.futures.ThreadPoolExecutor(max_workers=1) as executor,
        connect() as blocker,
    ):
        blocker.execute("select id from library where id=%s for update", (glib,))
        future = executor.submit(
            group_api,
            "PATCH",
            group_path,
            {"name": "Demoted"},
            group_member,
            3,
        )
        wait_edge(blocker.info.backend_pid)
        blocker.execute(
            "update group_memberships set role='member' where group_id=%s and user_id=%s",
            (gid, SECOND),
        )
        blocker.commit()
        assert future.result(timeout=25)[0] == 403
    assert sql("select name,version from groups where id=%s", (gid,)) == [
        ("Managed private group", 3)
    ]
    group_receipts["role_demotion_after_observed_library_wait"] = True

    with connect(autocommit=True) as ddl:
        ddl.execute("""create function checkpoint17_audit_fail() returns trigger language plpgsql as
            $$begin if new.action::text like 'groups.%' then
            raise exception 'private-group-audit-failure'; end if; return new; end$$""")
        ddl.execute(
            "create trigger checkpoint17_audit_fail before insert on audit_events for each row execute function checkpoint17_audit_fail()"
        )
    before = (sql("select count(*) from library"), sql("select count(*) from groups"))
    assert group_api("PATCH", payload={"name": "Rollback"}, version=3)[0] == 500
    assert group_api("POST", "/v1/groups", new_group("Rollback create"))[0] == 500
    assert (
        sql("select count(*) from library"),
        sql("select count(*) from groups"),
    ) == before
    assert sql("select name,version from groups where id=%s", (gid,)) == [
        ("Managed private group", 3)
    ]
    with connect(autocommit=True) as ddl:
        ddl.execute("drop trigger checkpoint17_audit_fail on audit_events")
        ddl.execute("drop function checkpoint17_audit_fail()")
    secrets.append("private-group-audit-failure")
    group_receipts["audit_failure_rolls_back_metadata_and_allocation"] = True
    assert (
        group_api("POST", "/v1/admin/groups", new_group("Missing owner"), operator)[
            0
        ]
        == 400
    )
    for owner, status in ((DISABLED, 409), (ABSENT, 404)):
        assert (
            group_api(
                "POST",
                "/v1/admin/groups",
                new_group("Invalid owner", ownerUserID=owner),
                operator,
            )[0]
            == status
        )
    status, body, _ = group_api(
        "POST",
        "/v1/admin/groups",
        new_group("Allocated by operator", ownerUserID=SECOND),
        operator,
    )
    assert status == 201, (status, body)
    allocated = json.loads(body)
    assert set(allocated) == {"groupID", "libraryID"}, allocated
    assert is_id(allocated["groupID"]) and is_id(allocated["libraryID"]), allocated
    assert sql("select library_id,name from groups where id=%s", (KEY_GROUP,)) == [
        (key_group_library, "Key scope fixture")
    ]
    admin_groups = "/v1/admin/groups"
    assert request("GET", admin_groups, group_member)[0] == 403
    status, body, headers = request("GET", admin_groups, operator)
    assert status == 200 and headers["Content-Type"] == "application/json"
    assert headers["Cache-Control"] == "no-store"
    groups = json.loads(body)
    assert isinstance(groups, list) and len(groups) == 3, groups
    assert headers["Total-Results"] == str(len(groups))
    assert [group["groupID"] for group in groups] == [
        KEY_GROUP,
        gid,
        allocated["groupID"],
    ]
    allocated_metadata = {
        **allocated,
        "ownerUserID": SECOND,
        "version": 1,
        "name": "Allocated by operator",
        "description": "",
        "url": "",
        "libraryEditing": "members",
        "fileEditing": "members",
    }
    assert allocated_metadata in groups, groups
    group_receipts["admin_group_list_metadata"] = True

    allocated_path = admin_groups + "/" + allocated["groupID"]
    status, body, headers = request("GET", allocated_path, operator)
    assert status == 200 and json.loads(body) == allocated_metadata
    etag = headers["ETag"]
    assert etag == '"1"'
    group_patch = {
        "name": "Research group",
        "libraryEditing": "admins",
        "fileEditing": "admins",
    }
    for session, condition, expected in (
        (group_member, etag, 403),
        (operator, "1", 400),
        (operator, etag, 204),
    ):
        status, body, headers = request(
            "PATCH",
            allocated_path,
            session,
            extra=[("If-Match", condition)],
            body=group_patch,
        )
        assert status == expected, (condition, status, body)
        assert headers["Cache-Control"] == "no-store"
        if expected == 204:
            assert body == b""
    status, body, headers = request("GET", allocated_path, operator)
    assert status == 200 and headers["ETag"] == '"2"'
    assert json.loads(body) == {**allocated_metadata, **group_patch, "version": 2}
    group_receipts["admin_group_patch_etag"] = True

    assert group_api("DELETE", allocated_path, session=operator, version=2)[0] == 204
    group_receipts["admin_create_enabled_owner"] = True

    for headers, expected in (
        ([], 401),
        (presented(group_member), 403),
        (presented(FORGED), 401),
    ):
        prebody("PATCH", group_path, [("If-Match", '"3"'), *headers], expected)
    group_receipts["prebody_session_role_forged_token"] = True

    sql(
        "update group_memberships set role='admin' where group_id=%s and user_id=%s",
        (gid, SECOND),
    )
    payload = json.dumps({"name": "After demotion"}).encode()
    with contextlib.closing(
        http.client.HTTPConnection("127.0.0.1", 8189, timeout=20)
    ) as client:
        with connect() as blocker:
            blocker.execute("select id from library where id=%s for update", (glib,))
            client.putrequest("PATCH", group_path)
            client.putheader("Xotero-Client", "1")
            client.putheader("Content-Length", str(len(payload)))
            client.putheader("If-Match", '"3"')
            for name, value in presented(group_member):
                client.putheader(name, value)
            client.endheaders()
            wait_edge(blocker.info.backend_pid)
            admission_pid = sql(
                "select pid from pg_stat_activity where %s=any(pg_blocking_pids(pid))",
                (blocker.info.backend_pid,),
            )[0][0]
            blocker.commit()
        with connect(autocommit=True) as observer:
            observer.execute(
                """do $$declare deadline timestamptz:=clock_timestamp()+interval '10 seconds';
                begin loop exit when exists(select 1 from pg_stat_activity where pid="""
                + str(admission_pid)
                + """
                and state='idle' and query='COMMIT');
                if clock_timestamp()>deadline then raise exception 'group admission did not commit'; end if;
                perform pg_stat_clear_snapshot(); end loop; end$$"""
            )
        sql(
            "update group_memberships set role='member' where group_id=%s and user_id=%s",
            (gid, SECOND),
        )
        client.send(payload)
        response = client.getresponse()
        assert response.status == 403, response.status
        response.read()
    assert sql("select name,version from groups where id=%s", (gid,)) == [
        ("Managed private group", 3)
    ]
    group_receipts["role_demotion_between_admission_and_body"] = True

    spare_library = sql("insert into library(kind) values('group') returning id")[0][0]
    for mutation, expected in (
        ("owner_disabled", 409),
        ("library_binding", 409),
        ("version", 412),
    ):
        with (
            concurrent.futures.ThreadPoolExecutor(max_workers=1) as executor,
            connect() as blocker,
        ):
            blocker.execute("select id from library where id=%s for update", (glib,))
            future = executor.submit(
                group_api,
                "PATCH",
                group_admin_path,
                {"name": "Wait loser"},
                operator,
                3,
            )
            wait_edge(blocker.info.backend_pid)
            match mutation:
                case "owner_disabled":
                    blocker.execute(
                        "update users set disabled_at=clock_timestamp() where id=%s",
                        (target,),
                    )
                case "library_binding":
                    blocker.execute(
                        "update groups set library_id=%s where id=%s",
                        (spare_library, gid),
                    )
                case "version":
                    blocker.execute("update groups set version=4 where id=%s", (gid,))
            blocker.commit()
            result = future.result(timeout=25)
            assert result[0] == expected, (mutation, result)
        sql("update users set disabled_at=null where id=%s", (target,))
        sql("update groups set library_id=%s,version=3 where id=%s", (glib, gid))
    sql("delete from library where id=%s", (spare_library,))
    group_receipts["postwait_owner_library_version_original_binding"] = True

    with (
        concurrent.futures.ThreadPoolExecutor(max_workers=1) as executor,
        connect() as blocker,
    ):
        blocker.execute("select id from users where id=%s for update", (SECOND,))
        future = executor.submit(
            group_api,
            "POST",
            "/v1/admin/groups",
            new_group("Disabled create contender", ownerUserID=SECOND),
            operator,
        )
        wait_edge(blocker.info.backend_pid)
        blocker.execute(
            "update users set disabled_at=clock_timestamp() where id=%s", (SECOND,)
        )
        blocker.commit()
        assert future.result(timeout=25)[0] == 409
    assert sql("select id from groups where name='Disabled create contender'") == []
    sql("update users set disabled_at=null where id=%s", (SECOND,))
    group_receipts["disabled_owner_create_after_observed_user_wait"] = True

    assert (
        group_api(
            "PATCH",
            payload={"libraryEditing": "members", "fileEditing": "members"},
            version=3,
        )[0]
        == 204
    )
    individual_key = mint(
        [{"library": glib, "write": True, "files": True}], session=group_member
    )
    sql(
        "insert into group_memberships(group_id,user_id,role) values(%s,%s,'member')",
        (KEY_GROUP, target),
    )
    mixed_key = mint(
        [
            {"library": glib, "write": True, "files": True},
            {"library": key_group_library, "write": False, "files": True},
        ],
        session=group_owner,
    )
    named = "select library_id from api_key_libraries where api_key_id=%s"
    assert sql(named, (individual_key["id"],)) == [(glib,)]
    assert sorted(sql(named, (mixed_key["id"],))) == sorted(
        [(glib,), (key_group_library,)]
    )
    web_owner = sign_in()
    web_member = sign_in(user="second", user_id=SECOND)

    def web_read(path, session=web_member, method="GET", extra=()):
        return request(method, path, session, extra=extra)

    web_receipts = {}
    web_member_key = mint(
        [{"library": second_library, "write": False, "files": True}],
        session=web_member,
    )
    credential = web_member_key["token"]
    personal_reach = {
        "kind": "personal",
        "group": None,
        "role": None,
        "head": 0,
        "write": True,
        "files": True,
        "write_files": True,
    }
    assert reached(credential) == [
        {**personal_reach, "id": second_library, "write": False, "write_files": False}
    ]
    for session, library in ((web_owner, owner_library), (web_member, second_library)):
        status, body, _ = web_read("/v1/libraries", session)
        assert status == 200, status
        own_library = {**personal_reach, "id": library, "role": "owner"}
        assert own_library in json.loads(body)["libraries"], body
        assert credential.encode() not in body
        assert session.access.encode() not in body
    web_receipts["login_session_lists_its_libraries_and_hands_out_no_token"] = True
    assert sign_out(web_owner) == 204
    assert refused(web_read("/v1/libraries", web_owner))
    expired = sign_in(user="second", user_id=SECOND)
    sql(*expire_session(expired))
    assert refused(web_read("/v1/libraries", expired))
    print(
        "LOGIN_SESSION_DATA_API " + json.dumps(web_receipts, sort_keys=True),
        flush=True,
    )

    registered_blob = "ab" * 32
    sql(
        """insert into files(size,library_id,attachment_id,sha256,content_type)
        values(1,%s,gen_random_uuid(),%s,'text/plain')""",
        (glib, registered_blob),
    )
    with (
        concurrent.futures.ThreadPoolExecutor(max_workers=1) as executor,
        connect() as blocker,
    ):
        blocker.execute(
            "select pg_advisory_xact_lock(1481593922,hashtext(%s))",
            (registered_blob,),
        )
        deletion = executor.submit(
            group_api, "DELETE", group_path, None, group_owner, 4
        )
        wait_edge(blocker.info.backend_pid)
        blocker.commit()
        assert deletion.result(timeout=25)[0] == 204
    assert group_api("GET")[0] == 404
    assert sql("select id from library where id=%s", (glib,)) == []
    assert sql("select user_id from group_memberships where group_id=%s", (gid,)) == []
    assert sql(named, (individual_key["id"],)) == []
    assert sql(named, (mixed_key["id"],)) == [(key_group_library,)]
    assert reached(individual_key["token"]) == []
    assert [library["id"] for library in reached(mixed_key["token"])] == [
        key_group_library
    ]
    assert sql(
        """select not_before>clock_timestamp()+interval '60 seconds' from blob_retirements
        where blob_key=%s""",
        (registered_blob,),
    ) == [(True,)]
    sql(
        "update blob_retirements set not_before=clock_timestamp()-interval '1 second' where blob_key=%s",
        (registered_blob,),
    )
    cleanup = subprocess.run(
        ["xotero", "maintenance", "gc", "--once"],
        check=False,
        env=environment,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        timeout=30,
    )
    assert cleanup.returncode == 0, cleanup.stdout
    assert (
        sql(
            "select blob_key from blob_retirements where blob_key=%s",
            (registered_blob,),
        )
        == []
    )
    print(
        "CHECKPOINT17_GROUPS " + json.dumps(group_receipts, sort_keys=True), flush=True
    )

    def admin(method, path, payload=None, session=operator):
        return request(method, path, session, body=payload)

    assert request("GET", "/v1/admin/users", extra=keyed(preserved_key))[0] == 403
    assert admin("GET", "/v1/admin/users", session=ordinary)[0] == 403
    status, body, headers = admin("GET", "/v1/admin/users")
    assert status == 200 and headers["Cache-Control"] == "no-store"
    listed = json.loads(body)
    assert all(
        set(row)
        == {
            "userID",
            "libraryID",
            "username",
            "displayName",
            "disabled",
            "instanceAdmin",
        }
        for row in listed
    )
    assert (
        next(row for row in listed if row["userID"] == target)["libraryID"]
        == created["libraryID"]
    )
    assert admin("PATCH", target_path, {"displayName": "Renamed"})[0] == 204
    assert sql("select display_name from users where id=%s", (target,)) == [
        ("Renamed",)
    ]
    for path, payload in (
        (target_path, {}),
        (target_path, {"displayName": None}),
        (target_path, {"disabled": "true"}),
        (target_path, {"displayName": " "}),
        (target_path, {"unknown": True}),
        (target_path, {"disabled": None}),
    ):
        assert admin("PATCH", path, payload)[0] == 400, (path, payload)
    assert (
        admin(
            "PUT", target_path + "/instance-admin", {"enabled": True, "unexpected": 1}
        )[0]
        == 400
    )
    assert (
        admin("POST", target_path + "/identities", {"issuer": "", "subject": "valid"})[
            0
        ]
        == 400
    )
    for malformed in ("not-an-id", "101"):
        assert (
            admin("PATCH", "/v1/admin/users/" + malformed, {"disabled": True})[0]
            == 400
        )
    assert admin("PATCH", "/v1/admin/users/" + ABSENT, {"disabled": True})[0] == 404
    assert (
        admin(
            "POST",
            target_path + "/identities",
            {"issuer": "https://id.example.test", "subject": "owner"},
        )[0]
        == 409
    )
    assert sql("select user_id from external_identities where subject='owner'") == [
        (OWNER,)
    ]
    assert admin("POST", target_path + "/identities", extra_identity)[0] == 204
    assert admin("POST", target_path + "/identities", extra_identity)[0] == 204
    assert admin("DELETE", target_path + "/identities", extra_identity)[0] == 204
    assert admin("DELETE", target_path + "/identities", extra_identity)[0] == 204
    keyless_identity = {"issuer": "https://id.example.test", "subject": "keyless"}
    keyless = sql(
        """with l as (insert into library(kind) values('personal') returning id),
        u as (insert into users(username,display_name) values('keyless','Keyless') returning id),
        p as (insert into personal_libraries(user_id,library_id)
              select u.id,l.id from u,l returning user_id)
        select user_id from p"""
    )[0][0]
    keyless_path = "/v1/admin/users/" + str(keyless)
    assert admin("POST", keyless_path + "/identities", keyless_identity)[0] == 204
    assert admin("PUT", keyless_path + "/instance-admin", {"enabled": True})[0] == 409
    admin_receipts["strict_contract_exact_mapping_conflict_atomic_create"] = True

    assert admin("PUT", target_path + "/instance-admin", {"enabled": True})[0] == 204
    assert admin("GET", "/v1/admin/users", session=ordinary)[0] == 200
    issued_key = mint(key_scope, name="Provisioned reader")["token"]
    assert request("GET", "/v1/libraries", extra=keyed(issued_key))[0] == 200
    assert admin("PUT", target_path + "/instance-admin", {"enabled": False})[0] == 204
    assert admin("GET", "/v1/admin/users", session=ordinary)[0] == 403
    assert (
        admin(
            "PUT",
            "/v1/admin/users/" + OWNER + "/instance-admin",
            {"enabled": False},
        )[0]
        == 409
    )
    owner_identity = {"issuer": "https://id.example.test", "subject": "owner"}
    assert (
        admin("DELETE", "/v1/admin/users/" + OWNER + "/identities", owner_identity)[
            0
        ]
        == 204
    )
    assert admin("GET", "/v1/admin/users")[0] == 200
    assert admin("PATCH", "/v1/admin/users/" + OWNER, {"disabled": True})[0] == 409
    assert (
        admin("POST", "/v1/admin/users/" + OWNER + "/identities", owner_identity)[0]
        == 204
    )
    admin_receipts["role_live_no_private_read_elevation_final_admin"] = True

    def session_status(session):
        return admin("GET", "/v1/admin/users", session=session)[0]

    def session_revoked(session):
        return sql(
            "select revoked_at is not null from sessions where access_hash=%s",
            (access_hash(session),),
        ) == [(True,)]

    disabled = sign_in(user="provisioned", user_id=target)
    assert session_status(disabled) == 403
    assert admin("PATCH", target_path, {"disabled": True})[0] == 204
    assert admin("PATCH", target_path, {"disabled": False})[0] == 204
    assert refused(admin("GET", "/v1/admin/users", session=disabled))
    assert session_revoked(disabled)
    assert admin("PATCH", keyless_path, {"disabled": True})[0] == 204
    assert admin("PATCH", keyless_path, {"disabled": False})[0] == 409
    assert admin("PUT", keyless_path + "/instance-admin", {"enabled": True})[0] == 409
    assert admin("DELETE", keyless_path + "/identities", keyless_identity)[0] == 204
    assert admin("POST", keyless_path + "/identities", keyless_identity)[0] == 204
    assert admin("PATCH", keyless_path, {"disabled": False})[0] == 409
    set_password("keyless", database_url)
    assert admin("PATCH", keyless_path, {"disabled": False})[0] == 204
    assert request("GET", "/v1/libraries", extra=keyed(issued_key))[0] == 401
    assert sql(
        """select count(*) from api_keys
        where user_id=%s and revoked_at is null""",
        (target,),
    ) == [(0,)]

    probe_identity = {"issuer": "https://id.example.test", "subject": "relink-probe"}
    unlinked = sign_in(user="provisioned", user_id=target)
    assert session_status(unlinked) == 403
    assert admin("POST", target_path + "/identities", probe_identity)[0] == 204
    assert admin("DELETE", target_path + "/identities", identity)[0] == 204
    assert admin("POST", target_path + "/identities", identity)[0] == 204
    assert admin("DELETE", target_path + "/identities", probe_identity)[0] == 204
    assert session_status(unlinked) == 403
    assert not session_revoked(unlinked)
    admin_receipts["disable_revokes_and_unlink_keeps_login_sessions"] = True
    ordinary = sign_in(user="provisioned", user_id=target)
    owned_library = sql("insert into library(kind) values('group') returning id")[0][0]
    with connect() as fixture:
        fixture.execute(
            """insert into groups(id,library_id,owner_user_id,name)
            values(%s,%s,%s,'Owned group')""",
            (OWNED_GROUP, owned_library, target),
        )
        fixture.execute(
            """insert into group_memberships(group_id,user_id,role)
            values(%s,%s,'owner'),(%s,%s,'admin')""",
            (OWNED_GROUP, target, OWNED_GROUP, SECOND),
        )
    group_admin = sign_in(user="second", user_id=SECOND)
    assert admin("GET", "/v1/admin/users", session=group_admin)[0] == 403
    assert (
        admin(
            "PATCH", target_path, {"disabled": True, "displayName": "Must not commit"}
        )[0]
        == 409
    )
    assert sql("select display_name,disabled_at from users where id=%s", (target,)) == [
        ("Renamed", None)
    ]
    admin_receipts["disabled_cleanup_reenable_policy_group_owner_conflict"] = True

    for headers, expected in (
        ([], 401),
        (presented(ordinary), 403),
        (presented(FORGED), 401),
    ):
        prebody("PATCH", target_path, headers, expected)
    admin_receipts["prebody_admin_role_forged_token"] = True

    for mutation in ("role", "session", "disabled", "expiry"):
        race = sign_in()
        with (
            concurrent.futures.ThreadPoolExecutor(max_workers=1) as executor,
            connect() as blocker,
        ):
            blocker.execute(
                "select id from library where id=%s for update", (owner_library,)
            )
            future = executor.submit(
                admin,
                "PATCH",
                target_path,
                {"displayName": "Stale"},
                race,
            )
            wait_edge(blocker.info.backend_pid)
            match mutation:
                case "role":
                    blocker.execute(
                        "delete from instance_admins where user_id=%s", (OWNER,)
                    )
                case "session":
                    blocker.execute(*end_session(race))
                case "disabled":
                    blocker.execute(
                        "update users set disabled_at=clock_timestamp() where id=%s",
                        (OWNER,),
                    )
                case "expiry":
                    blocker.execute(*expire_session(race))
            blocker.commit()
            result = future.result(timeout=25)
            assert result[0] == 403 if mutation == "role" else refused(result), (
                mutation,
                result,
            )
        assert sql("select display_name from users where id=%s", (target,)) == [
            ("Renamed",)
        ]
        sql(
            "insert into instance_admins(user_id) values(%s) on conflict do nothing",
            (OWNER,),
        )
        sql("update users set disabled_at=null where id=%s", (OWNER,))
    admin_receipts["live_role_session_disabled_expiry_after_wait"] = True

    operator = sign_in()
    assert (
        admin("PUT", target_path + "/instance-admin", {"enabled": True}, operator)[0]
        == 204
    )
    other_admin = sign_in(user="provisioned", user_id=target)
    payload = json.dumps({"displayName": "Stale after body"}).encode()
    with contextlib.closing(
        http.client.HTTPConnection("127.0.0.1", 8189, timeout=20)
    ) as client:
        with connect() as blocker:
            blocker.execute(
                "select id from library where id=%s for update", (owner_library,)
            )
            client.putrequest("PATCH", target_path)
            client.putheader("Xotero-Client", "1")
            client.putheader("Content-Type", "application/json")
            client.putheader("Content-Length", str(len(payload)))
            for name, value in presented(operator):
                client.putheader(name, value)
            client.endheaders()
            wait_edge(blocker.info.backend_pid)
            admission_pid = sql(
                """select pid from pg_stat_activity where %s=any(pg_blocking_pids(pid))""",
                (blocker.info.backend_pid,),
            )[0][0]
            blocker.commit()
        with connect(autocommit=True) as observer:
            observer.execute(
                """do $$declare deadline timestamptz:=clock_timestamp()+interval '10 seconds';
                begin loop exit when exists(select 1 from pg_stat_activity where pid="""
                + str(admission_pid)
                + """
                and state='idle' and query='COMMIT');
                if clock_timestamp()>deadline then raise exception 'admission did not commit'; end if;
                perform pg_stat_clear_snapshot(); end loop; end$$"""
            )
        assert (
            admin(
                "PUT",
                "/v1/admin/users/" + OWNER + "/instance-admin",
                {"enabled": False},
                other_admin,
            )[0]
            == 204
        )
        client.send(payload)
        response = client.getresponse()
        assert response.status == 403, response.status
        response.read()
    assert sql("select display_name from users where id=%s", (target,)) == [
        ("Renamed",)
    ]
    assert (
        admin(
            "PUT",
            "/v1/admin/users/" + OWNER + "/instance-admin",
            {"enabled": True},
            other_admin,
        )[0]
        == 204
    )
    assert (
        admin("PUT", target_path + "/instance-admin", {"enabled": False}, operator)[0]
        == 204
    )
    admin_receipts["supported_demotion_after_admission_before_body_denies"] = True

    correlations = []
    for (
        method,
        path,
        payload,
        session,
        status,
        actor,
        subject,
        action,
        outcome,
    ) in (
        (
            "PATCH",
            target_path,
            {"unknown": 1},
            operator,
            400,
            OWNER,
            target,
            "admin.update-user",
            "denied",
        ),
        (
            "PUT",
            target_path + "/instance-admin",
            {"enabled": True},
            other_admin,
            403,
            target,
            target,
            "admin.set-role",
            "denied",
        ),
        (
            "PATCH",
            target_path,
            {"displayName": "Unknown"},
            None,
            401,
            None,
            target,
            "admin.update-user",
            "denied",
        ),
        (
            "POST",
            target_path + "/identities",
            identity,
            operator,
            204,
            OWNER,
            target,
            "admin.link-identity",
            "noop",
        ),
        (
            "DELETE",
            target_path + "/identities",
            extra_identity,
            operator,
            204,
            OWNER,
            target,
            "authority.unlink-identity",
            "noop",
        ),
        (
            "PATCH",
            "/v1/admin/users/" + ABSENT,
            {"disabled": True},
            operator,
            404,
            OWNER,
            ABSENT,
            "admin.update-user",
            "denied",
        ),
    ):
        baseline = audit_mark()
        assert admin(method, path, payload, session)[0] == status
        events = sql(
            """select actor_user_id,subject_user_id,action::text,outcome::text,request_id::text
            from audit_events where occurred_at>%s order by occurred_at""",
            (baseline,),
        )
        assert len(events) == 1 and events[0][:4] == (
            actor,
            subject,
            action,
            outcome,
        ), events
        correlations.append(events[0][4])
    assert len(set(correlations)) == len(correlations)
    admin_receipts["single_action_audit_verified_attribution_and_correlation"] = True
    with connect(autocommit=True) as ddl:
        ddl.execute("""create function checkpoint15_audit_fail() returns trigger language plpgsql as
            $$begin raise exception 'private-admin-audit-failure'; end$$""")
        ddl.execute(
            "create trigger checkpoint15_audit_fail before insert on audit_events for each row execute function checkpoint15_audit_fail()"
        )
    before = sql("select count(*) from audit_events")
    assert admin("PATCH", target_path, {"displayName": "Rollback"}, operator)[0] == 500
    assert sql("select display_name from users where id=%s", (target,)) == [
        ("Renamed",)
    ]
    assert sql("select count(*) from audit_events") == before
    with connect(autocommit=True) as ddl:
        ddl.execute("drop trigger checkpoint15_audit_fail on audit_events")
        ddl.execute("drop function checkpoint15_audit_fail()")
    secrets.append("private-admin-audit-failure")
    audits = sql("""select action::text,outcome::text,actor_user_id,subject_user_id,
        request_id::text,occurred_at is not null from audit_events where action::text like 'admin.%'""")
    assert any(
        row[:2] == ("admin.update-user", "success") and row[2:4] == (OWNER, target)
        for row in audits
    )
    assert any(row[1] == "noop" for row in audits) and any(
        row[1] == "denied" for row in audits
    )
    assert all(row[4] and row[5] for row in audits)
    assert sql("""select count(*) from audit_events where row_to_json(audit_events)::text
        like '%second-exact-identity%'""") == [(0,)]
    admin_receipts["audit_success_noop_denied_safe_atomic_rollback"] = True
    stored = sql("select row_to_json(s)::text from sessions s")
    assert stored
    for secret in secrets:
        assert all(secret not in row[0] for row in stored)
    admin_receipts["login_sessions_store_token_hashes_only"] = True

    server.send_signal(signal.SIGINT)
    assert server.wait(timeout=15) == 0
    server_log_thread.join(timeout=10)
    assert not server_log_thread.is_alive()
    server.stdout.close()

    bootstrap_database = "checkpoint20_bootstrap"
    bootstrap_url = "postgres://xotero@127.0.0.1/" + bootstrap_database
    subprocess.run(
        ["sudo", "-u", "postgres", "createdb", "-O", "xotero", bootstrap_database],
        check=True,
    )
    subprocess.run(
        ["xotero", "migrate"],
        env=os.environ | {"XOTERO_DATABASE_URL": bootstrap_url},
        check=True,
    )

    def bootstrap_sql(statement, params=None):
        with psycopg.connect(
            host="127.0.0.1",
            user="xotero",
            dbname=bootstrap_database,
            connect_timeout=5,
        ) as connection:
            cursor = connection.execute(statement, params)
            return cursor.fetchall() if cursor.description is not None else []

    assert bootstrap_sql("select count(*) from bootstrap_state") == [(0,)]
    assert bootstrap_sql("select count(*) from users") == [(0,)]

    environment = environment | {
        "XOTERO_DATABASE_URL": bootstrap_url,
        "XOTERO_BIND": "127.0.0.1:8189",
    }
    subprocess.run(
        [
            "xotero",
            "init",
            "--username",
            "owner",
            "--display-name",
            "Owner",
            "--password-file",
            "/dev/stdin",
            "--oidc-issuer",
            "https://id.example.test",
            "--oidc-subject",
            "owner",
        ],
        input=password("owner").encode(),
        env=environment,
        check=True,
    )
    server_output = bytearray()
    server = subprocess.Popen(
        ["xotero", "serve"],
        env=environment,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        bufsize=0,
    )
    assert server.stdout is not None
    with selectors.DefaultSelector() as observer:
        observer.register(server.stdout, selectors.EVENT_READ)
        while True:
            assert observer.select(45), "checkpoint20 bootstrap startup timeout"
            line = server.stdout.readline()
            assert line, server.poll()
            server_output.extend(line)
            if b"xotero listening" in line:
                break
    server_log_thread = threading.Thread(target=drain_server_log, args=(server.stdout,))
    server_log_thread.start()
    registered = bootstrap_sql("select id from users")
    assert len(registered) == 1 and is_id(registered[0][0]), registered
    initial_admin = registered[0][0]
    assert bootstrap_sql("select user_id from instance_admins") == registered
    assert bootstrap_sql(
        "select count(*) from bootstrap_state where name in ('identity','instance-admin')"
    ) == [(2,)]
    assert bootstrap_sql(
        "select count(*) from audit_events where action='bootstrap.instance-admin' and outcome='success'"
    ) == [(1,)]

    bootstrap_owner = sign_in(user_id=initial_admin, lookup=bootstrap_sql)
    invited_after_bootstrap, _ = invite_and_accept(
        "after-bootstrap", "After Bootstrap", bootstrap_url, lookup=bootstrap_sql
    )
    assert is_id(invited_after_bootstrap) and invited_after_bootstrap != initial_admin
    assert sign_out(bootstrap_owner) == 204
    admin_receipts["real_bootstrap_signs_in_and_invites"] = True
    server.send_signal(signal.SIGINT)
    assert server.wait(timeout=15) == 0
    server_log_thread.join(timeout=10)
    assert not server_log_thread.is_alive()
    assert all(secret not in server_output.decode() for secret in secrets)
    server.stdout.close()
    print(
        "CHECKPOINT15_USERS " + json.dumps(admin_receipts, sort_keys=True), flush=True
    )
    print("CHECKPOINT14_SESSIONS " + json.dumps(receipts, sort_keys=True), flush=True)
finally:
    if server is not None:
        if server.poll() is None:
            server.send_signal(signal.SIGINT)
        assert server.wait(timeout=15) == 0
        server_log_thread.join(timeout=10)
        assert not server_log_thread.is_alive()
        logs = server_output.decode()
        assert all(secret not in logs for secret in secrets)
    databases = [database]
    subprocess.run(["sudo", "-u", "postgres", "dropdb", database], check=True)
    if "bootstrap_database" in locals():
        subprocess.run(
            ["sudo", "-u", "postgres", "dropdb", "--if-exists", bootstrap_database],
            check=True,
        )
        databases.append(bootstrap_database)
    print(
        "CHECKPOINT14_CLEANUP "
        + json.dumps(
            {"databases": databases, "server": None if server is None else server.pid}
        ),
        flush=True,
    )
