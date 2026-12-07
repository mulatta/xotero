{
  inputs,
  pkgs,
  environmentFileName ? "rustfs-secrets.env",
  accessKey ? "rustfsadmin",
  secretKey ? "rustfsadmin",
}:

{
  enable = true;
  package = inputs.rustfs.packages.${pkgs.stdenv.hostPlatform.system}.rustfs;
  environmentFile = toString (
    pkgs.writeText environmentFileName ''
      RUSTFS_ACCESS_KEY=${accessKey}
      RUSTFS_SECRET_KEY=${secretKey}
    ''
  );
}
