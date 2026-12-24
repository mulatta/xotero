// -*- mode: Bluespec; -*-
// Traces of spec/sync.qnt, one for each case that the instances have to contain. Each is
// the shortest path to its case, so the tests of the server and of the client can replay
// it. A module whose name ends in a rule that it drops is expected to fail.
module sync_test {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 2),
    FIELDS = Set("f"),
    USES = { ...PLAIN, restores: 2 },
    RULES = ALL,
  ).* from "./sync"

  pure val A1: Known = { version: 11, text: "", at: 0 }
  pure val B1: Known = { version: 21, text: "", at: 0 }

  def stateOf(who: str, id: int): str = logs.get(who).select(x => x.id == id).head().state

  action write(who: str, seen: Known): bool = edit(who, "f", seen, "", 0)

  action deliver(who: str): bool =
    send(who).then(receiveAny(who, false, true)).then(hearAny(who, false))

  action pullAll(who: str): bool =
    readFeed(who).then(takeAnyPage(who, false))

  run repeatedCommandTest =
    init
      .then(write("a", NOTHING))
      .then(send("a"))
      .then(receiveAny("a", true, false))
      .then(pullAll("b"))
      .then(write("b", { version: 11, text: "", at: 1 }))
      .then(deliver("b"))
      .then(receiveAny("a", false, true))
      .then(hearAny("a", false))
      .expect(and {
        server.cells.get("f") == { version: 21, text: "", at: 2 },
        stateOf("a", 11) == "applied",
        exactlyOnce,
      })

  run conflictTest =
    init
      .then(write("a", NOTHING))
      .then(write("b", NOTHING))
      .then(deliver("a"))
      .then(deliver("b"))
      .expect(and {
        server.cells.get("f").version == 11,
        stateOf("b", 21) == "refused",
        logs.get("b").head().text == "",
      })

  run staleEditorTest =
    init
      .then(write("a", NOTHING))
      .then(deliver("a"))
      .then(pullAll("b"))
      .expect(view(copies.get("b"), logs.get("b"), "f").version == 11)
      .then(write("b", NOTHING))
      .then(deliver("b"))
      .expect(server.cells.get("f").version == 11 and noLostUpdate)

  run editOnOwnPendingEditTest =
    init
      .then(write("a", NOTHING))
      .then(write("a", A1))
      .then(deliver("a"))
      .expect(server.cells.get("f") == { version: 12, text: "", at: 2 } and noLostUpdate)

  run ownWriteStaysTest =
    init
      .then(write("a", NOTHING))
      .then(deliver("a"))
      .expect(copies.get("a").cursor == 0 and view(copies.get("a"), logs.get("a"), "f").version == 11)
      .then(pullAll("a"))
      .expect(copies.get("a").written == Set() and view(copies.get("a"), logs.get("a"), "f").version == 11)

  // The feed shows the write before any answer does. The command counts as applied, and
  // the answer that comes later changes nothing.
  run feedBeforeAnswerTest =
    init
      .then(write("a", NOTHING))
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(pullAll("a"))
      .expect(stateOf("a", 11) == "applied" and knowsApplied)
      .then(hearAny("a", false))
      .expect(stateOf("a", 11) == "applied" and copies.get("a").written == Set())

  run lateRequestAfterRestoreTest =
    init
      .then(save)
      .then(write("a", NOTHING))
      .then(send("a"))
      .then(restore(false))
      .then(receiveAny("a", false, true))
      .expect(server.head == 0 and server.applied == Set())
      .then(reset("a"))
      .then(deliver("a"))
      .expect(server.cells.get("f").version == 11)

  // An answer of the old epoch arrives after the restore took the write away. The
  // client ignores it and sends the command again.
  run lateAnswerAfterRestoreTest =
    init
      .then(save)
      .then(write("a", NOTHING))
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(restore(false))
      .then(reset("a"))
      .then(hearAny("a", false))
      .expect(open(logs.get("a").head()) and server.applied == Set())
      .then(deliver("a"))
      .expect(server.cells.get("f").version == 11 and stateOf("a", 11) == "applied" and nothingDropped)

  run sameNumberAfterRestoreTest =
    init
      .then(save)
      .then(write("b", NOTHING))
      .then(deliver("b"))
      .then(pullAll("a"))
      .then(write("a", { version: 21, text: "", at: 1 }))
      .then(restore(false))
      .then(reset("b"))
      .then(write("b", NOTHING))
      .then(deliver("b"))
      .then(reset("a"))
      .then(deliver("a"))
      .expect(and {
        server.cells.get("f") == { version: 22, text: "", at: 1 },
        stateOf("a", 11) == "refused",
        noLostUpdate,
      })

  run firstCopyStaysWhileRebuildingTest =
    init
      .then(write("a", NOTHING))
      .then(deliver("a"))
      .then(pullAll("b"))
      .then(save)
      .then(restore(false))
      .then(reset("b"))
      .expect(rebuilding(copies.get("b")) and view(copies.get("b"), logs.get("b"), "f").version == 11)
      .then(write("b", { version: 11, text: "", at: 1 }))
      .then(deliver("b"))
      .expect(server.cells.get("f").version == 21 and ownWritesStay)

  // Two restores with an edit between them: the second one takes that edit away.
  run editBetweenRestoresTest =
    init
      .then(save)
      .then(restore(true))
      .then(reset("a"))
      .then(write("a", NOTHING))
      .then(deliver("a"))
      .then(pullAll("a"))
      .then(restore(false))
      .expect(editBetweenRestores and server.epoch == 2 and server.head == 0)
      .then(reset("a"))
      .then(reset("b"))
      .then(pullAll("a"))
      .then(pullAll("b"))
      .expect(settled and stateOf("a", 11) == "applied" and nothingDropped)
}

