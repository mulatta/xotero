{
  config,
  lib,
  pkgs,
  utils,
  ...
}:

let
  cfg = config.services.xotero;
  localDatabaseName = "xotero";
  localDatabaseUrl = "postgres:///${localDatabaseName}?host=/run/postgresql";
  translationPort = 1969;

  validPort =
    port:
    let
      digits = builtins.match "0*([0-9]{1,5})" port;
    in
    digits != null && lib.toIntBase10 (builtins.head digits) <= 65535;

  ipv4Octets =
    address:
    let
      parts = lib.splitString "." address;
      octets = map lib.toIntBase10 parts;
    in
    if
      builtins.length parts == 4
      && lib.all (part: builtins.match "(0|[1-9][0-9]{0,2})" part != null) parts
      && lib.all (octet: octet <= 255) octets
    then
      octets
    else
      null;

  parseIpv6 =
    address:
    let
      tail = builtins.match "(.*:)([^:]+[.][^:]+)" address;
      octets = if tail == null then null else ipv4Octets (builtins.elemAt tail 1);
      hexPair = high: low: lib.toHexString (high * 256 + low);
      hex =
        if octets == null then
          address
        else
          let
            at = builtins.elemAt octets;
          in
          "${builtins.head tail}${hexPair (at 0) (at 1)}:${hexPair (at 2) (at 3)}";
      parsed = builtins.tryEval (lib.network.ipv6.fromString hex).address;
    in
    if builtins.match "[0-9A-Fa-f]{0,4}(:[0-9A-Fa-f]{0,4})+" hex != null && parsed.success then
      parsed.value
    else
      null;

  loopbackIp =
    address:
    if lib.hasInfix ":" address then
      parseIpv6 address == "0:0:0:0:0:0:0:1"
    else
      lib.hasPrefix "127." address && ipv4Octets address != null;

  loopbackSocket =
    value:
    let
      match = builtins.match "([[]([0-9A-Fa-f:.]*:[0-9A-Fa-f:.]*)[]]|([0-9.]+)):([0-9]+)" value;
      at = builtins.elemAt match;
    in
    match != null && validPort (at 3) && loopbackIp (if at 1 != null then at 1 else at 2);

  validNamedHost =
    host:
    let
      trimmed = builtins.match "(.*[^.])[.]*" host;
      lastLabel = lib.last (lib.splitString "." (builtins.head trimmed));
    in
    trimmed != null
    && (builtins.match "([0-9]+|0[xX][0-9A-Fa-f]*)" lastLabel == null || ipv4Octets host != null);

  isHttpsUrl = value: lib.hasPrefix "https://" (lib.toLower value);

  httpUrlSuffix =
    value:
    let
      match = builtins.match "([Hh][Tt][Tt][Pp][Ss]?)://([[]([0-9A-Fa-f:.]+)[]]|([A-Za-z0-9_.-]+))(:([0-9]+))?((/[^<>`?#[:space:][:cntrl:]]*)?([?#][^[:space:][:cntrl:]]*)?)" value;
      at = builtins.elemAt match;
    in
    if
      match != null
      && (at 5 == null || validPort (at 5))
      && (if at 2 != null then parseIpv6 (at 2) != null else validNamedHost (at 3))
    then
      at 6
    else
      null;

  httpsOrigin =
    value:
    isHttpsUrl value
    && lib.elem (httpUrlSuffix value) [
      ""
      "/"
    ];

  credName = name: "key-${name}";
  keyManifest = lib.concatStringsSep "," (
    lib.mapAttrsToList (name: k: "${if k.readOnly then "ro" else "rw"}:%d/${credName name}") cfg.keys
  );

  localDatabaseUnits = lib.optional cfg.createLocalDatabase "postgresql-setup.service";

  unitEnvironment = {
    XOTERO_BIND = cfg.bind;
    XOTERO_STREAMING = lib.boolToString cfg.streaming.enable;
    XOTERO_PUBLIC_URL = cfg.publicUrl;
    XOTERO_DATABASE_URL = cfg.database;
    XOTERO_S3_ENDPOINT = cfg.s3.endpoint;
    XOTERO_S3_REGION = cfg.s3.region;
    XOTERO_S3_BUCKET = cfg.s3.bucket;
    XOTERO_S3_PATH_STYLE = lib.boolToString cfg.s3.pathStyle;
    XOTERO_S3_PRESIGN_TTL = toString cfg.s3.presignTtl;
    XOTERO_UPLOAD_CONCURRENCY = toString cfg.uploadConcurrency;
    XOTERO_UPLOAD_PARTS = toString cfg.uploadParts;
    XOTERO_UPLOAD_MAX_BYTES = toString cfg.uploadMaxBytes;
    XOTERO_UPLOAD_TIMEOUT = toString cfg.uploadTimeout;
    # %d expands to the systemd credentials directory at runtime.
    XOTERO_S3_ACCESS_KEY_FILE = "%d/s3-access-key";
    XOTERO_S3_SECRET_KEY_FILE = "%d/s3-secret-key";
    XOTERO_LOGIN_KDF_KEY_FILE = "%d/login-kdf-key";
    RUST_LOG = "info";
  }
  // lib.optionalAttrs (cfg.trustedProxyIp != null) {
    XOTERO_TRUSTED_PROXY_IP = cfg.trustedProxyIp;
  }
  // lib.optionalAttrs (cfg.databasePoolMaxConnections != null) {
    XOTERO_DB_POOL_MAX_CONNECTIONS = toString cfg.databasePoolMaxConnections;
  }
  // lib.optionalAttrs (cfg.databasePoolAcquireTimeoutSeconds != null) {
    XOTERO_DB_POOL_ACQUIRE_TIMEOUT_SECONDS = toString cfg.databasePoolAcquireTimeoutSeconds;
  }
  // lib.optionalAttrs (cfg.requestBodyBudgetBytes != null) {
    XOTERO_REQUEST_BODY_BUDGET_BYTES = toString cfg.requestBodyBudgetBytes;
  }
  // lib.optionalAttrs (cfg.databaseStatementTimeoutSeconds != null) {
    XOTERO_DB_STATEMENT_TIMEOUT_SECONDS = toString cfg.databaseStatementTimeoutSeconds;
  }
  // lib.optionalAttrs (cfg.databaseLockTimeoutSeconds != null) {
    XOTERO_DB_LOCK_TIMEOUT_SECONDS = toString cfg.databaseLockTimeoutSeconds;
  }
  // lib.optionalAttrs (cfg.webLibraryOrigin != null) {
    XOTERO_WEB_LIBRARY_ORIGIN = cfg.webLibraryOrigin;
  }
  // lib.optionalAttrs (cfg.uiOrigins != [ ]) {
    XOTERO_UI_ORIGINS = lib.concatStringsSep "," cfg.uiOrigins;
  }
  // lib.optionalAttrs (cfg.keys != { }) {
    XOTERO_KEYS = keyManifest;
  }
  // lib.optionalAttrs (cfg.recoveryUserId != null) {
    XOTERO_RECOVERY_USER_ID = toString cfg.recoveryUserId;
  }
  // lib.optionalAttrs cfg.translationServer.enable {
    XOTERO_TRANSLATION_ADDR = "127.0.0.1:${toString translationPort}";
  };

  unitServiceConfig = {
    User = cfg.user;
    Group = cfg.user;
    LoadCredential = (lib.mapAttrsToList (name: k: "${credName name}:${k.file}") cfg.keys) ++ [
      "s3-access-key:${cfg.s3.accessKeyFile}"
      "s3-secret-key:${cfg.s3.secretKeyFile}"
      "login-kdf-key:${cfg.loginKdfKeyFile}"
    ];
    ProtectSystem = "strict";
    ProtectHome = true;
    PrivateTmp = true;
    PrivateDevices = true;
    NoNewPrivileges = true;
    RestrictAddressFamilies = [
      "AF_INET"
      "AF_INET6"
      "AF_UNIX"
    ];
  };
