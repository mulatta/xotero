# xotero roadmap

This file holds what comes next. `DESIGN.md` describes what exists today.

## Product direction

1. Inventory and specify the upstream Zotero API layers.
2. Build the xotero server first, including multi-user, groups, roles, and
   library-scoped permissions.
3. Evolve and optimize PostgreSQL storage through explicit migrations.
4. Release xotero as a standalone backend. Pinned upstream Web Library, hosted
   separately, is the only human-facing client target.
5. Verify authenticated personal and private group workflows in Web Library.
   Use separate compatibility and production readiness criteria.
6. Reuse the public HTTP API for future MCP tools.

## Compatibility promise

The final target is the complete **public** Zotero API, delivered in versioned
compatibility profiles. Internal Zotero.org operations and production
infrastructure are not part of that promise.

A supported endpoint must match upstream behavior in:

- HTTP method and path;
- authentication and authorization;
- request and response JSON;
- required and exposed headers;
- pagination and filtering;
- library and object version semantics;
- conditional reads and writes;
- group and role permissions;
- file registration, upload, and download;
- error status and retry behavior;
- documented output formats.

Partial endpoint compatibility is not sufficient. Unsupported endpoints and
formats must fail explicitly rather than return a plausible but incompatible
shape.

### Sources of truth

Compatibility work uses these sources, in order, with conflicts recorded:

1. Versioned public Zotero Web API documentation
2. Requests made by pinned upstream `zotero/web-library`
3. Upstream `zotero/dataserver` controllers, models, and tests
4. Existing xotero behavior, only where it does not conflict with upstream

The `dataserver` source defines many edge cases not described in public docs. Its
MySQL schema, sharding, caches, queues, billing, and operational services do not
constrain xotero internals.

## API compatibility profiles

### Profile A: Sync and Data Core

Required before alpha:

- API keys and current-key introspection
- OIDC-backed browser sessions
- Browser-approved login sessions that issue user-owned API keys
- Users and personal libraries
- Groups, memberships, and upstream role semantics
- Items, collections, saved searches, tags, and settings
- Deleted-object feeds
- Full-text synchronization
- Attachment registration, upload, replacement, and download
- Library and object versions
- Conditional reads and writes
- Pagination, sorting, filtering, and documented query behavior
- Personal and group library route families
- Read, write, notes, and file permissions

Profile A defines the data and permission baseline for authenticated personal
and private group libraries. Bring forward any Profile B calls required by the
pinned Web Library, such as single objects and children. Production hardening
continues during beta.

### Profile B: Public API Completeness

Implemented incrementally during alpha and beta, and required for the eventual
public-API-complete release:

- Single-object and child-object endpoints
- Trash and publications behavior
- Public user and group access where documented
- Group metadata and membership management APIs
- All documented item and collection query variants
- Documented export representations and content negotiation
- Citation and bibliography output formats
- Remaining public key and permission management behavior
- Other endpoints confirmed as part of the public Zotero API inventory

The inventory in `contracts`, not this summary, is the authoritative
checklist.

### Profile C: xotero ecosystem APIs

xotero-specific APIs use a separate namespace and never alter upstream paths:

```text
/xotero/capabilities
/xotero/admin/...
/xotero/web/...
```

Potential Profile C features:

- Instance administration
- Web Library session, configuration, and API gateway
- Health, readiness, and diagnostics
- Client capability discovery

## Client strategy

### Web Library

The `web-library` package builds pinned upstream assets from source. The
`nixosModules.web-library` module hosts the assets and its boot page with
Nginx. The deployer supplies the API origin and the identity proxy's sign-in
URL. Support a reverse proxy under one HTTPS origin and independent
HTTPS origins for the UI and API. The host supplies the API address. The proxy
verifies OIDC claims, and xotero enforces the session, origin, CSRF and library
permissions. Verify both deployments in Chromium.
See [ADR 0002](adr/0002-web-library-client.md).

