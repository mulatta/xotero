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

module syncResendConflict {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, texts: Set("x", "y"), repeat: false, restores: 1 },
    RULES = ALL,
  ).* from "./sync"

  def stateOf(who: str, id: int): str = logs.get(who).select(x => x.id == id).head().state

  action deliver(who: str): bool =
    send(who).then(receiveAny(who, false, true)).then(hearAny(who, false))

  // The restore loses an applied write. The client sends it again under its id, and the
  // restored server applies it.
  run sentAgainTest =
    init
      .then(save)
      .then(edit("a", "f", NOTHING, "x", 0))
      .then(deliver("a"))
      .then(readFeed("a"))
      .then(takeAnyPage("a", false))
      .then(restore(false))
      .then(reset("a"))
      .expect(wentAgain and stateOf("a", 11) == "sent" and noSilentLoss)
      .then(deliver("a"))
      .expect(and {
        server.cells.get("f") == { version: 11, text: "x", at: 1 },
        stateOf("a", 11) == "applied",
        againDecided,
        exactlyOnce,
        noSilentLoss,
      })

  // The backup kept the write. The client sends it again, and the server answers with
  // the outcome that it kept and writes nothing. The client keeps the text for a later
  // restore.
  run keptAndSentAgainTest =
    init
      .then(edit("a", "f", NOTHING, "x", 0))
      .then(deliver("a"))
      .then(save)
      .then(restore(false))
      .then(reset("a"))
      .then(deliver("a"))
      .expect(and {
        server.cells.get("f") == { version: 11, text: "x", at: 1 },
        server.head == 1,
        stateOf("a", 11) == "applied",
        againFromMemory,
        exactlyOnce,
        nothingDropped,
        noSilentLoss,
      })

  // Another client writes the cell after the restore and before the write goes again.
  // The restored server refuses it, and the client keeps its text.
  run sentAgainRefusedTest =
    init
      .then(save)
      .then(edit("a", "f", NOTHING, "x", 0))
      .then(deliver("a"))
      .then(restore(false))
      .then(reset("b"))
      .then(edit("b", "f", NOTHING, "y", 0))
      .then(deliver("b"))
      .then(reset("a"))
      .then(deliver("a"))
      .expect(and {
        server.cells.get("f").version == 21,
        stateOf("a", 11) == "refused",
        againRefused,
        noSilentLoss,
        nothingDropped,
      })
}

module syncResendAfterRestore {
  import rules.* from "./sync"

  // A restore has lost a write of client a, which a holds as applied. The check cuts a
  // module after its import for TLC, so the state that the search begins at stands before it.
  pure val LOST = { version: 11, text: "x", at: 1 }
  pure val RESTORED_SERVER = { epoch: 1, head: 0, time: 0, cells: FIRST, outcomes: Set(), decided: Set(), applied: Set() }

  pure val RESTORED_COPIES = CLIENTS.mapBy(who => {
    epoch: 0,
    cursor: if (who == "a") 1 else 0,
    shadow: if (who == "a") FIRST.set("f", LOST) else FIRST,
    frozen: Map(),
    taken: 0,
    rebuildTo: 0,
    written: Set(),
    highest: CELLS.mapBy(f => if (who == "a" and f == "f") { id: 11, at: 1 } else UNMARKED),
  })

  pure val RESTORED_LOGS = CLIENTS.mapBy(who =>
    if (who == "a") [{ ...draft("a", [], "set", "f", "x", NOTHING, 0, Set({ cell: "f", version: 0 }), "", 0), state: "applied", epoch: 0, version: 11 }]
    else []
  )

  pure val RESTORED_SCREENS = CLIENTS.mapBy(who => {
    val first = CELLS.map(f => { cell: f, known: FIRST.get(f) })
    if (who == "a") first.union(Set({ cell: "f", known: { ...LOST, at: 0 } }, { cell: "f", known: LOST })) else first
  })

  pure val RESTORED_GHOST = { restores: 1, backs: 0, twice: false, lied: false, shut: false, lost: false, order: false, deaf: false, nameless: false, unstamped: false, rewrote: false, renamedAt: 0, misled: false, decisions: Set({ id: 11, epoch: 0, applied: true, kind: "set", cell: "f", text: "x", base: 0, wrote: true }) }

  action restored = all {
    server' = RESTORED_SERVER,
    clock' = 0,
    copies' = RESTORED_COPIES,
    logs' = RESTORED_LOGS,
    screens' = RESTORED_SCREENS,
    requests' = Set(),
    replies' = Set(),
    pages' = Set(),
    texts' = Set(),
    backup' = Set(),
    ghost' = RESTORED_GHOST,
    stored' = Map(),
  }

  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, texts: Set("x", "y"), restores: 1 },
    RULES = ALL,
  ).* from "./sync"

  // The model reaches the state that the search begins at.
  run reachesRestoredTest =
    init
      .then(save)
      .then(edit("a", "f", NOTHING, "x", 0))
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(hearAny("a", false))
      .then(readFeed("a"))
      .then(takeAnyPage("a", false))
      .then(restore(false))
      .expect(and {
        server == RESTORED_SERVER,
        clock == 0,
        copies == RESTORED_COPIES,
        logs == RESTORED_LOGS,
        screens == RESTORED_SCREENS,
        requests == Set(),
        replies == Set(),
        pages == Set(),
        texts == Set(),
        backup == Set(),
        ghost == RESTORED_GHOST,
        stored == Map(),
      })
}

module syncResendPurge {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("life", "f"),
    USES = { ...PLAIN, records: true, born: true, alone: true, restores: 1 },
    RULES = ALL,
  ).* from "./sync"

  // An edit and the purge that names its version, both lost with the backup. Both go
  // again in their order, and the purge finds the version that it names.
  run purgeAgainTest =
    init
      .then(save)
      .then(edit("a", "f", NOTHING, "", 0))
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(hearAny("a", false))
      .then(purge("a", 0))
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(hearAny("a", false))
      .then(restore(false))
      .expect(live(server.cells, LIFE))
      .then(reset("a"))
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(hearAny("a", false))
      .expect(purgeAgain and purged(server.cells, LIFE) and noSilentLoss and inOrder)
}

