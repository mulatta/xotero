# ADR 1009: Break hard before alpha

- Status: Accepted on conditions on 2026-12-18. The
  [roadmap](../ROADMAP.md#conditions-of-the-acceptance) lists them
- Date: 2026-12-17
- Replaces: the compatibility profiles of the roadmap

## Context

There is no release, and no outside user depends on the API, the database or the
configuration. Keeping the old API beside the new one would need a second program, a
converter and a period in which both run. All of that would be deleted again.

## Decision

- The old API is deleted before the new one is built, as the first work after the
  [gate](../ROADMAP.md#gate-prototype). Its contracts, fixtures and tests, the
  `web-library` package with its module and patches, and the bundled Zotero schema go with
  it. Git history keeps them.
- The same program continues. Accounts, sessions, groups, the queues, the pool, the bucket
  code and the translation server stay.
- The database starts from a new baseline. A database of the first generation is refused
  at the start and is neither changed nor converted.
- Until alpha the API, the schema and the configuration may change at any time without a
  migration or a notice. From alpha on a change comes with a migration.
- The main branch has no usable client between the deletion and phase 3.

## Consequences

- An installation of the first generation does not update. It keeps running from its last
  revision, with its own database and bucket. A new installation needs new ones, so that the
  collector of one cannot delete files of the other.
- Data in such an installation does not move by itself. The import from Zotero, which comes
  after alpha, reads the Zotero API. The last revision of the first generation speaks it, so
  that import can read it too, as long as the old database and bucket are kept.
- The known memory weakness of the old server ends with its code. An installation that stays
  on the old revision keeps it.

## Alternatives

- Keep the old program until the new client replaces it. It keeps a usable client on the main
  branch and costs a second program, its checks and a converter.
- Delete the old code before the gate. It saves nothing, because the prototype does not touch
  it, and the gate can still stop the plan.
