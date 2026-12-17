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
- Accounts with passwords, and login sessions
- API keys that a user creates from a session, with an expiry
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
/xotero/auth/...
/xotero/account
/xotero/me/...
/xotero/groups/...
/xotero/admin/...
/xotero/web/stream
```

These routes cover login and sessions, the account page, API keys, group
management, instance administration and the personal item stream. The
health probes sit at `/health/live` and `/health/ready`. Client capability
discovery at `/xotero/capabilities` is a candidate.

## Client strategy

### Web Library

The `web-library` package builds pinned upstream assets from source. The
`nixosModules.web-library` module hosts the assets and its boot page with
Nginx. The boot page signs in through xotero's login page and sends the
session's access token in a header on every request, so a Web Library on
any HTTPS site that the deployer lists can use a deployment. See
[ADR 0002](adr/0002-web-library-client.md) and
[ADR 0008](adr/0008-account-login-and-header-credentials.md). The
[login plan](#account-login-and-header-credentials) holds what remains.

Web Library's PDF metadata recognition needs a recognizer service that xotero
does not provide. A local recognizer that finds DOI, arXiv, and ISBN
identifiers is a candidate after beta. Until then the demo VM relays to
Zotero's service; deployments of the NixOS modules have no relay.

### Client review after alpha

[ADR 0002](adr/0002-web-library-client.md) keeps Web Library as the only
supported client. Prioritize local fixes for data loss, runaway requests
and blocked workflows. For a tolerable issue with a released fix, test
the next pin first. Record the affected revision, reproduction and patch
removal condition in [upstream findings](UPSTREAM.md#upstream-bugs).

After alpha, review that decision in a new ADR before starting a custom
client. A client of xotero's own would let the API and the item schema
be frozen, where the server now follows each Web Library release. One
option is a read-only React, TypeScript and Vite prototype
using the public API. Compare list navigation, search and PDF opening
against Web Library on the [same fixtures](TESTING.md#synthetic-library-checks).
Measure first paint, memory, requests and bytes read. Test PDF.js range
loading separately so a change in download strategy can be measured on
its own.

If the prototype merits further work, test annotation round trips,
editing conflicts and group permissions during beta. Review workflow
parity and maintenance costs before changing the default client.
Consider Tauri for desktop packaging once the browser client is stable.
Use Rust via WebAssembly only for measured shared computation.

## MCP integration

xotero serves the MCP endpoint itself, after alpha. An MCP client logs in
like a browser and holds a session, never an API key. See
[ADR 0008](adr/0008-account-login-and-header-credentials.md). The endpoint
needs the authorization server metadata and the client registration that MCP
authorization expects. Decide both with the endpoint.

Before building tools, evaluate an existing Zotero MCP adapter against the
public HTTP API with a read key. Check whether it can search, retrieve item
metadata and attachment text, and list collections and related items. Reuse
its tool shapes where they fit.

Later tools may draft notes and propose tags. Applying a change requires user
approval for the target library, object, version, and change, plus write
permission. Relations and citation tools follow the corresponding public
HTTP contracts. Provider credentials stay in the agent runtime.

## Release train

### Pre-alpha: server compatibility construction

Pre-alpha is for rapid server development and may break schema and configuration.
It is not a production-security claim.

Deliverables:

- Complete public API inventory and compatibility profiles
- Multi-user relational identity foundation, accounts and login
- User-owned and scoped API keys
- Personal libraries, private groups, memberships, and roles
- Profile A user and group endpoints
- Library-scoped PostgreSQL operations and S3 operations authorized through
  a library
- External pinned Web Library and a real browser gate
- Initial backup and migration tooling

Exit criteria for alpha:

- The required Profile A contracts and all other calls that the
  candidate's pinned Web Library needs are proven for every active
  workflow of Task 39.
- Two users have isolated personal libraries.
- Two users can collaborate in one private group library.
- Owner/admin/member behavior matches captured upstream contracts.
- Metadata, files, full text, conflicts, and deletions pass Web Library E2E tests.
- Cross-user and cross-library access tests fail closed. Attachment bytes
  shared by MD5 are the [stated exception](#upload-verification-in-the-bucket).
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
- NixOS deployment. A Docker image built with Nix and a Helm chart follow
  alpha.
- Account login, sessions and API keys with expiry, as
  [ADR 0008](adr/0008-account-login-and-header-credentials.md) scopes them

Exit criteria for beta:

- Web Library passes the server contract suite.
- Supported alpha upgrades preserve metadata and files.
- Remaining multi-user risks have explicit beta hardening tests.
- Federated login works with OIDC providers, with periodic verification
  and the federated-only setting.

### Beta: multi-user hardening

Beta treats existing multi-user functionality as a production-bound security and
concurrency surface.

Deliverables:

- Federated login hardening: account creation, linking from the account
  page, and providers that do not speak OIDC
- API-key creation, revocation, rotation, and audit behavior
- Group membership and role-transition hardening
- Concurrent write and version-conflict tests
- Cross-library object, file, and pre-signed URL isolation tests, with
  shared attachment bytes as the stated exception
- Abuse limits and bounded resource usage
- Larger realistic data and group workloads
- Backup and restore drills across multiple users and groups
- Continued Profile B completion

Stable-beta gate:

- No known cross-user or cross-library isolation failure outside that
  exception.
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

The [task order](TASK.md) lists the next checks and their dependencies.
The [contract inventory](../contracts/data/web-api.json) records evidence
for each API case. A completed task can still have partial proofs or
incorrect fixtures. Check those cases against the scope of the release.

### Alpha readiness

The project is still in pre-alpha. Data API contracts, Web Library workflows,
and operations checks are advancing in parallel. Passing one PR or one VM
scenario does not close the alpha gate.

| Workstream | Evidence on main | What still blocks the alpha review |
| --- | --- | --- |
| Data API | The inventory covers conditional writes, group listings, full-text reads and writes, and settings in both library scopes where applicable. | Reconcile response headers, listing, Publications, file and session cases with Profile A and the calls the pinned client uses. Verify role and library isolation on the candidate. |
| Web Library | The browser check verifies the packaged assets and exercises sign-in through xotero's login page, edits, file uploads, PDF annotations and service recovery. | Match each required personal and group workflow to browser evidence and a request and timing baseline. |
| Operations | The operations VM checks fresh installation, rejection of incompatible databases and recovery from a current-format backup, including PDF rendering. | Follow the installation and recovery instructions on the candidate. Check migration safeguards and verify the restored metadata and files. |

Use [the alpha entry criteria](#pre-alpha-server-compatibility-construction)
to judge one candidate. Measure concurrent users before beta. Test upgrades
when a supported predecessor exists. Production readiness also requires the
[final audits](#final-audits). Profile B work beyond the pinned client's
needs, MCP, the Docker image and the Helm chart follow alpha entry.

### Account login and header credentials

[ADR 0008](adr/0008-account-login-and-header-credentials.md) holds the
decision. Its alpha scope is in the code. [DESIGN.md](DESIGN.md#identity-and-authentication)
describes the result and [API.md](API.md#authentication) the wire contract.

- [x] 1. Accounts. A password hash and the login lock on the user, the
  first administrator from `xotero init` with a password, invitations, and
  the administrator's reset command.
- [x] 2. Sessions. An opaque access token and refresh token at login,
  rotation on refresh, reuse detection and revocation. A session token and
  an API key resolve to one principal in one place, from either header.
- [x] 3. API keys with expiry, created from a session.
- [x] 4. Data API for a browser on another origin: CORS, the stream's
  token in its first message, and the file patch route.
- [x] 5. The login page with the authorization code and PKCE, and the
  account page for sessions, keys and the password.
- [x] 6. The boot page. Every browser journey signs in through the login
  page in one layout with the UI and the API on different origins.
- [x] 7. Removal of the cookie session, the CSRF token, the gateway under
  `/xotero/web/api`, the trusted proxy path, the key issuing flow under
  `/keys/sessions` and `/login`, and the two browser checks that existed
  for them.

What remains:

- [ ] Federated login, a beta entry condition. It needs the OIDC client,
  account creation behind a setting, linking from the account page,
  verification at an interval, and the federated-only setting. A session
  already records how the user logged in and when it was last verified, so
  federated login adds no migration of sessions.
- [ ] Federated login must widen `xotero_has_sign_in_method` to count a
  linked identity, refuse again to unlink an account's last way to sign
  in, allow `xotero init` to create an account with an identity alone,
  and add an administration route that creates such an account.
- [ ] Self-registration behind a setting follows beta, as ADR 0008
  schedules it. Until then an invitation is the only way to add a user.
- [ ] The account page shows neither when the password last changed nor
  when a key was last used. xotero stores neither time.
- [ ] The stream's WebSocket upgrade needs no credential. An account holds
  at most 16 subscribed sockets, but unauthenticated upgrades still need a
  limit at the proxy. The README tells the deployer to set one. No module
  option and no check sets such a limit.
- [ ] Run the browser journeys in a browser other than Chromium.

After beta, ADR 0008 lists two-factor login, mail for invitations and
password reset, and settings for the lock and the default key expiry.

### Browser check cost

One [browser check](TESTING.md#tier-2-real-browser-web-library) remains
since the login change. Storage on its own origin is the deployer's check.

- [x] Record the [order the journeys depend on](TESTING.md#browser-journey-order).
- [x] Make the journeys that wait for a response across a reload register
  the wait before the action.
- [x] Run the browser check VM with 4 vCPUs and record the
  [journey baseline](TESTING.md#browser-journey-baselines) again.
- [x] Run the proxy deadline test beside the journeys. The test stays in
  the browser check. A check of its own would boot another VM.
- [x] Keep one layout. The login change removed the second browser check
  and the reference check.
- [ ] Measure the check in its login layout: the test script, the seconds
  of each subtest, and the checks that Nix builds again after a change to
  one file. The earlier figures came from the two removed layouts.
- [ ] Keep the first PDF open and one cached reopen. Run the full
  [eleven opens](TESTING.md#large-pdf-open) separately for performance
  comparisons.
- [ ] Decide whether to split the browser check and the operations check
  by fixture group. A split of one without the other saves wall time only
  while that one is the slower of the two, and each further VM boots for
  about 26 s. The operations check took about 285 s before the login
  change. More vCPUs do not shorten it. Its time goes to `aws` calls,
  `psql` calls and waits on timeouts.
- [ ] Move the database rejection subtests of the operations check into
  the sandbox integration tests. They run the binary against PostgreSQL
  and need no systemd unit, so the VM adds nothing to them. In one CI run
  of about 308 s, "incompatible databases are rejected before writes or
  listening" took 99 s and "relations outside public also prevent baseline
  installation" took 19 s. The installation retry subtests beside them are
  candidates on the same ground. Measure the check again after the move.
- [ ] Collect the [comparison measurements](TESTING.md#browser-check-comparison)
  after each change to the suite. Report cache hits separately.

### Upload verification in the bucket

Registration copies each upload and reads the copy to check its MD5. See
[ADR 0003](adr/0003-direct-object-storage-uploads.md). The read sends every
byte through xotero, so registration takes time in proportion to the file.
The plan moves the check to the bucket. The signed POST policy carries an
exact `Content-MD5` condition, and registration no longer copies or reads
the object.

A sandbox probe posted to the pinned RustFS with such a policy, signed by
hand and through rust-s3. It ran each case once. The probe is on a
prototype branch and is not merged.

- RustFS stored a matching body. It rejected a body with another digest,
  a changed field and an omitted field, and stored nothing. It stored a
  matching 256 MiB body and rejected one that differed in one bit.
- rust-s3 expresses the condition as a custom policy field.
- `If-None-Match: *` as a form field does not limit a key to one write.
  RustFS rejects the field unless the policy names it, and then stores a
  second POST all the same. As a request header it does: the second POST
  got `412` and the object stayed. A policy cannot require a header, and
  a later POST without the header was stored. AWS documents
  [conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)
  for `PutObject`, `CompleteMultipartUpload` and `CopyObject`, not for a
  form upload.
- RustFS tests a policy's expiry when the request starts. A POST that
  began before the expiry and ended five seconds after it was stored.
- `HEAD` returned the hex MD5 as the `ETag` for a 17-byte and a 256 MiB
  body.
- A POST whose connection dropped halfway left no object one second
  later.

- [x] Move the probe into the integration tests. The
  [bucket tests](../integration/tests/bucket_contract.rs) keep the cases
  that the upload path relies on.
- [x] Find where RustFS produces `InvalidAccessKeyId` for a failed policy
  condition. Its gateway answers every unreadable or refused policy as an
  unknown access key. See the [upstream bugs](UPSTREAM.md#upstream-bugs).
- [ ] Patch the pinned gateway in Nix so that a failed policy condition
  answers `AccessDenied`. The gateway is a Cargo git dependency of the
  RustFS package, so check first that its vendored source can be patched.
- [x] Measure registration time for a large file before and after the
  change. The [upload probe](TESTING.md#performance-comparisons) gave 979
  to 981 ms for 256 MiB before and 4.4 to 5.6 ms after.
- [x] Measure how long Web Library waits between the authorization and
  the start of its POST. The [upload timing run](TESTING.md#performance-comparisons)
  gave 266 ms for 21 MB in one VM, and the wait grows with the file.
- [ ] Set the policy lifetime from that wait, with room for the largest
  file a deployment allows and for the network. Set the longest time a
  request body may take on the way to the bucket. The cleanup margin comes
  from these two numbers.
- [x] Write the ADR that replaces ADR 0003. See
  [ADR 0007](adr/0007-bucket-verified-uploads.md).
- [x] Require the authorized MD5 in the policy. The bucket refuses other
  bytes of the authorized size.
- [x] Change the upload path. The policy names the final key, and
  registration sends one `HEAD`. The staging key, the copy, the
  verification read at registration and the staging cleanup are gone. The
  PDF delta path keeps its verified read. The key was still made per upload then. A `HEAD` cannot tell a
  missing object from a missing bucket, so both answer `400` at
  registration.
- [x] Name the object by its MD5 and share it, answer bytes that the
  deployment holds without a transfer, and delete through the retirement
  queue by a mark and a token. A retired key waits for the policy
  lifetime and a body time of 3,300 seconds, so storage is freed about
  an hour after the last reference goes. The body time is a placeholder
  until the open item above sets it.
- [ ] Rewrite the [upload checks](TESTING.md#upload-and-write-checks) for
  the new states.

**Decided.**

- The policy names a key made from the MD5 of the uploaded bytes, and all
  libraries share it. The dataserver
  [names the object by its MD5](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Storage.inc.php#L771-L782)
  in one bucket and keeps the references in its database. A repeated POST
  can then only store bytes of that MD5, and the deployment stores a file
  once. Deletion has to count a pending upload as a reference. The
  [retirement queue](../xotero/src/store/files.rs) already deletes an
  object only when no file row names its key. Registration now refuses a
  key that the queue has claimed or deleted. A shared key has to accept
  a new upload after its object was deleted.
- An upload of bytes that the deployment already holds is answered
  without a transfer, as on the dataserver. The new attachment gets a
  file row that names the existing object. A registered object is then
  written again only while the policy of its first upload lasts, or when
  two uploads of one new file overlap.
- No single-write condition. A policy cannot require one on the pinned
  RustFS, and with a shared key it would fail the second of two uploads
  of one new file.
- Registration sends one `HEAD`. It checks that the object exists, that
  it has the authorized size and that its `ETag` is the authorized MD5.
  It keeps its checks of the pending row, the permission and the item.
  The `ETag` comparison tests the bucket on every upload, so xotero runs
  no check at startup. The integration test holds the bucket to the
  requirement.
- A policy lasts less than the 300 seconds of today. It has to cover
  only the time until the POST starts, and a shorter lifetime narrows
  the time in which its holder can store colliding bytes.
- Cleanup deletes an upload that was never registered once the policy
  lifetime, the longest time a request body may take and a margin have
  passed. A slow POST can land after its policy expires, because RustFS
  tests the expiry only when the request starts. Cleanup does not
  delete the object. It puts the key on the retirement queue, and the
  collector takes a key only when no file row and no pending upload
  names it.
- Before it sends a delete the collector writes a mark with a token on the
  key's queue row. An authorization for a marked key is refused with `503` and
  `Retry-After`, and a key that is only queued gets a new upload. [ADR
  0007](adr/0007-bucket-verified-uploads.md) holds the rules. The `web-library`
  package retries an upload authorization for 63 seconds, so an upload
  during a deletion succeeds once the mark clears. A mark left by an
  unanswered delete lasts until the next collector run, and the upload
  still fails.

#### What the upload model found

The [model](../spec/uploads.qnt) checks two instances: one MD5 with three
uploads and two collector runs at once, and two MD5 with two uploads each and
one run at a time. The design of
[ADR 0007](adr/0007-bucket-verified-uploads.md) holds every property in
both. The model without one of the rules below yields a counterexample
that the check keeps.

- The cleanup of an unregistered upload does not delete the object
  itself. It removes the pending row and puts the key on the retirement
  queue. A cleanup that checks for references and then deletes can
  delete an object that was registered in between.
- The collector counts a pending upload as a reference when it takes a
  key, not only a file row.
- A retired object waits for the policy lifetime and the longest time a
  request body may take. A wait that covers the policy lifetime only
  lets a second POST that lands late leave an object that nothing
  names.
- A key that the collector deleted accepts an upload again. Before step 7
  such a key was refused for ever, and that included a key whose upload
  never arrived.
- A `DELETE` that xotero gave up on can still arrive and would remove a newly
  registered object. The collector therefore commits a mark before it sends,
  and the mark clears only on a definite answer after every earlier send has
  run out. On the pinned RustFS, one node over loopback, a request closed
  right after it was written still deleted the object in most runs, a signed
  request was accepted up to 900 seconds after its signing time whatever the
  delay on the way, and a signed URL was refused once its expiry had passed.
- An answer clears a mark only if the row still carries the token of its send.
  Without the token the answer of one collector run clears the mark of
  another, and that run's delete removes an upload issued in between.
- A key that is only queued is not answered `exists`. Cleanup queues the key
  of an upload that never arrived, so the object may be absent.
- Whether the deployment already holds a file is decided from the file
  rows inside the transaction that adds the new row. A `HEAD` cannot
  decide it.

An earlier form of the design had the collector claim a key with a lease and
refuse authorizations while it held the key and for a wait after the deletion.
Extended with what a client is told, the model showed that the `Retry-After`
of that refusal was truthful only while deletes succeeded, and its check took
about 1,300 seconds in one measured run. The model no longer carries that
form.
The model leaves out libraries, permissions, MD5 collisions and the PDF delta
path. It takes the commit of the mark and the sending of the delete as one
step. That a mark clears is checked as a liveness property, under the fairness
assumptions that the model's header names, for one collector run at a time on
two keys. The larger instances are run by hand.

**Trust boundary.** One deployment is one tenant. Sharing objects by MD5
means that every account that may upload to some library is trusted with
the file bytes of the whole deployment.
[ADR 0007](adr/0007-bucket-verified-uploads.md) states this, and
[DESIGN.md](DESIGN.md) does once the code changes.

- An account that can make two files with one MD5 can make other
  libraries receive the file it uploaded. MD5 collisions are cheap to
  make.
- An account that knows a file's MD5 can attach the file to its own item
  and download it, and can learn whether the deployment holds it.
- Items, notes, annotations and the permissions on them are not shared.
  Only attachment bytes are.

This narrows the isolation that the [release train](#release-train)
requires, and its criteria name the exception. A request for another
library's item or file stays refused. The bytes of a file are no longer
private to its library.

- [ ] Rewrite the [isolation checks](TESTING.md#role-and-isolation-coverage)
  with the upload change. Two attachments with the same bytes then share
  a storage key.

### Item write validation

The dataserver [validates each property](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Items.inc.php#L1994-L2536)
of a written object and rejects an unknown one. xotero does the same for
items. See [item write validation](UPSTREAM.md#item-write-validation) for
what it follows and where it differs. Collections and searches are
validated the same way.

- [x] Derive the fields of each item type from the bundled schema and
  reject an unknown field with `400`. Follow the dataserver's checks for
  tags, creators, relations, attachment and annotation fields, the MD5
  format and `deleted`.
- [x] Use the browser check as the gate. The pinned Web Library must not
  send a request that the validation rejects. The check counts the
  rejected writes in the server's log.
- [x] Update the data model statement with the code. The demo starts from
  an empty database.
- [x] Validate collections and searches.
- [x] Mark the departures in the contract data, with the test that
  compares them. See the
  [record](../contracts/data/write-validation.json).

**Decided.**

- A field that the bundled schema lacks is rejected, as on the dataserver.
  The schema is updated before a Web Library release that needs a newer
  one. The long-term aim is to freeze the API and the item schema, so that
  the server stops following Web Library. See the
  [client review](#client-review-after-alpha).
- Collections and searches get the same validation in the same change.
  Settings already check the name, the value type and the dataserver's
  length limit.
- The schema and the object checks that need no stored state live in the
  `xotero-model` crate, which has no database or HTTP dependency. The
  [technical debt list](#p2-dependencies-and-abstractions) keeps pure
  domain logic portable for a later client.
- Validation reads the submitted JSON, as the dataserver does. The stored
  object is context only: its item type, link mode and parent. Checking
  the merged object instead changes answers. Two requests that the server
  answers differently today merge into the same JSON, and a stored row
  would be rejected on its next edit. Two reviewers reproduced both on the
  running server.
- The unit of validation is a change, the stored object together with the
  submitted fields. A value that passed keeps the submitted map as it
  arrived and exposes typed views of it. It is not rebuilt from a struct,
  because the write response returns the fields in the order they were
  sent. Refusals that need stored state stay in the server, so the type
  shows that the pure checks passed and nothing more.
- Object keys become a type of their own.
- The properties of an item fall into two layers, and each is fixed in the
  way that suits how it changes. The structural properties are the ones the
  dataserver handles one by one: the key, the version, the item type, the
  parent, collections, tags, creators, relations, `deleted`, the note, and
  the attachment and annotation properties. There are about thirty, and
  the dataserver added four since 2017. They are written by hand as types,
  each with its own parser, so the compiler points at every place that a
  new one must be handled. Link modes belong here, because the schema does
  not list them.
- The data fields of each item type are the other layer: 121 fields over
  40 item types in schema version 45. They changed several times in two
  months around the start of 2026. The build generates the item type and
  the table of fields for each type from the pinned schema, so the code
  holds no second list to keep in step.
- The pinned schema is a snapshot that a test holds. Raising the pin
  changes the generated table, and the test fails until someone reads the
  difference and accepts it. The contract data names the schema version
  and the structural properties, and the contract check compares them
  with the code. The dataserver revision that the structural properties
  follow is recorded in the [upstream findings](UPSTREAM.md#item-write-validation),
  because no build reads it.
- Nothing upstream has a field that this snapshot lacks. Schema version 46
  changes only locales. The dataserver after the pinned revision and the
  Web Library after 1.8.3 add no written property.
- No stored field outside the schema is worth keeping. The only ones known
  came from tests. The integration tests that sent such a field, a
  creator with only a `lastName`, or a relation to an arbitrary URL now
  send what the dataserver accepts. A test that an unknown field is
  rejected comes with the validation. No stored data is migrated before
  alpha.
- A change of item type clears the fields that the new type lacks, carries
  a value across where the schema maps a base field, and resets a creator
  type that the new type lacks, as the dataserver does. The pinned Web
  Library relies on the server for this.
- Each rejection has a class in `xotero-model`: invalid input, too long,
  missing reference, and the like. The class is a closed set and carries
  no HTTP status. One function in the server maps every class to a status,
  and the compiler rejects a class without one.
- xotero answers as the dataserver does unless a recorded reason says
  otherwise. A rejection that departs is marked in the code, and the
  contract data names the reason for it. A test compares the marked set
  with the [recorded differences](UPSTREAM.md#item-write-validation), and
  the contract check refuses a departure without a reason.
- The statuses follow the dataserver: `400` for invalid input, `413` for a
  value that is too long, `409` for a missing collection or parent and for
  a parent that is a note or an attachment. A write that the dataserver
  fails on with a `500` and does not store answers `400`. That covers an
  invalid `deleted`, a field value that is a JSON object, a link mode on
  an item that is no attachment, and every other input that reaches an
  internal assertion, an exception without a code, a type error or a
  database error there. The dataserver's history turns each such `500`
  that it finds into a `400`. A malformed `parentCollection` key answers
  `400` for the same reason and is counted apart, because it comes with
  the collections. A `parentCollection` that has the form of a key and names
  no collection answers `409`.
- A write that changes an item to a note or an attachment, or changes a
  note or an attachment to another type, answers `400`. The dataserver
  accepts it and carries a note in its source to block it. An item that
  became an attachment that way has no link mode. The
  departures are these three: the dataserver's failures, the malformed
  parent collection key, and the change of type to or from a note or an
  attachment. The pinned Web Library offers no way to make that change.
- An accepted write stores what the dataserver stores. String fields
  are trimmed, and an empty value clears the field. A number or a boolean
  becomes a string. An access date of `CURRENT_TIMESTAMP` becomes the
  time of the write, and a date and time is returned as UTC. A creator
  without a name ends the list of creators, and names are trimmed. Tags
  are trimmed, and repeated relation values collapse. Items written
  before this keep their old form until they are written again.
- The length limits join this change, with the dataserver's numbers and
  units. A value is measured after the trim, and the checks run in the
  dataserver's order, so a request with two faults gets its answer. An `annotationText` over its limit is cut, not rejected, as the
  dataserver does since it found that a rejection blocked a whole sync.
- Only the text of the date rejection is fixed, because the pinned Web
  Library parses it. The contract check compares that text. Other texts
  follow the dataserver and are not compared.
- Collections follow the dataserver's properties, name rule and relation
  predicates. Searches follow its property and condition rules. Condition
  names and operators are not checked against a list, as on the
  dataserver.
- A full replacement of an existing item requires `itemType`, `tags`,
  `relations`, and `collections` for a top-level item, as on the
  dataserver.
- The generated columns keep their type guards. Rows written before the
  validation are not checked again.
- The validation gets no Quint model and no test that compares the
  stored form with a second implementation. A valid object does not
  survive a round trip unchanged, because the server normalizes dates,
  link mode case, tags, creators and relation values, so such a test
  would have to repeat the code under test. A seeded generator in the
  model crate checks two properties that need no second implementation:
  no input panics a parser, and the stored form of an accepted write is
  accepted again unchanged. The validation is a pure function of one
  request. Refresh token rotation and the last administrator rule get no
  Quint model either: one lock serializes each, and concurrent runs
  against PostgreSQL found no interleaving that breaks the contract.

**Open details.**

- The statuses were not observed on a running dataserver. Its own tests
  assert `409` and `413`, and the source gives the rest. A local
  dataserver needs MySQL, memcached, Redis, Elasticsearch, S3 and a
  framework that its repository does not carry, so no run is planned.
- The translation server checks a creator type against all types and not
  against the item's type. An import whose creator type the item type
  lacks is rejected, as it is on the dataserver.
- Whether a relation value over 255 characters and an
  `annotationAuthorName` over 80 are rejected. The dataserver has no check
  in its code, only the column widths.
- How the bundled schema version is named in a release.
- What happens to stored items when a newer schema removes a field. A
  client that sends such an item back whole is then rejected, as on the
  dataserver. Before the pin is raised on a deployment with data, the
  procedure needs a step that finds the removed fields in what is stored.

### Large libraries and concurrent writes

- [ ] Build an opt-in NixOS torture VM with a separate disk and a fixed
  seed. Share the demo setup and the [synthetic cases](TESTING.md#synthetic-library-checks)
  between manual inspection and browser tests. Start with large lists
  and heavily annotated PDFs. [buildbot-torture](https://github.com/Mic92/buildbot-torture/blob/f6aa795d4af4365031bf35ce2ea80bf6b2065ba3/flake.nix)
  illustrates how to vary volume, delays and failures independently.
- [x] Add Quint to the development environment and a Nix check that
  type-checks a model, runs its tests, samples it with `quint run` and
  confirms that a known broken variant fails, as the
  [nix-grpc-store example](https://github.com/Mic92/nix-grpc-store/blob/266a14c824a677f9e6abd9abcf7ffdb043152792/nix/checks.nix)
  does. The [first model](../spec/versions.qnt) covers library versions
  under conditional writes. `checks.x86_64-linux.quint` also runs
  `quint verify` with the TLC backend.
- [x] Model [upload claims and retirement](TESTING.md#upload-and-write-checks)
  with Quint before step 7 of the
  [upload change](#upload-verification-in-the-bucket) is designed. The
  [model](../spec/uploads.qnt) shares objects by MD5. Its findings are
  listed [below](#what-the-upload-model-found).
- [x] Replay the model's counterexamples in the sandbox. The
  [retirement tests](../integration/tests/retirement.rs) hold one case
  for each faulty variant of the model.
- [x] Exercise overlapping writes with a small set of keys as in
  [nixbot](https://github.com/mulatta/nixbot/blob/668d85f6c4a837f8e73e632b6a3b2ab0e0e6a4fa/nixbot/nixbot/tests/test_db_fuzz.py).
  The [concurrent write tests](../integration/tests/concurrent_writes.rs)
  drive seeded overlapping item, collection and search writes in a
  personal and a group library and check them against a replay of the
  accepted writes. Three seeds run in the integration check. The long
  randomized run is an ignored test outside the PR checks. Writes that
  change nothing, tags, settings and parent relations are not covered.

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
- [x] 22. Complete listing envelopes, paging and query contracts
  - Acceptance: `nix build .#checks.x86_64-linux.integration -L`. `integration/tests/history.rs` compares paginated fixtures with full expected key sequence and response headers.
  - Each sub-task is done when its Task 22 inventory contracts leave `pending`
    and name a passing test in `integration/tests/`, for both user and group
    scopes.
  - [x] 22a. Item, collection and search listings: `json`, `keys` and
    `versions` formats, `start`/`limit`/`sort`/`direction` paging, and the
    unsupported-format and invalid-sort errors. Headers `Total-Results`, `Link`
    and `Last-Modified-Version` match the fixtures exactly, and list bodies
    carry the upstream `library`, `links` and `meta` wrappers. Also split
    contract data into `contracts/data/`, and separate verified behavior
    from target support in `docs/API.md`.
  - [x] 22b. Query filters (`q`/`qmode`, `tag` expressions, `itemType`,
    `itemKey`, `includeTrashed`), tag listings with
    `itemQ`/`itemQMode`/`itemTag`, and refusal of remote export URLs are
    covered in both scopes, including the escaped `tag` expression.
    `integration/tests/selection.rs` checks `itemKeyList` across the fixed
    100-item page boundary and follows `collectionKeyList` and `searchKeyList`
    page links in both scopes. The inventory covers note titles, generated
    letter and interview titles, equal dates, alternate title and date
    fields, and [month and day ordering](UPSTREAM.md#item-ordering).
    Each case follows single-item pages in both directions.
    `selected_item_queries_intersect_filters_and_preserve_page_ordering`
    checks which keys `format=versions` returns with omitted, false, and true
    `includeTrashed` in both scopes. Separately, `integration/tests/queries.rs`
    checks the version values for trashed items, and `integration/tests/items.rs`
    checks named tag deletion and library isolation. Task 19 exercises the
    personal route with the `tags` parameter.
  - [x] 22c. [Group tests](../integration/tests/groups.rs) replay
    `global.groups.list.json` and `global.groups.list.versions` and check
    paging and membership changes. [Full-text tests](../integration/tests/fulltext.rs)
    cover the version list, per-item GET and PUT, index status, bulk reports
    and stored counters in both scopes. The inventory names the tests for
    these cases.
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
- [x] 24. Finish children, publications and collection hierarchy contracts
  - [Listing tests](../integration/tests/history.rs) cover children,
    nested collections and the personal Publications listings and tags.
    They compare the full JSON envelope and check which lists include
    published children.
  - Group Publications are intentionally unsupported. The tests check
    the [404 response](UPSTREAM.md#publications-listings) for each
    registered format on all three group paths.
  - Measure child and subcollection counts before adding indexes on
    `parentItem` or `parentCollection`.
  - The [group tests](../integration/tests/groups.rs) check known and
    unknown creators, changes by another member, batch order, recreation
    after deletion and access after membership removal.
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
  - [File contracts](../integration/tests/file_contracts.rs) cover the
    redirects and view URLs in both scopes. RustFS returns metadata for
    a signed HEAD request and rejects GET on the same URL.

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
- [x] 29. Verify the pinned Web Library assets
  - The browser check [compares the inventory and HTTPS responses](TESTING.md#verified-web-library-workflows)
    with the package and verifies the origin and path of each static
    request across all journeys.
- [x] 30. Verify browser sessions against the API
  - The [session tests](../integration/tests/session_credential.rs) and the
    browser check verify a login session as the credential on the data API,
    in personal and group libraries. The session gateway and the identity
    proxy that this task first verified are removed. See the
    [login change](#account-login-and-header-credentials).
  - The [key tests](../integration/tests/keys.rs) verify that
    `global.key.current` returns the key and its grants.
- [x] 31. Document standalone server installation and external UI routing
  - `nixos-backend-boot` starts the server module without the UI module.
    The browser check installs xotero and `nixosModules.web-library` behind
    separate virtual hosts with TLS. The README documents the routes and
    the proxy duties.
  - The module builds the boot page from the API origin and the storage
    origin. The page signs in through xotero's login page, keeps and renews
    the session, puts the token on each request, and routes the template
    request to the API. The browser check, the operations check, and the
    demo serve the same page. See
    [ADR 0004](adr/0004-web-library-boot-page.md) and
    [ADR 0008](adr/0008-account-login-and-header-credentials.md).
- [ ] 32. Complete the browser compatibility evidence
  - The browser check exercises sign-in, private listing, item creation,
    editing, reload, sign-out, revocation, and signed attachment reads. It
    inspects preflights and credential destinations. See the
    [browser support table](TESTING.md#verified-web-library-workflows).
  - Match the remaining workflow and request records to Task 39.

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
  - [Runtime limits](DESIGN.md#deadlines) cover pool acquisition, statement
    and lock waits, upload and storage work, and buffered body bytes.
    The reverse proxy owns client read and idle deadlines.
    [ADR 0009](adr/0009-writes-wait-before-they-hold.md) replaces ADR 0006:
    writes wait before they hold a body or a connection, and no limit on
    requests per account is added.
- [x] 36. Add precise liveness and readiness
  - The operations VM checks that `/health/live` stays up and
    `/health/ready` returns 503 when either PostgreSQL or RustFS is
    unavailable. Readiness returns 204 after the dependency recovers.
- [x] 37. Prove backup and restore on the current schema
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
  - Alpha requires recovery from the current schema. Once a second schema
    has a supported upgrade path, restore a backup from its predecessor
    and verify metadata and file integrity after migration.
- [x] 38. Verify standalone backend release outputs
  - The Linux backend, pinned schema and optional translation engine build as
    separate outputs. The backend closure installs independently of Web Library
    and Chromium. The operations VM starts and exercises the standalone backend.

### Wave G: Web workflows and handoff

- [ ] 39. Exercise the authenticated Web Library workflows
  - The [browser support table](TESTING.md#verified-web-library-workflows)
    lists the workflows that the browser check verifies.
  - Inventory the active features of the pinned client. Record a browser
    result for each feature in personal and private group libraries wherever
    the UI offers it. Check rendered data against the API response and stored
    state. Test the permission denial for actions the user cannot perform.
  - The group checks combine a tag with a search, reload the empty
    result and clear one filter at a time.
  - A promoted group admin can upload a file and edit a child note. After
    demotion, the server rejects both writes in the same tab. The saved note
    and the attachment still appear after reload.
  - The browser check verifies group collection moves and restores, and
    permanent collection deletion in both library types.
  - The group owner assigns a tag color and deletes the tag. A read-only
    member sees the color after reload and the tag disappears after deletion.
    The deletion feed records both the setting and the tag.
  - A group member creates, edits and deletes a PDF note. The Reader
    disables editing when the group restricts changes to admins. The
    owner can restore a book from Trash and delete it permanently.
  - The browser check saves all six annotation types on a personal PDF.
    After reload, the tests compare the saved positions, selected words
    and text with what the reader submitted.
  - Reproduce [repeated attachment URL requests](UPSTREAM.md#repeated-attachment-url-requests)
    in the Reader on Web Library 1.8.3. Check that a failed lookup stops
    without further user input and that another attachment still opens.
    Web Library 1.8.4 keeps the Reader code, so the update does not stop
    the retries. Decide whether a package patch limits them.
  - Done. Each request logs its route, status, duration, response size
    and pool wait on one line. Every deployment logs it, and the demo
    shows it on its console. See the
    [demo diagnostics](TESTING.md#demo-diagnostics).
  - Profile a slow open in the demo with the
    [Reader measurements](TESTING.md#demo-diagnostics). The
    [21 MB VM sample](TESTING.md#large-pdf-open) spent about three seconds
    between download completion and first paint on the first open.
    Measure Reader setup and page rendering separately before choosing
    between earlier initialization and partial reads.
  - Check the contents of a PDF downloaded with annotations. Reopening
    the stored PDF in the Reader only verifies the saved annotation data.
  - Before Task 40, update the client to a release containing
    [dc3401f6](https://github.com/zotero/web-library/commit/dc3401f6ee87f9e378e93dc1a5ac9a696289811f).
    Web Library 1.8.4 includes the fix. Defer the deletion fix to that
    update. Rebase each `web-library-*.patch`. Update the `WEB` source
    entry in `contracts/data/web-api.json` and
    `contracts/data/coverage.json`, and the version in the README.
    Remove a package patch only when its regression passes without it. Rerun the browser check with the candidate package and review
    the [Reader checks](TESTING.md#remaining-browser-journeys).
  - The browser check finds newly indexed text after reloading an empty
    Everything search. A second run simulates the start of a rebuild to
    exercise the client's automatic refresh.
  - Read-only group members can export selected books and copy citations.
    The browser checks distinguish two books with the same key in a group
    and a personal library. The collection menu offers a bibliography.
  - A group owner adds four items by identifier and imports a fifth from
    RIS. The tests check the selected collection and count writes after
    the translation service recovers.
  - Personal library users and group owners can retry PDF recognition
    after a service outage. Undo restores the standalone attachment,
    its original name and the same PDF bytes. A read-only group member
    cannot start recognition.
  - A signed-out member cannot use the previous session to read a group
    item or request a file. Signing back in restores both. Removal by
    the owner revokes both again. Reloading a selected item in that
    group shows a link back to the personal library. The owner's
    session keeps working. Voluntary departure remains deferred.
  - The browser check verifies linked URLs, related books and manual parent
    changes in personal and private group libraries. A read-only member
    cannot add a link, relate books or create a parent.
  - A personal user and a group owner paste an image into a note. The
    browser check verifies the file digest and displays the image after reload.
    A read-only group member sees the image in the saved note.
  - Users can copy books and notes between personal and group libraries.
    The browser check verifies ordinary files, ZIPs and images in notes, and
    rejects selections with files before writing to a group that disallows
    uploads. A failed request during a copy can leave a partial result.
  - Opening a stored attachment requests a signed URL on demand. The
    browser check reopens the same row after the old URL expires. The restore
    check downloads the files and compares their digests.
  - The browser check opens the [HTML links](API.md#web-library-links) from
    personal and private group item responses and checks the selected rows.
  - The browser check compares request counts by route class and journey
    timings with the [journey baseline](TESTING.md#browser-journey-baselines).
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
- [x] Review the [initial schema](../xotero/migrations/0001_baseline.sql)
  for drift. The only DDL statement with an `IF NOT EXISTS` clause
  installs `pg_trgm`. The [operations VM](TESTING.md#nixos-vm-checks) checks
  the extension schema, database catalog, migration checksum and initial
  rows. Earlier development databases remain unsupported.

### P1: HTTP and compatibility structure

- [ ] Centralize Zotero error, version-header, pagination, and conditional-write
  responses so handlers cannot silently omit contract details.
  Tag deletion and full-text batches share the [required version check](UPSTREAM.md#required-library-versions).
  The [write tests](../integration/tests/writes.rs) verify which rejections
  carry the current version.
- [ ] Inventory API-version, schema-version, content-negotiation, conditional
  request, pagination, and output-format edge cases. Plan Task 22.
- [x] Compare alternate title and date fields in Task 22b.
  [Selection tests](../integration/tests/selection.rs) check the full
  order in both scopes, including month and day within a year.
- [x] Filter [settings reads](UPSTREAM.md#settings-reads) by setting version.
  Only `If-Modified-Since-Version` can produce a `304`.
- [x] Return self-hosted [Web Library links](API.md#web-library-links) in
  `links.alternate`, including the users in [group item metadata](API.md#group-item-authors).
- [x] Validate [child collection assignments](UPSTREAM.md#item-write-validation).
  The [write tests](../integration/tests/writes.rs) cover rejection, empty
  arrays and partial updates that make a child top-level in both scopes.
- [x] Validate [supplied item dates](UPSTREAM.md#item-write-validation).
  Empty and null values fail. On creation, omitted dates use the write time.
- [x] Preserve the item version and modification time when the only
  change is an explicit [manual tag type](UPSTREAM.md#manual-tag-types).
- [ ] Measure a long collection batch. Each written collection costs one
  count query inside the write transaction.
- [x] Merge the two implementations of the authority locks.
  [File storage](../xotero/src/store/files.rs) takes its locks through
  [mutation authority](../xotero/src/store/mutation_authority.rs).
- [ ] Merge the batch and single-object write paths in the
  [object store](../xotero/src/store/objects.rs) once the
  [seeded concurrent writes](#large-libraries-and-concurrent-writes)
  exist. Both repeat the version, permission and parent checks.
- [ ] Declare the access each route needs where the route is defined. The
  [middleware](../xotero/src/http/middleware.rs) parses the request path
  again to find it, and a handler panics when the access value is absent.
- [ ] Pass the object kind as a type. Twenty signatures take it as a
  string.
- [ ] Read random bytes through `getrandom`. Key creation, session tokens
  and upload tokens each open `/dev/urandom`.
- [ ] Read the deletion list and its library version in one snapshot. The
  [deleted listing](../xotero/src/handlers/settings.rs) reads them in two
  statements.
- [ ] Compare three listing behaviors with the dataserver at runtime
  before changing them. Source reading suggests that the dataserver's
  `/top` listings [return the parent of a matching child](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Items.inc.php#L130),
  that it splits `q` into words, and that it keeps parameter defaults in
  one table. xotero filters `/top` to items without a parent and knows
  the defaults in two places.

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
  [ADR 0006](adr/0006-no-request-in-flight-limit.md), which
  [ADR 0009](adr/0009-writes-wait-before-they-hold.md) later replaced.
- [x] Bound retention of pending uploads with an unknown remote outcome. A
  claimed upload's row expires two upload timeouts after the claim, which
  outlasts the late RustFS copies measured under load.
- [x] Move API-key uploads to signed S3 POST policies and remove
  `/uploads/{token}`. See [ADR 0003](adr/0003-direct-object-storage-uploads.md).

### P1: test and quality gates

- [x] Verify private-library editing in Chromium over HTTPS. See Task 32
  for remaining evidence.
- [x] Match the [role and library checks](TESTING.md#role-and-isolation-coverage)
  to the alpha criteria. The API tests exchange two users' credentials
  for files with the same key. They keep the same API key as a member gains
  admin rights, loses them and is removed from the group.
- [ ] Run dependency advisory/license checks in CI. Clippy, formatting, unit
  tests, and individual NixOS checks already run.
- [x] Reproduce the [missing selected row](UPSTREAM.md#upstream-bugs)
  on reload. Before the patch one of seven journeys failed in one of the
  two layouts of that time, and repeated reloads alone reproduced the
  failure in both. With the patch seven journeys passed in each with
  normal and delayed timers.
- [ ] Give each journey request class its own slack. The shared bound of the
  larger of 50% and 3 requests suits classes that alternate between two
  counts, but lets a large class such as `static` grow by hundreds unnoticed.
- [x] The [deadlock test](../integration/tests/harness.rs) sets its own
  detection timeouts and checks the lock order before it closes the cycle.
  It verifies that the API write rolls back, the other transaction acquires
  the row and a retry saves the new value exactly once.
- [x] Stabilize the [listing statement counts](../integration/tests/sql_counts.rs).
  A new pool connection used to add its timeout settings to the count.
  Both page sizes still require eight statements for a personal library
  and nine for a private group.

### Follow-up after alpha entry

- [ ] Before beta, run multi-user bursts, interrupted uploads and extended
  idle periods. Check recovery after restarts and track memory, connections
  and pending uploads over time. Schedule large library runs, longer fuzz
  runs and repeated performance samples separately from the PR suite.
- [ ] Consider Quint Connect once the modeled states map reliably to Rust
  operations. Evaluate library versions and stream recovery next.

- [x] Measure database pool use with several active users. One account's
  writes starved every other account, so writes now wait before they hold
  a body or a connection. See
  [ADR 0009](adr/0009-writes-wait-before-they-hold.md).
- [x] Hand out pool connections by account. Under a read flood another
  account's read waited about 190 ms for a connection and now waits about
  5 ms. See [ADR 0010](adr/0010-pool-connections-by-account.md).
- [x] Find where the memory of a write flood goes. Over half of the 3.9 GiB
  was freed memory that glibc kept. The server now fixes the mmap threshold
  and resident memory after the flood fell from about 1.5 GiB to 60 MiB.
- [ ] Decide how to bound what a write holds. A write uses up to 3.4 times
  its body while it runs, and its response stays in memory until a slow
  client has read it, about 1.3 GiB in the measured flood. The body budget
  counts only the body. A prototype reserved four times the body length
  until the response was sent and took the budget in turns by account. It
  bounded memory, but it refuses requests that pass today and lets a client
  that never reads hold the budget. The deadline on a stalled response now
  exists, 300 seconds by default. The reservation is the next unit and has
  to show what a client that never reads costs other accounts during that
  time.
- [x] Cap the objects in one write at the dataserver's values and stop
  parsing at the cap. A body of 200000 tiny objects grew the server by
  about 95 MiB and now by under 3 MiB.
- [x] Take upload slots in turns by account.
- [ ] Decide whether translation exports should wait for a slot. They answer
  `503` at once when both slots are taken, so one account that holds both
  refuses every other account. Taking turns needs a wait, which changes the
  documented response.
- [ ] When a supported predecessor exists, verify Task 37 recovery across
  schema versions. Keep the current-format recovery check on every candidate.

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
| Authenticate OIDC at a trusted reverse proxy                        | Superseded | See ADR 0008. xotero owns accounts and login                           |
| Map `(issuer, subject)` to local users                              | Accepted   | Email is not a stable identity key                                     |
| Use pinned upstream Web Library as the only human-facing client      | Accepted   | See ADR 0002                                                           |
| Keep `/keys/sessions` and `/login` login sessions                   | Superseded | See ADR 0008. The flow is removed and the account page issues keys     |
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
| Upload every attachment directly to object storage                  | Accepted   | See ADR 0003 and ADR 0007                                               |
| Verify uploads in the bucket and share objects by MD5               | Accepted   | See ADR 0007. The code still follows ADR 0003                           |
| Own accounts and login, with a header credential on every request   | Accepted   | See ADR 0008. Decouples the UI from the API site                        |
| Add no limit on requests in flight for alpha                        | Superseded | See ADR 0009. One account's writes starved every other account          |
| Make writes wait before they hold a body or a connection            | Accepted   | See ADR 0009. Per-library turns by account, and no per-account cap      |
| Hand out pool connections by account                                | Accepted   | See ADR 0010. One store handle owns the pool, stock sqlx                |
| Reject item fields that the bundled schema lacks                    | Accepted   | Follows the dataserver and lets the API and schema be frozen later      |
| Reproduce Zotero.org internal infrastructure                        | Rejected   | Not required for public API compatibility                              |