module syncResendSplit {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("life"),
    USES = { ...PLAIN, records: true, born: true, kid: "inside", alone: true, aside: true, repeat: false, restores: 1 },
    RULES = ALL,
  ).* from "./sync"

  def stateOf(id: int): str = logs.get("a").select(x => x.id == id).head().state

  def afterOf(id: int): Set[int] = logs.get("a").select(x => x.id == id).head().after

  action deliver: bool =
    send("a").then(receiveAny("a", false, true)).then(hearAny("a", false))

  // The server receives the request that carries this command alone.
  action receiveAlone(id: int): bool = all {
    requests.exists(q => q.commands.length() == 1 and q.commands.head().id == id),
    nondet q = requests.filter(q => q.commands.length() == 1 and q.commands.head().id == id).oneOf()
    receive(q, false, true),
  }

  // Both records as the screen shows them are purged.
  def screenPurged: bool = {
    val looks = sight(copies.get("a"), logs.get("a"))
    purged(looks, LIFE) and purged(looks, KID)
  }

  // An edit of the child and the purge of the family, both lost with the backup, go again.
  // The purge names the version of the child only in its digest, and its base is a version
  // of the record. The edit fails alone and goes aside, and the purge goes with it, because
  // the client stored every version of the digest. While the purge waits, the screen shows
  // both records as purged, because the server had applied the purge. Both are applied in
  // their order.
  run splitAgainTest =
    init
      .then(save)
      .then(edit("a", PLACE, FIRST.get(PLACE), "in", 0))
      .then(deliver)
      .then(purge("a", 0))
      .expect(logs.get("a").nth(1).base != 11)
      .then(deliver)
      .then(restore(false))
      .then(reset("a"))
      .then(send("a"))
      .then(putAside("a"))
      .expect(stateOf(11) == "aside" and stateOf(12) == "held" and screenPurged)
      .then(askAside("a", 0))
      .then(receiveAlone(11))
      .then(hearAny("a", false))
      .expect(stateOf(11) == "applied" and stateOf(12) == "held" and screenPurged)
      .then(askAside("a", 0))
      .then(receiveAlone(12))
      .then(hearAny("a", false))
      .expect(purgeAgain and familyPurged and screenPurged and inOrder and noSilentLoss)

  // The edit of the child and the purge went aside together before the restore, and the
  // page proved the purge but not the edit, whose answer was lost. After the restore the
  // purge goes again and waits aside behind the edit.
  run asideUnknownTest =
    init
      .then(save)
      .then(edit("a", PLACE, FIRST.get(PLACE), "in", 0))
      .then(purge("a", 0))
      .then(send("a"))
      .then(putAside("a"))
      .then(receiveAny("a", false, false))
      .then(readFeed("a"))
      .then(takeAnyPage("a", false))
      .expect(stateOf(11) == "aside" and stateOf(12) == "applied")
      .then(restore(false))
      .then(reset("a"))
      .expect(stateOf(11) == "aside" and stateOf(12) == "held")
      .then(askAside("a", 0))
      .then(receiveAlone(11))
      .then(hearAny("a", false))
      .then(askAside("a", 0))
      .then(receiveAlone(12))
      .then(hearAny("a", false))
      .expect(familyPurged and inOrder and noSilentLoss)

  // The purge was put aside before the restore, when the edit of the child that it names
  // was applied. After the restore the edit goes again, and the purge waits for it.
  run asideAtResetTest =
    init
      .then(save)
      .then(edit("a", PLACE, FIRST.get(PLACE), "in", 0))
      .then(deliver)
      .then(purge("a", 0))
      .then(send("a"))
      .then(putAside("a"))
      .expect(stateOf(12) == "aside" and afterOf(12) == Set())
      .then(restore(false))
      .then(receiveAny("a", false, true))
      .expect(requests == Set() and replies == Set())
      .then(reset("a"))
      .expect(afterOf(12).contains(11) and stateOf(11) == "sent")
      .then(deliver)
      .then(askAside("a", 0))
      .then(receiveAny("a", false, true))
      .then(hearAny("a", false))
      .expect(familyPurged and inOrder and noSilentLoss)
}

module syncResendRename {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 3, "b" -> 1),
    FIELDS = Set("ice", "snow"),
    USES = { ...PLAIN, texts: Set("on", "off"), renames: true, alone: true, aside: true, repeat: false, restores: 1 },
    RULES = ALL,
  ).* from "./sync"

  def stateOf(id: int): str = logs.get("a").select(x => x.id == id).head().state

  def afterOf(id: int): Set[int] = logs.get("a").select(x => x.id == id).head().after

  action receiveAlone(id: int): bool = all {
    requests.exists(q => q.commands.length() == 1 and q.commands.head().id == id),
    nondet q = requests.filter(q => q.commands.length() == 1 and q.commands.head().id == id).oneOf()
    receive(q, false, true),
  }

  action retry(id: int): bool = askAside("a", 0).then(receiveAlone(id)).then(hearAny("a", false))

  // The backup has neither name. Client a adds ice, renames it to snow on that edit, and the
  // server applies both. The answer is lost and the edit goes aside with the rename behind it. A
  // page proves the rename and not the edit, because the rename wrote both cells. Offline, a adds
  // ice again on the version of the rename. After the restore the rename goes again and waits
  // behind the edit, and so does the last edit, which was in the outbox. All three are applied in
  // their order, and the item has both names.
  run renameWaitsTest =
    init
      .then(save)
      .then(edit("a", ICE, NOTHING, "on", 0))
      .then(rename("a", ICE, 0))
      .then(send("a"))
      .then(receiveAny("a", false, false))
      .then(putAside("a"))
      .then(readFeed("a"))
      .then(takeAnyPage("a", false))
      .expect(stateOf(11) == "aside" and stateOf(12) == "applied")
      .then(edit("a", ICE, copies.get("a").shadow.get(ICE), "on", 0))
      .expect(stateOf(13) == "new" and logs.get("a").nth(2).base == 12)
      .then(restore(false))
      .then(reset("a"))
      .expect(and {
        stateOf(11) == "aside",
        stateOf(12) == "held",
        stateOf(13) == "held",
        afterOf(13) == Set(12),
        outbox(logs.get("a")) == [],
      })
      .then(retry(11))
      .then(retry(12))
      .then(retry(13))
      .expect(and {
        FIELDS.forall(f => server.cells.get(f).text == "on"),
        inOrder,
        nameStays,
        noSilentLoss,
        nothingDropped,
      })

  action deliver(who: str): bool =
    send(who).then(receiveAny(who, false, true)).then(hearAny(who, false))

  action pull(who: str): bool = readFeed(who).then(takeAnyPage(who, false))

  def shownTo(who: str, f: str): Known = view(copies.get(who), logs.get(who), f)

  // Client a renames ice to snow while its second copy loads, and the answer is lost. Then b puts
  // ice back. The first page of the second copy holds only snow of the rename and proves it. The
  // screen shows the whole rename until the second copy is shown, and then also the ice of b.
  run renameStaysWholeTest =
    init
      .then(edit("a", ICE, NOTHING, "on", 0))
      .then(deliver("a"))
      .then(pull("a"))
      .then(save)
      .then(restore(false))
      .then(reset("a"))
      .then(reset("b"))
      .then(rename("a", ICE, 0))
      .then(send("a"))
      .then(receiveAny("a", false, false))
      .then(pull("b"))
      .then(edit("b", ICE, copies.get("b").shadow.get(ICE), "on", 0))
      .then(deliver("b"))
      .then(pull("a"))
      .expect(and {
        rebuilding(copies.get("a")),
        stateOf(12) == "applied",
        shownTo("a", ICE) == { version: 12, text: "off", at: 2 },
        shownTo("a", "snow") == { version: 12, text: "on", at: 2 },
        ownWritesStay,
        screenStays,
      })
      .then(pull("a"))
      .expect(and {
        not(rebuilding(copies.get("a"))),
        shownTo("a", ICE) == { version: 21, text: "on", at: 3 },
        shownTo("a", "snow") == { version: 12, text: "on", at: 2 },
        ownWritesStay,
      })
}

module syncResendBehind {
  import rules.* from "./sync"

  // Client a saved two edits, one of each cell, and the backup holds both. Then a saved a later
  // edit of the first cell, which took the place of the first one, and the server has just been
  // restored. The later one goes again and the restored server refuses it, and the first page of
  // the second copy names the one whose place it took. The check cuts a module after its import
  // for TLC, so the state that the search begins at stands before it.
  pure def applied(id: int, f: str, text: str, seen: Known): Command = {
    id: id, stamp: 0, kind: "set", cell: f, text: text, base: seen.version, toBase: 0,
    saw: Set({ cell: f, version: seen.version }), sawText: seen.text, after: Set(), state: "applied", epoch: 0, version: id,
  }

