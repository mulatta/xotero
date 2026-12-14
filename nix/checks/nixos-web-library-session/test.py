import json
import shlex

start_all()
machine.wait_for_unit("rustfs.service")
machine.wait_for_unit("xotero.service")
machine.wait_for_open_port(8189)

machine.succeed("aws s3 mb s3://zotero")
machine.succeed(
    "aws s3api put-bucket-cors --bucket zotero "
    "--cors-configuration file:///etc/xotero-test/cors.json"
)
machine.succeed("install -d -m 751 -g nginx /run/web-library-tls")
machine.succeed(
    "openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 1 "
    "-subj '/CN=Web Library test CA' -addext basicConstraints=critical,CA:TRUE "
    "-addext keyUsage=critical,keyCertSign,cRLSign "
    "-keyout /run/web-library-tls/ca-key.pem -out /run/web-library-tls/ca.pem"
)
machine.succeed(
    "openssl req -new -newkey rsa:2048 -sha256 -nodes -subj /CN=library.example.test "
    "-addext subjectAltName=DNS:library.example.test,DNS:api.example.test "
    "-keyout /run/web-library-tls/host-key.pem -out /run/web-library-tls/host.csr"
)
machine.succeed(
    "openssl x509 -req -sha256 -days 1 -copy_extensions copy "
    "-in /run/web-library-tls/host.csr -CA /run/web-library-tls/ca.pem "
    "-CAkey /run/web-library-tls/ca-key.pem -out /run/web-library-tls/host.pem"
)
machine.succeed(
    "chgrp nginx /run/web-library-tls/host-key.pem",
    "chmod 640 /run/web-library-tls/host-key.pem",
)
machine.succeed("systemctl start nginx.service")
machine.wait_for_open_port(443)

invited = machine.succeed(
    "sudo -u xotero XOTERO_DATABASE_URL='postgres:///xotero?host=/run/postgresql' "
    "xotero user invite --username ines --display-name Ines"
)
link = next(
    line.removeprefix("link: ")
    for line in invited.splitlines()
    if line.startswith("link: ")
)

status, output = machine.execute(
    "cd /etc/xotero-test && " + shlex.join(["python", "-m", "session_journeys", link])
)
print(output, flush=True)
machine.succeed("test -d /tmp/session-shots")
machine.copy_from_machine("/tmp/session-shots")
machine.copy_from_machine("/tmp/session-journeys.json")
assert status == 0, output
report = json.loads((machine.out_dir / "session-journeys.json").read_text())
print(json.dumps(report, indent=2))

status, output = machine.execute("cd /etc/xotero-test && python -m account_journeys")
print(output, flush=True)
machine.succeed("test -d /tmp/account-shots")
machine.copy_from_machine("/tmp/account-shots")
machine.copy_from_machine("/tmp/account-journeys.json")
assert status == 0, output
print((machine.out_dir / "account-journeys.json").read_text())

with subtest("The boot page sends its Content-Security-Policy"):
    headers = machine.succeed(
        "curl --fail --silent --show-error --max-time 15 --dump-header - --output /dev/null "
        "--cacert /run/web-library-tls/ca.pem https://library.example.test/library"
    )
    policy = next(
        line.split(":", 1)[1].strip()
        for line in headers.splitlines()
        if line.lower().startswith("content-security-policy:")
    )
    print(f"policy: {policy}")
    directives = dict((part.split(" ", 1) + [""])[:2] for part in policy.split("; "))
    assert directives["script-src"] == "'self' 'wasm-unsafe-eval'", policy
    assert directives["frame-ancestors"] == "'none'", policy
    assert directives["connect-src"].split() == [
        "'self'",
        "https://api.example.test",
        "wss://api.example.test",
        "http://127.0.0.1:9000",
        "https://www.zotero.org",
    ], policy
