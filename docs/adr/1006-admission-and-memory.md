# ADR 1006: Work waits by account, and limits on counts bound memory

- Status: Accepted on conditions on 2026-12-18. The
  [roadmap](../ROADMAP.md#conditions-of-the-acceptance) lists them
- Date: 2026-12-17
- Replaces: [ADR 0009](0009-writes-wait-before-they-hold.md),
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
- A translation process serves two requests at once. The others wait in turns by
  account, and their wait ends as the wait of a write does. The number of waiting
  requests has no limit. A request whose time is up gives its slot back, while the
  translation server may still work on it.

## Consequences

- The total is a hard bound only for work that takes a reserve. Responses that wait
  for a slow client are the proxy's, as today.
- The two translation processes are outside the total and have no memory limit. Task
  1118 can set one from a measurement.
- A client that sends many small requests uses more of the server than its bytes
  say. The turns by account bound the harm to others and not the cost.
- The worst request has to be found again when a command or a limit changes. The
  test names the limits it covers.

## Open

The [prototype of the gate](../GATE.md#1107-the-server) kept the proposed limits and found
what the total still needs:

- The allocator has to return freed memory, or resident memory passes the total while the
  reserves stay within it. Proposed: the allocator of the C library with its threshold
  for large blocks fixed at 128 KiB, set by the server when it starts. jemalloc and
  mimalloc kept more memory in the prototype, or did less work when they kept less.
- A large value must not travel in the message that binds a statement, because the
  driver holds that message twice and its connection keeps the buffers. Proposed: values
  of 256 KiB and more go to the database by `COPY` in slices. A connection then keeps
  1.5 MiB and no longer 44 MiB, and a request of commands needs 24 MiB and no longer 64 MiB.
- The total then has to cover the reserves, 8 MiB for the idle server and 1.5 MiB for each
  connection of the pool.
- The reserve for each kind of work. The prototype used 24 MiB for a request of commands,
  24 MiB for a page, 1 MiB for a search and 24 MiB for the text of a file of at most 4 MiB.
  Task 1114 set the limit for that text to 1 MiB.

The prototype used another database driver than the server will. The figures for a
connection have to be measured again there. Task 1118 does that under more accounts than
fit the total.
