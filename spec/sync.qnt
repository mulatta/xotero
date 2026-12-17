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
// - nothingDropped: every edit is in the outbox or put aside, was replaced by an
//   edit of its own text or refused on the device, or its client knows a decision
//   that the server did make. A write reported as refused was not applied, unless
//   the server had forgotten that it was.
// - feedComplete: a copy equals the server for every cell that last changed at
//   or before the cursor, and is never ahead of it.
// - ownWritesStay: the client never shows a value older than a write of its own
//   that it knows was applied, unless a restore or a purge undid that write.
// - standingIsApplied: a command whose version the cell still holds is never
//   answered with a conflict, even after its outcome was forgotten.
// - inOrder: no command is refused only because the server has not decided the
//   command that it builds on.
// - purgeIsFinal: a client that knows of a purge shows no other cell of the
//   record.
//
// Temporal property converges: once edits stop, every outbox empties and every
// copy equals the server. It assumes that each kind of message arrives if it is
// sent again and again. It is checked without a restore.
//
// The base check alone makes exactlyOnce and noLostUpdate true. They are here for
// the modules that drop a rule. RULES holds the design choices and USES what an
// instance lets happen. The Nix check searches every state of the small
// instances with TLC and samples the others, because TLC takes from minutes to
// hours on them. syncEverything turns every use on. Each module after it drops
// a rule and breaks an invariant. equal_test in sync_test.qnt does the same for
// keepEqual, whose counterexample is too deep for TLC.
//
// Not covered: permissions, limits, a command on several cells except a purge,
// more than one record, parents, trash, and files. uploads.qnt covers the
// command that attaches a file.
//
// Update this model, and run checks.<system>.quint, before changing how
// clients send, how the server decides, or how the feed is read.
module rules {
  // Each rule is one sentence of the design. A variant module drops one.
  type Rules = {
    remember: bool,
    standing: bool,
    baseCheck: bool,
    baseIsSeen: bool,
    baseIsId: bool,
    keepEqual: bool,
    wholeDigest: bool,
    tombstone: bool,
    numberUnderLock: bool,
    pageEndsAtLast: bool,
    oneSnapshot: bool,
    pageFits: bool,
    keepAfterReply: bool,
    keepUntilDelivered: bool,
    purgeEndsWrites: bool,
    epochCheck: bool,
    epochIsNew: bool,
    secondCopy: bool,
    replaceOwnBase: bool,
    replaceUnsent: bool,
    fromOldest: bool,
    asideIsOpen: bool,
    asideTakesChain: bool,
    baseIsKnown: bool,
  }
  // What an instance lets happen. Each use multiplies the states.
  type Uses = {
    texts: Set[str],
    records: bool,
    born: bool,
    forget: bool,
    replace: bool,
    parts: bool,
    overtake: bool,
    aside: bool,
    restores: int,
  }

  pure val ALL: Rules = {
    remember: true,
    standing: true,
    baseCheck: true,
    baseIsSeen: true,
    baseIsId: true,
    keepEqual: true,
    wholeDigest: true,
    tombstone: true,
    numberUnderLock: true,
    pageEndsAtLast: true,
    oneSnapshot: true,
    pageFits: true,
    keepAfterReply: true,
    keepUntilDelivered: true,
    purgeEndsWrites: true,
    epochCheck: true,
    epochIsNew: true,
    secondCopy: true,
    replaceOwnBase: true,
    replaceUnsent: true,
    fromOldest: true,
    asideIsOpen: true,
    asideTakesChain: true,
    baseIsKnown: true,
  }
  pure val PLAIN: Uses = {
    texts: Set(""),
    records: false,
    born: false,
    forget: false,
    replace: false,
    parts: false,
    overtake: false,
    aside: false,
    restores: 0,
  }
}

module sync {
  import rules.*

  const EDITS: str -> int
  const FIELDS: Set[str]
  const USES: Uses
  const RULES: Rules

  type Id = { who: str, n: int }
  type Known = { version: Id, text: str, at: int }
  type Seen = { field: str, version: Id }
  type Kind = Write | Create | Purge
  type Command = { id: Id, kind: Kind, field: str, text: str, base: Known, digest: Set[Seen], sent: bool, seen: Set[Seen] }
  type Outcome = { id: Id, field: str, applied: bool, at: int }
  type Server = { epoch: int, head: int, cells: str -> Known, outcomes: Set[Outcome], applied: Set[Id] }
  type Written = { id: Id, field: str, text: str, at: int }
  type Decision = { id: Id, epoch: int, applied: bool }
  type Replaced = { id: Id, shown: bool }
  type Client = {
    epoch: int,
    cursor: int,
    shadow: str -> Known,
    frozen: str -> Known,
    rebuildTo: int,
    outbox: List[Command],
    aside: List[Command],
    written: Set[Written],
    decided: Set[Decision],
    replaced: Set[Replaced],
    refused: Set[Id],
    edits: int,
    shown: Set[{ field: str, known: Known }],
    highest: str -> { id: Id, at: int },
  }
  type Request = { from: str, epoch: int, commands: List[Command] }
  type Reply = { to: str, epoch: int, outcomes: Set[Outcome] }
  type Change = { field: str, known: Known }
  type Page = { to: str, epoch: int, after: int, through: int, changes: Set[Change] }
  type Open = { request: Request, at: int }
  type Ghost = { restores: int, twice: bool, lost: bool, standingRefused: bool, early: bool, equal: Set[Id], forgot: Set[Id], decisions: Set[Decision] }

