{
  pkgs,
  formatter,
}:
pkgs.mkShell {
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
