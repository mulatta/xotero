// -*- mode: Bluespec; -*-
// Upload registration and object retirement with objects shared by MD5.
//
// Covers the design in docs/adr/0007-bucket-verified-uploads.md and
// docs/DESIGN.md "Attachments": the bucket key is the MD5 of the bytes, and every attachment with those bytes shares one object.
// Clients authorize, POST under a policy (late, repeated or never) and
// register. Registration sends one HEAD. Attachments lose their file rows.
// The pending cleanup removes uploads that were never registered and queues
// their keys.
//
// The collector takes a retirement row whose wait has passed. In one step it
// rechecks that no file row and no pending upload names the key and commits
// the mark Deleting with its quiet time and a fresh token. Then it sends the
// delete, holding no lock. Up to RUNS collector runs await answers at once,
// and more than one of them may mark the same key. A sent delete can take
// effect until DELETE_LIFE after it is sent. A definite answer changes the row
// only while the row carries the token of its send, and then clears the mark
// once no earlier sent delete can still take effect: a deleted key loses its
// row, a refused one is queued for a later run. An answer whose token is gone
// changes nothing. A lost answer, or a collector that dies after sending,
// leaves the mark, and its delete can still reach the bucket. A later run
// retries the key. An authorization answers exists only for a key that a file
// row names. It answers retry later while the mark stands and its quiet time
// has not passed, whether or not a collector still awaits an answer. For a
// queued key, and for a mark whose quiet time has passed, it removes the row
// and issues an upload, without asking the bucket. Time is a small counter. It
// passes while answers are outstanding, but not while the collector has due
// work. A token is the smallest number that no outstanding send carries. Only
// those tokens are ever compared, so this behaves as a fresh token does.
//
// Invariants:
// - filesNameStoredObjects: every file row names an object in the bucket.
// - registrationsKept: no delete, early or late, removes an object that a
//   file row names.
// - uploadsKept: no delete removes an object that a pending upload names.
// - orphansAreQueued: an object that no file row and no pending upload names
//   has a retirement row. It holds where the bucket ends a POST in time.
// - orphansAreFound: the same, each time that time has passed and after a
//   restore. It holds where nothing ends a POST.
// - retryLaterOnlyWhileDeleting: retry later is answered only for a key whose
//   mark stands and whose quiet time has not passed, so no answer depends on
//   when the collector runs again.
// - filesBacked: an attach takes its file from a row of its own library that no
//   restore lost, or uses up an upload of its own library whose own POST landed,
//   and which is finished, unexpired and of the same key.
// - librariesApart: no step of one library, such as a purge, a replacement or
//   the cleanup of an upload, makes a file of another library unattachable.
//
// Temporal property markClears: a mark is cleared, or time reaches MAX_TIME.
// It assumes that time passes and the collector takes each key when either
// is possible infinitely often, that a sent delete ends in a definite answer
// unless the collector loses it, that due work is done, and that answers are
// lost only finitely often.
//
// The constants are the design choices. The check runs the invariants on
// uploadsDeleteMark, two collector runs at once on one key, and the
// invariants with markClears on uploadsDeleteMarkTwoKeys, one run at a time
// on two keys. Two runs on one key are the smallest instance in which a stale
// answer meets a newer mark. Larger instances take longer and are run by hand
// with quint verify --backend=tlc on one instance alone: markClears on
// uploadsDeleteMark, and the invariants on uploadsDeleteMarkTwoKeysTwoRuns.
// Each took about three minutes when measured. The invariants on
// uploadsAttachTwoKeys, where an attachment can get another file, are run by
// hand too. markClears on
// uploadsDeleteMarkTwoKeysTwoRuns did not finish in eleven minutes.
// Each other module changes one choice of uploadsDeleteMark and breaks an
// invariant. It has two uploads, except uploadsNoRecheck, whose
// counterexample needs three.
//
// In the next generation a POST can land at any later time, also after a
// restore. Only the server ends an upload: Finish is refused once the upload
// is over. An object that lands after that is an orphan without a retirement
// row. The collector sweeps the bucket and queues it. A sweep is due work, so
// it runs before time passes again.
//
// Each attachment belongs to a library, and an upload to the library of its
// attachment. A key is the same object in every library, and the collector
// counts the rows of all of them. In the next generation
// Present and the command look only at the rows of their own library, and the
// command takes only a finished upload of its own library. The bucket keeps
// the upload whose POST wrote a key last, as the form's field
// x-amz-meta-xotero-upload does, and Finish takes only an object that the
// upload's own POST wrote. Finish answers a finished upload again until it
// expires, without looking at the bucket. The first generation answers exists
// from any row.
//
// Not covered: accounts, objects that another database wrote, permissions,
// preconditions on the file version, MD5 collisions, the PDF delta path, and
// time that passes between the commit of the mark and the send of the delete.
//
// Update this model, and run checks.<system>.quint-uploads, before changing how
// xotero names, registers, cleans up or retires stored objects.
module steps {
  // The next generation of the protocol, docs/adr/1004, 1008 and 1010. The first
  // field turns it on, and with it the assumption that nothing ends a POST
  // before time does. Each other one is a rule that a variant drops. The two
  // of an authorization that takes a mark hold in both generations.
  type Next = {
    attach: bool,
    takesQuiet: bool,
    dropsTaken: bool,
    finishedCounts: bool,
    looksAtAttach: bool,
    looksInLibrary: bool,
    provesPost: bool,
    restores: int,
    waitsForDeletes: bool,
    dropsUploads: bool,
    marksMissing: bool,
    queuesUnnamed: bool,
    sweeps: bool,
  }
  pure val NOW: Next = {
    attach: false,
    takesQuiet: true,
    dropsTaken: true,
    finishedCounts: true,
    looksAtAttach: true,
    looksInLibrary: true,
    provesPost: true,
    restores: 0,
    waitsForDeletes: true,
    dropsUploads: true,
    marksMissing: true,
    queuesUnnamed: true,
    sweeps: false,
  }
  pure val NEXT: Next = { ...NOW, attach: true, sweeps: true }
}

module uploads {
  import steps.*

