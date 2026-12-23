# xotero

A self-hosted, multi-user reference manager. One deployment holds many users
and their groups, with no third-party cloud. Metadata lives in PostgreSQL and
attachment bytes live in S3-compatible storage.

The first generation served the Zotero Web API and is deleted. Its last
revision has the tag `pre-0.0.1`. What is left is the part that the second
generation is built on: accounts, sessions, API keys, groups and the collector
of the bucket. No library content can be stored or read until the new API
exists, and the client in `client/` has no screens yet.

> **Status: in active development (pre-1.0).** Interfaces, the schema, and the
> deployment surface may still change without notice. This pre-alpha server has
> not received a security audit.
>
> See [`docs/ROADMAP.md`](docs/ROADMAP.md) for the release plan and debt list, and
> [`docs/DESIGN.md`](docs/DESIGN.md) for how the system works.

## How it works

- **Server.** A Rust/axum service backed by PostgreSQL.
- **Accounts.** xotero stores accounts with Argon2id password hashes and
  serves its own login page. A server command registers the first
  administrator, and further users join through invitations. Email is never
  an identity key.
- **Credentials.** Every request carries a credential in a header: the
  access token of a login session or an API key. No cookie is a credential,
  so a browser UI can run on any HTTPS origin that the deployer lists.
- **Groups.** Group roles are owner, admin, and member.
- **API keys.** Keys are stored as digests and owned by a user. A key names
  the libraries it reaches, and for each whether it may write and whether it
  may read files. A key expires
  after 7 days unless its user chooses another expiry. A revoked key stops
  working on the next request.

The [API contract](docs/API.md) describes current behavior.

## Flake outputs

| Output | Purpose |
| --- | --- |
| `packages.<system>.xotero` | Server binary |
| `packages.<system>.xotero-client` | Static files of the client |
| `nixosModules.xotero` | systemd service, local PostgreSQL, and credentials |
| `packages.<system>.translation-server` | Zotero's translation server at pinned revisions. The server reaches it through two processes, one for lookups and one for files |
| `overlays.default` | Adds `pkgs.xotero`, `pkgs.xotero-client` and `pkgs.translation-server` |

## Deployment

Bind the server to a
loopback address behind a reverse proxy that ends TLS, and expose it only
over HTTPS. The proxy forwards every path to xotero and adds no identity.
xotero authenticates each request itself, from the access token or API key
in its header. The login page hands a session only to an HTTPS origin, and
the account page at `/v1/account` needs an HTTPS `publicUrl`.

xotero's listener has no header read timeout or idle timeout, and it reads most
request bodies without a deadline, so the proxy must cut slow clients. xotero
itself closes a connection that accepts no response bytes for
`sendStallTimeoutSeconds`, 300 by default, which matters behind a proxy that
does not buffer responses. It must
close a connection whose request header does not finish, whose request body
stops arriving, or that sits idle between requests. It must also read the whole
request body before it sends the request to xotero. Nginx does this by
default. The NixOS nginx module keeps these defaults, except that
`recommendedOptimisation` sets `keepalive_timeout 65s`:

- `client_header_timeout 60s` bounds the whole request header.
- `client_body_timeout 60s` bounds each wait between two reads of the body. A
  client that sends a byte every few seconds holds the nginx connection, but
  xotero receives nothing until the body is complete.
- `keepalive_timeout 75s` closes an idle client connection.
- `proxy_request_buffering on` holds the request at nginx until its body is
  complete.

Keep `proxy_request_buffering` on for every location that forwards to xotero.
Nginx 1.30 keeps up to 32 idle connections per worker to each `upstream` block
by default and closes each after the block's `keepalive_timeout`, 60 s by
default. A `proxy_pass` to a literal address opens a new connection for each
request. The NixOS nginx module sets `client_max_body_size 10m`, and xotero
accepts request bodies up to 256 MiB. With another proxy, set its header, body, and idle
timeouts and make it buffer request bodies.

The service reads these secrets from files. Store them with sops-nix, clan
vars, or another secret manager.

- The S3 access key and secret key, in `services.xotero.s3.accessKeyFile`
  and `secretKeyFile`.
- The first administrator's password, 12 to 128 characters, in a file that
  `xotero init` reads once.

```nix
imports = [ inputs.xotero.nixosModules.xotero ];
nixpkgs.overlays = [ inputs.xotero.overlays.default ];

services.xotero = {
  enable = true;
  bind = "127.0.0.1:8189";
  publicUrl = "https://xotero.example.test";   # no trailing slash

  s3 = {
    endpoint = "https://<account>.r2.cloudflarestorage.com";
    bucket = "zotero";
    accessKeyFile = config.sops.secrets."xotero/s3-access".path;
    secretKeyFile = config.sops.secrets."xotero/s3-secret".path;
  };
};
```

