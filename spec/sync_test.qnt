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

  // The restore gives the number of the first write of b to its second write, which goes
  // again in the place of the first. An edit of a on the first one is refused.
  run sameNumberAfterRestoreTest =
    init
      .then(save)
      .then(write("b", NOTHING))
      .then(deliver("b"))
      .then(pullAll("a"))
      .then(write("a", { version: 21, text: "", at: 1 }))
      .then(write("b", { version: 21, text: "", at: 1 }))
      .then(deliver("b"))
      .then(restore(false))
      .then(reset("b"))
      .expect(stateOf("b", 21) == "covered" and logs.get("b").nth(1).base == 0)
      .then(deliver("b"))
      .then(reset("a"))
      .then(deliver("a"))
      .expect(and {
        server.cells.get("f") == { version: 22, text: "", at: 1 },
        stateOf("a", 11) == "refused",
        noLostUpdate,
        noSilentLoss,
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

  // Two restores with an edit between them: the second one takes that edit away, and
  // the client sends it again.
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
      .then(deliver("a"))
      .then(pullAll("a"))
      .then(pullAll("b"))
      .expect(settled and stateOf("a", 11) == "applied" and server.cells.get("f").version == 11 and nothingDropped and noSilentLoss)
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
        saved(copies.get("a"), "f").version == 11,
        ownWritesStay,
      })
      .then(pullAll("a"))
      .expect(not(rebuilding(copies.get("a"))) and saved(copies.get("a"), "f").version == 22 and ownWritesStay)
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

