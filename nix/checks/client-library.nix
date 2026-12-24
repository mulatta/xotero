{
  pkgs,
  trial,
  xotero-client,
}:

pkgs.lib.genAttrs' [ "chromium" "firefox" ] (
  browser:
  pkgs.lib.nameValuePair "client-library-${browser}" (
    trial.overrideAttrs (old: {
      pname = "xotero-client-library-${browser}";
      nativeBuildInputs = old.nativeBuildInputs ++ [ pkgs.openssl ];
      buildPhase = ''
        runHook preBuild
        export HOME=$TMPDIR
        cp -r ${../../client/trial} trial
        # Other builds slow each sync of the disk under the build directory. /dev/shm is in memory.
        export TMPDIR=/dev/shm
        node trial/library.ts --browser=${browser} --client=${xotero-client} --out "$out"
        runHook postBuild
      '';
      installPhase = "test -s \"$out/result.txt\"";
    })
  )
)
