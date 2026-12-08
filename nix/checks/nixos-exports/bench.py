import sys
from json import dumps, loads
from math import ceil
from os import cpu_count, getloadavg
from pathlib import Path
from socket import getaddrinfo
from statistics import median
from time import perf_counter_ns
from urllib.parse import urlencode, urlsplit

from test import SELECTION, request, sql, titles


def p95(samples):
    return sorted(samples)[ceil(len(samples) * 0.95) - 1]


def main():
    params = urlencode(SELECTION)
    json_path = f"/users/1/items?format=json&{params}"
    bibtex_path = f"/users/1/items?format=bibtex&{params}"
    status, _, body = request(json_path, port=8190)
    assert status == 200, (status, body)
    item = loads(body)[0]["data"]
    item.setdefault("creators", [])
    item.setdefault("tags", [])
    item["uri"] = "http://localhost:8189/users/1/items/BQQK2222"

    def baseline_listing():
        status, _, body = request(json_path, port=8190)
        assert status == 200 and [entry["key"] for entry in loads(body)] == ["BQQK2222"]

    def engine():
        status, headers, body = request(
            "/export?format=bibtex",
            token=None,
            method="POST",
            data=[item],
            port=1969,
        )
        assert (
            status == 200
            and headers["content-type"].split(";")[0] == "application/x-bibtex"
        )
        assert titles("bibtex", body) == ["Personal Selected"]

    def candidate():
        status, headers, body = request(bibtex_path)
        assert status == 200 and headers["content-type"] == "application/x-bibtex"
        assert titles("bibtex", body) == ["Personal Selected"]

    probes = (baseline_listing, engine, candidate)
    for _ in range(12):
        for probe in probes:
            probe()
    batch_p95 = {probe: [] for probe in probes}
    for round_index in range(5):
        timings = {probe: [] for probe in probes}
        order = probes if round_index % 2 == 0 else probes[::-1]
        for _ in range(50):
            for probe in order:
                start = perf_counter_ns()
                probe()
                timings[probe].append((perf_counter_ns() - start) / 1e6)
        for probe in probes:
            batch_p95[probe].append(p95(timings[probe]))

    for probe in probes:
        print(f"{probe.__name__} p95, ms, five rounds of 50: {batch_p95[probe]}")
    budget = (
        1.25 * (median(batch_p95[baseline_listing]) + median(batch_p95[engine])) + 10
    )
    actual = median(batch_p95[candidate])
    print(f"candidate median p95 {actual:.3f} ms, budget {budget:.3f} ms")
    assert actual <= budget


def remote_url_baseline(personal_path, group_path):
    probes = {}
    refused_versions = {}
    for scope, library_id, title, fixture_path in (
        ("personal", 101, "Export unavailable fixture", personal_path),
        ("private-group", 304, "Group Selected", group_path),
    ):
        fixtures = {
            item["contract"]: item for item in loads(Path(fixture_path).read_text())
        }
        for shape, suffix in (
            ("refused", "unsupported.remote-export"),
            ("local", "export.selected.bibtex"),
        ):
            fixture = fixtures[f"{scope}.{suffix}"]
            req, expected = fixture["request"], fixture["response"]
            if shape == "refused":
                remote = urlsplit(req["query"]["url"])
                assert (
                    remote.scheme == "https" and remote.hostname == "attacker.example"
                )
                addresses = {
                    address[4][0] for address in getaddrinfo(remote.hostname, 443)
                }
                assert addresses == {"127.0.0.1"}, addresses
                refused_versions[library_id] = int(
                    expected["headers"]["Last-Modified-Version"]
                )
            path = f"{req['path']}?{urlencode(req['query'])}"
            probes[scope, shape] = (
                path,
                req["headers"]["Zotero-API-Key"],
                req["method"],
                expected,
                title,
            )

    def measure(lane):
        path, token, method, expected, title = probes[lane]
        start = perf_counter_ns()
        status, headers, body = request(path, token=token, method=method)
        elapsed = (perf_counter_ns() - start) / 1e6
        assert status == expected["status"], (lane, status, body)
        for name, value in expected["headers"].items():
            assert headers.get(name.lower()) == value, (lane, name, headers)
        if lane[1] == "refused":
            assert loads(body) == expected["body"], (lane, body)
        else:
            assert titles("bibtex", body) == [title], (lane, body)
        return elapsed

    warmups, sample_count = 5, 30
    print(
        "A07_EXPORT_ENV",
        dumps(
            {
                "cpu_count": cpu_count(),
                "load_average": getloadavg(),
                "warmups": warmups,
                "samples": sample_count,
            },
            sort_keys=True,
        ),
        flush=True,
    )
    original_versions = {
        library_id: int(sql(f"select version from library where id = {library_id}"))
        for library_id in refused_versions
    }
    try:
        for library_id, version in refused_versions.items():
            sql(f"update library set version = {version} where id = {library_id}")
        for _ in range(warmups):
            for lane in probes:
                measure(lane)
        samples = {lane: [] for lane in probes}
        for round_index in range(sample_count):
            lanes = probes if round_index % 2 == 0 else reversed(probes)
            for lane in lanes:
                samples[lane].append(measure(lane))
    finally:
        for library_id, version in original_versions.items():
            sql(f"update library set version = {version} where id = {library_id}")

    for (scope, shape), times in samples.items():
        assert len(times) == sample_count, (scope, shape, times)
        print(
            "A07_EXPORT",
            scope,
            shape,
            "sample_requests",
            len(times),
            "http_p95_ms",
            round(p95(times), 3),
            "http_min_ms",
            round(min(times), 3),
            "http_max_ms",
            round(max(times), 3),
            flush=True,
        )


if __name__ == "__main__":
    if sys.argv[1:]:
        remote_url_baseline(*sys.argv[1:])
    else:
        main()
