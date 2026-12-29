// -*- mode: Bluespec; -*-
// The file of an attachment.set_file that a device sends again after a restore.
//
// Covers docs/adr/1008-restore-across-database-bucket-and-clients.md "Commands that go
// again" and docs/DESIGN.md "Files after a restore". Before the restore the server had
// applied edit 11 of the device, which set the file F on an attachment, and the device
// still keeps the bytes as an opened file. The value of the cell is a file: the digest and
// the size of its bytes, a name and a content type. The restore brings one of five backups:
// one that kept the edit and its outcome ("kept"), one from before the edit ("lacks"), one in
// which another user had set the file G after it ("later"), one in which another user had
// given F another name ("renamed"), and one in which the device had replaced F with G and set
// F again, so that its last edit took the place of both and goes again on the first base,
// with the value that the backup holds ("folded"). The bytes of the file that the backup names
// can be lost, because the bucket went back too, so the server cannot serve them.
//
// A device keeps bytes for certain only while an upload names them: making room deletes an
// opened file, and the loss of the library ends its row, after which a start of the client
// deletes it too. The model has one step for both, clean. When the device learns the new
// epoch, the edit goes again, and with REOPENS the same transaction makes the bytes an
// upload of the device again. The list can leave the library out, and the device then
// sends nothing until a later list names the library. The server answers from the outcome
// that it kept, or decides anew: on another base it is applied when the cell holds the same
// value and the bytes of F, and conflict otherwise, and on its base it needs the bytes of F,
// on this attachment or on another one of the library, or a finished upload, and is
// file_missing without them. The backup that lacks the edit can hold F on another attachment of
// the library, whose bytes the bucket kept unless it lost them. A page proves the edit whose id
// is the version of the cell.
//
// Neither the kept answer nor the page shows that the server has the bytes. With CHECKS
// the upload stays until the second copy is on the screen and the device has checked the
// attachment. A copy shown before the server applied the edit anew names the cell from before
// it, and the check then ends the upload, which the server no longer needs, because it took the
// bytes from another attachment. With OWN_CELL the upload ends when
// the copy names other bytes, with BY_BYTES by the digest and the size and not by the whole
// value, it ends when the server serves the file, and it uploads the bytes again when the
// server has lost them. Then it sends a new edit, with ON_CURRENT on the version that the copy
// holds, and with FROM_CELL with the name and the type of the copy. After file_missing it
// uploads the bytes and sends a new edit with the base and the value of the refused one. The
// answer or the page that proves a new edit after the upload shows the bytes, as for a new file,
// unless the server was restored again before the device heard it: with CROSSED each time that
// the device learns an epoch, the uploads whose edit left before it lead to the check too. With
// CONFLICT_CHECKS a conflict for the edit that went again leads to the same check, because the
// restored cell can hold the same bytes, which it lost. With KEEPS a refused edit or a refused
// upload keeps the bytes until the user decides. Another user can set a file once, G or F under
// another name with its bytes. A second restore can come while the edit that carries the upload
// waits: the database keeps all of it, the bucket loses the bytes or not, and the answers on the
// way are lost.
//
// Invariants:
// - fileKept: the device keeps the bytes of F, the server serves F on the attachment, a
//   later edit replaced F after the server had it, or the user gave it up.
// - noOverwrite: no edit of the device writes over the file of another user with another
//   value, also not another name or type.
//
// Each module after heldFileAll drops one rule and breaks an invariant. The check runs
// the traces of heldFileAll and searches every state of each module with TLC, each cut out with
// heldFile alone, because the JSON that Apalache takes holds a table for every module of the file.
//
// Not covered: the words of a PDF for the search, the 90 days after which an edit no longer goes
// again, several held attachments, a device that deleted the bytes of its own edit before it
// learned the epoch, and a file that the user chooses after the device learned the epoch.
// spec/sync.qnt has the order of the edits that go again and uploads.qnt the bucket.
module heldFile {
  const REOPENS: bool
  const CHECKS: bool
  const OWN_CELL: bool
  const BY_BYTES: bool
  const FROM_CELL: bool
  const ON_CURRENT: bool
  const CONFLICT_CHECKS: bool
  const KEEPS: bool
  const CROSSED: bool