// An equal value is applied and writes nothing. The answer names the version of the
// cell, and the next edit builds on it before the feed delivers the cell.
module equal_test {
  import rules.* from "./sync"
  const KEEP_EQUAL: bool
  const OUTCOME_VERSION: bool
  import sync(
    EDITS = Map("a" -> 2, "b" -> 2),
    FIELDS = Set("f"),
    USES = { ...PLAIN, texts: Set("x", "y") },
    RULES = { ...ALL, keepEqual: KEEP_EQUAL, outcomeVersion: OUTCOME_VERSION },
  ).* from "./sync"

  def stateOf(who: str, id: int): str = logs.get(who).select(x => x.id == id).head().state

  action deliver(who: str): bool =
    send(who).then(receiveAny(who, false, true)).then(hearAny(who, false))

  run editOnEqualTest =
    init
      .then(edit("b", "f", NOTHING, "x", 0))
      .then(deliver("b"))
      .then(edit("a", "f", NOTHING, "x", 0))
      .then(deliver("a"))
      .expect(and {
        server.cells.get("f") == { version: 21, text: "x", at: 1 },
        server.head == 1,
        stateOf("a", 11) == "applied",
        equalApplied,
      })
      .then(edit("a", "f", view(copies.get("a"), logs.get("a"), "f"), "y", 0))
      .expect(editOnEqual)
      .then(deliver("a"))
      .expect(server.cells.get("f") == { version: 12, text: "y", at: 2 } and stateOf("a", 12) == "applied" and noLostUpdate)
}

module equalTestKept {
  import equal_test(KEEP_EQUAL = true, OUTCOME_VERSION = true).*
}

module equalTestWritten {
  import equal_test(KEEP_EQUAL = false, OUTCOME_VERSION = true).*
}

module equalTestOwnId {
  import equal_test(KEEP_EQUAL = true, OUTCOME_VERSION = false).*
}

// The second copy of a client reads the feed after a restore while another client
// writes. A page ends at the head that the server had when the client met the epoch.
// It leaves out a cell that has changed again, so the copy lacks a value that the first
// copy shows. The client shows the second copy one page later.
module rebuild_test {
  import rules.* from "./sync"
  const GOAL_MOVES: bool
  import sync(
    EDITS = Map("a" -> 1, "b" -> 2),
    FIELDS = Set("f", "g"),
    USES = { ...PLAIN, restores: 1 },
    RULES = { ...ALL, goalMoves: GOAL_MOVES },
  ).* from "./sync"

