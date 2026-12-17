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
deployments comes from separate xotero, PostgreSQL and object storage
configuration.

```text
browser or API client
    -> reverse proxy (TLS)
    -> xotero on a loopback address
    -> PostgreSQL (metadata and state)
    -> S3-compatible object store (attachment bytes)
```

A browser deployment has three origins.

| Origin | Serves | Credentials it sees |
| --- | --- | --- |
| UI origin | The static Web Library assets and the boot page | None |
| API origin | xotero: the data API, the login and account pages, the token routes and the stream | Passwords at login, then a token in a header on every request |
| Storage origin | The object store, for signed uploads and downloads | None. The signature in the URL or form is the capability |

xotero owns accounts and login. The reverse proxy ends TLS and passes every
path of the API origin through. It adds no identity. No cookie is a
credential, so the UI can sit on any HTTPS site that the deployer lists in
`XOTERO_UI_ORIGINS`. The `xotero_device` cookie only exempts a browser that
has signed in from the login lock.

`nixosModules.web-library` serves the pinned assets and a boot page built
from the module's options on an Nginx host of its own. The boot page does
these things.

- It sends a browser without a session to xotero's login page with an
  authorization code request and PKCE, and exchanges the returned code for
  a session.
- It keeps the access token in memory. It keeps the refresh token in
  `sessionStorage`, or in `localStorage` when the user ticked "Remember
  this device".
- It renews the access token one minute before it expires and when a
  request returns the `invalid_token` challenge, and then repeats that
  request. Tabs take turns through a Web Lock and pass the new tokens to
  each other over a `BroadcastChannel`.
- It replaces the client's placeholder key with `Authorization: Bearer` on
  each request to the API origin and with the access token in the stream's
  subscription message.
- It routes the client's item template request from api.zotero.org to
  xotero.
- It adds the library version it last saw to a permanent item deletion that
  carries none.
- It reads the user ID and the name from `GET /keys/current` and builds
  the client configuration and the menu of the Web Library's navigation
  bar. The bar ends with the user's name, which opens a link to the
  account page and "Sign out".

Sign out revokes the session at xotero and clears the tokens in every tab.
The page shows a sign-out button of its own only on the notice for another
user's library, where the Web Library does not start.
The page's Content-Security-Policy loads scripts from the UI host only and
lets the page connect to the API origin, the storage origin and the origins
of the configured services. See
[ADR 0004](adr/0004-web-library-boot-page.md) and
[ADR 0008](adr/0008-account-login-and-header-credentials.md).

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
| `xotero/src/http/`    | middleware, request access, headers, path checks         |
| `xotero-model/`       | bundled schema, generated item types, object checks, key type; no database or HTTP |
| `xotero/src/handlers/` | one module per API family                               |
| `xotero/src/store/`   | store facade and one module per persistence domain       |
| `xotero/migrations/`  | ordered SQL migrations                                   |
| `nix/`                | package, NixOS module, checks and VM test scripts        |
| `contracts/data/`     | API contract inventory                                   |

## Identity and authentication