  const EXISTS_BY_HEAD: bool
  const PENDING_IS_REFERENCE: bool
  const CLEANUP_THROUGH_QUEUE: bool
  const RETIREMENT_WAIT: int
  const MARK: bool
  const RECHECK: bool
  const WAIT_FOR_SENT: bool
  const REFUSE_DELETING: bool
  const QUEUED_EXISTS: bool
  const TOKEN: bool
  const RUNS: int
  const MD5S: Set[str]
  const LIBRARIES: Att -> Lib
  const UPLOADS: Set[str]
  const STEPS: Next

  type Att = str
  type Lib = str
  type Md5 = str
  type Upload = str
  type RetirementState = Queued | Deleting
  type Retirement = { state: RetirementState, notBefore: int, quiet: int, mark: int }
  type PendingState = Authorized | Uploaded | Finished | Purging
  type Pending = { att: Att, md5: Md5, state: PendingState, expires: int, purge: bool, posted: bool }
  type Policy = { md5: Md5, expires: int }
  type Post = { upload: Upload, deadline: int }
  type Deletion = { md5: Md5, deadline: int }
  type Request = { att: Att, md5: Md5 }
  type Sending = { md5: Md5, earlier: int, deadline: int, mark: int }
  type State = {
    now: int,
    bucket: Set[Md5],
    files: Att -> Md5,
    pending: Upload -> Pending,
    policies: Upload -> Policy,
    used: Set[Upload],
    retirements: Md5 -> Retirement,
    posts: Set[Post],
    deletions: Set[Deletion],
    sending: Set[Sending],
    scanned: Set[Md5],
    lookups: Upload -> Request,
    missing: Set[Att],
    told: Set[Md5],
    wrote: Md5 -> Upload,
    backup: Set[Saved],
    restored: int,
  }
  type Saved = { files: Att -> Md5, pending: Upload -> Pending, retirements: Md5 -> Retirement, missing: Set[Att] }
  type Action =
    | Start
    | Tick
    | Authorization
    | Reupload
    | ExistsAnswer
    | RetryLater
    | Lookup
    | PostStarted
    | PostLanded
    | PostDropped
    | Head
    | Registration
    | FileRemoval
    | PendingCleanup
    | PendingPurge
    | Scan
    | Release
    | DeletionSent
    | DeletionAnswered
    | DeletionRefused
    | AnswerLost
    | StaleDeletion
    | DeletionDropped
    | Sweep
    | Finish
    | Present
    | Attachment
    | FileMissing
    | Backup
    | Restore
  type Event = { kind: Action, md5: Md5, late: bool, lib: Lib, backed: bool }
  type History = { lostRegistration: bool, lostUpload: bool, unbacked: bool, crossed: bool }

  pure val ATTS: Set[Att] = LIBRARIES.keys()
  pure val POLICY: int = 1
  pure val BODY: int = 1
  pure val MARGIN: int = 1
  pure val DELETE_LIFE: int = 1
  pure val KEEP: int = 2
  pure val MAX_TIME: int = 5

  var state: State
  var history: History
  var event: Event

  pure def without(m: Att -> Md5, a: Att): Att -> Md5 =
    m.keys().exclude(Set(a)).mapBy(x => m.get(x))

  pure def withoutUpload(m: Upload -> Pending, u: Upload): Upload -> Pending =
    m.keys().exclude(Set(u)).mapBy(x => m.get(x))

  pure def withoutLookup(m: Upload -> Request, u: Upload): Upload -> Request =
    m.keys().exclude(Set(u)).mapBy(x => m.get(x))

  pure def withoutRetirement(m: Md5 -> Retirement, k: Md5): Md5 -> Retirement =
    m.keys().exclude(Set(k)).mapBy(x => m.get(x))

  pure def later(x: int, y: int): int = if (x > y) x else y

  pure def fileNames(s: State, k: Md5): bool =
    s.files.keys().exists(a => not(s.missing.contains(a)) and s.files.get(a) == k)

  pure def pendingNames(s: State, k: Md5, except: Set[Upload]): bool =
    s.pending.keys().exists(u => and {
      not(except.contains(u)),
      s.pending.get(u).md5 == k,
      STEPS.finishedCounts or s.pending.get(u).state != Finished,
    })

  pure def rowIn(s: State, l: Lib, k: Md5): bool =
    s.files.keys().exists(a => and { LIBRARIES.get(a) == l, not(s.missing.contains(a)), s.files.get(a) == k })

  pure def holds(s: State, a: Att, k: Md5): bool =
    if (STEPS.looksInLibrary) rowIn(s, LIBRARIES.get(a), k) else fileNames(s, k)

  pure def readyFor(s: State, a: Att, k: Md5): Set[Upload] = s.pending.keys().filter(u => {
    val p = s.pending.get(u)
    and { p.md5 == k, p.state == Finished, s.now < p.expires, LIBRARIES.get(p.att) == LIBRARIES.get(a) }
  })

  pure def backs(s: State, u: Upload, a: Att, k: Md5): bool = {
    val p = s.pending.get(u)
    and { p.posted, p.md5 == k, p.state == Finished, s.now < p.expires, LIBRARIES.get(p.att) == LIBRARIES.get(a) }
  }

  pure def trusts(s: State, a: Att, k: Md5): bool = holds(s, a, k) or (not(STEPS.looksAtAttach) and s.told.contains(k))

  pure def takes(s: State, a: Att, k: Md5): bool = trusts(s, a, k) or readyFor(s, a, k) != Set()

  pure def proven(s: State, u: Upload): bool = {
    val k = s.pending.get(u).md5
    s.bucket.contains(k) and (STEPS.provesPost implies (s.wrote.keys().contains(k) and s.wrote.get(k) == u))
  }

  pure def referenced(s: State, k: Md5): bool = fileNames(s, k) or (PENDING_IS_REFERENCE and pendingNames(s, k, Set()))

  pure def orphan(s: State, k: Md5): bool = and {
    s.bucket.contains(k),
    not(s.files.keys().exists(a => s.files.get(a) == k)),
    not(s.pending.keys().exists(u => s.pending.get(u).md5 == k)),
  }

  pure def unqueued(s: State, k: Md5): bool = orphan(s, k) and not(s.retirements.keys().contains(k))

