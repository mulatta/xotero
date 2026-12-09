{ inputs, pkgs }:

let
  inherit (inputs) self;
  testPkgs = pkgs.extend self.overlays.default;
  common = import ../common.nix {
    inherit inputs;
    pkgs = testPkgs;
  };
  restoreIndex = testPkgs.runCommand "restored-web-library-index.html" { } ''
    substitute ${../nixos-web-library/host.html} "$out" \
      --replace-fail '@apiOrigin@' "" \
      --replace-fail '@citationAssetOrigin@' "" \
      --replace-fail '@recognizerOrigin@' ""
  '';
in
testPkgs.testers.runNixOSTest {
  name = "xotero-operations";

  nodes.machine = {
    imports = [
      self.nixosModules.xotero
      self.nixosModules.web-library
      common.awsClient
    ];

    services.web-library = {
      enable = true;
      hostName = "localhost";
      package = testPkgs.web-library;
      indexFile = restoreIndex;
    };
    services.nginx.commonHttpConfig = ''
      map $http_authorization $restore_subject {
        default "";
        "Bearer fixture-reader-auth" alice-subject;
        "Bearer fixture-restore-outsider" restore-outsider-subject;
      }
      map $restore_subject $restore_issuer {
        "" "";
        default https://id.example.test;
      }
    '';
    services.nginx.virtualHosts.localhost = {
      listen = [
        {
          addr = "127.0.0.1";
          port = 8190;
        }
      ];
      locations."/xotero/web/".proxyPass = "http://127.0.0.1:8189";
      locations."= /xotero/web/session" = {
        proxyPass = "http://127.0.0.1:8189";
        extraConfig = ''
          proxy_set_header X-Xotero-OIDC-Issuer $restore_issuer;
          proxy_set_header X-Xotero-OIDC-Subject $restore_subject;
        '';
      };
    };
    systemd.services.nginx.wantedBy = testPkgs.lib.mkForce [ ];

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
    virtualisation.memorySize = 3072;

    systemd.services.xotero.wantedBy = testPkgs.lib.mkForce [ ];
    systemd.services.xotero.serviceConfig.ExecStopPost = toString (
      testPkgs.writeShellScript "report-xotero-exit" ''
        printf '%s\n' "$SERVICE_RESULT" "$EXIT_CODE" "$EXIT_STATUS"
      ''
    );

    environment.etc."xotero-test/kdf".text = common.kdfKey;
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
    environment.etc."xotero-test/restored_files.py".source = ./restored_files.py;
    environment.etc."xotero-test/restored_library.py".source = ./restored_library.py;
    environment.systemPackages = [
      testPkgs.chromium
      testPkgs.curl
      testPkgs.jq
      testPkgs.postgresql
      (testPkgs.python3.withPackages (ps: [ ps.playwright ]))
      testPkgs.unzip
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
    environment.systemPackages = [ testPkgs.python3 ];
  };

  nodes.restore = {
    networking.firewall.allowedTCPPorts = [ 9000 ];
    services.rustfs = common.rustfs {
      accessKey = "restore-access";
      secretKey = "restore-secret";
    };
  };

  testScript = builtins.readFile ./test.py;
}