  type File = { digest: str, size: int, name: str, kind: str }

  pure val NONE: File = { digest: "", size: 0, name: "", kind: "" }
  pure val F: File = { digest: "F", size: 1, name: "scan.pdf", kind: "application/pdf" }
  pure val RENAMED: File = { ...F, name: "Minutes.pdf", kind: "application/octet-stream" }
  pure val NAMED_LATER: File = { ...F, name: "Notes.pdf" }
  pure val G: File = { digest: "G", size: 2, name: "other.pdf", kind: "application/pdf" }
  pure val BACKUPS = Set("kept", "lacks", "later", "renamed", "folded")

  type Cell = { version: int, file: File }
  type Edit = { id: int, base: int, state: str, file: File }
  type Next = { base: int, file: File }
  type Answer = { id: int, result: str, version: int }
  type Server = { cell: Cell, missing: bool, outcomes: Set[Answer], uploaded: bool, elsewhere: bool }
  // upload: none, commanded (an edit carries it), check, post (after file_missing),
  // repair (after a check that found the bytes lost), stopped (for the user), over.
  // again: the edits that left before the epoch that the device knows.
  type Device = { learned: bool, lost: bool, shown: bool, copy: Cell, disk: bool, upload: str, edits: Set[Edit], next: Next, again: Set[int] }
  type Ghost = { superseded: bool, overwrote: bool, dismissed: bool, others: int, restored: bool }

  var server: Server
  var device: Device
  var answers: Set[Answer]
  var ghost: Ghost

  // The edit that carries the upload is the latest one, and the one that went again the first.
  pure def top(d: Device): int = d.edits.fold(0, (m, x) => if (x.id > m) x.id else m)

  pure def held(d: Device): int = d.edits.fold(99, (m, x) => if (x.id < m) x.id else m)

  // The proof of the edit does not show the bytes, because it left before the epoch that the device
  // knows. Without CROSSED only the edit that went again at the first restore counts.
  pure def wentAgain(d: Device, id: int): bool = if (CROSSED) d.again.contains(id) else id == held(d)

  // Versions from 20 on are edits of another user.
  pure def theirs(c: Cell): bool = c.version >= 20

  pure def served(s: Server): bool = s.cell.file.digest == F.digest and not(s.missing)

  pure def same(x: File, y: File): bool = if (BY_BYTES) x.digest == y.digest and x.size == y.size else x == y

  pure def decide(s: Server, e: Edit): Answer = {
    val known = s.outcomes.filter(o => o.id == e.id)
    if (known != Set()) known.fold({ id: e.id, result: "", version: 0 }, (_, o) => o)
    else if (s.cell.version != e.base) (if (served(s) and s.cell.file == e.file) { id: e.id, result: "applied", version: s.cell.version } else { id: e.id, result: "conflict", version: 0 })
    else if (served(s) or s.uploaded or s.elsewhere) { id: e.id, result: "applied", version: e.id }
    else { id: e.id, result: "missing", version: 0 }
  }

  // The server applies the edit anew and writes the cell.
  pure def writes(s: Server, e: Edit): bool = {
    val a = decide(s, e)
    a.result == "applied" and a.version == e.id and not(s.outcomes.exists(o => o.id == e.id))
  }

  pure def after(s: Server, e: Edit): Server = {
    val w = writes(s, e)
    {
      ...s,
      cell: if (w) { version: e.id, file: e.file } else s.cell,
      missing: if (w) false else s.missing,
      outcomes: s.outcomes.union(Set(decide(s, e))),
      uploaded: s.uploaded and not(w),
    }
  }

