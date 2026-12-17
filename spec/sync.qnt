// -*- mode: Bluespec; -*-
// Offline clients that send commands and pull a change feed.
//
// Covers docs/adr/1002-commands-and-change-feed.md and docs/API-NEXT.md
// "Commands", "Changes" and "A new epoch". A client keeps a copy of a library
// and an outbox of commands that it has no answer to. The network can lose,
// repeat and reorder messages.
//
// A command has an id of its own and names its base: the id of the command that
// wrote the value the user was looking at. An editor may have been open for any
// time, so the model lets a user edit from every value the client ever showed.
// The server applies a command only if the cell still holds its base. It
// remembers each outcome by the id of the command, so a repeated command gets
// the first answer.
//
// An applied command takes the next number of the library. The feed returns the
// latest state of each changed cell in the order of these numbers, and a
// truncated page ends at the last number it contains. A saved write stays
// visible until the feed has delivered its cell.
//
// A restore takes the server back in time and starts a new epoch. A client that
// meets it keeps its outbox unchanged, reads the feed from the start into a
// second copy, and shows the first copy until the second is complete.
//
// Invariants:
// - exactlyOnce: no command is applied twice in one history of the server.
// - noLostUpdate: an applied write with a base replaces exactly the value that
//   its user was looking at.
// - nothingDropped: every edit is in the outbox, or its client knows a decision
//   that the server did make, and a write reported as refused is not applied.
// - feedComplete: a copy equals the server for every cell that last changed at
//   or before the cursor, and is never ahead of it.
// - ownWritesStay: the client never shows a value older than a write of its own
//   that it knows was applied, unless a restore undid that write.
//
// Temporal property converges: once edits stop, every outbox empties and every
// copy equals the server. It assumes that each kind of message arrives if it is
// sent again and again. It is checked without a restore.
//
// The base check alone makes exactlyOnce and noLostUpdate true. They are here for
// the modules that drop a rule. The constants are the design choices. In the Nix
// check TLC searches every state of syncPages and syncConverges. The check only
// samples syncRestore and the syncTwoEdits modules, because TLC takes from ten
// minutes to hours on them. Each other module drops a rule and breaks an
// invariant.
//
// Not covered: permissions, limits, a command on several cells, creation and
// purge, a write of the value a cell already has, a page read from two
// snapshots, the expiry of remembered outcomes, replies and pages that overtake
// each other, requests with a part of the outbox, commands the client puts aside
// or replaces, more than one restore, and files. A file command does in its transaction what answerExists or
// register does in uploads.qnt.
//
// Update this model, and run checks.<system>.quint, before changing how
// clients send, how the server decides, or how the feed is read.
module sync {
  const EDITS: str -> int
  const FIELDS: Set[str]
  const RESTORES: int
  const REMEMBER: bool
  const BASE_CHECK: bool
  const BASE_IS_SEEN: bool
  const BASE_IS_ID: bool
  const NUMBER_UNDER_LOCK: bool
  const PAGE_ENDS_AT_LAST: bool
  const KEEP_AFTER_REPLY: bool
  const KEEP_UNTIL_DELIVERED: bool
  const EPOCH_CHECK: bool
  const SECOND_COPY: bool

  type Id = { who: str, n: int }
  type Known = { value: Id, at: int }
  type Command = { id: Id, field: str, base: Known, seen: Id }
  type Outcome = { id: Id, field: str, applied: bool, at: int }
  type Server = { epoch: int, floor: int, head: int, cells: str -> Known, outcomes: Set[Outcome], applied: Set[Id] }
  type Written = { id: Id, field: str, at: int }
  type Decision = { id: Id, epoch: int, applied: bool }
  type Client = {
    epoch: int,
    cursor: int,
    shadow: str -> Known,
    frozen: str -> Known,
    rebuildTo: int,
    outbox: List[Command],
    written: Set[Written],
    decided: Set[Decision],
    edits: int,
    shown: Set[{ field: str, known: Known }],
    highest: str -> int,
  }
  type Request = { from: str, epoch: int, commands: List[Command] }
  type Reply = { to: str, epoch: int, outcomes: Set[Outcome] }
  type Change = { field: str, known: Known }
  type Page = { to: str, epoch: int, after: int, through: int, changes: Set[Change] }
  type Open = { request: Request, at: int }
  type Ghost = { twice: bool, lost: bool, decisions: Set[Decision] }

