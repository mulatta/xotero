// -*- mode: Bluespec; -*-
// The instances of spec/sync.qnt that keep every rule. The check searches every state of
// the modules before syncTwoEdits with TLC, and samples the others. An instance with a
// restore or with answers that overtake is small enough to search, except syncRestorePages
// and syncEverything, which turns every use on. syncPagesAfterRestore is syncRestorePages
// from the state right after the restore, and is searched. syncRenameForgotten is
// syncRenameExpires from the state in which the server has forgotten a rename that it
// applied, with one edit left for the second client, and is searched.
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

module syncRename {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("ice", "snow"),
    USES = { ...PLAIN, texts: Set("on", "off"), start: "on", renames: true },
    RULES = ALL,
  ).* from "./sync"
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

module syncPagesAfterRestore {
  import rules.* from "./sync"

  // A restore has kept a write of client a, which a knows of. The check cuts a module
  // after its import for TLC, so the state that the search begins at stands before it.
  pure val KEPT = { version: 11, text: "", at: 1 }
  pure val RESTORED = {
    server: {
      epoch: 1,
      head: 1,
      time: 0,
      cells: FIRST.set("f", KEPT),
      outcomes: Set({ id: 11, cell: "f", result: "applied", at: 1, version: 11, time: 0 }),
      decided: Set(11),
      applied: Set(11),
    },
    copies: CLIENTS.mapBy(who => {
      epoch: 0,
      cursor: if (who == "a") 1 else 0,
      shadow: if (who == "a") FIRST.set("f", KEPT) else FIRST,
      frozen: FIRST,
      rebuildTo: 0,
      written: Set(),
      highest: CELLS.mapBy(f => if (who == "a" and f == "f") { id: 11, at: 1 } else UNMARKED),
    }),
    logs: CLIENTS.mapBy(who =>
      if (who == "a") [{ ...draft("a", [], "set", "f", "", NOTHING, 0, Set({ cell: "f", version: 0 }), "", 0), state: "applied", epoch: 0, version: 11 }]
      else []
    ),
    screens: CLIENTS.mapBy(who => {
      val first = CELLS.map(f => { cell: f, known: FIRST.get(f) })
      if (who == "a") first.union(Set({ cell: "f", known: { ...KEPT, at: 0 } }, { cell: "f", known: KEPT })) else first
    }),
    ghost: { restores: 1, backs: 0, twice: false, lied: false, shut: false, lost: false, order: false, deaf: false, nameless: false, unstamped: false, rewrote: false, renamedAt: 0, decisions: Set({ id: 11, epoch: 0, applied: true }) },
  }

  action restored = all {
    server' = RESTORED.server,
    clock' = 0,
    copies' = RESTORED.copies,
    logs' = RESTORED.logs,
    screens' = RESTORED.screens,
    requests' = Set(),
    replies' = Set(),
    pages' = Set(),
    texts' = Set(),
    backup' = Set(),
    ghost' = RESTORED.ghost,
  }

  import sync(
    EDITS = Map("a" -> 1, "b" -> 2),
    FIELDS = Set("f", "g"),
    USES = { ...PLAIN, repeat: false, restores: 1 },
    RULES = ALL,
  ).* from "./sync"

  // The model reaches the state that the search begins at.
  run reachesRestoredTest =
    init
      .then(edit("a", "f", NOTHING, "", 0))
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(hearAny("a", false))
      .then(readFeed("a"))
      .then(takeAnyPage("a", false))
      .then(save)
      .then(restore(false))
      .expect(and {
        server == RESTORED.server,
        clock == 0,
        copies == RESTORED.copies,
        logs == RESTORED.logs,
        screens == RESTORED.screens,
        requests == Set(),
        replies == Set(),
        pages == Set(),
        texts == Set(),
        backup == Set(),
        ghost == RESTORED.ghost,
      })

  // Client b writes two cells while the second copy of client a loads. The first page
  // ends before the head, which has moved on, and client a goes on showing its first copy.
  run headMovesOnTest =
    restored
      .then(reset("a"))
      .then(reset("b"))
      .then(edit("b", "g", NOTHING, "", 0))
      .expect(editWhileRebuilding)
      .then(readFeed("b"))
      .then(takeAnyPage("b", false))
      .then(edit("b", "f", KEPT, "", 0))
      .then(send("b"))
      .then(receiveAny("b", false, true))
      .then(readFeed("a"))
      .expect(partialPage and headMovesOn)
      .then(takeAnyPage("a", false))
      .expect(rebuilding(copies.get("a")) and view(copies.get("a"), logs.get("a"), "f") == KEPT and ownWritesStay)
      .then(readFeed("a"))
      .then(takeAnyPage("a", false))
      .expect(not(rebuilding(copies.get("a"))) and view(copies.get("a"), logs.get("a"), "f").version == 22 and ownWritesStay)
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

module syncRenameExpires {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 2),
    FIELDS = Set("ice", "snow"),
    USES = { ...PLAIN, texts: Set("on", "off"), start: "on", renames: true, ticks: 4 },
    RULES = ALL,
  ).* from "./sync"
}