  pure def inState(s: State, k: Md5, st: RetirementState): bool =
    s.retirements.keys().contains(k) and s.retirements.get(k).state == st

  pure def guarded(s: State, k: Md5): bool = and {
    REFUSE_DELETING,
    inState(s, k, Deleting),
    STEPS.takesQuiet implies s.now <= s.retirements.get(k).quiet,
  }

  pure def taken(s: State, k: Md5): Md5 -> Retirement =
    if (inState(s, k, Deleting) and not(STEPS.dropsTaken)) s.retirements else withoutRetirement(s.retirements, k)

  pure def queued(notBefore: int): Retirement = { state: Queued, notBefore: notBefore, quiet: -1, mark: 0 }

  pure def retire(s: State, k: Md5): State = {
    val due = s.now + RETIREMENT_WAIT
    if (not(s.retirements.keys().contains(k)))
      { ...s, retirements: s.retirements.put(k, queued(due)) }
    else if (inState(s, k, Queued))
      { ...s, retirements: s.retirements.set(k, queued(later(s.retirements.get(k).notBefore, due))) }
    else s
  }

  pure def setFile(s: State, a: Att, k: Md5): State = {
    val after = { ...s, files: s.files.put(a, k), missing: s.missing.exclude(Set(a)) }
    if (s.files.keys().contains(a) and s.files.get(a) != k) retire(after, s.files.get(a)) else after
  }

  pure def transfer(s: State, u: Upload, a: Att, k: Md5): State = {
    ...s,
    used: s.used.union(Set(u)),
    pending: s.pending.put(u, { att: a, md5: k, state: Authorized, expires: s.now + POLICY, purge: false, posted: false }),
    policies: s.policies.put(u, { md5: k, expires: s.now + POLICY }),
  }

  pure def valid(s: State, p: Pending): bool = s.now < p.expires + BODY

  pure def cutoff(p: Pending): int = if (p.state == Finished) p.expires else p.expires + BODY + MARGIN

  pure def fresh(s: State): int =
    1.to(RUNS).fold(RUNS + 1, (best, t) => if (t < best and not(s.sending.exists(r => r.mark == t))) t else best)

  pure def takeable(s: State, k: Md5): bool = and {
    s.sending.size() < RUNS,
    s.retirements.keys().contains(k),
    inState(s, k, Queued) implies s.retirements.get(k).notBefore <= s.now,
  }

  pure def collectable(s: State, k: Md5): bool = and {
    takeable(s, k),
    inState(s, k, Deleting) implies s.now > s.retirements.get(k).quiet,
    RECHECK or not(referenced(s, k)),
  }

  pure def due(s: State): bool = or {
    s.posts.exists(p => p.deadline <= s.now),
    s.deletions.exists(d => d.deadline <= s.now),
    MD5S.exists(k => collectable(s, k)),
    STEPS.sweeps and MD5S.exists(k => unqueued(s, k)),
    s.pending.keys().exists(u => s.now >= cutoff(s.pending.get(u))),
  }

  pure def removes(s: State, after: State, k: Md5): bool = s.bucket.contains(k) and not(after.bucket.contains(k))

  pure def record(h: History, s: State, after: State, e: Event): History = {
    lostRegistration: h.lostRegistration or MD5S.exists(k => removes(s, after, k) and fileNames(s, k)),
    lostUpload: h.lostUpload or MD5S.exists(k => removes(s, after, k) and pendingNames(s, k, Set())),
    unbacked: h.unbacked or (e.kind == Attachment and not(e.backed)),
    crossed: h.crossed or ATTS.exists(b => and {
      e.lib != "",
      LIBRARIES.get(b) != e.lib,
      MD5S.exists(k => takes(s, b, k) and not(takes(after, b, k))),
    }),
  }

  pure def note(kind: Action, k: Md5): Event = { kind: kind, md5: k, late: false, lib: "", backed: true }

  pure def noteIn(kind: Action, k: Md5, a: Att): Event = { ...note(kind, k), lib: LIBRARIES.get(a) }

  action apply(after: State, e: Event): bool = all {
    state' = after,
    history' = record(history, state, after, e),
    event' = e,
  }