  pure val CLIENTS: Set[str] = Set("a", "b")
  pure val IN_FLIGHT: int = 2
  pure val LIFE: str = "life"
  pure val NONE: Id = { who: "", n: 0 }
  pure val NOTHING: Known = { version: NONE, text: "", at: 0 }
  pure val BORN: Known = { version: { who: "", n: 1 }, text: "live", at: 0 }

  var server: Server
  var clients: str -> Client
  var requests: Set[Request]
  var replies: Set[Reply]
  var pages: Set[Page]
  var open: Set[Open]
  var backup: Set[Server]
  var ghost: Ghost

  pure def larger(x: int, y: int): int = if (x > y) x else y

  pure val FIRST: str -> Known = FIELDS.mapBy(f => if (f == LIFE and USES.born) BORN else NOTHING)

  pure def purged(cells: str -> Known): bool = if (USES.records) cells.get(LIFE).text == "purged" else false

  pure def live(cells: str -> Known): bool = if (USES.records) cells.get(LIFE).text == "live" else true

  pure def versions(cells: str -> Known): Set[Seen] = FIELDS.map(f => { field: f, version: cells.get(f).version })

  pure def holds(l: List[Command], id: Id): bool = l.select(x => x.id == id).length() > 0

  pure def rebuilding(c: Client): bool = c.cursor < c.rebuildTo

  pure def pendingOn(c: Client, f: str): List[Command] = c.outbox.select(x => x.field == f)

  pure def saved(c: Client, f: str): Known = {
    val copy = if (RULES.secondCopy and rebuilding(c)) { ...c.frozen.get(f), at: -1 } else c.shadow.get(f)
    val best = c.written.filter(w => w.field == f).fold(copy, (best, w) =>
      if (w.at > best.at) { version: w.id, text: w.text, at: w.at } else best
    )
    if (best.at == -1) c.frozen.get(f) else best
  }

  pure def view(c: Client, f: str): Known = {
    val pending = pendingOn(c, f)
    if (pending.length() > 0) {
      val last = pending.nth(pending.length() - 1)
      { version: last.id, text: last.text, at: 0 }
    } else saved(c, f)
  }

  pure def look(c: Client): Client =
    { ...c, shown: c.shown.union(FIELDS.map(f => { field: f, known: view(c, f) })) }

  type Verdict = { applied: bool, writes: bool, at: int }

  pure val REFUSED: Verdict = { applied: false, writes: false, at: 0 }
  pure val WRITES: Verdict = { applied: true, writes: true, at: 0 }

  pure def verdict(s: Server, c: Command): Verdict = {
    val cell = s.cells.get(c.field)
    if (RULES.standing and cell.version == c.id) { applied: true, writes: false, at: cell.at }
    else match c.kind {
      | Create => if (cell.version == NONE) WRITES else REFUSED
      | Purge =>
        val last = FIELDS.filter(f => FIELDS.forall(g => s.cells.get(g).at <= s.cells.get(f).at)).map(f => s.cells.get(f).version)
        val fits = if (RULES.wholeDigest) c.digest == versions(s.cells) else last.contains(c.base.version)
        if (live(s.cells) and fits) WRITES else REFUSED
      | Write =>
        val fits = if (RULES.baseIsId) cell.version == c.base.version else cell.at <= c.base.at
        if (not(live(s.cells))) REFUSED
        else if (fits or not(RULES.baseCheck)) WRITES
        else if (c.text != "" and c.text == cell.text)
          if (RULES.keepEqual) { applied: true, writes: false, at: cell.at } else WRITES
        else REFUSED
    }
  }

  type Work = { server: Server, ghost: Ghost }

