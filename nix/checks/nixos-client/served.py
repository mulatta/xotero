import gzip
import http.client
import json
import os
import pathlib
import socket
import ssl
import subprocess
import time
import typing
import urllib.parse

API = "api.example.test"
CLIENT = "library.example.test"
OTHER = "other.example.test"
ORIGINS = {"{api}": f"https://{API}", "{bucket}": "http://127.0.0.1:9000"}
TYPES = {
    ".css": "text/css",
    ".html": "text/html",
    ".js": "text/javascript",
    ".json": "application/json",
    ".svg": "image/svg+xml",
    ".wasm": "application/wasm",
}
MIB = 1024 * 1024

files = pathlib.Path(os.environ["CLIENT_FILES"])
headers = json.loads(pathlib.Path(os.environ["CLIENT_HEADERS"]).read_text())
trusted = ssl.create_default_context(cafile=os.environ["TEST_CA"])


class Answer(typing.NamedTuple):
    status: int
    headers: http.client.HTTPMessage
    content: bytes


def ask(host, path, method="GET", body=None, sent=None):
    connection = http.client.HTTPSConnection(host, context=trusted, timeout=60)
    connection.request(method, path, body, sent or {})
    response = connection.getresponse()
    answer = Answer(response.status, response.headers, response.read())
    connection.close()
    return answer


def check_headers(path, answer, more):
    for name, value in (headers["everywhere"] | more).items():
        for place, origin in ORIGINS.items():
            value = value.replace(place, origin)
        assert answer.headers.get_all(name) == [value], (path, name, answer.headers)
    assert "X-Other" not in answer.headers, path


def check_file(path, content, sent=None):
    answer = ask(CLIENT, path, sent=sent)
    assert (answer.status, answer.content) == (200, content), (path, answer.status)
    more = {}
    for prefix, below in headers["below"].items():
        if path.startswith(prefix):
            more |= below
    check_headers(path, answer, more)
    suffix = pathlib.Path(path).suffix or ".html"
    if suffix in TYPES:
        assert answer.headers.get_content_type() == TYPES[suffix], (
            path,
            answer.headers,
        )


names = [str(file.relative_to(files)) for file in files.rglob("*") if file.is_file()]
assets = [name for name in names if name.startswith("assets/")]
assert "sw.js" in names and assets, names
for name in names:
    check_file(f"/{name}", (files / name).read_bytes())
check_file("/", (files / "index.html").read_bytes())
check_file("/?code=x&state=y", (files / "index.html").read_bytes())
check_file(
    "/config.json",
    json.dumps({"api": f"https://{API}"}, separators=(",", ":")).encode(),
)

check_file(f"/{assets[0]}", (files / assets[0]).read_bytes(), {"Range": "bytes=999999999-"})

for path in (
    "/library",
    "/assets/",
    "/assets/none.js",
    "/health/live",
    "/v1/libraries",
    "/v1/account",
):
    answer = ask(CLIENT, path)
    assert answer.status == 404, (path, answer.status)
    check_headers(path, answer, {})

page = (files / "index.html").read_text()
first = ["index.html", *(name for name in assets if name in page)]
largest = [
    max(
        (name for name in names if name.endswith(suffix)),
        key=lambda name: (files / name).stat().st_size,
    )
    for suffix in (".css", ".html", ".js", ".svg", ".wasm")
]
sent = {}
for name in {*first, *largest}:
    content = (files / name).read_bytes()
    path = "/" if name == "index.html" else f"/{name}"
    zipped = ask(CLIENT, path, sent={"Accept-Encoding": "gzip"})
    assert zipped.headers["Content-Encoding"] == "gzip", name
    assert gzip.decompress(zipped.content) == content, name
    sent[name] = len(zipped.content)
    print(f"{name}: {len(content)} bytes, {sent[name]} with gzip")
print(f"the page and the files it names: {sum(sent[name] for name in first)} bytes with gzip")
for name, size in sent.items():
    bound = len(gzip.compress((files / name).read_bytes(), 6)) * 1.05 + 50
    assert size <= bound, (name, size, bound)

assert ask(API, "/health/live").status == 204
for path in ("/", "/index.html", "/sw.js", "/config.json", f"/{assets[0]}"):
    assert ask(API, path).status == 404, path

for origin, status in ((CLIENT, 200), (OTHER, 400), (API, 400)):
    query = urllib.parse.urlencode(
        {
            "response_type": "code",
            "redirect_uri": f"https://{origin}/",
            "code_challenge": "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
            "code_challenge_method": "S256",
            "state": "s",
        }
    )
    answer = ask(API, f"/v1/auth/authorize?{query}")
    assert answer.status == status, (origin, answer.status, answer.content)

answer = ask(OTHER, "/")
assert (answer.content, answer.headers["X-Other"]) == (b"other", "of every host")

program = {"Xotero-Client": "1", "Content-Type": "application/json"}


def told(path, method="GET", body=None):
    answer = ask(API, path, method, body, program)
    assert answer.status == 200, (path, answer.status, answer.content)
    return json.loads(answer.content)


login = {"username": "alice", "password": "correct horse battery"}
token = told("/v1/auth/login", "POST", json.dumps(login))["accessToken"]
program["Authorization"] = f"Bearer {token}"
listed = told("/v1/libraries")
commands = f"/v1/libraries/{listed['libraries'][0]['id']}/commands"
batch = json.dumps({"epoch": listed["epoch"], "commands": []}).encode()
largest = batch.ljust(16 * MIB)
assert told(commands, "POST", largest)["outcomes"] == []
assert ask(API, commands, "POST", largest + b" ", program).status == 413


def reaches_xotero():
    listed = ("ss", "-Htn", "state", "established", "dport = :8189")
    return subprocess.run(listed, check=True, capture_output=True).stdout != b""


with (
    socket.create_connection((API, 443)) as plain,
    trusted.wrap_socket(plain, server_hostname=API) as slow,
):
    body = json.dumps(login).encode()
    slow.sendall(
        f"POST /v1/auth/login HTTP/1.1\r\nHost: {API}\r\nXotero-Client: 1\r\n"
        "Content-Type: application/json\r\nConnection: close\r\n"
        f"Content-Length: {len(body)}\r\n\r\n".encode()
        + body[:-1]
    )
    time.sleep(2)
    assert not reaches_xotero(), "a request without its whole body reached xotero"
    slow.sendall(body[-1:])
    assert slow.recv(12) == b"HTTP/1.1 200"

print(f"{len(names)} files are right")
