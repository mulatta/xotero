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

  src = lib.fileset.toSource {
    root = ../../..;
    fileset = lib.fileset.unions [
      ../../../Cargo.lock
      ../../../Cargo.toml
      ../../../contracts/data/write-validation.json
      ../../../integration/Cargo.toml
      ../../../xotero/Cargo.toml
      ../../../xotero/migrations
      ../../../xotero/src
      ../../../xotero-model/Cargo.toml
      ../../../xotero-model/build.rs
      ../../../xotero-model/schema.snapshot
      ../../../xotero-model/src
    ];
  };
  cargoLock.lockFile = ../../../Cargo.lock;

  postPatch = ''
    patch -d "$cargoDepsCopy/rust-s3-0.38.0" -p1 < ${../../patches/rust-s3-multipart-query-space.patch}
  '';

  buildAndTestSubdir = "xotero";
  cargoTestFlags = [
    "--package"
    "xotero"
    "--package"
    "xotero-model"
  ];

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
