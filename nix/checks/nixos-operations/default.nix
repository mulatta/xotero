{ inputs, pkgs }:

let
  inherit (inputs) self;
  testPkgs = pkgs.extend self.overlays.default;
  candidateRev = "15d1da5c496edbc48d38b6abb323287503be0792";
  candidateSource = builtins.fetchTarball {
    url = "https://codeload.github.com/mulatta/xotero/tar.gz/${candidateRev}";
    sha256 = "sha256-rM+yhuJBrZ24W5MXHU7dSxf3GSzPxEI6jaYWqv58yIY=";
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

    services.postgresql.settings.log_line_prefix = "%d ";

    systemd.services.xotero.wantedBy = testPkgs.lib.mkForce [ ];
    systemd.services.xotero.serviceConfig.ExecStopPost = toString (
      testPkgs.writeShellScript "report-xotero-exit" ''
        printf '%s\n' "$SERVICE_RESULT" "$EXIT_CODE" "$EXIT_STATUS"
      ''
    );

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
    environment.etc."xotero-test/m03-benchmark.py".source = ./m03-benchmark.py;
    environment.etc."xotero-test/m03-packages.json".text = builtins.toJSON {
      baseline = {
        revision = "6f09e5168cb310418a4a87fd3343bb23def99899";
        executable = testPkgs.lib.getExe testPkgs.xotero;
        migrations = testPkgs.lib.range 1 26;
      };
      candidate = {
        revision = candidateRev;
        executable = testPkgs.lib.getExe candidate;
        migrations = [ 27 ];
      };
      nixpkgs = inputs.nixpkgs.rev;
      rustfs = inputs.rustfs.rev;
    };
    environment.systemPackages = [
      testPkgs.curl
      testPkgs.jq
      testPkgs.postgresql
      testPkgs.python3
      testPkgs.sqlx-cli
      testPkgs.tcpdump
      testPkgs.unzip
      testPkgs.wireshark-cli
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
