{ inputs, pkgs }:

# runNixOSTest makes the inherited package set read-only on the node.
let
  inherit (inputs) self;
  testPkgs = pkgs.extend self.overlays.default;
  common = import ../common.nix {
    inherit inputs;
    pkgs = testPkgs;
  };
in
testPkgs.testers.runNixOSTest {
  name = "xotero-sync";

  nodes.machine = {
    imports = [
      self.nixosModules.xotero
      (common.seedServiceIdentity { })
      common.awsClient
    ];

    services.xotero = {
      enable = true;
      bind = "127.0.0.1:8189";
      publicUrl = "http://localhost:8189";
      recoveryUserId = 1;
      keys = {
        app.file = testPkgs.writeText "xotero-app-key" "testtoken";
        cli = {
          file = testPkgs.writeText "xotero-cli-key" "readonlytoken";
          readOnly = true;
        };
      };
      inherit (common) loginKdfKeyFile;
      s3 = {
        inherit (common.s3) endpoint accessKeyFile secretKeyFile;
        region = "us-east-1";
        bucket = "zotero";
      };
    };

    services.rustfs = common.rustfs { };
    systemd.services.xotero.after = [ "rustfs.service" ];
    services.postgresql.settings = {
      log_lock_waits = true;
      deadlock_timeout = "10ms";
    };
    environment.etc."xotero-test/blob_retirement.py".source = ./blob_retirement.py;
    environment.etc."xotero-test/lock_observation.py".source = ./lock_observation.py;
    environment.etc."xotero-test/upload_stream.py".source = ./upload_stream.py;
    environment.etc."xotero-test/zotero-schema.json".source = "${testPkgs.zotero-schema}/schema.json";

    environment.systemPackages = [
      testPkgs.curl
      testPkgs.jq
      testPkgs.gzip
      testPkgs.postgresql
      (testPkgs.python3.withPackages (ps: [ ps.psycopg ]))
      testPkgs.unzip
      testPkgs.zip
    ];
  };

  testScript = ''
    contract_data = "${../../../contracts/data}"
    pinned_schema = "${testPkgs.zotero-schema}/schema.json"
    bulk_outcomes = "${./bulk-outcomes.json}"
  ''
  + builtins.readFile ../vm_driver.py
  + "\n\n"
  + builtins.readFile ../bulk_settings.py
  + builtins.readFile ./test.py;
}
