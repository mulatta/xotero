# ADR 0009: Writes wait before they hold a body or a connection

- Status: Accepted
- Replaced by: [ADR 1006](1006-admission-and-memory.md). The code still follows this record, and
  no route writes to a library since task 1110
- Date: 2026-12-17
- Supersedes: [ADR 0006](0006-no-request-in-flight-limit.md)
- Extended by: [ADR 0010](0010-pool-connections-by-account.md) and
  [ADR 0011](0011-write-work-in-turns.md)

## Context

ADR 0006 kept no limit on requests in flight. It held that the wait for a
database connection is already a bounded queue. A multi-user measurement
showed that one account can make every other account wait: 200 concurrent
writes from one account to its own library left another account's read
without an answer within 30 seconds in 185 of 225 probes.

The cause is where a write waits. It buffers its body under the shared
1 GiB budget, opens a transaction, and only then waits for the library row
with `select version from library ... for update`. A waiting write holds a
pool connection and its body. The queues it stands in, the pool and the
body budget, are first come first served and do not know who sent a
request. So one account's waiting writes hold all 10 connections and the
body budget.

Three prototypes were measured against the same attacks, with probes sent
at fixed times, 3 runs each, 225 probes a cell.

| Scenario, victim | No change | Writer turns only | Admission and turns | 8 requests per account and a writer queue |
| --- | --- | --- | --- | --- |
| Write flood, another account's write, p95 | 29.9 s, 188 unanswered | 1.99 s | 12 ms | 14 ms |
| Two flooding accounts, write p95 | 25.9 s | 2.00 s | 12 ms | 13 ms |
| Group library, another member's write, p95 | all unanswered | 3.21 s | 0.81 s | 3.38 s |
| Flood spread over 12 group libraries, write p95 | 2.19 s | 56 ms | 46 ms | 16 ms |
| Read flood, another account's read, p50 | 190 ms | 189 ms | 190 ms | 1.8 ms |
| Lone heavy writer, items per second | 1002 to 1029 | 1006 to 1019 | 982 to 1005 | 961 to 981 |
| Lone heavy reader, requests per second | 1023 to 1026 | 1005 to 1024 | 1010 to 1026 | 874 to 882 |
| Write flood, peak server memory | 4.0 to 4.2 GiB | 3.6 to 3.9 GiB | 0.35 to 0.42 GiB | 1.0 to 1.2 GiB |

Turns alone protect the pool but not the body budget. A cap of 8 requests
per account protects both by refusing: it answered the flood with 5888 to
11807 refusals where admission answered 239, and it costs a lone reader 14
percent. Its number sits between one browser's peak of 7 and the pool size
of 10, so it has to be chosen again whenever either changes.

## Decision

- A write to the data API is admitted after authorization and before its
  body is read. For one account and one library, one write runs and one
  more may read its body. Further writes of that pair wait and hold
  neither body bytes nor a connection.
- For each library, admitted writes take turns before they open a
  transaction. The turn rotates by account, in arrival order within an
  account, and is held until commit or rollback. One helper owns the turn
  and the transaction for object, setting, tag, full-text and file writes.
  A change to an existing group takes the turn of the group's library. No
  turn is held while a body is read or storage is contacted.
- A write waits at most 30 seconds for admission and 30 seconds for its
  turn, the pool's own acquire timeout. Past either it gets `503` with
  `Retry-After: 1` before any change applies. At most 256 writes of one
  account and 4096 in all may wait; a further one gets the same `503`.
- PostgreSQL's row locks, version checks and authority checks stay as they
  are. The queues only decide who waits where.
- xotero adds no limit on requests per account.

## Consequences

- A write to another library stays at its unloaded latency while one
  account floods. A member of the same group library waits for about one
  of the flooding account's transactions before each of its own.
- A flooding client is refused only after 30 seconds of waiting, with a
  `503` it receives, where the cap closed the connection on a body in
  transit.
- Reads are not protected by this decision. Under a read flood another
  account's read waits about 190 ms for a connection. Scheduling pool
  checkouts by account is the next unit, decided from that number. It
  needs a store handle around the pool, since sqlx offers no hook before a
  checkout.
- Memory is not bounded by this decision. A flood spread over 12 libraries
  reached 3.9 GiB. A later measurement found three parts in it: freed
  memory that glibc kept, which the server now gives back, responses not
  yet sent to slow clients, and a working copy of up to 3.4 times each
  body. The body budget counts none of the last two. Counting bytes per
  account would not bound them.
- The queues live in the serving process and rely on one serving process
  for a database, which the startup advisory lock ensures. A second
  process would keep writes correct, since the row lock still orders them.
- Transactions outside the helper keep waiting in PostgreSQL: key and
  admin management, group creation, login, invitations, the collector and
  file signing.
- Unauthenticated requests, the authentication step itself, and the group
  and administration routes are outside admission. A group change waits
  for its turn with no bound on how many wait.
- The build that shipped was measured against the same attacks, 3 runs.
  Another account's write had a p95 of 10 ms under the write flood, and a
  member of the flooded group library a p95 of 0.68 s.
- The waiting bounds of 256 and 4096 are guesses that no measurement
  reached. Two for a pair is the smallest number that lets a transfer
  overlap a running write.

## Alternatives

- A limit of 8 requests per account with a writer queue. It protected
  every measured case and reads too, but by refusing work, with a number
  tied to the pool size, and it left a group member waiting 3.4 seconds.
- Handing out pool connections round robin by account. It protected reads
  and kept a lone client's throughput, but writes still waited 1 to 2
  seconds behind the body budget, and the prototype needed a patched sqlx.
- Writer turns without admission. The pool stayed free, and writes still
  waited up to 2 seconds for the body budget.
- `429`, as Zotero's dataserver answers its per-user limits. The pinned
  Web Library's API client retries only `408` and `5xx`.
