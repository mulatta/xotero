import hashlib
import json
import math
import os
import re
import select
from collections import Counter
from dataclasses import dataclass
from http.client import HTTPConnection
from pathlib import Path
from signal import SIGINT
from statistics import median
from subprocess import PIPE, Popen, TimeoutExpired, run
from tempfile import TemporaryDirectory
from time import monotonic, sleep
from urllib.parse import parse_qs, urlsplit

UNIT = "xotero.service"
DROP_IN = Path("/run/systemd/system/xotero.service.d/m03-benchmark.conf")
PACKAGES = Path("/etc/xotero-test/m03-packages.json")
WARMUPS = 5
SAMPLES = 30
ITEM = "M03FILE2"
BLOB = f"libraries/42/{ITEM}"
CONTENT = b"M03 attachment fixture\n"


@dataclass(frozen=True)
class Lane:
    name: str
    revision: str
    executable: str
    migrations: list[int]

    @property
    def database(self):
        return f"m03_{self.name}"

    @property
    def bucket(self):
        return f"m03-{self.name}"


def emit(kind, **fields):
    print(f"M03_PERF_{kind} " + json.dumps(fields, sort_keys=True), flush=True)


def command(*args):
    return run(args, check=True, stdout=PIPE, text=True, timeout=30).stdout.strip()


def systemctl(*args):
    command("systemctl", *args)


def database_url(database):
    return f"postgresql://xotero@localhost/{database}?host=/run/postgresql"


def xotero(lane, database, *args):
    return command(
        "sudo",
        "-u",
        "xotero",
        "env",
        "-i",
        f"XOTERO_DATABASE_URL={database_url(database)}",
        lane.executable,
        *args,
    )


def sql(database, statement, user="xotero"):
    return command(
        "sudo",
        "-u",
        user,
        "psql",
        "-XAt",
        "-v",
        "ON_ERROR_STOP=1",
        "-d",
        database,
        "-c",
        statement,
    )


def create_database(database):
    command(
        "sudo",
        "-u",
        "postgres",
        "createdb",
        "-T",
        "template0",
        "-O",
        "xotero",
        database,
    )


def verify_migrations(lane, database):
    applied = sql(
        database, "select version, success from _sqlx_migrations order by version"
    )
    assert applied.splitlines() == [f"{version}|t" for version in lane.migrations], (
        applied
    )


def start_sql_log(database):
    sql("postgres", f"alter database {database} set log_statement = 'all'", "postgres")
    cursor = command("journalctl", "-n0", "--show-cursor", "-q")
    assert cursor.startswith("-- cursor: "), cursor
    return cursor.removeprefix("-- cursor: ")


def report_sql(lane, database, phase, cursor):
    command("journalctl", "--sync")
    journal = command(
        "journalctl", "-u", "postgresql.service", "-o", "cat", "--after-cursor", cursor
    )
    pattern = re.compile(
        rf"^{database} LOG:\s+(?:statement:|execute [^:]+:)", re.MULTILINE
    )
    count = len(pattern.findall(journal))
    emit("SQL", lane=lane.name, phase=phase, statement_records=count)
    assert count > 0, f"no PostgreSQL statement records for {database}"


def migrate_fresh(lane, trace=False):
    database = "m03_fresh"
    create_database(database)
    try:
        cursor = start_sql_log(database) if trace else None
        started = monotonic()
        xotero(lane, database, "migrate")
        elapsed_ms = (monotonic() - started) * 1000
        if cursor is not None:
            report_sql(lane, database, "migration", cursor)
        verify_migrations(lane, database)
        return elapsed_ms
    finally:
        command("sudo", "-u", "postgres", "dropdb", database)


def prepare_restart(lane, attachment):
    create_database(lane.database)
    xotero(
        lane,
        lane.database,
        "init",
        "--username",
        "m03-admin",
        "--display-name",
        "M03 Admin",
        "--oidc-issuer",
        "https://id.example.test",
        "--oidc-subject",
        "m03-admin",
    )
    verify_migrations(lane, lane.database)
    assert sql(lane.database, "select count(*) from instance_admins") == "1"
    md5 = hashlib.md5(CONTENT).hexdigest()
    sql(
        lane.database,
        f"""
        insert into library (id, kind) values (42, 'group');
        insert into object (library_id, kind, key, version, data)
        values (42, 'item', '{ITEM}', 1, '{{"itemType":"attachment"}}');
        insert into file (library_id, item_key, md5, blob_md5, filename, filesize, mtime, version, blob_key)
        values (42, '{ITEM}', '{md5}', '{md5}', 'fixture.txt', {len(CONTENT)}, 0, 1, '{BLOB}');
        """,
    )
    command("aws", "s3", "mb", f"s3://{lane.bucket}")
    command("aws", "s3", "cp", str(attachment), f"s3://{lane.bucket}/{BLOB}")


