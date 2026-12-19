# ADR 0011: Writes take turns for working memory

- Status: Accepted
- Replaced by: [ADR 1006](1006-admission-and-memory.md). The code still follows this record, and
  no route writes to a library since task 1110
- Date: 2026-12-17
- Extends: [ADR 0009](0009-writes-wait-before-they-hold.md)

## Context

ADR 0009 left the memory of writes unbounded. The request body budget counts
the body, and a write uses up to 3.4 times a large body while it parses,
saves and reports it. Its response then stays in memory until the client has
read it.

The first plan was to reserve four times the body length before the body is
read and to hold it until the last response byte has left. A prototype was
measured with clients connected straight to xotero, 3 runs. One account then
kept the whole budget by leaving 32 responses of 8 MiB unread, until the
300 s bound on a stalled response closed them. One upload that declared
256 MiB and sent 64 bytes did the same without a bound. Every write of
another account got `503` meanwhile. The fault is a shared reservation held
while the server waits for a client.

The proxy in front of xotero already removes that wait. The README requires
it to read the whole request body first and to cut slow clients, and Nginx
also buffers responses by default. Behind Nginx with its defaults none of
these attacks refused a write. What remains there is the memory of the
server's own work.

## Decision

- Transfer and work are counted apart. The request body budget keeps its
  size, its setting and its two second wait.
- After its body is complete, an admitted write with a body takes four times
  the decoded length from a work budget. It gives the grant back when the
  handler returns, before the response is sent.
- The work budget is fixed at four times the largest body, 1 GiB, so the
  largest body runs alone and needs no exception.
- Waiters take turns by account in the rotation of ADR 0010, which now
  carries a weight. A write at the head that does not fit is not skipped for
  a smaller one, so a large write is not starved.
- A write waits for the pool acquire timeout. Past it the write gets `503`
  with `Retry-After: 1` before any change applies.
- xotero still adds no limit for one account.

## Consequences

- One account wrote 24.5 MB batches to 24 group libraries through Nginx.
  Peak resident memory fell from 2195 to 2272 MiB to 1522 to 1529 MiB, and
  the median of another account's small write from 214 to 275 ms to 96 to
  131 ms. Nothing was refused. Measured in 3 runs, base and change
  alternating, with 8 probes a run.
- The loading account lost about 6 percent of its throughput. Writes to one
  library kept theirs.
- Bodies of 256 MiB take the whole budget one at a time. While one account
  looped them, another account's small write took 76 to 122 ms at the median
  instead of 11 to 14 ms.
- A large write that waits for its library or a row lock keeps its grant, so
  it can delay writes to other libraries until it ends.
- Bodies that wait for work still count against the request body budget.
- This is not a hard bound. A small change to large stored objects is not
  charged for the objects it loads. Deletes without a body and PDF delta
  bodies take no grant.
- Unread responses stay uncounted. They matter only behind a proxy that does
  not buffer responses, where the bound on a stalled response ends them.

## Alternatives

- The reservation from the first byte to the last, as described above. Under
  the load over 24 libraries it peaked at 706 to 739 MiB, refused 57 to 69
  of the loading account's writes, and let one client hold the budget.
- Closing the stalled connections of the largest holder when another account
  waits. A client that sends a byte now and then is never stalled, and a
  closed connection can hide a write that was committed.
- Spooling transfers to disk inside xotero. Nginx already does it.