Web Library's PDF metadata recognition needs a recognizer service that xotero
does not provide. A local recognizer that finds DOI, arXiv, and ISBN
identifiers is a candidate after beta. Until then the demo VM relays to
Zotero's service; deployments of the NixOS modules have no relay.

## MCP integration

Evaluate an existing Zotero MCP adapter against the same public HTTP API with
a user-owned read key. Check whether it can search, retrieve item metadata and
attachment text, and list collections and related items. Reuse compatible tools
and add missing operations after Web Library acceptance.

Later tools may draft notes and propose tags. Applying a change requires user
approval for the target library, object, version, and change, plus a key with
write permission. Relations and citation tools follow the corresponding public
HTTP contracts. Provider credentials stay in the agent runtime. MCP tools use
HTTP for library data and apply the same scopes and revocation as other API
callers. The adapter's deployment and transport are open.

## Release train

### Pre-alpha: server compatibility construction

Pre-alpha is for rapid server development and may break schema and configuration.
It is not a production-security claim.

Deliverables:

- Complete public API inventory and compatibility profiles
- Multi-user relational identity foundation and OIDC identity mapping
- User-owned and scoped API keys
- Personal libraries, private groups, memberships, and roles
- Profile A user and group endpoints
- Library-scoped PostgreSQL and S3 operations
- External pinned Web Library and a real browser gate
- Initial backup and migration tooling

Exit criteria for alpha:

- Required Profile A contracts and any other calls needed by the pinned Web
  Library 1.8.3 are proven for every active user workflow in Task 39.
- Two users have isolated personal libraries.
- Two users can collaborate in one private group library.
- Owner/admin/member behavior matches captured upstream contracts.
- Metadata, files, full text, conflicts, and deletions pass Web Library E2E tests.
- Cross-user and cross-library access tests fail closed.
- A fresh installation and recovery from a current-format backup are documented
  and verified. Earlier development databases are rejected before changes.

### Alpha: API stabilization

Alpha starts when Profile A server behavior works end to end. APIs may still
change, but changes require compatibility notes and migrations.

Deliverables:

- Versioned Profile A contract suite
- Progressive Profile B implementation
- Health and readiness endpoints
- Documented backup, restore, and key rotation
- NixOS deployment and initial OCI/Compose paths

Exit criteria for beta:

- Web Library passes the server contract suite.
- Supported alpha upgrades preserve metadata and files.
- Remaining multi-user risks have explicit beta hardening tests.

### Beta: multi-user hardening

Beta treats existing multi-user functionality as a production-bound security and
concurrency surface.

Deliverables:

- OIDC provisioning and account-linking hardening
- API-key creation, revocation, rotation, and audit behavior
- Group membership and role-transition hardening
- Concurrent write and version-conflict tests
- Cross-library object, file, and pre-signed URL isolation tests
- Abuse limits and bounded resource usage
- Larger realistic data and group workloads
- Backup and restore drills across multiple users and groups
- Continued Profile B completion

Stable-beta gate:

- No known cross-user or cross-library isolation failure.
- Role matrix and key-permission matrix have complete integration coverage.
- Multi-device and multi-user conflict behavior matches upstream.
- Migration and restore tests cover all supported beta releases.
- One deployment can be operated without undocumented manual database changes.

### Release candidates: backend stabilization

Release candidates freeze declared API profiles and stabilize the backend release.

Deliverables:

- Web Library compatibility matrix
- Browser session and attachment CORS hardening
- NixOS, OCI, and Compose release artifacts
- Upgrade, backup, restore, and disaster-recovery documentation
- Security review and release threat model

Exit criteria for 1.0:

- Declared compatibility profiles are complete and versioned.
- Web Library passes release E2E suites.
- Supported upgrades preserve all user, group, metadata, full-text, and file
  data.
- Authentication, authorization, and browser boundaries have no known critical
  defects.
- Deployment and recovery can be reproduced from public documentation.

