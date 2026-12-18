# ADR 1006: Work waits by account, and limits on counts bound memory

- Status: Proposed
- Date: 2026-12-17
- Replaces, once accepted: [ADR 0009](0009-writes-wait-before-they-hold.md),
  [ADR 0010](0010-pool-connections-by-account.md) and
  [ADR 0011](0011-write-work-in-turns.md)

## Context

The three ADRs made one account's flood harmless to others: writes wait before
they hold anything, connections go round by account, and a write takes working
memory in turns. Those measurements stand.

The memory part does not. ADR 0011 reserves four times the body. Later
measurements on the old API found that memory follows the number of JSON values.
A tag of 17 bytes takes about 530 bytes once parsed, and a write copies it again. A
read of 100 items with very many tags added about 500 MiB, and sixteen at once
reached about 5 GiB. Reads take no turn for memory. Each figure comes from one run
with generated data on one machine. ADR 0011's factor does not hold for such bodies.

## Decision

Kept:

- A write is admitted after authorization and before its body is read. One runs and
  one more may read its body for an account and a library. The rest wait and hold
  nothing.
- Writes of a library take turns by account before they open a transaction.
- Pool connections are handed out by account.
- The caps on waiting writes, the order within an account and the rule that a large
  write is not skipped for a smaller one.
- The deadlines for statements, locks, storage and shutdown.
- A wait ends after 30 seconds with `503` and `Retry-After`. xotero sets no limit on
  requests for an account.
- The proxy reads whole bodies and buffers responses.

Changed:

- Memory is bounded by the shape of a message. Each message has a limit on bytes
  and a limit on counts, and is read into types. [API-NEXT.md](../API-NEXT.md#limits)
  proposes the numbers.
- The operator sets one total for working memory. Writes, pages, searches and exports
  all take their reserve from it. The server refuses to start if the total is smaller
  than the largest single reserve.
- The reserve for a request is the measured memory of the worst request that the
  limits allow, per byte. It is not a guess. A test sends that request and fails if
  the server takes more than the reserve.
- Reads take a reserve too. A page of changes is built while it is read from the
  database. It stops at its byte limit but holds at least one whole command, so its
  reserve is the larger of the limit and the largest encoded command. The number of
  search results is limited too.
- Login, group and administration routes have small limits on bodies and take the
  same queue for connections.

## Consequences

- The total is a hard bound only for work that takes a reserve. Responses that wait
  for a slow client are the proxy's, as today.
- A client that sends many small requests uses more of the server than its bytes
  say. The turns by account bound the harm to others and not the cost.
- The worst request has to be found again when a command or a limit changes. The
  test names the limits it covers.

## Open

The [prototype of the gate](../GATE.md#1107-the-server) kept the proposed limits and found
what the total still needs:

- The allocator has to return freed memory, or resident memory passes the total while the
  reserves stay within it. A fixed threshold for large blocks did this in the prototype.
  Another allocator may do as well.
- The buffers that a database connection keeps after a large request have to come off the
  total, or be given back.
- The reserve for each kind of work. The prototype used 64 MiB for a request of commands,
  16 MiB for a page, 1 MiB for a search and 24 MiB for the text of a file of at most 4 MiB.
