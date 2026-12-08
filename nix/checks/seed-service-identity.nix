{
  userId ? 1,
  username ? "xotero",
  displayName ? "xotero",
  subject ? "owner-subject",
}:
{
  config,
  lib,
  pkgs,
  ...
}:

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
}