  // The proof of an edit that left before the epoch does not show the bytes. A new edit after the
  // upload is decided like the edit of a new file, so its proof does.
  pure def moved(d: Device, applied: bool): str =
    if (d.upload != "commanded" or not(applied)) d.upload else if (CHECKS and wentAgain(d, top(d))) "check" else "over"

  pure val failed: str = if (KEEPS) "stopped" else "over"

  action start(kind: str, gone: bool, shared: bool): bool = {
    val id = if (kind == "folded") 13 else 11
    all {
      server' = {
        cell:
          if (kind == "kept") { version: id, file: F }
          else if (kind == "folded") { version: 11, file: F }
          else if (kind == "later") { version: 21, file: G }
          else if (kind == "renamed") { version: 21, file: RENAMED }
          else { version: 0, file: NONE },
        missing: kind != "lacks" and gone,
        outcomes: if (kind == "lacks") Set() else Set({ id: 11, result: "applied", version: 11 }),
        uploaded: false,
        elsewhere: kind == "lacks" and shared and not(gone),
      },
      device' = {
        learned: false,
        lost: false,
        shown: true,
        copy: { version: id, file: F },
        disk: true,
        upload: "none",
        edits: Set({ id: id, base: 0, state: "applied", file: F }),
        next: { base: 0, file: NONE },
        again: Set(),
      },
      answers' = Set(),
      ghost' = { superseded: kind == "later", overwrote: false, dismissed: false, others: 0, restored: false },
    }
  }

  action init = {
    nondet kind = BACKUPS.oneOf()
    nondet gone = Set(true, false).oneOf()
    nondet shared = Set(true, false).oneOf()
    start(kind, gone, shared)
  }

  // The list of the libraries names the new epoch, and leaves the library out or not.
  action learn(lost: bool): bool = all {
    not(device.learned),
    device' = {
      ...device,
      learned: true,
      lost: lost,
      shown: false,
      edits: device.edits.map(x => if (x.state == "applied") { ...x, state: "sent" } else x),
      upload: if (REOPENS and device.upload == "none") "commanded" else device.upload,
      again: if (CROSSED) device.edits.filter(x => x.state == "applied" or x.state == "sent").map(x => x.id) else device.again,
    },
    server' = server,
    answers' = answers,
    ghost' = ghost,
  }

  // A later list names the library again, and its second copy begins.
  action rejoin: bool = all {
    device.lost,
    device' = { ...device, lost: false, shown: false },
    server' = server,
    answers' = answers,
    ghost' = ghost,
  }

  // A start of the client, or room that the device makes on its disk, deletes the bytes
  // that no upload names. Before the device learns the epoch they are an opened file.
  action clean: bool = all {
    device.learned,
    device' = { ...device, disk: device.disk and device.upload != "none" and device.upload != "over" },
    server' = server,
    answers' = answers,
    ghost' = ghost,
  }

  action send(e: Edit): bool = all {
    device.learned,
    not(device.lost),
    e.state == "sent",
    server' = after(server, e),
    answers' = answers.union(Set(decide(server, e))),
    ghost' = { ...ghost, overwrote: ghost.overwrote or (writes(server, e) and theirs(server.cell) and e.file != server.cell.file) },
    device' = device,
  }

  action hear(a: Answer, heard: bool): bool = {
    val latest = a.id == top(device)
    val e = device.edits.fold({ id: 0, base: 0, state: "", file: NONE }, (b, x) => if (x.id == a.id) x else b)
    all {
      answers' = answers.exclude(Set(a)),
      device' = if (not(heard)) device else {
        ...device,
        edits: device.edits.map(x => if (x.id == a.id and x.state == "sent") { ...x, state: if (a.result == "applied") "applied" else "ended" } else x),
        upload:
          if (not(latest) or device.upload != "commanded") device.upload
          else if (a.result == "applied") moved(device, true)
          else if (a.result == "missing") "post"
          else if (CONFLICT_CHECKS and a.id == held(device)) "check"
          else failed,
        next: if (latest and a.result == "missing") { base: e.base, file: e.file } else device.next,
      },
      server' = server,
      ghost' = ghost,
    }
  }

  // The second copy reads the cell. A page that names the id of the latest edit proves it.
  action page: bool = {
    val proves = server.cell.version == top(device) and device.edits.exists(x => x.id == top(device) and x.state == "sent")
    all {
      device.learned,
      not(device.lost),
      device' = {
        ...device,
        shown: true,
        copy: server.cell,
        edits: device.edits.map(x => if (x.id == server.cell.version and x.state == "sent") { ...x, state: "applied" } else x),
        upload: moved(device, proves),
      },
      server' = server,
      answers' = answers,
      ghost' = ghost,
    }
  }

  // The device compares the file of the copy on the screen with the bytes of the upload, and
  // asks the server for the file of the attachment. After a refusal, other bytes in the copy
  // leave the bytes to the user.
  action check: bool = {
    val refused = device.edits.exists(x => x.id == top(device) and x.state == "ended")
    val other = OWN_CELL and not(same(device.copy.file, F))
    val ends =
      if (other) (if (refused) failed else "over")
      else if (served(server)) "over"
      else if (server.cell.file == NONE or not(server.missing)) "over"
      else "repair"
    all {
      device.upload == "check",
      device.shown,
      not(device.lost),
      device' = {
        ...device,
        upload: ends,
        next: {
          base: device.copy.version,
          file: if (FROM_CELL) { ...F, name: device.copy.file.name, kind: device.copy.file.kind } else F,
        },
      },
      server' = server,
      answers' = answers,
      ghost' = ghost,
    }
  }

  // The device posts the bytes and finishes the upload in the library of the edit, then
  // makes a new edit that carries it.
  action post: bool = all {
    device.upload == "post" or device.upload == "repair",
    not(device.lost),
    device.edits.size() < 3,
    server' = { ...server, uploaded: true },
    device' = {
      ...device,
      edits: device.edits.union(Set({
        id: top(device) + 1,
        base: if (device.upload == "repair" and not(ON_CURRENT)) 0 else device.next.base,
        state: "sent",
        file: device.next.file,
      })),
      upload: "commanded",
    },
    answers' = answers,
    ghost' = ghost,
  }

  // The server will not take the upload, for a role or a limit.
  action refuse: bool = all {
    device.upload == "post" or device.upload == "repair",
    not(device.lost),
    device' = { ...device, upload: failed },
    server' = server,
    answers' = answers,
    ghost' = ghost,
  }

  // Another user sets a file on the attachment, on the version that the cell has: G, or F
  // under another name, which needs the bytes of F, so the server has them after it.
  action other(x: File): bool = all {
    ghost.others < 1,
    server' = { ...server, cell: { version: 22, file: x }, missing: false },
    ghost' = { ...ghost, others: ghost.others + 1, superseded: ghost.superseded or (server.cell.file.digest == F.digest and x.digest != F.digest) },
    device' = device,
    answers' = answers,
  }

  // The user gives up a file that the server would not take.
  action dismiss: bool = all {
    device.upload == "stopped",
    device' = { ...device, upload: "over" },
    ghost' = { ...ghost, dismissed: true },
    server' = server,
    answers' = answers,
  }

  // The server is restored again while the edit that carries the upload waits.
  action restoreAgain(lose: bool): bool = all {
    device.learned,
    not(ghost.restored),
    device.upload == "commanded",
    not(server.uploaded),
    server' = { ...server, missing: server.missing or (lose and server.cell.file.digest == F.digest), elsewhere: server.elsewhere and not(lose) },
    answers' = Set(),
    device' = { ...device, learned: false },
    ghost' = { ...ghost, restored: true },
  }

  action step = any {
    nondet lost = Set(true, false).oneOf()
    learn(lost),
    rejoin,
    clean,
    page,
    check,
    post,
    refuse,
    nondet x = Set(G, NAMED_LATER).oneOf()
    other(x),
    dismiss,
    nondet lose = Set(true, false).oneOf()
    restoreAgain(lose),
    all {
      device.edits.exists(x => x.state == "sent"),
      nondet e = device.edits.filter(x => x.state == "sent").oneOf()
      send(e),
    },
    all {
      answers != Set(),
      nondet a = answers.oneOf()
      nondet heard = Set(true, false).oneOf()
      hear(a, heard),
    },
  }

  val fileKept = or {
    device.disk,
    served(server),
    ghost.superseded,
    ghost.dismissed,
  }
  val noOverwrite = not(ghost.overwrote)
  val readable = served(server) and device.upload == "over"
}