xotero stores accounts and authenticates them itself. See
[ADR 0008](adr/0008-account-login-and-header-credentials.md) for the
reasons and [API.md](API.md#authentication) for the wire contract.

An account is a row in `users` with a username that is unique without
regard to case, a display name and a personal library. Its password is an
Argon2id hash. An account can also have external identities, stored as an
exact `(issuer, subject)` pair. xotero never uses an email address as an
identity key. Nothing reads the external identities at login, because
xotero has no federated login. An account without a password cannot sign
in.

Accounts come from two places, and both give the account a password.

- `xotero init` registers the first instance administrator. It needs a
  password and takes an external identity in addition. It assigns the user
  and personal library IDs and commits the password, the identity if one
  was given, the role, the audit record and the setup marker together.
- `xotero user invite` creates an invitation. The invited person sets a
  password on xotero's invitation page, and that request creates the
  account.

No administration route creates an account. An account that an earlier
version created with an external identity and no password
stays in the database, and `xotero user set-password` gives it a password.

`xotero user set-password` replaces a password. It clears the login lock,
deletes the account's trusted devices and ends the account's sessions.

A request carries one of three credentials in a header.

- An access token of a login session. A login returns an access token that
  lasts 10 minutes and a refresh token. A refresh rotates both. The session
  ends 1 day after the login, or 30 days with "Remember this device". A
  session has the full authority of its user.
- An API key that the user created from a session, with its own grants and
  an expiry.
- A recovery key from the `XOTERO_KEYS` manifest, which authorizes the user
  configured with `XOTERO_RECOVERY_USER_ID`.

One function in the [middleware](../xotero/src/http/middleware.rs) reads
`Zotero-API-Key` or `Authorization: Bearer`, tells a session token from a
key by its prefix and resolves either to the same request context. The
routes under `/xotero/me`, `/xotero/groups` and `/xotero/admin` accept a
session only and check it inside the transaction that makes the change.

xotero stores the SHA-256 digest of every token and key, and never the
value. It checks the digest, the session or key state and the user state in
PostgreSQL on each request. These rules follow from that.

- Disabling a user revokes the user's sessions and API keys, so enabling
  the user again revives neither.
- A new password revokes every session of the account and discards its
  unused authorization codes.
- A refresh token that is presented again more than 30 seconds after its
  use revokes the session.
- Unlinking an external identity revokes nothing.
- Five failed logins in a row lock the account for 15 minutes. A browser
  that signed in to the account before carries a device cookie and is
  exempt. Its failures count on the device, which is deleted at the fifth.
- xotero keeps one enabled instance administrator who has a password. An
  administrator whose only credential is an external identity does not
  count. Enabling an account and granting the administrator role need a
  password too. The SQL function `xotero_has_sign_in_method` holds the
  definition.

xotero hands a session to a browser UI only through its own login page, and
only at a redirect URI on an origin in `XOTERO_UI_ORIGINS` or at its own
account page. Without the list, a page on any site could borrow the login
page and receive the session.

`audit_events` records the first administrator's registration, logins,
logouts and refresh token reuse, password changes, invitations and their
acceptance, and requests to the key, group and administration routes,
with the actor, the subject, the outcome and a request ID.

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
supports object-level sync. An item write is parsed once at the boundary
against the pinned schema, in the `xotero-model` crate: the submitted JSON
is checked with the stored item as context, an unknown property or a field
that the item type lacks is rejected, and the accepted values are stored in
the form the dataserver returns. Each rejection has a class that the server
maps to a status. Collection and search writes are parsed the same way. An indexed
projection must be derivable from canonical data or have a documented rebuild
path.

Security and ownership data is relational, so constraints and transactions
enforce it:

- identity: `users`, `external_identities`, `instance_admins`,
  `invitations`, `bootstrap_state`
- credentials: `api_keys`, `api_key_user_permissions`,
  `api_key_group_permissions`, `api_key_all_groups_permissions`
- libraries: `library`, `personal_libraries`, `groups`, `group_memberships`,
  `storage_policy`
- sessions: `sessions`, `refresh_tokens`, `authorization_codes`
- audit: `audit_events`

Group items store the authenticated creator and last editor as nullable
user IDs on `object`. Reads resolve the current username and display name.
Removing a member revokes access and leaves the attribution intact.
The `deletion` row retains the creator for a later write to the same library,
kind and key.

## Attachments

Bytes live in object storage. `file` rows hold the current pointer, and
`pending_uploads` holds in-flight upload state in PostgreSQL so restarts do not
lose it. Stored bytes are one object for the deployment, whatever library or attachment
has them. The key is the lowercase hex MD5 of the stored bytes, the MD5 of the
ZIP for a compressed file, at the root of the bucket. One deployment is one
tenant: every account that may upload to some library is trusted with the file
bytes of the whole deployment. [ADR 0007](adr/0007-bucket-verified-uploads.md)
gives the reasons.

An authorization for bytes that a file row of any library already names
records the file on the item and answers `exists` without a transfer. It
decides that from the file rows, in the transaction that adds the new row, and
does not ask the bucket. Otherwise clients send attachment bytes directly to
the object's key using a signed multipart POST, for an API key and for a login
session. The signed
policy requires the exact size and the exact MD5 that the client declared, so
the bucket refuses other bytes. At registration the server first checks the
authorizing key or session and file permissions, and refuses without asking
the bucket if either was revoked. It then sends one `HEAD` for the object.
The object must exist, have the authorized size, and carry the authorized MD5
as its quoted `ETag`. The server reads no uploaded byte. The transaction
rechecks the authority and the original upload precondition before publishing
the file pointer.

For personal PDF edits, the server verifies the registered source bytes,
applies the Web Library's VCDIFF patch with xdelta3, and checks the result
against the size and MD5 from authorization. It writes a new object and
verifies the stored bytes before registering the replacement. Registration
rechecks the original upload authority inside the transaction.

Every object is deleted through `blob_retirements`. A key that no file row and
no pending upload names is queued there, also the key of an upload that was
never registered. The holder of an upload policy can start a POST to the key
until the policy expires, 300 seconds after the authorization, and the body
may take up to 3,300 seconds more. A queued key therefore waits for the longer
of the longest download URL lifetime issued and those 3,600 seconds, plus 60
seconds. A POST still on its way then lands before the deletion and not after
it, and storage is freed about an hour after the last reference goes.

The collector takes a queued key whose wait has passed. In one transaction it
checks again that no file row and no pending upload names the key, signs a
`DELETE` URL that the bucket refuses after 10 seconds, and commits a mark on
the row with a token from a sequence and a quiet time 50 seconds after the
signing: the 10 seconds, 5 for a lock wait in the bucket, 30 for a drive
operation and 5 for a difference between the clocks. A key that is referenced
loses its queue row instead. Only after the commit does the collector send the
delete, holding no lock. An answer changes the row only while the row carries
the token of that send. `deleted` or `no such key` removes the row, a refusal
queues the key again for 60 seconds later, and no answer or any other answer
leaves the mark. A marked key is taken again once its quiet time has passed,
and the new mark's quiet time is never earlier than the old one. Several runs
can overlap.

An authorization for a key that carries a mark answers `503` with
`Retry-After` until the quiet time. For a key that is only queued it removes
the queue row and issues an upload, because the key of an upload that never
arrived has no object. Each server process keeps the download URL it signed for a
blob key and content type, and hands it out again until 120 seconds before
it expires. The map holds at most 4,096 entries. Reuse never extends a URL's
lifetime, so the retirement wait still covers it. Cleanup removes the pending row of an unregistered upload 60 seconds
after the row expires and queues its key. It runs at startup and every 60
seconds and deletes no object itself. The PDF edit
path writes an object, and RustFS can finish a write after xotero stops
waiting for it. So when registration claims an
upload, its pending row expires no earlier than two upload timeouts later: one
for the registration's own deadline and one for a late write. Registration
sends no write to the bucket once its deadline has passed. After the lease,
cleanup removes the row and queues its key, whatever state the
registration left it in.

## Schema metadata

The server embeds one `zotero-schema` commit at build time: the one that Web
Library 1.8.3 vendors, packaged as `packages.zotero-schema`. `/schema` returns
that file unchanged. The mapping routes (`/itemTypes`, `/itemFields`,
`/creatorFields`, `/itemTypeFields`, `/itemTypeCreatorTypes`) and the
`/items/new` templates derive from it, following dataserver's shapes, ordering,
locale fallback, and errors. They need no credential because they carry no library
data, but a presented credential must be valid. A schema that lacks en-US strings,
repeats an item type, or gives a type other than one primary creator type fails
startup. Every response carries `Zotero-Schema-Version`.

The build of `xotero-model` also generates Rust from the same file: one
variant for each item type, and for each type its fields, its creator
types and its base field mappings. The crate keeps no second list. A
[snapshot](../xotero-model/schema.snapshot) of those tables is committed,
and a test compares it with what the build generated. A new schema pin
fails that test and prints the lines that were added and removed. Accept
them with `XOTERO_UPDATE_SCHEMA_SNAPSHOT=1 cargo test -p xotero-model
generated_tables_match_the_snapshot` in the development shell. A schema
name that is not ASCII letters and digits fails the build.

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
  and credentials. The collector commits a mark with a token on each due key before
  it sends the delete, so a run can overlap the server or another run.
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
| Connection acquire from the server pool. The bound covers the wait for a place in the rotation by account and the wait for the connection | 30 s | `XOTERO_DB_POOL_ACQUIRE_TIMEOUT_SECONDS` (`databasePoolAcquireTimeoutSeconds`) |
| A data API write waits to be admitted: for one account and one library one write runs and one more may read its body | The acquire timeout, then 503 with `Retry-After: 1` | Follows `XOTERO_DB_POOL_ACQUIRE_TIMEOUT_SECONDS` |
| Writes waiting to be admitted, answered with 503 and `Retry-After: 1` past either | 256 of one account, 4096 in all | Fixed |
| A write or a group change waits for its library's turn before it opens a transaction | The acquire timeout, then 503 with `Retry-After: 1` | Follows `XOTERO_DB_POOL_ACQUIRE_TIMEOUT_SECONDS` |
| Server pool size | 10 connections | `XOTERO_DB_POOL_MAX_CONNECTIONS` (`databasePoolMaxConnections`) |
| A statement on a server pool connection, its lock waits included, answered with 503 | 30 s | `XOTERO_DB_STATEMENT_TIMEOUT_SECONDS` (`databaseStatementTimeoutSeconds`) |
| Each lock wait of a statement on a server pool connection, answered with 503 | 10 s | `XOTERO_DB_LOCK_TIMEOUT_SECONDS` (`databaseLockTimeoutSeconds`) |
| Upload sealing at registration (slot wait, authority check, `HEAD`) or PDF delta write, slot wait included, mostly answered with 408 | 300 s | `XOTERO_UPLOAD_TIMEOUT` (`uploadTimeout`) |
| Upload slots, waited for under the upload deadline and taken in turns by account | 4 | `XOTERO_UPLOAD_CONCURRENCY` (`uploadConcurrency`) |
| Pending upload row after registration claims it | At least twice the upload timeout after the claim | Follows `XOTERO_UPLOAD_TIMEOUT` |
| Object deletes in `maintenance gc` and the server's collector | The upload timeout per retired key, then a warning. The mark stays and a later run retries | Follows `XOTERO_UPLOAD_TIMEOUT` |
| Signed `DELETE` URL of the collector | 10 s, and the key stays marked until 50 s after the signing | Fixed |
| `/health/ready` runs `SELECT 1` and a one-key bucket listing, answered with 503 | 2 s for both | Fixed |
| Translation export request to the local translation server | 30 s, no retry, then 503 | Fixed |
| Translation export slots, answered with 503 when none is free | 2 | Fixed |
| Stream database steps: listener connect, session check and version read. The last two share 4 slots and wait for them within the bound | 3 s each, then the socket closes | Fixed |
| Stream WebSocket send | 2 s | Fixed |
| Stream subscription message after connect | 5 s | Fixed |
| Stream heartbeat | Ping after 20 s, close if no pong in 10 s | Fixed |
| Stream sockets that have not subscribed yet, answered with 503 when none is free | 256 | Fixed |
| Subscribed stream sockets, closed with code 1013 when none is free | 128 | Fixed |
| Subscribed stream sockets of one account, closed with code 4429 when it holds them all | 16 | Fixed |
| Password hashing and verification at once | One for each available CPU, waited for 2 s, then 503 with `Retry-After: 2` | Fixed |
| Each object storage HTTP request | 60 s rust-s3 default. A retry-safe command retries once after 1 s, about 121 s in all | Fixed |
| A connection whose socket accepts no response bytes, then closed with a warning | 300 s | `XOTERO_SEND_STALL_TIMEOUT_SECONDS` (`sendStallTimeoutSeconds`) |
| gzip request body decoders | 4 slots, waited for without a deadline | Fixed |
| Request body bytes buffered at once, decoded gzip included; a request waits up to 2 s for more, then gets 503 | 1 GiB, at least twice the 256 MiB body limit | `XOTERO_REQUEST_BODY_BUDGET_BYTES` (`requestBodyBudgetBytes`) |
| Working memory of data API writes, taken as four times the decoded body once the body is complete and given back when the handler returns | 1 GiB, four times the 256 MiB body limit. A write waits for the acquire timeout, then 503 with `Retry-After: 1` | Fixed |

On Linux with glibc the server fixes malloc's mmap threshold at 128 KiB when
it starts. glibc otherwise raises the threshold up to 32 MiB after large
blocks are freed and keeps later buffers in its arenas, so resident memory
stayed high after a burst of large writes.

A response has a deadline on progress and none on its total time. The clock
runs only while a write to the socket is pending, so a client that keeps
reading slowly and a connection idle between requests are not closed. With a
4 MiB send buffer the bound cuts a reader slower than about 5 KiB a second.
Behind a proxy that buffers responses the wait never starts, because the
proxy takes the whole response.

Request header reads and request body reads have no deadline, except the PDF
delta body, which counts against the upload deadline. A data API write is
admitted after authorization and before its body is read, so a write that
waits for admission holds neither body bytes nor a connection. Library turns
rotate by account, in arrival order within an account, and a turn is held
until the transaction commits or rolls back. One store handle owns the server
pool and hands connections out in turns by holder: an account, a presented
credential before it is authenticated, or a class for anonymous pages,
readiness, the stream and the collector. At most as many checkouts as the
pool has connections are out, and a place is given back once its connection
is back in the pool. Upload slots use the same rotation, keyed by account.
So does the working memory of writes, where each waiter asks for an amount and
the one at the head is not skipped when it does not fit. All five queues live in the
serving process. [ADR 0009](adr/0009-writes-wait-before-they-hold.md),
[ADR 0010](adr/0010-pool-connections-by-account.md) and
[ADR 0011](adr/0011-write-work-in-turns.md) give the reasons. PostgreSQL enforces the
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
channel wakes browser connections. A socket names its session in its first
message, and xotero checks that session before it sends each new version.

On subscription, listener recovery, or a lagging connection, xotero reads
the committed library version. The browser gets the changed records through
its existing `since` requests. The notification path needs no dedicated
publisher, Redis instance, or Node server.

## Not reproduced from upstream

Zotero.org internal administration, billing, MySQL sharding, Redis, Memcached,
Elasticsearch, SQS, SNS, StatsD, Scribe, TTS, translation services, and the
Zotero.org website. A public endpoint that depends on one of these still needs a
smaller local implementation.
