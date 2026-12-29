// -*- mode: Bluespec; -*-
// The variants of spec/sync.qnt. Each module drops one rule, in a small instance in
// which that breaks an invariant. nix/checks/quint.nix names the invariant beside each
// module and fails when TLC finds no state that breaks it. syncAsideHeadOnly breaks the
// temporal property converges.
module syncNoMemory {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = PLAIN,
    RULES = { ...ALL, remember: false },
  ).* from "./sync"
}

module syncNoBaseCheck {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = PLAIN,
    RULES = { ...ALL, baseCheck: false },
  ).* from "./sync"
}

module syncNoMemoryNoBaseCheck {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = PLAIN,
    RULES = { ...ALL, remember: false, baseCheck: false },
  ).* from "./sync"
}

module syncBaseAtSave {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = PLAIN,
    RULES = { ...ALL, baseIsSeen: false },
  ).* from "./sync"
}

module syncNumberAsBase {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 2),
    FIELDS = Set("f"),
    USES = { ...PLAIN, restores: 1 },
    RULES = { ...ALL, baseIsId: false },
  ).* from "./sync"
}

module syncEarlyNumber {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f", "g"),
    USES = PLAIN,
    RULES = { ...ALL, numberUnderLock: false },
  ).* from "./sync"
}

module syncPageSkips {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f", "g"),
    USES = PLAIN,
    RULES = { ...ALL, pageEndsAtLast: false },
  ).* from "./sync"
}

module syncDropOnReply {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = PLAIN,
    RULES = { ...ALL, keepAfterReply: false },
  ).* from "./sync"
}

module syncDropAtCursor {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 1),
    FIELDS = Set("f", "g"),
    USES = PLAIN,
    RULES = { ...ALL, keepUntilDelivered: false },
  ).* from "./sync"
}

module syncNoEpoch {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, restores: 1 },
    RULES = { ...ALL, epochCheck: false },
  ).* from "./sync"
}

module syncPageAnyEpoch {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, restores: 1 },
    RULES = { ...ALL, pageEpoch: false },
  ).* from "./sync"
}

module syncAnswerAnyEpoch {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, restores: 1 },
    RULES = { ...ALL, answerEpoch: false },
  ).* from "./sync"
}

module syncOneCopy {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, restores: 1 },
    RULES = { ...ALL, secondCopy: false },
  ).* from "./sync"
}

module syncSameEpoch {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, restores: 2 },
    RULES = { ...ALL, epochIsNew: false },
  ).* from "./sync"
}

module syncTwoSnapshots {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = PLAIN,
    RULES = { ...ALL, oneSnapshot: false },
  ).* from "./sync"
}

module syncAnyPage {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f", "g"),
    USES = { ...PLAIN, overtake: true },
    RULES = { ...ALL, pageFits: false },
  ).* from "./sync"
}

module syncLastVersion {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 1),
    FIELDS = Set("life", "f", "g"),
    USES = { ...PLAIN, records: true, born: true },
    RULES = { ...ALL, wholeDigest: false },
  ).* from "./sync"
}

module syncNoTombstone {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("life", "f"),
    USES = { ...PLAIN, records: true, born: true },
    RULES = { ...ALL, tombstone: false },
  ).* from "./sync"
}

module syncWritesOutlivePurge {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("life", "f"),
    USES = { ...PLAIN, records: true, born: true },
    RULES = { ...ALL, purgeEndsWrites: false },
  ).* from "./sync"
}

module syncPurgeShowsWaiting {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("life", "f"),
    USES = { ...PLAIN, records: true, born: true },
    RULES = { ...ALL, purgeHidesWaiting: false },
  ).* from "./sync"
}

module syncPurgeLeavesChild {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("life"),
    USES = { ...PLAIN, records: true, born: true, kid: "new" },
    RULES = { ...ALL, purgeTakesFamily: false },
  ).* from "./sync"
}

module syncHeadDigest {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("life"),
    USES = { ...PLAIN, records: true, born: true, kid: "new" },
    RULES = { ...ALL, digestNamesFamily: false },
  ).* from "./sync"
}

module syncFamilyTorn {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("life", "f"),
    USES = { ...PLAIN, records: true, born: true, kid: "inside" },
    RULES = { ...ALL, familyOneFate: false },
  ).* from "./sync"
}

module syncChildOfPurged {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("life"),
    USES = { ...PLAIN, records: true, born: true, kid: "new" },
    RULES = { ...ALL, parentMustLive: false },
  ).* from "./sync"
}

