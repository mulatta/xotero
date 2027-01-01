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
// it builds on waits, aside or in the outbox. What it builds on is what the client
// stored when it saved the command, and not what the command names: the digest of a
// purge is a hash and does not show the versions. The client stores these versions
// apart from what the command sends, those of the records below included. It ends as
// applied, refused, expired, replaced by a later edit, local when the device itself
// refused it, covered after a restore, or dismissed when its user gave it up beside the
// value of the server. An applied one waits again after a restore.
// An expired command becomes applied when the feed delivers its id as the version
// of a cell that it writes, when a later command that names it as its base has
// written on that base, or when the answer comes after all. An applied rename shows
// nothing about its bases, because it writes a cell that holds its value under any
// version.
//
// A client shows its copy with its waiting edits over it, but not over a later command
// of its own on the cell that the server applied, whatever version its answer names, nor
// over one that it covered after a restore: the user made that one later. A covered command
// holds no text, so this reads only the log. An answer that names a
// number is a page of one entry for the cells of the command, and its values stay until
// the copy holds each cell with that number or a higher one. A page or a later command
// names no number for the other cells of a command, and leaves them to the copy on the
// screen. So a client can show a cell older than a rename of its own that was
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
// neither. The client writes the purge of both, so it shows both as purged while the
// purge waits, and its answer and a page that names it prove it for both.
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
// meets it reads the feed from the start into a second copy, and shows the first
// copy until a page of the second ends at the head that the page names. Until then
// the second copy gives nothing to the screen, and neither does what the new epoch
// answers to a command that the client made before it met that epoch. For this the
// first copy takes in what the screen shows when the client meets the epoch, also of
// the commands that wait, and only commands with a later id stand over it. So the user
// goes on seeing what the screen last showed, and an edit made after that shows at once.
// A page of the second copy that names a later command of the client proves it, and the
// command keeps its values, of each cell that it writes, until the second copy is shown.
// The side that receives a request, a page or an answer of another epoch ignores it.
//
// The restore loses the commands that the server applied after the backup. A client that
// meets the new epoch sends again each command that it holds as applied, under its id
// and in its place among its other commands, as a sent command. A server that kept the
// outcome answers with it, and one that lost it decides the command anew. A command
// whose place a later one took is covered: the later one sets the same cell, names it as
// its base and wrote there. The client holds no text of a covered command, and the later
// one goes again on the base of the first, as a replacement does. Each other command of
// the log stays as it was. A command that goes again keeps the epoch in which the server
// had applied it, which marks it until its new answer. Once the second copy is shown,
// its values show over that copy like those of the outbox, also while it is put aside,
// but not over a record that the copy holds as purged, nor over a later command of the
// client on the cell that is applied or covered, as above. What the client holds for
// this is a record of its own: the id, the values and the versions that the command
// named, those of a purge too. Neither the copy nor the end of a value on the screen
// ends it. A command that names one that goes again waits for it, by the versions that
// the client stored, as at a save, and one in the outbox that names one put aside waits
// aside behind it, also one that did not go again, so the wait goes down the whole
// chain. spec/held_file.qnt has the bytes of a file that goes again.
//
// The list of the libraries that names the new epoch can leave the library out, when
// the restored database lacks the membership. The client then loses the library and
// keeps what it held: those commands wait with the others of the library, which it
// does not send, until a later list names the library again.
//
// A user can give up a refused text and keep the value of the server, but only beside
// the value of the server. While the second copy loads, the value is not known,
// because the copy on the screen can hold a value that the restore lost, and neither
// is the text of a large note that has not arrived. The choice waits for each refused
// text on its own.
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
//   holds as applied or refused was decided so by the server, with that text, and
//   one that was replaced was never applied.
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
//   whose answer named its number, unless a restore or a purge undid that write, and
//   never one in place of a write of its own that waits to go again after a restore.
//   Where it shows a cell older than a rename that was applied, as above,
//   noLostUpdate, nameStays and nothingDropped hold instead: an edit on that value
//   is refused or finds the value there, and neither loses a name or a text. Nor does
//   it show a waiting command of its own over a later command of its own on the cell
//   that its copy, an answer or its log shows applied, also when the answer names
//   the version of another client. A purge on the screen hides a waiting command, and
//   purgeIsFinal holds there. While a second copy loads, a cell with no later command
//   over it can be older than such a write, and screenStays holds instead.
// - screenStays: while a second copy loads, each cell shows what it showed when the
//   client met the new epoch, unless the user has written it since. An answer, a page, a
//   command that is put aside and a choice beside the value of the server do not change it.
// - ownTextStays: a copy holds the text of a large note whose version is a
//   command of its own client that holds its text.
// - purgeIsFinal: a client that knows of a purge shows the record as purged, no
//   other cell of it, and no waiting edit of one, also not a creation of it that
//   goes again after a restore.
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
// - noSilentLoss: for each command of a client that the server applied and whose
//   history the server lost, a client that knows the epoch of the server holds the
//   command, with the text that the server had applied, as waiting, refused or
//   expired. A command that it covered has a successor in the decisions of the
//   server: a later applied command of the client that set the same cell, named it
//   as its base and wrote there. The decisions are those of the server, so the
//   property does not depend on what the client keeps. A user who gave a command
//   up saw beside it a value that the history of the server has, with its text.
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
// refuses a module whose JSON has more than 20,000,000 characters. A module is the
// model with one instance, so the number of instances does not count, and a part of
// the model in a file of its own would still need all of the rest. The size comes
// from the types: every expression is stored with its type written out, and every
// reference to a definition with that definition. So the state of a client is
// small variables and not one record, and an id is a number. The check takes one
// instance at a time, without the witnesses. A module with its state after a restore
// written out takes up to 19.98 MB. A reference to a large record, such as a command
// or the work of decide, costs a few kilobytes each time: decide, decideNow and
// verdict read the fields they use once. A variable costs about 160 kB, because each
// action names it, so the actions keep what they leave alone in small groups.
//
// Not covered: permissions, limits, a command on several cells except a
// creation, a purge and a rename, a rename beside a purge, a rename beside a restore
// outside the trace of syncResendRename, the colour of a tag, more than two records,
// a purge of the child alone, a family that does not fit one request, the trash,
// an id that is used for two commands, files, a client that drops the text of an
// applied command for another reason than a covering, the end after 90 days of what a
// client holds to send again, which ends only that and not a value on the screen, a
// library lost without a new epoch, the version that the client gives a value on the screen
// when an equal value of another client answers it while the second copy loads, and time
// together with the convergence.
// uploads.qnt covers the command that attaches a file, and held_file.qnt the file of
// one that goes again after a restore.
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
    resend: bool,
    resendInPlace: bool,
    resendSent: bool,
    resendNeeds: bool,
    resendShown: bool,
    coverOnlyResent: bool,
    lostKeepsHeld: bool,
    compareInEpoch: bool,
    storesBelow: bool,
    laterHidesWaiting: bool,
    firstCopyStands: bool,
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
    omits: bool,
    decides: bool,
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
    resend: true,
    resendInPlace: true,
    resendSent: true,
    resendNeeds: true,
    resendShown: true,
    coverOnlyResent: true,
    lostKeepsHeld: true,
    compareInEpoch: true,
    storesBelow: true,
    laterHidesWaiting: true,
    firstCopyStands: true,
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
    omits: false,
    decides: false,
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
    saw: Set[Seen],
    sawText: str,
    after: Set[int],
    state: str,
    epoch: int,
    version: int,
  }
  type Outcome = { id: int, result: str, at: int, version: int, time: int }
  type Server = { epoch: int, head: int, time: int, cells: str -> Known, outcomes: Set[Outcome], decided: Set[int], applied: Set[int] }
  type Written = { id: int, cell: str, text: str, at: int, version: int }
  type Copy = {
    epoch: int,
    cursor: int,
    shadow: str -> Known,
    frozen: str -> Known,
    taken: int,
    rebuildTo: int,
    written: Set[Written],
    highest: str -> Mark,
  }
  type Request = { from: str, epoch: int, commands: List[Command], number: int }
  type Reply = { to: str, epoch: int, outcomes: Set[Outcome], old: bool }
  type Page = { to: str, epoch: int, after: int, through: int, head: int, changes: Set[Shown], old: bool }
  type Text = { to: str, epoch: int, cell: str, version: int, text: str }
  type Decision = { id: int, epoch: int, applied: bool, kind: str, cell: str, text: str, base: int, wrote: bool }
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
    misled: bool,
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
  pure val UNKNOWN: Known = { version: -1, text: MISSING, at: -1 }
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
  // The versions of the digest of each purge that its client stored, by the id of the purge.
  var stored: int -> Set[int]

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

  // The versions of the digest of a purge that the client stores when it saves the purge,
  // apart from the digest that it sends, which is a hash.
  pure def digestOf(x: Command): Set[int] = x.saw.filter(d => RULES.storesBelow or home(d.cell) == LIFE).map(d => d.version)

  // What the client stored of the versions that a command names: those of the digest of a
  // purge, and the base and toBase of every other command, which it sends.
  pure def storedOf(x: Command, digests: int -> Set[int]): Set[int] = if (x.kind == "purge") digests.get(x.id) else names(x)

  pure def needs(log: List[Command], x: Command): List[Command] = on(log, x, names(x))

  pure def on(log: List[Command], x: Command, versions: Set[int]): List[Command] = log.select(y => and {
    open(y),
    y.id != x.id,
    or {
      versions.contains(y.id),
      y.kind == "create" and y.cell == home(x.cell),
      y.kind == "create" and y.cell == LIFE and (x.cell == PLACE or x.cell == KID) and x.text == "in",
    },
  })

  pure def writes(x: Command, f: str): bool = or {
    x.cell == f,
    x.kind == "create" and x.cell == KID and f == PLACE,
    x.kind == "rename" and f == other(x.cell),
    x.kind == "purge" and f == KID and x.saw.exists(d => d.cell == KID),
  }

  pure def shows(x: Command, f: str): str =
    if (x.kind == "create") (if (f == PLACE) x.text else "live")
    else if (x.kind == "purge") "purged"
    else if (x.kind == "rename") (if (f == x.cell) "off" else "on")
    else x.text

  pure def rebuilding(c: Copy): bool = c.cursor < c.rebuildTo

  // A client that lost the library has no cursor in it.
  pure def lost(c: Copy): bool = c.cursor < 0

  // The last command that does not stand over the copy on the screen. While the second copy loads,
  // these are the commands that the client made before it met the new epoch, and the first copy
  // took in what they showed.
  pure def since(c: Copy): int = if (RULES.firstCopyStands and rebuilding(c)) c.taken else 0

  // A later command of the client on the cell that the server applied, whatever version its
  // answer names, or one that it covered after a restore, whose place a later one took. The user
  // made it after the command id.
  pure def overtaken(log: List[Command], id: int, f: str): bool =
    log.select(y => and { y.id > id, writes(y, f), y.state == "applied" or y.state == "covered" }).length() > 0

  // The commands later than the command after whose values a client shows over its copy: those
  // of the outbox, and one that went again after a restore while it is put aside, because the
  // server had applied it. Neither shows over a later command of its own that the server applied.
  pure def shownOn(log: List[Command], f: str, after: int): List[Command] = log.select(x => and {
    x.id > after,
    writes(x, f),
    or {
      x.state == "new",
      x.state == "sent",
      RULES.resendShown and (x.state == "aside" or x.state == "held") and x.epoch >= 0,
    },
    not(RULES.laterHidesWaiting and overtaken(log, x.id, f)),
  })

  pure def onScreen(c: Copy): str -> Known = if (RULES.secondCopy and rebuilding(c)) c.frozen else c.shadow

  pure def saved(c: Copy, f: str): Known = {
    val copy = if (RULES.secondCopy and rebuilding(c)) { ...c.frozen.get(f), at: -1 } else c.shadow.get(f)
    val after = since(c)
    val best = c.written.filter(w => w.cell == f and w.id > after).fold(copy, (best, w) =>
      if (w.at > best.at) { version: w.version, text: w.text, at: w.at } else best
    )
    if (best.at == -1) c.frozen.get(f) else best
  }

  pure def view(c: Copy, log: List[Command], f: str): Known = {
    val pending = shownOn(log, f, since(c))
    val copy = onScreen(c)
    if (RULES.purgeHidesWaiting and purged(copy, home(f))) (if (f == home(f)) copy.get(f) else NOTHING)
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
    val name = c.cell
    val kind = c.kind
    val text = c.text
    val base = c.base
    val cell = s.cells.get(name)
    val orphan = (name == PLACE or name == KID) and text == "in" and RULES.parentMustLive and not(live(s.cells, LIFE))
    if (kind == "create")
      if (cell.version == 0 and not(orphan)) WRITES else REFUSED
    else if (kind == "purge")
      if (taken(s, c).contains(LIFE)) WRITES else REFUSED
    else if (kind == "rename")
      if (rewritten(s, c) != Set()) WRITES
      else if (fitting(s, c) == FIELDS) { applied: true, writes: false, at: cell.at, version: cell.version }
      else REFUSED
    else {
      val fits = if (RULES.baseIsId) cell.version == base else cell.at <= base
      if (not(live(s.cells, home(name))) or orphan) REFUSED
      else if (fits or not(RULES.baseCheck)) WRITES
      else if (text != "" and text == cell.text)
        if (RULES.keepEqual) { applied: true, writes: false, at: cell.at, version: cell.version } else WRITES
      else REFUSED
    }
  }

  type Work = { server: Server, ghost: Ghost, results: Set[Outcome], early: Set[int], unborn: Set[str] }

  pure def said(c: Command, result: str): Outcome = { id: c.id, result: result, at: 0, version: 0, time: 0 }

  pure def leans(c: Command, w: Work): bool = or {
    names(c).exists(v => w.early.contains(v)),
    w.unborn.contains(home(c.cell)),
    (c.cell == PLACE or c.cell == KID) and c.text == "in" and w.unborn.contains(LIFE),
  }

  pure def decideNow(w: Work, c: Command, at: int, now: int, log: List[Command]): Work = {
    val s = w.server
    val g = w.ghost
    val id = c.id
    val kind = c.kind
    val text = c.text
    val name = c.cell
    val saw = c.saw
    val cell = s.cells.get(name)
    val v = verdict(s, c)
    val gone = taken(s, c)
    val both = rewritten(s, c)
    val outcome = {
      id: id,
      result: if (v.applied) "applied" else "refused",
      at: if (v.writes) at else v.at,
      version: if (v.writes) id else v.version,
      time: now,
    }
    val cells =
      if (kind == "purge")
        CELLS.mapBy(f =>
          if (not(gone.contains(home(f)))) s.cells.get(f)
          else if (f != home(f)) NOTHING
          else if (RULES.tombstone) { version: id, text: "purged", at: at }
          else { ...NOTHING, at: at }
        )
      else if (kind == "create" and name == KID)
        s.cells.set(KID, { version: id, text: "live", at: at }).set(PLACE, { version: id, text: text, at: at })
      else if (kind == "rename")
        CELLS.mapBy(f => if (both.contains(f)) { version: id, text: shows(c, f), at: at } else s.cells.get(f))
      else s.cells.set(name, { version: id, text: if (kind == "create") "live" else text, at: at })
    val ghostly = {
      ...g,
      twice: g.twice or s.decided.contains(id),
      decisions: g.decisions.union(Set({
        id: id,
        epoch: s.epoch,
        applied: v.applied,
        kind: kind,
        cell: name,
        text: text,
        base: c.base,
        wrote: v.writes,
      })),
      order: g.order or needs(log, c).select(y => and {
        not(s.decided.contains(y.id)),
        y.stamp + W > now or not(RULES.expires),
      }).length() > 0,
      unstamped: g.unstamped or and {
        kind == "rename",
        v.applied,
        FIELDS.exists(f => cells.get(f) != { version: id, text: shows(c, f), at: at }),
      },
      rewrote: g.rewrote or and {
        kind == "rename",
        both.exists(f => and {
          s.cells.get(f).text == shows(c, f),
          not(bases(c).contains({ cell: f, version: s.cells.get(f).version })),
        }),
      },
    }
    val noted = {
      ...s,
      outcomes: s.outcomes.filter(o => o.id != id).union(Set(outcome)),
      decided: s.decided.union(Set(id)),
      applied: if (v.applied) s.applied.union(Set(id)) else s.applied,
    }
    val bared = and {
      USES.renames,
      FIELDS.exists(f => s.cells.get(f).text == "on"),
      FIELDS.forall(f => cells.get(f).text != "on"),
    }
    val takenOff = and {
      kind == "set",
      saw.contains({ cell: name, version: cell.version }),
      cell.at >= g.renamedAt,
    }
    if (not(v.writes) and gone == Set()) { ...w, server: noted, ghost: ghostly, results: w.results.union(Set(outcome)) }
    else {
      ...w,
      server: { ...noted, head: larger(s.head, at), cells: cells },
      ghost: {
        ...ghostly,
        lost: g.lost or (
          if (kind == "create") false
          else if (kind == "purge") gone.exists(r => not(versions(s.cells, r).subseteq(saw)))
          else if (kind == "rename") both.exists(f => and {
            s.cells.get(f).text != shows(c, f),
            not(saw.contains({ cell: f, version: s.cells.get(f).version })),
          })
          else and {
            text == "" or text != cell.text,
            not(saw.contains({ cell: name, version: cell.version })) or c.sawText != cell.text,
          }
        ),
        nameless: g.nameless or (bared and not(takenOff)),
        renamedAt: if (kind == "rename") at else g.renamedAt,
      },
      results: w.results.union(Set(outcome)),
    }
  }

  pure def decide(w: Work, c: Command, at: int, now: int, log: List[Command]): Work = {
    val g = w.ghost
    val results = w.results
    val stamp = c.stamp
    val known = w.server.outcomes.filter(o => o.id == c.id)
    val remembered = RULES.remember and known != Set()
    val narrow = if (RULES.fullWindow) 0 else S
    val valid = stamp <= now + S and stamp + W > now
    val late = RULES.expires and stamp + W <= now + narrow
    val ahead = RULES.early and stamp > now + S - narrow
    val chained = RULES.earlyTakesChain and leans(c, w)
    if (late and not(RULES.memoryFirst)) {
      ...w,
      results: results.union(Set(said(c, "expired"))),
      ghost: { ...g, lied: g.lied or remembered, shut: g.shut or (valid and not(remembered)) },
    }
    else if (remembered) { ...w, results: results.union(known) }
    else if (ahead or chained) {
      ...w,
      results: results.union(Set(said(c, "early"))),
      early: w.early.union(Set(c.id)),
      unborn: if (c.kind == "create") w.unborn.union(Set(c.cell)) else w.unborn,
      ghost: { ...g, shut: g.shut or (valid and not(chained)) },
    }
    else if (late) {
      ...w,
      results: results.union(Set(said(c, "expired"))),
      ghost: { ...g, shut: g.shut or valid },
    }
    else decideNow(w, c, at, now, log)
  }

  pure def handle(s: Server, g: Ghost, q: Request, now: int, log: List[Command]): Work =
    q.commands.foldl({ server: s, ghost: g, results: Set(), early: Set(), unborn: Set() }, (done, c) =>
      decide(done, c, done.server.head + 1, now, log)
    )

  pure def told(x: Command, o: Outcome, epoch: int): Command =
    if (o.result == "applied") { ...x, state: "applied", epoch: epoch, version: if (RULES.outcomeVersion) o.version else x.id }
    else if (o.result == "refused") { ...x, state: "refused", epoch: epoch, text: if (RULES.keepsRefused) x.text else "" }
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

  // A command whose place a later one took holds no text, so the client asks for it.
  pure def holdsText(x: Command): bool = x.state != "covered"

  pure def ownText(log: List[Command], k: Known, f: str): Known =
    if (k.text != MISSING or not(RULES.keepsOwnText)) k
    else { ...k, text: log.select(x => x.id == k.version and writes(x, f) and holdsText(x)).foldl(MISSING, (_, x) => shows(x, f)) }

  // While the second copy loads, a command that the page proves keeps its values, and those of a
  // command that the first copy did not take in stand over it.
  pure def pullCopy(c: Copy, log: List[Command], p: Page): Copy = {
    val read = CELLS.mapBy(f => p.changes.filter(x => x.cell == f).fold(c.shadow.get(f), (_, x) => ownText(log, x.known, f)))
    val shadow = CELLS.mapBy(f => if (f != home(f) and purged(read, home(f))) NOTHING else read.get(f))
    val goal = if (RULES.goalMoves and rebuilding(c)) p.head else c.rebuildTo
    val loads = p.through < goal
    val proofs = p.changes.map(ch => log.select(x => x.id == ch.known.version).foldl(Set(), (_, x) =>
      CELLS.filter(f => writes(x, f)).map(f => { id: ch.known.version, cell: f, text: shows(x, f), at: ch.known.at, version: ch.known.version })
    )).flatten()
    {
      ...c,
      cursor: p.through,
      rebuildTo: goal,
      shadow: shadow,
      // Nothing reads these two once the second copy is shown, and old ones would multiply the states.
      frozen: if (loads) c.frozen else Map(),
      taken: if (loads) c.taken else 0,
      highest: CELLS.mapBy(f => if (not(loads) and f != home(f) and purged(read, home(f))) UNMARKED else c.highest.get(f)),
      written:
        if (loads) c.written.union(proofs)
        else c.written.filter(w => and {
          if (RULES.keepUntilDelivered) w.at > shadow.get(w.cell).at else w.at > p.through,
          w.cell == home(w.cell) or not(RULES.purgeEndsWrites and purged(shadow, home(w.cell))),
        }),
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

  // A later command took the place of an applied one: it sets the same cell, names
  // the earlier one as its base and wrote there. Both are of one cell.
  pure def tookPlace(y: Command, x: Command): bool = and {
    x.kind == "set",
    y.kind == "set",
    y.cell == x.cell,
    y.id > x.id,
    y.base == x.id,
    x.state == "applied",
    if (RULES.coverOnlyResent) y.state == "applied" and wroteOnBase(y)
    else y.state == "applied" or y.state == "refused",
  }

  // The log of a client that meets a new epoch. Each command that it holds as applied
  // goes again, unless a later one took its place. That one goes on the base of the
  // first, and keeps what its user saw then. One in the outbox that builds on one put aside,
  // by the versions that the client stored, is held behind it, in the order of the log, so the
  // wait goes down the chain to the commands that the client made after it.
  pure def goAgain(log: List[Command], epoch: int, digests: int -> Set[int]): List[Command] = {
    val covered = ids(log.select(x => log.select(y => tookPlace(y, x)).length() > 0))
    val again = ids(log.select(x => x.state == "applied" and not(covered.contains(x.id))))
    val turned = log.foldl([], (l, x) => {
      val taken = ids(log.select(w => tookPlace(x, w)))
      val first = l.select(w => taken.contains(w.id))
      val heir =
        if (first.length() == 0) x
        else { ...x, base: first.head().base, saw: first.head().saw, sawText: first.head().sawText }
      l.append(
        if (covered.contains(x.id)) { ...heir, state: "covered", epoch: epoch }
        else if (again.contains(x.id)) { ...heir, state: if (RULES.resendSent) "sent" else "new", version: 0 }
        else x
      )
    })
    val placed =
      if (RULES.resendInPlace) turned
      else turned.select(x => not(again.contains(x.id))).concat(turned.select(x => again.contains(x.id)))
    if (not(RULES.resendNeeds)) placed
    else placed.foldl([], (l, x) => l.append(
      if (not(open(x))) x
      else {
        val away = and {
          RULES.asideTakesChain,
          x.state == "new" or x.state == "sent",
          on(l, x, storedOf(x, digests)).select(y => y.state == "aside" or y.state == "held").length() > 0,
        }
        { ...x, after: x.after.union(ids(on(placed, x, storedOf(x, digests)))), state: if (away) "held" else x.state }
      }
    ))
  }

  // The first copy takes in what the screen shows, also of the commands that wait.
  pure def restart(c: Copy, log: List[Command], s: Server, cursor: int): Copy = {
    ...c,
    epoch: s.epoch,
    cursor: cursor,
    shadow: FIRST,
    frozen: sight(c, log),
    taken: log.foldl(0, (_, x) => x.id),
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
    stored' = stored,
  }

  action keepTime = all {
    clock' = clock,
    backup' = backup,
  }

  action keepFeed = all {
    pages' = pages,
    texts' = texts,
  }

  action keepAsks = all {
    requests' = requests,
    replies' = replies,
  }

  action become(who: str, c: Copy, log: List[Command], digests: int -> Set[int]): bool = all {
    copies' = copies.set(who, c),
    logs' = logs.set(who, log),
    screens' = screens.set(who, screens.get(who).union(CELLS.map(f => { cell: f, known: view(c, log, f) }))),
    stored' = digests,
  }

  action init = all {
    server' = { epoch: 0, head: 0, time: 0, cells: FIRST, outcomes: Set(), decided: Set(), applied: Set() },
    clock' = 0,
    copies' = CLIENTS.mapBy(_ => {
      epoch: 0,
      cursor: 0,
      shadow: FIRST,
      frozen: Map(),
      taken: 0,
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
    ghost' = { restores: 0, backs: 0, twice: false, lied: false, shut: false, lost: false, order: false, deaf: false, nameless: false, unstamped: false, rewrote: false, renamedAt: 0, misled: false, decisions: Set() },
    stored' = Map(),
  }

  // A new command on a record whose creation is put aside is held behind it. Before a
  // restore no screen shows such a record. After it the first copy shows one whose
  // creation went again and was put aside.
  pure def add(c: Copy, log: List[Command], x: Command): List[Command] = {
    val added = logged(c, log, x)
    val last = added.nth(added.length() - 1)
    val away = needs(added, last).select(y => and {
      y.kind == "create",
      y.state == "aside" or y.state == "held",
    })
    if (RULES.asideTakesChain and last.state == "new" and away.length() > 0)
      added.slice(0, added.length() - 1).append({ ...last, state: "held" })
    else added
  }

  pure def logged(c: Copy, log: List[Command], x: Command): List[Command] = {
    val out = outbox(log)
    // A refused base counts for the text of a note alone.
    val unknown = log.select(y => and {
      names(x).contains(y.id),
      Set("aside", "held", "replaced", if (USES.large.contains(x.cell)) "refused" else "replaced").contains(y.state),
    }).length() > 0
    // The screen shows a waiting command on one of the cells, and the new one names another version.
    val behind = and {
      x.kind == "set" or x.kind == "rename",
      bases(x).exists(b => {
        val seen = view(c, log, b.cell).version
        seen != b.version and ids(out).contains(seen)
      }),
    }
    val pending = out.select(y => writes(y, x.cell) and (y.id == x.base or not(RULES.replaceOwnBase)))
    if ((RULES.baseIsKnown and unknown) or (USES.replace and RULES.replaceOwnBase and behind)) log.append({ ...x, state: "local" })
    else if (not(USES.replace) or x.kind != "set" or pending.length() == 0) log.append(x)
    else {
      val last = pending.nth(pending.length() - 1)
      if (last.kind != "set" or (last.state == "sent" and RULES.replaceUnsent)) log.append(x)
      else {
        val heir = { ...x, base: last.base, saw: last.saw, sawText: last.sawText }
        log.foldl([], (l, y) => l.append(if (y.id == last.id) { ...y, state: if (last.id == x.base) "replaced" else "displaced" } else y))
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
      base: if (RULES.baseIsId) base.version else base.at,
      toBase: toBase,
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
    not(lost(copies.get(who))),
    logs.get(who).length() < EDITS.get(who),
    become(who, copies.get(who), add(copies.get(who), logs.get(who), x), if (x.kind == "purge") stored.put(x.id, digestOf(x)) else stored),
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
      not(lost(copies.get(who))),
      requests.contains(request) or requests.filter(q => q.from == who).size() < IN_FLIGHT,
      requests' = requests.union(Set(request)),
      logs' = logs.set(who, logs.get(who).foldl([], (l, x) =>
        l.append(if (sent.contains(x.id) and x.state == "new" and (USES.replace or USES.aside)) { ...x, state: "sent" } else x)
      )),
      copies' = copies,
      screens' = screens,
      stored' = stored,
      replies' = replies,
      keepFeed,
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
      not(RULES.asideAfterOutbox) or outbox(log).select(y => ready.nth(n).after.contains(y.id)).length() == 0,
      post(who, ready.slice(n, n + 1)),
    }
  }

  // The client follows what it stored, the rows of need, and not what a command names: the
  // digest of a purge does not show its versions.
  pure def buildsOn(x: Command, on: Set[int]): bool =
    if (RULES.recordChain) x.after.exists(d => on.contains(d)) else names(x).exists(v => on.contains(v))

  action putAside(who: str): bool = {
    val c = copies.get(who)
    val log = logs.get(who)
    val out = outbox(log)
    all {
      USES.aside,
      not(lost(c)),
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
      )), stored),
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
    keepFeed,
    keepTime,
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
    keepFeed,
    keepClients,
    keepTime,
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
      keepFeed,
      keepClients,
      keepTime,
    }
  }

  action forget(o: Outcome): bool = all {
    USES.ticks > 0,
    now >= o.time + KEEP,
    server' = { ...server, time: now, outcomes: server.outcomes.exclude(Set(o)) },
    keepTime,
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
      become(r.to, if (fits) learnCopy(c, log, r) else c, learnt, stored),
      ghost' = {
        ...ghost,
        deaf: ghost.deaf or (fits and r.outcomes.exists(o =>
          o.result == "applied" and learnt.select(x => x.id == o.id and x.state == "expired").length() > 0
        )),
      },
      server' = server,
      keepTime,
      requests' = requests,
      keepFeed,
    }
  }

  // What the client shows of the server beside a refused text of its own. While the
  // second copy loads, the copy on the screen is of an older epoch, and the value is not
  // known. Nor is the text of a large note that has not arrived. The choice that needs it
  // waits.
  pure def compared(c: Copy, f: str): Known = {
    val k = saved(c, f)
    if (RULES.compareInEpoch and (rebuilding(c) or k.text == MISSING)) UNKNOWN else k
  }

  def canKeepTheirs(who: str, id: int): bool = {
    val c = copies.get(who)
    val refused = logs.get(who).select(x => x.id == id and x.state == "refused")
    and {
      USES.decides,
      not(lost(c)),
      refused.length() > 0,
      refused.foldl(false, (_, x) => compared(c, x.cell) != UNKNOWN),
    }
  }

  // The user keeps the version of the server beside a refused text of their own, which ends
  // the text. The ghost notes a value beside it that the history of the server lacks.
  action keepTheirs(who: str): bool = {
    val c = copies.get(who)
    val log = logs.get(who)
    all {
      USES.decides,
      log.select(x => x.state == "refused").length() > 0,
      nondet id = ids(log.select(x => x.state == "refused")).oneOf()
      val f = log.select(x => x.id == id).head().cell
      val shown = compared(c, f)
      all {
        canKeepTheirs(who, id),
        become(who, c, log.foldl([], (l, x) => l.append(if (x.id == id) { ...x, state: "dismissed" } else x)), stored),
        ghost' = {
          ...ghost,
          misled: ghost.misled or and {
            c.epoch == server.epoch,
            or {
              shown.text == MISSING,
              not(server.applied.contains(shown.version)) and shown.version != FIRST.get(f).version,
            },
          },
        },
        server' = server,
        keepTime,
        keepNetwork,
      },
    }
  }

  action readFeed(who: str): bool = {
    val mine = pages.filter(p => p.to == who)
    val page = pageFor(server, who, copies.get(who))
    all {
      copies.get(who).epoch == server.epoch,
      not(lost(copies.get(who))),
      pages' =
        if (mine.contains(page)) pages
        else if (USES.overtake and mine.size() < IN_FLIGHT) pages.exclude(mine).union(mine.map(p => { ...p, old: true })).union(Set(page))
        else pages.exclude(mine).union(Set(page)),
      keepAsks,
      texts' = texts,
      keepClients,
      keepServer,
    }
  }

  action readHeadLate(p: Page): bool = all {
    not(RULES.oneSnapshot),
    p.epoch == server.epoch,
    pages' = pages.exclude(Set(p)).union(Set({ ...p, through: server.head })),
    keepAsks,
    texts' = texts,
    keepClients,
    keepServer,
  }

  action takePage(p: Page, again: bool): bool = {
    val c = copies.get(p.to)
    val log = logs.get(p.to)
    val fits = (p.epoch == c.epoch or not(RULES.pageEpoch)) and (p.after == c.cursor or not(RULES.pageFits))
    val learnt = if (fits) pullLog(log, p) else log
    all {
      pages' = if (again) pages else pages.exclude(Set(p)),
      become(p.to, if (fits) pullCopy(c, learnt, p) else c, learnt, stored),
      keepAsks,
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
      not(lost(c)),
      c.shadow.get(f).text == MISSING,
      cell.version != 0,
      texts' = texts.filter(t => t.to != who or t.cell != f).union(Set({ to: who, epoch: server.epoch, cell: f, version: cell.version, text: cell.text })),
      keepAsks,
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
        logs.get(t.to),
        stored
      ),
      keepAsks,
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
    copies.get(who).epoch != server.epoch or lost(copies.get(who)),
    become(who, restart(copies.get(who), logs.get(who), server, 0), if (RULES.resend) goAgain(logs.get(who), server.epoch, stored) else logs.get(who), stored),
    keepServer,
    keepNetwork,
  }

  // The commands that the client held as applied, when it gives up their text.
  pure def ended(log: List[Command]): List[Command] =
    log.foldl([], (l, x) => l.append(if (x.state == "applied") { ...x, state: "ended" } else x))

  // The list of the libraries names a new epoch and leaves the library out, because the
  // restored database lacks the membership. The client loses the library, and the commands
  // that it held as applied wait with the others of the library, which it does not send.
  // A later list can name the library again, and reset then begins its copy.
  action omit(who: str): bool = all {
    USES.omits,
    copies.get(who).epoch != server.epoch,
    become(
      who,
      restart(copies.get(who), logs.get(who), server, -1),
      if (RULES.resend and RULES.lostKeepsHeld) goAgain(logs.get(who), server.epoch, stored) else ended(logs.get(who)),
      stored
    ),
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
      omit(who),
      keepTheirs(who),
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
    x.state == "displaced",
    x.state == "replaced" and server.applied.contains(x.id),
    x.state == "applied" and not(ghost.decisions.exists(d => d.id == x.id and d.applied and d.text == x.text)),
    x.state == "applied" and x.epoch == server.epoch and not(server.applied.contains(x.id)),
    x.state == "refused" and not(ghost.decisions.exists(d => d.id == x.id and not(d.applied) and d.text == x.text)),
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
  // A command of its own of the cell, later than the command id, that the client knows the
  // server applied: by the copy, by an answer, whatever version the answer names, or by its log.
  pure def newerOwn(who: str, c: Copy, log: List[Command], f: str, id: int): bool = or {
    owner(c.shadow.get(f).version) == who and c.shadow.get(f).version > id,
    c.written.exists(w => w.cell == f and owner(w.id) == who and w.id > id),
    overtaken(log, id, f),
  }

  val ownWritesStay = CLIENTS.forall(who => {
    val c = copies.get(who)
    val log = logs.get(who)
    CELLS.forall(f => {
      val seen = view(c, log, f)
      if (seen.at == 0 and log.select(x => x.id == seen.version and open(x)).length() > 0) not(newerOwn(who, c, log, f, seen.version))
      else rebuilding(c) or and {
        seen.at >= c.highest.get(f).at,
        purged(c.shadow, home(f)) or log.foldl(-1, (e, x) => if (not(writes(x, f))) e else if (open(x)) x.epoch else -1) < 0,
      }
    })
  })
  val screenStays = CLIENTS.forall(who => {
    val c = copies.get(who)
    val log = logs.get(who)
    rebuilding(c) implies CELLS.forall(f => or {
      view(c, log, f).version == c.frozen.get(f).version,
      purged(c.frozen, home(f)),
      log.select(x => x.id > c.taken and writes(x, f)).length() > 0,
    })
  })
  val purgeIsFinal = CLIENTS.forall(who => {
    val c = copies.get(who)
    val copy = onScreen(c)
    CELLS.forall(f =>
      if (f == home(f)) purged(copy, f) implies purged(sight(c, logs.get(who)), f)
      else and {
        purged(c.shadow, home(f)) implies c.shadow.get(f) == NOTHING,
        purged(copy, home(f)) implies (view(c, logs.get(who), f) == NOTHING and not(c.written.exists(w => w.cell == f and w.id > since(c)))),
      }
    )
  })
  val noOrphan = if (inside(server.cells)) live(server.cells, LIFE) else true
  val wholeFamily = if (USES.kid == "") true else purged(server.cells, KID) implies not(live(server.cells, LIFE))
  val nameStays = not(ghost.nameless)
  val renameStamps = not(ghost.unstamped)
  val ownTextStays = CLIENTS.forall(who => USES.large.forall(f => {
    val k = copies.get(who).shadow.get(f)
    logs.get(who).select(x => x.id == k.version and holdsText(x)).length() > 0 implies k.text != MISSING
  }))
  // A later applied command of the same client took the place of an applied one: the
  // server's decisions say so, whatever the client holds.
  pure def successor(decisions: Set[Decision], d: Decision): bool = decisions.exists(e => and {
    e.applied,
    e.wrote,
    e.kind == "set",
    d.kind == "set",
    e.cell == d.cell,
    e.base == d.id,
    e.id > d.id,
    owner(e.id) == owner(d.id),
  })

  val noSilentLoss = not(ghost.misled) and CLIENTS.forall(who => {
    val log = logs.get(who)
    copies.get(who).epoch == server.epoch implies ghost.decisions.forall(d => or {
      not(d.applied),
      owner(d.id) != who,
      server.applied.contains(d.id),
      log.select(x => and {
        x.id == d.id,
        or {
          x.text == d.text and (open(x) or x.state == "refused" or x.state == "expired"),
          x.state == "dismissed",
          x.state == "covered" and successor(ghost.decisions, d),
        },
      }).length() > 0,
    })
  })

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
      weakFair(send(who), (server, clock, copies, logs, screens, requests, replies, pages, texts, backup, ghost, stored)),
      weakFair(askAside(who, 0), (server, clock, copies, logs, screens, requests, replies, pages, texts, backup, ghost, stored)),
      strongFair(receiveAny(who, false, true), (server, clock, copies, logs, screens, requests, replies, pages, texts, backup, ghost, stored)),
      weakFair(hearAny(who, false), (server, clock, copies, logs, screens, requests, replies, pages, texts, backup, ghost, stored)),
      weakFair(readFeed(who), (server, clock, copies, logs, screens, requests, replies, pages, texts, backup, ghost, stored)),
      weakFair(takeAnyPage(who, false), (server, clock, copies, logs, screens, requests, replies, pages, texts, backup, ghost, stored)),
      weakFair(reset(who), (server, clock, copies, logs, screens, requests, replies, pages, texts, backup, ghost, stored)),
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
  val wentAgain = CLIENTS.exists(who => logs.get(who).select(x => open(x) and x.epoch >= 0).length() > 0)
  val againFromMemory = server.epoch > 0 and CLIENTS.exists(who => logs.get(who).select(x => and {
    x.state == "applied",
    x.epoch == server.epoch,
    ghost.decisions.exists(d => d.id == x.id),
    not(ghost.decisions.exists(d => d.id == x.id and d.epoch == server.epoch)),
  }).length() > 0)
  val againDecided = ghost.decisions.exists(d => d.applied and ghost.decisions.exists(e => e.id == d.id and e.epoch > d.epoch))
  val againRefused = CLIENTS.exists(who => logs.get(who).select(x => and {
    x.state == "refused",
    ghost.decisions.exists(d => d.id == x.id and d.applied and d.epoch < x.epoch),
  }).length() > 0)
  val ownCovered = CLIENTS.exists(who => logs.get(who).select(x => x.state == "covered").length() > 0)
  val purgeAgain = CLIENTS.exists(who => logs.get(who).select(x => and {
    x.kind == "purge",
    ghost.decisions.exists(d => d.id == x.id and d.applied and ghost.decisions.exists(e => e.id == x.id and e.epoch > d.epoch and e.applied)),
  }).length() > 0)
}
