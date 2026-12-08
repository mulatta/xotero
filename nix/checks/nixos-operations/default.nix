{ inputs, pkgs }:

let
  inherit (inputs) self;
  testPkgs = pkgs.extend self.overlays.default;
  candidateSource = builtins.fetchTarball {
    url = "https://github.com/mulatta/xotero/archive/990e20f1526b209ca6c7198ec9ebcc74366822bc.tar.gz";
    sha256 = "03i90crr8h2az9g1lnim5xcbky5gcjagsyyay18y75s6qrkvc17w";
  };
  candidate = testPkgs.callPackage (candidateSource + "/nix/packages/xotero") { };
  migrationsThrough = import ../migrations-through.nix { pkgs = testPkgs; };
in
testPkgs.testers.runNixOSTest {
  name = "xotero-operations";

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
      bootstrapOidcIssuer = "https://id.example.test";
      bootstrapOidcSubject = "alice-subject";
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
    systemd.services.xotero.serviceConfig.ExecStopPost = toString (
      testPkgs.writeShellScript "report-xotero-exit" ''
        printf '%s\n' "$SERVICE_RESULT" "$EXIT_CODE" "$EXIT_STATUS"
      ''
    );
    systemd.services.xotero.environment = {
      XOTERO_USER_ID = testPkgs.lib.mkForce "101";
      XOTERO_USERNAME = testPkgs.lib.mkForce "alice";
      XOTERO_DISPLAY_NAME = testPkgs.lib.mkForce "Alice";
    };

    environment.etc."xotero-test/restore-aws-config".text = ''
      [default]
      endpoint_url = http://restore:9000
      region = us-east-1
      aws_access_key_id = restore-access
      aws_secret_access_key = restore-secret
      request_checksum_calculation = when_required
      response_checksum_validation = when_required
      s3 =
        addressing_style = path
    '';
    environment.etc."xotero-test/restore-s3-access".text = "restore-access";
    environment.etc."xotero-test/restore-s3-secret".text = "restore-secret";
    environment.etc."xotero-test/v13-migrations".source = migrationsThrough "0013";
    environment.etc."xotero-test/current-migrations".source = ../../../xotero/migrations;
    environment.etc."xotero-test/first-admin-timing.py".source = ./first-admin-timing.py;
    environment.etc."xotero-test/first-admin-candidate".source = testPkgs.lib.getExe candidate;
    environment.systemPackages = [
      testPkgs.python3
      testPkgs.curl
      testPkgs.jq
      testPkgs.postgresql
      testPkgs.sqlx-cli
      testPkgs.unzip
      testPkgs.xotero
    ];
  };

  nodes.restore = {
    networking.firewall.allowedTCPPorts = [ 9000 ];
    services.rustfs = import ../rustfs.nix {
      inherit inputs;
      pkgs = testPkgs;
      environmentFileName = "restore-rustfs-secrets.env";
      accessKey = "restore-access";
      secretKey = "restore-secret";
    };
  };

  testScript = builtins.readFile ./test.py;
}
