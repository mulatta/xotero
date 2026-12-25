{ inputs, pkgs }:

let
  inherit (pkgs) lib;
  inherit (inputs.self.nixosModules) xotero;

  evaluate =
    modules:
    (inputs.nixpkgs.lib.nixosSystem {
      modules = [
        {
          nixpkgs.pkgs = pkgs;
          boot.isContainer = true;
          system.stateVersion = "26.05";
        }
      ]
      ++ modules;
    }).config;

  configure =
    settings: extra:
    evaluate [
      xotero
      {
        services.xotero = lib.recursiveUpdate {
          enable = true;
          package = pkgs.hello;
          publicUrl = "https://api.example.test";
          s3 = {
            endpoint = "https://s3.example.test";
            accessKeyFile = "/run/secrets/access";
            secretKeyFile = "/run/secrets/secret";
          };
        } settings;
      }
      extra
    ];

  service = cfg: cfg.systemd.services.xotero;
  collector = cfg: cfg.systemd.services.xotero-gc;
  env = cfg: (service cfg).environment;
  failures = cfg: map (a: a.message) (builtins.filter (a: !a.assertion) cfg.assertions);
  rejectsAssertion =
    setting: cfg: lib.any (lib.hasPrefix "services.xotero.${setting}") (failures cfg);
  rejectsEnv = name: settings: !(builtins.tryEval (env (configure settings { })).${name}).success;

  hasPeerOwner =
    name: cfg:
    cfg.services.postgresql.enable
    && lib.elem name cfg.services.postgresql.ensureDatabases
    && lib.any (role: role.name == name && role.ensureDBOwnership) cfg.services.postgresql.ensureUsers
    && (service cfg).serviceConfig.User == name
    && lib.elem "postgresql-setup.service" (service cfg).requires
    && lib.elem "postgresql-setup.service" (service cfg).after;

  sharesServerUnit =
    cfg:
    let
      server = (service cfg).serviceConfig;
      gc = (collector cfg).serviceConfig;
    in
    (collector cfg).environment == env cfg
    && (collector cfg).requires == (service cfg).requires
    && lib.all (unit: lib.elem unit (collector cfg).after) (service cfg).requires
    && gc.Type == "oneshot"
    && lib.hasSuffix " maintenance gc --once" gc.ExecStart
    && lib.all (name: gc.${name} == server.${name}) [
      "User"
      "Group"
      "LoadCredential"
      "ProtectSystem"
      "ProtectHome"
      "PrivateTmp"
      "PrivateDevices"
      "NoNewPrivileges"
      "RestrictAddressFamilies"
    ];

  readme = import ../readme.nix { inherit lib; };
  documented =
    (inputs.nixpkgs.lib.nixosSystem {
      specialArgs.inputs.xotero = inputs.self;
      modules = [
        {
          options.sops.secrets = lib.mkOption {
            type = lib.types.attrsOf (
              lib.types.submodule (
                { name, ... }:
                {
                  options.path = lib.mkOption {
                    type = lib.types.str;
                    default = "/run/secrets/${name}";
                  };
                }
              )
            );
          };
          config = {
            nixpkgs.pkgs = pkgs.extend inputs.self.overlays.default;
            boot.isContainer = true;
            system.stateVersion = "26.05";
            sops.secrets = lib.genAttrs [ "xotero/s3-access" "xotero/s3-secret" ] (_: { });
          };
        }
        readme.module
      ];
    }).config;

  disabled = evaluate [ xotero ];
  local = configure { } { };
  boundedPool = configure {
    databasePoolMaxConnections = 3;
    databasePoolAcquireTimeoutSeconds = 7;
    databaseStatementTimeoutSeconds = 45;
    databaseLockTimeoutSeconds = 12;
  } { };
  boundedMemory = configure { memoryBytes = 1073741824; } { };
  customUrl = "postgresql:///library?host=%2Frun%2Fpostgresql&application_name=xotero";
  customSettings = {
    user = "library";
    database = customUrl;
  };
  custom = configure customSettings { services.postgresql.ensureDatabases = [ "library" ]; };
  externalUrl = "postgres://operator@db.example.test/library?sslmode=require";
  external = configure {
    createLocalDatabase = false;
    database = externalUrl;
    user = "operator";
    publicUrl = "http://api.example.test/path";
  } { };
  manualPeer = configure (customSettings // { createLocalDatabase = false; }) { };
  apiUrl = "HTTPS://API.example.test:443/%3Cbad";
  split = configure {
    publicUrl = apiUrl;
    bind = "[::1]:8189";
  } { };

  client = {
    enable = true;
    origin = "https://library.example.test";
    package = inputs.self.packages.${pkgs.stdenv.hostPlatform.system}.xotero-client;
  };
  withClient = settings: configure (lib.recursiveUpdate { inherit client; } settings);
  otherHost.services.nginx = {
    enable = true;
    virtualHosts."other.example.test" = {
      root = "/srv/other";
      locations."/api".proxyPass = "http://127.0.0.1:9";
    };
  };
  listensOn = host: port: {
    virtualHosts.${host}.listen = [
      {
        addr = "0.0.0.0";
        inherit port;
        ssl = true;
      }
    ];
  };
  apiLocation = extraConfig: {
    services.nginx.virtualHosts."api.example.test".locations."/" = {
      proxyPass = "http://127.0.0.1:8189";
      inherit extraConfig;
    };
  };
  connectsTo =
    api: bucket: cfg:
    failures cfg == [ ]
    &&
      lib.hasInfix " connect-src 'self' ${api} ${bucket};"
        cfg.services.nginx.virtualHosts."library.example.test".extraConfig;

  results = {
    disabled =
      !(disabled.systemd.services ? xotero)
      && !(disabled.systemd.services ? xotero-gc)
      && !(disabled.systemd.timers ? xotero-gc)
      && !disabled.services.postgresql.enable;
    defaultLocalPeer =
      failures local == [ ]
      && hasPeerOwner "xotero" local
      && (env local).XOTERO_DATABASE_URL == "postgres:///xotero?host=/run/postgresql"
      && (env local).XOTERO_BIND == "127.0.0.1:8189"
      && !(env local ? XOTERO_DB_POOL_MAX_CONNECTIONS)
      && !(env local ? XOTERO_DB_POOL_ACQUIRE_TIMEOUT_SECONDS)
      && !(env local ? XOTERO_DB_STATEMENT_TIMEOUT_SECONDS)
      && !(env local ? XOTERO_DB_LOCK_TIMEOUT_SECONDS)
      && !(env local ? XOTERO_MEMORY_BYTES);
    databasePoolOverrides =
      (env boundedPool).XOTERO_DB_POOL_MAX_CONNECTIONS == "3"
      && (env boundedPool).XOTERO_DB_POOL_ACQUIRE_TIMEOUT_SECONDS == "7"
      && (env boundedPool).XOTERO_DB_STATEMENT_TIMEOUT_SECONDS == "45"
      && (env boundedPool).XOTERO_DB_LOCK_TIMEOUT_SECONDS == "12";
    memoryTotal = (env boundedMemory).XOTERO_MEMORY_BYTES == "1073741824";
    memoryOfConnections = (service local).serviceConfig.LimitNOFILE == 1024;
    memoryTotalRejectsZero = rejectsEnv "XOTERO_MEMORY_BYTES" { memoryBytes = 0; };
    databasePoolRejectsZero = rejectsEnv "XOTERO_DB_POOL_MAX_CONNECTIONS" {
      databasePoolMaxConnections = 0;
    };
    databaseDeadlinesRejectZero = rejectsEnv "XOTERO_DB_LOCK_TIMEOUT_SECONDS" {
      databaseLockTimeoutSeconds = 0;
    };
    databaseDeadlinesRejectOverflow = rejectsEnv "XOTERO_DB_STATEMENT_TIMEOUT_SECONDS" {
      databaseStatementTimeoutSeconds = 2147484;
    };
    databasePoolRejectsOverflow = rejectsEnv "XOTERO_DB_POOL_ACQUIRE_TIMEOUT_SECONDS" {
      databasePoolAcquireTimeoutSeconds = 4294967296;
    };
    customLocalPeer =
      failures custom == [ ]
      && hasPeerOwner "library" custom
      && (env custom).XOTERO_DATABASE_URL == customUrl;
    blobCollection =
      sharesServerUnit local
      && local.systemd.timers.xotero-gc.timerConfig.OnCalendar == "hourly"
      && lib.elem "timers.target" local.systemd.timers.xotero-gc.wantedBy
      && !(lib.elem "multi-user.target" (collector local).wantedBy);
    blobCollectionSchedule =
      (configure { blobCollection.schedule = "daily"; } { })
      .systemd.timers.xotero-gc.timerConfig.OnCalendar == "daily";
    blobCollectionDisabled =
      let
        cfg = configure { blobCollection.enable = false; } { };
      in
      failures cfg == [ ]
      && cfg.systemd.services ? xotero
      && !(cfg.systemd.services ? xotero-gc)
      && !(cfg.systemd.timers ? xotero-gc);
    customRoleWithoutDatabase = rejectsAssertion "createLocalDatabase" (configure customSettings { });
    externalDatabase =
      failures external == [ ]
      && sharesServerUnit external
      && !external.services.postgresql.enable
      && !lib.elem "postgresql-setup.service" (service external).requires
      && !lib.elem "postgresql-setup.service" (service external).after
      && (env external).XOTERO_DATABASE_URL == externalUrl
      && (env external).XOTERO_PUBLIC_URL == "http://api.example.test/path";
    manualLocalPeer =
      failures manualPeer == [ ]
      && !manualPeer.services.postgresql.enable
      && (env manualPeer).XOTERO_DATABASE_URL == customUrl;
    splitHttps =
      failures split == [ ]
      && (env split).XOTERO_PUBLIC_URL == apiUrl
      && (env split).XOTERO_BIND == "[::1]:8189";
    malformedLoopback = rejectsEnv "XOTERO_BIND" { bind = "127.invalid:8189"; };
    nonLoopback = rejectsEnv "XOTERO_BIND" { bind = "[::]:8189"; };
    publicUrlScheme = rejectsEnv "XOTERO_PUBLIC_URL" { publicUrl = "ftp://api.example.test"; };
    publicUrlCredentials = rejectsEnv "XOTERO_PUBLIC_URL" {
      publicUrl = "https://user@api.example.test";
    };
    withoutClient =
      !local.services.nginx.enable
      && !(local.systemd.services ? nginx)
      && !(env local ? XOTERO_UI_ORIGINS);
    clientOrigins =
      let
        cfg = withClient { uiOrigins = [ "https://second.example.test" ]; } { };
      in
      connectsTo "https://api.example.test" "https://s3.example.test" cfg
      &&
        lib.sort lib.lessThan (lib.splitString "," (env cfg).XOTERO_UI_ORIGINS) == [
          "https://library.example.test"
          "https://second.example.test"
        ];
    clientOriginSpellings = connectsTo "https://api.example.test" "https://s3.example.test:8443" (
      withClient {
        publicUrl = "HTTPS://API.example.test:443/";
        client.origin = "https://Library.example.test/";
        s3.endpoint = "https://S3.example.test:8443/";
      } { }
    );
    clientBucketHost = connectsTo "https://api.example.test" "https://files.s3.example.test" (
      withClient {
        s3 = {
          bucket = "files";
          pathStyle = false;
        };
      } { }
    );
    clientLoopback = connectsTo "http://localhost:8189" "http://127.0.0.1:9000" (
      withClient {
        publicUrl = "http://localhost:8189";
        s3.endpoint = "http://127.0.0.1:9000";
      } { }
    );
    clientLeavesOtherHosts =
      let
        hosts =
          cfg:
          lib.mapAttrs (
            _: host:
            lib.removeAttrs host [
              "sslCertificate"
              "sslCertificateKey"
            ]
          ) cfg.services.nginx.virtualHosts;
        cfg = withClient { } otherHost;
      in
      failures cfg == [ ]
      && (hosts cfg)."other.example.test" == (hosts (configure { } otherHost))."other.example.test"
      &&
        lib.attrNames (hosts cfg) == [
          "api.example.test"
          "library.example.test"
          "other.example.test"
        ];
    clientOriginPath = rejectsEnv "XOTERO_UI_ORIGINS" {
      client = client // {
        origin = "https://library.example.test/app";
      };
    };
    clientOriginScheme = rejectsEnv "XOTERO_UI_ORIGINS" {
      client = client // {
        origin = "http://library.example.test";
      };
    };
    clientOriginAddress = rejectsAssertion "client.origin" (
      withClient { client.origin = "https://[::1]"; } { }
    );
    clientPortWithoutListener = rejectsAssertion "client.origin" (
      withClient { client.origin = "https://library.example.test:8443"; } { }
    );
    clientApiPortWithoutListener = rejectsAssertion "publicUrl" (
      withClient { publicUrl = "https://api.example.test:8443"; } { }
    );
    clientPortBesideItsListener = rejectsAssertion "client.origin" (
      withClient { client.origin = "https://library.example.test:8443"; } {
        services.nginx = listensOn "library.example.test" 443;
      }
    );
    clientPortWithListener = connectsTo "https://api.example.test:8443" "https://s3.example.test" (
      withClient
        {
          publicUrl = "https://api.example.test:8443";
          client.origin = "https://library.example.test:9443";
        }
        {
          services.nginx = lib.recursiveUpdate (listensOn "library.example.test" 9443) {
            defaultSSLListenPort = 8443;
          };
        }
    );
    clientRepeatedDirective =
      lib.all (line: rejectsAssertion "client sets" (withClient { } (apiLocation line)))
        [
          "client_max_body_size 16m;"
          "proxy_buffering off; proxy_request_buffering on;"
          "proxy_pass http://127.0.0.1:8189;"
        ];
    clientRepeatedCompression = rejectsAssertion "client sets" (
      withClient { } { services.nginx.virtualHosts."library.example.test".extraConfig = "gzip on;"; }
    );
    clientOwnDirective =
      failures (
        withClient { } (apiLocation ''
          # client_max_body_size 16m;
          proxy_buffering off;
        '')
      ) == [ ];
    clientTranslationTimeout =
      lib.hasInfix "proxy_read_timeout 180s;"
        (withClient { translationServer.timeoutSeconds = 120; } { })
        .services.nginx.virtualHosts."api.example.test".locations."/".extraConfig;
    clientSameOrigin = rejectsAssertion "client.origin" (
      withClient { client.origin = "https://API.example.test/"; } { }
    );
    clientSameHost = rejectsAssertion "client.origin" (
      withClient { client.origin = "https://api.example.test:8443"; } { }
    );
    clientApiPath = rejectsAssertion "publicUrl" (
      withClient { publicUrl = "https://api.example.test/path"; } { }
    );
    clientApiScheme = rejectsAssertion "publicUrl" (
      withClient { publicUrl = "http://api.example.test"; } { }
    );
    clientBucketScheme = rejectsAssertion "s3.endpoint" (
      withClient { s3.endpoint = "http://s3.example.test"; } { }
    );
    clientBucketAddress = rejectsAssertion "s3.endpoint" (
      withClient { s3.endpoint = "http://[::1]:9000"; } { }
    );
    clientBucketWithoutScheme = rejectsAssertion "s3.endpoint" (
      withClient { s3.endpoint = "s3.example.test"; } { }
    );
    readmeModule =
      connectsTo "https://xotero.example.test" "https://s3.example.test" documented
      && (env documented).XOTERO_S3_BUCKET == "xotero"
      && (env documented).XOTERO_UI_ORIGINS == "https://library.example.test"
      && lib.any (package: lib.getName package == "xotero") documented.environment.systemPackages;
    publicUrlRawPath = rejectsEnv "XOTERO_PUBLIC_URL" { publicUrl = "https://api.example.test/<bad"; };
  };
  failed = builtins.attrNames (lib.filterAttrs (_: passed: !passed) results);
in
if failed == [ ] then
  true
else
  throw "xotero installation configuration regressions: ${lib.concatStringsSep ", " failed}"
