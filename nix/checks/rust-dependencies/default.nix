{
  inputs,
  pkgs,
  xotero,
}:

xotero.overrideAttrs (old: {
  pname = "xotero-rust-dependencies";
  nativeBuildInputs = old.nativeBuildInputs ++ [ pkgs.cargo-deny ];
  buildPhase = ''
    runHook preBuild
    export CARGO_HOME=$TMPDIR/cargo-home
    # cargo-deny 0.20 reads the database only from this name, which it derives from the URL, and asks for the time of a fetch.
    database=$CARGO_HOME/advisory-dbs/advisory-db-3157b0e258782691
    mkdir -p "$database/.git"
    ln -s ${inputs.advisory-db}/crates "$database/crates"
    touch "$database/.git/FETCH_HEAD"
    deny() {
      cargo deny --offline --config ${../../../deny.toml} check "$@"
    }
    deny advisories licenses
    cp -r ${./refused} "$TMPDIR/refused"
    chmod -R u+w "$TMPDIR/refused"
    cd "$TMPDIR/refused"
    mkdir .cargo
    cat > .cargo/config.toml <<EOF
    [source.crates-io]
    replace-with = "vendored"
    [source.vendored]
    directory = "${pkgs.rustPlatform.importCargoLock { lockFile = ./refused/Cargo.lock; }}"
    EOF
    if deny advisories > advisories.log 2>&1; then
      cat advisories.log
      exit 1
    fi
    grep -F 'RUSTSEC-2021-0003' advisories.log
    if deny licenses > licenses.log 2>&1; then
      cat licenses.log
      exit 1
    fi
    grep -F 'GPL-3.0-only' licenses.log
    runHook postBuild
  '';
  doCheck = false;
  installPhase = "touch $out";
})
