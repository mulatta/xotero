// -*- mode: Bluespec; -*-
// The ticket rule alone, over a longer time than spec/sync.qnt can afford.
//
// A command is a ticket that is valid for W after the time in its id. The server keeps
// each outcome for KEEP after the decision. S is how far ahead a client clock may be.
// The clock of the server can go back twice. The server acts on a time that it stores
// and that never goes back. A restore takes the outcomes and the stored time back to a
// backup, while the clock goes on.
//
// Invariants:
// - exactlyOnce: no command is decided twice in one history of the database.
// - noLie: a command whose outcome the server holds is never called expired.
// - accepted: a command that has no outcome, is younger than W and is at most S ahead is
//   decided when it arrives. A server that refuses everything fails this one.
//
// Each module after ticketsRestore drops one part of the rule and breaks an invariant.
// The check searches every state of ticketsOk and ticketsRestore with TLC.
//
// Not covered: answers, clients and the feed. spec/sync.qnt has the same rule with them.
module tickets {
  const W: int
  const S: int
  const KEEP: int
  const END: int
  const RESTORES: int
  const EXPIRE: bool
  const FUTURE_CHECK: bool
  const EXPIRE_FIRST: bool
  const FLOOR: bool
  const TOLERANCE: bool

  pure val IDS = Set("a", "b")
  pure val OFFSETS = Set(-1, 0, 1, 2)
  pure val NONE = -100

  // What a restore takes back. count is the number of decisions in this history.
  type Db = { kept: str -> int, count: str -> int, floor: int }

  var now: int
  var stamp: str -> int
  var db: Db
  var backup: Set[Db]
  var lied: bool
  var shut: bool
  var asked: bool
  var backs: int
  var restores: int

  // The time the server acts on. With FLOOR it never goes back, whatever the clock does.
  val time = if (FLOOR and db.floor > now) db.floor else now

  action init = all {
    now' = 0,
    stamp' = IDS.mapBy(_ => NONE),
    db' = { kept: IDS.mapBy(_ => NONE), count: IDS.mapBy(_ => 0), floor: 0 },
    backup' = Set(),
    lied' = false,
    shut' = false,
    asked' = false,
    backs' = 0,
    restores' = 0,
  }

  action keepServer = all {
    db' = db,
    backup' = backup,
    lied' = lied,
    shut' = shut,
    asked' = asked,
    restores' = restores,
  }

  action tick = all {
    now < END,
    now' = now + 1,
    stamp' = stamp,
    backs' = backs,
    keepServer,
  }

  action back = all {
    now > 0,
    backs < 2,
    now' = now - 1,
    backs' = backs + 1,
    stamp' = stamp,
    keepServer,
  }

  action create(id: str, d: int): bool = all {
    stamp.get(id) == NONE,
    stamp' = stamp.set(id, now + d),
    now' = now,
    backs' = backs,
    keepServer,
  }

  def remembered(id: str): bool = db.kept.get(id) != NONE
  def expired(id: str): bool = EXPIRE and stamp.get(id) + W <= time
  def early(id: str): bool = FUTURE_CHECK and stamp.get(id) > time + (if (TOLERANCE) S else 0)
  def eligible(id: str): bool = not(remembered(id)) and stamp.get(id) + W > time and stamp.get(id) <= time + S

  action deliver(id: str): bool = all {
    stamp.get(id) != NONE,
    now' = now,
    stamp' = stamp,
    backs' = backs,
    backup' = backup,
    restores' = restores,
    if (EXPIRE_FIRST and expired(id)) all {
      lied' = (lied or remembered(id)),
      shut' = (shut or eligible(id)),
      asked' = (asked or (db.count.get(id) > 0 and not(remembered(id)))),
      db' = { ...db, floor: time },
    } else if (remembered(id)) all {
      lied' = lied,
      shut' = shut,
      asked' = asked,
      db' = { ...db, floor: time },
    } else if (early(id) or expired(id)) all {
      lied' = lied,
      shut' = (shut or eligible(id)),
      asked' = (asked or (expired(id) and db.count.get(id) > 0)),
      db' = { ...db, floor: time },
    } else all {
      lied' = lied,
      shut' = shut,
      asked' = asked,
      db' = { kept: db.kept.set(id, time), count: db.count.set(id, db.count.get(id) + 1), floor: time },
    },
  }

  action forget(id: str): bool = all {
    remembered(id),
    time >= db.kept.get(id) + KEEP,
    db' = { ...db, kept: db.kept.set(id, NONE), floor: time },
    now' = now,
    stamp' = stamp,
    backs' = backs,
    backup' = backup,
    lied' = lied,
    shut' = shut,
    asked' = asked,
    restores' = restores,
  }

  action save = all {
    restores < RESTORES,
    backup == Set(),
    backup' = Set(db),
    db' = db,
    now' = now,
    stamp' = stamp,
    backs' = backs,
    lied' = lied,
    shut' = shut,
    asked' = asked,
    restores' = restores,
  }

  action restore = all {
    restores < RESTORES,
    backup != Set(),
    nondet old = backup.oneOf()
    db' = old,
    backup' = Set(),
    restores' = restores + 1,
    now' = now,
    stamp' = stamp,
    backs' = backs,
    lied' = lied,
    shut' = shut,
    asked' = asked,
  }

