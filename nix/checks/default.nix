{
  inputs,
  pkgs,
  xotero,
  formatting,
}:

let
  contractProofs = [
    ../../contracts
    ../../integration/tests
    ../../xotero-model/schema.snapshot
    ../../xotero-model/src/property.rs
    ../../xotero-model/src/validation.rs
    ./nixos-admin/web_admin.py
    ./nixos-exports/driver.py
    ./nixos-web-library/test.py
  ];
in
{
  inherit formatting;

  backend-only-closure =
    let
      closure = pkgs.closureInfo { rootPaths = [ xotero ]; };
    in
    pkgs.runCommand "xotero-backend-only-closure" { } ''
      if grep -E '^/nix/store/[0-9a-z]{32}-(web-library|chromium|redis|valkey|xotero-stream-relay|stream-relay)(-|$)' \
        ${closure}/store-paths; then
        exit 1
      fi
      cp ${closure}/store-paths "$out"
    '';

  api-contracts =
    pkgs.runCommand "xotero-api-contracts"
      {
        nativeBuildInputs = [
          (pkgs.python3.withPackages (p: [
            p.mypy
            p.pydantic
            p.pytest
            p.typer
          ]))
        ];
        src = pkgs.lib.fileset.toSource {
          root = ../..;
          fileset = pkgs.lib.fileset.unions contractProofs;
        };
      }
      ''
        cp -r "$src" source
        chmod -R u+w source
        cd source
        export PYTHONDONTWRITEBYTECODE=1
        python contracts/validate.py
        mypy contracts/models.py contracts/wire.py contracts/fixtures.py contracts/validate.py
        pytest -p no:cacheprovider contracts/test_validator.py contracts/test_wire.py -q
        mkdir -p "$out"
        cp contracts/data/*.json "$out/"
      '';

  quint = pkgs.runCommand "xotero-quint" { nativeBuildInputs = [ pkgs.quint ]; } ''
    cp -r ${../../spec} spec
    chmod -R u+w spec
    cd spec
    export HOME=$TMPDIR
    mkdir -p "$out"
    echo '{"workers":4,"maxHeap":"-Xmx1G"}' > "$TMPDIR/tlc.json"
    for model in *.qnt; do
      quint typecheck "$model"
    done
    witnesses="readHappened libraryWriteCommitted objectWriteCommitted unchangedWrite staleView versionBound"
    quint test versions_test.qnt --main versionsTestFixed --seed=1 --max-samples=100
    quint run versions.qnt --main versionsFixed --invariant=noLostUpdate \
      --witnesses $witnesses --seed=1 --max-steps=20 --max-samples=10000 > "$out/fixed-run.log" 2>&1 \
      || { cat "$out/fixed-run.log"; exit 1; }
    set -- $witnesses
    test "$(grep -c 'was witnessed in [1-9]' "$out/fixed-run.log")" -eq $# \
      || { grep -F 'was witnessed' "$out/fixed-run.log"; exit 1; }
    quint verify versions.qnt --main versionsFixed --invariant=noLostUpdate \
      --backend=tlc --tlc-config="$TMPDIR/tlc.json" > "$out/fixed-tlc.log" 2>&1 \
      || { cat "$out/fixed-tlc.log"; exit 1; }
    # quint exits 1 for a parse error too, so match the failure itself.
    for variant in NoPrecondition NoStamp; do
      quint run versions.qnt --main "versions$variant" --invariant=noLostUpdate \
        --seed=1 --max-steps=20 --max-samples=10000 > "$out/$variant-run.log" 2>&1 || true
      grep -qF '[violation]' "$out/$variant-run.log"
      quint verify versions.qnt --main "versions$variant" --invariant=noLostUpdate \
        --backend=tlc --tlc-config="$TMPDIR/tlc.json" > "$out/$variant-tlc.log" 2>&1 || true
      grep -qF 'found a counterexample' "$out/$variant-tlc.log"
      quint test versions_test.qnt --main "versionsTest$variant" \
        --seed=1 --max-samples=100 > "$out/$variant-test.log" 2>&1 || true
      grep -qF 'versions_test::staleObjectTest failed' "$out/$variant-test.log"
    done
    quint test uploads_test.qnt --main uploads_test --seed=1 --max-samples=100
    quint test uploads_test.qnt --main attach_test --seed=1 --max-samples=100
    witnesses="existsAnswered sharedObject latePostLanded objectDeleted retryLaterAnswered retryLaterWhileSending reuploadIssued staleDeletionLanded markCleared"
    quint run uploads.qnt --main uploadsDeleteMark --witnesses $witnesses \
      --seed=1 --max-steps=40 --max-samples=10000 > "$out/uploads-run.log" 2>&1 \
      || { cat "$out/uploads-run.log"; exit 1; }
    set -- $witnesses
    test "$(grep -c 'was witnessed in [1-9]' "$out/uploads-run.log")" -eq $# \
      || { grep -F 'was witnessed' "$out/uploads-run.log"; exit 1; }
    # Apalache refuses a spec over 20 MB of JSON, so TLC gets one instance at a time, without the witnesses.
    specs=$PWD
    instance() {
      mkdir -p "$TMPDIR/$2"
      { sed "/^module $1[A-Z]/,\$d" "$specs/$1.qnt"; sed -n "/^module $2 {/,/^}$/p" "$specs/$1.qnt"; } \
        | sed '/^  \/\/ Witnesses$/,/^}$/{/^}$/!d}' > "$TMPDIR/$2/$1.qnt"
      cd "$TMPDIR/$2"
    }
    invariants="filesNameStoredObjects registrationsKept uploadsKept orphansAreQueued retryLaterOnlyWhileDeleting"
    instance uploads uploadsDeleteMark
    quint verify uploads.qnt --main uploadsDeleteMark --invariants $invariants \
      --backend=tlc --tlc-config="$TMPDIR/tlc.json" > "$out/DeleteMark-tlc.log" 2>&1 \
      || { cat "$out/DeleteMark-tlc.log"; exit 1; }
    instance uploads uploadsDeleteMarkTwoKeys
    quint verify uploads.qnt --main uploadsDeleteMarkTwoKeys --invariants $invariants \
      --temporal=markClears \
      --backend=tlc --tlc-config="$TMPDIR/tlc.json" > "$out/DeleteMarkTwoKeys-tlc.log" 2>&1 \
      || { cat "$out/DeleteMarkTwoKeys-tlc.log"; exit 1; }
    instance uploads uploadsAttachRestore
    quint verify uploads.qnt --main uploadsAttachRestore --invariants $invariants \
      --backend=tlc --tlc-config="$TMPDIR/tlc.json" > "$out/AttachRestore-tlc.log" 2>&1 \
      || { cat "$out/AttachRestore-tlc.log"; exit 1; }
    while read -r variant invariant; do
      instance uploads "uploads$variant"
      quint verify uploads.qnt --main "uploads$variant" --invariant="$invariant" \
        --backend=tlc --tlc-config="$TMPDIR/tlc.json" > "$out/$variant-tlc.log" 2>&1 || true
      grep -qF 'found a counterexample' "$out/$variant-tlc.log"
    done <<EOF
    NoMark registrationsKept
    EarlyClear registrationsKept
    NoRecheck uploadsKept
    IgnoreMark registrationsKept
    PendingIgnored uploadsKept
    ShortWait orphansAreQueued
    DirectCleanup filesNameStoredObjects
    ExistsByHead filesNameStoredObjects
    QueuedExists filesNameStoredObjects
    NoToken uploadsKept
    FinishedIgnored filesNameStoredObjects
    TrustPresent filesNameStoredObjects
    RestoreOverDeletes registrationsKept
    RestoreOverForms orphansAreQueued
    RestoreKeepsUploads filesNameStoredObjects
    RestoreTrustsFiles filesNameStoredObjects
    RestoreForgetsObjects orphansAreQueued
    EOF
    cd "$specs"
    for main in sync_test record_test equalTestKept; do
      quint test sync_test.qnt --main "$main" --seed=1 --max-samples=100
    done
    quint test sync_test.qnt --main equalTestWritten --seed=1 --max-samples=100 \
      > "$out/equalTestWritten.log" 2>&1 || true
    grep -qF 'repeatedEqualTest failed' "$out/equalTestWritten.log" \
      || { cat "$out/equalTestWritten.log"; exit 1; }
    invariants="exactlyOnce noLostUpdate nothingDropped standingIsApplied inOrder feedComplete ownWritesStay purgeIsFinal"
    while read -r size witnesses; do
      cd "$specs"
      quint run sync.qnt --main "sync$size" --invariants $invariants --witnesses $witnesses \
        --seed=1 --max-steps=40 --max-samples=10000 > "$out/sync$size-run.log" 2>&1 \
        || { cat "$out/sync$size-run.log"; exit 1; }
      set -- $witnesses
      test "$(grep -c 'was witnessed in [1-9]' "$out/sync$size-run.log")" -eq $# \
        || { grep -F 'was witnessed' "$out/sync$size-run.log"; exit 1; }
    done <<EOF
    TwoEdits conflictKnown repeatedRequest writeAwaitsFeed secondEditApplied staleEditor
    TwoEditsPages partialPage
    Restore lateRequestAfterRestore editWhileRebuilding
    TwoEditsRestore lateRequestAfterRestore editWhileRebuilding
    Converges finished
    RecordsTwoFields purgeApplied purgeRefused
    Creation purgeApplied refusedAfterForgetting
    CreationTwo purgeApplied
    EqualTexts equalApplied refusedAfterForgetting
    Replace editReplaced refusedOnDevice
    Parts secondEditApplied
    AsideTwo putAsideYetApplied chainPutAside refusedOnDevice
    Overtake repliesOvertake pagesOvertake
    TwoRestores secondRestore
    Everything purgeApplied equalApplied editReplaced putAsideYetApplied repliesOvertake
    EOF
    for size in Pages Records Equal Forget Aside Creation; do
      instance sync "sync$size"
      quint verify sync.qnt --main "sync$size" --invariants $invariants \
        --backend=tlc --tlc-config="$TMPDIR/tlc.json" > "$out/sync$size-tlc.log" 2>&1 \
        || { cat "$out/sync$size-tlc.log"; exit 1; }
    done
    instance sync syncConverges
    quint verify sync.qnt --main syncConverges --invariants $invariants --temporal=converges \
      --backend=tlc --tlc-config="$TMPDIR/tlc.json" > "$out/syncConverges-tlc.log" 2>&1 \
      || { cat "$out/syncConverges-tlc.log"; exit 1; }
    while read -r variant invariant; do
      instance sync "sync$variant"
      quint verify sync.qnt --main "sync$variant" --invariant="$invariant" \
        --backend=tlc --tlc-config="$TMPDIR/tlc.json" > "$out/sync$variant-tlc.log" 2>&1 || true
      grep -qF 'found a counterexample' "$out/sync$variant-tlc.log"
    done <<EOF
    NoMemory nothingDropped
    NoBaseCheck noLostUpdate
    NoMemoryNoBaseCheck exactlyOnce
    BaseAtSave noLostUpdate
    NumberAsBase noLostUpdate
    EarlyNumber feedComplete
    PageSkips feedComplete
    DropOnReply ownWritesStay
    DropAtCursor ownWritesStay
    NoEpoch feedComplete
    OneCopy ownWritesStay
    NoStanding standingIsApplied
    LastVersion noLostUpdate
    NoTombstone exactlyOnce
    WritesOutlivePurge purgeIsFinal
    ReplaceOther nothingDropped
    ReplaceSent nothingDropped
    AnyPart inOrder
    AsideIsRefused nothingDropped
    AsideAlone inOrder
    UnknownBase inOrder
    TwoSnapshots feedComplete
    AnyPage feedComplete
    SameEpoch feedComplete
    EOF
  '';

  clippy = xotero.overrideAttrs (old: {
    pname = "xotero-clippy";
    nativeBuildInputs = old.nativeBuildInputs ++ [ pkgs.clippy ];
    buildPhase = ''
      runHook preBuild
      cargo clippy --offline --all-targets --all-features -- -D warnings
      runHook postBuild
    '';
    doCheck = false;
    installPhase = "touch $out";
  });
}
// pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
  nixos-install-config =
    assert import ./nixos-operations/install-config.nix { inherit inputs pkgs; };
    pkgs.runCommand "xotero-nixos-install-config" { } "touch $out";
  integration = pkgs.rustPlatform.buildRustPackage (finalAttrs: {
    pname = "xotero-integration";
    version = "0.0.0";
    src = pkgs.lib.fileset.toSource {
      root = ../..;
      fileset = pkgs.lib.fileset.unions (
        contractProofs
        ++ [
          ../../Cargo.lock
          ../../Cargo.toml
          ../../integration
          ../../xotero/Cargo.toml
          ../../xotero/src
          ../../xotero-model/Cargo.toml
          ../../xotero-model/build.rs
          ../../xotero-model/schema.snapshot
          ../../xotero-model/src
        ]
      );
    };
    cargoLock.lockFile = ../../Cargo.lock;
    buildAndTestSubdir = "integration";
    nativeCheckInputs = [
      inputs.rustfs.packages.${pkgs.stdenv.hostPlatform.system}.rustfs
      pkgs.postgresql
      (pkgs.python3.withPackages (p: [
        p.pydantic
        p.typer
      ]))
    ];
    XOTERO_BIN = pkgs.lib.getExe xotero;
    inherit (xotero) XOTERO_SCHEMA;
    checkPhase = ''
      cargoCheckHook 2>&1 | tee test.log
      sed -n 's/^test \(.*\) \.\.\. ok$/\1/p' test.log | LC_ALL=C sort > passed.txt
      python contracts/validate.py --passed passed.txt
    '';
    installPhase = ''
      mkdir -p "$out"
      cp passed.txt "$out/"
    '';
    passthru.perf = finalAttrs.finalPackage.overrideAttrs {
      pname = "xotero-integration-perf";
      checkFlags = [
        "--ignored"
        "--test-threads=1"
        "--nocapture"
        "perf::"
      ];
      checkPhase = ''
        cargoCheckHook 2>&1 | tee test.log
      '';
      installPhase = ''
        mkdir -p "$out"
        cp test.log "$out/"
      '';
    };
  });
  nixos-admin = import ./nixos-admin { inherit inputs pkgs; };
  nixos-backend-boot = import ./nixos-backend-boot.nix { inherit inputs pkgs; };
  nixos-exports = import ./nixos-exports { inherit inputs pkgs; };
  nixos-operations = import ./nixos-operations { inherit inputs pkgs; };
  nixos-web-library =
    let
      test = import ./nixos-web-library { inherit inputs pkgs; };
    in
    test
    // {
      uploadTiming = import ./nixos-web-library/upload-timing.nix {
        inherit (pkgs) lib;
        inherit test;
      };
    };
}
// pkgs.lib.optionalAttrs (pkgs.stdenv.hostPlatform.system == "x86_64-linux") {
  demo = inputs.self.nixosConfigurations.demo.config.system.build.toplevel;
}
