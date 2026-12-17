// -*- mode: Bluespec; -*-
module sync_test {
  import sync(
    EDITS = Map("a" -> 2, "b" -> 2),
    FIELDS = Set("f"),
    RESTORES = 2,
    REMEMBER = true,
    BASE_CHECK = true,
    BASE_IS_SEEN = true,
    BASE_IS_ID = true,
    NUMBER_UNDER_LOCK = true,
    PAGE_ENDS_AT_LAST = true,
    KEEP_AFTER_REPLY = true,
    KEEP_UNTIL_DELIVERED = true,
    EPOCH_CHECK = true,
    SECOND_COPY = true,
  ).* from "./sync"

  pure val A1: Known = { value: { who: "a", n: 1 }, at: 0 }
  pure val B1: Known = { value: { who: "b", n: 1 }, at: 0 }

  action deliver(who: str): bool =
    send(who).then(receiveAny(who, false, true)).then(hearAny(who, false))

  action pullAll(who: str): bool =
    readFeed(who).then(takeAnyPage(who, false))

  run repeatedCommandTest =
    init
      .then(edit("a", "f", NOTHING))
      .then(send("a"))
      .then(receiveAny("a", true, false))
      .then(pullAll("b"))
      .then(edit("b", "f", { value: A1.value, at: 1 }))
      .then(deliver("b"))
      .then(receiveAny("a", false, true))
      .then(hearAny("a", false))
      .expect(and {
        server.cells.get("f") == { value: B1.value, at: 2 },
        clients.get("a").decided == Set({ id: A1.value, epoch: 0, applied: true }),
      })

  run conflictTest =
    init
      .then(edit("a", "f", NOTHING))
      .then(edit("b", "f", NOTHING))
      .then(deliver("a"))
      .then(deliver("b"))
      .expect(and {
        server.cells.get("f").value == A1.value,
        clients.get("b").decided == Set({ id: B1.value, epoch: 0, applied: false }),
      })

  run staleEditorTest =
    init
      .then(edit("a", "f", NOTHING))
      .then(deliver("a"))
      .then(pullAll("b"))
      .expect(view(clients.get("b"), "f").value == A1.value)
      .then(edit("b", "f", NOTHING))
      .then(deliver("b"))
      .expect(server.cells.get("f").value == A1.value and noLostUpdate)

  run editOnOwnPendingEditTest =
    init
      .then(edit("a", "f", NOTHING))
      .then(edit("a", "f", A1))
      .then(deliver("a"))
      .expect(server.cells.get("f") == { value: { who: "a", n: 2 }, at: 2 } and noLostUpdate)

  run ownWriteStaysTest =
    init
      .then(edit("a", "f", NOTHING))
      .then(deliver("a"))
      .expect(clients.get("a").cursor == 0 and view(clients.get("a"), "f").value == A1.value)
      .then(pullAll("a"))
      .expect(clients.get("a").written == Set() and view(clients.get("a"), "f").value == A1.value)

  run lateRequestAfterRestoreTest =
    init
      .then(save)
      .then(edit("a", "f", NOTHING))
      .then(send("a"))
      .then(restore)
      .then(receiveAny("a", false, true))
      .expect(server.head == 0 and server.applied == Set())
      .then(reset("a"))
      .then(deliver("a"))
      .expect(server.cells.get("f").value == A1.value)

  run sameNumberAfterRestoreTest =
    init
      .then(save)
      .then(edit("b", "f", NOTHING))
      .then(deliver("b"))
      .then(pullAll("a"))
      .then(edit("a", "f", { value: B1.value, at: 1 }))
      .then(restore)
      .then(reset("b"))
      .then(edit("b", "f", NOTHING))
      .then(deliver("b"))
      .then(reset("a"))
      .then(deliver("a"))
      .expect(and {
        server.cells.get("f") == { value: { who: "b", n: 2 }, at: 1 },
        noLostUpdate,
      })

  run firstCopyStaysWhileRebuildingTest =
    init
      .then(edit("a", "f", NOTHING))
      .then(deliver("a"))
      .then(pullAll("b"))
      .then(save)
      .then(restore)
      .then(reset("b"))
      .expect(rebuilding(clients.get("b")) and view(clients.get("b"), "f").value == A1.value)
      .then(edit("b", "f", { value: A1.value, at: 1 }))
      .then(deliver("b"))
      .expect(server.cells.get("f").value == B1.value and ownWritesStay)
}