  action init = all {
    state' = {
      now: 0,
      bucket: Set(),
      files: Map(),
      pending: Map(),
      policies: Map(),
      used: Set(),
      retirements: Map(),
      posts: Set(),
      deletions: Set(),
      sending: Set(),
      scanned: Set(),
      lookups: Map(),
      missing: Set(),
      told: Set(),
      wrote: Map(),
      backup: Set(),
      restored: 0,
    },
    history' = { lostRegistration: false, lostUpload: false, unbacked: false, crossed: false },
    event' = note(Start, ""),
  }

  action tick = all {
    state.now < MAX_TIME,
    not(due(state)),
    apply({ ...state, now: state.now + 1 }, note(Tick, "")),
  }

  action refuse(s: State, u: Upload, k: Md5): bool = apply({ ...s, used: s.used.union(Set(u)) }, note(RetryLater, k))

  action answerExists(s: State, u: Upload, a: Att, k: Md5): bool =
    if (guarded(s, k))
      refuse(s, u, k)
    else {
      val kept = if (fileNames(s, k)) s.retirements else withoutRetirement(s.retirements, k)
      apply({ ...setFile({ ...s, retirements: kept }, a, k), used: s.used.union(Set(u)) }, note(ExistsAnswer, k))
    }

  action authorize(u: Upload, a: Att, k: Md5): bool = all {
    not(state.used.contains(u)),
    if (STEPS.attach and holds(state, a, k))
      apply({ ...state, told: state.told.union(Set(k)) }, noteIn(Present, k, a))
    else if (EXISTS_BY_HEAD and state.bucket.contains(k))
      apply(
        { ...state, used: state.used.union(Set(u)), lookups: state.lookups.put(u, { att: a, md5: k }) },
        note(Lookup, k),
      )
    else if (not(STEPS.attach) and (fileNames(state, k) or (QUEUED_EXISTS and inState(state, k, Queued))))
      answerExists(state, u, a, k)
    else if (guarded(state, k))
      refuse(state, u, k)
    else if (state.retirements.keys().contains(k))
      apply(transfer({ ...state, retirements: taken(state, k) }, u, a, k), noteIn(Reupload, k, a))
    else
      apply(transfer(state, u, a, k), noteIn(Authorization, k, a)),
  }

  action commitLookup(u: Upload): bool = all {
    state.lookups.keys().contains(u),
    val r = state.lookups.get(u)
    answerExists({ ...state, lookups: withoutLookup(state.lookups, u) }, u, r.att, r.md5),
  }

  pure def ends(now: int): int = if (STEPS.attach) MAX_TIME + 1 else now + BODY

  action startPost(u: Upload): bool = all {
    state.policies.keys().contains(u),
    state.now < state.policies.get(u).expires,
    not(state.posts.exists(p => p.upload == u)),
    apply(
      { ...state, posts: state.posts.union(Set({ upload: u, deadline: ends(state.now) })) },
      note(PostStarted, state.policies.get(u).md5),
    ),
  }

  pure def wrotePost(s: State, u: Upload, k: Md5): State =
    if (not(STEPS.attach)) s
    else if (s.pending.keys().contains(u))
      { ...s, wrote: s.wrote.put(k, u), pending: s.pending.set(u, { ...s.pending.get(u), posted: true }) }
    else { ...s, wrote: s.wrote.put(k, u) }

  action landPost(p: Post): bool = {
    val policy = state.policies.get(p.upload)
    apply(
      wrotePost({ ...state, posts: state.posts.exclude(Set(p)), bucket: state.bucket.union(Set(policy.md5)) }, p.upload, policy.md5),
      { ...note(PostLanded, policy.md5), late: state.now >= policy.expires },
    )
  }

  action dropPost(p: Post): bool =
    apply({ ...state, posts: state.posts.exclude(Set(p)) }, note(PostDropped, state.policies.get(p.upload).md5))

  action checkHead(u: Upload): bool = all {
    not(STEPS.attach),
    state.pending.keys().contains(u),
    val p = state.pending.get(u)
    all {
      p.state == Authorized,
      valid(state, p),
      state.bucket.contains(p.md5),
      apply({ ...state, pending: state.pending.set(u, { ...p, state: Uploaded }) }, note(Head, p.md5)),
    },
  }

  action finish(u: Upload): bool = all {
    STEPS.attach,
    state.pending.keys().contains(u),
    val p = state.pending.get(u)
    if (p.state == Finished)
      all { state.now < p.expires, apply(state, noteIn(Finish, p.md5, p.att)) }
    else
      all {
        p.state == Authorized,
        valid(state, p),
        proven(state, u),
        apply(
          { ...state, pending: state.pending.set(u, { ...p, state: Finished, expires: later(cutoff(p), state.now + KEEP) }) },
          noteIn(Finish, p.md5, p.att),
        ),
      },
  }

  action attach(a: Att, k: Md5): bool = {
    val ready = readyFor(state, a, k)
    val here = rowIn(state, LIBRARIES.get(a), k)
    all {
      STEPS.attach,
      state.now < MAX_TIME,
      if (trusts(state, a, k))
        apply(setFile(state, a, k), { ...noteIn(Attachment, k, a), backed: here })
      else if (ready != Set()) {
        nondet u = ready.oneOf()
        apply(
          { ...setFile(state, a, k), pending: withoutUpload(state.pending, u) },
          { ...noteIn(Attachment, k, a), backed: backs(state, u, a, k) },
        )
      } else
        apply(state, noteIn(FileMissing, k, a)),
    }
  }

  action save = all {
    state.restored < STEPS.restores,
    state.backup == Set(),
    apply(
      { ...state, backup: Set({ files: state.files, pending: state.pending, retirements: state.retirements, missing: state.missing }) },
      note(Backup, ""),
    ),
  }

  action restore = all {
    state.backup != Set(),
    STEPS.waitsForDeletes implies (state.sending == Set() and state.deletions == Set()),
    nondet old = state.backup.oneOf()
    val lost = old.files.keys().filter(a => not(state.bucket.contains(old.files.get(a))))
    val named = old.files.keys().exclude(lost).map(a => old.files.get(a))
    val due = state.now + POLICY + BODY + MARGIN
    val again = old.retirements.keys().union(if (STEPS.queuesUnnamed) state.bucket.exclude(named) else Set())
    apply(
      {
        ...state,
        files: old.files,
        missing: if (STEPS.marksMissing) lost else old.missing,
        pending: if (STEPS.dropsUploads) Map() else old.pending,
        retirements: again.mapBy(_ => queued(due)),
        deletions: state.deletions.union(state.sending.map(r => { md5: r.md5, deadline: r.deadline })),
        sending: Set(),
        scanned: Set(),
        lookups: Map(),
        told: Set(),
        backup: Set(),
        restored: state.restored + 1,
      },
      note(Restore, ""),
    ),
  }

  action register(u: Upload): bool = all {
    state.pending.keys().contains(u),
    val p = state.pending.get(u)
    all {
      valid(state, p),
      p.state == Uploaded,
      apply(
        { ...setFile(state, p.att, p.md5), pending: withoutUpload(state.pending, u) },
        note(Registration, p.md5),
      ),
    },
  }

  action removeFile(a: Att): bool = all {
    state.files.keys().contains(a),
    apply(retire({ ...state, files: without(state.files, a) }, state.files.get(a)), noteIn(FileRemoval, state.files.get(a), a)),
  }

  action cleanupPending(u: Upload): bool = all {
    state.pending.keys().contains(u),
    val p = state.pending.get(u)
    all {
      state.now >= cutoff(p),
      p.state != Purging,
      if (CLEANUP_THROUGH_QUEUE)
        apply(retire({ ...state, pending: withoutUpload(state.pending, u) }, p.md5), noteIn(PendingCleanup, p.md5, p.att))
      else {
        val purge = not(fileNames(state, p.md5)) and not(pendingNames(state, p.md5, Set(u)))
        apply(
          { ...state, pending: state.pending.set(u, { ...p, state: Purging, purge: purge }) },
          noteIn(PendingCleanup, p.md5, p.att),
        )
      },
    },
  }

  action purgePending(u: Upload): bool = all {
    state.pending.keys().contains(u),
    val p = state.pending.get(u)
    all {
      p.state == Purging,
      apply(
        {
          ...state,
          pending: withoutUpload(state.pending, u),
          bucket: if (p.purge) state.bucket.exclude(Set(p.md5)) else state.bucket,
        },
        note(PendingPurge, p.md5),
      ),
    },
  }

  action scan(k: Md5): bool = all {
    not(RECHECK),
    not(state.scanned.contains(k)),
    takeable(state, k),
    not(referenced(state, k)),
    apply({ ...state, scanned: state.scanned.union(Set(k)) }, note(Scan, k)),
  }

  action collect(k: Md5): bool = all {
    takeable(state, k),
    RECHECK or state.scanned.contains(k),
    val after = { ...state, scanned: state.scanned.exclude(Set(k)) }
    if (RECHECK and referenced(state, k))
      apply({ ...after, retirements: withoutRetirement(state.retirements, k) }, note(Release, k))
    else {
      val earlier = if (inState(state, k, Deleting)) state.retirements.get(k).quiet else -1
      val sent = { md5: k, earlier: earlier, deadline: state.now + DELETE_LIFE, mark: fresh(state) }
      val mark = { state: Deleting, notBefore: 0, quiet: later(earlier, sent.deadline), mark: sent.mark }
      apply(
        {
          ...after,
          retirements: if (MARK) state.retirements.set(k, mark) else state.retirements,
          sending: state.sending.union(Set(sent)),
        },
        note(DeletionSent, k),
      )
    },
  }

  action sweep(k: Md5): bool = all {
    STEPS.sweeps,
    unqueued(state, k),
    apply(retire(state, k), note(Sweep, k)),
  }

  pure def settle(s: State, r: Sending, deleted: bool): State = {
    val k = r.md5
    val own = not(TOKEN) or (inState(s, k, Deleting) and s.retirements.get(k).mark == r.mark)
    val clear = not(WAIT_FOR_SENT) or s.now > r.earlier
    val retirements =
      if (not(s.retirements.keys().contains(k)) or not(own)) s.retirements
      else if (clear and deleted) withoutRetirement(s.retirements, k)
      else if (clear) s.retirements.set(k, queued(s.now + 1))
      else s.retirements.set(k, { state: Deleting, notBefore: 0, quiet: r.earlier, mark: r.mark })
    { ...s, retirements: retirements, sending: s.sending.exclude(Set(r)) }
  }

  action answerDeleted(r: Sending): bool = all {
    state.now <= r.deadline,
    apply(settle({ ...state, bucket: state.bucket.exclude(Set(r.md5)) }, r, true), note(DeletionAnswered, r.md5)),
  }

  action answerRefused(r: Sending): bool = apply(settle(state, r, false), note(DeletionRefused, r.md5))

  action loseAnswer(r: Sending): bool = {
    val alive = if (state.now <= r.deadline) Set({ md5: r.md5, deadline: r.deadline }) else Set()
    apply(
      { ...state, deletions: state.deletions.union(alive), sending: state.sending.exclude(Set(r)) },
      note(AnswerLost, r.md5),
    )
  }

  action landDeletion(d: Deletion): bool =
    apply(
      { ...state, deletions: state.deletions.exclude(Set(d)), bucket: state.bucket.exclude(Set(d.md5)) },
      note(StaleDeletion, d.md5),
    )

  action dropDeletion(d: Deletion): bool =
    apply({ ...state, deletions: state.deletions.exclude(Set(d)) }, note(DeletionDropped, d.md5))

  action step = any {
    tick,
    save,
    restore,
    all {
      state.sending != Set(),
      nondet r = state.sending.oneOf()
      any { answerDeleted(r), answerRefused(r), loseAnswer(r) },
    },
    nondet u = UPLOADS.oneOf()
    nondet a = ATTS.oneOf()
    nondet k = MD5S.oneOf()
    any {
      authorize(u, a, k),
      commitLookup(u),
      startPost(u),
      checkHead(u),
      register(u),
      finish(u),
      attach(a, k),
      cleanupPending(u),
      purgePending(u),
      removeFile(a),
      scan(k),
      collect(k),
      sweep(k),
    },
    all {
      state.posts != Set(),
      nondet p = state.posts.oneOf()
      any { landPost(p), dropPost(p) },
    },
    all {
      state.deletions != Set(),
      nondet d = state.deletions.oneOf()
      any { landDeletion(d), dropDeletion(d) },
    },
  }

  val filesNameStoredObjects = state.files.keys().forall(a =>
    state.missing.contains(a) or state.bucket.contains(state.files.get(a))
  )
  val registrationsKept = not(history.lostRegistration)
  val filesBacked = not(history.unbacked)
  val librariesApart = not(history.crossed)
  val uploadsKept = not(history.lostUpload)
  val orphansAreQueued = MD5S.forall(k => not(unqueued(state, k)))
  val orphansAreFound = (event.kind == Tick or event.kind == Restore) implies orphansAreQueued
  val retryLaterOnlyWhileDeleting =
    event.kind == RetryLater implies and {
      inState(state, event.md5, Deleting),
      state.now <= state.retirements.get(event.md5).quiet,
    }

  action answerDefinitely = all {
    state.sending != Set(),
    nondet r = state.sending.oneOf()
    any { answerDeleted(r), answerRefused(r) },
  }
  action cleanupAny = nondet u = UPLOADS.oneOf() cleanupPending(u)
  action resolvePost = all {
    state.posts != Set(),
    nondet p = state.posts.oneOf()
    any { landPost(p), dropPost(p) },
  }
  action resolveDeletion = all {
    state.deletions != Set(),
    nondet d = state.deletions.oneOf()
    any { landDeletion(d), dropDeletion(d) },
  }
  temporal markClears = and {
    strongFair(tick, (state, history, event)),
    MD5S.forall(k => strongFair(collect(k), (state, history, event))),
    weakFair(answerDefinitely, (state, history, event)),
    weakFair(resolveDeletion, (state, history, event)),
    weakFair(resolvePost, (state, history, event)),
    weakFair(cleanupAny, (state, history, event)),
    eventually(always(event.kind != AnswerLost)),
  }.implies(MD5S.forall(k =>
    always(inState(state, k, Deleting) implies eventually(not(inState(state, k, Deleting)) or state.now == MAX_TIME))
  ))

  val existsAnswered = event.kind == ExistsAnswer
  val sharedObject = ATTS.exists(a => ATTS.exists(b => and {
    a != b,
    state.files.keys().contains(a),
    state.files.keys().contains(b),
    state.files.get(a) == state.files.get(b),
  }))
  val latePostLanded = event.kind == PostLanded and event.late
  val objectDeleted = event.kind == DeletionAnswered
  val staleDeletionLanded = event.kind == StaleDeletion
  val retryLaterAnswered = event.kind == RetryLater
  val retryLaterWhileSending = event.kind == RetryLater and state.sending.exists(r => r.md5 == event.md5)
  val reuploadIssued = event.kind == Reupload
  val reuploadWhileSending = event.kind == Reupload and state.sending.exists(r => r.md5 == event.md5)
  val attached = event.kind == Attachment
  val attachedAfterForm = event.kind == Attachment and state.policies.keys().forall(u => state.policies.get(u).expires < state.now)
  val latePostSwept = event.kind == Sweep
  val postOutlivedRestore = event.kind == PostLanded and state.restored > 0 and event.late
  val fileMissing = event.kind == FileMissing
  val markedMissing = state.missing != Set()
  val healed = event.kind == Attachment and state.restored > 0
  val markCleared = event.kind == DeletionAnswered and not(state.retirements.keys().contains(event.md5))
}

