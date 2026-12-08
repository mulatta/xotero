{ inputs, pkgs }:

let
  inherit (inputs) self;
  testPkgs = pkgs.extend self.overlays.default;
  common = import ../common.nix {
    inherit inputs;
    pkgs = testPkgs;
  };
in
testPkgs.testers.runNixOSTest {
  name = "xotero-key-auth";

  nodes.machine = {
    imports = [
      self.nixosModules.xotero
      common.awsClient
    ];

    services.xotero = {
      enable = true;
      bind = "127.0.0.1:8189";
      publicUrl = "http://localhost:8189";
      recoveryUserId = 101;
      keys.recovery.file = testPkgs.writeText "xotero-recovery-key" "recoverytoken";
      keys.readonly = {
        file = testPkgs.writeText "xotero-readonly-recovery-key" "recoveryreadonly";
        readOnly = true;
      };
      inherit (common) loginKdfKeyFile;
      s3 = {
        inherit (common.s3) endpoint accessKeyFile secretKeyFile;
        region = "us-east-1";
        bucket = "zotero";
      };
    };

    services.rustfs = common.rustfs { };

    systemd.services.xotero.wantedBy = testPkgs.lib.mkForce [ ];

    environment.systemPackages = [
      testPkgs.curl
      testPkgs.jq
      testPkgs.postgresql
      testPkgs.python3
      testPkgs.xotero
    ];
  };

  nodes.keyless = {
    imports = [
      self.nixosModules.xotero
      (common.seedServiceIdentity { subject = "alice-subject"; })
    ];
    services.xotero = {
      enable = true;
      bind = "127.0.0.1:8189";
      publicUrl = "http://localhost:8189";
      inherit (common) loginKdfKeyFile s3;
    };
    environment.systemPackages = [
      testPkgs.curl
      testPkgs.python3
    ];
  };

  testScript = ''
    group_fixtures = "${../../../contracts/data/global.json}"
  ''
  + builtins.readFile ../vm_driver.py
  + "\n\n"
  + builtins.readFile ../bulk_settings.py
  + builtins.readFile ./test.py;
}
