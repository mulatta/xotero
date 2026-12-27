// -*- mode: Bluespec; -*-
// Offline clients that send commands and pull a change feed.
//
// Covers docs/adr/1002-commands-and-change-feed.md and docs/API.md
// "Commands", "Changes" and "A new epoch". A client keeps a copy of a library
// and a log of the commands that it made. The network can lose, repeat and
// reorder messages.
//
// A command has an id of its own and names its base: the id of the command that
// wrote the value the user was looking at. An editor may have been open for any
// time, so the model lets a user edit from every value the client ever showed.
// The server applies a command only if the cell still holds its base. A command
// that sets the value that the cell has is applied and writes nothing, and its
// outcome names the version of the cell. The server remembers each outcome by the
// id of the command, so a repeated command gets the first answer.
//
// A command is a ticket with a date. Its id carries a time. The server decides a
// command that is younger than W and at most S ahead, on a time that it stores and
// that never goes back, whatever its clock does. It keeps the outcome for W + S
// after the decision, so a command whose outcome it has forgotten is expired. A
// command that is further ahead is early, and so is every command of its request
// that builds on it. Nothing is stored for either answer. A command builds on
// another when it names it as its base or in its digest, or when the other one
// creates its record or the parent that it names. spec/tickets.qnt has the rule
// of the ticket alone, over a longer time.
//
// An applied command takes the next number of the library. The feed returns the
// latest state of each changed cell in the order of these numbers, and a
// truncated page ends at the last number it contains. A saved write stays
// visible until the feed has delivered its cell. The feed leaves out the text of
// a large note. The client asks for it and stores it only under the version that
// its copy holds.
//
// The log of a client holds every command with its text and a state. A command
// waits as new or sent, or as aside or held once the client has put it aside,
// alone or behind the one that it builds on. It is sent again once no command that
// it builds on waits, aside or in the outbox. It ends as applied, refused,
// expired, replaced by a later edit, or local when the device itself refused it.
// An expired command becomes applied when the feed delivers its id as the version
// of a cell that it writes, when a later command that names it as its base has
// written on that base, or when the answer comes after all. An applied rename shows
// nothing about its bases, because it writes a cell that holds its value under any
// version.
//
// A client shows its copy with its waiting edits over it. An answer that names a
// number is a page of one entry for the cells of the command, and its values stay
// until the copy holds each cell with that number or a higher one. A page or a
// later command names no number for the other cells of a command, and leaves them
// to the copy. So a client can show a cell older than a rename of its own that was
// applied: the other cell of a rename that a page or a later command proved, and
// both cells of a rename that expired. An edit on such a value names an older
// version, and the server refuses it or finds the value there already.
//
// FIELDS are the cells of one record. With USES.records the cell "life" says
// whether the record is live or purged. With USES.kid there is a second record,
// a child, with the cells "kid" and "place". It can be at the top level or in the
// first record.
//
// A purge deletes the first record and the child that is in it, as one command
// with one number. Its digest names the cells of both. The server deletes both or
// neither.
//
// With USES.renames the two FIELDS are two names of a tag on one item, each "on" or
// "off". The name "ice" starts with USES.start and the other one is not there. A
// rename is one command that takes one name off and puts the other one on. It names
// the version that its user saw of each cell. The server judges each cell as it
// judges a set: the cell holds that version, or it holds the value of the command
// already. If one cell fits neither, the server writes nothing. If both fit, it
// writes both under the id of the command and one number, also a cell that held the
// value already.
//
// A restore takes the server back in time and starts a new epoch. A client that
// meets it keeps its log unchanged, reads the feed from the start into a second
// copy, and shows the first copy until a page of the second ends at the head that
// the page names. The side that receives a request, a page or an answer of another
// epoch ignores it.
//
// Invariants:
// - exactlyOnce: no command is decided twice in one history of the server.
// - finalAnswers: a command whose outcome the server holds is never called
//   expired.
// - validIsDecided: a command that is younger than W, at most S ahead and builds
//   on no early command is decided when it arrives. A server that refuses
//   everything fails this one.
// - noLostUpdate: an applied write with a base replaces exactly the value that
//   its user was looking at.
// - nothingDropped: every edit is in the log with its text. One that the client
//   holds as applied or refused was decided so by the server, and one that was
//   replaced was never applied.
// - inOrder: the server decides no command while a command that it builds on
//   still waits at its client and can still be decided.
// - knowsApplied: a client does not hold a command as waiting or expired when
//   its own copy, a later command of its own or an answer that it received shows
//   that the command was applied.
// - appliedNamesVersion: the value that a client shows for an applied command of
//   its own carries the version that the server holds at that number.
// - feedComplete: a copy equals the server for every cell that last changed at
//   or before the cursor, and is never ahead of it.
// - ownWritesStay: the client never shows a value older than a write of its own
//   whose answer named its number, unless a restore or a purge undid that write.
//   Where it shows a cell older than a rename that was applied, as above,
//   noLostUpdate, nameStays and nothingDropped hold instead: an edit on that value
//   is refused or finds the value there, and neither loses a name or a text.
// - ownTextStays: a copy holds the text of a large note whose version is a
//   command of its own client.
// - purgeIsFinal: a client that knows of a purge shows no other cell of the
//   record, and no waiting edit of one.
// - noOrphan: no live child is in a record that is not live.
// - wholeFamily: the child is purged only with the record that it was in. No
//   command of the model purges the child alone, so a purged child beside a live
//   first record is a deletion of which one half was refused.
// - nameStays: no decision leaves an item that had one of the two names without
//   both, unless it sets one cell and names the version that the cell has, and
//   that version is the one of the last rename or a later one.
// - renameStamps: a rename that is applied leaves both cells with its id, its
//   values and one number. The decision is judged, so a later command that writes
//   over one of the cells hides nothing.
//
// Temporal property converges: once edits stop, every command has an end and
// every copy equals the server. It assumes that a request which is sent again and
// again is received and answered at some time, and that a client does not put
// off for ever a step that stays possible.
//
// The base check alone makes exactlyOnce and noLostUpdate true without time.
// They are here for the modules that drop a rule. RULES holds the design choices
// and USES what an instance lets happen. spec/sync_instances.qnt has the
// instances with every rule, and spec/sync_variants.qnt has one module for each
// rule that it drops, which breaks an invariant. equal_test, rebuild_test and
// rename_half_test in spec/sync_test.qnt do the same for keepEqual, goalMoves and
// renameWritesEqual.
//
// TLC needs the model as one module, and Apalache, which translates it,
// refuses more than 20 MB. A module is the model with one instance, so the
// number of instances does not count, and a part of the model in a file of its
// own would still need all of the rest. The size comes from the types: every
// expression is stored with its type written out. So the state of a client is
// three small variables and not one record, and an id is a number. The check
// takes one instance at a time, without the witnesses.
//
// Not covered: permissions, limits, a command on several cells except a
// creation, a purge and a rename, a rename beside a purge or a restore, the colour
// of a tag, more than two records, a purge of the child alone, a
// family that does not fit one request, the trash,
// an id that is used for two commands, files, a client that drops the text of an
// applied command, and time together with the convergence. uploads.qnt covers the
// command that attaches a file.
//
// Update this model, and run the checks quint-sync-*, before changing how
// clients send, how the server decides, or how the feed is read.
module rules {
  // Each rule is one sentence of the design. A variant module drops one.
  type Rules = {
    remember: bool,
    baseCheck: bool,
    baseIsSeen: bool,
    baseIsId: bool,
    keepEqual: bool,
    outcomeVersion: bool,
    renameIsWhole: bool,
    renameWritesEqual: bool,
    wholeDigest: bool,
    tombstone: bool,
    purgeTakesFamily: bool,
    digestNamesFamily: bool,
    familyOneFate: bool,
    parentMustLive: bool,
    numberUnderLock: bool,
    expires: bool,
    keepsLonger: bool,
    early: bool,
    fullWindow: bool,
    memoryFirst: bool,
    floor: bool,
    earlyTakesChain: bool,
    pageEndsAtLast: bool,
    oneSnapshot: bool,
    pageFits: bool,
    keepAfterReply: bool,
    keepUntilDelivered: bool,
    purgeEndsWrites: bool,
    purgeHidesWaiting: bool,
    epochCheck: bool,
    pageEpoch: bool,
    answerEpoch: bool,
    epochIsNew: bool,
    secondCopy: bool,
    goalMoves: bool,
    replaceOwnBase: bool,
    replaceUnsent: bool,
    replaceOwnNeeds: bool,
    fromOldest: bool,
    asideIsOpen: bool,
    asideTakesChain: bool,
    asideWholeChain: bool,
    asideInOrder: bool,
    asideAfterOutbox: bool,
    recordChain: bool,
    baseIsKnown: bool,
    keepsRefused: bool,
    earlyStays: bool,
    feedProves: bool,
    baseProves: bool,
    equalProvesNothing: bool,
    lateAnswerCounts: bool,
    textFitsVersion: bool,
    textFitsEpoch: bool,
    editNeedsText: bool,
    keepsOwnText: bool,
  }
  // What an instance lets happen. Each use multiplies the states.
  type Uses = {
    texts: Set[str],
    start: str,
    records: bool,
    born: bool,
    kid: str,
    large: Set[str],
    renames: bool,
    replace: bool,
    parts: bool,
    overtake: bool,
    repeat: bool,
    alone: bool,
    aside: bool,
    restores: int,
    ticks: int,
    backs: int,
    skew: Set[int],
  }

