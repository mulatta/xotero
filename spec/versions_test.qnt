// -*- mode: Bluespec; -*-
module versions_test {
  const WITH_PRECONDITION: bool
  const WITH_STAMP: bool

  import versions(PRECONDITION = WITH_PRECONDITION, STAMP = WITH_STAMP).* from "./versions"

  run staleObjectTest =
    init
      .then(read("a"))
      .then(read("b"))
      .then(objectWrite("a", "x", 1))
      .then(objectWrite("b", "x", 2).fail())

  run staleLibraryTest =
    init
      .then(read("a"))
      .then(read("b"))
      .then(objectWrite("a", "x", 1))
      .then(libraryWrite("b", Set("y"), 2).fail())

  run retryTest =
    init
      .then(read("a"))
      .then(read("b"))
      .then(objectWrite("a", "x", 1))
      .then(read("b"))
      .then(objectWrite("b", "x", 2))
      .expect(state.objects.get("x").value == 2 and state.library == 2 and noLostUpdate)

  run unchangedTest =
    init
      .then(read("a"))
      .then(libraryWrite("a", Set("x"), 1))
      .then(read("a"))
      .then(libraryWrite("a", Set("x", "y"), 1))
      .expect(and {
        state.library == 2,
        state.objects.get("x").version == 1,
        state.objects.get("y").version == 2,
        unchangedWrite,
      })

  run untouchedObjectTest =
    init
      .then(read("a"))
      .then(read("b"))
      .then(objectWrite("a", "x", 1))
      .then(objectWrite("b", "y", 1))
      .expect(state.library == 2 and noLostUpdate and staleView)

  run lostUpdateRecordTest =
    init
      .then(read("a"))
      .then(read("b"))
      .then(objectWrite("a", "x", 1))
      .expect(history.stale.get("b") == Set("x") and history.stale.get("a") == Set())
      .then(read("b"))
      .expect(history.stale.get("b") == Set() and noLostUpdate)

  run sameValueIsNotStaleTest =
    init
      .then(read("a"))
      .then(objectWrite("a", "x", 1))
      .then(read("a"))
      .then(read("b"))
      .then(objectWrite("a", "x", 1))
      .expect(and {
        history.stale.get("b") == Set(),
        state.library == 2,
        state.objects.get("x").version == 1,
      })
}

module versionsTestFixed { import versions_test(WITH_PRECONDITION = true, WITH_STAMP = true).* }
module versionsTestNoPrecondition { import versions_test(WITH_PRECONDITION = false, WITH_STAMP = true).* }
module versionsTestNoStamp { import versions_test(WITH_PRECONDITION = true, WITH_STAMP = false).* }
