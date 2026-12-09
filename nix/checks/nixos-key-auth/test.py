import json
import shlex

base = "http://localhost:8189"
recovery = "recoverytoken"
alice = "AliceKey23456789AbCdEfGh"
bob = "BobKeyAB23456789CdEfGhJk"
bob_full = "BobFllAB23456789CdEfGhJK"
revoked = "RevokedK23456789AbCdEfGh"
api_headers = "-H 'Zotero-API-Version: 3' -H 'Zotero-Schema-Version: 42'"


psql, restart_xotero = bind_xotero_helpers(machine)


def http_code(path, token=None, method="GET", body=None, version=None):
    auth = f"-H 'Zotero-API-Key: {token}'" if token else ""
    data = ""
    if body is not None:
        data = f"-H 'Content-Type: application/json' --data '{body}'"
    if version is not None:
        data += f" -H 'If-Unmodified-Since-Version: {version}'"
    return machine.succeed(
        f"curl -s -o /dev/null -w '%{{http_code}}' -X {method} "
        f"{api_headers} {auth} {data} {base}{path}"
    ).strip()


def incomplete_body_status(path, token=None, method="POST", chunked=False):
    script = f"""
import json
import socket
headers = [
    {method!r} + " " + {path!r} + " HTTP/1.1",
    "Host: localhost:8189",
    "Connection: close",
    "Content-Encoding: gzip",
    "Transfer-Encoding: chunked" if {chunked!r} else "Content-Length: 1048576",
]
if {token!r} is not None:
    headers.append("Zotero-API-Key: " + {token!r})
with socket.create_connection(("127.0.0.1", 8189), timeout=3) as connection:
    connection.settimeout(3)
    connection.sendall(("\\r\\n".join(headers) + "\\r\\n\\r\\n").encode("ascii"))
    response = b""
    while b"\\r\\n\\r\\n" not in response:
        data = connection.recv(4096)
        assert data, response
        response += data
    status = int(response.split(b" ", 2)[1])
    assert status >= 200, response
    print(json.dumps({{"status": status, "sent_body_bytes": 0, "sent_eof": False,
                      "framing": "chunked" if {chunked!r} else "content-length"}}))
"""
    result = machine.succeed(f"python3 -c {shlex.quote(script)}")
    print(f"incomplete-body {method} {path.split('/uploads/')[0]}: {result.strip()}")
    return str(json.loads(result)["status"])


def body_admission_snapshot():
    return psql(
        """select json_build_array(
               (select json_agg(l order by id) from library l),
               (select json_agg(f order by library_id, item_key) from file f),
               (select count(*) from object),
               (select json_agg(p order by token_hash) from pending_uploads p)
           )"""
    )


def gzip_body_status(path, size, token, corruption="", version=None):
    script = f"""
import http.client
import json
import zlib
prefix = b'[{{"key":"BNDRY222","itemType":"book"}}]'
compressor = zlib.compressobj(wbits=31)
chunks = [compressor.compress(prefix)]
remaining = {size} - len(prefix)
while remaining:
    count = min(remaining, 65536)
    chunks.append(compressor.compress(b" " * count))
    remaining -= count
chunks.append(compressor.flush())
payload = b"".join(chunks)
if {corruption!r} == "truncated":
    payload = payload[:-4]
if {corruption!r} == "crc":
    payload = payload[:-8] + bytes([payload[-8] ^ 1]) + payload[-7:]
headers = {{
    "Content-Encoding": "gzip",
    "Content-Type": "application/json",
    "Zotero-API-Key": {token!r},
}}
if {version!r} is not None:
    headers["If-Unmodified-Since-Version"] = str({version!r})
connection = http.client.HTTPConnection("127.0.0.1", 8189, timeout=30)
try:
    connection.request("POST", {path!r}, payload, headers)
    response = connection.getresponse()
    response.read()
    print(json.dumps({{"status": response.status, "decoded_bytes": {size},
                      "encoded_bytes": len(payload), "corruption": {corruption!r}}}))
finally:
    connection.close()
"""
    result = machine.succeed(f"python3 -c {shlex.quote(script)}")
    print(f"gzip-body {path}: {result.strip()}")
    return str(json.loads(result)["status"])


machine.wait_for_unit("postgresql.service")
machine.wait_for_unit("rustfs.service")
machine.succeed("aws s3 mb s3://zotero")

