{ pkgs, xotero }:

xotero.overrideAttrs (old: {
  pname = "xotero-clippy";
  nativeBuildInputs = old.nativeBuildInputs ++ [ pkgs.clippy ];
  buildPhase = ''
    runHook preBuild
    cargo clippy --offline --all-targets --all-features -- -D warnings
    runHook postBuild
  '';
  doCheck = false;
  installPhase = "touch $out";
})