def configure_service(lane):
    DROP_IN.write_text(
        "[Unit]\n"
        "StartLimitIntervalSec=0\n"
        "[Service]\n"
        "Restart=no\n"
        "ExecStart=\n"
        f"ExecStart={lane.executable} serve\n"
        f"Environment=XOTERO_DATABASE_URL={database_url(lane.database)}\n"
        f"Environment=XOTERO_S3_BUCKET={lane.bucket}\n"
    )
    systemctl("daemon-reload")


def probe(path):
    client = HTTPConnection("127.0.0.1", 8189, timeout=1)
    try:
        client.request("GET", path)
        response = client.getresponse()
        response.read()
        return str(response.status)
    except OSError as error:
        return type(error).__name__
    finally:
        client.close()


def wait_for_probe(path, started):
    outcomes = Counter()
    while monotonic() - started < 10:
        status = probe(path)
        outcomes[status] += 1
        if status == "204":
            return (monotonic() - started) * 1000, dict(outcomes)
        sleep(0.005)
    raise RuntimeError(f"{path} did not return 204: {dict(outcomes)}")


def measure_readiness(lane):
    configure_service(lane)
    started = monotonic()
    try:
        systemctl("start", "--no-block", UNIT)
        return wait_for_probe("/health/ready", started)
    finally:
        systemctl("stop", UNIT)


def capture_restart(lane, capture):
    configure_service(lane)
    tcpdump = Popen(
        [
            "tcpdump",
            "-n",
            "-i",
            "lo",
            "-Z",
            "root",
            "--immediate-mode",
            "-s",
            "0",
            "-w",
            str(capture),
            "tcp port 9000 or tcp port 8189",
        ],
        stderr=PIPE,
    )
    startup_stderr = bytearray()
    startup_failure = "timed out waiting for tcpdump to listen on lo"
    shutdown_timed_out = False
    stderr = b""
    try:
        try:
            assert tcpdump.stderr is not None
            stderr_fd = tcpdump.stderr.fileno()
            deadline = monotonic() + 5
            while (remaining := deadline - monotonic()) > 0:
                readable, _, _ = select.select([stderr_fd], [], [], remaining)
                if not readable:
                    break
                chunk = os.read(stderr_fd, 4096)
                if not chunk:
                    startup_failure = "tcpdump closed stderr before listening on lo"
                    break
                startup_stderr.extend(chunk)
                if re.search(
                    rb"^(?:tcpdump: )?listening on lo, link-type [^\n]+\n",
                    startup_stderr,
                    re.MULTILINE,
                ):
                    startup_failure = (
                        None
                        if tcpdump.poll() is None
                        else "tcpdump exited during startup"
                    )
                    break
            if startup_failure is None:
                systemctl("start", "--no-block", UNIT)
                wait_for_probe("/health/live", monotonic())
                assert probe("/health/ready") == "204", lane.name
        finally:
            tcpdump.send_signal(SIGINT)
            try:
                _, stderr = tcpdump.communicate(timeout=5)
            except TimeoutExpired:
                tcpdump.kill()
                _, stderr = tcpdump.communicate()
                shutdown_timed_out = True
            finally:
                if startup_failure is None:
                    systemctl("stop", UNIT)
    except Exception as error:
        diagnostics = (startup_stderr + stderr).decode(errors="replace")
        error.add_note(
            f"tcpdump status {tcpdump.returncode}, "
            f"shutdown timed out: {shutdown_timed_out}\n{diagnostics}"
        )
        raise
    diagnostics = (startup_stderr + stderr).decode(errors="replace")
    if startup_failure is not None:
        raise RuntimeError(
            f"{startup_failure} (final status {tcpdump.returncode})\n{diagnostics}"
        )
    if shutdown_timed_out:
        raise RuntimeError(f"timed out stopping tcpdump\n{diagnostics}")
    assert tcpdump.returncode == 0, diagnostics
    assert re.search(r"^0 packets dropped by kernel$", diagnostics, re.MULTILINE), (
        diagnostics
    )


def report_traffic(lane, phase, capture):
    requests = command(
        "tshark",
        "-r",
        str(capture),
        "-d",
        "tcp.port==9000,http",
        "-d",
        "tcp.port==8189,http",
        "-Y",
        "http.request",
        "-T",
        "fields",
        "-e",
        "tcp.dstport",
        "-e",
        "http.request.method",
        "-e",
        "http.request.uri",
    )
    traffic = {"startup": [], "after_ready_probe": []}
    window = "startup"
    readiness_probes = 0
    for row in requests.splitlines():
        port, method, uri = row.split("\t")
        path = urlsplit(uri)
        if port == "8189":
            if (method, path.path) == ("GET", "/health/ready"):
                readiness_probes += 1
                window = "after_ready_probe"
            continue
        if port != "9000":
            continue
        resource = path.path.strip("/")
        if (
            method == "GET"
            and resource == lane.bucket
            and parse_qs(path.query).get("list-type") == ["2"]
        ):
            kind = "ListBucket"
        elif "/" in resource:
            kind = "object"
        else:
            kind = "other"
        traffic[window].append({"method": method, "path": path.path, "kind": kind})

    object_checks = [
        (entry["method"], entry["path"])
        for entry in traffic["startup"]
        if entry["kind"] == "object" and entry["method"] in ("GET", "HEAD")
    ]
    readiness_lists = sum(
        entry["kind"] == "ListBucket" for entry in traffic["after_ready_probe"]
    )
    emit(
        "TRAFFIC",
        lane=lane.name,
        phase=phase,
        readiness_probes=readiness_probes,
        readiness_list_bucket_calls=readiness_lists,
        startup_object_checks=len(object_checks),
        **traffic,
    )
    assert readiness_probes == 1 and readiness_lists == 1, traffic
    expected = (
        [("GET", f"/{lane.bucket}/{BLOB}")]
        if phase == "legacy_witness" and lane.name == "baseline"
        else []
    )
    assert object_checks == expected, (object_checks, expected)


