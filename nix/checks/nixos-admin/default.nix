{ inputs, pkgs }:

let
  inherit (inputs) self;
  testPkgs = pkgs.extend self.overlays.default;
  migrationsThrough = import ../migrations-through.nix { pkgs = testPkgs; };
in
testPkgs.testers.runNixOSTest {
  name = "xotero-admin";
  nodes.machine = {
    imports = [ self.nixosModules.xotero ];
    services.xotero = {
      enable = true;
      publicUrl = "http://localhost:8189";
      bootstrapOidcIssuer = "https://id.example.test";
      bootstrapOidcSubject = "owner";
      loginKdfKeyFile = testPkgs.writeText "admin-kdf" "0123456789abcdef0123456789abcdef";
      s3 = {
        endpoint = "http://127.0.0.1:9000";
        accessKeyFile = testPkgs.writeText "admin-s3-access" "rustfsadmin";
        secretKeyFile = testPkgs.writeText "admin-s3-secret" "rustfsadmin";
      };
    };
    systemd.services.xotero.wantedBy = testPkgs.lib.mkForce [ ];
    services.postgresql.authentication = testPkgs.lib.mkAfter ''
      host all all 127.0.0.1/32 trust
    '';
    services.rustfs = {
      enable = true;
      package = import ../rustfs.nix { inherit inputs pkgs; };
      environmentFile = toString (
        testPkgs.writeText "admin-rustfs.env" ''
          RUSTFS_ACCESS_KEY=rustfsadmin
          RUSTFS_SECRET_KEY=rustfsadmin
        ''
      );
    };
    environment.etc."xotero-test/v15-migrations".source = migrationsThrough "0015";
    environment.etc."xotero-test/v16-migrations".source = migrationsThrough "0016";
    environment.etc."xotero-test/v18-migrations".source = migrationsThrough "0018";
    environment.etc."xotero-test/v19-migrations".source = migrationsThrough "0019";
    environment.etc."xotero-test/v20-migrations".source = migrationsThrough "0020";
    environment.etc."xotero-test/current-migrations".source = ../../../xotero/migrations;
    environment.etc."xotero-test/instance_admin.py".source = ./instance_admin.py;
    environment.etc."xotero-test/web_admin.py".source = ./web_admin.py;
    environment.etc."xotero-test/kdf".text = "0123456789abcdef0123456789abcdef";
    environment.etc."xotero-test/recovery-key".text = "fixture-recovery";
    environment.etc."xotero-test/admin-recovery-key".text = "fixture-admin-recovery";
    environment.systemPackages = [
      testPkgs.xotero
      testPkgs.sqlx-cli
      testPkgs.postgresql
      testPkgs.chromium
      testPkgs.openssl
      (testPkgs.python3.withPackages (ps: [
        ps.psycopg
        ps.playwright
      ]))
    ];
  };
  testScript = builtins.readFile ./test.py;
}
