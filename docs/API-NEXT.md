# xotero API, next version

This file is the design of the API. [API.md](API.md) describes what is built. It names
the routes that the server has and gives every key, status and limit of them. The
[ADRs from 1000 on](adr/1000-own-offline-client.md) hold the reasons. The prototype of
the [gate](GATE.md) kept the limits below, and task 1118 fixes them on the real server.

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
    C->>X: POST /v1/libraries/{id}/commands<br/>epoch, commands
    X->>D: lock library, look up known outcomes,<br/>compare bases, write cells and outcomes
    D-->>X: commit
    X-->>C: outcome and number of each command
    end

    rect rgba(128, 128, 128, 0.12)
    Note over C,D: Read changes
    C->>X: GET /v1/libraries/{id}/changes?epoch&after
    X->>D: cells with a higher number, in order
    D-->>X: cells
    X-->>C: page of cells, through, head
    C->>C: update the copy, drop delivered writes
    end

    rect rgba(128, 128, 128, 0.12)
    Note over C,S: Add a file
    C->>X: POST /v1/libraries/{id}/uploads<br/>sha256, size
    X->>D: is the file stored? else add an upload row
    X-->>C: signed form, or already present
    C->>S: POST file with the signed form
    C->>X: POST …/uploads/{upload}/finish
    X->>S: HEAD, compare size and SHA-256
    X->>D: mark the upload finished
    X-->>C: finished
    C->>X: command attachment.set_file, sent as above
    X->>D: check the upload row, add the file row
    X-->>C: applied
    end

    rect rgba(128, 128, 128, 0.12)
    Note over C,S: Open a file
    C->>X: GET /v1/libraries/{id}/files/{attachment}
    X->>D: may this account read it?
    X-->>C: signed URL
    C->>S: GET file, whole or in ranges
    S-->>C: bytes
    end