database_env = (
    "sudo -u xotero env "
    "'XOTERO_DATABASE_URL=postgresql://xotero@localhost/xotero?host=/run/postgresql' "
)
machine.succeed(f"{database_env}xotero migrate")
psql("alter table users alter column id restart with 101")
machine.succeed(
    f"{database_env}xotero init --username alice --display-name Alice "
    "--oidc-issuer https://id.example.test --oidc-subject alice-subject"
)
psql("update library set version = 7 where id = 1")
psql(
    """insert into object (library_id, kind, key, version, data)
       values (1, 'item', 'CHKATT22', 7,
               '{"key":"CHKATT22","version":7,"itemType":"attachment",
                 "linkMode":"imported_file","filename":"fixture.pdf",
                 "contentType":"application/pdf","title":"Alice attachment"}');
       insert into file
       (library_id, item_key, md5, blob_md5, blob_key, filename, filesize, mtime, version)
       values (1, 'CHKATT22', '5d41402abc4b2a76b9719d911017c592',
               '5d41402abc4b2a76b9719d911017c592',
               'libraries/1/uploads/11111111111111111111111111111111',
               'fixture.pdf', 5, 1700000000000, 7);
       insert into library (id, version, kind) values (22, 0, 'personal');"""
)
machine.succeed(
    "printf hello | aws s3 cp - s3://zotero/libraries/1/uploads/11111111111111111111111111111111"
)
machine.start_job("xotero.service")
machine.wait_for_unit("xotero.service")
machine.wait_for_open_port(8189)

psql(
    """insert into users (id, username, display_name)
       values (202, 'bob', 'Bob')"""
)
psql(
    """insert into users (id, username, display_name, disabled_at)
       values (404, 'disabled-member', 'Disabled Member', now())"""
)
psql("insert into personal_libraries (user_id, library_id) values (202, 22)")
psql("update library set version = 3 where id = 22")
psql("insert into library (id, version, kind) values (33, 17, 'group')")
psql(
    """begin;
       insert into groups
       (id, library_id, owner_user_id, name, description, url, type,
        library_reading, library_editing, file_editing, version,
        created_at, updated_at)
       values
       (303, 33, 101, 'Alice Research Group', 'Private collaboration fixture',
        'https://groups.example.test/alice-research', 'Private',
        'members', 'admins', 'admins', 4,
        '2024-01-02 03:04:05+00', '2024-02-03 04:05:06+00');
       insert into group_memberships (group_id, user_id, role)
       values
       (303, 101, 'owner'),
       (303, 202, 'member'),
       (303, 404, 'member');
       commit"""
)
psql(
    """insert into object (library_id, kind, key, version, data)
       values
       (33, 'item', 'GRPBKK22', 17,
        '{"key":"GRPBKK22","version":17,"itemType":"book",
          "title":"Group fixture item"}'),
       (33, 'item', 'GRPTRS22', 17,
        '{"key":"GRPTRS22","version":17,"itemType":"book",
          "title":"Trashed group fixture item","deleted":true}')"""
)
psql(
    """insert into object (library_id, kind, key, version, data)
       values
       (1, 'item', 'GRPBKK22', 7,
        '{"key":"GRPBKK22","version":7,"itemType":"book",
          "title":"Personal collision fixture"}')"""
)
psql(
    """insert into setting (library_id, key, version, value)
       values (33, 'groupSetting', 17, '"shared"')"""
)
psql(
    """insert into object (library_id, kind, key, version, data)
       values (22, 'item', 'CHKATT22', 3,
               '{"key":"CHKATT22","version":3,"itemType":"book",
                 "title":"Bob private item",
                 "collections":["COLL2222"],
                 "tags":[{"tag":"shared-tag"},{"tag":"book-only"}]}'),
              (22, 'item', 'PRIVNTE2', 3,
               '{"key":"PRIVNTE2","version":3,"itemType":"note",
                 "note":"Bob private note",
                 "collections":["COLL2222"],
                 "tags":[{"tag":"shared-tag"},{"tag":"note-only"}]}'),
              (22, 'item', 'PRIVATCH', 3,
               '{"key":"PRIVATCH","version":3,"itemType":"attachment",
                 "linkMode":"imported_file","filename":"private.pdf",
                 "contentType":"application/pdf","title":"Bob attachment",
                 "collections":["COLL2222"]}'),
              (22, 'item', 'PRIVANN2', 3,
               '{"key":"PRIVANN2","version":3,"itemType":"annotation",
                 "parentItem":"PRIVATCH","annotationType":"highlight",
                 "annotationText":"Visible annotation",
                 "tags":[{"tag":"annotation-only"}]}'),
              (22, 'item', 'TRSHNTE2', 3,
               '{"key":"TRSHNTE2","version":3,"itemType":"note",
                 "note":"Trashed private note","deleted":true}'),
              (22, 'item', 'TRSHANN2', 3,
               '{"key":"TRSHANN2","version":3,"itemType":"annotation",
                 "parentItem":"PRIVATCH","annotationType":"highlight",
                 "annotationText":"Trashed annotation","deleted":true}')"""
)
psql(
    """insert into object (library_id, kind, key, version, data)
       values (22, 'collection', 'COLL2222', 3,
               '{"key":"COLL2222","version":3,"name":"Private collection",
                 "parentCollection":false}')"""
)
psql(
    """insert into api_keys (id, user_id, name, token_hash)
       values
       (1001, 101, 'Alice desktop',
        decode('30946709724859f7e30069553145fcc7b4610e4fa1e42015c02c7546c52730f7', 'hex')),
       (1002, 202, 'Bob reader',
        decode('1601245df15c0f91020aaed3b59109703c77e1254eab802548d921b1e5253774', 'hex')),
       (1006, 202, 'Bob read only',
        decode('3f3f0b28d688250ab4da083a59d4a0b55fcd95d531a9849dd3f5116e98d95e14', 'hex')),
       (1005, 202, 'Bob desktop',
        decode('d777b9d2f600ae973eaea591e10ff1020d0f154c13c18be0b317bce4f652b30d', 'hex')),
       (1007, 202, 'Bob no-notes writer',
        decode('54299e610a6b8388e97182c0280ec5c998c48cab5c6618f782aefbcaa8abfa97', 'hex')),
       (1003, 202, 'Revoked',
        decode('e6dc6348b6d83af6db9a10d7224b6b0da3c340da34b76e66afd7bbf1e0ab30a8', 'hex'))"""
)
psql(
    """insert into api_key_user_permissions
       (api_key_id, library, notes, write, files)
       values
       (1001, true, true, true, true),
       (1002, true, false, false, true),
       (1006, true, true, false, true),
       (1005, true, true, true, true),
       (1007, true, false, true, true),
       (1003, true, true, true, true)"""
)
psql(
    """insert into api_key_all_groups_permissions (api_key_id, library, write)
       values (1001, true, true)"""
)
psql(
    """insert into api_key_group_permissions
       (api_key_id, user_id, group_id, library, write)
       values (1002, 202, 303, true, false)"""
)
psql("update api_keys set revoked_at = now() where id = 1003")


