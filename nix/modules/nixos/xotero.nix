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
  translationLookupSocket = "/run/xotero-translation/lookup.sock";
  translationFilesSocket = "/run/xotero-translation/files.sock";
  translationSockets = lib.optionals cfg.translationServer.enable [
    "xotero-translation-lookup.socket"
    "xotero-translation-files.socket"
  ];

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

  localDatabaseUnits = lib.optional cfg.createLocalDatabase "postgresql-setup.service";

  unitEnvironment = {
    XOTERO_BIND = cfg.bind;
    XOTERO_PUBLIC_URL = cfg.publicUrl;
    XOTERO_DATABASE_URL = cfg.database;
    XOTERO_S3_ENDPOINT = cfg.s3.endpoint;
    XOTERO_S3_REGION = cfg.s3.region;
    XOTERO_S3_BUCKET = cfg.s3.bucket;
    XOTERO_S3_PATH_STYLE = lib.boolToString cfg.s3.pathStyle;
    XOTERO_UPLOAD_TIMEOUT = toString cfg.uploadTimeout;
    XOTERO_SEND_STALL_TIMEOUT_SECONDS = toString cfg.sendStallTimeoutSeconds;
    # %d expands to the systemd credentials directory at runtime.
    XOTERO_S3_ACCESS_KEY_FILE = "%d/s3-access-key";
    XOTERO_S3_SECRET_KEY_FILE = "%d/s3-secret-key";
    RUST_LOG = "info";
  }
  // lib.optionalAttrs (cfg.databasePoolMaxConnections != null) {
    XOTERO_DB_POOL_MAX_CONNECTIONS = toString cfg.databasePoolMaxConnections;
  }
  // lib.optionalAttrs (cfg.databasePoolAcquireTimeoutSeconds != null) {
    XOTERO_DB_POOL_ACQUIRE_TIMEOUT_SECONDS = toString cfg.databasePoolAcquireTimeoutSeconds;
  }
  // lib.optionalAttrs (cfg.memoryBytes != null) {
    XOTERO_MEMORY_BYTES = toString cfg.memoryBytes;
  }
  // lib.optionalAttrs (cfg.databaseStatementTimeoutSeconds != null) {
    XOTERO_DB_STATEMENT_TIMEOUT_SECONDS = toString cfg.databaseStatementTimeoutSeconds;
  }
  // lib.optionalAttrs (cfg.databaseLockTimeoutSeconds != null) {
    XOTERO_DB_LOCK_TIMEOUT_SECONDS = toString cfg.databaseLockTimeoutSeconds;
  }
  // lib.optionalAttrs (cfg.uiOrigins != [ ]) {
    XOTERO_UI_ORIGINS = lib.concatStringsSep "," cfg.uiOrigins;
  }
  // lib.optionalAttrs cfg.translationServer.enable {
    XOTERO_TRANSLATION_LOOKUP_SOCKET = translationLookupSocket;
    XOTERO_TRANSLATION_FILES_SOCKET = translationFilesSocket;
  }
  // lib.optionalAttrs (cfg.translationServer.timeoutSeconds != null) {
    XOTERO_TRANSLATION_TIMEOUT_SECONDS = toString cfg.translationServer.timeoutSeconds;
  };

  translationEnvironment = {
    DEBUG_LEVEL = "0";
    NODE_CONFIG = builtins.toJSON {
      host = "socket";
      port.fd = 3;
    };
  };

  translationServiceConfig = {
    ExecStart = utils.escapeSystemdExecArg (lib.getExe pkgs.translation-server);
    Restart = "on-failure";
    DynamicUser = true;
    ProtectSystem = "strict";
    ProtectHome = true;
    PrivateTmp = true;
    PrivateDevices = true;
    NoNewPrivileges = true;
    CapabilityBoundingSet = "";
    RestrictNamespaces = true;
    ProtectKernelTunables = true;
    ProtectKernelModules = true;
    ProtectControlGroups = true;
    LockPersonality = true;
    InaccessiblePaths = [ "-/run/postgresql" ];
  };

  unitServiceConfig = {
    User = cfg.user;
    Group = cfg.user;
    LoadCredential = [
      "s3-access-key:${cfg.s3.accessKeyFile}"
      "s3-secret-key:${cfg.s3.secretKeyFile}"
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

  # systemd-run expands no %d, so the paths of the credentials are written out.
  restoredCommand =
    let
      unit = "xotero-restored";
      credentials = "/run/credentials/${unit}.service";
      environment = unitEnvironment // {
        XOTERO_S3_ACCESS_KEY_FILE = "${credentials}/s3-access-key";
        XOTERO_S3_SECRET_KEY_FILE = "${credentials}/s3-secret-key";
      };
      settings =
        lib.concatLists (
          lib.mapAttrsToList (
            name: value:
            map (item: "--property=${name}=${if lib.isBool item then lib.boolToString item else item}") (
              lib.toList value
            )
          ) unitServiceConfig
        )
        ++ lib.mapAttrsToList (name: value: "--setenv=${name}=${value}") environment;
    in
    pkgs.writeShellScriptBin unit ''
      exec ${lib.getExe' config.systemd.package "systemd-run"} --unit=${unit} \
        --pty --pipe --wait --collect --quiet ${lib.escapeShellArgs settings} \
        -- ${lib.escapeShellArg (lib.getExe cfg.package)} restored "$@"
    '';
in
{
  options.services.xotero = {
    enable = lib.mkEnableOption "the xotero server";
    translationServer = {
      enable = lib.mkEnableOption ''
        the two translation processes: one that looks up identifiers and
        reaches the internet, and one that converts and exports files and has
        no network. Without them the routes for lookup, conversion and export
        answer 503
      '';
      timeoutSeconds = lib.mkOption {
        type = lib.types.nullOr lib.types.ints.positive;
        default = null;
        description = "Seconds xotero waits for the whole answer of a translation process before it answers 504. Null uses the server default of 30.";
      };
    };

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

    publicUrl = lib.mkOption {
      type = lib.types.addCheck lib.types.str (value: httpUrlSuffix value != null) // {
        description = "absolute HTTP or HTTPS URL with a valid host and optional port, without credentials";
      };
      example = "https://xotero.example.org";
      description = ''
        Client-facing base URL (the reverse-proxy address). No trailing slash.
        The Rust server validates the URI and normalizes its origin at startup.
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
        page at /v1/auth/authorize. A UI receives the authorization code
        only at a redirect URI on one of these origins. The default lists
        none, so no UI receives a session until it is listed.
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

    memoryBytes = lib.mkOption {
      type = lib.types.nullOr lib.types.ints.positive;
      default = null;
      example = 1073741824;
      description = ''
        Bytes of resident memory that the server stays below. Each request
        takes the measured memory of its kind of work from this total and
        waits in turns by account while too little is free. The server refuses
        to start, and names the numbers, when the total does not hold the idle
        server, every connection of the pool and the largest request. The
        translation processes and PostgreSQL are not part of it. Null uses the
        server default of 512 MiB.
      '';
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

    uploadTimeout = lib.mkOption {
      type = lib.types.ints.positive;
      default = 300;
      description = "Seconds the collector waits for the delete of one retired blob.";
    };
    sendStallTimeoutSeconds = lib.mkOption {
      type = lib.types.ints.positive;
      default = 300;
      description = "Seconds a connection may accept no response bytes before xotero closes it.";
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
        };
      };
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
        assertion = cfg.createLocalDatabase -> lib.elem cfg.user config.services.postgresql.ensureDatabases;
        message = "services.xotero.createLocalDatabase requires a database named ${cfg.user} in services.postgresql.ensureDatabases. Set createLocalDatabase to false for a separately managed database and role.";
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

    environment.systemPackages = [ restoredCommand ];

    systemd.services.xotero = {
      description = "xotero server";
      wantedBy = [ "multi-user.target" ];
      after = [
        "network.target"
      ]
      ++ localDatabaseUnits
      ++ translationSockets;
      wants = translationSockets;
      requires = localDatabaseUnits;
      environment = unitEnvironment;

      serviceConfig = unitServiceConfig // {
        ExecStart = "${utils.escapeSystemdExecArg (lib.getExe cfg.package)} serve";
        Restart = "on-failure";
        RestartPreventExitStatus = [ 78 ];
        LimitNOFILE = 1024;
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

    systemd.sockets.xotero-translation-lookup = lib.mkIf cfg.translationServer.enable {
      description = "Socket of the xotero translation process for lookups";
      wantedBy = [ "sockets.target" ];
      socketConfig = {
        ListenStream = translationLookupSocket;
        SocketUser = cfg.user;
        SocketMode = "0600";
      };
    };

    systemd.services.xotero-translation-lookup = lib.mkIf cfg.translationServer.enable {
      description = "xotero translation process for lookups";
      after = [ "network.target" ];
      environment = translationEnvironment;
      serviceConfig = translationServiceConfig // {
        IPAddressDeny = [
          "localhost"
          "link-local"
          "multicast"
          "10.0.0.0/8"
          "172.16.0.0/12"
          "192.168.0.0/16"
          "100.64.0.0/10"
          "fc00::/7"
        ];
        RestrictAddressFamilies = [
          "AF_INET"
          "AF_INET6"
          "AF_UNIX"
        ];
      };
    };

    systemd.sockets.xotero-translation-files = lib.mkIf cfg.translationServer.enable {
      description = "Socket of the xotero translation process for files";
      wantedBy = [ "sockets.target" ];
      socketConfig = {
        ListenStream = translationFilesSocket;
        SocketUser = cfg.user;
        SocketMode = "0600";
      };
    };

    systemd.services.xotero-translation-files = lib.mkIf cfg.translationServer.enable {
      description = "xotero translation process for files";
      environment = translationEnvironment;
      serviceConfig = translationServiceConfig // {
        PrivateNetwork = true;
        MemoryMax = "1G";
        IPAddressDeny = "any";
        InaccessiblePaths = translationServiceConfig.InaccessiblePaths ++ [
          "-/run/nscd"
          "-/run/systemd/resolve"
        ];
        RestrictAddressFamilies = [ "AF_UNIX" ];
      };
    };
  };
}