module uploadsDeleteMark {
  import steps.*
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_IS_REFERENCE = true,
    CLEANUP_THROUGH_QUEUE = true,
    RETIREMENT_WAIT = 2,
    MARK = true,
    RECHECK = true,
    WAIT_FOR_SENT = true,
    REFUSE_DELETING = true,
    QUEUED_EXISTS = false,
    TOKEN = true,
    RUNS = 2,
    MD5S = Set("m1"),
    LIBRARIES = Map("a1" -> "A", "a2" -> "A"),
    UPLOADS = Set("u1", "u2", "u3"),
    STEPS = NOW,
  ).*
}

module uploadsDeleteMarkTwoKeys {
  import steps.*
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_IS_REFERENCE = true,
    CLEANUP_THROUGH_QUEUE = true,
    RETIREMENT_WAIT = 2,
    MARK = true,
    RECHECK = true,
    WAIT_FOR_SENT = true,
    REFUSE_DELETING = true,
    QUEUED_EXISTS = false,
    TOKEN = true,
    RUNS = 1,
    MD5S = Set("m1", "m2"),
    LIBRARIES = Map("a1" -> "A", "a2" -> "A"),
    UPLOADS = Set("u1", "u2"),
    STEPS = NOW,
  ).*
}

module uploadsDeleteMarkTwoKeysTwoRuns {
  import steps.*
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_IS_REFERENCE = true,
    CLEANUP_THROUGH_QUEUE = true,
    RETIREMENT_WAIT = 2,
    MARK = true,
    RECHECK = true,
    WAIT_FOR_SENT = true,
    REFUSE_DELETING = true,
    QUEUED_EXISTS = false,
    TOKEN = true,
    RUNS = 2,
    MD5S = Set("m1", "m2"),
    LIBRARIES = Map("a1" -> "A", "a2" -> "A"),
    UPLOADS = Set("u1", "u2"),
    STEPS = NOW,
  ).*
}

