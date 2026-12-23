# xotero testing

## Purpose

Test the server against its production-shaped Linux environment. Sandbox
integration tests and NixOS checks verify the backend over HTTP.

## Verification tiers

### Tier 0. Source and documentation checks

Run before every code commit:

- `cargo test`
- `cargo clippy --all-targets --all-features -- -D warnings`, also run by
  `checks.x86_64-linux.clippy`
- `cargo fmt --check`
- treefmt/flake formatting check
- shellcheck for changed scripts

`checks.x86_64-linux.rust-dependencies` runs `cargo deny check advisories
licenses` on the crates that the workspace builds, with [deny.toml](../deny.toml).
It fails on a crate with an advisory in the pinned RustSec database, and on a
license that `deny.toml` does not accept. The same check runs both parts on
`nix/checks/rust-dependencies/refused`, which locks `smallvec` 1.6.0 and is
under the GPL, and fails unless each part reports it.

The build has no network, so the database is the flake input `advisory-db`.
The check knows no advisory that is newer than this pin, and it cannot see a
yanked version. `nix flake update advisory-db` moves the pin, and nothing in
the repository runs it on a schedule. A license that only one crate needs is
an exception for that crate in `deny.toml`.

The client has no lock file yet. Task 1201 adds the check for it.

For a documentation change, check changed paths, links and flake output names
against source. Cite the check results for the revision
that supports each runtime claim.

### Tier 1. x86_64-linux sandbox and NixOS integration

Both kinds of check use real PostgreSQL and RustFS. Put a test in the sandbox
when it needs only the `xotero` binary, PostgreSQL, and RustFS. Put it in a
NixOS VM only when it needs something that a deployment provides.

#### Sandbox integration tests

`checks.x86_64-linux.integration` builds the `integration/` crate and runs its
tests in the Nix build sandbox. The tests start PostgreSQL and RustFS on
loopback ports and run the packaged `xotero` binary that the check passes in
`XOTERO_BIN`. Each server gets its own database, database owner, and bucket.
Most tests share one PostgreSQL and one RustFS process. The check installs the
sorted names of passing tests in `passed.txt`. Use `-L` or `nix log` to see the
order of completion and elapsed time. Neither affects the installed result.

The crate is a workspace member outside `default-members`, so `cargo test` in
Tier 0 does not run it. Run it from the repository root:

```sh
nix build --no-link -L .#checks.x86_64-linux.integration
```

The test files under `integration/tests/` cover these API areas:

- `keys.rs`, `key_expiry.rs`, `login.rs` and `passwords.rs`: the first
  administrator from `xotero init`, password files, key expiry and
  revocation, a key that revokes itself, and that the key header, the route
  and the variables of the first generation are gone
- `libraries.rs`: `GET /v1/libraries` under a session and under a key, the
  lower of a key's flags and of what its owner may do, and a key whose owner
  left a group and came back
- `commands.rs`: the route for commands with a creation and an edit and their
  numbers in the feed, a repeated command, a stale base and an equal value, an
  ID that was used before, a request of another epoch, a library out of reach,
  a request that cannot be read, a command that breaks a rule before one that
  does not, a credential that may not write, a purge with its digest and its
  tombstone, a purge and a child that refuse each other, a move with a cycle
  and with a parent in another library, the trash, memberships, links and the
  colour of a tag, two requests on one library that take their numbers in
  turn, a database connection that is cut under the check of a credential, the
  lookup of a library or the request itself, which gets `503`, a login session
  that sends commands, a preflight and a refusal from another origin with their
  CORS headers, and `epoch` and `head` in `GET /v1/libraries`
- `changes.rs`: a full page that ends at a whole number, a creation with many
  cells at the limit of a page, a page that stops at its bytes, a cell that
  changed twice, a page that is read from one snapshot, and the text of a
  large note, which the page leaves out and its own route returns
- `tickets.rs`: the time of a command to the millisecond, with a command just
  under 90 days old and one of 90 days, a command a day ahead and one further
  ahead with the commands that build on it, an outcome that is kept for 91
  days and looked up before the expiry, and the time of a library that does
  not go back across a restart of the server