module syncRenameForgotten {
  import rules.* from "./sync"

  // Client a renamed the tag. The server applied the rename and has forgotten its outcome, and no
  // answer reached a. A removal of the new name, on the rename, waits behind it. The rename is
  // too old to be decided, the removal is not, and the time stands. Behind this state the
  // removal proves the rename without a number, and a shows the old name of its copy, which is
  // older than the rename. No sampled run of syncRenameExpires gets there, so the search begins
  // here. The check cuts a module after its import for TLC, so the state stands before it.
  pure val FORGOTTEN = {
    server: {
      epoch: 0,
      head: 1,
      time: 4,
      cells: FIRST.set("ice", { version: 11, text: "off", at: 1 }).set("snow", { version: 11, text: "on", at: 1 }),
      outcomes: Set(),
      decided: Set(11),
      applied: Set(11),
    },
    copies: CLIENTS.mapBy(_ => {
      epoch: 0,
      cursor: 0,
      shadow: FIRST,
      frozen: FIRST,
      rebuildTo: 0,
      written: Set(),
      highest: CELLS.mapBy(_ => UNMARKED),
    }),
    logs: CLIENTS.mapBy(who => {
      val rename = draft("a", [], "rename", "ice", "off", FIRST.get("ice"), 0, Set({ cell: "ice", version: 1 }, { cell: "snow", version: 0 }), "", 0)
      if (who == "a") [rename, draft("a", [rename], "set", "snow", "off", { version: 11, text: "on", at: 0 }, 0, Set({ cell: "snow", version: 11 }), "on", 2)]
      else []
    }),
    screens: CLIENTS.mapBy(who => {
      val first = CELLS.map(f => { cell: f, known: FIRST.get(f) })
      if (who == "a") first.union(Set(
        { cell: "ice", known: { version: 11, text: "off", at: 0 } },
        { cell: "snow", known: { version: 11, text: "on", at: 0 } },
        { cell: "snow", known: { version: 12, text: "off", at: 0 } },
      ))
      else first
    }),
    ghost: { restores: 0, backs: 0, twice: false, lied: false, shut: false, lost: false, order: false, deaf: false, nameless: false, unstamped: false, rewrote: false, renamedAt: 1, decisions: Set({ id: 11, epoch: 0, applied: true }) },
  }

  action forgotten = all {
    server' = FORGOTTEN.server,
    clock' = 4,
    copies' = FORGOTTEN.copies,
    logs' = FORGOTTEN.logs,
    screens' = FORGOTTEN.screens,
    requests' = Set(),
    replies' = Set(),
    pages' = Set(),
    texts' = Set(),
    backup' = Set(),
    ghost' = FORGOTTEN.ghost,
  }

  import sync(
    EDITS = Map("a" -> 2, "b" -> 1),
    FIELDS = Set("ice", "snow"),
    USES = { ...PLAIN, texts: Set("on", "off"), start: "on", renames: true, ticks: 4 },
    RULES = ALL,
  ).* from "./sync"

  // The model reaches the state that the search begins at.
  run reachesForgottenTest =
    init
      .then(rename("a", "ice", 0))
      .then(send("a"))
      .then(receiveAny("a", false, false))
      .then(2.reps(_ => tick))
      .then(edit("a", "snow", view(copies.get("a"), logs.get("a"), "snow"), "off", 0))
      .then(2.reps(_ => tick))
      .then(nondet o = server.outcomes.oneOf() forget(o))
      .expect(and {
        server == FORGOTTEN.server,
        clock == 4,
        copies == FORGOTTEN.copies,
        logs == FORGOTTEN.logs,
        screens == FORGOTTEN.screens,
        requests == Set(),
        replies == Set(),
        pages == Set(),
        texts == Set(),
        backup == Set(),
        ghost == FORGOTTEN.ghost,
      })

  // The removal proves the rename, and the old name shows the copy, which is older than the
  // rename.
  run oldNameFromTheCopyTest =
    forgotten
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(hearAny("a", false))
      .expect(view(copies.get("a"), logs.get("a"), "ice") == FIRST.get("ice") and ownWritesStay and knowsApplied)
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