  action deliver(who: str): bool =
    send(who).then(receiveAny(who, false, true)).then(hearAny(who, false))

  action pullAll(who: str): bool =
    readFeed(who).then(takeAnyPage(who, false))

  run secondCopyLosesNothingTest =
    init
      .then(edit("a", "f", NOTHING, "", 0))
      .then(deliver("a"))
      .then(pullAll("b"))
      .then(save)
      .then(restore(false))
      .then(reset("a"))
      .then(reset("b"))
      .then(edit("b", "g", NOTHING, "", 0))
      .then(edit("b", "f", { version: 11, text: "", at: 1 }, "", 0))
      .then(deliver("b"))
      .then(pullAll("a"))
      .expect(and {
        copies.get("a").cursor == 2,
        copies.get("a").shadow.get("f") == NOTHING,
        view(copies.get("a"), logs.get("a"), "f").version == 11,
        ownWritesStay,
      })
      .then(pullAll("a"))
      .expect(not(rebuilding(copies.get("a"))) and view(copies.get("a"), logs.get("a"), "f").version == 22 and ownWritesStay)
}

module rebuildTestMoves {
  import rebuild_test(GOAL_MOVES = true).*
}

module rebuildTestStays {
  import rebuild_test(GOAL_MOVES = false).*
}

module record_test {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 2),
    FIELDS = Set("life", "f", "g"),
    USES = { ...PLAIN, records: true, born: true, replace: true, aside: true },
    RULES = ALL,
  ).* from "./sync"

  def stateOf(who: str, id: int): str = logs.get(who).select(x => x.id == id).head().state

  action deliver(who: str): bool =
    send(who).then(receiveAny(who, false, true)).then(hearAny(who, false))

  action pullAll(who: str): bool =
    readFeed(who).then(takeAnyPage(who, false))

  run purgeBehindOwnEditTest =
    init
      .then(edit("a", "g", NOTHING, "", 0))
      .then(edit("b", "f", NOTHING, "", 0))
      .then(deliver("b"))
      .then(purge("a", 0))
      .then(deliver("a"))
      .expect(live(server.cells, LIFE) and server.cells.get("f").version == 21)

  run lateAnswerAfterPurgeTest =
    init
      .then(edit("a", "f", NOTHING, "", 0))
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(pullAll("b"))
      .then(purge("b", 0))
      .then(deliver("b"))
      .then(pullAll("a"))
      .then(hearAny("a", false))
      .expect(copies.get("a").written == Set() and view(copies.get("a"), logs.get("a"), "f") == NOTHING and purgeIsFinal)

  // A purge arrives while an edit of the record waits. The screen shows nothing of the
  // record, the edit stays in the outbox, and its text is kept when it is refused.
  run purgeHidesWaitingTest =
    init
      .then(edit("a", "f", NOTHING, "", 0))
      .then(purge("b", 0))
      .then(deliver("b"))
      .then(pullAll("a"))
      .expect(and {
        waitingHidden,
        view(copies.get("a"), logs.get("a"), "f") == NOTHING,
        outbox(logs.get("a")).length() == 1,
        purgeIsFinal,
      })
      .then(deliver("a"))
      .expect(stateOf("a", 11) == "refused" and logs.get("a").head().text == "" and nothingDropped)

  run replaceTest =
    init
      .then(edit("a", "f", NOTHING, "", 0))
      .then(edit("a", "f", { version: 11, text: "", at: 0 }, "", 0))
      .expect(outbox(logs.get("a")).length() == 1 and outbox(logs.get("a")).head().base == 0 and stateOf("a", 11) == "replaced")
      .then(deliver("a"))
      .expect(server.cells.get("f") == { version: 12, text: "", at: 1 } and nothingDropped)

  run secondTabTest =
    init
      .then(edit("a", "f", NOTHING, "", 0))
      .then(edit("a", "f", NOTHING, "", 0))
      .expect(outbox(logs.get("a")).length() == 1 and stateOf("a", 12) == "local")

  run asideYetAppliedTest =
    init
      .then(edit("a", "f", NOTHING, "", 0))
      .then(send("a"))
      .then(receiveAny("a", false, false))
      .then(putAside("a"))
      .expect(putAsideYetApplied)
      .then(askAside("a", 0))
      .then(receiveAny("a", false, true))
      .then(hearAny("a", false))
      .expect(asides(logs.get("a")).length() == 0 and stateOf("a", 11) == "applied")

  // A command is put aside with the one that builds on it. Both are decided later, the
  // older one first, and the copies are equal again.
  run asideChainGoesOnTest =
    init
      .then(edit("a", "f", NOTHING, "", 0))
      .then(send("a"))
      .then(receiveAny("a", false, false))
      .then(edit("a", "f", { version: 11, text: "", at: 0 }, "", 0))
      .then(send("a"))
      .then(putAside("a"))
      .expect(chainPutAside and stateOf("a", 11) == "aside" and stateOf("a", 12) == "held")
      .then(receiveAny("a", false, false))
      .then(askAside("a", 0))
      .then(receiveAny("a", false, true))
      .then(hearAny("a", false))
      .expect(stateOf("a", 11) == "applied" and stateOf("a", 12) == "held")
      .then(askAside("a", 0))
      .then(receiveAny("a", false, true))
      .then(hearAny("a", false))
      .expect(stateOf("a", 12) == "applied" and inOrder and exactlyOnce)
      .then(pullAll("a"))
      .then(pullAll("b"))
      .expect(settled and server.cells.get("f").version == 12)
}

