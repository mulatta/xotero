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
  name = "xotero-admin";
  nodes.machine = {
    imports = [ self.nixosModules.xotero ];
    services.xotero = {
      enable = true;
      publicUrl = "http://localhost:8189";
      inherit (common) loginKdfKeyFile s3;
    };
    systemd.services.xotero.wantedBy = testPkgs.lib.mkForce [ ];
    services.postgresql.authentication = testPkgs.lib.mkAfter ''
      host all all 127.0.0.1/32 trust
    '';
    services.rustfs = common.rustfs { };
    environment.etc."xotero-test/instance_admin.py".source = ./instance_admin.py;
    environment.etc."xotero-test/web_admin.py".source = ./web_admin.py;
    environment.etc."xotero-test/kdf".text = common.kdfKey;
    environment.etc."xotero-test/recovery-key".text = "fixture-recovery";
    environment.etc."xotero-test/admin-recovery-key".text = "fixture-admin-recovery";
    environment.systemPackages = [
      testPkgs.xotero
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
