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
subprocess.run(
    [
        "sudo",
        "-u",
        "postgres",
        "psql",
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        "create role root superuser login",
    ],
    check=True,
)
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
            data, headers, status = (
                response.read(),
                response.getheaders(),
                response.status,
            )
        finally:
            backend.close()
        if deleting:
            event("backend-deleted", key, status)
            gate = after_delete.get(key)
            if gate is not None:
                assert gate.wait(30), key
        self.send_response(status)
        for name, value in headers:
            if name.lower() not in (
                "connection",
                "transfer-encoding",
                "content-length",
            ):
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
    headers = {
        "Zotero-API-Key": key,
        "Content-Type": "application/x-www-form-urlencoded",
    }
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
    status, _, body = request(
        "POST",
        "/users/1/items",
        json.dumps(
            [{"key": key, "itemType": "attachment", "linkMode": "imported_file"}]
        ),
        {
            "If-Unmodified-Since-Version": str(version),
            "Content-Type": "application/json",
        },
    )
    assert status == 200 and not json.loads(body)["failed"], (status, body)


def candidate(item, content, prior=None):
    digest = hashlib.md5(content).hexdigest()
    status, _, body = request(
        "POST",
        f"/users/1/items/{item}/file",
        urlencode(
            {"md5": digest, "filename": "fixture", "filesize": len(content), "mtime": 9}
        ),
        {"If-Match": prior} if prior is not None else {"If-None-Match": "*"},
    )
    assert status == 200, (status, body)
    token = json.loads(body)["uploadKey"]
    assert request("POST", "/uploads/" + token, content)[0] == 201
    blob = scalar(
        "select blob_key from pending_uploads where token_hash=%s",
        (hashlib.sha256(token.encode()).digest(),),
    )
    return token, blob, digest


def register(item, token):
    return request("POST", f"/users/1/items/{item}/file", urlencode({"upload": token}))[
        0
    ]


def signed(item, key="testtoken"):
    status, headers, body = request("GET", f"/users/1/items/{item}/file", key=key)
    assert status == 302, (status, body)
    return headers["location"]


def due(blob):
    sql(
        "update blob_retirements set not_before=clock_timestamp()-interval '1 second', "
        "retry_after='-infinity' where blob_key=%s",
        (blob,),
    )


def queued(blob):
    sql(
        "insert into blob_retirements (blob_key,not_before) "
        "values (%s,clock_timestamp()-interval '1 second')",
        (blob,),
    )