  pure val CLIENTS: Set[str] = Set("a", "b")
  pure val IN_FLIGHT: int = 2
  pure val NOTHING: Known = { value: { who: "", n: 0 }, at: 0 }

  var server: Server
  var clients: str -> Client
  var requests: Set[Request]
  var replies: Set[Reply]
  var pages: Set[Page]
  var open: Set[Open]
  var backup: Set[Server]
  var ghost: Ghost

  pure def larger(x: int, y: int): int = if (x > y) x else y

  pure def rebuilding(c: Client): bool = c.cursor < c.rebuildTo

  pure def pendingOn(c: Client, f: str): List[Command] = c.outbox.select(x => x.field == f)

  pure def saved(c: Client, f: str): Known = {
    val copy = if (SECOND_COPY and rebuilding(c)) { ...c.frozen.get(f), at: -1 } else c.shadow.get(f)
    val best = c.written.filter(w => w.field == f).fold(copy, (best, w) =>
      if (w.at > best.at) { value: w.id, at: w.at } else best
    )
    if (best.at == -1) c.frozen.get(f) else best
  }

  pure def view(c: Client, f: str): Known = {
    val pending = pendingOn(c, f)
    if (pending.length() > 0) { value: pending.nth(pending.length() - 1).id, at: 0 } else saved(c, f)
  }

  pure def look(c: Client): Client =
    { ...c, shown: c.shown.union(FIELDS.map(f => { field: f, known: view(c, f) })) }

  type Work = { server: Server, ghost: Ghost }

  pure def decide(w: Work, c: Command, at: int): Work = {
    val s = w.server
    if (REMEMBER and s.outcomes.exists(o => o.id == c.id)) w
    else {
      val cell = s.cells.get(c.field)
      val fits = if (BASE_IS_ID) cell.value == c.base.value else cell.at <= c.base.at
      val applied = not(BASE_CHECK) or fits
      val outcome = { id: c.id, field: c.field, applied: applied, at: if (applied) at else 0 }
      val noted = { ...s, outcomes: s.outcomes.filter(o => o.id != c.id).union(Set(outcome)) }
      val decisions = w.ghost.decisions.union(Set({ id: c.id, epoch: s.epoch, applied: applied }))
      if (not(applied)) { server: noted, ghost: { ...w.ghost, decisions: decisions } }
      else {
        server: {
          ...noted,
          head: larger(s.head, at),
          cells: s.cells.set(c.field, { value: c.id, at: at }),
          applied: s.applied.union(Set(c.id)),
        },
        ghost: {
          twice: w.ghost.twice or s.applied.contains(c.id),
          lost: w.ghost.lost or cell.value != c.seen,
          decisions: decisions,
        },
      }
    }
  }

  pure def handle(w: Work, q: Request): Work =
    q.commands.foldl(w, (done, c) => decide(done, c, done.server.head + 1))

  pure def answer(s: Server, q: Request): Reply = {
    to: q.from,
    epoch: s.epoch,
    outcomes: s.outcomes.filter(o => q.commands.select(c => c.id == o.id).length() > 0),
  }

  pure def learn(c: Client, r: Reply): Client = {
    val heard = r.outcomes.filter(o => c.outbox.select(x => x.id == o.id).length() > 0)
    val applied = heard.filter(o => o.applied)
    {
      ...c,
      outbox: c.outbox.select(x => not(heard.exists(o => o.id == x.id))),
      written:
        if (KEEP_AFTER_REPLY)
          c.written.union(
            applied.filter(o => rebuilding(c) or o.at > c.shadow.get(o.field).at)
              .map(o => { id: o.id, field: o.field, at: o.at })
          )
        else c.written,
      decided: c.decided.union(heard.map(o => { id: o.id, epoch: r.epoch, applied: o.applied })),
      highest: FIELDS.mapBy(f =>
        applied.filter(o => o.field == f).fold(c.highest.get(f), (best, o) => larger(best, o.at))
      ),
    }
  }

  pure def pageFor(s: Server, who: str, c: Client): Page = {
    val changed = FIELDS.filter(f => s.cells.get(f).at > c.cursor)
    val first = changed.filter(f => changed.forall(g => s.cells.get(f).at <= s.cells.get(g).at))
    {
      to: who,
      epoch: s.epoch,
      after: c.cursor,
      through:
        if (changed.size() > 1 and PAGE_ENDS_AT_LAST) first.fold(0, (_, f) => s.cells.get(f).at)
        else s.head,
      changes: first.map(f => { field: f, known: s.cells.get(f) }),
    }
  }

