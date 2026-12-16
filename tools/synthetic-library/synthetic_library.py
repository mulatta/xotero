import argparse
import dataclasses
import hashlib
import hmac
import json
import os
import random
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import defaultdict
from collections.abc import Iterator
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

KEY_ALPHABET = "23456789ABCDEFGHIJKLMNPQRSTUVWXYZ"
BATCH = 50
PAGE = 100
USERNAME = "synthetic"
PASSWORD = "synthetic library password"
S3_ACCESS_KEY = "rustfsadmin"
S3_SECRET_KEY = "rustfsadmin"
S3_REGION = "us-east-1"
BUCKET = "synthetic"
EPOCH = datetime(2020, 1, 1, tzinfo=UTC)

WORDS = {
    "en": "adaptive signal network river protein model early coastal memory theory "
    "urban field measure quantum soil pattern growth climate language system",
    "ko": "적응형 신호 네트워크 하천 단백질 모형 초기 연안 기억 이론 "
    "도시 현장 측정 양자 토양 패턴 성장 기후 언어 체계",
    "ja": "適応 信号 網 河川 蛋白質 模型 初期 沿岸 記憶 理論 "
    "都市 現場 測定 量子 土壌 様式 成長 気候 言語 体系",
    "zh": "自适应 信号 网络 河流 蛋白质 模型 早期 沿海 记忆 理论 "
    "城市 野外 测量 量子 土壤 模式 生长 气候 语言 系统",
    "de": "Anpassung Signal Netzwerk Fluss Eiweiß Modell früh Küste Gedächtnis "
    "Theorie städtisch Feld Messung Quanten Boden Muster Wachstum Klima Sprache Größe",
    "fr": "adaptatif signal réseau rivière protéine modèle précoce côtier mémoire "
    "théorie urbain champ mesure quantique sol motif croissance climat langue système",
    "ru": "адаптивный сигнал сеть река белок модель ранний прибрежный память теория "
    "город поле измерение квантовый почва узор рост климат язык система",
    "ar": "تكيفي إشارة شبكة نهر بروتين نموذج مبكر ساحلي ذاكرة نظرية "
    "حضري حقل قياس كمي تربة نمط نمو مناخ لغة نظام",
    "el": "προσαρμοστικό σήμα δίκτυο ποτάμι πρωτεΐνη μοντέλο πρώιμο παράκτιο μνήμη "
    "θεωρία αστικό πεδίο μέτρηση κβαντικό έδαφος μοτίβο ανάπτυξη κλίμα γλώσσα σύστημα",
}
LANGUAGES = [("en", 8), ("ko", 2), ("ja", 2), ("zh", 2), ("de", 1)]
LANGUAGES += [("fr", 1), ("ru", 1), ("ar", 1), ("el", 1)]
UNSPACED = {"ja", "zh"}
SYLLABLES = ["ka", "ren", "mo", "li", "sa", "ve", "tor", "an", "mi", "da"]
SYLLABLES += ["ul", "be", "no", "ri", "sh", "el", "ta", "ko", "vin", "har"]
ITEM_TYPES = ["journalArticle", "book", "bookSection", "conferencePaper", "report"]
ITEM_TYPES += ["thesis", "webpage"]
COLORS = ["#ffd400", "#ff6666", "#5fb236", "#2ea8e5", "#a28ae5"]
ANNOTATION_TYPES = ["highlight", "highlight", "underline", "note"]
LIGHT = bytes(0xC0 | b for b in range(256))


@dataclass(frozen=True)
class LibraryShape:
    items: int
    collections: int
    collection_depth: int
    tags: int
    tags_per_item: int
    notes: int
    attachments: int
    pdf_bytes: int
    pdf_pages: int
    annotations_per_pdf: int
    crowded_collection_items: int = 0


@dataclass(frozen=True)
class Shape:
    personal: LibraryShape
    group: LibraryShape


SMALL_GROUP = LibraryShape(
    items=40,
    collections=5,
    collection_depth=2,
    tags=10,
    tags_per_item=2,
    notes=5,
    attachments=1,
    pdf_bytes=128_000,
    pdf_pages=2,
    annotations_per_pdf=5,
)
SMALL = Shape(
    personal=LibraryShape(
        items=150,
        collections=20,
        collection_depth=4,
        tags=30,
        tags_per_item=3,
        notes=20,
        attachments=4,
        pdf_bytes=256_000,
        pdf_pages=4,
        annotations_per_pdf=10,
    ),
    group=SMALL_GROUP,
)


