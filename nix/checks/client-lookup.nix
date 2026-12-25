{
  pkgs,
  translation-server,
  trial,
  xotero-client,
}:

pkgs.lib.genAttrs' [ "chromium" "firefox" ] (
  browser:
  pkgs.lib.nameValuePair "client-lookup-${browser}" (
    trial.overrideAttrs (old: {
      pname = "xotero-client-lookup-${browser}";
      nativeBuildInputs = old.nativeBuildInputs ++ [ pkgs.openssl ];
      TRANSLATION_SERVER = pkgs.lib.getExe translation-server;
      buildPhase = ''
        runHook preBuild
        export HOME=$TMPDIR
        cp -r ${../../client/trial} trial
        # Other builds slow each sync of the disk under the build directory. /dev/shm is in memory.
        export TMPDIR=/dev/shm
        node trial/lookup.ts --browser=${browser} --client=${xotero-client} --out "$out"
        runHook postBuild
      '';
      installPhase = "test -s \"$out/result.txt\"";
    })
  )
)
