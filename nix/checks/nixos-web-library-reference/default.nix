{ inputs, pkgs }:

let
  inherit (inputs) self;
  testPkgs = pkgs.extend self.overlays.default;
  inherit (testPkgs) lib;
  common = import ../common.nix {
    inherit inputs;
    pkgs = testPkgs;
  };
  ui = "library.example.test";
  api = "api.example.test";
  idp = "id.example.test";
  issuer = "https://${idp}";
  # Dex encodes the subject as base64url(IDTokenSubject{user_id, conn_id}) of its mock user.
  subject = "Cg0wLTM4NS0yODA4OS0wEgRtb2Nr";
  clientSecret = "reference-proxy-client-secret";
  proxyAddress = "127.0.0.1:4180";

  pki =
    testPkgs.runCommand "web-library-reference-pki" { nativeBuildInputs = [ testPkgs.openssl ]; }
      ''
        mkdir "$out"
        openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 3650 \
          -subj '/CN=Web Library reference CA' \
          -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign,cRLSign \
          -keyout ca-key.pem -out "$out/ca.pem"
        openssl req -new -newkey rsa:2048 -sha256 -nodes -subj /CN=${ui} \
          -addext subjectAltName=DNS:${ui},DNS:${api},DNS:${idp} \
          -keyout "$out/host-key.pem" -out host.csr
        openssl x509 -req -sha256 -days 3650 -copy_extensions copy \
          -in host.csr -CA "$out/ca.pem" -CAkey ca-key.pem -out "$out/host.pem"
      '';
  tls = {
    onlySSL = true;
    sslCertificate = "${pki}/host.pem";
    sslCertificateKey = "${pki}/host-key.pem";
  };
  proxyHeaders = ''
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Forwarded-Host $host;
  '';