module heldFileAll {
  import heldFile(REOPENS = true, CHECKS = true, OWN_CELL = true, BY_BYTES = true, FROM_CELL = true, ON_CURRENT = true, CONFLICT_CHECKS = true, KEEPS = true, CROSSED = true).*

  def sent: Edit = device.edits.filter(x => x.state == "sent").fold({ id: 0, base: 0, state: "", file: NONE }, (_, x) => x)

  action deliver: bool = send(sent).then(nondet a = answers.oneOf() hear(a, true))

  val holdsAll = fileKept and noOverwrite

  // The backup kept the edit and its outcome and lost the bytes, and the first list leaves the
  // library out. The upload keeps the bytes while the library is lost, at a start of the client
  // and after the kept answer. The check finds the bytes lost, and the upload and a new edit on
  // the version of the copy bring the file back.
  run keptAnswerTest =
    start("kept", true, false)
      .then(learn(true))
      .expect(device.upload == "commanded" and fileKept)
      .then(clean)
      .expect(device.disk)
      .then(rejoin)
      .then(deliver)
      .expect(device.upload == "check" and device.edits.contains({ id: 11, base: 0, state: "applied", file: F }))
      .then(clean)
      .expect(device.disk)
      .then(page)
      .then(check)
      .expect(device.upload == "repair" and device.next == { base: 11, file: F })
      .then(post)
      .expect(device.edits.contains({ id: 12, base: 11, state: "sent", file: F }) and device.disk)
      .then(deliver)
      .expect(server.cell == { version: 12, file: F } and not(server.missing) and device.upload == "over")
      .then(clean)
      .expect(readable and not(device.disk) and holdsAll)

