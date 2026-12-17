# Task order

This file holds the order and dependencies of the open tasks. Task scope and
acceptance live in the [roadmap](ROADMAP.md).

## Next changes

The groups below share builders and review time. When they compete,
the work goes in this order.

1. The [rest of the login change](#account-login-and-header-credentials):
   the open items below. The upload change and item validation rewrite
   browser evidence and contract data too, so these go first.
2. The upload change, one step at a time, with item validation beside
   it. Only one of the two changes the contract data at a time.
3. The rest of the browser check cost work.
4. Done. The seeded concurrent writes against library versions run in
   the integration check.
5. The alpha review, on code that holds all three changes.

The [upload model](../spec/uploads.qnt) in Quint is written. Upload step
7 starts from [what it found](ROADMAP.md#what-the-upload-model-found).

Request logging, the synthetic library and the Reader reproduction share
no file with these steps and can run at any time. The Reader
reproduction is easier once the logging and the library exist.

### Account login and header credentials

The alpha scope of the
[login plan](ROADMAP.md#account-login-and-header-credentials) is in the
code: accounts, sessions, API keys with expiry, the login and account
pages, the boot page, and the removal of the cookie session, the gateway,
the trusted proxy path and the browser checks that existed for them.

The open items are independent of each other.

1. Show the time of the last password change and of a key's last use on
   the account page.
2. Check a connection limit for the stream at the proxy.

Federated login follows alpha as a beta entry condition. It lets an account
with an external identity and no password sign in.

### Upload and item validation changes

The upload change follows the
[upload plan](ROADMAP.md#upload-verification-in-the-bucket). Steps 1 to
4 are independent. Steps 5 to 10 follow in order.

1. Done. The [bucket tests](../integration/tests/bucket_contract.rs) hold
   the cases that the upload path relies on.
2. Done. File storage takes the authority locks through the one
   implementation.
3. Done. The registration time by file size and the time Web Library
   takes from the authorization to the start of its POST are measured.
4. Done. [ADR 0007](adr/0007-bucket-verified-uploads.md) replaces
   ADR 0003 with the decisions of the upload plan and the trust boundary
   of shared objects.
5. Done. The policy carries the `Content-MD5` condition.
6. Done. The policy names the final key and registration sends one
   `HEAD`. Registration takes about 5 ms whatever the file size. A
   retired object waits out the policy that could write its key.
7. Done. Objects are named by their MD5 and shared, and deleted by a
   mark and a token as
   [ADR 0007](adr/0007-bucket-verified-uploads.md) decides. A retired
   key waits about an hour, until step 9 sets the body time. Web Library
   retries a refused upload authorization for 63 seconds.
8. Done with step 7. An upload of bytes that the deployment holds is
   answered without a transfer.
9. Shorten the policy lifetime and set the cleanup margin from the
   measurements.
10. Rewrite the upload checks.

[Item write validation](ROADMAP.md#item-write-validation) proceeds
independently of the upload change.

1. Done. The [decisions](ROADMAP.md#item-write-validation) are recorded.
   Validation reads the submitted JSON, and each rejection has a class
   that the server maps to a status.
2. Done. The schema and the object checks that need no stored state are
   in the `xotero-model` crate. Objects cross the layers as JSON maps, so
   no wire type moved.
3. Done. The dataserver's tests assert the `409` and `413` answers, and
   the translation server's output holds no key outside the allowed
   properties. A change to or from a note or an attachment is rejected.
4. Done. The build generates the item types and their fields from the
   pinned schema, and a test holds the snapshot. The key type, the link
   modes, the structural properties, the rejection classes and the status
   mapping exist. The callers check a key and still pass a string on.
   Step 6 carries the typed values.
5. Done. The integration tests send only item writes that the dataserver
   accepts. Two tests change an item to or from an attachment, and step 6
   turns them into rejections. Step 6 also adds the test that an unknown
   field is rejected.
6. Done. Item writes are validated against the allowed properties and
   the fields of the item type, with the length limits and the change of
   item type. An accepted write stores what the dataserver stores. The
   browser check fails if the Web Library sends a rejected write.
7. Done. Collection and search writes are validated and stored as on the
   dataserver. A malformed parent collection key answers `400`.
8. Done. The [contract data](../contracts/data/write-validation.json)
   records the three departures with their reasons and examples, and a
   test and the contract check hold the record and the code equal.
9. Done. The browser check ran on each step and found no write from the
   Web Library that was rejected.

The item module in `xotero-model` is split by responsibility, with one
file for each property family.

Both changes land before the alpha review. Validation added later would
reject fields that the server had already stored, and the review would
have to collect its upload evidence again after the upload change.

### Browser check cost

1. Done. The [journey order](TESTING.md#browser-journey-order). The times
   and the profile of the two earlier layouts went with those checks.
2. Done. The journeys that read a response across a reload register the
   wait first.
3. Done. The browser check VM runs with 4 vCPUs on a new journey baseline.
4. Done. The proxy deadline test runs beside the journeys.
5. Done. One browser check remains. Measure it in its login layout.
6. Separate the repeated PDF timing run from the first open and cached
   reopen.
7. Decide whether to split the browser check and the operations check by
   fixture group. See the
   [browser check plan](ROADMAP.md#browser-check-cost).
8. Move the database rejection subtests of the operations check into the
   integration tests.

### Additional checks before alpha

1. The request log is done: each request logs its status, duration,
   response size and pool wait. The small
   [synthetic library](TESTING.md#synthetic-library-checks) is done: a
   generator builds it from a seed through the public API. Collect
   [demo diagnostics](TESTING.md#demo-diagnostics) with it and reuse it
   for the Reader investigation below.
2. Run the generator's larger shapes for the large library and PDF
   cases. The shapes are defined and none has run. Keep these runs
   outside routine PR checks.
3. Done. Upload registration and retirement over shared keys are
   modelled in Quint, and the
   [retirement tests](../integration/tests/retirement.rs) replay the
   counterexample of each faulty variant in the sandbox.
   The first model, of library versions, runs in
   `checks.x86_64-linux.quint`. Seeded concurrent writes against the
   same rows run in the integration check, and a failure prints the
   seed and a shrunk schedule.

These [proposed checks](ROADMAP.md#large-libraries-and-concurrent-writes)
do not change the alpha entry criteria.

### Reader and alpha review

1. Reproduce [repeated attachment URL requests](UPSTREAM.md#repeated-attachment-url-requests)
   in the Reader on the current pin. Decide whether a package patch
   limits the retries. The 1.8.4 update leaves the Reader code unchanged.
2. Test PDF downloads with annotations.
3. Match each browser workflow to its evidence.
4. Set request count limits by route class and check for missing timings.
5. Verify write batch limits in personal and group libraries.
6. Update Web Library to a release containing [the deletion fix](UPSTREAM.md#upstream-bugs).
   Rebase and review each package patch against that release. Update
   the client source entry in the contract data and the version in the
   README.
7. Verify deletion before autosave and rerun the browser check. Review
   changes to the workflow table and baselines.
8. Run Task 40 on the alpha candidate.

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

- 21 and 22 serve pinned metadata, templates, listing envelopes, group
  listings and full-text requests. The ordering tests follow page links
  in both directions in personal and group libraries.
- 23 proves every conditional single and bulk write case in both scopes.
- 24 covers children, nested and top-level collections, personal Publications
  listings and tags, group Publications rejections and
  [group item authors](API.md#group-item-authors).
- 25 serves settings in both scopes and proves every settings contract case.
  The [settings tests](../integration/tests/settings.rs) check the `since`
  filter separately from conditional reads.
- 26 signs attachment redirects for the requested method. The
  [storage tests](../integration/tests/files.rs) check HEAD, full GET,
  ranges and the XML range error. Chromium reads a byte range directly
  from the bucket and checks that the URL expires.
- 27 supplies the pinned translation engine.
- 29 checks the [packaged assets](TESTING.md#verified-web-library-workflows)
  over HTTPS and records the files each browser journey requests.
- 30 checks a [login session](API.md#login-sessions) as the credential on
  the data API and on the key, group and administration routes.
- 31 ships `nixosModules.web-library` with its boot page. The browser check
  serves the UI and xotero from separate HTTPS hosts and signs in through
  xotero's login page.
- 33, 34, and 36 are verified in `nixos-operations`. The VM covers the
  database-only migration command, systemd retry limits, single-server
  startup, and readiness during dependency outages.

Use the [contract evidence](#contract-evidence) to distinguish open cases
in merged tasks from the remaining numbered tasks below.

| Task | Available now | Next work |
| --- | --- | --- |
| 32 | The HTTPS browser check with the UI and the API on separate origins, and its session and account journeys | Match browser and session checks to the Task 39 workflow table. |
| 35 | SIGTERM drain, database pool saturation and recovery, readiness during a RustFS stall, statement and lock deadlines, and a request body byte budget | Writes wait before they hold a body or a connection, and there is no limit on requests per account. See [ADR 0009](adr/0009-writes-wait-before-they-hold.md). Pool connections are handed out by account. See [ADR 0010](adr/0010-pool-connections-by-account.md). Writes take turns for working memory. See [ADR 0011](adr/0011-write-work-in-turns.md). |
| 39 | [Verified workflows](TESTING.md#verified-web-library-workflows), including collection-scoped creator search, group file uploads and replacement, personal PDF annotations, configured-service recovery, and native personal streaming. [Request and timing baselines](TESTING.md#browser-journey-baselines) for each journey, and a [large PDF open](TESTING.md#large-pdf-open) measurement | Match the workflow table to the browser check and check each request class separately. |
| 40 | Published support criteria and individual test evidence | Match Profile A and required Web Library calls to checks on one alpha candidate. Keep the production audits F1 to F4 separate. |

The pre-alpha installation starts with an empty database and bucket. The
operations VM checks that earlier development databases are rejected before
changes and that current-format backups can be restored. The alpha gate still
requires a reproducible installation and recovery procedure.

## Contract evidence

The [inventory](../contracts/data/web-api.json) records proof per case.
Use the [support levels](API.md#support-levels) when reviewing each task.
Tasks 3, 14 to 19 and 21 still have partial proofs. The
[admin VM](TESTING.md#nixos-vm-checks) verifies the group list and a
conditional group update independently of the Task 39 browser checks.

For Task 30 the [key tests](../integration/tests/keys.rs) verify
`global.key.current`. The entries for the key, group and administration
routes still describe the cookie session and its CSRF header, and the login
and account routes have no entry. See the
[login plan](ROADMAP.md#account-login-and-header-credentials).

## Work that can proceed in parallel

- **Web Library.** Extend the
  [browser journeys](TESTING.md#remaining-browser-journeys) and add each
  new journey to the baseline.
- **Operations.** Verify [library isolation](TESTING.md#role-and-isolation-coverage)
  and [current-format recovery](TESTING.md#restore-timing) on each
  candidate. Test cross-version recovery once a supported predecessor
  exists. Measure pool use with several active users before beta.
- **Release.** Keep the support inventory and workflow table current. Run
  Task 40 once the [alpha criteria](ROADMAP.md#pre-alpha-server-compatibility-construction)
  have evidence on the candidate.

## Dependencies

- Task 32 already exercises version-checked editing and stale-edit recovery.
  The Task 23 contract proofs it waited on are complete.
- The browser portion of 37 signs in through xotero's login page, the
  flow verified in 32.
- Reader diagnosis can proceed alongside the VM split. Capture the retry
  sequence on the current pin if possible and replay it on the new pin.
  Include the deletion regression in the update review. The workflow
  inventory and batch checks can proceed during the investigation.
- 39 uses the deployment from 32. Each new journey needs the API calls
  it exercises. Group membership removal and file permission checks already
  run. Task 40 follows the full workflow inventory in 39. Run F1 to F4 for
  production readiness after the operations work.
- The MCP adapter evaluation needs public search, object detail, group access,
  and attachment full text. Product read tools follow that evaluation and
  the Web Library compatibility handoff in 40. Write tools also need the
  version-checked writes from 23.