  pure val KEPT: str -> Known = Map("f" -> { version: 11, text: "x", at: 1 }, "g" -> { version: 12, text: "x", at: 2 })

  pure val RESTORED_SERVER = {
    epoch: 1,
    head: 2,
    time: 0,
    cells: KEPT,
    outcomes: KEPT.keys().map(f => { id: KEPT.get(f).version, result: "applied", at: KEPT.get(f).at, version: KEPT.get(f).version, time: 0 }),
    decided: Set(11, 12),
    applied: Set(11, 12),
  }

  pure val RESTORED_COPIES = CLIENTS.mapBy(who => {
    epoch: 0,
    cursor: if (who == "a") 3 else 0,
    shadow: if (who == "a") KEPT.set("f", { version: 13, text: "y", at: 3 }) else FIRST,
    frozen: Map(),
    taken: 0,
    rebuildTo: 0,
    written: Set(),
    highest: CELLS.mapBy(f => if (who == "b") UNMARKED else if (f == "f") { id: 13, at: 3 } else { id: 12, at: 2 }),
  })

  pure val RESTORED_LOGS = CLIENTS.mapBy(who =>
    if (who == "b") []
    else [applied(11, "f", "x", NOTHING), applied(12, "g", "x", NOTHING), applied(13, "f", "y", KEPT.get("f"))]
  )

  pure val RESTORED_SCREENS = CLIENTS.mapBy(who =>
    (if (who == "b") Set() else Set(
      { cell: "f", known: { version: 11, text: "x", at: 0 } },
      { cell: "f", known: { version: 11, text: "x", at: 1 } },
      { cell: "f", known: { version: 13, text: "y", at: 0 } },
      { cell: "f", known: { version: 13, text: "y", at: 3 } },
      { cell: "g", known: { version: 12, text: "x", at: 0 } },
      { cell: "g", known: { version: 12, text: "x", at: 2 } },
    )).union(CELLS.map(f => { cell: f, known: NOTHING }))
  )

  pure val RESTORED_GHOST = {
    restores: 1, backs: 0, twice: false, lied: false, shut: false, lost: false, order: false, deaf: false, nameless: false, unstamped: false, rewrote: false, renamedAt: 0, misled: false,
    decisions: Set((11, "f", "x", 0), (12, "g", "x", 0), (13, "f", "y", 11)).map(((id, f, text, base)) =>
      { id: id, epoch: 0, applied: true, kind: "set", cell: f, text: text, base: base, wrote: true }
    ),
  }

  action restored = all {
    server' = RESTORED_SERVER,
    clock' = 0,
    copies' = RESTORED_COPIES,
    logs' = RESTORED_LOGS,
    screens' = RESTORED_SCREENS,
    requests' = Set(),
    replies' = Set(),
    pages' = Set(),
    texts' = Set(),
    backup' = Set(),
    ghost' = RESTORED_GHOST,
    stored' = Map(),
  }

  import sync(
    EDITS = Map("a" -> 4, "b" -> 0),
    FIELDS = Set("f", "g"),
    USES = { ...PLAIN, texts: Set("x", "y"), alone: true, aside: true, repeat: false, restores: 1 },
    RULES = ALL,
  ).* from "./sync"

  def stateOf(id: int): str = logs.get("a").select(x => x.id == id).head().state

  def shownAs(f: str): Known = view(copies.get("a"), logs.get("a"), f)

  action deliver: bool =
    send("a").then(receiveAny("a", false, true)).then(hearAny("a", false))

  action pull: bool = readFeed("a").then(takeAnyPage("a", false))

  // The model reaches the state that the search begins at.
  run reachesRestoredTest =
    init
      .then(edit("a", "f", NOTHING, "x", 0))
      .then(edit("a", "g", NOTHING, "x", 0))
      .then(deliver)
      .then(save)
      .then(edit("a", "f", shownAs("f"), "y", 0))
      .then(deliver)
      .then(pull)
      .then(pull)
      .then(restore(false))
      .expect(and {
        server == RESTORED_SERVER,
        clock == 0,
        copies == RESTORED_COPIES,
        logs == RESTORED_LOGS,
        screens == RESTORED_SCREENS,
        requests == Set(),
        replies == Set(),
        pages == Set(),
        texts == Set(),
        backup == Set(),
        ghost == RESTORED_GHOST,
        stored == Map(),
      })

  // The refusal comes before the first page. The screen shows the first copy between the pages,
  // and once the second copy is shown the edit that only that copy holds.
  run refusedBetweenPagesTest =
    restored
      .then(reset("a"))
      .expect(stateOf(11) == "covered" and stateOf(12) == "sent" and stateOf(13) == "sent")
      .then(deliver)
      .expect(stateOf(12) == "applied" and stateOf(13) == "refused")
      .then(pull)
      .expect(and {
        rebuilding(copies.get("a")),
        copies.get("a").shadow.get("f") == { version: 11, text: "x", at: 1 },
        shownAs("f") == { version: 13, text: "y", at: 3 },
        ownWritesStay,
        screenStays,
      })
      .then(pull)
      .expect(not(rebuilding(copies.get("a"))) and shownAs("f") == { version: 11, text: "x", at: 1 } and ownWritesStay)

  // While the second copy loads, the user edits the refused value on the screen, which is no text of a
  // note. The edit shows at once. The server refuses it, and the screen shows the refused value again.
  run editOnRefusedTest =
    restored
      .then(reset("a"))
      .then(deliver)
      .then(edit("a", "f", shownAs("f"), "y", 0))
      .expect(stateOf(13) == "refused" and stateOf(14) == "new" and shownAs("f").version == 14 and screenStays)
      .then(deliver)
      .expect(and {
        stateOf(14) == "refused",
        rebuilding(copies.get("a")),
        shownAs("f") == { version: 13, text: "y", at: 3 },
        screenStays,
        nothingDropped,
      })
}

module syncResendLost {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, texts: Set("x"), alone: true, repeat: false, restores: 1, omits: true },
    RULES = ALL,
  ).* from "./sync"

  def stateOf(id: int): str = logs.get("a").select(x => x.id == id).head().state

  action deliver: bool =
    send("a").then(receiveAny("a", false, true)).then(hearAny("a", false))

  // The backup lacks the edit of client a, and the first list after the restore leaves the
  // library out. The client keeps the command and does not send it until a later list names
  // the library. Then the command goes again.
  run lostThenListedTest =
    init
      .then(save)
      .then(edit("a", "f", NOTHING, "x", 0))
      .then(deliver)
      .then(restore(false))
      .then(omit("a"))
      .expect(lost(copies.get("a")) and stateOf(11) == "sent" and noSilentLoss)
      .then(any { send("a"), all { keepServer, keepNetwork, keepClients } })
      .expect(requests == Set())
      .then(reset("a"))
      .expect(not(lost(copies.get("a"))) and noSilentLoss)
      .then(deliver)
      .expect(stateOf(11) == "applied" and server.cells.get("f") == { version: 11, text: "x", at: 1 } and noSilentLoss)
}