## Current work

Tasks 1 through 21, 22a, 25 through 28, 33, 34, 36, and 38 are merged.
Open tasks include implemented behavior that still needs contract or browser
proof. See [task order](TASK.md) for dispositions and dependencies.

### Alpha readiness

The project is still in pre-alpha. Data API contracts, Web Library workflows,
and operations checks are advancing in parallel. Passing one PR or one VM
scenario does not close the alpha gate.

| Workstream | Evidence on main | What still blocks the alpha review |
| --- | --- | --- |
| Data API | Integration fixtures cover mixed batch writes, hierarchy and Publications cases, full-text reads and writes, and title and date ordering. Shared response helpers preserve the tested version headers and success envelopes. | Finish the remaining declared contract cases and verify isolation and migration criteria together on the candidate. |
| Web Library | Both HTTPS VM deployments cover personal searches, selected group edits, group file uploads, PDF note and area annotation creation, and recovery from configured-service failures. | Reproduce the external TLS/OIDC deployment and reconcile the support matrix with browser and request evidence. |
| Operations | Checks cover database pool saturation and recovery, readiness during a storage stall, rejection of incompatible databases, and restore to a separate database and bucket with browser download and PDF rendering. | Finish the migration and restore acceptance evidence across schema versions. Track broader HTTP/S3 deadlines separately; the readiness probe does not prove them. |

Once those alpha prerequisites are accounted for, review the supported scope,
verify the installation and upgrade guidance, and run the checks on one alpha
candidate. Beta hardening, Profile B, MCP, OCI/Compose, and the 1.0 release
remain later milestones.

### Wave D: browser API semantics

- [x] 19. Correct deleted-tag wire representation
  - Acceptance: `nix build .#checks.x86_64-linux.integration -L`. `integration/tests/items.rs` proves string tombstones and unchanged item deletion shapes.
- [x] 20. Resolve identity sequence without hard-coded name
  - Acceptance: `nix build .#checks.x86_64-linux.nixos-admin -L`. The
    `renamed_sequence_real_bootstrap_preserves_deleted_highwater` receipt in
    `nix/checks/nixos-admin/web_admin.py` renames the users sequence and checks
    that the next generated user ID follows it past the deleted high-water mark.
- [x] 21. Serve pinned metadata and item templates
  - Acceptance: `nix build .#checks.x86_64-linux.api-contracts .#checks.x86_64-linux.integration -L`.
- [ ] 22. Complete listing envelopes, paging and query contracts
  - Acceptance: `nix build .#checks.x86_64-linux.integration -L`. `integration/tests/history.rs` compares paginated fixtures with full expected key sequence and response headers.
  - Each sub-task is done when its Task 22 inventory contracts leave `pending`
    and name a passing test in `integration/tests/`, for both user and group
    scopes.
  - [x] 22a. Item, collection and search listings: `json`, `keys` and
    `versions` formats, `start`/`limit`/`sort`/`direction` paging, and the
    unsupported-format and invalid-sort errors. Headers `Total-Results`, `Link`
    and `Last-Modified-Version` match the fixtures exactly, and list bodies
    carry the upstream `library`, `links` and `meta` wrappers. Also add
    `/keys/sessions` and `/login` to the inventory, split contract data into
    `contracts/data/`, and separate verified behavior from target
    support in `docs/API.md`.
  - [ ] 22b. Query filters (`q`/`qmode`, `tag` expressions, `itemType`,
    `itemKey`, `includeTrashed`), tag listings with
    `itemQ`/`itemQMode`/`itemTag`, and refusal of remote export URLs are
    covered in both scopes, including the escaped `tag` expression.
    `integration/tests/selection.rs` checks `itemKeyList` across the fixed
    100-item page boundary and follows `collectionKeyList` and `searchKeyList`
    page links in both scopes. Record the sort cases in the inventory.
    `selected_item_queries_intersect_filters_and_preserve_page_ordering`
    checks which keys `format=versions` returns with omitted, false, and true
    `includeTrashed` in both scopes. Separately, `integration/tests/queries.rs`
    checks the version values for trashed items, and `integration/tests/items.rs`
    checks named tag deletion and library isolation. Task 19 exercises the
    personal route with the `tags` parameter.
  - [ ] 22c. Preserve the verified group JSON, versions, paging and membership
    behavior. `integration/tests/fulltext.rs` checks the version-list and
    per-item reads, per-item PUT, and bulk-write reports and stored counters.
    Reconcile the exact case proofs in the contract inventory before closing
    the task.
