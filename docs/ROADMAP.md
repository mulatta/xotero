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

The inventory in `checks/contracts`, not this summary, is the authoritative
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

The deployer supplies pinned upstream `zotero/web-library` assets from a
separate host. Support a reverse proxy under one HTTPS origin and independent
HTTPS origins for the UI and API. The host supplies the API address. The proxy
verifies OIDC claims, and xotero enforces the session, origin, CSRF and library
permissions. Verify both deployments in Chromium.
See [ADR 0002](adr/0002-web-library-client.md).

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
- A documented migration exists from the single-user schema and storage.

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

Tasks 1 to 21, 22a and 27 are merged. Task 25 serves individual settings.
Its remaining contract cases are listed under Task 25. Task 33 has
a migration command and VM coverage. See [task order](TASK.md) for dependencies.

### Wave D: browser API semantics

- [x] 19. Correct deleted-tag wire representation
  - Acceptance: `nix build .#checks.x86_64-linux.nixos-sync -L` proves string tombstones and unchanged item deletion shapes.
- [x] 20. Resolve identity sequence without hard-coded name
  - Acceptance: `nix build .#checks.x86_64-linux.nixos-key-auth -L`; generated IDs remain positive/collision-free.
- [x] 21. Serve pinned metadata and item templates
  - Acceptance: `nix build .#checks.x86_64-linux.api-contracts .#checks.x86_64-linux.nixos-sync -L`.
- [ ] 22. Complete listing envelopes, paging and query contracts
  - Acceptance: `nix build .#checks.x86_64-linux.nixos-sync -L` compares paginated fixtures with full expected key sequence and response headers.
  - Each sub-task is done when its Task 22 inventory contracts leave `pending`
    and name a real `nixos-sync` subtest, for both user and group scopes.
  - [x] 22a. Item, collection and search listings: `json`, `keys` and
    `versions` formats, `start`/`limit`/`sort`/`direction` paging, and the
    unsupported-format and invalid-sort errors. Headers `Total-Results`, `Link`
    and `Last-Modified-Version` match the fixtures exactly, and list bodies
    carry the upstream `library`, `links` and `meta` wrappers. Also add
    `/keys/sessions` and `/login` to the inventory, split contract data into
    `checks/contracts/data/`, and separate verified behavior from target
    support in `docs/API.md`.
  - [ ] 22b. Query filters (`q`/`qmode`, `tag` expressions, `itemType`,
    `itemKey`, `includeTrashed`, `annotationType`), tag listings with
    `itemQ`/`itemQMode`/`itemTag`, and refusal of remote export URLs. Also
    accept the `itemKeyList`, `collectionKeyList` and `searchKeyList` sorts
    that 22a rejects with 400, and prove with fixtures that `format=versions`
    omits trashed items unless `includeTrashed` is set. Verify tag deletion
    fixtures for both libraries. Task 19 exercises the personal route with
    the `tags` parameter.
  - [ ] 22c. Preserve the verified group JSON, versions, paging and membership
    behavior. The full-text index and per-item PUT are implemented. Finish
    the partial version-list, per-item and bulk-write contract cases.
- [ ] 23. Implement single-object conditional CRUD
  - The personal and group routes support conditional PUT, PATCH and DELETE.
    Object batch POST and PATCH now check library and entry versions and
    report mixed outcomes. Complete the remaining partial contract proofs.
  - Acceptance: `nix build .#checks.x86_64-linux.nixos-sync -L`; pinned
    single-object and mixed bulk write fixtures pass for user and group routes.
- [ ] 24. Add children, publications and collection hierarchy views
  - Includes the publications tag listing (`/publications/items/tags`).
  - Index `data->>'parentItem'` and `data->>'parentCollection'`; 22a counts
    children and subcollections by scanning each listed page.
  - Add group `createdByUser` and `lastModifiedByUser` metadata.
  - Acceptance: `nix build .#checks.x86_64-linux.nixos-sync -L` checks actual tree/details/publications fixtures.
- [ ] 25. Complete personal and group settings contracts
  - Reads and conditional updates are merged. Complete the six partial GET, PUT and DELETE
    contracts for the personal and private-group scopes. Prove the missing
    setting, stale version and private-group admin-only denial cases.
    Replay the settings list and bulk POST and DELETE for both scopes.
    The bulk-write fixtures allow an omitted version header. The server
    currently requires it and returns `428` when it is missing.
  - Acceptance: `nix build .#checks.x86_64-linux.nixos-sync .#checks.x86_64-linux.nixos-key-auth -L`.
