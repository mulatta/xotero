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
  and a limit on counts, and is read into types. [API.md](../API.md#limits)
  has the numbers.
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

- The total is a hard bound only for work that takes a reserve. A response keeps the
  reserve of its request until the client has taken it. A slow client loses its
  connection when another request waits for the memory.
- The two translation processes are outside the total. The one for files has a limit of
  its own, 1 GiB, and the one for lookups has none.
- A client that sends many small requests uses more of the server than its bytes
  say. The turns by account bound the harm to others and not the cost.
- The worst request has to be found again when a command or a limit changes. The
  test names the limits it covers.

## Settled by task 1118

The [prototype of the gate](../GATE.md#1107-the-server) used another database driver and
left four points open. Task 1118 [measured them](../GATE.md#1118-the-memory-of-the-server)
on the server. [DESIGN.md](../DESIGN.md#memory) has the numbers in force.

- **A reserve belongs to the kind of work and not to the size of the body.** The kind is a
  part of each row in the table of routes. A small request for commands therefore takes as
  much of the total as the worst one. With the default total six of them work at once, and
  the others wait for their turn. A reserve that follows the body would need
  a bound for what the server reads from its database, which the body does not tell.
- **The total covers more than the reserves.** It holds 48 MiB for the idle server with a
  thousand open requests, and 2 MiB for each connection of the pool. An open request that
  waits takes 36 KiB, also on a connection that carried a large body before. The number of open requests is bound by the limit on open files of
  the service.
- **Connections give their buffers back.** The prototype proposed to send values of 256 KiB
  and more by `COPY`, because a connection kept up to 44 MiB. sqlx can drop its buffers when
  a connection goes back into the pool. A connection then keeps under 1 MiB, and the server
  needs no second way to write a value. The price is the reserve of a request for commands,
  64 MiB, where the prototype reached 24 MiB with `COPY`.
- **The allocator needs both settings.** The fixed threshold for large blocks is not enough.
  A conversion builds its answer from small blocks, and without `malloc_trim` after each
  large request the server passed its total within a minute.
- **A slow client gives way.** An answer holds its reserve until the socket took it, so one
  account that did not read its answers could stop every other account. Answers outside the
  total would break the bound. The server closes such a connection after a third of
  the acquire timeout, and only while a request waits for memory. Behind a proxy that
  buffers responses no client is slow.
- **What a request reads is limited too.** A small request could make the server read a
  hundred notes of 12 MiB, or a record with any number of cells. The server compares the
  length of an old value before it reads it. The cells that a purge reads and the parents
  that a move reads end at 10,000 each, and a list ends at 4 MiB.

Not covered by the total: the head of a request, which the proxy limits, and memory that a
kernel holds for a socket.

## No record has more cells than a purge reads

A removed tag, collection or link keeps its cell. Without a bound a record can grow past the
10,000 cells that a purge reads, and no command can purge it then. The owner decided on
2026-12-27 that the server refuses the command that adds a cell past that number. Every cell
of the record counts, and the bound is the one constant of the purge. One cell is kept for
`trashed` while a record has none, because the screen deletes for good from the trash. A
record that an earlier version wrote past the number stays as it is, and its purge gets `413`.
A record that an earlier version left with exactly the number and no `trashed` gets no
`trashed`, so the API purges it where it is and the screen cannot delete it. The bound is one
of a record. The colours of tags are cells of the library, which no command purges, and have
no bound.
[API.md](../API.md#limits) has the rule.