  pure def decide(w: Work, c: Command, at: int): Work = {
    val s = w.server
    if (RULES.remember and s.outcomes.exists(o => o.id == c.id)) w
    else {
      val v = verdict(s, c)
      val number = if (v.writes) at else v.at
      val outcome = { id: c.id, field: c.field, applied: v.applied, at: number }
      val known = w.ghost.decisions.map(d => d.id)
      val ghostly = {
        ...w.ghost,
        decisions: w.ghost.decisions.union(Set({ id: c.id, epoch: s.epoch, applied: v.applied })),
        equal: if (v.applied and not(v.writes) and not(s.applied.contains(c.id))) w.ghost.equal.union(Set(c.id)) else w.ghost.equal,
        standingRefused: w.ghost.standingRefused or (not(v.applied) and s.cells.get(c.field).version == c.id),
        early: w.ghost.early or (not(v.applied) and c.base.version.who == c.id.who and not(known.contains(c.base.version))),
      }
      val noted = { ...s, outcomes: s.outcomes.filter(o => o.id != c.id).union(Set(outcome)) }
      if (not(v.writes)) { server: noted, ghost: ghostly }
      else {
        val text = match c.kind { | Create => "live" | Purge => "purged" | Write => c.text }
        val value = { version: c.id, text: text, at: at }
        val touched = if (c.kind == Purge) versions(s.cells) else versions(s.cells).filter(x => x.field == c.field)
        {
          server: {
            ...noted,
            head: larger(s.head, at),
            cells:
              if (c.kind == Purge)
                FIELDS.mapBy(f => if (f != LIFE) NOTHING else if (RULES.tombstone) value else { ...NOTHING, at: at })
              else s.cells.set(c.field, value),
            applied: s.applied.union(Set(c.id)),
          },
          ghost: {
            ...ghostly,
            twice: w.ghost.twice or s.applied.contains(c.id),
            lost: w.ghost.lost or and {
              c.kind != Create,
              not(touched.subseteq(c.seen)),
              c.text == "" or c.text != s.cells.get(c.field).text,
            },
          },
        }
      }
    }
  }

  pure def handle(w: Work, q: Request): Work =
    q.commands.foldl(w, (done, c) => decide(done, c, done.server.head + 1))

  pure def answer(s: Server, q: Request): Reply = {
    to: q.from,
    epoch: s.epoch,
    outcomes: s.outcomes.filter(o => holds(q.commands, o.id)),
  }

  pure def textOf(c: Client, id: Id): str =
    c.outbox.concat(c.aside).select(x => x.id == id).foldl("", (_, x) =>
      match x.kind { | Create => "live" | Purge => "purged" | Write => x.text }
    )

