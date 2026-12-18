# ADR 1000: Leave the Zotero API and build an offline client

- Status: Accepted on conditions on 2026-12-18. The
  [roadmap](../ROADMAP.md#conditions-of-the-acceptance) lists them
- Date: 2026-12-17

The ADRs from 1000 on describe the second generation of xotero. They are one
series and were accepted together. If a condition of the acceptance fails, the owner
decides again about the ADR that it belongs to. For the old code, until task 1110 deletes
it, the ADRs below 1000 hold.

## Context

xotero speaks the public Zotero API, and pinned Web Library is its only client.
Both choices got the server working early. They now shape it in ways that the
product does not need.

- The API is made of whole items as JSON documents. A change of one tag sends the
  full list of tags. The server loads, checks and stores the whole item, and a
  batch returns it. The memory of a request follows the number of JSON values and
  not its size, so no limit on bytes bounds it.
- Nearly a third of the server's Rust code serves Zotero's item rules, query
  parameters and export formats.
- Web Library works only online. It keeps no copy of the library and no queue
  of changes.
- The `web-library` package carries nine patches. Each new workflow adds to
  them, and each new pin has to be checked against all of them.

The product is meant to stand alone, with a web client first and a desktop
client later, and it has to work offline. Leaving the API costs least before the
first release.

## Decision

- xotero gets an API of its own. Compatibility with the Zotero API is no longer
  a goal.
- xotero gets a client of its own that works offline on a copy of the library.
- The API comes first. Work on the client's screens starts when the prototype
  has passed its [gate](../ROADMAP.md#gate-prototype).
- The old API and Web Library are deleted before the new API is built. Nothing is kept
  compatible before alpha.
- A user brings a library from Zotero through an import, after alpha. xotero does not
  sync with Zotero.

| ADR | Decides | Takes the place of |
| --- | --- | --- |
| [1001](1001-server-stack-and-boundaries.md) | Server stack and boundaries | 0001 |
| [1002](1002-commands-and-change-feed.md) | Sync with commands and a change feed | The Zotero data API |
| [1003](1003-own-item-schema.md) | Item types, fields and validation | The bundled schema and JSONB objects |
| [1004](1004-files-in-the-bucket.md) | Uploads, downloads and deletion of files | 0005, 0007 |
| [1005](1005-accounts-and-devices.md) | Accounts, sessions, permissions, devices with a copy | 0008 |
| [1006](1006-admission-and-memory.md) | Who waits where, and what bounds memory | 0009, 0010, 0011 |
| [1007](1007-web-and-desktop-client.md) | The client and its local database | 0002, 0004 |
| [1008](1008-restore-across-database-bucket-and-clients.md) | Restore | The restore part of the README |
| [1009](1009-hard-break-before-alpha.md) | No compatibility before alpha | The compatibility profiles |

When this series is accepted, each ADR named in the last column gets the status
`Superseded` with a link. ADR 0003 and ADR 0006 were superseded before and keep
their links. [API-NEXT.md](../API-NEXT.md) drafts the wire contract.

## Consequences

- Zotero plugins, the Zotero apps and scripts for the Zotero API do not work
  with xotero.
- Citation styles and exports are no longer given by compatibility. Each one
  that the product needs is built or taken from another project.
- xotero maintains a client, including a PDF reader with annotations. This is
  the largest cost of the decision.
- Between the deletion of the old API and the first screens nothing can be used.
- The memory defect of whole-item requests goes with the old API. A deployment of
  the old API must not give accounts to people it does not trust.

## Alternatives

- Keep the API and patch Web Library for offline use. The client would need a
  local database, a queue and conflict handling inside code that upstream owns.
- Keep the Zotero API next to a new one for other clients. Every rule of the new
  data model would need a translation in both directions, and no client asks for
  it.
- Build the client first on the old API. Its sync code would be written twice.
