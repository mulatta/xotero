# xotero

A self-hosted, multi-user server for the [Zotero](https://www.zotero.org) Web API.
One deployment holds many users, private personal libraries, and shared group
libraries, with no zotero.org account or third-party cloud. Metadata lives in
PostgreSQL and attachment bytes live in S3-compatible storage.

> **Status: in active development (pre-1.0).** Interfaces, the schema, and the
> deployment surface may still change without notice. This pre-alpha server has
> not received a security audit.
>
> See [`docs/ROADMAP.md`](docs/ROADMAP.md) for the release plan and debt list, and
> [`docs/DESIGN.md`](docs/DESIGN.md) for how the system works.

## How it works

- **Server.** A Rust/axum service backed by PostgreSQL. Library objects stay
  canonical `jsonb` documents, and each library has its own version counter so
  `since` reads and `If-Unmodified-Since-Version` writes stay coherent.
- **Accounts.** xotero stores accounts with Argon2id password hashes and
  serves its own login page. A server command registers the first
  administrator, and further users join through invitations. Email is never
  an identity key.
- **Credentials.** Every request carries a credential in a header: the
  access token of a login session or an API key. No cookie is a credential,
  so a browser UI can run on any HTTPS origin that the deployer lists.
- **Authorization.** Every request resolves to one user or group library and its
  permissions before a handler reads data. Group roles are owner, admin, and
  member.
- **API keys.** Keys are stored as digests, owned by a user, and scoped to
  libraries and to read, write, notes, and files permissions. A key expires
  after 7 days unless its user chooses another expiry. A revoked key stops
  working on the next request.
- **Attachments.** Clients upload attachments directly to object storage with a
  signed POST form, so API-key clients must reach the object-storage endpoint
  as browsers do. The server verifies the stored bytes before registration.
  Downloads redirect to a short-lived pre-signed URL.

The [API contract](docs/API.md) describes current behavior. The
[contract inventory](contracts/data/web-api.json) records the expected
response and verification status for each case, including unsupported cases.

## Clients

xotero releases the backend. Pinned upstream
[Web Library 1.8.3](https://github.com/zotero/web-library) is the only human-facing
client target. The deployer hosts the UI separately, and on NixOS
`nixosModules.web-library` does that. The
[Web Library support table](docs/TESTING.md#verified-web-library-workflows)
records the workflows that the browser check verifies. For direct HTTP
access, sign in at `/xotero/account` on your deployment, create an API key
there, and send it as `Authorization: Bearer`. See the
[authenticated read example](docs/API.md#read-your-personal-library).

## Flake outputs

| Output | Purpose |
| --- | --- |
| `packages.<system>.xotero` | Server binary |
| `nixosModules.xotero` | systemd service, local PostgreSQL, and credentials |
| `nixosModules.web-library` | Nginx host for the pinned Web Library and its boot page |
| `packages.<system>.zotero-schema` | Schema served by `/schema`, pinned via Web Library |
| `packages.<system>.translation-server` | Optional local translation engine for item exports |
| `overlays.default` | Adds `pkgs.xotero`, `pkgs.zotero-schema`, and `pkgs.translation-server` |

## Deployment

The backend installs independently of Web Library. Bind the server to a
loopback address behind a reverse proxy that ends TLS, and expose it only
over HTTPS. The proxy forwards every path to xotero and adds no identity.
xotero authenticates each request itself, from the access token or API key
in its header. The login page hands a session only to an HTTPS origin, and
the account page at `/xotero/account` needs an HTTPS `publicUrl`.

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
accepts request bodies up to 256 MiB. Raise the limit on the locations that
forward to xotero if clients send larger full-text or PDF delta bodies. The
[HTTPS VM](nix/checks/nixos-web-library/proxy_deadlines.py) checks these bounds
against the deployed nginx. With another proxy, set its header, body, and idle
timeouts and make it buffer request bodies.

The service reads these secrets from files. Store them with sops-nix, clan
vars, or another secret manager.

- The S3 access key and secret key, in `services.xotero.s3.accessKeyFile`
  and `secretKeyFile`.
- The first administrator's password, 12 to 128 characters, in a file that
  `xotero init` reads once.
- Optional recovery keys, one line each, under `services.xotero.keys`.
  Generate one with `openssl rand -hex 32`.

```nix
imports = [ inputs.xotero.nixosModules.xotero ];
nixpkgs.overlays = [ inputs.xotero.overlays.default ];

services.xotero = {
  enable = true;
  bind = "127.0.0.1:8189";
  publicUrl = "https://zotero.example.test";   # no trailing slash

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
dedicated to xotero. Databases from earlier development versions are
unsupported. xotero rejects them before changing the database or bucket.

Run the following with the `xotero` binary from the configured package. Put
the administrator's password in a file that the service user can read.
`init` drops one trailing newline from the file.

```sh
sudo -u xotero env XOTERO_DATABASE_URL='postgres:///xotero?host=/run/postgresql' \
  xotero init --username alice --display-name Alice \
  --password-file /run/secrets/xotero/admin-password
sudo systemctl start xotero.service
```

The administrator then signs in at `/xotero/account` on the public URL, or
through a Web Library that the deployment lists.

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
link: /xotero/auth/accept#xoi…
expires: 2027-01-07T09:30:00Z
```

Put the public URL in front of the link, as in
`https://zotero.example.test/xotero/auth/accept#xoi…`, and hand it to the
user. The user opens it, sets a password of 12 to 128 characters, and then
signs in with the username. The link works once and for 7 days. While it is
open, no other account or invitation can take its username.

Five failed logins in a row lock an account for 15 minutes. A browser that
has signed in to the account keeps a device cookie and can still sign in
while the lock holds. To replace a forgotten password or lift the lock,
write a new password to a file and run
`xotero user set-password --username bob --password-file <path>`. The
command also ends the account's sessions and forgets its devices.

If you use recovery keys, set `services.xotero.recoveryUserId` to the existing
database user the keys should authorize. Set each key's secret file under
`services.xotero.keys`.

`uploadMaxBytes` caps the authorized attachment size. `uploadConcurrency`
bounds concurrent registrations and PDF delta writes, and `uploadTimeout` is
their deadline. `uploadParts` sets the multipart parts in flight for a PDF
delta write, the only upload xotero writes to the bucket itself.
`requestBodyBudgetBytes` bounds the memory all buffered request bodies share,
1 GiB by default. A request that cannot get its bytes within two seconds gets
`503` with `Retry-After`. The working memory of writes has a budget of its own,
fixed at 1 GiB, and a write waits up to `databasePoolAcquireTimeoutSeconds` for
its share. Neither budget counts a response that is still being sent.

Use the backend listener for the health probes. `GET /health/live` returns
`204` while the HTTP listener responds. `GET /health/ready` also runs a
PostgreSQL query and lists at most one key from the configured S3 bucket using
the server's credentials. It returns `204` when both checks succeed within two
seconds, or `503` when either fails. Grant `s3:ListBucket` for that bucket to use
the readiness probe.

### Back up and restore

These instructions apply to installations initialized with
`0001_baseline.sql`.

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

To restore a database initialized with `0001_baseline.sql`, use a database
dump and object copy from the same maintenance window. Create a fresh database
owned by the server role and provision a bucket with its own storage credentials.
Use `pg_restore --exit-on-error` to restore a custom-format PostgreSQL dump and
copy the saved objects into the bucket under their original keys.
Compare the restored tables and sequences with the backup records. Configure
the service to use the restored database and bucket. Start it directly with
`xotero serve` or the NixOS service. Sign in and open a known attachment before
switching traffic.

### Web Library deployment

A browser deployment has three origins: the UI host that serves the static
Web Library, the API host that runs xotero, and the object storage that the
browser uploads to and downloads from. The UI and the API use HTTPS. The
browser check and the demo run this layout, with their object storage on a
loopback HTTP address.

On the API host:

- Set `services.xotero.publicUrl` to the public API address.
- List the UI's origin in `services.xotero.uiOrigins`. xotero's login page
  hands a session only to a redirect URI on a listed origin, and the stream
  accepts sockets from those origins. The list is empty by default, so no
  UI can sign in until you list it.
- Set `services.xotero.webLibraryOrigin` to the same origin. xotero uses it
  for the [HTML links](docs/API.md#web-library-links) in API responses.
- Forward every path of the API origin to xotero. The data API answers CORS
  preflights for any origin itself, so the proxy adds no CORS headers.

On the UI host, `nixosModules.web-library` serves the pinned Web Library and
a boot page built from its options.

| Option | Meaning |
| --- | --- |
| `hostName` | Nginx virtual host that serves the UI. Required. |
| `apiOrigin` | HTTPS origin of xotero, the origin of `services.xotero.publicUrl`. Required. |
| `storageOrigin` | Origin of the object storage that xotero's pre-signed URLs point to. Required. |
| `streaming` | Subscribe to xotero's stream. Set it to the API host's `services.xotero.streaming.enable`. Default `false`. |
| `includeUserGroups` | List the user's groups beside My Library. Default `true`. |
| `settings` | Web Library settings such as `translateUrl`, `recognizerUrl`, `stylesSourceUrl`, `stylesBaseUrl`, `citeprocURL` and `localesURL`. `settings.userSlug` is the path segment of My Library and defaults to `library`. It cannot be `groups` or `static`. |
| `package` | The Web Library package. Defaults to `pkgs.web-library`. |

The boot page sends the browser to xotero's login page, keeps the session
in the page, renews the access token, and puts the token on each request to
the API. It keeps the refresh token in `sessionStorage`, or in
`localStorage` when the user ticks "Remember this device". The page is
public, so keep credentials out of `settings`. Its Content-Security-Policy
loads scripts from the UI host only, so `settings.citeprocURL` must stay on
that host, and it lets the page connect only to the API origin, the storage
origin and the origins named in `settings`.

The module serves the page at `/` and at every other path, so that
[library links](docs/API.md#web-library-links) under `/library/` open it,
and the assets under `/static/`. It does not configure TLS. Set TLS on
`services.nginx.virtualHosts.<hostName>`.

Configure the bucket's CORS rule for the UI origin. The PDF reader fetches
signed objects directly, and uploads post to the bucket. Allow `GET` and
`POST`, allow the `Range` and `Content-Type` request headers, and expose
`Content-Range`. Requests to the bucket carry no xotero credential.

The API and UI options fit together as shown below. Provide the credential
file paths and TLS for both hosts. This example uses the module's default
local PostgreSQL database and peer role. If you provision PostgreSQL
separately, set `createLocalDatabase = false` and supply
`services.xotero.database` for that database.

```nix
{ inputs, credentialFiles, ... }:
{
  imports = [ inputs.xotero.nixosModules.xotero inputs.xotero.nixosModules.web-library ];
  nixpkgs.overlays = [ inputs.xotero.overlays.default ];

  services.xotero = {
    enable = true;
    bind = "127.0.0.1:8189";
    publicUrl = "https://api.example.test";
    uiOrigins = [ "https://library.example.test" ];
    webLibraryOrigin = "https://library.example.test";
    streaming.enable = true;
    s3 = {
      endpoint = "https://storage.example.test";
      region = "us-east-1";
      bucket = "library-attachments";
      accessKeyFile = credentialFiles.s3Access;
      secretKeyFile = credentialFiles.s3Secret;
    };
  };

  services.web-library = {
    enable = true;
    hostName = "library.example.test";
    apiOrigin = "https://api.example.test";
    storageOrigin = "https://storage.example.test";
    streaming = true;
  };

  services.nginx.virtualHosts."api.example.test" = {
    extraConfig = "client_max_body_size 256m;";
    locations."/".proxyPass = "http://127.0.0.1:8189";
    locations."= /xotero/web/stream" = {
      proxyPass = "http://127.0.0.1:8189";
      proxyWebsockets = true;
    };
  };
}
```

The UI and API hosts can be separate machines. The
[browser check](nix/checks/nixos-web-library/default.nix) and the
[demo](nix/demo/default.nix) show complete configurations with TLS on one
machine.

### Personal item updates

Set `services.xotero.streaming.enable = true` on the API host and
`services.web-library.streaming = true` on the UI host to refresh open Web
Library tabs after personal item changes. Forward the WebSocket upgrade at
`/xotero/web/stream` to xotero with the browser's `Origin` header. xotero
accepts the socket from the Web Library origin and from the origins in
`uiOrigins`, and the page sends its access token in the first message.

The upgrade itself needs no credential. xotero holds at most 256 sockets that
have not sent a token yet and drops each after 5 seconds, so one client that
keeps more open can still keep new streams out. One account holds at most 16
subscribed sockets. Nginx's default of 512 worker connections carries about
256 proxied WebSockets, and past that it refuses other requests too. Limit
the connections that one client address can open to this path at the proxy,
for example with nginx `limit_conn`. The NixOS modules set no such limit.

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
- **Recovery credentials.** Configured keys are validated at startup and kept only
  as digests.
- **File access.** Registration rechecks the original upload authority. File
  downloads use expiring pre-signed URLs, so they need no API key.
- **Secrets at rest.** S3 keys and recovery keys are provisioned out of band
  and loaded as systemd credentials. They never enter the Nix store or the
  unit's environment.
- **Encryption at rest** for attachment bytes is the object store's concern.

## Status

The sandbox integration tests and NixOS VM checks cover these features.

- objects, settings, deletions, conditional writes, and full-text content
- the three-step attachment upload and S3-backed download
- accounts with passwords, invitations, login sessions, the login and
  account pages, and API keys with expiry
- personal and private group libraries with role-based access
- the read and query API, including search, filters, sorting, and pagination

The operations VM checks database-only migration, single-server startup,
SIGTERM with requests in flight, and health probes. It restores a
current-format backup into a separate database and bucket. Web Library
downloads the restored attachments and renders the first page of a PDF.
No earlier schema version has a supported upgrade path.

See the [browser workflows](docs/TESTING.md#verified-web-library-workflows)
and [restore checks](docs/TESTING.md#release-verification) for the evidence.
The [roadmap](docs/ROADMAP.md) plans a second generation with an API and an
offline client of its own, which the owner accepted on conditions. Nothing of it is built
yet, and the code described here is deleted when that work starts.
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
curl --fail-with-body -H 'Content-Type: application/json' \
  -d '{"username":"alice","password":"<the password>"}' \
  http://127.0.0.1:8189/xotero/auth/login
curl --fail-with-body -H 'Authorization: Bearer xoa…' \
  http://127.0.0.1:8189/keys/current
```

Configuration uses environment variables. The main ones are `XOTERO_BIND`,
`XOTERO_PUBLIC_URL`, `XOTERO_DATABASE_URL`, `XOTERO_S3_*`,
`XOTERO_UPLOAD_*`, `XOTERO_UI_ORIGINS`, `XOTERO_WEB_LIBRARY_ORIGIN`,
`XOTERO_STREAMING`, and `XOTERO_KEYS`. `XOTERO_UI_ORIGINS` is a
comma-separated list of the HTTPS origins that may receive a session from
the login page. If you configure recovery keys, set
`XOTERO_RECOVERY_USER_ID` to the existing database user they should
authorize. On NixOS, set `services.xotero.recoveryUserId`.

See [`docs/TESTING.md`](docs/TESTING.md) for the verification tiers. For example,
`nix build .#checks.x86_64-linux.integration` runs the API tests against
PostgreSQL and RustFS in the build sandbox.

### Demo VM

`nix run .#demo` boots an x86_64-linux QEMU VM built from the current tree.
It runs PostgreSQL, RustFS, xotero, and Web Library behind nginx, with the
boot page from `nixosModules.web-library`. Use it to try Web Library by hand.

> **Warning.** The demo has one account whose password is written below, and
> its console shuts the machine down on Ctrl+C. Its TLS
> key, S3 credentials, and account password sit in the Nix store. Never expose it
> beyond your machine or use it for production. PDF metadata recognition
> sends the file name, the document properties, and the text of the first
> five pages of each PDF it reads to Zotero's recognizer at
> `services.zotero.org`.

Open <https://localhost:8443/>, accept the self-signed certificate, and press
Sign in. The login page is served by xotero on <https://localhost:8444/>, so
the browser asks you to accept the same certificate once more there. Sign in
as `reader` with the password `xotero demo reader`.

The VM forwards three ports on the host's `127.0.0.1`: 8443 to Web Library,
8444 to xotero, and 19000 to RustFS. The browser calls xotero directly and
downloads attachments straight from RustFS, so it needs all three. The disk
image `xotero-demo.qcow2` lands in the directory you run the command from and
keeps the library across restarts. Delete it to start over, and also whenever
you move to a commit with a different schema, older or newer: until the first
release xotero edits its schema in place and refuses a database made by
another version of it. The VM console runs in your terminal. It prints the
address, the account and the ports, then follows xotero's log: one line for
each request with its status, duration, response size and wait for a database
connection. It offers no shell. Press Ctrl+C there to shut the VM down
cleanly. Ctrl+A X stops QEMU at once and can leave the disk inconsistent.

xotero has no recognizer of its own, so the demo's nginx relays recognition
to Zotero's service without the browser's credentials. That
service is not offered for third-party servers and may refuse the demo at
any time; recognition then fails and nothing else changes. Deployments of
the NixOS modules have no relay.

To use the demo from another machine, forward the three ports over SSH and
open the same URL there:

```sh
ssh -L 8443:127.0.0.1:8443 -L 8444:127.0.0.1:8444 -L 19000:127.0.0.1:19000 <demo-host>
```

## License

[MIT](LICENSE).