module uploadsNoMark {
  import steps.*
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_IS_REFERENCE = true,
    CLEANUP_THROUGH_QUEUE = true,
    RETIREMENT_WAIT = 2,
    MARK = false,
    RECHECK = true,
    WAIT_FOR_SENT = true,
    REFUSE_DELETING = true,
    QUEUED_EXISTS = false,
    TOKEN = true,
    RUNS = 2,
    MD5S = Set("m1"),
    LIBRARIES = Map("a1" -> "A", "a2" -> "A"),
    UPLOADS = Set("u1", "u2"),
    STEPS = NOW,
  ).*
}

module uploadsEarlyClear {
  import steps.*
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_IS_REFERENCE = true,
    CLEANUP_THROUGH_QUEUE = true,
    RETIREMENT_WAIT = 2,
    MARK = true,
    RECHECK = true,
    WAIT_FOR_SENT = false,
    REFUSE_DELETING = true,
    QUEUED_EXISTS = false,
    TOKEN = true,
    RUNS = 2,
    MD5S = Set("m1"),
    LIBRARIES = Map("a1" -> "A", "a2" -> "A"),
    UPLOADS = Set("u1", "u2"),
    STEPS = NOW,
  ).*
}

module uploadsNoRecheck {
  import steps.*
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_IS_REFERENCE = true,
    CLEANUP_THROUGH_QUEUE = true,
    RETIREMENT_WAIT = 2,
    MARK = true,
    RECHECK = false,
    WAIT_FOR_SENT = true,
    REFUSE_DELETING = true,
    QUEUED_EXISTS = false,
    TOKEN = true,
    RUNS = 2,
    MD5S = Set("m1"),
    LIBRARIES = Map("a1" -> "A", "a2" -> "A"),
    UPLOADS = Set("u1", "u2", "u3"),
    STEPS = NOW,
  ).*
}

module uploadsIgnoreMark {
  import steps.*
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_IS_REFERENCE = true,
    CLEANUP_THROUGH_QUEUE = true,
    RETIREMENT_WAIT = 2,
    MARK = true,
    RECHECK = true,
    WAIT_FOR_SENT = true,
    REFUSE_DELETING = false,
    QUEUED_EXISTS = false,
    TOKEN = true,
    RUNS = 2,
    MD5S = Set("m1"),
    LIBRARIES = Map("a1" -> "A", "a2" -> "A"),
    UPLOADS = Set("u1", "u2"),
    STEPS = NOW,
  ).*
}

module uploadsPendingIgnored {
  import steps.*
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_IS_REFERENCE = false,
    CLEANUP_THROUGH_QUEUE = true,
    RETIREMENT_WAIT = 2,
    MARK = true,
    RECHECK = true,
    WAIT_FOR_SENT = true,
    REFUSE_DELETING = true,
    QUEUED_EXISTS = false,
    TOKEN = true,
    RUNS = 2,
    MD5S = Set("m1"),
    LIBRARIES = Map("a1" -> "A", "a2" -> "A"),
    UPLOADS = Set("u1", "u2"),
    STEPS = NOW,
  ).*
}

