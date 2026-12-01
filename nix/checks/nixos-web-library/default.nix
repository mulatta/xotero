{ pkgs, self }:

let
  testPkgs = pkgs.extend self.overlays.default;
  host = "library.example.test";
  version = "1.8.3";
  release = testPkgs.fetchurl {
    url = "https://github.com/zotero/web-library/releases/download/v${version}/web-library-v${version}.zip";
    hash = "sha256-TVt9+bq6tF1NpRnBlDs8mViFEfljJo7JsInswmuhUFA=";
  };
  webAssets =
    testPkgs.runCommand "web-library-v${version}-test-host"
      {
        nativeBuildInputs = [ testPkgs.unzip ];
      }
      ''
        unzip -q ${release}
        mkdir "$out"
        mv web-library-v${version}/static "$out/"
        install -m 644 ${./host.html} "$out/index.html"
      '';
in
testPkgs.testers.runNixOSTest {
  name = "xotero-web-library";

  nodes.machine = {
    imports = [
      self.nixosModules.xotero
      (import ../aws-client.nix { pkgs = testPkgs; })
    ];
    virtualisation.memorySize = 3072;
    networking.hosts."127.0.0.1" = [ host ];

    services.xotero = {
      enable = true;
      publicUrl = "https://${host}";
      bootstrapUserId = 101;
      bootstrapUsername = "reader";
      bootstrapDisplayName = "Reader";
      bootstrapOidcIssuer = "https://id.example.test";
      bootstrapOidcSubject = "reader";
      loginKdfKeyFile = testPkgs.writeText "web-test-kdf" "0123456789abcdef0123456789abcdef";
      s3 = {
        endpoint = "http://127.0.0.1:9000";
        region = "us-east-1";
        presignTtl = 4;
        accessKeyFile = testPkgs.writeText "web-test-s3-access" "rustfsadmin";
        secretKeyFile = testPkgs.writeText "web-test-s3-secret" "rustfsadmin";
      };
    };

    services.rustfs = {
      enable = true;
      package = import ../rustfs.nix { pkgs = testPkgs; };
      environmentFile = toString (
        testPkgs.writeText "web-test-rustfs.env" ''
          RUSTFS_ACCESS_KEY=rustfsadmin
          RUSTFS_SECRET_KEY=rustfsadmin
        ''
      );
    };

    systemd.services.web-library-static = {
      wantedBy = [ "multi-user.target" ];
      serviceConfig = {
        DynamicUser = true;
        ExecStart = "${testPkgs.python3}/bin/python -m http.server --bind 127.0.0.1 --directory ${webAssets} 8090";
      };
    };

    services.nginx = {
      enable = true;
      appendHttpConfig = ''
        map $http_authorization $oidc_reader {
          default "";
          "Bearer fixture-reader-auth" reader;
        }
        map $oidc_reader $oidc_issuer {
          default "";
          reader https://id.example.test;
        }
      '';
      virtualHosts.${host} = {
        onlySSL = true;
        sslCertificate = "/run/web-library-tls/host.pem";
        sslCertificateKey = "/run/web-library-tls/host-key.pem";
        locations."= /xotero/web/session" = {
          proxyPass = "http://127.0.0.1:8189";
          extraConfig = ''
            proxy_set_header Authorization "";
            proxy_set_header X-Xotero-OIDC-Issuer $oidc_issuer;
            proxy_set_header X-Xotero-OIDC-Subject $oidc_reader;
          '';
        };
        locations."/xotero/web/" = {
          proxyPass = "http://127.0.0.1:8189";
          extraConfig = ''
            proxy_set_header X-Xotero-OIDC-Issuer "";
            proxy_set_header X-Xotero-OIDC-Subject "";
          '';
        };
        locations."/static/" = {
          proxyPass = "http://127.0.0.1:8090";
          extraConfig = "proxy_set_header Cookie \"\";";
        };
        locations."~ \"^/reader/items/[2-9A-NP-Z]{8}/library$\"".extraConfig = "rewrite ^ / last;";
        locations."/" = {
          proxyPass = "http://127.0.0.1:8090/index.html";
          extraConfig = "proxy_set_header Cookie \"\";";
        };
      };
    };
    systemd.services.nginx.wantedBy = testPkgs.lib.mkForce [ ];
    systemd.services.xotero.after = [ "rustfs.service" ];

    environment.etc."xotero-test/browser.py".source = ./browser.py;
    environment.systemPackages = [
      testPkgs.chromium
      testPkgs.nss.tools
      testPkgs.openssl
      testPkgs.postgresql
      (testPkgs.python3.withPackages (ps: [ ps.playwright ]))
    ];
  };

  testScript = builtins.readFile ./test.py;
}
