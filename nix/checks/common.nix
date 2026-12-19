{ inputs, pkgs }:

let
  inherit (pkgs) lib;
  s3AccessKey = "rustfsadmin";
  s3SecretKey = "rustfsadmin";
in
{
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
      username ? "xotero",
      displayName ? "xotero",
      subject ? "owner-subject",
    }:
    { config, ... }:
    let
      cfg = config.services.xotero;
      sqlString = value: "'${lib.replaceStrings [ "'" ] [ "''" ] value}'";
      seed = pkgs.writeText "xotero-fixture-identity.sql" ''
        with account as (
            insert into users (username, display_name)
                values (${sqlString username}, ${sqlString displayName}) returning id
        ), personal as (
            insert into library (kind) values ('personal') returning id
        ), owned as (
            insert into personal_libraries (user_id, library_id)
                select account.id, personal.id from account, personal
        ), identity as (
            insert into external_identities (issuer, subject, user_id)
                select 'https://id.example.test', ${sqlString subject}, id from account
        )
        insert into instance_admins (user_id) select id from account;
        insert into bootstrap_state (name) values ('identity'), ('instance-admin');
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
