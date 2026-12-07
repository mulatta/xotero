{ inputs, pkgs }:

# runNixOSTest makes the inherited package set read-only on the node.
let
  inherit (inputs) self;
  testPkgs = pkgs.extend self.overlays.default;
in
testPkgs.testers.runNixOSTest {
  name = "xotero-sync";

  nodes.machine = {
    imports = [
      self.nixosModules.xotero
      (import ../aws-client.nix { pkgs = testPkgs; })
    ];

    services.xotero = {
      enable = true;
      bind = "127.0.0.1:8189";
      publicUrl = "http://localhost:8189";
      keys = {
        app.file = testPkgs.writeText "xotero-app-key" "testtoken";
        cli = {
          file = testPkgs.writeText "xotero-cli-key" "readonlytoken";
          readOnly = true;
        };
      };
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

    services.rustfs = {
      enable = true;
      package = import ../rustfs.nix { inherit inputs pkgs; };
      environmentFile = toString (
        testPkgs.writeText "rustfs-secrets.env" ''
          RUSTFS_ACCESS_KEY=rustfsadmin
          RUSTFS_SECRET_KEY=rustfsadmin
        ''
      );
    };
    systemd.services.xotero.after = [ "rustfs.service" ];
    services.postgresql.settings = {
      log_lock_waits = true;
      deadlock_timeout = "10ms";
    };
    environment.etc."xotero-checkpoint9-migrations".source = ../../../xotero/migrations;
    environment.etc."xotero-test/blob_retirement.py".source = ./blob_retirement.py;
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
    contract_data = "${../../../checks/contracts/data}"
    pinned_schema = "${testPkgs.zotero-schema}/schema.json"
    bulk_outcomes = "${./bulk-outcomes.json}"
  ''
  + builtins.readFile ../vm_driver.py
  + "\n\n"
  + builtins.readFile ../bulk_settings.py
  + builtins.readFile ./test.py;
}