def varied(**changes: int) -> Shape:
    return Shape(dataclasses.replace(SMALL.personal, **changes), SMALL_GROUP)


SHAPES = {
    "small": SMALL,
    "library-10k": varied(items=10_000),
    "library-100k": varied(items=100_000),
    "collection-crowded": varied(items=25_000, crowded_collection_items=25_000),
    "collection-depth": varied(collections=40, collection_depth=20),
    "tags-10k": varied(tags=10_000),
    "reader-10mb": varied(attachments=1, pdf_bytes=10_000_000, pdf_pages=20),
    "reader-50mb": varied(attachments=1, pdf_bytes=50_000_000, pdf_pages=50),
    "reader-200mb": varied(attachments=1, pdf_bytes=200_000_000, pdf_pages=200),
    "reader-annotations": varied(attachments=1, annotations_per_pdf=1_000),
}


@dataclass
class PlannedFile:
    item: str
    filename: str
    size: int
    pages: int
    seed: str
    md5: str = ""
    stored: int = 0


@dataclass
class Library:
    collections: list[list[dict[str, Any]]] = field(default_factory=list)
    items: list[list[dict[str, Any]]] = field(default_factory=list)
    files: list[PlannedFile] = field(default_factory=list)


class Planner:
    def __init__(self, seed: str) -> None:
        self.seed = seed
        self.rng = random.Random(f"xotero-synthetic:{seed}")
        self.keys: set[str] = set()
        self.clock = 0

    def key(self) -> str:
        while True:
            key = "".join(self.rng.choice(KEY_ALPHABET) for _ in range(8))
            if key not in self.keys:
                self.keys.add(key)
                return key

    def timestamp(self) -> str:
        self.clock += self.rng.randint(1, 600)
        moment = EPOCH + timedelta(seconds=self.clock)
        return moment.strftime("%Y-%m-%dT%H:%M:%SZ")

    def language(self) -> str:
        codes, weights = zip(*LANGUAGES, strict=True)
        return self.rng.choices(codes, weights)[0]

    def phrase(self, language: str, low: int, high: int) -> str:
        words = WORDS[language].split()
        chosen = [self.rng.choice(words) for _ in range(self.rng.randint(low, high))]
        return ("" if language in UNSPACED else " ").join(chosen)

    def title(self, language: str) -> str:
        title = self.phrase(language, 3, 7)
        if self.rng.random() < 0.3:
            title += ": " + self.phrase(language, 2, 4)
        return title

    def name(self) -> str:
        parts = [self.rng.choice(SYLLABLES) for _ in range(self.rng.randint(2, 3))]
        return "".join(parts).capitalize()

    def dated(self, data: dict[str, Any]) -> dict[str, Any]:
        stamp = self.timestamp()
        return data | {"dateAdded": stamp, "dateModified": stamp}

    def collections(self, shape: LibraryShape) -> tuple[list[list[dict]], str | None]:
        levels: list[list[dict[str, Any]]] = []
        placed: list[tuple[str, int]] = []
        for index in range(shape.collections):
            if index < shape.collection_depth:
                depth = index
                parent: str | bool = placed[-1][0] if placed else False
            else:
                shallow = [p for p in placed if p[1] < shape.collection_depth - 1]
                if shallow and self.rng.random() < 0.7:
                    parent_key, parent_depth = self.rng.choice(shallow)
                    parent, depth = parent_key, parent_depth + 1
                else:
                    parent, depth = False, 0
            key = self.key()
            name = self.phrase(self.language(), 1, 3)
            data = {"key": key, "name": name, "parentCollection": parent}
            while len(levels) <= depth:
                levels.append([])
            levels[depth].append(data)
            placed.append((key, depth))
        deepest = (
            placed[min(shape.collection_depth, len(placed)) - 1][0] if placed else None
        )
        return levels, deepest

    def tag_pool(self, shape: LibraryShape) -> list[str]:
        pool: list[str] = []
        while len(pool) < shape.tags:
            tag = f"{self.phrase(self.language(), 1, 2)} {len(pool)}"
            pool.append(tag)
        return pool

    def regular(
        self,
        shape: LibraryShape,
        collections: list[str],
        crowded: str | None,
        tags: list[str],
        index: int,
    ) -> dict[str, Any]:
        language = self.language()
        item_type = self.rng.choice(ITEM_TYPES)
        chosen = set(
            self.rng.sample(collections, min(len(collections), self.rng.randint(0, 2)))
        )
        if crowded and index < shape.crowded_collection_items:
            chosen.add(crowded)
        tag_count = min(len(tags), self.rng.randint(0, shape.tags_per_item))
        named = set(self.rng.sample(tags, tag_count)) | set(tags[index :: shape.items])
        creators = [
            {"creatorType": "author", "firstName": self.name(), "lastName": self.name()}
            for _ in range(self.rng.randint(1, 4))
        ]
        return self.dated(
            {
                "key": self.key(),
                "itemType": item_type,
                "title": self.title(language),
                "creators": creators,
                "date": str(self.rng.randint(1950, 2026)),
                "language": language,
                "collections": sorted(chosen),
                "tags": [
                    {"tag": tag, "type": self.rng.randint(0, 1)}
                    for tag in sorted(named)
                ],
            }
        )

    def note(self, parent: str) -> dict[str, Any]:
        language = self.language()
        body = "".join(
            f"<p>{self.phrase(language, 6, 20)}</p>"
            for _ in range(self.rng.randint(1, 3))
        )
        return self.dated(
            {"key": self.key(), "itemType": "note", "parentItem": parent, "note": body}
        )

    def attachment(
        self, shape: LibraryShape, parent: str
    ) -> tuple[dict[str, Any], PlannedFile]:
        key = self.key()
        filename = f"synthetic-{key.lower()}.pdf"
        data = self.dated(
            {
                "key": key,
                "itemType": "attachment",
                "parentItem": parent,
                "linkMode": "imported_file",
                "title": self.title(self.language()),
                "filename": filename,
                "contentType": "application/pdf",
            }
        )
        planned = PlannedFile(
            key, filename, shape.pdf_bytes, shape.pdf_pages, f"{self.seed}:{key}"
        )
        return data, planned

    def annotation(self, parent: str, pages: int) -> dict[str, Any]:
        page = self.rng.randrange(pages)
        kind = self.rng.choice(ANNOTATION_TYPES)
        left = self.rng.randint(72, 400)
        bottom = self.rng.randint(72, 700)
        rect = [left, bottom, left + self.rng.randint(40, 140), bottom + 12]
        data = {
            "key": self.key(),
            "itemType": "annotation",
            "parentItem": parent,
            "annotationType": kind,
            "annotationComment": self.phrase(self.language(), 0, 8),
            "annotationColor": self.rng.choice(COLORS),
            "annotationPageLabel": str(page + 1),
            "annotationSortIndex": f"{page:05d}|{self.rng.randint(0, 999999):06d}|{792 - bottom:05d}",
            "annotationPosition": json.dumps(
                {"pageIndex": page, "rects": [rect]}, separators=(",", ":")
            ),
        }
        if kind != "note":
            data["annotationText"] = self.phrase(self.language(), 3, 12)
        return self.dated(data)

    def library(self, shape: LibraryShape) -> Library:
        levels, crowded = self.collections(shape)
        collection_keys = [c["key"] for level in levels for c in level]
        tags = self.tag_pool(shape)
        regular = [
            self.regular(shape, collection_keys, crowded, tags, i)
            for i in range(shape.items)
        ]
        parents = [item["key"] for item in regular]
        children = (
            [self.note(self.rng.choice(parents)) for _ in range(shape.notes)]
            if parents
            else []
        )
        files = []
        for _ in range(shape.attachments if parents else 0):
            data, planned = self.attachment(shape, self.rng.choice(parents))
            children.append(data)
            files.append(planned)
        annotations = [
            self.annotation(planned.item, planned.pages)
            for planned in files
            for _ in range(shape.annotations_per_pdf)
        ]
        return Library(levels, [regular, children, annotations], files)