in
{
  options.services.xotero = {
    enable = lib.mkEnableOption "self-hosted Zotero sync server";
    translationServer.enable = lib.mkEnableOption "local Zotero item exports";

    package = lib.mkOption {
      type = lib.types.package;
      default = pkgs.xotero;
      defaultText = lib.literalExpression "pkgs.xotero";
      description = "The xotero package (from xotero's overlay).";
    };

    user = lib.mkOption {
      type = lib.types.str;
      default = localDatabaseName;
      description = "System user running the service and the peer role created by automatic local PostgreSQL setup.";
    };

    bind = lib.mkOption {
      type = lib.types.addCheck lib.types.str loopbackSocket // {
        description = "IPv4 or IPv6 loopback socket address";
      };
      default = "127.0.0.1:8189";
      description = "Internal loopback listen address. Front it with a trusted local reverse proxy.";
    };

    trustedProxyIp = lib.mkOption {
      type = lib.types.nullOr (
        lib.types.addCheck lib.types.str loopbackIp
        // {
          description = "IPv4 or IPv6 loopback address without a port";
        }
      );
      default = null;
      example = "127.0.0.1";
      description = ''
        Source IP of the local reverse proxy that supplies verified OIDC
        issuer and subject headers. Leave this unset to disable login
        approval and new browser sessions. Every process able to connect
        from this address shares the proxy's authority.
      '';
    };

    publicUrl = lib.mkOption {
      type = lib.types.addCheck lib.types.str (value: httpUrlSuffix value != null) // {
        description = "absolute HTTP or HTTPS URL with a valid host and optional port, without credentials";
      };
      example = "https://zotero.example.org";
      description = ''
        Client-facing base URL (the reverse-proxy address). Used for the login,
        upload and download URLs handed to the client. No trailing slash.
        The Rust server validates the URI and normalizes its origin at startup.
      '';
    };

    webLibraryOrigin = lib.mkOption {
      type = lib.types.nullOr (
        lib.types.addCheck lib.types.str httpsOrigin
        // {
          description = "HTTPS origin without credentials, path, query or fragment";
        }
      );
      default = null;
      example = "https://library.example.org";
      description = ''
        HTTPS origin of the Web Library UI. xotero accepts session requests
        from this origin and uses it for HTML links in API responses. Setting
        this option requires an HTTPS publicUrl. The default is the origin of
        publicUrl.
      '';
    };

    uiOrigins = lib.mkOption {
      type = lib.types.listOf (
        lib.types.addCheck lib.types.str httpsOrigin
        // {
          description = "HTTPS origin without credentials, path, query or fragment";
        }
      );
      default = [ ];
      example = [ "https://library.example.org" ];
      description = ''
        HTTPS origins of the UIs that may receive a session through the login
        page at /xotero/auth/authorize. A UI receives the authorization code
        only at a redirect URI on one of these origins, and the change stream
        accepts a socket without the session cookie from them. The default
        lists none, so no UI receives a session until it is listed.
      '';
    };

    database = lib.mkOption {
      type = lib.types.str;
      default = localDatabaseUrl;
      description = ''
        PostgreSQL connection URL. The default connects to the local xotero
        database over a peer socket. Local PostgreSQL provisioning is controlled
        separately by createLocalDatabase.
      '';
    };

    databasePoolMaxConnections = lib.mkOption {
      type = lib.types.nullOr (lib.types.ints.between 1 4294967295);
      default = null;
      description = "Maximum connections in the server PostgreSQL pool. Null uses the server default of 10.";
    };

    databasePoolAcquireTimeoutSeconds = lib.mkOption {
      type = lib.types.nullOr (lib.types.ints.between 1 4294967295);
      default = null;
      description = "Maximum seconds to acquire a connection from the server PostgreSQL pool. Null uses the server default of 30.";
    };

    requestBodyBudgetBytes = lib.mkOption {
      type = lib.types.nullOr (lib.types.ints.between 536870912 2305843009213693951);
      default = null;
      description = "Bytes of request bodies the server buffers at once across all requests. A body that cannot fit within 2 seconds answers 503. Must hold the largest body of 256 MiB and its gzip-decoded copy, 512 MiB in all. Null uses the server default of 1 GiB.";
    };

    databaseStatementTimeoutSeconds = lib.mkOption {
      type = lib.types.nullOr (lib.types.ints.between 1 2147483);
      default = null;
      description = "Maximum seconds PostgreSQL runs one statement from the server pool before it cancels the statement and the request answers 503. Null uses the server default of 30. Maintenance commands have no limit.";
    };

    databaseLockTimeoutSeconds = lib.mkOption {
      type = lib.types.nullOr (lib.types.ints.between 1 2147483);
      default = null;
      description = "Maximum seconds a statement from the server pool waits for one lock before PostgreSQL cancels it and the request answers 503. Null uses the server default of 10. Maintenance commands have no limit.";
    };

    loginKdfKeyFile = lib.mkOption {
      type = lib.types.path;
      description = ''
        File containing at least 32 bytes of stable secret material used only to
        derive browser-login API keys. All replicas must use the same value.
        Loaded as a systemd credential.
      '';
    };

    uploadConcurrency = lib.mkOption {
      type = lib.types.ints.positive;
      default = 4;
      description = "Maximum concurrent attachment registrations and PDF delta writes.";
    };
    uploadParts = lib.mkOption {
      type = lib.types.ints.positive;
      default = 2;
      description = "Maximum concurrent SDK multipart parts per PDF delta write.";
    };
    uploadMaxBytes = lib.mkOption {
      type = lib.types.ints.positive;
      default = 256 * 1024 * 1024;
      description = "Maximum authorized attachment size in bytes.";
    };
    uploadTimeout = lib.mkOption {
      type = lib.types.ints.positive;
      default = 300;
      description = "Total attachment upload deadline in seconds, including admission.";
    };
    s3 = lib.mkOption {
      description = "S3-compatible object storage for attachment bytes (e.g. Cloudflare R2).";
      type = lib.types.submodule {
        options = {
          endpoint = lib.mkOption {
            type = lib.types.str;
            example = "https://<account>.r2.cloudflarestorage.com";
            description = "S3 endpoint URL.";
          };
          region = lib.mkOption {
            type = lib.types.str;
            default = "auto";
            description = "S3 region (R2 ignores it).";
          };
          bucket = lib.mkOption {
            type = lib.types.str;
            default = "zotero";
            description = "Bucket holding the attachment objects.";
          };
          accessKeyFile = lib.mkOption {
            type = lib.types.path;
            description = "File with the S3 access key ID (a secret), loaded as a credential.";
          };
          secretKeyFile = lib.mkOption {
            type = lib.types.path;
            description = "File with the S3 secret access key (a secret), loaded as a credential.";
          };
          pathStyle = lib.mkOption {
            type = lib.types.bool;
            default = true;
            description = "Path-style addressing (required by RustFS/MinIO; R2 accepts it).";
          };
          presignTtl = lib.mkOption {
            type = lib.types.ints.between 1 604800;
            default = 120;
            description = ''
              Lifetime (seconds) of a pre-signed download URL. Kept short: the
              client follows the redirect immediately, and the URL is an
              unauthenticated capability.
            '';
          };
        };
      };
    };

    recoveryUserId = lib.mkOption {
      type = lib.types.nullOr lib.types.ints.positive;
      default = null;
      description = "Database user whose personal library the configured recovery keys authorize.";
    };

    keys = lib.mkOption {
      type = lib.types.attrsOf (
        lib.types.submodule {
          options = {
            file = lib.mkOption {
              type = lib.types.path;
              description = "File holding this key's single-line token (e.g. a sops-nix secret).";
            };
            readOnly = lib.mkOption {
              type = lib.types.bool;
              default = false;
              description = "Reject writes for this key (reads still work).";
            };
          };
        }
      );
      default = { };
      example = lib.literalExpression ''
        {
          app.file = config.sops.secrets.xotero-app-key.path;
          cli = {
            file = config.sops.secrets.xotero-cli-key.path;
            readOnly = true;
          };
        }
      '';
      description = ''
        Optional named recovery API keys, each loaded from a secret file
        as a systemd credential and retained only as a digest. Browser login mints separate
        database-owned keys and never returns these static credentials.
      '';
    };

    createLocalDatabase = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = ''
        Provision the xotero database and a peer role named after the service
        user on local PostgreSQL. A custom user requires a database of the same
        name in services.postgresql.ensureDatabases. Set database to the
        connection URL you want the service to use. Disable this option to
        manage the database and role separately.
      '';
    };

    streaming.enable = lib.mkEnableOption "personal item notifications over WebSocket";

    blobCollection = {
      enable = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = ''
          Run `xotero maintenance gc --once` from xotero-gc.timer to delete
          retired attachment blobs once their grace period ends. The collector
          uses the server's environment, user and credentials.
        '';
      };
      schedule = lib.mkOption {
        type = lib.types.str;
        default = "hourly";
        example = "*-*-* 03:00:00";
        description = ''
          systemd calendar expression (OnCalendar) for the blob collector.
          Each run starts up to 10 minutes after the scheduled time.
        '';
      };
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion =
          cfg.trustedProxyIp != null -> (lib.hasInfix ":" cfg.trustedProxyIp == lib.hasPrefix "[" cfg.bind);
        message = "services.xotero.trustedProxyIp must use the same address family as services.xotero.bind.";
      }
      {
        assertion = cfg.keys == { } || cfg.recoveryUserId != null;
        message = "services.xotero.recoveryUserId is required when recovery keys are configured.";
      }
      {
        assertion = cfg.createLocalDatabase -> lib.elem cfg.user config.services.postgresql.ensureDatabases;
        message = "services.xotero.createLocalDatabase requires a database named ${cfg.user} in services.postgresql.ensureDatabases. Set createLocalDatabase to false for a separately managed database and role.";
      }
      {
        assertion = cfg.webLibraryOrigin != null -> isHttpsUrl cfg.publicUrl;
        message = "services.xotero.webLibraryOrigin requires an HTTPS services.xotero.publicUrl.";
      }
    ];

    services.postgresql = lib.mkIf cfg.createLocalDatabase {
      enable = true;
      ensureDatabases = [ localDatabaseName ];
      ensureUsers = [
        {
          name = cfg.user;
          ensureDBOwnership = true;
        }
      ];
    };

    users.users.${cfg.user} = {
      isSystemUser = true;
      group = cfg.user;
    };
    users.groups.${cfg.user} = { };

    systemd.services.xotero = {
      description = "Self-hosted Zotero sync server";
      wantedBy = [ "multi-user.target" ];
      after = [
        "network.target"
      ]
      ++ localDatabaseUnits
      ++ lib.optional cfg.translationServer.enable "xotero-translation.service";
      wants = lib.optional cfg.translationServer.enable "xotero-translation.service";
      requires = localDatabaseUnits;
      environment = unitEnvironment;

      serviceConfig = unitServiceConfig // {
        ExecStart = "${utils.escapeSystemdExecArg (lib.getExe cfg.package)} serve";
        Restart = "on-failure";
        RestartPreventExitStatus = [ 78 ];
      };
    };

    systemd.services.xotero-gc = lib.mkIf cfg.blobCollection.enable {
      description = "Collect retired xotero blobs";
      after = [ "network.target" ] ++ localDatabaseUnits;
      requires = localDatabaseUnits;
      environment = unitEnvironment;

      serviceConfig = unitServiceConfig // {
        Type = "oneshot";
        ExecStart = "${utils.escapeSystemdExecArg (lib.getExe cfg.package)} maintenance gc --once";
      };
    };

    systemd.timers.xotero-gc = lib.mkIf cfg.blobCollection.enable {
      description = "Collect retired xotero blobs on a schedule";
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnCalendar = cfg.blobCollection.schedule;
        RandomizedDelaySec = "10m";
      };
    };

    systemd.services.xotero-translation = lib.mkIf cfg.translationServer.enable {
      description = "Local Zotero item translation engine";
      environment = {
        DEBUG_LEVEL = "0";
        NODE_CONFIG = builtins.toJSON {
          host = "127.0.0.1";
          port = translationPort;
        };
      };
      serviceConfig = {
        ExecStart = utils.escapeSystemdExecArg (lib.getExe pkgs.translation-server);
        Restart = "on-failure";
        DynamicUser = true;
        IPAddressDeny = "any";
        IPAddressAllow = "127.0.0.1/32";
        RestrictAddressFamilies = [
          "AF_INET"
          "AF_INET6"
          "AF_UNIX"
        ];
      };
    };
  };
}
