{ inputs, pkgs }:

let
  inherit (pkgs) lib;
  s3AccessKey = "rustfsadmin";
  s3SecretKey = "rustfsadmin";
  kdfKey = "0123456789abcdef0123456789abcdef";
in
{
  inherit kdfKey;
  loginKdfKeyFile = pkgs.writeText "xotero-login-kdf-key" kdfKey;

  s3 = {
    endpoint = "http://127.0.0.1:9000";
    accessKeyFile = pkgs.writeText "xotero-s3-access" s3AccessKey;
    secretKeyFile = pkgs.writeText "xotero-s3-secret" s3SecretKey;
  };

  rustfs =
    {
      accessKey ? s3AccessKey,
      secretKey ? s3SecretKey,
    }:
    {
      enable = true;
      package = inputs.rustfs.packages.${pkgs.stdenv.hostPlatform.system}.rustfs;
      environmentFile = toString (
        pkgs.writeText "rustfs-secrets.env" ''
          RUSTFS_ACCESS_KEY=${accessKey}
          RUSTFS_SECRET_KEY=${secretKey}
        ''
      );
    };

  xoteroLocations =
    {
      upstream,
      issuer,
      subject,
    }:
    {
      "= /xotero/web/stream" = {
        proxyPass = upstream;
        proxyWebsockets = true;
      };
      "= /xotero/web/session" = {
        proxyPass = upstream;
        extraConfig = ''
          proxy_set_header Authorization "";
          proxy_set_header X-Xotero-OIDC-Issuer ${issuer};
          proxy_set_header X-Xotero-OIDC-Subject ${subject};
        '';
      };
      "/xotero/groups/" = {
        proxyPass = upstream;
        extraConfig = ''
          proxy_set_header Authorization "";
          proxy_set_header X-Xotero-OIDC-Issuer "";
          proxy_set_header X-Xotero-OIDC-Subject "";
        '';
      };
      "/xotero/web/" = {
        proxyPass = upstream;
        extraConfig = ''
          proxy_set_header X-Xotero-OIDC-Issuer "";
          proxy_set_header X-Xotero-OIDC-Subject "";
        '';
      };
    };

  bucketCors = origins: {
    CORSRules = [
      {
        AllowedOrigins = origins;
        AllowedMethods = [
          "GET"
          "POST"
        ];
        AllowedHeaders = [
          "Range"
          "Content-Type"
        ];
        ExposeHeaders = [ "Content-Range" ];
      }
    ];
  };

  awsClient = {
    # Stock CLI uploads otherwise add checksum trailers the tests do not exercise.
    environment.etc."aws-config".text = ''
      [default]
      endpoint_url = http://localhost:9000
      region = us-east-1
      aws_access_key_id = ${s3AccessKey}
      aws_secret_access_key = ${s3SecretKey}
      request_checksum_calculation = when_required
      response_checksum_validation = when_required
      s3 =
        addressing_style = path
    '';
    environment.variables.AWS_CONFIG_FILE = "/etc/aws-config";
    environment.systemPackages = [ pkgs.awscli2 ];
  };

  seedServiceIdentity =
    {
      userId ? 1,
      username ? "xotero",
      displayName ? "xotero",
      subject ? "owner-subject",
    }:
    { config, ... }:
    let
      cfg = config.services.xotero;
      sqlString = value: "'${lib.replaceStrings [ "'" ] [ "''" ] value}'";
      seed = pkgs.writeText "xotero-fixture-identity.sql" ''
        insert into users (id, username, display_name)
            values (${toString userId}, ${sqlString username}, ${sqlString displayName});
        insert into library (kind) values ('personal');
        insert into personal_libraries (user_id, library_id) values (${toString userId}, 1);
        insert into external_identities (issuer, subject, user_id)
            values ('https://id.example.test', ${sqlString subject}, ${toString userId});
        insert into instance_admins (user_id) values (${toString userId});
        insert into bootstrap_state (name) values ('identity'), ('instance-admin');
        select setval(pg_get_serial_sequence('users', 'id'), ${toString userId});
      '';
    in
    {
      systemd.services.xotero-seed-fixture = {
        requiredBy = [ "xotero.service" ];
        before = [ "xotero.service" ];
        after = [ "postgresql-setup.service" ];
        requires = [ "postgresql-setup.service" ];
        environment.XOTERO_DATABASE_URL = cfg.database;
        serviceConfig = {
          User = cfg.user;
          Type = "oneshot";
          RemainAfterExit = true;
        };
        script = ''
          ${lib.getExe cfg.package} migrate
          ${lib.getExe' pkgs.postgresql "psql"} "$XOTERO_DATABASE_URL" \
            -X --set=ON_ERROR_STOP=1 --single-transaction --file=${seed}
        '';
      };
    };
}