def plan(seed: str, shape: Shape) -> tuple[Library, Library]:
    planner = Planner(seed)
    return planner.library(shape.personal), planner.library(shape.group)


def pdf(seed: str, size: int, pages: int, title: str) -> bytes:
    rng = random.Random(f"xotero-synthetic-pdf:{seed}")
    width = 1000
    per_page = max(0, size - 2_000 * pages) // pages
    height = max(1, per_page // width)
    objects: list[bytes] = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    kids = []
    for number in range(1, pages + 1):
        page = len(objects) + 1
        kids.append(f"{page} 0 R")
        objects.append(
            (
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
                f"/Resources << /Font << /F1 3 0 R >> /XObject << /Im {page + 1} 0 R >> >> "
                f"/Contents {page + 2} 0 R >>"
            ).encode("ascii")
        )
        pixels = rng.randbytes(width * height).translate(LIGHT)
        objects.append(
            (
                f"<< /Type /XObject /Subtype /Image /Width {width} /Height {height} "
                f"/ColorSpace /DeviceGray /BitsPerComponent 8 /Length {len(pixels)} >>\nstream\n"
            ).encode("ascii")
            + pixels
            + b"\nendstream"
        )
        lines = [f"0 g BT /F1 18 Tf 72 740 Td ({title} page {number}) Tj ET"]
        for row in range(40):
            words = " ".join(rng.choice(WORDS["en"].split()) for _ in range(10))
            lines.append(f"BT /F1 11 Tf 72 {700 - row * 15} Td ({words}) Tj ET")
        stream = ("q 612 0 0 792 0 0 cm /Im Do Q\n" + "\n".join(lines) + "\n").encode(
            "ascii"
        )
        objects.append(
            f"<< /Length {len(stream)} >>\nstream\n".encode("ascii")
            + stream
            + b"endstream"
        )
    objects[1] = f"<< /Type /Pages /Kids [{' '.join(kids)}] /Count {pages} >>".encode(
        "ascii"
    )
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, contents in enumerate(objects, 1):
        offsets.append(len(out))
        out += f"{number} 0 obj\n".encode("ascii") + contents + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(offsets) + 1}\n0000000000 65535 f \n".encode("ascii")
    out += "".join(f"{offset:010d} 00000 n \n" for offset in offsets).encode("ascii")
    out += f"trailer\n<< /Size {len(offsets) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode(
        "ascii"
    )
    return bytes(out)


