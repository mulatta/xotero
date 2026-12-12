# Task order

This file holds the order and dependencies of the open tasks. Task scope and
acceptance live in the [roadmap](ROADMAP.md).

## Next changes

1. Fix [child collection assignments](UPSTREAM.md#item-write-validation).
   Test single and batch writes in personal and group libraries. Check the
   error response and stored parent, collections and version. Include the
   partial update that makes a child top-level.
2. Stabilize the [SQL count test](../integration/tests/sql_counts.rs).
   Separate connection setup from listing statements while preserving the
   page-size comparison. This can proceed independently of item writes.
3. Check supplied item dates against the pinned validator. Keep omitted,
   empty and null inputs separate. Then check that an equivalent tag
   representation does not change the item version or modification time.
4. Complete Task 22b, then reconcile the Publications and file fixtures in
   Tasks 24 and 26. Address group author metadata separately. The settings
   `since` comparison can proceed independently.

The [browser and operations checks](#work-that-can-proceed-in-parallel)
can proceed alongside this work. Keep each shared route, contract file or
VM driver in one change at a time.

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
  22c covers group listings and full-text contracts.
- 23 proves every conditional single and bulk write case in both scopes.
- 25 serves settings in both scopes and proves every settings contract case.
- 26 serves short-lived URLs for stored attachments. Chromium reads a
  byte range directly from the bucket and checks that the URL expires.
- 27 supplies the pinned translation engine.
- 31 ships `nixosModules.web-library` with its boot page. The reference VM
  installs xotero and the UI on separate hosts behind oauth2-proxy and Dex.
- 33, 34, and 36 are verified in `nixos-operations`. The VM covers the
  database-only migration command, systemd retry limits, single-server
  startup, and readiness during dependency outages.

Use the [contract evidence](#contract-evidence) to distinguish open cases
in merged tasks from the remaining numbered tasks below.

| Task | Available now | Next work |
| --- | --- | --- |
| 22 | The registered cases have proofs, including group listings and full-text reads and writes. | Record the additional ordering cases and compare alternate titles and date order across pages. |
| 24 | Children, nested and top-level collections, personal Publications tags and published child version maps | Resolve the full personal JSON listing, group error responses and group author metadata. Add indexes only when a measured plan warrants them. |
| 29 | Source-built pinned packages and a static NixOS module | Verify the required assets across all pinned workflows and reconcile the evidence. |
| 30 | Session configuration, origin and CSRF checks, personal edits, group item writes and file uploads | Define the trusted proxy configuration and finish the current-key and gateway cases. |
| 32 | Same-origin and cross-origin HTTPS browser checks | Reconcile browser and session proofs with Tasks 30 and 39. |
| 35 | SIGTERM drain, database pool saturation and recovery, readiness during a RustFS stall, statement and lock deadlines, and a request body byte budget | Alpha adds no limit on requests in flight. See [ADR 0006](adr/0006-no-request-in-flight-limit.md). Measure pool use with several users before beta. |
| 37 | Separate database and bucket restore, signed attachment downloads, first-page rendering of a restored PDF, and a restore timing gate against a same-size baseline | Test cross-version recovery once a supported predecessor exists. |
| 39 | [Verified workflows](TESTING.md#verified-web-library-workflows), including collection-scoped creator search, group file uploads and replacement, personal PDF annotations, configured-service recovery, and native personal streaming. [Request and timing baselines](TESTING.md#browser-journey-baselines) for each journey on both deployments, and a [large PDF open](TESTING.md#large-pdf-open) measurement | Close the remaining journey gaps and add each new journey to the baselines. |
| 40 | Published support criteria and individual test evidence | Match Profile A and required Web Library calls to checks on one alpha candidate. Keep the production audits F1 to F4 separate. |

The pre-alpha installation starts with an empty database and bucket. The
operations VM checks that earlier development databases are rejected before
changes and that current-format backups can be restored. The alpha gate still
requires a reproducible installation and recovery procedure.

## Contract evidence

The [inventory](../contracts/data/web-api.json) records proof per case.
Use the [support levels](API.md#support-levels) when reviewing each task.
Tasks 3, 14 to 19 and 21 still have partial proofs.

- **24.** Reconcile `personal.publications.json` with the top-level fixture.
  For the unsupported group routes, resolve the difference between the
  expected `400` and the `404` in the integration tests.
- **26.** The personal and group file GET and HEAD fixtures expect
  `Last-Modified-Version` on redirects. Neither server sends it. Check
  the other redirect headers and add the missing group HEAD request.
  The two file URL cases, `global.signed-storage.head` and
  `global.signed-storage.invalid-range` have partial proofs. Distinguish
  HEAD on the API route from HEAD on a URL signed for GET.
- **30.** The admin VM covers `global.web.config`. Reconcile
  `global.key.current` with the gateway's refusal to expose the key.
  Replay `global.web.gateway` without a filter.
- **39.** Check the expected group list shape and the quoted `If-Match`
  value for a successful group update. These admin API cases have separate
  evidence from Web Library journeys.

## Work that can proceed in parallel

- **Web Library.** Compare assets in Task 29 with the workflows in Task 39.
  Use the reference deployment for the Task 30 proxy checks. Extend the
  [browser journeys](TESTING.md#remaining-browser-journeys) in both
  deployment modes and add each new journey to its baseline.
- **Operations.** Review the migration safeguards and
  [same-key evidence](TESTING.md#role-and-isolation-coverage). Repeat
  current-format recovery on the candidate. Multi-user measurements and
  cross-version recovery have separate triggers in Tasks 35 and 37.
- **Release.** Keep the support inventory and workflow table current. Run
  Task 40 once the [alpha criteria](ROADMAP.md#pre-alpha-server-compatibility-construction)
  have evidence on the candidate.

## Dependencies

- 24 uses the single-object reads and query filters already in main. Its
  attachment `enclosure` links use `GET <prefix>/items/<key>/file` from 26.
- Task 32 already exercises version-checked editing and stale-edit recovery.
  The Task 23 contract proofs it waited on are complete.
- The browser portion of 37 uses the sign-in flow verified in 32.
- 39 uses both deployments from 32. Each new journey needs the API calls
  it exercises. Group membership removal and file permission checks already
  run. Task 40 follows the full workflow inventory in 39. Run F1 to F4 for
  production readiness after the operations work.
- The MCP adapter evaluation needs public search, object detail, group access,
  and attachment full text. Product read tools follow that evaluation and
  the Web Library compatibility handoff in 40. Write tools also need the
  version-checked writes from 23.