module syncResendDecide {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, texts: Set("x", "y"), large: Set("f"), alone: true, repeat: false, restores: 1, decides: true },
    RULES = ALL,
  ).* from "./sync"

  def stateOf(id: int): str = logs.get("a").select(x => x.id == id).head().state

  action deliver: bool =
    send("a").then(receiveAny("a", false, true)).then(hearAny("a", false))

  // The backup holds the first of two edits of a large note. The second took its place and
  // goes again on the first base, and the restored server refuses it before the first page
  // of the second copy. The user's text is kept, and the value of the server is not known
  // until the second copy is shown and the text of the note has come: the first edit holds
  // no text once the second took its place, so the client asks for it.
  run decideAfterLoadTest =
    init
      .then(edit("a", "f", NOTHING, "x", 0))
      .then(deliver)
      .then(save)
      .then(edit("a", "f", view(copies.get("a"), logs.get("a"), "f"), "y", 0))
      .then(deliver)
      .then(readFeed("a"))
      .then(takeAnyPage("a", false))
      .expect(saved(copies.get("a"), "f") == { version: 12, text: "y", at: 2 })
      .then(restore(false))
      .then(reset("a"))
      .expect(stateOf(11) == "covered" and stateOf(12) == "sent")
      .then(deliver)
      .expect(and {
        stateOf(12) == "refused",
        rebuilding(copies.get("a")),
        not(canKeepTheirs("a", 12)),
        againRefused,
        noSilentLoss,
      })
      .then(readFeed("a"))
      .then(takeAnyPage("a", false))
      .expect(and {
        not(rebuilding(copies.get("a"))),
        copies.get("a").shadow.get("f") == { version: 11, text: MISSING, at: 1 },
        not(canKeepTheirs("a", 12)),
      })
      .then(askText("a", "f"))
      .then(takeAnyText("a", false))
      .expect(compared(copies.get("a"), "f") == { version: 11, text: "x", at: 1 } and canKeepTheirs("a", 12))
      .then(keepTheirs("a"))
      .expect(stateOf(12) == "dismissed" and noSilentLoss)
}

module syncResendDraft {
  import rules.* from "./sync"

  // Client a saved a draft, b revised it, and a saved a final text on the revision. Then b set
  // another cell. The backup holds all four, and the server has just been restored, so the
  // second copy comes in two pages. The check cuts a module after its import for TLC, so the
  // state that the search begins at stands before it.
  pure def applied(id: int, f: str, text: str, seen: Known): Command = {
    id: id, stamp: 0, kind: "set", cell: f, text: text, base: seen.version, toBase: 0,
    saw: Set({ cell: f, version: seen.version }), sawText: seen.text, after: Set(), state: "applied", epoch: 0, version: id,
  }

  pure val DRAFT = applied(11, "f", "x", NOTHING)
  pure val REVISION = applied(21, "f", "y", { version: 11, text: "x", at: 1 })
  pure val FINAL = applied(12, "f", "z", { version: 21, text: "y", at: 2 })
  pure val BESIDE = applied(22, "g", "x", NOTHING)
  pure val RESTORED_SERVER = {
    epoch: 1,
    head: 4,
    time: 0,
    cells: Map("f" -> { version: 12, text: "z", at: 3 }, "g" -> { version: 22, text: "x", at: 4 }),
    outcomes: Set(
      { id: 11, result: "applied", at: 1, version: 11, time: 0 },
      { id: 21, result: "applied", at: 2, version: 21, time: 0 },
      { id: 12, result: "applied", at: 3, version: 12, time: 0 },
      { id: 22, result: "applied", at: 4, version: 22, time: 0 },
    ),
    decided: Set(11, 12, 21, 22),
    applied: Set(11, 12, 21, 22),
  }

  pure val RESTORED_COPIES = CLIENTS.mapBy(who => {
    epoch: 0,
    cursor: if (who == "a") 3 else 1,
    shadow: FIRST.set("f", if (who == "a") { version: 12, text: "z", at: 3 } else { version: 11, text: "x", at: 1 }),
    frozen: Map(),
    taken: 0,
    rebuildTo: 0,
    written: if (who == "a") Set() else Set({ id: 21, cell: "f", text: "y", at: 2, version: 21 }, { id: 22, cell: "g", text: "x", at: 4, version: 22 }),
    highest: Map(
      "f" -> if (who == "a") { id: 12, at: 3 } else { id: 21, at: 2 },
      "g" -> if (who == "a") UNMARKED else { id: 22, at: 4 },
    ),
  })

  pure val RESTORED_LOGS = CLIENTS.mapBy(who => if (who == "a") [DRAFT, FINAL] else [REVISION, BESIDE])

  pure val RESTORED_SCREENS = CLIENTS.mapBy(who => {
    val first = Set({ cell: "f", known: NOTHING }, { cell: "g", known: NOTHING })
    if (who == "a") first.union(Set(
      { cell: "f", known: { version: 11, text: "x", at: 0 } },
      { cell: "f", known: { version: 12, text: "z", at: 0 } },
      { cell: "f", known: { version: 11, text: "x", at: 1 } },
      { cell: "f", known: { version: 21, text: "y", at: 2 } },
      { cell: "f", known: { version: 12, text: "z", at: 3 } },
    ))
    else first.union(Set(
      { cell: "f", known: { version: 21, text: "y", at: 0 } },
      { cell: "f", known: { version: 11, text: "x", at: 1 } },
      { cell: "f", known: { version: 21, text: "y", at: 2 } },
      { cell: "g", known: { version: 22, text: "x", at: 0 } },
      { cell: "g", known: { version: 22, text: "x", at: 4 } },
    ))
  })

  pure val RESTORED_GHOST = {
    restores: 1, backs: 0, twice: false, lied: false, shut: false, lost: false, order: false, deaf: false, nameless: false, unstamped: false, rewrote: false, renamedAt: 0, misled: false,
    decisions: Set(
      { id: 11, epoch: 0, applied: true, kind: "set", cell: "f", text: "x", base: 0, wrote: true },
      { id: 21, epoch: 0, applied: true, kind: "set", cell: "f", text: "y", base: 11, wrote: true },
      { id: 12, epoch: 0, applied: true, kind: "set", cell: "f", text: "z", base: 21, wrote: true },
      { id: 22, epoch: 0, applied: true, kind: "set", cell: "g", text: "x", base: 0, wrote: true },
    ),
  }

  action restored = all {
    server' = RESTORED_SERVER,
    clock' = 0,
    copies' = RESTORED_COPIES,
    logs' = RESTORED_LOGS,
    screens' = RESTORED_SCREENS,
    requests' = Set(),
    replies' = Set(),
    pages' = Set(),
    texts' = Set(),
    backup' = Set(),
    ghost' = RESTORED_GHOST,
    stored' = Map(),
  }

  import sync(
    EDITS = Map("a" -> 2, "b" -> 2),
    FIELDS = Set("f", "g"),
    USES = { ...PLAIN, texts: Set("x", "y", "z"), aside: true, repeat: false, restores: 1 },
    RULES = ALL,
  ).* from "./sync"

  def stateOf(id: int): str = logs.get("a").select(x => x.id == id).head().state

  def shownTo(who: str): Known = view(copies.get(who), logs.get(who), "f")

  action deliver(who: str): bool =
    send(who).then(receiveAny(who, false, true)).then(hearAny(who, false))

  action pull(who: str): bool = readFeed(who).then(takeAnyPage(who, false))

  // The server receives the request that carries this command alone, and the answer is lost
  // or not.
  action receiveAlone(id: int, heard: bool): bool = all {
    requests.exists(q => q.commands.length() == 1 and q.commands.head().id == id),
    nondet q = requests.filter(q => q.commands.length() == 1 and q.commands.head().id == id).oneOf()
    receive(q, false, heard),
  }