module syncMoveIntoPurged {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("life"),
    USES = { ...PLAIN, records: true, born: true, kid: "born" },
    RULES = { ...ALL, parentMustLive: false },
  ).* from "./sync"
}

module syncReplaceOther {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, replace: true },
    RULES = { ...ALL, replaceOwnBase: false },
  ).* from "./sync"
}

module syncReplaceSent {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, replace: true },
    RULES = { ...ALL, replaceUnsent: false },
  ).* from "./sync"
}

module syncReplaceOldNeeds {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 3, "b" -> 0),
    FIELDS = Set("life"),
    USES = { ...PLAIN, records: true, kid: "born", replace: true, aside: true, alone: true, repeat: false },
    RULES = { ...ALL, replaceOwnNeeds: false },
  ).* from "./sync"
}

module syncAnyPart {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, parts: true },
    RULES = { ...ALL, fromOldest: false },
  ).* from "./sync"
}

module syncAsideIsRefused {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, aside: true },
    RULES = { ...ALL, asideIsOpen: false },
  ).* from "./sync"
}

module syncAsideAlone {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, aside: true },
    RULES = { ...ALL, asideTakesChain: false },
  ).* from "./sync"
}

module syncAsideAnyOrder {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, aside: true },
    RULES = { ...ALL, asideInOrder: false },
  ).* from "./sync"
}

module syncAsideBeforeOutbox {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 3, "b" -> 0),
    FIELDS = Set("life"),
    USES = { ...PLAIN, records: true, kid: "born", aside: true, alone: true, repeat: false },
    RULES = { ...ALL, asideAfterOutbox: false },
  ).* from "./sync"
}

module syncCreationAlone {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("life", "f"),
    USES = { ...PLAIN, records: true, aside: true },
    RULES = { ...ALL, recordChain: false },
  ).* from "./sync"
}

module syncChildAlone {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("life"),
    USES = { ...PLAIN, records: true, kid: "new", aside: true },
    RULES = { ...ALL, recordChain: false },
  ).* from "./sync"
}

module syncUnknownBase {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, aside: true },
    RULES = { ...ALL, baseIsKnown: false },
  ).* from "./sync"
}

module syncDropsRefused {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, texts: Set("x", "y") },
    RULES = { ...ALL, keepsRefused: false },
  ).* from "./sync"
}

module syncOwnIdAsVersion {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, texts: Set("x") },
    RULES = { ...ALL, outcomeVersion: false },
  ).* from "./sync"
}

module syncNoExpiry {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, ticks: 4 },
    RULES = { ...ALL, expires: false },
  ).* from "./sync"
}

module syncShortKeep {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, ticks: 3, skew: Set(1) },
    RULES = { ...ALL, keepsLonger: false },
  ).* from "./sync"
}

module syncNoFutureCheck {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, ticks: 4, skew: Set(2) },
    RULES = { ...ALL, early: false },
  ).* from "./sync"
}

module syncNoFloor {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, ticks: 4, backs: 1 },
    RULES = { ...ALL, floor: false },
  ).* from "./sync"
}

module syncExpireFirst {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, ticks: 3 },
    RULES = { ...ALL, memoryFirst: false },
  ).* from "./sync"
}

module syncNarrowWindow {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, ticks: 2, skew: Set(0, 1) },
    RULES = { ...ALL, fullWindow: false },
  ).* from "./sync"
}

module syncEarlyAlone {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, texts: Set("x", "y"), start: "x", ticks: 1, skew: Set(0, 2) },
    RULES = { ...ALL, earlyTakesChain: false },
  ).* from "./sync"
}

module syncEarlyIsFinal {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, ticks: 1, skew: Set(2) },
    RULES = { ...ALL, earlyStays: false },
  ).* from "./sync"
}

module syncFeedProvesNothing {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 0),
    FIELDS = Set("f"),
    USES = PLAIN,
    RULES = { ...ALL, feedProves: false },
  ).* from "./sync"
}

module syncBaseProvesNothing {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, ticks: 4 },
    RULES = { ...ALL, baseProves: false },
  ).* from "./sync"
}

module syncLateAnswerLost {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, overtake: true, ticks: 4 },
    RULES = { ...ALL, lateAnswerCounts: false },
  ).* from "./sync"
}

module syncEqualProves {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, texts: Set("x", "y"), start: "x", ticks: 3 },
    RULES = { ...ALL, equalProvesNothing: false },
  ).* from "./sync"
}

