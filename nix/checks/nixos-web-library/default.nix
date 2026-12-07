{
  inputs,
  pkgs,
  crossOrigin ? false,
}:

let
  inherit (inputs) self;
  testPkgs = pkgs.extend self.overlays.default;
  host = "library.example.test";
  apiHost = if crossOrigin then "api.example.test" else host;
  recognizerHost = "recognizer.example.test";
  thirdHost = "third.example.test";
  userId = 101;
  redisPort = 6379;
  streamPath = "/xotero/web/stream";
  streamServer = testPkgs.callPackage ../../packages/stream-server { };
  streamProxy = ''
    if ($http_origin != "https://${host}") { return 403; }
    if ($args != "") { return 400; }
    auth_request /_stream_personal_access;
    proxy_pass_request_headers off;
    proxy_set_header Sec-WebSocket-Key $http_sec_websocket_key;
    proxy_set_header Sec-WebSocket-Version $http_sec_websocket_version;
  '';
  appKeyFile = testPkgs.writeText "xotero-app-key" "testtoken";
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
          --replace-fail '@streamEndpoint@' 'wss://${apiHost}${streamPath}' \
          --replace-fail '@citationAssetOrigin@' 'https://${thirdHost}' \
          --replace-fail '@recognizerOrigin@' 'https://${recognizerHost}'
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
      thirdHost
      recognizerHost
      "doi.org"
      "export.arxiv.org"
      "lx2.loc.gov"
    ]
    ++ testPkgs.lib.optionals crossOrigin [
      apiHost
    ];

    services.xotero = {
      enable = true;
      publicUrl = "https://${apiHost}";
      translationServer.enable = true;
      bootstrapUserId = userId;
      bootstrapUsername = "reader";
      bootstrapDisplayName = "Reader";
      bootstrapOidcIssuer = "https://id.example.test";
      bootstrapOidcSubject = "reader";
      keys.app.file = appKeyFile;
      loginKdfKeyFile = testPkgs.writeText "web-test-kdf" "0123456789abcdef0123456789abcdef";
      personalStreamPublisher = {
        enable = true;
        inherit redisPort;
      };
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
      package = import ../rustfs.nix { inherit inputs pkgs; };
      environmentFile = toString (
        testPkgs.writeText "web-test-rustfs.env" ''
          RUSTFS_ACCESS_KEY=rustfsadmin
          RUSTFS_SECRET_KEY=rustfsadmin
        ''
      );
    };

    services.redis.servers.stream = {
      enable = true;
      port = redisPort;
    };

    systemd.services.xotero-stream-publisher.after = [ "redis-stream.service" ];

    systemd.services.web-library-stream = {
      wantedBy = [ "multi-user.target" ];
      after = [ "redis-stream.service" ];
      requires = [ "redis-stream.service" ];
      environment.NODE_CONFIG = builtins.toJSON {
        httpPort = 8091;
        apiURL = "http://127.0.0.1:8189/";
        sessionAccessURL = "http://127.0.0.1:8189/xotero/web/api/";
        logLevel = "info";
        redis.url = "redis://127.0.0.1:${toString redisPort}";
      };
      serviceConfig = {
        DynamicUser = true;
        ExecStart = testPkgs.lib.getExe streamServer;
        IPAddressDeny = "any";
        IPAddressAllow = "localhost";
      };
    };

    systemd.services.web-library-static = {
      wantedBy = [ "multi-user.target" ];
      serviceConfig = {
        DynamicUser = true;
        ExecStart = "${testPkgs.python3}/bin/python -m http.server --bind 127.0.0.1 --directory ${webAssets} 8090";
      };
    };

    systemd.services.web-library-recognizer = {
      wantedBy = [ "multi-user.target" ];
      serviceConfig = {
        DynamicUser = true;
        ExecStart = "${testPkgs.python3}/bin/python ${./recognizer.py}";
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
          "Bearer fixture-owner-auth" group-owner;
          "Bearer fixture-viewer-auth" group-viewer;
        }
        map $oidc_subject $oidc_issuer {
          default "";
          reader https://id.example.test;
          group-owner https://id.example.test;
          group-viewer https://id.example.test;
        }
        map "$http_cookie:$http_authorization:$http_x_xotero_csrf:$http_zotero_api_key" $fixture_credentials {
          ":::" absent;
          default present;
        }
        log_format web_public_request '$host $request_method $uri $fixture_credentials';
        log_format identifier '$host $request_method $uri $upstream_status $fixture_credentials';
        log_format identifier_metadata '$host $request_method $uri $fixture_credentials';
        log_format isbn '$host $request_method $request_uri $status $fixture_credentials';
        log_format pubmed '$request_method $uri $arg_db $arg_retmode $arg_id $status';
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
          "translation.example.test" = tls // {
            extraConfig = "access_log /var/log/nginx/identifier.log identifier;";
            locations."= /search".proxyPass = "http://127.0.0.1:1971";
            locations."= /import" = {
              proxyPass = "http://127.0.0.1:1971";
              extraConfig = "access_log /var/log/nginx/file-import.log identifier;";
            };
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
          "lx2.loc.gov" = tls // {
            extraConfig = "access_log /var/log/nginx/isbn.log isbn;";
            locations."= /sru/lcdb".extraConfig = ''
              default_type application/xml;
              if ($arg_query !~ "^bath[.]ISBN=(\^|%5[Ee])9780000000019$") { return 404; }
              return 200 '<record xmlns="http://www.loc.gov/MARC21/slim">
                <leader>00000nam a2200000 a 4500</leader>
                <datafield tag="020" ind1=" " ind2=" "><subfield code="a">9780000000019</subfield></datafield>
                <datafield tag="245" ind1="0" ind2="0"><subfield code="a">Local ISBN book</subfield></datafield>
              </record>';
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
            locations."= ${streamPath}" = {
              proxyPass = "http://127.0.0.1:8091/";
              proxyWebsockets = true;
              extraConfig = streamProxy + ''
                proxy_set_header X-Xotero-Stream-Topic /users/${toString userId};
                proxy_set_header Cookie $http_cookie;
                proxy_set_header Origin $http_origin;
              '';
            };
            locations."= ${streamPath}-baseline" = {
              proxyPass = "http://127.0.0.1:8091/";
              proxyWebsockets = true;
              extraConfig = streamProxy;
            };
            locations."= /_stream_personal_access" = {
              proxyPass = "http://127.0.0.1:8189/xotero/web/api/users/${toString userId}/items?limit=1";
              extraConfig = ''
                internal;
                proxy_method GET;
                proxy_pass_request_body off;
                proxy_pass_request_headers off;
                proxy_set_header Content-Length "";
                proxy_set_header Cookie $http_cookie;
                proxy_set_header Origin $http_origin;
              '';
            };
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
            locations."= /reader".extraConfig = "rewrite ^ / last;";
            locations."/reader/".extraConfig = "rewrite ^ / last;";
            locations."/groups/".extraConfig = "rewrite ^ / last;";
            locations."/" = {
              proxyPass = "http://127.0.0.1:8090/index.html";
              extraConfig = "proxy_set_header Cookie \"\";";
            };
          };
        }
        {
          ${recognizerHost} = tls // {
            locations."= /fixture/recognize".proxyPass = "http://127.0.0.1:8092";
            locations."/".return = "404";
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

    environment.etc."xotero-test/selected_exports.py".source = ./selected_exports.py;
    environment.etc."xotero-test/browser.py".source = ./browser.py;
    environment.etc."xotero-test/citation_clipboard.py".source = ./citation_clipboard.py;
    environment.etc."xotero-test/edit_conflict.py".source = ./edit_conflict.py;
    environment.etc."xotero-test/collection_membership.py".source = ./collection_membership.py;
    environment.etc."xotero-test/app-key" = {
      source = appKeyFile;
      mode = "0400";
    };
    environment.etc."xotero-test/file_import.py".source = ./file_import.py;
    environment.etc."xotero-test/style_installer.py".source = ./style_installer.py;
    environment.etc."xotero-test/group_navigation.py".source = ./group_navigation.py;
    environment.etc."xotero-test/item_tags.py".source = ./item_tags.py;
    environment.etc."xotero-test/item_trash.py".source = ./item_trash.py;
    environment.etc."xotero-test/collection_trash.py".source = ./collection_trash.py;
    environment.etc."xotero-test/origin_links.py".source = ./origin_links.py;
    environment.etc."xotero-test/parent_attachment.py".source = ./parent_attachment.py;
    environment.etc."xotero-test/personal_notes.py".source = ./personal_notes.py;
    environment.etc."xotero-test/pdf_recognition.py".source = ./pdf_recognition.py;
    environment.etc."xotero-test/pdf_reader.py".source = ./pdf_reader.py;
    environment.etc."xotero-test/replace_file.py".source = ./replace_file.py;
    environment.etc."xotero-test/sorting.py".source = ./sorting.py;
    environment.etc."xotero-test/streaming.py".source = ./streaming.py;
    environment.systemPackages = [
      testPkgs.chromium
      testPkgs.nss.tools
      testPkgs.openssl
      testPkgs.postgresql
      (testPkgs.python3.withPackages (ps: [
        ps.playwright
        ps.psycopg
      ]))
    ];
  };

  testScript = builtins.replaceStrings [ "@apiOrigin@" ] [ "https://${apiHost}" ] (
    builtins.readFile ./test.py
  );
}