  // The model reaches the state that the search begins at.
  run reachesRestoredTest =
    init
      .then(edit("a", "f", NOTHING, "x", 0))
      .then(deliver("a"))
      .then(pull("b"))
      .then(edit("b", "f", copies.get("b").shadow.get("f"), "y", 0))
      .then(deliver("b"))
      .then(pull("a"))
      .then(edit("a", "f", copies.get("a").shadow.get("f"), "z", 0))
      .then(deliver("a"))
      .then(pull("a"))
      .then(edit("b", "g", NOTHING, "x", 0))
      .then(deliver("b"))
      .then(save)
      .then(restore(false))
      .expect(and {
        server == RESTORED_SERVER,
        clock == 0,
        copies == RESTORED_COPIES,
        logs == RESTORED_LOGS,
        screens == RESTORED_SCREENS,
        requests == Set(),
        replies == Set(),
        pages == Set(),
        texts == Set(),
        backup == Set(),
        ghost == RESTORED_GHOST,
        stored == Map(),
      })

  // Both edits of a go again, and the final one does not take the place of the draft, because
  // it names the revision of b. The draft fails alone and goes aside, and the final one goes on.
  action drafted: bool =
    restored
      .then(reset("a"))
      .then(send("a"))
      .then(putAside("a"))

  // The answer confirms the final text. The screen shows it and not the draft, before the
  // second copy is shown, between its pages and after, while the draft goes again.
  run draftByOutcomeTest =
    drafted
      .expect(stateOf(11) == "aside" and stateOf(12) == "sent")
      .then(send("a"))
      .then(receiveAlone(12, true))
      .then(hearAny("a", false))
      .expect(stateOf(12) == "applied" and rebuilding(copies.get("a")) and shownTo("a").version == 12 and ownWritesStay)
      .then(pull("a"))
      .expect(rebuilding(copies.get("a")) and shownTo("a").version == 12 and ownWritesStay)
      .then(pull("a"))
      .expect(not(rebuilding(copies.get("a"))) and shownTo("a").version == 12 and ownWritesStay)
      .then(askAside("a", 0))
      .then(receiveAlone(11, true))
      .then(hearAny("a", false))
      .expect(stateOf(11) == "applied" and shownTo("a").version == 12 and noSilentLoss)

  // The answer to the final text is lost, and the first page of the second copy confirms it.
  run draftByFeedTest =
    drafted
      .then(send("a"))
      .then(receiveAlone(12, false))
      .then(pull("a"))
      .expect(and {
        stateOf(11) == "aside",
        stateOf(12) == "applied",
        rebuilding(copies.get("a")),
        shownTo("a").version == 12,
        ownWritesStay,
      })
      .then(pull("a"))
      .expect(not(rebuilding(copies.get("a"))) and shownTo("a").version == 12 and ownWritesStay)

  // The draft goes again first and the server answers with the outcome that it kept. The
  // answer to the final text is lost, and the first page of the second copy confirms it while
  // the change of b keeps the copy loading. The answer of the draft does not show over the
  // final text between the pages.
  run draftBetweenPagesTest =
    drafted
      .then(askAside("a", 0))
      .then(receiveAlone(11, true))
      .then(hearAny("a", false))
      .expect(stateOf(11) == "applied" and stateOf(12) == "sent" and shownTo("a").version == 12)
      .then(send("a"))
      .then(receiveAlone(12, false))
      .then(pull("a"))
      .expect(stateOf(12) == "applied" and rebuilding(copies.get("a")) and shownTo("a").version == 12 and ownWritesStay)
      .then(pull("a"))
      .expect(not(rebuilding(copies.get("a"))) and shownTo("a").version == 12 and ownWritesStay and noSilentLoss)
}

module syncResendEqual {
  import rules.* from "./sync"

  // Client a saved a draft and b shortened it. Both read the revision and fixed the same typo.
  // The fix of b came first, so the server applied the final text of a with the version of b.
  // The backup holds all four, and the server has just been restored. The check cuts a module
  // after its import for TLC, so the state that the search begins at stands before it.
  pure val DRAFT = { ...draft("a", [], "set", "f", "x", NOTHING, 0, Set({ cell: "f", version: 0 }), "", 0), state: "applied", epoch: 0, version: 11 }
  pure val REVISION = { ...draft("b", [], "set", "f", "y", { version: 11, text: "x", at: 1 }, 0, Set({ cell: "f", version: 11 }), "x", 0), state: "applied", epoch: 0, version: 21 }
  pure val FIX = { ...draft("b", [REVISION], "set", "f", "z", { version: 21, text: "y", at: 2 }, 0, Set({ cell: "f", version: 21 }), "y", 0), state: "applied", epoch: 0, version: 22 }
  pure val FINAL = { ...draft("a", [DRAFT], "set", "f", "z", { version: 21, text: "y", at: 2 }, 0, Set({ cell: "f", version: 21 }), "y", 0), state: "applied", epoch: 0, version: 22 }
  pure val RESTORED_SERVER = {
    epoch: 1,
    head: 3,
    time: 0,
    cells: Map("f" -> { version: 22, text: "z", at: 3 }),
    outcomes: Set(
      { id: 11, result: "applied", at: 1, version: 11, time: 0 },
      { id: 21, result: "applied", at: 2, version: 21, time: 0 },
      { id: 22, result: "applied", at: 3, version: 22, time: 0 },
      { id: 12, result: "applied", at: 3, version: 22, time: 0 },
    ),
    decided: Set(11, 12, 21, 22),
    applied: Set(11, 12, 21, 22),
  }

  pure val RESTORED_COPIES = CLIENTS.mapBy(who => {
    epoch: 0,
    cursor: 3,
    shadow: Map("f" -> { version: 22, text: "z", at: 3 }),
    frozen: Map(),
    taken: 0,
    rebuildTo: 0,
    written: Set(),
    highest: CELLS.mapBy(f => if (who == "a") { id: 12, at: 3 } else { id: 22, at: 3 }),
  })

  pure val RESTORED_LOGS = CLIENTS.mapBy(who => if (who == "a") [DRAFT, FINAL] else [REVISION, FIX])

  pure val RESTORED_SCREENS = CLIENTS.mapBy(who => Set(
    { cell: "f", known: NOTHING },
    { cell: "f", known: { version: 11, text: "x", at: 1 } },
    { cell: "f", known: { version: 21, text: "y", at: 2 } },
    { cell: "f", known: { version: 22, text: "z", at: 3 } },
  ).union(
    if (who == "a") Set({ cell: "f", known: { version: 11, text: "x", at: 0 } }, { cell: "f", known: { version: 12, text: "z", at: 0 } })
    else Set({ cell: "f", known: { version: 21, text: "y", at: 0 } }, { cell: "f", known: { version: 22, text: "z", at: 0 } })
  ))

  pure val RESTORED_GHOST = {
    restores: 1, backs: 0, twice: false, lied: false, shut: false, lost: false, order: false, deaf: false, nameless: false, unstamped: false, rewrote: false, renamedAt: 0, misled: false,
    decisions: Set(
      { id: 11, epoch: 0, applied: true, kind: "set", cell: "f", text: "x", base: 0, wrote: true },
      { id: 21, epoch: 0, applied: true, kind: "set", cell: "f", text: "y", base: 11, wrote: true },
      { id: 22, epoch: 0, applied: true, kind: "set", cell: "f", text: "z", base: 21, wrote: true },
      { id: 12, epoch: 0, applied: true, kind: "set", cell: "f", text: "z", base: 21, wrote: false },
    ),
  }

  action restored = all {
    server' = RESTORED_SERVER,
    clock' = 0,
    copies' = RESTORED_COPIES,
    logs' = RESTORED_LOGS,
    screens' = RESTORED_SCREENS,
    requests' = Set(),
    replies' = Set(),
    pages' = Set(),
    texts' = Set(),
    backup' = Set(),
    ghost' = RESTORED_GHOST,
    stored' = Map(),
  }

