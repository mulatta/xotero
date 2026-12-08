unavailable_check = f"python3 {exports}/test.py offline {library_fixtures}"

machine.start()
machine.wait_for_unit("rustfs.service")
machine.wait_for_unit("xotero-translation.service")
machine.wait_for_unit("xotero.service")
machine.wait_for_open_port(1969)
machine.wait_for_open_port(8189)
unit = machine.succeed("systemctl cat xotero-translation").splitlines()
assert "IPAddressAllow=127.0.0.1/32" in unit and "IPAddressDeny=any" in unit
with subtest("BibTeX and all other pinned translators export authorized items"):
    print(machine.succeed(f"python3 {exports}/test.py {web_api}"))
with subtest("remote export refusal and local BibTeX record latency"):
    print(
        machine.succeed(f"python3 {exports}/bench.py {library_fixtures}", timeout=120)
    )
if baseline:
    with subtest("release export latency stays within budget"):
        machine.succeed("systemctl start xotero-baseline.service")
        machine.wait_for_open_port(8190)
        print(machine.succeed(f"uptime && nproc && python3 {exports}/bench.py"))
        machine.succeed("systemctl stop xotero-baseline.service")
with subtest("upstream outage returns 503"):
    machine.succeed("systemctl stop xotero-translation.service")
    outage_status, outage_output = machine.execute(f"{unavailable_check} 2>&1")
    print(outage_output)
with subtest("remote export URLs are refused before translation"):
    print(machine.succeed(f"python3 {exports}/test.py remote-url {library_fixtures}"))
with subtest("translation request and response limits"):
    print(machine.succeed(f"python3 {exports}/test.py limits", timeout=90))
with subtest("disabled export returns 503"):
    machine.succeed(
        "mkdir -p /run/systemd/system/xotero.service.d && "
        "printf '[Service]\\nUnsetEnvironment=XOTERO_TRANSLATION_ADDR\\n' "
        "> /run/systemd/system/xotero.service.d/disable-export.conf && "
        "systemctl daemon-reload && systemctl restart xotero.service"
    )
    machine.wait_for_open_port(8189)
    machine.wait_for_open_port(1969)
    disabled_status, disabled_output = machine.execute(f"{unavailable_check} 2>&1")
    print(disabled_output)
with subtest("unavailable exports match personal and private group fixtures"):
    assert outage_status == disabled_status == 0, (outage_output, disabled_output)
