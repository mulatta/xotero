import json
import re
import shlex
import uuid

title = f"Private Web Library book {uuid.uuid4().hex}"
start_all()
machine.wait_for_unit("rustfs.service")
machine.wait_for_unit("xotero.service")
machine.wait_for_open_port(8189)
machine.wait_for_unit("web-library-static.service")
machine.wait_for_open_port(8090)

cors = {
    "CORSRules": [
        {
            "AllowedOrigins": ["https://library.example.test"],
            "AllowedMethods": ["GET"],
            "AllowedHeaders": ["Range"],
            "ExposeHeaders": ["Content-Range"],
        }
    ]
}
machine.succeed("aws s3 mb s3://zotero")
machine.succeed(
    "aws s3api put-bucket-cors --bucket zotero --cors-configuration "
    + shlex.quote(json.dumps(cors))
)
machine.succeed("printf notes | aws s3 cp - s3://zotero/notes.txt")

sql = f"""
    insert into object (library_id, kind, key, version, data)
    select library_id, 'item', 'WEBBOOK2', 0,
           jsonb_build_object('key', 'WEBBOOK2', 'version', 0, 'itemType', 'book',
                              'title', '{title}', 'creators', jsonb_build_array(),
                              'tags', jsonb_build_array(jsonb_build_object('tag', 'Manuscripts')))
    from personal_libraries where user_id = 101;
    insert into object (library_id, kind, key, version, data)
    select library_id, 'item', 'WEBATT22', 0,
           jsonb_build_object('key', 'WEBATT22', 'itemType', 'attachment', 'linkMode', 'imported_file',
                              'contentType', 'text/plain', 'title', 'Browser attachment')
    from personal_libraries where user_id = 101;
    insert into file (library_id, item_key, md5, blob_md5, filename, filesize, mtime, version, blob_key)
    select library_id, 'WEBATT22', md5('notes'), md5('notes'), 'notes.txt', 5, 0, 0, 'notes.txt'
    from personal_libraries where user_id = 101;
"""
machine.succeed(
    f"sudo -u xotero psql -v ON_ERROR_STOP=1 -d xotero -c {shlex.quote(sql)}"
)
machine.succeed("install -d -m 750 -g nginx /run/web-library-tls")
machine.succeed(
    "openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 1 "
    "-subj '/CN=Web Library test CA' -addext basicConstraints=critical,CA:TRUE "
    "-keyout /run/web-library-tls/ca-key.pem -out /run/web-library-tls/ca.pem"
)
machine.succeed(
    "openssl req -new -newkey rsa:2048 -sha256 -nodes "
    "-subj /CN=library.example.test -addext subjectAltName=DNS:library.example.test "
    "-keyout /run/web-library-tls/host-key.pem -out /run/web-library-tls/host.csr"
)
machine.succeed(
    "openssl x509 -req -sha256 -days 1 -copy_extensions copy "
    "-in /run/web-library-tls/host.csr -CA /run/web-library-tls/ca.pem "
    "-CAkey /run/web-library-tls/ca-key.pem -out /run/web-library-tls/host.pem"
)
machine.succeed(
    "chgrp nginx /run/web-library-tls/host-key.pem",
    "chmod 640 /run/web-library-tls/host-key.pem",
)
machine.succeed("systemctl start nginx.service")
machine.wait_for_open_port(443)

status, output = machine.execute(
    f"python /etc/xotero-test/browser.py {shlex.quote(title)}"
)
print(output, flush=True)
machine.copy_from_machine("/tmp/web-library-network.json")
if status == 0:
    machine.copy_from_machine("/tmp/web-library.png")
assert status == 0, output

edit = json.loads(machine.succeed("cat /tmp/web-library-network.json"))["edit"]
key = edit["key"]
assert re.fullmatch(r"[2-9A-NP-Z]{8}", key)
stored = f"""
    select count(*), count(*) filter (
        where key = '{key}' and version = {int(edit["editedVersion"])}
          and data->>'title' = '{title} edited'
    )
    from object join personal_libraries using (library_id)
    where user_id = 101 and kind = 'item' and item_type = 'book'
"""
assert (
    machine.succeed(
        f"sudo -u xotero psql -v ON_ERROR_STOP=1 -At -d xotero -c {shlex.quote(stored)}"
    ).strip()
    == "2|1"
)