in
testPkgs.testers.runNixOSTest {
  name = "xotero-web-library-reference";

  nodes.api =
    { config, nodes, ... }:
    {
      imports = [
        self.nixosModules.xotero
        (common.seedServiceIdentity {
          userId = 101;
          username = "reader";
          displayName = "Reader";
          inherit subject;
        })
        common.awsClient
      ];
      virtualisation.memorySize = 1536;
      networking.firewall.allowedTCPPorts = [ 443 ];
      networking.hosts = {
        "127.0.0.1" = [
          api
          idp
        ];
        ${nodes.library.networking.primaryIPAddress} = [ ui ];
      };
      security.pki.certificateFiles = [ "${pki}/ca.pem" ];

      services.xotero = {
        enable = true;
        publicUrl = "https://${api}";
        trustedProxyIp = "127.0.0.2";
        webLibraryOrigin = "https://${ui}";
        inherit (common) loginKdfKeyFile;
        s3 = {
          region = "us-east-1";
          inherit (common.s3) endpoint accessKeyFile secretKeyFile;
        };
      };
      systemd.services.xotero.after = [ "rustfs.service" ];
      environment.systemPackages = [ testPkgs.curl ];
      services.rustfs = common.rustfs { };

      services.dex = {
        enable = true;
        settings = {
          inherit issuer;
          storage.type = "memory";
          web.http = "127.0.0.1:5556";
          oauth2.skipApprovalScreen = true;
          staticClients = [
            {
              id = "xotero-proxy";
              name = "xotero";
              redirectURIs = [ "https://${api}/oauth2/callback" ];
              secret = clientSecret;
            }
          ];
          connectors = [
            {
              type = "mockPassword";
              id = "mock";
              name = "Fixture";
              config = {
                username = "reader";
                password = "reader-password";
              };
            }
          ];
        };
      };

      services.oauth2-proxy = {
        enable = true;
        provider = "oidc";
        approvalPrompt = "auto";
        oidcIssuerUrl = issuer;
        clientID = "xotero-proxy";
        clientSecretFile = testPkgs.writeText "oauth2-proxy-client-secret" clientSecret;
        cookie.secretFile = testPkgs.writeText "oauth2-proxy-cookie-secret" "0123456789abcdef0123456789abcdef";
        email.domains = [ "*" ];
        httpAddress = "http://${proxyAddress}";
        redirectURL = "https://${api}/oauth2/callback";
        reverseProxy = true;
        trustedProxyIP = [ "127.0.0.1" ];
        setXauthrequest = true;
        extraConfig.whitelist-domain = ui;
      };
      systemd.services.oauth2-proxy = {
        after = [
          "dex.service"
          "nginx.service"
        ];
        wants = [ "dex.service" ];
        serviceConfig.RestartSec = 1;
      };

      services.nginx = {
        enable = true;
        commonHttpConfig = ''
          map $request_method $reference_preflight {
            default 0;
            OPTIONS 1;
          }
          log_format reference_preflight '$request_method $uri $status $upstream_status';
          log_format reference_sign_in '$request_method $uri $status';
        '';
        virtualHosts.${api} = tls // {
          extraConfig = "access_log /var/log/nginx/api-preflight.log reference_preflight if=$reference_preflight;";
          locations = lib.mkMerge [
            (common.xoteroLocations {
              upstream = "http://${config.services.xotero.bind}";
              inherit issuer;
              subject = "$oidc_subject";
            })
            {
              "= /xotero/web/session".extraConfig = ''
                proxy_bind 127.0.0.2;
                auth_request /oauth2/auth;
                auth_request_set $oidc_subject $upstream_http_x_auth_request_user;
                error_page 401 = @sign-in;
              '';
              "@sign-in".extraConfig = ''
                add_header Access-Control-Allow-Origin https://${ui} always;
                add_header Access-Control-Allow-Credentials true always;
                add_header Vary Origin always;
                return 401;
              '';
              "= /oauth2/auth" = {
                proxyPass = "http://${proxyAddress}";
                extraConfig = ''
                  if ($request_method = OPTIONS) {
                    return 204;
                  }
                  ${proxyHeaders}
                  proxy_set_header Content-Length "";
                  proxy_pass_request_body off;
                '';
              };
              "/oauth2/" = {
                proxyPass = "http://${proxyAddress}";
                extraConfig = ''
                  access_log /var/log/nginx/sign-in.log reference_sign_in;
                  ${proxyHeaders}
                '';
              };
            }
          ];
        };
        virtualHosts.${idp} = tls // {
          locations."/" = {
            proxyPass = "http://127.0.0.1:5556";
            extraConfig = proxyHeaders;
          };
        };
      };
    };

  nodes.library =
    { nodes, ... }:
    {
      imports = [ self.nixosModules.web-library ];
      virtualisation.memorySize = 2048;
      networking.firewall.allowedTCPPorts = [ 443 ];
      networking.hosts = {
        "127.0.0.1" = [ ui ];
        ${nodes.api.networking.primaryIPAddress} = [
          api
          idp
        ];
      };

      services.web-library = {
        enable = true;
        package = testPkgs.web-library;
        hostName = ui;
        apiOrigin = "https://${api}";
        signInUrl = "https://${api}/oauth2/start?rd=https%3A%2F%2F${ui}%2F";
      };
      services.nginx = {
        commonHttpConfig = ''
          map "$http_cookie:$http_authorization:$http_x_xotero_csrf" $reference_credentials {
            "::" absent;
            default present;
          }
          log_format reference_public '$request_method $uri $reference_credentials';
        '';
        virtualHosts.${ui} = tls // {
          extraConfig = "access_log /var/log/nginx/ui-requests.log reference_public;";
        };
      };

      environment.etc."xotero-reference/reference.py".source = ./reference.py;
      environment.etc."xotero-reference/ca.pem".source = "${pki}/ca.pem";
      environment.systemPackages = [
        testPkgs.chromium
        testPkgs.curl
        testPkgs.nss.tools
        (testPkgs.python3.withPackages (ps: [ ps.playwright ]))
      ];
    };

  testScript = builtins.readFile ./test.py;
}