with subtest("same attachment key stays isolated across personal libraries"):
    psql(
        """insert into object (library_id, kind, key, version, data)
           select id, 'item', 'SHARED22', version,
                  jsonb_build_object(
                    'key', 'SHARED22', 'version', version,
                    'itemType', 'attachment', 'linkMode', 'imported_file',
                    'filename', 'shared.pdf')
           from library where id in (1, 22)"""
    )
    alice_token = machine.succeed(
        f"curl -sf -X POST {base}/users/101/items/SHARED22/file {api_headers} "
        f"-H 'Zotero-API-Key: {alice}' -H 'If-None-Match: *' "
        "-d 'md5=5d41402abc4b2a76b9719d911017c592&filename=alice.pdf&filesize=5&mtime=1' "
        "| jq -r .uploadKey"
    ).strip()
    machine.succeed(
        f"printf hello | curl -sf -X POST {base}/uploads/{alice_token} --data-binary @-"
    )
    machine.succeed(
        f"curl -sf -X POST {base}/users/101/items/SHARED22/file {api_headers} "
        f"-H 'Zotero-API-Key: {alice}' -H 'If-None-Match: *' -d 'upload={alice_token}'"
    )
    alice_location = machine.succeed(
        f"curl -sf -D /tmp/alice-file -o /dev/null {base}/users/101/items/SHARED22/file "
        f"{api_headers} -H 'Zotero-API-Key: {alice}' "
        "&& grep -i '^location:' /tmp/alice-file | tr -d '\\r' | awk '{print $2}'"
    ).strip()

    bob_token = machine.succeed(
        f"curl -sf -X POST {base}/users/202/items/SHARED22/file {api_headers} "
        f"-H 'Zotero-API-Key: {bob_full}' -H 'If-None-Match: *' "
        "-d 'md5=7d793037a0760186574b0282f2f435e7&filename=bob.pdf&filesize=5&mtime=2' "
        "| jq -r .uploadKey"
    ).strip()
    machine.succeed(
        f"printf world | curl -sf -X POST {base}/uploads/{bob_token} --data-binary @-"
    )
    machine.succeed(
        f"curl -sf -X POST {base}/users/202/items/SHARED22/file {api_headers} "
        f"-H 'Zotero-API-Key: {bob_full}' -H 'If-None-Match: *' -d 'upload={bob_token}'"
    )
    bob_blob_key = psql(
        "select blob_key from file where library_id = 22 and item_key = 'SHARED22'"
    )
    assert bob_blob_key.startswith("libraries/22/uploads/"), bob_blob_key
    assert bob_blob_key != psql(
        "select blob_key from file where library_id = 1 and item_key = 'CHKATT22'"
    )
    bob_location = machine.succeed(
        f"curl -sf -D /tmp/bob-file -o /dev/null {base}/users/202/items/SHARED22/file "
        f"{api_headers} -H 'Zotero-API-Key: {bob_full}' "
        "&& grep -i '^location:' /tmp/bob-file | tr -d '\\r' | awk '{print $2}'"
    ).strip()
    assert machine.succeed(f"curl -sf '{alice_location}'").strip() == "hello"
    assert machine.succeed(f"curl -sf '{bob_location}'").strip() == "world"

