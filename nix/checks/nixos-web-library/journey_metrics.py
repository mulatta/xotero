import json
import math
import re
import statistics
import sys
from collections import Counter, defaultdict
from pathlib import Path
from typing import TypedDict
from urllib.parse import urlsplit

from credentials import api_path
from web_assets import CITATION_HOST, check_assets

UI_ORIGIN = "https://library.example.test"
STORAGE_ORIGIN = "http://127.0.0.1:9000"
SERVICE_HOSTS = {
    CITATION_HOST,
    "translation.example.test",
    "recognizer.example.test",
}
JOURNAL_DIR = Path("/tmp/web-library-requests")
BASELINE = Path("/etc/xotero-test/journey-baseline.json")
REPORT = Path("/tmp/web-library-journeys.json")
REPORT_PREFIX = "WEB_LIBRARY_JOURNEYS "
UNGATED = {"external"}
REQUEST_SLACK = 0.5
REQUEST_SLACK_MIN = 3
TIME_FACTOR = 2.0
SECONDS_SLACK = 5.0
MILLISECONDS_SLACK = 1000.0


class JournalEntry(TypedDict):
    method: str
    url: str
    start: float
    end: float


class JourneyRun(TypedDict):
    requests: dict[str, int]
    seconds: float


def route_class(method: str, url: str) -> str:
    parts = urlsplit(url)
    scheme = {"wss": "https", "ws": "http"}.get(parts.scheme, parts.scheme)
    origin = f"{scheme}://{parts.netloc}"
    if origin == STORAGE_ORIGIN:
        return "storage"
    if parts.hostname in SERVICE_HOSTS:
        return "services"
    if parts.hostname not in {"library.example.test", "api.example.test"}:
        return "external"
    if parts.path == "/xotero/web/stream":
        return "stream"
    if parts.path == "/xotero/web/config" or parts.path.startswith(
        "/xotero/web/session"
    ):
        return "session"
    if parts.path.startswith(api_path("/")):
        return "api-read" if method in {"GET", "HEAD"} else "api-write"
    if parts.path.startswith("/xotero/"):
        return "xotero-other"
    if origin == UI_ORIGIN and parts.path.startswith("/static/"):
        return "static"
    return "document"


def read_journal(path: Path) -> list[JournalEntry]:
    return [json.loads(line) for line in path.read_text().splitlines() if line]


def journey_runs(
    directory: Path,
) -> tuple[dict[str, list[JourneyRun]], set[tuple[str, str]]]:
    launches: dict[tuple[str, str], list[list[JournalEntry]]] = defaultdict(list)
    for path in sorted(directory.glob("*.jsonl")):
        journey, pid, _, _ = path.name.split(".")
        launches[journey, pid].append(read_journal(path))
    runs: dict[str, list[JourneyRun]] = defaultdict(list)
    urls: set[tuple[str, str]] = set()
    for (journey, _), browsers in sorted(launches.items()):
        counts: Counter[str] = Counter()
        seconds = 0.0
        for requests in browsers:
            active = []
            for request in requests:
                urls.add((journey, request["url"]))
                route = route_class(request["method"], request["url"])
                counts[route] += 1
                if route not in UNGATED:
                    active.append(request)
            if active:
                first = min(request["start"] for request in active)
                last = max(request["end"] for request in active)
                seconds += (last - first) / 1000
        assert 0 <= seconds < 3600, (journey, seconds)
        runs[journey].append(
            {"requests": dict(sorted(counts.items())), "seconds": round(seconds, 2)}
        )
    return dict(runs), urls


def visible_samples(directory: Path) -> dict[str, list[float]]:
    samples: dict[str, list[float]] = defaultdict(list)
    network = directory / "web-library-network.json"
    if network.exists():
        durations = json.loads(network.read_text())["performance"]["visibleDurationMs"]
        for name, value in sorted(durations.items()):
            samples[f"browser.{name}"].append(round(value, 1))
    for path in sorted(directory.glob("web-library-children-*.json")):
        receipt = json.loads(path.read_text())
        samples["attachment_exploration.openAttachments"].append(
            round(receipt["openToVisibleMs"], 1)
        )
    large = directory / "web-library-large-pdf.json"
    if large.exists():
        opens = json.loads(large.read_text())["opens"]
        samples["large_pdf.firstOpen"].append(opens[0]["totalMs"])
        samples["large_pdf.reopen"].extend(entry["totalMs"] for entry in opens[1:])
    return dict(samples)


def p95(values: list[float]) -> float:
    ordered = sorted(values)
    return ordered[math.ceil(0.95 * len(ordered)) - 1]


def time_limit(samples: list[float], slack: float) -> float:
    return round(TIME_FACTOR * p95(samples) + slack, 1)


