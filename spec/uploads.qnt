// -*- mode: Bluespec; -*-
// Upload registration and object retirement with objects shared by MD5.
//
// Covers the design in docs/adr/0007-bucket-verified-uploads.md and
// docs/ROADMAP.md "Upload verification in the bucket": the bucket key is the
// MD5 of the bytes, and every attachment with those bytes shares one object.
// Clients authorize, POST under a policy (late, repeated or never) and
// register. Registration sends one HEAD. Attachments lose their file rows.
// The pending cleanup removes uploads that were never registered. The
// retirement collector claims a key, deletes the object and records the
// deletion as separate steps, and it can crash between them. A deletion that
// timed out can still reach the bucket within DELETE_BOUND. Time is a small
// counter, and it cannot pass while a collector has due work.
//
// Invariants:
// - filesNameStoredObjects: every file row names an object in the bucket.
// - noRegistrationWhileClaimed: no file row is published for a key while a
//   deletion of its object is claimed, unfinished or still in flight.
// - orphansAreCollected: an object that no file row and no pending upload
//   names leaves the bucket within RETIREMENT_WAIT. This is the bounded form
//   of eventual cleanup.
// - orphansAreQueued: such an object always has a queued or claimed
//   retirement row, so a collector will reach it.
// - refusalsEnd: no authorization or registration is refused because its key
//   was deleted once nothing can delete the key any more.
// - uploadsRegister: an upload that was authorized and posted is not refused
//   at registration unless a deletion of its key was pending when it was
//   authorized.
//
// The constants are the design choices the documents leave open.
// uploadsByAuthorization and uploadsByRegistration hold every invariant. Each
// other module changes one choice of uploadsByAuthorization, or one of
// uploadsByRegistration, and breaks an invariant.
//
// Not covered: libraries, permissions, preconditions on the file version,
// MD5 collisions, the PDF delta path, and a collector that pauses after its
// claim and sends its deletion after another collector finished the key.
//
// Update this model, and run checks.<system>.quint, before changing how
// xotero names, registers, cleans up or retires stored objects.
module uploads {
  const EXISTS_BY_HEAD: bool
  const PENDING_BLOCKS_CLAIM: bool
  const AUTHORIZE_WHILE_CLAIMED: bool
  const RESET: str
  const HEAD_IN_TRANSACTION: bool
  const CLEANUP_THROUGH_QUEUE: bool
  const REQUEUE_DELETED: bool
  const RETIREMENT_WAIT: int
  const QUARANTINE: int