with subtest("recovery upload cannot cross bootstrap-user reconfiguration"):
    recovery_pending = machine.succeed(
        f"curl -sf -X POST {base}/users/101/items/SHARED22/file {api_headers} "
        f"-H 'Zotero-API-Key: {recovery}' "
        "-H 'If-Match: 5d41402abc4b2a76b9719d911017c592' "
        "-d 'md5=7d793037a0760186574b0282f2f435e7&filename=r.pdf&filesize=5&mtime=4' "
        "| jq -r .uploadKey"
    ).strip()
    psql(
        """update pending_uploads set bootstrap_user_id = 202
           where library_id = 1 and item_key = 'SHARED22'"""
    )
    restart_xotero()
    before = body_admission_snapshot()
    assert incomplete_body_status(f"/uploads/{recovery_pending}") == "403"
    assert body_admission_snapshot() == before
    assert (
        http_code(f"/uploads/{recovery_pending}", method="POST", body="world") == "403"
    )
    psql(
        """update pending_uploads
           set created_at = now() - interval '2 hours',
               expires_at = now() - interval '1 hour'
           where library_id = 1 and item_key = 'SHARED22'"""
    )

with subtest("revoked key cannot finish an authorized upload"):
    psql(
        """insert into object (library_id, kind, key, version, data)
           select id, 'item', 'REVKE222', version,
                  jsonb_build_object(
                    'key', 'REVKE222', 'version', version,
                    'itemType', 'attachment', 'linkMode', 'imported_file',
                    'filename', 'revoked.pdf')
           from library where id = 22"""
    )
    pending_token = machine.succeed(
        f"curl -sf -X POST {base}/users/202/items/REVKE222/file {api_headers} "
        f"-H 'Zotero-API-Key: {bob_full}' -H 'If-None-Match: *' "
        "-d 'md5=7d793037a0760186574b0282f2f435e7&filename=r.pdf&filesize=5&mtime=3' "
        "| jq -r .uploadKey"
    ).strip()
    restart_xotero()
    psql("update api_keys set revoked_at = now() where id = 1005")
    before = body_admission_snapshot()
    assert incomplete_body_status(f"/uploads/{pending_token}") == "403"
    assert body_admission_snapshot() == before
    assert http_code(f"/uploads/{pending_token}", method="POST", body="world") == "403"

with subtest("gzip admission enforces exact public and authenticated boundaries"):
    before = body_admission_snapshot()
    for corruption in ("truncated", "crc"):
        assert gzip_body_status("/users/101/items", 64, recovery, corruption) == "400"
    assert (
        gzip_body_status("/users/101/items", 256 * 1024 * 1024 + 1, recovery) == "413"
    )
    assert body_admission_snapshot() == before
    boundary_before = json.loads(body_admission_snapshot())
    version_before = int(psql("select version from library where id = 1"))
    assert (
        psql("select count(*) from object where library_id = 1 and key = 'BNDRY222'")
        == "0"
    )
    assert (
        gzip_body_status(
            "/users/101/items", 256 * 1024 * 1024, recovery, version=version_before
        )
        == "200"
    )
    version_after = int(psql("select version from library where id = 1"))
    boundary_after = json.loads(body_admission_snapshot())
    assert version_after == version_before + 1
    assert boundary_after[2] == boundary_before[2] + 1
    assert boundary_after[1] == boundary_before[1]
    assert boundary_after[3] == boundary_before[3]
    print(f"gzip-boundary-version before={version_before} after={version_after}")
