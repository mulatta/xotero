{
  pkgs,
  formatter,
  zotero-schema,
}:
pkgs.mkShell {
  XOTERO_SCHEMA = "${zotero-schema}/schema.json";
  XOTERO_XDELTA3 = "${pkgs.xdelta}/bin/xdelta3";
  packages = [
    pkgs.cargo
    pkgs.rustc
    pkgs.rustfmt
    pkgs.clippy
    pkgs.postgresql_16
    pkgs.quint
    pkgs.sqlx-cli

    formatter
  ];
}