  pure def pull(c: Client, p: Page): Client = {
    val moved = {
      ...c,
      cursor: p.through,
      shadow: FIELDS.mapBy(f =>
        p.changes.filter(x => x.field == f).fold(c.shadow.get(f), (_, x) => x.known)
      ),
    }
    if (rebuilding(moved)) moved
    else {
      ...moved,
      written: c.written.filter(w =>
        if (KEEP_UNTIL_DELIVERED) w.at > moved.shadow.get(w.field).at else w.at > p.through
      ),
    }
  }

  pure def restart(c: Client, s: Server): Client = {
    ...c,
    epoch: s.epoch,
    cursor: 0,
    shadow: FIELDS.mapBy(_ => NOTHING),
    frozen: FIELDS.mapBy(f => saved(c, f)),
    rebuildTo: s.head,
    written: Set(),
    highest: FIELDS.mapBy(f => if (c.highest.get(f) <= s.floor) c.highest.get(f) else 0),
  }

  action keepServer = all {
    server' = server,
    backup' = backup,
    open' = open,
    ghost' = ghost,
  }

  action keepNetwork = all {
    requests' = requests,
    replies' = replies,
    pages' = pages,
  }

  action init = all {
    server' = {
      epoch: 0,
      floor: 0,
      head: 0,
      cells: FIELDS.mapBy(_ => NOTHING),
      outcomes: Set(),
      applied: Set(),
    },
    clients' = CLIENTS.mapBy(_ => {
      epoch: 0,
      cursor: 0,
      shadow: FIELDS.mapBy(_ => NOTHING),
      frozen: FIELDS.mapBy(_ => NOTHING),
      rebuildTo: 0,
      outbox: [],
      written: Set(),
      decided: Set(),
      edits: 0,
      shown: FIELDS.map(f => { field: f, known: NOTHING }),
      highest: FIELDS.mapBy(_ => 0),
    }),
    requests' = Set(),
    replies' = Set(),
    pages' = Set(),
    open' = Set(),
    backup' = Set(),
    ghost' = { twice: false, lost: false, decisions: Set() },
  }

  action edit(who: str, f: str, seen: Known): bool = {
    val c = clients.get(who)
    val command = {
      id: { who: who, n: c.edits + 1 },
      field: f,
      base: if (BASE_IS_SEEN) seen else view(c, f),
      seen: seen.value,
    }
    all {
      c.edits < EDITS.get(who),
      clients' = clients.set(who, look({ ...c, outbox: c.outbox.append(command), edits: c.edits + 1 })),
      keepServer,
      keepNetwork,
    }
  }

  action editAny(who: str, f: str): bool = {
    nondet seen = clients.get(who).shown.filter(x => x.field == f).oneOf()
    edit(who, f, seen.known)
  }

  action send(who: str): bool = {
    val c = clients.get(who)
    val request = { from: who, epoch: c.epoch, commands: c.outbox }
    all {
      c.outbox.length() > 0,
      requests.contains(request) or requests.filter(q => q.from == who).size() < IN_FLIGHT,
      requests' = requests.union(Set(request)),
      clients' = clients,
      replies' = replies,
      pages' = pages,
      keepServer,
    }
  }

  action receive(q: Request, again: bool, heard: bool): bool = all {
    NUMBER_UNDER_LOCK,
    requests' = if (again) requests else requests.exclude(Set(q)),
    if (EPOCH_CHECK and q.epoch != server.epoch) all {
      server' = server,
      ghost' = ghost,
      replies' = replies,
    } else {
      val done = handle({ server: server, ghost: ghost }, q)
      all {
        server' = done.server,
        ghost' = done.ghost,
        replies' =
          if (heard) replies.filter(x => x.to != q.from).union(Set(answer(done.server, q))) else replies,
      }
    },
    clients' = clients,
    pages' = pages,
    open' = open,
    backup' = backup,
  }

  action takeNumber(q: Request): bool = all {
    not(NUMBER_UNDER_LOCK),
    q.commands.length() == 1,
    not(server.outcomes.exists(o => o.id == q.commands.head().id)),
    not(open.exists(o => o.request.from == q.from)),
    open' = open.union(Set({ request: q, at: server.head + 1 })),
    server' = { ...server, head: server.head + 1 },
    requests' = requests.exclude(Set(q)),
    replies' = replies,
    pages' = pages,
    clients' = clients,
    backup' = backup,
    ghost' = ghost,
  }

  action commitNumber(o: Open): bool = {
    val done = decide({ server: server, ghost: ghost }, o.request.commands.head(), o.at)
    all {
      server' = done.server,
      ghost' = done.ghost,
      replies' = replies.union(Set(answer(done.server, o.request))),
      open' = open.exclude(Set(o)),
      requests' = requests,
      pages' = pages,
      clients' = clients,
      backup' = backup,
    }
  }

  action hear(r: Reply, again: bool): bool = {
    val c = clients.get(r.to)
    all {
      replies' = if (again) replies else replies.exclude(Set(r)),
      clients' = if (r.epoch == c.epoch or not(EPOCH_CHECK)) clients.set(r.to, look(learn(c, r))) else clients,
      requests' = requests,
      pages' = pages,
      keepServer,
    }
  }

  action readFeed(who: str): bool = all {
    clients.get(who).epoch == server.epoch,
    pages' = pages.filter(p => p.to != who).union(Set(pageFor(server, who, clients.get(who)))),
    requests' = requests,
    replies' = replies,
    clients' = clients,
    keepServer,
  }

  action takePage(p: Page, again: bool): bool = {
    val c = clients.get(p.to)
    all {
      pages' = if (again) pages else pages.exclude(Set(p)),
      clients' =
        if ((p.epoch == c.epoch or not(EPOCH_CHECK)) and p.after == c.cursor)
          clients.set(p.to, look(pull(c, p)))
        else clients,
      requests' = requests,
      replies' = replies,
      keepServer,
    }
  }

  action save = all {
    RESTORES > 0,
    backup == Set(),
    backup' = Set(server),
    server' = server,
    open' = open,
    ghost' = ghost,
    clients' = clients,
    keepNetwork,
  }

  action restore = all {
    server.epoch < RESTORES,
    backup != Set(),
    nondet kept = backup.oneOf()
    server' = { ...kept, epoch: server.epoch + 1, floor: kept.head },
    backup' = Set(),
    open' = open,
    ghost' = ghost,
    clients' = clients,
    keepNetwork,
  }

  action reset(who: str): bool = all {
    clients.get(who).epoch != server.epoch,
    clients' = clients.set(who, look(restart(clients.get(who), server))),
    keepServer,
    keepNetwork,
  }

  action receiveAny(who: str, again: bool, heard: bool): bool = all {
    requests.exists(q => q.from == who),
    nondet q = requests.filter(q => q.from == who).oneOf()
    receive(q, again, heard),
  }

  action hearAny(who: str, again: bool): bool = all {
    replies.exists(r => r.to == who),
    nondet r = replies.filter(r => r.to == who).oneOf()
    hear(r, again),
  }

  action takeAnyPage(who: str, again: bool): bool = all {
    pages.exists(p => p.to == who),
    nondet p = pages.filter(p => p.to == who).oneOf()
    takePage(p, again),
  }

  action step = any {
    nondet who = CLIENTS.oneOf()
    nondet f = FIELDS.oneOf()
    nondet again = Set(true, false).oneOf()
    nondet heard = Set(true, false).oneOf()
    any {
      editAny(who, f),
      send(who),
      receiveAny(who, again, heard),
      hearAny(who, again),
      readFeed(who),
      takeAnyPage(who, again),
      reset(who),
    },
    all {
      requests != Set(),
      nondet q = requests.oneOf()
      takeNumber(q),
    },
    all {
      open != Set(),
      nondet o = open.oneOf()
      commitNumber(o),
    },
    save,
    restore,
  }

  val exactlyOnce = not(ghost.twice)
  val noLostUpdate = not(ghost.lost)
  val nothingDropped = CLIENTS.forall(who => {
    val c = clients.get(who)
    1.to(c.edits).forall(n => {
      val id = { who: who, n: n }
      val known = c.decided.filter(d => d.id == id)
      and {
        c.outbox.select(x => x.id == id).length() + known.size() == 1,
        known.forall(d => and {
          ghost.decisions.exists(x => x.id == d.id and x.applied == d.applied),
          not(d.applied) implies not(server.applied.contains(id)),
          (d.applied and d.epoch == server.epoch) implies server.applied.contains(id),
        }),
      }
    })
  })
  val feedComplete = CLIENTS.forall(who => {
    val c = clients.get(who)
    c.epoch == server.epoch implies and {
      c.cursor <= server.head,
      FIELDS.forall(f => and {
        c.shadow.get(f).at <= server.cells.get(f).at,
        server.cells.get(f).at <= c.cursor implies c.shadow.get(f) == server.cells.get(f),
      }),
    }
  })
  val ownWritesStay = CLIENTS.forall(who => {
    val c = clients.get(who)
    FIELDS.forall(f => pendingOn(c, f).length() > 0 or saved(c, f).at >= c.highest.get(f))
  })

  val settled = CLIENTS.forall(who => {
    val c = clients.get(who)
    and {
      c.epoch == server.epoch,
      c.outbox.length() == 0,
      c.written == Set(),
      c.cursor == server.head,
      FIELDS.forall(f => view(c, f) == server.cells.get(f)),
    }
  })

  temporal converges = and {
    CLIENTS.forall(who => and {
      strongFair(send(who), (server, clients, requests, replies, pages, open, backup, ghost)),
      strongFair(receiveAny(who, false, true), (server, clients, requests, replies, pages, open, backup, ghost)),
      strongFair(hearAny(who, false), (server, clients, requests, replies, pages, open, backup, ghost)),
      strongFair(readFeed(who), (server, clients, requests, replies, pages, open, backup, ghost)),
      strongFair(takeAnyPage(who, false), (server, clients, requests, replies, pages, open, backup, ghost)),
      weakFair(reset(who), (server, clients, requests, replies, pages, open, backup, ghost)),
    }),
  }.implies(eventually(always(settled)))

  val conflictKnown = CLIENTS.exists(who => clients.get(who).decided.exists(d => not(d.applied)))
  val repeatedRequest = requests.exists(q => and {
    q.epoch == server.epoch,
    q.commands.select(c => server.outcomes.exists(o => o.id == c.id)).length() > 0,
  })
  val partialPage = pages.exists(p => p.epoch == server.epoch and p.after < p.through and p.through < server.head and p.changes != Set())
  val writeAwaitsFeed = CLIENTS.exists(who => clients.get(who).written != Set())
  val secondEditApplied = CLIENTS.exists(who => clients.get(who).decided.exists(d => d.id.n == 2 and d.applied))
  val staleEditor = CLIENTS.exists(who => clients.get(who).outbox.select(x => x.base.value != server.cells.get(x.field).value).length() > 0)
  val lateRequestAfterRestore = requests.exists(q => q.epoch < server.epoch)
  val editWhileRebuilding = CLIENTS.exists(who => rebuilding(clients.get(who)) and clients.get(who).outbox.length() > 0)
  val finished = settled and server.head > 1
}