  type Att = str
  type Md5 = str
  type Upload = str
  type RetirementState = Queued | Claimed | Deleted
  type Retirement = { state: RetirementState, notBefore: int, deletedAt: int }
  type PendingState = Authorized | Uploaded | Deleting
  type Pending = { att: Att, md5: Md5, state: PendingState, expires: int, purge: bool, raced: bool }
  type Policy = { md5: Md5, expires: int }
  type Post = { upload: Upload, deadline: int }
  type Deletion = { md5: Md5, deadline: int }
  type Request = { att: Att, md5: Md5 }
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
    held: Set[Md5],
    acked: Set[Md5],
    lookups: Upload -> Request,
  }
  type Action =
    | Start
    | Tick
    | Authorization
    | ExistsAnswer
    | AuthorizationRefused
    | Lookup
    | PostStarted
    | PostLanded
    | PostDropped
    | Head
    | Registration
    | RegistrationRefused
    | FileRemoval
    | PendingCleanup
    | PendingPurge
    | Claim
    | ObjectDeletion
    | DeletionTimeout
    | StaleDeletion
    | DeletionDropped
    | Finish
    | Crash
  type Event = { kind: Action, md5: Md5, reset: bool, late: bool, raced: bool }
  type History = {
    orphanSince: Md5 -> int,
    claimedRegistration: bool,
    stuckRefusal: bool,
    lostUpload: bool,
  }

  pure val ATTS: Set[Att] = Set("a1", "a2")
  pure val MD5S: Set[Md5] = Set("m1")
  pure val UPLOADS: Set[Upload] = Set("u1", "u2", "u3")
  pure val POLICY: int = 1
  pure val BODY: int = 1
  pure val MARGIN: int = 1
  pure val DELETE_BOUND: int = 0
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

  pure def fileNames(s: State, k: Md5): bool =
    s.files.keys().exists(a => s.files.get(a) == k)

  pure def pendingNames(s: State, k: Md5, except: Set[Upload]): bool =
    s.pending.keys().exists(u => not(except.contains(u)) and s.pending.get(u).md5 == k)

  pure def orphan(s: State, k: Md5): bool = and {
    s.bucket.contains(k),
    not(fileNames(s, k)),
    not(pendingNames(s, k, Set())),
  }

  pure def inState(s: State, k: Md5, st: RetirementState): bool =
    s.retirements.keys().contains(k) and s.retirements.get(k).state == st

  pure def deletionPending(s: State, k: Md5): bool = or {
    inState(s, k, Claimed),
    s.held.contains(k),
    s.acked.contains(k),
    s.deletions.exists(d => d.md5 == k),
    s.pending.keys().exists(u => {
      val p = s.pending.get(u)
      p.md5 == k and p.state == Deleting and p.purge
    }),
  }

  pure def resettable(s: State, k: Md5, at: str): bool = and {
    RESET == at,
    inState(s, k, Deleted),
    s.now >= s.retirements.get(k).deletedAt + QUARANTINE,
  }

  pure def stuck(s: State, k: Md5): bool = and {
    inState(s, k, Deleted),
    s.now > s.retirements.get(k).deletedAt + DELETE_BOUND,
  }

  pure def reset(s: State, k: Md5): State =
    if (inState(s, k, Deleted)) { ...s, retirements: withoutRetirement(s.retirements, k) } else s

  pure def retire(s: State, k: Md5): State = {
    val due = s.now + RETIREMENT_WAIT
    if (not(s.retirements.keys().contains(k)))
      { ...s, retirements: s.retirements.put(k, { state: Queued, notBefore: due, deletedAt: -1 }) }
    else {
      val r = s.retirements.get(k)
      val later = if (r.notBefore > due) r.notBefore else due
      if (r.state == Deleted and REQUEUE_DELETED)
        { ...s, retirements: s.retirements.set(k, { state: Queued, notBefore: due, deletedAt: -1 }) }
      else
        { ...s, retirements: s.retirements.set(k, { ...r, notBefore: later }) }
    }
  }

  pure def setFile(s: State, a: Att, k: Md5): State = {
    val after = { ...s, files: s.files.put(a, k) }
    if (s.files.keys().contains(a) and s.files.get(a) != k) retire(after, s.files.get(a)) else after
  }

  pure def publicationBlocked(s: State, k: Md5): bool =
    inState(s, k, Claimed) or (inState(s, k, Deleted) and not(resettable(s, k, "registration")))

  pure def publish(s: State, a: Att, k: Md5): State = setFile(reset(s, k), a, k)

  pure def authorizationBlocked(s: State, k: Md5): bool = or {
    inState(s, k, Claimed) and not(AUTHORIZE_WHILE_CLAIMED),
    RESET != "none" and inState(s, k, Deleted) and s.now < s.retirements.get(k).deletedAt + QUARANTINE,
  }

  pure def transfer(s: State, u: Upload, a: Att, k: Md5): State = {
    val cleared = if (RESET == "authorization") reset(s, k) else s
    {
      ...cleared,
      used: s.used.union(Set(u)),
      pending: s.pending.put(u, {
        att: a,
        md5: k,
        state: Authorized,
        expires: s.now + POLICY,
        purge: false,
        raced: deletionPending(s, k),
      }),
      policies: s.policies.put(u, { md5: k, expires: s.now + POLICY }),
    }
  }

  pure def valid(s: State, p: Pending): bool = s.now < p.expires + BODY

  pure def cutoff(p: Pending): int = p.expires + BODY + MARGIN

  pure def claimable(s: State, k: Md5): bool = and {
    s.retirements.keys().contains(k),
    inState(s, k, Queued) implies s.retirements.get(k).notBefore <= s.now,
    inState(s, k, Claimed) implies not(s.held.contains(k) or s.acked.contains(k)),
    not(inState(s, k, Deleted)),
    not(fileNames(s, k)),
    not(PENDING_BLOCKS_CLAIM) or not(pendingNames(s, k, Set())),
  }

  pure def due(s: State): bool = or {
    s.posts.exists(p => p.deadline <= s.now),
    s.deletions.exists(d => d.deadline <= s.now),
    s.held != Set(),
    s.acked != Set(),
    MD5S.exists(k => claimable(s, k)),
    s.pending.keys().exists(u => s.now >= cutoff(s.pending.get(u))),
  }

  pure def record(h: History, s: State, after: State, e: Event): History = {
    orphanSince: MD5S.mapBy(k =>
      if (not(orphan(after, k))) -1
      else if (orphan(s, k)) h.orphanSince.get(k)
      else after.now
    ),
    claimedRegistration: or {
      h.claimedRegistration,
      (e.kind == Registration or e.kind == ExistsAnswer) and deletionPending(s, e.md5),
    },
    stuckRefusal: or {
      h.stuckRefusal,
      (e.kind == RegistrationRefused or e.kind == AuthorizationRefused) and stuck(s, e.md5),
    },
    lostUpload: h.lostUpload or (e.kind == RegistrationRefused and not(e.raced)),
  }

  pure def note(kind: Action, k: Md5): Event = { kind: kind, md5: k, reset: false, late: false, raced: false }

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
      held: Set(),
      acked: Set(),
      lookups: Map(),
    },
    history' = {
      orphanSince: MD5S.mapBy(_ => -1),
      claimedRegistration: false,
      stuckRefusal: false,
      lostUpload: false,
    },
    event' = note(Start, ""),
  }

  action tick = all {
    state.now < MAX_TIME,
    not(due(state)),
    apply({ ...state, now: state.now + 1 }, note(Tick, "")),
  }

  action transferOrRefuse(s: State, u: Upload, a: Att, k: Md5): bool =
    if (authorizationBlocked(s, k))
      apply({ ...s, used: s.used.union(Set(u)) }, note(AuthorizationRefused, k))
    else
      apply(
        transfer(s, u, a, k),
        { ...note(Authorization, k), reset: RESET == "authorization" and inState(s, k, Deleted) },
      )

  action answerExists(s: State, u: Upload, a: Att, k: Md5): bool =
    if (publicationBlocked(s, k))
      transferOrRefuse(s, u, a, k)
    else
      apply({ ...publish(s, a, k), used: s.used.union(Set(u)) }, note(ExistsAnswer, k))

  action authorize(u: Upload, a: Att, k: Md5): bool = all {
    not(state.used.contains(u)),
    if (not(EXISTS_BY_HEAD) and fileNames(state, k))
      answerExists(state, u, a, k)
    else if (EXISTS_BY_HEAD and state.bucket.contains(k) and HEAD_IN_TRANSACTION)
      answerExists(state, u, a, k)
    else if (EXISTS_BY_HEAD and state.bucket.contains(k))
      apply(
        { ...state, used: state.used.union(Set(u)), lookups: state.lookups.put(u, { att: a, md5: k }) },
        note(Lookup, k),
      )
    else
      transferOrRefuse(state, u, a, k),
  }

  action commitLookup(u: Upload): bool = all {
    state.lookups.keys().contains(u),
    val r = state.lookups.get(u)
    answerExists({ ...state, lookups: withoutLookup(state.lookups, u) }, u, r.att, r.md5),
  }

  action startPost(u: Upload): bool = all {
    state.policies.keys().contains(u),
    state.now < state.policies.get(u).expires,
    not(state.posts.exists(p => p.upload == u)),
    apply(
      { ...state, posts: state.posts.union(Set({ upload: u, deadline: state.now + BODY })) },
      note(PostStarted, state.policies.get(u).md5),
    ),
  }

  action landPost(p: Post): bool = {
    val policy = state.policies.get(p.upload)
    apply(
      { ...state, posts: state.posts.exclude(Set(p)), bucket: state.bucket.union(Set(policy.md5)) },
      { ...note(PostLanded, policy.md5), late: state.now >= policy.expires },
    )
  }

  action dropPost(p: Post): bool =
    apply({ ...state, posts: state.posts.exclude(Set(p)) }, note(PostDropped, state.policies.get(p.upload).md5))

  action checkHead(u: Upload): bool = all {
    not(HEAD_IN_TRANSACTION),
    state.pending.keys().contains(u),
    val p = state.pending.get(u)
    all {
      p.state == Authorized,
      valid(state, p),
      state.bucket.contains(p.md5),
      apply({ ...state, pending: state.pending.set(u, { ...p, state: Uploaded }) }, note(Head, p.md5)),
    },
  }

  action register(u: Upload): bool = all {
    state.pending.keys().contains(u),
    val p = state.pending.get(u)
    all {
      valid(state, p),
      if (HEAD_IN_TRANSACTION) p.state == Authorized and state.bucket.contains(p.md5) else p.state == Uploaded,
      if (publicationBlocked(state, p.md5))
        apply(state, { ...note(RegistrationRefused, p.md5), raced: p.raced })
      else
        apply(
          { ...publish(state, p.att, p.md5), pending: withoutUpload(state.pending, u) },
          note(Registration, p.md5),
        ),
    },
  }

  action removeFile(a: Att): bool = all {
    state.files.keys().contains(a),
    apply(retire({ ...state, files: without(state.files, a) }, state.files.get(a)), note(FileRemoval, state.files.get(a))),
  }

  action cleanupPending(u: Upload): bool = all {
    state.pending.keys().contains(u),
    val p = state.pending.get(u)
    all {
      state.now >= cutoff(p),
      p.state != Deleting,
      if (CLEANUP_THROUGH_QUEUE)
        apply(retire({ ...state, pending: withoutUpload(state.pending, u) }, p.md5), note(PendingCleanup, p.md5))
      else {
        val purge = not(fileNames(state, p.md5)) and not(pendingNames(state, p.md5, Set(u)))
        apply(
          { ...state, pending: state.pending.set(u, { ...p, state: Deleting, purge: purge }) },
          note(PendingCleanup, p.md5),
        )
      },
    },
  }

  action purgePending(u: Upload): bool = all {
    state.pending.keys().contains(u),
    val p = state.pending.get(u)
    all {
      p.state == Deleting,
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

  action claim(k: Md5): bool = all {
    claimable(state, k),
    apply(
      {
        ...state,
        retirements: state.retirements.set(k, { ...state.retirements.get(k), state: Claimed }),
        held: state.held.union(Set(k)),
      },
      note(Claim, k),
    ),
  }

  action deleteObject(k: Md5): bool = all {
    state.held.contains(k),
    apply(
      {
        ...state,
        bucket: state.bucket.exclude(Set(k)),
        held: state.held.exclude(Set(k)),
        acked: state.acked.union(Set(k)),
      },
      note(ObjectDeletion, k),
    ),
  }

  action timeOut(k: Md5): bool = all {
    state.held.contains(k),
    apply(
      {
        ...state,
        held: state.held.exclude(Set(k)),
        deletions: state.deletions.union(Set({ md5: k, deadline: state.now + DELETE_BOUND })),
      },
      note(DeletionTimeout, k),
    ),
  }

  action finish(k: Md5): bool = all {
    state.acked.contains(k),
    apply(
      {
        ...state,
        acked: state.acked.exclude(Set(k)),
        retirements: state.retirements.set(k, { ...state.retirements.get(k), state: Deleted, deletedAt: state.now }),
      },
      note(Finish, k),
    ),
  }

  action crash = all {
    state.held != Set() or state.acked != Set(),
    apply({ ...state, held: Set(), acked: Set() }, note(Crash, "")),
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
    crash,
    nondet u = UPLOADS.oneOf()
    nondet a = ATTS.oneOf()
    nondet k = MD5S.oneOf()
    any {
      authorize(u, a, k),
      commitLookup(u),
      startPost(u),
      checkHead(u),
      register(u),
      cleanupPending(u),
      purgePending(u),
      removeFile(a),
      claim(k),
      deleteObject(k),
      timeOut(k),
      finish(k),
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

  val filesNameStoredObjects = state.files.keys().forall(a => state.bucket.contains(state.files.get(a)))
  val noRegistrationWhileClaimed = not(history.claimedRegistration)
  val orphansAreCollected =
    MD5S.forall(k => history.orphanSince.get(k) < 0 or state.now - history.orphanSince.get(k) <= RETIREMENT_WAIT)
  val orphansAreQueued =
    MD5S.forall(k => orphan(state, k) implies (inState(state, k, Queued) or inState(state, k, Claimed)))
  val refusalsEnd = not(history.stuckRefusal)
  val uploadsRegister = not(history.lostUpload)

  val existsAnswered = event.kind == ExistsAnswer
  val sharedObject = ATTS.exists(a => ATTS.exists(b => and {
    a != b,
    state.files.keys().contains(a),
    state.files.keys().contains(b),
    state.files.get(a) == state.files.get(b),
  }))
  val latePostLanded = event.kind == PostLanded and event.late
  val objectDeleted = event.kind == Finish
  val staleDeletionLanded = event.kind == StaleDeletion
  val deletedKeyAuthorized = event.kind == Authorization and event.reset
  val registrationRefused = event.kind == RegistrationRefused or event.kind == AuthorizationRefused
}

module uploadsByAuthorization {
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_BLOCKS_CLAIM = true,
    AUTHORIZE_WHILE_CLAIMED = false,
    RESET = "authorization",
    HEAD_IN_TRANSACTION = false,
    CLEANUP_THROUGH_QUEUE = true,
    REQUEUE_DELETED = false,
    RETIREMENT_WAIT = 2,
    QUARANTINE = 1,
  ).*
}

module uploadsByRegistration {
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_BLOCKS_CLAIM = true,
    AUTHORIZE_WHILE_CLAIMED = true,
    RESET = "registration",
    HEAD_IN_TRANSACTION = true,
    CLEANUP_THROUGH_QUEUE = true,
    REQUEUE_DELETED = true,
    RETIREMENT_WAIT = 2,
    QUARANTINE = 1,
  ).*
}

module uploadsNoReset {
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_BLOCKS_CLAIM = true,
    AUTHORIZE_WHILE_CLAIMED = false,
    RESET = "none",
    HEAD_IN_TRANSACTION = false,
    CLEANUP_THROUGH_QUEUE = true,
    REQUEUE_DELETED = false,
    RETIREMENT_WAIT = 2,
    QUARANTINE = 1,
  ).*
}

