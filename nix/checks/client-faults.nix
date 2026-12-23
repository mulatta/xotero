{
  pkgs,
  xotero,
  xotero-client,
}:

let
  inherit (pkgs) lib;
in
lib.mapAttrs'
  (
    name: runs:
    lib.nameValuePair "client-faults-${name}" (
      xotero-client.overrideAttrs (old: {
        pname = "xotero-client-faults-${name}";
        nativeBuildInputs = old.nativeBuildInputs ++ [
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
    chromium = [
      [
        "--browser=chromium"
        "--seed=1"
        "--seed=2"
      ]
    ];
    firefox = [
      [
        "--browser=firefox"
        "--seed=1"
        "--seed=2"
      ]
    ];
    variants = [
      [ "--variant=forgets outcomes" ]
      [ "--variant=checks no base" ]
    ];
  }