module syncTwoEdits {
  import sync(
    EDITS = Map("a" -> 2, "b" -> 1),
    FIELDS = Set("f"),
    RESTORES = 0,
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
  ).*
}

module syncTwoEditsPages {
  import sync(
    EDITS = Map("a" -> 2, "b" -> 1),
    FIELDS = Set("f", "g"),
    RESTORES = 0,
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
  ).*
}

module syncTwoEditsRestore {
  import sync(
    EDITS = Map("a" -> 1, "b" -> 2),
    FIELDS = Set("f"),
    RESTORES = 1,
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
  ).*
}

module syncPages {
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f", "g"),
    RESTORES = 0,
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
  ).*
}

module syncRestore {
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    RESTORES = 1,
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
  ).*
}

module syncConverges {
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    RESTORES = 0,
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
  ).*
}

module syncNoMemory {
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    RESTORES = 0,
    REMEMBER = false,
    BASE_CHECK = true,
    BASE_IS_SEEN = true,
    BASE_IS_ID = true,
    NUMBER_UNDER_LOCK = true,
    PAGE_ENDS_AT_LAST = true,
    KEEP_AFTER_REPLY = true,
    KEEP_UNTIL_DELIVERED = true,
    EPOCH_CHECK = true,
    SECOND_COPY = true,
  ).*
}