```

The client never reaches PostgreSQL. File bytes never pass through xotero.

| From | To | What crosses | Who decides |
| --- | --- | --- | --- |
| Client | xotero | Commands, changes, search, signed requests | xotero checks the session and the permission on every request |
| xotero | PostgreSQL | Cells, outcomes, upload rows | One transaction for each request |
| Client | Bucket | File bytes | The signature: one key, one size, one SHA-256, a short time |
| xotero | Bucket | `HEAD` and delete | xotero's own credentials |

## Versions of client and server

Account, session, key, group and administration routes do what [API.md](API.md)
describes, except for what [ADR 1005](adr/1005-accounts-and-devices.md) changes. They
are under `/v1` and take the `Authorization` header only. The login page, the invitation
page and the account page of the server are under `/v1` too.

Every request of a client carries `Xotero-Client: <protocol number>`, the login, the
refresh and the logout included. The value is a number in decimal digits, at most
4,294,967,295. The server accepts its lowest number and every higher one. The lowest
number is part of a release of the server: a release that breaks older clients raises
it, and a deployer cannot set it.

The pages that the server serves to a browser, the form of its login page and the health
probes need no header, because a browser that opens a page or posts a form cannot send
one. [API.md](API.md#routes) says it for each route.

The server answers `426` with the code `client_too_old` to a client that is too old, and
the body names the lowest number in `lowest`. A request without the header, or with a
value that is no such number, is answered like one of a client that is too old. A script
with an API key sends the header too. The client then stops syncing, keeps its outbox and
asks for an update.

The `426` comes before the server reads the credential and the body. A device that has to
delete its copy therefore learns of the order only after its update.

## Records and cells

A record has an id that the client creates (UUIDv7) and a kind: `item`,
`note`, `attachment`, `annotation` or `collection`. A cell is one field of a
record. The server takes any UUID in lowercase as the id of a record and does not
check that it is a UUIDv7, because nothing on the server reads the time of a record
id.

| Cell | Example |
| --- | --- |
| Value | title, date, item type, the list of creators, annotation position |
| Text | the text of a note |
| File | the file of an attachment |
| Membership | item in a collection, tag on an item, link between two items. True or false |
| Place | the parent of a note, attachment or collection |
| State | in the trash, purged |

The list of creators is one cell, because its order matters. A tag is its name,
so two devices that add the same tag offline add one tag. Its colour is a cell
of the library. That cell belongs to a record whose id is the id of the library and
whose kind is `library`.

The life of a record is its cell `purged`. A creation writes the cell with `false`,
and a purge writes it with `true`.

A cell is stored with its library, record, field and value, the `number` that
its last change took, its time, the account that made it and the id of its command. That id is
the cell's version. An index on library and number serves the feed. The library
row holds the current number, `head`. A table of outcomes holds the result of
each command by its id for 91 days, a day longer than a command is valid.

## Commands

```http
POST /v1/libraries/{library}/commands
Authorization: Bearer <access token>
```

```json
{
  "epoch": "5f0c…",
  "commands": [
    {"id": "0193…a1", "type": "item.set", "item": "0193…",
     "field": "title", "value": "A new title", "base": "0192…7c"},
    {"id": "0193…a2", "type": "item.tag", "item": "0193…",
     "tag": "to read", "present": true, "base": null}
  ]
}
```

```json
{
  "epoch": "5f0c…",
  "outcomes": [
    {"id": "0193…a1", "result": "conflict"},
    {"id": "0193…a2", "result": "applied", "number": 1013,
     "version": "0193…a2"}
  ]
}
```

| Command | Effect | Base |
| --- | --- | --- |
| `item.create`, `note.create`, `attachment.create`, `annotation.create`, `collection.create` | Creates a record with its first values | None. The id must be new |
| `item.set`, `attachment.set`, `annotation.set`, `collection.set` | Sets one value. The item type is one of them | The cell |
| `note.set_text` | Replaces the text of a note | The cell |
| `attachment.set_file` | Attaches a file by SHA-256 and size | The cell |
| `item.tag`, `item.collect` | Adds or removes a membership | The cell, `null` if it was never set |
| `record.trash` | Moves a record into the trash or out of it | The cell, `null` if it was never set |
| `record.move` | Gives a note, attachment or collection another parent | The cell |
| `item.link` | Links two items, or removes the link | The cell |
| `tag.color` | Sets the colour of a tag in the library | The cell |
| `record.purge` | Deletes a record with every record below it | A digest of the names and versions of all cells of these records as the user saw them |

A change of the item type removes nothing. A field that the new type does not
use stays stored and is not shown.

A creation carries the parent and the first values of its record. A membership is a
command of its own. A creation whose id exists is `conflict` when the record lives
and `gone` when it was purged. A creation or a move whose parent is purged or absent
is `gone`. A parent in another library is absent, because the server reads one
library.

`item.tag`, `item.collect` and `item.link` change an item only. A command that sets
a membership to true needs its collection or its other item to live in the library,
and is `gone` otherwise. A command that removes a membership checks only the item
that holds the cell. For a link that is the item with the smaller id.

A purge is the only command that destroys data. It deletes a record with every record
below it: the notes and files of an item, the files of a note, the annotations of a file,
the collections in a collection. An item is not below its collection. The digest is
SHA-256 over the name and the version of every cell of all these records, the cells
`purged` among them.
[API.md](API.md#digest-of-a-purge) gives the bytes. The server computes the same digest
over the records that it holds and answers `conflict` when it differs. It deletes
nothing then. So a change that another device made to the record, or to any record
below it, keeps all of them, and so does a record that came below it or left it since.
An applied purge writes the cell `purged` of every one of these records under one
number.

An attachment can have a note as its parent. It is an image of that note, and it is purged
with the note.

A note or a file can still be purged without its item. A note takes only its images along,
and a file only its annotations.

A request purges at most 10,000 cells, as the [limits](#limits) say. A record that another
command of the request moves below a purged record counts with it. For a record with
more cells below it, the client purges records below it first, each with a command of
its own. The server decides each command alone. What an earlier one deleted stays
deleted when the last one is refused.

A command builds on another when it names it as its base or in its digest, or when the
other one creates the record that it changes or the parent that it names.

### How the server decides

1. It checks the session and the epoch. It locks the library row and checks the
   permission in the same transaction.
2. It takes the commands in order. For a command whose outcome it remembers, it
   answers with that outcome and changes nothing. An id that another account used,
   or that was used for another cell or value, is `invalid`, and nothing is stored
   for it.
3. The id of a command is a UUIDv7, whose time says when the command was made. Another
   kind of id is `invalid`, and nothing is stored for it. A command whose time is more
   than a day ahead of the server's time is `early`: it is not decided, the answer is
   not final, and the client sends it again later. Every command of the request that
   builds on an `early` one is `early` too. Otherwise an equal value could let the
   later edit pass first, and the earlier one would undo it when it arrives. A command
   that is at least 90 days old is `expired`. Nothing is stored for either. The server
   looks for a remembered outcome first, so a command that was decided on its last valid
   day still gets its answer the day after.

   The server cannot read the versions out of the digest of a purge. So a purge is
   `early` when an `early` command of the request changes or purges a record that it
   deletes, or creates or moves a record below one of them. A command that names the record of an `early` creation as its collection, or
   as the other item of a link, is `early` too.
   [ADR 1002](adr/1002-commands-and-change-feed.md#verification) says where this is
   stricter than the model.

   The server's time for this is one that it keeps in the database and that never goes
   back, whatever its clock does. It keeps this time for each library, in the row that a
   request of commands locks. With one row for the whole server, every request of
   commands would wait for every other one. The cleanup of outcomes uses the same time.
   `Date` shows it on a `200` of the routes for commands, for changes and for the text
   of a note. On every other answer `Date` is the clock of the server.
4. It checks limits, permission and rules. A command that fails gets an outcome
   that says so, and the next command is decided as usual.
5. When the cell has another version than the base, it compares values. If the cell
   already has the value that the command sets, the result is `applied` with the
   cell's number and its version, and the cell keeps its version. The client takes that
   version as the base of its next edit of the cell. Two devices that add one tag, or
   correct a title in the same way, get no conflict. Otherwise the result is
   `conflict`.
6. Otherwise it writes the cells with the next number.
7. It stores the outcomes with the cells and commits. It answers with the
   outcomes of the commands in the request.

An outcome is final. After a request that fails as a whole, for example with `503`, the
client sends the same commands again. It does the same after `502`, `504` and no
answer at all. Sending again is safe, because the server stores the outcomes with the
cells. A request whose connection to the database broke at the commit may have applied,
and its repeat gets the stored outcomes.

The server answers `503` with `Retry-After` and never `500` when it cannot reach its
database, because the client takes a repeated `500` for a defect in a command. This
holds for the whole of a request to a route of a library: the check of the credential,
the check of the reach of the library and the work of the route. The other routes keep
`500` for a lost database, because their `503` promises that the request did not
apply. [API.md](API.md#responses-common-to-every-request) lists the cases.

| Result | Meaning | What the client does |
| --- | --- | --- |
| `applied` | The cells have `number` | Shows the value until the feed delivers the cell |
| `conflict` | The cell holds another version than the base | Keeps the text and shows both versions |
| `gone` | The record, or a parent, a collection or another item that the command names, was purged or is not in the library. A restore can have removed it | Keeps the text and offers a new record |
| `denied` | The account may not do this | Keeps the text and says so |
| `invalid` | A value breaks a rule or a limit, or a collection would contain itself | Keeps the text and says which rule |
| `file_missing` | No such file is stored | Uploads the file again and sends a new command with the same base, while the first command is still valid |
| `expired` | The command is at least 90 days old, and the server holds no outcome for it | Keeps the text and offers to apply it as a new edit |
| `early` | The time in the id is more than a day ahead of the server | Keeps the command, tells the user that the clock of the device is wrong, and sends it again |

An `applied` outcome always names `number` and `version`. The version is the id of the
command when the command wrote the cell, and the version of the cell when the value was
equal. An `invalid` outcome names its rule in `rule`: `id`, `reused`, `record`,
`field`, `value`, `base`, `limit`, `kind`, `parent` or `cycle`.
[API.md](API.md#results) says what each rule covers.

A command is a ticket with a date. It is valid for 90 days from the time in its id, and
the server keeps its outcome for 91 days from the decision. The extra day is the day by
which a client's clock may be ahead. So a command whose outcome the server has forgotten
is always expired: no command is decided twice, and none is decided again after its
outcome is gone. A `denied` stays a denial for good within one history of the database. A
restore takes the decisions after the backup with it, as it takes the writes, and a command
that is sent again after it is decided anew.

An `expired` command may have been applied long ago, if its answer was lost. Two things
tell. The feed delivers the cell that the command sets, with the id of the command as its
version. Or a later command of the same client that names it as its base is `applied`
and has written, which its own id as the version of the outcome shows. An `applied` for
an equal value shows nothing. In both cases the client treats the command as `applied`,
also when the `expired` came first, so it keeps the id of an expired command and still
stores a late answer for it. If someone changed the cell again since, the client cannot
know, and shows the text as expired.

### What the client keeps

- It writes a command to the local database before it shows the edit.
- `base` is the version that was on the screen when the user began to edit. An
  editor that has been open for an hour sends the version from an hour ago. If
  the user was looking at an edit of their own that is still in the outbox, the
  base is the id of that command. Each tab keeps the base of its own editors.
- A new edit replaces a command that was never sent if both set the same cell and its
  base is that command. It takes over the base of the replaced one. A creation is never
  replaced. Saving a note every few seconds while
  offline leaves one command. An edit with another base, for example from a second
  tab, is not merged. The client treats it as a conflict at once and keeps both
  texts. It does the same when the base is a command that was replaced or put aside,
  because the server does not have that version. For the text of a note it also does the
  same when the base is a text that was refused.
- A later save of the same open editor takes the place of its own refused save. So a refused
  note that the user goes on writing stays one change to decide, with its latest text. The
  text that the user saw as saved before the refusal stays in that change until the user
  decides. A refused save of another editor is never replaced.
- The outbox belongs to one library and one account. It is never sent with
  another account's session. One tab sends at a time, and a request begins with
  the oldest command in the outbox.
- The client stores an answer in one local transaction: it removes the commands
  from the outbox, and keeps applied values and refused texts.
- A refused text goes to a local list until the user decides. The screen then shows the
  value of the server for that cell, with a mark that a text of one's own is kept. It does
  the same for a text that was put aside. Keeping one's own
  version is a new command whose base is the version that was shown beside it.
- When a request fails with `400`, `413` or three times in a row with `500`, the client
  sends its commands one at a time. A command that fails alone with `400` or `413`, or with `500` three times
  more, is put aside with its text, and the commands that build on it go with it. The
  others go on. It may still have been applied, or the server may only have been ill.
  So the client sends a command that it put aside after `500` again alone at an interval.
  It sends every command that it put aside again after an update of either side, and
  stores the outcome when it comes. It sends such a command only after every command
  that it builds on has its outcome or has expired, whether that one was put aside or is
  in the outbox.
- The client makes the id of a command from its clock, corrected by the difference to
  the server's clock that it saw at its last contact. It shows the age of the oldest edit
  that has no outcome yet, sent or not, and warns the user before one expires. It takes
  the server's time from the `Date` of a `200` of the routes for commands, for changes
  and for the text of a note. `Date` on another answer is not that time. A client that
  is closed cannot warn.
  An expired text goes to the list of refused texts. The commands that build on it are
  sent and decided on their own: they apply if the expired one had been applied, and are
  refused with their texts if not. A command put aside is no longer sent again once it
  has expired. After `file_missing` the client uploads again and makes a new command
  only while the first one is still valid.
- A new edit that replaces a waiting command gets an id and a time of its own. It
  inherits the base only.
- A command counts as sent once the client has recorded that locally, before the request
  leaves. An answer with another epoch than the client's own is ignored, as a page is.
  So is an outcome for a command that is neither in the outbox nor put aside nor expired. A late
  answer of the same epoch is stored like any other.
- An edit of a value of one's own that was applied, and that the feed has not delivered
  yet, has the version that the outcome named as its base. That is the id of the command,
  or the version of the cell when the value was equal. An editor that was open before
  keeps the base it had.
- A tab that asked the owning tab repeats its request after a handover. The new owner
  recognises a command id that is already written.
- The client asks the browser for persistent storage, and shows how many edits
  are not sent yet.

Two devices that hold a copy of one local database need no rule. Both may send
the commands they share, and the server applies each once. New commands have
new ids.

### Limits

| Limit | Value |
| --- | --- |
| Commands in a request | 100 |
| Request body | 16 MiB |
| Value of a cell | 64 KiB |
| List of creators | 512 KiB, 5,000 names |
| Text of a note | 2 MiB |
| Name of a tag | 1,024 bytes |
| All values of one command, the text of a note included | 2 MiB, 200 cells |
| `size` of a file | 1 to 4,294,967,295 bytes |
| `filename` of a file | 1,024 bytes |
| `content_type` of a file | 255 bytes |
| Names and cells in a request | 20,000 |
| Cells of the records that a request purges, the records below them included | 10,000 |
| Records above the records that a request moves or creates | 10,000 |

Limits on values count decoded bytes. One byte can take six in JSON, so a
command within its limit always fits a request. The name of a tag is not empty and has
no control character. A field comes from a fixed list, so the name of a field needs no
limit.

The parser reads into the types of the commands and stops at a limit. It builds
no general JSON tree. The limits on counts matter as much as the
limits on bytes, because a short name costs several times its bytes in memory.
[ADR 1006](adr/1006-admission-and-memory.md) derives the reserve of a request from
the worst one that the limits allow. The last two rows bound what the server reads
from its database for a small request.

## Changes

```http
GET /v1/libraries/{library}/changes?epoch=5f0c…&after=1007
```

```json
{
  "epoch": "5f0c…",
  "after": 1007,
  "through": 1013,
  "head": 1040,
  "changes": [
    {"number": 1011, "command": "0193…b4", "record": "0193…", "kind": "item",
     "account": "0191…", "cells": {"title": "Another title"}},
    {"number": 1013, "command": "0193…a2", "record": "0193…", "kind": "item",
     "account": "0190…", "cells": {"tag:to read": true}}
  ]
}
```

- The entries are the present cells with a number above `after`, in the order of
  their numbers. A cell that changed twice appears once, at its last number.
- The server reads `head` and the cells from one snapshot. Otherwise a write
  between the two reads would be skipped for good.
- A page holds whole numbers. `through` is the last number of the page. When no
  entry is left, `through` is `head`. A page ends at 1,000 entries or 4 MiB. It holds
  at least one whole number, so it can be as large as one encoded command, or as the
  entries of one purge. The server reads cells until the page is full and not beyond.
- Every entry names the account whose command wrote its cells. The entry that holds the
  cell `purged` also names a time. With the value `false` it is the first entry of the
  record, and its account and time are those of the creation. With `true` they are
  those of the purge.
- A purged record appears as one cell, `purged`. The client drops its other cells, its own
  applied values among them, and shows no waiting edit of the record, which stays in the
  outbox until its answer. An answer that arrives later for another cell of that
  record adds no value, also when it answers the creation of the record. A purge gives
  an entry for each record that it deleted, all with its number, so a page delivers all
  of them or none.
- The client applies a page and moves its cursor to `through` in one local
  transaction. It ignores a page with another epoch, or whose `after` is not its
  cursor.
- An applied value of its own stays visible until the copy holds the cell with
  that number or a higher one. The cursor alone does not tell: a page leaves out
  a cell that changed again later.
- The text of a note above 64 KiB is not in the entry, which lists the cell under
  `large`. `GET /v1/libraries/{library}/notes/{note}/text` returns the text of a note
  of any size with its version, its number and the epoch. The request names no epoch.
  The client stores the text only if the copy still holds that version of the cell
  in that epoch, and asks again otherwise. The note cannot be edited until its text has
  arrived. When the entry names a command of this client as the version and the client
  still has its text, it stores that text and does not ask for it.
- A client that meets a kind of record or cell it does not know keeps it
  unread. After an update of the client it loads the library again.
- A first load reads from `after=0`. The client shows the library when it has
  reached the `head` of the first page.

`GET /v1/libraries` answers with the epoch of the server and the account of the credential
once, and with `head` and the permission for each library of the account. `account` is the
same id that an entry of the changes names, so a client compares the two to tell what its
user wrote. The client asks when it starts, when it
comes online and 30 seconds after the last answer, because nothing else tells it of a
change that another device made. A stream that announces a new `head` can come later,
and nothing may depend on it. The client does not learn an answer to a request that it
gave up. Such an answer can name the epoch from before a restore, and a device that never
saw that epoch cannot tell it from a new one.

## A new epoch

A restore is done with the server stopped, and
[ADR 1008](adr/1008-restore-across-database-bucket-and-clients.md) lists its
steps. The last one writes a new epoch. All sessions end, so a client first logs in
again. Every API key is revoked, so a script needs a new one.

The server then answers the old epoch with `409` and the body
`{"code":"epoch_changed"}`. The answer does not name the new epoch, and the client
reads it from `GET /v1/libraries`. A client does this:

1. It keeps its outbox as it is. The ids and the bases stay valid, because a
   version is never given twice.
2. It loads the library from 0 into a second copy. It shows the first copy with
   its own edits until a page of the second ends at the `head` that the page names.
   A page leaves out a cell that changed again later, so a second copy that ends below
   that `head` can lack a value that the first copy shows. A page that arrives late can
   name a lower `head` than an earlier one, so the highest one counts.
3. It sends its outbox. The user can edit during all of this.

A client whose cursor is above `head` in the same epoch has met a restore
without a new epoch. It stops syncing and reports it.

## Files

[ADR 1004](adr/1004-files-in-the-bucket.md) holds the rules for the bucket.
[API.md](API.md#files-of-a-library) has every status and body of these routes. The server
checks the right of the credential before it looks for the upload or the attachment.

- `POST /v1/libraries/{library}/uploads` takes `sha256` and `size`. A file without bytes
  has no upload and cannot be attached: the pinned RustFS refuses it, and the server
  answers `400` to the size 0. The answer is
  `{"upload", "form": {"url", "fields"}, "expires"}`. The client posts every entry of
  `fields` as a form field before the field `file`.
- The answer is `{"present": true}` when a file row of any library that is not marked
  missing names the digest. It reserves nothing and does not compare the size, which the
  command does. An upload that is still open makes no digest present, because its bytes
  are not checked yet.
- The answer is `503` with `Retry-After`, at most 51 seconds, until the bucket has
  answered the signed delete of the object or the delete has expired.
- An upload can be finished and used by the account that asked for it, in the library that
  it asked for. For another account or library, `finish` answers `404` and the command is
  `file_missing`.
- `POST …/uploads/{upload}/finish` sends the `HEAD` and marks the upload row as
  finished. It answers `{"finished": true, "expires"}`, and the same again when it is
  repeated. It answers `409` with the code `not_uploaded` when the bucket has no object
  with that key, size and SHA-256, and `503` when the bucket did not answer. An upload
  that was not finished within 3,300 seconds after its form expired is gone, with `404`.
  A finished row keeps the object for 7 days, so the command can wait while the device is
  offline.
- `attachment.set_file` names `sha256`, `size`, `filename` and `content_type`. These four
  are the value of the cell `file`. `filename` has no control character, and
  `content_type` is printable ASCII without a space. The command needs the right to change
  records and the right to change files. Its transaction adds the file row if another file
  row that is not marked missing names the key, or if the account has a finished upload of
  it that has not expired, which it uses up. Otherwise the result is `file_missing`. A
  `size` that differs from the stored file or the upload is `invalid`.
- The server compares the base before it looks for the file. A stale base with another
  file is therefore `conflict`, also when the bytes are missing. `file_missing` is final
  like every outcome.
- The client stores the chosen file and the base at the moment of the choice. It
  adds the command to the outbox after the upload. Choosing another file cancels
  an upload that still waits. The client keeps the bytes until the command is
  applied, and shows the file from them.
- `GET …/files/{attachment}` answers with a signed URL and its expiry, 300 seconds later.
  The bucket sends the bytes as an attachment without a filename, with
  `Cache-Control: no-store` and a content type from a
  [list of seven](API.md#download). It answers `404` with the code `file_missing` when a
  restore lost the bytes.
- `PUT …/files/{attachment}/text?sha256=` stores the text that the client extracted
  from a PDF. The text is UTF-8 without a zero byte and has at most 1 MiB. A client sends
  the start of a longer text. The server answers `409` with the code `file_changed` when
  the attachment has another file by then.
- The server gives the index 5 seconds for a text and answers `422` with the code
  `text_too_slow` after that. A text with more distinct words than the index takes gets
  `422` with the code `too_many_words`. The earlier text stays in both cases, and the
  client does not send that text again.
- The server keeps the words of a text and their places, and no route returns the text. A
  client that shows the passage around a match keeps the text itself.
- `GET …/search?q=` searches these texts and returns at most 1,000 attachment ids in no
  order, with `more`. `q` has 1 to 256 bytes. The search compares whole words and knows no
  language. Words in quotes are found [near the start](API.md#search) of a text only.
- Neither a text nor a result of a search is part of the feed.

## Lookup, import and export

These routes use the translation server, which the deployer may leave out. The client
never reaches it. They answer `503` when it is missing or busy. A lookup and a conversion
need a session. An API key gets `403`.

The translation server runs as two processes, one for lookups and one for files. The
NixOS module has one switch, which starts both. xotero reaches each process through a
Unix socket and by no other transport. A deployment without systemd passes each process
its listening socket as file descriptor 3 itself.

- `POST /v1/lookup` takes `{"identifier": "..."}` with one DOI, ISBN, PMID or arXiv id,
  and the server finds the kind. It accepts a DOI as `10.NNNN/suffix`, an ISBN of 10 or
  13 characters without hyphens, a PMID of at most 9 digits and an arXiv id such as
  `YYMM.NNNNN`. It answers `400` with the code `identifier` for any other text.
  [API.md](API.md#lookup) has the exact forms. An arXiv id from before April 2007 is not
  accepted, because such an id can read as a host with a path. A DOI with a character
  that its form does not take is refused too, and the client tells the user to add the
  item by hand. The server passes the checked text on and nothing else. The translation
  server then asks outside services, so they learn the identifier and the address of the
  server.
- `POST /v1/convert` takes a RIS or BibTeX file of at most 1 MiB. The translation server
  sees the whole file and cannot reach the internet. Nothing is stored. The server passes
  the file on as it is, so other formats that the translation server reads work too and
  are not promised. A file in a format that the translation server does not know gets
  `422` with the code `file_unreadable`, and a service that fails gets `502`.
  [API.md](API.md#conversion) says where the two cannot be told apart. A file with a value
  above a limit of `item.create` is refused as a whole, with `502` too.
- A lookup and a conversion answer with `{"items": [...], "dropped": {...}}`. Each item has
  `values` for `item.create`, `tags` as names and `notes` as HTML texts for `note.create`.
  `dropped` holds the names of the fields that xotero has no field for, and the number of
  files that were left out.
- `POST /v1/libraries/{library}/export` takes record ids and a format, RIS or BibTeX. The
  server sends only the fields of records that the account may read, and no credential. It
  takes at most 500 records and 4 MiB of values, and answers `413` above either. The
  answer is the text of the file. A record that is no item of the library is left out
  without a notice. Tags are sent. Notes, files and links are not.

## Errors of a whole request

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `malformed` | Not a request of this API: no JSON, a JSON type that a key never takes, an unknown key or an unknown type of command. The client has a defect. An unknown field, a value of the wrong form and a value over its limit fail no request and are `invalid` outcomes |
| 401 | | The request carries no live credential. For a client the session ended. The outbox stays until the user logs in again |
| 401 | `delete_copy` | The account page ordered the copy deleted, or the account is disabled. The client deletes everything on the device, unsent edits too |
| 403 | `denied` | The credential is live and may not do this. It lacks the right in a library that it reaches, or the route does not take its kind. The client keeps its texts and says so. It does not treat this as lost access |
| 404 | | No such library, or no access to it. The server answers this before it reads the body and before it compares the epoch |
| 409 | `epoch_changed` | See above |
| 426 | `client_too_old` | The client is too old. The body names the lowest number in `lowest` |
| 413 | | The body is too large. The client sends fewer commands |
| 503 | | Busy. The client waits for `Retry-After` and repeats the request |

When a library answers `404`, the client hides its copy and deletes it once
`GET /v1/libraries` no longer lists the library. It keeps the texts of all
commands without an outcome, sent or not, all refused texts and all files that were
not attached yet, until the user dismisses them. A `404` for the text of a note hides
nothing, because it can mean that the note was purged.

## Open questions

- Renaming a tag on many items. One command may not change many records, so the
  client would send one for each item.
- The size of a browser's copy of a large library. See
  [ADR 1007](adr/1007-web-and-desktop-client.md#to-measure-before-accepting).
