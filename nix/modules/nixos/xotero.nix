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

  httpsOriginType = lib.types.addCheck lib.types.str httpsOrigin // {
    description = "HTTPS origin without credentials, path, query or fragment";
  };

  # The origin of a URL as a browser writes it. A content security policy cannot name an IPv6 address.
  originOf =
    url:
    let
      match = builtins.match "(https?)://([a-z0-9._-]+)(:[0-9]+)?([/?#].*)?" (lib.toLower url);
      at = builtins.elemAt (lib.defaultTo [ "" "" null ] match);
      scheme = at 0;
      host = at 1;
      isDefaultPort = lib.elem "${scheme}${toString (at 2)}" [
        "http"
        "https"
        "http:80"
        "https:443"
      ];
      port = if isDefaultPort then "" else toString (at 2);
    in
    {
      inherit host port;
      url = "${scheme}://${host}${port}";
      isForBrowsers = scheme == "https" || (scheme == "http" && (host == "localhost" || loopbackIp host));
    };

  clientOrigin = originOf cfg.client.origin;
  apiOrigin = originOf cfg.publicUrl;
  bucketOrigin = originOf (
    if cfg.s3.pathStyle then
      cfg.s3.endpoint
    else
      lib.replaceStrings [ "://" ] [ "://${cfg.s3.bucket}." ] cfg.s3.endpoint
  );

  clientFiles = pkgs.symlinkJoin {
    name = "xotero-client-site";
    paths = [
      cfg.client.package
      (pkgs.writeTextDir "config.json" (builtins.toJSON { api = apiOrigin.url; }))
    ];
  };

  virtualHosts = config.services.nginx.virtualHosts;

  isListenedOn =
    origin:
    let
      inherit (config.services) nginx;
      listed = virtualHosts.${origin.host}.listen;
      ports =
        if listed != [ ] then
          map (listen: listen.port) listed
        else
          [
            nginx.defaultHTTPListenPort
            nginx.defaultSSLListenPort
          ]
          ++ map (listen: listen.port) nginx.defaultListen;
      isXoteroItself = lib.hasPrefix "http://" origin.url && lib.hasSuffix origin.port cfg.bind;
    in
    origin.port == "" || lib.elem origin.port (map (port: ":${toString port}") ports) || isXoteroItself;

  directives =
    text:
    lib.concatMap (
      line:
      lib.concatMap (
        statement: lib.defaultTo [ ] (builtins.match "[[:space:]]*([a-z_]+)[[:space:]].*" statement)
      ) (lib.splitString ";" (lib.head (lib.splitString "#" line)))
    ) (lib.splitString "\n" text);

  apiRules = ''
    client_max_body_size 16m;
    proxy_request_buffering on;
    ${lib.optionalString (cfg.translationServer.timeoutSeconds != null)
      "proxy_read_timeout ${toString (60 + cfg.translationServer.timeoutSeconds)}s;"
    }
  '';
  # nginx answers a range outside the file with 416 and the headers of the file, so it gets no ranges.
  clientRules = ''
    max_ranges 0;
    gzip on;
    gzip_comp_level 6;
    gzip_vary on;
    gzip_types text/css text/javascript application/wasm image/svg+xml;
  '';

  addHeaders =
    parameter: headers:
    lib.concatStrings (
      lib.mapAttrsToList (name: value: ''
        add_header ${name} "${
          lib.replaceStrings [ "{api}" "{bucket}" ] [ apiOrigin.url bucketOrigin.url ] value
        }"${parameter};
      '') headers
    );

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
      type = lib.types.listOf httpsOriginType;
      default = [ ];
      example = [ "https://library.example.org" ];
      description = ''
        HTTPS origins of the UIs that may receive a session through the login
        page at /v1/auth/authorize. A UI receives the authorization code
        only at a redirect URI on one of these origins. The default lists
        none, so no UI receives a session until it is listed.
      '';
    };

    client = {
      enable = lib.mkEnableOption ''
        the client. nginx then serves its files at client.origin and the API at
        publicUrl, on two virtual hosts named after their host names. Add the
        certificates to these virtual hosts. The firewall stays as it is'';
      origin = lib.mkOption {
        type = httpsOriginType;
        example = "https://library.example.org";
        description = ''
          HTTPS origin of the client. It needs a host name of its own, which
          serves nothing else. The module adds it to uiOrigins. If it names a
          port, set listen of its virtual host to that port.
        '';
      };
      package = lib.mkOption {
        type = lib.types.package;
        default = pkgs.xotero-client;
        defaultText = lib.literalExpression "pkgs.xotero-client";
        description = "The files of the client (from xotero's overlay), with the headers of their answers in passthru.headers.";
      };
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
      description = "S3-compatible object storage for attachment bytes. It must take uploads with a signed form.";
      type = lib.types.submodule {
        options = {
          endpoint = lib.mkOption {
            type = lib.types.str;
            example = "https://s3.example.org";
            description = "S3 endpoint URL. The server and the browsers of its users both connect to this address.";
          };
          region = lib.mkOption {
            type = lib.types.str;
            default = "auto";
            description = "S3 region (R2 ignores it).";
          };
          bucket = lib.mkOption {
            type = lib.types.str;
            default = "xotero";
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
    ]
    ++ lib.optionals cfg.client.enable (
      [
        {
          assertion =
            !lib.elem clientOrigin.host [
              ""
              apiOrigin.host
            ];
          message = "services.xotero.client.origin needs a host name of its own, which is not that of publicUrl and not an IPv6 address. nginx tells the client and the API apart by this name.";
        }
        {
          assertion = lib.elem (httpUrlSuffix cfg.publicUrl) [
            ""
            "/"
          ];
          message = "services.xotero.publicUrl must have no path when the client is enabled, because the client calls the API at the root of its origin.";
        }
      ]
      ++
        lib.mapAttrsToList
          (setting: origin: {
            assertion = origin.isForBrowsers;
            message = "services.xotero.${setting} must be an https:// URL when the client is enabled, or an http:// URL of localhost or of 127.0.0.0/8, and its host must not be an IPv6 address. The browser blocks every other address for the page of the client.";
          })
          {
            publicUrl = apiOrigin;
            "s3.endpoint" = bucketOrigin;
          }
      ++
        lib.mapAttrsToList
          (setting: origin: {
            assertion = isListenedOn origin;
            message = "services.xotero.${setting} names the port ${lib.removePrefix ":" origin.port}, but nginx does not listen on it. Add the port to services.nginx.virtualHosts.\"${origin.host}\".listen.";
          })
          {
            publicUrl = apiOrigin;
            "client.origin" = clientOrigin;
          }
      ++
        lib.mapAttrsToList
          (
            place:
            { ours, all }:
            let
              repeated = lib.filter (name: lib.count (other: other == name) (directives all) > 1) (
                directives ours
              );
            in
            {
              assertion = repeated == [ ];
              message = "services.xotero.client sets ${lib.concatStringsSep " and " repeated} for services.nginx.virtualHosts.${place}. Remove your own lines from its extraConfig, because nginx does not start when a directive is there twice.";
            }
          )
          {
            "\"${apiOrigin.host}\".locations.\"/\"" = {
              ours = "proxy_pass ;" + apiRules;
              all = "proxy_pass ;" + virtualHosts.${apiOrigin.host}.locations."/".extraConfig;
            };
            "\"${clientOrigin.host}\"" = {
              ours = clientRules;
              all = virtualHosts.${clientOrigin.host}.extraConfig;
            };
          }
    );

    services.xotero.uiOrigins = lib.mkIf cfg.client.enable [ clientOrigin.url ];

    services.nginx = lib.mkIf cfg.client.enable {
      enable = true;
      virtualHosts = lib.mkMerge [
        {
          ${apiOrigin.host}.locations."/" = {
            proxyPass = "http://${cfg.bind}";
            extraConfig = apiRules;
          };
        }
        {
          ${clientOrigin.host} = {
            root = clientFiles;
            extraConfig = ''
              ${addHeaders " always" cfg.client.package.headers.everywhere}
              ${clientRules}
            '';
            locations = {
              "/".tryFiles = "$uri @missing";
              "= /".tryFiles = "/index.html @missing";
              "@missing".return = 404;
            }
            // lib.mapAttrs (_: more: {
              tryFiles = "$uri @missing";
              # nginx drops the headers of the server where a location adds one. An error must not carry a header of "below".
              extraConfig =
                addHeaders " always" (lib.removeAttrs cfg.client.package.headers.everywhere (lib.attrNames more))
                + addHeaders "" more;
            }) cfg.client.package.headers.below;
          };
        }
      ];
    };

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
