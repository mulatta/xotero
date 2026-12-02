{
  pkgs,
  self,
  crossOrigin ? false,
}:

let
  testPkgs = pkgs.extend self.overlays.default;
  host = "library.example.test";
  apiHost = if crossOrigin then "api.example.test" else host;
  thirdHost = "third.example.test";
  credentialReport = "access_log /var/log/nginx/web-public-requests.log web_public_request;";
  tls = {
    onlySSL = true;
    sslCertificate = "/run/web-library-tls/host.pem";
    sslCertificateKey = "/run/web-library-tls/host-key.pem";
  };
  citationAssetProxy = {
    proxyPass = "http://127.0.0.1:8090";
    extraConfig = ''
      add_header Access-Control-Allow-Origin https://${host};
      proxy_set_header Cookie "";
    '';
  };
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
        mkdir "$out/csl"
        cp ${./style-catalog.json} "$out/csl/catalog.json"
        for style in ${./csl}/*.csl; do
          cp "$style" "$out/csl/$(basename "$style" .csl)"
        done
        substitute ${./host.html} "$out/index.html" \
          --replace-fail '@apiOrigin@' '${testPkgs.lib.optionalString crossOrigin "https://${apiHost}"}' \
          --replace-fail '@citationAssetOrigin@' 'https://${thirdHost}'
      '';
in
testPkgs.testers.runNixOSTest {
  name = "xotero-web-library${testPkgs.lib.optionalString crossOrigin "-cross-origin"}";

  nodes.machine = {
    imports = [
      self.nixosModules.xotero
      (import ../aws-client.nix { pkgs = testPkgs; })
    ];
    virtualisation.memorySize = 3072;
    networking.hosts."127.0.0.1" = [
      host
      thirdHost
    ]
    ++ testPkgs.lib.optionals crossOrigin [
      apiHost
    ];

    services.xotero = {
      enable = true;
      publicUrl = "https://${apiHost}";
      bootstrapUserId = 101;
      bootstrapUsername = "reader";
      bootstrapDisplayName = "Reader";
      bootstrapOidcIssuer = "https://id.example.test";
      bootstrapOidcSubject = "reader";
      loginKdfKeyFile = testPkgs.writeText "web-test-kdf" "0123456789abcdef0123456789abcdef";
      s3 = {
        presignTtl = 4;
        region = "us-east-1";
        endpoint = "http://127.0.0.1:9000";
        accessKeyFile = testPkgs.writeText "web-test-s3-access" "rustfsadmin";
        secretKeyFile = testPkgs.writeText "web-test-s3-secret" "rustfsadmin";
      };
    }
    // testPkgs.lib.optionalAttrs crossOrigin {
      webLibraryOrigin = "https://${host}";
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
      commonHttpConfig = ''
        map $http_authorization $oidc_reader {
          default "";
          "Bearer fixture-reader-auth" reader;
        }
        map $oidc_reader $oidc_issuer {
          default "";
          reader https://id.example.test;
        }
        log_format web_public_request '$host $request_method $uri $fixture_credentials';
        map "$http_cookie:$http_authorization:$http_x_xotero_csrf:$http_zotero_api_key" $fixture_credentials {
          ":::" absent;
          default present;
        }
      ''
      + testPkgs.lib.optionalString crossOrigin ''
        map $request_method $fixture_preflight {
          default 0;
          OPTIONS 1;
        }
        log_format web_preflight '$http_origin $http_access_control_request_method $uri $status';
      '';
      virtualHosts = testPkgs.lib.mkMerge [
        {
          ${apiHost} = {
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
          };
        }
        {
          ${thirdHost} = tls // {
            extraConfig = credentialReport;
            locations."/csl/" = citationAssetProxy;
            locations."= /static/web-library/js/citeproc.js" = citationAssetProxy;
            locations."/static/web-library/locales/" = citationAssetProxy;
          };
          ${host} = tls // {
            locations."/static/" = {
              proxyPass = "http://127.0.0.1:8090";
              extraConfig = "proxy_set_header Cookie \"\";";
            };
            locations."/reader/".extraConfig = "rewrite ^ / last;";
            locations."/groups/".extraConfig = "rewrite ^ / last;";
            locations."/" = {
              proxyPass = "http://127.0.0.1:8090/index.html";
              extraConfig = "proxy_set_header Cookie \"\";";
            };
          };
        }
        (testPkgs.lib.optionalAttrs crossOrigin {
          ${host} = {
            extraConfig = credentialReport;
            locations."/xotero/web/".return = "404";
          };
          ${apiHost} = tls // {
            extraConfig = "access_log /var/log/nginx/web-preflight.log web_preflight if=$fixture_preflight;";
            locations."/".return = "404";
          };
          ${thirdHost} = {
            locations."= /probe".return = "204";
            locations."= /".extraConfig = ''
              default_type text/html;
              return 200 '<!doctype html><title>Third origin</title>';
            '';
          };
        })
      ];
    };
    systemd.services.nginx.wantedBy = testPkgs.lib.mkForce [ ];
    systemd.services.xotero.after = [ "rustfs.service" ];

    environment.etc."xotero-test/browser.py".source = ./browser.py;
    environment.etc."xotero-test/citation_clipboard.py".source = ./citation_clipboard.py;
    environment.etc."xotero-test/style_installer.py".source = ./style_installer.py;
    environment.etc."xotero-test/group_navigation.py".source = ./group_navigation.py;
    environment.etc."xotero-test/item_tags.py".source = ./item_tags.py;
    environment.etc."xotero-test/origin_links.py".source = ./origin_links.py;
    environment.systemPackages = [
      testPkgs.chromium
      testPkgs.nss.tools
      testPkgs.openssl
      testPkgs.postgresql
      (testPkgs.python3.withPackages (ps: [ ps.playwright ]))
    ];
  };

  testScript = builtins.replaceStrings [ "@apiOrigin@" ] [ "https://${apiHost}" ] (
    builtins.readFile ./test.py
  );
}
