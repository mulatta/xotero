{
  lib,
  pkgs,
  demo,
  trial,
  xotero-client,
}:

let
  root = ../..;
in
xotero-client.overrideAttrs (old: {
  pname = "xotero-demo-check";
  src = lib.fileset.toSource {
    inherit root;
    fileset = lib.fileset.unions (
      [
        xotero-client.files
        (root + "/client/biome.json")
        (root + "/client/src/core/pure.grit")
        (root + "/nix/demo/tsconfig.json")
      ]
      ++ import ./imports.nix { inherit lib; } [
        (root + "/nix/demo/check.ts")
        (root + "/nix/demo/demo.ts")
      ]
    );
  };
  sourceRoot = "source/client";
  nativeBuildInputs = old.nativeBuildInputs ++ [
    demo
    pkgs.biome
  ];
  inherit (trial) FONTCONFIG_FILE PLAYWRIGHT_BROWSERS_PATH PLAYWRIGHT_DRIVER;
  buildPhase = ''
    runHook preBuild
    export HOME=$TMPDIR
    npx tsc -p ../nix/demo
    biome lint --config-path . --error-on-warnings ../nix/demo
    # Other builds slow each sync of the disk under the build directory. /dev/shm is in memory.
    export TMPDIR=/dev/shm
    mkdir -p "$out"
    node ../nix/demo/check.ts --pictures "$out" 2>&1 | tee "$out/result.txt"
    runHook postBuild
  '';
  installPhase = "grep -q '^right: a killed demo' \"$out/result.txt\"";
})
