// -*- mode: Bluespec; -*-
module sync_test {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 2),
    FIELDS = Set("f"),
    USES = { ...PLAIN, restores: 2 },
    RULES = ALL,
  ).* from "./sync"

  pure val A1: Known = { version: { who: "a", n: 1 }, text: "", at: 0 }
  pure val B1: Known = { version: { who: "b", n: 1 }, text: "", at: 0 }

  action write(who: str, seen: Known): bool = edit(who, "f", seen, "")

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
      .then(write("b", { version: A1.version, text: "", at: 1 }))
      .then(deliver("b"))
      .then(receiveAny("a", false, true))
      .then(hearAny("a", false))
      .expect(and {
        server.cells.get("f") == { version: B1.version, text: "", at: 2 },
        clients.get("a").decided == Set({ id: A1.version, epoch: 0, applied: true }),
      })

  run conflictTest =
    init
      .then(write("a", NOTHING))
      .then(write("b", NOTHING))
      .then(deliver("a"))
      .then(deliver("b"))
      .expect(and {
        server.cells.get("f").version == A1.version,
        clients.get("b").decided == Set({ id: B1.version, epoch: 0, applied: false }),
      })

  run staleEditorTest =
    init
      .then(write("a", NOTHING))
      .then(deliver("a"))
      .then(pullAll("b"))
      .expect(view(clients.get("b"), "f").version == A1.version)
      .then(write("b", NOTHING))
      .then(deliver("b"))
      .expect(server.cells.get("f").version == A1.version and noLostUpdate)

  run editOnOwnPendingEditTest =
    init
      .then(write("a", NOTHING))
      .then(write("a", A1))
      .then(deliver("a"))
      .expect(server.cells.get("f") == { version: { who: "a", n: 2 }, text: "", at: 2 } and noLostUpdate)

  run ownWriteStaysTest =
    init
      .then(write("a", NOTHING))
      .then(deliver("a"))
      .expect(clients.get("a").cursor == 0 and view(clients.get("a"), "f").version == A1.version)
      .then(pullAll("a"))
      .expect(clients.get("a").written == Set() and view(clients.get("a"), "f").version == A1.version)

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
      .expect(server.cells.get("f").version == A1.version)

  run sameNumberAfterRestoreTest =
    init
      .then(save)
      .then(write("b", NOTHING))
      .then(deliver("b"))
      .then(pullAll("a"))
      .then(write("a", { version: B1.version, text: "", at: 1 }))
      .then(restore(false))
      .then(reset("b"))
      .then(write("b", NOTHING))
      .then(deliver("b"))
      .then(reset("a"))
      .then(deliver("a"))
      .expect(and {
        server.cells.get("f") == { version: { who: "b", n: 2 }, text: "", at: 1 },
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
      .expect(rebuilding(clients.get("b")) and view(clients.get("b"), "f").version == A1.version)
      .then(write("b", { version: A1.version, text: "", at: 1 }))
      .then(deliver("b"))
      .expect(server.cells.get("f").version == B1.version and ownWritesStay)
}

// A command that is repeated after its outcome was forgotten must not become
// the version of a value that someone else has set.
module equal_test {
  import rules.* from "./sync"
  const KEEP_EQUAL: bool
  import sync(
    EDITS = Map("a" -> 2, "b" -> 2),
    FIELDS = Set("f"),
    USES = { ...PLAIN, texts: Set("x", "y"), forget: true },
    RULES = { ...ALL, keepEqual: KEEP_EQUAL },
  ).* from "./sync"

  action deliver(who: str): bool =
    send(who).then(receiveAny(who, false, true)).then(hearAny(who, false))

  run repeatedEqualTest =
    init
      .then(edit("a", "f", NOTHING, "x"))
      .then(send("a"))
      .then(receiveAny("a", false, false))
      .then(readFeed("b"))
      .then(takeAnyPage("b", false))
      .then(edit("b", "f", { version: { who: "a", n: 1 }, text: "x", at: 1 }, "y"))
      .then(deliver("b"))
      .then(edit("b", "f", { version: { who: "b", n: 1 }, text: "y", at: 2 }, "x"))
      .then(deliver("b"))
      .then(forget({ id: { who: "a", n: 1 }, field: "f", applied: true, at: 1 }))
      .then(edit("a", "f", { version: { who: "a", n: 1 }, text: "x", at: 0 }, "y"))
      .then(deliver("a"))
      .expect(noLostUpdate and server.cells.get("f").version == { who: "b", n: 2 })
}

module equalTestKept {
  import equal_test(KEEP_EQUAL = true).*
}

module equalTestWritten {
  import equal_test(KEEP_EQUAL = false).*
}

module record_test {
  import rules.* from "./sync"
  import sync(
    EDITS = Map("a" -> 2, "b" -> 2),
    FIELDS = Set("life", "f", "g"),
    USES = { ...PLAIN, records: true, born: true, replace: true, aside: true },
    RULES = ALL,
  ).* from "./sync"

  pure val A1: Id = { who: "a", n: 1 }

  action deliver(who: str): bool =
    send(who).then(receiveAny(who, false, true)).then(hearAny(who, false))

  action pullAll(who: str): bool =
    readFeed(who).then(takeAnyPage(who, false))

  run purgeBehindOwnEditTest =
    init
      .then(edit("a", "g", NOTHING, ""))
      .then(edit("b", "f", NOTHING, ""))
      .then(deliver("b"))
      .then(purge("a"))
      .then(deliver("a"))
      .expect(live(server.cells) and server.cells.get("f").version == { who: "b", n: 1 })

  run lateAnswerAfterPurgeTest =
    init
      .then(edit("a", "f", NOTHING, ""))
      .then(send("a"))
      .then(receiveAny("a", false, true))
      .then(pullAll("b"))
      .then(purge("b"))
      .then(deliver("b"))
      .then(pullAll("a"))
      .then(hearAny("a", false))
      .expect(clients.get("a").written == Set() and view(clients.get("a"), "f") == NOTHING and purgeIsFinal)

  run replaceTest =
    init
      .then(edit("a", "f", NOTHING, ""))
      .then(edit("a", "f", { version: A1, text: "", at: 0 }, ""))
      .expect(clients.get("a").outbox.length() == 1 and clients.get("a").outbox.head().base == NOTHING)
      .then(deliver("a"))
      .expect(server.cells.get("f") == { version: { who: "a", n: 2 }, text: "", at: 1 } and nothingDropped)

  run secondTabTest =
    init
      .then(edit("a", "f", NOTHING, ""))
      .then(edit("a", "f", NOTHING, ""))
      .expect(clients.get("a").outbox.length() == 1 and clients.get("a").refused == Set({ who: "a", n: 2 }))

  run asideYetAppliedTest =
    init
      .then(edit("a", "f", NOTHING, ""))
      .then(send("a"))
      .then(receiveAny("a", false, false))
      .then(putAside("a"))
      .then(askAside("a"))
      .then(receiveAny("a", false, true))
      .then(hearAny("a", false))
      .expect(clients.get("a").aside.length() == 0 and clients.get("a").decided == Set({ id: A1, epoch: 0, applied: true }))
}
