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
  lookupName = "lookup.example";
  publicNetwork = "203.0.113";
  deniedNetworks = {
    private-10 = "10.0.0";
    private-172 = "172.16.0";
    shared-100 = "100.64.0";
  };
  uniqueLocalNetwork = "fd00:1:";
  outsideHost = "1";
  addresses = host: {
    networking.interfaces.eth1 = {
      ipv4.addresses = map (network: {
        address = "${network}.${host}";
        prefixLength = 24;
      }) ([ publicNetwork ] ++ lib.attrValues deniedNetworks);
      ipv6.addresses = [
        {
          address = "${uniqueLocalNetwork}:${host}";
          prefixLength = 64;
        }
      ];
    };
  };
  probes =
    host:
    { nodes, utils, ... }:
    let
      reach = testPkgs.writeShellScriptBin "xotero-reach" ''
        reach() {
          if ${lib.getExe testPkgs.netcat} -z -w 3 "''${@:2}" 2>/dev/null; then
            echo "$1=open"
          else
            echo "$1=closed"
          fi
        }
        reach outside ${publicNetwork}.${outsideHost} ${toString outsidePort}
        reach outside-v6 ${nodes.outside.networking.primaryIPv6Address} ${toString outsidePort}
        ${lib.concatStrings (
          lib.mapAttrsToList (name: network: ''
            reach ${name} ${network}.${outsideHost} ${toString outsidePort}
          '') deniedNetworks
        )}
        reach private-192 ${nodes.outside.networking.primaryIPAddress} ${toString outsidePort}
        reach unique-local ${uniqueLocalNetwork}:${outsideHost} ${toString outsidePort}
        ${lib.getExe testPkgs.nodejs_22} -e '
          require("dns").lookup(process.argv[1], (error, address) =>
            console.log("name=" + (error ? "unresolved" : address)));
        ' ${lookupName}
        if test -e /run/postgresql; then
          reach database-tcp 127.0.0.1 5432
          reach database-socket -U /run/postgresql/.s.PGSQL.5432
          reach bucket 127.0.0.1 9000
        fi
      '';
      lookup = nodes.machine.systemd.services.xotero-translation-lookup.serviceConfig;
      reachOnce = {
        Type = "oneshot";
        Restart = "no";
        ExecStart = utils.escapeSystemdExecArg (lib.getExe reach);
      };
    in
    {
      imports = [ (addresses host) ];
      networking.nameservers = [ nodes.outside.networking.primaryIPAddress ];
      systemd.services.reach-as-lookup.serviceConfig = lookup // reachOnce;
      systemd.services.reach-as-files.serviceConfig =
        nodes.machine.systemd.services.xotero-translation-files.serviceConfig // reachOnce;
      systemd.services.reach-as-lookup-without-nscd.serviceConfig =
        lookup
        // reachOnce
        // {
          InaccessiblePaths = lookup.InaccessiblePaths ++ [ "/run/nscd" ];
        };
      environment.systemPackages = [ reach ];
    };
in
testPkgs.testers.runNixOSTest {
  name = "xotero-translation";

  nodes.outside =
    { utils, ... }:
    {
      imports = [ (addresses outsideHost) ];
      networking.firewall = {
        allowedTCPPorts = [
          53
          outsidePort
        ];
        allowedUDPPorts = [ 53 ];
      };
      services.dnsmasq = {
        enable = true;
        resolveLocalQueries = false;
        settings = {
          no-resolv = true;
          address = "/${lookupName}/${publicNetwork}.${outsideHost}";
        };
      };
      systemd.services.outside = {
        wantedBy = [ "multi-user.target" ];
        serviceConfig = {
          DynamicUser = true;
          ExecStart = utils.escapeSystemdExecArgs [
            (lib.getExe testPkgs.python3)
            "-m"
            "http.server"
            "--bind"
            "::"
            (toString outsidePort)
          ];
        };
      };
    };

  nodes.machine = {
    imports = [
      self.nixosModules.xotero
      (probes "2")
    ];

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

    environment.systemPackages = [
      testPkgs.curl
      testPkgs.xotero
    ];
  };

  nodes.stub = {
    imports = [ (probes "3") ];
    services.resolved.enable = true;
  };

  testScript = builtins.readFile ./test.py;
}
