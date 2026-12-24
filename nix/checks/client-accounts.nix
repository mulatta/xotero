{ pkgs, trial }:

pkgs.lib.mapAttrs'
  (
    name: arguments:
    pkgs.lib.nameValuePair "client-accounts-${name}" (
      trial.overrideAttrs (old: {
        pname = "xotero-client-accounts-${name}";
        nativeBuildInputs = old.nativeBuildInputs ++ [ pkgs.openssl ];
        buildPhase = ''
          runHook preBuild
          export HOME=$TMPDIR
          cp -r ${../../client/trial} trial
          # Other builds slow each sync of the disk under the build directory. /dev/shm is in memory.
          export TMPDIR=/dev/shm
          node trial/accounts.ts --out "$out" ${pkgs.lib.escapeShellArgs arguments}
          runHook postBuild
        '';
        installPhase = "test -d \"$out\"";
      })
    )
  )
  {
    chromium = [ "--browser=chromium" ];
    firefox = [ "--browser=firefox" ];
  }
