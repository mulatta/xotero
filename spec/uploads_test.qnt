// -*- mode: Bluespec; -*-
module uploads_test {
  import steps.* from "./uploads"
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
  ).* from "./uploads"

  action land(u: Upload): bool = nondet p = state.posts.filter(x => x.upload == u).oneOf() landPost(p)

  action registerAfterHead(u: Upload): bool = checkHead(u).then(register(u))

  action registered(u: Upload, a: Att, k: Md5): bool =
    authorize(u, a, k)
      .then(startPost(u))
      .then(land(u))
      .then(registerAfterHead(u))

  action retired(a: Att): bool =
    removeFile(a)
      .then(tick)
      .then(tick)

  action deleted(t: int): bool = nondet r = state.sending.filter(x => x.mark == t).oneOf() answerDeleted(r)

  action refused(t: int): bool = nondet r = state.sending.filter(x => x.mark == t).oneOf() answerRefused(r)

  action lost(t: int): bool = nondet r = state.sending.filter(x => x.mark == t).oneOf() loseAnswer(r)

  action dropped: bool = nondet d = state.deletions.oneOf() dropDeletion(d)

  action stray(k: Md5): bool = landDeletion({ md5: k, deadline: state.now + DELETE_LIFE })

  run overlapTest =
    init
      .then(authorize("u1", "a1", "m1"))
      .then(authorize("u2", "a2", "m1"))
      .then(startPost("u1"))
      .then(startPost("u2"))
      .then(land("u1"))
      .then(land("u2"))
      .then(registerAfterHead("u1"))
      .then(registerAfterHead("u2"))
      .expect(and {
        state.files == Map("a1" -> "m1", "a2" -> "m1"),
        state.pending == Map(),
        sharedObject,
        filesNameStoredObjects,
      })

  run existsTest =
    init
      .then(registered("u1", "a1", "m1"))
      .then(authorize("u2", "a2", "m1"))
      .expect(and {
        existsAnswered,
        state.files == Map("a1" -> "m1", "a2" -> "m1"),
        not(state.policies.keys().contains("u2")),
      })

  run queuedReuploadTest =
    init
      .then(registered("u1", "a1", "m1"))
      .then(removeFile("a1"))
      .then(authorize("u2", "a2", "m1"))
      .expect(and {
        reuploadIssued,
        state.files == Map(),
        state.retirements == Map(),
        state.policies.keys().contains("u2"),
      })
      .then(startPost("u2"))
      .then(land("u2"))
      .then(registerAfterHead("u2"))
      .expect(state.files == Map("a2" -> "m1") and filesNameStoredObjects)

  run queuedAbsentTest =
    init
      .then(authorize("u1", "a1", "m1"))
      .then(tick)
      .then(tick)
      .then(tick)
      .then(cleanupPending("u1"))
      .expect(state.retirements.keys().contains("m1") and not(state.bucket.contains("m1")))
      .then(authorize("u2", "a2", "m1"))
      .expect(reuploadIssued and state.retirements == Map())
      .then(startPost("u2"))
      .then(land("u2"))
      .then(registerAfterHead("u2"))
      .expect(state.files == Map("a2" -> "m1") and filesNameStoredObjects)

  run reuploadAfterDeletionTest =
    init
      .then(registered("u1", "a1", "m1"))
      .then(retired("a1"))
      .then(collect("m1"))
      .then(deleted(1))
      .expect(and {
        markCleared,
        not(state.bucket.contains("m1")),
        state.retirements == Map(),
      })
      .then(registered("u2", "a1", "m1"))
      .expect(and {
        state.files == Map("a1" -> "m1"),
        filesNameStoredObjects,
      })

  run sendingTest =
    init
      .then(registered("u1", "a1", "m1"))
      .then(retired("a1"))
      .then(collect("m1"))
      .expect(state.sending.exists(r => r.md5 == "m1") and not(due(state)))
      .then(authorize("u2", "a2", "m1"))
      .expect(retryLaterWhileSending)
      .then(refused(1))
      .expect(state.retirements.get("m1").state == Queued)
      .then(authorize("u3", "a2", "m1"))
      .expect(reuploadIssued and state.retirements == Map() and state.bucket.contains("m1"))

  run lostAnswerTest =
    init
      .then(registered("u1", "a1", "m1"))
      .then(retired("a1"))
      .then(collect("m1"))
      .then(lost(1))
      .then(authorize("u2", "a2", "m1"))
      .expect(retryLaterAnswered and state.bucket.contains("m1"))
      .then(stray("m1"))
      .then(tick)
      .then(tick)
      .then(collect("m1"))
      .then(deleted(1))
      .expect(markCleared)
      .then(registered("u3", "a2", "m1"))
      .expect(state.files == Map("a2" -> "m1") and filesNameStoredObjects)

  run quietMarkTest =
    init
      .then(registered("u1", "a1", "m1"))
      .then(retired("a1"))
      .then(collect("m1"))
      .then(lost(1))
      .then(tick)
      .then(authorize("u2", "a2", "m1"))
      .expect(retryLaterAnswered)
      .then(dropped)
      .then(tick)
      .then(authorize("u3", "a2", "m1"))
      .expect(reuploadIssued and state.retirements == Map() and state.bucket.contains("m1"))
      .then(startPost("u3"))
      .then(land("u3"))
      .then(registerAfterHead("u3"))
      .expect(state.files == Map("a2" -> "m1") and filesNameStoredObjects)

  run answerAfterReuploadTest =
    init
      .then(registered("u1", "a1", "m1"))
      .then(retired("a1"))
      .then(collect("m1"))
      .then(tick)
      .then(tick)
      .then(authorize("u2", "a2", "m1"))
      .expect(reuploadWhileSending and state.retirements == Map())
      .then(startPost("u2"))
      .then(land("u2"))
      .then(refused(1))
      .expect(state.retirements == Map() and state.sending == Set())
      .then(registerAfterHead("u2"))
      .expect(state.files == Map("a2" -> "m1") and filesNameStoredObjects)

  run earlyAnswerTest =
    init
      .then(registered("u1", "a1", "m1"))
      .then(retired("a1"))
      .then(collect("m1"))
      .then(lost(1))
      .then(collect("m1"))
      .then(refused(1))
      .expect(state.retirements.get("m1").state == Deleting)
      .then(authorize("u2", "a2", "m1"))
      .expect(retryLaterAnswered)

  run staleAnswerTest =
    init
      .then(registered("u1", "a1", "m1"))
      .then(retired("a1"))
      .then(collect("m1"))
      .then(collect("m1"))
      .then(refused(1))
      .expect(and {
        state.retirements.get("m1").state == Deleting,
        state.retirements.get("m1").mark == 2,
        state.sending.map(r => r.mark) == Set(2),
      })
      .then(authorize("u2", "a2", "m1"))
      .expect(retryLaterAnswered)
      .then(deleted(2))
      .expect(state.retirements.get("m1").state == Deleting and not(state.bucket.contains("m1")))
      .then(tick)
      .then(tick)
      .then(collect("m1"))
      .then(deleted(1))
      .expect(markCleared)
      .then(registered("u3", "a2", "m1"))
      .expect(state.files == Map("a2" -> "m1") and filesNameStoredObjects)

  run recheckTest =
    init
      .then(authorize("u1", "a1", "m1"))
      .then(authorize("u2", "a2", "m1"))
      .then(startPost("u1"))
      .then(land("u1"))
      .then(registerAfterHead("u1"))
      .then(retired("a1"))
      .expect(state.pending.keys() == Set("u2") and state.retirements.keys().contains("m1"))
      .then(collect("m1"))
      .expect(and {
        event.kind == Release,
        state.retirements == Map(),
        state.sending == Set(),
        state.bucket.contains("m1"),
      })

  run latePostTest =
    init
      .then(authorize("u1", "a1", "m1"))
      .then(startPost("u1"))
      .then(tick)
      .then(land("u1"))
      .expect(latePostLanded and state.bucket.contains("m1") and state.posts == Set())
      .then(registerAfterHead("u1"))
      .expect(state.files == Map("a1" -> "m1"))
}

