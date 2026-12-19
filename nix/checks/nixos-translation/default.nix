{ inputs, pkgs }:

let
  inherit (inputs) self;
  inherit (testPkgs) lib;
  testPkgs = pkgs.extend self.overlays.default;
  common = import ../common.nix {
    inherit inputs;
    pkgs = testPkgs;
  };
  outsidePort = 8080;
in
testPkgs.testers.runNixOSTest {
  name = "xotero-translation";

  nodes.outside =
    { utils, ... }:
    {
      networking.firewall.allowedTCPPorts = [ outsidePort ];
      systemd.services.outside = {
        wantedBy = [ "multi-user.target" ];
        serviceConfig = {
          DynamicUser = true;
          ExecStart = utils.escapeSystemdExecArgs [
            (lib.getExe testPkgs.python3)
            "-m"
            "http.server"
            (toString outsidePort)
          ];
        };
      };
    };

  nodes.machine =
    {
      config,
      nodes,
      utils,
      ...
    }:
    let
      reach = testPkgs.writeShellScriptBin "xotero-reach" ''
        reach() {
          if ${lib.getExe testPkgs.netcat} -z -w 3 "''${@:2}" 2>/dev/null; then
            echo "$1=open"
          else
            echo "$1=closed"
          fi
        }
        reach outside ${nodes.outside.networking.primaryIPAddress} ${toString outsidePort}
        reach database-tcp 127.0.0.1 5432
        reach database-socket -U /run/postgresql/.s.PGSQL.5432
        reach bucket 127.0.0.1 9000
      '';
      reachOnce = {
        Type = "oneshot";
        Restart = "no";
        ExecStart = utils.escapeSystemdExecArg (lib.getExe reach);
      };
    in
    {
      imports = [ self.nixosModules.xotero ];

      services.xotero = {
        enable = true;
        bind = "127.0.0.1:8189";
        publicUrl = "http://localhost:8189";
        translationServer.enable = true;
        s3 = {
          inherit (common.s3) endpoint accessKeyFile secretKeyFile;
          region = "us-east-1";
          bucket = "zotero";
        };
      };

      services.rustfs = common.rustfs { };

      systemd.services.xotero.wantedBy = lib.mkForce [ ];
      systemd.services.reach-as-lookup.serviceConfig =
        config.systemd.services.xotero-translation-lookup.serviceConfig // reachOnce;
      systemd.services.reach-as-files.serviceConfig =
        config.systemd.services.xotero-translation-files.serviceConfig // reachOnce;

      environment.systemPackages = [
        reach
        testPkgs.curl
        testPkgs.xotero
      ];
    };

  testScript = builtins.readFile ./test.py;
}