class Failed(Exception):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None


@dataclass
class Reply:
    status: int
    headers: dict[str, str]
    body: bytes

    def json(self) -> Any:
        return json.loads(self.body)


def lowered(headers: Any) -> dict[str, str]:
    return {name.lower(): value for name, value in headers.items()}


class Api:
    def __init__(self, base: str) -> None:
        self.base = base.rstrip("/")
        self.opener = urllib.request.build_opener(NoRedirect)
        self.key: str | None = None

    def send(
        self,
        method: str,
        url: str,
        body: bytes | None = None,
        headers: dict[str, str] | None = None,
    ) -> Reply:
        target = url if url.startswith("http") else self.base + url
        request = urllib.request.Request(
            target, data=body, method=method, headers=headers or {}
        )
        try:
            with self.opener.open(request, timeout=600) as response:
                return Reply(
                    response.status, lowered(response.headers), response.read()
                )
        except urllib.error.HTTPError as error:
            return Reply(error.code, lowered(error.headers), error.read())

    def call(
        self,
        method: str,
        path: str,
        payload: Any = None,
        headers: dict[str, str] | None = None,
        expect: tuple[int, ...] = (200,),
    ) -> Reply:
        sent = {"Zotero-API-Version": "3"} | (headers or {})
        if self.key and "Authorization" not in sent:
            sent["Zotero-API-Key"] = self.key
        body = None
        if isinstance(payload, bytes):
            body = payload
        elif payload is not None:
            body = json.dumps(payload, ensure_ascii=False).encode()
            sent.setdefault("Content-Type", "application/json")
        reply = self.send(method, path, body, sent)
        if reply.status not in expect:
            raise Failed(f"{method} {path}: {reply.status} {reply.body[:500]!r}")
        return reply


