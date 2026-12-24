{
  pkgs,
  trial,
  xotero-client,
}:

pkgs.lib.genAttrs' [ "chromium" "firefox" ] (
  browser:
  pkgs.lib.nameValuePair "client-frame-${browser}" (
    trial.overrideAttrs (old: {
      pname = "xotero-client-frame-${browser}";
      nativeBuildInputs = old.nativeBuildInputs ++ [ pkgs.openssl ];
      buildPhase = ''
        runHook preBuild
        export HOME=$TMPDIR
        cp -r ${../../client/trial} trial
        node trial/frame.ts --browser=${browser} --client=${xotero-client} --out "$out"
        runHook postBuild
      '';
      installPhase = "test -s \"$out/result.txt\"";
    })
  )
)
