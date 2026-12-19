import json
import os
import shlex
import uuid

base = "http://localhost:8189"
password = "alice converts a file in the check"
password_file = "/tmp/xotero-init-password"
database = "postgres:///xotero?host=/run/postgresql"
lookup_socket = "/run/xotero-translation/lookup.sock"
files_socket = "/run/xotero-translation/files.sock"
ris = """TY  - JOUR
AU  - Doe, Jane
TI  - A made-up title
JO  - Journal of Examples
VL  - 12
PY  - 2020
KW  - first tag
N1  - A note of the entry
ER  - 
"""


def request(path, data, token, content_type="application/json"):
    raw = machine.succeed(
        f"curl -sS --max-time 60 -w '\\n%{{http_code}}' "
        f"-H 'Authorization: Bearer {token}' -H 'Content-Type: {content_type}' "
        f"--data-binary {shlex.quote(data)} {base}{path}"
    )
    body, _, status = raw.rpartition("\n")
    return status, body


def command_id():
    milliseconds = int(machine.succeed("date +%s%3N").strip())
    rest = bytearray(os.urandom(10))
    rest[0] = 0x70 | (rest[0] & 0x0F)
    rest[2] = 0x80 | (rest[2] & 0x3F)
    return str(uuid.UUID(bytes=milliseconds.to_bytes(6, "big") + bytes(rest)))


def reached(unit=None):
    if unit is None:
        lines = machine.succeed("xotero-reach")
    else:
        machine.succeed(f"systemctl start {unit}.service")
        lines = machine.succeed(f"journalctl -u {unit}.service -o cat --no-pager")
    return dict(line.split("=", 1) for line in lines.splitlines() if "=" in line)


def through_socket(socket, user):
    item = json.dumps([{"itemType": "book", "title": "Through the socket"}])
    return machine.execute(
        f"sudo -u {user} curl -sS --max-time 60 --unix-socket {socket} "
        f"-H 'Content-Type: application/json' --data-binary {shlex.quote(item)} "
        "'http://translation/export?format=ris' 2>&1"
    )


start_all()
outside.wait_for_open_port(8080)
machine.wait_for_unit("postgresql.service")
machine.wait_for_unit("rustfs.service")
machine.wait_for_unit("sockets.target")
machine.wait_for_open_port(9000)
machine.succeed(
    f"printf %s {shlex.quote(password)} > {password_file} "
    f"&& chown xotero {password_file} && chmod 400 {password_file}"
)
machine.succeed(
    f"sudo -u xotero env XOTERO_DATABASE_URL={shlex.quote(database)} xotero init "
    f"--username alice --display-name Alice --password-file {password_file}"
)
machine.succeed("systemctl start xotero.service")
machine.wait_for_open_port(8189)

with subtest("only the user of xotero connects to the sockets"):
    for socket in (lookup_socket, files_socket):
        owner = machine.succeed(f"stat -c '%U %a' {socket}").strip()
        assert owner == "xotero 600", owner
        status, output = through_socket(socket, "xotero")
        assert status == 0 and "TY  - BOOK" in output, (status, output)
        assert "TI  - Through the socket" in output, output
        status, output = through_socket(socket, "nobody")
        assert status == 7, (status, output)

with subtest("the settings of the two processes are in force"):
    shown = machine.succeed(
        "systemctl show xotero-translation-files.service "
        "-p PrivateNetwork -p DynamicUser -p ActiveState"
    )
    assert "PrivateNetwork=yes" in shown and "DynamicUser=yes" in shown, shown
    assert "ActiveState=active" in shown, shown
    shown = machine.succeed(
        "systemctl show xotero-translation-lookup.service "
        "-p PrivateNetwork -p DynamicUser -p IPAddressDeny -p ActiveState"
    )
    assert "PrivateNetwork=no" in shown and "DynamicUser=yes" in shown, shown
    assert "127.0.0.0/8" in shown and "ActiveState=active" in shown, shown

with subtest("a probe without the settings reaches everything"):
    free = reached()
    assert free == {
        "outside": "open",
        "database-tcp": "open",
        "database-socket": "open",
        "bucket": "open",
    }, free

with subtest("the process for files opens no connection"):
    files = reached("reach-as-files")
    assert files == {
        "outside": "closed",
        "database-tcp": "closed",
        "database-socket": "closed",
        "bucket": "closed",
    }, files

with subtest("the process for lookups reaches outside and not the database or the bucket"):
    lookup = reached("reach-as-lookup")
    assert lookup == {
        "outside": "open",
        "database-tcp": "closed",
        "database-socket": "closed",
        "bucket": "closed",
    }, lookup

with subtest("xotero converts and exports through the process for files"):
    status, body = request(
        "/xotero/auth/login",
        json.dumps({"username": "alice", "password": password, "remember": False}),
        "none",
    )
    assert status == "200", (status, body)
    token = json.loads(body)["accessToken"]

    status, body = request("/v1/convert", ris, token, "text/plain")
    assert status == "200", (status, body)
    converted = json.loads(body)["items"]
    assert converted == [
        {
            "values": {
                "type": "article",
                "title": "A made-up title",
                "volume": "12",
                "date": "2020",
                "publication": "Journal of Examples",
                "creators": [{"role": "author", "family": "Doe", "given": "Jane"}],
            },
            "tags": ["first tag"],
            "notes": ["<p>A note of the entry</p>"],
        }
    ], converted

    listed = json.loads(
        machine.succeed(
            f"curl -fsS --max-time 10 -H 'Authorization: Bearer {token}' {base}/v1/libraries"
        )
    )
    library = listed["libraries"][0]["id"]
    item = command_id()
    commands = {
        "epoch": listed["epoch"],
        "commands": [
            {
                "id": command_id(),
                "type": "item.create",
                "item": item,
                "values": converted[0]["values"],
            }
        ],
    }
    status, body = request(f"/v1/libraries/{library}/commands", json.dumps(commands), token)
    assert status == "200", (status, body)
    assert json.loads(body)["outcomes"][0]["result"] == "applied", body

    export = {"records": [item], "format": "ris"}
    status, body = request(f"/v1/libraries/{library}/export", json.dumps(export), token)
    assert status == "200", (status, body)
    for line in ("TY  - JOUR", "TI  - A made-up title", "AU  - Doe, Jane", "T2  - Journal of Examples"):
        assert line in body, body
    export["format"] = "bibtex"
    status, body = request(f"/v1/libraries/{library}/export", json.dumps(export), token)
    assert status == "200" and "@article{" in body, (status, body)
    assert "journal = {Journal of Examples}" in body, body

with subtest("an address is no identifier"):
    for identifier in ("http://outside:8080/", "192.168.1.1", "outside:8080"):
        status, body = request("/v1/lookup", json.dumps({"identifier": identifier}), token)
        assert status == "400" and json.loads(body) == {"code": "identifier"}, (status, body)