module uploadsShortWait {
  import steps.*
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_IS_REFERENCE = true,
    CLEANUP_THROUGH_QUEUE = true,
    RETIREMENT_WAIT = 1,
    MARK = true,
    RECHECK = true,
    WAIT_FOR_SENT = true,
    REFUSE_DELETING = true,
    QUEUED_EXISTS = false,
    TOKEN = true,
    RUNS = 2,
    MD5S = Set("m1"),
    LIBRARIES = Map("a1" -> "A", "a2" -> "A"),
    UPLOADS = Set("u1", "u2"),
    STEPS = NOW,
  ).*
}

module uploadsDirectCleanup {
  import steps.*
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_IS_REFERENCE = true,
    CLEANUP_THROUGH_QUEUE = false,
    RETIREMENT_WAIT = 2,
    MARK = true,
    RECHECK = true,
    WAIT_FOR_SENT = true,
    REFUSE_DELETING = true,
    QUEUED_EXISTS = false,
    TOKEN = true,
    RUNS = 2,
    MD5S = Set("m1"),
    LIBRARIES = Map("a1" -> "A", "a2" -> "A"),
    UPLOADS = Set("u1", "u2"),
    STEPS = NOW,
  ).*
}

module uploadsExistsByHead {
  import steps.*
  import uploads(
    EXISTS_BY_HEAD = true,
    PENDING_IS_REFERENCE = true,
    CLEANUP_THROUGH_QUEUE = true,
    RETIREMENT_WAIT = 2,
    MARK = true,
    RECHECK = true,
    WAIT_FOR_SENT = true,
    REFUSE_DELETING = true,
    QUEUED_EXISTS = false,
    TOKEN = true,
    RUNS = 2,
    MD5S = Set("m1"),
    LIBRARIES = Map("a1" -> "A", "a2" -> "A"),
    UPLOADS = Set("u1", "u2"),
    STEPS = NOW,
  ).*
}

module uploadsQueuedExists {
  import steps.*
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_IS_REFERENCE = true,
    CLEANUP_THROUGH_QUEUE = true,
    RETIREMENT_WAIT = 2,
    MARK = true,
    RECHECK = true,
    WAIT_FOR_SENT = true,
    REFUSE_DELETING = true,
    QUEUED_EXISTS = true,
    TOKEN = true,
    RUNS = 2,
    MD5S = Set("m1"),
    LIBRARIES = Map("a1" -> "A", "a2" -> "A"),
    UPLOADS = Set("u1", "u2"),
    STEPS = NOW,
  ).*
}

module uploadsNoToken {
  import steps.*
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_IS_REFERENCE = true,
    CLEANUP_THROUGH_QUEUE = true,
    RETIREMENT_WAIT = 2,
    MARK = true,
    RECHECK = true,
    WAIT_FOR_SENT = true,
    REFUSE_DELETING = true,
    QUEUED_EXISTS = false,
    TOKEN = false,
    RUNS = 2,
    MD5S = Set("m1"),
    LIBRARIES = Map("a1" -> "A", "a2" -> "A"),
    UPLOADS = Set("u1", "u2"),
    STEPS = NOW,
  ).*
}

module uploadsRefuseUntilCollected {
  import steps.*
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_IS_REFERENCE = true,
    CLEANUP_THROUGH_QUEUE = true,
    RETIREMENT_WAIT = 2,
    MARK = true,
    RECHECK = true,
    WAIT_FOR_SENT = true,
    REFUSE_DELETING = true,
    QUEUED_EXISTS = false,
    TOKEN = true,
    RUNS = 2,
    MD5S = Set("m1"),
    LIBRARIES = Map("a1" -> "A", "a2" -> "A"),
    UPLOADS = Set("u1", "u2"),
    STEPS = { ...NOW, takesQuiet: false },
  ).*
}

module uploadsKeepsTaken {
  import steps.*
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_IS_REFERENCE = true,
    CLEANUP_THROUGH_QUEUE = true,
    RETIREMENT_WAIT = 2,
    MARK = true,
    RECHECK = true,
    WAIT_FOR_SENT = true,
    REFUSE_DELETING = true,
    QUEUED_EXISTS = false,
    TOKEN = true,
    RUNS = 2,
    MD5S = Set("m1"),
    LIBRARIES = Map("a1" -> "A", "a2" -> "A"),
    UPLOADS = Set("u1", "u2"),
    STEPS = { ...NOW, dropsTaken: false },
  ).*
}

module uploadsAttach {
  import steps.*
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_IS_REFERENCE = true,
    CLEANUP_THROUGH_QUEUE = true,
    RETIREMENT_WAIT = 2,
    MARK = true,
    RECHECK = true,
    WAIT_FOR_SENT = true,
    REFUSE_DELETING = true,
    QUEUED_EXISTS = false,
    TOKEN = true,
    RUNS = 1,
    MD5S = Set("m1"),
    LIBRARIES = Map("a1" -> "A", "a2" -> "B"),
    UPLOADS = Set("u1", "u2"),
    STEPS = NEXT,
  ).*
}

module uploadsAttachTwoKeys {
  import steps.*
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_IS_REFERENCE = true,
    CLEANUP_THROUGH_QUEUE = true,
    RETIREMENT_WAIT = 2,
    MARK = true,
    RECHECK = true,
    WAIT_FOR_SENT = true,
    REFUSE_DELETING = true,
    QUEUED_EXISTS = false,
    TOKEN = true,
    RUNS = 1,
    MD5S = Set("m1", "m2"),
    LIBRARIES = Map("a1" -> "A", "a2" -> "B"),
    UPLOADS = Set("u1", "u2"),
    STEPS = NEXT,
  ).*
}

module uploadsAttachRestore {
  import steps.*
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_IS_REFERENCE = true,
    CLEANUP_THROUGH_QUEUE = true,
    RETIREMENT_WAIT = 2,
    MARK = true,
    RECHECK = true,
    WAIT_FOR_SENT = true,
    REFUSE_DELETING = true,
    QUEUED_EXISTS = false,
    TOKEN = true,
    RUNS = 1,
    MD5S = Set("m1"),
    LIBRARIES = Map("a1" -> "A", "a2" -> "B"),
    UPLOADS = Set("u1", "u2"),
    STEPS = { ...NEXT, restores: 1 },
  ).*
}