def check_traffic(lanes, directory):
    baseline = lanes[0]
    for phase in ("steady_restart", "legacy_witness"):
        if phase == "legacy_witness":
            sql(
                baseline.database,
                "insert into legacy_blob_reconciliation "
                "(library_id, item_key, blob_key, blob_md5, filesize, compressed) "
                "select library_id, item_key, blob_key, blob_md5, filesize, compressed "
                f"from file where library_id = 42 and item_key = '{ITEM}'",
            )
            assert (
                sql(
                    baseline.database, "select count(*) from legacy_blob_reconciliation"
                )
                == "1"
            )
        for lane in lanes:
            capture = directory / f"{phase}-{lane.name}.pcap"
            cursor = start_sql_log(lane.database)
            capture_restart(lane, capture)
            report_sql(lane, lane.database, phase, cursor)
            report_traffic(lane, phase, capture)
        assert (
            sql(baseline.database, "select count(*) from legacy_blob_reconciliation")
            == "0"
        )


def timing_summary(samples):
    return {
        "samples": len(samples),
        "min_ms": min(samples),
        "median_ms": median(samples),
        "p95_ms": sorted(samples)[math.ceil(len(samples) * 0.95) - 1],
        "max_ms": max(samples),
    }


def collect(phase, lanes):
    timings = {lane.name: [] for lane in lanes}
    for index in range(WARMUPS + SAMPLES):
        warmup = index < WARMUPS
        order = lanes if index % 2 == 0 else lanes[::-1]
        for position, lane in enumerate(order, start=1):
            try:
                if phase == "migration":
                    elapsed_ms = migrate_fresh(lane)
                    observations = {"applied_versions": lane.migrations}
                else:
                    elapsed_ms, outcomes = measure_readiness(lane)
                    observations = {"probe_outcomes": outcomes}
            except Exception as error:
                emit(
                    "FAILURE",
                    phase=phase,
                    pair=index + 1,
                    lane=lane.name,
                    error=str(error),
                )
                raise
            emit(
                "SAMPLE",
                phase=phase,
                lane=lane.name,
                pair=index + 1,
                position=position,
                warmup=warmup,
                elapsed_ms=elapsed_ms,
                **observations,
            )
            if not warmup:
                timings[lane.name].append(elapsed_ms)
    return {name: timing_summary(samples) for name, samples in timings.items()}


def main():
    packages = json.loads(PACKAGES.read_text())
    lanes = (
        Lane("baseline", **packages["baseline"]),
        Lane("candidate", **packages["candidate"]),
    )
    emit(
        "ENV",
        packages=packages,
        warmups_per_lane=WARMUPS,
        samples_per_lane=SAMPLES,
        guest_cpus=os.cpu_count(),
        guest_load_start=os.getloadavg(),
        postgresql=command("psql", "--version"),
    )
    migration = collect("migration", lanes)
    DROP_IN.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix="m03-perf-") as temporary:
        directory = Path(temporary)
        attachment = directory / "fixture.txt"
        attachment.write_bytes(CONTENT)
        for lane in lanes:
            prepare_restart(lane, attachment)
        try:
            readiness = collect("readiness", lanes)
            base_p95 = readiness["baseline"]["p95_ms"]
            candidate_p95 = readiness["candidate"]["p95_ms"]
            delta = candidate_p95 - base_p95
            passed = not (candidate_p95 > base_p95 * 1.2 and delta > 50)
            emit(
                "SUMMARY",
                migration=migration,
                readiness=readiness,
                readiness_delta_ms=delta,
                readiness_delta_percent=delta / base_p95 * 100,
                readiness_budget_passed=passed,
                guest_load_end=os.getloadavg(),
            )
            for lane in lanes:
                migrate_fresh(lane, trace=True)
            check_traffic(lanes, directory)
            assert passed, "readiness p95 increased by more than both 20% and 50 ms"
        finally:
            DROP_IN.unlink(missing_ok=True)
            systemctl("daemon-reload")


if __name__ == "__main__":
    main()
