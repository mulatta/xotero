machine.wait_for_unit("postgresql.target")
machine.wait_for_unit("nginx.service")
machine.wait_until_succeeds("aws s3 ls")
machine.succeed("aws s3 mb s3://xotero")
machine.succeed(
    "install -D -m 0400 -o xotero /dev/stdin /run/secrets/xotero/admin-password "
    "<<< 'correct horse battery'",
    README["init"],
    README["start"],
)
machine.wait_until_succeeds(
    'curl -fsS --cacert "$TEST_CA" https://api.example.test/health/ready'
)

with subtest("the bucket answers the question of a browser before an upload"):
    asked = README["cors"].replace("https://s3.example.test", "http://127.0.0.1:9000")
    assert asked != README["cors"], asked
    machine.succeed(
        f"{asked} | grep -i '^access-control-allow-origin: https://library.example.test'"
    )

with subtest("nginx serves the files with their headers, and the API apart"):
    print(machine.succeed("python3 -u /etc/xotero-test/served.py"))

for browser in ("chromium", "firefox"):
    with subtest(f"{browser} signs in, starts offline and takes an update"):
        print(
            machine.succeed(
                f"python3 -u /etc/xotero-test/journey.py {browser}", timeout=900
            )
        )