  pure val ALL: Rules = {
    remember: true,
    baseCheck: true,
    baseIsSeen: true,
    baseIsId: true,
    keepEqual: true,
    outcomeVersion: true,
    renameIsWhole: true,
    renameWritesEqual: true,
    wholeDigest: true,
    tombstone: true,
    purgeTakesFamily: true,
    digestNamesFamily: true,
    familyOneFate: true,
    parentMustLive: true,
    numberUnderLock: true,
    expires: true,
    keepsLonger: true,
    early: true,
    fullWindow: true,
    memoryFirst: true,
    floor: true,
    earlyTakesChain: true,
    pageEndsAtLast: true,
    oneSnapshot: true,
    pageFits: true,
    keepAfterReply: true,
    keepUntilDelivered: true,
    purgeEndsWrites: true,
    purgeHidesWaiting: true,
    epochCheck: true,
    pageEpoch: true,
    answerEpoch: true,
    epochIsNew: true,
    secondCopy: true,
    goalMoves: true,
    replaceOwnBase: true,
    replaceUnsent: true,
    replaceOwnNeeds: true,
    fromOldest: true,
    asideIsOpen: true,
    asideTakesChain: true,
    asideWholeChain: true,
    asideInOrder: true,
    asideAfterOutbox: true,
    recordChain: true,
    baseIsKnown: true,
    keepsRefused: true,
    earlyStays: true,
    feedProves: true,
    baseProves: true,
    equalProvesNothing: true,
    lateAnswerCounts: true,
    textFitsVersion: true,
    textFitsEpoch: true,
    editNeedsText: true,
    keepsOwnText: true,
  }
  pure val PLAIN: Uses = {
    texts: Set(""),
    start: "",
    records: false,
    born: false,
    kid: "",
    large: Set(),
    renames: false,
    replace: false,
    parts: false,
    overtake: false,
    repeat: true,
    alone: false,
    aside: false,
    restores: 0,
    ticks: 0,
    backs: 0,
    skew: Set(0),
  }
}

module sync {
  import rules.*

  const EDITS: str -> int
  const FIELDS: Set[str]
  const USES: Uses
  const RULES: Rules

  type Known = { version: int, text: str, at: int }
  type Seen = { cell: str, version: int }
  type Mark = { id: int, at: int }
  type Shown = { cell: str, known: Known }
  type Command = {
    id: int,
    stamp: int,
    kind: str,
    cell: str,
    text: str,
    base: int,
    toBase: int,
    baseAt: int,
    saw: Set[Seen],
    sawText: str,
    after: Set[int],
    state: str,
    epoch: int,
    version: int,
  }
  type Outcome = { id: int, cell: str, result: str, at: int, version: int, time: int }
  type Server = { epoch: int, head: int, time: int, cells: str -> Known, outcomes: Set[Outcome], decided: Set[int], applied: Set[int] }
  type Written = { id: int, cell: str, text: str, at: int, version: int }
  type Copy = {
    epoch: int,
    cursor: int,
    shadow: str -> Known,
    frozen: str -> Known,
    rebuildTo: int,
    written: Set[Written],
    highest: str -> Mark,
  }
  type Request = { from: str, epoch: int, commands: List[Command], number: int }
  type Reply = { to: str, epoch: int, outcomes: Set[Outcome], old: bool }
  type Page = { to: str, epoch: int, after: int, through: int, head: int, changes: Set[Shown], old: bool }
  type Text = { to: str, epoch: int, cell: str, version: int, text: str }
  type Decision = { id: int, epoch: int, applied: bool }
  type Ghost = {
    restores: int,
    backs: int,
    twice: bool,
    lied: bool,
    shut: bool,
    lost: bool,
    order: bool,
    deaf: bool,
    nameless: bool,
    unstamped: bool,
    rewrote: bool,
    renamedAt: int,
    decisions: Set[Decision],
  }

  pure val CLIENTS: Set[str] = Set("a", "b")
  pure val IN_FLIGHT: int = 2
  pure val W: int = 3
  pure val S: int = 1
  pure val KEEP: int = if (RULES.keepsLonger) W + S else W
  pure val LIFE: str = "life"
  pure val KID: str = "kid"
  pure val PLACE: str = "place"
  pure val ICE: str = "ice"
  pure val MISSING: str = "..."
  pure val NOTHING: Known = { version: 0, text: "", at: 0 }
  pure val UNMARKED: Mark = { id: 0, at: 0 }
  pure val CELLS: Set[str] = if (USES.kid == "") FIELDS else FIELDS.union(Set(KID, PLACE))

  var server: Server
  var clock: int
  var copies: str -> Copy
  var logs: str -> List[Command]
  var screens: str -> Set[Shown]
  var requests: Set[Request]
  var replies: Set[Reply]
  var pages: Set[Page]
  var texts: Set[Text]
  var backup: Set[Server]
  var ghost: Ghost

  pure def larger(x: int, y: int): int = if (x > y) x else y

  pure def idOf(who: str, n: int): int = (if (who == "a") 10 else 20) + n

  pure def owner(id: int): str = if (id >= 20) "b" else if (id >= 10) "a" else ""

  pure def home(f: str): str = if (f == KID or f == PLACE) KID else LIFE

  pure def tracked(r: str): bool = if (r == KID) true else USES.records

  pure val FIRST: str -> Known = CELLS.mapBy(f =>
    if (f == LIFE) (if (USES.born) { version: 1, text: "live", at: 0 } else NOTHING)
    else if (f == KID) (if (USES.kid == "born" or USES.kid == "inside") { version: 1, text: "live", at: 0 } else NOTHING)
    else if (f == PLACE) (
      if (USES.kid == "born") { version: 1, text: "top", at: 0 }
      else if (USES.kid == "inside") { version: 1, text: "in", at: 0 }
      else NOTHING
    )
    else if (USES.start != "" and (f == ICE or not(USES.renames))) { version: 1, text: USES.start, at: 0 }
    else NOTHING
  )

  pure def other(f: str): str = FIELDS.fold(f, (found, g) => if (g != f) g else found)

  pure def names(x: Command): Set[int] =
    if (x.kind == "rename") Set(x.base, x.toBase)
    else if (x.kind == "purge") Set(x.base).union(x.saw.map(d => d.version))
    else Set(x.base)

