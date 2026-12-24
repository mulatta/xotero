// -*- mode: Bluespec; -*-
// The instances of spec/sync.qnt that keep every rule. The check searches every state of
// the modules before syncTwoEdits with TLC, and samples the others. An instance with a
// restore or with answers that overtake is small enough to search, except syncRestorePages
// and syncEverything, which turns every use on.
module syncPages {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f", "g"),
    USES = PLAIN,
    RULES = ALL,
  ).* from "./sync"
}

module syncConverges {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = PLAIN,
    RULES = ALL,
  ).* from "./sync"

  // Both clients edit, and the copies are equal once the edits have stopped.
  run finishedTest =
    init
      .then(edit("a", "f", NOTHING, "", 0))
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(hearAny("a", false))
      .then(readFeed("b"))
      .then(takeAnyPage("b", false))
      .then(edit("b", "f", copies.get("b").shadow.get("f"), "", 0))
      .then(send("b"))
      .then(receiveAny("b", false, true))
      .then(hearAny("b", false))
      .then(readFeed("a"))
      .then(takeAnyPage("a", false))
      .then(readFeed("b"))
      .then(takeAnyPage("b", false))
      .expect(finished and server.cells.get("f").version == 21)
}

module syncRecords {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("life", "f"),
    USES = { ...PLAIN, records: true, born: true },
    RULES = ALL,
  ).* from "./sync"
}

module syncCreation {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("life", "f"),
    USES = { ...PLAIN, records: true, aside: true },
    RULES = ALL,
  ).* from "./sync"
}

module syncEqual {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, texts: Set("x") },
    RULES = ALL,
  ).* from "./sync"
}

module syncEqualEdit {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 3, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, texts: Set("x"), start: "x", alone: true },
    RULES = ALL,
  ).* from "./sync"
}

module syncAside {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, aside: true },
    RULES = ALL,
  ).* from "./sync"
}

module syncAsideConverges {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, aside: true, repeat: false },
    RULES = ALL,
  ).* from "./sync"
}

module syncOvertake {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, overtake: true, repeat: false },
    RULES = ALL,
  ).* from "./sync"

  // The answer to the second request is heard before the answer to the first.
  run replyOvertakesTest =
    init
      .then(edit("a", "f", NOTHING, "", 0))
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(edit("a", "f", { version: 11, text: "", at: 0 }, "", 0))
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .expect(replies.size() == 2)
      .then(nondet r = replies.filter(x => not(x.old)).oneOf() hear(r, false))
      .expect(replyOvertook and logs.get("a").select(x => x.state == "applied").length() == 2)
      .then(hearAny("a", false))
      .expect(replies == Set() and logs.get("a").select(x => x.state == "applied").length() == 2 and nothingDropped and ownWritesStay)

  // The second page of the feed is taken before the first.
  run pageOvertakesTest =
    init
      .then(edit("a", "f", NOTHING, "", 0))
      .then(send("a"))
      .then(receiveAny("a", false, false))
      .then(readFeed("b"))
      .then(edit("a", "f", { version: 11, text: "", at: 0 }, "", 0))
      .then(send("a"))
      .then(receiveAny("a", false, false))
      .then(readFeed("b"))
      .expect(pages.size() == 2)
      .then(nondet p = pages.filter(x => not(x.old)).oneOf() takePage(p, false))
      .expect(pageOvertook and copies.get("b").cursor == 2)
      .then(takeAnyPage("b", false))
      .expect(pages == Set() and copies.get("b").shadow.get("f").version == 12 and feedComplete)
}

module syncRestore {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, restores: 1 },
    RULES = ALL,
  ).* from "./sync"

  // A request is on its way when the restore comes. The client still waits for an answer
  // while its second copy loads, and the copies are equal in the end.
  run restoreTest =
    init
      .then(edit("a", "f", NOTHING, "", 0))
      .then(send("a"))
      .then(receiveAny("a", true, false))
      .then(save)
      .then(restore(false))
      .expect(lateRequestAfterRestore)
      .then(receiveAny("a", false, true))
      .expect(replies == Set())
      .then(reset("a"))
      .expect(editWhileRebuilding)
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(hearAny("a", false))
      .then(readFeed("a"))
      .then(takeAnyPage("a", false))
      .then(reset("b"))
      .then(readFeed("b"))
      .then(takeAnyPage("b", false))
      .expect(settled and exactlyOnce and nothingDropped)
}

module syncRestoreTwoEdits {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, alone: true, restores: 1 },
    RULES = ALL,
  ).* from "./sync"
}

