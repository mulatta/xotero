// -*- mode: Bluespec; -*-
module uploads_test {
  const WITH_RESET: str

  import uploads(
    EXISTS_BY_HEAD = false,
    PENDING_BLOCKS_CLAIM = true,
    AUTHORIZE_WHILE_CLAIMED = false,
    RESET = WITH_RESET,
    CLEANUP_THROUGH_QUEUE = true,
    RETIREMENT_WAIT = 2,
    QUARANTINE = 1,
  ).* from "./uploads"

  action land(u: Upload): bool = landPost({ upload: u, deadline: state.now + BODY })

  action registerAfterHead(u: Upload): bool = checkHead(u).then(register(u))

  action registered(u: Upload, a: Att, k: Md5): bool =
    authorize(u, a, k)
      .then(startPost(u))
      .then(land(u))
      .then(registerAfterHead(u))

  action deleted(k: Md5): bool =
    tick
      .then(tick)
      .then(claim(k))
      .then(deleteObject(k))
      .then(finish(k))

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

  run reuploadAfterDeletionTest =
    init
      .then(registered("u1", "a1", "m1"))
      .then(removeFile("a1"))
      .then(deleted("m1"))
      .expect(not(state.bucket.contains("m1")) and objectDeleted)
      .then(tick)
      .then(tick)
      .then(registered("u2", "a1", "m1"))
      .expect(and {
        state.files == Map("a1" -> "m1"),
        state.bucket.contains("m1"),
        filesNameStoredObjects,
        refusalsEnd,
      })

  run quarantineTest =
    init
      .then(registered("u1", "a1", "m1"))
      .then(removeFile("a1"))
      .then(deleted("m1"))
      .then(authorize("u2", "a1", "m1"))
      .expect(if (WITH_RESET == "none") event.kind == Authorization else registrationRefused)

  run claimedTest =
    init
      .then(registered("u1", "a1", "m1"))
      .then(removeFile("a1"))
      .then(tick)
      .then(tick)
      .then(claim("m1"))
      .then(authorize("u2", "a2", "m1"))
      .expect(registrationRefused)

  run latePostTest =
    init
      .then(authorize("u1", "a1", "m1"))
      .then(startPost("u1"))
      .then(tick)
      .then(land("u1"))
      .expect(latePostLanded and state.bucket.contains("m1"))
      .then(registerAfterHead("u1"))
      .expect(state.files == Map("a1" -> "m1"))

  run pendingBlocksCollectorTest =
    init
      .then(registered("u1", "a1", "m1"))
      .then(removeFile("a1"))
      .then(authorize("u2", "a2", "m1"))
      .then(tick)
      .then(tick)
      .expect(and {
        not(claimable(state, "m1")),
        state.now >= state.policies.get("u2").expires,
        state.now < cutoff(state.pending.get("u2")),
      })
      .then(tick)
      .then(cleanupPending("u2"))
      .expect(and {
        not(claimable(state, "m1")),
        orphan(state, "m1"),
        state.retirements.get("m1").notBefore == state.now + RETIREMENT_WAIT,
      })
}

module uploadsTestByAuthorization {
  import uploads_test(
    WITH_RESET = "authorization",
  ).*
}

module uploadsTestNoReset {
  import uploads_test(
    WITH_RESET = "none",
  ).*
}
