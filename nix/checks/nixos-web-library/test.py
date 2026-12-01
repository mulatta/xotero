import shlex
import uuid

title = f"Private Web Library book {uuid.uuid4().hex}"
start_all()
machine.wait_for_unit("rustfs.service")
machine.wait_for_unit("xotero.service")
machine.wait_for_open_port(8189)
machine.wait_for_unit("web-library-static.service")
machine.wait_for_open_port(8090)

sql = f"""
    insert into object (library_id, kind, key, version, data)
    select library_id, 'item', 'WEBBOOK2', 0,
           jsonb_build_object('key', 'WEBBOOK2', 'version', 0, 'itemType', 'book',
                              'title', '{title}', 'creators', jsonb_build_array())
    from personal_libraries where user_id = 101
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