// A rename of a tag on one item is one command on two cells. The item starts with the
// name "ice", and "snow" is not there.
module rename_test {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 3, "b" -> 3),
    FIELDS = Set("ice", "snow"),
    USES = { ...PLAIN, texts: Set("on", "off"), start: "on", renames: true, ticks: 5 },
    RULES = ALL,
  ).* from "./sync"

  pure val ON: Known = { version: 21, text: "on", at: 0 }

  def stateOf(who: str, id: int): str = logs.get(who).select(x => x.id == id).head().state

  def shown(who: str, f: str): Known = view(copies.get(who), logs.get(who), f)

  action deliver(who: str): bool =
    send(who).then(receiveAny(who, false, true)).then(hearAny(who, false))

  action lose(who: str): bool =
    send(who).then(receiveAny(who, false, false))

  action pullAll(who: str): bool =
    readFeed(who).then(takeAnyPage(who, false))

  action days(n: int): bool = n.reps(_ => tick)

  action forgets(id: int): bool = {
    nondet o = server.outcomes.filter(o => o.id == id).oneOf()
    forget(o)
  }

  // Both cells get one number and the id of the command, and a reader gets them in one page.
  run renameTest =
    init
      .then(rename("a", "ice", 0))
      .then(deliver("a"))
      .then(pullAll("b"))
      .expect(and {
        stateOf("a", 11) == "applied",
        server.cells.get("ice") == { version: 11, text: "off", at: 1 },
        server.cells.get("snow") == { version: 11, text: "on", at: 1 },
        server.head == 1,
        copies.get("b").shadow == server.cells,
        renameApplied,
        nameStays,
      })

  // Another client put the new name on and took it off again. The rename writes neither cell.
  run renameRefusedWholeTest =
    init
      .then(edit("b", "snow", NOTHING, "on", 0))
      .then(edit("b", "snow", ON, "off", 0))
      .then(rename("a", "ice", 0))
      .then(deliver("b"))
      .then(deliver("a"))
      .expect(and {
        stateOf("a", 11) == "refused",
        server.cells.get("ice") == { version: 1, text: "on", at: 0 },
        server.cells.get("snow") == { version: 22, text: "off", at: 2 },
        server.head == 2,
        renameRefused,
      })

  // The answer that refuses the rename is lost, and the repeat on the same day gets the stored
  // refusal. It ends the wait as the first answer does: the outbox is empty, and the refused edit
  // is one rename of both names.
  run renameRefusalLostTest =
    init
      .then(edit("b", "snow", NOTHING, "on", 0))
      .then(edit("b", "snow", ON, "off", 0))
      .then(rename("a", "ice", 0))
      .then(deliver("b"))
      .then(lose("a"))
      .expect(stateOf("a", 11) != "refused")
      .then(deliver("a"))
      .expect(and {
        stateOf("a", 11) == "refused",
        outbox(logs.get("a")).length() == 0,
        logs.get("a").length() == 1,
        writes(logs.get("a").nth(0), "ice") and writes(logs.get("a").nth(0), "snow"),
        server.cells.get("ice") == { version: 1, text: "on", at: 0 },
        server.cells.get("snow") == { version: 22, text: "off", at: 2 },
        nothingDropped,
      })

  // The dialog of the rename showed no new name. Another client puts the name on and takes it off,
  // and a page brings that before the user saves. The rename names what the dialog showed, so it
  // is refused and both cells stay as they are.
  run renameFromOldDialogTest =
    init
      .then(edit("b", "snow", NOTHING, "on", 0))
      .then(edit("b", "snow", ON, "off", 0))
      .then(deliver("b"))
      .then(pullAll("a"))
      .expect(shown("a", "snow") == { version: 22, text: "off", at: 2 })
      .then(renameFrom("a", "ice", FIRST, 0))
      .then(deliver("a"))
      .expect(noLostUpdate)
      .expect(and {
        stateOf("a", 11) == "refused",
        server.cells.get("ice") == { version: 1, text: "on", at: 0 },
        server.cells.get("snow") == { version: 22, text: "off", at: 2 },
        nothingDropped,
      })

  // The dialog of the rename showed the old name at version 1. Another client takes the name off
  // and puts it back, and a page brings that before the user saves. The rename still names the
  // version that the dialog showed, so it is refused and both cells stay as they are.
  run renameFromOldDialogOldNameTest =
    init
      .then(edit("b", "ice", FIRST.get("ice"), "off", 0))
      .then(edit("b", "ice", { version: 21, text: "off", at: 0 }, "on", 0))
      .then(deliver("b"))
      .then(pullAll("a"))
      .expect(shown("a", "ice") == { version: 22, text: "on", at: 2 })
      .then(renameFrom("a", "ice", FIRST, 0))
      .then(deliver("a"))
      .expect(noLostUpdate)
      .expect(and {
        stateOf("a", 11) == "refused",
        server.cells.get("ice") == { version: 22, text: "on", at: 2 },
        server.cells.get("snow") == FIRST.get("snow"),
        nothingDropped,
      })

  // The new name is on, and the client that renames does not know. The rename writes that cell
  // too, so the removal that the other client made on the version from before is refused.
  run lateRemovalTest =
    init
      .then(edit("b", "snow", NOTHING, "on", 0))
      .then(deliver("b"))
      .then(rename("a", "ice", 0))
      .then(deliver("a"))
      .expect(renameWroteEqual)
      .then(edit("b", "snow", { ...ON, at: 1 }, "off", 0))
      .then(deliver("b"))
      .expect(and {
        stateOf("a", 11) == "applied",
        stateOf("b", 22) == "refused",
        server.cells.get("ice") == { version: 11, text: "off", at: 2 },
        server.cells.get("snow") == { version: 11, text: "on", at: 2 },
        nameStays,
      })

  // Two clients rename the same name from the same screen. The second one is applied and
  // writes both cells again.
  run renameTwiceTest =
    init
      .then(rename("a", "ice", 0))
      .then(rename("b", "ice", 0))
      .then(deliver("a"))
      .then(deliver("b"))
      .expect(and {
        stateOf("b", 21) == "applied",
        server.cells.get("ice") == { version: 21, text: "off", at: 2 },
        server.cells.get("snow") == { version: 21, text: "on", at: 2 },
        nameStays,
      })

  // A client that saw the rename takes the new name off. The item has no name, and no rule is
  // broken. The client that renamed takes the name off too, on the rename. The name is off
  // already, so the removal is applied with the number and the version of the other removal and
  // writes nothing.
  run nameTakenOffTest =
    init
      .then(rename("a", "ice", 0))
      .then(deliver("a"))
      .then(pullAll("b"))
      .then(edit("b", "snow", copies.get("b").shadow.get("snow"), "off", 0))
      .then(deliver("b"))
      .expect(and {
        stateOf("b", 21) == "applied",
        server.cells.get("snow") == { version: 21, text: "off", at: 2 },
        nameTakenOff,
        nameStays,
      })
      .then(edit("a", "snow", shown("a", "snow"), "off", 0))
      .then(deliver("a"))
      .expect(and {
        stateOf("a", 12) == "applied",
        shown("a", "snow") == { version: 21, text: "off", at: 2 },
        server.head == 2,
        noLostUpdate,
      })

  // A client that saw the rename puts the new name on again, on the version of the rename. Its
  // base fits, so the equal value is written. Then it takes the name off, on the version that
  // it wrote. The item has no name, and no rule is broken.
  run nameTakenOffAfterRewriteTest =
    init
      .then(rename("a", "ice", 0))
      .then(deliver("a"))
      .then(pullAll("b"))
      .then(edit("b", "snow", shown("b", "snow"), "on", 0))
      .then(deliver("b"))
      .expect(server.cells.get("snow") == { version: 21, text: "on", at: 2 })
      .then(edit("b", "snow", shown("b", "snow"), "off", 0))
      .then(deliver("b"))
      .expect(and {
        stateOf("b", 22) == "applied",
        server.cells.get("ice") == { version: 11, text: "off", at: 1 },
        server.cells.get("snow") == { version: 22, text: "off", at: 3 },
        nameTakenOff,
        nameStays,
        renameStamps,
      })

  // The answer to the rename is lost. Another client puts the old name on again. The first page
  // brings the new name alone, with the id of the rename as its version. That proves the rename,
  // and the old name shows the copy, which is older than the rename. A removal of the old name on
  // that value is refused. The next page brings the edit of the other client.
  run renameProvedByNewNameTest =
    init
      .then(rename("a", "ice", 0))
      .then(lose("a"))
      .then(pullAll("b"))
      .then(edit("b", "ice", shown("b", "ice"), "on", 0))
      .then(deliver("b"))
      .expect(server.cells.get("ice") == { version: 21, text: "on", at: 2 })
      .then(pullAll("a"))
      .expect(and {
        copies.get("a").cursor == 1,
        stateOf("a", 11) == "applied",
        shown("a", "ice") == { version: 1, text: "on", at: 0 },
        shown("a", "snow") == { version: 11, text: "on", at: 1 },
        knowsApplied,
      })
      .then(edit("a", "ice", shown("a", "ice"), "off", 0))
      .then(deliver("a"))
      .expect(and {
        stateOf("a", 12) == "refused",
        server.cells.get("ice") == { version: 21, text: "on", at: 2 },
        noLostUpdate,
        nothingDropped,
      })
      .then(pullAll("a"))
      .expect(shown("a", "ice") == { version: 21, text: "on", at: 2 } and shown("a", "snow") == { version: 11, text: "on", at: 1 })

  // The answer to the rename is lost, and the server has forgotten it when the client comes back.
  // A removal of the new name, on the rename, is applied and has written. That proves the rename
  // and names no number for the old name, which shows the copy, older than the rename. A removal
  // of the old name on that value finds it off already, names the rename and writes nothing.
  run renameProvedByRemovalTest =
    init
      .then(rename("a", "ice", 0))
      .then(lose("a"))
      .then(days(2))
      .then(edit("a", "snow", shown("a", "snow"), "off", 0))
      .then(days(2))
      .then(forgets(11))
      .then(deliver("a"))
      .expect(and {
        stateOf("a", 11) == "applied",
        stateOf("a", 12) == "applied",
        server.cells.get("ice") == { version: 11, text: "off", at: 1 },
        server.cells.get("snow") == { version: 12, text: "off", at: 2 },
        shown("a", "ice") == { version: 1, text: "on", at: 0 },
        shown("a", "snow") == { version: 12, text: "off", at: 2 },
        knowsApplied,
        ownWritesStay,
      })
      .then(edit("a", "ice", shown("a", "ice"), "off", 0))
      .then(deliver("a"))
      .expect(and {
        stateOf("a", 13) == "applied",
        logs.get("a").nth(2).version == 11,
        server.head == 2,
        shown("a", "ice") == { version: 11, text: "off", at: 1 },
        noLostUpdate,
      })

  // The same order, and another client has put the old name on again, on the rename. Neither cell
  // holds the rename when the removal proves it. The old name shows the copy, and a removal of it
  // on that value is refused. The first page brings the edit of the other client, which the client
  // shows.
  run renameProvedAfterBothCellsChangedTest =
    init
      .then(rename("a", "ice", 0))
      .then(lose("a"))
      .then(pullAll("b"))
      .then(edit("b", "ice", shown("b", "ice"), "on", 0))
      .then(deliver("b"))
      .then(days(2))
      .then(edit("a", "snow", shown("a", "snow"), "off", 0))
      .then(days(2))
      .then(forgets(11))
      .then(deliver("a"))
      .expect(and {
        stateOf("a", 11) == "applied",
        stateOf("a", 12) == "applied",
        server.cells.get("ice") == { version: 21, text: "on", at: 2 },
        server.cells.get("snow") == { version: 12, text: "off", at: 3 },
        shown("a", "ice") == { version: 1, text: "on", at: 0 },
        shown("a", "snow") == { version: 12, text: "off", at: 3 },
        knowsApplied,
      })
      .then(edit("a", "ice", shown("a", "ice"), "off", 0))
      .then(deliver("a"))
      .expect(and {
        stateOf("a", 13) == "refused",
        server.cells.get("ice") == { version: 21, text: "on", at: 2 },
        noLostUpdate,
        nothingDropped,
      })
      .then(pullAll("a"))
      .expect(and {
        copies.get("a").cursor == 2,
        shown("a", "ice") == { version: 21, text: "on", at: 2 },
        shown("a", "snow") == { version: 12, text: "off", at: 3 },
      })
      .then(pullAll("a"))
      .expect(copies.get("a").written == Set() and CELLS.forall(f => shown("a", f) == server.cells.get(f)))

  // Another client has put the new name on again, on the rename, which writes the equal value
  // under a new version. The removal that names the rename is refused, although the rename was
  // applied. Nothing has proved the rename, and it is shown as expired. Then a page brings the old
  // name under the rename, which proves it. The new name shows the copy until its own page comes.
  run renameUnprovedWhenNewNameChangedTest =
    init
      .then(rename("a", "ice", 0))
      .then(lose("a"))
      .then(pullAll("b"))
      .then(edit("b", "snow", shown("b", "snow"), "on", 0))
      .then(deliver("b"))
      .expect(server.cells.get("snow") == { version: 21, text: "on", at: 2 })
      .then(days(2))
      .then(edit("a", "snow", shown("a", "snow"), "off", 0))
      .then(days(2))
      .then(forgets(11))
      .then(deliver("a"))
      .expect(and {
        stateOf("a", 11) == "expired",
        stateOf("a", 12) == "refused",
        server.head == 2,
        shown("a", "ice") == { version: 1, text: "on", at: 0 },
        knowsApplied,
        nothingDropped,
      })
      .then(pullAll("a"))
      .expect(and {
        stateOf("a", 11) == "applied",
        shown("a", "ice") == { version: 11, text: "off", at: 1 },
        shown("a", "snow") == NOTHING,
        knowsApplied,
      })
      .then(pullAll("a"))
      .expect(shown("a", "snow") == { version: 21, text: "on", at: 2 } and copies.get("a").written == Set())

  // Two answers are lost: the rename, and a removal of the new name on it. A third edit, on the
  // removal, is applied and has written. That proves the removal, which proves the rename. Neither
  // has a number, so the old name shows the copy until its page comes.
  run renameProvedThroughRemovalTest =
    init
      .then(rename("a", "ice", 0))
      .then(lose("a"))
      .then(tick)
      .then(edit("a", "snow", shown("a", "snow"), "off", 0))
      .then(lose("a"))
      .expect(server.cells.get("snow") == { version: 12, text: "off", at: 2 })
      .then(days(2))
      .then(edit("a", "snow", shown("a", "snow"), "on", 0))
      .then(days(2))
      .then(forgets(11))
      .then(forgets(12))
      .then(deliver("a"))
      .expect(and {
        stateOf("a", 11) == "applied",
        stateOf("a", 12) == "applied",
        stateOf("a", 13) == "applied",
        server.cells.get("snow") == { version: 13, text: "on", at: 3 },
        shown("a", "ice") == { version: 1, text: "on", at: 0 },
        shown("a", "snow") == { version: 13, text: "on", at: 3 },
        knowsApplied,
        ownWritesStay,
      })
      .then(pullAll("a"))
      .expect(shown("a", "ice") == { version: 11, text: "off", at: 1 })
      .then(pullAll("a"))
      .expect(copies.get("a").written == Set() and CELLS.forall(f => shown("a", f) == server.cells.get(f)))

  // Another client has put the old name on again, on the rename. The retry of the rename is
  // expired, and a removal of the new name on the rename waits for that answer. While the answer
  // of the removal is on the way, the client puts the old name on, on the copy that it shows. The
  // removal proves the rename. The edit finds the value of the other client, writes nothing and
  // names that version, which the client shows.
  run equalEditOnTheCopyTest =
    init
      .then(rename("a", "ice", 0))
      .then(lose("a"))
      .then(pullAll("b"))
      .then(edit("b", "ice", shown("b", "ice"), "on", 0))
      .then(deliver("b"))
      .then(days(4))
      .then(forgets(11))
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(edit("a", "snow", shown("a", "snow"), "off", 0))
      .then(hearAny("a", false))
      .expect(stateOf("a", 11) == "expired" and logs.get("a").nth(1).base == 11)
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(edit("a", "ice", shown("a", "ice"), "on", 0))
      .expect(logs.get("a").nth(2).base == 1)
      .then(hearAny("a", false))
      .expect(stateOf("a", 11) == "applied" and stateOf("a", 12) == "applied")
      .then(deliver("a"))
      .expect(and {
        stateOf("a", 13) == "applied",
        logs.get("a").nth(2).version == 21,
        server.head == 3,
        shown("a", "ice") == { version: 21, text: "on", at: 2 },
        noLostUpdate,
        ownWritesStay,
      })

  // Another client has put the old name on again, on the rename. The retry of the rename is
  // expired, and a removal of the new name on it is applied, but its answer is late. The other
  // client puts the new name on again, on the removal, and the client reads every page before
  // the answer comes. The answer proves the rename and tells nothing of the old name, so the
  // client shows its copy, which holds what the server holds.
  run answerAfterWholePageTest =
    init
      .then(rename("a", "ice", 0))
      .then(lose("a"))
      .then(pullAll("b"))
      .then(edit("b", "ice", shown("b", "ice"), "on", 0))
      .then(deliver("b"))
      .then(days(2))
      .then(edit("a", "snow", shown("a", "snow"), "off", 0))
      .then(days(2))
      .then(forgets(11))
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(pullAll("b"))
      .then(pullAll("b"))
      .then(edit("b", "snow", shown("b", "snow"), "on", 0))
      .then(deliver("b"))
      .expect(server.cells.get("snow") == { version: 22, text: "on", at: 4 })
      .then(pullAll("a"))
      .then(pullAll("a"))
      .expect(copies.get("a").cursor == server.head)
      .then(hearAny("a", false))
      .expect(and {
        stateOf("a", 11) == "applied",
        stateOf("a", 12) == "applied",
        CELLS.forall(f => shown("a", f) == server.cells.get(f)),
        ownWritesStay,
      })

  // The answers of the rename and of a removal of the new name on it are lost. Another client puts
  // the old name on again. When the client comes back the server has forgotten the rename and holds
  // the removal, and a third edit on the removal writes at a higher number. The answer proves both
  // and names no number for the old name, so the page that follows brings the old name of the
  // other client, and the client shows it.
  run laterEditInTheAnswerTest =
    init
      .then(rename("a", "ice", 0))
      .then(lose("a"))
      .then(tick)
      .then(edit("a", "snow", shown("a", "snow"), "off", 0))
      .then(lose("a"))
      .then(pullAll("b"))
      .then(edit("b", "ice", shown("b", "ice"), "on", 0))
      .then(deliver("b"))
      .expect(server.cells.get("ice") == { version: 21, text: "on", at: 3 })
      .then(days(3))
      .then(forgets(11))
      .then(edit("a", "snow", shown("a", "snow"), "on", 0))
      .then(deliver("a"))
      .expect(and {
        stateOf("a", 11) == "applied",
        stateOf("a", 12) == "applied",
        stateOf("a", 13) == "applied",
        server.cells.get("snow") == { version: 13, text: "on", at: 4 },
      })
      .then(pullAll("a"))
      .expect(and {
        copies.get("a").cursor == 3,
        shown("a", "ice") == { version: 21, text: "on", at: 3 },
        ownWritesStay,
      })

  // A rename that is dated two days ahead is early, which is no refusal: the client keeps it and
  // shows its values. Sent again a day later it is applied. The first request arrives once more
  // when the server has forgotten the outcome, and its answer, expired, changes nothing.
  run renameEarlyThenLateTest =
    init
      .then(rename("a", "ice", 2))
      .then(send("a"))
      .then(receiveAny("a", true, true))
      .then(hearAny("a", false))
      .expect(and {
        stateOf("a", 11) == "new",
        server.head == 0,
        shown("a", "ice") == { version: 11, text: "off", at: 0 },
        shown("a", "snow") == { version: 11, text: "on", at: 0 },
      })
      .then(tick)
      .then(receiveAny("a", true, true))
      .then(hearAny("a", false))
      .expect(stateOf("a", 11) == "applied" and server.head == 1)
      .then(days(4))
      .then(forgets(11))
      .then(receiveAny("a", false, true))
      .expect(replies.exists(r => r.outcomes.exists(o => o.id == 11 and o.result == "expired")))
      .then(hearAny("a", false))
      .expect(and {
        stateOf("a", 11) == "applied",
        shown("a", "ice") == { version: 11, text: "off", at: 1 },
        nothingDropped,
        knowsApplied,
      })

  // The first rename is on the item, and a second client that never read it puts the new name on
  // with no base. That edit is applied and writes nothing, so no rename wrote an equal value.
  run equalEditAfterRenameTest =
    init
      .then(rename("a", "ice", 0))
      .then(deliver("a"))
      .then(edit("b", "snow", NOTHING, "on", 0))
      .then(deliver("b"))
      .expect(and {
        stateOf("b", 21) == "applied",
        logs.get("b").nth(0).version == 11,
        server.head == 1,
        not(renameWroteEqual),
      })

  // The first rename never arrives and expires. The rename back names it for both cells.
  // Another client put the new name on and took it off, so both cells hold the values of the
  // rename back, which is applied and writes both. That proves nothing about the first rename.
  run renameProvesNoBaseTest =
    init
      .then(rename("a", "ice", 0))
      .then(edit("b", "snow", NOTHING, "on", 0))
      .then(edit("b", "snow", ON, "off", 0))
      .then(deliver("b"))
      .then(days(2))
      .then(rename("a", "snow", 0))
      .expect(bases(logs.get("a").nth(1)) == Set({ cell: "ice", version: 11 }, { cell: "snow", version: 11 }))
      .then(tick)
      .then(deliver("a"))
      .expect(and {
        stateOf("a", 11) == "expired",
        stateOf("a", 12) == "applied",
        logs.get("a").nth(1).version == 12,
        server.decided == Set(21, 22, 12),
        server.cells.get("ice") == { version: 12, text: "on", at: 3 },
        server.cells.get("snow") == { version: 12, text: "off", at: 3 },
        nothingDropped,
        knowsApplied,
      })

  // The same two renames, and the first one was applied before its answer was lost. The rename
  // back writes over both of its cells, so nothing tells, and the first one stays expired.
  run renameBackHidesAppliedTest =
    init
      .then(rename("a", "ice", 0))
      .then(lose("a"))
      .then(days(2))
      .then(rename("a", "snow", 0))
      .then(days(2))
      .then(nondet o = server.outcomes.oneOf() forget(o))
      .then(deliver("a"))
      .expect(and {
        stateOf("a", 11) == "expired",
        stateOf("a", 12) == "applied",
        server.applied == Set(11, 12),
        nothingDropped,
        knowsApplied,
      })
}

