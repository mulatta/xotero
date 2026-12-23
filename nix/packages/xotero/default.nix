{
  lib,
  rustPlatform,
  cacert,
}:

rustPlatform.buildRustPackage {
  pname = "xotero";
  version = "0.1.0";

  src = lib.fileset.toSource {
    root = ../../..;
    fileset = lib.fileset.unions [
      ../../../Cargo.lock
      ../../../Cargo.toml
      ../../../client/src/api/generated.ts
      ../../../integration/Cargo.toml
      ../../../xotero/Cargo.toml
      ../../../xotero/migrations
      ../../../xotero/src
    ];
  };
  cargoLock.lockFile = ../../../Cargo.lock;

  postPatch = ''
    patch -d "$cargoDepsCopy/rust-s3-0.38.0" -p1 < ${../../patches/rust-s3-multipart-query-space.patch}
  '';

  buildAndTestSubdir = "xotero";

  preCheck = ''
    export SSL_CERT_FILE=${cacert}/etc/ssl/certs/ca-bundle.crt
  '';

  meta = {
    description = "Server of the xotero reference manager";
    mainProgram = "xotero";
    license = lib.licenses.mit;
    platforms = lib.platforms.unix;
    maintainers = [ lib.maintainers.mulatta ];
  };
}