- [x] 23. Finish conditional object write contracts
  - The personal and group routes support conditional PUT, PATCH and DELETE.
    Object batch POST and PATCH check library and entry versions and report
    mixed outcomes. Bulk POST and DELETE accept a request without a library
    version, as the dataserver does. `integration/tests/history.rs` replays
    every bulk write and delete fixture in both scopes and compares the whole
    report and a read of each written object. All 66 Task 23 cases in the
    contract inventory are covered.
  - Acceptance: `nix build .#checks.x86_64-linux.integration -L`. Pinned
    single-object and mixed bulk write fixtures pass for user and group routes.
- [ ] 24. Finish children, publications and collection hierarchy contracts
  - `integration/tests/selection.rs` and `integration/tests/writes.rs`
    exercise children, nested collections, and personal publications. The
    pinned inventory still needs exact contract evidence, including the
    publications tag listing (`/publications/items/tags`).
  - Index `data->>'parentItem'` and `data->>'parentCollection'`; 22a counts
    children and subcollections by scanning each listed page.
  - Add group `createdByUser` and `lastModifiedByUser` metadata.
  - Acceptance: `nix build .#checks.x86_64-linux.integration -L`. The tests check actual tree/details/publications fixtures.
- [x] 25. Complete personal and group settings contracts
  - `integration/tests/settings.rs` replays the list, single, and bulk
    fixtures and the missing-setting, stale-version, and admin-only
    rejections in both scopes. `integration/tests/groups.rs` exercises bulk
    writes with omitted, stale, and malformed version headers.
  - Acceptance: `nix build .#checks.x86_64-linux.integration -L`.
