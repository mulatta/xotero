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
- **Identity.** OIDC stays at a trusted reverse proxy. The server maps the verified
  `(issuer, subject)` claims to a local user, and email is never an identity key.
- **Authorization.** Every request resolves to one user or group library and its
  permissions before a handler reads data. Group roles are owner, admin, and
  member.
- **API keys.** Keys are stored as digests, owned by a user, scoped to libraries
  and to read, write, notes, and files permissions, and revoked immediately.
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
client target. The deployer supplies the UI separately. The
[Web Library support table](docs/TESTING.md#verified-web-library-workflows)
records workflows verified in both HTTPS deployments. For direct HTTP access,
use a user-owned API key.
The browser-approved `/keys/sessions` flow can issue keys. See the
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
loopback address behind a reverse proxy. The proxy authenticates the browser
with OIDC, removes any identity headers sent by the caller, and sets
`X-Xotero-OIDC-Issuer` and `X-Xotero-OIDC-Subject` from verified claims. Expose
the server only over HTTPS.

Set `services.xotero.trustedProxyIp` to the source IP the proxy uses to
connect to xotero. It must be a loopback IP in the same address family as
`bind`. For example, if nginx connects over IPv4 from `127.0.0.1`, use
`"127.0.0.1"`. The [two-host example](nix/checks/nixos-web-library-reference/default.nix)
uses `proxy_bind 127.0.0.2` on the API host and trusts that address.
Changing the Web Library host does not change which proxy xotero trusts.

Any local process able to connect from the trusted IP can supply an identity.
Keep untrusted processes away from the listener. With the setting omitted,
login approval and new browser sessions return `403`. Existing API keys
still work.

xotero's listener has no header read timeout or idle timeout, and it reads most
request bodies without a deadline, so the proxy must cut slow clients. It must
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

**Generate the secrets** (one line each):

```sh
openssl rand -hex 32
```

Store them with sops-nix, clan vars, or another secret manager. The server reads
them from files.

```nix
imports = [ inputs.xotero.nixosModules.xotero ];
nixpkgs.overlays = [ inputs.xotero.overlays.default ];

services.xotero = {
  enable = true;
  bind = "127.0.0.1:8189";
  trustedProxyIp = "127.0.0.1";
  publicUrl = "https://zotero.example.org";   # no trailing slash

  # At least 32 bytes. Replicas must share this value.
  loginKdfKeyFile = config.sops.secrets."xotero/login-kdf".path;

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

Run the following with the `xotero` binary from the configured package. Use the issuer
and subject that your trusted reverse proxy sends for the administrator.

```sh
sudo -u xotero env XOTERO_DATABASE_URL='postgres:///xotero?host=/run/postgresql' \
  xotero init --oidc-issuer 'https://id.example.org' --oidc-subject '248289761001' \
  --username alice --display-name Alice
sudo systemctl start xotero.service
```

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
  --property=RuntimeDirectory=xotero-init --property=RuntimeDirectoryMode=0700 \
  --expand-environment=no \
  --setenv='XOTERO_DATABASE_URL=postgres://xotero@db.example.org/xotero' \
  /bin/sh -ec 'umask 077; export PGPASSFILE="$RUNTIME_DIRECTORY/pgpass"
    /run/current-system/sw/bin/cat "$CREDENTIALS_DIRECTORY/pgpass" > "$PGPASSFILE"
    exec "$@"' sh \
  /path/to/xotero/bin/xotero init --oidc-issuer 'https://id.example.org' \
  --oidc-subject '248289761001' --username alice --display-name Alice
```

If you use recovery keys, set `services.xotero.recoveryUserId` to the existing
database user the keys should authorize. Set each key's secret file under
`services.xotero.keys`.

`uploadMaxBytes` caps the authorized attachment size. `uploadConcurrency`
bounds concurrent registrations and PDF delta writes, and `uploadTimeout` is
their deadline. `uploadParts` sets the multipart parts in flight for a PDF
delta write, the only upload xotero writes to the bucket itself.
`requestBodyBudgetBytes` bounds the memory all buffered request bodies share,
1 GiB by default. A request that cannot get its bytes within two seconds gets
`503` with `Retry-After`.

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
bucket copy from the same maintenance window. Back up the deployment
configuration and its login credential separately in the secret manager.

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

Deploy the UI host and API together or at separate HTTPS origins. Set
`services.xotero.publicUrl` to the public API address. For separate origins,
set `services.xotero.webLibraryOrigin` on the API host to the UI's HTTPS
origin and `services.web-library.apiOrigin` on the UI host to the API's
HTTPS origin. xotero uses the UI origin for HTML links and the API origin
for data requests. The trusted proxy verifies OIDC claims. With a live
session, users can read their library and create and edit personal items. See the
[session origin contract](docs/API.md#web-library-session-origins).

On NixOS, use `nixosModules.xotero` for the API and
`nixosModules.web-library` for the UI host. The UI module serves the pinned
Web Library and a boot page built from its options. The page signs in,
loads the client configuration from xotero, routes template requests to the
API, and adds the session CSRF token to writes. Tabs of one browser share the
token, so a new tab can edit and sign out. The module does not configure TLS,
the identity proxy, or the API routes. Set TLS on
`services.nginx.virtualHosts.<hostName>`.

- Serve the entry page at `/` and for [library links](docs/API.md#web-library-links)
  under `/library/`. Serve the assets at `/static/web-library/`. The UI module
  configures these routes. The personal library slug cannot be `groups` or
  `static`, which have their own routes. Keep API keys and object storage
  credentials out of the public page.
- On the API origin, pass `/xotero/web/session`, `/xotero/web/session/logout`,
  `/xotero/web/config`, and `/xotero/web/api/` to xotero. Preserve the browser's
  `Origin`, cookies and `X-Xotero-CSRF` on these requests. Have the trusted proxy
  strip caller-provided OIDC identity headers and set them only from verified
  claims. Keep xotero's listener reachable only through the trusted proxy.
- If the UI lets group owners remove members, also pass `/xotero/groups/` at
  the API origin with the same header handling. The UI origin reads the group
  with `GET /xotero/groups/<id>` and removes a member with
  `DELETE /xotero/groups/<id>/members/<userId>`, as [the API notes](docs/API.md)
  describe.
- For the Web Library, require proxy sign-in only on `/xotero/web/session`.
  If you also expose the [key approval route](docs/API.md), protect
  `/login` with the same identity proxy. Set
  `X-Xotero-OIDC-Subject` to the verified `sub` claim and
  `X-Xotero-OIDC-Issuer` to the issuer. Answer an unauthenticated request there
  with `401`. With separate origins, add the UI origin's
  `Access-Control-Allow-Origin` and `Access-Control-Allow-Credentials: true`
  to that `401` so the page can read it. The page then opens
  `services.web-library.signInUrl` and finishes the sign-in when the browser
  returns.
- Forward `OPTIONS` requests to xotero without the proxy login. Browsers send
  preflights without cookies, so a proxy that demands its login there blocks
  sign-in and every write.
- If streaming is enabled, forward `/xotero/web/stream` at the API origin
  with WebSocket upgrade support. Preserve the browser's `Origin` and session
  cookies. Use the `streamingApiUrl` returned by `/xotero/web/config`; an empty
  value means streaming is disabled.
- After signing in, bootstrap the client with `/xotero/web/config`. For
  separate origins, bootstrap and client requests to the API origin need
  `credentials: "include"`. Configure object-storage CORS separately for the
  UI origin. The PDF reader fetches signed objects directly: allow `GET` and
  `Range` and expose `Content-Range`. If the boot page enables uploads with
  `isFileUploadAllowed` in the client config, also allow `POST` and
  `Content-Type` as exercised by the HTTPS VM. Direct uploads do
  not carry the API session cookies.

For a split-origin deployment, the API and UI options fit together as shown
below. This is the module configuration only. Provide runtime credential file
paths, TLS, the identity proxy, and the API routes described above. For a
shared origin, omit `webLibraryOrigin` and `apiOrigin` and use the same host
for `publicUrl` and `services.web-library.hostName`. This example uses the
module's default local PostgreSQL database and peer role. If you provision
PostgreSQL separately, set `createLocalDatabase = false` and supply
`services.xotero.database` for that database.

```nix
{ inputs, credentialFiles, ... }:
{
  imports = [ inputs.xotero.nixosModules.xotero inputs.xotero.nixosModules.web-library ];
  nixpkgs.overlays = [ inputs.xotero.overlays.default ];

  services.xotero = {
    enable = true;
    bind = "127.0.0.1:8189";
    trustedProxyIp = "127.0.0.1";
    publicUrl = "https://api.example.org";
    webLibraryOrigin = "https://library.example.org";
    loginKdfKeyFile = credentialFiles.loginKdf;
    s3 = {
      endpoint = "https://storage.example.org";
      region = "us-east-1";
      bucket = "library-attachments";
      accessKeyFile = credentialFiles.s3Access;
      secretKeyFile = credentialFiles.s3Secret;
    };
  };

  services.web-library = {
    enable = true;
    hostName = "library.example.org";
    apiOrigin = "https://api.example.org";
    signInUrl = "https://api.example.org/oauth2/start?rd=https%3A%2F%2Flibrary.example.org%2F";
  };
}
```

The UI and API hosts can be separate machines. The
[reference VM](nix/checks/nixos-web-library-reference/default.nix) installs
xotero on one host and the UI module on another, with TLS on both. Its API
host runs oauth2-proxy in front of `/xotero/web/session` with Dex as the
identity provider, and its Nginx configuration shows the claim mapping, the
`401` answer, and the forwarded preflights. Dex uses a fixture password
connector there, so take only the routing from it.

### Personal item updates

Set `services.xotero.streaming.enable = true` to refresh open Web Library tabs
after personal item changes. On the API host, forward the WebSocket upgrade at
`/xotero/web/stream` to xotero. Forward the browser’s Origin and cookies. Pass
`streamingApiUrl` from `/xotero/web/config` into the Web Library boot settings,
including the empty string when streaming is disabled.

## Security

- **Authorize first.** The server authorizes a request before it reads the body.
  Lookup failures stop the request.
- **User-owned keys.** Each key belongs to one user and has explicit scopes. No
  shared key is returned to several users.
- **Recovery credentials.** Configured keys are validated at startup and kept only
  as digests.
- **File access.** Registration rechecks the original upload authority. File
  downloads use expiring pre-signed URLs, so they need no API key.
- **Secrets at rest.** API secrets and S3 keys are provisioned out of band and
  loaded as systemd credentials. They never enter the Nix store or environment.
- **Encryption at rest** for attachment bytes is the object store's concern.

## Status

The sandbox integration tests and NixOS VM checks cover these features.

- objects, settings, deletions, conditional writes, and full-text content
- the three-step attachment upload and S3-backed download
- OIDC identity mapping, database API keys, and browser login sessions
- personal and private group libraries with role-based access
- the read and query API, including search, filters, sorting, and pagination

The operations VM checks database-only migration, single-server startup,
SIGTERM with requests in flight, and health probes. It restores a
current-format backup into a separate database and bucket. Web Library
downloads the restored attachments and renders the first page of a PDF.
No earlier schema version has a supported upgrade path.

See the [browser workflows](docs/TESTING.md#verified-web-library-workflows)
and [restore checks](docs/TESTING.md#release-verification) for the evidence.
The [roadmap](docs/ROADMAP.md#alpha-readiness) lists the remaining work.
A future [MCP adapter](docs/ROADMAP.md#mcp-integration) will use the same
public HTTP API with user-owned keys.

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
XOTERO_LOGIN_KDF_KEY_FILE='./login-kdf' \
  result/bin/xotero serve
```

Configuration uses environment variables. Set `XOTERO_TRUSTED_PROXY_IP` to the
proxy's loopback source IP to enable OIDC login. The other main variables
are `XOTERO_BIND`, `XOTERO_PUBLIC_URL`, `XOTERO_DATABASE_URL`, `XOTERO_S3_*`,
`XOTERO_UPLOAD_*`, `XOTERO_LOGIN_KDF_KEY_FILE`, and `XOTERO_KEYS`. If you configure recovery
keys, set `XOTERO_RECOVERY_USER_ID` to the existing database user they should
authorize. On NixOS, set `services.xotero.recoveryUserId`.

See [`docs/TESTING.md`](docs/TESTING.md) for the verification tiers. For example,
`nix build .#checks.x86_64-linux.integration` runs the API tests against
PostgreSQL and RustFS in the build sandbox.

### Demo VM

`nix run .#demo` boots an x86_64-linux QEMU VM built from the current tree.
It runs PostgreSQL, RustFS, xotero, and Web Library behind nginx, with the
boot page from `nixosModules.web-library`. Use it to try Web Library by hand.

> **Warning.** The demo has one account whose password is written below, and
> its console logs in as root without a password. Its TLS
> key, S3 credentials, and login key sit in the Nix store. Never expose it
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
another version of it. The VM console runs in your terminal, and `poweroff`
stops the VM.

xotero has no recognizer of its own, so the demo's nginx relays recognition
to Zotero's service without the browser's cookies or credentials. That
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
