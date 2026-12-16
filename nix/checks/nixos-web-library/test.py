import json
import re
import shlex
import uuid
from urllib.parse import parse_qs, urlsplit

title = f"Private Web Library book {uuid.uuid4().hex}"
term = "index" + uuid.uuid4().hex
content = f"The manuscript contains {term}."
api_origin = "https://api.example.test"
start_all()
machine.wait_for_unit("rustfs.service")
machine.wait_for_unit("xotero.service")
machine.wait_for_open_port(8189)

machine.succeed("aws s3 mb s3://zotero")
machine.succeed(
    "aws s3api put-bucket-cors --bucket zotero "
    "--cors-configuration file:///etc/xotero-test/cors.json"
)
machine.succeed("printf notes | aws s3 cp - s3://zotero/notes.txt")

sql = f"""
    insert into object (library_id, kind, key, version, data)
    select library_id, 'item', 'WEBTRSH2', 0,
           jsonb_build_object('key', 'WEBTRSH2', 'itemType', 'book',
                              'title', 'Discarded manuscript', 'deleted', 1)
    from personal_libraries where user_id = 101;
    insert into object (library_id, kind, key, version, data)
    select library_id, 'item', 'WEBBOOK2', 0,
           jsonb_build_object('key', 'WEBBOOK2', 'version', 0, 'itemType', 'book',
                              'title', '{title}', 'inPublications', true, 'creators', jsonb_build_array(),
                              'url', 'https://example.test/book',
                              'collections', jsonb_build_array('WEBCLL23'),
                              'tags', jsonb_build_array(jsonb_build_object('tag', 'Manuscripts')))
    from personal_libraries where user_id = 101;
    insert into object (library_id, kind, key, version, data)
    select library_id, 'item', 'WEBFULL2', 0,
           jsonb_build_object('key', 'WEBFULL2', 'version', 0, 'itemType', 'attachment',
                              'linkMode', 'imported_file', 'title', 'Indexed manuscript',
                              'collections', jsonb_build_array('WEBCLL02'),
                              'contentType', 'application/pdf')
    from personal_libraries where user_id = 101;
    insert into object (library_id, kind, key, version, data)
    select library_id, 'collection', fixture.key, 0,
           jsonb_build_object('key', fixture.key, 'version', 0, 'name', fixture.name,
                              'parentCollection', fixture.parent)
    from personal_libraries
    cross join (values ('WEBCLL23', 'Web page one', 'false'::jsonb),
                       ('WEBCLL02', 'Web page two', '"WEBCLL23"'::jsonb)) fixture(key, name, parent)
    where user_id = 101;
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
machine.succeed("install -d -m 751 -g nginx /run/web-library-tls")
machine.succeed(
    "openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 1 "
    "-subj '/CN=Web Library test CA' -addext basicConstraints=critical,CA:TRUE "
    "-addext keyUsage=critical,keyCertSign,cRLSign "
    "-keyout /run/web-library-tls/ca-key.pem -out /run/web-library-tls/ca.pem"
)
machine.succeed(
    "openssl req -new -newkey rsa:2048 -sha256 -nodes "
    "-subj /CN=library.example.test "
    "-addext subjectAltName=DNS:library.example.test,DNS:api.example.test,DNS:third.example.test,"
    "DNS:translation.example.test,DNS:eutils.ncbi.nlm.nih.gov,DNS:recognizer.example.test,"
    "DNS:doi.org,DNS:export.arxiv.org,DNS:lx2.loc.gov "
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


def set_password(username: str) -> None:
    pipeline = (
        "cd /etc/xotero-test && "
        + shlex.join(["python", "-c", PASSWORD_SCRIPT, username])
        + " | XOTERO_DATABASE_URL='postgres:///xotero?host=/run/postgresql' "
        + shlex.join(
            [
                "xotero",
                "user",
                "set-password",
                "--username",
                username,
                "--password-file",
                "/dev/stdin",
            ]
        )
    )
    machine.succeed(shlex.join(["sudo", "-u", "xotero", "sh", "-c", pipeline]))


PASSWORD_SCRIPT = "import sys, credentials; print(credentials.password(sys.argv[1]))"
set_password("reader")
machine.succeed("systemctl start nginx.service")
machine.wait_for_open_port(443)
machine.succeed("install -d -m 1777 /tmp/web-library-requests")

with subtest("Web Library serves the configured page at root and browser routes"):
    for route in ("/", "/groups/909/items"):
        page = machine.succeed(
            "curl --fail --silent --show-error --max-time 15 "
            "--cacert /run/web-library-tls/ca.pem "
            f"https://library.example.test{route}"
        )
        assert '<button id="sign-in" type="button" hidden>' in page, route
        assert 'id="zotero-web-library-config"' in page, route
        assert '<script type="module" src="/session.js">' in page, route

with subtest("Missing assets do not fall back to the Web Library page"):
    for path in (
        "missing.js",
        "reader/missing.js",
        "note-editor/missing.css",
        "pdf-worker/missing.js",
        "locales/missing.xml",
        "fonts/missing.woff2",
    ):
        status = machine.succeed(
            "curl --silent --show-error --max-time 15 "
            "--cacert /run/web-library-tls/ca.pem --output /dev/null "
            "--write-out '%{http_code}' "
            f"https://library.example.test/static/web-library/{path}"
        )
        assert status == "404", (path, status)

with subtest("HTTPS serves the pinned Web Library assets"):
    for path, media_types in (
        ("zotero-web-library.js", ("text/javascript", "application/javascript")),
        ("zotero-web-library.css", ("text/css",)),
        ("reader/reader.html", ("text/html",)),
        ("note-editor/editor.html", ("text/html",)),
        ("pdf-worker/worker.js", ("text/javascript", "application/javascript")),
        ("locales/locales-en-US.xml", ("application/xml", "text/xml")),
        ("fonts/36AC02_5_0.woff2", ("font/woff2",)),
    ):
        status, media_type, size = machine.succeed(
            "curl --fail --silent --show-error --max-time 15 "
            "--cacert /run/web-library-tls/ca.pem --output /dev/null "
            "--write-out '%{http_code} %{content_type} %{size_download}' "
            f"https://library.example.test/static/web-library/{path}"
        ).split()
        assert status == "200" and media_type in media_types and int(size) > 0, (
            path,
            status,
            media_type,
            size,
        )

deadline_marker = f"/xotero/deadline-{uuid.uuid4().hex}"
machine.succeed(
    shlex.join(
        [
            "systemd-run",
            "--unit=proxy-deadlines",
            "--no-block",
            "--service-type=oneshot",
            "--property=RemainAfterExit=yes",
            "--property=StandardOutput=file:/tmp/proxy-deadlines.json",
            "--working-directory=/etc/xotero-test",
            "--setenv=PATH",
            "python",
            "-m",
            "proxy_deadlines",
            urlsplit(api_origin).hostname or "",
            deadline_marker,
        ]
    )
)

status, output = machine.execute(
    "cd /etc/xotero-test && NODE_EXTRA_CA_CERTS=/run/web-library-tls/ca.pem "
    + shlex.join(["python", "-m", "browser", title, term, content, api_origin])
)
print(output, flush=True)
machine.copy_from_machine("/tmp/web-library-network.json")
if status == 0:
    machine.copy_from_machine("/tmp/web-library.png")
assert status == 0, output

report = json.loads((machine.out_dir / "web-library-network.json").read_text())
edit = report["edit"]
key = edit["key"]
assert re.fullmatch(r"[2-9A-NP-Z]{8}", key)
upload = report["upload"]
uploaded_key = upload["key"]
unregistered_key = upload["unregisteredKey"]
assert re.fullmatch(r"[2-9A-NP-Z]{8}", uploaded_key)
assert re.fullmatch(r"[2-9A-NP-Z]{8}", unregistered_key)
assert upload["storage"] == 201 and upload["registration"] == 204
assert upload["afterLogout"] == 401
with subtest("Chromium preflights reach the API"):
    requests = machine.succeed("cat /var/log/nginx/web-preflight.log").splitlines()
    base = "https://library.example.test"
    for method, path in [
        ("GET", "/keys/current"),
        ("POST", "/xotero/auth/refresh"),
        ("POST", "/users/101/items"),
        ("POST", f"/users/101/items/{uploaded_key}/file"),
        ("PATCH", f"/users/101/items/{key}"),
    ]:
        assert any(
            line.split()[:3] == [base, method, path]
            and 200 <= int(line.split()[3]) < 300
            for line in requests
        ), requests
    machine.copy_from_machine("/var/log/nginx/web-preflight.log")
with subtest("The UI and third host receive no credentials"):
    received = machine.succeed(
        "cat /var/log/nginx/web-public-requests.log"
    ).splitlines()
    assert "library.example.test GET / absent" in received, received
    assert "third.example.test GET /probe absent" in received, received
    assert "third.example.test GET / absent" in received, received
    assert all(line.split()[-1] == "absent" for line in received), received
    machine.copy_from_machine("/var/log/nginx/web-public-requests.log")
stored = f"""
    select count(*), count(*) filter (
        where key = '{key}' and version = {int(edit["editedVersion"])}
          and data->>'title' = '{title} edited'
    )
    from object join personal_libraries using (library_id)
    where user_id = 101 and kind = 'item'