- `traces.rs` and `rules.rs`: the traces and the rules of the
  [sync model](#the-sync-model-against-the-server)
- `translation.rs`: lookup, conversion and export against a
  [fake translation server](#the-fake-translation-server)
- `sessions.rs`, `session_credential.rs`, `session_keys.rs`,
  `session_management.rs`, and `account.rs`: login, refresh, token reuse,
  logout and the login lock, every way a session ends, and the key, group,
  administration and account routes under a session
- `delete_copy.rs`: the order to delete the copy on a device, the `401`
  that differs from the `401` of an ended session, the pending and the
  delivered order in the session list, and the withdrawal of a pending order
- `generation.rs`: the refusal of a database of the first generation
- `devices.rs`: the device cookie that exempts a browser from the login
  lock, its failure count, and its removal on a password change
- `verifiers.rs`: the bound on the wait for a password verifier on every
  route that checks or stores a password
- `invitations.rs`, `authorize.rs`, and `account_page.rs`: invitations, the
  login page with the authorization code and PKCE, the UI origin list, and
  the account page
- `lock_order.rs`: the order of the locks that a key revocation takes
- `storage.rs`: the constraints of the retirement queue and the storage
  policy in the schema
- `bucket_contract.rs`: what the pinned RustFS does with a signed form that
  names a SHA-256, and the code and text of its answer to a refused form
- `harness.rs`: the health probes, a database owner without superuser, and
  a saturated pool

A change to a file in `integration/tests/` rebuilds this check. So does a
change of `spec/sync.qnt` or `spec/sync_test.qnt`, which `rules.rs` reads when
it is compiled. The server package and the VM checks keep their derivations.

##### The sync model against the server

`commands.rs`, `changes.rs` and `tickets.rs` test the routes for the
[records of a library](API.md#records-of-a-library). They share
`support/sync.rs`. Its `Desk` is one credential in one library. It sends
commands, reads pages and rebuilds the cells of the library from the feed.
The decision, the parser and the builder of a page also have unit tests in
`xotero/src/sync/`, which `cargo test` runs without a database.

[`spec/sync.qnt`](../spec/sync.qnt) models the server and the client
together. Its type `Rules` has one field for each rule, so that a variant of
the model can switch one rule off. `rules.rs` holds a table with every field.
A rule of the server names the integration tests that are there to fail when
the server drops the rule. A rule of the client is marked as such and waits
for task 1202. The table has 21 rules of the server and 28 of the client.

A test in `rules.rs` reads the type `Rules` from the spec. It fails when the
spec has a rule that the table lacks, when the table has a rule that the spec
lacks, and when a rule of the server names no test. The table names each test
as a function, so the crate does not compile when a named test is gone.
Nothing in the repository removes a rule from the server to prove that the
named tests fail.

`traces.rs` replays the traces of
[`spec/sync_test.qnt`](../spec/sync_test.qnt) against the server. Each test
is one trace, translated by hand, with a call for each step of the model.
`purgeThenChildTest` and `childThenPurgeTest` have two tests each, one where
the child is created and one where it is moved. A small scripted client in
`support/play.rs` plays the steps. Its `Play` holds two clients with an
outbox, a cursor and a copy each, and the requests, the answers and the
texts of notes that are on their way. So a test can deliver a request twice,
lose an answer, deliver answers out of order and put a command aside, as a
trace does.

A second table in `rules.rs` lists every `run` of `spec/sync_test.qnt` with
the tests that replay it. `secondTabTest` is left to the client, because
it has no step of the server. A test fails when the spec gains a trace that
the table lacks.

The traces are translated by hand and are not ITF traces that a tool
replays, for three reasons.

- The model counts 90 days as three units of time and a day as one. No scale
  maps these stamps onto real time so that `early`, `expired` and a forgotten
  outcome all agree. A trace with time could run only against a server whose
  limits a test can set.
- The model forgets an outcome at any time after 91 days, and the server
  forgets it at 91 days. A sampled trace that forgets later differs from the
  server although both are right.
- The replayer would need `quint` in the integration check.

The cost is that a translation can drift from the model. The table catches a
trace that has no test. It does not catch a test that no longer follows its
trace.

A restore in a trace is done by the test in SQL. `Play::save` copies `cells`,
`outcomes` and `head` and `time_ms` of the library rows aside.
`Play::restore` puts them back and writes a new epoch to `instance`. That is
what a restore of the database does to these tables. `xotero restored` is
task 1119.

A test moves the time by writing `library.time_ms` ahead of the clock, with
`pin` in `support/sync.rs`. The time of that library is then the written
value to the millisecond, until the clock passes it. The tests write times
from the year 2100 on and make the IDs of their commands for those times with
`id_at`. `pin` only moves the time forward. A test cannot move the time
back, because the server does not let the time go back. A stored time ahead
of the clock is also what the server sees after its clock went back, which
`the_time_of_the_server_never_goes_back_across_a_restart` and the trace
`clockBackTest` use.

##### The fake translation server

The sandbox has no network, and no test may ask a real lookup service. So
`translation.rs` runs xotero against a fake translation server that the
test controls. `Fake` in `support/translator.rs` listens on a Unix socket,
records each request and writes the bytes that the test chose: a whole
answer, an answer after a delay, an answer that waits until the test
releases it, or a head followed by pieces without end. The test passes the
path of the socket to xotero in `XOTERO_TRANSLATION_LOOKUP_SOCKET` or
`XOTERO_TRANSLATION_FILES_SOCKET`.

The tests cover these cases.

- What leaves xotero. A lookup sends the identifier, a conversion the file
  and an export the fields of the items, each with `Content-Type` and no
  other header of its own. A lookup never reaches the process for files,
  and a conversion or an export never reaches the process for lookups. The
  values of a lookup are sent back as an `item.create`, which is `applied`.
- Identifiers that are addresses: a URL, an IP address, a host, a host with
  a port and a DOI that hides a URL. Each gets `400`, and the fake got no
  request.
- Hostile answers: too large by its declared length, too large as it is
  read, without end, too slow, no JSON, another shape, an unknown field, an
  unknown item type or creator type, a value over a limit, a redirect,
  another status, an answer that breaks off and one that is not HTTP. The
  test of the redirect checks that the fake got no second request.
- Slots. Two lookups that the fake holds take both slots. A third lookup
  does not reach the fake until one of them ends. With an acquire timeout
  of one second it gets `503` with `Retry-After`. A conversion is served
  while both slots for lookups are taken.
- An export: a record of another library, a note, a purged item and an
  unknown ID are left out, a library out of reach is `404`, more than 500
  records and more than 4 MiB of values are `413`, and two exports in
  flight do not hold up a command of the same account.
- A route without its translation process, with no socket set and with a
  socket that nothing listens on.

`xotero/src/translation/` has unit tests for the forms of an identifier
and for the mapping from Zotero's names, which `cargo test` runs. One of
them checks that every name of xotero in the mapping is a name of
`sync/schema.rs`. Nothing in the repository compares the mapping with
Zotero's schema. When the pin of the translation server moves, a person
compares the mapping in `xotero/src/translation/zotero.rs` with the schema
that the new pin brings. Until the mapping follows, xotero refuses an answer
with a new name. Nothing removes a rule of the boundary to prove that its
test fails.

#### NixOS VM checks

A VM check covers behavior that only a deployment shows:

- the NixOS module and the configuration it writes
- systemd units, credentials, drop-ins, journals, and stop behavior

The server VMs check:

- `checks.x86_64-linux.nixos-admin`
  - instance authority, one-time administrator registration and audit
  - login sessions on the key, group and administration routes
  - user, identity, key, group, membership, and ownership administration
  - the administrator's group list is checked for the array, the group
    fields and the count. A group update rejects an unquoted version and
    verifies the saved changes after an update with the group's quoted ETag.
- `checks.x86_64-linux.nixos-backend-boot`
  - after administrator fixture setup, systemd starts xotero on normal boot
    without a manual service start
  - readiness returns `204` with local PostgreSQL and a provisioned RustFS
    bucket; this check does not cover TLS or login
- `checks.x86_64-linux.nixos-translation`
  - xotero converts a RIS file and exports the item as RIS and as BibTeX
    through the real translation processes, which the module starts from
    their sockets
  - the sockets belong to the user of xotero with mode 0600, and another
    user cannot connect
  - a probe that runs with the service settings of the process for files
    opens no connection to a second machine, to PostgreSQL by socket or by
    TCP, or to the bucket, and resolves no name, with either resolver
  - a probe with the settings of the process for lookups connects to no
    address of the second machine in `10.0.0.0/8`, `172.16.0.0/12`,
    `192.168.0.0/16`, `100.64.0.0/10` or `fc00::/7`, and to neither
    PostgreSQL nor the bucket. It connects to the second machine at
    `203.0.113.1` and at an address in `2001:db8::/32`. The network of
    the test is private, so these two addresses of the documentation ranges
    stand for public ones
  - the same probe resolves a name with Node's `dns.lookup`, which only
    dnsmasq on the second machine knows. It does so on a machine whose
    `/etc/resolv.conf` names the private address of the second machine,
    and on a third machine that runs systemd-resolved with its stub on
    `127.0.0.53`
  - with `/run/nscd` hidden the probe resolves no name on either machine,
    so the name comes through the socket of nscd
  - the same probe without the settings reaches every address and resolves
    the name, so a closed result comes from the settings
  - the check sends no lookup. A lookup of the real translation server
    asks services on the internet
- `checks.x86_64-linux.nixos-operations`
  - `xotero migrate` installs the current schema without opening a listener
    or creating identity rows. It supports reruns and exits 2 for unknown arguments.
  - an uninitialized database keeps the listener closed; database-only
    `xotero init` registers one administrator and supports retry after rollback
  - earlier migration history and unversioned application tables are rejected
    before database or bucket changes
  - a failed baseline application rolls back schema changes and allows retry
  - a database of the first generation is refused and stays unchanged
  - invalid migration history keeps the listener closed and observes the
    configured service start limit
  - `xotero-gc.timer` is active, and `xotero-gc.service` deletes a due
    retired blob from the database and bucket while the server keeps serving

### Upload and write checks

Typecheck each Quint model. Sample traces with `quint run` and explore
small finite instances with `quint verify --backend tlc`. Check that each
upload registers at most once, cleanup preserves referenced files and a
failed replacement leaves the old file readable. For eventual cleanup,
state how late an upload may still land and how often cleanup gets to
run.
Require a counterexample to the intended property in a faulty model.
A tool error does not count, so match the reported violation and not
only a failing exit status. The [upload model](../spec/uploads.qnt) keeps
ten such faulty variants, one for each rule of the design, and the check
requires the named violation from each.

### Release verification

Use the Tier 1 sandbox tests for backend and wire behavior and the Tier 1 VMs
for deployment behavior.

The operations VM covers fresh installation, rejection of earlier database
histories, retry after failed baseline application, single-server startup,
SIGTERM and its drain deadline, and health
checks during dependency outages. With RustFS stopped, liveness stays at `204`
and readiness returns HTTP `503` within the probe's four-second limit. After
the restart, readiness returns `204` again. The same holds while PostgreSQL
is frozen. A client-side timeout does not satisfy the readiness check.

The [operations VM](../nix/checks/nixos-operations/test.py) checks a
fresh migration against the expected catalog digest and the SHA-384
checksum of the initial SQL file. Before `xotero init`, the VM verifies
that `storage_policy.max_issued_presign_ttl` is zero and that no libraries
or identities exist. Repeating the migration preserves all tables and
sequences.

The VM checks three migration failures separately. It tries an unknown
version with a valid checksum, a known version with a bad checksum and
an incomplete migration. It also checks that a fresh installation fails
if the search path selects a schema other than `public`.

On an incompatible database, the VM tries
`migrate`, `init`, `serve` and `maintenance gc --once`. Each command
fails before the API listener opens. The schema, tables, sequences
and bucket listing stay unchanged.

Production readiness needs more. See the [release plan](ROADMAP.md#releases).

## Current status

The flake registers these checks on x86_64-linux:

- `checks.x86_64-linux.backend-only-closure`
- `checks.x86_64-linux.clippy`
- `checks.x86_64-linux.formatting`
- `checks.x86_64-linux.integration`
- `checks.x86_64-linux.nixos-admin`
- `checks.x86_64-linux.nixos-backend-boot`
- `checks.x86_64-linux.nixos-install-config`
- `checks.x86_64-linux.nixos-operations`
- `checks.x86_64-linux.nixos-translation`
- `checks.x86_64-linux.quint`
- `checks.x86_64-linux.rust-dependencies`

Structure status:

- repository root has a Cargo workspace, so `cargo clippy` works from the
  repository root;
- Nix expressions live under `nix/`;
- `xotero/src/main.rs` is reduced to bootstrap logic;
- HTTP handlers live under `xotero/src/handlers/`;
- middleware, headers, and path checks live under `xotero/src/http/`;
- store facade remains in `xotero/src/store/mod.rs`, with each domain in its own
  module.

The standalone Linux release builds the backend and the translation engine
separately. The operations VM starts the backend and exercises its
authenticated HTTP service.

## Remaining release-gate work

The checks above cover what is left of the first generation. The
[roadmap](ROADMAP.md#alpha) holds the criteria for alpha, which the
second generation has to meet.