  // The versions that a command names for the cells that it sets: one, or two for a rename.
  pure def bases(x: Command): Set[Seen] =
    if (x.kind == "rename") Set({ cell: x.cell, version: x.base }, { cell: other(x.cell), version: x.toBase })
    else Set({ cell: x.cell, version: x.base })

  pure def purged(cells: str -> Known, r: str): bool = if (tracked(r)) cells.get(r).text == "purged" else false

  pure def live(cells: str -> Known, r: str): bool = if (tracked(r)) cells.get(r).text == "live" else true

  pure def inside(cells: str -> Known): bool =
    if (USES.kid == "") false else cells.get(KID).text == "live" and cells.get(PLACE).text == "in"

  pure def versions(cells: str -> Known, r: str): Set[Seen] =
    CELLS.filter(f => home(f) == r).map(f => { cell: f, version: cells.get(f).version })

  pure def named(cells: str -> Known): Set[Seen] =
    if (RULES.digestNamesFamily and inside(cells)) versions(cells, LIFE).union(versions(cells, KID))
    else versions(cells, LIFE)

  pure def open(x: Command): bool = x.state == "new" or x.state == "sent" or x.state == "aside" or x.state == "held"

  pure def outbox(log: List[Command]): List[Command] = log.select(x => x.state == "new" or x.state == "sent")

  pure def asides(log: List[Command]): List[Command] = log.select(x => x.state == "aside" or x.state == "held")

  pure def ids(l: List[Command]): Set[int] = l.foldl(Set(), (s, x) => s.union(Set(x.id)))

  pure def needs(log: List[Command], x: Command): List[Command] = log.select(y => and {
    open(y),
    y.id != x.id,
    or {
      names(x).contains(y.id),
      y.kind == "create" and y.cell == home(x.cell),
      y.kind == "create" and y.cell == LIFE and (x.cell == PLACE or x.cell == KID) and x.text == "in",
    },
  })

  pure def writes(x: Command, f: str): bool = or {
    x.cell == f,
    x.kind == "create" and x.cell == KID and f == PLACE,
    x.kind == "rename" and f == other(x.cell),
  }

  pure def shows(x: Command, f: str): str =
    if (x.kind == "create") (if (f == PLACE) x.text else "live")
    else if (x.kind == "purge") "purged"
    else if (x.kind == "rename") (if (f == x.cell) "off" else "on")
    else x.text

  pure def rebuilding(c: Copy): bool = c.cursor < c.rebuildTo

  pure def pendingOn(log: List[Command], f: str): List[Command] = outbox(log).select(x => writes(x, f))

  pure def saved(c: Copy, f: str): Known = {
    val copy = if (RULES.secondCopy and rebuilding(c)) { ...c.frozen.get(f), at: -1 } else c.shadow.get(f)
    val best = c.written.filter(w => w.cell == f).fold(copy, (best, w) =>
      if (w.at > best.at) { version: w.version, text: w.text, at: w.at } else best
    )
    if (best.at == -1) c.frozen.get(f) else best
  }

  pure def view(c: Copy, log: List[Command], f: str): Known = {
    val pending = pendingOn(log, f)
    val copy = if (RULES.secondCopy and rebuilding(c)) c.frozen else c.shadow
    if (RULES.purgeHidesWaiting and f != home(f) and purged(copy, home(f))) NOTHING
    else if (pending.length() > 0) {
      val last = pending.nth(pending.length() - 1)
      { version: last.id, text: shows(last, f), at: 0 }
    } else saved(c, f)
  }

  pure def sight(c: Copy, log: List[Command]): str -> Known = CELLS.mapBy(f => view(c, log, f))

  type Verdict = { applied: bool, writes: bool, at: int, version: int }

  pure val REFUSED: Verdict = { applied: false, writes: false, at: 0, version: 0 }
  pure val WRITES: Verdict = { applied: true, writes: true, at: 0, version: 0 }

  // The records that a purge deletes: all that it names, or none.
  pure def taken(s: Server, c: Command): Set[str] = {
    val last = FIELDS.filter(f => FIELDS.forall(g => s.cells.get(g).at <= s.cells.get(f).at)).map(f => s.cells.get(f).version)
    val fits = if (RULES.wholeDigest) c.saw == named(s.cells) else last.contains(c.base)
    val below = if (RULES.purgeTakesFamily and inside(s.cells)) Set(KID) else Set()
    if (c.kind != "purge" or not(live(s.cells, LIFE))) Set()
    else if (fits) below.union(Set(LIFE))
    else if (RULES.familyOneFate) Set()
    else below.filter(r => versions(s.cells, r).subseteq(c.saw))
  }

  // The cells of a rename that hold the version that it names, or its value.
  pure def fitting(s: Server, c: Command): Set[str] = FIELDS.filter(f => or {
    bases(c).contains({ cell: f, version: s.cells.get(f).version }),
    s.cells.get(f).text == shows(c, f),
  })

  // The cells that a rename writes: both, or none.
  pure def rewritten(s: Server, c: Command): Set[str] = {
    val fit = fitting(s, c)
    val whole = if (fit == FIELDS or not(RULES.renameIsWhole)) fit else Set()
    if (c.kind != "rename") Set()
    else if (RULES.renameWritesEqual) whole
    else whole.filter(f => bases(c).contains({ cell: f, version: s.cells.get(f).version }))
  }

  pure def verdict(s: Server, c: Command): Verdict = {
    val cell = s.cells.get(c.cell)
    val orphan = (c.cell == PLACE or c.cell == KID) and c.text == "in" and RULES.parentMustLive and not(live(s.cells, LIFE))
    if (c.kind == "create")
      if (cell.version == 0 and not(orphan)) WRITES else REFUSED
    else if (c.kind == "purge")
      if (taken(s, c).contains(LIFE)) WRITES else REFUSED
    else if (c.kind == "rename")
      if (rewritten(s, c) != Set()) WRITES
      else if (fitting(s, c) == FIELDS) { applied: true, writes: false, at: cell.at, version: cell.version }
      else REFUSED
    else {
      val fits = if (RULES.baseIsId) cell.version == c.base else cell.at <= c.baseAt
      if (not(live(s.cells, home(c.cell))) or orphan) REFUSED
      else if (fits or not(RULES.baseCheck)) WRITES
      else if (c.text != "" and c.text == cell.text)
        if (RULES.keepEqual) { applied: true, writes: false, at: cell.at, version: cell.version } else WRITES
      else REFUSED
    }
  }

  type Work = { server: Server, ghost: Ghost, results: Set[Outcome], early: Set[int], unborn: Set[str] }

  pure def said(c: Command, result: str): Outcome = { id: c.id, cell: c.cell, result: result, at: 0, version: 0, time: 0 }

  pure def leans(c: Command, w: Work): bool = or {
    names(c).exists(v => w.early.contains(v)),
    w.unborn.contains(home(c.cell)),
    (c.cell == PLACE or c.cell == KID) and c.text == "in" and w.unborn.contains(LIFE),
  }

