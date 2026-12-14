import csv
import hashlib
import json
import re
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from html.parser import HTMLParser
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from shutil import chown
from socket import create_connection, getaddrinfo
from socketserver import BaseRequestHandler, TCPServer
from tempfile import NamedTemporaryFile
from threading import Event, Lock, Thread
from time import monotonic
from urllib.parse import parse_qs, urlencode, urlsplit
from xml.etree import ElementTree

TOKEN = "export-fixture-key"
NO_NOTES = "export-without-notes"
UNAVAILABLE_TOKEN = "fixture-alice-key"
PASSWORD = "xotero exports the library check"
SELECTION = {"itemKey": "BQQK2222", "includeTrashed": 1}


def request(path, token=TOKEN, method="GET", data=None, port=8189, version=None):
    connection = HTTPConnection("127.0.0.1", port, timeout=35)
    headers = {"Zotero-API-Version": "3"}
    if token:
        headers["Zotero-API-Key"] = token
    if version is not None:
        headers["If-Unmodified-Since-Version"] = version
    if data is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(data)
    try:
        connection.request(method, path, data, headers)
        response = connection.getresponse()
        return (
            response.status,
            {k.lower(): v for k, v in response.getheaders()},
            response.read(),
        )
    finally:
        connection.close()


def sql(statement):
    return subprocess.check_output(
        [
            "runuser",
            "-u",
            "postgres",
            "--",
            "psql",
            "-XAt",
            "-v",
            "ON_ERROR_STOP=1",
            "-d",
            "xotero",
            "-c",
            statement,
        ],
        text=True,
    ).strip()


def log_in():
    with NamedTemporaryFile("w") as password_file:
        password_file.write(PASSWORD)
        password_file.flush()
        chown(password_file.name, "xotero")
        subprocess.run(
            [
                "runuser",
                "-u",
                "xotero",
                "--",
                "env",
                "XOTERO_DATABASE_URL=postgres:///xotero?host=/run/postgresql",
                "xotero",
                "user",
                "set-password",
                "--username",
                "xotero",
                "--password-file",
                password_file.name,
            ],
            check=True,
        )
    connection = HTTPConnection("127.0.0.1", 8189, timeout=35)
    try:
        connection.request(
            "POST",
            "/xotero/auth/login",
            json.dumps({"username": "xotero", "password": PASSWORD}),
            {"Content-Type": "application/json"},
        )
        response = connection.getresponse()
        body = response.read()
    finally:
        connection.close()
    assert response.status == 200, (response.status, body)
    token = json.loads(body)["accessToken"]
    assert token.startswith("xoa"), token
    return token


def create(path, entries, *, token=TOKEN):
    status, headers, body = request(f"{path}?format=versions&since=0", token=token)
    assert status == 200, (path, status, body)
    version = headers["last-modified-version"]
    status, headers, body = request(
        path, token=token, method="POST", data=entries, version=version
    )
    assert status == 200, (path, status, body)
    written = int(headers["last-modified-version"])
    assert written > int(version), (path, version, written)
    report = json.loads(body)
    assert not report["failed"] and not report["unchanged"], (path, report)
    successful = report["successful"]
    assert {index: entry["key"] for index, entry in successful.items()} == {
        str(index): entry["key"] for index, entry in enumerate(entries)
    }, (path, report)
    versions = [entry["version"] for entry in successful.values()]
    assert int(version) < min(versions) <= max(versions) == written, (path, report)
    assert all(
        entry["data"]["version"] == entry["version"] for entry in successful.values()
    ), (path, report)