"""
assert (
    machine.succeed(
        f"sudo -u xotero psql -v ON_ERROR_STOP=1 -At -d xotero -c {shlex.quote(stored)}"
    ).strip()
    == "7|1"
)


with subtest("Only the verified browser attachment has a registered file"):
    stored_file = f"""
        select item_key, filename, filesize, file.version, object.version
        from file join personal_libraries using (library_id)
        join object using (library_id)
        where user_id = 101 and object.kind = 'item' and object.key = item_key
          and item_key in ('{uploaded_key}', '{unregistered_key}')
    """
    version = int(upload["renamedVersion"])
    assert (
        machine.succeed(
            f"sudo -u xotero psql -v ON_ERROR_STOP=1 -At -d xotero -c {shlex.quote(stored_file)}"
        ).strip()
        == f"{uploaded_key}|w9 renamed.bin|6|{version}|{version}"
    )

with subtest("A reader replaces a personal attachment and downloads the new file"):
    machine.succeed(
        f"cd /etc/xotero-test && python -m replace_file {shlex.quote(api_origin)} {shlex.quote(uploaded_key)}"
    )
    machine.copy_from_machine("/tmp/web-library-replace-file.json")

with subtest("Moving and creating collections under a parent persist both writes"):
    collection = report["collection"]
    subcollection = report["subcollection"]
    collection_key = collection["key"]
    subcollection_key = subcollection["key"]
    assert re.fullmatch(r"[2-9A-NP-Z]{8}", collection_key)
    assert re.fullmatch(r"[2-9A-NP-Z]{8}", subcollection_key)
    assert collection["parent"] == "WEBCLL23"
    assert subcollection["parent"] == "WEBCLL23"
    assert subcollection["nameAfterReload"] == title + " subcollection"
    stored_collection = f"""
        select count(*), count(*) filter (
            where key = '{collection_key}' and object.version = {int(collection["version"])}
              and library.version > object.version
              and data->>'parentCollection' = 'WEBCLL23'
              and data->>'name' = '{title} collection renamed'
        ), count(*) filter (
            where key = '{subcollection_key}' and object.version = {int(subcollection["version"])}
              and library.version > object.version
              and data->>'parentCollection' = 'WEBCLL23'
              and data->>'name' = '{title} subcollection'
        )
        from object join personal_libraries using (library_id)
        join library on library.id = object.library_id
        where personal_libraries.user_id = 101 and object.kind = 'collection'
    """
    assert (
        machine.succeed(
            f"sudo -u xotero psql -v ON_ERROR_STOP=1 -At -d xotero -c {shlex.quote(stored_collection)}"
        ).strip()
        == "4|1|1"
    )

search = report["search"]
assert search["matchingKeys"] == [key], search
assert search["selectedKey"] == key, search
assert search["titleAfterReload"] == title + " edited", search

with subtest("Web Library finds committed attachment full text immediately"):
    fulltext = report["fulltext"]
    assert fulltext["titleSearchKeys"] == [], fulltext
    assert fulltext["fulltextSearchKeys"] == ["WEBFULL2"], fulltext
    assert fulltext["visibleTitle"] == "Indexed manuscript", fulltext
    assert fulltext["item"]["data"] == {
        "content": content,
        "indexedChars": len(content),
        "totalChars": len(content),
    }, fulltext

with subtest("Reloading an Everything search finds newly indexed text"):
    machine.succeed(
        f"cd /etc/xotero-test && python -m fulltext_refresh {shlex.quote(api_origin)}"
    )

with subtest("The client refreshes an Everything search after a simulated rebuild"):
    machine.succeed(
        "cd /etc/xotero-test && NODE_EXTRA_CA_CERTS=/run/web-library-tls/ca.pem "
        + shlex.join(["python", "-m", "fulltext_refresh", api_origin, "--rebuild"])
    )

with subtest("A reader adds and removes a personal item from a collection"):
    status, output = machine.execute(
        f"cd /etc/xotero-test && python -m collection_membership {shlex.quote(api_origin)}"
    )
    machine.copy_from_machine("/tmp/web-library-collection-membership.json")
    assert status == 0, output

with subtest("Schema, group, and attachment links use the configured API"):
    machine.succeed(
        f"cd /etc/xotero-test && python -m origin_links {shlex.quote(api_origin)}"
    )

attachment_parent_sql = """
    insert into object (library_id, kind, key, version, data)
    select library_id, 'item', fixture.key, 0,
           jsonb_strip_nulls(jsonb_build_object(
               'key', fixture.key, 'version', 0, 'itemType', fixture.item_type,
               'title', fixture.title, 'parentItem', fixture.parent, 'date', fixture.year,
               'creators', case when fixture.author is not null then jsonb_build_array(
                   jsonb_build_object('creatorType', 'author', 'firstName', 'Alex',
                                      'lastName', fixture.author)) end,
               'linkMode', case when fixture.parent is not null then 'linked_url' end,
               'url', case when fixture.parent is not null then 'https://example.test/' end
           ))
    from personal_libraries
    cross join (values
        ('PARENT22', 'book', 'First source', null, 'Reed', '1994'),
        ('PARENT33', 'book', 'Second source', null, 'Shaw', '2007'),
        ('ATTACH22', 'attachment', 'First source appendix', 'PARENT22', null, null),
        ('ATTACH33', 'attachment', 'Second source appendix', 'PARENT33', null, null)
    ) fixture(key, item_type, title, parent, author, year)
    where user_id = 101