module uploadsNoQuarantine {
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_BLOCKS_CLAIM = true,
    AUTHORIZE_WHILE_CLAIMED = false,
    RESET = "authorization",
    HEAD_IN_TRANSACTION = false,
    CLEANUP_THROUGH_QUEUE = true,
    REQUEUE_DELETED = false,
    RETIREMENT_WAIT = 2,
    QUARANTINE = 0,
  ).*
}

module uploadsShortWait {
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_BLOCKS_CLAIM = true,
    AUTHORIZE_WHILE_CLAIMED = false,
    RESET = "authorization",
    HEAD_IN_TRANSACTION = false,
    CLEANUP_THROUGH_QUEUE = true,
    REQUEUE_DELETED = false,
    RETIREMENT_WAIT = 1,
    QUARANTINE = 1,
  ).*
}

module uploadsDirectCleanup {
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_BLOCKS_CLAIM = true,
    AUTHORIZE_WHILE_CLAIMED = false,
    RESET = "authorization",
    HEAD_IN_TRANSACTION = false,
    CLEANUP_THROUGH_QUEUE = false,
    REQUEUE_DELETED = false,
    RETIREMENT_WAIT = 2,
    QUARANTINE = 1,
  ).*
}

module uploadsPendingIgnored {
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_BLOCKS_CLAIM = false,
    AUTHORIZE_WHILE_CLAIMED = false,
    RESET = "authorization",
    HEAD_IN_TRANSACTION = false,
    CLEANUP_THROUGH_QUEUE = true,
    REQUEUE_DELETED = false,
    RETIREMENT_WAIT = 2,
    QUARANTINE = 1,
  ).*
}

