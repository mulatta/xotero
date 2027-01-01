{ pkgs }:

let
  inherit (pkgs) lib;

  check =
    name: files: script:
    pkgs.runCommand "xotero-${name}" { nativeBuildInputs = [ pkgs.quint ]; } ''
      cp -rL ${pkgs.linkFarm "spec" files} spec
      chmod -R u+w spec
      cd spec
      specs=$PWD
      export HOME=$TMPDIR
      mkdir -p "$out"
      echo '{"workers":4,"maxHeap":"-Xmx1G"}' > "$TMPDIR/tlc.json"
      for model in *.qnt; do
        quint typecheck "$model"
      done
      ${script}
    '';

  instance = ''
    # Apalache refuses a spec over 20 MB of JSON, so TLC gets one instance at a time, without the witnesses.
    instance() {
      mkdir -p "$TMPDIR/$2"
      { sed "/^module ''${3:-$1}[A-Z]/,\$d" "$specs/$1.qnt"; sed -n "/^module $2 {/,/^}$/p" "$specs/$1.qnt"; } \
        | sed '/^  \/\/ Witnesses$/,/^}$/{/^}$/!d}' > "$TMPDIR/$2/$1.qnt"
      cd "$TMPDIR/$2"
    }
  '';

  syncInstance = ''
    invariants="exactlyOnce finalAnswers validIsDecided noLostUpdate nothingDropped inOrder feedComplete ownWritesStay screenStays purgeIsFinal knowsApplied appliedNamesVersion noOrphan ownTextStays wholeFamily nameStays renameStamps noSilentLoss"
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
  '';

  moduleOf =
    file: name:
    let
      opening = "\nmodule ${name} {\n";
      after = lib.last (lib.splitString opening (builtins.readFile file));
    in
    "${opening}${lib.head (lib.splitString "\n}\n" after)}\n}\n";

  namesOf =
    {
      tested ? [ ],
      sampled,
      searched,
    }:
    tested
    ++ map (line: lib.head (lib.splitString " " line)) (
      lib.splitString "\n" (lib.trim (sampled + searched))
    );

  syncInstances =
    group:
    {
      tested ? [ ],
      sampled,
      searched,
    }:
    let
      names = namesOf { inherit tested sampled searched; };
    in
    check "quint-sync-${group}"
      {
        "sync.qnt" = ../../spec/sync.qnt;
        "sync_instances.qnt" = pkgs.writeText "sync_instances.qnt" (
          lib.concatMapStrings (name: moduleOf ../../spec/sync_instances.qnt "sync${name}") (lib.unique names)
        );
      }
      ''
        ${syncInstance}
        for size in ${toString tested}; do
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
        ${sampled}EOF
        while read -r size options; do
          alone sync_instances "sync$size"
          quint verify "sync$size.qnt" --main "sync$size" --invariants $invariants $options \
            --backend=tlc --tlc-config="$TMPDIR/tlc.json" > "$out/sync$size-tlc.log" 2>&1 \
            || { cat "$out/sync$size-tlc.log"; exit 1; }
        done <<EOF
        ${searched}EOF
      '';
  syncGroups = {
    edits = {
      tested = [
        "Converges"
        "Overtake"
      ];
      sampled = ''
        Pages 2000 conflictKnown partialPage
        Records 2000 purgeApplied purgeRefused waitingHidden
        Creation 2000 creationPutAside
        Equal 2000 equalApplied
        EqualEdit 2000 equalApplied editOnEqual
        Aside 2000 putAsideYetApplied chainPutAside
        AsideConverges 2000 chainPutAside finished
        TwoEdits 5000 conflictKnown repeatedRequest writeAwaitsFeed secondEditApplied staleEditor
        TwoEditsPages 5000 partialPage
        RecordsTwoFields 5000 purgeApplied purgeRefused waitingHidden
        CreationTwo 5000 purgeApplied
        EqualTexts 5000 equalApplied
        Replace 5000 editReplaced refusedOnDevice
        Parts 5000 secondEditApplied
        AsideTwo 5000 putAsideYetApplied chainPutAside refusedOnDevice
      '';
      searched = ''
        Pages
        Converges --temporal=converges
        Records
        Creation
        Equal
        EqualEdit
        Aside
        AsideConverges --temporal=converges
        Overtake
      '';
    };
    restores = {
      tested = [
        "Restore"
        "PagesAfterRestore"
        "TwoRestores"
        "ResendConflict"
        "ResendAfterRestore"
        "ResendPurge"
        "ResendSplit"
        "ResendRename"
        "ResendLost"
        "ResendDecide"
        "ResendDraft"
        "ResendEqual"
        "ResendCovered"
        "ResendBehind"
        "Everything"
        "Expired"
        "LateAnswer"
        "Early"
      ];
      sampled = ''
        RestoreTwoEdits 2000 lateRequestAfterRestore editWhileRebuilding conflictKnown wentAgain ownCovered
        ResendConflict 5000 wentAgain againRefused againDecided againFromMemory
        ResendCreation 2000 wentAgain chainPutAside creationPutAside
        ResendPurge 2000 purgeAgain wentAgain
        Tickets 2000 expiredKnown forgottenAndAsked clockWentBack
        TicketsRestore 2000 expiredKnown lateRequestAfterRestore clockWentBack
        RestorePages 5000 partialPage editWhileRebuilding headMovesOn
        Everything 10000 purgeApplied equalApplied editReplaced putAsideYetApplied replyOvertook pageOvertook expiredKnown childInside
      '';
      searched = ''
        Restore --temporal=converges
        RestoreTwoEdits
        PagesAfterRestore --init=restored
        TwoRestores
        ResendAfterRestore --init=restored
        ResendPurge
        ResendSplit
        ResendLost
        ResendDecide
        ResendDraft --init=restored
        ResendEqual --init=restored
        ResendCovered --init=restored
        ResendBehind --init=restored
        ResendCreation
        Tickets
        TicketsRestore
        Expired
        LateAnswer
        Early
      '';
    };
    renames = {
      tested = [ "RenameForgotten" ];
      sampled = ''
        Rename 2000 renameApplied renameRefused nameTakenOff renameWroteEqual
        RenameExpires 5000 renameApplied renameRefused nameTakenOff renameWroteEqual expiredKnown oneCellDelivered
      '';
      searched = ''
        Rename
        RenameForgotten --init=forgotten
      '';
    };
    families = {
      tested = [
        "Note"
        "NotePurge"
        "NoteRestore"
      ];
      sampled = ''
        Family 2000 childInside purgeRefusedForChild childRefusedForPurge familyPurged
        FamilyMoved 2000 childInside purgeRefusedForChild childRefusedForPurge familyPurged
        FamilyWhole 2000 familyPurged purgeRefusedForChild
        FamilyCreation 2000 childPutAside childInside
        MoveReplaced 2000 editReplaced chainPutAside childInside
      '';
      searched = ''
        Family
        FamilyMoved
        FamilyWhole
        FamilyCreation
        MoveReplaced
        Note
        NotePurge
        NoteRestore
      '';
    };
  };

  unnamed = lib.subtractLists (lib.concatMap namesOf (lib.attrValues syncGroups)) (
    lib.concatMap (part: if lib.isList part then part else [ ]) (
      builtins.split "\nmodule sync([A-Za-z0-9]+) [{]" (builtins.readFile ../../spec/sync_instances.qnt)
    )
  );