def seed():
    digest = hashlib.sha256(TOKEN.encode()).hexdigest()
    restricted = hashlib.sha256(NO_NOTES.encode()).hexdigest()
    unavailable = hashlib.sha256(UNAVAILABLE_TOKEN.encode()).hexdigest()
    sql(f"""
        insert into users (id, username, display_name) values (101, 'alice', 'Alice');
        insert into library (id, version, kind) values (101, 0, 'personal'), (304, 0, 'group');
        insert into personal_libraries (user_id, library_id) values (101, 101);
        insert into groups (id, library_id, owner_user_id, name)
        values (303, 304, 1, 'Export group');
        insert into group_memberships (group_id, user_id, role)
        values (303, 1, 'owner'), (303, 101, 'member');
        insert into api_keys (id, user_id, name, token_hash) values
        (7101, 1, 'export', decode('{digest}', 'hex')),
        (7102, 1, 'no notes', decode('{restricted}', 'hex')),
        (7103, 101, 'unavailable export', decode('{unavailable}', 'hex'));
        insert into api_key_user_permissions (api_key_id, library, notes, write, files)
        values (7101, true, true, true, false), (7102, true, false, false, false),
               (7103, true, false, true, false);
        insert into api_key_group_permissions (api_key_id, user_id, group_id, library, write)
        values (7101, 1, 303, true, true), (7103, 101, 303, true, false);
    """)

    create(
        "/users/101/items",
        [
            {
                "key": "BQQK2222",
                "itemType": "book",
                "title": "Export unavailable fixture",
            }
        ],
        token=UNAVAILABLE_TOKEN,
    )
    for scope, title in (
        ("/users/1", "Personal Selected"),
        ("/groups/303", "Group Selected"),
    ):
        create(
            f"{scope}/collections",
            [{"key": "CQLL2222", "name": "Export collection"}],
        )
        create(
            f"{scope}/items",
            [
                {
                    "key": "BQQK2222",
                    "itemType": "book",
                    "title": title,
                    "date": "1843",
                    "creators": [
                        {
                            "creatorType": "author",
                            "firstName": "Ada",
                            "lastName": "Lovelace",
                        }
                    ],
                    "url": "https://book.example.test/selected",
                    "collections": ["CQLL2222"],
                },
                {
                    "key": "BQQK2223",
                    "itemType": "book",
                    "title": "Other Volume",
                    "date": "1842",
                    "url": "https://book.example.test/other",
                },
                {
                    "key": "BQQK2224",
                    "itemType": "book",
                    "title": "Trashed Volume",
                    "deleted": True,
                },
                {
                    "key": "NQTE2222",
                    "itemType": "note",
                    "parentItem": "BQQK2222",
                    "note": "<p>Private Note Sentinel</p>",
                },
            ],
        )


class ContextObjects(HTMLParser):
    def __init__(self):
        super().__init__()
        self.titles = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "span" and attrs.get("class") == "Z3988":
            self.titles.extend(parse_qs(attrs["title"]).get("rft.btitle", []))


def titles(fmt, body):
    text = body.decode("utf-8-sig")
    if fmt in ("bibtex", "biblatex"):
        return [
            re.sub(r'[{}"]', "", field)
            for field in re.findall(
                r"(?im)^\s*title\s*=\s*([^\r\n]+?)(?:,)?$", text.replace("\r", "")
            )
        ]
    if fmt == "ris":
        return re.findall(r"(?m)^(?:TI|T1)  - ([^\r\n]+)", text)
    if fmt == "csljson":
        return [row["title"] for row in json.loads(text)]
    if fmt == "csv":
        return [row["Title"] for row in csv.DictReader(text.splitlines())]
    if fmt == "coins":
        parsed = ContextObjects()
        parsed.feed(text)
        return parsed.titles
    if fmt.startswith("rdf_") or fmt in ("endnote_xml", "mods", "tei"):
        root = ElementTree.fromstring(text)
        tag = root.tag.rsplit("}", 1)[-1]
        if fmt.startswith("rdf_"):
            assert tag == "RDF", tag
        else:
            assert (
                tag
                in {
                    "endnote_xml": {"xml"},
                    "mods": {"modsCollection", "mods"},
                    "tei": {"TEI", "listBibl"},
                }[fmt]
            ), tag
        return [
            value
            for element in root.iter()
            if element.tag.rsplit("}", 1)[-1].lower() == "title"
            if (value := "".join(element.itertext()).strip())
            and value != "Exported from Zotero"
        ]
    if fmt == "refer":
        return re.findall(r"(?m)^%T ([^\r\n]+)", text)
    if fmt == "refworks_tagged":
        return re.findall(r"(?m)^T1\s+([^\r\n]+)", text)
    if fmt == "wikipedia":
        assert "{{Cite book" in text
        return re.findall(r"\| title = ([^|}]+)", text)
    if fmt == "bookmarks":
        assert (
            "NETSCAPE-Bookmark-file-1" in text
            and "https://book.example.test/selected" in text
        )
        return re.findall(r"(?i)<a\b[^>]*>([^<]+)</a>", text)
    raise AssertionError(fmt)


