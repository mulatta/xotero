import json
import math
from pathlib import Path
from subprocess import run
from time import monotonic, sleep
from urllib.error import URLError
from urllib.request import urlopen

UNIT = "xotero.service"
DROP_IN = Path("/run/systemd/system/xotero.service.d/serve-benchmark.conf")
CANDIDATE = Path("/etc/xotero-test/serve-candidate.conf")
READY = "http://127.0.0.1:8189/health/ready"


def systemctl(*args: str) -> None:
    run(["systemctl", *args], check=True, timeout=20)


def measure(candidate: bool) -> float:
    systemctl("stop", UNIT)
    settings = "[Unit]\nStartLimitIntervalSec=0\n"
    if candidate:
        settings += CANDIDATE.read_text()
    DROP_IN.write_text(settings)
    systemctl("daemon-reload")

    started = monotonic()
    systemctl("start", "--no-block", UNIT)
    while monotonic() - started < 10:
        try:
            with urlopen(READY, timeout=1) as response:
                if response.status == 204:
                    return (monotonic() - started) * 1000
        except (URLError, TimeoutError):
            pass
        sleep(0.005)
    raise RuntimeError(f"readiness timeout for candidate={candidate}")


def p95(samples: list[float]) -> float:
    return sorted(samples)[math.ceil(len(samples) * 0.95) - 1]


def main() -> None:
    DROP_IN.parent.mkdir(parents=True, exist_ok=True)
    samples: dict[bool, list[float]] = {False: [], True: []}
    try:
        for index in range(35):
            for candidate in (bool(index % 2), not bool(index % 2)):
                elapsed = measure(candidate)
                if index >= 5:
                    samples[candidate].append(elapsed)
    finally:
        systemctl("stop", UNIT)
        DROP_IN.unlink(missing_ok=True)
        systemctl("daemon-reload")
        systemctl("start", UNIT)

    baseline = p95(samples[False])
    candidate = p95(samples[True])
    print(
        "SERVE_READINESS "
        + json.dumps(
            {
                "baseline_ms": samples[False],
                "candidate_ms": samples[True],
                "baseline_p95_ms": baseline,
                "candidate_p95_ms": candidate,
            }
        ),
        flush=True,
    )
    if candidate > baseline * 1.2 and candidate - baseline > 50:
        raise RuntimeError("explicit serve exceeded the readiness latency budget")


if __name__ == "__main__":
    main()
