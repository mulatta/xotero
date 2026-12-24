{
  inputs,
  pkgs,
  xotero,
  xotero-client,
}:

let
  inherit (pkgs) lib;
  inherit (inputs.rustfs.packages.${pkgs.stdenv.hostPlatform.system}) rustfs;
  restore = "--scenario=restore";
in
lib.mapAttrs'
  (
    name: runs:
    lib.nameValuePair "client-${name}" (
      xotero-client.overrideAttrs (old: {
        pname = "xotero-client-${name}";
        nativeBuildInputs = old.nativeBuildInputs ++ [
          rustfs
          pkgs.biome
          pkgs.postgresql
          xotero
        ];

        PLAYWRIGHT_DRIVER = pkgs.playwright-driver;
        PLAYWRIGHT_BROWSERS_PATH = pkgs.playwright-driver.browsers.override {
          withWebkit = false;
          withFfmpeg = false;
        };
        FONTCONFIG_FILE = pkgs.makeFontsConf { fontDirectories = [ pkgs.dejavu_fonts ]; };
        buildPhase = ''
          runHook preBuild
          export HOME=$TMPDIR
          cp -r ${../../client/trial} trial
          npx tsc -p trial
          npm run lint
          npx vitest run trial
          # Other builds slow each sync of the disk under the build directory. /dev/shm is in memory.
          export TMPDIR=/dev/shm
          pids=()
          ${lib.concatMapStringsSep "\n" (arguments: ''
            node trial/run.ts --out "$out" ${lib.escapeShellArgs arguments} &
            pids+=($!)
          '') runs}
          for pid in "''${pids[@]}"; do
            wait "$pid"
          done
          runHook postBuild
        '';
        doCheck = false;
        installPhase = "rm \"$out\"/*/end.json";
      })
    )
  )
  {
    faults-chromium = [
      [
        "--browser=chromium"
        "--seed=1"
        "--seed=2"
      ]
    ];
    faults-firefox = [
      [
        "--browser=firefox"
        "--seed=1"
        "--seed=2"
      ]
    ];
    faults-variants = [
      [ "--variant=forgets outcomes" ]
      [ "--variant=checks no base" ]
    ];
    restore-chromium = [
      [
        restore
        "--browser=chromium"
        "--seed=2"
        "--seed=3"
      ]
    ];
    restore-firefox = [
      [
        restore
        "--browser=firefox"
        "--seed=2"
        "--seed=3"
      ]
    ];
    restore-variants = [
      [
        restore
        "--variant=keeps the old epoch"
      ]
    ];
  }
