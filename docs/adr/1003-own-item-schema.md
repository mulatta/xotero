# ADR 1003: Own the item schema

- Status: Accepted on conditions on 2026-12-18. The
  [roadmap](../ROADMAP.md#conditions-of-the-acceptance) lists them
- Date: 2026-12-17
- Replaces: the decisions to keep Zotero objects canonical in
  JSONB and to follow the bundled schema

## Context

The old server stores each item as the JSON object that Zotero defines and checks
it against the schema that the pinned Web Library brings. The server therefore
changes when upstream changes. It also copies rules whose only reason is the
Zotero API, such as how a date string is rewritten or which status a fault gets.

Cells need less. A command sets one field, so most rules concern one value.

## Decision

- The list of item types and fields belongs to xotero and is written by hand. It
  holds what the client shows and what RIS, BibTeX and the identifier lookup give. It
  uses common names such as `title` and `DOI`, also where Zotero uses the same. The file
  of Zotero's schema is neither copied nor bundled.
- The first list has 14 item types. An item has `type`, `creators` and 26 text fields,
  an attachment has three fields, an annotation seven and a collection `name`. A
  creator has one of four roles and either `name`, or `family` with an optional
  `given`. The position of an annotation is a text.
  [API.md](../API.md#fields-and-values) names them all.
- A mapping from Zotero's names serves the translation server, and later the import.
  The mapping loses detail. A Zotero type or creator type without a counterpart becomes
  one of the 14 types or of the four roles, and a Zotero field without a counterpart is
  dropped. An answer with a name that the mapping does not know is refused as a whole.
  [API.md](../API.md#items-of-an-answer) has the cases.
- A type or a field can be added. From alpha on it is never renamed or removed,
  because clients that were offline may still send it.
- The server checks a command by itself: the field exists, the value has its
  form and its length, the record exists and belongs to the library, and a
  parent or a collection is in the same library.
- An attachment has an item or a note above it, or nothing. Below a note it is an image of
  that note: it goes to the trash with the note and is purged with it. The owner decided this
  on 2026-12-25. Before that an image was beside its note and stayed when the note went.
- Below a note the server takes an image and nothing else, as Zotero does for an embedded
  image. An attachment gets there only by its creation. Its file needs a content type that
  begins with `image/`, it gets no annotation, and it never moves. It gets no `url` either,
  because an attachment with a `url` and without a file is a link. The owner decided this on
  2026-12-27. The rule needs no new kind and no new field, because the parent of the
  attachment, the content type of its file and its `url` decide. The attachment is created
  before it has a file, so the server checks the type when the file arrives and for each
  file that replaces it. It does not read the text of a note, so it does not know whether
  the text names the image. [API.md](../API.md#command-types) has the rules as a client
  meets them.
- The server does not check that a field suits the type of the item. A change of
  the type on one device and an edit on another would otherwise refuse one of
  them. The client offers the fields of the type and does not show the others.
- The server stores a value as it was sent. It does not trim or rewrite it. The
  client cleans up input before it makes the command.
- The text of a note is HTML. The server stores it as text and never puts it into
  a page. The client sanitizes it each time it shows it, as
  [ADR 1007](1007-web-and-desktop-client.md) requires.
- A tag is its name. Saved searches are not part of the first version.

## Storage

One table holds the cells. Its key is library, record and field. Each row has the
value, the number, the version, and the account and the time of the change. A second index
on library and number serves the feed. The parent of a record, its trash state and
its deletion are cells like the others, so they have a version and reach the feed. The
account that created a record and the time are kept with the record and never change. A
membership belongs to the item, and a link to the item with the smaller id. A client
ignores a membership or a link whose other end was purged.
Full text of files stays in its own table. Accounts, libraries and records have
random ids. No id comes from a sequence, so a restore cannot give one to something
else.

Values that the server has to search, such as titles for agents, are indexed from
the cells. An index can always be built again from them.

## Consequences

- The generated schema tables, the normalization rules and the record of
  departures from Zotero go with the old API.
- An item can hold a field that its type does not use. An export has to leave it
  out. The server has no list of the fields of each of its types. The mapping to Zotero
  says which fields the Zotero type has, and an export sends those.
- 100,000 items make several million rows. Two reviewers estimated two to ten
  million. The [prototype](../ROADMAP.md#gate-prototype) measures size, write
  cost and the time of a first load before this shape is accepted.

## Alternatives

- Copy Zotero's schema file. It is complete, and its repository has no license, so
  nothing says that it may be copied. It would also tie the list to upstream again.

- One row for each item with a column for each field. Fewer rows, but a version
  and a number for each field are needed all the same, and a new field is a
  migration.
- One JSON document for each item with versions inside. A change of one field
  reads and writes the whole document, which is the problem of today.