  pure def learn(c: Client, r: Reply): Client = {
    val heard = r.outcomes.filter(o => holds(c.outbox, o.id) or holds(c.aside, o.id))
    val kept = heard.filter(o => o.applied and (o.field == LIFE or not(RULES.purgeEndsWrites and purged(c.shadow))))
    {
      ...c,
      outbox: c.outbox.select(x => not(heard.exists(o => o.id == x.id))),
      aside: c.aside.select(x => not(heard.exists(o => o.id == x.id))),
      written:
        if (RULES.keepAfterReply)
          c.written.union(
            kept.filter(o => rebuilding(c) or o.at > c.shadow.get(o.field).at)
              .map(o => { id: o.id, field: o.field, text: textOf(c, o.id), at: o.at })
          )
        else c.written,
      decided: c.decided.union(heard.map(o => { id: o.id, epoch: r.epoch, applied: o.applied })),
      highest: FIELDS.mapBy(f =>
        kept.filter(o => o.field == f).fold(c.highest.get(f), (best, o) => if (o.at > best.at) { id: o.id, at: o.at } else best)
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
        if (changed.size() > 1 and RULES.pageEndsAtLast) first.fold(0, (_, f) => s.cells.get(f).at)
        else s.head,
      changes: first.map(f => { field: f, known: s.cells.get(f) }),
    }
  }

  pure def pull(c: Client, p: Page): Client = {
    val read = FIELDS.mapBy(f => p.changes.filter(x => x.field == f).fold(c.shadow.get(f), (_, x) => x.known))
    val gone = purged(read)
    val shadow = if (gone) FIELDS.mapBy(f => if (f == LIFE) read.get(f) else NOTHING) else read
    val moved = {
      ...c,
      cursor: p.through,
      shadow: shadow,
      highest: if (gone) FIELDS.mapBy(f => if (f == LIFE) c.highest.get(f) else { id: NONE, at: 0 }) else c.highest,
      written: if (gone and RULES.purgeEndsWrites) c.written.filter(w => w.field == LIFE) else c.written,
    }
    if (rebuilding(moved)) moved
    else {
      ...moved,
      written: moved.written.filter(w =>
        if (RULES.keepUntilDelivered) w.at > moved.shadow.get(w.field).at else w.at > p.through
      ),
    }
  }

  pure def restart(c: Client, s: Server): Client = {
    ...c,
    epoch: s.epoch,
    cursor: 0,
    shadow: FIRST,
    frozen: FIELDS.mapBy(f => saved(c, f)),
    rebuildTo: s.head,
    written: Set(),
    highest: FIELDS.mapBy(f => if (s.applied.contains(c.highest.get(f).id)) c.highest.get(f) else { id: NONE, at: 0 }),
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
    server' = { epoch: 0, head: 0, cells: FIRST, outcomes: Set(), applied: Set() },
    clients' = CLIENTS.mapBy(_ => {
      epoch: 0,
      cursor: 0,
      shadow: FIRST,
      frozen: FIRST,
      rebuildTo: 0,
      outbox: [],
      aside: [],
      written: Set(),
      decided: Set(),
      replaced: Set(),
      refused: Set(),
      edits: 0,
      shown: FIELDS.map(f => { field: f, known: FIRST.get(f) }),
      highest: FIELDS.mapBy(_ => { id: NONE, at: 0 }),
    }),
    requests' = Set(),
    replies' = Set(),
    pages' = Set(),
    open' = Set(),
    backup' = Set(),
    ghost' = { restores: 0, twice: false, lost: false, standingRefused: false, early: false, equal: Set(), forgot: Set(), decisions: Set() },
  }

  pure def add(c: Client, x: Command): Client = {
    val pending = pendingOn(c, x.field)
    val more = { ...c, edits: c.edits + 1 }
    if (RULES.baseIsKnown and (holds(c.aside, x.base.version) or c.replaced.exists(r => r.id == x.base.version))) { ...more, refused: c.refused.union(Set(x.id)) }
    else if (not(USES.replace) or x.kind != Write) { ...more, outbox: c.outbox.append(x) }
    else if (pending.length() == 0) { ...more, outbox: c.outbox.append(x) }
    else {
      val last = pending.nth(pending.length() - 1)
      val own = last.id == x.base.version
      if (not(own) and RULES.replaceOwnBase) { ...more, refused: c.refused.union(Set(x.id)) }
      else if (last.sent and RULES.replaceUnsent) { ...more, outbox: c.outbox.append(x) }
      else {
        ...more,
        outbox: c.outbox.foldl([], (l, y) =>
          l.append(if (y.id == last.id) { ...x, base: last.base, seen: last.seen } else y)
        ),
        replaced: c.replaced.union(Set({ id: last.id, shown: own })),
      }
    }
  }

  action issue(who: str, x: Command): bool = all {
    clients.get(who).edits < EDITS.get(who),
    clients' = clients.set(who, look(add(clients.get(who), x))),
    keepServer,
    keepNetwork,
  }

  action edit(who: str, f: str, seen: Known, text: str): bool = {
    val c = clients.get(who)
    all {
      f != LIFE,
      live(FIELDS.mapBy(g => view(c, g))),
      issue(who, {
        id: { who: who, n: c.edits + 1 },
        kind: Write,
        field: f,
        text: text,
        base: if (RULES.baseIsSeen) seen else view(c, f),
        digest: Set(),
        sent: false,
        seen: Set({ field: f, version: seen.version }),
      }),
    }
  }

  action create(who: str): bool = {
    val c = clients.get(who)
    all {
      USES.records,
      who == "a",
      c.edits == 0,
      not(USES.born),
      issue(who, {
        id: { who: who, n: 1 },
        kind: Create,
        field: LIFE,
        text: "live",
        base: NOTHING,
        digest: Set(),
        sent: false,
        seen: Set(),
      }),
    }
  }

  action purge(who: str): bool = {
    val c = clients.get(who)
    val sight = FIELDS.mapBy(f => view(c, f))
    val mine = c.outbox.select(x => x.field != LIFE)
    val latest =
      if (mine.length() > 0) view(c, mine.nth(mine.length() - 1).field)
      else FIELDS.fold(NOTHING, (best, f) => if (sight.get(f).at >= best.at) sight.get(f) else best)
    all {
      USES.records,
      live(sight),
      issue(who, {
        id: { who: who, n: c.edits + 1 },
        kind: Purge,
        field: LIFE,
        text: "purged",
        base: latest,
        digest: versions(sight),
        sent: false,
        seen: versions(sight),
      }),
    }
  }

  action editAny(who: str, f: str): bool = {
    nondet seen = clients.get(who).shown.filter(x => x.field == f).oneOf()
    nondet text = USES.texts.oneOf()
    edit(who, f, seen.known, text)
  }

  pure def marked(l: List[Command], part: List[Command]): List[Command] =
    l.foldl([], (done, x) => done.append(if (holds(part, x.id) and (USES.replace or USES.aside)) { ...x, sent: true } else x))

  action post(who: str, part: List[Command]): bool = {
    val c = clients.get(who)
    val request = { from: who, epoch: c.epoch, commands: marked(part, part) }
    all {
      part.length() > 0,
      requests.contains(request) or requests.filter(q => q.from == who).size() < IN_FLIGHT,
      requests' = requests.union(Set(request)),
      clients' = clients.set(who, { ...c, outbox: marked(c.outbox, part) }),
      replies' = replies,
      pages' = pages,
      keepServer,
    }
  }

  action send(who: str): bool = post(who, clients.get(who).outbox)

  action sendPart(who: str, n: int): bool = {
    val c = clients.get(who)
    all {
      USES.parts,
      n < c.outbox.length(),
      post(who, if (RULES.fromOldest) c.outbox.slice(0, n) else c.outbox.slice(n, c.outbox.length())),
    }
  }

  action askAside(who: str): bool = all {
    clients.get(who).aside.length() > 0,
    post(who, clients.get(who).aside.slice(0, 1)),
  }

  pure def buildsOn(x: Command, ids: Set[Id]): bool =
    ids.contains(x.base.version) or x.digest.exists(d => ids.contains(d.version))

  action putAside(who: str): bool = {
    val c = clients.get(who)
    all {
      USES.aside,
      c.outbox.length() > 0,
      c.outbox.head().sent,
      val first = Set(c.outbox.head().id)
      val away =
        if (not(RULES.asideTakesChain)) first
        else c.outbox.foldl(first, (ids, x) => if (buildsOn(x, ids)) ids.union(Set(x.id)) else ids)
      val rest = c.outbox.select(x => not(away.contains(x.id)))
      val left = c.outbox.select(x => away.contains(x.id))
      clients' = clients.set(who, look(
        if (RULES.asideIsOpen) { ...c, outbox: rest, aside: c.aside.concat(left) }
        else {
          ...c,
          outbox: rest,
          decided: c.decided.union(away.map(id => { id: id, epoch: c.epoch, applied: false })),
        }
      )),
      keepServer,
      keepNetwork,
    }
  }

  action receive(q: Request, again: bool, heard: bool): bool = all {
    RULES.numberUnderLock,
    requests' = if (again) requests else requests.exclude(Set(q)),
    if (RULES.epochCheck and q.epoch != server.epoch) all {
      server' = server,
      ghost' = ghost,
      replies' = replies,
    } else {
      val done = handle({ server: server, ghost: ghost }, q)
      val mine = replies.filter(x => x.to == q.from)
      val others = replies.exclude(mine)
      all {
        server' = done.server,
        ghost' = done.ghost,
        replies' =
          if (not(heard)) replies
          else if (USES.overtake and mine.size() < IN_FLIGHT) replies.union(Set(answer(done.server, q)))
          else others.union(Set(answer(done.server, q))),
      }
    },
    clients' = clients,
    pages' = pages,
    open' = open,
    backup' = backup,
  }

  action takeNumber(q: Request): bool = all {
    not(RULES.numberUnderLock),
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

  action forget(o: Outcome): bool = all {
    USES.forget,
    server' = { ...server, outcomes: server.outcomes.exclude(Set(o)) },
    ghost' = { ...ghost, forgot: ghost.forgot.union(Set(o.id)) },
    open' = open,
    backup' = backup,
    clients' = clients,
    keepNetwork,
  }

  action hear(r: Reply, again: bool): bool = {
    val c = clients.get(r.to)
    all {
      replies' = if (again) replies else replies.exclude(Set(r)),
      clients' = if (r.epoch == c.epoch or not(RULES.epochCheck)) clients.set(r.to, look(learn(c, r))) else clients,
      requests' = requests,
      pages' = pages,
      keepServer,
    }
  }

  action readFeed(who: str): bool = {
    val mine = pages.filter(p => p.to == who)
    val page = Set(pageFor(server, who, clients.get(who)))
    all {
      clients.get(who).epoch == server.epoch,
      pages' = if (USES.overtake and mine.size() < IN_FLIGHT) pages.union(page) else pages.exclude(mine).union(page),
      requests' = requests,
      replies' = replies,
      clients' = clients,
      keepServer,
    }
  }

  action readHeadLate(p: Page): bool = all {
    not(RULES.oneSnapshot),
    p.epoch == server.epoch,
    pages' = pages.exclude(Set(p)).union(Set({ ...p, through: server.head })),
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
        if ((p.epoch == c.epoch or not(RULES.epochCheck)) and (p.after == c.cursor or not(RULES.pageFits)))
          clients.set(p.to, look(pull(c, p)))
        else clients,
      requests' = requests,
      replies' = replies,
      keepServer,
    }
  }

  action save = all {
    ghost.restores < USES.restores,
    backup == Set(),
    backup' = Set(server),
    server' = server,
    open' = open,
    ghost' = ghost,
    clients' = clients,
    keepNetwork,
  }

  action restore(again: bool): bool = all {
    ghost.restores < USES.restores,
    backup != Set(),
    nondet kept = backup.oneOf()
    server' = { ...kept, epoch: if (RULES.epochIsNew) server.epoch + 1 else kept.epoch + 1 },
    backup' = if (again) backup else Set(),
    open' = open,
    ghost' = { ...ghost, restores: ghost.restores + 1 },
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
      create(who),
      purge(who),
      send(who),
      sendPart(who, 1),
      putAside(who),
      askAside(who),
      receiveAny(who, again, heard),
      hearAny(who, again),
      readFeed(who),
      takeAnyPage(who, again),
      reset(who),
      restore(again),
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
    all {
      server.outcomes != Set(),
      nondet o = server.outcomes.oneOf()
      forget(o),
    },
    all {
      pages != Set(),
      nondet p = pages.oneOf()
      readHeadLate(p),
    },
    save,
  }

  val exactlyOnce = not(ghost.twice)
  val noLostUpdate = not(ghost.lost)
  val nothingDropped = CLIENTS.forall(who => {
    val c = clients.get(who)
    1.to(c.edits).forall(n => {
      val id = { who: who, n: n }
      val known = c.decided.filter(d => d.id == id)
      val gone = c.replaced.filter(r => r.id == id)
      and {
        c.outbox.concat(c.aside).select(x => x.id == id).length() + known.size() + gone.size()
          + (if (c.refused.contains(id)) 1 else 0) == 1,
        gone.forall(r => r.shown and not(server.applied.contains(id))),
        known.forall(d => and {
          ghost.decisions.exists(x => x.id == d.id and x.applied == d.applied),
          not(d.applied) implies (not(server.applied.contains(id)) or ghost.forgot.contains(id)),
          (d.applied and d.epoch == server.epoch) implies (server.applied.contains(id) or ghost.equal.contains(id)),
        }),
      }
    })
  })
  val standingIsApplied = not(ghost.standingRefused)
  val inOrder = not(ghost.early)
  val feedComplete = CLIENTS.forall(who => {
    val c = clients.get(who)
    c.epoch == server.epoch implies and {
      c.cursor <= server.head,
      FIELDS.forall(f => or {
        f != LIFE and purged(server.cells) and c.cursor < server.cells.get(LIFE).at,
        and {
          c.shadow.get(f).at <= server.cells.get(f).at,
          server.cells.get(f).at <= c.cursor implies c.shadow.get(f) == server.cells.get(f),
        },
      }),
    }
  })
  val ownWritesStay = CLIENTS.forall(who => {
    val c = clients.get(who)
    FIELDS.forall(f => pendingOn(c, f).length() > 0 or saved(c, f).at >= c.highest.get(f).at)
  })
  val purgeIsFinal = CLIENTS.forall(who => {
    val c = clients.get(who)
    purged(c.shadow) implies FIELDS.forall(f => f == LIFE or (c.shadow.get(f) == NOTHING and not(c.written.exists(w => w.field == f))))
  })

  val settled = CLIENTS.forall(who => {
    val c = clients.get(who)
    and {
      c.epoch == server.epoch,
      c.outbox.length() == 0,
      c.aside.length() == 0,
      c.written == Set(),
      c.cursor == server.head,
      FIELDS.forall(f => view(c, f) == server.cells.get(f)),
    }
  })

  temporal converges = and {
    CLIENTS.forall(who => and {
      strongFair(send(who), (server, clients, requests, replies, pages, open, backup, ghost)),
      strongFair(askAside(who), (server, clients, requests, replies, pages, open, backup, ghost)),
      strongFair(receiveAny(who, false, true), (server, clients, requests, replies, pages, open, backup, ghost)),
      strongFair(hearAny(who, false), (server, clients, requests, replies, pages, open, backup, ghost)),
      strongFair(readFeed(who), (server, clients, requests, replies, pages, open, backup, ghost)),
      strongFair(takeAnyPage(who, false), (server, clients, requests, replies, pages, open, backup, ghost)),
      weakFair(reset(who), (server, clients, requests, replies, pages, open, backup, ghost)),
    }),
  }.implies(eventually(always(settled)))

  // Witnesses
  val conflictKnown = CLIENTS.exists(who => clients.get(who).decided.exists(d => not(d.applied)))
  val repeatedRequest = requests.exists(q => and {
    q.epoch == server.epoch,
    q.commands.select(c => server.outcomes.exists(o => o.id == c.id)).length() > 0,
  })
  val partialPage = pages.exists(p => p.epoch == server.epoch and p.after < p.through and p.through < server.head and p.changes != Set())
  val writeAwaitsFeed = CLIENTS.exists(who => clients.get(who).written != Set())
  val secondEditApplied = CLIENTS.exists(who => clients.get(who).decided.exists(d => d.id.n == 2 and d.applied))
  val staleEditor = CLIENTS.exists(who => clients.get(who).outbox.select(x => x.base.version != server.cells.get(x.field).version).length() > 0)
  val lateRequestAfterRestore = requests.exists(q => q.epoch < server.epoch)
  val editWhileRebuilding = CLIENTS.exists(who => rebuilding(clients.get(who)) and clients.get(who).outbox.length() > 0)
  val finished = settled and server.head > 1
  val purgeApplied = purged(server.cells)
  val purgeRefused = CLIENTS.exists(who => clients.get(who).decided.exists(d => not(d.applied)) and live(clients.get(who).shadow))
  val equalApplied = server.outcomes.exists(o => o.applied and not(server.applied.contains(o.id)))
  val refusedAfterForgetting = CLIENTS.exists(who => clients.get(who).decided.exists(d => not(d.applied) and server.applied.contains(d.id)))
  val editReplaced = CLIENTS.exists(who => clients.get(who).replaced != Set())
  val refusedOnDevice = CLIENTS.exists(who => clients.get(who).refused != Set())
  val putAsideYetApplied = CLIENTS.exists(who => clients.get(who).aside.select(x => server.applied.contains(x.id)).length() > 0)
  val chainPutAside = CLIENTS.exists(who => clients.get(who).aside.length() > 1)
  val repliesOvertake = CLIENTS.exists(who => replies.filter(r => r.to == who).size() > 1)
  val pagesOvertake = CLIENTS.exists(who => pages.filter(p => p.to == who).size() > 1)
  val secondRestore = ghost.restores > 1 and settled
}

