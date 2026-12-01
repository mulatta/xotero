# xotero testing

## Purpose

Test the server against its production-shaped Linux environment and upstream Web
Library. NixOS checks verify the backend over HTTP. Chromium runs the pinned Web Library against a separate static
host and the session API.

## Verification tiers

### Tier 0. Source and documentation checks

Run before every code commit:

- `cargo test`
- `cargo clippy --all-targets --all-features -- -D warnings`, also run by
  `checks.x86_64-linux.clippy`
- `cargo fmt --check`
- treefmt/flake formatting check
- shellcheck for changed scripts

For a documentation change, check changed paths, links, flake output names,
and contract IDs against source. Cite the check results for the revision
that supports each runtime claim.

### Tier 1. x86_64-linux NixOS integration

The four server VMs use real PostgreSQL and RustFS.

- `checks.x86_64-linux.api-contracts`
  - executable inventory of supported Web API contracts
  - fixture and wire-format validation
- `checks.x86_64-linux.nixos-sync`
  - metadata/settings/collections/searches/full-text sync
  - conditional writes, conflicts, deletions, pagination, and query formats
  - attachment authorization, upload, registration, download, and cleanup
  - compressed Zotero ZIP contract with separate original/blob hashes
  - wrong ZIP hash rejection
  - pending upload survival across authorization/upload restarts
  - S3 `application/zip` metadata and compressed response headers
  - public schema, mapping lists, and every item template against the pinned
    schema, including locale fallback and 400 errors
- `checks.x86_64-linux.nixos-key-auth`
  - populated-schema migration through latest version
  - OIDC identity mapping and ownership
  - DB-backed scoped keys and revocation
  - personal/group authorization and role boundaries
  - restart and startup-failure behavior
- `checks.x86_64-linux.nixos-admin`
  - instance authority, one-shot bootstrap, and audit
  - web sessions and CSRF
  - user, identity, key, group, membership, and ownership administration
- `checks.x86_64-linux.nixos-operations`
  - `xotero migrate` on a fresh database: current schema, no listener, no
    identity rows beyond the migrations' own, idempotent rerun, and usage exit 2 for unknown arguments
  - fresh database through the unit: `ExecStartPre` migrates, then an
    authenticated request succeeds
  - populated v13 database, from the fixture shared with `nixos-key-auth`:
    the unit upgrades to current and the old item, setting, and full text read
    back through the API
  - failed migration: the unit fails in `ExecStartPre` and nothing listens

### Tier 2. Real browser Web Library

The `nixos-web-library` check signs in, finds a private title, creates a book
and edits its title in the upstream UI under a shared HTTPS origin. It checks
the saved title after reload and the version in PostgreSQL, then checks that
logout and session revocation prevent further edits. The `nixos-web-library-cross-origin` check runs
the same flow on two HTTPS hosts under one registrable domain. The first
private listing makes four application requests. Creating a book and saving
its title makes three. A cold split session allows up to five browser
preflights for sign-in and listing, and two for creation and editing.
The API proxy records OPTIONS separately.
Check that xotero allows the exact UI origin, returns
`Access-Control-Allow-Credentials: true` and `Vary: Origin`, and issues a
`SameSite=None; Secure` cookie. Check `SameSite=Lax` for a shared origin.
Exercise an untrusted origin and verify that it cannot read data, change
state or receive a session cookie. From the UI origin, read signed storage
bytes without session credentials, then verify that the URL expires.
Task 39 covers each active feature in
personal and private group libraries. Record rendered results, HTTP requests
and p95 per journey.

Use Tier 1 results to describe backend behavior. Use Tier 2 results to declare
Web Library compatibility. Operations and release checks in Tasks 33 to 38
and audits F1 to F4 are required for the production readiness decision.

### Role and isolation coverage

Use real database and object-storage services. Cover:

```text
user A personal -> user B denied
user A group owner -> full group control
user B group admin -> upstream admin permissions
user C group member -> configured read/write/file permissions
owner removes member -> group, direct item and new file URL access denied
revoked key -> immediate access loss
same item key in two libraries -> isolated metadata and bytes
```

### API contract entries

The [contract inventory](../checks/contracts/data/web-api.json) records source
references and proof state for each case. See the
[API support levels](API.md#support-levels) for the meaning of each state.

## Historical desktop compatibility run

A historical run passed a two-user private-group sync
with a stock Zotero client, migrations 1 through 13, and a compressed attachment.
Desktop support has since been removed, so this run is history and not a gate.

## Current status

The flake registers these checks on x86_64-linux:

- `checks.x86_64-linux.api-contracts`
- `checks.x86_64-linux.clippy`
- `checks.x86_64-linux.formatting`
- `checks.x86_64-linux.nixos-admin`
- `checks.x86_64-linux.nixos-key-auth`
- `checks.x86_64-linux.nixos-operations`
- `checks.x86_64-linux.nixos-sync`
- `checks.x86_64-linux.nixos-web-library`

Structure status:

- repository root has a Cargo workspace, so `cargo clippy` works from the
  repository root;
- Nix expressions live under `nix/`;
- `xotero/src/main.rs` is reduced to bootstrap logic;
- HTTP handlers live under `xotero/src/handlers/`;
- request access, middleware, headers, and validation live under
  `xotero/src/http/`;
- store facade remains in `xotero/src/store/mod.rs`, with each domain in its own
  module.

## Remaining release-gate work

- Extend the browser check to session edits and split deployments in Task 32.
- Add a restore drill with a separate database, bucket, and credentials.
  Verify metadata, full text, original and compressed hashes, and attachment
  bytes through Web login and download. Plan Task 37.
- Verify the standalone backend release outputs. Plan Task 38.
- Resolve or expire three legacy pending rows from the failed pre-migration ZIP
  attempts; they cannot register because migration cannot reconstruct ZIP hash.
