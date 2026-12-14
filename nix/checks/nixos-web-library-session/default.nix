{ inputs, pkgs }:

let
  inherit (inputs) self;
  testPkgs = pkgs.extend self.overlays.default;
  common = import ../common.nix {
    inherit inputs;
    pkgs = testPkgs;
  };
  host = "library.example.test";
  apiHost = "api.example.test";
  storageOrigin = "http://127.0.0.1:9000";
  tls = {
    onlySSL = true;
    sslCertificate = "/run/web-library-tls/host.pem";
    sslCertificateKey = "/run/web-library-tls/host-key.pem";
  };
in
testPkgs.testers.runNixOSTest {
  name = "xotero-web-library-session";

  nodes.machine =
    { config, ... }:
    {
      imports = [
        self.nixosModules.web-library
        self.nixosModules.xotero
        (common.seedServiceIdentity {
          userId = 101;
          username = "reader";
          displayName = "Reader";
          subject = "reader";
        })
        common.awsClient
      ];
      virtualisation.cores = 4;
      virtualisation.memorySize = 3072;
      networking.hosts."127.0.0.1" = [
        host
        apiHost
      ];

      services.web-library = {
        enable = true;
        package = testPkgs.web-library;
        hostName = host;
        apiOrigin = "https://${apiHost}";
        session = "login";
        inherit storageOrigin;
        streaming = true;
        settings.userSlug = "ines";
      };

      services.xotero = {
        enable = true;
        publicUrl = "https://${apiHost}";
        uiOrigins = [ "https://${host}" ];
        trustedProxyIp = "127.0.0.1";
        inherit (common) loginKdfKeyFile;
        streaming.enable = true;
        s3 = {
          region = "us-east-1";
          inherit (common.s3) endpoint accessKeyFile secretKeyFile;
        };
      };

      services.rustfs = common.rustfs { };

      services.nginx = {
        enable = true;
        virtualHosts.${host} = tls;
        virtualHosts.${apiHost} = tls // {
          locations."= /xotero/web/stream" = {
            proxyPass = "http://127.0.0.1:8189";
            proxyWebsockets = true;
          };
          locations."/xotero/web/".return = "404";
          locations."/" = {
            proxyPass = "http://127.0.0.1:8189";
            extraConfig = ''
              proxy_set_header X-Xotero-OIDC-Issuer "";
              proxy_set_header X-Xotero-OIDC-Subject "";
            '';
          };
        };
      };
      systemd.services.nginx.wantedBy = testPkgs.lib.mkForce [ ];
      systemd.services.xotero.after = [ "rustfs.service" ];

      environment.etc."xotero-test/cors.json".text = builtins.toJSON (
        common.bucketCors [ "https://${host}" ]
      );
      environment.etc."xotero-test/session_journeys.py".source = ./session_journeys.py;
      environment.etc."xotero-test/account_journeys.py".source = ./account_journeys.py;
      environment.etc."xotero-test/origin_links.py".source = ../nixos-web-library/origin_links.py;
      environment.etc."xotero-test/credentials.py".source = ../nixos-web-library/credentials.py;
      environment.etc."xotero-test/journey_metrics.py".source = ../nixos-web-library/journey_metrics.py;
      environment.etc."xotero-test/web_assets.py".source = ../nixos-web-library/web_assets.py;
      environment.etc."xotero-test/pdf_reader.py".source = ../nixos-web-library/pdf_reader.py;
      environment.systemPackages = [
        config.services.xotero.package
        testPkgs.chromium
        testPkgs.nss.tools
        testPkgs.openssl
        testPkgs.postgresql
        (testPkgs.python3.withPackages (ps: [ ps.playwright ]))
      ];
    };

  testScript = builtins.readFile ./test.py;
}
