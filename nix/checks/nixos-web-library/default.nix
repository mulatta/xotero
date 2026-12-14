{
  inputs,
  pkgs,
  crossOrigin ? false,
  fullCoverage ? !crossOrigin,
}:

let
  inherit (inputs) self;
  testPkgs = pkgs.extend self.overlays.default;
  common = import ../common.nix {
    inherit inputs;
    pkgs = testPkgs;
  };
  host = "library.example.test";
  apiHost = if crossOrigin then "api.example.test" else host;
  recognizerHost = "recognizer.example.test";
  thirdHost = "third.example.test";
  userId = 101;
  appKeyFile = testPkgs.writeText "xotero-app-key" "testtoken";
  credentialReport = "access_log /var/log/nginx/web-public-requests.log web_public_request;";
  tls = {
    onlySSL = true;
    sslCertificate = "/run/web-library-tls/host.pem";
    sslCertificateKey = "/run/web-library-tls/host-key.pem";
  };
  citationAssets = testPkgs.runCommand "web-library-test-citation-assets" { } ''
    mkdir -p "$out/csl"
    ln -s ${testPkgs.web-library}/share/web-library/static "$out/static"
    ln -s ${./style-catalog.json} "$out/csl/catalog.json"
    for style in ${./csl}/*.csl; do
      ln -s "$style" "$out/csl/$(basename "$style" .csl)"
    done
  '';
in
testPkgs.testers.runNixOSTest {
  name = "xotero-web-library${testPkgs.lib.optionalString crossOrigin "-cross-origin"}";

  nodes.machine = {
    imports = [
      self.nixosModules.web-library
      self.nixosModules.xotero
      (common.seedServiceIdentity {
        inherit userId;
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

    services.web-library = {
      enable = true;
      package = testPkgs.web-library;
      hostName = host;
      apiOrigin = if crossOrigin then "https://${apiHost}" else null;
      includeUserGroups = false;
      settings = {
        userSlug = "reader";
        translateUrl = "https://translation.example.test";
        recognizerUrl = "https://${recognizerHost}/fixture";
        stylesSourceUrl = "https://${thirdHost}/csl/catalog.json";
        stylesBaseUrl = "https://${thirdHost}/csl/";
        citeprocURL = "https://${thirdHost}/static/web-library/js/citeproc.js";
        localesURL = "https://${thirdHost}/static/web-library/locales/";
      };
    };

    services.xotero = {
      enable = true;
      publicUrl = "https://${apiHost}";
      trustedProxyIp = "127.0.0.1";
      translationServer.enable = true;
      recoveryUserId = userId;
      keys.app.file = appKeyFile;
      inherit (common) loginKdfKeyFile;
      streaming.enable = true;
      s3 = {
        presignTtl = 4;
        region = "us-east-1";
        inherit (common.s3) endpoint accessKeyFile secretKeyFile;
      };
    }
    // testPkgs.lib.optionalAttrs crossOrigin {
      webLibraryOrigin = "https://${host}";
    };

    services.rustfs = common.rustfs { };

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
          "" reader;
          "Bearer fixture-reader-auth" reader;
          include /run/web-library-tls/*.map;
          "Bearer fixture-owner-auth" group-owner;
          "Bearer fixture-viewer-auth" group-viewer;
          "Bearer fixture-first-stream-auth" first-stream;
        }
        map $oidc_subject $oidc_issuer {
          default "";
          reader https://id.example.test;
          group-owner https://id.example.test;
          group-viewer https://id.example.test;
          first-stream https://id.example.test;
        }
        map "$http_cookie:$http_authorization:$http_x_xotero_csrf:$http_zotero_api_key" $fixture_credentials {
          ":::" absent;
          default present;
        }
        map $request_uri $web_public_path {
          ~^([^?]+) $1;
        }
        log_format web_public_request '$host $request_method $web_public_path $fixture_credentials';
        log_format identifier '$host $request_method $uri $upstream_status $fixture_credentials';
        log_format identifier_metadata '$host $request_method $uri $fixture_credentials';
        log_format isbn '$host $request_method $request_uri $status $fixture_credentials';
        log_format pubmed '$request_method $uri $arg_db $arg_retmode $arg_id $status $fixture_credentials';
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
          ${apiHost}.locations = testPkgs.lib.mkMerge [
            {
              "/xotero/groups/".extraConfig =
                testPkgs.lib.mkBefore "access_log /var/log/nginx/web-group-management.log web_group_request;";
            }
            (common.xoteroLocations {
              upstream = "http://127.0.0.1:8189";
              issuer = "$oidc_issuer";
              subject = "$oidc_subject";
            })
          ];
        }
        {
          ${thirdHost} = tls // {
            root = citationAssets;
            extraConfig = ''
              ${credentialReport}
              add_header Access-Control-Allow-Origin https://${host};
            '';
            locations."/csl/".tryFiles = "$uri =404";
            locations."= /static/web-library/js/citeproc.js".tryFiles = "$uri =404";
            locations."/static/web-library/locales/".tryFiles = "$uri =404";
            locations."/".return = "404";
          };
          ${host} = tls;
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

    environment.etc."xotero-test/cors.json".text = builtins.toJSON (
      common.bucketCors [ "https://${host}" ]
    );
    environment.etc."xotero-test/selected_exports.py".source = ./selected_exports.py;
    environment.etc."xotero-test/attachment_exploration.py".source = ./attachment_exploration.py;
    environment.etc."xotero-test/browser.py".source = ./browser.py;
    environment.etc."xotero-test/credentials.py".source = ./credentials.py;
    environment.etc."xotero-test/identifiers.py".source = ./identifiers.py;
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
    environment.etc."xotero-test/group_imports.py".source = ./group_imports.py;
    environment.etc."xotero-test/guest_sql.py".source = ./guest_sql.py;
    environment.etc."xotero-test/item_links.py".source = ./item_links.py;
    environment.etc."xotero-test/item_tags.py".source = ./item_tags.py;
    environment.etc."xotero-test/item_trash.py".source = ./item_trash.py;
    environment.etc."xotero-test/collection_trash.py".source = ./collection_trash.py;
    environment.etc."xotero-test/origin_links.py".source = ./origin_links.py;
    environment.etc."xotero-test/parent_attachment.py".source = ./parent_attachment.py;
    environment.etc."xotero-test/personal_notes.py".source = ./personal_notes.py;
    environment.etc."xotero-test/pdf_recognition.py".source = ./pdf_recognition.py;
    environment.etc."xotero-test/manual_parent.py".source = ./manual_parent.py;
    environment.etc."xotero-test/note_images.py".source = ./note_images.py;
    environment.etc."xotero-test/library_copy.py".source = ./library_copy.py;
    environment.etc."xotero-test/pdf_reader.py".source = ./pdf_reader.py;
    environment.etc."xotero-test/reader_annotations.py".source = ./reader_annotations.py;
    environment.etc."xotero-test/proxy_deadlines.py".source = ./proxy_deadlines.py;
    environment.etc."xotero-test/replace_file.py".source = ./replace_file.py;
    environment.etc."xotero-test/column_order.py".source = ./column_order.py;
    environment.etc."xotero-test/sorting.py".source = ./sorting.py;
    environment.etc."xotero-test/streaming.py".source = ./streaming.py;
    environment.etc."xotero-test/native_stream.py".source = ./native_stream.py;
    environment.etc."xotero-test/first_stream_update.py".source = ./first_stream_update.py;
    environment.etc."xotero-test/fulltext_refresh.py".source = ./fulltext_refresh.py;
    environment.etc."xotero-test/journey_metrics.py".source = ./journey_metrics.py;
    environment.etc."xotero-test/web_assets.py".source = ./web_assets.py;
    environment.etc."xotero-test/static".source = "${testPkgs.web-library}/share/web-library/static";
    environment.etc."xotero-test/assets.json".text =
      builtins.toJSON (testPkgs.lib.importJSON ../../../contracts/data/web-api.json).assets;
    environment.etc."xotero-test/journey-baseline.json".source = ./journey-baseline.json;
    environment.etc."xotero-test/large_pdf.py".source = ./large_pdf.py;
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

  testScript =
    builtins.replaceStrings
      [ "@apiOrigin@" "@fullCoverage@" ]
      [ "https://${apiHost}" (testPkgs.lib.boolToString fullCoverage) ]
      (builtins.readFile ./test.py);
}