  // The answer is lost, and the page proves the edit first.
  run pageFirstTest =
    start("kept", true, false)
      .then(learn(false))
      .then(send(sent))
      .then(nondet a = answers.oneOf() hear(a, false))
      .then(page)
      .expect(device.upload == "check" and device.edits.contains({ id: 11, base: 0, state: "applied", file: F }))
      .then(clean)
      .expect(device.disk)
      .then(check)
      .then(post)
      .then(deliver)
      .expect(readable and holdsAll)

  // The backup kept the edit and the bytes. The check finds that the server serves them, and the
  // bytes go at the next start of the client.
  run keptBytesTest =
    start("kept", false, false)
      .then(learn(false))
      .then(deliver)
      .expect(device.upload == "check")
      .then(page)
      .then(check)
      .expect(device.upload == "over" and device.disk)
      .then(clean)
      .expect(readable and not(device.disk) and holdsAll)

  // The backup lacks the edit, and the second copy is shown before the edit goes again. The
  // server answers file_missing, and the upload and a new edit with the same base bring the
  // file.
  run lackedTest =
    start("lacks", false, false)
      .then(learn(false))
      .then(clean)
      .expect(device.disk)
      .then(page)
      .then(deliver)
      .expect(device.upload == "post" and device.edits.contains({ id: 11, base: 0, state: "ended", file: F }))
      .then(post)
      .then(deliver)
      .expect(device.upload == "over" and device.copy.file == NONE)
      .then(clean)
      .expect(readable and not(device.disk) and server.cell == { version: 12, file: F } and holdsAll)