module syncNoBaseCheck {
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    RESTORES = 0,
    REMEMBER = true,
    BASE_CHECK = false,
    BASE_IS_SEEN = true,
    BASE_IS_ID = true,
    NUMBER_UNDER_LOCK = true,
    PAGE_ENDS_AT_LAST = true,
    KEEP_AFTER_REPLY = true,
    KEEP_UNTIL_DELIVERED = true,
    EPOCH_CHECK = true,
    SECOND_COPY = true,
  ).*
}

module syncNoMemoryNoBaseCheck {
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    RESTORES = 0,
    REMEMBER = false,
    BASE_CHECK = false,
    BASE_IS_SEEN = true,
    BASE_IS_ID = true,
    NUMBER_UNDER_LOCK = true,
    PAGE_ENDS_AT_LAST = true,
    KEEP_AFTER_REPLY = true,
    KEEP_UNTIL_DELIVERED = true,
    EPOCH_CHECK = true,
    SECOND_COPY = true,
  ).*
}

module syncBaseAtSave {
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    RESTORES = 0,
    REMEMBER = true,
    BASE_CHECK = true,
    BASE_IS_SEEN = false,
    BASE_IS_ID = true,
    NUMBER_UNDER_LOCK = true,
    PAGE_ENDS_AT_LAST = true,
    KEEP_AFTER_REPLY = true,
    KEEP_UNTIL_DELIVERED = true,
    EPOCH_CHECK = true,
    SECOND_COPY = true,
  ).*
}

