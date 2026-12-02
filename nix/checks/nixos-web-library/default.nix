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
        substitute ${./host.html} "$out/index.html" \
          --replace-fail '@apiOrigin@' '${testPkgs.lib.optionalString crossOrigin "https://${apiHost}"}'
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
      "translation.example.test"
      "eutils.ncbi.nlm.nih.gov"
      "doi.org"
      "export.arxiv.org"
    ]
    ++ testPkgs.lib.optionals crossOrigin [
      apiHost
      thirdHost
    ];

    services.xotero = {
      enable = true;
      publicUrl = "https://${apiHost}";
      translationServer.enable = true;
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

    systemd.services.identifier-translation = {
      environment = {
        NODE_CONFIG = builtins.toJSON {
          host = "127.0.0.1";
          port = 1971;
          allowedOrigins = [ "https://${host}" ];
        };
        NODE_EXTRA_CA_CERTS = "%d/lookup-ca.pem";
      };
      serviceConfig = {
        DynamicUser = true;
        IPAddressDeny = "any";
        IPAddressAllow = "localhost";
        LoadCredential = "lookup-ca.pem:/run/web-library-tls/ca.pem";
        ExecStart = "${testPkgs.translation-server}/bin/translation-server";
      };
    };

    services.nginx = {
      enable = true;
      commonHttpConfig = ''
        log_format web_group_request '$request_method $uri $status';
        map $http_authorization $oidc_subject {
          default "";
          "Bearer fixture-reader-auth" reader;
          include /run/web-library-tls/*.map;
        }
        map $oidc_subject $oidc_issuer {
          default "";
          reader https://id.example.test;
          group-owner https://id.example.test;
        }
        map "$http_cookie:$http_authorization:$http_x_xotero_csrf:$http_zotero_api_key" $fixture_credentials {
          ":::" absent;
          default present;
        }
        log_format identifier '$host $request_method $uri $upstream_status $fixture_credentials';
        log_format identifier_metadata '$host $request_method $uri $fixture_credentials';
        log_format pubmed '$request_method $uri $arg_db $arg_retmode $arg_id $status';
      ''
      + testPkgs.lib.optionalString crossOrigin ''
        map $request_method $fixture_preflight {
          default 0;
          OPTIONS 1;
        }
        log_format web_public_request '$host $request_method $uri $fixture_credentials';
        log_format web_preflight '$http_origin $http_access_control_request_method $uri $status';
      '';
      virtualHosts = testPkgs.lib.mkMerge [
        {
          "translation.example.test" = tls // {
            extraConfig = "access_log /var/log/nginx/identifier.log identifier;";
            locations."= /search".proxyPass = "http://127.0.0.1:1971";
            locations."/".return = "404";
          };
          "doi.org" = tls // {
            extraConfig = "access_log /var/log/nginx/identifier-metadata.log identifier_metadata;";
            locations."= /10.1234/local-fixture".extraConfig = ''
              default_type application/vnd.citationstyles.csl+json;
              return 200 '{"type":"article-journal","title":"Local DOI article","DOI":"10.1234/local-fixture"}';
            '';
            locations."/".return = "404";
          };
          "export.arxiv.org" = tls // {
            extraConfig = "access_log /var/log/nginx/identifier-metadata.log identifier_metadata;";
            locations."= /api/query".extraConfig = ''
              default_type application/atom+xml;
              if ($arg_id_list != 2401.00001) { return 404; }
              return 200 '<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>https://arxiv.org/abs/2401.00001</id><title>Local preprint</title><updated>2024-01-02</updated></entry></feed>';
            '';
            locations."/".return = "404";
          };
          "eutils.ncbi.nlm.nih.gov" = tls // {
            extraConfig = "access_log /var/log/nginx/pubmed.log pubmed;";
            locations."= /entrez/eutils/efetch.fcgi".extraConfig = ''
              default_type application/xml;
              if ($arg_id = 12345671) {
                return 200 '<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>12345671</PMID><Article><ArticleTitle>Local identifier lookup article</ArticleTitle></Article></MedlineCitation></PubmedArticle></PubmedArticleSet>';
              }
              if ($arg_id = 12345672) {
                return 200 '<PubmedArticleSet></PubmedArticleSet>';
              }
              return 404;
            '';
            locations."/".return = "404";
          };
          ${apiHost} = {
            locations."= /xotero/web/session" = {
              proxyPass = "http://127.0.0.1:8189";
              extraConfig = ''
                proxy_set_header Authorization "";
                proxy_set_header X-Xotero-OIDC-Issuer $oidc_issuer;
                proxy_set_header X-Xotero-OIDC-Subject $oidc_subject;
              '';
            };
            locations."/xotero/groups/" = {
              proxyPass = "http://127.0.0.1:8189";
              extraConfig = ''
                access_log /var/log/nginx/web-group-management.log web_group_request;
                proxy_set_header Authorization "";
                proxy_set_header X-Xotero-OIDC-Issuer "";
                proxy_set_header X-Xotero-OIDC-Subject "";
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
          ${thirdHost} = tls // {
            extraConfig = credentialReport;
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

    environment.etc."xotero-test/selected_exports.py".source = ./selected_exports.py;
    environment.etc."xotero-test/browser.py".source = ./browser.py;
    environment.etc."xotero-test/group_navigation.py".source = ./group_navigation.py;
    environment.etc."xotero-test/item_tags.py".source = ./item_tags.py;
    environment.etc."xotero-test/origin_links.py".source = ./origin_links.py;
    environment.etc."xotero-test/sorting.py".source = ./sorting.py;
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