module uploadsFinishedIgnored {
  import steps.*
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_IS_REFERENCE = true,
    CLEANUP_THROUGH_QUEUE = true,
    RETIREMENT_WAIT = 2,
    MARK = true,
    RECHECK = true,
    WAIT_FOR_SENT = true,
    REFUSE_DELETING = true,
    QUEUED_EXISTS = false,
    TOKEN = true,
    RUNS = 1,
    MD5S = Set("m1"),
    LIBRARIES = Map("a1" -> "A", "a2" -> "B"),
    UPLOADS = Set("u1", "u2"),
    STEPS = { ...NEXT, finishedCounts: false },
  ).*
}

module uploadsTrustPresent {
  import steps.*
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_IS_REFERENCE = true,
    CLEANUP_THROUGH_QUEUE = true,
    RETIREMENT_WAIT = 2,
    MARK = true,
    RECHECK = true,
    WAIT_FOR_SENT = true,
    REFUSE_DELETING = true,
    QUEUED_EXISTS = false,
    TOKEN = true,
    RUNS = 1,
    MD5S = Set("m1"),
    LIBRARIES = Map("a1" -> "A", "a2" -> "B"),
    UPLOADS = Set("u1", "u2"),
    STEPS = { ...NEXT, looksAtAttach: false },
  ).*
}

module uploadsAnyLibrary {
  import steps.*
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_IS_REFERENCE = true,
    CLEANUP_THROUGH_QUEUE = true,
    RETIREMENT_WAIT = 2,
    MARK = true,
    RECHECK = true,
    WAIT_FOR_SENT = true,
    REFUSE_DELETING = true,
    QUEUED_EXISTS = false,
    TOKEN = true,
    RUNS = 1,
    MD5S = Set("m1"),
    LIBRARIES = Map("a1" -> "A", "a2" -> "B"),
    UPLOADS = Set("u1", "u2"),
    STEPS = { ...NEXT, looksInLibrary: false },
  ).*
}

module uploadsFinishByKey {
  import steps.*
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_IS_REFERENCE = true,
    CLEANUP_THROUGH_QUEUE = true,
    RETIREMENT_WAIT = 2,
    MARK = true,
    RECHECK = true,
    WAIT_FOR_SENT = true,
    REFUSE_DELETING = true,
    QUEUED_EXISTS = false,
    TOKEN = true,
    RUNS = 1,
    MD5S = Set("m1"),
    LIBRARIES = Map("a1" -> "A", "a2" -> "B"),
    UPLOADS = Set("u1", "u2"),
    STEPS = { ...NEXT, provesPost: false },
  ).*
}

module uploadsRestoreOverDeletes {
  import steps.*
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_IS_REFERENCE = true,
    CLEANUP_THROUGH_QUEUE = true,
    RETIREMENT_WAIT = 2,
    MARK = true,
    RECHECK = true,
    WAIT_FOR_SENT = true,
    REFUSE_DELETING = true,
    QUEUED_EXISTS = false,
    TOKEN = true,
    RUNS = 1,
    MD5S = Set("m1"),
    LIBRARIES = Map("a1" -> "A", "a2" -> "B"),
    UPLOADS = Set("u1", "u2"),
    STEPS = { ...NEXT, restores: 1, waitsForDeletes: false },
  ).*
}

module uploadsNoSweep {
  import steps.*
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_IS_REFERENCE = true,
    CLEANUP_THROUGH_QUEUE = true,
    RETIREMENT_WAIT = 2,
    MARK = true,
    RECHECK = true,
    WAIT_FOR_SENT = true,
    REFUSE_DELETING = true,
    QUEUED_EXISTS = false,
    TOKEN = true,
    RUNS = 1,
    MD5S = Set("m1"),
    LIBRARIES = Map("a1" -> "A", "a2" -> "B"),
    UPLOADS = Set("u1", "u2"),
    STEPS = { ...NEXT, sweeps: false },
  ).*
}

module uploadsRestoreKeepsUploads {
  import steps.*
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_IS_REFERENCE = true,
    CLEANUP_THROUGH_QUEUE = true,
    RETIREMENT_WAIT = 2,
    MARK = true,
    RECHECK = true,
    WAIT_FOR_SENT = true,
    REFUSE_DELETING = true,
    QUEUED_EXISTS = false,
    TOKEN = true,
    RUNS = 1,
    MD5S = Set("m1"),
    LIBRARIES = Map("a1" -> "A", "a2" -> "B"),
    UPLOADS = Set("u1", "u2"),
    STEPS = { ...NEXT, restores: 1, dropsUploads: false },
  ).*
}

module uploadsRestoreTrustsFiles {
  import steps.*
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_IS_REFERENCE = true,
    CLEANUP_THROUGH_QUEUE = true,
    RETIREMENT_WAIT = 2,
    MARK = true,
    RECHECK = true,
    WAIT_FOR_SENT = true,
    REFUSE_DELETING = true,
    QUEUED_EXISTS = false,
    TOKEN = true,
    RUNS = 1,
    MD5S = Set("m1"),
    LIBRARIES = Map("a1" -> "A", "a2" -> "B"),
    UPLOADS = Set("u1", "u2"),
    STEPS = { ...NEXT, restores: 1, marksMissing: false },
  ).*
}

module uploadsRestoreForgetsObjects {
  import steps.*
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_IS_REFERENCE = true,
    CLEANUP_THROUGH_QUEUE = true,
    RETIREMENT_WAIT = 2,
    MARK = true,
    RECHECK = true,
    WAIT_FOR_SENT = true,
    REFUSE_DELETING = true,
    QUEUED_EXISTS = false,
    TOKEN = true,
    RUNS = 1,
    MD5S = Set("m1"),
    LIBRARIES = Map("a1" -> "A", "a2" -> "B"),
    UPLOADS = Set("u1", "u2"),
    STEPS = { ...NEXT, restores: 1, queuesUnnamed: false },
  ).*
}
