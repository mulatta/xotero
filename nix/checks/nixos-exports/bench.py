from json import loads
from math import ceil
from statistics import median
from time import perf_counter_ns
from urllib.parse import urlencode

from test import SELECTION, request, titles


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


if __name__ == "__main__":
    main()
