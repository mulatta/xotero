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
    pkgs.biome
    pkgs.nodejs
    pkgs.postgresql_16
    pkgs.quint
    pkgs.sqlx-cli

    formatter
  ];
}