module syncTwoEdits {
  import rules.*
  import sync(
    EDITS = Map("a" -> 2, "b" -> 1),
    FIELDS = Set("f"),
    USES = PLAIN,
    RULES = ALL,
  ).*
}

module syncTwoEditsPages {
  import rules.*
  import sync(
    EDITS = Map("a" -> 2, "b" -> 1),
    FIELDS = Set("f", "g"),
    USES = PLAIN,
    RULES = ALL,
  ).*
}

module syncTwoEditsRestore {
  import rules.*
  import sync(
    EDITS = Map("a" -> 1, "b" -> 2),
    FIELDS = Set("f"),
    USES = { ...PLAIN, restores: 1 },
    RULES = ALL,
  ).*
}

module syncPages {
  import rules.*
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f", "g"),
    USES = PLAIN,
    RULES = ALL,
  ).*
}

module syncRestore {
  import rules.*
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, restores: 1 },
    RULES = ALL,
  ).*
}

module syncConverges {
  import rules.*
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = PLAIN,
    RULES = ALL,
  ).*
}

module syncRecords {
  import rules.*
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("life", "f"),
    USES = { ...PLAIN, records: true, born: true },
    RULES = ALL,
  ).*
}

module syncRecordsTwoFields {
  import rules.*
  import sync(
    EDITS = Map("a" -> 2, "b" -> 1),
    FIELDS = Set("life", "f", "g"),
    USES = { ...PLAIN, records: true, born: true, parts: true },
    RULES = ALL,
  ).*
}