- [x] 26. Add browser attachment URL and ranged read contracts
  - [Attachments](API.md#attachments) describes the signed GET and the
    bucket CORS rule for the UI origin.
  - `nixos-sync` checks the signed file URL and ranged bytes.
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
- [ ] 29. Pin the external Web Library assets used for compatibility
  - Record the upstream build and asset revisions in the inventory. The
    deployer or browser fixture supplies the build, including its reader,
    editor, worker, font, locale, and style dependencies.
  - Verify that every required asset loads from the test deployment at its pin.
- [ ] 30. Connect external Web Library through a session-bound gateway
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
- [ ] 31. Document standalone server installation and external UI routing
  - Verify the server package and NixOS module install without a UI package.
    Document an HTTPS reverse proxy that sends UI and static assets to the
    external host and session, configuration, and API requests to xotero.
    The UI host configures the pinned client's API address and credential
    mode (`include` for separate origins). The release's template helper
    uses a default client targeting api.zotero.org. A host-side adapter routes
    template requests to the configured API and adds the CSRF token on writes.
    In split deployments the proxy forwards OPTIONS to xotero. Task 27
    supplies the export engine.
- [ ] 32. Extend the real browser compatibility check
  - The pinned 1.8.3 UI already signs in, lists a private item and signs out
    in Chromium with the UI host and API behind a shared HTTPS origin.
  - Serve the pinned UI and API at one HTTPS origin and at two configured
    HTTPS origins. Prove login, private listing, editing and logout. Verify
    that the browser sends OPTIONS without credentials and the API replies
    with the exact UI origin, `Access-Control-Allow-Credentials: true` and
    `Vary: Origin`. Check the cookie attributes in each deployment. Reject
    an untrusted origin without issuing a cookie or changing data. Verify
    that a third host receives no credentials. Read signed storage bytes from
    the UI and verify expiry under Task 26. Record UI results and requests.
  - Extend the browser check to prove item creation, edit, reload, and session
    revocation once conditional writes are ready. Verify templates use the same
    deployment and writes carry the required Origin and CSRF token.

### Wave F: operations and release gates

- [ ] 33. Add controlled explicit migration command
  - Acceptance: `nix build .#checks.x86_64-linux.nixos-operations -L` fresh migration and populated v13->current upgrade succeed before serving.
  - `xotero migrate` applies pending migrations and exits. Serving still
    applies pending migrations at startup.
  - The NixOS module runs it as `ExecStartPre`, as single-service nixpkgs
    modules do.
  - v13 means migrations 0001 to 0013 applied and populated, as in the
    existing `nixos-key-auth` upgrade fixture. The upgrade keeps its data.
  - [x] Command, `ExecStartPre` and the `nixos-operations` check.
  - [ ] `xotero migrate` reads the full service configuration
    (`Config::from_env`), so a manual run needs the recovery keys, the login
    KDF key and S3 credentials. It should need only the database URL.
  - [ ] With `Restart=on-failure`, a failing `ExecStartPre` restarts the unit
    until the start limit. Decide whether a migration failure should stop
    retries, and assert the behavior in `nixos-operations`.
- [ ] 34. Enforce single active process before startup mutations
  - Acceptance: `nix build .#checks.x86_64-linux.nixos-operations -L`; duplicate start/migrate cannot alter schema, identity or pending state.
- [ ] 35. Drain SIGTERM and bound runtime operations
  - Acceptance: `nix build .#checks.x86_64-linux.nixos-operations -L`; actual systemd SIGTERM reaches clean bounded exit with durable state.
- [ ] 36. Add precise liveness and readiness
  - Acceptance: `nix build .#checks.x86_64-linux.nixos-operations -L`; dependency transitions yield correct liveness/readiness.
- [ ] 37. Prove backup, restore and upgrade recovery
  - Acceptance: `nix build .#checks.x86_64-linux.nixos-operations -L` restores separate DB/bucket/secret fixture and verifies full logical manifest plus Web login/file retrieval.
- [ ] 38. Verify standalone backend release outputs
  - Inspect the flake packages and NixOS module and build the backend release.
    Check that the release and its runtime closure install without Web Library.
    Keep the pinned schema and optional translation engine available.
  - Future release checks should confirm these outputs and formatting. Use
    `nix eval --json .#packages.x86_64-linux --apply builtins.attrNames` to list
    the Linux packages.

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
    Verify error handling, credential scope and destinations. Compare request
    counts and p95 for each journey with its baseline before the handoff.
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

- [ ] Document backup-before-upgrade and rollback-by-restore procedures.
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

### P1: operations

- [ ] Handle `SIGTERM` as a graceful shutdown signal and verify in the NixOS
  service test. Only `ctrl_c` is handled today. Plan Task 35.
- [ ] Add liveness and readiness endpoints with documented PostgreSQL and object
  storage semantics. Plan Task 36.
- [ ] Configure database pool, request, S3, and shutdown timeouts. Upload
  timeouts exist. Pool and shutdown timeouts do not. Plan Task 35.
- [ ] Add request concurrency limits. Upload limits exist.
- [ ] Exercise backup and restore for metadata, full text, and attachment bytes.
  Plan Task 37.
- [ ] Bound retention of pending uploads with an unknown remote outcome. Each
  interrupted upload keeps a row forever, and cleanup retries its object
  deletion every minute. The bound must outlast any late remote write.

### P1: test and quality gates

- [ ] Extend the Chromium private-library read check to editing and separate
  UI and API origins. See Task 32.
- [ ] Confirm two-user, two-library, same-object-key isolation coverage.
- [ ] Add backup and restore tests. Plan Task 37.
- [ ] Run dependency advisory/license checks in CI. Clippy, formatting, unit
  tests, and individual NixOS checks already run.

### P2: dependencies and abstractions

- [ ] Compare `rust-s3`, `aws-sdk-s3`, OpenDAL, and `object_store` against R2 and
  RustFS with presigning and streaming tests. `rust-s3 0.38` already removed the
  old Hyper 0.14 stack from the lockfile.
- [ ] Evaluate SQLx 0.9 in an isolated dependency change. Do not combine it with
  identity schema or authorization refactors.
- [ ] Introduce a narrow object-storage trait when attachment tests can define
  its required semantics; do not create a generic storage framework first.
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
| Use nixpkgs RustFS for integration tests                            | Accepted   | Removes a duplicate, unchecked package recipe from this repository     |
| Reproduce Zotero.org internal infrastructure                        | Rejected   | Not required for public API compatibility                              |