module attach_test {
  import steps.* from "./uploads"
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
    LIBRARIES = Map("a1" -> "A", "a2" -> "A", "a3" -> "B"),
    UPLOADS = Set("u1", "u2", "u3"),
    STEPS = { ...NEXT, restores: 1 },
  ).* from "./uploads"

  action land(u: Upload): bool = nondet p = state.posts.filter(x => x.upload == u).oneOf() landPost(p)

  action deleted: bool = nondet r = state.sending.oneOf() answerDeleted(r)

  action uploadedTo(u: Upload, a: Att, k: Md5): bool =
    authorize(u, a, k)
      .then(startPost(u))
      .then(land(u))
      .then(finish(u))

  action uploaded(u: Upload): bool = uploadedTo(u, "a1", "m1")

  run attachLaterTest =
    init
      .then(uploaded("u1"))
      .then(tick)
      .then(tick)
      .then(attach("a1", "m1"))
      .expect(state.files == Map("a1" -> "m1") and state.pending == Map())

  run presentReservesNothingTest =
    init
      .then(uploaded("u1"))
      .then(attach("a1", "m1"))
      .then(authorize("u2", "a2", "m1"))
      .expect(event.kind == Present)
      .then(removeFile("a1"))
      .then(attach("a2", "m1"))
      .expect(event.kind == FileMissing and state.files == Map())

  run copyOwnsItsBytesTest =
    init
      .then(uploaded("u1"))
      .then(attach("a1", "m1"))
      .then(authorize("u2", "a3", "m1"))
      .expect(event.kind == Authorization)
      .then(startPost("u2"))
      .then(land("u2"))
      .then(finish("u2"))
      .then(removeFile("a1"))
      .then(attach("a3", "m1"))
      .expect(state.files == Map("a3" -> "m1") and filesBacked and librariesApart)
      .then(tick)
      .then(tick)
      .then(collect("m1"))
      .expect(event.kind == Release and state.bucket == Set("m1") and filesNameStoredObjects)

  run copyOutlivesAReplacementTest =
    init
      .then(uploaded("u1"))
      .then(attach("a1", "m1"))
      .then(authorize("u2", "a3", "m1"))
      .expect(event.kind == Authorization)
      .then(startPost("u2"))
      .then(land("u2"))
      .then(finish("u2"))
      .then(uploadedTo("u3", "a1", "m2"))
      .then(attach("a1", "m2"))
      .then(attach("a3", "m1"))
      .expect(and {
        state.files == Map("a1" -> "m2", "a3" -> "m1"),
        state.retirements.keys() == Set("m1"),
        filesBacked,
        librariesApart,
      })

  run knownDigestIsNotEnoughTest =
    init
      .then(uploaded("u1"))
      .then(attach("a1", "m1"))
      .then(authorize("u2", "a3", "m1"))
      .expect(event.kind == Authorization and not(proven(state, "u2")))
      .then(attach("a3", "m1"))
      .expect(event.kind == FileMissing and state.files == Map("a1" -> "m1"))

  run otherUploadIsNotEnoughTest =
    init
      .then(uploaded("u1"))
      .then(attach("a1", "m1"))
      .then(uploadedTo("u2", "a3", "m2"))
      .then(attach("a3", "m1"))
      .expect(and {
        event.kind == FileMissing,
        state.files == Map("a1" -> "m1"),
        state.pending.keys() == Set("u2"),
      })

  action postedTwice: bool =
    authorize("u1", "a1", "m1")
      .then(authorize("u2", "a2", "m1"))
      .then(startPost("u1"))
      .then(startPost("u2"))
      .then(land("u1"))
      .then(land("u2"))

  run secondPostWinsTest =
    init
      .then(postedTwice)
      .then(finish("u1").fail())

  run firstPostsAgainTest =
    init
      .then(postedTwice)
      .then(finish("u2"))
      .expect(state.pending.get("u2").expires == 3)
      .then(startPost("u1"))
      .then(land("u1"))
      .then(finish("u1"))
      .then(tick)
      .then(tick)
      .then(finish("u2"))
      .expect(state.pending.get("u2").state == Finished and state.pending.get("u2").expires == 3)
      .then(attach("a1", "m1"))
      .then(attach("a2", "m1"))
      .expect(and {
        state.files == Map("a1" -> "m1", "a2" -> "m1"),
        state.pending.keys().size() == 1,
        filesBacked,
      })

  run restoreMarksMissingTest =
    init
      .then(uploaded("u1"))
      .then(attach("a1", "m1"))
      .then(save)
      .then(removeFile("a1"))
      .then(tick)
      .then(tick)
      .then(collect("m1"))
      .then(deleted)
      .then(restore)
      .expect(state.missing == Set("a1") and filesNameStoredObjects)
      .then(uploaded("u2"))
      .then(attach("a1", "m1"))
      .expect(state.missing == Set() and state.files == Map("a1" -> "m1"))

  run postAfterDeletionTest =
    init
      .then(authorize("u1", "a1", "m1"))
      .then(startPost("u1"))
      .then(3.reps(_ => tick))
      .then(cleanupPending("u1"))
      .then(2.reps(_ => tick))
      .then(collect("m1"))
      .then(deleted)
      .then(land("u1"))
      .expect(latePostLanded and state.bucket == Set("m1") and state.retirements == Map())
      .then(sweep("m1"))
      .expect(state.retirements.keys() == Set("m1") and orphansAreQueued)

  run postAfterRestoreTest =
    init
      .then(save)
      .then(authorize("u1", "a1", "m1"))
      .then(startPost("u1"))
      .then(restore)
      .then(land("u1"))
      .expect(state.bucket == Set("m1") and state.pending == Map() and state.retirements == Map())
      .then(sweep("m1"))
      .expect(state.retirements.keys() == Set("m1") and orphansAreQueued)
}
