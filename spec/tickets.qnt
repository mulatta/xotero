// A command is a ticket that is valid for W after the time in its id. The server keeps
// each outcome for KEEP after the decision. S is how far ahead a client clock may be.
// The clock of the server can go back twice. The server acts on a time that it stores
// and that never goes back.
module tickets {
  const W: int
  const S: int
  const KEEP: int
  const EXPIRE: bool
  const FUTURE_CHECK: bool
  const EXPIRE_FIRST: bool
  const FLOOR: bool

  pure val IDS = Set("a", "b")
  pure val OFFSETS = Set(-1, 0, 1, 2)
  pure val END = 10
  pure val NONE = -100

  var now: int
  var stamp: str -> int
  var kept: str -> int
  var count: str -> int
  var lied: bool
  var floor: int
  var backs: int

  // The time the server acts on. With FLOOR it never goes back, whatever the clock does.
  val time = if (FLOOR and floor > now) floor else now

  action init = all {
    now' = 0,
    stamp' = IDS.mapBy(_ => NONE),
    kept' = IDS.mapBy(_ => NONE),
    count' = IDS.mapBy(_ => 0),
    lied' = false,
    floor' = 0,
    backs' = 0,
  }

  action tick = all {
    now < END,
    now' = now + 1,
    stamp' = stamp,
    kept' = kept,
    count' = count,
    lied' = lied,
    floor' = floor,
    backs' = backs,
  }

  action back = all {
    now > 0,
    backs < 2,
    now' = now - 1,
    backs' = backs + 1,
    stamp' = stamp,
    kept' = kept,
    count' = count,
    lied' = lied,
    floor' = floor,
  }

  action create(id: str, d: int): bool = all {
    stamp.get(id) == NONE,
    stamp' = stamp.set(id, now + d),
    now' = now,
    kept' = kept,
    count' = count,
    lied' = lied,
    floor' = floor,
    backs' = backs,
  }

  def expired(id: str): bool = EXPIRE and stamp.get(id) + W <= time
  def remembered(id: str): bool = kept.get(id) != NONE

  action deliver(id: str): bool = all {
    stamp.get(id) != NONE,
    now' = now,
    stamp' = stamp,
    floor' = time,
    backs' = backs,
    if (EXPIRE_FIRST and expired(id)) all {
      lied' = (lied or remembered(id)),
      kept' = kept,
      count' = count,
    } else if (remembered(id)) all {
      lied' = lied,
      kept' = kept,
      count' = count,
    } else if (FUTURE_CHECK and stamp.get(id) > time + S) all {
      lied' = lied,
      kept' = kept,
      count' = count,
    } else if (expired(id)) all {
      lied' = lied,
      kept' = kept,
      count' = count,
    } else all {
      lied' = lied,
      kept' = kept.set(id, time),
      count' = count.set(id, count.get(id) + 1),
    },
  }

  action forget(id: str): bool = all {
    remembered(id),
    time >= kept.get(id) + KEEP,
    kept' = kept.set(id, NONE),
    now' = now,
    stamp' = stamp,
    count' = count,
    lied' = lied,
    floor' = time,
    backs' = backs,
  }

  action step = any {
    tick,
    back,
    nondet id = IDS.oneOf()
    nondet d = OFFSETS.oneOf()
    create(id, d),
    nondet id = IDS.oneOf()
    deliver(id),
    nondet id = IDS.oneOf()
    forget(id),
  }

  val exactlyOnce = IDS.forall(i => count.get(i) <= 1)
  val noLie = not(lied)
  val safe = exactlyOnce and noLie
  val decidedOnce = IDS.exists(i => count.get(i) == 1)
  val forgottenAndAsked = IDS.exists(i => count.get(i) == 1 and not(remembered(i)) and stamp.get(i) + W <= time)
}

module ticketsOk {
  import tickets(W = 3, S = 1, KEEP = 4, EXPIRE = true, FUTURE_CHECK = true, EXPIRE_FIRST = false, FLOOR = true).*
}
module ticketsNoExpiry {
  import tickets(W = 3, S = 1, KEEP = 4, EXPIRE = false, FUTURE_CHECK = true, EXPIRE_FIRST = false, FLOOR = true).*
}
module ticketsShortKeep {
  import tickets(W = 3, S = 1, KEEP = 3, EXPIRE = true, FUTURE_CHECK = true, EXPIRE_FIRST = false, FLOOR = true).*
}
module ticketsNoFutureCheck {
  import tickets(W = 3, S = 1, KEEP = 4, EXPIRE = true, FUTURE_CHECK = false, EXPIRE_FIRST = false, FLOOR = true).*
}
module ticketsExpireFirst {
  import tickets(W = 3, S = 1, KEEP = 4, EXPIRE = true, FUTURE_CHECK = true, EXPIRE_FIRST = true, FLOOR = true).*
}

module ticketsNoFloor {
  import tickets(W = 3, S = 1, KEEP = 4, EXPIRE = true, FUTURE_CHECK = true, EXPIRE_FIRST = false, FLOOR = false).*
}