// A server that leaves a cell of a rename as it is when the cell holds the value already. The
// rename is applied and stamps one cell or none. renameStamps holds that against the decision,
// also when a later command has written over the cell that the rename did stamp.
module rename_half_test {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 2),
    FIELDS = Set("ice", "snow"),
    USES = { ...PLAIN, texts: Set("on", "off"), start: "on", renames: true },
    RULES = { ...ALL, renameWritesEqual: false },
  ).* from "./sync"

  def shown(who: str, f: str): Known = view(copies.get(who), logs.get(who), f)

  // The rename writes the old name alone, and the edit behind it in the same request writes
  // that cell again. No cell holds the id of the rename afterwards.
  run halfRenameUnderLaterEditTest =
    init
      .then(edit("a", "snow", NOTHING, "on", 0))
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(rename("b", "ice", 0))
      .then(edit("b", "ice", shown("b", "ice"), "on", 0))
      .then(send("b"))
      .then(receiveAny("b", false, true))
      .expect(and {
        server.cells.get("ice") == { version: 22, text: "on", at: 3 },
        server.cells.get("snow") == { version: 11, text: "on", at: 1 },
        not(renameStamps),
      })

  // Both cells hold the values of the rename under another rename. It is applied and writes
  // nothing.
  run renameThatWritesNothingTest =
    init
      .then(rename("a", "ice", 0))
      .then(rename("b", "ice", 0))
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(send("b"))
      .then(receiveAny("b", false, true))
      .expect(and {
        server.head == 1,
        FIELDS.forall(f => server.cells.get(f).version == 11),
        server.applied.contains(21),
        not(renameStamps),
      })
}