  action step = any {
    tick,
    back,
    save,
    restore,
    nondet id = IDS.oneOf()
    any {
      deliver(id),
      forget(id),
      nondet d = OFFSETS.oneOf()
      create(id, d),
    },
  }

  val exactlyOnce = IDS.forall(i => db.count.get(i) <= 1)
  val noLie = not(lied)
  val accepted = not(shut)

  // Witnesses
  val decidedOnce = IDS.exists(i => db.count.get(i) == 1)
  val decidedOnLastDay = IDS.exists(i => db.kept.get(i) != NONE and db.kept.get(i) == stamp.get(i) + W - 1)
  val decidedAhead = IDS.exists(i => db.kept.get(i) != NONE and db.kept.get(i) == stamp.get(i) - S)
  val forgottenAndAsked = asked
  val clockWentBack = now < db.floor
  val decisionLost = restores > 0 and IDS.exists(i => stamp.get(i) != NONE and db.count.get(i) == 0 and db.floor > stamp.get(i))
}

module ticketsOk {
  import tickets(W = 3, S = 1, KEEP = 4, END = 10, RESTORES = 0, EXPIRE = true, FUTURE_CHECK = true, EXPIRE_FIRST = false, FLOOR = true, TOLERANCE = true).*
}

// The limits of the server, with one day as the unit, for traces that the integration check
// plays against it. event names the last step and what the server answers to a delivery.
module ticketsServer {
  import tickets(W = 90, S = 1, KEEP = 91, END = 400, RESTORES = 1, EXPIRE = true, FUTURE_CHECK = true, EXPIRE_FIRST = false, FLOOR = true, TOLERANCE = true).*

  var event: { kind: str, id: str, answer: str }

  // Time moves in jumps, so that a short trace reaches the limits.
  pure val JUMPS = Set(1, 89, 90, 91)
  pure val AGES = Set(-90, -89, 0, 1, 2)

  def answer(id: str): str =
    if (remembered(id)) "repeat"
    else if (early(id)) "early"
    else if (expired(id)) "expired"
    else "decided"

  action did(kind: str, id: str): bool = event' = { kind: kind, id: id, answer: "" }

  action jump(d: int): bool = all {
    now + d <= END,
    now' = now + d,
    stamp' = stamp,
    backs' = backs,
    keepServer,
  }

  action start = all { init, did("start", "") }

  action play = any {
    all { nondet d = JUMPS.oneOf() jump(d), did("forward", "") },
    all { back, did("back", "") },
    all { save, did("save", "") },
    all { restore, did("restore", "") },
    all { event.answer == "decided" or event.kind.in(Set("sweep", "restore")), jump(0), did("restart", "") },
    nondet id = IDS.oneOf()
    any {
      all { nondet d = AGES.oneOf() create(id, d), did("create", id) },
      all { forget(id), did("sweep", id) },
      // The server forgets at KEEP sharp, so it never answers from an outcome that is due.
      all {
        not(remembered(id) and time >= db.kept.get(id) + KEEP),
        event' = { kind: "deliver", id: id, answer: answer(id) },
        deliver(id),
      },
    },
  }
}

module ticketsRestore {
  import tickets(W = 3, S = 1, KEEP = 4, END = 8, RESTORES = 1, EXPIRE = true, FUTURE_CHECK = true, EXPIRE_FIRST = false, FLOOR = true, TOLERANCE = true).*
}

module ticketsNoExpiry {
  import tickets(W = 3, S = 1, KEEP = 4, END = 10, RESTORES = 0, EXPIRE = false, FUTURE_CHECK = true, EXPIRE_FIRST = false, FLOOR = true, TOLERANCE = true).*
}

module ticketsShortKeep {
  import tickets(W = 3, S = 1, KEEP = 3, END = 10, RESTORES = 0, EXPIRE = true, FUTURE_CHECK = true, EXPIRE_FIRST = false, FLOOR = true, TOLERANCE = true).*
}

module ticketsNoFutureCheck {
  import tickets(W = 3, S = 1, KEEP = 4, END = 10, RESTORES = 0, EXPIRE = true, FUTURE_CHECK = false, EXPIRE_FIRST = false, FLOOR = true, TOLERANCE = true).*
}

module ticketsExpireFirst {
  import tickets(W = 3, S = 1, KEEP = 4, END = 10, RESTORES = 0, EXPIRE = true, FUTURE_CHECK = true, EXPIRE_FIRST = true, FLOOR = true, TOLERANCE = true).*
}

module ticketsNoFloor {
  import tickets(W = 3, S = 1, KEEP = 4, END = 10, RESTORES = 0, EXPIRE = true, FUTURE_CHECK = true, EXPIRE_FIRST = false, FLOOR = false, TOLERANCE = true).*
}

module ticketsNoTolerance {
  import tickets(W = 3, S = 1, KEEP = 4, END = 10, RESTORES = 0, EXPIRE = true, FUTURE_CHECK = true, EXPIRE_FIRST = false, FLOOR = true, TOLERANCE = false).*
}
