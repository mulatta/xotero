{
  lib,
  runCommand,
  makeWrapper,
  curl,
  nodejs,
  postgresql,
  rustfs,
  translation-server,
  util-linux,
  xotero,
  xotero-client,
}:

let
  root = ../..;
  src = lib.fileset.toSource {
    inherit root;
    fileset = lib.fileset.unions [
      ./demo.ts
      ./front.ts
      ./paper.ts
      ./seed.ts
      (root + "/client/headers.json")
      (root + "/client/package.json")
      (root + "/client/src/api/brand.ts")
      (root + "/client/src/api/call.ts")
      (root + "/client/src/api/generated.ts")
      (root + "/client/src/reader/marks.ts")
      (root + "/client/src/reader/position.ts")
      (root + "/client/test/pdf.ts")
    ];
  };
in
runCommand "xotero-demo"
  {
    nativeBuildInputs = [ makeWrapper ];
    meta = {
      description = "xotero with made-up data on one machine";
      mainProgram = "xotero-demo";
      license = lib.licenses.mit;
      platforms = lib.platforms.linux;
      maintainers = [ lib.maintainers.mulatta ];
    };
  }
  ''
    makeWrapper ${lib.getExe nodejs} "$out/bin/xotero-demo" \
      --add-flags ${src}/nix/demo/demo.ts \
      --set XOTERO_CLIENT ${xotero-client} \
      --prefix PATH : ${
        lib.makeBinPath [
          curl
          postgresql
          rustfs
          translation-server
          util-linux
          xotero
        ]
      }
  ''
