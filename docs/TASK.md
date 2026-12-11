# Task order

This file holds the order and dependencies of the open tasks. Task scope and
acceptance live in the [roadmap](ROADMAP.md).

Dependencies are inferred from each task's acceptance criteria. Confirm an edge
against the code when the task starts, and update this file when it changes.

## Prerequisite cleanup

- P1. Done. The VM uses the upstream RustFS flake with the root nixpkgs input.
  [xotero PR 128](https://github.com/mulatta/xotero/pull/128) removed the
  RustFS source patch.
- P2. Done. Each VM test keeps its Nix wiring and script together in
  `nix/checks/<name>/`. `contracts/data/` holds the contract inventory.
- P3. Done upstream in [RustFS PR 9835](https://github.com/rustfs/rustfs/pull/9835).
  The locked RustFS revision includes the multipart listing fix.
- Keep the separate Nix-applied rust-s3 signing patch until a released SDK fix
  passes the multipart checks in the Nix build and direct Cargo build. Track
  [rust-s3 PR 488](https://github.com/durch/rust-s3/pull/488).

## Available features and remaining checks

- 21 and 22a serve pinned metadata, templates, and listing envelopes.
- 25 serves settings in both scopes and proves every settings contract case.
- 26 serves short-lived URLs for stored attachments. Chromium reads a
  byte range directly from the bucket and checks that the URL expires.
- 27 supplies the pinned translation engine.
- 33, 34, and 36 are verified in `nixos-operations`. The VM covers the
  database-only migration command, systemd retry limits, single-server
  startup, and readiness during dependency outages.

The [contract inventory](../contracts/data/web-api.json) owns the proof
state for each API case. The table identifies the next work for each open
numbered task.

Merged tasks can still own open cases. Tasks 3, 8, 14 to 19, and 21 have
`partial` proofs whose tests check only part of the fixture. Task 26 has four
`pending` file redirect cases. Their fixtures expect a `Last-Modified-Version`
header on file redirects that neither xotero nor the dataserver sends.

| Task | Available now | Next work |
| --- | --- | --- |
| 22 | Listing envelopes, paging, key-list ordering, trashed-version values, named tag deletion, and full-text read and write fixtures | Finish escaped-tag parity and reconcile the exact cases in the contract inventory. |
| 23 | Conditional single writes, mixed batch outcomes, and full envelopes for successful writes | Complete the remaining exact personal and group cases. Accept collection and search bulk writes and bulk deletes without a library precondition, as the dataserver does. Keep distinct conflict responses separate. |
| 24 | Children, nested collections, and personal Publications, including published child version maps | Add the `/collections/top` route. Finish remaining hierarchy and Publications representations and group author metadata. Add indexes only when a measured plan warrants them. |
| 29 | Source-built pinned packages and a static NixOS module | Verify the required assets across all pinned workflows and reconcile the evidence. |
| 30 | Session gateway, origin and CSRF behavior, and personal and selected group edits | Complete the proxy and session contract proofs. |
| 31 | Backend-only closure check and a systemd boot with PostgreSQL and RustFS | Reproduce an external Web Library installation with TLS and an OIDC proxy. |
| 32 | Same-origin and cross-origin HTTPS browser checks | Reconcile browser and session proofs with Tasks 30 and 39. |
| 35 | SIGTERM drain, database pool saturation and recovery, readiness during a RustFS stall, statement and lock deadlines, and a request body byte budget | Alpha adds no limit on requests in flight beyond the existing bounds. Revisit it with the Task 39 baselines. |
| 37 | Separate database and bucket restore, signed attachment downloads, first-page rendering of a restored PDF, and a restore timing gate against a same-size baseline | Restore a backup from an earlier schema version once a second one exists. |
| 39 | [Verified workflows](TESTING.md#verified-web-library-workflows), including collection-scoped creator search, group file uploads and replacement, personal PDF annotations, configured-service recovery, and native personal streaming | Close the remaining journey gaps and collect request and timing baselines. Measure opening a large PDF before changing signed download URLs so browsers can cache them. |
| 40 and F1–F4 | Published support criteria and individual test evidence | Reconcile the alpha support scope once the API, browser, migration, and restore prerequisites are accounted for. Run the final handoff audits on the release candidate. |

The pre-alpha installation starts with an empty database and bucket. The
operations VM checks that earlier development databases are rejected before
changes and that current-format backups can be restored. The alpha gate still
requires a reproducible installation and recovery procedure.

## Work that can proceed in parallel

- API. Reconcile the landed key-list, tag, full-text, and mixed-write fixtures
  with the inventory, then fill the remaining cases in Tasks 22 and 23. Only
  one change at a time owns a shared route, contract file, or VM driver.
- External Web Library. The pinned UI exercises session edits and separate
  HTTPS origins in both [browser checks](TESTING.md#tier-2-real-browser-web-library).
  Complete the remaining feature coverage and request baselines in Task 39.
- Operations. Finish the runtime limits in 35 and the remaining backup and
  recovery checks in 37.
- Release. Keep the support inventory and the tested workflow table current
  as each check passes. Run Task 40 and the final audits after the browser
  and operations checks meet the release criteria.

## Dependencies

- 24 uses the single-object reads and query filters already in main. Its
  attachment `enclosure` links use the file-view route from 26.
- Task 32 already exercises version-checked editing and stale-edit recovery.
  Finish the remaining Task 23 contract proofs before closing the gateway and
  browser evidence.
- 31 needs the routes in 30 for its external UI example. Its backend-only
  install check can proceed independently.
- The browser portion of 37 uses the sign-in flow verified in 32.
- 39 needs both deployment checks from 32 and the remaining Wave D
  contracts used by the pinned client. Finish navigation and editing before
  checking group access removal and file permissions. Then verify PDF,
  full-text, export, citations, and configured services. 40 follows the full
  Web Library feature inventory in 39. Run F1 to F4 against the handoff and
  completed operations work.
- The MCP adapter evaluation needs public search, object detail, group access,
  and attachment full text. Product read tools follow that evaluation and
  the Web Library compatibility handoff in 40. Write tools also need the
  version-checked writes from 23.
