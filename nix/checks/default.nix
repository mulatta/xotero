{
  inputs,
  pkgs,
  translation-server,
  xotero,
  xotero-client,
  formatting,
}:

{
  inherit formatting;

  backend-only-closure =
    let
      closure = pkgs.closureInfo { rootPaths = [ xotero ]; };
    in
    pkgs.runCommand "xotero-backend-only-closure" { } ''
      if grep -E '^/nix/store/[0-9a-z]{32}-(chromium|redis|valkey|xotero-stream-relay|stream-relay)(-|$)' \
        ${closure}/store-paths; then
        exit 1
      fi
      cp ${closure}/store-paths "$out"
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
    quint verify uploads.qnt --main uploadsAttachRestore --invariants ''${invariants/orphansAreQueued/orphansAreFound} \
      --backend=tlc --tlc-config="$TMPDIR/tlc.json" > "$out/AttachRestore-tlc.log" 2>&1 \
      || { cat "$out/AttachRestore-tlc.log"; exit 1; }
    # quint exits 1 for a parse error too, so match the failure itself.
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
    RefuseUntilCollected retryLaterOnlyWhileDeleting
    KeepsTaken orphansAreQueued
    PendingIgnored uploadsKept
    ShortWait orphansAreQueued
    DirectCleanup filesNameStoredObjects
    ExistsByHead filesNameStoredObjects
    QueuedExists filesNameStoredObjects
    NoToken uploadsKept
    FinishedIgnored filesNameStoredObjects
    TrustPresent filesNameStoredObjects
    RestoreOverDeletes registrationsKept
    NoSweep orphansAreFound
    RestoreKeepsUploads filesNameStoredObjects
    RestoreTrustsFiles filesNameStoredObjects
    RestoreForgetsObjects orphansAreFound
    EOF
    cd "$specs"
    witnesses="decidedOnce decidedOnLastDay decidedAhead forgottenAndAsked clockWentBack decisionLost"
    quint run tickets.qnt --main ticketsRestore --invariants exactlyOnce noLie accepted \
      --witnesses $witnesses --seed=1 --max-steps=40 --max-samples=10000 > "$out/tickets-run.log" 2>&1 \
      || { cat "$out/tickets-run.log"; exit 1; }
    set -- $witnesses
    test "$(grep -c 'was witnessed in [1-9]' "$out/tickets-run.log")" -eq $# \
      || { grep -F 'was witnessed' "$out/tickets-run.log"; exit 1; }
    for size in Ok Restore; do
      instance tickets "tickets$size"
      quint verify tickets.qnt --main "tickets$size" --invariants exactlyOnce noLie accepted \
        --backend=tlc --tlc-config="$TMPDIR/tlc.json" > "$out/tickets$size-tlc.log" 2>&1 \
        || { cat "$out/tickets$size-tlc.log"; exit 1; }
    done
    while read -r variant invariant; do
      instance tickets "tickets$variant"
      quint verify tickets.qnt --main "tickets$variant" --invariant="$invariant" \
        --backend=tlc --tlc-config="$TMPDIR/tlc.json" > "$out/tickets$variant-tlc.log" 2>&1 || true
      grep -qF 'found a counterexample' "$out/tickets$variant-tlc.log"
    done <<EOF
    NoExpiry exactlyOnce
    ShortKeep exactlyOnce
    NoFutureCheck exactlyOnce
    ExpireFirst noLie
    NoFloor exactlyOnce
    NoTolerance accepted
    EOF
    cd "$specs"
    for main in sync_test rebuildTestMoves record_test creation_test move_test familyTestCreated familyTestMoved whole_test ticket_test note_test equalTestKept; do
      quint test sync_test.qnt --main "$main" --seed=1 --max-samples=100
    done
    while read -r main trace; do
      quint test sync_test.qnt --main "$main" --seed=1 --max-samples=100 > "$out/$main.log" 2>&1 || true
      grep -qF "$trace failed" "$out/$main.log" || { cat "$out/$main.log"; exit 1; }
    done <<EOF
    equalTestWritten editOnEqualTest
    equalTestOwnId editOnEqualTest
    rebuildTestStays secondCopyLosesNothingTest
    EOF
    invariants="exactlyOnce finalAnswers validIsDecided noLostUpdate nothingDropped inOrder feedComplete ownWritesStay purgeIsFinal knowsApplied appliedNamesVersion noOrphan ownTextStays wholeFamily"
    # quint reads every module of a file, and Apalache refuses a spec over 20 MB of JSON. So each
    # instance runs alone: "whole" with the witnesses and its own traces, "alone" without both, for TLC.
    whole() {
      mkdir -p "$TMPDIR/$2-whole"
      cp "$specs/sync.qnt" "$TMPDIR/$2-whole/"
      sed -n "/^module $2 {/,/^}$/p" "$specs/$1.qnt" > "$TMPDIR/$2-whole/$2.qnt"
      cd "$TMPDIR/$2-whole"
    }
    alone() {
      mkdir -p "$TMPDIR/$2"
      sed '/^  \/\/ Witnesses$/,/^}$/{/^}$/!d}' "$specs/sync.qnt" > "$TMPDIR/$2/sync.qnt"
      { sed -n "/^module $2 {/,/^  )\.\* from/p" "$specs/$1.qnt"; echo "}"; } > "$TMPDIR/$2/$2.qnt"
      cd "$TMPDIR/$2"
    }
    for size in Converges Overtake Restore TwoRestores Expired LateAnswer Early Note NotePurge NoteRestore; do
      whole sync_instances "sync$size"
      quint test "sync$size.qnt" --main "sync$size" --seed=1 --max-samples=100
    done
    while read -r size samples witnesses; do
      whole sync_instances "sync$size"
      quint run "sync$size.qnt" --main "sync$size" --invariants $invariants --witnesses $witnesses \
        --seed=1 --max-steps=40 --max-samples="$samples" > "$out/sync$size-run.log" 2>&1 \
        || { cat "$out/sync$size-run.log"; exit 1; }
      set -- $witnesses
      test "$(grep -c 'was witnessed in [1-9]' "$out/sync$size-run.log")" -eq $# \
        || { grep -F 'was witnessed' "$out/sync$size-run.log"; exit 1; }
    done <<EOF
    Pages 2000 conflictKnown partialPage
    Records 2000 purgeApplied purgeRefused waitingHidden
    Creation 2000 creationPutAside
    Equal 2000 equalApplied
    EqualEdit 2000 equalApplied editOnEqual
    Aside 2000 putAsideYetApplied chainPutAside
    AsideConverges 2000 chainPutAside finished
    RestoreTwoEdits 2000 lateRequestAfterRestore editWhileRebuilding conflictKnown
    Tickets 2000 expiredKnown forgottenAndAsked clockWentBack
    TicketsRestore 2000 expiredKnown lateRequestAfterRestore clockWentBack
    Family 2000 childInside purgeRefusedForChild childRefusedForPurge familyPurged
    FamilyMoved 2000 childInside purgeRefusedForChild childRefusedForPurge familyPurged
    FamilyWhole 2000 familyPurged purgeRefusedForChild
    FamilyCreation 2000 childPutAside childInside
    MoveReplaced 2000 editReplaced chainPutAside childInside
    TwoEdits 5000 conflictKnown repeatedRequest writeAwaitsFeed secondEditApplied staleEditor
    TwoEditsPages 5000 partialPage
    RecordsTwoFields 5000 purgeApplied purgeRefused waitingHidden
    CreationTwo 5000 purgeApplied
    EqualTexts 5000 equalApplied
    Replace 5000 editReplaced refusedOnDevice
    Parts 5000 secondEditApplied
    AsideTwo 5000 putAsideYetApplied chainPutAside refusedOnDevice
    RestorePages 5000 partialPage editWhileRebuilding headMovesOn
    Everything 10000 purgeApplied equalApplied editReplaced putAsideYetApplied replyOvertook pageOvertook expiredKnown childInside
    EOF
    while read -r size temporal; do
      alone sync_instances "sync$size"
      quint verify "sync$size.qnt" --main "sync$size" --invariants $invariants ''${temporal:+--temporal=$temporal} \
        --backend=tlc --tlc-config="$TMPDIR/tlc.json" > "$out/sync$size-tlc.log" 2>&1 \
        || { cat "$out/sync$size-tlc.log"; exit 1; }
    done <<EOF
    Pages
    Converges converges
    Records
    Creation
    Equal
    EqualEdit
    Aside
    AsideConverges converges
    Overtake
    Restore converges
    RestoreTwoEdits
    TwoRestores
    Tickets
    TicketsRestore
    Expired
    LateAnswer
    Early
    Family
    FamilyMoved
    FamilyWhole
    FamilyCreation
    MoveReplaced
    Note
    NotePurge
    NoteRestore
    EOF
    while read -r variant invariant; do
      whole sync_variants "sync$variant"
      quint run "sync$variant.qnt" --main "sync$variant" --invariant="$invariant" \
        --seed=1 --max-steps=40 --max-samples=10000 > "$out/sync$variant-run.log" 2>&1 || true
      grep -qF '[violation]' "$out/sync$variant-run.log"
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
    PageAnyEpoch feedComplete
    AnswerAnyEpoch nothingDropped
    OneCopy ownWritesStay
    TwoSnapshots feedComplete
    LastVersion noLostUpdate
    NoTombstone feedComplete
    WritesOutlivePurge purgeIsFinal
    PurgeShowsWaiting purgeIsFinal
    PurgeLeavesChild noOrphan
    HeadDigest noLostUpdate
    FamilyTorn wholeFamily
    ChildOfPurged noOrphan
    MoveIntoPurged noOrphan
    ReplaceOther nothingDropped
    ReplaceSent nothingDropped
    ReplaceOldNeeds inOrder
    AnyPart inOrder
    AsideIsRefused nothingDropped
    AsideAlone inOrder
    AsideAnyOrder inOrder
    CreationAlone inOrder
    ChildAlone inOrder
    UnknownBase inOrder
    DropsRefused nothingDropped
    OwnIdAsVersion appliedNamesVersion
    NoExpiry exactlyOnce
    ShortKeep exactlyOnce
    NoFutureCheck exactlyOnce
    ExpireFirst finalAnswers
    NarrowWindow validIsDecided
    EarlyAlone inOrder
    EarlyIsFinal nothingDropped
    FeedProvesNothing knowsApplied
    BaseProvesNothing knowsApplied
    EqualProves nothingDropped
    TextAnyVersion feedComplete
    TextAfterPurge purgeIsFinal
    EditWithoutText noLostUpdate
    ForgetsOwnText ownTextStays
    EOF
    while read -r variant property; do
      alone sync_variants "sync$variant"
      case $property in
        converges) set -- --temporal=converges ;;
        *) set -- --invariant="$property" ;;
      esac
      quint verify "sync$variant.qnt" --main "sync$variant" "$@" \
        --backend=tlc --tlc-config="$TMPDIR/tlc.json" > "$out/sync$variant-tlc.log" 2>&1 || true
      grep -qF 'found a counterexample' "$out/sync$variant-tlc.log"
    done <<EOF
    AnyPage feedComplete
    SameEpoch feedComplete
    NoEpoch nothingDropped
    NoFloor exactlyOnce
    LateAnswerLost knowsApplied
    AsideHeadOnly converges
    AsideBeforeOutbox inOrder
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

  client = xotero-client.overrideAttrs { serverWithTheseTypes = xotero; };

  client-dependencies = import ./client-dependencies { inherit pkgs; };

  rust-dependencies = import ./rust-dependencies { inherit inputs pkgs xotero; };
}
// pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
  account-page = import ./account-page { inherit pkgs xotero; };
  nixos-install-config =
    assert import ./nixos-operations/install-config.nix { inherit inputs pkgs; };
    pkgs.runCommand "xotero-nixos-install-config" { } "touch $out";
  integration = pkgs.rustPlatform.buildRustPackage {
    pname = "xotero-integration";
    version = "0.0.0";
    src = pkgs.lib.fileset.toSource {
      root = ../..;
      fileset = pkgs.lib.fileset.unions [
        ../../Cargo.lock
        ../../Cargo.toml
        ../../client/src/core/copy.test.ts
        ../../client/src/core/log.test.ts
        ../../client/src/core/read.test.ts
        ../../client/src/core/sync.test.ts
        ../../client/src/core/view.test.ts
        ../../client/test/server.test.ts
        ../../docs/API.md
        ../../docs/adr/1005-accounts-and-devices.md
        ../../integration
        ../../spec/sync.qnt
        ../../spec/sync_test.qnt
        ../../spec/uploads.qnt
        ../../spec/uploads_test.qnt
        ../../xotero/Cargo.toml
        ../../xotero/src
      ];
    };
    cargoLock.lockFile = ../../Cargo.lock;
    buildAndTestSubdir = "integration";
    nativeCheckInputs = [
      inputs.rustfs.packages.${pkgs.stdenv.hostPlatform.system}.rustfs
      pkgs.postgresql
    ];
    XOTERO_BIN = pkgs.lib.getExe xotero;
    XOTERO_TICKET_TRACES =
      pkgs.runCommand "xotero-ticket-traces"
        {
          nativeBuildInputs = [
            pkgs.jq
            pkgs.quint
          ];
        }
        ''
          export HOME=$TMPDIR
          mkdir -p "$out" traces
          quint run ${../../spec/tickets.qnt} --main=ticketsServer --init=start --step=play \
            --invariants exactlyOnce noLie accepted --seed=1 \
            --max-samples=100 --n-traces=100 --max-steps=25 --out-itf="traces/{seq}.itf.json"
          # quint writes the time of the run into #meta.
          for trace in traces/*; do
            jq --compact-output 'del(."#meta")' "$trace" > "$out/''${trace#traces/}"
          done
        '';
    checkFlags = [ "--include-ignored" ];
    checkPhase = ''
      cargoCheckHook 2>&1 | tee test.log
      if grep '^test .* \.\.\. ignored' test.log; then
        exit 1
      fi
      sed -n 's/^test \(.*\) \.\.\. ok$/\1/p' test.log | LC_ALL=C sort > passed.txt
    '';
    installPhase = ''
      mkdir -p "$out"
      cp passed.txt "$out/"
    '';
  };
  nixos-admin = import ./nixos-admin { inherit inputs pkgs; };
  nixos-backend-boot = import ./nixos-backend-boot.nix { inherit inputs pkgs; };
  nixos-client = import ./nixos-client { inherit inputs pkgs; };
  nixos-operations = import ./nixos-operations { inherit inputs pkgs; };
  nixos-translation = import ./nixos-translation { inherit inputs pkgs; };
}
// pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux (
  let
    faults = import ./client-faults.nix {
      inherit
        inputs
        pkgs
        xotero
        xotero-client
        ;
    };
  in
  faults
  // import ./client-accounts.nix {
    inherit pkgs;
    trial = faults.client-faults-chromium;
  }
  // import ./client-frame.nix {
    inherit pkgs xotero-client;
    trial = faults.client-faults-chromium;
  }
  // import ./client-reader.nix {
    inherit pkgs;
    trial = faults.client-faults-chromium;
  }
  // import ./client-library.nix {
    inherit pkgs xotero-client;
    trial = faults.client-faults-chromium;
  }
  // import ./client-lookup.nix {
    inherit pkgs translation-server xotero-client;
    trial = faults.client-faults-chromium;
  }
  // import ./client-notes.nix {
    inherit pkgs xotero-client;
    trial = faults.client-faults-chromium;
  }
  // import ./client-groups.nix {
    inherit pkgs xotero-client;
    trial = faults.client-faults-chromium;
  }
  // {
    demo = import ./demo.nix {
      inherit pkgs xotero-client;
      inherit (inputs.self.packages.${pkgs.stdenv.hostPlatform.system}) demo;
      trial = faults.client-faults-chromium;
    };
  }
)
