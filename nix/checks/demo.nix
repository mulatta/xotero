{
  pkgs,
  demo,
  trial,
  xotero-client,
}:

xotero-client.overrideAttrs (old: {
  pname = "xotero-demo-check";
  nativeBuildInputs = old.nativeBuildInputs ++ [
    demo
    pkgs.biome
  ];
  inherit (trial) FONTCONFIG_FILE PLAYWRIGHT_BROWSERS_PATH PLAYWRIGHT_DRIVER;
  buildPhase = ''
    runHook preBuild
    export HOME=$TMPDIR
    mkdir -p ../tree/nix
    ln -s "$PWD" ../tree/client
    cp -r ${../demo} ../tree/nix/demo
    npx tsc -p ../tree/nix/demo
    biome lint --config-path . --error-on-warnings ../tree/nix/demo
    # Other builds slow each sync of the disk under the build directory. /dev/shm is in memory.
    export TMPDIR=/dev/shm
    mkdir -p "$out"
    node ../tree/nix/demo/check.ts --pictures "$out" 2>&1 | tee "$out/result.txt"
    runHook postBuild
  '';
  doCheck = false;
  installPhase = "grep -q '^right: a killed demo' \"$out/result.txt\"";
})
