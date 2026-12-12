# xotero design

This file describes the system as it exists. Plans belong in `ROADMAP.md`, the
wire contract belongs in `API.md`, and the reasons for accepted decisions belong
in `adr/`.

## Purpose

xotero is a self-hosted, multi-user server for the public Zotero Web API. It
follows Zotero's HTTP contract and keeps a smaller storage and deployment
architecture than Zotero's `dataserver`. `dataserver` is a behavioral reference,
not an architecture to reproduce.

## Deployment model

One deployment is one tenant, and it contains many users, personal libraries, and
group libraries. There is no application-level `tenant_id`. Isolation between
deployments comes from separate xotero, PostgreSQL, object storage, and identity
provider configuration.

```text
browser or API client
    -> trusted reverse proxy (OIDC)
    -> xotero on a loopback address
    -> PostgreSQL (metadata and state)
    -> S3-compatible object store (attachment bytes)
```

The Web Library runs from its own Nginx host, which can share the API origin
or use a separate one. `nixosModules.web-library` serves the pinned assets and
a boot page built from the module's options. The page asks xotero for a
session through the identity proxy and loads the client with the
configuration that `/xotero/web/config` returns. It routes the client's
template request to xotero and adds the session CSRF token to writes. The
tabs of one browser share that token through `localStorage`. See
[ADR 0004](adr/0004-web-library-boot-page.md).