def compare(report: dict, baseline: dict) -> tuple[list[str], list[str]]:
    failures: list[str] = []
    notes: list[str] = []
    recorded = baseline.get("journeys", {})
    if not recorded or not report["journeys"]:
        failures.append("no journeys recorded or no baseline for this deployment")
    for journey, runs in report["journeys"].items():
        expected = recorded.get(journey)
        if expected is None:
            failures.append(f"{journey}: no baseline")
            continue
        for run in runs:
            for route in sorted(set(run["requests"]) | set(expected["requests"])):
                if route in UNGATED:
                    continue
                low, high = expected["requests"].get(route, [0, 0])
                count = run["requests"].get(route, 0)
                bound = high + max(REQUEST_SLACK_MIN, math.ceil(high * REQUEST_SLACK))
                if count > bound or (count == 0 and low > 0):
                    failures.append(
                        f"{journey} {route}: {count} requests, baseline {low}-{high}, bound {bound}"
                    )
                elif not low <= count <= high:
                    notes.append(
                        f"{journey} {route}: {count} requests, baseline {low}-{high}"
                    )
        seconds = p95([run["seconds"] for run in runs])
        limit = time_limit(expected["seconds"], SECONDS_SLACK)
        line = f"{journey}: {seconds:.2f} s, baseline p95 {p95(expected['seconds']):.2f} s, limit {limit} s"
        (failures if seconds > limit else notes).append(line)
    for journey in sorted(set(recorded) - set(report["journeys"])):
        failures.append(f"{journey}: recorded in the baseline but not run")
    for metric, values in report["visible"].items():
        expected = baseline.get("visible", {}).get(metric)
        if expected is None:
            failures.append(f"{metric}: no baseline")
            continue
        observed = p95(values)
        limit = time_limit(expected, MILLISECONDS_SLACK)
        line = f"{metric}: p95 {observed:.0f} ms of {len(values)}, baseline p95 {p95(expected):.0f} ms, limit {limit} ms"
        (failures if observed > limit else notes).append(line)
    return failures, notes


def check(deployment: str) -> int:
    runs, urls = journey_runs(JOURNAL_DIR)
    report = {
        "deployment": deployment,
        "journeys": runs,
        "visible": visible_samples(Path("/tmp")),
    }
    print(REPORT_PREFIX + json.dumps(report, separators=(",", ":")), flush=True)
    try:
        report["assets"] = check_assets(UI_ORIGIN, urls)
    finally:
        REPORT.write_text(json.dumps(report, indent=2) + "\n")
    failures, notes = compare(
        report, json.loads(BASELINE.read_text()).get(deployment, {})
    )
    for line in notes:
        print(f"recorded: {line}", flush=True)
    for line in failures:
        print(f"regression: {line}", flush=True)
    return 1 if failures else 0


def pool(reports: list[dict]) -> dict:
    counts: dict[str, dict[str, list[int]]] = defaultdict(lambda: defaultdict(list))
    seconds: dict[str, list[float]] = defaultdict(list)
    visible: dict[str, list[float]] = defaultdict(list)
    for report in reports:
        for journey, runs in report["journeys"].items():
            for run in runs:
                seconds[journey].append(run["seconds"])
                routes = set(run["requests"]) | set(counts[journey])
                for route in routes:
                    counts[journey][route].append(run["requests"].get(route, 0))
        for metric, values in report["visible"].items():
            visible[metric].extend(values)
    runs_seen = {journey: len(values) for journey, values in seconds.items()}
    return {
        "journeys": {
            journey: {
                "requests": {
                    route: [
                        min(values) if len(values) == runs_seen[journey] else 0,
                        max(values),
                    ]
                    for route, values in sorted(counts[journey].items())
                    if route not in UNGATED
                },
                "seconds": seconds[journey],
            }
            for journey in sorted(seconds)
        },
        "visible": {metric: visible[metric] for metric in sorted(visible)},
    }


def baseline(logs: list[str]) -> dict:
    reports: dict[str, list[dict]] = defaultdict(list)
    for log in logs:
        for line in Path(log).read_text(errors="replace").splitlines():
            match = re.search(re.escape(REPORT_PREFIX) + r"(\{.*\})\s*$", line)
            if match:
                report = json.loads(match[1])
                reports[report["deployment"]].append(report)
    return {deployment: pool(found) for deployment, found in sorted(reports.items())}


def summary(deployment_baseline: dict) -> None:
    for journey, expected in deployment_baseline["journeys"].items():
        values = expected["seconds"]
        print(
            f"{journey}\t{len(values)}\t{statistics.median(values):.2f}\t{min(values):.2f}\t{max(values):.2f}\t"
            + " ".join(
                f"{route}={low}-{high}"
                for route, (low, high) in expected["requests"].items()
            )
        )
    for metric, values in deployment_baseline["visible"].items():
        print(
            f"{metric}\t{len(values)}\t{statistics.median(values):.0f}\t{p95(values):.0f}\t{min(values):.0f}\t{max(values):.0f}"
        )


if __name__ == "__main__":
    command, *arguments = sys.argv[1:]
    if command == "check":
        sys.exit(check(arguments[0]))
    if command == "baseline":
        print(json.dumps(baseline(arguments), indent=2))
    elif command == "summary":
        for name, recorded in json.loads(Path(arguments[0]).read_text()).items():
            print(f"# {name}")
            summary(recorded)