module syncCreation {
  import rules.*
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("life", "f"),
    USES = { ...PLAIN, records: true, forget: true },
    RULES = ALL,
  ).*
}

module syncCreationTwo {
  import rules.*
  import sync(
    EDITS = Map("a" -> 2, "b" -> 1),
    FIELDS = Set("life", "f"),
    USES = { ...PLAIN, records: true },
    RULES = ALL,
  ).*
}

module syncEqual {
  import rules.*
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, texts: Set("x"), forget: true },
    RULES = ALL,
  ).*
}

module syncEqualTexts {
  import rules.*
  import sync(
    EDITS = Map("a" -> 2, "b" -> 2),
    FIELDS = Set("f"),
    USES = { ...PLAIN, texts: Set("x", "y"), forget: true },
    RULES = ALL,
  ).*
}

module syncForget {
  import rules.*
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, forget: true },
    RULES = ALL,
  ).*
}

module syncReplace {
  import rules.*
  import sync(
    EDITS = Map("a" -> 2, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, replace: true },
    RULES = ALL,
  ).*
}

module syncParts {
  import rules.*
  import sync(
    EDITS = Map("a" -> 2, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, parts: true },
    RULES = ALL,
  ).*
}

module syncAsideConverges {
  import rules.*
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, aside: true },
    RULES = ALL,
  ).*
}

