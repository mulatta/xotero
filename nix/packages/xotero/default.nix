{
  lib,
  rustPlatform,
  cacert,
  xdelta,
  zotero-schema,
}:

rustPlatform.buildRustPackage {
  pname = "xotero";
  version = "0.1.0";

  src = ../../..;
  cargoLock.lockFile = ../../../Cargo.lock;

  postPatch = ''
    patch -d "$cargoDepsCopy/rust-s3-0.38.0" -p1 < ${../../patches/rust-s3-multipart-query-space.patch}
  '';

  buildAndTestSubdir = "xotero";

  # Embedded at compile time so the served schema always matches the binary.
  XOTERO_SCHEMA = "${zotero-schema}/schema.json";
  XOTERO_XDELTA3 = "${xdelta}/bin/xdelta3";

  preCheck = ''
    export SSL_CERT_FILE=${cacert}/etc/ssl/certs/ca-bundle.crt
  '';

  meta = {
    description = "Self-hosted Zotero Web API v3 sync server";
    mainProgram = "xotero";
    license = lib.licenses.mit;
    platforms = lib.platforms.unix;
    maintainers = [ lib.maintainers.mulatta ];
  };
}