def write(api: Api, library: str, kind: str, objects: list[dict[str, Any]]) -> None:
    for start in range(0, len(objects), BATCH):
        batch = objects[start : start + BATCH]
        result = api.call(
            "POST", f"{library}/{kind}", [o | {"version": 0} for o in batch]
        ).json()
        if result.get("failed") or len(result.get("successful", {})) != len(batch):
            raise Failed(
                f"{library}/{kind} batch at {start}: {json.dumps(result)[:1000]}"
            )


def upload(api: Api, library: str, planned: PlannedFile) -> None:
    payload = pdf(
        planned.seed, planned.size, planned.pages, f"Synthetic {planned.item}"
    )
    planned.md5 = hashlib.md5(payload, usedforsecurity=False).hexdigest()
    planned.stored = len(payload)
    path = f"{library}/items/{planned.item}/file"
    form = {
        "md5": planned.md5,
        "filename": planned.filename,
        "filesize": str(len(payload)),
        "mtime": str(int(EPOCH.timestamp() * 1000)),
    }
    headers = {
        "If-None-Match": "*",
        "Content-Type": "application/x-www-form-urlencoded",
    }
    authorization = api.call(
        "POST", path, urllib.parse.urlencode(form).encode(), headers
    ).json()
    if authorization.get("exists"):
        return
    body = authorization["prefix"].encode() + payload + authorization["suffix"].encode()
    stored = api.send(
        "POST",
        authorization["url"],
        body,
        {"Content-Type": authorization["contentType"]},
    )
    if stored.status not in (200, 201, 204):
        raise Failed(f"storage upload for {planned.item}: {stored.status}")
    registration = urllib.parse.urlencode(
        {"upload": authorization["uploadKey"]}
    ).encode()
    api.call("POST", path, registration, headers, expect=(204,))


def populate(api: Api, library: str, planned: Library) -> None:
    for level in planned.collections:
        write(api, library, "collections", level)
    for layer in planned.items:
        write(api, library, "items", layer)
    for file in planned.files:
        upload(api, library, file)


def setup(api: Api, username: str, password: str, seed: str) -> tuple[str, str]:
    login = api.call(
        "POST", "/xotero/auth/login", {"username": username, "password": password}
    )
    bearer = {"Authorization": f"Bearer {login.json()['accessToken']}"}
    group = api.call(
        "POST",
        "/xotero/groups",
        {"name": f"Synthetic group {seed}"},
        bearer,
        expect=(201,),
    )
    access = {
        "user": {"library": True, "notes": True, "write": True, "files": True},
        "groups": {"all": {"library": True, "write": True}, "individual": []},
    }
    issued = api.call(
        "POST",
        "/xotero/me/keys",
        {"name": f"synthetic {seed}", "access": access},
        bearer,
        expect=(201,),
    )
    api.key = issued.json()["token"]
    user = api.call("GET", "/keys/current").json()["userID"]
    return f"/users/{user}", f"/groups/{group.json()['groupID']}"


def listing(api: Api, path: str) -> Iterator[dict[str, Any]]:
    start = 0
    while True:
        separator = "&" if "?" in path else "?"
        reply = api.call("GET", f"{path}{separator}limit={PAGE}&start={start}")
        rows = reply.json()
        yield from rows
        start += len(rows)
        if not rows or start >= int(reply.headers.get("total-results", start)):
            return


def readable(
    api: Api, library: str, planned: Library
) -> tuple[dict[str, Any], dict[str, Any]]:
    items = sorted(
        (row["data"] for row in listing(api, f"{library}/items?includeTrashed=1")),
        key=lambda d: d["key"],
    )
    collections = sorted(
        (row["data"] for row in listing(api, f"{library}/collections")),
        key=lambda d: d["key"],
    )
    tags = sorted(
        (row["tag"], row["meta"]["type"]) for row in listing(api, f"{library}/tags")
    )
    files = {}
    for file in planned.files:
        located = api.call("GET", f"{library}/items/{file.item}/file", expect=(302,))
        fetched = api.send("GET", located.headers["location"])
        if fetched.status != 200:
            raise Failed(f"download {file.item}: {fetched.status}")
        files[file.item] = hashlib.md5(fetched.body, usedforsecurity=False).hexdigest()
        if files[file.item] != file.md5:
            raise Failed(f"download {file.item} differs from the upload")
    expected_items = sum(len(layer) for layer in planned.items)
    expected_collections = sum(len(level) for level in planned.collections)
    if len(items) != expected_items or len(collections) != expected_collections:
        raise Failed(f"{library}: {len(items)} items, {len(collections)} collections")
    state = {"items": items, "collections": collections, "tags": tags, "files": files}
    canonical = json.dumps(
        state, sort_keys=True, ensure_ascii=False, separators=(",", ":")
    )
    counts = {
        "items": len(items),
        "collections": len(collections),
        "tags": len(tags),
        "files": len(files),
        "bytes": sum(f.stored for f in planned.files),
        "sha256": hashlib.sha256(canonical.encode()).hexdigest(),
    }
    return counts, state