  pure def decideNow(w: Work, c: Command, at: int, now: int, log: List[Command]): Work = {
    val s = w.server
    val cell = s.cells.get(c.cell)
    val v = verdict(s, c)
    val gone = taken(s, c)
    val both = rewritten(s, c)
    val outcome = {
      id: c.id,
      cell: c.cell,
      result: if (v.applied) "applied" else "refused",
      at: if (v.writes) at else v.at,
      version: if (v.writes) c.id else v.version,
      time: now,
    }
    val cells =
      if (c.kind == "purge")
        CELLS.mapBy(f =>
          if (not(gone.contains(home(f)))) s.cells.get(f)
          else if (f != home(f)) NOTHING
          else if (RULES.tombstone) { version: c.id, text: "purged", at: at }
          else { ...NOTHING, at: at }
        )
      else if (c.kind == "create" and c.cell == KID)
        s.cells.set(KID, { version: c.id, text: "live", at: at }).set(PLACE, { version: c.id, text: c.text, at: at })
      else if (c.kind == "rename")
        CELLS.mapBy(f => if (both.contains(f)) { version: c.id, text: shows(c, f), at: at } else s.cells.get(f))
      else s.cells.set(c.cell, { version: c.id, text: if (c.kind == "create") "live" else c.text, at: at })
    val ghostly = {
      ...w.ghost,
      twice: w.ghost.twice or s.decided.contains(c.id),
      decisions: w.ghost.decisions.union(Set({ id: c.id, epoch: s.epoch, applied: v.applied })),
      order: w.ghost.order or needs(log, c).select(y => and {
        not(s.decided.contains(y.id)),
        y.stamp + W > now or not(RULES.expires),
      }).length() > 0,
      unstamped: w.ghost.unstamped or and {
        c.kind == "rename",
        v.applied,
        FIELDS.exists(f => cells.get(f) != { version: c.id, text: shows(c, f), at: at }),
      },
      rewrote: w.ghost.rewrote or and {
        c.kind == "rename",
        both.exists(f => and {
          s.cells.get(f).text == shows(c, f),
          not(bases(c).contains({ cell: f, version: s.cells.get(f).version })),
        }),
      },
    }
    val noted = {
      ...s,
      outcomes: s.outcomes.filter(o => o.id != c.id).union(Set(outcome)),
      decided: s.decided.union(Set(c.id)),
      applied: if (v.applied) s.applied.union(Set(c.id)) else s.applied,
    }
    val bared = and {
      USES.renames,
      FIELDS.exists(f => s.cells.get(f).text == "on"),
      FIELDS.forall(f => cells.get(f).text != "on"),
    }
    val takenOff = and {
      c.kind == "set",
      c.saw.contains({ cell: c.cell, version: cell.version }),
      cell.at >= w.ghost.renamedAt,
    }
    if (not(v.writes) and gone == Set()) { ...w, server: noted, ghost: ghostly, results: w.results.union(Set(outcome)) }
    else {
      ...w,
      server: { ...noted, head: larger(s.head, at), cells: cells },
      ghost: {
        ...ghostly,
        lost: w.ghost.lost or (
          if (c.kind == "create") false
          else if (c.kind == "purge") gone.exists(r => not(versions(s.cells, r).subseteq(c.saw)))
          else if (c.kind == "rename") both.exists(f => and {
            s.cells.get(f).text != shows(c, f),
            not(c.saw.contains({ cell: f, version: s.cells.get(f).version })),
          })
          else and {
            c.text == "" or c.text != cell.text,
            not(c.saw.contains({ cell: c.cell, version: cell.version })) or c.sawText != cell.text,
          }
        ),
        nameless: w.ghost.nameless or (bared and not(takenOff)),
        renamedAt: if (c.kind == "rename") at else w.ghost.renamedAt,
      },
      results: w.results.union(Set(outcome)),
    }
  }

  pure def decide(w: Work, c: Command, at: int, now: int, log: List[Command]): Work = {
    val known = w.server.outcomes.filter(o => o.id == c.id)
    val remembered = RULES.remember and known != Set()
    val narrow = if (RULES.fullWindow) 0 else S
    val valid = c.stamp <= now + S and c.stamp + W > now
    val late = RULES.expires and c.stamp + W <= now + narrow
    val ahead = RULES.early and c.stamp > now + S - narrow
    val chained = RULES.earlyTakesChain and leans(c, w)
    if (late and not(RULES.memoryFirst)) {
      ...w,
      results: w.results.union(Set(said(c, "expired"))),
      ghost: { ...w.ghost, lied: w.ghost.lied or remembered, shut: w.ghost.shut or (valid and not(remembered)) },
    }
    else if (remembered) { ...w, results: w.results.union(known) }
    else if (ahead or chained) {
      ...w,
      results: w.results.union(Set(said(c, "early"))),
      early: w.early.union(Set(c.id)),
      unborn: if (c.kind == "create") w.unborn.union(Set(c.cell)) else w.unborn,
      ghost: { ...w.ghost, shut: w.ghost.shut or (valid and not(chained)) },
    }
    else if (late) {
      ...w,
      results: w.results.union(Set(said(c, "expired"))),
      ghost: { ...w.ghost, shut: w.ghost.shut or valid },
    }
    else decideNow(w, c, at, now, log)
  }

  pure def handle(s: Server, g: Ghost, q: Request, now: int, log: List[Command]): Work =
    q.commands.foldl({ server: s, ghost: g, results: Set(), early: Set(), unborn: Set() }, (done, c) =>
      decide(done, c, done.server.head + 1, now, log)
    )

  pure def told(x: Command, o: Outcome, epoch: int): Command =
    if (o.result == "applied") { ...x, state: "applied", epoch: epoch, version: if (RULES.outcomeVersion) o.version else x.id }
    else if (o.result == "refused") { ...x, state: if (RULES.keepsRefused) "refused" else "dropped", epoch: epoch }
    else if (o.result == "expired") { ...x, state: "expired" }
    else if (RULES.earlyStays) x
    else { ...x, state: "refused", epoch: epoch }

  pure def hears(x: Command, o: Outcome): bool = and {
    x.id == o.id,
    open(x) or (x.state == "expired" and RULES.lateAnswerCounts and (o.result == "applied" or o.result == "refused")),
  }

  // An applied command with its own id as its version wrote on its base, so the base was
  // applied. A rename also writes a cell that holds its value under another version.
  pure def wroteOnBase(y: Command): bool = y.version == y.id and y.kind != "rename"

  pure def proved(log: List[Command], epoch: int): List[Command] =
    if (not(RULES.baseProves)) log
    else log.foldl([], (l, x) => l.append(
      if (and {
        open(x) or x.state == "expired",
        log.select(y => and {
          y.state == "applied",
          y.epoch == epoch,
          y.base == x.id,
          wroteOnBase(y) or not(RULES.equalProvesNothing),
        }).length() > 0,
      }) { ...x, state: "applied", epoch: epoch, version: x.id }
      else x
    ))

  pure def learnLog(log: List[Command], r: Reply, epoch: int): List[Command] = {
    val first = log.foldl([], (l, x) => l.append(r.outcomes.filter(o => hears(x, o)).fold(x, (y, o) => told(y, o, epoch))))
    proved(proved(first, epoch), epoch)
  }

  pure def learnCopy(c: Copy, log: List[Command], r: Reply): Copy = {
    val kept = r.outcomes.filter(o => o.result == "applied" and log.select(x => hears(x, o)).length() > 0)
    val values = kept.map(o => {
      val x = log.select(y => y.id == o.id).head()
      CELLS.filter(f => writes(x, f)).map(f => {
        id: o.id,
        cell: f,
        text: shows(x, f),
        at: o.at,
        version: if (RULES.outcomeVersion) o.version else o.id,
      })
    }).flatten().filter(w => w.cell == home(w.cell) or not(RULES.purgeEndsWrites and purged(c.shadow, home(w.cell))))
    {
      ...c,
      written:
        if (RULES.keepAfterReply) c.written.union(values.filter(w => rebuilding(c) or w.at > c.shadow.get(w.cell).at))
        else c.written,
      highest: CELLS.mapBy(f =>
        values.filter(w => w.cell == f).fold(c.highest.get(f), (best, w) => if (w.at > best.at) { id: w.id, at: w.at } else best)
      ),
    }
  }

  pure def masked(f: str, k: Known): Known = if (USES.large.contains(f) and k.version != 0) { ...k, text: MISSING } else k