in
assert lib.assertMsg (
  unnamed == [ ]
) "no group in quint.nix names these modules of sync_instances.qnt: ${toString unnamed}";
{
  quint-uploads =
    check "quint-uploads"
      {
        "uploads.qnt" = ../../spec/uploads.qnt;
        "uploads_test.qnt" = ../../spec/uploads_test.qnt;
      }
      ''
        ${instance}
        quint test uploads_test.qnt --main uploads_test --seed=1 --max-samples=100
        quint test uploads_test.qnt --main attach_test --seed=1 --max-samples=100
        witnesses="existsAnswered sharedObject latePostLanded objectDeleted retryLaterAnswered retryLaterWhileSending reuploadIssued staleDeletionLanded markCleared"
        quint run uploads.qnt --main uploadsDeleteMark --witnesses $witnesses \
          --seed=1 --max-steps=40 --max-samples=10000 > "$out/uploads-run.log" 2>&1 \
          || { cat "$out/uploads-run.log"; exit 1; }
        set -- $witnesses
        test "$(grep -c 'was witnessed in [1-9]' "$out/uploads-run.log")" -eq $# \
          || { grep -F 'was witnessed' "$out/uploads-run.log"; exit 1; }
        invariants="filesNameStoredObjects registrationsKept uploadsKept orphansAreQueued retryLaterOnlyWhileDeleting filesBacked librariesApart"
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
        AnyLibrary librariesApart
        FinishByKey filesBacked
        RestoreOverDeletes registrationsKept
        NoSweep orphansAreFound
        RestoreKeepsUploads filesNameStoredObjects
        RestoreTrustsFiles filesNameStoredObjects
        RestoreForgetsObjects orphansAreFound
        EOF
      '';

  quint-held-file = check "quint-held-file" { "held_file.qnt" = ../../spec/held_file.qnt; } ''
    ${instance}
    instance held_file heldFileAll heldFile
    quint test held_file.qnt --main heldFileAll --seed=1 --max-samples=100
    quint verify held_file.qnt --main heldFileAll --invariants fileKept noOverwrite \
      --backend=tlc --tlc-config="$TMPDIR/tlc.json" > "$out/heldFileAll-tlc.log" 2>&1 \
      || { cat "$out/heldFileAll-tlc.log"; exit 1; }
    # quint exits 1 for a parse error too, so match the failure itself.
    while read -r variant invariant; do
      instance held_file "heldFile$variant" heldFile
      quint verify held_file.qnt --main "heldFile$variant" --invariant="$invariant" \
        --backend=tlc --tlc-config="$TMPDIR/tlc.json" > "$out/$variant-tlc.log" 2>&1 || true
      grep -qF 'found a counterexample' "$out/$variant-tlc.log"
    done <<EOF
    NoReopen fileKept
    ProofEndsUpload fileKept
    AnyCell noOverwrite
    WholeValue fileKept
    OwnName noOverwrite
    DropsRefused fileKept
    CrossedEnds fileKept
    EOF
  '';

  quint-tickets = check "quint-tickets" { "tickets.qnt" = ../../spec/tickets.qnt; } ''
    ${instance}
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
  '';

  quint-sync-tests =
    check "quint-sync-tests"
      {
        "sync.qnt" = ../../spec/sync.qnt;
        "sync_test.qnt" = ../../spec/sync_test.qnt;
      }
      ''
        for main in sync_test rebuildTestMoves record_test creation_test move_test familyTestCreated familyTestMoved whole_test ticket_test note_test equalTestKept rename_test rename_half_test rename_outbox_test; do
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
      '';

  quint-sync-variants =
    check "quint-sync-variants"
      {
        "sync.qnt" = ../../spec/sync.qnt;
        "sync_variants.qnt" = ../../spec/sync_variants.qnt;
      }
      ''
        ${syncInstance}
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
        EarlyNumber feedComplete
        PageSkips feedComplete
        DropOnReply ownWritesStay
        DropAtCursor ownWritesStay
        PageAnyEpoch feedComplete
        AnswerAnyEpoch nothingDropped
        OneCopy screenStays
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
        RenameTorn nameStays
        RenameTorn renameStamps
        RenameKeepsEqual nameStays
        RenameKeepsEqual renameStamps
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
        NumberAsBase noLostUpdate
        SameEpoch feedComplete
        NoEpoch nothingDropped
        NoFloor exactlyOnce
        LateAnswerLost knowsApplied
        AsideHeadOnly converges
        AsideBeforeOutbox inOrder
        NoResend noSilentLoss
        ResendLast inOrder
        ResendUnsent nothingDropped
        ResendAlone inOrder
        ResendHidden ownWritesStay
        CoverRefused noSilentLoss
        ResendPurgeAlone inOrder
        StoresRecordOnly inOrder
        LostEndsHeld noSilentLoss
        DecideBlind noSilentLoss
        ResendDropsRefused noSilentLoss
        DraftShows ownWritesStay
        ResendShows screenStays
        EOF
      '';
}
// lib.mapAttrs' (
  group: runs: lib.nameValuePair "quint-sync-${group}" (syncInstances group runs)
) syncGroups
