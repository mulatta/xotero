machine.wait_for_unit("postgresql.service")
machine.wait_for_unit("rustfs.service")

for script in ("instance_admin.py", "web_admin.py"):
    print(
        machine.succeed(
            f"XOTERO_TRUSTED_PROXY_IP=127.0.0.1 python3 -u /etc/xotero-test/{script}"
        )
    )
