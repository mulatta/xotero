{ pkgs, trial }:

pkgs.lib.genAttrs' [ "chromium" "firefox" ] (
  browser:
  pkgs.lib.nameValuePair "client-reader-${browser}" (
    trial.overrideAttrs (old: {
      pname = "xotero-client-reader-${browser}";
      nativeBuildInputs = old.nativeBuildInputs ++ [ pkgs.openssl ];
      buildPhase = ''
        runHook preBuild
        export HOME=$TMPDIR
        cp -r ${../../client/trial} trial
        node trial/reader.ts --browser=${browser} --out "$out"
        runHook postBuild
      '';
      installPhase = "test -s \"$out/result.txt\"";
    })
  )
)
