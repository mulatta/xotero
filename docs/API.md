# xotero API

This reference describes the HTTP API of the server. Every route is under
`/v1`, except the two health probes, and [Routes](#routes) lists them all.
[A client that keeps a copy](#a-client-that-keeps-a-copy) has the rules that
a client follows so that no edit is lost. The
[ADRs from 1000 on](adr/1000-own-offline-client.md) hold the reasons, and
[DESIGN.md](DESIGN.md) describes how the server and the client in `client/`
are built.

Every ID of a user, a library, a group, an API key and a session is a random
UUID. The client chooses the ID of a [new group](#a-new-group), and the server
makes the others. JSON carries an ID as a string and a path as one segment, in
lowercase with hyphens, as in `8d4b6f0a-2c1e-4a39-b7f5-1e3c5a7d9b02`.

## Who talks to whom

```mermaid
sequenceDiagram
    autonumber
    participant C as Client and its copy
    participant X as xotero
    participant D as PostgreSQL
    participant S as S3 bucket

    Note over C: Edit, online or offline
    C->>C: show the edit and add a command to the outbox

    rect rgba(128, 128, 128, 0.12)
    Note over C,D: Send commands
    C->>X: POST …/commands<br/>epoch, commands
    X->>D: lock library, look up known outcomes,<br/>compare bases, write cells and outcomes
    D-->>X: commit
    X-->>C: outcome and number of each command
    end

    rect rgba(128, 128, 128, 0.12)
    Note over C,D: Read changes
    C->>X: GET …/changes?epoch&after
    X->>D: cells with a higher number, in order
    D-->>X: cells
    X-->>C: page of cells, through, head
    C->>C: update the copy, drop delivered writes
    end

    rect rgba(128, 128, 128, 0.12)
    Note over C,S: Add a file
    C->>X: POST …/uploads<br/>sha256, size
    X->>D: is the file stored? else add an upload row
    X-->>C: signed form, or already present
    C->>S: POST file with the signed form
    C->>X: POST …/uploads/{upload}/finish
    X->>S: HEAD, compare size, SHA-256 and the upload that wrote it
    X->>D: mark the upload finished
    X-->>C: finished
    C->>X: command attachment.set_file, sent as above
    X->>D: check the upload row, add the file row
    X-->>C: applied
    end

    rect rgba(128, 128, 128, 0.12)
    Note over C,S: Open a file
    C->>X: GET …/files/{attachment}
    X->>D: may this account read it?
    X-->>C: signed URL
    C->>S: GET file, whole or in ranges
    S-->>C: bytes
    end
```

Each path of the diagram begins with `/v1/libraries/<library>`, and a name
in braces is the ID of an upload or of an attachment. The client never
reaches PostgreSQL. File bytes never pass through xotero.

| From | To | What crosses | Who decides |
| --- | --- | --- | --- |
| Client | xotero | Commands, changes, search, signed requests | xotero checks the credential and the permission on every request |
| xotero | PostgreSQL | Cells, outcomes, upload rows | One transaction for each request for commands and for each page |
| Client | Bucket | File bytes | The signature: one key, one size, one SHA-256, a short time |
| xotero | Bucket | `HEAD`, listings, deletes and the mark of the database | xotero's own credentials |

## Authentication

Every request carries its credential in a header. No cookie is a
credential: the one cookie xotero sets, `xotero_device`, only marks a
browser that has signed in for the [login lock](#login-lock). xotero checks
each credential in PostgreSQL on every request, so a revoked key, an ended
session or a disabled account is refused on the next request.

| Credential | Shape | Source |
| --- | --- | --- |
| Access token of a login session | `xoa` and 64 lowercase hexadecimal characters | [Login](#login-sessions) |
| API key | 64 lowercase hexadecimal characters | [`POST /v1/me/keys`](#api-keys) or the [account page](#account-page) |

Send an access token or an API key as `Authorization: Bearer <credential>`.
xotero reads a credential from no other header. It tells an access token
from a key by the `xoa` prefix. A deployment has no recovery keys. An
operator with access to the host uses the `xotero` commands there.

| Routes | Access token | API key |
| --- | --- | --- |
| `/v1/libraries` and below | Accepted. | Accepted. |
| `/v1/lookup` and `/v1/convert` | Accepted. | Refused. |
| `/v1/me/keys` except `current`, `/v1/groups` and `/v1/admin` | Accepted. `/v1/admin` also requires an instance administrator. | Refused. |
| `/v1/me/sessions` and `/v1/me/password` | Accepted. | Refused. |
| `DELETE /v1/me/keys/current` | Refused. | Accepted. The key revokes itself. |
| `/v1/auth` and `/v1/account` | Not read. | Not read. |

The table of [routes](#routes) has the credential of each route.

An API key cannot list, issue or revoke keys, so a key that expires cannot
issue one that does not.

One rule refuses a credential on every route that takes one. A path that no
route has returns `404` whatever the credential.

| The request carries | Status | `WWW-Authenticate` | Body |
| --- | --- | --- | --- |
| No `Authorization` header | `401` | `Bearer` | Empty |
| A credential that is malformed, unknown, expired or revoked, or of a disabled account | `401` | `Bearer error="invalid_token"` | Empty, or the [order to delete the copy](#sessions-and-password) |
| A live credential of the kind that the route does not take | `403` | None | `{"code":"denied"}` |

A live credential of the right kind that lacks the right or the role of the
route gets the same `403`. All three answers carry
`Cache-Control: no-store`. The server gives the two `401` before it looks at
an ID in the path, the query, `If-Match` or the body.

A credential is malformed when `Authorization` appears twice, names another
scheme than `Bearer`, or has no value of ASCII letters and digits after the
scheme. A value that starts with `xoa` and is no access token in form is
malformed too. The scheme is read without regard to case.

An access token is no longer live when a refresh replaced it, when it or its
session expired, when the session was logged out or revoked, when the
account is disabled, and after a password change. A client that receives
the `invalid_token` challenge for an access token refreshes the session and
repeats the request.

### Libraries of a credential

| Request | Response |
| --- | --- |
| `GET /v1/libraries` | `200` with the build of the server, the epoch, the account of the credential and the libraries that the credential reaches. |

A client calls `GET /v1/libraries` to check that a credential works, and to
learn the epoch, its account and how far each library has got.

```json
{
  "build": "9f3c2a7b1d4e6058",
  "epoch": "3c9e1f52-7a48-4d06-9b21-5e8f0a6c4d17",
  "account": "6f2a9c14-3b58-4e07-a1d6-9c4e2f7b5a83",
  "libraries": [
    {
      "id": "8d4b6f0a-2c1e-4a39-b7f5-1e3c5a7d9b02",
      "kind": "personal",
      "group": null,
      "role": "owner",
      "head": 1014,
      "write": true,
      "files": true,
      "write_files": true
    },
    {
      "id": "5a0c8e2f-9d6b-4b17-a3c4-e6f8a0b2d4c6",
      "kind": "group",
      "group": "b1e7c3a9-4f2d-4c68-8e0b-7a9d1c3e5f24",
      "role": "member",
      "head": 0,
      "write": false,
      "files": true,
      "write_files": false
    }
  ]
}
```

`epoch` is the [epoch](#records-of-a-library) of the database. `head` is the
number of the last change in the library, and 0 in a library that no
command has changed. A client compares it with the `through` of its last
[page of changes](#changes) to see whether the library has changed.

`build` is a digest of the source that the server was built from, in 16
hexadecimal digits. Two servers that were built from the same source name
the same build. A client only compares the value with the one that it saw
before, to learn that [the server was updated](#a-request-that-fails-as-a-whole).

`account` is the ID of the account that the credential belongs to. A session
and an API key of one account get the same ID, and a member of a group gets
their own and not that of the owner. An entry of the [changes](#changes)
names the account whose command wrote its cells in a field of the same name.
A client compares the two to tell what its user wrote.

The list holds the user's personal library and the library of each group
that the user is a member of, in the order of the library IDs. `kind` is
`personal` or `group`, and `group` is the ID of the group or `null`.
`write` says whether the credential may change records, `files` whether it
may read files, and `write_files` whether it may change files. An API key
gets only the libraries that it [names](#api-keys), and each flag is the
lower of the key's flag and of what the user may do in the library now.

`role` is the role of the user in the library, for a session. In the library of
a group it is `owner`, `admin` or `member`. In the personal library it is
`owner`. For an API key it is `null`: a key can use no route of a
[group](#group-management), so no role gives it a right, and the three flags say
all that it may do.

## Routes

The server has the routes of this table and no other. The table is the list
in [`routes.rs`](../xotero/src/http/routes.rs). The router, the middleware
and the tests read that list, and a test compares it with the rows below.

| Request | Credential | Needs | Body | `Xotero-Client` |
| --- | --- | --- | --- | --- |
| `GET /health/live` | None |  | 0 | No |
| `GET /health/ready` | None |  | 0 | No |
| `POST /v1/auth/login` | None |  | 64 KiB | Yes |
| `POST /v1/auth/refresh` | None |  | 64 KiB | Yes |
| `POST /v1/auth/logout` | None |  | 64 KiB | Yes |
| `POST /v1/auth/token` | None |  | 64 KiB | Yes |
| `GET /v1/auth/accept` | None |  | 0 | No |
| `POST /v1/auth/accept` | None |  | 64 KiB | Yes |
| `GET /v1/auth/authorize` | None |  | 0 | No |
| `POST /v1/auth/authorize` | None |  | 64 KiB | No |
| `GET /v1/auth/style.css` | None |  | 0 | No |
| `GET /v1/auth/accept.js` | None |  | 0 | No |
| `GET /v1/auth/account.js` | None |  | 0 | No |
| `GET /v1/account` | None |  | 0 | No |
| `GET /v1/libraries` | Session or key |  | 0 | Yes |
| `POST /v1/libraries/<library>/commands` | Session or key | Reach, and for each command `write` | 16 MiB | Yes |
| `GET /v1/libraries/<library>/changes` | Session or key | Reach | 0 | Yes |
| `GET /v1/libraries/<library>/notes/<note>/text` | Session or key | Reach | 0 | Yes |
| `POST /v1/libraries/<library>/uploads` | Session or key | `write_files` | 1 KiB | Yes |
| `POST /v1/libraries/<library>/uploads/<upload>/finish` | Session or key | `write_files` | 1 KiB | Yes |
| `GET /v1/libraries/<library>/files/<attachment>` | Session or key | `files` | 0 | Yes |
| `PUT /v1/libraries/<library>/files/<attachment>/text` | Session or key | `write_files` | 1 MiB | Yes |
| `GET /v1/libraries/<library>/search` | Session or key | `files` | 0 | Yes |
| `POST /v1/libraries/<library>/export` | Session or key | Reach | 64 KiB | Yes |
| `POST /v1/lookup` | Session or key | A session | 1 KiB | Yes |
| `POST /v1/convert` | Session or key | A session | 1 MiB | Yes |
| `GET /v1/me/sessions` | Session |  | 0 | Yes |
| `DELETE /v1/me/sessions/<id>` | Session |  | 0 | Yes |
| `DELETE /v1/me/sessions/<id>/copy-order` | Session |  | 0 | Yes |
| `GET /v1/me/password` | Session |  | 0 | Yes |
| `POST /v1/me/password` | Session |  | 16 KiB | Yes |
| `GET /v1/me/keys` | Session |  | 0 | Yes |
| `POST /v1/me/keys` | Session |  | 64 KiB | Yes |
| `DELETE /v1/me/keys/current` | The key itself |  | 0 | Yes |
| `DELETE /v1/me/keys/<id>` | Session |  | 0 | Yes |
| `GET /v1/groups` | Session |  | 0 | Yes |
| `POST /v1/groups` | Session |  | 64 KiB | Yes |
| `GET /v1/groups/<id>` | Session | Member | 0 | Yes |
| `PATCH /v1/groups/<id>` | Session | Owner or admin | 64 KiB | Yes |
| `DELETE /v1/groups/<id>` | Session | Owner | 0 | Yes |
| `GET /v1/groups/<id>/members` | Session | Member | 0 | Yes |
| `PUT /v1/groups/<id>/members/<userId>` | Session | Owner | 64 KiB | Yes |
| `DELETE /v1/groups/<id>/members/<userId>` | Session | Owner, or the member of the path | 0 | Yes |
| `POST /v1/groups/<id>/owner` | Session | Owner | 64 KiB | Yes |
| `GET /v1/admin/groups` | Administrator |  | 0 | Yes |
| `POST /v1/admin/groups` | Administrator |  | 64 KiB | Yes |
| `GET /v1/admin/groups/<id>` | Administrator |  | 0 | Yes |
| `PATCH /v1/admin/groups/<id>` | Administrator |  | 64 KiB | Yes |
| `DELETE /v1/admin/groups/<id>` | Administrator |  | 0 | Yes |
| `PUT /v1/admin/groups/<id>/members/<userId>` | Administrator |  | 64 KiB | Yes |
| `DELETE /v1/admin/groups/<id>/members/<userId>` | Administrator |  | 0 | Yes |
| `POST /v1/admin/groups/<id>/owner` | Administrator |  | 64 KiB | Yes |
| `GET /v1/admin/users` | Administrator |  | 0 | Yes |
| `PATCH /v1/admin/users/<id>` | Administrator |  | 64 KiB | Yes |
| `PUT /v1/admin/users/<id>/instance-admin` | Administrator |  | 64 KiB | Yes |
| `POST /v1/admin/users/<id>/identities` | Administrator |  | 64 KiB | Yes |
| `DELETE /v1/admin/users/<id>/identities` | Administrator |  | 64 KiB | Yes |
| `GET /v1/admin/users/<id>/keys` | Administrator |  | 0 | Yes |
| `DELETE /v1/admin/users/<id>/keys/<keyId>` | Administrator |  | 0 | Yes |

- Credential. `Session or key` takes an access token or an API key.
  `Session` takes an access token, `Administrator` the access token of an
  instance administrator, and `The key itself` the API key that the request
  revokes. `None` reads no credential. [Authentication](#authentication) has
  the answer to a request without a live credential and to one of another
  kind.
- Needs. What the credential must be allowed to do, which
  [Permissions](#permissions) explains. `Reach`, `files` and `write_files`
  are rights in the library of the path. `Member`, `Owner or admin` and
  `Owner` are roles in the group of the path. `Owner, or the member of the
  path` also lets a member name their own ID.
- Body. The most bytes of a body that the server reads, after decoding when
  the body is sent with gzip. A larger body gets `413`. A route with `0`
  takes no body. A route whose credential is `None` or `Session or key`
  answers `413` to any body there, and so do `DELETE /v1/groups/<id>`,
  `DELETE /v1/groups/<id>/members/<userId>` and their twins under
  `/v1/admin`. The other routes with `0` do not read a body.
- `Xotero-Client`. Whether the request must name its
  [protocol number](#protocol-number-of-a-client).

A route for a session or a key answers in this order: `426` for a client
that is too old, the refusal of the credential, `404` for a library out of
reach, `403` with `{"code":"denied"}` for a missing right, `503` when the
request waits too long, and `413` for a body over the limit. A request
waits for the earlier writes of its account, for a translation process and
for memory, as far as its route needs them.
Every answer before the `413` comes before the server reads the body. A
method that the table does not list for a path gets `405`, and a path that
it does not list gets `404`. Every other route that takes a credential also
answers `426` first and refuses the credential next.

xotero sets no limit on the requests or the bytes of an account.

### Lists that are too long

| Limit | Value | Past the limit |
| --- | --- | --- |
| A list of libraries, groups, members, sessions, keys or users, in its JSON form | 4 MiB | `507` |
| Groups in a list of groups | 10,000 | `507` |
| Files with different bytes in a group that is deleted | 5,000 | `507` |

The `507` has no body and means that the server refused the whole request.
The fields beside the `libraries` of `GET /v1/libraries` do not count. A
list is never cut short. To delete a group with more files, purge some of
its attachments first.

## Protocol number of a client

A client names the protocol that it speaks in every request to a route whose
row says `Yes`:

```http
Xotero-Client: 1
```

The value is a number in decimal digits, at most 4,294,967,295. This server
speaks protocol 1 and accepts 1 and every higher number. A request without the header, with a
value that is no such number, or with a number below the lowest accepted one
gets `426` before the server reads its credential or its body:

```http
HTTP/1.1 426 Upgrade Required
Upgrade: xotero/1
Content-Type: application/json

{"code":"client_too_old","lowest":1}
```

`lowest` is the lowest number that the server accepts. A proxy may drop
`Upgrade`, so a client reads the body. A client that gets `426` stops
syncing, keeps its outbox and asks the user for an update. A script with an
API key sends the header too.

The `426` comes before the server reads the credential. A device that has to
[delete its copy](#sessions-and-password) therefore learns of the order only
after its update.

The lowest accepted number is the constant `OLDEST_CLIENT` beside the table
of routes. A release that breaks older clients raises it. A deployer cannot
set it.

The login page, the invitation page, the account page, their style sheet
and scripts, the form of the login page and the health probes need no
header, because a browser that opens a page cannot send one. The scripts of
the pages send the header with their own requests.

## Permissions

[ADR 1005](adr/1005-accounts-and-devices.md#decision) holds the table of
who may do what. The server checks it in the transaction that decides a
command or reads a page, and each cell of the table has a test.

| What | Routes | Who may | Refused with |
| --- | --- | --- | --- |
| Read records, notes, changes, export | `GET /v1/libraries`, `changes`, `notes/<note>/text`, `export` | The owner of a personal library and every member of a group. A key that names the library | `404`, and the library is not listed |
| Read files and search their text | `files/<attachment>`, `search` | Who reads the records. A key needs `files` too | `404` out of reach, else `403` with `{"code":"denied"}` |
| Change records, trash and purge | `commands` | The owner of a personal library, the owner and the admins of a group, and its members if `libraryEditing` is `members`. A key needs `write` too | `404` out of reach, else the outcome `denied` |
| Change files and their text | `uploads`, `uploads/<upload>/finish`, `files/<attachment>/text`, the command `attachment.set_file` | Who changes records, unless `fileEditing` is `none`. A member also needs `fileEditing` to be `members`. A key needs `write` and `files` | `404` out of reach, else `403` with `{"code":"denied"}`, and the outcome `denied` for the command |
| Change name, description and editing rules | `PATCH /v1/groups/<id>` | The owner and the admins of the group | `403` with `{"code":"denied"}` |
| Add, remove and promote members, delete, hand over | The other routes that change a group | The owner of the group | `403` with `{"code":"denied"}` |
| List the members with their names and roles | `GET /v1/groups/<id>/members` | Every member of the group | `404`, as for an unknown group |
| Leave the group | `DELETE /v1/groups/<id>/members/<userId>` with the user's own ID | The admins and the members of the group. The owner after handing it over | `409` for the owner, `403` with `{"code":"denied"}` outside the group |
| Lookup and conversion | `POST /v1/lookup`, `POST /v1/convert` | Any session, and no key | `403` with `{"code":"denied"}` |

- `write`, `files` and `write_files` of
  [`GET /v1/libraries`](#libraries-of-a-credential) are these rights, for
  the credential that asks.
- A key never has more than its owner. At each use it gets the lower of its
  flag and of what its owner may do at that moment.
- A member changes files only when members may change records too.
- A purge of an attachment that has a file needs `write` and no right on
  files.
- A key without `files` still reads the cell `file` of an attachment in the
  changes, with the name, the size and the SHA-256 of the file. It cannot
  get the bytes.
- An instance administrator manages every group through `/v1/admin/groups`
  as its owner does, and reads no library and no list of members without being
  a member.
- The server applies the permission of the moment at which a request
  arrives. [Results](#results) says what becomes of a command that was
  denied.

## Records of a library

Three routes store and read what a library holds. `<library>` is the ID of
the library.

| Request | Response |
| --- | --- |
| `POST /v1/libraries/<library>/commands` | `200` with one outcome for each [command](#commands). |
| `GET /v1/libraries/<library>/changes` | `200` with a page of [changes](#changes). |
| `GET /v1/libraries/<library>/notes/<note>/text` | `200` with the [text of a note](#text-of-a-note). |

A record is an item, a note, an attachment, an annotation or a collection.
The client makes the ID of a record, which is a UUID. A cell is one field of
a record and has a name and a value. A command creates a record with its
first cells, sets one cell, [renames a tag](#renaming-a-tag) in two cells or
purges a record. The ID of the command that
last wrote a cell is the version of that cell. Each command that writes
takes the next number of the library, and `head` is the last number taken.
[Changes](#changes) lists the names of the cells and the forms of their
values.

The server takes any UUID in lowercase as the ID of a record. It does not
check the version of the UUID, because nothing on the server reads the time
of a record ID.

The epoch is a random UUID that names one history of the database. The
migration that creates the database writes it, and `xotero restored` writes
a new one after a restore. A request for commands or for changes names the
epoch that the client knows, and the server answers `409` when its own epoch
differs.

A credential that does not reach the library gets `404` from all three
routes, as an unknown library does. A credential that reaches the library
reads its changes and the text of its notes. A command needs `write` too,
which [`GET /v1/libraries`](#libraries-of-a-credential) reports.
[Permissions](#permissions) has the whole table.

### Commands

`POST /v1/libraries/<library>/commands` takes the epoch and at most 100
commands. The server decides the commands in their order, in one
transaction, and answers with one outcome for each command in the same
order.

```json
{
  "epoch": "3c9e1f52-7a48-4d06-9b21-5e8f0a6c4d17",
  "commands": [
    {"id": "01a28dbf-63a8-74d9-8f1b-7a2c9e4d6b35", "type": "item.set",
     "item": "01a28dbe-7900-7c1a-9e44-2b7d5f8a1c03",
     "field": "title", "value": "A new title",
     "base": "01a28dbe-7901-7b6e-a3d2-4c8e1f5a9b70"},
    {"id": "01a28dbf-63a9-7e20-b46c-1d8f3a5c7e92", "type": "item.tag",
     "item": "01a28dbe-7900-7c1a-9e44-2b7d5f8a1c03",
     "tag": "to read", "present": true, "base": null}
  ]
}
```

```json
{
  "epoch": "3c9e1f52-7a48-4d06-9b21-5e8f0a6c4d17",
  "outcomes": [
    {"id": "01a28dbf-63a8-74d9-8f1b-7a2c9e4d6b35", "result": "applied",
     "number": 1013, "version": "01a28dbf-63a8-74d9-8f1b-7a2c9e4d6b35"},
    {"id": "01a28dbf-63a9-7e20-b46c-1d8f3a5c7e92", "result": "applied",
     "number": 1014, "version": "01a28dbf-63a9-7e20-b46c-1d8f3a5c7e92"}
  ]
}
```

The body is a JSON object with `epoch` and `commands` and no other key.
Every command has `id`, `type` and the keys of its type, and no other key.
A key that holds `null` is a key that the command has. So `null` does not
stand for a key that is left out, and a key that the type does not take
makes the request malformed with `null` as with any other value. Only
`parent`, `color`, `base` and `to_base` take `null` as a value, where the
list below says so.
The `id` is a UUIDv7 that the client makes at the time of the edit. An
outcome repeats the `id` as the request wrote it.

#### Command types

| Type | Keys besides `id` and `type` | Effect |
| --- | --- | --- |
| `item.create` | `item`, `values` | Creates the item. |
| `note.create`, `attachment.create`, `collection.create` | `note`, `attachment` or `collection`, then `parent` and `values` | Creates the record under `parent`, or under no parent when `parent` is `null`. |
| `annotation.create` | `annotation`, `parent`, `values` | Creates the annotation under the attachment `parent`. |
| `item.set`, `attachment.set`, `annotation.set`, `collection.set` | `item`, `attachment`, `annotation` or `collection`, then `field`, `value` and `base` | Sets the cell that `field` names. |
| `note.set_text` | `note`, `text`, `base` | Sets the cell `text` of the note. |
| `attachment.set_file` | `attachment`, `sha256`, `size`, `filename`, `content_type`, `base` | Sets the cell `file` of the attachment to a [stored file](#the-command-that-attaches-a-file). |
| `item.tag` | `item`, `tag`, `present`, `base` | Sets the cell `tag:<tag>` of the item to `present`. |
| `item.retag` | `item`, `tag`, `to`, `base`, `to_base` | [Renames a tag](#renaming-a-tag) on the item. Sets the cell `tag:<tag>` to `false` and the cell `tag:<to>` to `true`, both or neither. |
| `item.collect` | `item`, `collection`, `present`, `base` | Sets the cell `collection:<collection>` of the item to `present`. |
| `item.link` | `item`, `other`, `present`, `base` | Sets the link between the two items to `present`. |
| `record.trash` | `record`, `trashed`, `base` | Sets the cell `trashed` of a record of any kind. |
| `record.move` | `record`, `parent`, `base` | Sets the cell `parent` of a note, an attachment or a collection. |
| `record.purge` | `record`, `base` | Deletes the cells of the record and of every record below it, and sets the cell `purged` of each to `true`. |
| `tag.color` | `tag`, `color`, `base` | Sets the cell `color:<tag>` of the library. |
| `tag.recolor` | `tag`, `to`, `color`, `base`, `to_base` | [Moves the colour of a tag](#renaming-a-tag) to another name. Sets the cell `color:<tag>` of the library to `null` and the cell `color:<to>` to `color`, both or neither. |

- `item`, `note`, `attachment`, `annotation`, `collection`, `record` and
  `other` each hold the ID of a record. The key of a creation holds the ID
  of the new record.
- `values` is an object that maps [fields](#fields-and-values) to their
  first values. It can be empty. A creation writes the cell `purged` with
  `false`, the cell `parent` for every kind but an item, and one cell for
  each entry of `values`. All of them get the number of the command and
  its ID as their version. A tag, a collection or a link of the new record
  is a command of its own.
- `parent` is the ID of a record or `null`. A note goes under an item, an
  attachment under an item or a note, a collection under a collection, and
  an annotation under an attachment. An annotation needs a parent.
  `item.create` takes no `parent`.
- An attachment under a note is an image of that note. The server keeps
  four rules for it. A command that breaks one of them is `invalid` with
  the rule `parent`, and the other commands of the request are decided as
  usual.
  - `attachment.create` is the only command that puts an attachment under a
    note. `record.move` moves no attachment to a note and no attachment
    away from its note, also not to the top. A note that moves takes its
    attachments along. A `record.move` to the note that the attachment is
    already under moves nothing and breaks no rule. Its `base` decides it,
    like any command that sends the value that a cell holds.
  - `attachment.set_file` needs a `content_type` that begins with `image/`
    in lowercase. The server compares this text and does not read the
    bytes. The attachment is created without a file, so the rule applies
    when the file arrives and to every file that replaces it. A refused
    command leaves the attachment as it was, without a file or with the
    image that it had, and uses no upload up.
  - The attachment is never a link, so it gets no `url`.
    `attachment.create` with a `url` in its `values` is refused under a
    note, and so is `attachment.set` of `url` for an attachment under a
    note, in the request of the creation or in a later one. An empty `url`
    is no address and is taken. An attachment that is created without a
    `url` and waits for its image is taken too.
  - `annotation.create` takes no such attachment as its `parent`.

  The server does not read the text of a note, so an image that the text
  does not name stays under the note. No attachment has a tag, a
  collection or a link, because `item.tag`, `item.retag`, `item.collect` and
  `item.link` change an item only.
- `present` and `trashed` are booleans.
- `tag` is the name of a tag. It is text of 1 to 1,024 bytes without
  control characters. A tag is its name, so two clients that add the same
  tag set the same cell. `to` is the name of another tag, under the same
  rules.
- Two names are the same name when their texts have the same bytes in
  UTF-8, after the JSON string is decoded. So `\u0069ce` is `ice`. The
  server folds no case and normalizes no Unicode. `Ice` and `ice` are two
  tags, and so are `é` as the one character U+00E9 and as `e` with U+0301.
- `color` is `#` and six lowercase hexadecimal digits, or `null`.
  `tag.recolor` takes no `null`.
- `sha256` is the SHA-256 of the bytes of a file as 64 lowercase
  hexadecimal digits, and `size` is their number, from 1 to 4,294,967,295.
  `filename` is text of 1 to 1,024 bytes without control characters.
  `content_type` is 1 to 255 printable ASCII characters without a space.
- `base` is the version of the cell that the user saw. It is the ID of the
  command that wrote the cell, or `null` when the user saw no such cell. A
  command that takes `base` must send the key, also for `null`. The `base`
  of `record.purge` is the [digest of the record and of the records below
  it](#digest-of-a-purge).
- `to_base` is the version of the cell that `to` names, as `base` is the
  version of the cell that `tag` names. A cell that holds `false` or `null`
  has a version too. A rename must send both keys, also for `null`.
- `item.link` writes one cell for both directions. The cell is on the item
  with the lower ID and has the name `link:<ID of the other item>`. IDs
  compare as their lowercase text.
- `item.tag`, `item.retag`, `item.collect` and `item.link` change an item
  only. `item.collect` and `item.link` with `present` set to `true` need the
  collection or the other item to exist. With `false` the server checks only
  the item that holds the cell. For a link that is the item with the lower
  ID.
- A tag, a collection or a link that was removed keeps its cell, with
  `false`. A record holds at most 10,000 cells. Every cell counts: `purged`,
  `parent`, `trashed`, `file`, each field, and each tag, collection and
  link. A command that would add a cell past that number is `invalid` with
  the rule `cells`. A command that sets a cell that exists never breaks
  this rule. A link counts for the item that holds its cell.
- One of the 10,000 cells is kept for `trashed` while the record has no
  such cell. Every command but `record.trash` is then refused one cell
  earlier. So a record that takes no more cells still goes to the trash,
  and a purge reads all of it. Only a record that an earlier version of
  the server left with 10,000 cells or more and no `trashed` cannot go to
  the trash. `record.purge` takes it where it is if it has exactly 10,000,
  and gets `413` above that.
- The 10,000 cells are a limit of a record. The colour of a tag is a cell
  of the library. It counts for no record, and the library takes any
  number of colours.
- A purge is the only command that removes cells. The cell `purged` stays,
  and no later command can create a record with that ID.
- A purge takes a record with every record below it, or nothing. A record is
  below another when its cell `parent` holds the ID of that record or of a
  record below it. The purge of an item takes its notes with their
  attachments, and its attachments with their annotations. The purge of a
  note takes its attachments. The purge of a collection takes the collections
  in it.
  An item is not below its collection. Every record that the purge takes
  gets the cell `purged` with the number of the command and its ID as the
  version.

#### Fields and values

The server checks a field against a list for the kind of the record. The
list is written by hand in [`schema.rs`](../xotero/src/sync/schema.rs).
[ADR 1003](adr/1003-own-item-schema.md) says how it may grow.

| Kind | Fields |
| --- | --- |
| Item | `type`, `creators`, `DOI`, `ISBN`, `ISSN`, `PMID`, `abstract`, `accessed`, `archive`, `callNumber`, `citationKey`, `date`, `edition`, `extra`, `institution`, `issue`, `language`, `number`, `pages`, `place`, `publication`, `publisher`, `rights`, `series`, `shortTitle`, `title`, `url`, `volume` |
| Note | `text`, which `note.create` and `note.set_text` write. No `note.set` exists. |
| Attachment | `accessed`, `title`, `url` |
| Annotation | `color`, `comment`, `order`, `page`, `position`, `text`, `type` |
| Collection | `name` |

A value is a JSON string, except the value of `creators`.

- `type` of an item is one of `article`, `book`, `chapter`, `conference`,
  `dataset`, `document`, `manuscript`, `patent`, `preprint`,
  `presentation`, `report`, `software`, `thesis` and `webpage`. The server
  does not check that a field suits the type. A change of the type removes
  no cell, so a field that the new type does not use stays stored.
- `creators` is an array of objects, and its order is kept. Each object
  has `role`, which is `author`, `contributor`, `editor` or `translator`.
  It also has either `name`, or `family` with an optional `given`. `name`
  and `family` are not empty. An object without `role` or with another key
  makes the request malformed.

The server stores each value as JSON text in one form of its own. Two
values are equal when these texts are equal byte for byte.

#### Results

Every outcome has `id` and `result`.

| Result | Meaning |
| --- | --- |
| `applied` | The cell holds the value of the command. The outcome also has `number` and `version`. |
| `conflict` | The cell has another version than `base` and another value, or `base` names a version and no such cell exists. For a rename, one of its two cells does so, and the server writes neither. For a creation, the record exists. For a purge, the digest differs, and the purge deletes no record. |
| `gone` | The record does not exist in this library or was purged. The same holds for a parent, a collection or another item that the command names. A creation is `gone` when a record with its ID was purged. |
| `denied` | The credential may not write to the library, or the command is `attachment.set_file` and the credential may not change the files of the library. [Permissions](#permissions) has the rules. |
| `file_missing` | The command is `attachment.set_file`, and this library holds neither a file with that SHA-256 nor a finished upload of it by this account. |
| `invalid` | The command breaks a rule. The outcome also has `rule`. |
| `early` | The time in the `id` is more than a day ahead of the time of the library. The server decided nothing, and the client sends the command again later. |
| `expired` | The command is 90 days old or older, and the server holds no outcome for it. |

`number` and `version` of an `applied` outcome are those of the cell after
the command. When the command wrote the cell, `version` is the `id` of the
command and `number` is the number that it took. When the cell already held
the same value under another version, the command writes nothing, and the
outcome names the number and the version that the cell has. The client
takes `version` as the base of its next edit of the cell. An applied
[rename](#renaming-a-tag) always writes both of its cells, so its `version`
is its own `id`.

A `denied` outcome is final like every other one. The server decides a
command with the permission of the moment at which it arrives, and stores
the outcome. A command that was denied stays denied when the client sends it
again after the role came back, for as long as the server holds the outcome,
which is 91 days. After that the command is at least 90 days old and
`expired`. To apply the edit, the client sends a new command with a new
`id`. A restore of the database loses the outcomes that were decided after
the backup. A denied command of that time that is sent again in the new
epoch is decided anew, with the permission of that moment.

An `invalid` outcome names one of these rules in `rule`.

| Rule | Cause |
| --- | --- |
| `id` | The `id` of the command is not a UUIDv7 in lowercase. |
| `reused` | The server holds an outcome for this `id` from another account, or for another type, record, field or value. |
| `record` | A key that holds the ID of a record holds another text, `item.link` names one item twice, or a creation names the ID of the library. |
| `field` | The kind of the record has no such field, `values` names a field twice, the name of a tag is empty or has a control character, or `tag` and `to` of a rename are [the same name](#command-types). |
| `value` | The value has the wrong form: an array for a text or a text for `creators`, an unknown item type, a creator outside the rules above, or a colour that is not `#` and six lowercase hexadecimal digits. For `attachment.set_file`, `sha256`, `filename` or `content_type` has another form than the one above, or the stored file or the upload has another size than `size`. |
| `base` | `base` or `to_base` is neither `null` nor a UUID in lowercase, or the digest of a purge is not 64 lowercase hexadecimal digits. |
| `limit` | A value is over one of the [limits](#limits). |
| `kind` | The record has another kind than the command takes. `record.move` takes no item and no annotation. The collection of `item.collect` is no collection, or the other record of `item.link` is no item. |
| `parent` | `annotation.create` has `null` as its parent, or the parent has a kind that cannot hold the record. The command breaks a rule for an [attachment under a note](#command-types): it moves an attachment to a note or away from one, sets a file that is no image there, gives the attachment a `url`, or creates an annotation there. |
| `cycle` | `record.move` would put a record under itself or under a record below it. |
| `cells` | The command would add a cell to a record that has [no room](#limits) for it. A command adds a cell when it sets a field, the text of a note, a file, a tag, a collection, a link or `trashed` for the first time. `item.retag` adds up to two. |

#### How a command is decided

The server takes each command through these steps and stops at the first
that gives a result. A request that is
[malformed or too large](#answers-to-a-whole-request) decides no command. So
a command with a missing key, with a key that its type does not take, or
with `null` where no `null` belongs never reaches step 1.

1. An `id` that is not a UUID is `invalid` with the rule `id`.
2. When the server holds an outcome for the `id`, it answers with that
   outcome and changes nothing. If the outcome is from another account or
   for another type, record, field or value, the result is `invalid` with
   the rule `reused`. The comparison leaves `base` and `to_base` out.
3. An `id` that is a UUID of another version than 7 is `invalid` with the
   rule `id`.
4. A command dated too far ahead is `early`, and so is a command that
   builds on an `early` command of the same request.
5. A command that is too old is `expired`.
6. A command that breaks a rule of its form is `invalid` with the rule
   `record`, `field`, `value`, `base`, `limit` or `parent`.
7. A credential without `write` gets `denied`, and so does one without
   `write_files` for `attachment.set_file`.
8. The records that the command names decide next: `gone`, or `invalid`
   with the rule `kind`, `parent` or `cycle`. The rules for an attachment
   under a note are decided here, so `attachment.set_file` with another
   file than an image and `attachment.set` of a `url` that is not empty are `invalid` there
   whatever their `base` is.
9. The `base` decides next. A cell with another version than `base` gives
   `applied` when it holds the same value and `conflict` when it does not.
   A [rename](#renaming-a-tag) is `conflict` when one of its two cells gives
   `conflict`.
10. A command that would add a cell to a record that has no room for it is
    `invalid` with the rule `cells`.
11. `attachment.set_file` then needs its file, and is `file_missing` or
    `invalid` with the rule `value` without it. Every other command is
    `applied`.

A creation is `conflict` when the record exists, and the server checks
that before the parent. A later command of a request sees what the earlier
commands of the request wrote. After a command that fails, the server
decides the next one as usual.

The server stores the outcomes of steps 6 to 11 with the cells and repeats
them for 91 days. Such an outcome is final. A `denied` stays a denial when
the account can write again, and a repeated command never writes twice.
The server stores nothing for `early`, for `expired` and for the rules `id`
and `reused`.

#### Renaming a tag

`item.retag` renames a tag on one item, and `tag.recolor` moves the colour of
a tag to another name. Each is one command on two cells.

| Command | First cell | Second cell |
| --- | --- | --- |
| `item.retag` | `tag:<tag>` of the item gets `false`, on `base` | `tag:<to>` of the item gets `true`, on `to_base` |
| `tag.recolor` | `color:<tag>` of the library gets `null`, on `base` | `color:<to>` of the library gets `color`, on `to_base` |

```json
{"id": "01a28dc1-52e7-7a3b-9c40-3f8a6d2e1b57", "type": "item.retag",
 "item": "01a28dbe-7900-7c1a-9e44-2b7d5f8a1c03",
 "tag": "to read", "to": "read",
 "base": "01a28dbf-63a9-7e20-b46c-1d8f3a5c7e92", "to_base": null}
```

```json
{"id": "01a28dc1-52e7-7a3b-9c40-3f8a6d2e1b57", "result": "applied",
 "number": 1015, "version": "01a28dc1-52e7-7a3b-9c40-3f8a6d2e1b57"}
```

- The server judges each cell as it judges `item.tag` or `tag.color` with
  that value and that base. A cell fits when it has the version that the
  command names, when it holds the value already, or when it does not exist
  and the command names `null`.
- When one cell does not fit, the result is `conflict` and the server writes
  neither cell.
- When both fit, the server writes both cells under one number, with the
  `id` of the command as their version. It also writes a cell that holds its
  value under another version than the command names, which `item.tag` and
  `tag.color` leave as it is.
- A removal of the new name is applied when it names the version that the
  cell has, that of the rename or that of a later command. Such a removal
  can leave the item without both names. The device that sent it saw the
  cell as it is.
- A removal of the new name that names an older version is decided as an
  `item.tag` on an older version. The older version can be the one from
  before the rename, or that of the rename after another command wrote the
  cell again. While the name is on, also with the same value `true`, the
  removal is `conflict`. While the name is off, because a later rename or
  removal took it off, the removal is `applied` with the number and the
  version that the cell has, whichever older version it names, and it
  writes nothing.
- Both cells have one number and one record, so [the feed](#changes) holds
  them in one entry and on one page.
- The old name does not have to be on the item. Two devices that rename one
  tag to two names leave both names on the item. A rename that arrives
  after another device took the old name off puts the new name on.
- The item is checked as for `item.tag`. An unknown or purged item gives
  `gone`, a record of another kind gives `invalid` with the rule `kind`, and
  an item in the trash is renamed.
- A rename counts twice in the [limit](#limits) on the commands, entries and
  creators of a request. A rename that would add a cell to an item that has
  no room for it is `invalid` with the rule `cells` and writes neither cell.
  A rename adds a cell for each of its two cells that does not exist.
- `tag.recolor` takes a colour and no `null`. A tag without a colour needs
  no such command.

A rename is read and refused in this order.

1. The request is malformed, with `400`, when a rename lacks one of its
   keys, has another key, or holds a value of the wrong JSON type. `item`,
   `tag`, `to` and `color` are strings and never `null`. `base` and
   `to_base` are strings or `null`. No key may be left out.
2. Steps 1 to 5 of [the decision](#how-a-command-is-decided) come next: the
   `id`, a stored outcome, `early` and `expired`. A rename builds on an
   `early` command through `base`, through `to_base` or through its item,
   whatever its other keys hold.
3. Step 6 judges the form. `tag` and `to` are names of 1 to 1,024 bytes
   without control characters, and they are not the same name. `color` is a
   colour. `item` is a UUID in lowercase. `base` and `to_base` are `null` or
   UUIDs in lowercase.
4. Steps 7 to 10 follow: `denied`, then `gone` or the rule `kind` for the
   item, then `conflict` when one cell does not fit, then the rule `cells`.
   A rename that passes them is `applied`.

#### Time of the library and the ticket of a command

Each library has a time in milliseconds. It is the clock of the server, or
the time that the library stored at its last request for commands when the
clock is behind that. It never goes back. A `200` from any of the three
routes carries it in `Date`, in whole seconds. The server sets `Date` this
way on no other answer.

The time of a command is the 48-bit timestamp in its `id`, in milliseconds.
With `now` as the time of the library, the bounds are these.

- A command is `early` when its time is above `now` plus 86,400,000 ms,
  which is one day. A command dated exactly one day ahead is decided.
- A command is `expired` when its time plus 7,776,000,000 ms, which is 90
  days, is at or below `now`. A command one millisecond younger is decided.
- The server holds an outcome while the time of the decision plus
  7,862,400,000 ms, which is 91 days, is above `now`. It looks for the
  outcome before it checks the two bounds above, so a command that was
  decided on its last valid day gets the same answer a day later.

A command builds on an `early` command that comes before it in the request
in three cases. Its `base` or its `to_base` is the `id` of that command. Or
that command creates the record that it changes or names as parent,
collection or other item. Or it is a purge, and the `early` command changes
a record that the purge takes, creates or moves a record below one of them,
or is a purge that takes one of them.

The server reads the first two cases from the keys of the command before
step 6 judges its form. So a command that breaks a rule of its form is
`early` in these two cases too. Sent again after the other command was
decided, it gets `invalid` while it is younger than 90 days and `expired`
after that. A purge whose `base` is no digest takes no record, so the third
case never holds for it.

#### Digest of a purge

`record.purge` sends in `base` a digest of every cell of the record and of
every record below it, as the client saw them. The server computes the
digest of the records and cells that it holds and answers `conflict` when
the two differ. A cell with another version changes the digest. So does a
cell more or less, and a record that came below the record or left it.

1. Take every cell of the record: `purged`, `parent`, `trashed`, the
   fields, and the cells named `tag:<tag>`, `collection:<ID>` and
   `link:<ID>` that the record holds. A cell that a page listed under
   `large` counts too.
2. Sort the cells by the bytes of their names in ascending order, so
   `DOI` comes before `abstract`.
3. Feed SHA-256, for each cell in that order, the UTF-8 bytes of the name,
   one zero byte and the 16 bytes of the version.
4. Sort the records below the record by the 16 bytes of their IDs in
   ascending order. For each of them, feed one zero byte and the 16 bytes
   of its ID, and then its cells as in steps 1 to 3.
5. Write the 32 bytes of the result as 64 lowercase hexadecimal digits.

The name of a cell is never empty, so a zero byte in the place of a name
begins the next record. A record with no record below it has the digest of
its own cells.

A record with the cells `purged` and `type` at the version
`01a28dbe-7901-7b6e-a3d2-4c8e1f5a9b70`, `title` at
`01a28dbf-63a8-74d9-8f1b-7a2c9e4d6b35` and `tag:to read` at
`01a28dbf-63a9-7e20-b46c-1d8f3a5c7e92` has the digest
`54e51999ee2ed2e4b58e7e025595771f402bc166946d38b8e56df84521621457`.

Give that record two records below it. One is an attachment with the ID
`01a28dbf-9c2d-7b15-a8f4-3e6d1c9b5a72` and the cells `purged` and `parent`
at the version `01a28dbf-9c2e-7d40-b7a5-4f8e2d0c6b93`. The other is a note
with the ID `01a28dc0-1f4e-7c3a-9d52-6b8e0a7f4c19` and the cells `purged`,
`parent` and `text` at the version `01a28dc0-1f4f-7a81-8e63-2c9d5b7a1f04`.
The attachment comes first, because its ID is lower. The digest is
`94db7f048a0c1524e2ade354ff1abc3deca554c9d2f84c379c35ebb3e2ae960a`.

A record with more cells below it than [a request may purge](#limits)
cannot be purged with one command. The client first purges records below
it, each with a command of its own. The server decides each of these
commands alone. What one of them deleted stays deleted when a later purge
is refused.

A record without the records below it always fits one command, because
the [limit](#limits) on the cells of one record is the number that a
request may purge. A record that holds more cells, from a database that an
earlier version wrote, keeps them. It takes no new cell, and a request that
purges it gets `413`.

#### Limits

| Limit | Value | Past the limit |
| --- | --- | --- |
| Request body, after decoding when it is sent with gzip | 16 MiB | `413` |
| Commands in a request | 100 | `413` |
| Commands, the second cells of renames, entries of `values` and creators in a request, counted together | 20,000 | `413` |
| Cells of the records that the commands of a request purge, the records below them included | 10,000 | `413` |
| Records above the records that the commands of a request move or create | 10,000 | `413` |
| Cells of one record, those of removed tags, collections and links included | 10,000 | `invalid` with the rule `cells` |
| A text value | 64 KiB | `invalid` with the rule `limit` |
| The text of a note | 2 MiB | `invalid` with the rule `limit` |
| `creators` | 5,000 creators, and 512 KiB for their roles and names together | `invalid` with the rule `limit` |
| `values` of one creation | 200 entries and 2 MiB | `invalid` with the rule `limit` |
| The name of a tag | 1,024 bytes | `invalid` with the rule `limit` |
| `size` of `attachment.set_file` | 1 to 4,294,967,295 | `invalid` with the rule `limit` |
| `filename` and `content_type` | 1,024 bytes and 255 bytes | `invalid` with the rule `limit` |

The limits on values count the bytes of the decoded text in UTF-8, not the
bytes of its JSON form. One byte can take six in JSON, so a command within
its limits always fits a request. The limits on purged cells and on records
above bound what the server reads from its database for a small request.

The limit on the cells of one record is the limit on purged cells, and the
server holds both in one constant. So no command makes a record that one
command cannot purge. The limit does not cover the cells of the library,
because no command purges a library.

The records below a purged record include a record that another command of
the request creates or moves below it, with the records below that one. The
server counts them whether or not it applies that command. A record that
the request moves does not count by that alone. A record that is below a
purged record before the request counts also when the request moves it
away.

#### Answers to a whole request

These answers decide no command. The client sends the same commands again
after `409` with the new epoch, after `413` in smaller requests and after
`503` as they are.

| Status | Body | Cause |
| --- | --- | --- |
| `400` | `{"code":"malformed"}` | The body is not JSON, lacks `epoch` or `commands`, or has another key. The epoch is not a UUID in lowercase. A command lacks `id`, `type` or a key of its type, has a key that its type does not take, has a value of a JSON type that the key never takes, such as a number in `value`, or has a type that the table above does not list. `null` is such a value for every key but `parent`, `color`, `base` and `to_base`, and a key that the type does not take is refused with `null` too. |
| `404` | Empty | The library is unknown, or the credential does not reach it. The server decides this before it reads the body and before it compares the epoch. |
| `409` | `{"code":"epoch_changed"}` | The request names another epoch than the server has. |
| `413` | Empty | The request is over one of the first five [limits](#limits). |
| `503` | Empty | The server could not reach its database, with `Retry-After: 1`. The [common cases](#responses-common-to-every-request) apply too. |

The refusals of a credential are those of
[authentication](#authentication). A connection to the database that is
lost during the check of the credential or the lookup of the library
returns `503` too, on these three routes and on `GET /v1/libraries`.

### Changes

`GET /v1/libraries/<library>/changes?epoch=<epoch>&after=<number>` returns
the cells of the library with a number above `after`, in the order of their
numbers. A client reads a library from `after=0` and then asks with the
`through` of the page before.

```json
{
  "epoch": "3c9e1f52-7a48-4d06-9b21-5e8f0a6c4d17",
  "after": 1011,
  "through": 1014,
  "head": 1014,
  "changes": [
    {"number": 1012, "command": "01a28dbe-7901-7b6e-a3d2-4c8e1f5a9b70",
     "record": "01a28dbe-7900-7c1a-9e44-2b7d5f8a1c03", "kind": "item",
     "account": "6f2a9c14-3b58-4e07-a1d6-9c4e2f7b5a83",
     "time": "2026-12-19T10:00:01.482Z",
     "cells": {"purged": false, "type": "book"}},
    {"number": 1013, "command": "01a28dbf-63a8-74d9-8f1b-7a2c9e4d6b35",
     "record": "01a28dbe-7900-7c1a-9e44-2b7d5f8a1c03", "kind": "item",
     "account": "6f2a9c14-3b58-4e07-a1d6-9c4e2f7b5a83",
     "cells": {"title": "A new title"}},
    {"number": 1014, "command": "01a28dbf-63a9-7e20-b46c-1d8f3a5c7e92",
     "record": "01a28dbe-7900-7c1a-9e44-2b7d5f8a1c03", "kind": "item",
     "account": "6f2a9c14-3b58-4e07-a1d6-9c4e2f7b5a83",
     "cells": {"tag:to read": true}}
  ]
}
```

Both query parameters are required. `epoch` is the epoch that the client
knows, and `after` is a whole number from 0. A missing or malformed
parameter and a parameter of another name return `400` with
`{"code":"malformed"}`. Another epoch than the server's returns `409` with
`{"code":"epoch_changed"}`, and a library out of reach returns `404`.

The page has these keys.

| Key | Value |
| --- | --- |
| `epoch` | The epoch of the server. |
| `after` | The number that the request sent. |
| `through` | The number up to which the page is complete. The next request sends it as `after`. |
| `head` | The last number of the library, read in the same snapshot as the cells. |
| `changes` | The entries, in ascending order of `number`. |

An entry holds the cells of one record that have one number. They are the
cells that one command wrote to the record and that no later command wrote
again. The feed holds the present cells only, so a cell that changed twice
appears once, at its last number. In the example the title is no longer in
the entry of the creation. A purge writes to its record and to every record
below it, so these records have an entry each with the number of the purge.
No other command gives two entries one number. The two cells of a
[rename](#renaming-a-tag) are in one entry. When a later command wrote one of
them again, that cell is in the entry of the later command, and the entry of
the rename holds the other cell alone. A page can end between the two
entries, and whole pages of other entries can lie between them.

| Key | Value |
| --- | --- |
| `number` | The number of the cells. |
| `command` | The ID of the command that wrote the cells, which is their version. |
| `record` | The ID of the record. For the colour of a tag it is the ID of the library. |
| `kind` | `item`, `note`, `attachment`, `annotation` or `collection`. For the colour of a tag it is `library`. |
| `account` | The ID of the account whose command wrote the cells. |
| `time` | The time of the library at which the command was decided, as an RFC 3339 time in UTC. Only the entry that holds the cell `purged` has it. |
| `cells` | An object that maps the name of each cell to its value. |
| `large` | An array of the names of cells whose value the page leaves out. The key is absent when the page leaves out none. |

The entry that holds `purged` with `false` is the creation of the record,
so its `account` and `time` are those of the creation. A purged record
appears as one entry whose only cell is `purged` with `true`, and its
`account` and `time` are those of the purge.

The values in `cells` have these forms.

| Cell | Value |
| --- | --- |
| A [field](#fields-and-values) | A string, or the array of creators. A creator has `role` and then `family`, `given` and `name` where they were sent. |
| `purged`, `trashed`, `tag:<tag>`, `collection:<ID>`, `link:<ID>` | `true` or `false`. |
| `parent` | The ID of the parent or `null`. |
| `file` | The [file of an attachment](#the-command-that-attaches-a-file), as an object. |
| `color:<tag>` | The colour or `null`. |

The page leaves out the text of a note that is above 64 KiB in decoded
UTF-8 bytes and lists the cell `text` under `large`. The version of that
text is the `command` of the entry. The client reads the text from the
[route for the text of a note](#text-of-a-note).

A page holds every entry of a number or none of them. It ends before the
entry that would be its 1,001st, and before an entry that would take the
encoded entries past 4 MiB. When that entry is not the first of its number,
the page ends before the first entry of that number. A page holds at least
one number, so its first number can pass a limit: one large entry can pass
4 MiB, and the purge of a record with many records below it can pass 1,000
entries. `through` is the number of the last entry when the page ended at a
limit, and `head` when no entry is left. The client has the whole library when `through`
equals `head`. An `after` at or above `head` returns no entry and `head`
as `through`. The server does not refuse an `after` above `head`.

### Text of a note

`GET /v1/libraries/<library>/notes/<note>/text` returns the cell `text` of a
note of any size. It takes no epoch.

```json
{
  "epoch": "3c9e1f52-7a48-4d06-9b21-5e8f0a6c4d17",
  "version": "01a28dc0-1f4b-7d63-9a27-3e5c8b1f6d04",
  "number": 1021,
  "text": "The text of the note"
}
```

`version` is the ID of the command that wrote the text, and `number` is the
number of the cell. The client compares `epoch` and `version` with the
entry that named the text as `large`, and asks again when its copy holds
another version of the cell by then. `404` means that the library holds no
note with this ID that has a text. The ID is unknown or of another kind,
the note was created without a text, or the note was purged.

## Files of a library

File bytes go from the client to the bucket and back. They never pass
through xotero. Five routes sign the two ways and keep the text of a file.

| Request | Response |
| --- | --- |
| `POST /v1/libraries/<library>/uploads` | `200` with a [signed form](#asking-for-an-upload), or with `{"present": true}`. |
| `POST /v1/libraries/<library>/uploads/<upload>/finish` | `200` when the bucket [holds the bytes](#finishing-an-upload) and the form of this upload wrote them last. |
| `GET /v1/libraries/<library>/files/<attachment>` | `200` with a [signed URL](#download). |
| `PUT /v1/libraries/<library>/files/<attachment>/text` | `204` when the [text of the file](#text-of-a-file) is stored. |
| `GET /v1/libraries/<library>/search` | `200` with the attachments whose text [matches](#search). |

A file is named by the SHA-256 of its bytes, as 64 lowercase hexadecimal
digits. That digest is the key of the object in the bucket. All libraries of
a deployment share the objects, so the bytes of a file are stored once
however many attachments hold them. A library still gets a file only from
its own files or from an upload into it. Knowing the SHA-256 of a file of
another library attaches nothing.
[ADR 1010](adr/1010-a-library-gets-files-only-from-itself.md#security) says
who may attach which bytes.

A client adds a file in three steps. It asks for an upload, posts the bytes
to the bucket and finishes the upload. Then it sends the command
`attachment.set_file`, at once or days later.

The routes that read need `files` and the routes that write need
`write_files`, which [`GET /v1/libraries`](#libraries-of-a-credential)
reports. A credential that reaches the library without the flag gets `403`
with `{"code":"denied"}`, before the server reads the body and before it
looks for the upload or the attachment. [Permissions](#permissions) says who
has the flags.

### Asking for an upload

```http
POST /v1/libraries/<library>/uploads
```

```json
{"sha256": "9f2c…64 digits", "size": 482113}
```

`size` is the number of bytes, from 1 to 4,294,967,295. The body has no
other key.

| Status | Body | Meaning |
| --- | --- | --- |
| `200` | `{"present": true}` | A file of this library has this SHA-256. The client sends the command without an upload. The answer reserves nothing, so the command can still be `file_missing` when the last such file of the library goes first. The server does not compare `size` here, which the command does. A file of another library makes nothing present, and neither does an upload that is not attached yet or a file whose bytes a [restore lost](#download). |
| `200` | `{"upload", "form", "expires"}` | The server made an upload. |
| `400` | `{"code":"malformed"}` | The body has another form, or `size` is 0. |
| `403` | `{"code":"denied"}` | The credential may not change files. |
| `413` | `{"code":"file_too_large"}` | `size` is above 4,294,967,295. |
| `503` | Empty | The bucket is deleting an object with this key. `Retry-After` holds the seconds until the deletion can no longer take effect, at most 51. A request after that gets a form, also when the bucket never answered the deletion. |

```json
{
  "upload": "6f1d2c3b-4a59-4e78-9c0d-1b2a3c4d5e6f",
  "form": {
    "url": "https://files.example.org/xotero",
    "fields": {
      "key": "9f2c…",
      "x-amz-checksum-sha256": "nyw…=",
      "success_action_status": "201",
      "policy": "eyJ…",
      "x-amz-signature": "5b0e…"
    }
  },
  "expires": "2027-01-07T09:35:00Z"
}
```

The client posts `multipart/form-data` to `url` with every entry of
`fields` as a field and the bytes as the last field, named `file`. The
example leaves some fields out. One of them is `x-amz-meta-xotero-upload`,
which names the upload, so that the object tells who wrote it. The bucket
answers `201` and refuses bytes of another size or another SHA-256. A post
can start until `expires`, 300 seconds after the request. The upload has to
be [finished](#finishing-an-upload) 3,600 seconds after the request at the
latest, so a line that needs longer for the file cannot upload it. For the
largest file that is a line below 1.2 MB a second. A client ends such a post
itself, because the bucket does not.

### Finishing an upload

```http
POST /v1/libraries/<library>/uploads/<upload>/finish
```

The request has no body. The server asks the bucket once for the size, the
SHA-256 and the upload of the object. A post with the form of this upload
has to be the last one that wrote it.

| Status | Body | Meaning |
| --- | --- | --- |
| `200` | `{"finished": true, "expires": "2027-01-14T09:31:10Z"}` | The upload is finished. The command can use it until `expires`, 7 days later. Repeating the request gives the same answer without asking the bucket again, also after another upload has posted the same bytes. |
| `403` | `{"code":"denied"}` | The credential may not change files. |
| `404` | Empty | No such upload. It is unknown, belongs to another account or to another library, or it was not finished within 3,300 seconds after the form expired. |
| `409` | `{"code":"not_uploaded"}` | The bucket has no object with this key, one of another size or SHA-256, or one that another upload wrote last. The client posts again, with the same form while it is valid. |
| `503` | Empty | The bucket did not answer. The client repeats the request after `Retry-After`. |

### The command that attaches a file

`attachment.set_file` is a [command](#command-types) and goes through the
same route, the same steps and the same outbox as every other command. It
sets the cell `file` of the attachment, which the feed delivers as an
object:

```json
{"content_type": "application/pdf", "filename": "Paper.pdf",
 "sha256": "9f2c…", "size": 482113}
```

The command applies when a file of this library has this SHA-256, or when
the account has a finished upload of it in this library. The second case
uses the upload up. A file of another library does not count. Otherwise the
result is `file_missing`. The client then uploads again and sends a new
command with the same `base`.

A client that copies an attachment with its file into another library
uploads the bytes there, as for a file that the user adds. A device that
does not hold them downloads them from the source first.

The server compares `base` before it looks for the file. A stale `base`
with another file is therefore `conflict`, also when the bytes are missing.

Under a note the file has to be an image. The server decides that
[before the `base`](#command-types), from `content_type` alone.

A file whose bytes a restore lost does not count as a file with this
SHA-256. A command that sets the lost file again on its attachment, with
the version of the cell as `base`, is decided like the command of a new
file. With another `base` it is `conflict`, and never `applied` for an equal
value. [Commands that go again](#commands-that-go-again) says what a client
does with such a `conflict` after a restore.

Two commands that set different files on one attachment with the same
`base` get `applied` and `conflict`, as two edits of any cell do. The
upload of the refused one stays, and a later command can use it.

A purge of the attachment removes its file. The bucket keeps the object
while another attachment or an upload names it, and for about an hour after
the last one is gone.

### Download

```http
GET /v1/libraries/<library>/files/<attachment>
```

```json
{"url": "https://files.example.org/xotero/9f2c…?X-Amz-…",
 "expires": "2027-01-07T09:36:10Z"}
```

The URL works for anyone who has it for 300 seconds, for the whole file or
for a range. The server signs a new one for each request, and the answer
has `Cache-Control: no-store`. The bucket sends the bytes with
`Content-Disposition: attachment`, `Cache-Control: no-store` and one of
these content types: `application/epub+zip`, `application/pdf`,
`image/gif`, `image/jpeg`, `image/png`, `image/webp` or `text/plain`. A
file whose `content_type` is not in this list is sent as
`application/octet-stream`.

| Status | Body | Meaning |
| --- | --- | --- |
| `403` | `{"code":"denied"}` | The credential may not read files. |
| `404` | Empty | The library has no attachment with this ID that has a file. |
| `404` | `{"code":"file_missing"}` | The attachment has a file, and a restore lost its bytes. |

### Text of a file

```http
PUT /v1/libraries/<library>/files/<attachment>/text?sha256=9f2c…
```

The body is the text that the client took from the file, in UTF-8. Of a
longer text the client sends the first 1 MiB. The server never reads a
file. It keeps the words of the text for the [search](#search) and returns
the text on no route, so a client that shows the passage around a match
keeps the text itself. A second request replaces the first. The text goes
when the attachment gets a file with another SHA-256 and when the
attachment is purged.

| Status | Body | Meaning |
| --- | --- | --- |
| `204` | Empty | The text is stored. |
| `400` | `{"code":"malformed"}` | `sha256` is missing or not 64 lowercase hexadecimal digits, or the body is not UTF-8 or holds a zero byte. |
| `403` | `{"code":"denied"}` | The credential may not change files. |
| `404` | Empty | The attachment has no file. |
| `409` | `{"code":"file_changed"}` | The attachment has a file with another SHA-256 by now. |
| `413` | Empty | The body is above 1 MiB, which is 1,048,576 bytes. |
| `422` | `{"code":"too_many_words"}` | The text has more distinct words than the index takes. Nothing changed, and an earlier text stays. |
| `422` | `{"code":"text_too_slow"}` | The database did not index the text within 5 seconds. Nothing changed, and an earlier text stays. |

The index takes about 1 MiB of distinct words. Each distinct word counts
with its bytes, rounded up to an even number, and 4 more, and the sum stays
below 1,048,576. That is 131,071 distinct words of 4 bytes, or 52,428 of 16
bytes. A word that occurs twice counts once. A word of 2,047 bytes or more
is left out, and the other words of the text are stored.

The time is bound because one kind of text takes the square of its length:
a long run of words that `_` joins, or `-` and `.` in turn, without a
space. 16 KiB in one such run took 1.5 seconds in the
[measurement](GATE.md#words-joined-by-underscores) and 32 KiB took 5.7. A
text of 1 MiB whose runs are 255 bytes long took 1.7 seconds, and 5.9 with
runs of 1,023 bytes. A text of 1 MiB without such runs took under a second
in every shape that was tried.

A client does not send a text again that got either `422`.

### Search

```http
GET /v1/libraries/<library>/search?q=citation+graph
```

```json
{"attachments": ["01a28dbe-7900-7c1a-9e44-2b7d5f8a1c03"], "more": false}
```

`q` is 1 to 256 bytes. Words separated by spaces must all be in the text.
`or` between two words asks for either, `-` before a word excludes it, and
words in double quotes must follow each other. The search compares whole
words without regard to case and knows no language, so `graph` does not
find `graphs`. The answer holds at most 1,000 attachments of this library
in no order, and `more` says whether more match. Neither the texts nor the
results are part of the feed.

A single word is found wherever it is in a text. Words in double quotes are
found near the start only: PostgreSQL keeps the place of a word up to the
16,383rd word of a text, and at most 256 places of one word.

| Status | Body | Meaning |
| --- | --- | --- |
| `400` | `{"code":"malformed"}` | `q` is missing, blank or above 256 bytes. |
| `403` | `{"code":"denied"}` | The credential may not read files. |

Every route of this section answers `404` for a library that the
credential does not reach, and the [common cases](#responses-common-to-every-request)
apply.

## Lookup, conversion and export

Three routes use the translation server, which a deployment may leave out.
A client never reaches the translation server itself.

| Request | Response |
| --- | --- |
| `POST /v1/lookup` | `200` with the [items](#items-of-an-answer) that an identifier names. |
| `POST /v1/convert` | `200` with the [items](#items-of-an-answer) of a RIS or BibTeX file. |
| `POST /v1/libraries/<library>/export` | `200` with a RIS or BibTeX file of items of the library. |

Two translation processes serve the routes. The process for lookups gets
the identifier and nothing else. It asks services on the internet, so these
services learn the identifier and the address of the server. The process for
files gets the file to convert, or the fields of the items to export, and
has no network. Neither process gets a credential. xotero stores nothing of
a lookup or a conversion.

A lookup and a conversion need the access token of a session and no
library. An API key gets `403` with `{"code":"denied"}`, before the server
reads the body. An export needs a credential that reaches the library, with
or without `write`.

### Lookup

`POST /v1/lookup` takes a JSON object with `identifier` and no other key.

```json
{"identifier": "10.1234/example.5678"}
```

The server accepts a text in one of four forms. It refuses every other text
with `400` and `{"code":"identifier"}` before it asks the translation
process.

| Form | Rule |
| --- | --- |
| DOI | `10.`, then 4 to 9 digits, then `/`, then a suffix of at most 200 bytes. The suffix takes ASCII letters, digits and `-._;()/:<>[]+`. No part between two slashes is empty, `.` or `..`. The suffix has no `:/` and does not end in `.`. |
| ISBN | 10 characters with a valid check digit, or 13 digits that start with `978` or `979` with a valid check digit. No hyphens. |
| PMID | 1 to 9 digits. The first digit is not `0`. |
| arXiv id | `YYMM.NNNN` or `YYMM.NNNNN` with a month from `01` to `12`, and optionally `v` with 1 to 3 digits. |

A URL, a host name and an IP address have none of these forms. Neither has
a DOI with a prefix such as `doi:`, a DOI address such as
`https://doi.org/10.1234/example.5678`, a DOI whose prefix has a second dot,
or an arXiv id from before April 2007 such as `hep-th/9901001`. The client
removes hyphens and prefixes before it sends the text.

The server passes the text on as it is. When the translation process finds
nothing, the answer is `200` with an empty list.

### Items of an answer

A lookup and a conversion answer with the same body.

```json
{
  "items": [
    {
      "values": {
        "type": "article",
        "title": "A made-up title",
        "publication": "Journal of Examples",
        "creators": [{"role": "author", "family": "Doe", "given": "Jane"}]
      },
      "tags": ["first tag"],
      "notes": ["<p>A note of the entry</p>"]
    }
  ],
  "dropped": {"fields": ["journalAbbreviation", "libraryCatalog"], "files": 1}
}
```

- `values` holds the [fields and values](#fields-and-values) of an item. A
  client can send it as the `values` of `item.create`. Every value is within
  the [limits](#limits) of a command.
- `tags` holds the names of tags, each once. A client sends one `item.tag`
  for each.
- `notes` holds the texts of notes as HTML. A client sends one
  `note.create` for each, with the item as `parent`, and sanitizes the text
  as it does for any note.
- `dropped` holds the names of the fields that xotero has no field for, and
  the number of files that were left out. It speaks of all items together.
  - `fields` has each name once, in Zotero's spelling and sorted. A field
    without a value is not named. A newer server can send a name that a
    client does not know.
  - `files` counts the files that the translation server found for the items.
    A page that it only links to is no file. The translation server tells
    this number only with the
    [change that xotero's package makes](DESIGN.md#two-processes). With
    another build of it `files` is `0`.

The translation server answers in Zotero's names. xotero maps each item
type to one of its own types, each creator type to one of its four roles,
and each field to one of its own fields. The mapping loses detail. A Zotero
type without a counterpart becomes `document`, `report`, `chapter`,
`article` or `webpage`. A creator type without a counterpart becomes
`author` when it is the first creator type of its item type, and
`contributor` otherwise. A field without a counterpart, such as
`libraryCatalog`, is left out, and so are files. `dropped` names both. It does
not name a type or a creator type that changed, nor what the translation
server itself left out of a file or of the answer of another service.

xotero refuses an answer as a whole when one part of it breaks a rule. The
[answers to a whole request](#answers-of-the-three-routes) list the rules.

### Conversion

`POST /v1/convert` takes the file as its body, in UTF-8 and at most 1 MiB
after decoding when it is sent with gzip. xotero ignores `Content-Type`. A
body that is empty or is not UTF-8 gets `400` with `{"code":"malformed"}`,
and a larger body gets `413`.

xotero passes the file on as it is and does not check that it is RIS or
BibTeX. A file in no format that the translation server knows gets `422`
with `{"code":"file_unreadable"}`. A service that fails gets `502`, `503` or
`504`.

The codes tell a damaged file from a failed service only where the
translation server does. Two kinds of damaged files get another answer:

- A file that the translation server recognizes and then fails on gets `502`
  with the rule `status`. An example is a BibTeX file with `@string{a = }`
  before an entry. The translation server
  [answers this file as it answers a fault of its own](UPSTREAM.md#files-that-the-translation-server-fails-on),
  so xotero cannot tell the two apart. A process that ends while it reads a
  file gives the rule `broken`, whatever ended it. A client that shows either
  rule says that the file may be damaged.
- A file that the translation server reads in part gets `200` with the
  entries that it found. The list can be empty.

A file with one value above a limit is refused as a whole, with the rule
`limit`.

### Export

`POST /v1/libraries/<library>/export` takes a JSON object with `records`
and `format` and no other key.

```json
{
  "records": ["01a28dbe-7900-7c1a-9e44-2b7d5f8a1c03"],
  "format": "ris"
}
```

- `records` holds at most 500 record IDs. A repeated ID counts once.
- `format` is `ris` or `bibtex`.

The answer is the file, as `text/plain; charset=utf-8`. The items appear in
the order of `records`. The server reads the items in one snapshot of the
library. It leaves out an ID that names no item of this library: a note, a
collection, a purged item, an unknown ID, or a record of another library.
An item in the trash is exported. When no ID names an item, the answer is
`200` with an empty body, and the translation process is not asked.

The translation process gets these parts of each item and nothing else: the
item type, the fields that the item type has in Zotero, the creators, and
the tags that are present. A field that the Zotero type lacks, such as
`institution` on an article, is left out. Notes, files, links, collections,
the trash state, record IDs and account IDs are not sent.

### Limits of the three routes

| Limit | Value | Past the limit |
| --- | --- | --- |
| Body of a lookup | 1 KiB | `413` |
| File to convert | 1 MiB | `413` |
| Body of an export | 64 KiB | `413` |
| Records of an export | 500 | `413` |
| Cells of the items of an export | 50,000 | `413` |
| Names and values of these cells, the values in their JSON form | 4 MiB | `413` |
| Answer of the translation process to a lookup | 1 MiB | `502` with the rule `size` |
| Answer of the translation process to a conversion or an export | 16 MiB | `502` with the rule `size` |
| Items, notes, fields, creators and tags in an answer, counted together | 200,000 | `502` with the rule `size` |
| A value in an answer | The [limits](#limits) of a command | `502` with the rule `limit` |
| Time for the translation process to answer in full | 30 s | `504` |
| Requests that a translation process serves at once | 2 | The request waits |
| Wait for a translation process | 30 s | `503` with `Retry-After: 1` |

Each translation process serves two requests at once. A third request
waits. Waiting requests take turns by account, in the order of their
arrival within an account. xotero sets no limit on the requests or the bytes
of an account.

### Answers of the three routes

| Status | Body | Cause |
| --- | --- | --- |
| `400` | `{"code":"malformed"}` | The body of a lookup or an export is not JSON, lacks a key or has another key. A record ID is no UUID, or `format` is neither `ris` nor `bibtex`. The file to convert is empty or is not UTF-8. |
| `400` | `{"code":"identifier"}` | The text has none of the four [forms](#lookup). |
| `404` | Empty | The library of an export is unknown, or the credential does not reach it. |
| `413` | Empty | The request is over one of the first six [limits](#limits-of-the-three-routes). |
| `422` | `{"code":"file_unreadable"}` | The file to convert is in no format that the translation process knows. |
| `502` | `{"code":"translation_refused","rule":"<rule>"}` | xotero refused the answer of the translation process. The table below lists the rules. |
| `503` | `{"code":"translation_missing"}` | The deployment has no translation process for this route, or the process does not accept connections. The answer has no `Retry-After`. |
| `503` | `{"code":"translation_busy"}` | The request waited 30 seconds for the translation process, with `Retry-After: 1`. |
| `504` | `{"code":"translation_slow"}` | The translation process did not answer in full within 30 seconds. |

The refusals of a credential are those of
[authentication](#authentication), and the
[common cases](#responses-common-to-every-request) apply too. A deployer
can change the 30 seconds for an answer.

| Rule | The answer of the translation process |
| --- | --- |
| `status` | Has another status than `200`. A redirect is one, and xotero does not follow it. A lookup takes `501` as "nothing found". A conversion takes `500` with the text `No suitable translators found` as a file that cannot be read. |
| `broken` | Breaks off, or is not HTTP. |
| `size` | Is larger than its limit, or holds more entries than the limit. |
| `json` | Is not JSON. |
| `shape` | Is JSON of another shape: no list, an item without a type, a value that is no text, a creator or a tag with another key, a note without its item, a number of files that is no whole number below 2^32, two fields that map to one field. An exported file that is not UTF-8 has this rule too. |
| `field` | Names a field that the mapping does not know. |
| `type` | Names an item type or a creator type that the mapping does not know. |
| `limit` | Holds a value above a [limit](#limits) of a command. |

## A client that keeps a copy

A client that works without a connection keeps a copy of every library that
[`GET /v1/libraries`](#libraries-of-a-credential) lists for its account, and
an outbox of commands. A choice of libraries is not supported. The first load
and the stored copy grow with the number of groups, and the bytes of files are
not part of a copy. The rules of this section keep an edit from being lost
and from being applied twice. The client in `client/` follows them, and
[DESIGN.md](DESIGN.md#the-log-of-edits) describes how.

### The outbox

- The client writes a command to its local database before it shows the
  edit.
- `base` is the version that was on the screen when the user began to edit.
  An editor that has been open for an hour sends the version from an hour
  ago. If the user was looking at an edit of their own that is still in the
  outbox, the base is the ID of that command. Each tab keeps the base of its
  own editors. A page that arrives while an editor is open never changes its
  base. An editor that showed no cell sends `null`, also when a page has
  brought the cell since.
- An edit of a value of one's own that was applied, and that the feed has
  not delivered yet, has the `version` of the outcome as its base. An editor
  that was open before keeps the base it had.
- A new edit replaces a command that was never sent if both set the same
  cell and its base is that command. It takes over the base of the replaced
  one and nothing else, so it has an ID and a time of its own. A creation is
  never replaced. Saving a note every few seconds while offline leaves one
  command.
- Only a command that sets one cell replaces, and only such a command is
  replaced. A rename sets two cells, so no edit takes its place and it takes
  the place of none. An edit of one of its two cells is a command of its own
  with the rename as its base, and is sent after it. An edit that took the
  place of an unsent `tag.recolor` would set the colour of the old name and
  lose the colour that the new name was to get.
- An edit with another base, for example from a second tab, is not merged.
  The client treats it as a conflict at once and keeps both texts. It does
  the same when the base is a command that was replaced or put aside,
  because the server does not have that version. For the text of a note it
  also does the same when the base is a text that was refused. For a rename
  each of these holds for `base` and for `to_base`, each with its own cell.
- A later save of the same open editor takes the place of its own refused
  save. So a refused note that the user goes on writing stays one change to
  decide, with its latest text. The text that the user saw as saved before
  the refusal stays in that change until the user decides. A refused save of
  another editor is never replaced.
- The outbox belongs to one library and one account. It is never sent with
  the session of another account. One tab sends at a time, and a request
  begins with the oldest command in the outbox.
- A client renames a tag on an item with one `item.retag`, and moves the
  colour with one `tag.recolor`. It never sends two `item.tag` or two
  `tag.color` for a rename. The server decides each of those alone, so a
  removal that another device sends between the two leaves the item without
  both names.
- `base` and `to_base` of `item.retag` and `tag.recolor` follow the rule
  for `base` above, each for its own cell. They are the versions of the two
  cells that the editor showed when the user began the edit. `to_base` is
  `null` when the editor showed no cell for the new name, also when a page
  has brought one since. A cell that holds `false` or `null` has a version,
  and the client sends it. When the editor showed an unsent command of the
  client for one of the two cells, its ID is the version of that cell.
- A command counts as sent once the client has recorded that locally, before
  the request leaves.
- The client stores an answer in one local transaction. It removes the
  commands from the outbox, and keeps applied values and refused texts.
- The client ignores an answer with another epoch than its own, as it
  ignores such a page. It also ignores an outcome for a command that is
  neither in the outbox nor put aside nor expired. It stores a late answer of
  its own epoch like any other.
- A tab that asked the owning tab repeats its request after a handover. The
  new owner recognises a command ID that is already written.
- The client asks the browser for persistent storage, and shows how many
  edits are not sent yet.

Two devices that hold a copy of one local database need no rule. Both may
send the commands they share, and the server applies each once. New commands
have new IDs.

A command builds on another when it names it as its `base`, as its `to_base`
or in the digest of a purge, or when the other one creates the record that it
changes or the parent that it names.

### What a client does with a result

Every result but `early` and `expired` is final. A command with a final
result is applied, or it never will be under its ID. `early` and `expired`
are not final. `early` says that the server has decided nothing yet.
`expired` says only that the server holds no outcome for the command.

| Result | Final | What the client does |
| --- | --- | --- |
| `applied` | Yes | Shows the value until the feed delivers the cell. |
| `conflict` | Yes | Keeps the text and shows both versions. |
| `gone` | Yes | Keeps the text and offers a new record. A restore can have removed the record. |
| `denied` | Yes | Keeps the text and says so. |
| `invalid` | Yes | Keeps the text and says which rule. |
| `file_missing` | Yes | Uploads the file again and sends a new command with the same base, while the first command is still valid. |
| `early` | No | Keeps the command, tells the user that the clock of the device is wrong, and sends the command again with the same ID. |
| `expired` | No | Sends the command no more. Keeps the text and offers to apply it as a new edit, unless a page or a later command [shows](#a-lost-answer) that the command was applied. |

A command with a final result other than `applied` is refused. A refused text
goes to a local list until the user decides, and so do a text that was put
aside and an expired one. The screen then shows the value of the server for
that cell, with a mark that a text of one's own is kept. A command that
[went again](#commands-that-go-again) after a restore and was put aside is
the exception: the screen goes on showing its value, because the server had
applied it. Keeping one's own
version is a new command with a new ID, whose base is the version that was
shown beside the text. The client sends a refused or an expired command never
again under its ID, and an applied one only after a restore, as
[commands that go again](#commands-that-go-again) says. Of the results only
`early` is answered with the same command.

A refused rename wrote neither cell, and its outcome does not say which cell
stood against it. The client keeps it as one text with both names and shows
what the server holds for both cells. Keeping one's own version is a new
rename on the two versions that are shown.

#### A lost answer

For each cell the screen shows the copy. An outcome with a `number` is a
page of one entry for each cell that the command sets, which are both cells
for a rename. That holds also for a cell that held the value already, where
the server wrote nothing and answered with the number and the version that
the cell has. The client takes that number and that version for the cell,
and the value goes over the copy until the copy holds the cell with that
number or a higher one. The last command of the client that waits
goes over both.

A command whose answer was lost waits and is sent again with its ID. The
server answers a repeat with the outcome that it stored, so every final
result ends the wait as the first answer would, a refusal too. The command
leaves the outbox. With `applied` its values go over the copy as above, and
with a refusal it is refused like any other, so a refused rename is one text
with both names. `early` leaves the command waiting. `expired` ends the wait
without an outcome. The client sends the command no more, and whether it was
applied is not known. A page that names the ID of the command as the version
of a cell that the command sets shows that it was applied, also after
`expired`.

A later command of the client that sets one cell, names the command as its
`base` and is `applied` with its own ID as the `version` wrote on that base,
so the command was applied too. A rename shows nothing about the commands
that it names, because it writes a cell that holds its value under any
version. So a rename back proves nothing of the rename before it. A page
puts the cell that it carries into the copy with its number. It holds no
value for the other cell of a rename, and a later command names no number of
the command. So the client shows no value of the command over a cell of the
copy. The other cell of a rename shows the copy, which can be older than the
rename. A command that is known to be applied is not sent again in its epoch,
and its text is not offered.

So the screen can show a cell that is older than the server, also older than
an applied rename of the client. An edit of it names the version that is on
the screen. An edit of one cell on an older version is `applied` with the
number and the version that the cell has when the cell holds the value
already, and it writes nothing. It is `conflict` when the cell holds another
value. A rename on older versions is decided as in
[renaming a tag](#renaming-a-tag). When each cell has the version that the
rename names or holds its value already, the server writes both cells under
the ID of the rename and a new number. Otherwise it is `conflict`. Neither
replaces a value that the user did not see. A command that names an expired
command as its `base` or `to_base` is decided in the same way, whether or
not the expired command was applied.

### A request that fails as a whole

Each route lists its statuses in a table of its own. A client does the same
with a status on every route.

| Status | Code | What the client does |
| --- | --- | --- |
| `400` | `malformed` | The client has a defect. It sends its commands one at a time, as below. |
| `401` | None | It refreshes the session once and repeats the request. If the server refuses the refresh, the session has ended, and the outbox stays until the user logs in again. |
| `401` | `delete_copy` | It deletes everything on the device, unsent edits too. |
| `403` | `denied` | It keeps its texts and says so. It does not treat this as lost access. |
| `404` | None | It hides the copy of the [library](#a-library-out-of-reach). |
| `409` | `epoch_changed` | It follows the steps of [a new epoch](#a-new-epoch). |
| `413` | None | It sends fewer commands. |
| `426` | `client_too_old` | It stops syncing, keeps its outbox and asks for an update. |
| `502`, `503`, `504`, or no answer | None | It waits, for `Retry-After` if the answer has one, and sends the same commands again. |

An outcome is final, and the server stores the outcomes with the cells. So
sending the same commands again is safe. A request whose connection to the
database broke at the commit may have applied, and its repeat gets the
stored outcomes. The server answers a lost database with `503` and never
with `500` on the routes of a library, because the client takes a repeated
`500` for a defect in a command.

When a request for commands fails with `400`, `413` or three times in a row
with `500`, the client sends its commands one at a time. A command that
fails alone with `400` or `413`, or with `500` three times more, is put
aside with its text, and the commands that build on it go with it. The
others go on.

A command that was put aside may still have been applied, or the server may
only have been ill. So the client sends it again, alone:

- After `500`, at an interval.
- After `400` or `413`, once a day.
- After an update of the client, at once.
- After an update of the server, at once. The client keeps the `build` of
  the last [list of the libraries](#libraries-of-a-credential) that it
  synced, which the list that checks the account at a sign-in is not. A
  command that was put aside keeps the build that the client knew when the
  request that failed left, or left again with a new token. The server was
  updated for the command when the two differ. A list without `build`
  counts as a build of its own. The first build is no update.

Another server than that build says can refuse the request. A new one that no
list has named yet gets the command once more. After a second one behind the
same address, the command waits for its next retry or another build.

A request because of an update of the server is an extra one. Its refusal,
also a `500`, neither moves the next retry nor lengthens later intervals.
A command whose interval or day is over goes before all extra ones.

A command that has left stays due until an answer decides or refuses it,
whatever a list or a correction of the time of the server says.

Two servers behind one address name their builds in turn. So each command
leaves because of the server at most once an hour, on the clock of the
device. A request that leaves at its interval does not count.

It sends such a command only after every command that it builds on has its
outcome or has expired, whether that one was put aside or is in the outbox.
It stores the outcome when it comes. It no longer sends a command that has
expired.

### The time of a command

The client makes the ID of a command from its clock, corrected by the
difference to the [time of the library](#time-of-the-library-and-the-ticket-of-a-command)
that it saw at its last contact. It takes that time from the `Date` of a
`200` of the routes for commands, for changes and for the text of a note.
`Date` on another answer is not that time.

The client shows the age of the oldest edit that has no outcome yet, sent or
not, and warns the user before one expires. A client that is closed cannot
warn.

### Pages of changes

- The client applies a page and moves its cursor to `through` in one local
  transaction. It ignores a page with another epoch, or whose `after` is not
  its cursor.
- A first load reads from `after=0`. The client shows the library when it
  has reached the `head` of the first page.
- An applied value of its own stays visible until the copy holds the cell
  with that number or a higher one. The cursor alone does not tell, because
  a page leaves out a cell that changed again later. The two values of an
  applied rename are judged apart, each by its own cell.
- A page promises the two cells of a rename together only while no later
  command has written one of them. After that the entry of the rename holds
  one cell, and the other cell comes with the entry of the later command, at
  a higher number. A copy whose cursor is between the two numbers can hold
  a state of the two cells that the server never had. It can hold the item
  without both names when the later command wrote the new name, and with
  both names when it wrote the old one. The next page need not end that. As
  many pages as the entries between the two numbers fill come first, and the
  state ends when the copy receives the entry of the later command. The copy
  is whole only when `through` equals `head`.
- When a page delivers a record as purged, the client drops the other cells
  of the record, its own applied values among them. It shows no waiting edit
  of the record, which stays in the outbox until its answer. An answer that
  arrives later for another cell of that record adds no value, also when it
  answers the creation of the record.
- The client asks for a text that a page lists under `large`. It stores the
  text only if the copy still holds that version of the cell in that epoch,
  and asks again otherwise. The note cannot be edited until its text has
  arrived. When the entry names a command of this client as the version and
  the client still has its text, it stores that text and does not ask.
- A client that meets a kind of record or cell that it does not know keeps
  it unread. After an update of the client it loads the library again.

Nothing but [`GET /v1/libraries`](#libraries-of-a-credential) tells a client
of a change that another device made. The client asks when it starts, when
it comes online and 30 seconds after the last answer. It does not learn an
answer to a request that it gave up. Such an answer can name the epoch from
before a restore, and a device that never saw that epoch cannot tell it from
a new one.

### A new epoch

A restore ends with a new epoch. All sessions end, so a client first logs in
again. Every API key is revoked, so a script needs a new one.
[ADR 1008](adr/1008-restore-across-database-bucket-and-clients.md) has the
reasons. The answer `409` does not name the new epoch, and the client reads
it from `GET /v1/libraries`. Then it does this:

1. It keeps its outbox as it is. The IDs and the bases stay valid, because a
   version is never given twice.
2. It puts back into the outbox each applied command of an older epoch that
   it holds, as [commands that go again](#commands-that-go-again) says.
3. It loads the library from 0 into a second copy. It shows the first copy
   as the user last saw it, and the edits that the user makes from then on,
   until a page of the second copy ends at the `head`
   that the page names. A page leaves out a cell that changed again later,
   so a second copy that ends below that `head` can lack a value that the
   first copy shows. A page that arrives late can name a lower `head` than
   an earlier one, so the highest one counts.
4. It sends its outbox. The user can edit during all of this.

A command that the server applied after the backup is lost with the restore,
and so is its outcome. When the client sends such a command again in the new
epoch, the server decides it anew.

A client whose cursor is above `head` in the same epoch has met a restore
without a new epoch. It stops syncing and reports it.

#### Commands that go again

A client that keeps a copy holds what it needs to send each command that the
server applied once more, apart from its outbox and its copy: the command,
the values of its cells, and every version that the command names. For a
purge those are the versions of its digest, of the record and of the records
below. The client stores them when the user makes the edit, because the
digest does not show them. Neither the copy, nor the end of a value on the
screen, nor the loss of the library ends what it holds.

- It holds a command for 90 days after the time in its ID. A command of that
  age is `expired` on a server that lost its outcome, and a server that kept
  the outcome answers with it. The end of the 90 days ends only that the
  command can go again. A value of the command on the screen stays until the
  copy holds its cell, as [pages of changes](#pages-of-changes) says. The
  client counts the 90 days by the
  [time of the library](#time-of-the-library-and-the-ticket-of-a-command) in
  the `Date` of a `200` of that library, never by its own clock or the time
  of another library, because the end cannot be undone. A list of the
  libraries carries no such time, so a command of an older epoch goes again
  at a new epoch whatever its age.
- It holds a command no longer when a later command of its own takes its
  place. Both set the same one cell, the later one names the earlier one as
  its `base`, and the later one is applied with its own ID as the `version`.
  The later command then stands for both.
- When the client learns a new epoch, each command of an older epoch that it
  holds goes back into the outbox. It keeps its ID and its place among the
  commands of the client, which are sent oldest first. It counts as sent, so
  no new edit replaces it. Every waiting or put aside command that names one
  of its versions, by what the client stored, or that changes a record that
  it creates, now builds on it. So such a command goes after it, and goes
  aside with it when it fails alone. One that names a command that the
  client holds as put aside, or one that waits behind it, goes aside behind
  it, also a command of the outbox that did not go again. So the wait goes
  down the whole chain, and a command that the user made offline on the
  version of a held rename goes after the rename.
- When the list of the libraries names a new epoch and leaves the library
  out, the client puts the commands that it holds of that library with the
  other waiting commands of the lost library, before it deletes the copy.
  It does not send them. The user can copy them or give them up. They go out
  when a later list names the same library again.
- Its `base` is the one that it had, unless it took the place of earlier
  commands. Then its `base` is the one of the first of them, as for a
  command that [replaces an unsent one](#the-outbox). The server leaves
  `base` and `to_base` out when it compares a repeated ID, so the ID stays
  valid.
- The server decides it like any other command. A server that kept the
  outcome answers with it and writes nothing. One that lost it decides the
  command anew, with the permission and the cells of that moment.
- Until the second copy is shown, the screen keeps each value that it showed
  when the client learned the epoch, also the value of a command that was in
  the outbox then. No outcome of such a command, no page that names it and no
  decision of the user to give it up changes the screen before that. A
  command that the user makes later shows over the first copy at once, and
  its `base` is the version on the screen.
- Once the second copy is shown, a command that still waits shows its value
  over it, as any waiting edit does, also while it is put aside. It does
  not show over a record
  that the copy holds as purged, nor over a later command of the client for
  the same cell that the server applied, whatever `version` the outcome names:
  the user made the later one last, and the cell holds its value. A later
  command whose place a still later one took counts too, because the client
  holds it as applied once, without its text.
- A page of the second copy that names a waiting command as a version proves
  it, as its `applied` outcome would. The client shows nothing of the second
  copy before it shows that copy. So a command that did not go again, and
  that only the second copy names, is not on the screen until then.
- For `attachment.set_file` the client keeps the bytes as an upload of its
  own in the library from the moment that it learns the new epoch, also in a
  library that the list leaves out. The restored server has no upload from
  before the restore, so it answers `file_missing` when no file of the
  library has these bytes either. The client then uploads the file and sends a
  new command with the same `base`. When another attachment of the library
  has them, the server applies the command anew.
- An `applied` outcome of such a command, also one that the server kept, and a
  page that names it prove the command and not the bytes, because the backup
  of the bucket can be older than that of the database. So the client keeps
  the upload until the second copy is shown. When the copy names the same
  `sha256` and `size` on the attachment, the client asks for its
  [download](#download), whatever `filename` and `content_type` the copy
  names, because another user can have renamed the file. On `404` with
  `file_missing` it uploads the file in the same library and sends a new
  command with the version of the cell as `base` and the `filename` and
  `content_type` of the copy, which the server decides like the command of a
  new file. The new command changes no name or type that another user set.
  When the copy names other bytes, or the download answers with an address,
  the upload ends. A copy shown before the server applied the command anew
  names the cell from before it, and the upload ends then too, because the
  server took the bytes from another attachment of the library. When the new command
  or the upload is refused, the client keeps the bytes for the user. The
  outcome of the new command proves the bytes, because the server took them
  from the upload. When the client learns a newer epoch before that outcome,
  the new command goes again too, and its outcome leads to the same check,
  because a second restore can keep the command and lose the bytes.
- A `conflict` for such a command leads to the same check, and the refusal is
  kept only after it. The server never applies an equal value whose bytes a
  restore lost, so a command that took the place of earlier ones gets
  `conflict` also when it sets the file that the backup holds: the client set
  F, the backup holds F, the client replaced F with G and set F again, and the
  bucket lost F. When the copy names the same bytes and the download answers
  `404` with `file_missing`, the client uploads the file and sends the new
  command as above, and the refusal asks the user nothing once the copy holds
  the value of the refused command. When the download answers with an address,
  the upload ends. When the copy names other bytes, the client keeps the bytes
  for the user. In both cases, and when the new command or its upload fails,
  the user decides the refusal.

A command that went again and is refused is kept at once, with the text that
the client held, like any refused text, except for the `conflict` of a file
above. The client says that the server had lost the change in a restore, and
says so only for a final result other than `applied`, not for a command that
was put aside or expired. While the second copy loads, the copy on the screen
is of the older epoch and can hold a value that the restore lost, or the text
that the server has just refused. So the client shows the present value as not known, and offers
to use one's own version or to keep the version of the server only once the
second copy is shown. For a large note it waits also for the
[text](#text-of-a-note), which the client asks for when no command that it
holds has it.

A command that goes again is a `conflict` when the restored server holds
another version of its cell and another value. That is so when the backup
lacks the value that its user saw, when another device wrote the cell after
the restore, and when the command took the place of earlier ones and the
backup holds one of them. The user then decides, except for the file whose
bytes the restore lost, above.

### A file that the user chose

- The client stores the chosen file and the base at the moment of the
  choice. It adds the command to the outbox after the upload.
- Choosing another file cancels an upload that still waits, except one that
  waits to upload a file again after a restore. That one stays until the
  other file is attached, as
  [files after a restore](DESIGN.md#files) says.
- The client keeps the bytes until the command is applied, and shows the
  file from them.
- Under a note the client creates an attachment for an image only, and
  sends its file with a `content_type` that begins with `image/`. The
  server [refuses any other file and a link there](#command-types).

### A library out of reach

When a library answers `404`, the client hides its copy and deletes it once
`GET /v1/libraries` no longer lists the library. It keeps the texts of all
commands without an outcome, sent or not, all refused texts and all files
that were not attached yet, until the user dismisses them. A `404` for the
text of a note hides nothing, because it can mean that the note was purged.

## Login sessions

A login opens a session and returns two opaque tokens. The access token
authenticates requests. The refresh token gets the next pair. xotero stores
the SHA-256 digest of each token and never the token.

| Token | Shape | Lifetime |
| --- | --- | --- |
| Access token | `xoa` and 64 lowercase hexadecimal characters | 600 seconds |
| Refresh token | `xor` and 64 lowercase hexadecimal characters | One use, within the session |
| Authorization code | `xoc` and 64 lowercase hexadecimal characters | One use, within 60 seconds |
| Invitation token | `xoi` and 64 lowercase hexadecimal characters | One use, within 7 days |

A session lasts 86,400 seconds from the login, or 2,592,000 seconds when the
login asked xotero to remember the device. A refresh does not extend the
session. The user logs in again when it ends.

Login, refresh and the code exchange answer `200` with the token response.

```json
{
  "accessToken": "xoa…",
  "accessTokenExpiresIn": 600,
  "refreshToken": "xor…",
  "refreshTokenExpiresIn": 86400,
  "remember": false
}
```

Both lifetimes are in seconds. After a refresh, `refreshTokenExpiresIn` is
the whole seconds that remain of the session.

| Request | Body | Response |
| --- | --- | --- |
| `POST /v1/auth/login` | JSON with `username`, `password` and an optional boolean `remember` | `200` with the token response. `401` with `{"error":"Invalid username or password"}`. |
| `POST /v1/auth/refresh` | JSON with `refreshToken` | `200` with a new token response. `409` with `{"error":"Refresh token already used"}`. `401` with `{"error":"Invalid refresh token"}`. |
| `POST /v1/auth/logout` | JSON with `refreshToken` | `204`, also for an unknown token or a session that already ended. |
| `GET /v1/auth/authorize` | Query parameters of the [code flow](#authorization-code-flow-with-pkce) | `200` with the login page. `400` with an error page. |
| `POST /v1/auth/authorize` | The login form | `303` to the redirect URI. `401` with the login page. `400` with an error page. |
| `POST /v1/auth/token` | Form with `grant_type`, `code`, `code_verifier` and `redirect_uri` | `200` with the token response. `400` with `{"error":"<code>"}`. |
| `GET /v1/auth/accept` | None | `200` with the [invitation](#invitations) page. |
| `POST /v1/auth/accept` | JSON with `token` and `password` | `204`. `401` with `{"error":"Invalid or expired invitation"}`. `400` with the password rule that failed. |
| `GET /v1/account` | None | `200` with the [account page](#account-page). |

Send JSON bodies with `Content-Type: application/json`. A JSON body with a
missing, unknown or mistyped field returns `400` with
`{"error":"Invalid request body"}`. A body over 64 KiB returns `413`. Every
response under `/v1/auth` and from `/v1/account` carries
`Cache-Control: no-store`.

### Password login

`POST /v1/auth/login` compares the username without regard to case. A
password has 12 to 128 characters. Every refused login gets the same `401`:
an unknown username, an account without a password, a wrong password, a
disabled account and a locked account. A successful login also sets the
`xotero_device` cookie of the [login lock](#login-lock).

```sh
curl --fail-with-body -H 'Xotero-Client: 1' -H 'Content-Type: application/json' \
  -d "{\"username\":\"alice\",\"password\":\"${XOTERO_PASSWORD}\"}" \
  "${XOTERO_URL}/v1/auth/login"
```

This route answers no CORS preflight, so a page on another origin cannot
send it a password. Such a page uses the
[code flow](#authorization-code-flow-with-pkce).

### Refresh and reuse

A refresh spends the refresh token and returns a new access token and a new
refresh token. The earlier access token stops working at once.

A refresh token presented a second time within 30 seconds of its use returns
`409`, and the session stays open. Two tabs that renew together reach this
case, and the tab that got `409` takes the tokens the other tab received.
Presented again after 30 seconds, the token revokes its session and returns
`401`, because one of the two presenters copied it. A refresh token of an
ended session or of a disabled account returns `401`.

### Login lock

Five failed logins in a row lock the account for 15 minutes. The count
covers `POST /v1/auth/login`, the login page and a wrong
`currentPassword` on `POST /v1/me/password`. A successful login resets
the count. While the lock holds, a login or a password change is refused,
and a further failure does not count. The lock belongs to the account and
not to the caller's address. A session that is already open keeps working
and can refresh.

A browser that has signed in is exempt, so a client that knows only the
username cannot keep the owner out. A successful login through
`POST /v1/auth/login` or the login page sets

```text
Set-Cookie: xotero_device=<token>; Path=/v1; Max-Age=15552000; HttpOnly; Secure; SameSite=Strict
```

xotero stores the SHA-256 digest of the token, at most 32 devices for an
account, and drops the least recently used. An attempt that carries the
cookie of a device of the account it names ignores the lock. Its failures
count on the device and not on the account, and the fifth in a row deletes
the device. A success renews the cookie for another 180 days and does not
reset the account's count. A cookie of another account, an expired one and
an unknown one are treated as no cookie, with the same answers. A changed
password deletes the account's other devices. `xotero user set-password`
clears the lock and deletes every device of the account.

### Authorization code flow with PKCE

A UI on another origin sends the browser to xotero's login page and receives
the session through an authorization code. The password never passes
through the UI.

1. The UI makes a random `code_verifier` of 43 to 128 characters from
   `A-Z`, `a-z`, `0-9`, `-`, `.`, `_` and `~`. It computes `code_challenge`,
   the SHA-256 digest of the verifier in base64url without padding, which
   has 43 characters. It makes a random `state`.
2. The UI navigates the browser to `GET /v1/auth/authorize` with the
   query parameters `response_type=code`, `redirect_uri`, `code_challenge`,
   `code_challenge_method=S256` and a nonempty `state`. xotero answers with
   the login page, which names the origin it returns to.
3. The user submits the form to `POST /v1/auth/authorize`. The form
   carries the same five fields, `username`, `password` and `remember=on`
   when the user ticked "Remember this device". A successful login returns
   `303` with `Location` set to the redirect URI and `code` and `state`
   added to its query. A refused login returns `401` with the same page and
   counts toward the [login lock](#login-lock).
4. The UI checks that `state` matches. It sends `POST /v1/auth/token`
   with the form fields `grant_type=authorization_code`, `code`,
   `code_verifier` and the same `redirect_uri`. The answer is the token
   response.

xotero hands a code only to a redirect URI that it knows.

- The origin of the redirect URI is in `XOTERO_UI_ORIGINS`, the NixOS option
  `services.xotero.uiOrigins`. The list holds HTTPS origins. The redirect
  URI can have any path and query on a listed origin and no fragment. The
  list is empty by default, so no UI receives a session until the deployer
  lists it.
- Or the redirect URI is exactly `/v1/account` on xotero's own public
  origin, and that origin uses HTTPS. The login page then does not offer
  "Remember this device", and xotero ignores `remember=on`, because the
  account page stores no copy and forgets its session with its tab.

A request to either authorize route that lacks a parameter, repeats one,
asks for another response type or challenge method, or names a redirect URI
outside these rules returns `400` with an HTML error page. xotero redirects
nowhere in that case.

`POST /v1/auth/token` returns `400` with one of three codes in `error`.

| Code | Cause |
| --- | --- |
| `invalid_request` | The form cannot be read, repeats a field, or lacks `grant_type`, `code`, `code_verifier` or `redirect_uri`. |
| `unsupported_grant_type` | `grant_type` is not `authorization_code`. |
| `invalid_grant` | The code is unknown, expired or malformed, the redirect URI differs from the one the code was issued for, the verifier does not match the challenge, or the account is disabled. |

A second exchange of a code within its 60 seconds also returns
`invalid_grant`, and it revokes the session that the first exchange opened.
A new password discards the account's codes, and so does disabling the account.

The login page, the invitation page and the account page carry
`Content-Security-Policy` with `default-src 'none'`, scripts and styles from
xotero's own origin only and `frame-ancestors 'none'`, and they carry
`Referrer-Policy: no-referrer` and `X-Content-Type-Options: nosniff`. The
login page's policy allows its form to post to xotero and to redirect to
the origin of the redirect URI.

### Invitations

An administrator creates an invitation with a server command and hands the
link to the user.

```console
$ xotero user invite --username bob --display-name Bob
link: /v1/auth/accept#xoi…
expires: 2027-01-07T09:30:00Z
```

The link is a path on xotero's public URL with the invitation token in its
fragment. A browser does not send the fragment to the server.
`GET /v1/auth/accept` serves a page that reads the token and posts it
with the new password to `POST /v1/auth/accept`. `204` creates the
account with its personal library and stores the password. The user then
logs in.

A password outside 12 to 128 characters returns `400` with the rule in
`error`, and the invitation stays open. An unknown, expired or accepted
token returns `401`. An invitation lasts 7 days and works once. While it is
open it holds its username without regard to case, so no account and no
second invitation can take that name. `POST /v1/auth/accept` answers no
CORS preflight.

### Account page

`GET /v1/account` serves a page that signs in through the code flow on
xotero's own origin and then calls the [account routes](#account-routes).
It needs an HTTPS public URL, because xotero returns a code to its own origin
only over HTTPS. The user can do the following on the page:

- See each session with the name of its device, its login, its last use, its
  end and whether the device can hold a copy. The session of the page is
  marked.
- End a session. A copy on its device stays.
- Order the copy on a device deleted, if the session was opened with
  "Remember this device". The page asks first. The question names the device,
  its login and its last use, and warns that edits which the device has not
  sent are lost. The user has to tick a box before the button works.
- Withdraw the order until the device has received it. After a withdrawal,
  or after ending a session whose device can hold a copy, the user can give
  the order until they leave the page.
- Create and revoke API keys, and see the last use of each. A new key is
  shown once.
- See when the password was last changed, and change it.

## Account routes

These routes act on the user of the session that calls them.

### Sessions and password

Send the access token as `Authorization: Bearer`.

| Request | Response |
| --- | --- |
| `GET /v1/me/sessions` | `200` with an array of the user's live sessions and of the ended sessions that carry an order to delete the copy. |
| `DELETE /v1/me/sessions/<id>` | `204` revokes the session, which can be the caller's own. `404` for an unknown or malformed ID and for a session of another user. |
| `DELETE /v1/me/sessions/<id>?copy=delete` | `204` revokes the session and orders the copy on its device deleted. A session that has already ended takes the order too, as long as xotero still has it. `404` as for the request without the order. |
| `DELETE /v1/me/sessions/<id>/copy-order` | `204` withdraws the order while it is pending. The session stays ended. `409` with `{"error":"The device already received the order"}` for a delivered order. `404` for a session without an order, for an unknown or malformed ID and for a session of another user. |
| `GET /v1/me/password` | `200` with `{"changedAt":"<time>"}`, the RFC 3339 UTC time at which the password was last set. |
| `POST /v1/me/password` | JSON with `currentPassword` and `newPassword`. `204` stores the new password and ends every session of the account, the caller's too. `403` with `{"error":"Invalid current password"}`. `400` with `{"error":"Invalid request body"}` or the password rule that failed. `413` for a body over 16 KiB. |

A session record has `id`, `device`, `remember`, `method`, which is
`password`, and `current`, which is true for the session that made the
request. `createdAt`, `lastUsedAt` and `expiresAt` are RFC 3339 UTC times.

`device` names the browser and the system, such as `Firefox on Linux`, or is
`null`. xotero derives it from the `User-Agent` of the request that opened the
session, which is `POST /v1/auth/login` or `POST /v1/auth/token`, and does not
store the header. Safari on an iPad names itself like Safari on a Mac, and so
does the record.

`lastUsedAt` is the time of the login or of the last refresh. An access token
lasts 10 minutes, so the last request of the session came at most 10 minutes
later.

An ended session with an order
also has `copyOrder`. It is `pending` until xotero has answered a request
of that session with the order, and `delivered` from then on. A live
session has no `copyOrder`.

xotero stores an order to delete the copy with the ended session and sets no
time after which it forgets the order. The device learns of the order at its
next contact. A request that presents the access token of that session gets
its `401` with the JSON body `{"code":"delete_copy"}`, on every route, and
with the same `WWW-Authenticate` header as an ended session.
`POST /v1/auth/refresh` with a refresh token of that session returns
`401` with `"code":"delete_copy"` in its JSON body. A session that expired,
was logged out, was revoked without the order or ended with a password
change gets `401` without a code, so a client can tell the two cases apart.
[ADR 1005](adr/1005-accounts-and-devices.md) says what a device does with
the order. [Disabling the account](#instance-administration) gives the order
to all its devices.

xotero records the time of the first of these answers, and the order counts
as delivered from that time, whether or not the answer reached the device.
Until then the account can withdraw the order. The device of a withdrawn
order gets the `401` without a code, and the session leaves the list. A
delivered order cannot be withdrawn.

At the next login of the account xotero deletes each ended session that was
opened without "Remember this device" and has no order. It keeps an ended
session with "Remember this device" until the account is deleted, because the
device can still hold a copy. Of the refresh tokens of that session it keeps
the last two, because the device holds one of them. The list names an ended
session only if it has an order, so give the order before you change the
password.

### API keys

| Request | Response |
| --- | --- |
| `GET /v1/me/keys` | `200` with an array of the user's key records, revoked and expired keys included. |
| `POST /v1/me/keys` | `201` with the new key record and the key itself in `token`. `400` for an invalid body. `403` with `{"code":"denied"}` for a library that the user does not reach. |
| `DELETE /v1/me/keys/<id>` | `204` revokes the key, also when it was already revoked. `404` for an unknown ID and for a key of another user. `400` for an ID that is not a UUID. |
| `DELETE /v1/me/keys/current` | `204` revokes the API key that the request presents. `403` with `{"code":"denied"}` for an access token. |

The first three requests need an access token. The last one needs the API
key as its Bearer credential.

A creation request names the key and the libraries that it reaches.

```json
{
  "name": "Backup script",
  "libraries": [
    {"library": "8d4b6f0a-2c1e-4a39-b7f5-1e3c5a7d9b02", "write": false, "files": true},
    {"library": "5a0c8e2f-9d6b-4b17-a3c4-e6f8a0b2d4c6", "write": true, "files": false}
  ],
  "expiresAt": "2027-06-01T00:00:00Z"
}
```

- `name` is nonempty text of at most 255 bytes.
- `libraries` is an array with one entry for each library. An entry needs
  `library`, `write` and `files`. `library` is the ID of the user's personal
  library or of the library of a group that the user is a member of. Another
  library returns `403` with `{"code":"denied"}`. A library that appears twice returns `400`. The
  array can be empty, and such a key reaches no library.
- An entry lets the key read the library, its notes included. `write` lets
  the key change records. `files` lets it read files and, with `write`,
  change them.
- At each use xotero gives the key the lower of its flag and of what the
  user may do in the library at that moment. A request can therefore ask
  for `write` in a group whose members may not edit.
- An entry stays when the user leaves the group, and the key reaches the
  library again when the user is a member again. When a group is deleted,
  its library leaves every key.
- Without `expiresAt` the key expires 7 days after its creation. `null`
  means that the key does not expire. A string is an RFC 3339 time in the
  future. A past or malformed time returns `400`.
- An unknown field returns `400`.

A key record has `id`, `name`, `createdAt`, `revokedAt`, `expiresAt`,
`lastUsedAt` and `libraries` in the shape of the request. `revokedAt`,
`expiresAt` and `lastUsedAt` are RFC 3339 times or `null`. `lastUsedAt` is
`null` until the first request with the key. A request counts also when the
route takes no key and answers `403`. xotero writes the time when the stored
one is 10 minutes old, so the last use came at most 10 minutes later. `token`
is 64 hexadecimal characters and appears only in the creation response. xotero
stores its SHA-256 digest.

An expired key is [refused](#authentication) like a revoked one. Its record
stays in the list.

## Group management

`/v1/groups` manages the groups of the session's user by the user's role
in each group. `/v1/admin/groups` takes the same requests for every
group, except the list of members, and requires an instance administrator, who
needs no membership. Send an access token as `Authorization: Bearer`.

| Request | Role | Response |
| --- | --- | --- |
| `GET /v1/groups` | Any | `200` with an array of group records for the user's groups, and their number in `Total-Results`. The admin route lists every group. |
| `POST /v1/groups` | Any | `201` with `groupID` and `libraryID`. The caller becomes the owner. A [repeat](#a-new-group) gets the same answer. |
| `GET /v1/groups/<id>` | Member | `200` with the group record and its version in `ETag`. |
| `PATCH /v1/groups/<id>` | Owner or admin | `204`. |
| `DELETE /v1/groups/<id>` | Owner | `204`. Deletes the group and the data of its library. |
| `GET /v1/groups/<id>/members` | Member | `200` with an array of [members](#members-of-a-group), and their number in `Total-Results`. |
| `PUT /v1/groups/<id>/members/<userId>` | Owner | `204`. JSON with `role`, which is `member` or `admin`. Adds the user or changes the role. |
| `DELETE /v1/groups/<id>/members/<userId>` | Owner, or the member | `204`. Removes the member, or lets the user [leave](#members-of-a-group). The member's keys keep their entries for the library of the group. |
| `POST /v1/groups/<id>/owner` | Owner | `204`. JSON with `ownerUserID`, which names a current member. The earlier owner becomes an admin. |

A group record has `groupID`, `libraryID`, `ownerUserID`, `version`, `name`,
`description`, `url`, `libraryEditing` and `fileEditing`.

A creation body has `groupID` and `name` and can have `description`, `url`,
`libraryEditing` and `fileEditing`. `POST /v1/admin/groups` also
requires `ownerUserID`, and the ordinary route refuses that field. A `PATCH`
body has one or more of the last five fields. `name` has at most 255 bytes,
`description` at most 1024 characters and `url` at most 2048 bytes.
`libraryEditing` is `members` or `admins`. `fileEditing` is `members`,
`admins` or `none`. A `null` value or an unknown field returns `400`.

Every request that changes an existing group sends the group's version in
`If-Match`, as `ETag` returned it and with the quotes. For example,
`If-Match: "4"` matches version 4. A change that takes effect adds one to
the version. Read the group again to get the new value.

| Status | Cause |
| --- | --- |
| `400` | A malformed ID, body or `If-Match` value, such as a bare `4`. |
| `413` | A body over 64 KiB, or any body on a `DELETE`. |
| `403` | `{"code":"denied"}` in the body. The user is not a member, or the role does not allow the request. On the admin routes, the user is not an instance administrator. |
| `404` | An unknown group, or an unknown user in the path or in `ownerUserID`. For the list of members also a group that the user is not a member of. |
| `409` | The request names the owner as the member to change or remove, also when the owner asks to leave. It names a disabled user as a member or owner, or a new owner who is not a member. Or the `groupID` of a creation was used. |
| `412` | `If-Match` names another version. |
| `428` | `If-Match` is missing. |

### A new group

The client chooses the ID of a new group and sends it as `groupID`:

```json
{
  "groupID": "c4d8e1f6-5a2b-4c97-8d30-1f6b9e7a2c54",
  "name": "Reading circle"
}
```

`groupID` is a UUID in lowercase, and a creation without it returns `400`. A
client makes a random one for each group that its user creates, and sends the
same body again when no answer came.

The server remembers each `groupID` with the account that sent it and with a
fingerprint of the other fields. It keeps this for good, also after the group
was deleted.

- A repeat by the same account with the same values returns the `201` of the
  first request and makes nothing. This holds while the group exists, also after
  it was renamed or handed over.
- Every other use of the ID returns `409` with no body and makes nothing: by
  another account, with another value, or after the group was deleted. The
  answer does not say which of these it was. The client chooses a new ID.

### Members of a group

```http
GET /v1/groups/<id>/members
```

```json
[
  {
    "userID": "6f2a9c14-3b58-4e07-a1d6-9c4e2f7b5a83",
    "displayName": "Alice",
    "role": "owner"
  },
  {
    "userID": "9c4e7a02-6d1b-4f58-a3e9-0b7d5c2f8e14",
    "displayName": "Bob",
    "role": "member"
  }
]
```

`role` is `owner`, `admin` or `member`. The list is in the order in which the
members joined. A member whose account is disabled stays in it. Every account
outside the group gets the `404` of an unknown group, also that of an instance
administrator. The [limit of a list](#lists-that-are-too-long) holds here.

An admin or a member leaves a group by removing their own membership, with their
own ID as `<userId>` and the version of the group in `If-Match`. The effect is
that of a removal by the owner. The library leaves the user's list and answers
`404` to their session and their keys, and what they wrote stays in it. The
owner gets `409` and first [hands the group over](#group-management).

## Instance administration

`/v1/admin` requires the session of an instance administrator. Send an
access token as `Authorization: Bearer`.

| Request | Body | Response |
| --- | --- | --- |
| `GET /v1/admin/users` | None | `200` with an array of users. |
| `PATCH /v1/admin/users/<id>` | `displayName`, `disabled`, or both | `204`. `404`. `409`. |
| `PUT /v1/admin/users/<id>/instance-admin` | `enabled` | `204`. `404`. `409`. |
| `POST /v1/admin/users/<id>/identities` | `issuer`, `subject` | `204`. `404`. `409` when the identity belongs to another user. |
| `DELETE /v1/admin/users/<id>/identities` | `issuer`, `subject` | `204`. `404`. |
| `GET /v1/admin/users/<id>/keys` | None | `200` with the user's [key records](#api-keys). `404` for an unknown user. |
| `DELETE /v1/admin/users/<id>/keys/<keyId>` | None | `204`. `404` when the user has no such key. |
| `/v1/admin/groups` and below | As for [group management](#group-management) | As for group management. |

A user record has `userID`, `libraryID`, `username`, `displayName`,
`disabled` and `instanceAdmin`. Bodies are JSON. A malformed body, an
unknown field or a malformed ID returns `400`.

- No administration route creates an account. Create one with an
  [invitation](#invitations).
- Disabling a user deletes the copies of the user's libraries on all devices.
  Changes and files that a device has not sent are lost, and no answer tells
  you whether there are any. To keep them, let the user open xotero online on
  each device, until it says that nothing waits for the server, before you
  send the request.
- Disabling a user revokes the user's sessions and API keys. Each session with
  "Remember this device" gets the
  [order to delete the copy](#sessions-and-password), also one that had ended
  before. A device that is offline deletes its copy at its next contact.
- Enabling the user again restores neither sessions, keys nor authorization
  codes, and the orders stay. The user can sign in and withdraw the order for
  a device that has not received it. Unlinking an identity revokes nothing.
- `409` protects reachability. xotero keeps one enabled instance
  administrator who has a password, and refuses to disable that
  administrator or to take the role away. An external identity is not a
  way to sign in, so it does not count, and unlinking one is never
  refused. xotero refuses to disable a user who owns a group, to enable an
  account that has no password, and to make such an account or a disabled
  one an administrator.

xotero writes an audit record for a request to `/v1/me/keys`,
`/v1/groups` or `/v1/admin`, also when it refuses the request for its
credential or for a missing role. A request that gets `426` has no record.

## Browser clients

A page on any origin can call xotero with a header credential.
`/v1/libraries` and below, `/v1/lookup`, `/v1/convert`, `/v1/me`,
`/v1/groups`, `/v1/admin` and the refresh, logout and token routes answer
CORS preflights and send these headers.

| Header | Value |
| --- | --- |
| `Access-Control-Allow-Origin` | `*` |
| `Access-Control-Allow-Methods` | The methods that the table of [routes](#routes) lists for the path |
| `Access-Control-Allow-Headers` | `Authorization`, `Content-Type`, `If-Match`, `Xotero-Client` |
| `Access-Control-Expose-Headers` | `Date`, `ETag`, `Retry-After`, `Total-Results`, `WWW-Authenticate` |
| `Access-Control-Max-Age` | `86400` |

xotero never sends `Access-Control-Allow-Credentials`. A browser therefore
refuses a request that would attach its own stored credentials, and a page
can use only a token that it holds itself. Refusals from these routes carry
the same headers, so a page can read a `401` and its challenge.

A page reads the [time of a library](#time-of-the-library-and-the-ticket-of-a-command)
from `Date`, which is why the header is exposed.

`POST /v1/auth/login`, both authorize routes, both accept routes and
the account page send no CORS headers. A page on another origin cannot call
them.

A response to a request that a login session authenticated carries
`Cache-Control: no-store` on `/v1/libraries` and below, `/v1/lookup` and
`/v1/convert`, for successes and refusals. Every
[refusal of a credential](#authentication) carries it, and so does every
response of a route in `/v1/me`, `/v1/groups` and `/v1/admin`. Only a `426`,
a `405` and the answer to a CORS preflight can lack it there.

## Responses common to every request

A route that uses the database can return `503` or `500` in place of its
documented response. Both have an empty body.

| Status | When | `Retry-After` | Safe to retry |
| --- | --- | --- | --- |
| `503` | The server could not get a database connection in time: every connection stayed in use, or PostgreSQL did not accept a new one. Requests that wait for a connection take turns by account. Or PostgreSQL canceled a database statement, because it passed the statement or lock timeout, an operator canceled it, or it ended a deadlock between concurrent requests. | Yes, in whole seconds. | Yes, after the `Retry-After` delay. The request did not apply. |
| `503` | The memory that the server may use stayed taken by other requests for 30 seconds. Requests that wait for memory take turns by account, and the server has not read the body. An operator can change the time. | Yes, `1`. | Yes, after the `Retry-After` delay. The request did not apply. |
| `503` | A login, a login page submission, a password change or an invitation acceptance waited two seconds for a password verifier. The attempt was not checked and does not count as a failed login. The login page comes back with its form. | Yes, `2`. | Yes, after the `Retry-After` delay. The request did not apply. |
| `503` | The connection to PostgreSQL was lost, or PostgreSQL was shutting down or out of a resource, during the check of a credential, the lookup of a library or a request to one of the three routes for the [records of a library](#records-of-a-library). | Yes, `1`. | Yes, after the `Retry-After` delay. A request for commands can have applied, and the server then repeats the stored outcomes. |
| `500` | Any other internal error, such as a failed database query. | No. | Repeat a read. |

A write that returns `500` can have applied.

The server closes the connection before the end of a response when the client
takes longer than 10 seconds to read it and another request waits for memory. An
operator can change the time. A request for commands can have applied, and the
server repeats the stored outcomes when the client sends it again.
