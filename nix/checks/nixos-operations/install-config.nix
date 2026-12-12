{ inputs, pkgs }:

let
  inherit (pkgs) lib;
  inherit (inputs.self.nixosModules) xotero web-library;

  evaluate =
    modules:
    (inputs.nixpkgs.lib.nixosSystem {
      modules = [
        {
          nixpkgs.hostPlatform = pkgs.stdenv.hostPlatform.system;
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
          loginKdfKeyFile = "/run/secrets/login";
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

  disabled = evaluate [ xotero ];
  local = configure { } { };
  boundedPool = configure {
    databasePoolMaxConnections = 3;
    databasePoolAcquireTimeoutSeconds = 7;
    databaseStatementTimeoutSeconds = 45;
    databaseLockTimeoutSeconds = 12;
  } { };
  customUrl = "postgresql:///library?host=%2Frun%2Fpostgresql&application_name=xotero";
  customSettings = {
    user = "library";
    database = customUrl;
  };
  custom = configure customSettings { services.postgresql.ensureDatabases = [ "library" ]; };
  externalUrl = "postgres://operator@db.example.test/library?sslmode=require";
  external = configure {
    createLocalDatabase = false;
    trustedProxyIp = "127.0.0.2";
    database = externalUrl;
    user = "operator";
    publicUrl = "http://api.example.test/path";
  } { };
  manualPeer = configure (customSettings // { createLocalDatabase = false; }) { };
  apiUrl = "HTTPS://API.example.test:443/%3Cbad";
  uiOrigin = "https://LIBRARY.example.test:443/";
  split = configure {
    publicUrl = apiUrl;
    webLibraryOrigin = uiOrigin;
    bind = "[::1]:8189";
    trustedProxyIp = "::1";
    s3.presignTtl = 604800;
  } { };
  webLibrary =
    settings:
    evaluate [
      web-library
      {
        services.web-library = {
          enable = true;
          package = pkgs.hello;
          hostName = "library.example.test";
        }
        // settings;
      }
    ];
  webOnly = webLibrary {
    apiOrigin = "https://api.example.test";
    signInUrl = "https://api.example.test/oauth2/start";
  };
  rejectsWebLibrary =
    settings:
    !(builtins.tryEval
      (webLibrary settings).services.nginx.virtualHosts."library.example.test".root.drvPath
    ).success;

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
      && !(env local ? XOTERO_TRUSTED_PROXY_IP)
      && !(env local ? XOTERO_DB_POOL_MAX_CONNECTIONS)
      && !(env local ? XOTERO_DB_POOL_ACQUIRE_TIMEOUT_SECONDS)
      && !(env local ? XOTERO_DB_STATEMENT_TIMEOUT_SECONDS)
      && !(env local ? XOTERO_DB_LOCK_TIMEOUT_SECONDS);
    databasePoolOverrides =
      (env boundedPool).XOTERO_DB_POOL_MAX_CONNECTIONS == "3"
      && (env boundedPool).XOTERO_DB_POOL_ACQUIRE_TIMEOUT_SECONDS == "7"
      && (env boundedPool).XOTERO_DB_STATEMENT_TIMEOUT_SECONDS == "45"
      && (env boundedPool).XOTERO_DB_LOCK_TIMEOUT_SECONDS == "12";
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
      && (env external).XOTERO_PUBLIC_URL == "http://api.example.test/path"
      && (env external).XOTERO_TRUSTED_PROXY_IP == "127.0.0.2"
      && !(env external ? XOTERO_WEB_LIBRARY_ORIGIN);
    manualLocalPeer =
      failures manualPeer == [ ]
      && !manualPeer.services.postgresql.enable
      && (env manualPeer).XOTERO_DATABASE_URL == customUrl;
    splitHttps =
      failures split == [ ]
      && (env split).XOTERO_PUBLIC_URL == apiUrl
      && (env split).XOTERO_WEB_LIBRARY_ORIGIN == uiOrigin
      && (env split).XOTERO_BIND == "[::1]:8189"
      && (env split).XOTERO_TRUSTED_PROXY_IP == "::1"
      && (env split).XOTERO_S3_PRESIGN_TTL == "604800";
    splitHttpApi = rejectsAssertion "webLibraryOrigin" (
      configure {
        publicUrl = "http://api.example.test";
        webLibraryOrigin = uiOrigin;
      } { }
    );
    webLibraryOnly =
      failures webOnly == [ ]
      && webOnly.services.nginx.virtualHosts ? "library.example.test"
      && !(webOnly.systemd.services ? xotero)
      && !webOnly.services.postgresql.enable;
    webLibraryApiOriginPath = rejectsWebLibrary { apiOrigin = "https://api.example.test/path"; };
    webLibraryApiOriginScheme = rejectsWebLibrary { apiOrigin = "http://api.example.test"; };
    webLibraryUserSlug = rejectsWebLibrary { settings.userSlug = "a/b"; };
    webLibraryGroupRoute = rejectsWebLibrary { settings.userSlug = "groups"; };
    webLibraryStaticRoute = rejectsWebLibrary { settings.userSlug = "static"; };
    malformedLoopback = rejectsEnv "XOTERO_BIND" { bind = "127.invalid:8189"; };
    nonLoopback = rejectsEnv "XOTERO_BIND" { bind = "[::]:8189"; };
    invalidProxy = lib.all (ip: rejectsEnv "XOTERO_TRUSTED_PROXY_IP" { trustedProxyIp = ip; }) [
      ""
      "localhost"
      "127.0.0.1:8189"
      "127.0.0.256"
      "192.0.2.1"
      "::"
      "[::1]"
    ];
    mismatchedProxy = rejectsAssertion "trustedProxyIp" (configure { trustedProxyIp = "::1"; } { });
    publicUrlScheme = rejectsEnv "XOTERO_PUBLIC_URL" { publicUrl = "ftp://api.example.test"; };
    publicUrlCredentials = rejectsEnv "XOTERO_PUBLIC_URL" {
      publicUrl = "https://user@api.example.test";
    };
    publicUrlRawPath = rejectsEnv "XOTERO_PUBLIC_URL" { publicUrl = "https://api.example.test/<bad"; };
    webLibraryOriginPath = rejectsEnv "XOTERO_WEB_LIBRARY_ORIGIN" {
      webLibraryOrigin = "https://library.example.test/path";
    };
    zeroTtl = rejectsEnv "XOTERO_S3_PRESIGN_TTL" { s3.presignTtl = 0; };
    excessiveTtl = rejectsEnv "XOTERO_S3_PRESIGN_TTL" { s3.presignTtl = 604801; };
  };
  failed = builtins.attrNames (lib.filterAttrs (_: passed: !passed) results);
in
if failed == [ ] then
  true
else
  throw "xotero installation configuration regressions: ${lib.concatStringsSep ", " failed}"
