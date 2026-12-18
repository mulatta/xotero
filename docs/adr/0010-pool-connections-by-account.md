# ADR 0010: Pool connections are handed out by account

- Status: Accepted
- Replaced by: [ADR 1006](1006-admission-and-memory.md). The code follows this record until task 1110
  deletes it
- Date: 2026-12-17
- Extends: [ADR 0009](0009-writes-wait-before-they-hold.md)

## Context

ADR 0009 made writes wait before they hold a body or a connection. It left
reads unprotected. The sqlx pool hands connections out first come first
served, so under a flood of reads from one account another account's read
waited behind the whole queue: 185 ms at the median, measured in 3 runs.
sqlx offers no hook before a checkout, and the earlier prototype of a fair
pool needed a patched sqlx.

## Decision

- One store handle owns the server pool. Serving code gets a connection or
  a transaction only through it, and each checkout names its holder: an
  account, a presented credential that is not authenticated yet, or a
  class for work with no account. The classes are anonymous pages,
  readiness, the stream and the collector.
- At most as many checkouts as the pool has connections are out at once.
  When all are out, waiters take turns by holder, in arrival order within
  a holder.
- A place is given back only after its connection is back in the pool, so
  the pool's own queue never decides the order.
- One deadline, the pool acquire timeout, covers the wait for a place and
  for the connection. Past it the request gets the same `503` as before.
- Library turns, checkouts and upload slots use one rotation structure.
- xotero still adds no limit on requests per account and refuses nothing
  that it did not refuse before.

## Consequences

- Under the same read flood another account's read took 4.8 ms at the
  median and 7.8 ms at p95, and its wait for a connection fell from 183 ms
  to 2.8 ms. Measured in 3 runs, base and change alternating.
- A lone heavy reader and a lone heavy writer kept their throughput within
  run-to-run spread, over 3 and 6 runs.
- An account alone on the server can still hold every connection. Its
  requests give way only when another holder waits.
- Requests with distinct invalid credentials each count as their own
  holder, so a flood of them is ordered as it was before, first come first
  served among themselves. Every anonymous page shares one holder.
- A write can wait up to the acquire timeout for its library turn and then
  again for a connection, as it could before.
- The handle returns a connection through `PoolConnection::return_to_pool`,
  which sqlx 0.8 exposes but hides from its documentation. A sqlx upgrade
  has to check it.
- The request log's `pool_wait_ms` now includes the wait for a place.
- The command line tools, migrations, the startup lock connection and the
  stream's notification listener use their own connections and stay
  outside the handle.

## Alternatives

- A patched sqlx with a fair queue inside the pool. It measured the same
  protection and would have to be carried across sqlx releases.
- A limit on requests per account. ADR 0009 rejected it: it protects by
  refusing work and its number depends on the pool size.
- A task-local that carries the account to the checkout. A request that
  missed it would fall into a shared class without an error. The holder is
  an argument, so a checkout cannot be written without one.