  // The same, and the server applies the new edit, but its answer and the page are lost when the
  // server is restored again with a bucket that lacks the bytes. The new edit goes again, and its
  // kept answer does not show the bytes, so the check finds them lost and the file comes back.
  run lackedAgainTest =
    start("lacks", false, false)
      .then(learn(false))
      .then(clean)
      .then(page)
      .then(deliver)
      .then(post)
      .then(send(sent))
      .then(nondet a = answers.oneOf() hear(a, false))
      .expect(server.cell == { version: 12, file: F } and device.upload == "commanded")
      .then(restoreAgain(true))
      .then(learn(false))
      .expect(device.again == Set(12))
      .then(deliver)
      .expect(device.upload == "check")
      .then(clean)
      .expect(device.disk and fileKept)
      .then(page)
      .then(check)
      .expect(device.upload == "repair" and device.next == { base: 12, file: F })
      .then(post)
      .then(deliver)
      .then(clean)
      .expect(readable and server.cell.version == 13 and not(device.disk) and holdsAll)

  // The backup lacks the edit, and another attachment of the library has the same file, whose
  // bytes the bucket kept. The second copy is shown before the edit goes again and names no file,
  // and the server applies the edit anew. The check reads that copy and ends the upload, which
  // the server does not need.
  run elsewhereTest =
    start("lacks", false, true)
      .then(learn(false))
      .then(page)
      .expect(device.shown and device.copy.file == NONE)
      .then(deliver)
      .expect(device.upload == "check" and server.cell == { version: 11, file: F })
      .then(check)
      .expect(device.upload == "over")
      .then(clean)
      .expect(readable and not(device.disk) and holdsAll)

  // The backup holds a later file of another user, whose bytes it lost. The copy names that
  // file, so the device does not set its own over it.
  run laterFileTest =
    start("later", true, false)
      .then(learn(false))
      .then(deliver)
      .then(page)
      .then(check)
      .expect(device.upload == "over" and server.cell.file == G and holdsAll)

  // Another user gave the file of the device another name and another content type, without
  // an upload, and the backup holds them and lost the bytes. The copy names the same bytes under
  // the other name, so the check asks the server and finds the bytes lost. The new edit takes the
  // name, the type and the version of the copy, so the file opens again under the name and with
  // the type of the other user.
  run renamedTest =
    start("renamed", true, false)
      .then(learn(false))
      .then(deliver)
      .expect(device.upload == "check")
      .then(page)
      .then(check)
      .expect(device.upload == "repair" and device.next == { base: 21, file: RENAMED })
      .then(post)
      .then(deliver)
      .expect(server.cell == { version: 12, file: RENAMED } and not(server.missing) and noOverwrite)
      .then(clean)
      .expect(readable and server.cell.file == RENAMED and holdsAll)

  // The device had set F, replaced it with G and set F again after the backup, and its last
  // edit goes again on the first base with the value that the backup holds without its bytes.
  // The server answers conflict. The same check finds the bytes lost, and the upload and a new
  // edit on the version of the copy bring the file back.
  run foldedTest =
    start("folded", true, false)
      .then(learn(false))
      .then(deliver)
      .expect(device.upload == "check" and device.edits.contains({ id: 13, base: 0, state: "ended", file: F }))
      .then(clean)
      .expect(device.disk)
      .then(page)
      .then(check)
      .expect(device.upload == "repair" and device.next == { base: 11, file: F })
      .then(post)
      .then(deliver)
      .expect(readable and server.cell == { version: 14, file: F } and holdsAll)

  // Another user sets a file after the restore, before the edit goes again. The edit is
  // refused, the copy names that file, and the bytes stay until the user gives the file up.
  run refusedTest =
    start("lacks", false, false)
      .then(learn(false))
      .then(other(G))
      .then(deliver)
      .expect(device.upload == "check" and device.edits.contains({ id: 11, base: 0, state: "ended", file: F }))
      .then(page)
      .then(check)
      .expect(device.upload == "stopped")
      .then(clean)
      .expect(device.disk)
      .then(dismiss)
      .then(clean)
      .expect(not(device.disk) and holdsAll)

