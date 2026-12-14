// -*- mode: Bluespec; -*-
// Library versions under conditional writes.
//
// Covers docs/API.md "Data requests and versions", "Bulk writes" and
// "Single-object writes". A batch POST or PATCH with
// If-Unmodified-Since-Version is refused once the library has moved past the
// version the client read. A single-object write is refused once the object
// has moved past it. A write that matches the stored data keeps the object's
// version and still advances the library. noLostUpdate says that no client
// changes an object that another client changed since this client last read.
// It reads a history of reads and value changes, never versions.
// versionsFixed must hold it. versionsNoPrecondition (no precondition) and
// versionsNoStamp (writes never stamp objects) must break it.
//
// Not covered: unconditional writes, creation and deletion, the server's
// internal interleaving of concurrent requests (each write is one atomic
// step), and a client that sends a version it never read.
//
// Update this model, and run checks.<system>.quint, before changing how
// xotero checks or stamps versions or when those docs/API.md sections change.
module versions {
  const PRECONDITION: bool
  const STAMP: bool

  type Client = str
  type Obj = str
  type Action = Start | Read | LibraryWrite | ObjectWrite
  type Stored = { version: int, value: int }
  type View = { library: int, objects: Obj -> int }
  type State = { library: int, objects: Obj -> Stored, views: Client -> View }
  type History = { stale: Client -> Set[Obj], lostUpdate: bool }
  type Event = { kind: Action, unchanged: bool }

  pure val CLIENTS: Set[Client] = Set("a", "b", "c")
  pure val OBJS: Set[Obj] = Set("x", "y")
  pure val VALUES: Set[int] = Set(1, 2)
  pure val MAX_VERSION: int = 5

  var state: State
  var history: History
  var event: Event

  pure def viewOf(s: State): View =
    { library: s.library, objects: OBJS.mapBy(o => s.objects.get(o).version) }

  pure def changedBy(s: State, objs: Set[Obj], v: int): Set[Obj] =
    objs.filter(o => s.objects.get(o).value != v)

  pure def canLibraryWrite(s: State, c: Client): bool = and {
    s.library < MAX_VERSION,
    not(PRECONDITION) or s.library <= s.views.get(c).library,
  }

  pure def canObjectWrite(s: State, c: Client, o: Obj): bool = and {
    s.library < MAX_VERSION,
    not(PRECONDITION) or s.objects.get(o).version <= s.views.get(c).objects.get(o),
  }

  pure def applyRead(s: State, c: Client): State =
    { ...s, views: s.views.set(c, viewOf(s)) }

  pure def applyCommit(s: State, objs: Set[Obj], v: int): State = {
    val stamp = s.library + 1
    val changed = changedBy(s, objs, v)
    {
      ...s,
      library: stamp,
      objects: OBJS.mapBy(o => {
        version: if (STAMP and changed.contains(o)) stamp else s.objects.get(o).version,
        value: if (objs.contains(o)) v else s.objects.get(o).value,
      }),
    }
  }

  pure def recordRead(h: History, c: Client): History =
    { ...h, stale: h.stale.set(c, Set()) }

  pure def recordCommit(h: History, s: State, c: Client, objs: Set[Obj], v: int): History = {
    val changed = changedBy(s, objs, v)
    {
      stale: CLIENTS.mapBy(d => if (d == c) h.stale.get(d) else h.stale.get(d).union(changed)),
      lostUpdate: h.lostUpdate or changed.exists(o => h.stale.get(c).contains(o)),
    }
  }

  pure def commitEvent(s: State, objs: Set[Obj], v: int, a: Action): Event =
    { kind: a, unchanged: changedBy(s, objs, v) != objs }

  action init = all {
    state' = {
      library: 0,
      objects: OBJS.mapBy(_ => { version: 0, value: 0 }),
      views: CLIENTS.mapBy(_ => { library: 0, objects: OBJS.mapBy(_ => 0) }),
    },
    history' = { stale: CLIENTS.mapBy(_ => Set()), lostUpdate: false },
    event' = { kind: Start, unchanged: false },
  }

  action read(c: Client): bool = all {
    state' = applyRead(state, c),
    history' = recordRead(history, c),
    event' = { kind: Read, unchanged: false },
  }

  action commit(c: Client, objs: Set[Obj], v: int, a: Action): bool = all {
    state' = applyCommit(state, objs, v),
    history' = recordCommit(history, state, c, objs, v),
    event' = commitEvent(state, objs, v, a),
  }

  action libraryWrite(c: Client, objs: Set[Obj], v: int): bool = all {
    canLibraryWrite(state, c),
    commit(c, objs, v, LibraryWrite),
  }

  action objectWrite(c: Client, o: Obj, v: int): bool = all {
    canObjectWrite(state, c, o),
    commit(c, Set(o), v, ObjectWrite),
  }

  action step = {
    nondet c = CLIENTS.oneOf()
    nondet v = VALUES.oneOf()
    any {
      read(c),
      nondet objs = OBJS.powerset().exclude(Set(Set())).oneOf()
      libraryWrite(c, objs, v),
      nondet o = OBJS.oneOf()
      objectWrite(c, o, v),
    }
  }

  val noLostUpdate = not(history.lostUpdate)

  val readHappened = event.kind == Read
  val libraryWriteCommitted = event.kind == LibraryWrite
  val objectWriteCommitted = event.kind == ObjectWrite
  val unchangedWrite = event.unchanged
  val staleView = CLIENTS.exists(c => history.stale.get(c) != Set())
  val versionBound = state.library == MAX_VERSION
}

module versionsFixed { import versions(PRECONDITION = true, STAMP = true).* }
module versionsNoPrecondition { import versions(PRECONDITION = false, STAMP = true).* }
module versionsNoStamp { import versions(PRECONDITION = true, STAMP = false).* }
