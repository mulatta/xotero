{
  config,
  lib,
  pkgs,
  modulesPath,
  inputs,
  ...
}:

let
  common = import ../checks/common.nix { inherit inputs pkgs; };
  fixtures = ../checks/nixos-web-library;
  cfg = config.services.xotero;
  uiPort = 8443;
  apiPort = 8444;
  s3Port = 19000;
  origin = "https://localhost:${toString uiPort}";
  apiOrigin = "https://localhost:${toString apiPort}";
  passwordText = "xotero demo reader";
  password = pkgs.writeText "xotero-demo-password" passwordText;

  notice = pkgs.writeText "xotero-demo-notice" ''

    xotero demo
    Open ${origin}/ and sign in as reader with the password "${passwordText}".
    The browser asks you to accept the self-signed certificate on ${toString uiPort} and on ${toString apiPort}.
    When the demo runs on another machine, forward its ${toString uiPort} (pages), ${toString apiPort} (API) and ${toString s3Port} (object storage) first:
      ssh -L ${toString uiPort}:127.0.0.1:${toString uiPort} -L ${toString apiPort}:127.0.0.1:${toString apiPort} -L ${toString s3Port}:127.0.0.1:${toString s3Port} <host> -N
    Ctrl+C shuts the demo down. Ctrl+A X stops QEMU at once.
    xotero's log follows.

  '';

  console = pkgs.writeShellScript "xotero-demo-console" ''
    trap : INT
    cat ${notice}
    journalctl --follow --all --no-pager --output=cat --unit=xotero.service
    systemctl poweroff
  '';

  certificate = pkgs.runCommand "xotero-demo-tls" { nativeBuildInputs = [ pkgs.openssl ]; } ''
    mkdir "$out"
    openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 3650 \
      -subj /CN=localhost -addext subjectAltName=DNS:localhost,IP:127.0.0.1 \
      -keyout "$out/key.pem" -out "$out/cert.pem"
  '';

  tls = {
    onlySSL = true;
    sslCertificate = "${certificate}/cert.pem";
    sslCertificateKey = "${certificate}/key.pem";
  };

  citationAssets = pkgs.runCommand "xotero-demo-citation-assets" { } ''
    mkdir -p "$out/csl"
    ln -s ${fixtures + "/style-catalog.json"} "$out/csl/catalog.json"
    for style in ${fixtures + "/csl"}/*.csl; do
      ln -s "$style" "$out/csl/$(basename "$style" .csl)"
    done
  '';
in
{
  imports = [
    "${modulesPath}/virtualisation/qemu-vm.nix"
    inputs.self.nixosModules.web-library
    inputs.self.nixosModules.xotero
  ];

  nixpkgs.overlays = [ inputs.self.overlays.default ];
  system.stateVersion = "26.11";
  networking.hostName = "xotero-demo";

  virtualisation = {
    memorySize = 4096;
    cores = 4;
    diskSize = 8192;
    graphics = false;
    forwardPorts =
      map
        (port: {
          from = "host";
          host.address = "127.0.0.1";
          host.port = port;
          guest.port = port;
        })
        [
          uiPort
          apiPort
          s3Port
        ];
  };

  networking.firewall.allowedTCPPorts = [
    uiPort
    apiPort
    s3Port
  ];
  services.getty.autologinUser = "root";
  programs.bash.loginShellInit = ''
    if [ "$(tty)" = /dev/ttyS0 ]; then
      exec ${console}
    fi
  '';
  environment.systemPackages = [
    pkgs.awscli2
    pkgs.postgresql
  ];

  services.rustfs = common.rustfs { } // {
    settings.RUSTFS_ADDRESS = ":${toString s3Port}";
  };

  services.xotero = {
    enable = true;
    publicUrl = apiOrigin;
    uiOrigins = [ origin ];
    webLibraryOrigin = origin;
    translationServer.enable = true;
    streaming.enable = true;
    s3 = {
      endpoint = "http://127.0.0.1:${toString s3Port}";
      region = "us-east-1";
      inherit (common.s3) accessKeyFile secretKeyFile;
    };
  };

  systemd.services.xotero-demo-bucket = {
    requiredBy = [ "xotero.service" ];
    before = [ "xotero.service" ];
    after = [ "rustfs.service" ];
    requires = [ "rustfs.service" ];
    environment = {
      AWS_DEFAULT_REGION = cfg.s3.region;
      AWS_ENDPOINT_URL = cfg.s3.endpoint;
      AWS_REQUEST_CHECKSUM_CALCULATION = "when_required";
      AWS_RESPONSE_CHECKSUM_VALIDATION = "when_required";
    };
    path = [ pkgs.awscli2 ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      TimeoutStartSec = "2min";
    };
    script = ''
      AWS_ACCESS_KEY_ID=$(< ${cfg.s3.accessKeyFile})
      AWS_SECRET_ACCESS_KEY=$(< ${cfg.s3.secretKeyFile})
      export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
      until aws s3api head-bucket --bucket ${cfg.s3.bucket} 2>/dev/null \
        || aws s3 mb s3://${cfg.s3.bucket}; do
        sleep 1
      done
      aws s3api put-bucket-cors --bucket ${cfg.s3.bucket} \
        --cors-configuration ${lib.escapeShellArg (builtins.toJSON (common.bucketCors [ origin ]))}
    '';
  };

  systemd.services.xotero-demo-init = {
    requiredBy = [ "xotero.service" ];
    before = [ "xotero.service" ];
    after = [ "postgresql-setup.service" ];
    requires = [ "postgresql-setup.service" ];
    environment.XOTERO_DATABASE_URL = cfg.database;
    serviceConfig = {
      User = cfg.user;
      Type = "oneshot";
      RemainAfterExit = true;
      SuccessExitStatus = 78;
      ExecStart = lib.escapeShellArgs [
        (lib.getExe cfg.package)
        "init"
        "--username"
        "reader"
        "--display-name"
        "Reader"
        "--password-file"
        password
      ];
    };
  };

  systemd.services.xotero.after = [ "rustfs.service" ];

  systemd.services.identifier-translation = {
    wantedBy = [ "multi-user.target" ];
    environment.NODE_CONFIG = builtins.toJSON {
      host = "127.0.0.1";
      port = 1971;
      allowedOrigins = [ origin ];
    };
    serviceConfig = {
      DynamicUser = true;
      ExecStart = lib.getExe pkgs.translation-server;
    };
  };

  services.web-library = {
    enable = true;
    hostName = "localhost";
    inherit apiOrigin;
    storageOrigin = "http://127.0.0.1:${toString s3Port}";
    streaming = true;
    settings = {
      userSlug = "reader";
      translateUrl = "${origin}/translate";
      recognizerUrl = "${origin}/recognizer";
      stylesSourceUrl = "${origin}/csl/catalog.json";
      stylesBaseUrl = "${origin}/csl/";
      citeprocURL = "${origin}/static/web-library/js/citeproc.js";
      localesURL = "${origin}/static/web-library/locales/";
    };
  };

  services.nginx = {
    resolver.addresses = [ "10.0.2.3" ];
    virtualHosts.localhost = tls // {
      listen = [
        {
          addr = "0.0.0.0";
          port = uiPort;
          ssl = true;
        }
      ];
      locations = {
        "/csl/".root = citationAssets;
        "/translate/".proxyPass = "http://127.0.0.1:1971/";
        "= /recognizer/recognize" = {
          proxyPass = "https://$recognizer/recognizer/recognize";
          recommendedProxySettings = false;
          extraConfig = ''
            limit_except POST { deny all; }
            set $recognizer services.zotero.org;
            proxy_set_header Host services.zotero.org;
            proxy_set_header Cookie "";
            proxy_set_header Authorization "";
            proxy_set_header Origin "";
            proxy_set_header Referer "";
            proxy_ssl_server_name on;
            proxy_ssl_verify on;
            proxy_ssl_trusted_certificate /etc/ssl/certs/ca-certificates.crt;
          '';
        };
      };
    };
    virtualHosts.api = tls // {
      serverName = "localhost";
      listen = [
        {
          addr = "0.0.0.0";
          port = apiPort;
          ssl = true;
        }
      ];
      extraConfig = "client_max_body_size 256m;";
      locations."= /xotero/web/stream" = {
        proxyPass = "http://${cfg.bind}";
        proxyWebsockets = true;
      };
      locations."/".proxyPass = "http://${cfg.bind}";
    };
  };
}