module syncTextAnyVersion {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 0, "b" -> 2),
    FIELDS = Set("f"),
    USES = { ...PLAIN, texts: Set("x", "y"), large: Set("f") },
    RULES = { ...ALL, textFitsVersion: false },
  ).* from "./sync"
}

module syncTextAfterPurge {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("life", "f"),
    USES = { ...PLAIN, texts: Set("x"), records: true, born: true, large: Set("f") },
    RULES = { ...ALL, textFitsVersion: false },
  ).* from "./sync"
}

module syncEditWithoutText {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, texts: Set("x", "y"), large: Set("f") },
    RULES = { ...ALL, editNeedsText: false },
  ).* from "./sync"
}

module syncForgetsOwnText {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, texts: Set("x"), large: Set("f") },
    RULES = { ...ALL, keepsOwnText: false },
  ).* from "./sync"
}

module syncAsideHeadOnly {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, aside: true, repeat: false },
    RULES = { ...ALL, asideWholeChain: false },
  ).* from "./sync"
}

module syncRenameTorn {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("ice", "snow"),
    USES = { ...PLAIN, texts: Set("on", "off"), start: "on", renames: true },
    RULES = { ...ALL, renameIsWhole: false },
  ).* from "./sync"
}

module syncRenameKeepsEqual {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 2),
    FIELDS = Set("ice", "snow"),
    USES = { ...PLAIN, texts: Set("on", "off"), start: "on", renames: true },
    RULES = { ...ALL, renameWritesEqual: false },
  ).* from "./sync"
}

module syncNoResend {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, restores: 1 },
    RULES = { ...ALL, resend: false },
  ).* from "./sync"
}

module syncResendLast {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, alone: true, restores: 1 },
    RULES = { ...ALL, resendInPlace: false },
  ).* from "./sync"
}

module syncResendUnsent {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, alone: true, replace: true, restores: 1 },
    RULES = { ...ALL, resendSent: false },
  ).* from "./sync"
}

module syncResendAlone {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("life", "f"),
    USES = { ...PLAIN, records: true, alone: true, aside: true, restores: 1 },
    RULES = { ...ALL, resendNeeds: false },
  ).* from "./sync"
}

module syncResendPurgeAlone {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("life"),
    USES = { ...PLAIN, records: true, born: true, kid: "inside", alone: true, aside: true, repeat: false, restores: 1 },
    RULES = { ...ALL, resendNeeds: false },
  ).* from "./sync"
}

// The client stores the versions of the record that a purge names and not those of the child.
module syncStoresRecordOnly {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("life"),
    USES = { ...PLAIN, records: true, born: true, kid: "inside", alone: true, aside: true, repeat: false, restores: 1 },
    RULES = { ...ALL, storesBelow: false },
  ).* from "./sync"
}

module syncCoverRefused {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, repeat: false, restores: 1 },
    RULES = { ...ALL, coverOnlyResent: false },
  ).* from "./sync"
}

module syncResendHidden {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("life", "f"),
    USES = { ...PLAIN, records: true, alone: true, aside: true, restores: 1 },
    RULES = { ...ALL, resendShown: false },
  ).* from "./sync"
}

module syncLostEndsHeld {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, texts: Set("x"), alone: true, repeat: false, restores: 1, omits: true },
    RULES = { ...ALL, lostKeepsHeld: false },
  ).* from "./sync"
}

module syncDecideBlind {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, texts: Set("x", "y"), large: Set("f"), alone: true, repeat: false, restores: 1, decides: true },
    RULES = { ...ALL, compareInEpoch: false },
  ).* from "./sync"
}

module syncResendDropsRefused {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, texts: Set("x", "y"), alone: true, repeat: false, restores: 1 },
    RULES = { ...ALL, keepsRefused: false },
  ).* from "./sync"
}

module syncDraftShows {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, texts: Set("x", "y"), aside: true, repeat: false, restores: 1 },
    RULES = { ...ALL, laterHidesWaiting: false },
  ).* from "./sync"
}

// A command that goes again, or that a page of the copy behind the screen names, stands over the
// first copy.
module syncResendShows {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 3, "b" -> 0),
    FIELDS = Set("f", "g"),
    USES = { ...PLAIN, alone: true, repeat: false, restores: 1 },
    RULES = { ...ALL, firstCopyStands: false },
  ).* from "./sync"
}