"""
machine.succeed(
    f"sudo -u xotero psql -v ON_ERROR_STOP=1 -d xotero -c {shlex.quote(attachment_parent_sql)}"
)

with subtest("A reader opens the selected book's attachments in fresh profiles"):
    failed_profiles = []
    profiles = range(1, 6)
    for profile in profiles:
        status, output = machine.execute(
            f"cd /etc/xotero-test && python -m attachment_exploration {profile} {shlex.quote(api_origin)}"
        )
        print(output, flush=True)
        machine.copy_from_machine(f"/tmp/web-library-children-{profile}.json")
        if status:
            failed_profiles.append(profile)
    assert not failed_profiles, failed_profiles


def check_exports(*, group: bool) -> None:
    machine.wait_for_unit("xotero-translation.service")
    machine.wait_for_open_port(1969)
    arguments = ["python", "-m", "selected_exports", api_origin]
    if group:
        arguments.append("--group")
    print(machine.succeed("cd /etc/xotero-test && " + shlex.join(arguments)))


def check_citations(*, group: bool) -> None:
    log = "/var/log/nginx/web-public-requests.log"
    offset = int(machine.succeed(f"wc -l < {log}"))
    arguments = ["python", "-m", "citation_clipboard", api_origin]
    report_name = "citation-clipboard"
    if group:
        arguments.append("--group")
        report_name = "group-citations"
    status, output = machine.execute("cd /etc/xotero-test && " + shlex.join(arguments))
    print(output, flush=True)
    assert status == 0, output
    result = f"/tmp/web-library-{report_name}.json"
    machine.copy_from_machine(result)
    receipt = json.loads(machine.succeed(f"cat {result}"))
    requests = machine.succeed(f"tail -n +{offset + 1} {log}").splitlines()
    for asset in receipt["assets"]:
        url = urlsplit(asset)
        received = [
            line.split()[-1]
            for line in requests
            if line.split()[:3] == [url.hostname, "GET", url.path]
        ]
        assert received and set(received) == {"absent"}, (asset, received)


with subtest("A reader exports two books and receives IDs from the configured API"):
    check_exports(group=False)

with subtest("Add File attaches the upload to the selected personal book"):
    machine.succeed(
        "cd /etc/xotero-test && NODE_EXTRA_CA_CERTS=/run/web-library-tls/ca.pem "
        + shlex.join(["python", "-m", "parent_attachment", api_origin])
    )

with subtest("A member opens and filters a group before its owner removes them"):
    machine.succeed("printf 'group notes' | aws s3 cp - s3://zotero/group-notes.txt")
    group_sql = """
        insert into users (id, username, display_name)
            values (202, 'group-owner', 'Zoe Owner');
        insert into external_identities (issuer, subject, user_id)
            values ('https://id.example.test', 'group-owner', 202);
        insert into library (id, kind) values (22, 'personal'), (99, 'group'), (100, 'group');
        insert into personal_libraries (user_id, library_id) values (202, 22);
        insert into groups (id, library_id, owner_user_id, name, library_editing, file_editing)
            values (909, 99, 202, 'Reading Group', 'admins', 'admins'),
                   (910, 100, 202, 'Private Group', 'admins', 'admins');
        insert into group_memberships (group_id, user_id, role)
            values (909, 202, 'owner'), (910, 202, 'owner'), (909, 101, 'member');
        insert into object (library_id, kind, key, version, created_by_user_id, data)
            values (99, 'item', 'GRPBQQK2', 0, 202, '{"key":"GRPBQQK2","version":0,
                     "itemType":"book","title":"Shared reading","creators":[]}'),
                   (99, 'item', 'GRPFIELD', 0, 101, '{"key":"GRPFIELD","version":0,
                     "itemType":"book","title":"Field notes","tags":[{"tag":"Fieldwork"}]}'),
                   (22, 'item', 'PRIVATE2', 0, null, '{"key":"PRIVATE2","version":0,
                     "itemType":"book","title":"Owner reading"}'),
                   (99, 'item', 'GRPTQP22', 0, null, '{"key":"GRPTQP22","version":0,
                     "itemType":"attachment","title":"Group attachment",
                     "linkMode":"imported_file","contentType":"text/plain"}'),
                   (99, 'item', 'GRPATT22', 0, null, '{"key":"GRPATT22","version":0,
                     "itemType":"attachment","title":"Shared notes","parentItem":"GRPBQQK2",
                     "linkMode":"imported_file","contentType":"text/plain"}');
        insert into object (library_id, kind, key, version, data)
            select library_id, 'item', 'PRVREAD2', 0, '{"key":"PRVREAD2","version":0,
                    "itemType":"book","title":"Personal reading","tags":[{"tag":"Fieldwork"}]}'
            from personal_libraries where user_id = 101;
        insert into file (library_id, item_key, md5, blob_md5, filename, filesize, mtime, version, blob_key)
            values (99, 'GRPTQP22', md5('group notes'), md5('group notes'),
                    'group-notes.txt', 11, 0, 0, 'group-notes.txt'),
                   (99, 'GRPATT22', md5('group notes'), md5('group notes'),
                    'group-notes.txt', 11, 0, 0, 'group-notes.txt');
    """
    machine.succeed(
        f"sudo -u xotero psql -v ON_ERROR_STOP=1 -d xotero -c {shlex.quote(group_sql)}"
    )
    set_password("group-owner")
    status, output = machine.execute(
        f"PYTHONPATH=/etc/xotero-test python /etc/xotero-test/group_navigation.py {shlex.quote(api_origin)}"
    )
    if status:
        print(
            machine.succeed("cat /var/log/nginx/web-group-management.log"), flush=True
        )
    assert status == 0, output
    machine.copy_from_machine("/tmp/web-library-group-navigation.json")

with subtest("A reader adds and removes a tag on a personal item"):
    machine.succeed(
        f"PYTHONPATH=/etc/xotero-test python /etc/xotero-test/item_tags.py {shlex.quote(api_origin)}"
    )

with subtest("The proxy cuts slow and idle clients before xotero reads them"):
    machine.wait_for_unit("proxy-deadlines.service")
    timings = json.loads(machine.succeed("cat /tmp/proxy-deadlines.json"))
    print(timings, flush=True)
    received = machine.succeed("journalctl -u xotero.service --no-pager -o cat")
    assert f"{deadline_marker}-control" in received, (
        "the control request never reached xotero"
    )
    assert f"{deadline_marker}-header" not in received, (
        "a partial header reached xotero"
    )
    assert f"{deadline_marker}-body" not in received, "a partial body reached xotero"
    assert 58 <= timings["header"] <= 62, timings
    assert 58 <= timings["body_since_last_byte"] <= 62, timings
    assert timings["body_since_headers"] >= 70, timings
    assert 73 <= timings["keepalive"] <= 77, timings

with subtest("A reader trashes, restores and permanently deletes a personal item"):
    status, output = machine.execute(
        f"cd /etc/xotero-test && python -m item_trash {shlex.quote(api_origin)}"
    )
    machine.copy_from_machine("/tmp/web-library-item-trash.json")
    assert status == 0, output

with subtest("A reader creates and edits a personal note in the Web Library editor"):
    status, output = machine.execute(
        f"cd /etc/xotero-test && python -m personal_notes {shlex.quote(api_origin)}"
    )
    notes_report = "/tmp/web-library-personal-notes.json"
    machine.copy_from_machine(notes_report)
    assert status == 0, output
    note = json.loads(machine.succeed(f"cat {notes_report}"))
    stored_note = """
        select jsonb_build_array(key, object.version, data->>'note')
        from object join personal_libraries using (library_id)
        where user_id = 101 and kind = 'item' and data->>'itemType' = 'note'
          and data->>'parentItem' is null
    """
    saved_note = machine.succeed(
        f"sudo -u xotero psql -XAt -v ON_ERROR_STOP=1 -d xotero -c {shlex.quote(stored_note)}"
    )
    final_save = note["saves"][-1]
    assert [json.loads(line) for line in saved_note.splitlines()] == [
        [note["key"], final_save["version"], final_save["html"]]
    ], saved_note

with subtest("A stale title edit shows the conflict and preserves the first save"):
    conflict_sql = """
        insert into object (library_id, kind, key, version, data)
        select library.id, 'item', 'EDITBK22', library.version, jsonb_build_object(
            'key', 'EDITBK22', 'version', library.version, 'itemType', 'book',
            'title', 'Book before concurrent edits')
        from library join personal_libraries on library.id = library_id
        where user_id = 101 returning version
    """
    psql = "sudo -u xotero psql -v ON_ERROR_STOP=1 -qAt -d xotero -c "
    initial_version = int(machine.succeed(psql + shlex.quote(conflict_sql)))
    status, output = machine.execute(
        f"cd /etc/xotero-test && python -m edit_conflict {shlex.quote(api_origin)} {initial_version}"
    )
    print(output, flush=True)
    conflict_stored = """
        select data->>'title', object.version, data->>'version', library.version
        from object join personal_libraries using (library_id)
        join library on library.id = object.library_id
        where user_id = 101 and object.kind = 'item' and object.key = 'EDITBK22'
    """
    stored = machine.succeed(psql + shlex.quote(conflict_stored)).strip()
    print(f"Stored conflict fixture: {stored}", flush=True)
    if status:
        _, trace = machine.execute("cat /tmp/web-library-edit-conflict.json")
        print(trace, flush=True)
    assert status == 0, output
    machine.copy_from_machine("/tmp/web-library-edit-conflict.json")
    final_version = initial_version + 1
    assert (
        stored
        == f"Title saved by editor A|{final_version}|{final_version}|{final_version}"
    ), stored


def check_recognition(*, group: bool) -> None:
    machine.wait_for_unit("web-library-recognizer.service")
    machine.wait_for_open_port(8092)
    args = ["python", "-m", "pdf_recognition", api_origin]
    if group:
        args.append("--group")
    status, output = machine.execute("cd /etc/xotero-test && " + shlex.join(args))
    print(output, flush=True)
    print(
        machine.succeed("journalctl -u web-library-recognizer --no-pager"), flush=True
    )
    assert status == 0, output


with subtest(
    "PDF recognition renames the attachment and undo restores the original file"
):
    check_recognition(group=False)

with subtest("The Zotero Reader renders an authorized PDF and its stored annotation"):
    machine.succeed(
        f"cd /etc/xotero-test && python -m pdf_reader {shlex.quote(api_origin)}"
    )
    machine.copy_from_machine("/tmp/web-library-pdf-reader.json")

with subtest("A reader highlights, underlines, draws and adds text to a PDF"):
    machine.succeed(
        f"cd /etc/xotero-test && python -m reader_annotations {shlex.quote(api_origin)}"
    )

with subtest("The first stream update reaches empty and loading personal libraries"):
    first_stream_sql = """
        insert into users (id, username, display_name)
            values (404, 'first-stream', 'First Stream Reader');
        insert into library (id, kind) values (104, 'personal');
        insert into personal_libraries (user_id, library_id) values (404, 104);
        insert into external_identities (issuer, subject, user_id)
            values ('https://id.example.test', 'first-stream', 404);
    """
    machine.succeed(
        f"sudo -u xotero psql -v ON_ERROR_STOP=1 -d xotero -c {shlex.quote(first_stream_sql)}"
    )
    set_password("first-stream")
    print(
        machine.succeed(
            "cd /etc/xotero-test && NODE_EXTRA_CA_CERTS=/run/web-library-tls/ca.pem "
            + shlex.join(["python", "-m", "first_stream_update", api_origin])
        ),
        flush=True,
    )

with subtest("Native Web Library streaming recovers from a listener disconnect"):
    print(
        machine.succeed(
            "cd /etc/xotero-test && NODE_EXTRA_CA_CERTS=/run/web-library-tls/ca.pem "
            "python -m native_stream "
            + shlex.join([api_origin, key, search["titleAfterReload"]])
        ),
        flush=True,
    )
    machine.copy_from_machine("/tmp/web-library-stream-subscription.json")

with subtest("Disabled streaming opens no WebSocket"):
    machine.succeed(
        "/run/booted-system/specialisation/no-stream/bin/switch-to-configuration test"
    )
    try:
        machine.wait_for_unit("xotero.service")
        machine.wait_for_open_port(8189)
        machine.succeed(
            "cd /etc/xotero-test && python -m native_stream --disabled "
            + shlex.join([api_origin, search["titleAfterReload"]])
        )
    finally:
        machine.succeed("/run/booted-system/bin/switch-to-configuration test")
        machine.wait_for_unit("xotero.service")
        machine.wait_for_open_port(8189)

with subtest("Sorting and virtual list selection survive reloading"):
    sorting_sql = """
        insert into object (library_id, kind, key, version, data)
        select library_id, 'collection', fixture.key, 0,
               jsonb_build_object('key', fixture.key, 'version', 0, 'name', fixture.name)
        from personal_libraries
        cross join (values ('SRTCQ222', 'Sort fixtures'), ('TTLCQ222', 'Title sort fixtures'))
            fixture(key, name)
        where user_id = 101;
        insert into object (library_id, kind, key, version, data)
        select library_id, 'item', fixture.key, 0, jsonb_build_object(
            'key', fixture.key, 'version', 0, 'itemType', 'book', 'title', fixture.title,
            'date', fixture.date, 'creators', fixture.creators, 'collections', jsonb_build_array('SRTCQ222'))
        from personal_libraries cross join (values
            ('SRTBK222', 'First', '2021-07-10', '[{"creatorType":"author","lastName":"Moss"}]'::jsonb),
            ('SRTBK333', 'Second', '2010', '[]'::jsonb),
            ('SRTBK444', 'Third', '', '[{"creatorType":"editor","lastName":"Zulu"},
                                    {"creatorType":"author","lastName":"Able"}]'::jsonb)
        ) fixture(key, title, date, creators)
        where user_id = 101;
        insert into object (library_id, kind, key, version, data)
        select library_id, 'item', fixture.key, 0, jsonb_build_object(
            'key', fixture.key, 'version', 0, 'itemType', 'book', 'title', fixture.title,
            'collections', jsonb_build_array('TTLCQ222'))
        from personal_libraries cross join (values
            ('TTLBBK22', ''),
            ('TTLBBK23', 'A Yarrow'),
            ('TTLBBK24', 'An Ash'),
            ('TTLBBK25', 'Cedar'),
            ('TTLBBK26', 'The Alder'),
            ('TTLBBK27', '“Willow”'),
            ('TTLBBK28', 'Yew')
        ) fixture(key, title)
        where user_id = 101;
        insert into object (library_id, kind, key, version, data)
        select library_id, 'collection', 'PAGCQQ22', 0,
               '{"key":"PAGCQQ22","version":0,"name":"Paging fixtures"}'
        from personal_libraries where user_id = 101;
        insert into object (library_id, kind, key, version, data)
        select library_id, 'item', fixture.key, 0,
               jsonb_build_object('key', fixture.key,
                   'version', 0, 'itemType', 'book', 'title', 'Paging ' || fixture.number,
                   'creators', '[]'::jsonb, 'collections', jsonb_build_array('PAGCQQ22'))
        from personal_libraries cross join (
            select 'PAGB' || translate(lpad(n::text, 4, '0'), '0123456789', '23456789AB') as key,
                   lpad(n::text, 4, '0') as number
            from generate_series(1, 80) as series(n)
        ) fixture
        where user_id = 101
    """
    machine.succeed(
        f"sudo -u xotero psql -v ON_ERROR_STOP=1 -d xotero -c {shlex.quote(sorting_sql)}"
    )
    machine.succeed(
        f"cd /etc/xotero-test && python -m sorting {shlex.quote(api_origin)}"
    )

with subtest(
    "Add By Identifier translates a local PubMed record and reports a missing PMID"
):
    machine.succeed("systemctl start identifier-translation.service")
    machine.wait_for_open_port(1971)
    status, output = machine.execute(
        f"cd /etc/xotero-test && python -m identifiers --identifier {shlex.quote(api_origin)}"
    )
    machine.copy_from_machine("/var/log/nginx/identifier.log")
    machine.copy_from_machine("/var/log/nginx/pubmed.log")
    assert status == 0, output
    received = machine.succeed("cat /var/log/nginx/identifier.log").splitlines()
    assert received == [
        "translation.example.test POST /search 501 absent",
        "translation.example.test POST /search 200 absent",
    ], received
    lookups = machine.succeed("cat /var/log/nginx/pubmed.log").splitlines()
    assert lookups == [
        f"GET /entrez/eutils/efetch.fcgi PubMed xml {pmid} 200 absent"
        for pmid in ("12345672", "12345671")
    ], lookups

with subtest("Add By Identifier retries a DOI and saves an arXiv preprint"):
    identifier_log = "/var/log/nginx/identifier.log"
    before = len(machine.succeed(f"cat {identifier_log}").splitlines())
    machine.succeed(
        f"cd /etc/xotero-test && python -m identifiers --doi-arxiv {shlex.quote(api_origin)}"
    )
    received = machine.succeed(f"cat {identifier_log}").splitlines()[before:]
    assert received == [
        "translation.example.test POST /search 502 absent",
        "translation.example.test POST /search 200 absent",
        "translation.example.test POST /search 200 absent",
    ], received
    lookups = machine.succeed("cat /var/log/nginx/identifier-metadata.log").splitlines()
    assert lookups == [
        "doi.org GET /10.1234/local-fixture absent",
        "export.arxiv.org GET /api/query absent",
    ], lookups


def check_isbn_lookup(lookups: list[str]) -> None:
    assert len(lookups) == 1, lookups
    host, method, uri, response_status, credentials = lookups[0].split()
    assert (host, method, response_status, credentials) == (
        "lx2.loc.gov",
        "GET",
        "200",
        "absent",
    ), lookups
    request = urlsplit(uri)
    assert request.path == "/sru/lcdb", lookups
    assert parse_qs(request.query) == {
        "operation": ["searchRetrieve"],
        "version": ["1.1"],
        "query": ["bath.ISBN=^9780000000019"],
        "maximumRecords": ["1"],
    }, lookups


with subtest("Add By Identifier saves and reloads a book from an ISBN"):
    stored_book = """
        select key, version, item_type
        from object join personal_libraries using (library_id)
        where user_id = 101 and kind = 'item' and is_top and not deleted
          and data->>'ISBN' = '9780000000019'
          and data->>'title' = 'Local ISBN book'
    """
    book_query = (
        "sudo -u xotero psql -v ON_ERROR_STOP=1 -At -d xotero -c "
        + shlex.quote(stored_book)
    )
    identifier_log = "/var/log/nginx/identifier.log"
    before = len(machine.succeed(f"cat {identifier_log}").splitlines())
    assert not machine.succeed(book_query).strip()
    status, output = machine.execute(
        f"cd /etc/xotero-test && python -m identifiers --isbn {shlex.quote(api_origin)}"
    )
    print(output, flush=True)
    received = machine.succeed(f"cat {identifier_log}").splitlines()[before:]
    machine.copy_from_machine(identifier_log)
    stored = machine.succeed(book_query).splitlines()
    if status != 0:
        journal = machine.succeed(
            "journalctl -u identifier-translation.service --no-pager"
        )
        print(journal, flush=True)
        assert not stored, stored
    assert status == 0, (output, received, stored)
    assert received == ["translation.example.test POST /search 200 absent"], received

    lookups = machine.succeed("cat /var/log/nginx/isbn.log").splitlines()
    machine.copy_from_machine("/var/log/nginx/isbn.log")
    check_isbn_lookup(lookups)

    receipt = json.loads(output.splitlines()[-1])
    assert receipt["apiOrigin"] == api_origin, receipt
    assert stored == [f"{receipt['key']}|{receipt['version']}|book"], stored
    print(f"PostgreSQL ISBN book: {stored[0]}", flush=True)

with subtest("A reader assigns and removes a personal tag color"):
    status, output = machine.execute(
        f"NODE_EXTRA_CA_CERTS=/run/web-library-tls/ca.pem PYTHONPATH=/etc/xotero-test python /etc/xotero-test/item_tags.py {shlex.quote(api_origin)} --colors"
    )
    print(output, flush=True)
    machine.copy_from_machine("/tmp/web-library-tag-colors.json")
    assert status == 0, status

with subtest("Private group item titles respect group membership and grants"):
    edit_sql = """
        insert into users (id, username, display_name)
            values (303, 'group-viewer', 'Group Viewer');
        insert into library (id, kind) values (103, 'personal');
        insert into personal_libraries (user_id, library_id)
            values (303, 103);
        insert into external_identities (issuer, subject, user_id)
            values ('https://id.example.test', 'group-viewer', 303);
        update groups set library_editing = 'members' where id = 909;
        update object set data = data || '{"tags":[{"tag":"Existing group tag"}]}'::jsonb
            where library_id = 99 and kind = 'item' and key = 'GRPBQQK2';
        update object set data = data || jsonb_build_object('md5', file.md5)
            from file
            where object.library_id = 99 and object.kind = 'item' and object.key = 'GRPTQP22'
              and file.library_id = object.library_id and file.item_key = object.key;
        insert into group_memberships (group_id, user_id, role)
            values (909, 101, 'member'), (910, 303, 'member');
        insert into object (library_id, kind, key, version, data)
            values (100, 'item', 'GRPBQQK2', 0, '{"key":"GRPBQQK2","version":0,
                     "itemType":"book","title":"Read-only book","creators":[],
                     "tags":[{"tag":"Read-only fixture tag"}]}');
    """
    machine.succeed(
        f"sudo -u xotero psql -v ON_ERROR_STOP=1 -d xotero -c {shlex.quote(edit_sql)}"
    )
    set_password("group-viewer")
    machine.succeed(
        "cd /etc/xotero-test && sudo -u xotero env NODE_EXTRA_CA_CERTS=/run/web-library-tls/ca.pem "
        f"python -m group_navigation {shlex.quote(api_origin)} --edit"
    )
    machine.copy_from_machine("/tmp/web-library-group-edit.json")

with subtest("Chromium copies two CSL styles as text and HTML"):
    citation_sql = """
        insert into object (library_id, kind, key, version, data)
        select library_id, 'collection', fixture.key, 0, jsonb_build_object(
            'key', fixture.key, 'version', 0, 'name', fixture.name, 'parentCollection', false
        )
        from personal_libraries
        cross join (values ('CITECQ22', 'Citation fixtures'), ('CITESC22', 'Bibliography scope'))
            fixture(key, name)
        where user_id = 101;

        insert into object (library_id, kind, key, version, data)
        select library_id, 'item', fixture.key, 0, jsonb_build_object(
            'key', fixture.key, 'version', 0, 'itemType', 'book', 'title', fixture.title,
            'collections', case when fixture.key = 'CITECCC2'
                then jsonb_build_array('CITECQ22')
                else jsonb_build_array('CITECQ22', 'CITESC22') end,
            'date', fixture.year, 'publisher', fixture.publisher,
            'creators', (
                select jsonb_agg(jsonb_build_object(
                    'creatorType', 'author', 'firstName', split_part(name, ' ', 1),
                    'lastName', split_part(name, ' ', 2)
                ) order by position)
                from unnest(fixture.authors) with ordinality as author(name, position)
            )
        )
        from personal_libraries
        cross join (values
            ('CITEAAA2', 'First Source', '2018', 'North Press', array['Alice Adams']),
            ('CITEBBB2', 'Second Source', '2022', 'South Press',
                array['Ben Baker', 'Cara Clark', 'Dan Davis']),
            ('CITECCC2', 'Excluded Source', '2024', 'West Press', array['Eve Ellis'])
        ) fixture(key, title, year, publisher, authors)
        where user_id = 101
    """
    machine.succeed(
        f"sudo -u xotero psql -v ON_ERROR_STOP=1 -d xotero -c {shlex.quote(citation_sql)}"
    )
    check_citations(group=False)

with subtest("File import saves a translated RIS book and reports invalid input"):
    stored_import = """
        select count(*), count(*) filter (
            where data->>'title' = 'Local RIS import book' and item_type = 'book'
              and version > 0 and not deleted
        )
        from object join personal_libraries using (library_id)
        where user_id = 101 and kind = 'item'
    """
    import_query = (
        "sudo -u xotero psql -v ON_ERROR_STOP=1 -At -d xotero -c "
        + shlex.quote(stored_import)
    )
    count, imported = map(int, machine.succeed(import_query).strip().split("|"))
    assert imported == 0
    status, output = machine.execute(
        f"cd /etc/xotero-test && python -m file_import {shlex.quote(api_origin)}"
    )
    received = machine.succeed("cat /var/log/nginx/file-import.log").splitlines()
    machine.copy_from_machine("/var/log/nginx/file-import.log")
    assert status == 0, (output, received)
    assert received == [
        "translation.example.test POST /import 502 absent",
        "translation.example.test POST /import 500 absent",
        "translation.example.test POST /import 200 absent",
    ], received
    assert machine.succeed(import_query).strip() == f"{count + 1}|1"

with subtest("Citation style installation survives reloading"):
    machine.succeed("cd /etc/xotero-test && python -m style_installer")

with subtest("A reader trashes and permanently deletes a personal collection"):
    machine.succeed(
        f"cd /etc/xotero-test && python -m collection_trash {shlex.quote(api_origin)}"
    )

with subtest(
    "Group collections survive a rename and restore before permanent deletion"
):
    machine.succeed(
        f"cd /etc/xotero-test && python -m collection_trash {shlex.quote(api_origin)} --group"
    )

with subtest("Deleting a personal tag updates its book and note together"):
    machine.succeed(
        f"NODE_EXTRA_CA_CERTS=/run/web-library-tls/ca.pem PYTHONPATH=/etc/xotero-test python /etc/xotero-test/item_tags.py {shlex.quote(api_origin)} --delete"
    )

with subtest("A group member sees the tag color an owner assigns and removes"):
    machine.succeed(
        f"cd /etc/xotero-test && python -m item_tags {shlex.quote(api_origin)} --group"
    )

with subtest("A group owner restores and permanently deletes a book"):
    machine.succeed(
        f"cd /etc/xotero-test && python -m item_trash {shlex.quote(api_origin)} --group"
    )

with subtest("A read-only member exports two group books"):
    group_sources = """
        insert into object (library_id, kind, key, version, data)
        select library_id, 'collection', 'CITESC22', l.version, jsonb_build_object(
            'key', 'CITESC22', 'version', l.version,
            'name', 'Group sources', 'parentCollection', false)
        from groups g join library l on l.id = g.library_id where g.id = 910;

        insert into object (library_id, kind, key, version, data)
        select library_id, 'item', fixture.key, l.version, jsonb_build_object(
            'key', fixture.key, 'version', l.version, 'itemType', 'book',
            'title', fixture.title, 'date', fixture.year,
            'publisher', 'Island Press', 'place', 'Portland',
            'collections', jsonb_build_array('CITESC22'),
            'creators', jsonb_build_array(jsonb_build_object(
                'creatorType', 'author', 'firstName', 'Alex', 'lastName', fixture.author)))
        from groups g join library l on l.id = g.library_id
        cross join (values
            ('PARENT22', 'Coral reefs', 'Baker', '2009'),
            ('PARENT33', 'Tidal pools', 'Miller', '2014')
        ) fixture(key, title, author, year)
        where g.id = 910;

        insert into object (library_id, kind, key, version, data)
        select library_id, 'item', 'PARENT22', version, jsonb_build_object(
            'key', 'PARENT22', 'version', version,
            'itemType', 'book', 'title', 'Private reading')
        from personal_libraries join library on library.id = library_id where user_id = 303;
    """
    machine.succeed(
        f"sudo -u xotero psql -v ON_ERROR_STOP=1 -d xotero -c {shlex.quote(group_sources)}"
    )
    check_exports(group=True)

with subtest("A read-only member copies group citations and a collection bibliography"):
    check_citations(group=True)

with subtest(
    "Group identifier lookup and file import recover in the selected collection"
):
    collection = """
        insert into object (library_id, kind, key, version, data)
        select library_id, 'collection', 'LQQKUP22', l.version, jsonb_build_object(
            'key', 'LQQKUP22', 'version', l.version,
            'name', 'Field library', 'parentCollection', false)
        from groups g join library l on l.id = g.library_id where g.id = 910
    """
    machine.succeed(
        f"sudo -u xotero psql -v ON_ERROR_STOP=1 -d xotero -c {shlex.quote(collection)}"
    )

    def log_entries(name: str) -> list[str]:
        return machine.succeed(f"cat /var/log/nginx/{name}.log").splitlines()

    services = {
        "identifier": [
            "translation.example.test POST /search 502 absent",
        ]
        + ["translation.example.test POST /search 200 absent"] * 4,
        "identifier-metadata": [
            "doi.org GET /10.1234/local-fixture absent",
            "export.arxiv.org GET /api/query absent",
        ],
        "pubmed": ["GET /entrez/eutils/efetch.fcgi PubMed xml 12345671 200 absent"],
        "file-import": [
            "translation.example.test POST /import 502 absent",
            "translation.example.test POST /import 500 absent",
            "translation.example.test POST /import 200 absent",
        ],
    }
    offsets = {name: len(log_entries(name)) for name in [*services, "isbn"]}
    machine.succeed(
        f"cd /etc/xotero-test && python -m group_imports {shlex.quote(api_origin)}"
    )
    for name, expected in services.items():
        received = log_entries(name)[offsets[name] :]
        assert received == expected, received
    check_isbn_lookup(log_entries("isbn")[offsets["isbn"] :])

with subtest("A group owner recognizes a PDF and undoes the metadata change"):
    check_recognition(group=True)

with subtest("A reader links a URL and relates two books"):
    machine.succeed(
        f"cd /etc/xotero-test && python -m item_links {shlex.quote(api_origin)}"
    )

with subtest("An editor without upload permission links a URL and relates two books"):
    machine.succeed(
        f"cd /etc/xotero-test && python -m item_links {shlex.quote(api_origin)} --group"
    )

with subtest("A reader creates and changes parents for attachments"):
    machine.succeed(
        f"cd /etc/xotero-test && python -m manual_parent {shlex.quote(api_origin)}"
    )

with subtest("A group owner creates and changes parents for attachments"):
    machine.succeed(
        f"cd /etc/xotero-test && python -m manual_parent {shlex.quote(api_origin)} --group"
    )

with subtest("A reader pastes an image into a personal note"):
    machine.succeed(
        f"cd /etc/xotero-test && python -m note_images {shlex.quote(api_origin)}"
    )

with subtest("A group owner pastes an image and a viewer reads it"):
    machine.succeed(
        f"cd /etc/xotero-test && python -m note_images {shlex.quote(api_origin)} --group"
    )

with subtest("A reader copies books, notes and files between libraries"):
    machine.succeed(
        f"cd /etc/xotero-test && python -m library_copy {shlex.quote(api_origin)}"
    )

with subtest("The Zotero Reader renders the first page of a large PDF"):
    override = "/run/systemd/system/xotero.service.d/large-pdf.conf"
    machine.succeed(
        "install -d /run/systemd/system/xotero.service.d && "
        "printf '[Service]\nEnvironment=XOTERO_S3_PRESIGN_TTL=300\n' > " + override
    )
    try:
        machine.succeed("systemctl daemon-reload && systemctl restart xotero.service")
        machine.wait_for_open_port(8189)
        status, output = machine.execute(
            f"cd /etc/xotero-test && python -m large_pdf {shlex.quote(api_origin)} 11"
        )
        print(output, flush=True)
        assert status == 0, output
        machine.copy_from_machine("/tmp/web-library-large-pdf.json")
    finally:
        machine.succeed(
            "rm "
            + override
            + " && systemctl daemon-reload && systemctl restart xotero.service"
        )
        machine.wait_for_open_port(8189)

with subtest("An invited user signs in, works, and signs out across tabs"):
    invited = machine.succeed(
        "sudo -u xotero XOTERO_DATABASE_URL='postgres:///xotero?host=/run/postgresql' "
        "xotero user invite --username ines --display-name Ines"
    )
    link = next(
        line.removeprefix("link: ")
        for line in invited.splitlines()
        if line.startswith("link: ")
    )
    status, output = machine.execute(
        "cd /etc/xotero-test && "
        + shlex.join(["python", "-m", "session_journeys", link])
    )
    print(output, flush=True)
    machine.succeed("test -d /tmp/session-shots")
    machine.copy_from_machine("/tmp/session-shots")
    machine.copy_from_machine("/tmp/session-journeys.json")
    assert status == 0, output

with subtest("A user manages sessions, keys and the password on the account page"):
    status, output = machine.execute(
        "cd /etc/xotero-test && python -m account_journeys"
    )
    print(output, flush=True)
    machine.succeed("test -d /tmp/account-shots")
    machine.copy_from_machine("/tmp/account-shots")
    machine.copy_from_machine("/tmp/account-journeys.json")
    assert status == 0, output

with subtest(
    "A reader returns to a library link, follows a tag link and is refused another library"
):
    status, output = machine.execute(
        f"cd /etc/xotero-test && python -m library_links {shlex.quote(api_origin)}"
    )
    print(output, flush=True)
    machine.copy_from_machine("/tmp/web-library-library-links.json")
    assert status == 0, output


def content_security_policy(path: str) -> dict[str, str]:
    headers = machine.succeed(
        "curl --fail --silent --show-error --max-time 15 --dump-header - --output /dev/null "
        f"--cacert /run/web-library-tls/ca.pem https://library.example.test{path}"
    )
    policy = next(
        line.split(":", 1)[1].strip()
        for line in headers.splitlines()
        if line.lower().startswith("content-security-policy:")
    )
    print(f"{path} policy: {policy}")
    return dict((part.split(" ", 1) + [""])[:2] for part in policy.split("; "))


with subtest("The boot page and the reader and editor pages send their policy"):
    boot = content_security_policy("/library")
    assert boot["script-src"] == "'self' 'wasm-unsafe-eval'", boot
    assert boot["frame-ancestors"] == "'none'", boot
    assert boot["connect-src"].split() == [
        "'self'",
        "https://api.example.test",
        "wss://api.example.test",
        "http://127.0.0.1:9000",
        "https://third.example.test",
        "https://translation.example.test",
        "https://recognizer.example.test",
    ], boot
    for path in (
        "/static/web-library/reader/reader.html",
        "/static/web-library/note-editor/editor.html",
    ):
        framed = content_security_policy(path)
        assert framed == boot | {"frame-ancestors": "'self'"}, (path, framed)

with subtest(
    "An upload of bytes whose stored object is being deleted waits for the deletion"
):
    status, output = machine.execute(
        f"cd /etc/xotero-test && python -m upload_retry {shlex.quote(api_origin)}"
    )
    print(output, flush=True)
    machine.copy_from_machine("/tmp/web-library-upload-retry")
    assert status == 0, output

with subtest("xotero rejected no write that the Web Library sent"):
    journal = machine.succeed("journalctl -u xotero.service --no-pager -o cat")
    rejected = [line for line in journal.splitlines() if "write rejected" in line]
    (machine.out_dir / "rejected-writes.log").write_text(
        "".join(f"{line}\n" for line in rejected)
    )
    scripted = [line for line in rejected if '"MISSING2"' in line]
    sent_by_web_library = [line for line in rejected if line not in scripted]
    print(
        f"rejected writes: {len(rejected)}, scripted probes: {len(scripted)}, "
        f"Web Library: {len(sent_by_web_library)}",
        flush=True,
    )
    assert len(scripted) == 1, rejected
    assert not sent_by_web_library, sent_by_web_library

with subtest("Journey request counts and timings stay within the recorded baseline"):
    status, output = machine.execute(
        "cd /etc/xotero-test && python -m journey_metrics check login"
    )
    print(output, flush=True)
    machine.copy_from_machine("/tmp/web-library-journeys.json")
    machine.copy_from_machine("/tmp/web-library-requests")
    assert status == 0, output