module syncTwoRestores {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, repeat: false, restores: 2 },
    RULES = ALL,
  ).* from "./sync"

  // Two restores with an edit between them. The second one takes the edit away.
  run editBetweenRestoresTest =
    init
      .then(save)
      .then(restore(true))
      .then(reset("a"))
      .then(edit("a", "f", NOTHING, "", 0))
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(hearAny("a", false))
      .then(restore(false))
      .expect(editBetweenRestores and server.epoch == 2 and server.applied == Set())
      .then(reset("a"))
      .then(reset("b"))
      .then(readFeed("a"))
      .then(takeAnyPage("a", false))
      .then(readFeed("b"))
      .then(takeAnyPage("b", false))
      .expect(settled and nothingDropped and ownWritesStay)
}

module syncTickets {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, alone: true, ticks: 6, backs: 1, skew: Set(-1, 0, 1, 2) },
    RULES = ALL,
  ).* from "./sync"
}

module syncTicketsRestore {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, alone: true, restores: 1, ticks: 5, backs: 1 },
    RULES = ALL,
  ).* from "./sync"
}

module syncExpired {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, alone: true, repeat: false, ticks: 4 },
    RULES = ALL,
  ).* from "./sync"

  // The outcome is forgotten, and the command is expired when it is asked again. Its own
  // later edit is applied and has written, which shows that it was applied.
  run expiredThenBaseTest =
    init
      .then(edit("a", "f", NOTHING, "", 0))
      .then(send("a"))
      .then(receiveAny("a", false, false))
      .then(4.reps(_ => tick))
      .then(nondet o = server.outcomes.oneOf() forget(o))
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(hearAny("a", false))
      .expect(expiredYetApplied and exactlyOnce)
      .then(edit("a", "f", { version: 11, text: "", at: 0 }, "", 0))
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(hearAny("a", false))
      .expect(logs.get("a").select(x => x.state == "applied").length() == 2 and knowsApplied and nothingDropped and exactlyOnce)
}

module syncLateAnswer {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, alone: true, overtake: true, ticks: 4 },
    RULES = ALL,
  ).* from "./sync"

  // The answer "applied" is delayed past the answer "expired". It still counts.
  run lateAnswerTest =
    init
      .then(edit("a", "f", NOTHING, "", 0))
      .then(send("a"))
      .then(receiveAny("a", true, true))
      .then(4.reps(_ => tick))
      .then(nondet o = server.outcomes.oneOf() forget(o))
      .then(receiveAny("a", false, true))
      .expect(replies.size() == 2)
      .then(nondet r = replies.filter(x => not(x.old)).oneOf() hear(r, false))
      .expect(replyOvertook and expiredYetApplied)
      .then(hearAny("a", false))
      .expect(logs.get("a").head().state == "applied" and knowsApplied and nothingDropped)
}

module syncEarly {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, texts: Set("x", "y"), start: "x", alone: true, repeat: false, ticks: 1, skew: Set(0, 2) },
    RULES = ALL,
  ).* from "./sync"

  // An early command with an edit that builds on it and sets the old value back. Both
  // are early, and both are applied in their order when they are sent again in time.
  run earlyChainTest =
    init
      .then(edit("a", "f", FIRST.get("f"), "y", 2))
      .then(edit("a", "f", { version: 11, text: "y", at: 0 }, "x", 0))
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .expect(earlyChain and server.decided == Set())
      .then(hearAny("a", false))
      .expect(outbox(logs.get("a")).length() == 2)
      .then(tick)
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(hearAny("a", false))
      .expect(server.cells.get("f") == { version: 12, text: "x", at: 2 } and outbox(logs.get("a")).length() == 0 and inOrder and validIsDecided)
}

module syncFamily {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("life"),
    USES = { ...PLAIN, records: true, born: true, kid: "new" },
    RULES = ALL,
  ).* from "./sync"
}

module syncFamilyMoved {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("life"),
    USES = { ...PLAIN, records: true, born: true, kid: "born" },
    RULES = ALL,
  ).* from "./sync"
}

module syncFamilyWhole {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("life", "f"),
    USES = { ...PLAIN, records: true, born: true, kid: "inside" },
    RULES = ALL,
  ).* from "./sync"
}

module syncFamilyCreation {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("life"),
    USES = { ...PLAIN, records: true, kid: "new", aside: true },
    RULES = ALL,
  ).* from "./sync"
}

module syncMoveReplaced {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 3, "b" -> 0),
    FIELDS = Set("life"),
    USES = { ...PLAIN, records: true, kid: "born", replace: true, aside: true, alone: true, repeat: false },
    RULES = ALL,
  ).* from "./sync"
}

