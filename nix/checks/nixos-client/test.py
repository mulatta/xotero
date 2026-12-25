machine.wait_for_unit("postgresql.target")
machine.wait_for_unit("nginx.service")
machine.wait_until_succeeds("aws s3 ls")
machine.succeed("aws s3 mb s3://xotero")
machine.succeed(
    "install -m 0400 -o xotero /dev/stdin /run/admin-password <<< 'correct horse battery'",
    "sudo -u xotero env XOTERO_DATABASE_URL='postgres:///xotero?host=/run/postgresql' "
    "xotero init --username alice --display-name Alice --password-file /run/admin-password",
    "systemctl start xotero.service",
)
machine.wait_until_succeeds(
    'curl -fsS --cacert "$TEST_CA" https://api.example.test/health/ready'
)

with subtest("the bucket answers the question of a browser before an upload"):
    machine.succeed(
        "curl -sS -o /dev/null -D - -X OPTIONS http://127.0.0.1:9000/xotero "
        "-H 'Origin: https://library.example.test' "
        "-H 'Access-Control-Request-Method: POST' | "
        "grep -i '^access-control-allow-origin: https://library.example.test'"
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
