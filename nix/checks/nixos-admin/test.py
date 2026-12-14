machine.wait_for_unit("postgresql.service")
machine.wait_for_unit("rustfs.service")

for script in ("instance_admin.py", "web_admin.py"):
    print(machine.succeed(f"python3 -u /etc/xotero-test/{script}"))