module creation_test {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 3, "b" -> 0),
    FIELDS = Set("life", "f"),
    USES = { ...PLAIN, records: true, aside: true },
    RULES = ALL,
  ).* from "./sync"

  def stateOf(who: str, id: int): str = logs.get(who).select(x => x.id == id).head().state

  action answerAside(who: str): bool =
    askAside(who, 0).then(receiveAny(who, false, true)).then(hearAny(who, false))

  // A creation is put aside together with an edit of the new record whose base is null.
  run creationPutAsideTest =
    init
      .then(create("a", 0))
      .then(edit("a", "f", NOTHING, "", 0))
      .expect(logs.get("a").nth(1).base == 0 and logs.get("a").nth(1).after == Set(11))
      .then(send("a"))
      .then(putAside("a"))
      .expect(creationPutAside and stateOf("a", 11) == "aside" and stateOf("a", 12) == "held")
      .then(receiveAny("a", false, false))
      .then(answerAside("a"))
      .then(answerAside("a"))
      .expect(and {
        stateOf("a", 11) == "applied",
        stateOf("a", 12) == "applied",
        server.cells.get("f").version == 12,
        inOrder,
        exactlyOnce,
      })
}

// A child moves while the creation of its new parent waits.
module move_test {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 3, "b" -> 0),
    FIELDS = Set("life"),
    USES = { ...PLAIN, records: true, kid: "born", replace: true, aside: true },
    RULES = ALL,
  ).* from "./sync"

  def stateOf(who: str, id: int): str = logs.get(who).select(x => x.id == id).head().state

  action move(base: Known, place: str): bool = edit("a", "place", base, place, 0)

  action receiveAlone(heard: bool): bool =
    nondet q = requests.filter(q => q.commands.length() == 1).oneOf()
    receive(q, false, heard)

  action answerAside: bool =
    askAside("a", 0).then(receiveAlone(true)).then(hearAny("a", false))

  // An edit that takes the place of another one waits for the parent that it names.
  run replacedMoveWaitsTest =
    init
      .then(create("a", 0))
      .then(move(FIRST.get("place"), "top"))
      .then(move({ version: 12, text: "top", at: 0 }, "in"))
      .expect(stateOf("a", 12) == "replaced" and logs.get("a").nth(2).base == 1)
      .then(send("a"))
      .then(putAside("a"))
      .expect(stateOf("a", 11) == "aside" and stateOf("a", 13) == "held")
      .then(answerAside)
      .then(answerAside)
      .expect(stateOf("a", 13) == "applied" and childInside and inOrder)

  // It does not wait for a parent that only the replaced one named.
  run replacedMoveGoesOnTest =
    init
      .then(create("a", 0))
      .then(move(FIRST.get("place"), "in"))
      .then(move({ version: 12, text: "in", at: 0 }, "top"))
      .then(send("a"))
      .then(putAside("a"))
      .expect(stateOf("a", 11) == "aside" and stateOf("a", 13) == "sent")
      .then(send("a"))
      .then(receiveAlone(true))
      .then(hearAny("a", false))
      .expect(stateOf("a", 13) == "applied" and server.decided == Set(13) and inOrder)

  // A move builds on the creation put aside and on an earlier move in the outbox. It
  // goes out after both have their outcome.
  run heldWaitsForOutboxTest =
    init
      .then(create("a", 0))
      .then(send("a"))
      .then(move(FIRST.get("place"), "top"))
      .then(send("a"))
      .then(move({ version: 12, text: "top", at: 0 }, "in"))
      .then(putAside("a"))
      .expect(stateOf("a", 11) == "aside" and stateOf("a", 12) == "sent" and stateOf("a", 13) == "held")
      .then(answerAside)
      .expect(stateOf("a", 11) == "applied" and outbox(needs(logs.get("a"), logs.get("a").nth(2))).length() == 1)
      .then(any { askAside("a", 0), send("a") })
      .then(nondet q = requests.filter(q => q.commands.length() == 1 and q.commands.head().id == 12).oneOf() receive(q, false, true))
      .then(hearAny("a", false))
      .then(answerAside)
      .expect(stateOf("a", 12) == "applied" and stateOf("a", 13) == "applied" and childInside and inOrder)
}