def generate(
    api: Api, username: str, password: str, seed: str, shape: Shape
) -> tuple[dict[str, Any], dict[str, Any]]:
    timings = {}
    started = time.monotonic()
    personal_path, group_path = setup(api, username, password, seed)
    timings["setup_s"] = time.monotonic() - started
    personal, group = plan(seed, shape)
    started = time.monotonic()
    populate(api, personal_path, personal)
    populate(api, group_path, group)
    timings["populate_s"] = time.monotonic() - started
    started = time.monotonic()
    personal_counts, personal_state = readable(api, personal_path, personal)
    group_counts, group_state = readable(api, group_path, group)
    timings["readback_s"] = time.monotonic() - started
    result = {
        "state": {"personal": personal_counts, "group": group_counts},
        "timings": {k: round(v, 3) for k, v in timings.items()},
    }
    return result, {"personal": personal_state, "group": group_state}


def parse_line(line: str) -> tuple[str, dict[str, str]] | None:
    tokens = line.split()
    target = next((i for i, t in enumerate(tokens) if t.endswith(":")), None)
    if target is None:
        return None
    rest = tokens[target + 1 :]
    message = " ".join(t for t in rest if "=" not in t)
    fields = dict(t.split("=", 1) for t in rest if "=" in t)
    return message, fields


