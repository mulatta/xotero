machine.wait_for_unit("postgresql.service")
machine.wait_for_unit("rustfs.service")

print(machine.succeed("python3 -u /etc/xotero-test/instance_admin.py"))
print(machine.succeed("python3 -u /etc/xotero-test/web_admin.py"))