module family_test {
  import rules.* from "./sync"
  const CHILD: str
  import sync(
    EDITS = Map("a" -> 2, "b" -> 2),
    FIELDS = Set("life"),
    USES = { ...PLAIN, records: true, born: true, kid: CHILD },
    RULES = ALL,
  ).* from "./sync"

  def stateOf(who: str, id: int): str = logs.get(who).select(x => x.id == id).head().state

  action deliver(who: str): bool =
    send(who).then(receiveAny(who, false, true)).then(hearAny(who, false))

  action pullAll(who: str): bool =
    readFeed(who).then(takeAnyPage(who, false))

  action enter(who: str): bool =
    if (CHILD == "new") createKid(who, "in", 0) else edit(who, "place", FIRST.get("place"), "in", 0)

  // A purge and a child that enters the record, in both orders. The later one is refused.
  run purgeThenChildTest =
    init
      .then(purge("a", 0))
      .then(enter("b"))
      .then(deliver("a"))
      .then(deliver("b"))
      .expect(purgeApplied and stateOf("b", 21) == "refused" and childRefusedForPurge and noOrphan)

  run childThenPurgeTest =
    init
      .then(purge("a", 0))
      .then(enter("b"))
      .then(deliver("b"))
      .then(deliver("a"))
      .expect(childInside and stateOf("a", 11) == "refused" and purgeRefusedForChild and noOrphan)

  // The answer to the command that put the child into the record comes after the purge
  // of both. It adds no value of the child.
  run lateAnswerAfterFamilyPurgeTest =
    init
      .then(enter("a"))
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(pullAll("b"))
      .then(purge("b", 0))
      .then(deliver("b"))
      .then(pullAll("a"))
      .then(hearAny("a", false))
      .expect(and {
        familyPurged,
        stateOf("a", 11) == "applied",
        copies.get("a").written == Set(),
        view(copies.get("a"), logs.get("a"), PLACE) == NOTHING,
        purgeIsFinal,
        ownWritesStay,
      })
}

module familyTestCreated {
  import family_test(CHILD = "new").*
}