def percentile(values: list[float], fraction: float) -> float:
    ordered = sorted(values)
    return ordered[max(0, -(-len(ordered) * int(fraction * 100) // 100) - 1)]


def summarize(log: Path) -> dict[str, Any]:
    durations: dict[str, list[float]] = defaultdict(list)
    classes: dict[str, dict[str, int]] = defaultdict(lambda: defaultdict(int))
    for line in log.read_text(errors="replace").splitlines():
        parsed = parse_line(line)
        if not parsed or parsed[0] not in ("request", "request canceled"):
            continue
        message, fields = parsed
        route = f"{fields.get('method', '?')} {fields.get('route', '(unmatched)')}"
        status = fields.get("status")
        outcome = (
            "canceled"
            if message == "request canceled"
            else f"{status[0]}xx"
            if status
            else "?"
        )
        classes[route][outcome] += 1
        durations[route].append(float(fields.get("duration_ms", "nan")))
    routes = {}
    for route in sorted(durations):
        values = durations[route]
        routes[route] = {
            "count": len(values),
            "status": dict(sorted(classes[route].items())),
            "p50_ms": percentile(values, 0.50),
            "p95_ms": percentile(values, 0.95),
            "p99_ms": percentile(values, 0.99),
            "max_ms": max(values),
        }
    return {"requests": sum(map(len, durations.values())), "routes": routes}


def table(summary: dict[str, Any]) -> str:
    rows = [
        "| Route | Count | Status | p50 ms | p95 ms | p99 ms | max ms |",
        "| --- | ---: | --- | ---: | ---: | ---: | ---: |",
    ]
    for route, r in summary["routes"].items():
        status = ", ".join(f"{k} {v}" for k, v in r["status"].items())
        rows.append(
            f"| `{route}` | {r['count']} | {status} | {r['p50_ms']} | {r['p95_ms']} | {r['p99_ms']} | {r['max_ms']} |"
        )
    return "\n".join(rows) + "\n"


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def wait(check: Any, what: str, seconds: float = 60) -> None:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if check():
            return
        time.sleep(0.1)
    raise Failed(f"{what} not ready in {seconds} s")


def answers(url: str) -> bool:
    try:
        return Api(url).send("GET", url).status == 200
    except OSError:
        return False


def create_bucket(endpoint: str) -> None:
    host = endpoint.removeprefix("http://")
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    empty = hashlib.sha256(b"").hexdigest()
    signed = "host;x-amz-content-sha256;x-amz-date"
    canonical = f"PUT\n/{BUCKET}\n\nhost:{host}\nx-amz-content-sha256:{empty}\nx-amz-date:{stamp}\n\n{signed}\n{empty}"
    scope = f"{stamp[:8]}/{S3_REGION}/s3/aws4_request"
    digest = hashlib.sha256(canonical.encode()).hexdigest()
    key = f"AWS4{S3_SECRET_KEY}".encode()
    for part in (stamp[:8], S3_REGION, "s3", "aws4_request"):
        key = hmac.new(key, part.encode(), hashlib.sha256).digest()
    signature = hmac.new(
        key, f"AWS4-HMAC-SHA256\n{stamp}\n{scope}\n{digest}".encode(), hashlib.sha256
    ).hexdigest()
    headers = {
        "x-amz-content-sha256": empty,
        "x-amz-date": stamp,
        "Authorization": f"AWS4-HMAC-SHA256 Credential={S3_ACCESS_KEY}/{scope}, SignedHeaders={signed}, Signature={signature}",
    }
    reply = Api(endpoint).send("PUT", f"{endpoint}/{BUCKET}", b"", headers)
    if reply.status != 200:
        raise Failed(f"create bucket: {reply.status} {reply.body[:300]!r}")


class Sandbox:
    def __init__(self, state: Path) -> None:
        self.state = state
        self.processes: list[subprocess.Popen[bytes]] = []

    def spawn(self, name: str, command: list[str], env: dict[str, str]) -> Path:
        log = self.state / f"{name}.log"
        with log.open("wb") as out:
            self.processes.append(
                subprocess.Popen(command, stdout=out, stderr=subprocess.STDOUT, env=env)
            )
        return log

    def run(self, command: list[str], env: dict[str, str]) -> None:
        done = subprocess.run(command, check=False, env=env, capture_output=True)
        if done.returncode:
            raise Failed(
                f"{command[0]} {command[1]}: {done.stdout[-2000:]!r} {done.stderr[-2000:]!r}"
            )

    def start(self) -> str:
        base = {
            "PATH": os.environ["PATH"],
            "HOME": str(self.state),
            "NO_COLOR": "1",
            "LC_ALL": "C",
        }
        data = self.state / "postgres"
        self.run(
            [
                "initdb",
                "--pgdata",
                str(data),
                "--username=xotero",
                "--auth=trust",
                "--no-sync",
                "--encoding=UTF8",
                "--locale=C",
            ],
            base,
        )
        postgres = [
            "postgres",
            "-D",
            str(data),
            "-k",
            str(self.state),
            "-c",
            "listen_addresses=",
            "-c",
            "fsync=off",
        ]
        pg_log = self.spawn("postgres", postgres, base)
        wait(
            lambda: "ready to accept connections" in pg_log.read_text(errors="replace"),
            "PostgreSQL",
        )
        self.run(
            ["createdb", "--host", str(self.state), "--username", "xotero", "xotero"],
            base,
        )
        s3 = f"http://127.0.0.1:{free_port()}"
        (self.state / "rustfs").mkdir()
        rustfs = [
            "rustfs",
            "--address",
            s3.removeprefix("http://"),
            "--access-key",
            S3_ACCESS_KEY,
            "--secret-key",
            S3_SECRET_KEY,
            str(self.state / "rustfs"),
        ]
        self.spawn(
            "rustfs",
            rustfs,
            base | {"RUSTFS_CONSOLE_ENABLE": "false", "RUST_LOG": "error"},
        )
        wait(lambda: answers(f"{s3}/health/ready"), "RustFS")
        create_bucket(s3)
        bind = f"127.0.0.1:{free_port()}"
        env = base | {
            "XOTERO_BIND": bind,
            "XOTERO_PUBLIC_URL": f"http://{bind}",
            "XOTERO_DATABASE_URL": f"postgres:///xotero?host={self.state}&user=xotero",
            "XOTERO_S3_ENDPOINT": s3,
            "XOTERO_S3_REGION": S3_REGION,
            "XOTERO_S3_BUCKET": BUCKET,
            "XOTERO_S3_ACCESS_KEY": S3_ACCESS_KEY,
            "XOTERO_S3_SECRET_KEY": S3_SECRET_KEY,
            "XOTERO_S3_PATH_STYLE": "true",
        }
        password = self.state / "password"
        password.write_text(PASSWORD)
        self.run(["xotero", "migrate"], env)
        self.run(
            [
                "xotero",
                "init",
                "--username",
                USERNAME,
                "--display-name",
                "Synthetic",
                "--password-file",
                str(password),
            ],
            env,
        )
        serve_log = self.spawn("serve", ["xotero", "serve"], env)
        wait(
            lambda: "xotero listening" in serve_log.read_text(errors="replace"),
            "xotero",
        )
        return f"http://{bind}"

    def stop(self) -> None:
        for process in reversed(self.processes):
            process.terminate()
            try:
                process.wait(30)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


def shape_named(name: str) -> Shape:
    if name not in SHAPES:
        raise SystemExit(f"unknown shape {name}; known: {', '.join(SHAPES)}")
    return SHAPES[name]


def record(out: Path, name: str, data: Any) -> None:
    out.mkdir(parents=True, exist_ok=True)
    temporary = out / f".{name}.tmp"
    temporary.write_text(
        data
        if isinstance(data, str)
        else json.dumps(data, indent=2, ensure_ascii=False) + "\n"
    )
    temporary.replace(out / name)


def sandbox(args: argparse.Namespace) -> None:
    shape = shape_named(args.shape)
    state = Path(tempfile.mkdtemp(prefix="xsl-"))
    box = Sandbox(state)
    started = time.monotonic()
    try:
        url = box.start()
        startup = time.monotonic() - started
        result, library = generate(Api(url), USERNAME, PASSWORD, args.seed, shape)
    except BaseException:
        print(f"state kept in {state}", file=sys.stderr)
        raise
    finally:
        box.stop()
    summary = summarize(state / "serve.log")
    run = {
        "seed": args.seed,
        "shape": args.shape,
        "parameters": dataclasses.asdict(shape),
        "python": sys.version.split()[0],
        "xotero": shutil.which("xotero"),
        "startup_s": round(startup, 3),
        "wall_s": round(time.monotonic() - started, 3),
    } | result
    record(args.out, "run.json", run)
    record(args.out, "requests.json", summary)
    record(args.out, "requests.md", table(summary))
    record(args.out, "library.json", library)
    if args.keep:
        print(f"state kept in {state}", file=sys.stderr)
    else:
        shutil.rmtree(state, ignore_errors=True)
    print(json.dumps(run["state"], indent=2, ensure_ascii=False))


def main() -> None:
    parser = argparse.ArgumentParser(prog="synthetic-library")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("shapes", help="print the named shapes")
    against = commands.add_parser("generate", help="fill a running server")
    against.add_argument("--url", required=True)
    against.add_argument("--username", required=True)
    against.add_argument("--password-file", type=Path, required=True)
    scratch = commands.add_parser(
        "sandbox", help="fill a fresh scratch server, then stop it"
    )
    scratch.add_argument("--out", type=Path, required=True)
    scratch.add_argument("--keep", action="store_true")
    summary = commands.add_parser(
        "summarize", help="summarize request lines of a server log"
    )
    summary.add_argument("log", type=Path)
    for command in (against, scratch):
        command.add_argument("--seed", default="1")
        command.add_argument("--shape", default="small")
    args = parser.parse_args()
    if args.command == "shapes":
        print(
            json.dumps(
                {name: dataclasses.asdict(s) for name, s in SHAPES.items()}, indent=2
            )
        )
    elif args.command == "summarize":
        print(table(summarize(args.log)), end="")
    elif args.command == "sandbox":
        sandbox(args)
    else:
        password = args.password_file.read_text().strip()
        result, _ = generate(
            Api(args.url), args.username, password, args.seed, shape_named(args.shape)
        )
        print(json.dumps(result, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
