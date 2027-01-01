# xotero design

This file describes the system as it exists. Plans belong in `ROADMAP.md`, the
wire contract belongs in `API.md`, and the reasons for accepted decisions belong
in `adr/`.

## Purpose

xotero is a self-hosted, multi-user reference manager. The server keeps
accounts, sessions, API keys and groups. Its routes store and read
[library content](#library-content) and its [files](#attachments) and use the
[translation server](#translation). The [client](#client) keeps a copy of every
library of its account in a browser, and works on it with and without a connection.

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
    -> two translation processes on Unix sockets (optional)
```

xotero owns accounts and login. The reverse proxy ends TLS and passes every
path of the API origin through. It adds no identity. No cookie is a
credential, so the UI can sit on any HTTPS site that the deployer lists in
`XOTERO_UI_ORIGINS`. The `xotero_device` cookie only exempts a browser that
has signed in from the login lock.

## Repository layout

| Path                  | Contents                                                 |
| --------------------- | -------------------------------------------------------- |
| `xotero/src/main.rs`  | process bootstrap                                        |
| `xotero/src/app.rs`   | router assembly                                          |
| `xotero/src/limits.rs` | every limit on a request, an answer and the memory     |
| `xotero/src/memory.rs` | the memory that requests take from one total           |
| `xotero/src/http/`    | the table of routes, middleware, the write queue, headers, path checks |
| `xotero/src/handlers/` | one module per API family                               |
| `xotero/src/store/`   | store facade and one module per persistence domain       |
| `xotero/src/s3.rs`    | the requests to the bucket and their signatures          |
| `xotero/src/sync/`    | commands, their decision and the page of changes         |
| `xotero/src/translation/` | the checked identifier, the mapping from Zotero's names and the client of the translation processes |
| `xotero/src/contract.rs` | the generator of the client's types and the tests that tie them to the parser |
| `xotero/build.rs`, `xotero/src/source.rs` | the digest of `Cargo.toml`, `Cargo.lock`, the migrations and `src` that the server names as its [`build`](API.md#libraries-of-a-credential) |
| `xotero/migrations/`  | ordered SQL migrations                                   |
| `client/`             | the TypeScript client, see [Client](#client)              |
| `nix/`                | package, NixOS module, checks and VM test scripts        |

## Identity and authentication

xotero stores accounts and authenticates them itself. See
[ADR 1005](adr/1005-accounts-and-devices.md) for the reasons,
[ADR 0008](adr/0008-account-login-and-header-credentials.md) for the choice
of accounts and header credentials that it keeps, and
[API.md](API.md#authentication) for the wire contract.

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

No administration route creates an account. After
`xotero restored --passwords reset` no account has a password, and
`xotero user set-password` gives an account one.

`xotero user set-password` replaces a password. It clears the login lock,
deletes the account's trusted devices and ends the account's sessions.

A request carries one of two credentials in the `Authorization` header.

- An access token of a login session. A login returns an access token that
  lasts 10 minutes and a refresh token. A refresh rotates both. The session
  ends 1 day after the login, or 30 days with "Remember this device". A
  session has the full authority of its user.
- An API key that the user created from a session, with an expiry. A key
  names libraries, and for each whether it may write and whether it may read
  files. A key that names a library reads its notes.

A deployment has no recovery keys. An operator with access to the host uses
the `xotero` commands there, as
[ADR 1005](adr/1005-accounts-and-devices.md) decides.

One function in [`caller.rs`](../xotero/src/handlers/caller.rs) reads
`Authorization: Bearer`, tells a session token from a key by its prefix and
resolves either to the same request context. Every route that takes a
credential calls it, so one type, `Refused`, holds every
[refusal of a credential](API.md#authentication). The routes under `/v1/me`,
`/v1/groups` and `/v1/admin` accept a session only, except the route by which
a key revokes itself. They check the credential when the request arrives, and
again inside the transaction that makes the change.

xotero stores the SHA-256 digest of every token and key, and never the
value. It checks the digest, the session or key state and the user state in
PostgreSQL on each request. These rules follow from that.

- Disabling a user revokes the user's sessions and API keys and discards the
  unused authorization codes, so enabling the user again revives none of them. A login, the exchange of an authorization
  code and the creation of an API key lock the user row until they commit, and
  check under that lock that the account is enabled. Disabling locks the same
  row, so a session or an API key that is made at that moment is either refused
  or revoked.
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

One table holds every route: [`routes.rs`](../xotero/src/http/routes.rs).
A row names the method and the path, the credential that the route takes,
what the credential must be allowed to do, the most bytes of a body that the
server reads, whether the request must carry `Xotero-Client`, and whether
pages of other origins may call the route. [API.md](API.md#routes) lists the rows.

Four readers use the table, so a route cannot exist beside it.

- `app.rs` builds the router by folding the rows. `endpoint` maps the `Id`
  of a row to its handler in a match that the compiler checks for every
  variant. No route is registered outside the fold.
- The middleware `gate` gets the row as its state. It answers `426`, checks
  the credential of a route for a session or a key, resolves the library of
  the path, asks `LibraryAccess::allows` for the right of the row, admits a
  write to the queue and reads the body up to the limit of the row.
- The handlers of the account, group and administration routes check their
  credential themselves, because the key, group and administration routes
  write an audit record of a refusal. They take the limit of the body and the
  role from the row, which the middleware puts into the request.
- The integration tests include the same file and send requests for every
  row. [TESTING.md](TESTING.md) lists them.

The file uses the standard library only, because the test crate compiles it
too. The lowest accepted protocol number of a client, `OLDEST_CLIENT`, is
beside the table.

Every authenticated request of a route for a session or a key resolves to
one `RequestContext` before a handler runs. The context holds the principal
and, for an API key, the ID of the key. The middleware resolves a library
from a path under `/v1/libraries/<id>` and answers 404 when the credential
does not reach the library. The routes of [library content](#library-content)
and of [files](#attachments) have such a path.

One query decides what a credential may do in a library. A session gets what
its user may do. A key gets the lower of its own flags and of what its owner
may do at that moment, so a key never has more than its owner.
`GET /v1/libraries` returns the result. A request for commands runs the query
again in its transaction, under the lock of the library row, and a command of
a credential that may not write is `denied`. The routes for files run it
again in their transaction too and compare the result with the right of
their row. The check in the middleware only spares the server a body that it
would refuse.

Requests are routed first, so an unknown path is 404 whatever the key. Matched
requests are authorized before the server reads their bodies. Lookup failures
return an error and never fall back to a permissive default.

Group roles are owner, admin, and member. Group lifecycle, membership, and
ownership transitions live under `/v1/groups`. The row of each of these
routes names the role that it needs, and the store compares it with the role
of the session's user in the transaction that makes the change. A member may
also remove their own membership.

The client chooses the ID of a new group, so a request that is repeated makes one
group. `group_creations` has a row for each ID, with the account that sent it and a
fingerprint of the other values, as `outcomes` has for a command. Its primary key
makes a second request with the ID wait for the first. The row stays when the group
is deleted, so a late repeat does not make the group again.

## Data model

Deleting a group removes its rows from `files` and queues their keys for the
collector.

Every ID of an account, a library, a group, a key, a session, a remembered
device, an invitation and an audit event is a random UUID. The client makes that
of a group, and the server makes the others.

Security and ownership data is relational, so constraints and transactions
enforce it:

- identity: `users`, `external_identities`, `instance_admins`,
  `invitations`, `bootstrap_state`
- credentials: `api_keys`, `api_key_libraries`
- libraries: `library`, `personal_libraries`, `groups`, `group_creations`,
  `group_memberships`, `storage_policy`
- sessions: `sessions`, `refresh_tokens`, `authorization_codes`
- audit: `audit_events`
- content: `instance`, `cells`, `outcomes`, which
  [Library content](#library-content) describes
- files: `uploads`, `files`, `file_text`, `blob_retirements`, which
  [Attachments](#attachments) describes

A row of `api_key_libraries` names one library that a key reaches, with
`write` and `files`. `sessions.delete_copy` marks an ended session whose
device has to delete its copy. `sessions.delete_copy_delivered_at` is the
time of the first `401` that carried the order to that device. It is null
while the order is pending, and only a pending order can be withdrawn, which
clears `delete_copy`. Disabling an account sets `delete_copy` on all its sessions
with "Remember this device". An ended session of a device with a copy has to be
there for that, so the cleanup at login deletes only sessions without the box and
without an order. Of the refresh tokens of an ended session it keeps the current
one and the one spent last. A device whose last refresh got no answer holds the
second.

The account page shows four more facts, and each costs as little as it can:

- `sessions.device` is a name from two fixed lists, browsers and systems, that
  [`device_name.rs`](../xotero/src/device_name.rs) finds in `User-Agent`. The
  request that takes the tokens names the device, because its sender holds
  the copy. A desktop client signs in through another program, the browser of
  the system.
- The last use of a session is not stored. `access_expires_at` minus the 10
  minutes of an access token is the time of the last login or refresh.
- `users.password_changed_at` is written by a trigger on `password_hash`, so
  no statement that sets a password can leave it out.
- `api_keys.last_used_at` is written by a request with the key if the stored
  time is 10 minutes old. The write skips a locked row, so a request never
  waits for it.
  If the write fails, xotero logs a warning and still answers the request.

## Library content

Three routes store and read the content of a library: commands, the change
feed and the text of a note. [ADR 1002](adr/1002-commands-and-change-feed.md)
gives the reasons, and [API.md](API.md#records-of-a-library) holds the wire
contract.

### Tables

| Table | Key | Other columns |
| --- | --- | --- |
| `instance` | One row | `id`, a random UUID that stays the same for the life of the database, `epoch`, a random UUID that the migration writes and that `xotero restored` replaces, and `bucket_mark`, [how far the database has come](#the-mark-in-the-bucket) |
| `library` | `id` | `head`, the last number taken in the library, and `time_ms`, the time of the library in milliseconds. Both start at 0 |
| `cells` | `library_id`, `record_id`, `field` | `number`, `changed_ms`, `command_id`, `account_id`, `kind`, `value` |
| `outcomes` | `library_id`, `command_id` | `decided_ms`, `number`, `account_id`, `version`, `result`, `rule`, `fingerprint` |

Three indexes serve the routes. `cells_feed_idx` on `(library_id, number)`
serves the feed. `cells_children_idx` on `(library_id, value)` holds only the
rows whose field is `parent` and finds the children of a record.
`outcomes_decided_idx` on `(library_id, decided_ms)` serves the cleanup.

- A row of `cells` is one cell as it is now. `command_id` is the command that
  last wrote it and so its version, `number` is the number that this command
  took, `changed_ms` is the time of the library at that decision, and
  `account_id` is the account that sent the command. A table of earlier
  values does not exist.
- A record has no table. Its life is the cell `purged`. A creation writes it
  with `false`. A purge deletes the other cells of the record and writes it
  with `true`. That row is the tombstone of the record. A purge does this to
  the record and to every record below it, under one number.
- Every row of `cells` carries the kind of its record as a number from 0 to 5,
  so the feed reads one index and joins nothing. The kind of a record never
  changes.
- `value` holds JSON text in one fixed form that the server writes. Two values
  are equal when their bytes are equal, and the feed copies the bytes into
  the page.
- The colour of a tag is a cell of the library. Its `record_id` is the ID of
  the library, its kind is 5, and no cell `purged` exists for it.
- `outcomes` holds final results only, with the account, the time of the
  decision and, for `applied`, the number and the version. The server stores
  nothing for `early` and `expired`, nor for a command whose ID is no UUIDv7
  or was used before for another command.
- `fingerprint` is the first 16 bytes of a SHA-256 over the type of the
  command, its record, its field and its value, without the base. It tells a
  command ID that was used before for another cell or value. For a rename of
  a tag it covers both names and the colour, and neither base.
- In both tables the columns of fixed width come first, so a row has no
  padding between them.
- `cells` and `outcomes` reference `library` with `ON DELETE CASCADE`.

### A pure module, a store and a handler

| Path | Contents | Reaches |
| --- | --- | --- |
| `xotero/src/sync/` | The types, the parser, the decision and the builder of a page | Neither the database nor HTTP |
| `xotero/src/store/sync.rs` | The transaction of a request for commands, of a page and of the text of a note | PostgreSQL |
| `xotero/src/handlers/sync.rs` | The statuses, the bodies and the `Date` header | HTTP |

In `xotero/src/sync/`, `model.rs` holds the limits, the kinds, the results
and the names of the rules. `schema.rs` holds the list of item types and
fields, written by hand as [ADR 1003](adr/1003-own-item-schema.md) decides.
`parse.rs` reads a body into the types of the commands. It builds no general
JSON tree and stops at the limits on counts. `decide.rs` decides and
`feed.rs` builds a page.

The decision takes what the transaction read and the time as arguments, so
unit tests run it with no database and no clock. `wanted` lists the rows
that a request needs. `decide` goes through the commands in their order over
`Seen`, which holds the cells and the outcomes that were read. It changes
`Seen` as each command applies, so a later command of the request sees the
earlier one. `into_writes` returns the rows to write.

### The transaction of a request for commands

1. The middleware checks the credential, resolves the library and answers
   404 when the credential does not reach it. It admits the write, takes
   the [memory](#memory) of the request and then reads the body, which is at
   most 16 MiB for this route.
2. The handler parses the body. A request that is not of this API ends with
   400. More than 100 commands, or more than 20,000 commands, entries and
   creators together, end the parse with 413. A rename of a tag counts as
   two commands there, one for each cell. The parser keeps a key that holds
   `null` apart from a key that is absent, so a key that the type of the
   command does not take ends the parse with 400 whatever it holds. A
   command that can be read and breaks a rule stays in the list with the
   rule, and its outcome will be `invalid`. Beside the rule the list keeps
   the versions and the records that the keys of such a command name.
   `decide` compares them with the `early` commands before it in the
   request, so the answer `early` comes before `invalid`, in
   [the order of the API](API.md#how-a-command-is-decided).
3. The request takes the turn of its library, as a group change does, and
   opens a transaction. Requests for commands of one library wait for each
   other here, before they hold a connection of the database.
4. It locks the library row with `FOR UPDATE` and reads `head`, `time_ms`
   and the epoch. A transaction that holds the row without the turn makes
   the request wait here, the issue of a key for this library for example.
   Requests of two libraries lock no common row.
5. It reads the permission in the same transaction. No access is 404.
   Another epoch than the request named is 409. Both leave the transaction
   without a write.
6. It takes the time as the later of `time_ms` and the clock.
7. When a command purges a record, it reads the IDs of that record and of
   every record below it, with one recursive statement over
   `cells_children_idx`. The statement also follows the parents that the
   moves and the creations of the request name, because an earlier command
   of the request can put a record below the purged one. It reads the
   records as they are before the request, so a record that the same
   request moves out from below a purged record still counts. More than
   10,000 IDs end the request with 413.
8. When a command sets a file or purges a record, it reads what
   [a file command](#a-file-command-in-the-request-for-commands) needs and
   locks the keys of the objects.
9. It reads all rows that the commands need, in at most six statements.
   These are the outcomes of the command IDs, the cells that the commands
   name with the cell `purged` of every record they name, the number of
   cells of each record that gets a command without a base, the cell `purged`
   of the record above each record that gets a file, a `url`, an annotation
   or a new parent, the parents above each new parent, and all cells of the
   records of step 7. Only a command without a base can add a cell, and a
   rename has two bases, of which either can be `null`. For its
   record the second statement also reads the cell `trashed`, and the count
   stops one past the limit of a record. The count reads the primary key and
   returns one row for each record, so a request of 100 commands reads at
   most 1,000,100 entries of the index for it. The record above an
   attachment tells `decide` whether the attachment is
   [below a note](API.md#command-types). A value comes back only where the
   decision compares it. That is when the cell has another version than the
   base and as many bytes as the value of the command, and always for
   `purged` and `parent`. A request that would read more than 10,000
   parents, or more than 10,000 cells of the records of step 7, ends with
   413 and writes nothing.
10. `decide` runs in memory. Each command that writes takes the next number
    above `head`, under the lock.
11. The transaction writes the file rows, deletes the cells of purged
    records except `purged`, upserts the written cells, upserts the
    outcomes, writes `head` and `time_ms` to the library row, runs the
    cleanup of outcomes and commits.
12. The handler answers with the epoch and the outcomes in the order of the
    commands.

One command decides in this order: a remembered outcome, the kind of ID,
`early`, `expired`, the form and the limits, the permission, the state of
the records, the base, the room of the record for a new cell and, for a
file, whether the file is stored.

A purge is decided for the record and every record below it, as the cells in
memory hold them after the earlier commands of the request. The decision
computes the [digest](API.md#digest-of-a-purge) of all their cells. When it
is the digest that the command names, every one of these records gets its
tombstone under one number. When it differs, the purge is `conflict` and
deletes none of them. So a permanent deletion on one device cannot delete
the notes and files of an item that another device changed in the meantime:
the change gives the item another digest, and the item keeps everything
below it. The decision also refuses a purge when it has not read every cell
of a record below. Step 7 reads them all, and the check keeps a later change
of that read from deleting a record unseen.

A record with more than 10,000 cells below it does not fit one request. The
client then purges parts of it with commands of their own, and each part is
decided alone. A part stays deleted when the purge of the rest is refused.

One record without the records below it always fits, because a record
holds at most `MAX_CELLS_READ` cells, the number that a purge reads. `Seen`
holds the count that step 9 read and adds each cell that a creation or a
write of the request adds. `write` refuses the command that would pass the
number with the rule `cells`. While the record has no cell `trashed`,
`write` keeps one cell for it and refuses every other new cell one earlier.
So a record without room still goes to the trash, where the screen offers
its deletion, and the purge reads all of it. No other cell comes to a
record later. A purge leaves `purged` alone, a restore from the trash sets
`trashed` again, and every kind that moves has `parent` from its creation.
A record that an earlier version wrote past the number keeps its cells. It
takes no new cell, `trashed` included, and its purge gets `413`. A record
that an earlier version left with exactly the number of cells and no
`trashed` takes no `trashed` either, so the API purges it where it is and
the screen, which deletes only from the trash, cannot delete it.

The rule is one of a record. `write` checks it only when the home of the
cell is a record. A colour of a tag has the library as its home, so it is
never refused for the number, and `wanted` asks for no count under the ID
of the library.

[A rename of a tag](API.md#renaming-a-tag) is a command on two cells of one
record, `Body::Rename` with two `Change`s. `Seen::fit` judges one cell
against the base and the value of a command, and `write` and `rename` both
ask it, so a cell of a rename is judged as the cell of `item.tag` or
`tag.color` is. `rename` returns `conflict` at the first cell that does not
fit, before it writes. It then counts the cells that do not exist yet
against the room of the record, takes one number and puts both cells with
the ID of the command. A cell that already held its value is put too. That
gives it the version of the rename, so a removal that names the version
from before no longer fits. Both rows have one number and one record, and
`feed.rs` makes one entry of them without knowing the command.

### Time of a library

The time of a library is the later of `library.time_ms` and the clock, in
milliseconds. A request for commands reads the column under the lock of the
library row and writes the time back in the same transaction. The time
therefore never goes back when the clock does, and it survives a restart.
The decision uses it for `early` and `expired`, the cleanup uses it for the
age of an outcome, and `Date` on a 200 of the three routes shows it.

The time is a column of `library` and not one row for the whole server. A
request for commands locks the row that holds the time. With one row for
the server every such request would wait for every other. With the column,
requests wait only within one library, where they already wait for `head`.
So two libraries can have different times after the clock went back.

A page of changes and the text of a note compute the same time for `Date`
and store nothing. `Millis::clock` is the one function that reads the clock
for these routes, and only `store/sync.rs` calls it.

### A page of changes

A page is read in one transaction that is `REPEATABLE READ` and read only,
so `head` and the cells come from one snapshot. With two snapshots a write
between them could raise `head` past cells that the page does not hold, and
the client would skip them.

The transaction reads `head`, `time_ms`, the epoch and the permission. It
then declares a cursor over the cells of the library above `after` in the
order of their numbers, which `cells_feed_idx` gives, and fetches 512 rows
at a time. The builder in `feed.rs` writes each row into the answer when it
arrives, so the server holds one row beside the answer. It groups the rows
of one record and one number into an entry. A purge writes one row to each
record that it deletes, so its number has an entry for each of them. The
builder says when the page is full, at 1,000 entries or 4 MiB, and takes
back the entries of a number that passes either. It then drops the rows that
are left of the 512, and the transaction fetches no further. A page holds
whole numbers only, and at least one.

The query returns no value for the text of a note above 64 KiB decoded, and
the builder lists that cell under `large`. The route for the text of a note
reads the one cell in a transaction of the same kind.

### Cleanup of outcomes

The transaction of a request for commands deletes outcomes of its library
that are 91 days old or older, oldest first and at most 1,000 in a request.
It uses the time of the library, under the same lock. No timer and no other
process deletes outcomes, so a library without requests keeps its rows.

The decision treats an outcome of that age as absent whether or not the
cleanup has deleted it, so an answer does not depend on when the cleanup
ran.

### Autovacuum of `cells` and `outcomes`

The baseline migration sets `autovacuum_vacuum_scale_factor` to 0.02 on
`cells` and on `outcomes`. PostgreSQL then vacuums each of the two tables
when 2 percent of its rows are dead. Its default waits for 20 percent.

Every command that writes a cell gives the row a new `number`, and
`cells_feed_idx` holds `number`. PostgreSQL therefore writes a whole new
row and new index entries for each edit, and the old ones take space until a
vacuum removes them. A fill factor keeps room in a page for a new version of
a row, which PostgreSQL uses only when no indexed column changes. The tables
set none.

Task 1113 chose the value from runs of a million commands on a library of
100,000 items, which [GATE.md](GATE.md#size) records. With the default,
`cells` and its indexes took 1,545 MB at the end, and the whole database
reached 5 times its values on the way. With 0.02 they took 1,456 MB. The
table itself is then 4 percent above its packed size. The rest of the excess
is in the indexes, which a vacuum does not pack again.

The setting costs vacuum work. In those runs autovacuum went over `cells`
eight times and wrote 5.3 GB of write-ahead log, against one time and 1.2 GB
with the default. A deployment that archives the log stores that volume.

`outcomes` is filled at one end and emptied at the other 91 days later. Its
files do not shrink, so its size follows the most rows that it ever held,
and a vacuum only lets new rows use the space of deleted ones. At a steady
rate the table took 115 MB for 500,000 rows with 0.02 and 128 MB with the
default. The TOAST table of `cells`, which holds the long texts, keeps the
default. Its size did not differ between the settings.

## Translation

Lookup, conversion and export use Zotero's translation server, which
`pkgs.translation-server` builds at a pinned revision and which xotero
treats as hostile. [API.md](API.md#lookup-conversion-and-export)
holds the wire contract. A deployer may leave the translation server out,
and the three routes then answer 503.

### Two processes

The NixOS option `services.xotero.translationServer.enable` starts the same
program twice. One switch starts both.

| | `xotero-translation-lookup` | `xotero-translation-files` |
| --- | --- | --- |
| Gets from xotero | One checked identifier | A file to convert, or the chosen fields of items |
| Network | The internet. `IPAddressDeny` covers loopback, link-local, multicast and private addresses | None: `PrivateNetwork`, `IPAddressDeny=any` and `RestrictAddressFamilies=AF_UNIX`. `InaccessiblePaths` hides the sockets of nscd and of systemd-resolved, so it resolves no name either |
| Database of xotero | Not on loopback, and `InaccessiblePaths` hides `/run/postgresql` | No network, and the same path rule |
| Bucket of xotero | Not on loopback. No credential | No network. No credential |

Both run as a `DynamicUser` with `ProtectSystem=strict`, `ProtectHome`,
`PrivateTmp`, `PrivateDevices`, `NoNewPrivileges`, no capabilities and no
credential of xotero.

Each process listens on a Unix socket that a systemd socket unit owns:
`/run/xotero-translation/lookup.sock` and
`/run/xotero-translation/files.sock`. The socket belongs to the user of
xotero with mode 0600, so no other user and neither translation process can
connect to it. systemd passes the socket as file descriptor 3, and the
translation server takes it from `NODE_CONFIG` as `{"port": {"fd": 3}}`. A
deployment without systemd passes each process its listening socket as file
descriptor 3 itself. A process starts at the first connection. A Unix socket is the transport
because the process for files has no network at all, loopback included.

`pkgs.translation-server` changes two places of the pinned source. The limit
of a JSON body is 32 MB, so that an export fits. Each item of an answer has
`attachments`, the number of its files, because the upstream program leaves
the files out and does not say so. A link to a page, which the translators
mark with `snapshot: false`, does not count.

xotero reads the two paths from `XOTERO_TRANSLATION_LOOKUP_SOCKET` and
`XOTERO_TRANSLATION_FILES_SOCKET`. A route whose variable is not set answers
503 with `translation_missing`.

For the process for lookups, `IPAddressDeny` lists `localhost`,
`link-local`, `multicast`, `10.0.0.0/8`, `172.16.0.0/12`,
`192.168.0.0/16`, `100.64.0.0/10` and `fc00::/7`. A redirect from a
service on the internet therefore cannot send the process to a host of the
local network. No option opens one of the ranges.

The process resolves a name through the socket of nscd at
`/run/nscd/socket`, which every NixOS system runs. nscd asks the resolver
from its own unit, so the deny list does not apply to the question. The
resolver may be the stub of systemd-resolved on `127.0.0.53` or a server
on a private address named in `/etc/resolv.conf`. Without the socket of
nscd the process asks the resolver itself and resolves nothing in either
case. Code in the process that sends DNS packets itself, such as Node's
`dns.resolve`, is refused in the same way.

The two processes are outside the [total of the server](#memory). systemd
ends the process for files when it passes 1 GiB, and starts it again. The
request that it served then gets `502`. The worst files that were
[measured](GATE.md#the-translation-process-for-files) took 715 MiB. The
process for lookups has no limit, because its memory depends on the answers of
the internet and was not measured.

### What crosses the boundary

| Path | Contents | Reaches |
| --- | --- | --- |
| `xotero/src/translation/identifier.rs` | `Identifier`, the checked text of a DOI, ISBN, PMID or arXiv id | Nothing |
| `xotero/src/translation/zotero.rs` | The mapping from Zotero's names, the parser of an answer, the items of an export | Nothing |
| `xotero/src/translation/client.rs` | The two processes, their slots, the limits of size and time | The two sockets |
| `xotero/src/handlers/translation.rs` | The statuses and the bodies | HTTP |
| `read_items` in `xotero/src/store/sync.rs` | The cells of the items of an export | PostgreSQL |

- **To the process for lookups.** `Identifier::parse` is the only way to
  make an `Identifier`, and the function that sends a lookup takes an
  `Identifier`. No form of an identifier can spell a URL, a host name or an
  IP address, so the translation server never gets an address from a
  client. The forms are also the ones in which the pinned translation
  server reads the same identifier out of the text.
- **To the process for files.** A conversion sends the bytes of the file.
  An export sends the item type, the fields, the creators and the present
  tags of each item, in Zotero's names.
- **From either process.** xotero reads at most the limit of bytes and waits
  at most the time limit. It follows no redirect and takes an answer from
  status 200 only. Of a `500` it reads at most 29 bytes, the length of the
  text that no translator knows the file. `zotero::parse` reads the answer
  into typed structs with a limit on the number of entries, and builds no
  general JSON tree. It maps each name through the tables and checks each
  value with the rules of `item.create` in `sync/schema.rs`. One name that
  the tables lack, or one value above a limit, refuses the whole answer.

A request carries `Content-Type` and the body and no credential. xotero
opens a new connection for each request to a translation process.

### The mapping from Zotero's names

[ADR 1003](adr/1003-own-item-schema.md) keeps xotero's list of types and
fields apart from Zotero's and asks for a mapping. `zotero.rs` holds it as
four tables, written by hand.

- `ITEM_TYPES` maps each of Zotero's item types to one of the 14 types.
- `FIELDS` maps a Zotero field to a field of xotero, and `DROPPED` lists the
  Zotero fields that have none. The answer names a field with the text of
  this table, so no text of the translation server gets into
  [`dropped`](API.md#items-of-an-answer).
- `ROLES` maps each creator type to one of the four roles.
- `SHAPES` gives, for each of the 14 types, the Zotero type that an export
  sends, the creator type of an author, and the Zotero name of each field
  that this Zotero type has.

The tables cover version 44 of Zotero's schema, which the pinned
translation server brings. Nothing in the repository compares the tables
with that schema. When the pin moves, a new name of the schema refuses the
answers that hold it until the tables follow. The text of the `500` can
change too, and `nixos-translation` then fails.

An export needs the name of the type, because the pinned RIS translator
ignores a base name such as `publisher` on a thesis. A field that the Zotero
type lacks is left out, which is how an export leaves out a field that the
type of the item does not use.

### Slots

`Translation` in `client.rs` holds one set of turns with two slots for each
process. `admit` waits for the slot that the kind of work needs and hands
the handler a `LookupSlot` or a `FilesSlot`. Only these types have the
methods that send a request, so no request leaves without a slot, and an
identifier cannot go to the process for files.

A request takes its slot after its credential is checked, and before it
takes [memory](#memory) and its body is read. Waiting requests take turns by
account, in the order of arrival within an account, as writes of a library
do. A request that waits holds neither its body nor memory. After the acquire
timeout it gets 503 with `Retry-After: 1`. Without a translation process
there is no slot to wait for, and the handler answers 503 after it has read
the request. The slot goes back when the
answer is read or refused, and when the time limit ends the request. The
translation server may still work on a request whose time is up. The number
of waiting requests has no limit.

An export is a `POST` under a library and is still no write. The
middleware does not admit it to the write queue, so an export does not hold
up the commands of its account.

## Attachments

Bytes live in the bucket. The client sends them there with a signed form and
reads them from there with a signed URL, so no file passes through xotero.
[ADR 1004](adr/1004-files-in-the-bucket.md) gives the reasons,
[API.md](API.md#files-of-a-library) holds the wire contract, and
[the model](../spec/uploads.qnt) holds the rules that keep an object alive
while something names it.

### Tables

| Table | Key | Other columns |
| --- | --- | --- |
| `uploads` | `id` | `expires_at`, `size`, `account_id`, `library_id`, `finished`, `sha256` |
| `files` | `library_id`, `attachment_id` | `size`, `missing`, `sha256`, `content_type` |
| `file_text` | `library_id`, `attachment_id` | `sha256`, `words` |
| `blob_retirements` | `blob_key` | `not_before`, or `mark` and `quiet_until` |

- `sha256` is the SHA-256 of the bytes as 64 lowercase hexadecimal digits.
  It is the key of the object in the bucket and the `blob_key` of the queue.
  No library is part of it, so every library of the deployment that holds
  the same bytes names the same object. A library gets those bytes only from
  its own file rows or from an upload into it
  ([ADR 1010](adr/1010-a-library-gets-files-only-from-itself.md)).
- A row of `uploads` is one signed form. `finished` is false from the
  request for the form and true once `finish` has compared the object.
  `expires_at` is the end of the form before that and the end of the 7 days
  after it. The row belongs to an account and a library and has no foreign
  key, so writing it locks no other row. When its library is deleted, no
  command can use it, and the cleanup removes it when it expires.
- A row of `files` is the file of one attachment. The command
  `attachment.set_file` writes it together with the cell `file`, which
  holds the filename for the feed. `content_type` is what the command
  named, and the download chooses the type it serves from it.
- `missing` marks a file whose object a restore lost. A marked row is no
  reference to the object and makes no file present. Only `xotero restored`
  sets it. The command clears it when the object is back, and so does a
  command of a client that sets the file of that attachment.
- `files` references `library` without a cascade, so a library with file
  rows cannot be deleted before its rows are removed and their keys queued.
  `file_text` references `files` with a cascade.
- `file_text.words` is the `tsvector` of the text that a client extracted.
  The text itself is not stored.
- `uploads_sha256_idx` and `files_sha256_idx` find the rows that name a
  key. `uploads_expires_at_idx` serves the cleanup, and
  `file_text_library_id_words_idx` is the GIN index of the search. It holds
  the library and the words, and the library needs the operator class of
  the extension `btree_gin`.

### Times

| Time | Value |
| --- | --- |
| A form can start a POST | 300 seconds |
| `finish` answers after the form has expired | 3,300 seconds |
| Margin for clocks | 60 seconds |
| A finished upload is kept | 7 days |
| A queued key waits | 3,660 seconds: the three above |
| A download URL | 300 seconds |
| A signed delete, and the quiet time of its mark | 10 seconds, 50 seconds |

All of them use the clock of the database. `storage_policy.max_issued_presign_ttl`
can lengthen the wait of a queued key and stays 0, because a download URL
lives 300 seconds.

The bucket does not end a POST that keeps sending.
[UPSTREAM.md](UPSTREAM.md#how-long-rustfs-lets-a-post-run) has the rules of
RustFS. The bound is therefore the one of `finish`: 3,600 seconds after the
request for the form, the server attaches nothing that the form uploads. The
wait of a queued key is this bound and the margin. An object that arrives
later is found by [the collector](#objects-that-arrive-late).

The bound also says how slow a line may be. A file of the largest size,
4 GiB less one byte, needs 1.2 MB a second, which is 9.5 Mbit/s. A file of
100 MiB needs 29 KB a second, and one of 20 MiB 5.8 KB. Below 5 KB a second
Chromium reports so little progress that the client takes the post for dead.
[GATE.md](GATE.md#1207-how-long-an-upload-can-live) has the runs.

### Life of an upload

1. `POST …/uploads` takes the expiry of the form, 300 seconds from the clock
   of the server. Then one transaction reads the permission, locks the key
   and decides. If a file row of this library that is not marked missing
   names the key, the answer is `present` and nothing is written. If the
   queue holds the key with a mark whose quiet time has not passed, the
   answer is 503 with the seconds that are left. Otherwise the transaction
   removes the queue row of the key and inserts the upload row with that
   expiry. After the commit the server signs the form with the ID of the row.
   The bucket is not asked.
2. The client posts to the bucket. The form fixes the key, the exact size
   and `x-amz-checksum-sha256`. It also fixes `x-amz-meta-xotero-database`,
   the id of the database, and `x-amz-meta-xotero-upload`, the ID of the
   upload. The bucket stores both with the object, so the object names the
   last upload that wrote it.
3. `POST …/uploads/<upload>/finish` reads the row of this account and
   library. With no transaction open it sends one `HEAD` and compares the
   size, the SHA-256 and the upload that the object names. An object that
   another upload wrote last, also one that another library uses, is
   `not_uploaded`. Then one statement sets `finished` and moves
   `expires_at` to the later of the old cutoff and 7 days from now, if the
   row is still unfinished and within its body time. The row is a reference
   from before the `HEAD` until after the write, so the collector cannot
   have deleted the object in between. A repeated `finish` of a finished
   row gives its expiry again and sends no `HEAD`, so a later post of
   another upload does not take it back.
4. The command arrives in a request for commands.

An unfinished row can be finished until 3,300 seconds after its form
expired. The cleanup removes it 60 seconds later, and a finished row when
its 7 days are over. The cleanup runs at startup and every 60 seconds. It
deletes no object. It queues the key of each row it removes.

### A file command in the request for commands

Under the lock of the library row, and only when a command of the request
sets a file or purges a record:

1. The transaction reads the file rows of the attachments that those
   commands name, and of every record below a record that they purge. Nobody
   else changes them while the library is locked.
2. It locks the keys that the commands name and the keys of those rows, in
   the order of their lock IDs.
3. It reads which of the named keys a file row of another attachment of
   this library holds, not marked missing, and the finished uploads of this
   account and this library for those keys that have not expired.

`decide` then applies `attachment.set_file` when the key is held by a file
row of this library, or by a ready upload, which it uses up. A later command
of the request sees the row that an earlier one wrote. With neither, the result is
`file_missing`. A stale base is decided before that, so of two commands
that set different files on one attachment with the same base the second
is `conflict` and keeps its upload. An equal value under another version is
`applied` as for every cell, unless the row is marked missing.

The writes go with the cells: the file rows, the removal of a text whose
file changed, the removal of the used uploads and of the file rows of
purged attachments, and a queue row for each key that lost a file row.

An upload of another account or of another library is in neither read, and
`finish` answers 404 for it. Neither read holds a file row of another
library. No path writes a file row from any of them.

### Locks

A transaction takes the library row first, then keys, then rows of uploads
and of the queue.

| Transaction | Locks, in order |
| --- | --- |
| Request for commands | The library row, the keys, the rows it writes |
| `POST …/uploads` | The key, the queue row |
| `finish` | The upload row |
| Cleanup of uploads | The keys, the upload rows it deletes, the queue rows |
| Collector | The key, the queue row |
| Deleting a group | The library row, the keys of its file rows |
| `PUT …/text` | The file row, shared |
| Exchange of an authorization code | The user row (`FOR KEY SHARE`), the code row |

`FOR KEY SHARE` makes the exchange and the disabling of the account wait for
each other. It conflicts with no login and no new password. A new password and
a disabling delete the codes of the account. A new password waits for the
exchange at the code row, and a disabling already at the user row.

The key lock is a PostgreSQL advisory lock on a hash of the key. Every
transaction that adds or removes a reference to a key, or changes its queue
row, holds it. The cleanup reads its candidates without a lock, locks their
keys and then deletes the rows that are still past their cutoff, so no
transaction holds an upload row while it waits for a key.

A deletion of a group holds one lock for each of its different files, at most
5,000 (`MAX_FILES_DELETED`). All transactions of a PostgreSQL server share one table
of locks. With default settings (`max_connections` 100 and
`max_locks_per_transaction` 64) the table held 12,854 advisory locks in
PostgreSQL 16, 13,007 in 17 and 14,874 in 18. Two deletions at the limit fit beside other
requests, and a test runs them on a PostgreSQL with default settings. Three at
the same moment do not fit. They fail with `500` and delete nothing, and another
request that needs a lock at that moment can fail too. A larger
`max_locks_per_transaction` makes room for more.

### The collector

Every object is deleted through `blob_retirements`. A key is queued when a
file row that named it is removed, also while another row still names it,
and when the cleanup removes an upload row. A queued key waits 3,660
seconds. An upload whose form was signed before the key was queued is over by
then, and storage is freed about an hour after the last reference goes.

The collector takes a queued key whose wait has passed. In one transaction
it locks the key and checks again whether a file row that is not marked
missing, or any upload row, names it. A key that is named loses its queue
row. This is how one object serves several libraries: it goes only when no
library and no upload names it. Otherwise the collector signs a `DELETE`
URL that the bucket refuses after 10 seconds, and commits a mark on the row
with a token from a sequence and a quiet time 50 seconds after the signing:
the 10 seconds, 5 for a lock wait in the bucket, 30 for a drive operation
and 5 for a difference between the clocks. Only after the commit does the
collector send the delete, holding no lock. An answer changes the row only
while the row carries the token of that send. `deleted` or `no such key`
removes the row, a refusal queues the key again for 60 seconds later, and
no answer or any other answer leaves the mark. A marked key is taken again
once its quiet time has passed, and the new mark's quiet time is never
earlier than the old one. Several runs can overlap.

Nothing is deleted from a bucket with a
[foreign mark](#the-mark-in-the-bucket). A run reads the mark before its first
delete, and again before a delete when the last read began 10 seconds ago or
earlier. It checks the age of that read once it holds the lock of the key and
before it changes the row. At a foreign mark the run ends its deletes and
leaves the rest of the queue as it is. If the bucket does not give the mark, the run
also ends its deletes, and exits with status 1. The deletes go on in the first run that
finds the mark of this database again. They also go on when the bucket has no mark,
or a mark of this database that is ahead of it.

A take-over between the read of the mark and a delete is not noticed. The
bucket has no delete that depends on another object, so a read for each key
would shorten that time and not end it. A delete is signed less than 10 seconds
after the read began, and it has ended 50 seconds after the signing. No delete
of an object therefore takes effect later than 60 seconds after a take-over.
A server of this database that still runs does not lengthen that time, because
the bucket [refuses its mark](#the-mark-in-the-bucket).
Before the delete, the collector ends the unfinished multipart uploads of the
key. xotero starts none, and another tool can lose one until the timeout of
that delete has passed.

An upload takes the row in the same way. No delete can take effect after the
quiet time, so `POST …/uploads` treats a mark whose quiet time has passed like
a queued key and issues the form. The key is therefore refused for at most 51
seconds, whether or not the collector runs again. An answer that arrives later
finds no row with its token and changes nothing.

### Objects that arrive late

A POST can end after its upload is over, after the collector has deleted the
key, or after a restore. The object then lies in the bucket and no row names
it. After the deletes, each run of the collector therefore lists the bucket.
It takes the keys that no file row, no upload row and no queue row names. A
file row that is marked missing counts as a name here, so the collector leaves
an object alone that an operator copied back. For each key that is left, the
collector sends a `HEAD`. If the object carries the id of this database, the
collector queues the key, and it goes like any other queued key.

An object with another id or without one stays. A new database beside an old
bucket therefore deletes nothing that it did not write. Each run asks for the
head of such an object again. If the mark in the bucket is
[ahead of the database](#the-mark-in-the-bucket), the collector does not look
and warns, because the objects that the database does not know may be the files
of its own later days. It does the same when the bucket has no mark, the mark of
another database or a mark that cannot be read, and the warning says which of them it
met. At a foreign mark the warning also says that nothing is deleted, how many keys
wait and which command ends it. A server leaves its own mark only in a bucket without
one, and the collector then looks again. Without `xotero restored` after such a
restore, the files that are newer than the backup go an hour later.

If two installations share a bucket, only the one that the mark names deletes. It
deletes an object that both have when its own database no longer uses it, and the
other installation then lacks the file. The warning about a foreign mark says so.
Uploads do not depend on the mark. An upload to a key that the bucket has writes the
same bytes again, and the object then carries the id of the last database and of the
last upload that wrote it. The collector of the other one does not find such an object when it
looks for late ones.

The insert into the queue takes no lock on the key. If a request names the key
at the same time, the collector finds the name under the lock before it
deletes.

### The mark in the bucket

The server leaves the object `xotero-mark` in the bucket. It is JSON with
three keys. `database` is `instance.id`, which a dump keeps. `number` says how
far the database had come, and `instance.bucket_mark` holds the same number in
the database. `served_ms` is the time when a running server last wrote the
object. [ADR
1008](adr/1008-restore-across-database-bucket-and-clients.md#the-mark-in-the-bucket)
gives the reasons and the measurements.

- Before the server opens its listener, it reads the object. If the object
  names this database and a `number` above `instance.bucket_mark`, the
  database is behind its bucket. The server exits with status 78 and names
  `xotero restored`. The NixOS module does not restart it after status 78.
- If the object names another database or cannot be read, the mark is foreign.
  The server warns, serves and leaves that mark alone, because the numbers of two
  databases cannot be compared. Only [`xotero restored`](#xotero-restored) with
  `--take-over-bucket` replaces it. Until then [the collector](#the-collector)
  deletes nothing, and the queue grows.
- Every 60 seconds, and once more at a clean stop, the server reads the object
  again before it writes. It warns when it meets a foreign mark, and again only
  when the foreign mark names another database than before. When the foreign
  mark is gone, the server goes on as at a start.
- The server writes only over what it read. Its `PUT` carries `If-Match` with
  the `ETag` of the object that it read, or `If-None-Match: *` when it read
  none. The bucket answers `412` when the object has changed since that read. A
  server whose bucket was taken over therefore never writes its mark back, also
  when the take-over falls between its read and its write. After `412` the
  server warns and leaves the object alone. If it goes on running, it reads the
  object again 5 seconds later as at a start.
  [UPSTREAM.md](UPSTREAM.md#conditional-writes-in-rustfs) says what the pinned
  RustFS does with the two conditions. `xotero restored` writes without a
  condition, with or without `--take-over-bucket`. It therefore also replaces a
  mark that changed after the command had read it.
- If the mark is not foreign, the server looks
  whether the database changed. If it did, the server adds 1 to
  `instance.bucket_mark`, commits, and then writes the object. The object
  therefore never names a number that the database does not have. The commit
  waits for the disk also where PostgreSQL runs with `synchronous_commit=off`.
- If the database did not change, the server writes the object with the same
  number and a new `served_ms`, and writes nothing to the database. A server
  that was idle can sign an upload form and be killed before the next mark, so
  `served_ms` has to stay fresh while nothing changes.
- The look is `pg_current_snapshot()`, which writes nothing. Each transaction
  that writes in any database of the PostgreSQL cluster changes the answer.
- If the bucket cannot be reached at the start or does not exist, the server
  warns, serves, and tries again every 5 seconds. The warning names a bucket
  that does not exist. It writes no mark until it has read the old
  one. If it then finds the database behind, it exits with status 78.
- If the bucket has no mark and the database has counted one, the server
  warns, serves and leaves a mark.
- The collector cannot take the mark for a file. The queue accepts only keys
  of 64 hexadecimal digits, and `xotero restored` skips the mark when it lists
  the bucket.

The server does not notice a restore in these cases:

- The bucket was restored too, with a mark that is not newer than the
  database.
- The bucket has no mark, or a foreign one. The server only warns. A new
  database beside a used bucket has no mark of its own until
  `xotero restored --take-over-bucket` has run.
- The server was killed less than 60 seconds after the first change since the
  backup, so no mark followed that change.

### `xotero restored`

The command takes the startup lock, which a server, `init` and `migrate` hold
while they run. It also takes a second advisory lock that each collector
shares. If it does not get both, it exits with status 1 and changes nothing.
Then it works in this order:

1. It reads the mark. If the mark names another database or cannot be read, the
   command prints that, the id of this database and the number of keys that wait
   for their delete, and stops before it changes anything. Step 5 would otherwise
   queue the files of another installation. No question confirms this, only the flag
   `--take-over-bucket`. With the flag the command says that the files of the other
   installation will be deleted. A bucket without a mark does not stop the command,
   because the operator leaves the mark out when copying objects into a new bucket.
   The command then says that it cannot tell whether another installation uses the
   bucket.

   Then the command asks its questions about late uploads and passwords.
   The time that it names is 3,720 seconds after `served_ms`: the wait of a
   queued key and the 60 seconds between two marks. Every delete that a
   collector sent while the server ran has ended by then, and so have the
   uploads that a client can still finish. An object that arrives even later is
   found by [the collector](#objects-that-arrive-late). If the bucket refused the
   last marks of the server, `served_ms` is older, and the time that the command
   names is too early by as much. The question does not cover a delete of a
   collector that ran after the server had stopped, so the
   [README](../README.md#restore-a-backup) has the operator wait one minute.
2. It writes a mark whose number is one above the number of the database and
   of the old mark. From here on the server refuses to start.
3. It deletes the rows of `uploads` and queues every key of
   `blob_retirements` anew.
4. It compares each file with the bucket and sets or clears `files.missing`.
   If the size is right and the stored SHA-256 is absent or another one, the
   command reads the object and hashes it. A copy made with another tool can
   have no SHA-256, or one that was computed from the hashes of its parts. A
   read ends with an error after 60 seconds without data. Any error of the
   bucket ends the command, so an object that could not be read does not count
   as missing.
5. It lists the bucket and queues each key that no file names. It prints and
   leaves alone every other object, because xotero did not write it.
6. It ends the sessions, API keys, invitations, authorization codes and
   remembered devices. An order to delete the copy on a device stays.
7. It prints the accounts, the administrators, the disabled accounts, the
   groups with their members, and the time of the last change that the
   database records. The database does not know when its backup was made.
8. It writes a new epoch and the number of step 2 in one statement.

Step 4 reads 256 files at a time and sends at most 16 requests at once. Step 5
reads 1,000 keys at a time. The memory of the command therefore does not grow
with the bucket.

A command that was killed can be run again and ends in the same state. Each
step computes its result from what the database and the bucket hold, and
until step 8 the server refuses to start.

On NixOS, `xotero-restored` runs the command in a transient unit with the
settings, the user and the credentials of `xotero.service`.

### Download

`GET …/files/<attachment>` reads the file row and signs a `GET` for 300
seconds with three response parameters: `response-content-disposition` is
`attachment`, `response-cache-control` is `no-store`, and
`response-content-type` is the type of the row if a fixed list holds it and
`application/octet-stream` if not. The server keeps no signed URL. The
wait of a queued key is longer than the life of a URL, so a URL never
outlives its object.

### Text and search

`PUT …/text` reads the file row with a shared lock, refuses another digest
than the request names, and stores `to_tsvector('simple', text)`. A command
that changes the file waits for that lock and deletes the text afterwards.
Three bounds end a request, and
[GATE.md](GATE.md#1114-the-index-of-the-text-of-a-file) holds the
measurement behind each:

| Bound | Answer | What sets it |
| --- | --- | --- |
| A body of 1 MiB | `413` | The memory of the PostgreSQL backend that parses the text. The worst shape found takes 75 MiB for 1 MiB of text and 150 MiB for 2 MiB. The bound is 128 MiB, the figure that the gate allows the worst request of the server, taken here for a backend too |
| About 1 MiB of distinct words | `422` with `too_many_words` | PostgreSQL refuses a larger `tsvector` with SQLSTATE 54000 |
| 5 seconds for the statement | `422` with `text_too_slow` | The parser of PostgreSQL takes the square of the length of a run of words that `_` joins. No limit on the size bounds that, so the transaction sets `statement_timeout` for this statement, never above the one of the pool, and reads SQLSTATE 57014 as the refusal |

The slowest text of 1 MiB whose time grows in proportion took 0.7 seconds,
with the merge of the pending list of the index, so 5 seconds is seven
times that. The route holds the shared lock on the file row while
PostgreSQL parses. A command that changes this file therefore waits up to
5 seconds, and it holds the lock of its library while it waits.

The search runs `websearch_to_tsquery('simple', q)`. `simple` splits
words, folds ASCII case and stems nothing. Where a word ends depends on the
locale of the database: with the locale `C` every character above ASCII
counts as a letter, so a no-break space or a full-width comma joins two
words. The GIN index holds the library and the words, so it returns rows of
the searched library alone. A search for a word reads no stored words. A
phrase reads the stored words of the rows of that library that hold its
words, to compare positions. With 100,000 texts in 10 libraries a word that
every text has took 1.9 ms, and a phrase that no text has, of two words
that every text has, took 113 ms. An index on the words alone took 105 ms
and 1,435 ms, and a table of the one library 10.9 ms and 104 ms. The index
costs an insert of 48 KiB of text 0.6 ms of 7.2 ms and 5 percent more
write-ahead log.
[GATE.md](GATE.md#the-index-on-the-library-and-the-words) holds the
figures.

### Requests to the bucket

`xotero/src/s3/sign.rs` signs everything with AWS signature version 4, and
`xotero/src/s3.rs` sends the requests with reqwest. Two things carry a signature:

- A URL, for a method, a key, a query and the headers that the request has to
  send. The server uses such URLs itself for its `HEAD`, its listings, the mark
  and the abort of a multipart upload. A client gets one for a download, and the
  collector sends one for a delete.
- The policy of an upload form.

A URL that the server uses at once is valid for 15 minutes, so that the clock of
the bucket may be wrong by as much. A URL with its signature works for anyone who
reads it, so an error of the bucket is logged without its URL, and a redirect of
the bucket is followed without a `Referer`.
[GATE.md](GATE.md#1403-the-s3-client-and-sqlx-09) compares this with the crates
that could do it.

### What xotero asks of a bucket

Only the pinned RustFS is tested. Another S3 server can hold the files if
it does all of this:

| xotero does | The bucket must |
| --- | --- |
| Signs a POST policy with `key`, `content-length-range` with one value for both ends, `x-amz-checksum-sha256`, `x-amz-meta-xotero-database`, `x-amz-meta-xotero-upload` and `success_action_status` | Refuse a form whose key, size, checksum or upload field differs from the policy, and a form without the checksum field or the upload field. Store the fields `x-amz-meta-xotero-database` and `x-amz-meta-xotero-upload` with the object and return them on `HEAD` |
| Lets a second upload post the same bytes to a key that the bucket holds | Store a post that it takes over the object, with the fields of that post. Leave the bytes and the fields of the earlier post as they were when it refuses a post |
| Lets a page on another origin post the bytes and read a file | Answer the CORS preflight `OPTIONS` of a `POST`, and allow the origin of the page in every answer to a `POST` and a `GET`. The browser client watches the progress of a post, so the browser always asks first |
| Lets the client post the bytes | Compute the SHA-256 of the bytes, refuse bytes that differ from the field, and store nothing when it refuses |
| Lets a post begin until the policy expires | Refuse a post that begins later, and finish one that began in time. It need not end a slow post |
| Signs the URL of each of its own requests | Accept a signature of version 4 in the query, also for a listing and a `PUT` |
| Sends `HEAD` with `x-amz-checksum-mode: ENABLED` | Answer with `Content-Length`, `x-amz-checksum-sha256` and `x-amz-meta-xotero-upload` of the stored object, all three from the same post |
| Signs a `GET` URL with `response-content-disposition`, `response-content-type` and `response-cache-control` | Send these three headers as signed, and serve ranges |
| Signs a `DELETE` URL for 10 seconds | Refuse it after that, finish an accepted delete within 35 seconds, and answer `NoSuchKey` or success for a key that is gone |
| Lists and aborts multipart uploads of a key before a delete | Support `ListMultipartUploads` with a prefix |
| Writes [its mark](#the-mark-in-the-bucket) with `If-Match` and the `ETag` that its `GET` returned, or with `If-None-Match: *` after a `GET` that found no object | Return the `ETag` of an object on `GET`. Answer such a `PUT` with `412` and store nothing when the object has another `ETag`, or when the key has an object. Of two such writes at once, store one |

A bucket that stores an object under a form whose checksum it did not check
breaks the first promise of [ADR 1004](adr/1004-files-in-the-bucket.md):
then `finish` still refuses the upload, because the `HEAD` returns no
matching checksum, but a wrong object lies under the key of another file.
A bucket that drops or mixes up `x-amz-meta-xotero-upload` makes every
`finish` answer `409`, or lets an upload finish that did not post. A bucket
that changes the field on a post that it refuses lets an upload finish on the
bytes of another one. A bucket that ignores the two conditions lets a running
server write its mark over a take-over. The server writes no mark over an
object whose `GET` returned no `ETag`.
RustFS allows an origin only after `RUSTFS_CORS_ALLOWED_ORIGINS` names it.
The pinned RustFS refuses an empty file in a form, which is why a file has
at least one byte. [TESTING.md](TESTING.md#testing-another-bucket) says how
an operator runs the bucket tests against another server.

## Client

`client/` holds a TypeScript package that Vite builds into static files. The
flake output `xotero-client` contains them. The package has the types of the API, a
local database, the sync that fills the database and sends the edits of the user, and the
[page](#the-page) around them. A user signs in there and works with the
[entries of a library](#the-library), with and without a connection. The last part of this
chapter says [what is missing](#what-the-client-does-not-do-yet).

### Types from the server

`client/src/api/generated.ts` is generated from the server's own code and is
committed. After a change of the API, write it again:

```sh
cargo test -p xotero write_the_types_of_the_client -- --ignored
```

The parts of the file come from these places:

| Part | Source |
| --- | --- |
| Routes, their method, path and body limit | `ROUTES` in `http/routes.rs` |
| Which routes the client calls, with their request and answer | `call` in `contract.rs`. It matches every route, so a new route does not compile without a line there |
| Bodies, answers and results of a command | the structs that the handlers read and write |
| Error codes | the enum `Problem` in `error.rs` |
| Fields of a record and the form of their values | `schema::fields`, which the parser reads too |
| Names of the commands | `parse::COMMANDS`. The parser refuses any other name |
| Keys of each command | `keys` in `contract.rs` |
| Limits | the constants that the server enforces |

The crate `ts-rs` turns the structs into TypeScript. It is a dependency of the
tests only, so the server binary does not contain it.

The server parses the keys of a command by hand, and it writes a page of changes
and the text of a note as text. Tests in `contract.rs` tie the types to that code.
They send each generated command through the parser, leave out each key, and add
each key that the parser knows from another command. They also read a page, the text of
a note, a stored file and a found item into the generated shapes, which refuse an
unknown key.

An id, a digest, a token, a time and a change number each have a type of their
own. TypeScript refuses a record id where a command id belongs. The version of a
cell is the id of the command that wrote it, so it is no number.

### A call

`call` in `client/src/api/call.ts` takes the server, the name of a route, its
parameters, its body and, for a change of a group, the version of the group. It
sends the version as `If-Match`, the header `Xotero-Client`, and the access
token on the routes that need a credential. It sends no cookie, follows no
redirect and reads no HTTP cache. It neither retries nor keeps state.

It returns the answer with its headers, or one of three failures:

- `refused`: the server or a proxy answered with an error status. The failure has
  the status, the error code if the client knows it, the message of an account
  route, and the seconds of `Retry-After`.
- `unreadable`: the status is a success and the answer is not what the route sends,
  as from the sign-in page of a network. The body is not JSON, the text is not
  `text/plain`, or a route without a body answers with a status other than `204`.
- `unanswered`: no whole answer arrived. The server may have applied the request.

`call` trusts the shape of an answer. It does not check the fields.

### Local database

A device keeps the libraries of one account, the edits that the server has not
decided and the texts that it refused in one SQLite database.
`client/src/core/schema.ts` holds the tables. `openDb` in `client/src/core/db.ts`
creates them, or [migrates](#a-change-of-the-local-schema) an older database. It refuses
a database with a newer schema.

All writes go through `change`. It runs a synchronous function in one transaction
and commits. If the function, a constraint or the commit fails, nothing of the
change is left. `change` returns a `Committed` value, which no other function can
make. Code that answers a user or sends a request takes that type, so the compiler
refuses to report an edit as saved before the commit. The database opens with
`synchronous=full`, because SQLite would otherwise not sync the file after a commit.

All reads outside a change go through `look`. Its look sees committed rows and has `commit`, the
number of the last commit of this connection that changed a row. `look` refuses to run inside a
change, whose rows are of no commit yet, and the compiler refuses the look of a change where a
look with `commit` is needed. Before each change begins and after it commits, `change` asks
SQLite how many rows the connection has inserted, updated and deleted so far, which counts the rows
of the tables of FTS5 and those that a trigger writes. `commit` moves when the two counts differ,
so the rows of a change that was rolled back do not move it. A change that changes no row leaves
it: every five seconds the owner looks for bytes that no file needs and mostly finds none. Two
looks with the same `commit` therefore see the same rows.

An edit is one row in `edit` and stays there for the life of the database. The row
has the command, a state and what the server answered. Triggers and checks refuse a
change of the command, a step between two states that does not exist, a sent edit
that is replaced, and the loss of the text of an edit that is waiting, put aside,
expired or refused.

`client/src/core` holds the rules of the sync as synchronous functions on the
database. It touches no network, clock or browser. It is a TypeScript project
without the types of the browser, and the linter refuses `Date` and `Math.random`
in it. Its callers pass the time and the random numbers. `client/src/host` runs
these functions in a browser.

| Module | Purpose |
| --- | --- |
| `core/schema.ts`, `core/db.ts`, `core/ids.ts` | The tables, the transaction and the ids |
| `core/command.ts` | One row for each command, with its record, its cell, its values and the records that it names. The limits of a command and the digest of a purge |
| `core/time.ts` | Ids in the time of the server |
| `core/log.ts` | The edits |
| `core/quote.ts` | A [quotation into a note](#the-pdf-reader): its checks and its edit in one change |
| `core/aside.ts` | When an edit put aside goes again: after its interval, and after an update of the server |
| `core/copy.ts`, `core/view.ts` | The copies of the libraries, and the lists that derive from them |
| `core/upload.ts` | The files that the user chose, from the choice to the text on the server |
| `core/file.ts` | Which bytes the device keeps, and for whom |
| `core/rights.ts` | What the account may do in a library |
| `core/read.ts`, `core/questions.ts`, `core/read/` | The [questions of the screens](#what-a-screen-reads), one file for each |
| `core/question.ts`, `core/scope.ts`, `core/cells.ts`, `core/undecided.ts` | What several questions share: their form and the copy that is shown, the places and the order of a list, the cells of a record with the edits of the device, and the edits that need a decision |
| `core/sync.ts`, `core/session.ts` | The next request, what an answer changes, and the tokens |
| `host/owner.ts`, `host/tab.ts` | The worker that owns the database, and the tab that asks it |
| `host/session.ts` | The refresh of the tokens, a login, the question whether an ended session got an order to delete the copy, and whether the client is too old |
| `host/sync.ts`, `host/send.ts` | When a lane sends, the deletion of the records of a copy that no library shows any more, and one request of a lane |
| `host/room.ts` | Whether the disk is full, and which bytes go from it |
| `host/leave.ts` | The end of an owner: it gives the database up, the user signs out, or an order deletes the copy |
| `host/file.ts` | A file that is attached, opened, unpinned or linked, and whether the device keeps what it adds |
| `host/remote.ts` | What only the server answers: a search in the files, a translation, the members of a group and a change of a group |
| `host/disk.ts`, `host/sqlite.ts` | The files of an account, and SQLite |
| `host/translation.ts` | The reasons why a [lookup, a conversion or an export](#identifiers-files-of-references-and-export) brought nothing |
| `host/text.ts`, `host/pdf.ts` | The text of a PDF. `pdf.ts` is a worker of its own with PDF.js. It also serves the reader |
| `host/book.ts`, `host/desk.ts`, `host/ranges.ts` | A PDF that is open: the tab that asks for pages, the worker that answers, and the reads by range |
| `host/paper.ts`, `host/glyphs.ts`, `host/shipped.ts` | Each use of PDF.js by the reader, the place of each letter, and the fonts and maps of the client |
| `host/builds.ts` | The order in which the device met the builds of the client |
| `host/late.ts` | A [part of the client](#parts-that-load-later) that loads later, and why it did not come |
| `host/trusted.ts` | The addresses from which a worker may start |
| `frame/` | The page: where it is, its notices, its updates, the groups, the changes to decide and the setting of the device |
| `library/` | The screens of a library: its sidebar, its list, the entry beside the list, and the edits that they make |
| `note/` | The text of a note: its parser, its editor, its images and the comparison of two texts |
| `reader/` | The [PDF reader](#the-pdf-reader) and its annotations |
| `ui/` | The button, the menu, the dialog and the notice, in the style of shadcn/ui. `ui/live.ts` has the hooks that read a value of the tab, and `ui/press.ts` knows when the mouse is down. `ui/typing.ts` holds [what a user types](#what-a-user-types) until the device has it. `ui/form.ts` holds what is typed into a dialog until its button saves it. `ui/texts.ts` and `ui/format.ts` have the [words](#words) that several screens use, and `ui/unsaved.ts` says where the text of a save is now, or why it was not saved. `ui/selection.ts` is the selection of rows that the list of entries and the list of annotations share, and `ui/slices.ts` cuts many commands into edits of 200. `ui/late.tsx` shows that a part did not load |
| `sw/` | The service worker |

`client/src/imports.test.ts` holds the table of the imports that each module may have. It also
fails when the imports of code form a cycle, and when the first script holds the screen of a
library, the reader or the editor. An import of a type alone does not count.

The folders of the screens have an order: `ui`, then `note` and `reader`, then `library`, then
`frame`. A module imports from its own folder and from those before it, types included. `note` and
`reader` do not import each other. A new folder of screens gets one row in the table.

### A change of the local schema

`steps` in `client/src/core/schema.ts` lists the SQL of each schema, and the length of the
list is the number of the present one. The database stores its number in `user_version`.
`migrate` runs the missing steps and writes the new number in one transaction. A browser that
dies in the middle leaves the older database, and the next start runs the steps again. An
older build then still opens it.

A step carries over what only the device has: the edits with their texts, the uploads, the
session, the local ids, the epochs and the `life` of the database. A step may drop the copies of
the libraries. The device then loads them from the server again, and shows no records until a
library is loaded.

SQLite cannot change a check constraint, so a step that changes one makes the table again and
copies the rows. `migrate` turns the foreign keys off for the steps, because other tables name
the rows of the table that a step drops. Before the commit it looks for a row that names a
missing one. If it finds one, nothing changes and the client does not start.

The schema has one version so far. The [tests](TESTING.md#the-client-without-a-browser) run a
second one that no build has.

No schema is released, and until the alpha the first step changes in place. A copy of an
earlier build then has the number of the present schema and other tables. `migrate` knows a copy
of the builds before the index of the search by its table `search`, which is no table of FTS5, and
a copy of the builds before `cut` by its table `copy` without that column.
It drops the copies of the libraries of such a copy and makes their tables again, in one
transaction, as a step that drops the copies does. The edits, their texts and the session stay,
and the device loads the libraries again.

`migrate` knows a copy of the builds before [`held`](#what-a-device-holds-for-a-restore) by that
missing table, also when it is one of the two above. It changes the tables of the edits in place,
in the same transaction: it adds the columns `names`, `again` and `second` to `edit`, fills
`names` from the `base` and `to_base` of each command that is no purge and `second` from the second
write of an edit, makes the four triggers of `edit` that `held` changed again, adds the columns
`taken` and `taken_for` to `copy`, and adds `held` and its indexes with a row for each applied edit that still has its text. The `names` of a purge are the
ids of the earlier edits of the records that it marks, so that it waits behind those that go again.
An applied edit of one cell that was applied under its own id on another such edit of the device
takes the place of that edit in `held`, as an answer does in [`apply`](#what-a-device-holds-for-a-restore):
it keeps the base and the names of the first edit of the chain, and only it goes again. The copies stay, and the
edits of the outbox go out at the next list. The rows of `entry`, `member` and `search` can differ from
what the present reader shows: the earlier build kept the tag of a waiting edit that a later rename had
covered. So the transaction also writes the key `lists due` into `meta`. `openDb` then computes the rows
of every record that an edit writes again and deletes the key, in one transaction, before any screen
reads them. A browser that ends in between leaves the key for the next start.
SQLite adds a column at the end of the line of the
last one, so `schema.ts` writes the three columns of `edit` and the two of `copy` there, and the copy then has the text of the
present schema. `migrate` knows no other earlier copy.

### The log of edits

[API.md](API.md#the-outbox) says what a client may do with an edit.
`core/log.ts` does it, and each edit is in one of these states:

| State | Meaning | Its text |
| --- | --- | --- |
| `waiting` | It is in the outbox, sent or not, or [goes again](#after-a-restore) after a restore | Stays |
| `aside` | It failed alone, or it builds on one that did | Stays |
| `applied` | The server has it | Stays until the copy on the screen covers it. What [goes again](#what-a-device-holds-for-a-restore) after a restore is held apart |
| `expired` | The server no longer decides it | Stays |
| `refused` | The server refused it, or this device did | Stays |
| `replaced` | A later edit took its place before it was sent | Goes |
| `dismissed` | The user gave it up | Goes |

The id and the state stay for the life of the database. A tab that repeats an edit
hears what became of it, and nothing is stored twice.

One save is one transaction. An item that is created with three tags is stored as a
whole or not at all. An edit that breaks a rule of the server is not stored, and the
save names the rule. Text with half of a surrogate pair counts as such an edit,
because the server would answer the whole request with `400`.

The device refuses an edit by itself when it knows of the conflict: the base is not
the last waiting edit of the cell, the base was replaced or put aside, or a purge that
takes the record waits. A [rename of a tag](API.md#renaming-a-tag) or a move of its colour
sets two cells, and the device judges each of its two bases in this way against its own
cell. The text is then kept as for any other conflict. The device also refuses the text of
a note whose base was refused. Any other edit on a refused base goes to the server, which
answers.

The table `need` names the edits without an outcome that a new edit builds on: its base,
the versions that a purge names, and the creations of the records in the command. When
an edit goes aside, all waiting edits that need it go with it. An edit that takes the place
of another one gets rows of its own, because it can name another parent. The edit also keeps
every version that it names, in a column that does not change, so that its rows in `need` can
be made again [after a restore](#after-a-restore). A purge has no other place for them: its
digest is a hash.

Only an edit of one cell takes the place of an unsent one, and only such an edit is replaced.
A rename is neither: it writes its two cells, its row names the cell of the old name, and the
last waiting edit of a cell is the newest one that is unsent and sets the cell on a base, before
any other. So an edit of a cell after an unsent rename builds on the rename, and the unsent edit
under the rename stays. The unique index `edit_unsent` allows one unsent edit of a cell on each
base, which is two or more for a cell under and over a rename.

A draft of a purge names the cells of its record as the user saw them, and in `below` the
cells of each record below it. `core/command.ts` makes the digest of all of them, and the
purge builds on every waiting edit whose version it names in either. The edit writes the
cell `purged` of its own record and of each record in `below`, so every list hides the whole
family when the edit is stored and not when the page with the tombstones arrives. The stored
command holds the digest and not the records. When the state of an edit changes, the device
computes the rows of every record that the edit writes again. So the records below are back
in the lists when the server refuses the purge, when the user gives it up, and when the purge is
put aside, unless it [goes again](#after-a-restore) after a restore. Such a purge hides the whole
family while it waits, also aside, because the server had applied it, and its answer hides the
records below as it hides its own record.

An edit becomes `applied` through its own outcome, through a page that names it as the
version of a cell, or through a later edit of one cell that has it as its base and wrote. A rename
also writes a cell that holds its value under another version than the rename names, so it proves
nothing of the edits that it names. The base is the one of the command that went out: an edit that
went again in the place of earlier ones names the base of the first of them, which its answer proves,
and not the one that its user saw, which the column `base` keeps. A rename that a page or a later edit proves gives up its text and
its values at once when the newest copy is on the screen: the page holds one of its cells and no number
of the other, so both show the copy, and the other can be older than the rename. Only the outcome of
the rename puts its values over such a copy. While the newest copy still loads, a proved rename
[keeps both values](#the-screen-while-the-second-copy-loads) until that copy is on the screen. Its row in
[`held`](#what-a-device-holds-for-a-restore) stays. Nothing else proves an
edit: not a record that a page shows and not an applied edit of the record. Two devices can make
the same id for a record, as [a copy into another library](#the-library) does, so the record does
not say whose creation the server applied. A creation is proved by its own entry, the one that holds
`purged`, or by a later edit on its version. A proof through a later edit does not tell the
number, so the column stays empty until a page or a late answer names it.

An applied edit gives up its text once the newest copy is on the screen and has a value for
every cell of the edit, each at the number of the edit or a higher one. A purge of the record
or a newer epoch on the screen ends the text too, and so does the loss of the library. This ends
what the screens show and not what goes again after a restore.

#### What a device holds for a restore

The table `held` has a row for each edit of the device that the server applied. The row holds
the command as it went out, the values of its cells, the rank of the epoch in which the server
applied it, the version that its last outcome named, the time in the id of the edit, and the versions that the edit named: its base,
`to_base`, and for a purge every version of its digest, those of the records below included. `apply` writes the row in the
transaction of the outcome or of the proof. Nothing that reads the copy changes it: `prune`, a
purge of the record, a newer copy and the loss of the library leave it alone.

A row ends in three ways:

- 90 days after the time in the id of its edit, by the time of its own library: at the first `200`
  of that library to a request for commands, for changes or for the text of a note whose `Date` is
  90 days or more after the time of the edit. The device ends the rows after it has read that
  answer, in the same transaction, so a row that the answer or its page writes again ends too: a
  page can prove an edit that the restored server answered `expired`. The edit no longer goes again. A value that it still
  shows over the copy stays until the copy covers its cell, as above. The end is for good, so no
  other clock decides it: not the clock of the device, not a correction that the device learned
  earlier, and not the time of another library. A list of the libraries carries no such time, so
  an edit of an older epoch goes again at a new epoch whatever its age, and the restored server
  answers `expired` when it is too old.
- When a later edit of the device takes its place: an edit of the same one cell that went out on it
  as its base and is applied with its own id as the version. The row of the later edit takes the base and
  the versions of the first, and stands for both, as an edit that replaces an unsent one does. The
  edit whose place it took stays `applied` in the log, which the screen reads after a restore.
- When its edit went again and the restored server refused it or it expired, or the user gave it
  up. A refused or expired text is then in `kept`, as any such text is. An edit put aside, one that
  went again included, expires on the device at the same answer of its library that ends the 90
  days, because `readyAside` sends no edit of that age. Its value then leaves the screen, or stays
  [until the second copy is shown](#the-screen-while-the-second-copy-loads) when one loads. Before
  that answer comes, `kept` already gives such an edit as `expired` by the clock of the device and
  the correction of its library, the time by which `readyAside` stopped sending it, so the line
  promises no try that will not come.

A row whose edit is applied again stays, with the epoch of that answer. A device therefore keeps
about one row for each cell that it changed in 90 days, with its creations and its purges. A note
that is saved every five seconds for half an hour keeps one row and not 360.

#### After a restore

When the list names a newer epoch, `learnLibraries` first lets each copy on the screen
[take in what the edits of the device show over it](#the-screen-while-the-second-copy-loads). Then it reads
`held` before it ends any text. All of this is in the transaction that begins the second copy.

- In a library that the list names, each row of an older epoch makes its edit wait again. The
  command and the values come from the row. The edit keeps its id and its `seq`, so it goes out
  before every edit that the user made after it. It counts as sent, so no edit takes its place, and
  its row keeps the rank of the epoch in which the server had applied it. The column `again` of the
  edit says that it went again, which the screen and the line of a refusal read.
- Each waiting or aside edit that names the version of such an edit, by the versions that it
  stored, or that edits a record that such an edit creates, gets its row in `need`. So a purge
  waits for the edits whose versions its digest names, also when it was put aside before the
  restore, and goes aside with them when one of them fails alone. An edit of a record whose
  creation waits again goes aside with it.
- Each waiting edit that names an edit put aside, or one that waits behind it, goes aside behind it,
  as a new edit of a record whose creation is put aside does. That holds also for an edit of the
  outbox that did not go again. The transaction reads the log in the order of `seq`, so the wait
  passes down the whole chain. The device can hold an edit as put aside that the server had
  applied: a page proved a purge, and the answer that would have proved the edit of the child that
  the purge names was lost before the edit went aside. Or a page proved a rename, which writes both
  cells, and not the edit before it that added the first name, and the user then added that name
  again offline, on the version of the rename. Without the wait that last edit would go out before
  the rename, the restored server would refuse it, and the item would keep one of the two names.
- For each `attachment.set_file` among them whose bytes the table `file` still names, the same
  transaction writes a row in `upload`: state `commanded`, the edit, the SHA-256, the name and the
  content type of the command, its base, in `first` the time in the id of the edit, and `again` set.
  The row keeps the bytes, as the row of any upload does, so the start of the owner and making room
  pass over them. An answer `applied` or a page that proves the edit moves a row with `again` to
  `checking` and not to `over`, because it proves the edit and not the bytes. So does
  `conflict` for the edit, because the restored cell can hold the same file without its bytes.
  [Files after a restore](#files) says how the row leaves `checking`. `file_missing` makes it upload
  the bytes and make a new edit with the same base, and the 90 days after `first` end that, as for a
  file that the user added. The proof of a new edit that the row makes after such an upload ends the
  row, because the server took the bytes from the upload. `kept`
  stays empty, so once the row is over the bytes stay only while a row of `file_use` needs them.
- The same transaction sets `again` on every other row in `commanded`. Such a row carries an edit
  that left before the new epoch, also a new edit after an upload that the server applied before a
  second restore and whose answer was lost. The second backup can hold that edit while its bucket
  lacks the bytes, so the proof of the edit leads to `checking` too.
- In a library that the list leaves out, the same rows make their edits wait in the lost library,
  before the library is lost and its copy deleted. They are in `kept` as the edits of a library
  that the user no longer reaches, which the device does not send, and the user can copy or give
  them up. When a later list names the same library again, its copy begins and they go out with
  the others. A restore can bring back a database from before the user joined a group, and the
  operator repeats the membership only later. Without this step the first list after the restore
  would end the only copy of what the user wrote in the group.
- In a library that the list leaves out, the same transaction writes these rows in `upload` too,
  before the rows of `file_use` of the lost library go. So the bytes of a file that the user
  attached in the group stay, also when the owner starts again before the library returns, and the
  files that the device downloaded in the group go. `kept` names such a file as one of a library
  that the user no longer reaches, and the user can save it to the disk. Its upload waits with the
  library, because the queue takes only the uploads of an open library.

[API.md](API.md#commands-that-go-again) has what the server answers. An edit on the value of an edit
that went aside is refused on the device, as an edit on any base put aside is.

#### The screen while the second copy loads

Until the second copy is shown, the screen goes on showing what it showed when the device learned the
epoch, and over it only the edits that the user has made since. The owner chose this on 2027-01-01, and
[ADR 1008](adr/1008-restore-across-database-bucket-and-clients.md#commands-that-go-again) has the reasons.

`takeEdits` in `core/view.ts` does this in one step, before any edit waits again. It writes each value
that an edit of the device shows over the copy on the screen into the rows of `cell` of that copy, with
the version that the screen names. Such a row has the number 0, because no server gave it one there. It
keeps the account and the time that the cell had, and a cell that the copy did not have gets the account
of the user and no time. A purge that shows leaves only the cell `purged` of its record. `taken` of the
copy then gets the highest `seq` of the log, and from then on only edits with a higher `seq` stand over
this copy. `taken_for` gets the rank of the new epoch. A copy takes edits in only while its `taken_for` is below
the epoch of the list, so it does so once for each epoch, whatever `held` contains. A second take-in for the
same epoch would write the edits that the user made meanwhile into the copy, and the screen would go on
showing them after the server refused them.

So nothing that the new epoch says about an edit from before it changes the screen, whether the edit
went again or was still in the outbox: not its outcome, not a page that names it, not an interval or the
90 days of an edit put aside, and not the choice of the user to give it up. `taken` is one number for the
copy, and no edit needs a mark that says whether the copy had covered it. An edit that the
user makes meanwhile shows at once. It names the version on the screen as its base, and it waits behind
the edit of that version when that one still waits. When the server refuses it, the screen shows the
value below it again. The device refuses an edit on a text of a note that the server refused, as
[the outbox](API.md#the-outbox) says. Such an edit does not show and is in `kept` at once. The function `shown` applies the rule for the lists, the record, the annotations
and a copy to another library, and the few statements that read `write` themselves, such as the one of
the question `life`, compare `seq` with `taken` too.

The mark that a value waits for the server stays on a value that the copy took in, for as long as its
edit waits. The outcome can name another version than the last outcome of the same edit did, because another
user had set the same value first, before the restore or after it. Each cell on the screen that still names the
version of the last outcome then gets the new one, so that an edit on it names what the server holds. Without an
earlier outcome it is the cell that names the edit itself. A cell that a later edit or a command of another user
has written names neither version, and keeps its own. An edit that the user makes before the outcome comes names
the version that the screen has then. A purge that the copy
only took in frees no bytes of a file, because the server can still refuse it: `findUnneeded` reads only
a cell `purged` that has a number.

When a third epoch begins before the second copy is shown, the same copy on the screen takes in the
edits that the user has made since, and `taken` rises. A new copy has `taken` 0, so in the step that
shows the second copy each edit that waits, or that the copy lacks, stands over it again. What the first
copy took in goes with that copy. A build before `held` may have begun the second copy already, because
it learned an epoch without sending its applied edits again. The copy on the screen then has `taken_for` 0
after the update, so it takes in what it shows at the first list, before any applied edit goes out, and also when
none does.

The screen can therefore show a text that the restored server has refused, and a value that the restore
lost, until the second copy is shown. An edit on such a value names the version on the screen, and the
restored server decides it as any edit on a copy that is behind. An edit that the restored server refuses
is in `kept` at once, with the text of its row, except a `conflict` of a file, which waits for the check
of [files after a restore](#files). [Changes to decide](#changes-to-decide) says what the user sees and
may do while the second copy loads.

Nothing of the second copy is on the screen before it is shown. No list, count, cell or target of a
rename reads it. An edit of the user that only the second copy names, because a later edit took its place
or because it is older than 90 days, is not on the screen either. The screen has what the user saw last.
An edit made meanwhile that a page of the second copy proves keeps the values that it had while it waited, a
rename both of them. The transaction that shows the second copy drops the rows of `write` that the copy
covers in one step (`prune`), takes back what they put in `member` and projects their records again. So
nothing has to be taken back when a page of the second copy replaces a value that the device wrote, or
when a third epoch begins another copy.

#### The screen once the second copy is shown

An edit that still waits for its new answer shows its values over the second copy as any waiting edit
does, also when it goes aside, because the server had applied it. For a purge these are the cells
`purged` of its record and of each record in `below`, as [the log of edits](#the-log-of-edits) says.
Otherwise a creation that goes again and is answered while the purge of its record waits aside behind it
would bring the record back on the screen. A record that the copy on the screen holds as purged stays
purged, also while its creation goes again or is answered.

A waiting edit of a cell does not show over a later edit of the same cell of the device that is
applied, by the `seq` of the two, whatever version the outcome names. An edit whose place a later one
took counts as such a later edit, because it stays `applied` in the log also when the restored
server refuses the edit that stood for it, and the earlier one can still wait then. A rename or a
move of a colour writes two cells, and either one counts: the column `second` of `edit` keeps the
name of its second cell from the save, because a proof drops its writes. The indexes `edit_cell`
and `edit_second` find these edits. A creation and a purge have no cell in their row, so their rows
in `write` count instead: an applied purge hides each earlier edit of the device on the cell `purged`
of every record that it deleted, the records of `below` too. So a creation that went again and waits
for its own answer does not bring its record back once its purge is applied. The device drops these
rows only once the copy on the screen holds the cells. A new edit of the cell does not wait behind such a
hidden edit either.

A draft of a note and a final text on the revision of another user both go again, and the final one does
not take the place of the draft. When the draft fails alone and goes aside, the screen shows the final
text, before the second copy is shown and after, and the draft goes on to the server. This holds also
when another user made the same correction first, so that the final text was applied with the version of
that user. When a correction of the final text took its place before the restore, the correction goes
again on the revision, and the restored server, which holds the final text, refuses it. The screen shows
the correction until the second copy is shown, and then the final text, also while the text of a large
note has not come. It never shows the draft, and an edit on the screen is not refused on the device
because of it.

### Copies and lists

A copy of a library is the cells that the server sent, in `cell`, and three tables that
derive from them and from the edits of the device. After a restore `cell` of the copy on the screen also
has [what the edits of the device showed](#the-screen-while-the-second-copy-loads). `entry` has one row for each record
that a list can show, `member` the tags, collections and links, and `search` the
[words of each record](#the-words-of-a-record). `member` keeps a link that was taken away, so
that both items know its version. `core/view.ts` writes the three in the
transaction of each change, so a list never merges anything when it is read. One step in
`core/log.ts` deletes the writes of an edit, whether the user gave the edit up, a later unsent edit
replaced it, a page proved a rename, or the copy covers its cells. It first deletes the rows of
`member` that the writes name in each copy of the library, and the change projects the records of the
writes again from the cells and the writes that remain. So a tag that the user gives up after its
resend was put aside leaves the count, the filtered list and a rename of the tag.

SQLite reads a page of changes through its JSON functions, with one statement for each
table. A page goes in with its cursor or not at all. A page of another epoch, or one
that does not begin at the cursor, changes nothing. The feed gives each cell at its last
number, so a page whose `through` is below its `head` can leave a record with cells of two
moments, which the next pages complete. `takePages` writes with each page whether it ended
there into `cut` of the copy, and the page that reaches its `head` clears it.

The device numbers the epochs in the order in which it met them. An applied value of
the user shows on a copy while its epoch and number are above those of the cell in the
copy. A waiting edit shows above every applied value. When the copy has the record as
purged, neither shows. Nor does an edit whose `seq` is not above `taken` of the copy.

A second copy loads beside the one on the screen after a restore, and when an update
of the client can read cells that the older build could not. It is shown when its
cursor has reached the highest `head` that one of its pages named and, in the same
epoch, the cursor of the older copy. A late page can name a lower `head` than an earlier
one, and the second copy would then lack a value that the first one shows. When the second
copy has reached the `head` and not its goal, the client asks for the changes after the goal.
A `head` below that number means that the server went back, and it stops the library. The older
copy is deleted in slices, so an edit waits for one slice at most.

After a restore the second copy also has to reach the number of each edit that the server of the new
epoch applied for this device. Otherwise it could lack the record of such an edit while the older
copy shows it. The check of a [file after a restore](#files) takes the copy as it is on the screen
and waits for no later number. A copy that names no file or other bytes ends the upload, which the
server then does not need. A record that the backup lacks stays on the screen when this device
created it and holds the creation, because the creation [waits again](#after-a-restore). A record
that another device created leaves the screen with the older copy. It comes back with the page
that follows when the device that made it sends the creation again. An edit of such a record waits
in the outbox during that time, and the server answers it like any other.

A load that begins while the device shows no library leaves out `member` and the order by
title until its end, and commits several pages at once. The transaction that shows the
copy fills in both. Every other load writes the lists with each page.

The text of a large note comes from an edit of the user that wrote the version or was
applied for an equal value, or from the older copy. Otherwise the client asks for it. An edit
whose place a later edit took at a restore holds no text by then, so the page of a restored
server that names its version makes the client ask.

`core/copy.ts` lists the kinds and cells that the client reads. A new cell of the
server does not compile without a line there. Raise `READS` beside the list when you add
the line, so that a device that already holds the cell loads the library again.

### What a screen reads

A screen asks a question of `core/read.ts` and gets a typed answer. `watch` in `host/tab.ts`
asks again when something that the answer depends on has changed. A current watch, `watch(question,
true)`, has no answer while it asks again after a change, so an answer from before the change never
counts, and it hears the whole answer each time.

Each question has a file of its name in `core/read/`. It holds the type of the question, the type of
its answer, its SQL, and `concerns`, which says after which changes the question is asked again. A new
question is such a file and one line in `core/questions.ts`. The line is needed because a question
goes to the worker as data, and the types of all questions come from that list. A question
without `concerns` does not compile, and one that is missing from the list fails a test. A question
uses no other question.

| Question | Answer |
| --- | --- |
| `state` | The session, the connection, what waits, what needs a decision, and whether the device keeps the files that are added on it |
| `libraries` | The libraries with their state and the rights of the user |
| `list` | The number of the entries in one order, and the rows of a window |
| `ids` | The ids of a part of that order |
| `place` | The index of a record in that order |
| `record` | Every cell of a record, its children, and who added it |
| `cell` | One cell of each of many records |
| `family` | The given records and all below them, each child before its parent |
| `annotations` | The annotations of an attachment, with who made each |
| `collections` | The collections in the order of their names |
| `tags` | The tags with their colour and the number of their items |
| `tagged` | The items that have a tag, each with the version of every tag that it shows, how many items have each tag, and every colour of the library |
| `holders` | How many items have a tag |
| `kept` | The edits and files that need a decision |
| `account` | The id of the account, or nothing before the first list of the libraries |
| `creation` | The [new group](#groups-and-rights) that waits for the answer of the server, or nothing |
| `losses` | The edits and files of one library that are not at the server |

- A list holds items, and the notes and files without a parent. The server keeps the
  collections and tags for items only, so a list of either has only items. The trash has
  records of every kind.
- Each order of the list has an index on `entry`. SQLite then sorts no rows, except to put the
  notes and files without a parent among the items.
- Each row of `family` has `seen`, which a permanent deletion has to name, and `above`, the
  row of the same answer that the record is below. A record that was asked for and has no
  such row has `null`.

- A cell comes with its base, and an editor gives this base back with the edit. The text
  of a large note that has not arrived has no base, so the compiler refuses to edit it.
- `kept` holds the edits that wait for a decision of the user, each beside the present
  value of its cell, and with the kind and the title of its record while the copy has the
  record. The cell of the record names them too. A rename has the present value of the cell of
  the new name in `second`. `known` has the values of both cells that the server has as far as
  the device knows, without the edits of the device that wait, and the decision shows these.
- `tags` counts the items of the place that the user looks at. `tagged` has every item of the
  library, those in the trash too, because a tag is renamed and deleted for the whole library.
- `record` of an attachment has `device`: whether the bytes are `here`, whether they are
  `pinned`, and the file that is `waiting` for the server. The cell `file` is what the
  server has.
- `annotations` holds every annotation of one attachment, those in the trash too. `mine` says
  whether the user made it. [`GET /v1/libraries`](API.md#libraries-of-a-credential) names the
  account of the user, and `learnLibraries` in `core/copy.ts` keeps it in the table `meta`. A new
  device therefore knows it before it shows a library. A copy that was stored before the server
  named the account has none until its next list. Until then the device takes the account from a
  record of the personal library or from an edit of its own that the server has. `added.mine` of `record`
  says by the same rule whether the user added the entry.
- `state` has the number of waiting edits, the number of `files` on their way, and the days
  that the oldest edit without an outcome has left. `soon` is true when these are 14 or fewer.
  The owner looks at this age with each heartbeat, so a screen that stays open gets the warning
  too.
- A hidden library answers with nothing. Its edits stay in `kept` or in the number of
  waiting ones.
- A list reads the ids of its records once, in order, and then the rows of its window. The owner
  keeps the order of the last four lists and drops all of them at most twice a second. A page that
  comes half a second or more after the last drop drops them at once. After a page that comes
  sooner, the owner drops them at the end of the half second and tells the tabs, which ask every
  list again. A list without words keeps its order until then. `chosen` takes no order of an
  earlier commit: it computes the order of its own commit and keeps that one for the lists. A page
  that removes a row of the window makes `list` compute the order at once, because the row is
  missing. Three pages within half a second that each delete a visible row of the trash for good
  therefore compute its order three times, and the end of the half second computes it a fourth
  time. The bound is on the computations in each half second, not on those for each page.
- A search finds a row by [the words of its record and of the records below
  it](#the-words-of-a-record). The owner keeps these rows like an order, and so the parents of the
  records. A search therefore takes three of the four orders that the owner keeps. The rows of a
  search are [the rows of one commit](#the-words-of-a-record). The first answer to a search
  after each commit that changed a row therefore computes the order, the parents and the rows of
  the search again, however close the commits are. At the end of the half second after such a
  page the owner drops these orders too, and the search is computed once more for the same commit.
  While a sync writes pages and the owner keeps the three orders of a search, the search is
  therefore computed at most once for each commit that changed rows and once more for each half
  second in which pages came.
- `search` in `host/tab.ts` looks for words in the text of files. The owner asks the server,
  because only the owner has the tokens, and stores nothing. An empty answer, a refusal, a search
  that was too slow and a missing connection are four different answers.
- A collection is shown while neither it nor one above it is in the trash.

### The words of a record

The search field of the list reads every text field of an item, its creators and its tags, the
text of a note as its reader shows it, the title and the file name of a file, and the title of a
link. It reads the title of an annotation or a collection only while the record
is in the trash, where it is a row of the list. It does not read the type of an item, the address
or the bytes of a file, or an annotation outside the trash. The fields are those with the form
`text` in the table `fields` of `api/generated.ts`, so a field that the server gets is read
without a change here. A field that the type of the item hides is read too.

The file name is the one that the pane of the file shows. A file that waits to be sent gives its
name from `upload` until the server's `attachment.set_file` replaces it. `projectOn` asks for it by
the condition of `onDevice` in `core/read/record.ts`, which the pane uses, and `view.test.ts`
compares the two. A file that was added offline and given another title is therefore found by its
name before the sync and after it. A file whose sending stopped gives the name of the file before
it again.

The text of a note comes from `clean` and `plainOf` of `note/tree.ts`, which is the parser of the
[reader of notes](#notes). The index therefore holds the letter that a character reference stands
for, and each block of the note as words of its own: two cells of a table are two words. A picture
between two letters parts two words of the index too, as it does on the screen. It holds nothing of
an element that the reader drops with its content, such as `style`, and no alternative text of an
image. The title of a note in a list, and the order by title, take the first line of the plain text
without that break, as a copy of the note as plain text does: `red<img>wood` has the title "redwood"
and is found by "red wood". `note/tree.ts` is the one module of the screens that the core imports.
It declares the one function of `URL` that it uses, because the project of the core has no types of
the browser.
[GATE.md](GATE.md#the-search-over-every-text-of-a-library) has what the parser costs.

`fold` in `core/view.ts` writes a text in lowercase and without accents. A run is a row of letters
between blanks. `runs` drops each soft hyphen of the text and of the search, because the reader
shows one only where it breaks a line, so `still&shy;ing` is found by "stilling". It drops them
before `fold`, so that the letters on both sides of one compose: the jamo ᄒ and ᅡ, a soft hyphen,
the jamo ᆫ and 글 are found by "한글". A text holds a word when the word is a part of one of its runs,
so `tud` finds "Étude" and `10.1000/ab` finds a DOI. A row of the list is found when each word of
the search is held by its record or by a record below it that is not in the trash. The words may be
spread over an item, its note and its file. A note or a file in the trash does not find the item
above it.

`search` is an FTS5 table without content. It holds an index and no text, because `cell` has the
text. The row of a record has the id `copy * 4294967296 + record`. `indexed` writes one token for
each place of each distinct run of a text: the three letters from that place, or the letters that
are left. After these tokens it writes each distinct letter of the text once. The tokenizer of
FTS5 splits at blanks alone. It changes 12 characters that `fold` leaves, in the text and in the
search alike: it writes µ as μ, ſ as s, ς as σ, ϐ ϑ ϕ ϖ ϰ ϱ ϵ as β θ φ π κ ρ ε, and U+FFFE and
U+FFFF as U+FFFD. `fold` writes ẛ as ſ, so ẛ becomes s too. "seed" therefore finds "ſeed", and "ſ"
finds every s. It changes no other character. Each character was given to the tokenizer of the
SQLite of the client, 3.55.0, after `fold`.

`phrase` asks for a word. A word of one letter is one token. A word of two letters is the beginning
of a token. A longer word is its threes in a row, and FTS5 finds them at places that follow each
other. Two tokens of three letters never follow each other across the end of a run, because the
tokens of the last two places are shorter. The answer is therefore exact up to the characters that
the tokenizer changes, and no text is read to check it. The question names the ids of the copy, so
the rows of other libraries are passed over.

`ordered` in `core/scope.ts` passes once over the order without words for its largest id, the size
of the marks. Then it asks the index once for each word. It marks each record that holds the word
and the records above it, from the index `entry_parent`. A word that no record holds ends the search
with no rows, and the words after it are not asked. When every word has hits, it passes a second
time over the order to keep the rows that every word has marked. No statement reads the text of a
note or scans `entry`, and `read.test.ts` fails when the plan of a search changes.

The rows of a search are the rows of one commit. Each order that the owner keeps carries the
`commit` of the look that read it. `ordered` computes the rows of a search in one look. It takes the
kept order without words and the kept parents only when they carry the commit of that look, and
reads them again otherwise. A page that moves a note and changes its text therefore never shows the
item that held the note before. The kept rows of a search carry their commit too, and `ordered`
gives them again only in a look of that commit, because `list` reads the present row of each kept
id. After a page the search is computed again at once, and again when the owner drops its orders at
the end of the half second. The parents could come from the statement of the hits and need no
number. That form was measured and is [slower](GATE.md#the-search-over-every-text-of-a-library).

`projectOn` writes the rows of one change in rising order of their ids. FTS5 keeps the tokens of a
transaction in memory and writes them as one segment, but it writes a segment at once when a row
does not come after the row before it.

A deleted or changed row leaves its tokens in the index until FTS5 merges the segment that holds
them. No question finds them. `secure_delete` does not reach them.

### The lanes of the sync

In `core/sync.ts`, `next` chooses the next request of a lane, and `learn` stores what the
answer changes. `next` records that an edit was sent before the request leaves. A lane has
one request at a time. Each open library has four lanes: for the outbox, for edits put
aside, for changes and for the texts of large notes. The list of the libraries, the
[groups](#groups-and-rights), the uploads and the texts of the files have one lane each.

| Answer | What the lane does |
| --- | --- |
| `400`, `413`, or `500` for the third time in a row, to edits | It sends the commands of the failed request one at a time. The one that fails alone goes aside, with `500` after three more in a row. The count belongs to the first command of the request, and any other failure ends the row. After the first and the second `500` the lane waits as in the next row, but a `Retry-After` of the `500` does not lengthen the wait. The first `500` to a first command sets that wait back to at most 2 seconds, and it goes on doubling while the command stays first. A command that gets `500` each time goes aside after at most 12 seconds of waits, counted from its first `500` as the first command of a request, for as long as it stays the first. A server that applies what it answers with `500` gets a post every 1 to 4 seconds while the first command keeps changing |
| `502`, `503`, `504`, no answer or an unreadable one | It repeats the request after a wait. The wait doubles, from at most 2 seconds to at most 60, unless `Retry-After` asks for more |
| `401` with `delete_copy` | The device [deletes the copy](#an-ended-session-an-order-and-lost-access) |
| Any other `401` | One refresh of the session for all lanes. If the server refuses it, the sync stops and the edits stay. `login` in `host/tab.ts` gives a new session to the open client and starts the lanes again. It refuses the tokens of another account |
| `403` | It waits for a minute and asks for the list of the libraries |
| `404` for commands or changes | The lanes of the library stop until the next list, and its screens are empty until then. The list opens the library again, or the device loses it and keeps the texts that the server did not take |
| `409` | It asks for the list of the libraries, which names the new epoch |
| `426` | All lanes stop, and `state` says that the client is too old. The user can go on editing, and the outbox goes out after the update |

A `426` to a request that a user waits for stops the lanes too. `signed` in `host/session.ts` sends
a search in the files, a change of a group, a download, a link and a translation, and it is the one
place that hears a `426` for them. The answer to the user says that the client is too old, and no
other reason.

An edit put aside after `500` is tried again after a minute, and the wait doubles up to an
hour. After `400` or `413` it is tried once a day. A new build of the client tries all of
them at once, and so does a new build of the server.

`core/aside.ts` has the rules for one edit put aside as functions without a database.
`core/log.ts` reads their state from the row of the edit and writes it back:

- `due` is the ordinary retry, and `tries` counts the ordinary requests that failed.
- `out` is the time at which the edit last left, and null after a refusal.
- `aside_by` is the build that the device knew when the request that failed left, or null before
  the first list. `send` in `host/send.ts` reads it for each HTTP attempt.
- `resent` is the time at which the edit last left because of the server.

| Event | What it changes |
| --- | --- |
| A list names a build | `meetServer` keeps it in the row `server` of the table `meta`, and the empty text for a list without `build` |
| A request is to leave | `readyAside` asks `leaves` for the edits in their order, those whose `due` has come before all others, without those that have expired or build on one that is still to go. It sends the first that may leave. An edit may when `out` is set, when `due` has come, or when `aside_by` names another build than `server` and `resent` is null or an hour away. Only the last reason sets `resent`. `out` becomes the time of the server |
| `400`, `413` or `500`, and `due` had come at `out` | `due` becomes now plus the wait, and `tries` grows by one |
| `400`, `413` or `500`, and `due` was ahead at `out` | Nothing. An extra request failed, and the ordinary retry stays, with the reason that a screen shows for it |
| Each of these refusals | `out` becomes null and `aside_by` the build of the request |
| `502`, `503`, `504`, no answer, or time passes | Nothing |
| A new build of the client | `retryAside` makes `due` 0: the ordinary retry has come |

`resent` is on the clock of the device, because an answer of a library can move the time of the
server, and the steady clock starts again with the client. The lane has no timer for the end of
the hour, and sees it after the next answer in any lane.

The device asks for the list of the libraries at the start, when it comes online and 30
seconds after the last answer. The list decides which epoch is new. `learn` therefore takes
only the answer to the last request for the list, and takes it once.

The device copies every library of the list, the personal one and each group, and the user
cannot leave one out. The first load and the stored copy therefore grow with the number of
groups of the account. The bytes of files are not part of that load. A file that the server has
is stored on the device when the user pins it, and [Large files](#large-files) says what opening
one stores. A file that the user adds on the device is stored [at once](#files).

An answer from before a restore can arrive late. If the device knows the new epoch by then, the
answer changes nothing and the same edits go out again. If it does not, the edits count as applied
in the old epoch, and they [go again](#after-a-restore) when the device learns the new epoch.

The time of the server comes from `Date` of the three routes of a library.
The device stores it again only when it is more than a second away from the stored
one, because `Date` counts whole seconds and each new value costs a commit.
A save in a library whose first page has not arrived waits for that page,
because the id of the edit needs this time. The later saves of the same tab in this
library wait behind it. Saves in other libraries do not.

The device compares `Date` with the middle of the request, which it measures on a clock that
nobody corrects. A request to the API ends after 5 minutes. A refresh and the first list of a
login end after 30 seconds, because everything else waits for them.

### Files

`attach` in `host/tab.ts` takes the file that the user chose, and answers `saved` once the
bytes and one row in `upload` are on the disk. The row begins with a random id from the tab.
A tab that repeats the call after a restart of the owner gets the same answer, also when the
upload is long over. The row stays for this reason, without its names and its digest.

| State | Meaning | Leaves it when |
| --- | --- | --- |
| `waiting` | The client has no form for the bytes | The server signs a form, or has the bytes already |
| `posting` | The server knows the upload | `finish` answers `200` |
| `commanded` | An edit `attachment.set_file` carries the file | The edit is decided |
| `checking` | The server applied an edit that went again after a restore, or answered it with `conflict`, and the client has not seen it serve the file | The second copy names other bytes, the server serves the file, or the client uploads it again |
| `text` | The file is attached, and its text is not yet on the server. Only a PDF gets here | The server took the text, or it cannot take it |
| `stopped` | The server will not take the file. The bytes stay for the user | The user dismisses it |
| `over` | Nothing is left to do | Never |

The device keeps the signed form in memory and never compares its age with a clock. After a
restart it calls `finish` first. The bucket may have the bytes already, and
otherwise `409` leads to a new form.

| Answer | What the queue does |
| --- | --- |
| `{"present": true}` | It makes the edit without an upload |
| `403 denied` or `413 file_too_large` | It stops the upload. The file is in `kept` |
| `404` to a new upload | It asks for the list of the libraries |
| A post that still runs 3,600 seconds after its start | It ends the post. `kept` names the file with `too slow` at once, and the file goes again after an hour, because the line may be another one by then |
| Any other `4xx`, also from the bucket | It begins again with a new form, at once and then after 1, 2, 4 and up to 60 minutes. From the third time on, `kept` names the file with the status |
| `5xx`, also from the bucket, no answer, or a post without progress for 5 minutes | The next file has its turn, after the wait of the lane. After a `5xx` from the bucket, the file needs a new form. None of these counts as a failure of the file |
| `file_missing` for the edit | It uploads the bytes again and makes a new edit with the same base, as long as the first edit of this file would still be decided. That is 90 days. Then it stops the upload |
| `conflict`, `gone` or `denied` for the edit | The file is in `kept` with this reason. A `conflict` for an edit that went again after a restore first goes to `checking`, as [files after a restore](#files) says |

A second choice for the same attachment ends the first one while no edit carries it, except a file
that went again after a restore, as [files after a restore](#files) says. After that the two are
edits of one cell like any others. An edit of the file goes through the same outbox as the rest, but
`kept` and `state` count it as a file and not as an edit.

A page of changes or a later edit can prove that a file is attached, as for every edit. The
bytes stay until one of these proofs is there. After it a file that the device keeps counts as
opened.

`file` in `host/tab.ts` opens a file. It takes either an attachment or an upload from `kept`,
and gives a `File` with its SHA-256, or the reason why there is none: `no file`, `denied`,
`missing`, `damaged`, `not reached`, `disk full` or [`failed`](#what-happens-to-a-failure).
For an attachment it gives the file that waits
for the server before the attached one. Bytes that are not on the device are downloaded, compared with their
digest and kept. The `File` has no content type. The type in the cell comes from another
user, and a screen has to choose from a list of its own what it shows.

`link` gives a signed address for the bytes of one attachment and one SHA-256, so the
[reader](#large-files) can ask for parts of a file. The address ends in the SHA-256. If the
attachment has another file by then, `link` answers `replaced`.

**Which bytes stay on the device.** The table `file` names the bytes on the disk. They stay while
an upload or a row of `file_use` needs them. `file_use` has one row for each attachment that was
opened, and the second argument of `file` pins it. "Keep offline" in a screen is this argument, and
"Do not keep" takes the pin away and deletes nothing. Without room on the disk, the client deletes
files that were opened and not pinned, the one opened longest ago first, and tries once more. It
never deletes the bytes of an upload for this, nor bytes that a copy into another library holds.

A file that the user adds on a device counts as opened at the time at which it was added. The row is
written when the server has attached the file, unless the user or the page opened a file of the
attachment after that time. Then the row stays as it is, also when it names a newer file. So an added
file opens offline there, and makes room when the disk is full. It is not pinned. If it replaces a
pinned file of the attachment, the pin holds for the new one. The user turns this off with "Keep the
files that I add on this device", in the dialog "This device" of the sidebar. The bytes of an added
file then stay after the upload only while something else needs them.

`choose` in `core/upload.ts` writes the time into the column `kept` of the upload when the setting is
on, and the row never changes that value. `settle` reads it when the edit is applied. A change of the
setting therefore touches only the files that are added after it, and a file that was added offline
follows the setting of that time. A copy in memory never keeps a file that it adds, and
its sidebar has no such dialog.

The setting is the row `keeping` of `meta`, so each stored copy has its own. The row holds the choice,
`added`, and the number of its `changes`, and `state` gives both. `keepAdded` in `host/tab.ts` sends
a new choice with the number that the tab saw. The owner writes it only if the number is still the
same, and answers with the saved row. A request that a tab [repeats](#one-owner-among-the-tabs) after
a newer change of another tab therefore changes nothing.

The owner deletes bytes that no row names at its start and after a write that failed, and not while
a file is being written. It makes no room either while another file is written or downloaded, because
that file may need the same bytes. While the owner deletes bytes, for either reason, each new write
and each file that a screen opens waits until the bytes and their rows are gone. If the owner has to
give the database up during a deletion, the row of that file can stay. The entry then says that the file
is on the device, and opening it downloads it again.

When nothing needs a file any more, the owner deletes the bytes and then the row. A client that
dies between the two keeps a row without bytes, and the next owner deletes that row.

A `File` that a screen holds can no longer be read once the client has deleted its bytes. That
happens to an upload from `kept` when it is over, and to an opened file that gave way to another
one. The screen then has to call `file` again.

**A copy into another library.** A copy of entries with files into another library gives each copied
attachment an upload of its own, as for a file that the user adds
([ADR 1010](adr/1010-a-library-gets-files-only-from-itself.md)). The copy saves all of itself or
nothing. It moves the files that the device can name: the file of an upload of this device that has
not reached the server yet, also one that waits for its next try, or else the file that the server
attached. [The library](#the-library) says what the copy does with an attachment that has neither.
The upload of a copied file takes the name that the original stores. `choose` in `core/upload.ts`
keeps a name whole while its UTF-8 fits the 1,024 bytes that the server takes, and cuts a longer
name, which only a file of the device can have, after the last whole character that fits.

Only a tab with a stored copy copies files into another library. A tab without "Remember this
device" keeps its database and its files in memory, and both end with the tab. If the user closed it
after the server had taken the records of a copy and before the post had ended, the copy would keep
attachments without a file, and a purge in the source would then take the only bytes. Such a tab
therefore refuses a selection that holds a file, with `not stored` and before it saves anything. The
screen asks the user to sign in with "Remember this device" to copy files, because this tab keeps
files only while it is open. A selection without a file copies in such a tab too.

In a tab with a stored copy, the tab and the owner run the copy in three steps. From `copy` until the
transaction or the end of the holds, the copy is one write of `host/room.ts`.

1. `copy` in `host/tab.ts` sends `copy` with the commands of the copy, the target, the source, the
   16 ids that a copy of each entry at the top can have, and for each file the copied attachment,
   the source attachment, the file and a new id for its upload. The ids of the commands name the
   copy. The owner prepares the files
   of the attachments in the selection. It holds the bytes of each file for the copy, opens the bytes
   that the table `file` names, and compares their SHA-256. A row whose bytes are gone or differ does
   not count as held. For such a file, and for one that the table does not name, the owner downloads
   the bytes for the source attachment, compares their SHA-256 and holds them. It writes the row of
   `file` for them and, unlike `file`, no row of `file_use`, because the bytes are the copy's and
   the source did not open them. Without a connection such a file ends the preparation. So does
   every download that fails, whatever `file` answers: `no file`, `denied`, `missing`, `damaged`,
   `not reached`, `disk full` or `failed`. The owner then ends every hold of the copy, also those
   of the files that it held already, and the tab gets that reason and the name of the file.
2. When it holds every file, the owner answers `prepared` and keeps the holds. The tab answers with
   `confirm` and the ids of the commands. The owner waits at most 10 seconds for it. Without it the
   owner ends the holds and saves nothing.
3. `confirm` lets the owner save the copy, and saves nothing by itself. The owner first looks for
   the commands of the copy by their ids, as for an edit that a tab sends again. When it finds them,
   it answers `saved` with their fates and saves nothing again, whatever the source holds by then,
   also after a purge. Otherwise, while it holds the files of the copy, one transaction saves the
   copy. `copyInto` in `core/copying.ts` asks the target again in that transaction, because a
   download can take long enough for the target to change. It reads the rights of the target from
   its row in `library`, with `rightsIn` of `core/read/libraries.ts`: a copy with a file needs the
   right to change files, and any other copy the right to change records. When the device has learnt
   meanwhile that an admin restricted the files of the group, or that its owner removed the member,
   the transaction saves nothing and the owner answers `rights`. Without a shown copy of the target,
   as while the device loads a group again after the group let the member back in, it answers
   `not shown`. Then it asks `lives` about the 16 ids of each entry at the top, as the question
   `life` did before the preparation. When one of them is live by then, because another member
   restored a copy from the trash while a file downloaded, the transaction saves nothing and the
   owner answers `there` with that id, before it adds any edit. Then it asks `lives` about each
   record that the copy creates in the target. When one of them is there by then, because another
   tab of the device saved a copy of the same entry or a page brought one, the transaction saves
   nothing and the owner answers `there` with that record. When the view has no entry of a record,
   `lives` answers `undecided` while this device holds a creation of it that the server has not
   settled, one that waits, is put aside, expired, or was refused and is not dismissed yet, or an
   upload of it that has not been sent, in any state but `over` and `text`, that
   [Changes to decide](#changes-to-decide) lists. It answers `uploading` for an upload that has not
   been sent and is not listed there, because it has no cause yet. A restore of the server drops
   an entry whose creation the server had applied while its file still waits on this device when
   the device no longer holds that creation, as after the user gave it up while the first list after
   the restore left the library out. Otherwise the device [sends it again](#after-a-restore). For
   an `undecided` or `uploading` record the transaction saves nothing and the owner answers the
   same with that record. A second creation of the record would wait behind the first while `choose`
   ended the first one's upload, and the next cleanup would delete its bytes. Otherwise the
   transaction saves the commands in the target and, for each file, the row in `upload` that
   `choose` writes, and the owner answers `saved` after the commit. It answers `not prepared` when
   it finds neither the commands nor the holds, and the tab then sends `copy` again. The holds end
   after the transaction.

The holds cover the time in which no upload names the bytes yet. `hold` in `host/room.ts` counts
them, and `oldestOpened` leaves them out when a download of the copy makes room. While a copy
prepares or waits for its `confirm`, the owner deletes no bytes that no row names, because the copy
is a writer. From the transaction on, the rows in `upload` keep the bytes until the server has
attached each file, and after that the files follow the rules above, also the setting for added
files. If the preparation fails, or the transaction refuses the copy, nothing of the copy is
saved, and no row names the bytes that it downloaded, so the owner deletes them at its next
cleanup. A download that ends after the device lost the source library therefore leaves nothing of
that library, and one that ends after another tab kept a newer file of the attachment offline leaves
that tab's row as it was.

The owner may be the worker of another window, so only the tab that asked lets the copy be saved.
The copy exists, and outlives the tab, only once the transaction has committed. Until then the whole
copy can still fail, also when the bytes fit and the write of the database fails, and nothing of it
is saved. A tab that closes before its `confirm` sends nothing more, and the owner ends the holds
after 10 seconds without saving anything. A tab that closes after its `confirm` and before `saved`
stops repeating its request: the copy is saved if that transaction commits and not at all if the
owner gives the database up first, because that ends its holds. After the commit the copy, its
uploads and their bytes are in the stored database, and the owner or the next owner sends them like
any other upload. When the answer `saved` is lost and the owner changes, the next owner finds the
commands of the copy by their ids and answers the repeated `confirm` with `saved`. The browser asks
before it closes a tab whose copy has no answer, as for any save, from the moment the user drops the
rows or confirms the dialog: the library screen hands the reading of the selection with `chosen` and
all of `copyTo` to `saving` of the tab, which counts it as a save until it ends. Neither order leaves
a part of the copy or loses a copy that was answered `saved`.

**The text of a PDF.** The lane of the texts runs beside the uploads, one PDF at a time. Each
PDF gets a new worker with PDF.js, which ends after the last page, after 1 MiB of text or
after 2 minutes. The server gets the text that was read until then.

A few megabytes of a PDF can unpack to gigabytes. The worker therefore counts the bytes of
every `Uint8Array` that PDF.js makes for a page, whatever filter, form or font they are for. At
128 MiB the text of this page ends, and PDF.js goes on with the next page. One stream may unpack
to about 32 MiB, because PDF.js doubles its array each time that it is full. The worker takes
`DecompressionStream` away from PDF.js, because the browser would unpack a stream as a whole and
outside of this count. A `Map` counts as 256 bytes, because PDF.js makes one for each
dictionary. The count leaves out all other objects that PDF.js builds from the unpacked bytes.
The count starts when a worker reads a text. A worker of the [reader](#the-pdf-reader) never starts
it and bounds a page by the number of its operations. It has no `DecompressionStream` either, so
PDF.js unpacks only as far as it reads. With the one of the browser, a picture with 1 GiB behind it
took about 2 GiB of memory, and takes less than 100 MiB so.
[GATE.md](GATE.md#1204-the-text-of-a-pdf-on-the-device) has the memory that a hostile
page still takes.

PDF.js gets pieces of 1 MiB from the disk. It runs no script of a PDF, and the client gives it
no address to fetch. The client uses the legacy build of PDF.js, because the other one does not
run in Node 24, where the tests run. The maps of PDF.js for Chinese, Japanese and Korean characters are files
of the client.

When the account loses the library, a text that is not on the server is given up, and the
bytes of its file go.

A PDF without text ends its upload, and so does `400`, `403`, `404`, `409`, `413` or `422` for
the text. When the tab or the browser ends during the reading, the next owner reads the PDF
again after the same waits as above. The same holds when the device cannot read the bytes of the PDF,
and the next PDF has its turn meanwhile. After eight times the owner gives the text up, because the PDF
itself may be the cause. The user is not told about a text that is missing on the server.

**Files after a restore.** A file that no edit has attached yet goes on. The restored server
does not know its upload and answers `404` or `file_missing`, and the device uploads the file
again. An attachment that the backup lacks makes the edit `gone`, and the file is in `kept`.
If the server attached the file after the backup and the device knows it, `attachment.set_file`
[goes again](#after-a-restore) like any other applied edit. If the device still keeps the bytes,
the transaction that makes the edit wait again gives them a row in `upload` again, so no deletion
of bytes takes them before the answer. The upload is one of the library of the edit by the account
of the device, which a command of that library may use also where only the files and the uploads of
its own library count.

When the backup lacks the edit, the restored server lacks the upload. It answers `file_missing`
unless a file that the command may take has the same bytes, such as the same PDF on another
attachment of the library, and the bucket kept them. The queue then uploads the bytes and makes a
new edit with the same base and value, as for any `file_missing`. When such a file is there, the
server applies the edit anew, and the row waits in `checking` as for a kept answer.

When the backup kept the edit, the server answers with the outcome that it kept, and a page can
prove the edit too. Neither says that the bucket kept the bytes, so the row waits in `checking`
until the second copy is on the screen. Then the queue reads
the cell `file` of the attachment in the copy and compares its SHA-256 and size with those of the
row, and not its name or content type, because another user can have renamed the file without an
upload. When the cell names other bytes, or no file, the row is `over`. Either a later edit
replaced the file, or the copy was shown before the server applied the edit anew with the bytes of
another attachment. When it names the same bytes, the queue asks for the [address of the
file](API.md#download). `200` ends the row as after any answer. `404
file_missing` makes the queue upload the bytes in the library of the edit and make a new edit with
the version, the name and the content type of the cell in the copy, which the server decides like
the edit of a new file. So the file opens again under the name that the other user gave it, and the
new edit changes nothing that the other user stored. The answer `applied` to the new edit, or a page
that proves it, ends the row without a second check, because the server
took the bytes from this upload. A second restore can come before the device hears that answer, with
a database that kept the new edit and a bucket that lost the bytes. The device then sends the new
edit again, and because the learn of that epoch set `again` on the row, its kept answer leads to
`checking` and the same check. Without an answer the queue asks again after the wait of its lane. A
new edit that is refused, or an upload that the server will not take, puts the row in `stopped`, so
the bytes stay for the user. A device that deleted the bytes before it learned the new epoch, as an
opened file can be to make room, has nothing to upload, and the change to decide says that the
server lost the file.

The server answers `conflict` for an edit that went again when the cell holds another version and
another value, and also when it holds the same value without its bytes, which it never applies as
equal. The second happens when the edit took the place of earlier ones and goes again on the first
base: the device set F, the backup holds F, the device replaced F with G and set F again, and the
bucket lost F. So the row goes to `checking` for this answer too, and the refusal waits there before
it is in `kept`. The check goes as above, except that a cell with other bytes puts the row in
`stopped`, because the server refused the file of the user. When the new edit is applied and the
copy holds the value of the refused edit, the refusal ends without a change to decide. In every
other case it goes to `kept` when the check, or the new edit after it, has ended.

A second choice for the attachment does not end such a row while it is in `checking` or uploads
again after `file_missing` or the check, and the retry after `file_missing` does not end it while a
second file waits. The row of the first file goes to `stopped` with the cause `replaced` instead, so
`kept` shows the file, and the bytes stay until the edit of the second file is applied. Then the row
of the first one is `over`. When the second file stops instead, or the user gives it up, the first
one is still in `kept`, and the user can choose it again or give it up too. This holds in both
orders: when the second choice comes while the edit of the first file waits, so that its
`file_missing` comes after the choice, and when it comes after that answer. Otherwise the retry of
the first file would end it while the second one waits, and the only bytes of a file that the server
had acknowledged and lost would go before the second file has succeeded.

### One owner among the tabs

Each tab starts a worker, `client/src/host/owner.ts`. The worker that holds the web lock
`xotero:<account>` owns the database and the sync. The tabs send their questions and
edits to it over a `BroadcastChannel` with the name of the lock. A tab repeats each one every
second, and at each new owner, until its answer comes. The id of an edit makes the
repeat harmless.

A repeat can cross the answer on its way. The owner keeps each answer for one minute and answers a
repeat with it, so a search, an export or a login that the user starts once reaches the server once.
It does not keep the answers to questions about the database, because a list can be long and the
owner can read it again. A tab that stands still for more than a minute can make the owner send a
request again. The next owner does not know the answers of the last one and also sends a request
again when the tab repeats it.

`owner.ts` announces the changes and gives each message to the part that answers it. The parts
are the modules `session.ts`, `sync.ts`, `room.ts`, `leave.ts`, `file.ts` and `remote.ts` beside it.
The first four hold state in memory. No part changes the state of another one. It calls a function of
that part, or it reads a value. Only `leave.ts` stops the requests of an owner and releases the
database.

The owner counts the changes that it announces, and repeats the count every five
seconds. A tab that sees another count than the last one asks its questions again. At each
repeat it also asks the questions that failed.

A visible tab gets the database from a hidden one. A hidden tab on a computer keeps it and
goes on with the sync until a visible tab asks. A tab on a phone gives it up when it is
hidden, because the phone can stop the tab while it holds the lock. It first waits until the
saves that were called before are stored, for at most 5 seconds. An owner that gives the
database up stops its requests. It waits only for the answer to a refresh, for at most 5
seconds, and stores it, because the old refresh token is used up. The next owner sends the
outbox again.

A deletion of bytes that has begun cannot be called back, and the next owner may store the same bytes
again. An owner that gives the database up therefore begins no more deletions, and keeps the lock
until the browser has finished those that it began, however long that takes. When the browser stops
the worker, nobody waits for a deletion that it had asked for.

When tabs of two builds are open, the tab with the newer schema wins. If both have the same
schema, the build that the device met later wins. `localStorage` holds the time at which the
device met each of the last 20 builds. The other tab gives the database up, its
`state` says that it is too old, and `ended` says `another build`. So a page of an older build
that opens later does not stop the tab with the newer one. A tab without a stored copy shares no
database and writes no list.

A save of the older tab that has no answer yet goes to the new owner. This owner looks for the
ids of its edits and answers `saved` when it has them and `another build` when it does not. An
owner that could not open the database, because the disk is full, does not know. It gives
the older tab no answer, and the tab asks again.

Each message names the life of the database, a random id that is made with it. An
edit that is repeated after the database was deleted does not reach the next one.

A [copy of files into another library](#files) is the one request that takes two messages of the tab.
The owner answers `copy` once it holds the files, and saves the copy only when `confirm` with the id
of the copy comes within 10 seconds. An owner in another window would otherwise save a copy after its
tab had closed during a long download. A tab that is open sends `confirm` when the answer comes, without
waiting for its next repeat.

### The disk

`client/src/host/disk.ts` keeps the database and the files of an account in one
directory of the origin private file system. It writes the bytes of a file to the disk
and reads them back before a row may name them. A file has its SHA-256 as its name. When
a file with this name is there and a crash cut it off, the client writes it again.

SQLite deletes its whole directory by default when it cannot open one of its files. The
option `preserveOnInitFailure` turns that off. An I/O error and a full disk look the
same to the client, so a save that meets either one answers `disk full`.

Some versions of Firefox cannot open the files of a site again when they are killed
[after 5 quiet minutes](UPSTREAM.md#files-that-firefox-does-not-open-after-a-kill). In these versions the
owner changes the size of the small file `pulse` beside the database once a minute. It
does not sync this file to the disk, and it closes the file when it gives the database up.

An owner that cannot write opens the database for reading, answers questions and tries to
write again every 5 seconds. Until then it announces itself with a random number between two
terms, so no two owners look the same. While its disk is full, a hidden owner keeps the
database. Firefox opens no file on a disk without any room. A worker that meets this answers
saves with `disk full` and tries to open the database again every 5 seconds. The `state` of every tab
says `diskFull` until that works.

Firefox gives the same error when it cannot open its files for another reason. The worker then
makes a folder and deletes it again, which fails on a full disk. If that works, `open` fails with
`the browser cannot open its files`, and nothing is called a full disk.

### Accounts and logins

A client in a browser never sees a password. `toLogin` in `client/src/host/accounts.ts` sends
the browser to the [login page of the server](API.md#authorization-code-flow-with-pkce).
`fromLogin` runs at each start of the page. It takes the state and the verifier out of
`sessionStorage` before anything else, compares the state, removes the code from the address
and exchanges it once. A second exchange would end the session, so after a lost answer the
user logs in again. A program logs in by name and password with `call`, and a test finds a
module of the client that does.

Each account has a directory with a database and files of its own. The id of its personal
library is the name of the directory. `accounts` lists the accounts that have a copy, and `open` opens
one without a login, also offline and after its session has ended. `login` asks the server
whose tokens it got and refuses those of another account, so no session sends an edit of another
account.

A login on a device that has a session takes its place. The old session can carry an
[order to delete the copy](#an-ended-session-an-order-and-lost-access) that the device has not heard.
The device therefore keeps the old refresh token in the row `earlier` of `meta`. It ends the
old session at the server, asks with the token for an order and answers the login after that.
Until the server has answered, no lane runs and no edit goes out. An order deletes the old copy, and
the login opens a new one. The device goes on asking with the token once an hour, because an ended
session can still get an order. A session that had ended before a login is asked once more after it
and then forgotten.

`state` tells a screen which case holds:

| `session` | `stored` | Case |
| --- | --- | --- |
| `live` | true | Signed in |
| `live` | false | Online only. A change is saved when `saved` is true |
| `ended` | Either | Signed out. `waiting`, `undecided` and `files` say what is on the device and not at the server |
| `none` | true | Signed out on this device, or never signed in. Nothing is left |
| `none` | false | Signed out in the tabs without the box. [A stored copy of the account stays](#signing-out) |
| `deleted` | Either | The copy was ordered deleted, or the account was disabled. The counts are those from before the deletion |

Without "Remember this device" each tab has a database and files in memory, and nothing is
written to the device. `saved` in `state` is then true only when no edit and no file waits for the
server or for a decision of the user. It turns false in the tab when `edit` or `quote` is called,
and stays so until the owner has answered a later question. The browser asks before it closes
such a tab while `saved` is false. A tab with a stored copy asks only while a save has no answer.

### Signing out

`losses` names the changes and the files that the server did not take. The user accepts exactly
these, and `signOut` compares them again in the transaction that writes the row `erase` into
`meta`. An edit or a file that came in between is asked about again. From this row on the
database refuses every edit and every file. Both calls first wait until the saves of their tab
are stored, for at most 5 seconds.

Before the question every tab of the account saves [what the user types](#what-a-user-types). A text
that cannot be saved, because it is too long, the disk is full or only a button saves it, counts as a
change that the sign-out loses. [Texts at a sign-out](#texts-at-a-sign-out) says how the tabs are asked.

`losses` also names the files that the owner is still storing for any tab. A file has one id from
the call of `attach` on, which becomes the `uid` of its row in `upload`. The user is therefore not
asked again about a file that was stored after the question. After the sign-out `attach` answers
`signing out`.

A tab without the box is the only one that knows its database. The owner that signs out
therefore asks the other tabs of the account in `client/src/host/parting.ts`. Each of them holds a
web lock, so the owner knows how many answers to expect. It waits for 2 seconds at most. If any
tab has work that the user did not accept, `signOut` names the work of all tabs again and no
tab leaves. The owner tells the other tabs to leave only after its own row is written. A tab that
got new work in between, or did not answer, stays open with its work and its session.

A sign-out in a tab without the box does not reach a stored copy of the same account. The copy
stays with a session of its own, and `accounts` still lists it. `losses` does not name what waits
in it. The dialog says before the sign-out that the copy stays, and the page says it afterwards
above the choice of an account. `hasCopy` in `client/src/host/accounts.ts` reads only the names of the
directories for this.

The owner puts an empty file named `signing out` beside the database, and only then writes the
row. The file is an intent and the row is the decision. After the row the owner ends the session
at the server, and deletes the database, the files and the directory in this order. It waits
5 seconds for the server. Offline the session stays open at the server until it expires or the
user ends it on the account page.

When the browser refuses to delete a file, the owner tries again every 5 seconds. Ten seconds after
the sign-in or the choice of an account shows, the page looks whether a copy that had to go is still on
the disk. It then says so instead of calling the copy deleted, tries again every 10 seconds, and takes
the text back when the copy is gone. An order to delete the copy goes the same way.

A tab can be killed at any point. `accounts` reads only the names in the directories. A directory
without a database is an account that has to go, and so is one whose database holds the row.
To see the row, `accounts` opens an account that has the empty file. If the row is there, the
start finishes the deletion. If it is not, the tab was killed before the decision, so the start
removes the empty file and the account is whole. An account whose database does not open shows
neither case, so `accounts` goes on listing it.

Before the owner deletes anything it puts a second empty file there, named `erasing`. A start that
finds this file deletes the database without opening it. Some versions of Firefox leave a file half
deleted when they are killed, and [opening such a file](UPSTREAM.md#half-deleted-files-in-firefox)
locks every account out of the browser. For the same reason a file of an attachment that is on the
disk with other bytes is deleted before it is written again.

A sign-out and an order work on a full disk too. When there is no room for the row, the owner
deletes without it. A kill in the middle then leaves an account that is whole, or a directory
without a database. The deletion does not wait for room for the file `erasing` either.

### Texts at a sign-out

A text that is not saved is only in its page, so in the end the page decides whether it goes.
`host/parting.ts` holds the protocol, and the tabs with and without a stored copy use the same one.

A page describes its texts with two numbers. `open` is how many are not saved. `mark` is a counter that
goes up whenever an open text is typed on, taken back, saved or replaced by another one. One rule,
`mayLeave`, decides everything: a page may leave when it holds no open text, or when its `mark` is the
one that the user accepted. The number of texts alone never decides.

| Message | From | To | What it says |
| --- | --- | --- | --- |
| `counting` | The owner that asks | The pages of its database | A question with an id |
| `counted` | A page | Its owner | The id, `open` and `mark`, once its saves have ended |
| `asking`, `loses` | The owner that asks, a tab without the box | Each other | The same question and answer between databases, with the edits and files |
| `withdrawn` | The page of the tab that asks | Its owner | The press on "Sign out" that no longer counts |
| `leaving` | The owner that asks | Every tab | The press, and for each tab the `mark` that the user accepted |
| `stays` | A tab that stays | Every page that left | The press after which it stays |

The owner of the tab that signs out goes through these states:

| State | What it does | What comes next |
| --- | --- | --- |
| Asked | `losses` puts a question and gives its answers to the dialog | The user accepts or cancels. A cancelled question leaves nothing behind |
| Checking | `signOut` puts a second question and holds it open while it puts the file `signing out` beside the database | Something new: it removes the file, and the dialog asks again. Nothing new: leaving |
| Leaving | It writes the row, says `leaving` and ends the session at the server | It deletes the copy |

A page is in one of these states:

| State | What it does | What comes next |
| --- | --- | --- |
| Open | It answers each question by its id. After an answer it tells the owner again when a text changes, until it holds a new text | `leaving`, or the end of its session |
| Left | `mayLeave` was true. It shows the sign-in at once, also while the mouse is down, so it takes no more input | |
| Kept | `mayLeave` was false, and its database is gone. It keeps its screen and its texts, saves nothing, and a notice says why | The user copies the text and reloads |
| Still signed in | Only a tab without the box, whose own database is untouched. A notice says so (`stayed` in its `state`) | The next sign-out |

- **A stored copy goes for all its tabs or for none.** A tab of the copy that got a new text stops the
  sign-out, and the dialog asks again. A page is kept only if nobody could ask it: it did not answer, or
  its text came in the moment in which the row was written.
- **A tab that does not answer in 2 seconds** may hold text and may stay signed in, and the question says so.
  Each page holds the web lock `page <channel> <tab>` while its client is open, so the owner knows which tabs
  to wait for. It reads the locks again after the 2 seconds, because a tab that was closed in between holds
  nothing. A tab that opened after the first look ends no wait. The user can sign out without the answer.
  When the silent tab goes on, it finds that nobody accepted its text and is kept.
- **A tab without the box** asks its own page again when it hears `leaving`, for 1 second at most. It stays
  signed in when the page has a new text or does not answer, or when its database got an edit or a file.
- **A press counts once.** The page repeats its request until it is answered, and the database can get
  another owner in the meantime. When the page hears that the question comes again, or when the user cancels,
  it withdraws the press. An owner that still works on it removes the file `signing out` and writes no row.
- **A tab that stays says so itself.** The page of each tab that left listens for `stays` and counts those with
  the press that ended it. The sign-in shows the number, also when a word comes minutes later. Nobody waits for
  these words. A tab that sleeps says its word when it goes on.
- **A page that slept through the sign-out** and through the next login hears that its copy is another one.
  With an open text it is kept as well. It does not know the press, so no sign-in counts it.

### An ended session, an order and lost access

- **An ended session** deletes nothing, and each tab goes on saving what the user types. The
  device keeps the refresh token, which opens nothing any more. The user can order the copy
  deleted after the session has ended, and the device hears of the order only through this token.
  It asks at each start, when it comes online, once an hour, and
  [at a login](#accounts-and-logins). After a question without an answer it asks again within two
  minutes. A tab without the box shows this case for a disabled account, because it has no copy to
  delete.
- **An order to delete the copy** comes from the account page or from an administrator who
  [disables the account](API.md#instance-administration). The device cannot tell the two apart, so its
  text names both. The order deletes everything without a question, in all tabs that share the
  database. The empty file has the name `deleted by order`, so the next start can say why the
  copy is gone. A device that was killed before the row asks the server again and gets the same
  answer. A text that a tab had not saved goes with the copy, in every tab. The numbers that the page
  shows afterwards do not count it.
- **Lost access to a library** deletes its copy, its lists and its downloaded files. The
  texts and files that the server did not take stay in `kept` until the user dismisses them. If the
  library is listed again before that, they go out. Each tab saves what the user was typing when the
  screen of the library goes away, and that text waits in `kept` too. A text that could not be saved
  before, and a change of the settings of the group, stay open in their tab without a screen. The tab
  objects to being closed, and a sign-out counts them.

### The page

`frame/place.ts` holds where the page is: starting, not set up, at the sign-in, at the choice of
an account, shut with a reason, or open. A start takes the first case that fits:

1. A login that comes back from the server opens its account.
2. The account that this tab had before a reload opens. The state of the browser's history holds
   it.
3. The only account of the device opens.
4. The user chooses among several accounts, or signs in.

Before the page leaves for the login page it asks the server for `/health/live`. Without an
answer it stays and says so. `navigator.onLine` does not tell, because Chromium calls a device
offline that reaches only a server of its own.

A window without a file system, such as a private window of Firefox, cannot store a copy. The
sign-in says so, and the client opens such a login as one without "Remember this device".

`frame/notices.ts` turns `state` and the state of the update into a list of notices, the worst
first. It is a function without side effects. One text is in `index.html`, because the page shows it
before a script runs.

Under the state of the sync one line says that the device cannot start offline yet. It goes away once
the device is ready, and does not come back while the page is open. The device is ready when two
things hold:

- The first service worker is active. It installs only with [all files](#starting-offline-and-updating) of its
  build. `hasFiles` of `frame/update.ts` says so.
- Each open library is `whole` in the answer to `libraries`: a copy is shown, and no text of a large
  note is missing in it. The files of attachments do not count, because the client fetches a file when
  the user opens it.

The page shows the number of changes that wait for a decision. A field with such a change says so
and leads to [the place that lists them](#changes-to-decide).

React draws the page. The components are plain functions over CSS with variables for the light
and the dark theme, which follows the system. `Caught` in `frame/caught.tsx` is the one class, because
React lets only a class [catch a failure](#what-happens-to-a-failure) of the components below it.
The dialog is the `<dialog>` of the browser, which keeps the focus inside and closes with Escape.
When it closes, the focus goes back to where it was. The linter checks the names and roles for
screen readers.

A button that works for a while has `aria-disabled` and not `disabled`, because a browser takes the
focus from a disabled button. When the control that has the focus goes away in the entry beside the
list or among the tags, `library/focus.ts` gives the focus to the part of the page that held it. In
the entry that is the part that scrolls, so that the keys that scroll still work.
When that part goes away too, as with a whole library, the heading of the page gets the focus.

The browser may not have agreed to keep the copy of a device. Ten seconds after the page opens, the
button "This device" of the sidebar then gets a mark, and its dialog says that the browser may delete
the copy and what helps. This is no notice above the list, because it comes by a clock and not after
something that the user did, and a notice moves what is below it. The mark moves nothing. A dialog that
is open when the mark comes stays as it opened, because a new block would move its buttons. Each new
opening says what is true at that moment. The dialog keeps what the frame that first draws it knows
about the copy, and the same frame draws the mark or takes it away. A save of the setting that fails
after the user closed the dialog opens it again, and that opening is a new one too. When the failure
comes, the page asks the dialog element whether it is still open. It does not wait for the event of the
close, which React drops when the dialog leaves the page first.

A choice of a menu can take a while, as a new item does until the device has it. The menu gives the
focus back to what had it when the menu opened. When that control is a button and the choice returns
a promise, `holdKeys` in `ui/menu.tsx` drops Enter and the space bar that are aimed at the button,
because they would press it again. The hold ends when the promise ends, when the focus leaves the
button, and after 5 seconds at the latest (`HOLD`). Every other key goes on: Tab and Escape work
while a choice runs, and the list takes all its keys after a choice of its menu. While the hold
lasts, a title that is typed while the device makes a new item therefore opens no menu. After the
hold the button takes its keys again, also when the hold ended after 5 seconds and the device still
makes the item. A key during the save also keeps the new item from being selected ([the latest
input](#the-library)).

A held Enter presses a menu button and a choice of a menu once. The browser repeats the key while it
is down, and each repeat would press what has the focus. The menu and `MenuButton` drop a repeated
Enter. Enter held after a choice therefore does not open the menu again, and Enter held on the
button opens the menu and chooses nothing.

A notice or a new line moves what is below it. A browser drops a click when the mouse goes up over
another element than the one it went down on. While the main button of the mouse is down on a
button, a link, a row or a collection, the page therefore keeps showing the answers that it has.
`ui/press.ts` hears the press, and `useLive` shows the new answers after the click. A message below
the list that goes away after 8 seconds also waits for the click. A page that is
signed out does not wait for it. The press itself
takes the focus from a field and so begins a save. The promises that the client gives the page, such as
that save, therefore settle after the click too (`calmed`).

### The address

The address of the page names where the user is, so that a reload and Back and Forward of the
browser lead to the same library, collection, entry and reader. `ui/address.ts` reads it and writes
it with the history of the browser, and React has no router. The place is in the query and the path
stays `/`. The [worker](#starting-offline-and-updating) and the [static
server](#what-the-static-server-sends) therefore answer every address with the same page, offline too,
and a login comes back to the same `redirect_uri`.

| Address | Place |
| --- | --- |
| `/` | All entries of My library |
| `/?library=<id>` | All entries of the library of a group |
| `/?collection=<id>` | A collection |
| `/?in=unfiled`, `/?in=trash` | Unfiled, the trash |
| `/?files=<words>` | The entries whose files hold these words, found by "Search in files" |
| `/?entry=<id>` | The entry beside the list, when it shows one entry alone |
| `/?read=<id>` | The file in the reader |
| `/?decide` | [Changes to decide](#changes-to-decide) |

The parts go together in this order, as in
`/?library=<id>&collection=<id>&files=<words>&entry=<id>&read=<id>`. An address without `library` is in
My library. A part that is not an id in small letters, or not one of these words, counts as absent, and
so do empty words. A search in files keeps the place where it began beside its words: the list shows
the results, which cover the whole library, and "Back to the list" leads to that place. The words that
filter the list, the tags, the order of the list and a selection of several entries are not in the
address. The ids and the words of a search in files reach the history of the browser, and no title or
other text does.

Another library, collection, trash or unfiled, a search in files, "Back to the list" after it,
Changes to decide and an opened reader each add a step to the history. A word typed into the search
field, or a tag chosen, while the list shows a search in files leaves the search without a step. A
click on the place that the list shows clears the selection without a step. A
selection replaces the address of the step that is shown, at most every 250 ms: Firefox ignores the
history for a while after 200 changes in 10 seconds, and a held arrow key changes the selection many
times a second. A reload within those 250 ms shows the selection before, and so
does Forward after a Back within them, because a page can change only the step that the browser
shows. The browser takes no change of the address while the page unloads.

Back, Forward and a reload arrive at the whole place of their step. A step without an entry selects
nothing, also after a selection of several entries, so no button acts on entries that the list does
not show. A step with an entry selects it only once the list of that place, with the words and tags
that are typed, holds it; until then nothing is selected. A step with a search in files puts its words
into the search field and shows the results that the tab has for them, or asks the server again; its
entry waits for the answer. Without one, as offline, the page says why, nothing is selected and the
address stays, so "Search in files" with the same words asks again and selects the entry and opens its
file. Until an answer comes the list shows the entries that the words match in their fields, so an entry
chosen there leaves the search, as a typed word does. The entry and the file that waited for the
answer leave with the search: a field that the user empties selects nothing, and an entry chosen
there is selected alone, so neither opens the file of the address. An arrival closes an
open menu of a row, whose choices belong to the rows of the place before. An arrival at an entry that
is among the rows that the user picked and the list of the same place shows keeps the selection, and
the address then names the entry beside the list. The reader keeps in its step the entry it was
opened for while the list below it changes, and it closes with a step back to the step it was opened
from and writes that entry there, also when a selection changed that step after a Back. So a file that
Enter opened from the one row left of several closes to all of them, whether the other rows come
back to the list before or after the close. A reader that the page opened at its start closes in
place.

"Show" of an item under Related items leads to All entries with that item, without the typed words and
tags, because All entries holds every item that is not in the trash, and a related item in the trash is
not listed. Zotero, too, switches to the library when the collection does not hold an item that it is
asked to show. The move adds a step, unless All entries is already shown, so Back returns to the entry
that it was shown from, and a reload opens the item and its file again.

**A place belongs to one account.** The state of each step names the account whose place it is: the
id of the account with "Remember this device", so that [a reload](#the-page) opens it again, and only
a mark without the box. A link and a new tab name no account, and the account that opens takes the
step over. Back and Forward to a step of another account, and an account that opens at a step of
another one, show the first place of the account that is open and write it over that step. A sign-out
and an order that ends the account set the address back to `/` and drop the correction that waits, the
notice and what the tab keeps. "Switch account" keeps the address until the page reloads, because the
browser may first ask about a text that is not saved and the user may stay. After the reload the choice
of an account starts at `/`. A session that ends leaves the page open at its place, because the tab may
hold text that is not saved. "Sign in" then leaves for the server, and the login comes back to `/`.

**Back over a dialog.** Back and Forward while a dialog or a picker is open close it as Escape does,
and the place stays: `ui/dialog.tsx` sends the dialog a `cancel` event and `ui/address.ts` returns the
history to the step of the dialog. The next Back moves. A dialog that asks "What you typed here is not
saved." before it closes asks it then; "Go back" keeps the dialog and "Discard it" closes it, and the
place stays in both cases. The dialog that looks up identifiers asks it too, also at its Cancel, and
Back over the question answers "Go back". This is what a modal dialog means: the page behind it does
not change while it is open, so no form or picker acts on records of a place that it does not show. It
is also what the Back gesture of a phone does to a dialog, which the HTML standard calls a close
request. A click inside a dialog that leads elsewhere goes at once, because nothing behind a modal
dialog takes a click.

The reader is a place, so Back closes it. While a comment is not saved, browser Back and a sync that
takes the file away ask the question of Close first, and the reader and its address stay unless the
user gives the comment up.

**A place that is gone.** A reload, Back, Forward and an address typed by hand arrive at a place that
another tab or device may have changed. The page then shows the nearest place that is there, writes
its address over the old one without a new step, and says once above the list what was gone:

| Gone | Shown |
| --- | --- |
| A library that is not among those of the account, or that the account lost | My library |
| A collection in the trash or deleted | All entries of its library |
| An entry that is deleted, or in the trash while the place is not the list of the trash | Its place, nothing selected |
| An entry that is no longer in the trash, while the place is the list of the trash | The trash, nothing selected |
| An entry that the list of the place does not hold | Its place, nothing selected |
| A file that the reader does not show | Its entry |

The reader shows a PDF that is the entry itself, or a PDF below the entry that is not in the trash,
and only with the right to read files. `library/arrival.ts` holds the rule of a place: its collection,
its entry, the list and the file. The page applies it at each arrival, each time it writes another
entry or file into the address, each time the tree changes, and each time the entry or the file is
deleted or goes into or out of the trash. So the page writes no address that a reload would refuse: the
file of an entry that has left the list does not open in that list, and a collection, an entry or a
file that sync takes away leads to the same nearest place with the same notice, the reader closes, and
the address follows. Between arrivals the list is asked only while a file is open. A selection comes
from a row of the list or from an action that puts the entry there, and [the order that the owner
keeps](#what-a-screen-reads) for a list may miss a new entry for up to half a second, while the pane
may still show an entry that has left the list. Only the list of the trash holds entries in the trash; a search in files that
began there shows none. On a copy that is not `current` in the answer to `libraries` a place that the
check finds gone waits. `current` says that the server has listed the libraries since the device opened
its copy, and that the copy holds every change up to the head of that list. The address that the page
opens with, from a link, a new tab or a reload, also waits for a list that the server made after the
page opened (`listed` in the answer to `state`): the tabs of a device share one copy and its last
list, which may be older than the link, and the device may be offline. The check asks for the state
and then for the libraries itself, so that two answers that come apart cannot pair a new list with a
copy that was current against the old one. A stored copy may be older
than a collection, an entry or a file made elsewhere, so its link stays in the address, with nothing
selected, until sync brings the record or confirms that it is gone. The check asks for the tree and the
records itself, because the answer to `libraries` may come before that of the tree. A collection that
the user moves to the trash in the tree leads to All entries without a notice, once [the device has
taken the edit](#the-library). Entries that the user moves to the trash, restores or deletes from
the list get none either: the sidebar moves the place and the list moves the selection once the client
has stored the change, before the copy answers that the record is gone, and a check whose place changed
meanwhile does nothing.

While a dialog of the library is open, a change from another tab or device moves nothing: the check
waits until the dialog closes and then looks at the place as it is. So a question acts on the place that it shows,
and a collection that goes to the trash and comes back while it is open leaves the place as it was. The
first check of an arrival does not wait. A place that sync took away comes back when it holds again:
until the user presses a key or clicks, or Back or Forward of the browser arrives at a step, also one
with the same address, the check looks at the place it left at each change of its collection, its
entry or its file, and arrives there again without the notice. A fixed wait would
still fall back when the collection stays away longer, and no answer tells the page that another tab
has ended its edits. The words and tags that the move cleared stay cleared.
`frame/library.tsx` calls a library unknown or lost only after the server has listed the libraries
since the arrival (`listed` in the answer to `state`), because the list on a device may be older than a
group that the account joined elsewhere, or joined again after it lost the group. Until then the page
shows "Loading", and a group that the server lists opens. A group that the account loses while it is on the screen has [its own
notice](#an-ended-session-an-order-and-lost-access), and the page shows My library without a second
one.

**What a tab keeps.** The tab keeps, for each library, the last place without the reader and the
collections that are open in the tree, both for the account that is open. A click on a library in the
sidebar leads to its last place, and the tree is open as it was. With "Remember this device"
`sessionStorage` holds both under the id of the account, so they outlast a reload of the tab and leave
it never, and another account in the same tab reads none of them. A sign-out, a switch of accounts and
an order that ends the account delete them. Without the box the client stores nothing, so they last
while the page is open. A reload of such a tab needs a login, which starts at `/`, or opens an account
stored on the device, which starts at its first place.

### What a user types

`Typing` in `ui/typing.ts` holds every text that is saved without a button: the fields and the
creators of an entry, a tag that is being added, a note, and the comment of an annotation. The rule
is that such a text is either stored on the device, or on the screen with the reason, or among the
[changes to decide](#changes-to-decide).

A text stands on a value of the device with its version. On top of that it holds two things of
its own. It is open while either is there, and at rest while neither is:

| Part | Meaning |
| --- | --- |
| The draft | What the user types. It begins at the first key and ends when a save is asked for or the user takes it back. It keeps what its first key read until then |
| The saves that wait | One entry for each save that was asked for, with the words of that moment and what the first key of their draft read. They run one after the other |

Whether the words of the draft equal the stored ones does not open or close anything. A draft that
comes back to the stored words stays a draft until it is saved, which then sends nothing, or taken
back. A field for a tag that becomes empty asks for its save at once, so emptying it ends its draft.

- The first key keeps the version that the user saw. A value that arrives later from another device
  does not change it, so the server can see the conflict. `begin`, given to `useTyping`, reads more
  at the first key. "Add a tag" for several entries reads the versions of their tags there.
- Saves run one after the other, and each builds on the one before it. A save sends the words that
  it was asked for, also when it waits for the save before it. No answer drops a save that waits.
  When the user types the words of the first save again while a second one waits, the second still
  goes out. What the user typed after a save was asked for is a new draft, and it stays open.
- The answer to a save is one of three. The text is stored, and the next save builds on it. Or the
  text is in another place, because the device refused it at once or because it became a tag. Or
  it is not saved, and it stays with the reason until it is saved or taken back. When no draft and
  no later save is there, the words that were not saved become the draft again, with what their
  first key read.
- A text of a tag takes the place of no other text. Each one becomes a tag of its own, so the value
  of its field stays empty after every save. One that is not saved waits, with its reason and what
  its first key read, also when a later one is stored, and it becomes the draft again when nothing
  else is open there.
- Escape ends the draft and brings the stored value back. If a save is on its way, the stored value
  is a new draft, so the next save takes it back at the device too. For a tag that value is empty,
  so Escape leaves its field empty after any number of saves.
- The owner answers in order. An answer about the entry that comes after the answer to a save
  therefore has that save in it, and a text at rest shows it. While the mouse is down on a button
  both wait and can come the other way round, so the text looks whether the entry already has the
  save.

The kinds of text differ in a table of five values, the `Kind`:

| Kind | At rest it shows | It is saved |
| --- | --- | --- |
| A field, the creators | The newest value of the device | When the user leaves it or presses [the key that saves](#the-keys-in-a-field) |
| A tag | Nothing | Like a field |
| A comment | The newest value of the device | 1 second after the last key, 5 seconds after the first unsaved key at the latest, and when the user leaves it |
| A note | What the editor has. The page [offers a newer version](#notes) | Like a comment |

The reason why a text was not saved goes with the next key in a field. In a text that is saved while
the user types it stays until the next answer, because it would come and go with each save. It goes
when the words are the stored ones again.

#### The keys in a field

`actOf` in `library/keys.ts` says what Enter and Escape do in each kind of field, and `boxes` in
`library/pane.tsx` gives each field of an item its kind. The fields of a file and of a link have one
line.

| Field | Enter | Shift+Enter |
| --- | --- | --- |
| A field of one line, the title of a file or a link | Saves | Saves |
| The title of an item and Rights | Saves | Begins a line |
| The abstract and Extra | Begins a line | Saves |

- Escape takes back what is typed and leaves the focus in the field while the field stays on the
  screen. A field that goes away with what was typed, as one the user may no longer edit, gives the
  focus as any control that goes away does ([the page](#the-page)). In a field that is not open
  Escape goes to the list.
- A key that belongs to a composition of an input method does none of this.

`Texts` holds the open texts of one library, of one open file or of one dialog. A text that could not be
saved is still there when the user comes back to its place. A text counts from its first key until the
device has it. What is typed into a note before the editor is here counts until the editor holds it, or
until its own save has ended. When that save fails and the editor is still not here, the paragraph comes back
with its reason, in front of what the user has typed since. The cursor or the selection stays at its letters.
During a composition of an input method the paragraph waits for the end of the composition. When the save fails
after the editor has opened, the paragraph counts, and the editor takes it when the user comes back to the note
while no save of the paragraph is under way.

`watchTexts` looks after all texts of an account. The tab objects to being closed while one of them is open,
on every screen. The texts are saved while the browser asks, and when the tab is hidden. An update asks the
same question by a script. It saves nothing then, because the user may be in the middle of a word. `watchTexts`
also saves and counts them for [a tab that signs out](#texts-at-a-sign-out).

When the user may no longer change an entry, a text of it that could not be saved stays on the screen with its
reason. A field, the creators and the field for a tag take no input then, and Escape discards the text. A comment
of an annotation is at the top of the list in the reader.

`NoEditor` in `note/early.tsx` is what the pane of a note shows while there is no editor: while it loads, when it
did not load, while the note [asks about parts that an edit removes](#notes), and when the right to change the note
went while something typed is not saved. It shows the address that was typed for a link, the text of the note, the
paragraph that was typed before the editor was here, and the reason why that paragraph is not saved. When the text
from the editor could not be saved, that text stands in the place of the stored one.

**A text with a button.** What is typed into the dialog of a group, the dialog for a new group, the dialogs
for the name of a collection, the dialog for the new name of a tag and the dialog for a link is a `Form` of
`ui/form.ts`. It is in `Texts` like every other text, so it holds the tab, and a sign-out in any tab counts
it. Only its button saves it.
Closing the dialog, hiding the tab and a count send nothing. The dialog that renames opens with the old
name selected, so the first key replaces it. The address that is typed for a link of a note is a
`Form` without a dialog. It is in its field again when the user comes back to the note, and Escape in the field
discards it. The editor does not know then where the address belongs, so "Set the link" asks for a cursor in the text
first, and again when a newer text of the note came in. With a selection it links the selected text. With a cursor it
changes only a link that has the address from which the user started, and makes a new link anywhere else. `relink` in
`note/relink.ts` first tries this on a copy of the note, with an address that nothing else has, writes the copy and reads it again. When no link is left there, as
in a block of code or on a line break, the note stays as it is and the address stays in its field with a reason.
Without the right to change the note, and while the note asks about its parts, the address can only be read, copied
or discarded.

- Cancel, Close, Escape, and "Leave the group" and "Delete the group" first ask whether to discard what was
  typed. "Go back" leaves everything as it is. `useGuard` and `Dialog` in `ui/dialog.tsx` do this for every
  dialog. While they ask, the rest of the dialog is `inert`.
- Chromium closes a dialog at the second Escape without asking the page. `Dialog` then opens it again.
- While the dialog waits for the answer to its button, its fields take no input. In the dialog of a group they
  take none under an open question either. "Delete permanently" and "Leave" therefore have no text to drop.
- When the user loses the right to a change of the group, a field with a typed text stays without its button
  and takes no input. The text can be copied, and it goes when the dialog discards it.
- An answer that comes after its dialog was closed changes no other dialog. Each dialog of a library clears only
  its own `Form`.
- A user can discard the text of a dialog of the library while its save runs. The save goes on, and a failure
  then stands in the message below the list.

The name, the description and the two rules of a group are one such text, a `Draft` in `frame/groups.ts`,
because they are one change with one version at the server:

| State of the draft | It stands on | What Save sends |
| --- | --- | --- |
| `typed` | The version that the dialog showed at the first key | That version. A newer one that arrives changes nothing |
| `sent` | The same | The same version. The server did not take the change, or gave no answer |
| `compared` | The newest version of the group that the device has. It moves on with each newer one, but not while a save is on its way | That version. The dialog shows what the group has in it under each field that the user changed |

A field that the user has not changed shows the newest group. The draft keeps what each field showed when the
user began to change it, and Save sends the fields that differ from that. A description that somebody else wrote
after the first key and that the user then cleared is therefore sent as an empty one.

Only a press of Save leads from `typed` to `sent`, so no text goes onto a version that the user did not see.
A change of the members makes a new version too, also when the user makes it in the same dialog. In
the state `typed`, Save is then refused once and shows the group before the next press.

### Words

Each folder of screens has its texts in its own `texts.ts`, and no other folder reads them. What two
folders say is in `ui/texts.ts`, such as the names of the fields and the reasons why a file did not
open. `ui/format.ts` writes each count, size, day and time. A second language would be a second
object for each table.

One thing has one name on every screen:

| Word | Meaning |
| --- | --- |
| Entry | A row of a list: an item, a note, a file, a link, an annotation or a collection |
| Item | A reference, which has a type and creators |
| Link | An attachment without a file. The address in it is a web address |
| Relation | What connects two items |
| Member | Somebody in a group. An account is what signs in |
| Move to the trash, restore | What can be undone, also for an annotation in the reader |
| Delete, permanently | What cannot be undone |
| Remove | To take something out of a set: a tag, a relation, a member of a group, an item of a collection |
| Waits for the server | A change or a file that the server does not have yet |
| Needs your decision | A change that the server or the device refused |

`words.test.ts` in `client/src/ui` fails when a table has one of the names that were given up, and when
another module than `ui/format.ts` writes a size, a day or a time.

### What happens to a failure

A refusal is an answer: the server or the disk does not take something, and the screen says why. A
fault of the client is none. It goes to the console once, with its message, and the user hears that
something went wrong.

| Where it happens | What follows |
| --- | --- |
| `file`, `link`, `search`, `translate`, `unpin` and `dismiss` of `host/tab.ts` | They answer `failed` and never reject |
| `keepAdded` | It answers `null` and never rejects, also when the disk is full. The dialog says that the setting is not saved |
| `edit`, `quote`, `attach`, `losses` and `signOut` | They reject. The code that calls them tells the user |
| A question of a screen | The screen keeps its last answer, and the tab asks again within 5 seconds |
| The database cannot be read | The lanes of the sync go on after a minute, and the refresh of the session after 5 seconds |
| A worker of PDF.js ends, or a task fails in it | The reader says which page is not drawn, that a selection has no text, and how many pages the search could not read. It leaves out links and small pages without a word. The cause is a warning in the console, because a broken file causes it more often than the client |
| A component cannot be drawn | `Caught` shows the reason and offers to load the page again. Without it React would leave an empty page |

Nothing tells the user about a fault in an event handler or in a promise that no code waits for. The
browser writes it to the console.

### The library

`library/view.tsx` holds what the user looks at: the tags, the words, the order and the selected
records. The place, the search in files, the entry and the reader come from [the
address](#the-address). The sidebar, the list and the entry beside the list get their data through
`watch` and share one context, `library/desk.ts`.

**The window.** The end of `library/library.css` has the layout for three widths of the window. A
`rem` of a width is 16 pixels there.

| Width | The sidebar | The entry |
| --- | --- | --- |
| Up to 45rem | A strip above the list, at most 30% of the height. The places are on its left and the state of the sync with the buttons of the device on its right | Below the list |
| Up to 80rem | 14rem beside the list | 19rem beside the list. Up to 56rem it is below the list |
| Above 80rem | 17rem beside the list | 18rem to 26rem beside the list |

The page of the library never scrolls as a whole. The sidebar, the list and the entry scroll each by
itself. The head of the list stays above the rows while they scroll. The place of the rows is
therefore never lower than the head and one row together, whatever the list shows above it, or the
head would cover every row. Where the entry is below the list, the list is as high as its bar, its
messages, its head, one row and its foot need, and at least 13rem up to 45rem and 16rem up to 56rem.
The entry is at least 9rem and 12rem high there. A window that is too short for the two scrolls them
together beside or below the sidebar. Where the entry has 19rem, the role of a creator stands on a
line above the names, so that a name of 12 letters fits its box.

The layout promises what one click shows for a window of at least 480 by 720 CSS pixels, and for no
smaller one. In such a window the list shows its head and has room for one whole row where its scroll
stops at the edge of a row, and after one click on a row the first field of its entry is in the
window. This holds while the page shows all of these at once: a library of a group with the button
"Group" beside its heading, the notice that the device is offline, the mark on "This device", the
heading of a search in files, the message that more files match, and a vertical scrollbar of 17 pixels
beside the content. Up to 45rem that heading shares its line with "Back to the list". In the font of
the trials at least 48 pixels are left below the first field, room for two more lines of text. This
holds also while a confirmation below the rows says that entries went into a collection, because it
takes one line. It holds for an entry without a line above its fields. An entry with such a line, as
"waits" while a change of it has not reached the server, is not covered, and its first field can end
lower. More above or below the rows than that, or a wider font, can put the first field below the
window.

A window of at least 480 by 160 pixels that is smaller than that gets a smaller promise: the content
scrolls, scrolling reaches every control, and nothing is cut off for good. In the reader the pages
keep 4rem of height, and up to 45rem the pages and the list of the annotations below them keep 7rem
together, also with the search open. The reader scrolls as a whole when the window has no room for
that. Up to 45rem the name above the places of the sidebar scrolls with the places, so that a low
strip still shows them. A window that is narrower than 480 or lower than 160 pixels gets no promise.

A name that does not fit ends with dots, and the page draws at most 500 letters of the name of a
collection and 200 of a tag. For a collection or a tag of the sidebar, for the colour button of a tag,
for the place above the list, and for the collection in the confirmation below the list, the whole
name appears when the pointer rests on it. `whole` in `library/plain.ts` makes it, so it is one line
without the characters that turn the direction of a text. Above the list that covers the words of a
search in files too. A title of the list is whole in the entry.

**The list.** It draws the blocks of 50 rows that are near the window and leaves the others out. A
row has a fixed height, so the height of the whole list needs no measurement. While a new order is
computed, the list shows the old one, and it changes the number of rows and the rows together. A
key that the user types meanwhile replaces the order that is not asked for yet, so the database
never works on more than one old search. An answer for a place that the user has left is not shown.

The selection holds ids, and only the active row has an index. When a change moves this row, the
list asks for its `place`. A range asks for `ids`, so 100,000 entries can be selected without their
rows. After a deletion the list selects the next row, unless the user has selected something else in
the meantime.

**What an action acts on.** The selection holds what the user picked, and the list does not keep it
in step with its rows. The question `chosen` in `core/read/chosen.ts` takes the picked records with
the order of a list and answers from one read of the database, as the owner answers every question
inside one `db.look` in `host/owner.ts`. For each record it gives the kind, whether the list holds
it, and the versions of all its memberships, its tags and its collections, with those that it has.
Whether the list holds it comes from the order of that same commit, never from an order that the
owner kept from before a page, so an item that left a collection in that page is not listed while
its versions already say so. `chosenOf` in `library/list.tsx` asks it once and keeps the picked rows
that the list holds. Every action on the selection asks it when it starts and builds its edit from
that one answer, so no page from elsewhere can come between the records that it acts on and the
versions that it sends. These are a button of the bar, a choice in the menu of a row, the key
Delete, each question, a drop and the first key of "Add a tag". Delete hands its answer to the trash
or to its question. "Add to collection" opens its dialog at once, so keys typed after the choice go
into it, and the dialog acts on the answer that the choice asked for. When the device refuses an
addition at once, because the item has another edit of that collection waiting, the message after
the dialog or a drop counts what was added and the changes that were not taken, which wait under
"Changes to decide". A question names what it got and acts on exactly that. A drag carries the
picked rows with the order of its list, so the drop asks `chosen` of that order when the rows land.
The sidebar takes only a drag of its own library. A row of the list and a collection of the sidebar
name their library in a type of the drag, `application/x-xotero-library-<library>`, beside the type
of what they carry, because `dragover` can read the types of a drag and not its data. A collection,
the list of collections and a tag take a drag only when that type names the library shown, so they
do not light up under a drag from a window that shows another library, and its drop adds, tags or
moves nothing. An entry or a collection of the shown library has the id of the dragged one only
when an API client made it so: a new record gets a UUID of version 7 from `mint` in
`core/time.ts`, and a copy into another library below gets a UUID of version 8 of its own.
When the edit is stored, `tagAll` and `collect` look at each item once more, only to leave out an
item that already is as wanted, as every edit of many records does. A move to the trash and back
reads the cell `trashed` and the family then.

The count below the list, the entry beside it and the bar show `useChosen`. For one picked row or
none it is the selection itself. For several it asks `listedOf`, which reads all `ids` of the order,
after each change of the selection and of the library. Until the owner has answered for the picked
rows of the moment, it shows the set of the last answer, so the entry beside the list and its "Add a
tag" decide nothing from rows that the owner has not looked at. A row that only moves is no change
of the entries. A row that leaves the list therefore counts nowhere, and a row that the user adds to
the selection afterwards starts a selection without it. The export offers the set that `useChosen`
shows, because it changes nothing, and it opens at once, so its focus goes back to its button.
`useChosen` also names the picked rows that the last answer left out. A click with Control, or
Control and Space, that takes off the last picked row that the list shows leaves nothing picked, so
a row that left the list does not become the entry beside it.

One picked row is the entry beside the list, and it stays there when it leaves the list, because the
user may be typing in one of its fields. `chosenOf` gives it as it is, so the bar, its questions and
the export take that entry, which the user sees, as its own fields do. The keys of the list look at
the rows of the list, so Delete and the key Menu do nothing for it, and Control or Shift with
another row selects that row without it. The key Menu asks `listedOf` only to know whether the list
holds a picked row. The menu asks `chosen` to know whether it offers "Duplicate", and a choice of
the menu asks `chosen` again when it runs.

The keys of the list take effect one after the other, and they wait while a new order is computed.
Enter waits only for the keys before it, not for a new order. With Control, an arrow moves the
active row and leaves the selection, and Space adds the row or takes it out. New words, tags or
another place also take out of the picked rows what the list no longer has, as Zotero does, so
words that are cleared again bring none of them back. A selection that changes while the list looks
is looked at again. When the order changes meanwhile, the look of the new order takes over. A click
on the head of a column sorts and gives the focus to the list, so the arrow keys go on there. A head
that the key Tab reached keeps the focus. The list draws its focus ring around its active row, and
around itself while it has none.

**A place.** Each change of the place that the list shows clears the search words and the chosen
tags, as a click on another place in Zotero does: a click in the sidebar, Back and Forward, the move to
All entries after a collection went to the trash, and the nearest place after a place is gone. The view
does it where the place of the address changes, so no way to move can leave it out. A click on a place
while the list shows a search in files clears them too. A click on the place that the list shows keeps
them, and so does "Back to the list". When a collection closes and the shown collection is inside
it, the list shows the collection that closed, whose row stays in view. Zotero moves its selection
in the same way.

**The key Delete.** Where the list shows a collection, Delete asks and then takes the selected items
out of that collection only. They stay in the library and in their other collections, as in
Zotero. In every other place Delete moves the selection to the trash without a question, and in the
trash it asks before a permanent deletion. "Remove from this collection" and "Move to the trash" in
the bar and in the menu of a row ask nothing, because the user chose them by their name. A
collection goes to the trash only after a question, from the key Delete and from its menu. The
question counts the collections inside it, which go with it, and says that its items stay in the
library.

Each question acts on what it read when it opened. The question before items leave a collection
takes their memberships from the answer of `chosen` that opened it, and the question before a
collection goes to the trash reads the cell `trashed` of the collection. Its answer sends those
versions as bases. An edit from elsewhere while the question is open therefore comes back as a
conflict and is not undone. The answer to the question before a collection goes to the trash waits
for the edits before it, as every edit of many records does. Then it reads the collections again,
and asks once more if the set that goes with it has changed, also when as many collections go as
before. If another dialog is open by then, it does not ask over it: nothing goes to the trash and
the message says that the collections inside changed. When the collection is no longer among them,
because it or a collection above it went to the trash elsewhere, nothing goes to the trash and the
message says so. The sidebar leaves out every collection inside one in the trash, so the set that
would go with it can no longer be seen. When the collection that the list shows goes to the trash,
the list moves to "All entries" only if the place is still inside it when the edit is stored, and
only if the device took the edit. Until then the place and its words stay, through the question
and the edit that waits, also when [sync](#the-address) takes the collection away while the question
is open and brings it back. The move starts from the place that the list shows then, so it also
clears words typed there meanwhile.

**The latest input.** `ui/inputs.ts` numbers the inputs of the user: each press of a pointer, each
key, each click and each drop, counted at the window before any handler runs. Shift, Control, Alt
and the command key alone are no inputs. Work that waits for an answer keeps the number of the input
that began it. It changes the selection, moves the focus or opens something only while that number
is still the latest. This holds for the entry that a save has made (a new item, note, file or
link), for a note below an item and for opening an entry. In the sidebar it holds for a new
collection that the list would show, for the dialog that renames one and for the focus after one
went to the trash. So a new entry is selected only when the user did nothing else while it was
saved. A dialog that adds items by identifier or from a file is the exception: it is modal, so a key
while it adds can only have gone into the dialog, and it selects its new item when it is still open
at the end of the save. Enter opens nothing when another key follows it, also a key of the list.

**A double click** on a row opens its entry, and so does the key Enter when the list shows one
selected row alone. With several picked rows Enter takes the set that `useChosen` shows, so it opens
the one row that is left when the others have left the list. For an item that is the first PDF below
it that is not in the trash, and for a file that is a PDF it is the file itself. Both open in the
[reader](#the-pdf-reader), as "Open" does, and the focus is on the list when the reader closes. A
note gets the focus in its editor. Every other entry gets the focus in the entry beside the list: on
its first control that takes input, or on the entry itself when it has none. The entry itself is the
part of it that scrolls, so that Page Down reads on in an entry that has no control. For an item,
that control is "Top" in the bar of its parts, one Tab before "Files and notes". An entry in the
trash, or in a library that the user may only read, can be without one. Nothing opens with Control
or Shift, on the head, or with several selected rows. A double click also opens nothing on a row
that was one of several rows of that set before its first click. The key Tab leads from the list,
past the heads of its columns, into the entry beside it.

The list opens nothing itself. `view.tsx` holds one `Wish` of `ui/selection.ts`. A wish names a
record, says whether to write into it or to open it, and says where it stands: it waits, it is
allowed, or it is gone. A double click names the row under the pointer. Enter names the one
selected row at its key down, or, when earlier keys of the list still wait, the row that they leave
selected. The list then watches the current `place` of the record in the order that it shows, by
its place and filter, whether its row is drawn or has scrolled or moved away, and asks again in
each new order. The wish waits while that place is not known, is allowed while it is an index, and
is gone once it is none or once [a later input](#the-library) came. A gone wish stays gone, also
when its row comes back. The view takes no wish that is gone. The entry beside the list grants a
wish for the one selected row when its target is there (`grant` in `library/pane.tsx`): the reader,
once the files below the item have said which one is a PDF, or the editor of a note, once its text
is here. It acts once the wish is allowed, whether the target or the place came first, and ends a
gone wish without acting. An answer that comes after the selection has changed is thrown away. Each
file says itself whether it is in the trash and whether the item is still its parent, because the
list of files in the answer of the item can be older. A new item and a new note get the focus in their first text through the same wish.
`reading` in `library/file.tsx` makes every reader and gives it the key of its file, so React never
keeps the open file of one reader for another.

**A menu.** `Menu` in `ui/menu.tsx` is the menu of the rows of the list, of a collection, of a tag
and of a button. A press of the mouse outside the menu closes it, also on the list or on the row
that it belongs to. A right click on another row therefore closes the menu and opens the menu of
that row. Only the button of a `MenuButton` is left out, because its own click closes the menu.
A scroll outside the menu closes it too, because the row that it belongs to moves away. Escape, Tab
and a choice give the focus back to what had it when the menu opened, and so does a menu
that goes away while the focus is in it, without scrolling to it. A `MenuButton` with a `scope`
closes its menu when the scope changes, as "To a note" does when the file moves to another item.

**The bar above the list** has the actions for the selection. "Move to the trash" and "Restore" are
icons. Each has its words as its name and as its `title`. "Delete permanently" is a word. The
buttons are disabled while nothing is selected. The menu of a row says each action in words. It also
has "Copy to library" and, for one item, "Duplicate", which the bar leaves out, as Zotero does.

**The entry beside the list.** One answer brings all of it but the titles of the related items. A
second question brings those. Until its answer is here, the list of the related items has
`aria-busy`, because a list that still loads looks like the list of an item without relations.
A file, a link or a note below the item that the entry shows stays there only for the selection that
showed it, so a click on the row of the item shows the item again.

**A tag for several entries.** Rows that are dropped on a tag of the sidebar get the tag. With
several rows selected the entry beside the list says how many and has "Add a tag", which gives the
tag to every selected item. `tagAll` in `library/edits.ts` sends one `item.tag` for each item that
does not have the tag when its edit is stored. The bases come from the answer of `chosen`. A drop
asks it when the rows land. "Add a tag" asks it at the first key of each text, so a page that comes
while the user types changes no base, and an item that had no cell of the tag sends `null`. A change
from elsewhere in between therefore comes back as a conflict. The text belongs to the set of
selected entries that `useChosen` shows, and its key in `Texts` names them. A row that moves, or
that leaves without being picked, changes neither the key nor the draft. A text that the device does
not take comes back with the same entries and with the versions of its first key, and other entries
show their own field. A text that no selected entry can have is not kept. The message says why, and
the field is empty again. Escape takes back what is typed and leaves the focus in the field, as in
[every field](#the-keys-in-a-field).

A [draft](#what-a-user-types) of "Add a tag" begins at a key in a field whose draft has ended. Its
`begin` asks `chosen` for the entries of the field, so the rows that the list holds and the versions
of their tags come in one answer. The draft keeps them until it is saved or taken back, also when
its words come back to those of a save before it, so a change from elsewhere between the first key
and the save comes back as a conflict. Each save waits with its own words and versions, and words
typed while it waits are a new draft. A second Enter during a save asks for nothing, because the
first one ended the draft. A field for a tag that becomes empty, by Escape or by deleting the words,
asks for a save at once. That save sends nothing and ends the draft, so the next key reads new
versions, and the tab does not object when it closes.

**The parts of an item.** A bar in the entry of an item names "Files and notes", "Tags" and
"Related" with the number of entries, tags and items in each, as the side bar of Zotero does.
"Related" counts the items that its part lists, so not those in the trash. It takes the total of
that list, which goes on past the 500 rows that the part shows. While the list for the current
relations has not answered, also after an earlier answer, it counts every relation, so an older list
never holds the count. `Parts` in `library/pane.tsx` makes it. The bar stands outside the part of
the entry that scrolls, so it stays in view. It is above that part, and below it in a window up to
45rem wide and at least 45rem high, where a bar above the fields would break
[the promise for 480 by 720](#the-library). A press on a part scrolls it to the top and puts the
focus on its heading, so the next Tab reaches the first control of the part. A part without a
control, such as the tags of an entry to read, passes that Tab on to the first control after it.
"Top" scrolls back and puts the focus on the type. When the page around the entry scrolls too, as in
a window 160 pixels high, "Top" also brings the type into view there. In an entry to read the type
is a text that takes the focus but is no Tab stop, so that "Top" never puts the focus on a link
further down. The bar names a part while the user may change the entry, and otherwise only while the
part holds something, so it never names a part that the entry does not show. An entry with no part
to name has no bar. A short entry that does not scroll has the bar too.

**A field** is [a text that is saved when the user leaves it](#what-a-user-types). The creators are
one cell, so the whole group of fields is one text.

**A tag, a collection, a relation and the type** are stored with one click. The words of a new tag
are a text of their own until the tag is stored. `Chain` in `library/chain.ts` remembers the click
until the screen shows its result. The same click again sends nothing. Another value goes out on the
version that the first one got. Two quick clicks are therefore no conflict.

**A change of the type.** `library/types.ts` has the fields that the screen shows for each type.
They are those that the server fills when it takes an item over from Zotero. Each field is a cell
of its own, so a change of the type deletes no value. A field that the new type does not have is no
longer shown, and a dialog names the filled ones first. They are back when the type is changed
back.

**Many records at once.** `library/edits.ts` sends them in edits of 200 commands, which
`slicesOf` in `ui/slices.ts` cuts. A permanent
deletion counts the records that its commands take, so an edit of it takes about 200 records and
can hold fewer commands. Another edit can
come between two of them, and a full disk stops the rest. The message says how many were changed. A
change that the device refused at once does not count. The message says how many of these there are, and
that they are under [Changes to decide](#changes-to-decide).
One such change begins when the one before is stored, so a second click finds nothing left to do.
Only an item can be in a collection or have a tag. The message says so when the selection holds a file or
a note.

**A tag of the whole library.** The menu of a tag in the sidebar renames the tag and deletes it, and
F2 renames it. Both open a dialog, and only its button changes anything. `renamingOf` and `removeTag`
in `library/edits.ts` make the edits.

**A duplicate.** The menu of a row has "Duplicate" when `chosen` gives one item, and the choice
makes a new item with the fields, the creators, the tags and the related items of the item that
`chosen` gives when it runs, in one save. `duplicate` in `library/copying.ts` makes the edit. It
reads the item with the question `branches`, so while the device has only part of a sequence of
pages it duplicates nothing, as a copy does: "This device has only part of the latest changes of the
library, so nothing was duplicated. Duplicate again once it has all of them." Such a page can bring
the title of an item without the authors that a later change gave it, because the feed keeps each
cell at its last change. The new item is in the collection on the screen and in no other, and has no
notes, files or annotations, as in Zotero. It is selected with its title in edit, because the next
step is usually to change it. The results of a search in files show no collection, so a duplicate
made there is in none, and the list goes back to all entries to show it. A search in files that
began in Unfiled goes back to Unfiled, which shows the duplicate because it is in no collection.

**A copy into another library.** "Copy to library" in the menu of a row and a drop of rows on a
library in the sidebar copy the picked entries that the list shows, as `chosen` gives them, into a
library that the user may change. The choice in the menu asks `chosen`, and its dialog opens at once
and copies that answer, as "Add to collection" does. The menu opens only while the screen shows the
arrival of the right click or of the key Menu, and only when no input came after it, so Back or a
click while the menu waits for `listedOf` or `chosen` leaves it closed. The list hands the key Menu
to the screen at the press, with a promise of the rows that it finds, so the screen takes the
arrival and the count of inputs at the press and checks both after its last question. The
sidebar hands the text of a drop to the library screen. A drag whose order is of another library
copies nothing, because the id of a record is unique only in its library: a program can give an
entry of a group and one of the personal library the same id, and the entry of the screen could
then go with its files. Otherwise the screen asks `chosen` of the order that the drag carries with
`droppedOf`. A picked row that left the list is not copied, and neither are its files. The item
comes with its tags, its notes, the images of its notes, its files, its links and its annotations,
and without its collections and its related items, as in Zotero. Children in the trash stay behind.
An image of a note comes when the saved text of any note of the selection shows it, so a paragraph
moved into another note keeps its picture, and an image that no note shows stays behind. The copy
reads each text with `clean` of `note/tree.ts`, as the note on the screen does: a reference in
single quotes or with a character reference counts, and one in a comment does not. A picture that a
note shows from outside the selection, under a note that is not chosen, in the trash or in an entry
that is there already, stops the whole copy and the message names it: "A note shows the picture
“m.png”, but the entry that holds it is not chosen or is in the trash. Choose or restore that entry,
then copy again." Nothing of the trash goes. A picture whose record this device does not know yet
stops the copy too, and the message names the note: "The note “Tide map” shows a picture that has
not reached this device yet, so nothing was copied. Copy again once the picture is there." The
sender of a note and its picture can send them in two requests, so another member can see the note
before its picture, and a copy then would keep a picture that opens nowhere. When the record of a
picture is not there, the answer of `branches` gives its `life` from the same read, and only a
picture whose deletion for good the server has applied lets the copy go on. A deletion that waits
on this device hides the picture too, and the server can still refuse it, as
when another member restores the note that holds the picture, so it stops the copy: "The note
“Second” shows a picture whose deletion has not reached the server yet, so nothing was copied. Copy
again once it has." An image beside its note, as
earlier clients made it, comes as a file of the item. Each copied note names the copies of the
images. Where the copy brings no image, because it was deleted for good, is no attachment, or stays
behind without the right to change files there, the copied note has an empty reference, which
`clean` leaves out. The copy shows no picture there, and a copy of the copy does not wait for a
picture that nobody sends. The original shows none either for a picture deleted for good or a record
that is no attachment. The copy changes a value only where `clean` shows an image and takes the
value as the id of a record, so a comment keeps the id it had, and a value that the note on the
screen does not take, such as an id in capital letters, stays byte for byte.

`copyTo` in `library/copying.ts` reads the source once, with the question `branches`, and hands the
whole copy to `copy` of the tab in one save. [Files](#files) has the steps. A refusal of the copy, a
preparation that fails and a full disk leave nothing of it on the device. Once the local transaction
has saved the copy, the server decides each of its commands by itself, as for any save, so a command
that the server refuses leaves the others ([ADR 1010](adr/1010-a-library-gets-files-only-from-itself.md)).

The owner answers `branches` in one look, so the answer is of one commit of the database. A commit
is one moment of the source only when the device ends with a whole sequence of pages, as [Copies and
lists](#copies-and-lists) says. Between two pages the device can show a note under the item that it
left, with the text that it got under another item, or a note whose only text a later page brings.
While `cut` of the shown copy is set, `branches` answers `part`, and the copy stops before it reads
anything else: "This device has only part of the latest changes of the library, so nothing was
copied. Copy again once it has all of them." After the page that reaches its `head`, the copy goes,
also offline. The answer has each selected entry that the device shows, whether the entry above it
is in the trash, and all its children outside the trash down to the annotations, with their fields,
parents and trash flags and the texts of their notes. It also has what each id that an image of
those notes names is on this device, and the attachments of the library whose upload this device put
aside. The copy takes every fact about the source from that answer. Only the preparation goes back
to the source, for the bytes of a file that the answer names by its SHA-256. A change that reaches
the device after the answer is a change after the copy, and one that reaches it before is in the
copy. When another member moves a note to another item and gives it a new text, the copy of the
first item holds the note with its old text or holds no note, and never the new text. In the same
way, a file that goes to the trash meanwhile comes with the copy or stays behind, and a picture that
arrives meanwhile stops the copy as a picture that has not reached this device or as a file that has
not reached the server. The copy reads `branches` when it starts and not when its dialog opens,
because a dialog keeps the selection of its opening while another tab can move an entry to the
trash. An entry in the trash, or one under an entry in the trash, stops the copy before any file is
prepared, and the message names it: "“Slow tides” is in the trash now, so nothing was copied.
Restore it or leave it out, then copy again." Each copied file gets an upload in the target, as an
added file does, and a PDF sends its text there too. A later purge or replacement of the original
therefore takes nothing from the copy. A file that waits for the server on this device goes with its
bytes, also while its upload waits for its next try. A file that the server did not take on this
device, an upload that it denied or found too large, or a file command that it refused, stops the
copy with "The server did not take a file of these entries. Decide on it first, then copy again.",
with a URL or without.

An attachment with neither a file of the server nor an upload of this device is a link or a file on
its way from another device, and this device cannot see the upload of the other one. The copy tells
them apart by the address. An attachment without an address is a file on its way, or one that the
other device could not upload, and stops the copy with "A file has not reached the server yet. Copy
again once it has." An attachment whose address has the version of its creation is a link, as "Add
link" makes it, and comes as one. An attachment whose address came with a later command stops the
copy, and the message names it: "“Paper.pdf” has an address and no file yet, and its address came
after it was made, so its file may still be on its way from another device. Copy again once the file
is there." No file of this client has its address in its creation: "Add file" and the pictures of
notes give none, and a copied file gets the address of its original in an `attachment.set` after its
creation, so another device refuses to copy the copy until its upload is there. Two cases stay
ambiguous. A link whose address the user changed later is refused in the same way: the feed keeps
only the present cells, so it has the same cells and versions as a file whose address came later and
whose upload is on its way. A file that another client made with its address in its creation would
be taken for a link while its file is on its way.

A tab without "Remember this device" copies no file, as [Files](#files) explains, and says "This tab
keeps files only while it is open, so it copies none. Sign in with “Remember this device” to copy
files." A file that the device does not hold and cannot download stops the copy, and the message
names the file and the reason, such as "“Paper.pdf” is not on this device, and the server did not
answer, so nothing was copied. Copy again when you are connected." Without the right to change files
there, the files and the images stay behind and the message counts them. When the device learns that
the rights changed while the copy prepared its files, nothing of the copy is saved: "Your rights in
that library changed meanwhile, so nothing was copied. Copy again to copy what you may." A repeat
after a restriction of the files copies the entries and counts the files it leaves out. A target
that this device loads again, because the group let the member back in, stops the copy with "That
library is loading on this device again, so nothing was copied. Copy again once it has loaded." A
library without the right to write offers "Copy to library" in the menu too, and its rows still
cannot be dragged.

The dialog lists the libraries that the user may change. The personal library says "Your own
library" under its name and a group says "Group", so a group named "My library" stands apart. Two
groups of one name show the end of their ids. The sidebar puts the same end of the id after the
role of each of them while a drop can go there, so a drop goes where the dialog would.

The id of each copied record comes from SHA-256 of the source library, the target library, the id of
the entry at the top of the copy, the id of the original and a number, as a UUID of version 8. The
source library is part of it because ids are unique only in a library, so entries of one id in two
libraries get a copy each, and a repeat of each finds its own. The entry at the top is part of it
because a child can move to another entry. A file that moved from one book to another, and got a
highlight there, gets a copy of its own under the copy of the second book, with the highlight,
and the copy of the first book keeps its file without that highlight. `copyRecord` in `host/tab.ts`
makes the id, and the question `life` says whether the
target holds a record of that id, live, in the trash, waiting to be deleted for good or deleted for
good, or whether this device holds a creation or an upload of it that waits for the user's
decision (`undecided`), or an upload of it that waits to be sent (`uploading`), as
[Files](#files) says. A purge that [went again](#after-a-restore) after a restore waits to be
deleted for good also while it is put aside, because the screen hides its record then too. The
copy asks about all 16 numbers of an entry. When any of them is live, the entry is there already,
and the copy leaves it out. Otherwise any `undecided` number, and then any
`uploading` number, stays taken: the copy leaves that entry out, and the message counts it apart,
"1 entry copied there before has not reached the server and waits under “Changes to decide”." or
"1 entry copied there before has a file that still waits to upload.", so that a copy that the
server denied is not called there already when nobody in the group sees it. Only then does the copy
take the first number that is free. A second copy finds the first under number 0 and copies
nothing, and the message counts it as there already. When the first copy is in the trash or deleted
for good, the next number gives a new one, as in Zotero. A later number can be live while an
earlier one is free again: the user gave up the first copy and its trash under
[Changes to decide](#changes-to-decide) after the group removed them and let them back in. The
repeat still counts the entry as there already, and a note added to the original since stays out
of the group. Two devices that copy the same item at once make one copy: the server applies the
creations of the first and refuses those of the second as conflicts, which the second device lists
under [Changes to decide](#changes-to-decide). A note that only the second device had, because it
made the note offline, joins the first copy, because its parent is there. Two tabs of one device
share its database, so a copy that another tab saved while this one prepared its files stops this
one at its transaction, as [Files](#files) says, and the message names the entry: "A copy of
“Rivers” got there meanwhile, so nothing was copied. Copy again to add the rest." The same happens
when another member restores an earlier copy from the trash of the group while this one prepares
its files, since the transaction asks about all 16 numbers again. The first copy keeps its files,
and a repeat counts that entry as there already and copies the others. When the
creation of the other tab's copy was put aside, the entry is gone from the screen until the user
decides on it under [Changes to decide](#changes-to-decide), and the message says so: "An earlier
copy of “Rivers” has not reached the server and waits under “Changes to decide”, so nothing was
copied. Decide on it, then copy again." When only the upload of a file of the earlier copy holds
the entry, the message says that the file "still waits to upload, so nothing was copied. Copy again
once it has uploaded." After 16
copies of one entry that went to the trash, the next copy leaves that entry out and the message
counts it. The other entries of the selection are copied.

`tagged` gives the items that have the tag in one answer, each with the version of every tag that the
screen shows on it and the tags that are set, how many items have each tag, and the colours of the
library. A rename asks for it when its dialog opens and keeps the answer: the items and the versions of
both cells are those of the opening, and a cell that the item did not show has none, also when a page
has brought it since. The name in the dialog cannot be changed and "Save" does nothing until the answer
is there, so the opening is the moment the user can begin, even when the first answer was lost and a
later one has what a page brought since. A deletion takes the answer that its question shows when the
user confirms, so it counts what it deletes. An item that gets the tag later keeps it.

The user confirms the dialog, not the pane or the sidebar. Those keep their answers until the owner
tells the tab that the database changed, and a tab that misses that notice shows the old answer until
the next heartbeat, five seconds later. The dialog asks its own question when it opens, so its answer
can be later than what the pane shows, and the bases of a command are what its editor showed
([API.md](API.md#the-outbox)). The editor of a rename is therefore the dialog. Before "Save" can be
pressed, it shows from the answer whose versions "Save" sends what "Save" does to the stored tags: how
many items lose the old name, how many of them get the new one, and how many items had the new one when
the dialog opened, so whether the two become one. It also names the colour that moves, which the old
name loses, and the colour of the new name that it replaces. The old name loses its colour also when the
new name has the same one and no item has either name, and then that is all "Save" changes. The pane
shows one item and the sidebar counts one place, so neither shows what a rename of the whole library acts
on.

Two answers with the same number of items for each name can differ in what "Save" does. When another
device moves the new name from an item with the old name to an item without it, both names keep their
numbers, and the rename puts the new name back on the first item. The dialog therefore counts the items
of the old name whose cell of the new name is not set. A cell that another device cleared still has a
version, which "Save" sends, so a count of the cells that an item has would take the cleared one for the
name.

A rename is one `item.retag` for each item, on the version of the old name and that of the new one,
absence included. The server writes both cells or neither, so no order of requests leaves the item
without both names. An item that has the new tag gets the command too, and a rename into a name that
exists therefore leaves one tag on every item. The colour of the old name goes to the new name with one
`tag.recolor`, and an old name without a colour leaves the colour of the new one. A deletion takes the
tag off each item with `item.tag` and clears its colour with `tag.color`.

The edits go in steps of at most 200 commands like those above, one for each item. The new name appears
among the tags with the first step, and the numbers of the two tags move until the last step. The colour
goes in one step with the last item, so a failure before it leaves the old name with its colour to try
again. A step that the device does not store ends the change, and the dialog keeps the name with the
reason. Before the reason it says how many items the steps before changed, and how many of their changes
the device refused. Pressing "Save" again sends the items of the opening that no step stored, on their
versions of the opening. The dialog then says how many items the steps before changed, how many the
device refused and keeps under "Changes to decide", and how many are left, and counts what "Save" does on
those that are left. A refused item is not sent again. Until the server has the edits, the line of the
sync counts those that wait.
[TESTING.md](TESTING.md#the-first-load-of-a-large-library) says how to measure a rename on 5,000 items.

The server decides each command by its two bases. When another device changed the old or the new tag of
an item since the user saw it, or the item has no room for the new one, the item keeps both cells as they
are, and the [change to decide](#changes-to-decide) names both tags. A cell that holds the value of the
rename already fits under any version: when another device put the new tag on the item or took the old
one off, the server writes both cells and there is nothing to decide. Under "On the server now" the change
shows what the server has of both cells as far as the device knows, and beside a cell with an edit of the
device that waits it shows that edit too. A refused deletion shows its tag or its colour in the same way,
so a second deletion that waits is not taken for the value of the server. A user who takes their version
sends a new rename on the versions that the device shows, an edit of its own that waits included, so the
device sends it after that edit. A removal of the new name by a person who saw it can still leave the item
without both names, as the server allows.

The new name is [a text with a button](#what-a-user-types). A press of "Save" asks `holders` how many
items have the new name, and takes the items, their versions and the colours from the answer of the
opening. What another tab writes after the opening is not renamed, and an edit of another tab that waits
for the new name makes the device refuse the rename of that item. If an item has a tag of the new name,
"Save" changes nothing. The dialog says how many items have that tag now, that the two become one, and
that this cannot be taken back. This count is the one at the press, so a name that got its first items
after the opening is asked about too. It only asks, and gives no base. The lines under the name say
"When this dialog opened", and the question says "Now", because the two counts can differ. The question
goes when the user changes the name, and stays when only the spaces around it change, because "Save"
takes the name without them. The answer of a dialog for a new name or a link goes too when the user
changes what they typed. A dialog where the user picks a collection or an item keeps its answer. "Save"
with the same name then merges them, also when more items have that tag by then. The user has agreed for
this name until "Save" is pressed with another one, so a full disk brings no second question. A name
that no item had needs no question. When a full disk ends its rename after some steps, the next press
asks once, because items have the name by then.

The dialog stays open and busy until every edit is stored. A user who discards the name before that does
not stop the rename. A tag that filters the list follows its new name when at least one item got it. The
button that had the focus goes away with the old name, so the focus goes
[to the tags or to the heading of the page](#the-page). The question before a deletion counts the items of
the whole library, because the sidebar counts those of one place. This question and the one before a merge
have the whole name of each tag in their text, so two names that differ only at the end do not look alike.
The server tells two names apart by their bytes, so the sidebar, the dialogs of a tag and the question
before a merge keep every space of a name: `spaced` in `library/plain.ts` shows a space at either end or
beside another one as a space that the browser does not fold, and leaves out the characters that turn the
direction of a text as `plain` does.

**The trash.** An item in the trash keeps its notes and files, and they are not listed beside it. A
note or file that was put there by itself is listed. If its item is in the trash too, restoring the
note or file alone shows it with its item and not in the library.

A restore also writes the cell `trashed` of everything below the record, with the value that it has.
Each of them gets a new version. A refused restore that the user takes again in [Changes to
decide](#changes-to-decide) does the same. A permanent deletion that another device made before it
knew of the restore then names old versions, and the server refuses it.

**A permanent deletion.** The dialog names only records that are in the trash at that moment, and
counts what goes with them. `purge` in `library/edits.ts` sends one `record.purge` for each chosen
record that has no chosen record above it. The draft names the cells of that record and, in
`below`, the cells of every record below it, as `family` gave them. The [server takes all of them
or none](API.md#command-types). So a change that another device made to the record or to a record
below it refuses the whole deletion, and the user finds it in [Changes to
decide](#changes-to-decide) with nothing deleted. The message counts the chosen records that the
stored commands take. One deletion
takes at most 5,000 chosen records, because the tab has to name what the user saw of each.

The server reads at most [10,000 cells for the purges of one
request](API.md#limits), and `limits.purgedCells` in `api/generated.ts` has that number. A record
that has more cells with the records below it does not fit one command. For such a record the
screens send one command for each record of the family, the lowest first. These commands are
decided one by one, so a part stays deleted when a later one is refused. The dialog says before the
deletion that a part can remain.

**An entry without room.** A record holds at most [10,000 cells](API.md#limits), and a removed
tag, collection or relation keeps its cell. The server refuses the command that adds one more. The
section of the entry then shows the change as not taken, and
[Changes to decide](#changes-to-decide) names the limit from `limits.purgedCells`. A relation is
one cell of the item with the lower ID. When the server refuses it, "Related items" of both items
show the change as not taken until the user dismisses it, and neither shows the relation. An entry
in the trash keeps the notice and "Decide" in "Tags" and in "Related items", also when it shows no
tag and no relation. The client does not count before it sends.

**Files.** "Open" shows a PDF in the [reader](#the-pdf-reader), over the library. A file is a PDF
when its type is `application/pdf`. The same test decides whether the client reads its text. When
the reader closes, the focus goes back to the button that opened it. If the entry of the file went
away meanwhile, the focus goes to the list.

"Download" saves a file of any type to the disk of the user, and the page opens no other type
itself. Its bytes get the type `application/octet-stream`, so a file with a script does not
run at the origin of the client. Beside the name stands whether the bytes are on the device, kept
for offline use, waiting for the server, or only at the server.

The style sheets of the library and of the reader are both loaded when the page starts. A class
that both use would get two meanings, so a test compares their names.

**Texts of other people.** React puts every value into the page as text. `plain` in
`library/plain.ts` removes line breaks and the characters that turn the direction of a text, so a
file name cannot hide its ending. Only an address with `http` or `https` becomes a link. It opens in
a new tab without `opener`.

**Rights.** Without the right to write, the screen has no field, button, menu or key that edits,
except "Copy to library", which writes in another library.
Without the right to files it does not offer to add one or to download one. A line above the list
says [which right is missing](#groups-and-rights).

### Groups and rights

`rightsOf` in `core/rights.ts` says what the account may do in a library: read, read files, change
records, change files, change the settings of the group, manage its members and delete it. It is a
function without side effects, and it follows the
[table of ADR 1005](adr/1005-accounts-and-devices.md#decision). Each row of the question
`libraries` holds its answer in `rights`. The flags of the server are not in the row, so a screen
cannot decide by itself.

The rights to records and files are the flags of `GET /v1/libraries`. The other rights follow from
`role` in the same answer. The table `library` keeps the role beside the flags, so the two are always
of the same moment. The rules of the group come in another answer and decide nothing. The screens use
them only to say why something is not allowed.

**The groups on the device.** The row `groups` of the table `meta` holds the answer of
`GET /v1/groups`. A list of the libraries that has a group sets the row `groups due`, and the lane of
the groups asks while it is there. If a group has another version than the stored one, the device asks
for the list of the libraries once more. A group that is missing from the answer keeps its record
until the list lacks its library. A change of a role or a rule therefore reaches an open tab with the
next list, which is at most 30 seconds away.

**The dialog of a group.** `frame/group.tsx` shows the role of the user and the members. With the right
to it, the user changes the name, the description and the two rules, manages the members and deletes the
group. Each control is there only with its right. An open question goes away with the right to its
answer. Only its buttons send anything, and the dialog asks before it
[discards what was typed](#what-a-user-types).

The dialog asks for the [members](API.md#members-of-a-group) when it opens and when the version of the
group changes. The device does not store them, so without a connection a new dialog has no list. Other
people chose the names. The dialog shows a name as text, cut at 100 characters and without line breaks
and marks that turn the direction of the text. Two people can have one name, so the account id is
beside each. The owner picks a member in the list to change their role, to remove them or to
make them the owner. To add a person, the owner types their account id. A person finds their own id in
this dialog and under "New group".

**Leaving.** An admin or a member leaves with a button in the dialog. The question before it says that
the copies of the library are deleted, and counts the edits and files of this library that are not at the
server (`losses`). They are not lost: they wait under the
[changes to decide](#an-ended-session-an-order-and-lost-access), as after a removal. The owner has no
such button, and the dialog says to hand the group over first.

**One change, one request.** `Client.group` in `host/tab.ts` sends a change once and never puts it into
the outbox. Without a connection the dialog says that the change needs the server. The client does not
repeat a request without an answer, because the server may have made the change. A browser can repeat it
by itself when the connection breaks before the answer begins. The version stops a second change of a
group. With or without an answer the worker asks for both lists. After an answer it answers the tab when
the new groups are stored, or after 5 seconds. The next change then names the new version. After a
deletion and after leaving it does not wait.

**One press, one group.** The dialog for a new group makes the id of the group and keeps it until the
server has used it. Before the worker sends the request, it writes the id and the name into the row
`creation` of `meta`. A press after a lost answer sends the same id, also when another tab has taken the
database over. A page that opens again starts the dialog with the kept id and name. A tab without
"Remember this device" loses the row when it closes.

| What the server says to a [repeated id](API.md#a-new-group) | What the screen does |
| --- | --- |
| `201`, the answer of the first request | It opens the group |
| `409`, because the first request had another name or the group was deleted since | It says that an earlier press made the group. The next press has a new id |
| No answer, `500` or `503` | It keeps the id. After no answer it says that another press makes no second group |

The row goes with a `201`, with a `409`, and when a list of the libraries has the group. An open dialog
whose group arrives in the list closes and opens the group. If the user has changed the name since the last
request, the dialog stays open, says that an earlier press made the group, and has a new id.

**A group that is gone.** The page names each library that left the list and says that the group was
deleted, or the user left or was removed. The list does not tell these apart. The line goes when the
library is back in the list. What happens to the copy and to the edits is under
[lost access](#an-ended-session-an-order-and-lost-access).

### Identifiers, files of references and export

The menu "New" adds items from identifiers and from a RIS or BibTeX file. The button "Export" writes
such a file. All three need the server and its [translation service](#translation). The worker that
owns the database sends the request, because only it has the tokens. It stores nothing of the answer
and queues nothing for later.

**Identifiers.** The field takes one DOI, ISBN, PMID or arXiv id on each line. `identifiersOf` in
`library/adding.ts` removes the prefixes, the addresses of doi.org, PubMed and arXiv, and the
hyphens that [the server refuses](API.md#lookup). The client asks for one line after the other. A
line that has no form of an identifier, finds nothing, takes too long or gets a refused answer says
so, and the next line follows. The server also refuses some real identifiers, such as a DOI with a
`#`, so the text for a wrong form tells the user to add the item by hand. A reason that would hold
for every line stops the row. "Try again" then asks only for the lines without a final answer.

**A file.** The client reads the file before it sends it. It refuses a file above 1 MiB, an empty
one, one that is not UTF-8, and one without the start of a RIS or BibTeX entry.

**The preview.** The dialog shows what was found, at most 100 entries of a file, and stores nothing
until the user clicks "Add". It names what is left out:

- The parts of notes that the [parser of notes](#notes) removes. A note is stored in its cleaned
  form.
- Fields and types that this version of the client does not know. An unknown type becomes
  `document`.
- The number of files that the service named, and the fields that xotero has no field for, both from
  [`dropped`](API.md#items-of-an-answer). `texts.dropped` has words for each field that the server
  can name. The type of `droppedFields` in the generated types makes a missing one an error of the
  compiler. A name that this version does not know is shown as it is, cut at 40 letters. The line has
  at most 60 names and says how many more there are.

When nothing is left out, the dialog says nothing about it.

**Adding.** Each item becomes an `item.create`, one `item.tag` for each tag, one `note.create` for
each note, and an `item.collect` when a collection is open. They go into the log of edits like the
item that a user makes by hand, so this step works without a connection. The items go in edits of
about 200 commands, and an item is never split. When the disk is full, the dialog keeps the items
that are not stored, and "Add" goes on with them. "Cancel" closes the dialog and does not stop an
add that has begun. A line then says how many items were added, and the selection stays where it is.

**Export.** The user chooses the selection, the open collection or the library without its trash.
The browser saves the file. The server writes at most [500 records](API.md#export) for a request, so
the client sends several and joins the answers. After a `413` it asks for half as many records, and
it names an entry that is too large by itself. "Try again" goes on after the last part that arrived.
The library can change between two parts. The translation server makes the keys of a BibTeX file
unique in one answer only, so the client adds `-1`, `-2` and so on to a key that the file has
already. The file lacks changes that have not reached the server, and the dialog gives their number.

**What can go wrong.** `troubleOf` in `host/translation.ts` turns each failure into one reason, and
`library/trouble.ts` has the words for it.

| Reason | When | What the client does |
| --- | --- | --- |
| Offline | The browser has no connection | Says so at once and sends nothing |
| No answer | The request failed, or something else than the server answered | Offers "Try again" |
| No service | `translation_missing` | Offers "Try again" |
| Busy | `translation_busy`, or another `503` with `Retry-After` | "Try again" waits for the seconds that the server names |
| Too slow | `504` | Offers "Try again" |
| Broken file | `file_unreadable` | Says that the file is damaged or no RIS or BibTeX. It does not offer "Try again", because the same file gets the same answer |
| Failed service | `translation_refused` with the rule `status` or `broken` for a file | Says that the service failed on this file and that the file may be damaged, and offers "Try again". The server [cannot tell](API.md#conversion) a damaged file from a failed service here, so the client names both |
| Refused answer | `translation_refused` with another rule, or for an identifier | Names the rule |
| Signed out | The session has ended, or `401` after a refresh | Says so at once, and sends nothing once the device knows |
| No right to add | The account may not change the records | Says so in the open dialog, and "Add" does nothing. Without the right the menu "New" is not there |

The client never asks again by itself. The identifiers and the chosen file stay after each of these.
The identifiers also stay when the dialog closes after an add, until their items are added. While
the field holds text, Cancel, Escape and Back ask first, and "Discard it" empties the field for the
next time too. While "Adding the items" shows, the question adds that the save may still go through,
because the items that it adds stay added. "Add" removes only
the lines whose items are stored. A line that was not looked up, failed or found nothing stays for
the next time. While the dialog holds work, the tab objects to being closed. A login loads the page
again, so the line for an ended session tells the user to copy the identifiers.

### The PDF reader

`Reader` in `client/src/reader/dialog.tsx` shows the PDF of one attachment over the whole window.
It is the dialog. What is in it [loads later](#parts-that-load-later), from `reader/reader.tsx`.
The [library](#the-library) opens it from the entry of a file. It draws the pages in the window and
one page on each side. It has zoom, rotation, page labels, the table of contents, small pages, a
search and a list of the annotations. Everything except a drawing works with the keyboard. The text
cursor selects words. With another tool in hand, Enter puts a mark into the middle of the window,
and the arrows move it from there.

The list of the annotations is beside the pages. In a window up to 45rem wide it is below them and takes
38% of the height, so it never covers a page. The contents open over the pages there and close with
their button.

**PDF.js** runs in a worker and nowhere else. The tab gets pictures and letters, so nothing of a
PDF reaches the document of the page as HTML. The worker runs no script of the file, reads no XFA
form and fetches nothing that the file names. A link of the file opens only when it is an `http` or
`https` address, in a new tab that cannot reach the client.

The fonts come from the file. For one of the 14 standard fonts of PDF, or one that PDF.js treats as
such, like Arial, the client has a font of its own. The browser draws text in any other font that the
file leaves out with a font of the device. Such text can look different on another device, and a device
without letters for it shows empty boxes. The reader does not say so.

The worker does one task at a time. These limits keep a bad page from the rest:

| Limit | What happens there |
| --- | --- |
| 20 seconds for one task, without the time in which bytes are on their way | The worker ends, the page says so, and "Take more time" gives it three times as long |
| 500,000 operations on one page | The worker ends, and the page is not drawn |
| 100,000 pages that a file claims to have | The file does not open, and the server gets no text of it |
| 100 million pixels in one picture of a file | PDF.js leaves the picture out |
| 16.8 million pixels for one page on the screen | The page is drawn smaller, and the part in the window at full size on top |

A new worker takes the place of the old one and goes on with the other pages. For a file that is read
by range it needs a new address first. Without a connection the pages wait for it. The limit of the
operations also bounds the memory, which grows with their number.

**The letters.** The text layer of PDF.js is [too far off](GATE.md#1103-annotations-on-pdfjs) for a
mark. `glyphs.ts` therefore computes the place of each letter from the operator list. It puts the
letters of a line into the order of reading, so a selection in Hebrew or Arabic is one piece. The
search ignores case, accents, blanks and hyphens. It takes the text of a page from PDF.js. On a page
with Hebrew or Arabic it takes these letters, because PDF.js puts a line with two directions into another
order. A scan has no letters. It takes notes, text, areas
and drawings, but no highlight.

**A selection** has two ends and marks the letters that the file has between them. `glyphs.ts`
keeps the lines of a page in the order of the file, and the letters of a line in the order of
reading. The selection, the text cursor, the search, and the `order` of an annotation count letters
in that order. A selection over a page break takes the rest of the first page and the beginning of
the next as the file has them. A head that the file stores after its columns is therefore among
them. Two clicks take the word and three clicks the line of the letter under the pointer.

A drag is the way of the pointer, in the units of each page (`ends.ts`). A place is on text when it
is at most one height of a line above or below that line, and at most two heights before or after
it. The height is that of the line's own box, so the same way selects the same letters at every
zoom. A line runs the way of its first letter that has a width, and so do the boxes of a
selection on it and of the highlight made from it. A line without a height, or without a letter
that has a width, has no such place. The selection begins at the first place of the way that is on
text and ends at the last one. Each of the two takes the nearest letter of a line that has such
places, and a distance above or below a line counts three times. A drag whose way is never on
text, or whose selection holds only blanks, selects nothing: the reader shows no bar for it, copies
nothing and makes no highlight.

Between two events of the pointer the way is the straight line between them, so one quick move
counts each line that it crosses. Where the two events lie on different pages, the line is cut
where it passes from one page to the next, and each part counts on the page that it lies on, also
on a page between the two. The gap under a page belongs to that page, and the place where the line
passes from one page to the other belongs to the lower one, as for a single place. A page whose
letters cannot be read has no text for a drag. While the pointer is on such a page the reader says
that the page could not be read, and selects and marks nothing new. The ends of a drag are found
without waiting for the letters of a page where the way passes after its first place on text and
before its last. To copy or mark a selection over three pages, the reader waits for the letters of
the middle page, and so does a selection whose two ends hold only blanks.

The text, the boxes and the `order` of a highlight come from the same letters, so the record agrees
with what was marked. The `order` counts the first letter of the highlight that is not blank, which
is the first letter with a box.

**The focus.** "Highlight" and "Underline" in the bar of a selection, and Escape in a comment, give
the focus to the pages, so the keys go on there. Enter in the field of the page number, before
anything is typed into it, leads to the top of the page in the window. A typed label leads to the
first page that has it.

**The place.** The tab keeps the place of each file that it opened: the page at the top of the
window and how far down that page the window begins. The file opens there again, at the zoom "Fit
width". The reader puts the file at that place, and reads the place again, only once it knows the
size of its window. Until it knows the size of a page, the reader takes it to be the size of the
first page. A guess can make the file too short to scroll to the place, and the size of a page that
the reader learns later changes the zoom "Fit width" of every page, so a place that one layout
reaches can be out of reach in the next. The reader therefore keeps the place it was asked for until
it knows the size of every page that the window shows, or until the user scrolls. Slides after a
Letter page and handouts in portrait after slides open where they were closed. The place stays in
the memory of the tab only, so a reload, another tab and another account begin at the first page.

**Back.** The reader keeps the place before each jump. A jump is a link of the file, an entry of the
contents or of the small pages, a typed page number, and an annotation to which the list takes the
page. A search is one jump, from where the user was before its first hit, however its words change
until the field is empty or closed. "Back" in the bar and Alt+Left on the pages go to the last kept
place and forget it, so each press goes one jump further back. The column comes back too: the reader
keeps how far the window begins from the left edge of the page at its top, as a share of the width
of that page. A wider page seen after the jump moves the narrower pages to the middle, and the page
of the link still comes back where it was. "Back" is off when no place is kept. A link of the file
gives the focus to the pages, so the next Alt+Left goes back. A hit belongs to the words it was
found for, so clearing the search after "Back" leaves the window where it is. A hit moves the window
once, and once more when the words of its page arrive, unless "Back" left it before. "Back" leaves a
hit when it goes to a place kept before the hit was shown. A place kept while the hit was shown,
such as the page of the hit before a typed page number, brings the user back to the hit, and ending
the search then selects its words as it does without "Back". Ending the search selects the words of
its hit, but not those of a hit that "Back" left. "Back" also ends what the user began on the page
that it leaves. A drag ends, so letting go of the button after "Back" marks, moves and selects
nothing, and a double or triple click, or a click of the cursor, whose words have not arrived yet
selects nothing when they come. "Back" clears a selection made after the jump it undoes, by hand or
by the end of the search, and keeps the one the user made before the jump. So a key of a tool after
"Back" turns the tool on and marks nothing on the page that "Back" left, whether the search ended
before or after "Back", and it marks a selection made before the user followed the link.
Turning the pages after "Back" leaves the window where "Back" led. So does reading on after "Back":
the reader drops the words of the hit's page from its memory after 40 other pages, and the hit does
not move the window again. The previous and the next page, Home, End and scrolling are no jumps.
Alt+Left goes back also while a mark is selected, so it never moves the mark, as Alt with another
arrow does. Alt+Left on the pages never reaches the browser, which would leave the page.

**A quotation into a note.** "To a note" in the bar of a selection, and below an annotation that is
selected alone, opens a menu with the notes of the item of the file and "New note". The quotation
goes to the end of the chosen note, or into a new note of the item, and the reader stays open. When
the file moves to another item while the menu is open, the menu closes and gives the focus back to
"To a note", so each choice belongs to the item whose notes the menu showed. The
text is a quote, "Page" and the label of its first page follow, or the number of that page when it
has no label, and then the comment of the annotation, all as paragraphs that the [editor](#notes)
holds. An annotation stores the label of its page, and one on a page without a label names the
number of the page in this file at the time of the quotation. The text and the page come together
from the pages of the selection that have words in it, so a selection that begins at the end of a
page names the next page, and a selection of a page break alone writes nothing. The quotation goes
after the stored text of the note and changes nothing in that text. An editor of that note that is
open takes the new text as it takes a change of another device.

**A quotation is one edit of the core.** `quote` in `core/quote.ts` reads what the quotation
depends on in the same change of the database that stores it: the file is still under the item
whose notes the menu showed, and the note is a note of that item, not in the trash, with its text on
the device. It then stores one `note.set_text` with that text and the quotation after it, or one
`note.create` under the item for "New note". When one of these does not hold, it stores nothing and
says which: the file left the item, also for "New note" and also when the file belongs to no item
any more; the note is in the trash or under another item; or the text of the note is not on the
device yet. No answer of a screen decides it, so a change of another tab or device that arrives
while the quotation waits counts: a change of the note that another tab made offline stays, and the
quotation goes after it. Two quick quotations are both in the note, the second after the first. When
the device keeps the edit for a decision, the reader names the note in place of the message before.

**One request for each choice.** A choice of a note or "New note" in the menu is one activation,
and one activation is one request. Choosing the same again before the first has its answer adds
nothing and gets the answer of the first: Enter or a click on the same choice, also after Tab and
Shift+Tab or 5 seconds later. The same choice is the same selection, by the places of its first and
last letter, or the same annotation with the same text, comment and page, for the same note or
"New note" of the same item. The reader's line of saves (`Queue` of `reader/queue.ts`) keeps each
choice from the moment it is made until its answer, as long as the reader is open, so a file that
goes to another item and comes back while a choice waits does not make that choice new. "New note"
under the other item is a choice of its own. After the answer the next choice is a new request, also for the same words and the same
note, which then holds them twice, as in Zotero. Two different quotations are two edits, in the
order of the choices. The choice returns its promise to the menu, so Enter and the space bar on "To
a note" open nothing while the quotation waits, for 5 seconds at most, and a
[held Enter](#the-page) presses once.

**What the reader keeps.** A choice takes its place in the one line of the reader's saves at once,
behind the comments and every other change of the reader. At its turn the reader reads the words of
the selection, then checks that it is still open and hands the quotation to the tab in the same
step. Closing the reader waits until every save in its line is over, the reading of the words
included, so a quotation that waits when the user closes the reader still reaches its note. A
quotation whose reader the page takes away without "Close the file" before its turn writes nothing.
One that the reader handed on belongs to the core and is stored. The bar shows the message of a
quotation or a copy only beside the selection that asked for it. The list shows it only while the
annotation has the text and the comment that went into the note, also after the file left its item
and the menu is gone. The menu names each note as its first line does. Notes whose names are the
same, and a note named "New note", get the smallest number after the name that gives a name no
other choice of the menu has. The menu is offered only for a file that belongs to an item, in a
library where the user may change records, and for an annotation whose text, or comment as typed,
is not empty.

#### The annotations

An annotation is a record under its attachment. The server stores its fields as text and does not
read them. The client writes them like this:

| Field | Value |
| --- | --- |
| `type` | `highlight`, `underline`, `note`, `text`, `image` or `ink` |
| `color` | `#` and six hexadecimal digits. Anything else shows as grey |
| `page` | The label of the page, as the user reads it |
| `text` | The text under a highlight or an underline |
| `comment` | The comment. For `text`, the text on the page |
| `order` | The index of the page, the nearest letter and the distance from the top, six digits each with a bar between them. The list goes by it |
| `position` | The place, as JSON |

`position` has `v`, `file` and the place. `v` is `1`. `file` is the SHA-256 of the file on which the
mark was made. All numbers are in the user space of the page, as the PDF defines it before the crop
box and the rotation. The unit is 1/72 inch times `UserUnit`, and y grows upwards. So the zoom and
the rotation change nothing in the record. Pages count from 0.

| `type` | The place |
| --- | --- |
| `highlight`, `underline` | `parts`, one for each page in ascending order: `{"page", "boxes"}`, with one box for each line |
| `note` | `page` and `point`, the middle of the icon |
| `text` | `page`, `box` and `size`, the size of the letters |
| `image` | `page` and `box` |
| `ink` | `page`, `width` of the pen and `paths`, each `[x, y, x, y, …]` |

A box is `[x, y, ux, uy, vx, vy]`: a corner, the edge along the text and the edge away from the
underline. An underline lies on the first edge. This form also fits vertical and rotated text.

```json
{"v":1,"file":"ab…","parts":[{"page":0,"boxes":[[72,700,120.5,0,0,12]]}]}
```

`positionOf` in `reader/position.ts` checks the text before anything draws it. It takes at most
65,536 characters, numbers up to 1,000,000 in both directions, letters of 1 to 1,000 units and a pen
of 0.1 to 100. The client writes no smaller letters or pens than these. A position that does not fit, or that has another version, is in the list only, with a
notice. A change of the form needs a new `v`. Older clients then keep such marks in the list. The
client rounds to 0.001, and a drawing to 0.01. A drawing that is too long for one value loses points
until it fits. A highlight that is too long is refused, and the user marks a shorter part.

The reader offers a change of an annotation only to the one who made it. The server does not check this.
It lets every member who may change records change the annotations of others, as
[ADR 1005](adr/1005-accounts-and-devices.md) decides.

**The selection.** The list of the annotations works by selection, with the model of the
[list of entries](#the-library) in `ui/selection.ts`. A click selects one annotation, Shift reaches
from the last one, and Control or Command adds one or takes it out. The arrows, Home, End, Page Up,
Page Down, Space and Control+A do what they do in the list of entries. The page shows which
annotations are selected. A click on an annotation without Shift, Control or Command takes the page
to it. One of these keys takes the page to an annotation when the key leaves it selected alone and
it was not selected alone before. Space takes the page there also when the annotation was already
selected alone. After a removal the list scrolls to the next annotation, and the page stays where
it is. A click on a mark of the page selects that mark alone.

`Chosen` in `reader/chosen.ts` is the selection: one part of the list, `alive` or `deleted`, and
the rows of that part. `Open` in `reader/reader.tsx` holds it, and the pages, the list and the trash
of the list read it. A selection has annotations of one part only, so no press moves some to the
trash and restores others. `settledOf` takes out what the part no longer shows, and `Open` stores
the result. So an annotation that leaves its part and comes back, because another device restored
it, is not selected again. A selection of the trash ends when the trash or the list closes. The
comment and the colour of an annotation can be changed while it is selected alone.

`Chosen` also names the annotation where a range began, by its id. Shift reaches from the place that
this annotation has when the user presses, so a row that comes back above it adds nothing to the
range. The anchor is an id or nothing at every step, and only an action of the user makes one: a
click or Space, with Control or without, and an arrow without Control make their row the anchor,
Shift without an anchor makes the active row the anchor at the press, or the first row when no row
is active, Control+A and a key that only moves the focus leave the anchor as it was, and once its
selection is empty or its annotation leaves the part the anchor is gone until the user makes
another. So an annotation that leaves and comes back is no more the anchor than it is selected. A
new annotation is the anchor of its own selection before the list has its row, as described below.
The list of entries keeps the place of that row as a number in `ui/selection.ts`.

An annotation enters the selection in three ways. The user clicks it or reaches it with a key. The
user makes it. Or it is the next annotation after a removal from the list, as described below.

The reader selects a new annotation by its id before it sends the edit that makes it. So Escape or
a click ends this selection like any other, also while the edit waits or the list has no row for
the annotation yet. Until the list has the row, the active row of the selection has the index -1,
no control has a target, and the page draws the new mark as selected once the edit is stored.
`settledOf` gives the row its index when the list has it, and ends the selection when the list
first has the annotation in the trash. A click or a key in the list starts from nothing while the
row is missing. An annotation that is not saved is not selected.

The comment of a new note or of a new text takes the focus once, when its field appears in the
list, and only when the focus is still where the user made the annotation. Whatever the user
selects before that ends the request.

The annotations in the trash are at the end of the list, under "In the trash". Three controls act
on the selection:

| Control | Where | What it does |
| --- | --- | --- |
| "Move to the trash", an icon | Above the list | Moves the selected annotations to the trash. The key Delete does the same, in the list and on the page |
| "Restore", an icon | Above the annotations in the trash | Brings the selected annotations back |
| "Delete permanently", a word | Beside "Restore" | Asks first, and names how many annotations go. The key Delete on an annotation in the trash asks the same |

Each icon has its words as its name and as its `title`. A control is disabled while the selection
has nothing that the user may change. A library that the user only reads has none of the three.
"Move to the trash" sends what it sends in the library, so a change that somebody made at the same
time stays readable.

A press acts on its targets. `targetsOf` makes them when the user presses. They are one command
for each selected annotation that the user may change, with what the list knew of the annotation
at that moment. That is its `seen` for a permanent deletion, and the base of its trash state
otherwise. Nothing reads the selection for that press again. The question before a permanent
deletion keeps the targets that it asked about. It closes by itself when they are no longer the
targets of the selection, because the selection changed or because somebody changed one of the
annotations. `keyOf` in `reader/marks.ts` names a command by what it means, so the order in which
`seen` lists the cells of an annotation changes nothing. The question and the `Queue` compare
commands by it.

The targets of one press go out in one edit, or in edits of 200 when there are more, through
`sendAll` of the reader's `Queue`. A command of an edit that has no answer yet is not sent a second
time, so two quick presses are one edit. The server answers each command by itself. A refused one
is a change to decide, and the others count. When an edit is not saved after others of the same
press were, the notice says how many annotations the press removed and how many it did not. A
command that the device refused does not count as removed.

After an edit that a press in the list began, the list goes on to the next annotation, or to the
one before it when there is no next one. That annotation is still in the part of the list where the
user pressed when the edit ends. One that another device moved to the other part meanwhile is passed
over. The list reads the buttons of that part once when the edit ends and finds each by the id of
its annotation. The list goes on only when the focus went nowhere else while the edit waited.
`remove` in `reader/list.tsx` listens for `focusin` during that time. A focus on
anything but the control of the press ends the step, also when the user left that other field
again before the edit ended. A control or a row that goes away fires no `focusin`, so the step
goes on then. The list gives the row the focus and then scrolls to it with a call of its own,
because `focus()` scrolls nothing when the row has the focus already. The list selects the row
only when `document.elementFromPoint` finds the row at its middle. A row that is scrolled out,
covered or in a closed trash is not selected, and the pages get the focus. So the reader selects
no row that the user cannot see, and a user who went elsewhere while the edit waited keeps the
focus and the selection. After the key Delete on the page nothing is selected, unless the user
selected something else while the edit waited.

The question before a permanent deletion is a dialog inside the reader. React passes the `cancel`
and the `close` of an inner dialog on to the dialog around it, so the reader takes only its own.

The changes of one reader go out one after the other. Each builds on the one before, also when the
screen still shows the older value. The list shows a change that the server refused beside the value of
the server. The user decides it in [Changes to decide](#changes-to-decide), and the list of the
reader follows that place, because both read the same answer of the device. A refused change of an
annotation that somebody deleted permanently has no row any more, so the list names it at its top. The
device does not know to which file such an annotation belonged. Every file of the library therefore
shows it until the user decides it.

Each change that waits is one entry of the list. A new annotation that the server refused is one
entry, and each change that the user made to it afterwards is another one below it. So the list has
as many entries as the sidebar counts for the annotations of the file. One kind of change is
missing from the list: the deletion of an annotation that was deleted permanently. The device cannot tell
that its record was an annotation, so only the place for the changes lists it.

Above these entries the list says how many they are, and "Decide these changes" leads to
[Changes to decide](#changes-to-decide). The button closes the file as "Close the file" does, so
the reader asks first when a comment is not saved. The reader shows the line only when a change
waits and when the screen that opened it has such a place.

A comment is [a text that is saved while the user types](#what-a-user-types). If it cannot be saved,
because it is too long or the disk is full, the text stays in the field and the list says why. The
reader asks before it closes with such a text. A colour, a place and a deletion are clicks. `Queue`
in `reader/queue.ts` sends them one after the other, and each builds on the one before it.

#### Large files

A file of up to 8 MiB is downloaded as a whole and stored, as [above](#files). A larger one opens
from the bucket by range, in parts of 32 KiB, unless the device has it. "Keep offline"
downloads the whole file and pins it. The open reader then goes on with the stored bytes.

The signed address lives 300 seconds. It stays in the memory of the tab and the worker. After a `4xx`
of the bucket the worker asks for a new one and goes on. Without an answer the reader waits, says so
within 15 seconds, and tries again after at most 15 seconds. It says so too while the file opens. An
answer that never ends counts as none after 60 seconds.

The client cannot compare a part of a file with the SHA-256 of the whole. The bucket compared it at the
upload and stores the file under it, and the address names it. The client accepts only an answer
`206` with exactly the bytes that it asked for. The reader says that the bytes are not checked. A
file that is kept is checked like every download.

Without a connection only a stored file opens, and the reader says why another one does not. It tries
that one again every 5 seconds.

A file whose pages all hang on one node, far from each other, needs one request for each page before
the first one shows. PDF.js visits all of them.

#### A file that was replaced

The reader keeps the version that it opened on the screen, says that there is another, and offers to
open it. No annotation is dropped. The reader draws a mark from another version fainter, in the place
that it had, and the list says that it may be wrong. A mark on a page that the new version does not
have is in the list only.

### Notes

The text of a note is HTML that any member or program can write, so the client trusts none of it.

**Reading.** `clean` in `note/tree.ts` reads the text with a parser of its own and returns a tree
that holds only the elements, attributes and addresses of its lists. `note/show.tsx` makes one node
of the page for each node of the tree. The browser never gets the text of a note as HTML, so it
cannot read the text in another way than the client did. The client has no policy of trusted types
for HTML.

| The tree holds | What |
| --- | --- |
| Elements | Paragraphs, headings, quotes, lists, code, tables, rules, line breaks, links, images, and the marks for bold, italic, underlined, struck, inserted, deleted, marked, small, quoted, cited, keyboard, sample, variable, superscript and subscript text |
| Attributes | `href` of a link, `start` of a list, `colspan` and `rowspan` of a cell, and `data-attachment`, `alt`, `width` and `height` of an image |
| Addresses | `http`, `https` and `mailto` with a whole address. A relative address would point into the client |

- An element that is not on the list goes, and its text stays. A script, a style, a frame, a form
  control, SVG, MathML, a template and the like go with what is inside them.
- A list item, a row or a cell stays only inside its list or table.
- `style` is never kept. Bold, italic, underlined, struck, superscript and subscript in the style
  of a `span` or `font` become the element of that form, because word processors write them so.
- A tree has at most 64 levels and 20,000 elements. What is beyond them is shown as text.
- A comment goes, and so does what HTML reads as one: a declaration, a processing instruction and
  an end tag that begins with no letter. A tag that does not end goes with the text after it.
- The area of a note has `contain: content`, so nothing in it is drawn outside.

**An image.** The text names an image as
`<img data-attachment="<id of an attachment>" alt="…" width="…" height="…">` and never has a `src`.
The page asks the device for the file, as for any attachment, and shows the bytes from a `blob:`
address when they begin like a PNG, a JPEG, a GIF or a WebP file and are at most 32 MiB. It does
not look at the stored content type or the name. No address in a note is ever loaded.

The attachment of an image is below its note. The item of the note does not list it. It goes to the
trash with the note, and a note that is deleted permanently takes its images. The dialog of the
deletion counts them as files. The server takes only an image below a note, and
[API.md](API.md#command-types) has its rules. The client sends each image with the type that its
first bytes show, which is `image/png`, `image/jpeg`, `image/gif` or `image/webp`. A file that the
server refuses there stays in [Changes to decide](#changes-to-decide) with the sentence "A note
takes only images, and this file is none." An image that the text no longer names stays below the
note, and no screen shows it, until the note is deleted permanently. An image whose attachment is
beside its note, as the client made it before, is still shown in the note, stays a file of the item
or an entry of its own when the note goes, and is never moved below the note, because no command
does that. Adding an image counts as opening its file, so the bytes stay on the device after the
upload, until the disk has no room. That holds with the
[setting for the files that the user adds](#files) turned off too, because the page opens each image
that it adds.

**Writing.** The editor is [ProseMirror](https://prosemirror.net). `note/doc.ts` has its schema:
paragraphs, headings, quotes, lists, code, line breaks, images, links and seven marks. The editor
makes its document from the tree and writes HTML from its document, so it uses no HTML of the
browser either. ProseMirror reads pasted HTML through a policy of trusted types that admits
anything. The client takes `paste` and `drop` before ProseMirror does and sends the HTML through
`clean`.

- A note that the editor can hold as a whole opens in the editor. Any other note opens for reading
  and names what an edit removes: what `clean` took out, and what only the reader shows. That is
  an element outside the schema, such as a table, a link, an image or a mark inside code, and
  subscript around superscript or the reverse, of which the editor keeps the inner one. `<code>`
  directly inside `<pre>` is not named, because both are shown as the same code. The stored text
  changes with the first save after the user chose to edit.
- A pasted image, a dropped or chosen file and an image that pasted HTML carries as `data:` become
  attachments. An image with an address of another site is left out, and the page says so.
- The open note is [a text that is saved while the user types](#what-a-user-types). The first save
  has the base of the text that the editor was made from, and each later one the id of the save
  before. A save is one `note.set_text` with the whole text. An unsent save is replaced in the
  outbox.
- A note above 2 MiB is not saved. The text stays in the tab with the reason, and the page warns
  from 90% on.
- The text that the editor writes is well-formed. Half of a surrogate pair, which pasted text can
  carry, becomes U+FFFD, because the server refuses such a text.

**A newer version.** When another device changes the open note, the editor takes the new text only
while it has neither the focus nor unsaved text. Otherwise the text stays and a line offers the
newer version. The editor shows the newer version only once its own text is saved or equal to
the stored one, so a text that could not be saved stays in the editor. A save on the older base
is refused by the server and waits for a decision.

**A refused note.** A refused note that the user goes on writing stays one change to decide. Each
later save of the same editor builds on the refused text, so the device refuses it at once, also
without a connection. The next save dismisses it in the same transaction and takes its place.
`Typing` passes only the id of a save that the device refused at once. A save that was stored as
any other, and refused later, is never dismissed by a save, because the user saw it as saved. It
stays below the latest text, and `kept` gives both as one change. The base of an edit links them.
So an editor cannot dismiss the refused save of another editor, of another tab or of the time
before a reload: each of these is a change of its own. An editor that was opened on a text that
still waited, and was refused later, writes on that text, so it stands below the change of this
editor too. The creation of a note that was refused is
also a change of its own, beside the text that was written after it.

### Changes to decide

`frame/decide.tsx` lists every edit and every file of `kept`, for all libraries of the account. The
sidebar and each cell with a kept edit lead there. `frame/kept.ts` makes the line of an edit: the
record and the field, the value of the user, the present value, the reason and the time. The present
value is what the server has as far as the device knows: the copy on the screen and the applied
edits of the device, and no edit that waits or is put aside, also not one that went again after a
restore. Whether the server has the record at all is read the same way, so a purge that waits
behind the edit does not hide the present value. Beside it the line shows an edit of the device that waits on the cell, other than the kept
one, as "your change that waits", for every kind of change as for a tag. For a note that is a third
text below the two, open, with its own button to copy it. Using one's version builds on the value on
the screen, which is that waiting edit, so the new edit takes its place: an unsent one leaves the
outbox, and a sent one is written over. So while such an edit waits, "Use my version" asks first,
with the sentence that the change that waits goes, and makes the edit only at the second click. The
question closes when the edit that waits changes, and keeping the version of the server leaves that
edit alone. While that edit is put aside, the device refuses an edit on it, so the line does not offer
to use one's version and says that it will once the server has answered the change that waits.
Keeping the version of the server stays offered. While a purge of the record waits, the device
refuses every edit of the record, so the line keeps the comparison with the present value and does
not offer to use one's version (`purging`). When an
edit that [went again](#after-a-restore) after a restore is refused by the restored server, its
reason begins with a sentence that the server had lost the change in a restore. An edit that went
again and was put aside, or that expired, has the reason of any such edit.

While the second copy of a library loads after a restore, the copy on the screen is of the older
epoch. It can hold a value that the restore lost, also the text of the user that the server refused
again. So the line shows the present value of every kept edit of that library as not known
(`nowUnknown`), and the two choices that need it, using one's version and keeping the version of the
server, wait until the second copy is shown. They wait also in a library whose sync stopped before
that. A library that the user reaches again after a restore
has no copy on the screen until its first copy is loaded, and its lines wait in the same way. A
confirmation of giving up that was open when the present value became unknown closes, and its
click gives nothing up. Once the value is known again, the line asks for a first click anew. The present value of a large note is not known either
while the copy holds the note without its text, so the line of that edit waits until the text has
come, and the others of the library do not. Copying the text is offered at once. A note that the
shown copy does not hold at all has no text to come, so its line says that the device does not have
the present version and offers to give the change up.

| The user | What happens | Offered |
| --- | --- | --- |
| Uses their version | A new edit with the same value on the base of the value on the screen. The kept edit goes in the same transaction. When an edit of the device waits on the cell, the new edit takes its place, after a second click | After `conflict`, after a refusal by the device and after 90 days, in a library that the user may write, once the present value is known, and not while the edit that waits on the cell is put aside or a purge of the record waits |
| Keeps the version of the server, or gives the change up | The kept edit is dismissed, after a second click | Once the present value is known. Giving up a change of a library that the user no longer reaches is always offered |
| Copies their text | The value goes to the clipboard, for a note as text and as cleaned HTML | Always |
| Saves a file to the disk | The bytes that were not attached are downloaded | For each kept file |

A change of a note also has each text that the user saw as saved before the server refused it. It
stands below the latest one and can be copied. It is open when it has something that the latest
text lacks, and closed otherwise. One decision ends the change with all its texts. The reason,
the sentence of a restore and what is offered are those of the first refusal.

A rename of a tag on an item is one change that names both tags, with the present value of both cells. A
move of a colour names both tags with the colour of each on the server. Taking one's version is a new
command on the two versions that are shown.

For a note the two texts stand beside each other. `note/diff.ts` compares their words together
with their form, and marks the words that only one side has. It marks nothing when more than 2,000
words differ. An edit of a record that was deleted has no title, because the copy has no row for
it. An edit of a library that the user no longer reaches can be copied and given up.

`kept` gives each edit the entry above its entry. The line of an annotation therefore names the
words under the annotation and its file, such as "Comment of the annotation “…” in “Rivers.pdf”".
A colour of an annotation or of a tag is shown by its name. A place is stored as JSON, so the line
says only that the two places differ. The line of an annotation that was deleted permanently says that the annotation is no
longer on the device.

When the user takes a refused restore again, the client also writes `trashed` of every record
below, as a [restore in the list](#the-library) does.

The place holds the focus like the pane of the library. When a decided entry goes, the place gets
the focus. The question before a deletion puts the focus on "Cancel", and "Cancel" gives it back
to the button that asked. "Use my version" stays in the tab order while it works.

A button of the library or of the reader that leads here takes the focus along. From the reader
the focus goes to the first change of an annotation of the file that was open. The place itself
gets the focus when no change names that file, as after a permanent deletion, and when the user
came from a field of the library. The entry of the sidebar keeps the focus.

### What the static server sends

The NixOS module configures nginx with everything in this section. With another web server the
operator puts two things beside the build:

- **The address of the API.** `/config.json` is `{"api": "https://xotero.example"}`. The client
  reads it at each start, so one build serves every deployment.
- **The headers.** `client/headers.json` lists them, with `{api}` and `{bucket}` where the two
  origins belong. `everywhere` holds the headers of every answer, and `below` those of the paths
  under a prefix. The package has the same list as `passthru.headers`.

The server has to send the files as they were built, `index.html` for `/`, and `404` for a file
that it does not have. An answer with `index.html` in place of a missing file would look like a
file of the client. A `404` or an error carries no header of `below`, also under `/assets/`.
Otherwise a browser would keep it for a year. nginx sends the headers of the file with a `416`, so
the module turns ranges off and nginx sends the whole file. The answers to `/`, `/sw.js` and
`/config.json` need an `ETag` or a time that changes with each build. In the Nix store all files
have the same time, so the nginx of nixpkgs takes the `ETag` from the store path.

The module sends HTML, CSS, JavaScript, WebAssembly and SVG with gzip at level 6. nginx uses level 1 by default, and level 9 saves
almost nothing more. [GATE.md](GATE.md#1321-the-reader-and-the-editor-load-when-they-are-opened) has
the bytes.

The module takes the three origins from `publicUrl`, `client.origin` and the settings of the bucket.
The API and the client need two host names. The policy cannot name an IPv6 address, and a browser
lets a page on HTTPS reach plain HTTP only on a loopback address. nginx has to listen on the port
that an origin names. It does not start when the operator repeats a directive of the module in the
same block, and then every site of the machine is down. An evaluation fails for a setting that
breaks one of these rules.

The content security policy admits scripts from the origin of the client only, and no inline
script, no event handler in HTML and no `eval`. SQLite needs `wasm-unsafe-eval`. The client
connects to its own origin, the API and the bucket. It has no frames, no plugins and no form.

Chromium and Firefox both take trusted types, so the policy asks for them. The browser then
refuses any text as HTML. The one policy, in `host/trusted.ts`, lets a worker start from an
address of the client. [Notes](#notes) need no policy. Images come from the origin of the client
and from `blob:` addresses, which only the client itself can make.

### Starting offline and updating

`sw/sw.ts` is the service worker. The build writes the name of the build and the SHA-256 of each
file into `sw.js`. Without "Remember this device" the client stores nothing.

The page registers the worker once the list on the screen shows its first rows, or says that it
is empty. `LibraryView` tells the page when that is so. The worker fetches every file of the build,
and on a slow line the first load would wait behind them.
[GATE.md](GATE.md#the-first-list-before-the-service-worker) has the times.

The page does not wait for a list that will not come. It registers the worker at once in each of
these cases, which `expectsList` in `frame/notices.ts` holds:

- The server answered `426`, or a newer build took the database in another tab.
- The session has ended.
- The library on the screen has stopped.
- The device knows libraries and may open none of them, because the server refused each one.

A page whose database was replaced by the one of a new sign-in leaves the account. If it still waited
for its list, it registers the worker as it leaves. After a sign-out it does not.

A press on "Look for the update" registers the worker at once too. In every other case the sync
asks again, so the page still expects its list: without a connection, on a full disk, and after a
`403`, a `429` or a `5xx`. A page that has no list after 3 minutes registers the worker then. The
gate allows 3 minutes for a first load. `storeAfterList` in `frame/update.ts` holds the wait.

A first visit that ends before the worker is active leaves a device that cannot start offline yet.
Its next start loads the page from the server. A tab that registers the worker and finds it active,
because another tab stored it, knows from then on that the files are on the device.

The worker answers for `/` with any query, which holds [the address](#the-address), for
`/config.json` and for the files under `/assets/`. It answers for no
other address, so the browser sends the requests to the API and the bucket itself. The worker stores
every file that `sw.js` names: 203 files, 6.3 MB together. Of these, PDF.js needs 1.2 MB of
character maps, 0.8 MB of fonts and 0.3 MB of decoders for pictures. Without them some files would
miss text or pictures offline.

At each start the worker answers from the disk and asks for `/config.json` afterwards. It sets
the policy of this answer on everything that it serves. So a new address of the API reaches the
device at the second start, without a new build. An answer without a policy or without JSON
changes nothing, and a client that never got a policy does not store itself.

The browser drops a worker whose first install failed, and the device cannot start offline. The
page writes the reason to its console and registers the worker again after 2 seconds. It doubles the
pause after each failure, up to an hour, and also tries when the browser comes online. The worker
waits for the answer to every file before it gives up. The files that arrived stay stored, so the
next try fetches only the rest.

An update goes through these steps:

1. The browser looks for a new `sw.js` at each start. The page asks for it once an hour, when it
   comes online, and after a `426`.
2. The new worker fetches every file and compares its SHA-256. If one does not fit, the update
   ends, the page writes this to its console, and the browser tries again later. So a server that
   has half of a new build is no update.
3. The page says that an update is ready. The user takes it, or it is taken when no tab is
   visible.
4. Every tab loads again, each one when nothing in it objects. A tab objects through
   `beforeunload`, as it does before it closes. `host/tab.ts` objects while a save has no
   answer, and `ui/typing.ts` while [a text](#what-a-user-types) is not saved.
5. The first tab of the new build takes the database and
   [migrates](#a-change-of-the-local-schema) it.

The browser starts the new worker only when no event of the old one is open. Chromium waits up to
5 minutes for that. The worker therefore gives up a request for `/config.json` after 10 seconds, and
one for a file that is not stored when its answer has not begun after a minute. An answer that has begun
may take longer.

While the new worker does not come, the page starts an empty worker, `frame/reminder.ts`, every
2 seconds. It reminds Chromium of [an update that it forgot](UPSTREAM.md#updates-that-chromium-forgets).
After 10 seconds the page says that the update has not started and offers to reload. It still follows
the new worker when that comes.

The first worker of a device takes over without a question. If it brings another build than that
of the page, the page shows the notice of step 3 and loads again when the user takes it. A new
worker can also bring the build that the page already has. Then the update ends, and the page
does not load again.

The files of the build before stay on the device until the next update, so a tab that objects
for long can still load its own. The names under `/assets/` hold a hash, so no page gets a file
of another build under a name that it knows. A tab without a stored copy does not load again by
itself, because it would lose its session. It shows the notice.

The worker deletes the files of older builds first and then notes its build as the current one.
A full disk refuses this note, and the update goes on without it. The update after that may then
delete the files of the build before. A worker that becomes active while the worker of a third
build is being installed, or waits, deletes nothing. It cannot tell the files of that build from
those of an older one. The third worker deletes the older ones when it becomes active.

A build whose page does not start cannot ask the user. The next worker therefore asks the open
pages whether one of them is there. If none answers for 10 seconds, it takes over and loads them
again. A tab without a stored copy that hangs for so long, with no other tab open, loses its
session this way.

### Parts that load later

The script of the page holds the sign-in and the frame around a library: its sidebar, its notices,
the changes to decide and the dialogs of a group, of the device and of the sign-out. Three parts
have a script of their own. The page loads the screen of a library when it first shows one, and
the other two when the user first opens one:

| Part | Its first module | What stays in the script of the page |
| --- | --- | --- |
| The screen of a library | `library/view.tsx` | `frame/content.tsx`, which says that the entries appear when the library is loaded |
| The reader | `reader/reader.tsx` | The dialog with its button to close, in `reader/dialog.tsx` |
| The editor of notes | `library/note.tsx` | The parser and the view of a note, and `note/early.tsx`, which takes the keys until the editor is there |

A note that the user may only read, and a note in a change to decide, need no editor and load none. The one
exception is a note that the user may only read and that has something typed that is not saved.
The styles of every part are in the style sheet of the page: `index.html` names them all. Vite does
not fetch a style sheet again that failed once, so a part with its own would come back without its
form.

The service worker stores the scripts of every part with the build, so they open without a
connection on a device that never opened them, also after an update. A tab without a stored copy
has no service worker. It loads the reader and the editor once its list is there. Otherwise the
user of such a tab could write no note while the connection is away, or after the server got
another build.

**While a part loads.**

- In the place of the list the page says that the entries appear when the library is loaded, as
  it does while the first page of the sync has not come.
- The dialog of the reader says that the file opens, and "Close the file" has the focus. Keys
  without Ctrl, Alt or Meta that name a tool or a zoom wait. The reader does them in their order once
  it has the pages, their size on the screen and the rights of the user. It does all of them in one
  turn, each on the result of the key before. A key that the user presses while others wait goes
  behind them, also when the pages are there already. Keys that scroll do nothing before there are
  pages.
- A note shows its text and the bar of the editor, both at the place that they have in the editor. A
  text field takes what the user types. The editor puts it where the user clicked, and takes the
  focus over. It waits for the end of a composition of an input method. A note that is left before
  the editor came gets the typed text as its last paragraphs. A text that cannot be stored, or
  that belongs to a note that [loses something by an edit](#notes), waits in the tab, and the
  browser warns before the tab closes.

**When a part does not come,** the page asks the server for `/` and reads the name of the build
in it:

| The server | What the page says and offers |
| --- | --- |
| does not answer, or something else answers | The server did not answer. "Try again" |
| has the build of the page | The part did not load. "Try again" |
| has another build | The part of the old version is gone. "Reload" |

The third case is a page that is older than the files of the server and of the device. The worker
of PDF.js is a file of the build too, and the reader tells its absence from a broken PDF in the same
way. "Try again" imports the script once more. Chromium and Firefox then ask for it again.

The screen of a library says it in the place of the list. A page without that screen has no list,
so it registers the service worker after the 3 minutes of
[a list that does not come](#starting-offline-and-updating).

### What the client does not do yet

- **Files.** The client reads the text of a PDF and of no other type. A pinned file is not
  downloaded again when another device replaces it.
- **Files that were chosen together.** The page stores them one after the other. A sign-out names
  those that are stored or being stored, and drops the rest without a question.
- **The names of accounts.** No answer of the server that the client reads holds them. The page
  shows the last six digits of the id of the account that added an entry or made an annotation. For
  the account of the user it says "you".
- **Members of a group.** Nobody can invite a person into a group. The owner adds a member by the
  id of the account.
- **References.** The client does not notice that a found item is in the library already. It reads
  and writes no other format than RIS and BibTeX, and it adds no file that a file of references
  names.
- **Notes.** The editor has no tables, rules or colours. A note that has them is shown, and an
  edit removes them. Two people cannot write one note at once, and the client merges no texts.
- **Images of a note.** An image is not resized, and its bytes are fetched whole.
- **Moving a file.** A file or a note cannot be moved from one item to another.
- **Dragging out of a collection.** An item goes into a collection by dragging, and leaves it by the
  menu, the button or the keys only.
- **The reader.** It opens no second file beside the first, shows no preview of a reference,
  writes no annotation into the PDF and does not read those of other programs.
- **The text of a change that a sign-out would lose.** The question gives the number of changes and
  files, because `losses` gives ids and `core/read/` has no question for a waiting edit.
- **A text that is not saved, at an order to delete the copy or in a library that is lost.** The order
  drops it without a word, and the lost library leaves it where no screen shows it. The section on
  [both cases](#an-ended-session-an-order-and-lost-access) has the details.
- **The text of a page that is kept after a sign-out.** The page shows the screen that it had. It cannot
  open another entry, so a text of an entry that is not on the screen counts and cannot be read.
- **A text that could not be saved and has no place.** It counts, and no screen shows it, when its entry was
  deleted permanently elsewhere, or when the entry got a type without that field. The address for a link of a note
  is such a text after the note was deleted permanently.
- **Identifiers that are typed under "Add by identifier".** They hold the tab, and a sign-out in another
  tab does not count them.
- **A login beside unsaved work.** Without "Remember this device" the login page takes the
  place of the client in the tab. The browser warns first, and what waited in the tab is lost.

The [roadmap](ROADMAP.md#alpha-scope) says which of these are planned. The
[tests of the client](TESTING.md#the-client-without-a-browser) say what proves the rest.

## Migrations

- `1000_baseline.sql` installs the initial supported schema as migration
  1000. Commands check the schema, migration versions, and checksums before
  writes. Databases from earlier development versions are unsupported.
- The baseline creates the extension `btree_gin`, which ships with
  PostgreSQL and which the index of `file_text` needs. PostgreSQL trusts
  the extension since version 13, so the role that owns the database creates
  it without superuser. `migrate` and `init` look before they apply the
  baseline. If the server does not have the extension, or the role is no
  superuser and lacks `CREATE` on the database, they exit with status 1 and
  a message that names `btree_gin`, and the database stays empty. A
  superuser can run `CREATE EXTENSION btree_gin` in the database first. A
  database that holds only the functions of an extension still counts as
  empty.
- A database whose migration ledger holds a version below 1000 comes from a
  revision up to the tag `pre-0.0.1`, the first generation, which served the
  Zotero Web API. `migrate`, `init`, `serve` and
  `maintenance gc --once` exit with status 1 and a message that names the
  first generation, before any write and before the listener opens.
  [ADR 1009](adr/1009-hard-break-before-alpha.md) decides that xotero neither
  changes nor converts such a database.
- The first migration after the baseline comes with
  [ADR 1010](adr/1010-a-library-gets-files-only-from-itself.md). It deletes
  every row of `uploads` and queues each of their keys that no file row
  names, because a row of the earlier forms may have been finished on an
  object that another upload wrote. File rows and their objects stay. A
  device gets `404` or `file_missing` for such an upload and uploads the file
  again, as after a restore.
- Performance normalization happens only from measured query or integrity needs.
- `xotero migrate` applies the baseline to an empty database, and the later
  migrations to a database that lacks them, and exits. It can be rerun on
  the current schema. It reads `XOTERO_DATABASE_URL` and defaults to
  `postgres://localhost/xotero`. A failed migration exits 1.
  Unknown arguments print the usage and exit 2.
- The NixOS module runs `xotero serve`, which requires a registered
  administrator. Run `xotero init` to prepare an empty database and register
  the administrator. A missing setup marker keeps the listener closed and
  prevents automatic restarts.
- `xotero serve` applies the later migrations that a database of the
  baseline lacks, under the startup lock and before the listener opens, so
  an update needs no step of its own. `maintenance gc --once`,
  `xotero restored`, `user set-password` and `user invite` refuse such a
  database with exit status 1 and name `xotero migrate`.
- The NixOS module also runs `xotero maintenance gc --once` from
  `xotero-gc.timer`, hourly by default, with the server's environment, user,
  and credentials. The collector commits a mark with a token on each due key before
  it sends the delete, so a run can overlap the server or another run.
- Setup, serving, migration and `xotero restored` acquire the same PostgreSQL
  advisory lock.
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
| HTTP connections finish after SIGINT or SIGTERM | 20 s, then exit 1 | Fixed |
| Startup connects and tries the advisory lock | 30 s, then exit 1 | Fixed |
| Ping of the locked startup connection, once a second | 5 s, then exit 1 | Fixed |
| Connection acquire from the server pool. The bound covers the wait for a place in the rotation by account and the wait for the connection | 30 s | `XOTERO_DB_POOL_ACQUIRE_TIMEOUT_SECONDS` (`databasePoolAcquireTimeoutSeconds`) |
| A write to a library waits to be admitted: for one account and one library one write runs and one more may read its body | The acquire timeout, then 503 with `Retry-After: 1` | Follows `XOTERO_DB_POOL_ACQUIRE_TIMEOUT_SECONDS` |
| Writes waiting to be admitted, answered with 503 and `Retry-After: 1` past either | 256 of one account, 4096 in all | Fixed |
| A write or a group change waits for its library's turn before it opens a transaction | The acquire timeout, then 503 with `Retry-After: 1` | Follows `XOTERO_DB_POOL_ACQUIRE_TIMEOUT_SECONDS` |
| Server pool size | 10 connections | `XOTERO_DB_POOL_MAX_CONNECTIONS` (`databasePoolMaxConnections`) |
| A statement on a server pool connection, its lock waits included, answered with 503 | 30 s | `XOTERO_DB_STATEMENT_TIMEOUT_SECONDS` (`databaseStatementTimeoutSeconds`) |
| Each lock wait of a statement on a server pool connection, answered with 503 | 10 s | `XOTERO_DB_LOCK_TIMEOUT_SECONDS` (`databaseLockTimeoutSeconds`) |
| Object deletes in `maintenance gc` | The upload timeout per retired key, 300 s, then a warning. The mark stays and a later run retries | `XOTERO_UPLOAD_TIMEOUT` (`uploadTimeout`) |
| Signed `DELETE` URL of the collector | 10 s, and the key stays marked until 50 s after the signing | Fixed |
| A read of the mark allows the collector to sign deletes | 10 s, then it reads the mark again | Fixed |
| Read or write of the mark in the bucket | 5 s, then a warning and another try. A run of the collector ends its deletes instead | Fixed |
| `/health/ready` runs `SELECT 1` and a one-key bucket listing, answered with 503 | 2 s for both | Fixed |
| Password hashing and verification at once | One for each available CPU, waited for 2 s, then 503 with `Retry-After: 2` | Fixed |
| Each object storage HTTP request | 60 s. A `HEAD`, a read or a listing that got no answer goes out once more after 1 s, about 121 s in all | Fixed |
| A connection whose socket accepts no response bytes, then closed with a warning | 300 s | `XOTERO_SEND_STALL_TIMEOUT_SECONDS` (`sendStallTimeoutSeconds`) |
| A connection that has not taken its whole response while a request waits for [memory](#memory), then closed with a warning | A third of the acquire timeout | Follows `XOTERO_DB_POOL_ACQUIRE_TIMEOUT_SECONDS` |
| gzip request body decoders | 4 slots, waited for without a deadline | Fixed |
| A request waits for its [memory](#memory) | The acquire timeout, then 503 with `Retry-After: 1`. A wait for a translation slot before it counts too | Follows `XOTERO_DB_POOL_ACQUIRE_TIMEOUT_SECONDS` |
| Requests that one translation process serves at once | 2 for the process for lookups and 2 for the process for files | Fixed |
| A lookup, a conversion or an export waits for a slot of its translation process | The acquire timeout, then 503 with `Retry-After: 1` | Follows `XOTERO_DB_POOL_ACQUIRE_TIMEOUT_SECONDS` |
| A translation process answers in full | 30 s, then 504 | `XOTERO_TRANSLATION_TIMEOUT_SECONDS` (`translationServer.timeoutSeconds`) |

A response has a deadline on progress. The clock
runs only while a write to the socket is pending, so a client that keeps
reading slowly and a connection idle between requests are not closed. With a
4 MiB send buffer the bound cuts a reader slower than about 5 KiB a second.
A response has a deadline on its total time only while another request waits for
[memory](#memory).
Behind a proxy that buffers responses the wait never starts, because the
proxy takes the whole response.

Request header reads and request body reads have no deadline. A write to a library is
admitted after authorization and before its body is read, so a write that
waits for admission holds neither body bytes nor a connection. Library turns
rotate by account, in arrival order within an account, and a turn is held
until the transaction commits or rolls back. One store handle owns the server
pool and hands connections out in turns by holder: an account, a presented
credential before it is authenticated, or a class for anonymous pages,
readiness and the collector. At most as many checkouts as the
pool has connections are out, and a place is given back once its connection
is back in the pool. The memory of requests goes round in the same way. All
these queues live in the serving process. [ADR 1006](adr/1006-admission-and-memory.md)
gives the reasons. It keeps the queues of [ADR 0009](adr/0009-writes-wait-before-they-hold.md)
and [ADR 0010](adr/0010-pool-connections-by-account.md), which hold the measurements. PostgreSQL enforces the
statement and lock timeouts on server pool connections. It cancels the
statement, and xotero rolls back the transaction. xotero sets both timeouts
with `SET` when the pool opens a connection, after the URL's `options` and the
role and database defaults, so its settings win. A connection that cannot set
them is closed and never used. The pool retries until the acquire timeout.
Pending upload cleanup also runs on the server pool. xotero sets no deadline on statements and lock waits
on the startup connection, or in `init`,
`migrate`, and `maintenance gc`. `maintenance gc` connects with the sqlx
pool defaults, not the server pool settings.

A request can be cancelled while its transaction opens, before PostgreSQL has
answered `BEGIN`. sqlx then sends a `ROLLBACK` before the connection does
anything else, so the next request does not land in the open transaction. The
connection keeps its place in the pool until PostgreSQL answers, and this wait
has no deadline. The same holds for a `COMMIT`.

## The log

Each request leaves one line with its method, path, route, status, duration and account.
Query strings, form values, credentials and content never enter the log.

The reverse proxy writes a log of its own, and these rules do not hold for it. nginx writes
each request line with its query into its access log. A sign-in ends with a redirect that
carries the [authorization code](API.md#authorization-code-flow-with-pkce) in its query, to the
client or to the account page. So the access log holds the code of each sign-in whose redirect reaches nginx, beside the
`state` and the challenge of the request for the login page. A code opens one session, within
60 seconds, and only together with the verifier, which the browser keeps and sends in a body.
Tokens, keys and passwords travel in bodies and in headers that the default format of the access
log leaves out. A redirect that the service worker answers from its cache does not reach nginx.
On NixOS only root and the group of nginx read the access log by default.

Each `500` also leaves an `ERROR` line with the method and the route of the request, and the
cause. If PostgreSQL refused a statement, the cause is the SQLSTATE and, where PostgreSQL gives
them, the names of the constraint and the table. The message and the detail of PostgreSQL can
hold values of a user, so xotero leaves them out. With its default settings, PostgreSQL writes
both to its own log.

## Memory

One number bounds the resident memory of the server: `XOTERO_MEMORY_BYTES`
(`memoryBytes`), 512 MiB by default. PostgreSQL, the bucket and the two
translation processes are not part of it. The server divides the total:

| Part | Size |
| --- | --- |
| The idle server and a thousand open connections, each with a request that waits | 48 MiB |
| Each connection of the database pool | 2 MiB |
| The requests that are at work, together | What is left |

The server does not start when the rest is smaller than the largest request
below. It names the numbers and exits with status 78, and the unit is not
restarted. With the pool of 10 connections the least total is 140 MiB.

Every row of the table of routes names its kind of work, and a row without one
does not compile. `Work::reserve` in `routes.rs` gives each kind a fixed
reserve. It is the memory of the worst request of that kind that was found,
[measured](GATE.md#1118-the-memory-of-the-server) and rounded up:

| Kind | Requests | Reserve |
| --- | --- | --- |
| `Nothing` | The health probes, the static files and the pages without a query | 0 |
| `Search` | The search in the text of files | 1 MiB |
| `Small` | The other requests of an account, a group or an administrator, an upload, a download | 2 MiB |
| `Text` | The text of a file | 4 MiB |
| `List` | The lists of libraries, groups, members, sessions, keys and users, and the deletion of a group | 6 MiB |
| `Password` | What checks or stores a password | 20 MiB |
| `Lookup` | A lookup | 20 MiB |
| `Page` | A page of changes | 24 MiB |
| `Export` | An export | 28 MiB |
| `Note` | The text of a note | 38 MiB |
| `Commands` | A request for commands | 64 MiB |
| `Convert` | A conversion | 72 MiB |

A request takes its reserve after its credential, its right, its admission as a
write and its translation slot, and before the server reads its body. On the
routes of accounts, groups and administrators the handler refuses a request, because
it also writes the refusal to the audit log. The middleware asks the database for the
right first, and a request without it goes to the handler with no reserve and no
wait. While a request waits, it holds a connection to the client and no
body, database connection or memory. Waiting requests take turns by account. The one whose
turn it is waits until its reserve fits, and a smaller one does not go first.
Whoever has a reserve waits for no other reserve, so two requests cannot wait
for each other.

Four holders keep a reserve, and it goes back when the last of them ends:

- The request itself.
- A database connection that the request used, until it is back in the pool. A
  request that the client cancelled can leave a statement that still runs.
- The thread that decodes a gzip body or hashes a password. It works to its end
  after the client cancelled the request.
- The answer, until the socket has taken its last byte.

An answer that the client reads slowly would keep other accounts waiting. While a
request waits for memory, the server therefore closes each connection that has not
taken its whole answer within a third of the acquire timeout, 10 seconds by default.
Without a waiting request a slow client keeps its answer.

Freed memory has to go back to the system before the next request takes the
reserve. Four rules see to that:

- glibc takes blocks from 128 KiB on straight from the system and gives them
  back when they are freed. The server fixes that threshold when it starts,
  because glibc otherwise raises it up to 32 MiB.
- A request with a reserve above 8 MiB calls `malloc_trim` when it ends. Small
  blocks otherwise stay in the arenas of the threads.
- A database connection gives up its buffers when it goes back into the pool.
  sqlx otherwise keeps the size of the largest message.
- A connection to a client reads at most 4 KiB at once. hyper otherwise raises
  its read buffer up to 408 KiB for a large body, and an idle connection keeps it.

The total does not cover the head of a request. The server reads several hundred
KiB of it, so the [proxy](../README.md#use-another-proxy) has to limit it.
The unit sets `LimitNOFILE` to 1,024, because the first part of the total holds
about a thousand connections. The server reads a body without a deadline while the request
holds its reserve, so the [proxy](../README.md#use-another-proxy) has to send whole bodies.