module syncNumberAsBase {
  import sync(
    EDITS = Map("a" -> 1, "b" -> 2),
    FIELDS = Set("f"),
    RESTORES = 1,
    REMEMBER = true,
    BASE_CHECK = true,
    BASE_IS_SEEN = true,
    BASE_IS_ID = false,
    NUMBER_UNDER_LOCK = true,
    PAGE_ENDS_AT_LAST = true,
    KEEP_AFTER_REPLY = true,
    KEEP_UNTIL_DELIVERED = true,
    EPOCH_CHECK = true,
    SECOND_COPY = true,
  ).*
}

module syncEarlyNumber {
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f", "g"),
    RESTORES = 0,
    REMEMBER = true,
    BASE_CHECK = true,
    BASE_IS_SEEN = true,
    BASE_IS_ID = true,
    NUMBER_UNDER_LOCK = false,
    PAGE_ENDS_AT_LAST = true,
    KEEP_AFTER_REPLY = true,
    KEEP_UNTIL_DELIVERED = true,
    EPOCH_CHECK = true,
    SECOND_COPY = true,
  ).*
}

module syncPageSkips {
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f", "g"),
    RESTORES = 0,
    REMEMBER = true,
    BASE_CHECK = true,
    BASE_IS_SEEN = true,
    BASE_IS_ID = true,
    NUMBER_UNDER_LOCK = true,
    PAGE_ENDS_AT_LAST = false,
    KEEP_AFTER_REPLY = true,
    KEEP_UNTIL_DELIVERED = true,
    EPOCH_CHECK = true,
    SECOND_COPY = true,
  ).*
}

module syncDropOnReply {
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    RESTORES = 0,
    REMEMBER = true,
    BASE_CHECK = true,
    BASE_IS_SEEN = true,
    BASE_IS_ID = true,
    NUMBER_UNDER_LOCK = true,
    PAGE_ENDS_AT_LAST = true,
    KEEP_AFTER_REPLY = false,
    KEEP_UNTIL_DELIVERED = true,
    EPOCH_CHECK = true,
    SECOND_COPY = true,
  ).*
}

module syncDropAtCursor {
  import sync(
    EDITS = Map("a" -> 2, "b" -> 1),
    FIELDS = Set("f", "g"),
    RESTORES = 0,
    REMEMBER = true,
    BASE_CHECK = true,
    BASE_IS_SEEN = true,
    BASE_IS_ID = true,
    NUMBER_UNDER_LOCK = true,
    PAGE_ENDS_AT_LAST = true,
    KEEP_AFTER_REPLY = true,
    KEEP_UNTIL_DELIVERED = false,
    EPOCH_CHECK = true,
    SECOND_COPY = true,
  ).*
}

module syncNoEpoch {
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    RESTORES = 1,
    REMEMBER = true,
    BASE_CHECK = true,
    BASE_IS_SEEN = true,
    BASE_IS_ID = true,
    NUMBER_UNDER_LOCK = true,
    PAGE_ENDS_AT_LAST = true,
    KEEP_AFTER_REPLY = true,
    KEEP_UNTIL_DELIVERED = true,
    EPOCH_CHECK = false,
    SECOND_COPY = true,
  ).*
}

module syncOneCopy {
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    RESTORES = 1,
    REMEMBER = true,
    BASE_CHECK = true,
    BASE_IS_SEEN = true,
    BASE_IS_ID = true,
    NUMBER_UNDER_LOCK = true,
    PAGE_ENDS_AT_LAST = true,
    KEEP_AFTER_REPLY = true,
    KEEP_UNTIL_DELIVERED = true,
    EPOCH_CHECK = true,
    SECOND_COPY = false,
  ).*
}
