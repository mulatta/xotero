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
      ../../../xotero/build.rs
      ../../../xotero/migrations
      ../../../xotero/src
    ];
  };
  cargoLock.lockFile = ../../../Cargo.lock;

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
