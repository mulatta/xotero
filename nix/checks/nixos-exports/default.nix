{
  inputs,
  pkgs,
  baselinePackage ? null,
}:

let
  inherit (inputs) self;
  testPkgs = pkgs.extend self.overlays.default;
  libraryFixtures = "${../../../contracts/data/personal.json} ${../../../contracts/data/private-group.json}";
  unavailableCheck = "python3 ${./test.py} offline ${libraryFixtures}";
in
testPkgs.testers.runNixOSTest {
  name = "xotero-exports";

  nodes.machine =
    { config, utils, ... }:
    {
      imports = [
        self.nixosModules.xotero
        (import ../aws-client.nix { pkgs = testPkgs; })
      ];

      services.xotero = {
        enable = true;
        translationServer.enable = true;
        publicUrl = "http://localhost:8189/reference";
        bootstrapOidcIssuer = "https://id.example.test";
        bootstrapOidcSubject = "owner-subject";
        loginKdfKeyFile = testPkgs.writeText "xotero-login-kdf-key" "0123456789abcdef0123456789abcdef";
        s3 = {
          endpoint = "http://127.0.0.1:9000";
          region = "us-east-1";
          bucket = "zotero";
          accessKeyFile = testPkgs.writeText "xotero-s3-access" "rustfsadmin";
          secretKeyFile = testPkgs.writeText "xotero-s3-secret" "rustfsadmin";
        };
      };

      services.rustfs = import ../rustfs.nix {
        inherit inputs;
        pkgs = testPkgs;
      };

      networking.hosts."127.0.0.1" = [ "attacker.example" ];

      environment.systemPackages = [
        testPkgs.curl
        testPkgs.python3
        testPkgs.postgresql
      ];
      systemd.services.xotero-baseline = pkgs.lib.mkIf (baselinePackage != null) {
        description = "Baseline xotero release for export latency measurements";
        after = [ "xotero.service" ];
        environment = config.systemd.services.xotero.environment // {
          XOTERO_BIND = "127.0.0.1:8190";
        };
        serviceConfig = {
          ExecStart = utils.escapeSystemdExecArg (pkgs.lib.getExe baselinePackage);
          User = config.services.xotero.user;
          LoadCredential = config.systemd.services.xotero.serviceConfig.LoadCredential;
          UnsetEnvironment = "XOTERO_TRANSLATION_ADDR";
        };
      };
    };

  testScript = ''
    machine.start()
    machine.wait_for_unit("rustfs.service")
    machine.wait_for_unit("xotero-translation.service")
    machine.wait_for_unit("xotero.service")
    machine.wait_for_open_port(1969)
    machine.wait_for_open_port(8189)
    unit = machine.succeed("systemctl cat xotero-translation").splitlines()
    assert "IPAddressAllow=127.0.0.1/32" in unit and "IPAddressDeny=any" in unit
    with subtest("BibTeX and all other pinned translators export authorized items"):
        print(machine.succeed("python3 ${./test.py} ${../../../contracts/data/web-api.json}"))
    with subtest("remote export refusal and local BibTeX record latency"):
        print(machine.succeed("python3 ${./.}/bench.py ${libraryFixtures}", timeout=120))
  ''
  + pkgs.lib.optionalString (baselinePackage != null) ''
    with subtest("release export latency stays within budget"):
        machine.succeed("systemctl start xotero-baseline.service")
        machine.wait_for_open_port(8190)
        print(machine.succeed("uptime && nproc && python3 ${./.}/bench.py"))
        machine.succeed("systemctl stop xotero-baseline.service")
  ''
  + ''
    with subtest("upstream outage returns 503"):
        machine.succeed("systemctl stop xotero-translation.service")
        outage_status, outage_output = machine.execute("${unavailableCheck} 2>&1")
        print(outage_output)
    with subtest("remote export URLs are refused before translation"):
        print(machine.succeed("python3 ${./test.py} remote-url ${libraryFixtures}"))
    with subtest("translation request and response limits"):
        print(machine.succeed("python3 ${./test.py} limits", timeout=90))
    with subtest("disabled export returns 503"):
        machine.succeed(
            "mkdir -p /run/systemd/system/xotero.service.d && "
            "printf '[Service]\\nUnsetEnvironment=XOTERO_TRANSLATION_ADDR\\n' "
            "> /run/systemd/system/xotero.service.d/disable-export.conf && "
            "systemctl daemon-reload && systemctl restart xotero.service"
        )
        machine.wait_for_open_port(8189)
        machine.wait_for_open_port(1969)
        disabled_status, disabled_output = machine.execute("${unavailableCheck} 2>&1")
        print(disabled_output)
    with subtest("unavailable exports match personal and private group fixtures"):
        assert outage_status == disabled_status == 0, (outage_output, disabled_output)
  '';
}