The API builds [HTML links](API.md#web-library-links) with the configured
UI origin, the library owner or group ID and the resource identifier.
The boot page keeps the destination through sign-in and maps it to a client
route. Only the UI host needs the personal library slug or the Reader's
route syntax.

## Repository layout

| Path                  | Contents                                                 |
| --------------------- | -------------------------------------------------------- |
| `xotero/src/main.rs`  | process bootstrap                                        |
| `xotero/src/app.rs`   | router assembly                                          |
| `xotero/src/http/`    | middleware, request access, headers, validation          |
| `xotero/src/handlers/` | one module per API family                               |
| `xotero/src/store/`   | store facade and one module per persistence domain       |
| `xotero/migrations/`  | ordered SQL migrations                                   |
| `nix/`                | package, NixOS module, checks and VM test scripts        |
| `contracts/data/`     | API contract inventory                                   |

## Identity and authentication

OIDC stays at the reverse proxy. The API accepts identity headers only from
the loopback IP configured in `XOTERO_TRUSTED_PROXY_IP`. It checks the
peer of the TCP connection for both login approval and browser sign-in.
If the setting is absent, neither route accepts an identity. The API maps
the exact `(issuer, subject)` pair to a local user. It never uses email
as an identity key.

The proxy address is independent of the Web Library origin. The browser
origin and CSRF checks still apply to session requests. The host must
isolate the listener because processes that can use the same source IP
share the proxy's authority.

Three paths issue or carry credentials:

- `Zotero-API-Key` carries a database-backed key that is hashed, owned by a user,
  scoped, and revocable. Recovery credentials come only from the `XOTERO_KEYS`
  manifest, are hashed at startup, and authorize the database user configured
  with `XOTERO_RECOVERY_USER_ID`.
- Web sessions use a server-side session with a CSRF header `x-xotero-csrf`.
  Mutations must present it.
- `/keys/sessions` and `/login` run a browser-approved login session. After OIDC
  approval, the server issues a user-owned API key derived with
  `loginKdfKeyFile`.

`xotero init` registers the first instance administrator. It assigns the local
user and personal library IDs and commits the OIDC link, role, audit record,
and setup marker together.

Each request rechecks the live user and identity state. Disabling a user also
revokes every key the user owns and their web sessions, and unlinking an
identity revokes the web sessions bound to it, so re-enabling or relinking never
revives those credentials.

## Authorization

Every authenticated request resolves to one `RequestContext` before a handler
touches data. The context holds the principal, the library, and the permissions.
`/users/<id>/...` and `/groups/<id>/...` resolve to a library, and then share data
handlers. URL identifiers, object keys, and file keys never bypass this context.

Requests are routed first, so an unknown path is 404 whatever the key. Matched
requests are authorized before the server reads their bodies. Lookup failures
return an error and never fall back to a permissive default.

Group roles are owner, admin, and member. Group lifecycle, membership, and
ownership transitions live under `/xotero/...`.

## Data model

Items, collections, searches, and settings stay canonical JSONB objects. This
preserves unknown upstream fields and supports object-level sync. An indexed
projection must be derivable from canonical data or have a documented rebuild
path.

Security and ownership data is relational, so constraints and transactions
enforce it:

- identity: `users`, `external_identities`, `instance_admins`, `bootstrap_state`
- credentials: `api_keys`, `api_key_user_permissions`,
  `api_key_group_permissions`, `api_key_all_groups_permissions`
- libraries: `library`, `personal_libraries`, `groups`, `group_memberships`,
  `storage_policy`
- sessions: `login_sessions`, `web_sessions`, `web_challenges`
- audit: `audit_events`

Group items store the authenticated creator and last editor as nullable
user IDs on `object`. Reads resolve the current username and display name.
Removing a member revokes access and leaves the attribution intact.
The `deletion` row retains the creator for a later write to the same library,
kind and key.

## Attachments

Bytes live in object storage. `file` rows hold the current pointer, and
`pending_uploads` holds in-flight upload state in PostgreSQL so restarts do not
lose it. Stored blobs use `libraries/<library-id>/uploads/<upload-token>` keys.

Clients send attachment bytes directly to a staging object using a signed
multipart POST, for an API key and for a Web Library session. At registration
the server first checks the authorizing key or session and file permissions,
and refuses without copying if either was revoked. It then copies the staged
object to a separate key and reads the copy to verify its size and MD5. The
transaction rechecks the authority and the original upload precondition before
publishing the file pointer.

For personal PDF edits, the server verifies the registered source bytes,
applies the Web Library's VCDIFF patch with xdelta3, and checks the result
against the size and MD5 from authorization. It writes a new object and
verifies the stored bytes before registering the replacement. Registration
rechecks the original upload authority inside the transaction.

Removed blobs enter `blob_retirements`, so issued pre-signed URLs can expire
before deletion. Each server process keeps the download URL it signed for a
blob key and content type, and hands it out again until 120 seconds before
it expires. The map holds at most 4,096 entries. Reuse never extends a URL's
lifetime, so the retirement wait still covers it. Cleanup deletes the objects of an unregistered upload after
its pending row expires, when its signed form has long expired. RustFS can
finish a copy after xotero stops waiting for it. So when registration claims an
upload, its pending row expires no earlier than two upload timeouts later: one
for the registration's own deadline and one for a late write. Registration
sends no write to the bucket once its deadline has passed. After the lease,
cleanup deletes the objects once and removes the row, whatever state the
registration left it in.

## Schema metadata

The server embeds one `zotero-schema` commit at build time: the one that Web
Library 1.8.3 vendors, packaged as `packages.zotero-schema`. `/schema` returns
that file unchanged. The mapping routes (`/itemTypes`, `/itemFields`,
`/creatorFields`, `/itemTypeFields`, `/itemTypeCreatorTypes`) and the
`/items/new` templates derive from it, following dataserver's shapes, ordering,
locale fallback, and errors. They need no API key because they carry no library
data, but a presented key must be valid. A schema that lacks en-US strings,
repeats an item type, or gives a type other than one primary creator type fails
startup. Every response carries `Zotero-Schema-Version`.

## Migrations

- `0001_baseline.sql` installs the initial supported schema. Commands check
  the schema, migration versions, and checksums before writes. Databases from
  earlier development versions are unsupported, including databases that
  applied only the former migration 1.
- Performance normalization happens only from measured query or integrity needs.
- `xotero migrate` applies the baseline to an empty database and exits. It
  can be rerun on the current schema. It reads `XOTERO_DATABASE_URL` and
  defaults to `postgres://localhost/xotero`. A failed migration exits 1.
  Unknown arguments print the usage and exit 2.
- The baseline requires `pg_trgm` in `public`. On a fresh database, `migrate`
  and `init` reject an existing copy in another schema before creating the
  migration ledger. They do not move the extension. If it is absent, the
  baseline installs it.
- The NixOS module runs `xotero serve`, which requires the current schema
  and a registered administrator. Run `xotero init` to prepare an empty
  database and register the administrator. A missing setup marker keeps the
  listener closed and prevents automatic restarts.
- The NixOS module also runs `xotero maintenance gc --once` from
  `xotero-gc.timer`, hourly by default, with the server's environment, user,
  and credentials. The collector claims each due blob in PostgreSQL before it
  deletes the object, so a run can overlap the server or another run.
- Setup, serving, and migration acquire the same PostgreSQL advisory lock.
  The server holds the locked connection while serving. If a check of that
  connection fails, the process exits.
  Run one serving process per database and use a direct or session-pooled
  PostgreSQL connection.
- SIGINT and SIGTERM close the listener and give active HTTP connections up to
  20 seconds to finish. The process exits with status 1 if that deadline
  expires.

## Deadlines

The table lists every wait that xotero bounds and every slot limit it sets.
Lifetimes of signed URLs, pending uploads, and sessions are not waits and are
not listed. A setting names the environment variable and, in parentheses, the
NixOS module option.
"Fixed" means that only a code change alters the value.

| Wait | Bound | Setting |
| --- | --- | --- |
| HTTP connections and stream tasks finish after SIGINT or SIGTERM | 20 s, then exit 1 | Fixed |
| Stream tasks stop, inside the 20 s drain | 6 s, then a warning | Fixed |
| Startup connects and tries the advisory lock | 30 s, then exit 1 | Fixed |
| Ping of the locked startup connection, once a second | 5 s, then exit 1 | Fixed |
| Connection acquire from the server pool | 30 s | `XOTERO_DB_POOL_ACQUIRE_TIMEOUT_SECONDS` (`databasePoolAcquireTimeoutSeconds`) |
| Server pool size | 10 connections | `XOTERO_DB_POOL_MAX_CONNECTIONS` (`databasePoolMaxConnections`) |
| A statement on a server pool connection, its lock waits included, answered with 503 | 30 s | `XOTERO_DB_STATEMENT_TIMEOUT_SECONDS` (`databaseStatementTimeoutSeconds`) |
| Each lock wait of a statement on a server pool connection, answered with 503 | 10 s | `XOTERO_DB_LOCK_TIMEOUT_SECONDS` (`databaseLockTimeoutSeconds`) |
| Staged upload sealing at registration (slot wait, authority check, copy, verification) or PDF delta write, slot wait included, mostly answered with 408 | 300 s | `XOTERO_UPLOAD_TIMEOUT` (`uploadTimeout`) |
| Upload slots, waited for under the upload deadline | 4 | `XOTERO_UPLOAD_CONCURRENCY` (`uploadConcurrency`) |
| Pending upload row after registration claims it | At least twice the upload timeout after the claim | Follows `XOTERO_UPLOAD_TIMEOUT` |
| Object deletes in pending upload cleanup and `maintenance gc` | The upload timeout per pending upload (both its objects) or per retired blob, then a warning and a later retry | Follows `XOTERO_UPLOAD_TIMEOUT` |
| `/health/ready` runs `SELECT 1` and a one-key bucket listing, answered with 503 | 2 s for both | Fixed |
| Translation export request to the local translation server | 30 s, no retry, then 503 | Fixed |
| Translation export slots, answered with 503 when none is free | 2 | Fixed |
| Stream database steps: listener connect, authorization, version read; the last two share 4 slots and wait for them within the bound | 3 s each, then 503 or close | Fixed |
| Stream WebSocket send | 2 s | Fixed |
| Stream subscription message after connect | 10 s | Fixed |
| Stream heartbeat | Ping after 20 s, close if no pong in 10 s | Fixed |
| Stream sockets, answered with 503 when none is free | 128 | Fixed |
| Each object storage HTTP request | 60 s rust-s3 default. A retry-safe command retries once after 1 s, about 121 s in all | Fixed |
| gzip request body decoders | 4 slots, waited for without a deadline | Fixed |
| Request body bytes buffered at once, decoded gzip included; a request waits up to 2 s for more, then gets 503 | 1 GiB, at least twice the 256 MiB body limit | `XOTERO_REQUEST_BODY_BUDGET_BYTES` (`requestBodyBudgetBytes`) |

Request header reads and request body reads have no deadline, except the PDF
delta body, which counts against the upload deadline. PostgreSQL enforces the
statement and lock timeouts on server pool connections. It cancels the
statement, and xotero rolls back the transaction. xotero sets both timeouts
with `SET` when the pool opens a connection, after the URL's `options` and the
role and database defaults, so its settings win. A connection that cannot set
them is closed and never used. The pool retries until the acquire timeout.
Pending upload cleanup also runs on the server pool. xotero sets no deadline on statements and lock waits
on the startup connection and the stream notification listener, or in `init`,
`migrate`, and `maintenance gc`. `maintenance gc` connects with the sqlx
pool defaults, not the server pool settings.

## Personal item notifications

xotero serves the browser stream on its existing HTTP listener. Committed
personal item changes notify one PostgreSQL listener. A bounded in-process
channel wakes browser connections. xotero checks the session and library
permission before sending the new version.

On subscription, listener recovery, or a lagging connection, xotero reads
the committed library version. The browser gets the changed records through
its existing `since` requests. The notification path needs no dedicated
publisher, Redis instance, or Node server.

## Not reproduced from upstream

Zotero.org internal administration, billing, MySQL sharding, Redis, Memcached,
Elasticsearch, SQS, SNS, StatsD, Scribe, TTS, translation services, and the
Zotero.org website. A public endpoint that depends on one of these still needs a
smaller local implementation.