module syncAside {
  import rules.*
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, aside: true },
    RULES = ALL,
  ).*
}

module syncAsideTwo {
  import rules.*
  import sync(
    EDITS = Map("a" -> 2, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, aside: true, replace: true },
    RULES = ALL,
  ).*
}

module syncOvertake {
  import rules.*
  import sync(
    EDITS = Map("a" -> 2, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, overtake: true },
    RULES = ALL,
  ).*
}

module syncTwoRestores {
  import rules.*
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, restores: 2 },
    RULES = ALL,
  ).*
}

module syncEverything {
  import rules.*
  import sync(
    EDITS = Map("a" -> 3, "b" -> 2),
    FIELDS = Set("life", "f"),
    USES = { ...PLAIN, texts: Set("x", "y"), records: true, born: true, forget: true, replace: true, parts: true, overtake: true, aside: true, restores: 2 },
    RULES = ALL,
  ).*
}

module syncNoMemory {
  import rules.*
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = PLAIN,
    RULES = { ...ALL, remember: false, standing: false },
  ).*
}

module syncNoBaseCheck {
  import rules.*
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = PLAIN,
    RULES = { ...ALL, baseCheck: false },
  ).*
}

module syncNoMemoryNoBaseCheck {
  import rules.*
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = PLAIN,
    RULES = { ...ALL, remember: false, standing: false, baseCheck: false },
  ).*
}