module whole_test {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 2),
    FIELDS = Set("life", "f"),
    USES = { ...PLAIN, records: true, born: true, kid: "inside" },
    RULES = ALL,
  ).* from "./sync"

  def stateOf(who: str, id: int): str = logs.get(who).select(x => x.id == id).head().state

  action deliver(who: str): bool =
    send(who).then(receiveAny(who, false, true)).then(hearAny(who, false))

  action pullAll(who: str): bool =
    readFeed(who).then(takeAnyPage(who, false))

  // A purge deletes the record and the child in it under one number. Another client
  // learns of both from one page and shows nothing of either.
  run familyPurgeTest =
    init
      .then(purge("a", 0))
      .then(deliver("a"))
      .expect(and {
        familyPurged,
        server.cells.get(LIFE) == { version: 11, text: "purged", at: 1 },
        server.cells.get(KID) == { version: 11, text: "purged", at: 1 },
        noOrphan,
      })
      .then(pullAll("b"))
      .expect(and {
        purged(copies.get("b").shadow, LIFE),
        purged(copies.get("b").shadow, KID),
        view(copies.get("b"), logs.get("b"), PLACE) == NOTHING,
        purgeIsFinal,
      })

  // A purge of a family and an edit of its first record by another device, in both
  // orders. The record stays with its child, or both are gone.
  run changeThenFamilyPurgeTest =
    init
      .then(purge("a", 0))
      .then(edit("b", "f", NOTHING, "", 0))
      .then(deliver("b"))
      .then(deliver("a"))
      .expect(and {
        stateOf("a", 11) == "refused",
        live(server.cells, LIFE),
        childInside,
        server.cells.get("f").version == 21,
        wholeFamily,
      })

  run familyPurgeThenChangeTest =
    init
      .then(purge("a", 0))
      .then(edit("b", "f", NOTHING, "", 0))
      .then(deliver("a"))
      .then(deliver("b"))
      .expect(familyPurged and stateOf("b", 21) == "refused" and logs.get("b").head().text == "" and wholeFamily)

  // The child leaves the record before the purge arrives. The purge named the child
  // where its user saw it, so it is refused and deletes neither.
  run childLeftThenFamilyPurgeTest =
    init
      .then(purge("a", 0))
      .then(edit("b", PLACE, FIRST.get(PLACE), "top", 0))
      .then(deliver("b"))
      .then(deliver("a"))
      .expect(and {
        stateOf("a", 11) == "refused",
        live(server.cells, LIFE),
        server.cells.get(PLACE) == { version: 21, text: "top", at: 1 },
        noLostUpdate,
        wholeFamily,
      })
}

module familyTestMoved {
  import family_test(CHILD = "born").*
}