  pure def pageFor(s: Server, who: str, c: Copy): Page = {
    val changed = CELLS.filter(f => s.cells.get(f).at > c.cursor)
    val first = changed.filter(f => changed.forall(g => s.cells.get(f).at <= s.cells.get(g).at))
    {
      to: who,
      epoch: s.epoch,
      after: c.cursor,
      through:
        if (changed.size() > first.size() and RULES.pageEndsAtLast) first.fold(0, (_, f) => s.cells.get(f).at)
        else s.head,
      head: s.head,
      changes: first.map(f => { cell: f, known: masked(f, s.cells.get(f)) }),
      old: false,
    }
  }

  pure def ownText(log: List[Command], k: Known, f: str): Known =
    if (k.text != MISSING or not(RULES.keepsOwnText)) k
    else { ...k, text: log.select(x => x.id == k.version and writes(x, f)).foldl(MISSING, (_, x) => shows(x, f)) }

  pure def pullCopy(c: Copy, log: List[Command], p: Page): Copy = {
    val read = CELLS.mapBy(f => p.changes.filter(x => x.cell == f).fold(c.shadow.get(f), (_, x) => ownText(log, x.known, f)))
    val moved = {
      ...c,
      cursor: p.through,
      rebuildTo: if (RULES.goalMoves and rebuilding(c)) p.head else c.rebuildTo,
      shadow: CELLS.mapBy(f => if (f != home(f) and purged(read, home(f))) NOTHING else read.get(f)),
      highest: CELLS.mapBy(f => if (f != home(f) and purged(read, home(f))) UNMARKED else c.highest.get(f)),
      written:
        if (RULES.purgeEndsWrites) c.written.filter(w => w.cell == home(w.cell) or not(purged(read, home(w.cell))))
        else c.written,
    }
    if (rebuilding(moved)) moved
    else {
      ...moved,
      written: moved.written.filter(w =>
        if (RULES.keepUntilDelivered) w.at > moved.shadow.get(w.cell).at else w.at > p.through
      ),
    }
  }

  pure def pullLog(log: List[Command], p: Page): List[Command] = {
    val first =
      if (not(RULES.feedProves)) log
      else log.foldl([], (l, x) => l.append(
        if ((open(x) or x.state == "expired") and p.changes.exists(ch => writes(x, ch.cell) and ch.known.version == x.id))
          { ...x, state: "applied", epoch: p.epoch, version: x.id }
        else x
      ))
    proved(proved(first, p.epoch), p.epoch)
  }

  pure def restart(c: Copy, s: Server): Copy = {
    ...c,
    epoch: s.epoch,
    cursor: 0,
    shadow: FIRST,
    frozen: CELLS.mapBy(f => saved(c, f)),
    rebuildTo: larger(s.head, 1),
    written: Set(),
    highest: CELLS.mapBy(f => if (s.applied.contains(c.highest.get(f).id)) c.highest.get(f) else UNMARKED),
  }

  val now = if (RULES.floor) larger(server.time, clock) else clock

  action keepServer = all {
    server' = server,
    clock' = clock,
    backup' = backup,
    ghost' = ghost,
  }

  action keepNetwork = all {
    requests' = requests,
    replies' = replies,
    pages' = pages,
    texts' = texts,
  }

  action keepClients = all {
    copies' = copies,
    logs' = logs,
    screens' = screens,
  }

  action become(who: str, c: Copy, log: List[Command]): bool = all {
    copies' = copies.set(who, c),
    logs' = logs.set(who, log),
    screens' = screens.set(who, screens.get(who).union(CELLS.map(f => { cell: f, known: view(c, log, f) }))),
  }