def gc_start():
    pid = subprocess.check_output(
        ["systemctl", "show", "xotero", "-p", "MainPID", "--value"], text=True
    ).strip()
    executable = os.readlink(f"/proc/{pid}/exe")
    env = dict(
        os.environ,
        XOTERO_DATABASE_URL="postgresql:///xotero?host=/run/postgresql",
        XOTERO_LOGIN_KDF_KEY_FILE=str(root / "kdf"),
        XOTERO_S3_ENDPOINT=f"http://127.0.0.1:{proxy.server_port}",
        XOTERO_S3_ACCESS_KEY="rustfsadmin",
        XOTERO_S3_SECRET_KEY="rustfsadmin",
        XOTERO_S3_REGION="us-east-1",
        XOTERO_S3_BUCKET="zotero",
        XOTERO_UPLOAD_TIMEOUT="10",
    )
    process = subprocess.Popen(
        [executable, "maintenance", "gc", "--once"],
        env=env,
        user="xotero",
        group="xotero",
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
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
    cursor = (
        subprocess.check_output(
            ["journalctl", "-u", unit, "-n", "1", "--show-cursor", "-o", "cat"],
            text=True,
        )
        .rsplit("-- cursor: ", 1)[1]
        .strip()
    )
    process = subprocess.Popen(
        ["journalctl", "-u", unit, "--after-cursor", cursor, "-f", "-o", "json"],
        stdout=subprocess.PIPE,
        bufsize=0,
    )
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
            rows = sql(
                "select pid, wait_event, query from pg_stat_activity "
                "where usename='xotero' and wait_event_type='Lock' and query like %s",
                ("%" + fragment + "%",),
            ).fetchall()
            if rows:
                print("GC_LOCK_EVENT", json.dumps(rows), flush=True)
                return rows


def configure(ttl):
    override.parent.mkdir(parents=True, exist_ok=True)
    override.write_text(
        "[Service]\nEnvironment=XOTERO_S3_PRESIGN_TTL=" + str(ttl) + "\n"
    )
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
    return (
        subprocess.run(
            ["aws", "s3api", "head-object", "--bucket", "zotero", "--key", blob],
            capture_output=True,
        ).returncode
        == 0
    )


def registration_state(item):
    return scalar(
        "select jsonb_build_object('library', (select version from library where id=1), "
        "'file', (select to_jsonb(f) from file f where library_id=1 and item_key=%s), "
        "'object', (select to_jsonb(o) from object o where library_id=1 and key=%s and kind='item'), "
        "'pending', (select coalesce(jsonb_agg(to_jsonb(p) order by token_hash),'[]') "
        "from pending_uploads p where library_id=1 and item_key=%s), "
        "'retirements', (select coalesce(jsonb_agg(to_jsonb(r) order by blob_key),'[]') "
        "from blob_retirements r))",
        (item, item, item),
    )


def lock_edges(next_message, holder_pid, fragment, count):
    # Recursive edges include soft queue blockers: the second tuple waiter can
    # wait on the first contender rather than directly on the fixture holder.
    while True:
        message = next_message()
        if "still waiting" not in message:
            continue
        rows = sql(
            "with recursive edges(pid, path) as ("
            "select pid, array[pid] from pg_stat_activity where usename='xotero' "
            "and wait_event_type='Lock' and query like %s union all "
            "select b, path || b from edges cross join lateral unnest(pg_blocking_pids(pid)) b "
            "where not b=any(path)) "
            "select a.pid, pg_blocking_pids(a.pid), a.query from pg_stat_activity a "
            "where a.pid in (select path[1] from edges where pid=%s) "
            "and a.wait_event_type='Lock' order by a.pid",
            ("%" + fragment + "%", holder_pid),
        ).fetchall()
        if len(rows) == count:
            print(
                "CHECKPOINT12_LOCK_EDGES",
                json.dumps(rows),
                "holder",
                holder_pid,
                flush=True,
            )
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
                        control.send(
                            {
                                "event": "server_commit_completed",
                                "pid": state["pid"],
                                "command_complete_hex": b"COMMIT\x00".hex(),
                                "ready_for_query_hex": body.hex(),
                                "ack_forwarded": False,
                            }
                        )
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
        candidates.append(
            candidates[0] if same_token else candidate(item, contents[1], baseline_md5)
        )
        assert all(row[2] != baseline_md5 for row in candidates)
        version = scalar("select version from library where id=1")
        with psycopg.connect("dbname=xotero user=root host=/run/postgresql") as holder:
            holder_pid = holder.info.backend_pid
            if same_token:
                holder.execute(
                    "select 1 from pending_uploads where token_hash=%s for update",
                    (hashlib.sha256(candidates[0][0].encode()).digest(),),
                )
                fragment = "from pending_uploads"
            else:
                holder.execute("select version from library where id=1 for update")
                fragment = "select version from library"
            with (
                journal("postgresql") as next_message,
                ThreadPoolExecutor(max_workers=2) as workers,
            ):
                futures = [workers.submit(register, item, row[0]) for row in candidates]
                try:
                    edges = lock_edges(next_message, holder_pid, fragment, 2)
                finally:
                    holder.rollback()
                statuses = [future.result(timeout=20) for future in futures]
        assert sorted(statuses) == ([204, 400] if same_token else [204, 412]), statuses
        winner = statuses.index(204)
        token, blob, digest = candidates[winner]
        state = assert_registered(
            item, blob, digest, contents[0 if same_token else winner], version + 1
        )
        for row in candidates:
            assert register(item, row[0]) == 400
        assert registration_state(item) == state
        assert bytes_exist(baseline) and bytes_exist(blob)
        print(
            "CHECKPOINT12_OVERLAP",
            json.dumps(
                {
                    "same_token": same_token,
                    "statuses": statuses,
                    "edges": edges,
                    "before_version": version,
                    "after": state,
                    "winner": winner,
                }
            ),
            flush=True,
        )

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
        target=commit_relay, args=(child_control, pg_directory), daemon=True
    )
    print("CHECKPOINT12_RELAY_CREATING", flush=True)
    relay_process.start()
    print("CHECKPOINT12_RELAY_PID", relay_process.pid, flush=True)
    try:
        assert parent_control.poll(20)
        assert parent_control.recv() == {"ready": relay_process.pid}
        pg_override.write_text(
            "[Service]\n"
            'Environment="XOTERO_DATABASE_URL=postgresql:///xotero?host='
            + str(pg_directory)
            + '&sslmode=disable&application_name=checkpoint12"\n'
            f"Environment=XOTERO_S3_ENDPOINT=http://127.0.0.1:{proxy.server_port}\n"
        )
        subprocess.run(["systemctl", "daemon-reload"], check=True)
        restart()
        create_item("ACKLST22")
        token, ack_old, digest = candidate("ACKLST22", b"ack-old")
        assert register("ACKLST22", token) == 204
        token, ack_new, digest = candidate("ACKLST22", b"ack-new", digest)
        before = registration_state("ACKLST22")
        assert download(signed("ACKLST22")) == (200, b"ack-old")
        assert any(kind == "request-GET" and key == ack_old for kind, key, _ in events)
        with psycopg.connect("dbname=xotero user=root host=/run/postgresql") as holder:
            holder.execute("select version from library where id=1 for update")
            with (
                journal("postgresql") as next_message,
                ThreadPoolExecutor(max_workers=1) as workers,
            ):
                future = workers.submit(register, "ACKLST22", token)
                try:
                    edges = lock_edges(
                        next_message,
                        holder.info.backend_pid,
                        "select version from library",
                        1,
                    )
                    target_pid = edges[0][0]
                    parent_control.send(target_pid)
                    assert parent_control.poll(20)
                    assert parent_control.recv() == {"armed": target_pid}
                finally:
                    holder.rollback()
                assert future.result(timeout=20) == 500
        assert parent_control.poll(20)
        cut = parent_control.recv()
        assert (
            cut.get("event") == "server_commit_completed" and cut["pid"] == target_pid
        ), cut
        after = assert_registered(
            "ACKLST22", ack_new, digest, b"ack-new", before["library"] + 1
        )
        assert after["pending"] == []
        assert any(
            row["blob_key"] == ack_old and row["state"] == "queued"
            for row in after["retirements"]
        )
        assert bytes_exist(ack_old) and bytes_exist(ack_new)
        assert register("ACKLST22", token) == 400
        assert registration_state("ACKLST22") == after
        assert not any(
            kind == "delete-entered" and key == ack_new for kind, key, _ in events
        )
        print(
            "CHECKPOINT12_COMMIT_PROXY",
            json.dumps(
                {
                    "cut": cut,
                    "edges": edges,
                    "before": before,
                    "after": after,
                    "http": 500,
                    "retry": 400,
                    "candidate_delete": False,
                    "candidate_bytes": True,
                    "service_s3_relay": True,
                }
            ),
            flush=True,
        )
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
            print(
                "CHECKPOINT12_RELAY_CLEANUP",
                relay_process.pid,
                relay_process.exitcode,
                flush=True,
            )

    print("CHECKPOINT10_BEGIN", flush=True)
    create_item("RTCNVR22")
    token, converted, _ = candidate("RTCNVR22", b"conversion-bytes")
    assert register("RTCNVR22", token) == 204
    conversion_url = signed("RTCNVR22")

    def mutate(batch, expected_status=200):
        version = scalar("select version from library where id=1")
        status, headers, body = request(
            "POST",
            "/users/1/items",
            json.dumps(batch),
            {
                "If-Unmodified-Since-Version": str(version),
                "Content-Type": "application/json",
            },
        )
        assert status == expected_status, (status, body)
        if status == 200:
            result = json.loads(body)
            assert not result["failed"], result
            fresh = version + len(batch)
            assert int(headers["last-modified-version"]) == fresh
            assert scalar("select version from library where id=1") == fresh
            return fresh, result["successful"]
        return version, None

    partial_version, result = mutate(
        [
            {
                "key": "RTCNVR22",
                "lastRead": 7,
                "futureField": {"nested": [3, "preserved"]},
            }
        ]
    )
    assert result["0"]["data"]["itemType"] == "attachment"
    assert result["0"]["data"]["linkMode"] == "imported_file"
    assert (
        scalar("select blob_key from file where library_id=1 and item_key='RTCNVR22'")
        == converted
    )
    assert (
        scalar("select count(*) from blob_retirements where blob_key=%s", (converted,))
        == 0
    )
    assert download(signed("RTCNVR22")) == (200, b"conversion-bytes")
    conversion_start = scalar("select extract(epoch from clock_timestamp())")
    conversion_version, result = mutate([{"key": "RTCNVR22", "itemType": "book"}])
    assert conversion_version == partial_version + 1
    assert result["0"]["data"]["futureField"] == {"nested": [3, "preserved"]}
    assert (
        scalar("select version from object where library_id=1 and key='RTCNVR22'")
        == conversion_version
    )
    assert (
        scalar("select count(*) from file where library_id=1 and item_key='RTCNVR22'")
        == 0
    )
    assert request("GET", "/users/1/items/RTCNVR22/file")[0] == 404
    assert (
        scalar("select count(*) from blob_retirements where blob_key=%s", (converted,))
        == 1
    ), "checkpoint10 conversion removed reference without retirement"
    conversion_deadline = scalar(
        "select extract(epoch from not_before) from blob_retirements where blob_key=%s",
        (converted,),
    )
    ttl = scalar("select max_issued_presign_ttl from storage_policy")
    assert conversion_deadline >= conversion_start + ttl + 60
    assert download(conversion_url) == (200, b"conversion-bytes")
    print(
        "RETIREMENT_CONVERSION",
        json.dumps(
            {
                "version": conversion_version,
                "deadline": str(conversion_deadline),
                "unknown_json": True,
                "partial_pointer": True,
            }
        ),
        flush=True,
    )

    create_item("RTDUPL22")
    token, duplicate_blob, _ = candidate("RTDUPL22", b"duplicate-bytes")
    assert register("RTDUPL22", token) == 204
    duplicate_version, result = mutate(
        [
            {"key": "RTDUPL22", "itemType": "book", "futureField": {"kept": True}},
            {"key": "RTDUPL22", "itemType": "attachment"},
        ]
    )
    assert result["0"]["data"]["itemType"] == "book"
    assert result["1"]["data"]["itemType"] == "attachment"
    assert result["1"]["data"]["linkMode"] == "imported_file"
    assert result["1"]["data"]["futureField"] == {"kept": True}
    assert result["0"]["version"] == duplicate_version - 1
    assert result["1"]["version"] == duplicate_version
    assert (
        scalar("select count(*) from file where library_id=1 and item_key='RTDUPL22'")
        == 0
    )
    assert (
        scalar(
            "select state from blob_retirements where blob_key=%s", (duplicate_blob,)
        )
        == "queued"
    )
    print(
        "RETIREMENT_DUPLICATE intermediate_conversion=true per_index_preserved=true",
        flush=True,
    )

    create_item("RTSHRA22")
    create_item("RTSHRB22")
    token, shared_blob, _ = candidate("RTSHRA22", b"shared-removal")
    assert register("RTSHRA22", token) == 204
    sql(
        "insert into file (library_id,item_key,md5,blob_md5,filename,filesize,mtime,version,blob_key) "
        "select library_id,'RTSHRB22',md5,blob_md5,filename,filesize,mtime,version,blob_key "
        "from file where library_id=1 and item_key='RTSHRA22'"
    )
    shared_url = signed("RTSHRB22")

    def remove(keys, expected_status=204):
        version = scalar("select version from library where id=1")
        status, headers, body = request(
            "DELETE",
            "/users/1/items?itemKey=" + ",".join(keys),
            extra={"If-Unmodified-Since-Version": str(version)},
        )
        assert status == expected_status, (status, body)
        if status == 204:
            assert int(headers["last-modified-version"]) == version + 1
            assert scalar("select version from library where id=1") == version + 1
            for key in keys:
                assert (
                    scalar(
                        "select version from deletion where library_id=1 and kind='item' and key=%s",
                        (key,),
                    )
                    == version + 1
                )
        return version

    remove(["RTSHRA22"])
    first_deadline = scalar(
        "select not_before from blob_retirements where blob_key=%s", (shared_blob,)
    )
    assert download(shared_url) == (200, b"shared-removal")
    due(shared_blob)
    gc()
    assert bytes_exist(shared_blob) and download(signed("RTSHRB22")) == (
        200,
        b"shared-removal",
    )
    sql(
        "update blob_retirements set not_before=%s where blob_key=%s",
        (first_deadline, shared_blob),
    )
    last_removal_start = scalar("select extract(epoch from clock_timestamp())")
    remove(["RTSHRB22"])
    last_deadline = scalar(
        "select not_before from blob_retirements where blob_key=%s", (shared_blob,)
    )
    assert last_deadline > first_deadline
    assert last_deadline.timestamp() >= float(last_removal_start + ttl + 60)
    assert download(shared_url) == (200, b"shared-removal")
    gc()
    assert bytes_exist(shared_blob)
    due(shared_blob)
    gc()
    gc()
    assert not bytes_exist(shared_blob)
    assert (
        scalar("select state from blob_retirements where blob_key=%s", (shared_blob,))
        == "deleted"
    )
    assert sum(row[:2] == ("backend-deleted", shared_blob) for row in events) == 1
    print(
        "RETIREMENT_SHARED",
        json.dumps(
            {
                "first_deadline": str(first_deadline),
                "last_deadline": str(last_deadline),
                "first_download": True,
                "deletes": 1,
            }
        ),
        flush=True,
    )

    for key in ["RTATMA22", "RTATMB22"]:
        create_item(key)
        token, blob, _ = candidate(key, key.encode())
        assert register(key, token) == 204
        # Stable fixture keys make distinct advisory IDs deterministic, instead
        # of assuming randomly allocated upload keys never hash-collide.
        stable_blob = "checkpoint10-batch-" + key
        subprocess.run(
            ["aws", "s3", "mv", "s3://zotero/" + blob, "s3://zotero/" + stable_blob],
            check=True,
        )
        sql(
            "update file set blob_key=%s where library_id=1 and item_key=%s",
            (stable_blob, key),
        )
    before_rows = sql(
        "select item_key,blob_key,version from file where item_key=any(%s) order by item_key",
        (["RTATMA22", "RTATMB22"],),
    ).fetchall()
    before_objects = sql(
        "select key,data,version from object where library_id=1 and key=any(%s) order by key",
        (["RTATMA22", "RTATMB22"],),
    ).fetchall()
    sql(
        "create function checkpoint10_fail() returns trigger language plpgsql as $$ "
        "begin if new.key='RTATMB22' then raise exception 'checkpoint10 mutation failure'; end if; "
        "return new; end $$; create trigger checkpoint10_fail before insert on deletion "
        "for each row execute function checkpoint10_fail()"
    )
    rollback_version = remove(["RTATMA22", "RTATMB22"], 500)
    assert scalar("select version from library where id=1") == rollback_version
    assert (
        sql(
            "select item_key,blob_key,version from file where item_key=any(%s) order by item_key",
            (["RTATMA22", "RTATMB22"],),
        ).fetchall()
        == before_rows
    )
    assert (
        sql(
            "select key,data,version from object where library_id=1 and key=any(%s) order by key",
            (["RTATMA22", "RTATMB22"],),
        ).fetchall()
        == before_objects
    )
    assert (
        scalar(
            "select count(*) from blob_retirements where blob_key=any(%s)",
            ([row[1] for row in before_rows],),
        )
        == 0
    )
    sql("drop trigger checkpoint10_fail on deletion; drop function checkpoint10_fail()")
    print("RETIREMENT_ROLLBACK pointers_versions_json_queue_restored=true", flush=True)

    sql(
        "create function checkpoint10_fail() returns trigger language plpgsql as $$ "
        "begin if new.key='RTATMB22' then raise exception 'checkpoint10 mutation failure'; end if; "
        "return new; end $$; create trigger checkpoint10_fail before update on object "
        "for each row execute function checkpoint10_fail()"
    )
    rollback_version, _ = mutate(
        [
            {"key": "RTATMA22", "itemType": "book"},
            {"key": "RTATMB22", "itemType": "book"},
        ],
        500,
    )
    assert scalar("select version from library where id=1") == rollback_version
    assert (
        sql(
            "select item_key,blob_key,version from file where item_key=any(%s) order by item_key",
            (["RTATMA22", "RTATMB22"],),
        ).fetchall()
        == before_rows
    )
    assert (
        sql(
            "select key,data,version from object where library_id=1 and key=any(%s) order by key",
            (["RTATMA22", "RTATMB22"],),
        ).fetchall()
        == before_objects
    )
    assert (
        scalar(
            "select count(*) from blob_retirements where blob_key=any(%s)",
            ([row[1] for row in before_rows],),
        )
        == 0
    )
    sql("drop trigger checkpoint10_fail on object; drop function checkpoint10_fail()")
    print("RETIREMENT_CONVERSION_ROLLBACK earlier_removal_restored=true", flush=True)

    ordered = sql(
        "select item_key,blob_key,hashtext(blob_key) from file "
        "where item_key=any(%s) order by hashtext(blob_key)",
        (["RTATMA22", "RTATMB22"],),
    ).fetchall()
    assert ordered[0][2] != ordered[1][2], ordered
    with psycopg.connect("dbname=xotero user=root host=/run/postgresql") as holder:
        holder.execute("select pg_advisory_xact_lock(1481593922,%s)", (ordered[1][2],))
        with (
            journal("postgresql") as next_message,
            ThreadPoolExecutor(max_workers=1) as workers,
        ):
            mutation = workers.submit(
                mutate,
                [
                    {"key": ordered[1][0], "itemType": "book"},
                    {"key": ordered[0][0], "itemType": "book"},
                ],
            )
            waiting = blocked(next_message, "pg_advisory_xact_lock")
            pid = waiting[0][0]
            locks = sql(
                "select objid::bigint,granted from pg_locks where pid=%s "
                "and locktype='advisory' and classid=1481593922 order by granted desc",
                (pid,),
            ).fetchall()
            assert (ordered[0][2] % (2**32), True) in locks, locks
            assert (ordered[1][2] % (2**32), False) in locks, locks
            assert (
                scalar(
                    "select count(*) from pg_locks where pid=%s "
                    "and relation='blob_retirements'::regclass",
                    (pid,),
                )
                == 0
            )
            release = scalar("select extract(epoch from clock_timestamp())")
            holder.commit()
            mutation.result(timeout=20)
    for _, blob, _ in ordered:
        deadline = scalar(
            "select extract(epoch from not_before) from blob_retirements where blob_key=%s",
            (blob,),
        )
        assert deadline >= release + ttl + 60
    print(
        "RETIREMENT_BATCH_LOCKS",
        json.dumps(
            {
                "numeric_ids": [row[2] for row in ordered],
                "complete_before_queue": True,
                "fresh_after_wait": True,
            }
        ),
        flush=True,
    )

    for key in ["RTARPH22", "RTSTALE2"]:
        sql(
            "insert into file (library_id,item_key,md5,blob_md5,filename,filesize,mtime,version,blob_key) "
            "values (1,%s,%s,%s,'legacy',8,9,%s,%s)",
            (
                key,
                hashlib.md5(b"RTATMA22").hexdigest(),
                hashlib.md5(b"RTATMA22").hexdigest(),
                rollback_version,
                before_rows[0][1],
            ),
        )
    sql(
        "insert into object (library_id,kind,key,version,data) values "
        "(1,'item','RTSTALE2',%s,'{\"itemType\":\"book\",\"futureField\":true}')",
        (rollback_version,),
    )
    prior = scalar(
        "select not_before from blob_retirements where blob_key=%s",
        (before_rows[0][1],),
    )
    mutate(
        [
            {"key": "RTARPH22", "itemType": "book"},
            {"key": "RTSTALE2", "title": "legacy"},
        ]
    )
    assert (
        scalar(
            "select count(*) from file where item_key=any(%s)",
            (["RTARPH22", "RTSTALE2"],),
        )
        == 0
    )
    assert (
        scalar(
            "select not_before from blob_retirements where blob_key=%s",
            (before_rows[0][1],),
        )
        > prior
    )
    print(
        "RETIREMENT_ORPHAN_STALE direct_file_discovery=true removed=true grace_extended=true",
        flush=True,
    )
    print("CHECKPOINT10_END", flush=True)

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
    deadline = scalar(
        "select extract(epoch from not_before) from blob_retirements where blob_key=%s",
        (old,),
    )
    assert deadline >= retired_after + 960, (deadline, retired_after)
    assert scalar("select max_issued_presign_ttl from storage_policy") == 900
    assert register("GCGRAC22", token) == 400
    gc()
    assert download(old_url) == (200, b"old-grace")
    assert (
        scalar("select state from blob_retirements where blob_key=%s", (old,))
        == "queued"
    )
    due(old)
    gc()
    assert not bytes_exist(old) and bytes_exist(new)
    assert (
        scalar("select state from blob_retirements where blob_key=%s", (old,))
        == "deleted"
    )
    print(
        "GC_GRACE",
        json.dumps(
            {
                "ttl_max": 900,
                "restart_ttl": 120,
                "skew": 60,
                "retired_after": str(retired_after),
                "deadline": str(deadline),
                "old_url_during_grace": 200,
                "after_explicit_due_gc": "deleted",
            }
        ),
        flush=True,
    )

    create_item("GCATAM22")
    token, atomic_old, digest = candidate("GCATAM22", b"atomic-old")
    assert register("GCATAM22", token) == 204
    token, atomic_new, _ = candidate("GCATAM22", b"atomic-new", digest)
    version = scalar("select version from library where id=1")
    atomic_before = registration_state("GCATAM22")
    sql(
        "create function checkpoint9_fail() returns trigger language plpgsql as $$ "
        "begin raise exception 'checkpoint9 rollback'; end $$; "
        "create trigger checkpoint9_fail before update on file for each row "
        "when (new.item_key='GCATAM22') execute function checkpoint9_fail()"
    )
    assert register("GCATAM22", token) == 500
    assert (
        scalar("select count(*) from blob_retirements where blob_key=%s", (atomic_old,))
        == 0
    )
    assert scalar("select version from library where id=1") == version
    assert (
        scalar("select blob_key from file where item_key='GCATAM22' and library_id=1")
        == atomic_old
    )
    assert bytes_exist(atomic_old) and bytes_exist(atomic_new)
    assert registration_state("GCATAM22") == atomic_before
    print(
        "CHECKPOINT12_PRECOMMIT_ROLLBACK",
        json.dumps(
            {
                "http": 500,
                "before": atomic_before,
                "after": registration_state("GCATAM22"),
                "old_bytes": True,
                "candidate_bytes": True,
            }
        ),
        flush=True,
    )
    sql("drop trigger checkpoint9_fail on file; drop function checkpoint9_fail()")
    assert register("GCATAM22", token) == 204
    print(
        "GC_ATOMIC rollback_pointer_version_queue=true successful_retry=204", flush=True
    )

    token, delayed_new, digest = candidate(
        "GCATAM22", b"delayed-new", hashlib.md5(b"atomic-new").hexdigest()
    )
    with psycopg.connect("dbname=xotero user=root host=/run/postgresql") as holder:
        holder.execute("select singleton from storage_policy for update")
        with (
            journal("postgresql") as next_message,
            ThreadPoolExecutor(max_workers=2) as workers,
        ):
            signer = workers.submit(signed, "GCATAM22")
            blocked(next_message, "update storage_policy")
            publisher = workers.submit(register, "GCATAM22", token)
            blocked(next_message, "select version from library")
            release = scalar("select extract(epoch from clock_timestamp())")
            holder.commit()
            delayed_url = signer.result(timeout=20)
            assert publisher.result(timeout=20) == 204
    deadline = scalar(
        "select extract(epoch from not_before) from blob_retirements where blob_key=%s",
        (atomic_new,),
    )
    assert deadline >= release + 960, (deadline, release)
    assert download(delayed_url) == (200, b"atomic-new")
    print(
        "GC_DELAYED_SIGNER",
        json.dumps(
            {
                "release": str(release),
                "deadline": str(deadline),
                "old_url": 200,
                "target_share_held": True,
            }
        ),
        flush=True,
    )

    token, latest, _ = candidate("GCATAM22", b"after-blob-wait", digest)
    with psycopg.connect("dbname=xotero user=root host=/run/postgresql") as holder:
        holder.execute(
            "select pg_advisory_xact_lock(1481593922,hashtext(%s))", (delayed_new,)
        )
        with (
            journal("postgresql") as next_message,
            ThreadPoolExecutor(max_workers=1) as workers,
        ):
            publisher = workers.submit(register, "GCATAM22", token)
            blocked(next_message, "pg_advisory_xact_lock")
            release = scalar("select extract(epoch from clock_timestamp())")
            holder.commit()
            assert publisher.result(timeout=20) == 204
    deadline = scalar(
        "select extract(epoch from not_before) from blob_retirements where blob_key=%s",
        (delayed_new,),
    )
    assert deadline >= release + 960
    print("GC_BLOB_WAIT_CLOCK", str(release), str(deadline), flush=True)

    create_item("GCMNNN22")
    token, monotonic_old, digest = candidate("GCMNNN22", b"monotonic-old")
    assert register("GCMNNN22", token) == 204
    promised_deadline = scalar(
        "insert into blob_retirements (blob_key,not_before) "
        "values (%s,clock_timestamp()+interval '2 hours') returning extract(epoch from not_before)",
        (monotonic_old,),
    )
    token, _, _ = candidate("GCMNNN22", b"monotonic-new", digest)
    assert register("GCMNNN22", token) == 204
    assert (
        scalar(
            "select extract(epoch from not_before) from blob_retirements where blob_key=%s",
            (monotonic_old,),
        )
        == promised_deadline
    )
    print("GC_MONOTONIC_DEADLINE", str(promised_deadline), "unchanged=true", flush=True)

    key = "checkpoint9-read-key"
    key_id = scalar(
        "insert into api_keys (user_id,name,token_hash) values (1,'gc reader',%s) returning id",
        (hashlib.sha256(key.encode()).digest(),),
    )
    sql(
        "insert into api_key_user_permissions (api_key_id,library,files) values (%s,true,true)",
        (key_id,),
    )
    with psycopg.connect("dbname=xotero user=root host=/run/postgresql") as holder:
        holder.execute(
            "update api_key_user_permissions set files=false where api_key_id=%s",
            (key_id,),
        )
        with (
            journal("postgresql") as next_message,
            ThreadPoolExecutor(max_workers=1) as workers,
        ):
            signer = workers.submit(
                request, "GET", "/users/1/items/GCATAM22/file", key=key
            )
            blocked(next_message, "api_key_user_permissions")
            holder.commit()
            status, headers, _ = signer.result(timeout=20)
            assert status == 403 and "location" not in headers, (status, headers)
    print("GC_SIGNER_REVOKED status=403 location=false", flush=True)

    sql(
        "create function checkpoint9_sign_commit() returns trigger language plpgsql as $$ "
        "begin raise exception 'checkpoint9 signing commit'; end $$; "
        "create constraint trigger checkpoint9_sign_commit after update on storage_policy "
        "deferrable initially deferred for each row execute function checkpoint9_sign_commit()"
    )
    status, headers, _ = request("GET", "/users/1/items/GCATAM22/file")
    assert status == 500 and "location" not in headers, (status, headers)
    sql(
        "drop trigger checkpoint9_sign_commit on storage_policy; drop function checkpoint9_sign_commit()"
    )
    print("GC_SIGN_COMMIT_FAILURE status=500 location=false", flush=True)

    shared_library = scalar(
        "insert into library (kind,version) values ('personal',0) returning id"
    )
    due(atomic_old)
    with psycopg.connect("dbname=xotero user=root host=/run/postgresql") as holder:
        holder.execute(
            "select pg_advisory_xact_lock(1481593922,hashtext(%s))", (atomic_old,)
        )
        with journal("postgresql") as next_message:
            collector = gc_start()
            blocked(next_message, "pg_advisory_xact_lock")
            holder.execute(
                "insert into file (library_id,item_key,blob_key,md5,blob_md5,"
                "filename,filesize,mtime,version) values (%s,'SHARED22',%s,'old','old','fixture',10,9,0)",
                (shared_library, atomic_old),
            )
            holder.commit()
            finish(collector)
    assert bytes_exist(atomic_old)
    assert (
        scalar("select state from blob_retirements where blob_key=%s", (atomic_old,))
        == "queued"
    )
    print(
        "GC_FRESH_GLOBAL_REFERENCE library",
        shared_library,
        "object_join_absent=true bytes=true",
        flush=True,
    )
    sql("delete from file where library_id=%s", (shared_library,))
    sql("delete from library where id=%s", (shared_library,))

    create_item("GCCLAI22")
    token, claimed, _ = candidate("GCCLAI22", b"claim-race")
    queued(claimed)
    before_delete[claimed] = threading.Event()
    version = scalar("select version from library where id=1")
    with psycopg.connect("dbname=xotero user=root host=/run/postgresql") as holder:
        holder.execute("select id from library where id=1 for update")
        with (
            journal("postgresql") as next_message,
            ThreadPoolExecutor(max_workers=1) as workers,
        ):
            publisher = workers.submit(register, "GCCLAI22", token)
            blocked(next_message, "select version from library")
            collector = gc_start()
            await_event("delete-entered", claimed)
            assert (
                scalar(
                    "select state from blob_retirements where blob_key=%s", (claimed,)
                )
                == "claimed"
            )
            assert (
                scalar(
                    "select count(*) from pg_stat_activity where usename='xotero' "
                    "and state='idle in transaction'"
                )
                == 0
            )
            holder.commit()
            assert publisher.result(timeout=20) == 400
    assert scalar("select version from library where id=1") == version
    assert bytes_exist(claimed)
    before_delete[claimed].set()
    finish(collector)
    assert not bytes_exist(claimed)
    assert register("GCCLAI22", token) == 400
    print(
        "GC_CLAIM_PUBLICATION committed_claim_before_delete=true publication=400 tombstone=400",
        flush=True,
    )

    due(atomic_new)
    failures.add(atomic_new)
    finish(gc_start(), 1)
    assert bytes_exist(atomic_new)
    assert (
        scalar("select state from blob_retirements where blob_key=%s", (atomic_new,))
        == "claimed"
    )
    failures.remove(atomic_new)
    sql(
        "insert into file (library_id,item_key,blob_key,md5,blob_md5,filename,filesize,mtime,version) "
        "values (1,'RETRYREF',%s,'old','old','fixture',10,9,0)",
        (atomic_new,),
    )
    due(atomic_new)
    gc()
    assert bytes_exist(atomic_new)
    sql("delete from file where library_id=1 and item_key='RETRYREF'")
    gc()
    assert not bytes_exist(atomic_new) and bytes_exist(latest)
    print(
        "GC_DELETE_RETRY failure=503 claim_retained=true live_reference_skipped=true retry=deleted",
        flush=True,
    )

    due(delayed_new)
    after_delete[delayed_new] = threading.Event()
    collector = gc_start()
    await_event("backend-deleted", delayed_new)
    assert not bytes_exist(delayed_new)
    assert (
        scalar("select state from blob_retirements where blob_key=%s", (delayed_new,))
        == "claimed"
    )
    collector.kill()
    finish(collector, -9)
    after_delete[delayed_new].set()
    due(delayed_new)
    gc()
    assert (
        scalar("select state from blob_retirements where blob_key=%s", (delayed_new,))
        == "deleted"
    )
    assert bytes_exist(latest) and download(signed("GCATAM22")) == (
        200,
        b"after-blob-wait",
    )
    print(
        "GC_CRASH_RETRY backend_success_before_kill=true retry=deleted live_bytes=true",
        flush=True,
    )

    create_item("GCUPLD22")
    token, uploading, _ = candidate("GCUPLD22", b"upload-owner")
    sql("update pending_uploads set state='uploading' where blob_key=%s", (uploading,))
    gc()
    assert (
        scalar("select state from pending_uploads where blob_key=%s", (uploading,))
        == "uploading"
    )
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
    sql(
        "drop trigger if exists checkpoint9_fail on file; drop function if exists checkpoint9_fail()"
    )
    sql(
        "drop trigger if exists checkpoint10_fail on deletion; "
        "drop trigger if exists checkpoint10_fail on object; drop function if exists checkpoint10_fail()"
    )
    sql(
        "drop trigger if exists checkpoint9_sign_commit on storage_policy; "
        "drop function if exists checkpoint9_sign_commit()"
    )
    override.unlink(missing_ok=True)
    subprocess.run(["systemctl", "daemon-reload"], check=True)
    restart()
    db.close()
    subprocess.run(
        [
            "sudo",
            "-u",
            "postgres",
            "psql",
            "-v",
            "ON_ERROR_STOP=1",
            "-c",
            "drop role root",
        ],
        check=True,
    )
    proxy.shutdown()
    proxy.server_close()
    proxy_thread.join(timeout=10)
    (root / "kdf").unlink()
    root.rmdir()
    print(
        "CHECKPOINT9_PROBE_CLEANUP",
        os.getpid(),
        "root_removed",
        not root.exists(),
        "proxy_thread_alive",
        proxy_thread.is_alive(),
        flush=True,
    )
