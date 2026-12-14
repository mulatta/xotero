# Task order

This file holds the order and dependencies of the open tasks. Task scope and
acceptance live in the [roadmap](ROADMAP.md).

## Next changes

The five groups below share builders and review time. When they compete,
the work goes in this order.

1. Preparation, in parallel: steps 1 to 3 of the upload change and the model
   crate of item validation.
2. The [login change](#account-login-and-header-credentials). It moves every
   browser journey to a new sign-in and removes one browser check, so the
   changes after it rewrite their browser evidence once.
3. The upload change, one step at a time, with item validation beside
   it. Only one of the two changes the contract data at a time.
4. The rest of the browser check cost work.
5. The seeded concurrent writes and the model of library versions under
   them.
6. The alpha review, on code that holds all three changes.

Stages 1 and 2 of the login change touch no browser journey and can run
beside the upload change. Step 2 of the upload change merges the authority
locks, which read the web session. Land it before P13 of the login change removes that
session.

The Quint tooling shares no file with these steps and can start at any
time. The upload model is written while the login change is in its
browser stages, so that it exists before upload step 7 is designed.

Request logging, the synthetic library and the Reader reproduction share
no file with these steps and can run at any time. The Reader
reproduction is easier once the logging and the library exist.

### Account login and header credentials

The steps and their checks are in the
[login plan](ROADMAP.md#account-login-and-header-credentials).

The work lands as the pull requests below. Each one leaves the cookie
session working. Only the last one removes it.

| Stage | Change | Needs |
| --- | --- | --- |
| 1 | T0. Run the pinned Web Library with the standard header. Throwaway, no pull request | |
| 1 | P2. Passwords on accounts, the first administrator from `xotero init`, the reset command | |
| 1 | P3. API keys with expiry | P2, for the schema file |
| 1 | P4. CORS on the data API | |
| 1 | P5. The file patch route on the data API | P4, for the router file |
| 2 | P6. Sessions: login, refresh, revocation, the login lock, "who am I" | P2 |
| 2 | P7. Invitations | P6 |
| 2 | P8. The stream takes a token in its first message | P6 |
| 2 | P9. Keys issued, listed and revoked from a session | P3, P6 |
| 3 | P10. The login page with the authorization code and PKCE | P6 |
| 3 | P11. The account page | P9, P10 |
| 4 | P12. The boot page and the browser journeys, in one layout | T0, P4, P5, P8, P10 |
| 5 | P13. Removal of the cookie session, the gateway, the trusted proxy path and two browser checks | P12, upload step 2 |

The plan had a change P1 that gathered credential checks into one place.
It is dropped. The data API already resolves a credential in one function
and accepts `Authorization: Bearer`. P6 adds the session token there.

The schema lives in one file until alpha, so P2, P3 and P6 land one after
another. P4, P5 and P6 edit the router and merge in that order. Within
stage 1, P2 then P3 runs beside P4 then P5 and beside T0. After P6, the
changes P7 to P10 are independent of each other. Stages 3 to 5 follow in
order.

Federated login follows alpha as a beta entry condition.

### Upload and item validation changes

The upload change follows the
[upload plan](ROADMAP.md#upload-verification-in-the-bucket). Steps 1 to
4 are independent. Steps 5 to 10 follow in order.

1. Move the bucket probe into the integration tests. Keep the cases
   that the upload path relies on.
2. Merge the two implementations of the authority locks. Behavior does
   not change.
3. Measure registration time for a large file, and the time Web Library
   takes from the authorization to the start of its POST.
4. Done. [ADR 0007](adr/0007-bucket-verified-uploads.md) replaces
   ADR 0003 with the decisions of the upload plan and the trust boundary
   of shared objects.
5. Add the `Content-MD5` condition to the policy. The staging key and
   the copy stay.
6. Register with one `HEAD`. Remove the staging key, the copy, the
   verification read and the staging cleanup. Measure registration time
   again.
7. Name objects by their MD5 and share them. Count a pending upload as a
   reference.
8. Answer an upload of bytes that the deployment holds without a
   transfer.
9. Shorten the policy lifetime and set the cleanup margin from the
   measurements.
10. Rewrite the upload checks.

[Item write validation](ROADMAP.md#item-write-validation) proceeds
independently of the upload change.

1. Settle the open details.
2. Move the schema, the validation and the wire types into a crate of
   their own. Behavior does not change. This step does not wait for
   step 1.
3. Validate items, then collections and searches. The two land together.
4. Run both browser suites on the result.

Both changes land before the alpha review. Validation added later would
reject fields that the server had already stored, and the review would
have to collect its upload evidence again after the upload change.

### Browser check cost

1. Done. [Times before the split](TESTING.md#browser-check-times-before-the-split),
   [journey order](TESTING.md#browser-journey-order) and the
   [profile](TESTING.md#browser-check-profile).
2. Done. The journeys that read a response across a reload register the
   wait first.
3. Done. The browser check VMs run with 4 vCPUs on a new journey baseline.
4. Done. The proxy deadline test runs beside the journeys.
5. Remove the cross-origin check in step 7 of the login change.
6. Separate the repeated PDF timing run from the first open and cached
   reopen.
7. Decide whether to split the browser check and the operations check by
   fixture group. See the
   [browser check plan](ROADMAP.md#browser-check-cost).
8. Move the database rejection subtests of the operations check into the
   integration tests. This shares no file with the login change and can
   run beside it.

### Additional checks before alpha

1. Log the status, duration, response size and pool wait of each request.
   Then collect [demo diagnostics](TESTING.md#demo-diagnostics) and
   establish a small synthetic library. Reuse it for the Reader
   investigation below.
2. Scale the same generator to the large library and PDF cases after
   recording the small case. Keep these runs outside routine PR checks.
3. Add Quint with a first small model of library versions. Then model
   upload registration and retirement before step 7 of the upload change
   is designed, and replay counterexamples in the sandbox. Add seeded
   concurrent writes against the same rows and retain small
   reproductions for CI.

These [proposed checks](ROADMAP.md#large-libraries-and-concurrent-writes)
do not change the alpha entry criteria.

### Reader and alpha review

1. Reproduce [repeated attachment URL requests](UPSTREAM.md#repeated-attachment-url-requests)
   in the Reader on the current pin. Decide whether a package patch
   limits the retries. The 1.8.4 update leaves the Reader code unchanged.
2. Test PDF downloads with annotations.
3. Match each browser workflow to its evidence on both deployments.
4. Set request count limits by route class and check for missing timings.
5. Verify write batch limits in personal and group libraries.
6. Update Web Library to a release containing [the deletion fix](UPSTREAM.md#upstream-bugs).
   Rebase and review each package patch against that release. Update
   the client source entry in the contract data and the version in the
   README.
7. Verify deletion before autosave and rerun the browser suite on both
   deployments. Review changes to the workflow table and baselines.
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
- 30 checks the [session gateway](API.md#browser-sessions-and-administration)
  and requires an explicit proxy IP for login on the API host.
- 31 ships `nixosModules.web-library` with its boot page. The reference VM
  installs xotero and the UI on separate hosts behind oauth2-proxy and Dex.
  It follows a personal item link through sign-in and checks a tag filter.
- 33, 34, and 36 are verified in `nixos-operations`. The VM covers the
  database-only migration command, systemd retry limits, single-server
  startup, and readiness during dependency outages.

Use the [contract evidence](#contract-evidence) to distinguish open cases
in merged tasks from the remaining numbered tasks below.

| Task | Available now | Next work |
| --- | --- | --- |
| 32 | Same-origin and cross-origin HTTPS browser checks and the two-host identity proxy test | Match browser and session checks to the Task 39 workflow table. |
| 35 | SIGTERM drain, database pool saturation and recovery, readiness during a RustFS stall, statement and lock deadlines, and a request body byte budget | Alpha adds no limit on requests in flight. See [ADR 0006](adr/0006-no-request-in-flight-limit.md). Measure pool use with several users before beta. |
| 39 | [Verified workflows](TESTING.md#verified-web-library-workflows), including collection-scoped creator search, group file uploads and replacement, personal PDF annotations, configured-service recovery, and native personal streaming. [Request and timing baselines](TESTING.md#browser-journey-baselines) for each journey on both deployments, and a [large PDF open](TESTING.md#large-pdf-open) measurement | Match the workflow table to both deployments and check each request class separately. |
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

For Task 30 the admin VM covers `global.web.config`. The
[key tests](../integration/tests/keys.rs) verify `global.key.current`,
the gateway's refusal to return the key and the unfiltered
`global.web.gateway` response.

## Work that can proceed in parallel

- **Web Library.** Extend the
  [browser journeys](TESTING.md#remaining-browser-journeys) in both
  deployment modes and add each new journey to its baseline.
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
- The browser portion of 37 uses the sign-in flow verified in 32, until
  the login change replaces that flow.
- Reader diagnosis can proceed alongside the VM split. Capture the retry
  sequence on the current pin if possible and replay it on the new pin.
  Include the deletion regression in the update review. The workflow
  inventory and batch checks can proceed during the investigation.
- 39 uses both deployments from 32. Each new journey needs the API calls
  it exercises. Group membership removal and file permission checks already
  run. Task 40 follows the full workflow inventory in 39. Run F1 to F4 for
  production readiness after the operations work.
- The MCP adapter evaluation needs public search, object detail, group access,
  and attachment full text. Product read tools follow that evaluation and
  the Web Library compatibility handoff in 40. Write tools also need the
  version-checked writes from 23.