module syncNote {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, texts: Set("x"), large: Set("f") },
    RULES = ALL,
  ).* from "./sync"

  // The text of a large note arrives again after the note has changed. It is not stored.
  run staleTextTest =
    init
      .then(edit("b", "f", NOTHING, "x", 0))
      .then(send("b"))
      .then(receiveAny("b", false, true))
      .then(readFeed("a"))
      .then(takeAnyPage("a", false))
      .then(askText("a", "f"))
      .then(takeAnyText("a", true))
      .expect(textArrived)
      .then(edit("a", "f", copies.get("a").shadow.get("f"), "x", 0))
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(hearAny("a", false))
      .then(readFeed("a"))
      .then(takeAnyPage("a", false))
      .expect(staleText and copies.get("a").shadow.get("f") == { version: 11, text: "x", at: 2 })
      .then(takeAnyText("a", false))
      .expect(texts == Set() and copies.get("a").shadow.get("f") == { version: 11, text: "x", at: 2 } and feedComplete)
}

module syncNotePurge {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("life", "f"),
    USES = { ...PLAIN, texts: Set("x"), records: true, born: true, large: Set("f") },
    RULES = ALL,
  ).* from "./sync"

  // The text of a large note arrives after the purge of its record. It is not stored.
  run textAfterPurgeTest =
    init
      .then(edit("b", "f", NOTHING, "x", 0))
      .then(send("b"))
      .then(receiveAny("b", false, true))
      .then(readFeed("a"))
      .then(takeAnyPage("a", false))
      .then(askText("a", "f"))
      .then(purge("a", 0))
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(hearAny("a", false))
      .then(readFeed("a"))
      .then(takeAnyPage("a", false))
      .expect(textAfterPurge and purgeApplied)
      .then(takeAnyText("a", false))
      .expect(texts == Set() and copies.get("a").shadow.get("f") == NOTHING and purgeIsFinal)
}

module syncNoteRestore {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 0, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, texts: Set("x"), large: Set("f"), repeat: false, restores: 1 },
    RULES = ALL,
  ).* from "./sync"

  // The text of a large note arrives after a restore took the note away.
  run textAfterRestoreTest =
    init
      .then(save)
      .then(edit("b", "f", NOTHING, "x", 0))
      .then(send("b"))
      .then(receiveAny("b", false, true))
      .then(hearAny("b", false))
      .then(readFeed("a"))
      .then(takeAnyPage("a", false))
      .then(askText("a", "f"))
      .then(restore(false))
      .then(reset("a"))
      .expect(textAfterRestore)
      .then(takeAnyText("a", false))
      .expect(texts == Set() and copies.get("a").shadow.get("f") == NOTHING and feedComplete)
}

module syncTwoEdits {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 1),
    FIELDS = Set("f"),
    USES = PLAIN,
    RULES = ALL,
  ).* from "./sync"
}

module syncTwoEditsPages {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 1),
    FIELDS = Set("f", "g"),
    USES = PLAIN,
    RULES = ALL,
  ).* from "./sync"
}

module syncRecordsTwoFields {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 1),
    FIELDS = Set("life", "f", "g"),
    USES = { ...PLAIN, records: true, born: true, parts: true },
    RULES = ALL,
  ).* from "./sync"
}

module syncCreationTwo {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 1),
    FIELDS = Set("life", "f"),
    USES = { ...PLAIN, records: true },
    RULES = ALL,
  ).* from "./sync"
}

module syncEqualTexts {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 2),
    FIELDS = Set("f"),
    USES = { ...PLAIN, texts: Set("x", "y") },
    RULES = ALL,
  ).* from "./sync"
}

module syncReplace {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, replace: true },
    RULES = ALL,
  ).* from "./sync"
}

module syncParts {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, parts: true },
    RULES = ALL,
  ).* from "./sync"
}

module syncAsideTwo {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, replace: true, aside: true },
    RULES = ALL,
  ).* from "./sync"
}

module syncRestorePages {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 2),
    FIELDS = Set("f", "g"),
    USES = { ...PLAIN, repeat: false, restores: 1 },
    RULES = ALL,
  ).* from "./sync"
}

module syncEverything {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 3, "b" -> 2),
    FIELDS = Set("life", "f"),
    USES = { ...PLAIN, texts: Set("x", "y"), records: true, born: true, kid: "new", large: Set("f"), replace: true, parts: true, overtake: true, aside: true, restores: 2, ticks: 5, backs: 1, skew: Set(0, 2) },
    RULES = ALL,
  ).* from "./sync"
}