def selected_get(fmt, scope="/users/1", **query):
    return request(f"{scope}/items?{urlencode({'format': fmt, **query})}")


def verify(inventory):
    seed()

    cases = sorted(
        (case for case in inventory["contracts"] if ".export." in case["id"]),
        key=lambda case: (case["format"] != "bibtex", case["id"]),
    )
    failures = []
    for case in cases:
        fmt = case["format"]
        path = case["path"].format(userId=1, groupId=303, collectionKey="CQLL2222")
        query = dict(case["query"])
        if "itemKey" in query:
            query["itemKey"] = SELECTION["itemKey"]
        own = "Personal Selected" if path.startswith("/users") else "Group Selected"
        expected = [own, "Other Volume"] if ".export.top." in case["id"] else [own]
        status, headers, body = request(f"{path}?{urlencode(query)}")
        try:
            assert status == case["status"], status
            for header, value in case["headers"].items():
                assert headers[header.lower()] == value, (header, headers)
            actual = titles(fmt, body)
            assert set(actual) == set(expected), actual
            assert b"Private Note Sentinel" not in body
            if case["id"] == "personal.export.selected.bibtex":
                assert actual == ["Personal Selected"], body
                assert re.search(rb"@book\{lovelace[^,]*1843", body, re.IGNORECASE), (
                    body
                )
                assert re.search(
                    rb"author\s*=\s*\{Lovelace, Ada\}", body, re.IGNORECASE
                ), body
                assert re.search(rb"year\s*=\s*\{1843\}", body, re.IGNORECASE), body
            if fmt == "ris":
                assert b"TY  - BOOK" in body and b"AU  - Lovelace, Ada" in body, body
                assert re.search(rb"(?m)^PY  - 1843", body), body
        except (AssertionError, KeyError, ValueError, ElementTree.ParseError) as error:
            failures.append((case["id"], str(error), body[:320]))
        else:
            print(case["id"])

    assert not failures, failures
    for direction, expected in (
        ("asc", ["Other Volume", "Personal Selected"]),
        ("desc", ["Personal Selected", "Other Volume"]),
    ):
        status, _, body = selected_get(
            "ris",
            itemKey="BQQK2223,BQQK2222,BQQK2223,BQQK2224,ABSENT22",
            sort="itemKeyList",
            direction=direction,
        )
        assert status == 200 and titles("ris", body) == expected, (status, body)
    status, headers, body = selected_get("bibtex", itemKey="BQQK2224", includeTrashed=1)
    assert status == 200 and titles("bibtex", body) == ["Trashed Volume"], (
        status,
        headers,
        body,
    )

    url = "/users/1/items?format=rdf_zotero&itemKey=NQTE2222"
    status, headers, body = request(url)
    assert status == 200 and b"Private Note Sentinel" in body, (status, headers, body)
    status, headers, body = request(url, token=NO_NOTES)
    assert status == 200 and body == b"" and headers["total-results"] == "0"
    assert request("/groups/303/items?format=bibtex", token=NO_NOTES)[0] == 403
    assert request("/users/1/items?format=bibtex", token=None)[0] == 403
    assert selected_get("evernote", **SELECTION)[0] == 400
    status, headers, _ = selected_get("bibtex", url="https://example.test/remote")
    assert status == 400 and "last-modified-version" in headers
    status, _, body = request(
        "/export?format=bibtex",
        token=None,
        method="POST",
        data=[
            {
                "itemType": "book",
                "title": "Engine Request",
                "tags": [],
                "creators": [],
                "extraPadding": "x" * (6 * 1024 * 1024),
            }
        ],
        port=1969,
    )
    assert status == 200 and titles("bibtex", body) == ["Engine Request"], (
        status,
        body[:320],
    )