### Register the first administrator

Prepare an empty database owned by the service user and an empty bucket
dedicated to xotero. Databases of the first generation and from earlier
development versions are unsupported. xotero rejects them before changing
the database or bucket.

The database needs the PostgreSQL extension `btree_gin`, which ships with
PostgreSQL. Some distributions put it in a separate contrib package. `init`
and `xotero migrate` create it, and the owner of the database may do that
without superuser on PostgreSQL 13 and later. The local database of the NixOS
module needs no step. For a role that does not own its database, run
`CREATE EXTENSION btree_gin` in the database as a superuser first. Otherwise
`init` exits with status 1 and a message that names the extension.

Run the following with the `xotero` binary from the configured package. Put
the administrator's password in a file that the service user can read.
`init` drops one trailing newline from the file.

```sh
sudo -u xotero env XOTERO_DATABASE_URL='postgres:///xotero?host=/run/postgresql' \
  xotero init --username alice --display-name Alice \
  --password-file /run/secrets/xotero/admin-password
sudo systemctl start xotero.service
```

The administrator then signs in at `/v1/account` on the public URL.

`init` applies the database baseline and then registers the first administrator
in an account transaction. It prints the allocated user ID. Run it once per
database. The service exits with status 78 if registration is incomplete.
Until `init` or `xotero migrate` applies the database baseline, each scheduled
`xotero-gc.service` run fails and logs that the database schema is not
installed. The collector does not wait for the first administrator.
With the service stopped, a repeat `init` exits with status 78 and leaves the
original account intact. A database restored from an initialized backup made
with the current baseline can start directly.

For an external PostgreSQL instance, use a PostgreSQL password file in a
one-shot unit. SQLx requires that the group and other users have no access
to the password file. The unit copies the systemd credential to a private
runtime directory, which systemd removes when the unit exits. Replace the
binary path with the configured package's binary. Connect directly or through
a session-mode pooler. The service sets the statement and lock timeouts with
`SET` on each new server pool connection, so they hold through a pooler that
drops the `options` startup parameter.

```sh
sudo systemd-run --wait --pipe --collect --uid=xotero --unit=xotero-init \
  --property=LoadCredential=pgpass:/run/secrets/xotero/postgres-pgpass \
  --property=LoadCredential=password:/run/secrets/xotero/admin-password \
  --property=RuntimeDirectory=xotero-init --property=RuntimeDirectoryMode=0700 \
  --expand-environment=no \
  --setenv='XOTERO_DATABASE_URL=postgres://xotero@db.example.test/xotero' \
  /bin/sh -ec 'umask 077; export PGPASSFILE="$RUNTIME_DIRECTORY/pgpass"
    /run/current-system/sw/bin/cat "$CREDENTIALS_DIRECTORY/pgpass" > "$PGPASSFILE"
    exec "$@" --password-file "$CREDENTIALS_DIRECTORY/password"' sh \
  /path/to/xotero/bin/xotero init --username alice --display-name Alice
```

### Invite a user

An account other than the first comes from an invitation. Create one with
the service user and the same database URL as `init`.

```console
$ sudo -u xotero env XOTERO_DATABASE_URL='postgres:///xotero?host=/run/postgresql' \
    xotero user invite --username bob --display-name Bob
link: /v1/auth/accept#xoi…
expires: 2027-01-07T09:30:00Z
```

Put the public URL in front of the link, as in
`https://xotero.example.test/v1/auth/accept#xoi…`, and hand it to the
user. The user opens it, sets a password of 12 to 128 characters, and then
signs in with the username. The link works once and for 7 days. While it is
open, no other account or invitation can take its username.

Five failed logins in a row lock an account for 15 minutes. A browser that
has signed in to the account keeps a device cookie and can still sign in
while the lock holds. To replace a forgotten password or lift the lock,
write a new password to a file and run
`xotero user set-password --username bob --password-file <path>`. The
command also ends the account's sessions and forgets its devices.

`requestBodyBudgetBytes` bounds the memory all buffered request bodies share,
1 GiB by default. A request that cannot get its bytes within two seconds gets
`503` with `Retry-After`. The budget does not count a response that is still
being sent. `uploadTimeout` bounds the collector's delete of one retired blob.

Use the backend listener for the health probes. `GET /health/live` returns
`204` while the HTTP listener responds. `GET /health/ready` also runs a
PostgreSQL query and lists at most one key from the configured S3 bucket using
the server's credentials. It returns `204` when both checks succeed within two
seconds, or `503` when either fails. Grant `s3:ListBucket` for that bucket to use
the readiness probe.

### Back up and restore

These instructions apply to installations initialized with
`1000_baseline.sql`.