module ticket_test {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, texts: Set("x", "y"), start: "x", overtake: true, restores: 1, ticks: 6, backs: 1, skew: Set(0, 1, 2) },
    RULES = ALL,
  ).* from "./sync"

  pure val START: Known = { version: 1, text: "x", at: 0 }
  pure val A1: Known = { version: 11, text: "y", at: 0 }

  def stateOf(who: str, id: int): str = logs.get(who).select(x => x.id == id).head().state

  action deliver(who: str): bool =
    send(who).then(receiveAny(who, false, true)).then(hearAny(who, false))

  action pullAll(who: str): bool =
    readFeed(who).then(takeAnyPage(who, false))

  action lose(who: str): bool =
    send(who).then(receiveAny(who, false, false))

  action days(n: int): bool = n.reps(_ => tick)

  action forgetAll: bool = nondet o = server.outcomes.oneOf() forget(o)

  // A command just under the age of W is decided. One of the age of W is expired.
  run lastDayTest =
    init
      .then(edit("a", "f", START, "y", 0))
      .then(edit("b", "f", START, "y", 0))
      .then(days(2))
      .then(deliver("a"))
      .expect(stateOf("a", 11) == "applied" and validIsDecided)
      .then(tick)
      .then(deliver("b"))
      .expect(stateOf("b", 21) == "expired" and server.decided == Set(11) and logs.get("b").head().text == "y")

  // A command that is S ahead is decided. One that is further ahead is early, stays in
  // the outbox and is decided when it is sent again in time.
  run aheadTest =
    init
      .then(edit("a", "f", START, "y", 1))
      .then(deliver("a"))
      .expect(stateOf("a", 11) == "applied" and validIsDecided)
      .then(edit("a", "f", view(copies.get("a"), logs.get("a"), "f"), "x", 2))
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(hearAny("a", true))
      .expect(stateOf("a", 12) == "new" and server.decided == Set(11) and server.outcomes.size() == 1)
      .then(tick)
      .then(send("a"))
      .then(receiveAny("a", false, false))
      .expect(earlyThenApplied and server.cells.get("f").version == 12 and validIsDecided)

  // An early command with an edit that builds on it and sets the old value back. Both
  // are early, and both are applied in their order later.
  run earlyChainTest =
    init
      .then(edit("a", "f", START, "y", 2))
      .then(edit("a", "f", A1, "x", 0))
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(hearAny("a", true))
      .expect(earlyChain and server.decided == Set() and outbox(logs.get("a")).length() == 2)
      .then(tick)
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(nondet r = replies.filter(x => not(x.old)).oneOf() hear(r, false))
      .expect(and {
        server.cells.get("f") == { version: 12, text: "x", at: 2 },
        stateOf("a", 11) == "applied",
        stateOf("a", 12) == "applied",
        inOrder,
      })

  // The outcome is forgotten and the command is asked again. It is expired and not
  // decided again. Then the feed delivers its id as the version of the cell.
  run expiredThenFeedTest =
    init
      .then(edit("a", "f", START, "y", 0))
      .then(lose("a"))
      .then(days(4))
      .then(forgetAll)
      .expect(server.outcomes == Set())
      .then(deliver("a"))
      .expect(stateOf("a", 11) == "expired" and expiredYetApplied and exactlyOnce and logs.get("a").head().text == "y")
      .then(pullAll("a"))
      .expect(stateOf("a", 11) == "applied" and knowsApplied and nothingDropped)

  run feedThenExpiredTest =
    init
      .then(edit("a", "f", START, "y", 0))
      .then(lose("a"))
      .then(days(4))
      .then(forgetAll)
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .expect(forgottenAndAsked)
      .then(pullAll("a"))
      .expect(stateOf("a", 11) == "applied")
      .then(hearAny("a", false))
      .expect(stateOf("a", 11) == "applied" and nothingDropped)

  // The feed no longer shows the expired command, because its own later edit wrote
  // over it. That edit is applied and has written, which proves the expired one.
  run expiredThenBaseTest =
    init
      .then(edit("a", "f", START, "y", 0))
      .then(lose("a"))
      .then(days(4))
      .then(forgetAll)
      .then(deliver("a"))
      .expect(stateOf("a", 11) == "expired")
      .then(edit("a", "f", A1, "x", 0))
      .then(deliver("a"))
      .expect(and {
        stateOf("a", 12) == "applied",
        stateOf("a", 11) == "applied",
        server.cells.get("f").version == 12,
        knowsApplied,
        nothingDropped,
      })

  run baseThenExpiredTest =
    init
      .then(edit("a", "f", START, "y", 0))
      .then(lose("a"))
      .then(days(4))
      .then(forgetAll)
      .then(edit("a", "f", A1, "x", 0))
      .then(deliver("a"))
      .expect(and {
        stateOf("a", 11) == "applied",
        stateOf("a", 12) == "applied",
        server.decided == Set(11, 12),
        exactlyOnce,
        nothingDropped,
      })

  // The expired command never arrived. The edit that builds on it sets the value that
  // the cell has, so it is applied and has written nothing. That proves nothing.
  run equalProvesNothingTest =
    init
      .then(edit("a", "f", START, "y", 0))
      .then(edit("a", "f", A1, "x", 0))
      .then(days(3))
      .then(deliver("a"))
      .expect(and {
        stateOf("a", 11) == "expired",
        stateOf("a", 12) == "expired",
        server.decided == Set(),
      })

  run equalAfterExpiredTest =
    init
      .then(edit("a", "f", START, "y", 0))
      .then(days(2))
      .then(edit("a", "f", A1, "x", 0))
      .then(tick)
      .then(deliver("a"))
      .expect(and {
        stateOf("a", 11) == "expired",
        stateOf("a", 12) == "applied",
        logs.get("a").nth(1).version == 1,
        server.applied == Set(12),
        nothingDropped,
      })

  // The clock of the server goes back after the outcome was forgotten. The server's
  // time does not, so the command stays expired.
  run clockBackTest =
    init
      .then(edit("a", "f", START, "y", 0))
      .then(lose("a"))
      .then(days(4))
      .then(forgetAll)
      .then(back(1))
      .expect(clockWentBack and now == 4)
      .then(deliver("a"))
      .expect(stateOf("a", 11) == "expired" and exactlyOnce)

  // A restore loses the decision. The command is sent again and decided anew.
  run restoreLosesDecisionTest =
    init
      .then(save)
      .then(edit("a", "f", START, "y", 0))
      .then(lose("a"))
      .expect(server.decided == Set(11))
      .then(restore(false))
      .expect(server.decided == Set())
      .then(reset("a"))
      .then(deliver("a"))
      .expect(stateOf("a", 11) == "applied" and server.decided == Set(11) and exactlyOnce)

  // The answer applied is delayed past the answer expired. It still counts.
  run lateAnswerTest =
    init
      .then(edit("a", "f", START, "y", 0))
      .then(send("a"))
      .then(receiveAny("a", true, true))
      .then(days(4))
      .then(forgetAll)
      .then(receiveAny("a", false, true))
      .expect(replies.size() == 2)
      .then(nondet r = replies.filter(x => not(x.old)).oneOf() hear(r, false))
      .expect(stateOf("a", 11) == "expired" and replyOvertook)
      .then(hearAny("a", false))
      .expect(stateOf("a", 11) == "applied" and knowsApplied and nothingDropped)
}