  import sync(
    EDITS = Map("a" -> 2, "b" -> 2),
    FIELDS = Set("f"),
    USES = { ...PLAIN, texts: Set("x", "y", "z"), aside: true, repeat: false, restores: 1 },
    RULES = ALL,
  ).* from "./sync"

  def stateOf(id: int): str = logs.get("a").select(x => x.id == id).head().state

  def shownTo(who: str): Known = view(copies.get(who), logs.get(who), "f")

  action deliver(who: str): bool =
    send(who).then(receiveAny(who, false, true)).then(hearAny(who, false))

  action pull(who: str): bool = readFeed(who).then(takeAnyPage(who, false))

  // The server receives the request that carries this command alone.
  action receiveAlone(id: int): bool = all {
    requests.exists(q => q.commands.length() == 1 and q.commands.head().id == id),
    nondet q = requests.filter(q => q.commands.length() == 1 and q.commands.head().id == id).oneOf()
    receive(q, false, true),
  }

  // The model reaches the state that the search begins at.
  run reachesRestoredTest =
    init
      .then(edit("a", "f", NOTHING, "x", 0))
      .then(deliver("a"))
      .then(pull("b"))
      .then(edit("b", "f", copies.get("b").shadow.get("f"), "y", 0))
      .then(deliver("b"))
      .then(pull("a"))
      .then(pull("b"))
      .then(edit("b", "f", copies.get("b").shadow.get("f"), "z", 0))
      .then(deliver("b"))
      .then(edit("a", "f", copies.get("a").shadow.get("f"), "z", 0))
      .then(deliver("a"))
      .then(pull("a"))
      .then(pull("b"))
      .then(save)
      .then(restore(false))
      .expect(and {
        server == RESTORED_SERVER,
        clock == 0,
        copies == RESTORED_COPIES,
        logs == RESTORED_LOGS,
        screens == RESTORED_SCREENS,
        requests == Set(),
        replies == Set(),
        pages == Set(),
        texts == Set(),
        backup == Set(),
        ghost == RESTORED_GHOST,
        stored == Map(),
      })

  // Both edits of a go again, and the final one does not take the place of the draft, because
  // it names the revision of b. The draft fails alone and goes aside. The server answers the
  // final one with the outcome that it kept, which names the version of b. The screen shows
  // that version and not the draft, before the second copy is shown and after. The draft goes
  // again and is applied.
  run equalByOutcomeTest =
    restored
      .then(reset("a"))
      .then(send("a"))
      .then(putAside("a"))
      .expect(stateOf(11) == "aside" and stateOf(12) == "sent")
      .then(send("a"))
      .then(receiveAlone(12))
      .then(hearAny("a", false))
      .expect(stateOf(12) == "applied" and rebuilding(copies.get("a")) and shownTo("a").version == 22 and ownWritesStay)
      .then(pull("a"))
      .expect(not(rebuilding(copies.get("a"))) and shownTo("a").version == 22 and ownWritesStay)
      .then(askAside("a", 0))
      .then(receiveAlone(11))
      .then(hearAny("a", false))
      .expect(stateOf(11) == "applied" and shownTo("a").version == 22 and noSilentLoss and nothingDropped)
}

module syncResendCovered {
  import rules.* from "./sync"

  // Client a saved a draft of a large note, b shortened it, and a saved a final text on the
  // revision. The backup holds the three. Then a saved a correction on the final text, which the
  // server applied, and the server has just been restored. The correction takes the place of the
  // final text and goes again on the revision, and the final text holds no text of its own any
  // more. A page does not carry the text of the note. The check cuts a module after its import for
  // TLC, so the state that the search begins at stands before it.
  pure def applied(id: int, f: str, text: str, seen: Known): Command = {
    id: id, stamp: 0, kind: "set", cell: f, text: text, base: seen.version, toBase: 0,
    saw: Set({ cell: f, version: seen.version }), sawText: seen.text, after: Set(), state: "applied", epoch: 0, version: id,
  }

  pure val DRAFT = applied(11, "f", "x", NOTHING)
  pure val REVISION = applied(21, "f", "y", { version: 11, text: "x", at: 1 })
  pure val FINAL = applied(12, "f", "z", { version: 21, text: "y", at: 2 })
  pure val CORRECTION = applied(13, "f", "y", { version: 12, text: "z", at: 3 })
  pure val RESTORED_SERVER = {
    epoch: 1,
    head: 3,
    time: 0,
    cells: Map("f" -> { version: 12, text: "z", at: 3 }),
    outcomes: Set(
      { id: 11, result: "applied", at: 1, version: 11, time: 0 },
      { id: 21, result: "applied", at: 2, version: 21, time: 0 },
      { id: 12, result: "applied", at: 3, version: 12, time: 0 },
    ),
    decided: Set(11, 12, 21),
    applied: Set(11, 12, 21),
  }

  pure val RESTORED_COPIES = Map(
    "a" -> {
      epoch: 0,
      cursor: 3,
      shadow: Map("f" -> { version: 12, text: "z", at: 3 }),
      frozen: Map(),
      taken: 0,
      rebuildTo: 0,
      written: Set({ id: 13, cell: "f", text: "y", at: 4, version: 13 }),
      highest: Map("f" -> { id: 13, at: 4 }),
    },
    "b" -> {
      epoch: 0,
      cursor: 1,
      shadow: Map("f" -> { version: 11, text: "x", at: 1 }),
      frozen: Map(),
      taken: 0,
      rebuildTo: 0,
      written: Set({ id: 21, cell: "f", text: "y", at: 2, version: 21 }),
      highest: Map("f" -> { id: 21, at: 2 }),
    },
  )

  pure val RESTORED_LOGS = Map("a" -> [DRAFT, FINAL, CORRECTION], "b" -> [REVISION])

  pure def sights(seen: Set[(int, str, int)]): Set[Shown] =
    seen.map(((version, text, at)) => { cell: "f", known: { version: version, text: text, at: at } })

  pure val RESTORED_SCREENS = Map(
    "a" -> sights(Set((0, "", 0), (11, "x", 0), (12, "z", 0), (13, "y", 0), (11, "x", 1), (21, "...", 2), (21, "y", 2), (12, "z", 3), (13, "y", 4))),
    "b" -> sights(Set((0, "", 0), (21, "y", 0), (11, "...", 1), (11, "x", 1), (21, "y", 2))),
  )

  pure val RESTORED_GHOST = {
    restores: 1, backs: 0, twice: false, lied: false, shut: false, lost: false, order: false, deaf: false, nameless: false, unstamped: false, rewrote: false, renamedAt: 0, misled: false,
    decisions: Set((11, "x", 0), (21, "y", 11), (12, "z", 21), (13, "y", 12)).map(((id, text, base)) =>
      { id: id, epoch: 0, applied: true, kind: "set", cell: "f", text: text, base: base, wrote: true }
    ),
  }

  action restored = all {
    server' = RESTORED_SERVER,
    clock' = 0,
    copies' = RESTORED_COPIES,
    logs' = RESTORED_LOGS,
    screens' = RESTORED_SCREENS,
    requests' = Set(),
    replies' = Set(),
    pages' = Set(),
    texts' = Set(),
    backup' = Set(),
    ghost' = RESTORED_GHOST,
    stored' = Map(),
  }

  import sync(
    EDITS = Map("a" -> 4, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, texts: Set("x", "y", "z"), large: Set("f"), aside: true, alone: true, repeat: false, restores: 1 },
    RULES = ALL,
  ).* from "./sync"

