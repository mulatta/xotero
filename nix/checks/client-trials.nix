{
  inputs,
  pkgs,
  translation-server,
  xotero,
  xotero-client,
}:

let
  inherit (pkgs) lib;
  inherit (inputs.rustfs.packages.${pkgs.stdenv.hostPlatform.system}) rustfs;
  root = ../../client;
  importsOf = import ./imports.nix { inherit lib; };

  check =
    name:
    {
      files,
      runs,
      installPhase ? "test -s \"$out/result.txt\"",
      more ? { },
    }:
    xotero-client.overrideAttrs (
      old:
      {
        pname = "xotero-client-${name}";
        src = lib.fileset.toSource {
          inherit root;
          fileset = lib.fileset.unions (
            [
              xotero-client.files
              (root + "/trial/tsconfig.json")
            ]
            ++ importsOf (map (file: root + "/trial/${file}") files)
          );
        };
        nativeBuildInputs = old.nativeBuildInputs ++ [
          rustfs
          pkgs.openssl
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
          # Other builds slow each sync of the disk under the build directory. /dev/shm is in memory.
          export TMPDIR=/dev/shm
          pids=()
          ${lib.concatMapStringsSep "\n" (arguments: ''
            node trial/${lib.head files} --out "$out" ${lib.escapeShellArgs arguments} &
            pids+=($!)
          '') runs}
          for pid in "''${pids[@]}"; do
            wait "$pid"
          done
          runHook postBuild
        '';
        inherit installPhase;
      }
      // more
    );

  inBothBrowsers =
    name: arguments: more:
    lib.genAttrs' [ "chromium" "firefox" ] (
      browser:
      lib.nameValuePair "${name}-${browser}" {
        files = [ "${name}.ts" ];
        runs = [ ([ "--browser=${browser}" ] ++ arguments) ];
        inherit more;
      }
    );
  inParts =
    count: name: arguments: more:
    lib.concatMapAttrs (
      check: trial:
      lib.genAttrs' (lib.range 1 count) (
        part:
        lib.nameValuePair "${check}-${toString part}" (
          trial // { runs = map (run: run ++ [ "--part=${toString part}/${toString count}" ]) trial.runs; }
        )
      )
    ) (inBothBrowsers name arguments more);
  packaged = [ "--client=${xotero-client}" ];

  withoutRows = "rm \"$out\"/*/end.json";
  faults = runs: {
    files = [ "run.ts" ];
    installPhase = withoutRows;
    inherit runs;
  };
  restore = runs: {
    files = [
      "run.ts"
      "restore.ts"
    ];
    installPhase = withoutRows;
    runs = map (arguments: [ "--scenario=restore" ] ++ arguments) runs;
  };
in
lib.mapAttrs' (name: trial: lib.nameValuePair "client-${name}" (check name trial)) (
  inBothBrowsers "accounts" [ ] { }
  // inBothBrowsers "frame" packaged { }
  // inBothBrowsers "groups" packaged { }
  // inParts 3 "library" packaged { }
  // inBothBrowsers "lookup" packaged { TRANSLATION_SERVER = lib.getExe translation-server; }
  // inBothBrowsers "notes" packaged { }
  // inBothBrowsers "reader" [ ] { }
  // {
    faults-chromium = faults [
      [
        "--browser=chromium"
        "--seed=1"
        "--seed=2"
      ]
    ];
    faults-firefox = faults [
      [
        "--browser=firefox"
        "--seed=1"
        "--seed=2"
      ]
    ];
    faults-variants = faults [
      [ "--variant=forgets outcomes" ]
      [ "--variant=checks no base" ]
    ];
    restore-chromium = restore [
      [
        "--browser=chromium"
        "--seed=2"
        "--seed=3"
      ]
    ];
    restore-firefox = restore [
      [
        "--browser=firefox"
        "--seed=2"
        "--seed=3"
      ]
    ];
    restore-variants = restore [ [ "--variant=keeps the old epoch" ] ];
  }
)