- [x] 26. Add browser attachment URL and ranged read contracts
  - [Attachments](API.md#attachments) describes the signed GET and the
    bucket CORS rule for the UI origin.
  - `integration/tests/files.rs` checks the signed file URL and ranged bytes.
    `nixos-web-library` checks the bucket CORS response and expiry in Chromium.

### Wave E: exports and external Web Library

- [x] 27. Package pinned internal translation engine
  - Acceptance: `nix build .#packages.x86_64-linux.translation-server -L` succeeds in sandbox with complete pinned dependency closure.
  - Pin commit `672d4f3` (`package.json` 2.0.5). Upstream has not tagged a
    release since 2.0.3 in 2019, which predates the current submodule layout,
    so the commit is the version anchor.
  - The source revision and the four submodule revisions equal the inventory's
    `EXPORT` source. No runtime smoke check; Task 28 exercises the engine.
  - `translation-server` fails evaluation when its revisions drift from the
    inventory and fails the build when a pinned file's sha256 differs. Its
    wrapper sets `NODE_CONFIG='{"host":"127.0.0.1"}'` unless the deployer sets
    `NODE_CONFIG`, so a deployer override replaces the loopback default.
- [x] 28. Implement all advertised export formats
  - The `nixos-exports` subtest `BibTeX and all other pinned translators export authorized items`
    checks HTTP status, MIME type, attachment name, and exported fixture
    titles for all 16 formats. It exercises selected items, collection top
    items, and library top items in personal and private group libraries.
  - The VM also checks both libraries' 503 status, JSON media type, and error
    body when the translator is stopped and when exports are disabled.
- [ ] 29. Verify the pinned Web Library asset closure
  - The source package and the static NixOS module are merged. Both browser
    checks load representative pinned reader, editor, worker, locale, and
    font assets. Verify the required assets across their full workflows and
    reconcile the inventory pins with the built output.
- [ ] 30. Complete session gateway and proxy proofs
  - The session gateway supports library reads, personal item creation and
    editing, personal collection creation and renaming, and title edits to
    existing items in writable private groups. Verify other writes with their
    browser flows.
  - The optional trusted HTTPS UI origin applies to web session and gateway
    requests. The Chromium checks exercise cookie use, preflights and editing
    in both deployment modes.
  - Define which proxy can supply verified OIDC identity headers.
    Exercise origin and CSRF checks, exact OIDC identity mapping, and
    revocation. Verify the configuration and the gateway against
    `global.web.config` and `global.web.gateway` in the inventory.
- [x] 31. Document standalone server installation and external UI routing
  - `nixos-backend-boot` starts the server module without the UI module.
    `nixos-web-library-reference` installs xotero and
    `nixosModules.web-library` on separate hosts with TLS. Its API host runs
    oauth2-proxy with Dex, maps the verified `sub` claim to xotero's identity
    headers, answers an unauthenticated session request with a `401` the page
    can read, and forwards preflights to xotero. The README documents the
    routes and the proxy duties.
  - The module builds the boot page from the API origin and the sign-in URL.
    The page sets the credential mode, routes the template request to the
    API, adds the CSRF token to writes, and shares the token across tabs. The
    browser checks, the operations check, and the demo serve the same page.
    See [ADR 0004](adr/0004-web-library-boot-page.md).
- [ ] 32. Complete the browser compatibility evidence
  - Both HTTPS deployments exercise sign-in, private listing, item creation,
    editing, reload, logout, revocation, and signed attachment reads. The
    split-origin check inspects preflights and credential destinations.
    Untrusted-origin writes leave the saved item unchanged. See the
    [browser support table](TESTING.md#verified-web-library-workflows).
  - Keep the remaining session, origin, and proxy proof with Task 30.
    Extend the workflow and request records under Task 39.

### Wave F: operations and release gates

- [x] 33. Add controlled explicit migration command
  - The operations VM covers database-only invocation, fresh installation,
    repeated migration, rejection of earlier development databases, and retry
    exhaustion before the listener opens.
- [x] 34. Enforce single active process before startup mutations
  - The operations VM rejects duplicate starts and migrations, checks that the
    active upload and database state survive, and restarts after lock loss.
- [ ] 35. Drain SIGTERM and bound runtime operations
  - The operations VM checks systemd SIGTERM, preservation of committed
    state, completion of an in-flight request, and exit when the drain
    deadline expires.
  - Finish the database pool, HTTP, and object storage limits and verify how
    requests behave when they reach those limits.
- [x] 36. Add precise liveness and readiness
  - The operations VM checks that `/health/live` stays up and
    `/health/ready` returns 503 when either PostgreSQL or RustFS is
    unavailable. Readiness returns 204 after the dependency recovers.
- [ ] 37. Prove backup, restore and upgrade recovery
  - The operations VM restores all fixture tables and sequences to a separate
    database and copies the backup into a second RustFS instance with its own
    bucket and credentials. The pinned Web Library downloads the original,
    compressed, and replacement files and renders the first page of a
    restored PDF. The VM checks the SHA-256 of both the downloads and the
    PDF response fetched by the viewer.
  - The VM boots xotero against a later backup generation and its own
    bucket, then boots the original dump again.
  - Every run of the operations VM fails when the restore takes longer than
    15 s to readiness or the restored browser check takes longer than 25 s.
    The [restore timing](TESTING.md#restore-timing) section records the
    same-size baseline that sets both limits.
  - No check restores a backup made by an earlier schema version into a
    newer release, because only one schema version exists.
- [x] 38. Verify standalone backend release outputs
  - The Linux backend, pinned schema and optional translation engine build as
    separate outputs. The backend closure installs independently of Web Library
    and Chromium. The operations VM starts and exercises the standalone backend.

### Wave G: Web workflows and handoff

- [ ] 39. Exercise the authenticated Web Library workflows
  - The [browser support table](TESTING.md#verified-web-library-workflows)
    lists workflows verified on both HTTPS deployments.
  - Inventory the active features of Web Library 1.8.3. Record a browser
    result for each feature in personal and private group libraries wherever
    the UI offers it. Check rendered data against the API response and stored
    state. Test the permission denial for actions the user cannot perform.
  - Exercise search, filters, sorting, paging, saved searches, nested
    collections, trash, and publications. Reopen the selected item after a reload.
  - Create, edit and delete items, notes, collections and tags. Save settings
    and verify a conflicting edit from another session.
  - Exercise group discovery, role-limited writes and owner removal of a
    member. Verify the removed member loses group and item access and cannot
    obtain a new file URL. Voluntary departure is deferred.
  - Upload and replace an attachment, compare downloaded bytes, open a PDF,
    and verify annotation and page rotation behavior in the reader.
  - Search indexed text, reindex, export items and collections, and generate
    citations and bibliographies with two styles.
  - Exercise configured identifier lookup, recognition and streaming services.
    Native personal streaming uses PostgreSQL and the xotero WebSocket.
    Verify remaining error handling, credential scope and destinations. Compare request
    counts and p95 for each journey with its baseline before the handoff.
  - Both browser checks compare request counts by route class and journey
    timings with the [journey baselines](TESTING.md#browser-journey-baselines).
    The [large PDF open](TESTING.md#large-pdf-open) checks that a reopen
    reuses the signed URL and reads the PDF from the browser cache. See
    [ADR 0005](adr/0005-reused-signed-downloads.md).
- [ ] 40. Publish the supported API and verify the release criteria
  - Reconcile the supported contract list with the actual checks and outputs.
    Record Web Library compatibility separately from production readiness.
    Production readiness also requires Tasks 33 to 38 and audits F1 to F4.
  - Review guidance against actual commands and outputs. Check staged paths
    against commit scope and keep documentation in separate commits.

### Final audits

- [ ] F1. Plan compliance audit
- [ ] F2. Code quality review
- [ ] F3. Real manual QA
- [ ] F4. Ideal-state fidelity

## Technical debt

- **P0** blocks safe multi-user work or can violate data or security invariants.
- **P1** blocks an alpha-quality operational or compatibility claim.
- **P2** should be addressed before a stable release.

### P1: schema and migrations

- [x] Document [backup and restore for the current baseline](../README.md#back-up-and-restore).
- [x] Add an explicit `xotero migrate` operational path. Plan Task 33.
- [ ] Audit `IF NOT EXISTS` migration statements that can conceal schema drift.

### P1: HTTP and compatibility structure

- [ ] Centralize Zotero error, version-header, pagination, and conditional-write
  responses so handlers cannot silently omit contract details.
- [ ] Inventory API-version, schema-version, content-negotiation, conditional
  request, pagination, and output-format edge cases. Plan Task 22.
- [ ] Match dataserver display-title and date sorting. Title keys use the
  `title` field. Alternate title fields, standalone note titles, and generated
  titles for letters and interviews still need coverage. Date sorting uses
  the extracted year. Verify full page order with the Task 22b fixtures.
- [ ] Add a trusted-proxy configuration. The server now requires a loopback bind,
  but it has no separate proxy setting. See Task 30.
- [ ] Match dataserver's `since` on settings reads. Dataserver returns only
  the settings whose version is above `since` and answers `304` only to
  `If-Modified-Since-Version`. xotero treats `since` like that header and
  returns every setting. This is a source finding against the pinned
  dataserver; no runtime comparison exists yet.
- [ ] Decide on the object fields the contract inventory leaves out. The
  pinned dataserver adds an `alternate` link to the website and, in groups,
  `createdByUser` and `lastModifiedByUser`. It also drops a manual tag's
  explicit `type: 0`, which xotero keeps. These are source findings.
- [ ] Match the dataserver on item fields that xotero now normalizes. A child
  item with `collections` should get 400 rather than lose them. An empty
  `dateAdded` or `dateModified` on create should take the write time. A
  value that differs only in form, such as a tag's `type: 0`, should not
  count as a change. These are source findings.
- [ ] Measure a long collection batch. Each written collection costs one
  count query inside the write transaction.

### P1: operations

- [x] Handle `SIGTERM` as a graceful shutdown signal and verify in the NixOS
  service test. See Task 35 for remaining runtime timeouts.
- [x] Add liveness and readiness endpoints with documented PostgreSQL and object
  storage semantics. See Task 36.
- [x] Configure database pool, statement, lock, and S3 timeouts. The
  [deadline table](DESIGN.md#deadlines) lists each one. The reverse proxy
  owns client header, body, and idle deadlines.
- [x] Revisit a limit on requests in flight with the Task 39 request and
  timing baselines. One browser overlapped at most 7 requests to xotero in
  every journey but native stream, and 11 there, so alpha adds no limit. See
  [ADR 0006](adr/0006-no-request-in-flight-limit.md).
- [ ] Measure several users at once before beta, with pool use recorded, and
  size the database pool or add a limit per session from it.
- [x] Bound retention of pending uploads with an unknown remote outcome. A
  claimed upload's row expires two upload timeouts after the claim, which
  outlasts the late RustFS copies measured under load.
- [x] Move API-key uploads to signed S3 POST policies and remove
  `/uploads/{token}`. See [ADR 0003](adr/0003-direct-object-storage-uploads.md).

### P1: test and quality gates

- [x] Verify private-library editing in Chromium with shared and separate
  HTTPS origins. See Task 32 for remaining evidence.
- [ ] Confirm two-user, two-library, same-object-key isolation coverage.
- [ ] Complete the remaining backup and recovery checks in Task 37. The
  operations VM already checks separate database and bucket recovery, opens
  a restored PDF in Web Library, and gates restore time.
- [ ] Run dependency advisory/license checks in CI. Clippy, formatting, unit
  tests, and individual NixOS checks already run.
- [ ] Measure how often the same-origin sorting check fails its viewport
  assertion on `main`. It failed in 2 of 7 runs while the journey baselines
  were recorded, with and without NetLog.
- [ ] Give each journey request class its own slack. The shared bound of the
  larger of 50% and 3 requests suits classes that alternate between two
  counts, but lets a large class such as `static` grow by hundreds unnoticed.
- [ ] Make the deadlock test in `integration/tests/harness.rs` independent of
  PostgreSQL's `deadlock_timeout`.
- [ ] Stabilize `sql_counts::filtered_item_listing_statement_count_does_not_grow_with_page_size`.
  It failed in 2 of about 8 integration runs: one of two compared group
  listings also recorded the connection setup `SET statement_timeout ...;
  SET lock_timeout ...`, so the counts were 10 and 9. A rerun passed both
  times.

### P2: dependencies and abstractions

- [ ] Compare `rust-s3`, `aws-sdk-s3`, OpenDAL, and `object_store` against R2 and
  RustFS with presigning and streaming tests. `rust-s3 0.38` already removed the
  old Hyper 0.14 stack from the lockfile.
- [ ] Evaluate SQLx 0.9 in an isolated dependency change. Do not combine it with
  identity schema or authorization refactors.
- [ ] Introduce a narrow object-storage trait when attachment tests can define
  its required semantics; do not create a generic storage framework first.
- [ ] Keep the first revocation time of a key. A login that replaces a
  session whose key an administrator already revoked overwrites `revoked_at`.
- [ ] Decide what Sign out shows when logout returns `403` for a live session
  whose CSRF token the page lost. The page shows Sign in, and the server
  session lasts until it expires or the next login replaces it.
- [ ] Simplify the boot page's CSRF token copy in `sessionStorage` now that
  `localStorage` holds the shared token. Many browser check scripts read it.
- [ ] Keep pure deterministic domain logic portable, but add `wasm-bindgen` only
  after a custom client demonstrates enough shared logic to justify the boundary.
- [ ] Consider gRPC only for a future independently deployed native service with
  a concrete bidirectional-streaming or generated-client requirement.

## Decision log

| Decision                                                            | Status     | Reason                                                                 |
| ------------------------------------------------------------------- | ---------- | ---------------------------------------------------------------------- |
| Public Zotero API completeness is the final server target           | Accepted   | Enables standard clients and prevents product-specific protocol drift  |
| Deliver API compatibility through profiles                          | Accepted   | Keeps the large public surface measurable and releasable               |
| Use `dataserver` as behavior reference, not deployment architecture | Accepted   | Preserves semantics without MySQL/shard/cache infrastructure           |
| One deployment equals one tenant                                    | Accepted   | Multi-user/groups need no second tenancy layer                         |
| Implement multi-user/groups/roles during pre-alpha                  | Accepted   | They are foundational API semantics, not optional GUI features         |
| Keep flexible Zotero objects canonical in JSONB                     | Accepted   | Supports object-level sync and upstream schema evolution               |
| Normalize identities, keys, libraries, groups, and memberships      | Accepted   | Security invariants require relational constraints                     |
| Authenticate OIDC at a trusted reverse proxy                        | Accepted   | Keeps provider-specific protocol outside xotero                        |
| Map `(issuer, subject)` to local users                              | Accepted   | Email is not a stable identity key                                     |
| Use pinned upstream Web Library as the only human-facing client      | Accepted   | See ADR 0002                                                           |
| Keep `/keys/sessions` and `/login` login sessions                   | Accepted   | See ADR 0002                                                           |
| Use patched official Zotero throughout pre-alpha                    | Superseded | Desktop support is removed                                             |
| Begin custom browser Web Library after stable beta                  | Superseded | The deployer hosts upstream Web Library                               |
| Begin custom agent-first client at alpha                            | Superseded | Agents use the public HTTP API                                         |
| Harden multi-user behavior during beta                              | Accepted   | Functional support precedes production security/concurrency claims     |
| Keep agent provider credentials in native agent runtimes            | Accepted   | Enables subscriptions without credential extraction                    |
| Separate tool adapters from optional session adapters               | Superseded | No dedicated GUI needs session adapters                                |
| Use Pi as the first deep session adapter                            | Superseded | No dedicated GUI needs session adapters                                |
| Implement the server in Rust with Tokio and Axum                    | Accepted   | Existing behavior is proven and the stack exposes exact HTTP semantics |
| Keep the public API on Zotero-compatible HTTP/JSON                  | Accepted   | Standard clients cannot consume a replacement gRPC boundary            |
| Use Rust types and traits for in-process application boundaries     | Accepted   | Avoids premature serialization and distributed-system failure modes    |
| Reserve gRPC for a future independent native service if justified   | Accepted   | Browser and agent boundaries remain easier to operate over JSON        |
| Keep WASM out of the pre-alpha server critical path                 | Accepted   | It does not improve database, storage, or process durability           |
| Keep pure domain logic portable for optional client WASM later      | Accepted   | Complex deterministic logic may eventually be shared with browsers     |
| Use nixpkgs RustFS for integration tests                            | Superseded | Upstream RustFS now supplies multipart listing storage classes         |
| Use the upstream RustFS flake for integration tests                 | Accepted   | It shares the root nixpkgs input and needs no RustFS source patch       |
| Upload every attachment directly to object storage                  | Accepted   | See ADR 0003                                                            |
| Reproduce Zotero.org internal infrastructure                        | Rejected   | Not required for public API compatibility                              |