  def stateOf(id: int): str = logs.get("a").select(x => x.id == id).head().state

  def shownTo(who: str): Known = view(copies.get(who), logs.get(who), "f")

  action deliver(who: str): bool =
    send(who).then(receiveAny(who, false, true)).then(hearAny(who, false))

  action pull(who: str): bool = readFeed(who).then(takeAnyPage(who, false))

  action learnText(who: str): bool = askText(who, "f").then(takeAnyText(who, false))

  // The server receives the request that carries this command alone.
  action receiveAlone(id: int): bool = all {
    requests.exists(q => q.commands.length() == 1 and q.commands.head().id == id),
    nondet q = requests.filter(q => q.commands.length() == 1 and q.commands.head().id == id).oneOf()
    receive(q, false, true),
  }

  // The model reaches the state that the search begins at.
  run reachesRestoredTest =
    init
      .then(edit("a", "f", NOTHING, "x", 0))
      .then(deliver("a"))
      .then(pull("b"))
      .then(learnText("b"))
      .then(edit("b", "f", copies.get("b").shadow.get("f"), "y", 0))
      .then(deliver("b"))
      .then(pull("a"))
      .then(learnText("a"))
      .then(edit("a", "f", copies.get("a").shadow.get("f"), "z", 0))
      .then(deliver("a"))
      .then(pull("a"))
      .then(save)
      .then(edit("a", "f", copies.get("a").shadow.get("f"), "y", 0))
      .then(deliver("a"))
      .then(restore(false))
      .expect(and {
        server == RESTORED_SERVER,
        clock == 0,
        copies == RESTORED_COPIES,
        logs == RESTORED_LOGS,
        screens == RESTORED_SCREENS,
        requests == Set(),
        replies == Set(),
        pages == Set(),
        texts == Set(),
        backup == Set(),
        ghost == RESTORED_GHOST,
        stored == Map(),
      })

  // The draft and the correction go again, and the final text is covered. The batch and the
  // draft alone are too large, so the draft goes aside, and the correction goes alone on the
  // revision. The server holds the final text and refuses it.
  action folded: bool =
    restored
      .then(reset("a"))
      .then(send("a"))
      .then(putAside("a"))

  // The refusal comes before the page. The screen never shows the draft: first the correction
  // while it waits, then the first copy, then the final text that the page proves, without its
  // text until the client has asked for it. An edit on it is not refused on the device, and the
  // draft goes again.
  run coveredRefusedFirstTest =
    folded
      .expect(stateOf(11) == "aside" and stateOf(12) == "covered" and stateOf(13) == "sent" and shownTo("a").version == 13)
      .then(send("a"))
      .then(receiveAlone(13))
      .then(hearAny("a", false))
      .expect(and {
        stateOf(13) == "refused",
        rebuilding(copies.get("a")),
        shownTo("a") == { version: 13, text: "y", at: 4 },
        ownWritesStay,
      })
      .then(pull("a"))
      .expect(and {
        not(rebuilding(copies.get("a"))),
        stateOf(12) == "covered",
        shownTo("a") == { version: 12, text: MISSING, at: 3 },
        ownWritesStay,
      })
      .then(learnText("a"))
      .expect(shownTo("a") == { version: 12, text: "z", at: 3 } and ownWritesStay)
      .then(edit("a", "f", shownTo("a"), "x", 0))
      .expect(stateOf(14) == "new" and shownTo("a").version == 14)
      .then(askAside("a", 0))
      .then(receiveAlone(11))
      .then(hearAny("a", false))
      .expect(stateOf(11) == "applied" and noSilentLoss and nothingDropped)

  // The page comes first, while the correction waits, and the refusal after it.
  run coveredPageFirstTest =
    folded
      .then(send("a"))
      .then(pull("a"))
      .expect(and {
        not(rebuilding(copies.get("a"))),
        stateOf(12) == "covered",
        stateOf(13) == "sent",
        shownTo("a").version == 13,
        ownWritesStay,
      })
      .then(receiveAlone(13))
      .then(hearAny("a", false))
      .expect(stateOf(13) == "refused" and shownTo("a") == { version: 12, text: MISSING, at: 3 } and ownWritesStay)
      .then(askAside("a", 0))
      .then(receiveAlone(11))
      .then(hearAny("a", false))
      .expect(stateOf(11) == "applied" and shownTo("a").version == 12 and ownWritesStay and noSilentLoss)

  // The batch fits, and its answer comes before any page: the kept outcome of the draft and the
  // refusal of the correction. The screen goes on showing the correction, which the user saw
  // last, until the second copy is shown, here with its only page, and the final text after it.
  run coveredAnsweredFirstTest =
    restored
      .then(reset("a"))
      .then(deliver("a"))
      .expect(and {
        stateOf(11) == "applied",
        stateOf(13) == "refused",
        rebuilding(copies.get("a")),
        shownTo("a") == { version: 13, text: "y", at: 4 },
        ownWritesStay,
        screenStays,
      })
      .then(pull("a"))
      .expect(not(rebuilding(copies.get("a"))) and shownTo("a") == { version: 12, text: MISSING, at: 3 } and ownWritesStay)

  // While the second copy loads, the user edits the refused correction on the screen. The device
  // refuses the edit of a note on a refused text. Nothing is sent, and the screen goes on showing
  // the correction.
  run noteOnRefusedTest =
    restored
      .then(reset("a"))
      .then(deliver("a"))
      .then(edit("a", "f", shownTo("a"), "x", 0))
      .expect(and {
        stateOf(13) == "refused",
        stateOf(14) == "local",
        outbox(logs.get("a")).length() == 0,
        rebuilding(copies.get("a")),
        shownTo("a") == { version: 13, text: "y", at: 4 },
        screenStays,
        nothingDropped,
      })
}

module syncResendCreation {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("life", "f"),
    USES = { ...PLAIN, records: true, alone: true, aside: true, restores: 1 },
    RULES = ALL,
  ).* from "./sync"
}

module syncPagesAfterRestore {
  import rules.* from "./sync"

  // A restore has kept a write of client a, which a knows of. The check cuts a module
  // after its import for TLC, so the state that the search begins at stands before it.
  pure val KEPT = { version: 11, text: "", at: 1 }
  pure val RESTORED_SERVER = {
    epoch: 1,
    head: 1,
    time: 0,
    cells: FIRST.set("f", KEPT),
    outcomes: Set({ id: 11, result: "applied", at: 1, version: 11, time: 0 }),
    decided: Set(11),
    applied: Set(11),
  }

  pure val RESTORED_COPIES = CLIENTS.mapBy(who => {
    epoch: 0,
    cursor: if (who == "a") 1 else 0,
    shadow: if (who == "a") FIRST.set("f", KEPT) else FIRST,
    frozen: Map(),
    taken: 0,
    rebuildTo: 0,
    written: Set(),
    highest: CELLS.mapBy(f => if (who == "a" and f == "f") { id: 11, at: 1 } else UNMARKED),
  })

  pure val RESTORED_LOGS = CLIENTS.mapBy(who =>
    if (who == "a") [{ ...draft("a", [], "set", "f", "", NOTHING, 0, Set({ cell: "f", version: 0 }), "", 0), state: "applied", epoch: 0, version: 11 }]
    else []
  )

  pure val RESTORED_SCREENS = CLIENTS.mapBy(who => {
    val first = CELLS.map(f => { cell: f, known: FIRST.get(f) })
    if (who == "a") first.union(Set({ cell: "f", known: { ...KEPT, at: 0 } }, { cell: "f", known: KEPT })) else first
  })