def verify_export_identity(*, projection):
    origin = "http://localhost:8189"
    public_base = origin + "/reference"
    sql("""
        update object set data = data || '{"inPublications":true,"tags":[{"tag":"private"}]}'
        where library_id = 1 and kind = 'item' and key = 'BQQK2222'
    """)
    api_key = ["-H", f"Zotero-API-Key: {TOKEN}"]
    login_session = ["-H", f"Authorization: Bearer {log_in()}"]
    for auth, scope, publications in [
        (api_key, "/users/1", False),
        (api_key, "/users/1", True),
        (api_key, "/groups/303", False),
        (login_session, "/users/1", False),
        (login_session, "/users/1", True),
    ]:
        path = scope + ("/publications/items/top" if publications else "/items")
        url = origin + path
        body = subprocess.check_output(
            [
                "curl",
                "-fsS",
                *auth,
                url + "?format=csljson&itemKey=BQQK2222,BQQK2223",
            ]
        )
        items = json.loads(body)
        expected_keys = ["BQQK2222"] if publications else ["BQQK2222", "BQQK2223"]
        expected_uris = [f"{public_base}{scope}/items/{key}" for key in expected_keys]
        field = "uri" if projection else "id"
        assert sorted(item[field] for item in items) == expected_uris, (
            url,
            field,
            items,
        )
        if not projection:
            continue
        assert sorted(item["key"] for item in items) == expected_keys, items
        selected = next(item for item in items if item["key"] == "BQQK2222")
        if publications:
            assert selected["tags"] == [] and "collections" not in selected, selected
            assert "inPublications" not in selected, selected
        elif scope == "/users/1":
            assert selected["tags"] == [{"tag": "private"}], selected


def verify_limits(remote_fixtures=None):
    maximum = 32 * 1024 * 1024
    release = Event()
    admitted = Event()
    lock = Lock()
    mode = "hold"
    calls = 0

    class Engine(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        timeout = 60

        def do_POST(self):
            nonlocal calls
            payload = self.rfile.read(int(self.headers["Content-Length"]))
            if mode == "projection":
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Connection", "close")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return
            with lock:
                calls += 1
                if calls == 2:
                    admitted.set()
            if mode in ("hold", "timeout"):
                release.wait(40)
            if mode == "redirect":
                self.send_response(307)
                self.send_header("Connection", "close")
                self.send_header("Location", "http://127.0.0.1:1969/redirect-target")
                self.end_headers()
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/x-bibtex")
            self.send_header("Connection", "close")
            if mode == "oversize":
                self.send_header("Content-Length", str(maximum + 1))
                self.end_headers()
            elif mode == "chunked":
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                chunk = b"x" * (1024 * 1024)
                for _ in range(33):
                    self.wfile.write(b"100000\r\n" + chunk + b"\r\n")
                self.wfile.write(b"0\r\n\r\n")
            else:
                self.end_headers()
                self.wfile.write(
                    b"\xff"
                    if mode == "invalid"
                    else b"@book{example,\n  title = {Example},\n}\n"
                )

        def log_message(self, format, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 1969), Engine) as engine:
        engine.daemon_threads = False
        server = Thread(target=engine.serve_forever)
        server.start()
        try:
            if remote_fixtures is not None:
                mode = "refusal"
                verify_remote_url_refusal(*remote_fixtures, translator_calls=lambda: calls)
                return

            with ThreadPoolExecutor(max_workers=2) as pool:
                pending = [
                    pool.submit(selected_get, "bibtex", **SELECTION) for _ in range(2)
                ]
                try:
                    assert admitted.wait(5), calls
                    assert selected_get("bibtex", **SELECTION)[0] == 503
                    assert calls == 2
                finally:
                    release.set()
                assert [response.result()[0] for response in pending] == [200, 200]

            mode = "projection"
            verify_export_identity(projection=True)

            for invalid_mode in ("oversize", "chunked", "invalid", "redirect"):
                mode = invalid_mode
                before = calls
                assert selected_get("bibtex", **SELECTION)[0] == 503, invalid_mode
                assert calls == before + 1, invalid_mode

            sql("""
                insert into object (library_id, kind, key, version, data)
                values (1, 'item', 'LARGE222', 1,
                        jsonb_build_object('key', 'LARGE222', 'itemType', 'book',
                                           'abstractNote', repeat('x', 33554432)))
            """)
            before = calls
            assert selected_get("bibtex", itemKey="LARGE222")[0] == 413
            assert calls == before

            release.clear()
            mode = "timeout"
            start = monotonic()
            assert selected_get("bibtex", **SELECTION)[0] == 503
            elapsed = monotonic() - start
            assert 29 <= elapsed < 35, elapsed
            print(f"upstream deadline after {elapsed:.2f} s")
        finally:
            release.set()
            engine.shutdown()
            server.join()