  action init = all {
    server' = { epoch: 0, head: 0, time: 0, cells: FIRST, outcomes: Set(), decided: Set(), applied: Set() },
    clock' = 0,
    copies' = CLIENTS.mapBy(_ => {
      epoch: 0,
      cursor: 0,
      shadow: FIRST,
      frozen: FIRST,
      rebuildTo: 0,
      written: Set(),
      highest: CELLS.mapBy(_ => UNMARKED),
    }),
    logs' = CLIENTS.mapBy(_ => []),
    screens' = CLIENTS.mapBy(_ => CELLS.map(f => { cell: f, known: FIRST.get(f) })),
    requests' = Set(),
    replies' = Set(),
    pages' = Set(),
    texts' = Set(),
    backup' = Set(),
    ghost' = { restores: 0, backs: 0, twice: false, lied: false, shut: false, lost: false, order: false, deaf: false, nameless: false, unstamped: false, rewrote: false, renamedAt: 0, decisions: Set() },
  }

  pure def add(log: List[Command], x: Command): List[Command] = {
    val pending = pendingOn(log, x.cell)
    val unknown = log.select(y => and {
      bases(x).exists(b => b.version == y.id),
      y.state == "aside" or y.state == "held" or y.state == "replaced",
    }).length() > 0
    val behind = bases(x).exists(b => {
      val waiting = pendingOn(log, b.cell)
      waiting.length() > 0 and waiting.nth(waiting.length() - 1).id != b.version
    })
    if (RULES.baseIsKnown and unknown) log.append({ ...x, state: "local" })
    else if (USES.replace and x.kind == "rename" and RULES.replaceOwnBase and behind) log.append({ ...x, state: "local" })
    else if (not(USES.replace) or x.kind != "set" or pending.length() == 0) log.append(x)
    else {
      val last = pending.nth(pending.length() - 1)
      val own = last.id == x.base
      if (not(own) and RULES.replaceOwnBase) log.append({ ...x, state: "local" })
      else if (last.kind != "set" or (last.state == "sent" and RULES.replaceUnsent)) log.append(x)
      else {
        val heir = { ...x, base: last.base, baseAt: last.baseAt, saw: last.saw, sawText: last.sawText }
        log.foldl([], (l, y) => l.append(if (y.id == last.id) { ...y, state: if (own) "replaced" else "displaced" } else y))
          .append({ ...heir, after: if (RULES.replaceOwnNeeds) ids(needs(log, heir)) else last.after })
      }
    }
  }

  pure def draft(who: str, log: List[Command], kind: str, cell: str, text: str, base: Known, toBase: int, saw: Set[Seen], sawText: str, stamp: int): Command = {
    val x = {
      id: idOf(who, log.length() + 1),
      stamp: stamp,
      kind: kind,
      cell: cell,
      text: text,
      base: base.version,
      toBase: toBase,
      baseAt: base.at,
      saw: saw,
      sawText: sawText,
      after: Set(),
      state: "new",
      epoch: -1,
      version: 0,
    }
    { ...x, after: ids(needs(log, x)) }
  }

  action issue(who: str, x: Command): bool = all {
    logs.get(who).length() < EDITS.get(who),
    become(who, copies.get(who), add(logs.get(who), x)),
    keepServer,
    keepNetwork,
  }

  action edit(who: str, f: str, seen: Known, text: str, d: int): bool = {
    val c = copies.get(who)
    val log = logs.get(who)
    val looks = sight(c, log)
    all {
      f != home(f),
      live(looks, home(f)),
      seen.text != MISSING or not(RULES.editNeedsText),
      if (f == PLACE) (text == "top" or (text == "in" and live(looks, LIFE))) else USES.texts.contains(text),
      issue(who, draft(who, log, "set", f, text, if (RULES.baseIsSeen) seen else looks.get(f), 0, Set({ cell: f, version: seen.version }), seen.text, now + d)),
    }
  }

  action create(who: str, d: int): bool = {
    val log = logs.get(who)
    all {
      USES.records,
      who == "a",
      log.length() == 0,
      not(USES.born),
      issue(who, draft(who, log, "create", LIFE, "live", NOTHING, 0, Set(), "", now + d)),
    }
  }

  action createKid(who: str, place: str, d: int): bool = {
    val log = logs.get(who)
    val looks = sight(copies.get(who), log)
    all {
      USES.kid == "new",
      looks.get(KID).version == 0,
      log.select(y => y.kind == "create" and y.cell == KID).length() == 0,
      place == "top" or live(looks, LIFE),
      issue(who, draft(who, log, "create", KID, place, NOTHING, 0, Set(), "", now + d)),
    }
  }

  action purge(who: str, d: int): bool = {
    val log = logs.get(who)
    val looks = sight(copies.get(who), log)
    val mine = outbox(log).select(x => x.cell != LIFE and home(x.cell) == LIFE)
    val latest =
      if (mine.length() > 0) looks.get(mine.nth(mine.length() - 1).cell)
      else FIELDS.fold(NOTHING, (best, f) => if (looks.get(f).at >= best.at) looks.get(f) else best)
    all {
      USES.records,
      live(looks, LIFE),
      issue(who, draft(who, log, "purge", LIFE, "purged", latest, 0, named(looks), "", now + d)),
    }
  }

  action renameFrom(who: str, f: str, dialog: str -> Known, d: int): bool = {
    val log = logs.get(who)
    val g = other(f)
    all {
      USES.renames,
      dialog.get(f).text == "on",
      issue(who, draft(who, log, "rename", f, "off", dialog.get(f), dialog.get(g).version, FIELDS.map(h => { cell: h, version: dialog.get(h).version }), "", now + d)),
    }
  }

  action rename(who: str, f: str, d: int): bool = renameFrom(who, f, sight(copies.get(who), logs.get(who)), d)

  action editAny(who: str, f: str, d: int): bool = {
    nondet seen = screens.get(who).filter(x => x.cell == f).oneOf()
    nondet text = (if (f == PLACE) Set("in", "top") else USES.texts).oneOf()
    edit(who, f, seen.known, text, d)
  }

  action post(who: str, part: List[Command]): bool = {
    val request = {
      from: who,
      epoch: copies.get(who).epoch,
      commands: part.foldl([], (l, x) => l.append({ ...x, state: "sent" })),
      number: 0,
    }
    val sent = ids(part)
    all {
      part.length() > 0,
      requests.contains(request) or requests.filter(q => q.from == who).size() < IN_FLIGHT,
      requests' = requests.union(Set(request)),
      logs' = logs.set(who, logs.get(who).foldl([], (l, x) =>
        l.append(if (sent.contains(x.id) and x.state == "new" and (USES.replace or USES.aside)) { ...x, state: "sent" } else x)
      )),
      copies' = copies,
      screens' = screens,
      replies' = replies,
      pages' = pages,
      texts' = texts,
      keepServer,
    }
  }

  action send(who: str): bool = post(who, outbox(logs.get(who)))

  action sendPart(who: str, n: int): bool = {
    val out = outbox(logs.get(who))
    all {
      USES.parts,
      n < out.length(),
      post(who, if (RULES.fromOldest) out.slice(0, n) else out.slice(n, out.length())),
    }
  }

  action askAside(who: str, n: int): bool = {
    val log = logs.get(who)
    val away = asides(log)
    val ready = if (RULES.asideWholeChain) away else away.select(x => x.state == "aside")
    all {
      n < ready.length(),
      n == 0 or not(RULES.asideInOrder),
      not(RULES.asideAfterOutbox) or outbox(needs(log, ready.nth(n))).length() == 0,
      post(who, ready.slice(n, n + 1)),
    }
  }

  pure def buildsOn(x: Command, on: Set[int]): bool = or {
    names(x).exists(v => on.contains(v)),
    RULES.recordChain and x.after.exists(d => on.contains(d)),
  }

  action putAside(who: str): bool = {
    val c = copies.get(who)
    val log = logs.get(who)
    val out = outbox(log)
    all {
      USES.aside,
      out.length() > 0,
      out.head().state == "sent",
      val first = out.head().id
      val away =
        if (not(RULES.asideTakesChain)) Set(first)
        else out.foldl(Set(first), (on, x) => if (buildsOn(x, on)) on.union(Set(x.id)) else on)
      become(who, c, log.foldl([], (l, x) => l.append(
        if (not(away.contains(x.id))) x
        else if (not(RULES.asideIsOpen)) { ...x, state: "refused", epoch: c.epoch }
        else { ...x, state: if (x.id == first) "aside" else "held" }
      ))),
      keepServer,
      keepNetwork,
    }
  }

  def answered(r: Reply): Set[Reply] = {
    val mine = replies.filter(x => x.to == r.to)
    if (mine.contains(r)) replies
    else if (USES.overtake and mine.size() < IN_FLIGHT) replies.exclude(mine).union(mine.map(x => { ...x, old: true })).union(Set(r))
    else replies.exclude(mine).union(Set(r))
  }

  action receive(q: Request, again: bool, heard: bool): bool = all {
    RULES.numberUnderLock,
    requests' = if (again) requests else requests.exclude(Set(q)),
    if (RULES.epochCheck and q.epoch != server.epoch) all {
      server' = server,
      ghost' = ghost,
      replies' = replies,
    } else {
      val done = handle(server, ghost, q, now, logs.get(q.from))
      all {
        server' = { ...done.server, time: now },
        ghost' = done.ghost,
        replies' = if (heard) answered({ to: q.from, epoch: server.epoch, outcomes: done.results, old: false }) else replies,
      }
    },
    keepClients,
    pages' = pages,
    texts' = texts,
    backup' = backup,
    clock' = clock,
  }

  action takeNumber(q: Request): bool = all {
    not(RULES.numberUnderLock),
    q.number == 0,
    q.commands.length() == 1,
    not(server.outcomes.exists(o => o.id == q.commands.head().id)),
    not(requests.exists(o => o.from == q.from and o.number > 0)),
    requests' = requests.exclude(Set(q)).union(Set({ ...q, number: server.head + 1 })),
    server' = { ...server, head: server.head + 1 },
    replies' = replies,
    pages' = pages,
    texts' = texts,
    keepClients,
    backup' = backup,
    clock' = clock,
    ghost' = ghost,
  }

  action commitNumber(q: Request): bool = {
    val done = decide({ server: server, ghost: ghost, results: Set(), early: Set(), unborn: Set() }, q.commands.head(), q.number, now, logs.get(q.from))
    all {
      q.number > 0,
      server' = { ...done.server, time: now },
      ghost' = done.ghost,
      replies' = replies.union(Set({ to: q.from, epoch: server.epoch, outcomes: done.results, old: false })),
      requests' = requests.exclude(Set(q)),
      pages' = pages,
      texts' = texts,
      keepClients,
      backup' = backup,
      clock' = clock,
    }
  }

  action forget(o: Outcome): bool = all {
    USES.ticks > 0,
    now >= o.time + KEEP,
    server' = { ...server, time: now, outcomes: server.outcomes.exclude(Set(o)) },
    clock' = clock,
    backup' = backup,
    ghost' = ghost,
    keepClients,
    keepNetwork,
  }

  action tick = all {
    clock < USES.ticks,
    clock' = clock + 1,
    server' = server,
    backup' = backup,
    ghost' = ghost,
    keepClients,
    keepNetwork,
  }

  action back(t: int): bool = all {
    ghost.backs < USES.backs,
    t < clock,
    clock' = t,
    ghost' = { ...ghost, backs: ghost.backs + 1 },
    server' = server,
    backup' = backup,
    keepClients,
    keepNetwork,
  }

  action hear(r: Reply, again: bool): bool = {
    val c = copies.get(r.to)
    val log = logs.get(r.to)
    val fits = r.epoch == c.epoch or not(RULES.answerEpoch)
    val learnt = if (fits) learnLog(log, r, c.epoch) else log
    all {
      replies' = if (again) replies else replies.exclude(Set(r)),
      become(r.to, if (fits) learnCopy(c, log, r) else c, learnt),
      ghost' = {
        ...ghost,
        deaf: ghost.deaf or (fits and r.outcomes.exists(o =>
          o.result == "applied" and learnt.select(x => x.id == o.id and x.state == "expired").length() > 0
        )),
      },
      server' = server,
      clock' = clock,
      backup' = backup,
      requests' = requests,
      pages' = pages,
      texts' = texts,
    }
  }

  action readFeed(who: str): bool = {
    val mine = pages.filter(p => p.to == who)
    val page = pageFor(server, who, copies.get(who))
    all {
      copies.get(who).epoch == server.epoch,
      pages' =
        if (mine.contains(page)) pages
        else if (USES.overtake and mine.size() < IN_FLIGHT) pages.exclude(mine).union(mine.map(p => { ...p, old: true })).union(Set(page))
        else pages.exclude(mine).union(Set(page)),
      requests' = requests,
      replies' = replies,
      texts' = texts,
      keepClients,
      keepServer,
    }
  }

  action readHeadLate(p: Page): bool = all {
    not(RULES.oneSnapshot),
    p.epoch == server.epoch,
    pages' = pages.exclude(Set(p)).union(Set({ ...p, through: server.head })),
    requests' = requests,
    replies' = replies,
    texts' = texts,
    keepClients,
    keepServer,
  }

  action takePage(p: Page, again: bool): bool = {
    val c = copies.get(p.to)
    val log = logs.get(p.to)
    val fits = (p.epoch == c.epoch or not(RULES.pageEpoch)) and (p.after == c.cursor or not(RULES.pageFits))
    all {
      pages' = if (again) pages else pages.exclude(Set(p)),
      become(p.to, if (fits) pullCopy(c, log, p) else c, if (fits) pullLog(log, p) else log),
      requests' = requests,
      replies' = replies,
      texts' = texts,
      keepServer,
    }
  }

  action askText(who: str, f: str): bool = {
    val c = copies.get(who)
    val cell = server.cells.get(f)
    all {
      USES.large.contains(f),
      c.epoch == server.epoch,
      c.shadow.get(f).text == MISSING,
      cell.version != 0,
      texts' = texts.filter(t => t.to != who or t.cell != f).union(Set({ to: who, epoch: server.epoch, cell: f, version: cell.version, text: cell.text })),
      requests' = requests,
      replies' = replies,
      pages' = pages,
      keepClients,
      keepServer,
    }
  }

  action takeText(t: Text, again: bool): bool = {
    val c = copies.get(t.to)
    val fits = and {
      t.epoch == c.epoch or not(RULES.textFitsEpoch),
      c.shadow.get(t.cell).version == t.version or not(RULES.textFitsVersion),
    }
    all {
      texts' = if (again) texts else texts.exclude(Set(t)),
      become(
        t.to,
        if (fits) { ...c, shadow: c.shadow.set(t.cell, { ...c.shadow.get(t.cell), text: t.text }) } else c,
        logs.get(t.to)
      ),
      requests' = requests,
      replies' = replies,
      pages' = pages,
      keepServer,
    }
  }

  action save = all {
    ghost.restores < USES.restores,
    backup == Set(),
    backup' = Set(server),
    server' = server,
    clock' = clock,
    ghost' = ghost,
    keepClients,
    keepNetwork,
  }

  action restore(again: bool): bool = all {
    ghost.restores < USES.restores,
    backup != Set(),
    nondet kept = backup.oneOf()
    server' = { ...kept, epoch: if (RULES.epochIsNew) server.epoch + 1 else kept.epoch + 1 },
    backup' = if (again) backup else Set(),
    clock' = clock,
    ghost' = { ...ghost, restores: ghost.restores + 1, renamedAt: 0 },
    keepClients,
    keepNetwork,
  }

  action reset(who: str): bool = all {
    copies.get(who).epoch != server.epoch,
    become(who, restart(copies.get(who), server), logs.get(who)),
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

  action takeAnyText(who: str, again: bool): bool = all {
    texts.exists(t => t.to == who),
    nondet t = texts.filter(t => t.to == who).oneOf()
    takeText(t, again),
  }

  action step = any {
    nondet who = (if (USES.alone) Set("a") else CLIENTS).oneOf()
    any {
      send(who),
      sendPart(who, 1),
      putAside(who),
      askAside(who, 0),
      askAside(who, 1),
      readFeed(who),
      reset(who),
      nondet d = USES.skew.oneOf()
      any {
        create(who, d),
        purge(who, d),
        nondet place = Set("in", "top").oneOf()
        createKid(who, place, d),
        nondet f = CELLS.oneOf()
        editAny(who, f, d),
        nondet name = FIELDS.oneOf()
        rename(who, name, d),
      },
      nondet f = CELLS.oneOf()
      askText(who, f),
      nondet again = (if (USES.repeat) Set(true, false) else Set(false)).oneOf()
      any {
        hearAny(who, again),
        takeAnyPage(who, again),
        takeAnyText(who, again),
        nondet heard = Set(true, false).oneOf()
        receiveAny(who, again, heard),
      },
    },
    all {
      requests != Set(),
      nondet q = requests.oneOf()
      any {
        takeNumber(q),
        commitNumber(q),
      },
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
    nondet again = (if (USES.restores > 1) Set(true, false) else Set(false)).oneOf()
    restore(again),
    tick,
    nondet t = 0.to(USES.ticks).oneOf()
    back(t),
  }

  val exactlyOnce = not(ghost.twice)
  val finalAnswers = not(ghost.lied)
  val validIsDecided = not(ghost.shut)
  val noLostUpdate = not(ghost.lost)
  val inOrder = not(ghost.order)
  val nothingDropped = CLIENTS.forall(who => logs.get(who).select(x => or {
    x.state == "dropped",
    x.state == "displaced",
    x.state == "replaced" and server.applied.contains(x.id),
    x.state == "applied" and not(ghost.decisions.exists(d => d.id == x.id and d.applied)),
    x.state == "applied" and x.epoch == server.epoch and not(server.applied.contains(x.id)),
    x.state == "refused" and not(ghost.decisions.exists(d => d.id == x.id and not(d.applied))),
    x.state == "refused" and server.applied.contains(x.id),
  }).length() == 0)
  val knowsApplied = not(ghost.deaf) and CLIENTS.forall(who => {
    val c = copies.get(who)
    val log = logs.get(who)
    log.select(x => and {
      open(x) or x.state == "expired",
      or {
        CELLS.exists(f => writes(x, f) and c.shadow.get(f).version == x.id),
        log.select(y => y.state == "applied" and y.epoch == c.epoch and y.base == x.id and wroteOnBase(y)).length() > 0,
      },
    }).length() == 0
  })
  val appliedNamesVersion = CLIENTS.forall(who => {
    val c = copies.get(who)
    c.epoch == server.epoch implies c.written.forall(w =>
      server.cells.get(w.cell).at == w.at implies server.cells.get(w.cell).version == w.version
    )
  })
  val feedComplete = CLIENTS.forall(who => {
    val c = copies.get(who)
    c.epoch == server.epoch implies and {
      c.cursor <= server.head,
      CELLS.forall(f => or {
        f != home(f) and purged(server.cells, home(f)) and c.cursor < server.cells.get(home(f)).at,
        and {
          c.shadow.get(f).at <= server.cells.get(f).at,
          server.cells.get(f).at <= c.cursor implies or {
            c.shadow.get(f) == server.cells.get(f),
            c.shadow.get(f) == masked(f, server.cells.get(f)),
          },
        },
      }),
    }
  })
  val ownWritesStay = CLIENTS.forall(who => {
    val c = copies.get(who)
    CELLS.forall(f => pendingOn(logs.get(who), f).length() > 0 or saved(c, f).at >= c.highest.get(f).at)
  })
  val purgeIsFinal = CLIENTS.forall(who => {
    val c = copies.get(who)
    val copy = if (RULES.secondCopy and rebuilding(c)) c.frozen else c.shadow
    CELLS.forall(f => f == home(f) or and {
      purged(c.shadow, home(f)) implies (c.shadow.get(f) == NOTHING and not(c.written.exists(w => w.cell == f))),
      purged(copy, home(f)) implies view(c, logs.get(who), f) == NOTHING,
    })
  })
  val noOrphan = if (inside(server.cells)) live(server.cells, LIFE) else true
  val wholeFamily = if (USES.kid == "") true else purged(server.cells, KID) implies not(live(server.cells, LIFE))
  val nameStays = not(ghost.nameless)
  val renameStamps = not(ghost.unstamped)
  val ownTextStays = CLIENTS.forall(who => USES.large.forall(f => {
    val k = copies.get(who).shadow.get(f)
    owner(k.version) == who implies k.text != MISSING
  }))

  val settled = CLIENTS.forall(who => {
    val c = copies.get(who)
    val log = logs.get(who)
    and {
      c.epoch == server.epoch,
      log.select(x => open(x)).length() == 0,
      c.written == Set(),
      c.cursor == server.head,
      CELLS.forall(f => view(c, log, f) == server.cells.get(f)),
    }
  })

  temporal converges = and {
    CLIENTS.forall(who => and {
      weakFair(send(who), (server, clock, copies, logs, screens, requests, replies, pages, texts, backup, ghost)),
      weakFair(askAside(who, 0), (server, clock, copies, logs, screens, requests, replies, pages, texts, backup, ghost)),
      strongFair(receiveAny(who, false, true), (server, clock, copies, logs, screens, requests, replies, pages, texts, backup, ghost)),
      weakFair(hearAny(who, false), (server, clock, copies, logs, screens, requests, replies, pages, texts, backup, ghost)),
      weakFair(readFeed(who), (server, clock, copies, logs, screens, requests, replies, pages, texts, backup, ghost)),
      weakFair(takeAnyPage(who, false), (server, clock, copies, logs, screens, requests, replies, pages, texts, backup, ghost)),
      weakFair(reset(who), (server, clock, copies, logs, screens, requests, replies, pages, texts, backup, ghost)),
    }),
  }.implies(eventually(always(settled)))

  // Witnesses
  val conflictKnown = CLIENTS.exists(who => logs.get(who).select(x => x.state == "refused").length() > 0)
  val repeatedRequest = requests.exists(q => and {
    q.epoch == server.epoch,
    q.commands.select(c => server.outcomes.exists(o => o.id == c.id)).length() > 0,
  })
  val partialPage = pages.exists(p => p.epoch == server.epoch and p.after < p.through and p.through < server.head and p.changes != Set())
  val writeAwaitsFeed = CLIENTS.exists(who => copies.get(who).written != Set())
  val secondEditApplied = CLIENTS.exists(who => logs.get(who).select(x => x.id == idOf(who, 2) and x.state == "applied").length() > 0)
  val staleEditor = CLIENTS.exists(who => outbox(logs.get(who)).select(x => x.base != server.cells.get(x.cell).version).length() > 0)
  val lateRequestAfterRestore = requests.exists(q => q.epoch < server.epoch)
  val headMovesOn = pages.exists(p => {
    val c = copies.get(p.to)
    rebuilding(c) and p.epoch == c.epoch and p.after == c.cursor and c.rebuildTo <= p.through and p.through < p.head
  })
  val editWhileRebuilding = CLIENTS.exists(who => rebuilding(copies.get(who)) and outbox(logs.get(who)).length() > 0)
  val finished = settled and server.head > 1
  val purgeApplied = purged(server.cells, LIFE)
  val purgeRefused = CLIENTS.exists(who => logs.get(who).select(x => x.state == "refused" and x.kind == "purge").length() > 0)
  val waitingHidden = CLIENTS.exists(who => and {
    purged(copies.get(who).shadow, LIFE),
    outbox(logs.get(who)).select(x => x.kind == "set" and home(x.cell) == LIFE).length() > 0,
  })
  val equalApplied = server.outcomes.exists(o => o.result == "applied" and o.version != o.id)
  val editOnEqual = CLIENTS.exists(who => outbox(logs.get(who)).select(x =>
    copies.get(who).written.exists(w => w.cell == x.cell and w.version == x.base and w.version != w.id)
  ).length() > 0)
  val editReplaced = CLIENTS.exists(who => logs.get(who).select(x => x.state == "replaced").length() > 0)
  val refusedOnDevice = CLIENTS.exists(who => logs.get(who).select(x => x.state == "local").length() > 0)
  val putAsideYetApplied = CLIENTS.exists(who => asides(logs.get(who)).select(x => server.applied.contains(x.id)).length() > 0)
  val chainPutAside = CLIENTS.exists(who => asides(logs.get(who)).length() > 1)
  val creationPutAside = CLIENTS.exists(who => {
    val away = asides(logs.get(who))
    away.select(x => x.kind == "create").length() > 0 and away.select(x => x.kind == "set" and x.base == 0).length() > 0
  })
  val replyOvertook = replies.exists(r => r.old and not(replies.exists(x => x.to == r.to and not(x.old))))
  val pageOvertook = pages.exists(p => p.old and not(pages.exists(x => x.to == p.to and not(x.old))))
  val editBetweenRestores = ghost.restores > 1 and ghost.decisions.exists(d => d.epoch == 1 and d.applied)
  val expiredKnown = CLIENTS.exists(who => logs.get(who).select(x => x.state == "expired").length() > 0)
  val expiredYetApplied = CLIENTS.exists(who => logs.get(who).select(x => x.state == "expired" and server.applied.contains(x.id)).length() > 0)
  val forgottenAndAsked = replies.exists(r => and {
    r.epoch == server.epoch,
    r.outcomes.exists(o => o.result == "expired" and server.decided.contains(o.id)),
  })
  val earlyChain = replies.exists(r => r.outcomes.filter(o => o.result == "early").size() > 1)
  val earlyThenApplied = replies.exists(r => r.outcomes.exists(o => o.result == "early" and server.applied.contains(o.id)))
  val clockWentBack = clock < server.time
  val childPutAside = CLIENTS.exists(who => {
    val away = asides(logs.get(who))
    away.select(x => x.kind == "create" and x.cell == LIFE).length() > 0 and away.select(x => x.kind == "create" and x.cell == KID and x.text == "in").length() > 0
  })
  val childInside = inside(server.cells)
  val familyPurged = if (USES.kid == "") false else purged(server.cells, KID) and purged(server.cells, LIFE)
  val purgeRefusedForChild = inside(server.cells) and purgeRefused
  val childRefusedForPurge = purged(server.cells, LIFE) and CLIENTS.exists(who => logs.get(who).select(x => and {
    x.state == "refused",
    x.cell == KID or x.cell == PLACE,
    x.text == "in",
  }).length() > 0)
  val staleText = texts.exists(t => {
    val c = copies.get(t.to)
    t.epoch == c.epoch and c.shadow.get(t.cell).version != t.version and c.shadow.get(t.cell).version != 0
  })
  val textAfterPurge = texts.exists(t => purged(copies.get(t.to).shadow, home(t.cell)))
  val textAfterRestore = texts.exists(t => t.epoch < copies.get(t.to).epoch)
  val renameApplied = CLIENTS.exists(who => logs.get(who).select(x => x.kind == "rename" and x.state == "applied").length() > 0)
  val renameRefused = CLIENTS.exists(who => logs.get(who).select(x => x.kind == "rename" and x.state == "refused").length() > 0)
  val renameWroteEqual = ghost.rewrote
  val nameTakenOff = ghost.renamedAt != 0 and not(ghost.nameless) and FIELDS.forall(f => server.cells.get(f).text != "on")
  val oneCellDelivered = CLIENTS.exists(who => copies.get(who).written.exists(w => and {
    w.version == w.id,
    w.cell != home(w.cell),
    CELLS.exists(f => f != w.cell and copies.get(who).shadow.get(f).version == w.id),
  }))
  val textArrived = CLIENTS.exists(who => USES.large.exists(f => {
    val k = copies.get(who).shadow.get(f)
    k.version != 0 and owner(k.version) != who and k.text != MISSING
  }))
}
