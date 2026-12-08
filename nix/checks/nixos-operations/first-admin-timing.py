import json
import math
from pathlib import Path
from subprocess import run
from time import monotonic, sleep
from urllib.error import URLError
from urllib.request import Request, urlopen

UNIT = "xotero.service"
BINARY = "/etc/xotero-test/first-admin-candidate"
DROP_IN = Path("/run/systemd/system/xotero.service.d/first-admin-timing.conf")
HTTP = "http://127.0.0.1:8189"
DATABASES = {False: "install_baseline", True: "install_candidate"}
AUTH = Request(
    HTTP + "/keys/current",
    headers={"Zotero-API-Key": "recoverytoken", "Zotero-API-Version": "3"},
)


def command(*args: str) -> None:
    run(args, check=True, timeout=20)


def switch(candidate: bool) -> str:
    command("systemctl", "stop", UNIT)
    database = (
        f"postgresql://xotero@localhost/{DATABASES[candidate]}?host=/run/postgresql"
    )
    settings = (
        "[Unit]\nStartLimitIntervalSec=0\n[Service]\n"
        f"Environment=XOTERO_DATABASE_URL={database}\n"
    )
    if candidate:
        settings += (
            "ExecStartPre=\nExecStart=\n"
            f"ExecStart={BINARY} serve\n"
            "Environment=XOTERO_RECOVERY_USER_ID=1\n"
            "RestartPreventExitStatus=78\n"
        )
    else:
        settings += "Environment=XOTERO_BOOTSTRAP_INSTANCE_ADMIN=true\n"
    DROP_IN.write_text(settings)
    command("systemctl", "daemon-reload")
    return database


def start() -> tuple[float, float]:
    started = monotonic()
    command("systemctl", "start", "--no-block", UNIT)
    while monotonic() - started < 10:
        try:
            with urlopen(HTTP + "/health/ready", timeout=1) as response:
                if response.status == 204:
                    break
        except (URLError, TimeoutError):
            pass
        sleep(0.005)
    else:
        raise RuntimeError("service did not report readiness")
    ready = monotonic()
    with urlopen(AUTH, timeout=2) as response:
        if response.status != 200:
            raise RuntimeError(
                f"first authenticated request returned {response.status}"
            )
        response.read()
    return (ready - started) * 1000, (monotonic() - ready) * 1000


def p95(samples: list[float]) -> float:
    return sorted(samples)[math.ceil(len(samples) * 0.95) - 1]


def within_budget(baseline: float, candidate: float) -> bool:
    return candidate <= baseline * 1.2 or candidate - baseline <= 50


def main() -> None:
    DROP_IN.parent.mkdir(parents=True, exist_ok=True)
    install: dict[bool, dict[str, float]] = {}
    samples: dict[bool, list[tuple[float, float]]] = {False: [], True: []}
    try:
        for candidate in (False, True):
            database = switch(candidate)
            began = monotonic()
            if candidate:
                command(
                    "sudo",
                    "-u",
                    "xotero",
                    "env",
                    "-i",
                    f"XOTERO_DATABASE_URL={database}",
                    BINARY,
                    "init",
                    "--username",
                    "alice",
                    "--display-name",
                    "Alice",
                    "--oidc-issuer",
                    "https://id.example.test",
                    "--oidc-subject",
                    "alice-subject",
                )
            init_ms = (monotonic() - began) * 1000 if candidate else 0
            ready_ms, auth_ms = start()
            install[candidate] = {
                "init_ms": init_ms,
                "serve_ready_ms": ready_ms,
                "first_auth_ms": auth_ms,
            }
        for index in range(35):
            for candidate in (bool(index % 2), not bool(index % 2)):
                switch(candidate)
                elapsed = start()
                if index >= 5:
                    samples[candidate].append(elapsed)
    finally:
        command("systemctl", "stop", UNIT)
        DROP_IN.unlink(missing_ok=True)
        command("systemctl", "daemon-reload")
        command("systemctl", "start", UNIT)
    baseline_ready, baseline_auth = zip(*samples[False], strict=True)
    candidate_ready, candidate_auth = zip(*samples[True], strict=True)
    print(
        "FIRST_ADMIN_TIMING "
        + json.dumps(
            {
                "baseline_install": install[False],
                "candidate_install": install[True],
                "baseline_ready_ms": baseline_ready,
                "baseline_auth_ms": baseline_auth,
                "candidate_ready_ms": candidate_ready,
                "candidate_auth_ms": candidate_auth,
            }
        ),
        flush=True,
    )
    for baseline, candidate in (
        (baseline_ready, candidate_ready),
        (baseline_auth, candidate_auth),
    ):
        if not within_budget(p95(list(baseline)), p95(list(candidate))):
            raise RuntimeError("first administrator change exceeded the latency budget")


if __name__ == "__main__":
    main()
