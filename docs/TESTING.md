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

A change to a file in `integration/tests/` rebuilds this check. The server
package and the VM checks keep their derivations.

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