module syncBaseAtSave {
  import rules.*
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = PLAIN,
    RULES = { ...ALL, baseIsSeen: false },
  ).*
}

module syncNumberAsBase {
  import rules.*
  import sync(
    EDITS = Map("a" -> 1, "b" -> 2),
    FIELDS = Set("f"),
    USES = { ...PLAIN, restores: 1 },
    RULES = { ...ALL, baseIsId: false },
  ).*
}

module syncEarlyNumber {
  import rules.*
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f", "g"),
    USES = PLAIN,
    RULES = { ...ALL, numberUnderLock: false },
  ).*
}

module syncPageSkips {
  import rules.*
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f", "g"),
    USES = PLAIN,
    RULES = { ...ALL, pageEndsAtLast: false },
  ).*
}

module syncDropOnReply {
  import rules.*
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = PLAIN,
    RULES = { ...ALL, keepAfterReply: false },
  ).*
}

module syncDropAtCursor {
  import rules.*
  import sync(
    EDITS = Map("a" -> 2, "b" -> 1),
    FIELDS = Set("f", "g"),
    USES = PLAIN,
    RULES = { ...ALL, keepUntilDelivered: false },
  ).*
}

module syncNoEpoch {
  import rules.*
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, restores: 1 },
    RULES = { ...ALL, epochCheck: false },
  ).*
}

module syncOneCopy {
  import rules.*
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, restores: 1 },
    RULES = { ...ALL, secondCopy: false },
  ).*
}

module syncNoStanding {
  import rules.*
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, forget: true },
    RULES = { ...ALL, standing: false },
  ).*
}

module syncLastVersion {
  import rules.*
  import sync(
    EDITS = Map("a" -> 2, "b" -> 1),
    FIELDS = Set("life", "f", "g"),
    USES = { ...PLAIN, records: true, born: true },
    RULES = { ...ALL, wholeDigest: false },
  ).*
}

module syncNoTombstone {
  import rules.*
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("life"),
    USES = { ...PLAIN, records: true, forget: true },
    RULES = { ...ALL, tombstone: false },
  ).*
}

module syncWritesOutlivePurge {
  import rules.*
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("life", "f"),
    USES = { ...PLAIN, records: true, born: true },
    RULES = { ...ALL, purgeEndsWrites: false },
  ).*
}

module syncReplaceOther {
  import rules.*
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, replace: true },
    RULES = { ...ALL, replaceOwnBase: false },
  ).*
}

module syncReplaceSent {
  import rules.*
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, replace: true },
    RULES = { ...ALL, replaceUnsent: false },
  ).*
}

module syncAnyPart {
  import rules.*
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, parts: true },
    RULES = { ...ALL, fromOldest: false },
  ).*
}

module syncAsideIsRefused {
  import rules.*
  import sync(
    EDITS = Map("a" -> 1, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, aside: true },
    RULES = { ...ALL, asideIsOpen: false },
  ).*
}

module syncAsideAlone {
  import rules.*
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, aside: true },
    RULES = { ...ALL, asideTakesChain: false },
  ).*
}

module syncUnknownBase {
  import rules.*
  import sync(
    EDITS = Map("a" -> 2, "b" -> 0),
    FIELDS = Set("f"),
    USES = { ...PLAIN, aside: true },
    RULES = { ...ALL, baseIsKnown: false },
  ).*
}

module syncTwoSnapshots {
  import rules.*
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = PLAIN,
    RULES = { ...ALL, oneSnapshot: false },
  ).*
}

module syncAnyPage {
  import rules.*
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f", "g"),
    USES = { ...PLAIN, overtake: true },
    RULES = { ...ALL, pageFits: false },
  ).*
}

module syncSameEpoch {
  import rules.*
  import sync(
    EDITS = Map("a" -> 1, "b" -> 1),
    FIELDS = Set("f"),
    USES = { ...PLAIN, restores: 2 },
    RULES = { ...ALL, epochIsNew: false },
  ).*
}