// A rename in an outbox that replaces unsent edits and puts commands aside. Each rule of the
// outbox reads both cells of the rename.
module rename_outbox_test {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("ice", "snow"),
    USES = { ...PLAIN, texts: Set("on", "off"), start: "on", renames: true, replace: true, aside: true },
    RULES = ALL,
  ).* from "./sync"

  def stateOf(who: str, id: int): str = logs.get(who).select(x => x.id == id).head().state

  // An unsent rename and a later edit of its old name, on the rename. The edit does not take
  // the place of the rename, which also sets the new name. It goes after it.
  run renameIsNotReplacedTest =
    init
      .then(rename("a", "ice", 0))
      .then(edit("a", "ice", view(copies.get("a"), logs.get("a"), "ice"), "on", 0))
      .expect(and {
        stateOf("a", 11) == "new",
        stateOf("a", 12) == "new",
        logs.get("a").nth(1).base == 11,
        logs.get("a").nth(1).after == Set(11),
      })
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(hearAny("a", false))
      .expect(and {
        server.cells.get("ice") == { version: 12, text: "on", at: 2 },
        server.cells.get("snow") == { version: 11, text: "on", at: 1 },
        stateOf("a", 11) == "applied",
        stateOf("a", 12) == "applied",
        nothingDropped,
      })

  // An edit put the new name on and is put aside. The rename names that edit for its second
  // cell only, so it is held behind it and decided after it.
  run renameHeldBehindNewNameTest =
    init
      .then(edit("a", "snow", NOTHING, "on", 0))
      .then(rename("a", "ice", 0))
      .expect(logs.get("a").nth(1).base == 1 and logs.get("a").nth(1).after == Set(11))
      .then(send("a"))
      .then(putAside("a"))
      .expect(stateOf("a", 11) == "aside" and stateOf("a", 12) == "held" and outbox(logs.get("a")).length() == 0)
      .then(receiveAny("a", false, false))
      .then(askAside("a", 0))
      .then(receiveAny("a", false, true))
      .then(hearAny("a", false))
      .expect(stateOf("a", 11) == "applied" and stateOf("a", 12) == "held")
      .then(askAside("a", 0))
      .then(receiveAny("a", false, true))
      .then(hearAny("a", false))
      .expect(and {
        stateOf("a", 12) == "applied",
        server.cells.get("ice") == { version: 12, text: "off", at: 2 },
        server.cells.get("snow") == { version: 12, text: "on", at: 2 },
        inOrder,
        exactlyOnce,
      })

  def stale(snow: int): Command =
    draft("a", logs.get("a"), "rename", "ice", "off", FIRST.get("ice"), snow, Set({ cell: "ice", version: 1 }, { cell: "snow", version: snow }), "", 0)

  // The edit that put the new name on was put aside. A rename from a dialog that was open
  // before still names that edit for the new name. The server does not have that version, so
  // the device refuses the rename at once.
  run renameOnBaseAsideTest =
    init
      .then(edit("a", "snow", NOTHING, "on", 0))
      .then(send("a"))
      .then(putAside("a"))
      .then(issue("a", stale(11)))
      .expect(stateOf("a", 11) == "aside" and stateOf("a", 12) == "local" and refusedOnDevice)

  // A second tab renames and does not know the unsent edit of the new name. The rename has
  // another base for that cell than the edit, so the device refuses it at once.
  run renameFromSecondTabTest =
    init
      .then(edit("a", "snow", NOTHING, "on", 0))
      .then(issue("a", stale(0)))
      .expect(stateOf("a", 11) == "new" and stateOf("a", 12) == "local" and outbox(logs.get("a")).length() == 1)
}
