{
  inputs,
  pkgs,
  baselinePackage ? null,
}:

let
  inherit (inputs) self;
  testPkgs = pkgs.extend self.overlays.default;
  common = import ../common.nix {
    inherit inputs;
    pkgs = testPkgs;
  };
in
testPkgs.testers.runNixOSTest {
  name = "xotero-exports";

  nodes.machine =
    { config, utils, ... }:
    {
      imports = [
        self.nixosModules.xotero
        (common.seedServiceIdentity { })
        common.awsClient
      ];

      services.xotero = {
        enable = true;
        translationServer.enable = true;
        publicUrl = "http://localhost:8189/reference";
        trustedProxyIp = "127.0.0.1";
        inherit (common) loginKdfKeyFile;
        s3 = {
          inherit (common.s3) endpoint accessKeyFile secretKeyFile;
          region = "us-east-1";
          bucket = "zotero";
        };
      };

      services.rustfs = common.rustfs { };

      networking.hosts."127.0.0.1" = [ "attacker.example" ];

      environment.systemPackages = [
        testPkgs.curl
        testPkgs.python3
        testPkgs.postgresql
        config.services.xotero.package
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
    exports = "${./.}"
    web_api = "${../../../contracts/data/web-api.json}"
    library_fixtures = "${../../../contracts/data/personal.json} ${../../../contracts/data/private-group.json}"
    baseline = ${if baselinePackage != null then "True" else "False"}
  ''
  + builtins.readFile ./driver.py;
}
