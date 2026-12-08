{ inputs, pkgs }:

let
  inherit (inputs) self;
  testPkgs = pkgs.extend self.overlays.default;
  migrationsThrough = import ../migrations-through.nix { pkgs = testPkgs; };
in
testPkgs.testers.runNixOSTest {
  name = "xotero-key-auth";

  nodes.machine = {
    imports = [
      self.nixosModules.xotero
      (import ../aws-client.nix { pkgs = testPkgs; })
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

    systemd.services.xotero.wantedBy = testPkgs.lib.mkForce [ ];

    environment.etc."xotero-test/migrations".source = migrationsThrough "0007";
    environment.etc."xotero-test/v13-migrations".source = migrationsThrough "0013";
    environment.etc."xotero-test/current-migrations".source = ../../../xotero/migrations;
    environment.etc."xotero-test/v13_upgrade.py".source = ./v13_upgrade.py;
    environment.systemPackages = [
      testPkgs.curl
      testPkgs.jq
      testPkgs.postgresql
      testPkgs.python3
      testPkgs.sqlx-cli
      testPkgs.xotero
    ];
  };

  nodes.keyless = {
    imports = [
      self.nixosModules.xotero
      (import ../seed-service-identity.nix { subject = "alice-subject"; })
    ];
    services.xotero = {
      enable = true;
      bind = "127.0.0.1:8189";
      publicUrl = "http://localhost:8189";
      loginKdfKeyFile = testPkgs.writeText "xotero-keyless-kdf" "0123456789abcdef0123456789abcdef";
      s3 = {
        endpoint = "http://127.0.0.1:9000";
        accessKeyFile = testPkgs.writeText "xotero-keyless-s3-access" "rustfsadmin";
        secretKeyFile = testPkgs.writeText "xotero-keyless-s3-secret" "rustfsadmin";
      };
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