module uploadsAuthorizeWhileClaimed {
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_BLOCKS_CLAIM = true,
    AUTHORIZE_WHILE_CLAIMED = true,
    RESET = "authorization",
    HEAD_IN_TRANSACTION = false,
    CLEANUP_THROUGH_QUEUE = true,
    REQUEUE_DELETED = false,
    RETIREMENT_WAIT = 2,
    QUARANTINE = 1,
  ).*
}

module uploadsExistsByHead {
  import uploads(
    EXISTS_BY_HEAD = true,
    PENDING_BLOCKS_CLAIM = true,
    AUTHORIZE_WHILE_CLAIMED = false,
    RESET = "authorization",
    HEAD_IN_TRANSACTION = false,
    CLEANUP_THROUGH_QUEUE = true,
    REQUEUE_DELETED = false,
    RETIREMENT_WAIT = 2,
    QUARANTINE = 1,
  ).*
}

module uploadsRegistrationHeadFirst {
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_BLOCKS_CLAIM = true,
    AUTHORIZE_WHILE_CLAIMED = true,
    RESET = "registration",
    HEAD_IN_TRANSACTION = false,
    CLEANUP_THROUGH_QUEUE = true,
    REQUEUE_DELETED = true,
    RETIREMENT_WAIT = 2,
    QUARANTINE = 1,
  ).*
}

module uploadsRegistrationNoRequeue {
  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_BLOCKS_CLAIM = true,
    AUTHORIZE_WHILE_CLAIMED = true,
    RESET = "registration",
    HEAD_IN_TRANSACTION = true,
    CLEANUP_THROUGH_QUEUE = true,
    REQUEUE_DELETED = false,
    RETIREMENT_WAIT = 2,
    QUARANTINE = 1,
  ).*
}
