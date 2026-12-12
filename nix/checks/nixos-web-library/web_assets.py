import json
import ssl
from contextlib import closing
from http.client import HTTPSConnection
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit

STATIC = Path("/etc/xotero-test/static")
PINS = Path("/etc/xotero-test/assets.json")
CITATION_HOST = "third.example.test"
DIRECTORY_FORMATS = {
    "pdf_cmaps": {".bcmap"},
    "pdf_fonts": {".pfb", ".ttf"},
    "locales": {".xml"},
}
JAVASCRIPT = {"text/javascript", "application/javascript"}
MEDIA_TYPES = {
    ".bcmap": {"application/octet-stream"},
    ".css": {"text/css"},
    ".gif": {"image/gif"},
    ".html": {"text/html"},
    ".js": JAVASCRIPT,
    ".json": {"application/json"},
    ".mjs": JAVASCRIPT,
    ".pfb": {"application/octet-stream"},
    ".png": {"image/png"},
    ".svg": {"image/svg+xml"},
    ".ttf": {"font/ttf"},
    ".wasm": {"application/wasm"},
    ".woff": {"font/woff"},
    ".woff2": {"font/woff2"},
    ".xml": {"application/xml", "text/xml"},
}


def check_files(host: str, paths: set[str], files: dict[str, Path]) -> None:
    context = ssl.create_default_context(cafile="/run/web-library-tls/ca.pem")
    with closing(HTTPSConnection(host, context=context, timeout=15)) as connection:
        for path in sorted(paths):
            connection.request("GET", quote(path))
            response = connection.getresponse()
            content = response.read()
            assert response.status == 200, (host, path, response.status)
            assert content and content == files[path].read_bytes(), (host, path)
            expected = MEDIA_TYPES.get(files[path].suffix)
            if expected:
                media_type = response.headers.get_content_type()
                assert media_type in expected, (host, path, media_type)


def check_assets(
    ui_origin: str, requests: set[tuple[str, str]]
) -> dict[str, list[str]]:
    files = {
        "/static/" + path.relative_to(STATIC).as_posix(): path
        for path in STATIC.rglob("*")
        if path.is_file()
    }
    pins = json.loads(PINS.read_text())
    for name, formats in DIRECTORY_FORMATS.items():
        prefix = pins[name]
        assert prefix.endswith("/"), (name, prefix)
        found = {file.suffix for key, file in files.items() if key.startswith(prefix)}
        assert formats <= found, (name, prefix, formats - found)
    for name, path in pins.items():
        if name not in DIRECTORY_FORMATS:
            assert path in files, (name, path)

    origins = {
        ui_origin: set(files),
        f"https://{CITATION_HOST}": {
            path
            for path in files
            if path == pins["citeproc"] or path.startswith(pins["locales"])
        },
    }
    for origin, paths in origins.items():
        check_files(urlsplit(origin).netloc, paths, files)
        print(f"Verified {len(paths)} packaged assets at {origin}", flush=True)

    observed: dict[str, set[str]] = {}
    for journey, url in sorted(requests):
        paths = observed.setdefault(journey, set())
        parts = urlsplit(url)
        path = unquote(parts.path)
        if not path.startswith("/static/"):
            continue
        origin = f"{parts.scheme}://{parts.netloc}"
        assert origin in origins and path in origins[origin], (journey, origin, path)
        paths.add(origin + path)
    assert observed and all(observed.values()), [
        name for name, paths in observed.items() if not paths
    ]
    return {name: sorted(paths) for name, paths in observed.items()}