def verify_remote_url_refusal(personal_fixtures, group_fixtures, *, translator_calls):
    accepted, markers = 0, 0

    class Recorder(BaseRequestHandler):
        def handle(self):
            nonlocal accepted
            accepted += 1

    with TCPServer(("127.0.0.1", 443), Recorder) as listener:
        listener_thread = Thread(target=listener.serve_forever)
        listener_thread.start()

        def remote_calls():
            nonlocal markers
            with create_connection(listener.server_address, timeout=5) as marker:
                assert marker.recv(1) == b""
            markers += 1
            return accepted - markers

        try:
            for scope, library_id, fixtures in (
                ("personal", 101, personal_fixtures),
                ("private-group", 304, group_fixtures),
            ):
                contract = f"{scope}.unsupported.remote-export"
                fixture = next(case for case in fixtures if case["contract"] == contract)
                req, expected = fixture["request"], fixture["response"]
                remote = urlsplit(req["query"]["url"])
                assert remote.scheme == "https" and remote.hostname == "attacker.example"
                assert {address[4][0] for address in getaddrinfo(remote.hostname, 443)} == {"127.0.0.1"}
                token = req["headers"]["Zotero-API-Key"]
                wanted_version = int(expected["headers"]["Last-Modified-Version"])
                version = int(sql(f"select version from library where id = {library_id}"))
                sql(f"update library set version = {wanted_version} where id = {library_id}")
                try:
                    before = translator_calls(), remote_calls()
                    status, headers, body = request(
                        f"{req['path']}?{urlencode(req['query'])}", token=token, method=req["method"]
                    )
                    assert status == expected["status"], (contract, status, body)
                    for name, value in expected["headers"].items():
                        assert headers.get(name.lower()) == value, (contract, headers)
                    assert json.loads(body) == expected["body"], (contract, body)
                    assert (translator_calls(), remote_calls()) == before, contract

                    query = {name: value for name, value in req["query"].items() if name != "url"}
                    status, headers, body = request(
                        f"{req['path']}?{urlencode(query)}", token=token, method=req["method"]
                    )
                    assert status == 200 and titles("bibtex", body) == ["Example"], (contract, status, body)
                    assert headers["content-type"] == "application/x-bibtex", (contract, headers)
                    assert headers["content-disposition"] == 'attachment; filename="library.bib"', (
                        contract, headers
                    )
                    assert (translator_calls(), remote_calls()) == (before[0] + 1, before[1]), contract
                    print(
                        f"{contract} rejected_translator_calls=0 remote_connections=0 local_translator_calls=1",
                        flush=True,
                    )
                finally:
                    sql(f"update library set version = {version} where id = {library_id}")
        finally:
            listener.shutdown()
            listener_thread.join()


def verify_unavailable(personal_fixtures, group_fixtures):
    failures = []
    for scope, fixtures in (
        ("personal", personal_fixtures),
        ("private-group", group_fixtures),
    ):
        contract = f"{scope}.failure.export-unavailable"
        fixture = next(case for case in fixtures if case["contract"] == contract)
        req, expected = fixture["request"], fixture["response"]
        path = f"{req['path']}?{urlencode(req['query'])}"
        status, headers, body = request(
            path, token=req["headers"]["Zotero-API-Key"], method=req["method"]
        )
        mime = headers.get("content-type")
        try:
            assert status == expected["status"]
            assert mime == expected["headers"]["Content-Type"]
            assert json.loads(body) == expected["body"]
        except (AssertionError, ValueError):
            failures.append((contract, path, expected, (status, mime, body)))
        else:
            print(contract)

    assert selected_get("json", **SELECTION)[0] == 200
    assert not failures, failures


if __name__ == "__main__":
    if sys.argv[1] == "offline":
        verify_unavailable(
            *(json.loads(Path(path).read_text()) for path in sys.argv[2:])
        )
    elif sys.argv[1] == "remote-url":
        verify_limits([json.loads(Path(path).read_text()) for path in sys.argv[2:]])
    elif sys.argv[1] == "limits":
        verify_limits()
    else:
        verify(json.loads(Path(sys.argv[1]).read_text()))
        verify_export_identity(projection=False)