module note_test {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 2),
    FIELDS = Set("life", "f"),
    USES = { ...PLAIN, texts: Set("x", "y"), records: true, born: true, large: Set("f"), restores: 1 },
    RULES = ALL,
  ).* from "./sync"

  def stateOf(who: str, id: int): str = logs.get(who).select(x => x.id == id).head().state

  action deliver(who: str): bool =
    send(who).then(receiveAny(who, false, true)).then(hearAny(who, false))

  action pullAll(who: str): bool =
    readFeed(who).then(takeAnyPage(who, false))

  // The text of a large note is asked for and arrives after another edit of the note.
  // It is not stored, and the next one is.
  run textAfterEditTest =
    init
      .then(edit("b", "f", NOTHING, "x", 0))
      .then(deliver("b"))
      .then(pullAll("a"))
      .expect(copies.get("a").shadow.get("f") == { version: 21, text: MISSING, at: 1 })
      .then(askText("a", "f"))
      .then(edit("b", "f", { version: 21, text: "x", at: 0 }, "y", 0))
      .then(deliver("b"))
      .then(pullAll("a"))
      .expect(staleText)
      .then(takeAnyText("a", false))
      .expect(copies.get("a").shadow.get("f") == { version: 22, text: MISSING, at: 2 } and feedComplete)
      .then(askText("a", "f"))
      .then(takeAnyText("a", false))
      .expect(copies.get("a").shadow.get("f") == { version: 22, text: "y", at: 2 } and textArrived)
      .then(edit("a", "f", copies.get("a").shadow.get("f"), "x", 0))
      .then(deliver("a"))
      .expect(stateOf("a", 11) == "applied" and noLostUpdate)

  run textAfterPurgeTest =
    init
      .then(edit("b", "f", NOTHING, "x", 0))
      .then(deliver("b"))
      .then(pullAll("a"))
      .then(askText("a", "f"))
      .then(purge("b", 0))
      .then(deliver("b"))
      .then(pullAll("a"))
      .expect(textAfterPurge)
      .then(takeAnyText("a", false))
      .expect(copies.get("a").shadow.get("f") == NOTHING and purgeIsFinal)

  run textAfterRestoreTest =
    init
      .then(save)
      .then(edit("b", "f", NOTHING, "x", 0))
      .then(deliver("b"))
      .then(pullAll("a"))
      .then(askText("a", "f"))
      .then(restore(false))
      .then(reset("a"))
      .expect(textAfterRestore)
      .then(takeAnyText("a", false))
      .expect(copies.get("a").shadow.get("f") == NOTHING and feedComplete)

  // The feed delivers a large note of the client's own without its text. The client
  // still has that text.
  run ownTextStaysTest =
    init
      .then(edit("a", "f", NOTHING, "x", 0))
      .then(deliver("a"))
      .then(pullAll("a"))
      .expect(copies.get("a").shadow.get("f") == { version: 11, text: "x", at: 1 } and ownTextStays)
}