  pure val RESTORED_GHOST = { restores: 1, backs: 0, twice: false, lied: false, shut: false, lost: false, order: false, deaf: false, nameless: false, unstamped: false, rewrote: false, renamedAt: 0, misled: false, decisions: Set({ id: 11, epoch: 0, applied: true, kind: "set", cell: "f", text: "", base: 0, wrote: true }) }

  action restored = all {
    server' = RESTORED_SERVER,
    clock' = 0,
    copies' = RESTORED_COPIES,
    logs' = RESTORED_LOGS,
    screens' = RESTORED_SCREENS,
    requests' = Set(),
    replies' = Set(),
    pages' = Set(),
    texts' = Set(),
    backup' = Set(),
    ghost' = RESTORED_GHOST,
    stored' = Map(),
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
        server == RESTORED_SERVER,
        clock == 0,
        copies == RESTORED_COPIES,
        logs == RESTORED_LOGS,
        screens == RESTORED_SCREENS,
        requests == Set(),
        replies == Set(),
        pages == Set(),
        texts == Set(),
        backup == Set(),
        ghost == RESTORED_GHOST,
        stored == Map(),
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
      .expect(rebuilding(copies.get("a")) and saved(copies.get("a"), "f") == KEPT and ownWritesStay)
      .then(readFeed("a"))
      .then(takeAnyPage("a", false))
      .expect(not(rebuilding(copies.get("a"))) and saved(copies.get("a"), "f").version == 22 and ownWritesStay)
}

module syncTwoRestores {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 1, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, repeat: false, restores: 2 },
    RULES = ALL,
  ).* from "./sync"

  // Two restores with an edit between them. The second one takes the edit away, and the
  // client sends it again.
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
      .expect(wentAgain and noSilentLoss)
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(hearAny("a", false))
      .then(readFeed("a"))
      .then(takeAnyPage("a", false))
      .then(readFeed("b"))
      .then(takeAnyPage("b", false))
      .expect(settled and againDecided and server.applied == Set(11) and nothingDropped and ownWritesStay and noSilentLoss)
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
  pure val FORGOTTEN_SERVER = {
    epoch: 0,
    head: 1,
    time: 4,
    cells: FIRST.set("ice", { version: 11, text: "off", at: 1 }).set("snow", { version: 11, text: "on", at: 1 }),
    outcomes: Set(),
    decided: Set(11),
    applied: Set(11),
  }

  pure val FORGOTTEN_COPIES = CLIENTS.mapBy(_ => {
    epoch: 0,
    cursor: 0,
    shadow: FIRST,
    frozen: Map(),
    taken: 0,
    rebuildTo: 0,
    written: Set(),
    highest: CELLS.mapBy(_ => UNMARKED),
  })

  pure val FORGOTTEN_LOGS = CLIENTS.mapBy(who => {
    val rename = draft("a", [], "rename", "ice", "off", FIRST.get("ice"), 0, Set({ cell: "ice", version: 1 }, { cell: "snow", version: 0 }), "", 0)
    if (who == "a") [rename, draft("a", [rename], "set", "snow", "off", { version: 11, text: "on", at: 0 }, 0, Set({ cell: "snow", version: 11 }), "on", 2)]
    else []
  })

  pure val FORGOTTEN_SCREENS = CLIENTS.mapBy(who => {
    val first = CELLS.map(f => { cell: f, known: FIRST.get(f) })
    if (who == "a") first.union(Set(
      { cell: "ice", known: { version: 11, text: "off", at: 0 } },
      { cell: "snow", known: { version: 11, text: "on", at: 0 } },
      { cell: "snow", known: { version: 12, text: "off", at: 0 } },
    ))
    else first
  })

  pure val FORGOTTEN_GHOST = { restores: 0, backs: 0, twice: false, lied: false, shut: false, lost: false, order: false, deaf: false, nameless: false, unstamped: false, rewrote: false, renamedAt: 1, misled: false, decisions: Set({ id: 11, epoch: 0, applied: true, kind: "rename", cell: "ice", text: "off", base: 1, wrote: true }) }

  action forgotten = all {
    server' = FORGOTTEN_SERVER,
    clock' = 4,
    copies' = FORGOTTEN_COPIES,
    logs' = FORGOTTEN_LOGS,
    screens' = FORGOTTEN_SCREENS,
    requests' = Set(),
    replies' = Set(),
    pages' = Set(),
    texts' = Set(),
    backup' = Set(),
    ghost' = FORGOTTEN_GHOST,
    stored' = Map(),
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
        server == FORGOTTEN_SERVER,
        clock == 4,
        copies == FORGOTTEN_COPIES,
        logs == FORGOTTEN_LOGS,
        screens == FORGOTTEN_SCREENS,
        requests == Set(),
        replies == Set(),
        pages == Set(),
        texts == Set(),
        backup == Set(),
        ghost == FORGOTTEN_GHOST,
        stored == Map(),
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
    USES = { ...PLAIN, texts: Set("x", "y"), records: true, born: true, kid: "new", large: Set("f"), replace: true, parts: true, overtake: true, aside: true, restores: 2, omits: true, decides: true, ticks: 5, backs: 1, skew: Set(0, 2) },
    RULES = ALL,
  ).* from "./sync"

  def shownTo(who: str): str -> Known = sight(copies.get(who), logs.get(who))

  action deliver(who: str): bool =
    send(who).then(receiveAny(who, false, true)).then(hearAny(who, false))

  // A write of a goes again after a restore, and b has written a large note there after
  // the restore. The resend is refused. The page of the second copy brings the version of
  // b without its text, and the user can keep the version of the server only once the text
  // has come.
  run decideWaitsForTextTest =
    init
      .then(save)
      .then(edit("a", "f", NOTHING, "x", 0))
      .then(deliver("a"))
      .then(restore(false))
      .then(reset("b"))
      .then(edit("b", "f", NOTHING, "y", 0))
      .then(deliver("b"))
      .then(reset("a"))
      .then(deliver("a"))
      .then(readFeed("a"))
      .then(takeAnyPage("a", false))
      .expect(and {
        not(rebuilding(copies.get("a"))),
        copies.get("a").shadow.get("f") == { version: 21, text: MISSING, at: 1 },
        logs.get("a").select(x => x.id == 11 and x.state == "refused").length() == 1,
        not(canKeepTheirs("a", 11)),
      })
      .then(askText("a", "f"))
      .then(takeAnyText("a", false))
      .expect(canKeepTheirs("a", 11))
      .then(keepTheirs("a"))
      .expect(noSilentLoss)

  // Client a creates a child in the first record, and b purges the family. Both tombstones
  // reach a. After a restore that kept both, a sends the creation again, and the child stays
  // purged on its screen while the creation waits and once its kept outcome has come.
  run purgedChildStaysTest =
    init
      .then(createKid("a", "in", 0))
      .then(deliver("a"))
      .then(readFeed("b"))
      .then(takeAnyPage("b", false))
      .then(purge("b", 0))
      .then(deliver("b"))
      .then(readFeed("a"))
      .then(takeAnyPage("a", false))
      .expect(familyPurged and purged(shownTo("a"), KID))
      .then(save)
      .then(restore(false))
      .then(reset("a"))
      .expect(wentAgain and purged(shownTo("a"), KID) and purgeIsFinal)
      .then(deliver("a"))
      .expect(againFromMemory and purged(shownTo("a"), KID) and purgeIsFinal)
}
