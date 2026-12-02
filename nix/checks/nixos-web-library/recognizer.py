import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ORIGIN = "https://library.example.test"
CREDENTIALS = ("Authorization", "Cookie", "X-Xotero-CSRF", "Zotero-API-Key")


class Recognizer(BaseHTTPRequestHandler):
    def reply(self, status: int, body: bytes = b"") -> None:
        self.send_response(status)
        self.send_header("Access-Control-Allow-Origin", ORIGIN)
        self.send_header("Access-Control-Allow-Methods", "POST")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def allowed(self) -> bool:
        return (
            self.path == "/fixture/recognize"
            and self.headers.get("Origin") == ORIGIN
            and not any(header in self.headers for header in CREDENTIALS)
        )

    def do_OPTIONS(self) -> None:
        self.reply(204 if self.allowed() else 403)

    def do_POST(self) -> None:
        if not self.allowed():
            self.reply(403)
            return
        if self.headers.get_content_type() != "application/json":
            self.reply(415)
            return
        try:
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            filename = payload["fileName"]
            pages = payload["pages"]
        except (KeyError, ValueError, TypeError):
            self.reply(400)
            return
        if (
            filename not in ("accepted.pdf", "unavailable.pdf")
            or not isinstance(pages, list)
            or len(pages) != 1
            or "Paperfixture" not in json.dumps(pages)
        ):
            self.reply(422)
            return
        print(f"Validated PDF text and credential absence for {filename}", flush=True)
        if filename == "unavailable.pdf":
            self.reply(503)
        else:
            self.reply(
                200,
                json.dumps(
                    {
                        "title": "Recognized fixture article",
                        "authors": [{"firstName": "Ada", "lastName": "Moss"}],
                        "container": "Journal of Fixture Studies",
                        "year": "2024",
                    }
                ).encode(),
            )


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", 8091), Recognizer).serve_forever()
