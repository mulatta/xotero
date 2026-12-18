# ADR 1001: Server stack and boundaries

- Status: Accepted on conditions on 2026-12-18. The
  [roadmap](../ROADMAP.md#conditions-of-the-acceptance) lists them
- Date: 2026-12-17
- Replaces: [ADR 0001](0001-server-stack.md)

## Context

ADR 0001 chose the stack to reproduce Zotero's HTTP details. That reason goes
with [ADR 1000](1000-own-offline-client.md). The choice has to stand on its own.

## Decision

- The server stays a Rust service on Tokio, Axum, Tower, SQLx and PostgreSQL,
  with an S3-compatible bucket. The accounts, the queues, the pool and the file
  code run on it today and are kept.
- The API is HTTP with JSON bodies under `/v1`. Every body is read into the type
  of its route. No handler receives a general JSON tree.
- Each route declares the access it needs where the route is defined. A route
  without a declaration does not compile.
- From alpha on a breaking change gets a new path prefix. A client names its protocol version,
  and the server tells a client that is too old to update. The client then keeps
  its outbox and stops syncing.
- Types and rules that need no database stay in a crate without database and HTTP
  dependencies. The server uses them natively. The client gets its types
  generated from the same source.
- WebAssembly is used for the client's database engine only. The client shares types
  with the server and no Rust code.
- gRPC is not used.
- One server process serves one database. The queues of
  [ADR 1006](1006-admission-and-memory.md) and the startup lock rely on it.

## Consequences

- The client is written in another language than the server. Generated types keep
  the messages equal, and the rules of the client still need tests of their own.
- A client can be older than the server for months, because it works offline.
  The server has to accept the commands of old clients or refuse them with a
  reason that the client can show.

## Alternatives

- A binary format such as CBOR or Protocol Buffers. It would make messages
  smaller. JSON can be read in a browser's tools and in logs. Revisit it if the
  first load of a large library spends its time in parsing.
- A sync engine as a service beside the server. It replaces the feed only, and
  permissions, conflicts and files stay with xotero.
