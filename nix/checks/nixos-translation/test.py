import ipaddress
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
public = {"outside": "open", "outside-v6": "open"}
private = ("private-10", "private-172", "private-192", "shared-100", "unique-local")
local = ("database-tcp", "database-socket", "bucket")
resolved_name = {"name": "203.0.113.1"}
ris = """TY  - JOUR
AU  - Doe, Jane
TI  - A made-up title
JO  - Journal of Examples
VL  - 12
PY  - 2020
KW  - first tag
N1  - A note of the entry
L1  - file:///home/a.pdf
ER  - 
"""


def request(path, data, token, content_type="application/json"):
    raw = machine.succeed(
        f"curl -sS --max-time 60 -w '\\n%{{http_code}}' -H 'Xotero-Client: 1' "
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


def reached(node, unit=None):
    if unit is None:
        lines = node.succeed("xotero-reach")
    else:
        node.succeed(f"systemctl start {unit}.service")
        lines = node.succeed(f"journalctl -u {unit}.service -o cat --no-pager")
    return dict(line.split("=", 1) for line in lines.splitlines() if "=" in line)


def resolvers(node):
    lines = node.succeed("cat /etc/resolv.conf").splitlines()
    return [line.split()[1] for line in lines if line.startswith("nameserver")]


def every(names, state):
    return dict.fromkeys(names, state)


def through_socket(socket, user):
    item = json.dumps([{"itemType": "book", "title": "Through the socket"}])
    return machine.execute(
        f"sudo -u {user} curl -sS --max-time 60 --unix-socket {socket} "
        f"-H 'Content-Type: application/json' --data-binary {shlex.quote(item)} "
        "'http://translation/export?format=ris' 2>&1"
    )


start_all()
outside.wait_for_open_port(8080)
outside.wait_for_open_port(53)
stub.wait_for_unit("systemd-resolved.service")
stub.wait_for_unit("nscd.service")
machine.wait_for_unit("postgresql.target")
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
        "-p PrivateNetwork -p DynamicUser -p MemoryMax -p ActiveState"
    )
    assert "PrivateNetwork=yes" in shown and "DynamicUser=yes" in shown, shown
    assert "MemoryMax=1073741824" in shown and "ActiveState=active" in shown, shown
    shown = machine.succeed(
        "systemctl show xotero-translation-lookup.service "
        "-p PrivateNetwork -p DynamicUser -p IPAddressDeny -p ActiveState"
    )
    assert "PrivateNetwork=no" in shown and "DynamicUser=yes" in shown, shown
    assert "127.0.0.0/8" in shown and "ActiveState=active" in shown, shown

with subtest("the resolver of each machine is one that the process for lookups may not reach"):
    named = resolvers(machine)
    assert named and all(ipaddress.ip_address(address).is_private for address in named), named
    assert not any(ipaddress.ip_address(address).is_loopback for address in named), named
    assert resolvers(stub) == ["127.0.0.53"], resolvers(stub)

with subtest("a probe without the settings reaches everything"):
    free = reached(machine)
    assert free == public | every(private, "open") | every(local, "open") | resolved_name, free
    free = reached(stub)
    assert free == public | every(private, "open") | resolved_name, free

with subtest("the process for files opens no connection"):
    unresolved = {"name": "unresolved"}
    files = reached(machine, "reach-as-files")
    closed = every(public, "closed") | every(private, "closed")
    assert files == closed | every(local, "closed") | unresolved, files
    files = reached(stub, "reach-as-files")
    assert files == closed | unresolved, files

with subtest("the process for lookups reaches a public address and no private one"):
    lookup = reached(machine, "reach-as-lookup")
    assert lookup == public | every(private, "closed") | every(local, "closed") | resolved_name, lookup

with subtest("the process for lookups resolves a name through a stub on loopback"):
    lookup = reached(stub, "reach-as-lookup")
    assert lookup == public | every(private, "closed") | resolved_name, lookup

with subtest("the process for lookups resolves no name without the socket of nscd"):
    for node in (machine, stub):
        lookup = reached(node, "reach-as-lookup-without-nscd")
        assert lookup["name"] == "unresolved" and lookup["outside"] == "open", lookup

with subtest("xotero converts and exports through the process for files"):
    status, body = request(
        "/v1/auth/login",
        json.dumps({"username": "alice", "password": password, "remember": False}),
        "none",
    )
    assert status == "200", (status, body)
    token = json.loads(body)["accessToken"]

    status, body = request("/v1/convert", ris, token, "text/plain")
    assert status == "200", (status, body)
    answer = json.loads(body)
    assert answer["dropped"] == {"fields": ["journalAbbreviation"], "files": 1}, answer
    converted = answer["items"]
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

    for file, wanted, code in (
        ("TY-JOUR\nTI-Broken", "422", {"code": "file_unreadable"}),
        (
            "\n@string{a = }\n@article{b, title = {T}}",
            "502",
            {"code": "translation_refused", "rule": "status"},
        ),
    ):
        status, body = request("/v1/convert", file, token, "text/plain")
        assert (status, json.loads(body)) == (wanted, code), (file, status, body)

    listed = json.loads(
        machine.succeed(
            f"curl -fsS --max-time 10 -H 'Xotero-Client: 1' "
            f"-H 'Authorization: Bearer {token}' {base}/v1/libraries"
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