Stop the serving process and pause scheduled blob collection before taking a
backup. Wait for any running collector to exit. The NixOS module runs the
collector from `xotero-gc.timer`, hourly by default.
`systemctl stop xotero-gc.timer xotero-gc.service` pauses the schedule and ends
a running collector. A blob that collector claimed is deleted by the next run.
Start the timer again after the backup. Set
`services.xotero.blobCollection.schedule` to change the schedule, or set
`services.xotero.blobCollection.enable` to false and run
`xotero maintenance gc --once` yourself. Keep the database dump and
bucket copy from the same maintenance window. The database dump holds the
accounts and their password hashes. Back up the deployment configuration
and its secrets separately in the secret manager.

To restore a database initialized with `1000_baseline.sql`, use a database
dump and object copy from the same maintenance window. Create a fresh database
owned by the server role and provision a bucket with its own storage credentials.
Use `pg_restore --exit-on-error` to restore a custom-format PostgreSQL dump and
copy the saved objects into the bucket under their original keys. The dump
creates the extension `btree_gin`, which the owner of the database may do.
Compare the restored tables and sequences with the backup records. Configure
the service to use the restored database and bucket. Start it directly with
`xotero serve` or the NixOS service. Sign in before switching traffic.

## Security

- **Authorize first.** The server authorizes a request before it reads the body.
  Lookup failures stop the request.
- **No ambient credentials.** No cookie is a credential. A browser sends a
  token only when a page puts it in a header, so a page on another site
  cannot borrow a user's session. The `xotero_device` cookie opens nothing:
  it only exempts a browser that has signed in from the login lock.
- **Stored secrets.** Passwords are stored as Argon2id hashes. Session
  tokens, authorization codes, invitation tokens, device tokens and API keys
  are stored as SHA-256 digests.
- **Short tokens.** An access token lasts 10 minutes. A refresh token works
  once, and a refresh token that is replayed later ends its session.
- **User-owned keys.** Each key belongs to one user and has explicit scopes
  and an expiry. A key cannot list, issue or revoke keys.
- **Secrets at rest.** S3 keys are provisioned out of band
  and loaded as systemd credentials. They never enter the Nix store or the
  unit's environment.
- **Encryption at rest** for attachment bytes is the object store's concern.

## Status

The sandbox integration tests and NixOS VM checks cover these features.

- accounts with passwords, invitations, login sessions, the login and
  account pages, and API keys with expiry
- private groups with roles

The operations VM checks database-only migration, single-server startup,
SIGTERM with requests in flight, and health probes.
No earlier schema version has a supported upgrade path.

The [roadmap](docs/ROADMAP.md) plans a second generation with an API and an
offline client of its own, which the owner accepted on conditions. Nothing of it is built
yet.
A future [MCP endpoint](docs/ROADMAP.md#mcp-integration) will accept the
same login sessions.

## Development

```sh
nix develop            # postgres + sqlx-cli + rust toolchain + clippy
cargo fmt
cargo clippy --all-targets --all-features
cargo test
nix build .#xotero
```

Register the first administrator with `result/bin/xotero init` as above. Then
run against that database and an S3-compatible store (for example, RustFS on
`:9000`):

```sh
XOTERO_DATABASE_URL='postgres:///xotero?host=/run/postgresql' \
XOTERO_S3_ENDPOINT='http://127.0.0.1:9000' XOTERO_S3_BUCKET='zotero' \
XOTERO_S3_ACCESS_KEY='...' XOTERO_S3_SECRET_KEY='...' \
  result/bin/xotero serve
```

The server listens on `127.0.0.1:8189` and takes that address as its public
URL. The login page and the account page need HTTPS, so over plain HTTP
sign in with the password route and use the access token it returns.

```sh
curl --fail-with-body -H 'Xotero-Client: 1' -H 'Content-Type: application/json' \
  -d '{"username":"alice","password":"<the password>"}' \
  http://127.0.0.1:8189/v1/auth/login
curl --fail-with-body -H 'Xotero-Client: 1' -H 'Authorization: Bearer xoa…' \
  http://127.0.0.1:8189/v1/libraries
```

Configuration uses environment variables. The main ones are `XOTERO_BIND`,
`XOTERO_PUBLIC_URL`, `XOTERO_DATABASE_URL`, `XOTERO_S3_*`,
`XOTERO_UPLOAD_TIMEOUT`, and `XOTERO_UI_ORIGINS`. `XOTERO_UI_ORIGINS` is a
comma-separated list of the HTTPS origins that may receive a session from
the login page.

See [`docs/TESTING.md`](docs/TESTING.md) for the verification tiers. For example,
`nix build .#checks.x86_64-linux.integration` runs the API tests against
PostgreSQL and RustFS in the build sandbox.

## License

[MIT](LICENSE).