  // The same with F under another name: the bytes match and the server serves them, so the
  // upload ends, and the refused name is the user's to decide.
  run refusedNamedTest =
    start("lacks", false, false)
      .then(learn(false))
      .then(other(NAMED_LATER))
      .then(deliver)
      .then(page)
      .then(check)
      .expect(device.upload == "over")
      .then(clean)
      .expect(readable and server.cell.file == NAMED_LATER and device.edits.contains({ id: 11, base: 0, state: "ended", file: F }) and holdsAll)

  // The server will not take the upload after file_missing. The user gives the file up, and the
  // bytes go.
  run givenUpTest =
    start("lacks", false, false)
      .then(learn(false))
      .then(deliver)
      .then(refuse)
      .expect(device.upload == "stopped")
      .then(page)
      .then(dismiss)
      .then(clean)
      .expect(not(device.disk) and holdsAll)

  // A restore takes the group back to before the user joined, and before the user attached F to
  // an empty attachment. The first list leaves the library out. The upload waits with the
  // library.
  run lostLibraryTest =
    start("lacks", false, false)
      .then(learn(true))
      .then(clean)
      .expect(device.disk)
      .then(rejoin)
      .then(deliver)
      .then(post)
      .then(deliver)
      .then(clean)
      .expect(readable and not(device.disk) and holdsAll)
}

// No upload names the bytes of the edit that goes again.
module heldFileNoReopen {
  import heldFile(REOPENS = false, CHECKS = true, OWN_CELL = true, BY_BYTES = true, FROM_CELL = true, ON_CURRENT = true, CONFLICT_CHECKS = true, KEEPS = true, CROSSED = true).*
}

// The answer or the page ends the upload, as for an edit that did not go again.
module heldFileProofEndsUpload {
  import heldFile(REOPENS = true, CHECKS = false, OWN_CELL = true, BY_BYTES = true, FROM_CELL = true, ON_CURRENT = true, CONFLICT_CHECKS = true, KEEPS = true, CROSSED = true).*
}

// The device asks only the server, so it sets its file over a lost file of another user.
module heldFileAnyCell {
  import heldFile(REOPENS = true, CHECKS = true, OWN_CELL = false, BY_BYTES = true, FROM_CELL = true, ON_CURRENT = true, CONFLICT_CHECKS = true, KEEPS = true, CROSSED = true).*
}

// The device compares the whole value, so a new name ends the upload of bytes that are lost.
module heldFileWholeValue {
  import heldFile(REOPENS = true, CHECKS = true, OWN_CELL = true, BY_BYTES = false, FROM_CELL = true, ON_CURRENT = true, CONFLICT_CHECKS = true, KEEPS = true, CROSSED = true).*
}

// The new edit carries the name and the type of the device, over those of another user.
module heldFileOwnName {
  import heldFile(REOPENS = true, CHECKS = true, OWN_CELL = true, BY_BYTES = true, FROM_CELL = false, ON_CURRENT = true, CONFLICT_CHECKS = true, KEEPS = true, CROSSED = true).*
}

// A refused edit ends the upload.
module heldFileDropsRefused {
  import heldFile(REOPENS = true, CHECKS = true, OWN_CELL = true, BY_BYTES = true, FROM_CELL = true, ON_CURRENT = true, CONFLICT_CHECKS = true, KEEPS = false, CROSSED = true).*
}

// Only the edit that went again at the first restore leads to the check, so the proof of a new
// edit that crossed a second restore ends the upload of bytes that the bucket lost.
module heldFileCrossedEnds {
  import heldFile(REOPENS = true, CHECKS = true, OWN_CELL = true, BY_BYTES = true, FROM_CELL = true, ON_CURRENT = true, CONFLICT_CHECKS = true, KEEPS = true, CROSSED = false).*
}
