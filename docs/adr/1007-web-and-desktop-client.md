# ADR 1007: One client for web and desktop on a local database

- Status: Accepted on conditions on 2026-12-18. The
  [roadmap](../ROADMAP.md#conditions-of-the-acceptance) lists them
- Date: 2026-12-17
- Replaces: [ADR 0002](0002-web-library-client.md) and
  [ADR 0004](0004-web-library-boot-page.md)

## Context

The client has to list, sort, filter and edit a large library without a
connection, in a browser first and as a desktop program later.

## Decision

- The client keeps a full copy of the metadata and notes of every library that the
  account can read, and reads its screens from that copy only. The user does not
  choose which libraries a device copies, as in Zotero by default. The owner decided
  this on 2026-12-27. Files are stored when the user opens or pins them.
- The copy, the outbox, the refused edits and the list of waiting uploads live in
  one SQLite database for each account. In the browser it is SQLite in WebAssembly
  on the origin private file system, in a worker, through the pool of synchronous
  access handles. On the desktop it is native. The copy has one row for each cell.
- The sync code is one module without screens. It runs against a real server in
  tests before any screen exists.
- The client is written in TypeScript, the sync code included. Screens use React and
  components from shadcn/ui, which are copied into the repository and changed there. Vite
  builds static files. The desktop program wraps the same code with Tauri.
- One tab at a time owns the database and the sync. Other tabs ask it. The owner holds a
  web lock and hands the database over when it closes, or when it is hidden and a visible
  tab asks. A tab that a phone hides gives the lock up once its saves are stored, because
  the phone stops it and it could not answer.
- The search over metadata is local. The search in the text of files asks the server
  and says so when offline.
- The client is served as static files from an origin of its own. A service worker
  makes it start offline. An update waits until no edit is being written, and a
  migration of the local database must keep the outbox.

## Security

- A content security policy admits scripts from the client's origin only, with no
  inline script and no `eval` apart from what WebAssembly needs. The client connects
  only to the API and the bucket. Lookups by identifier, imports of reference files
  and exports go through the API, which talks to the translation server.
- The text of notes and every imported value is untrusted, also from a fellow
  member. Notes are sanitized against a list of allowed elements at display.
- PDF, HTML and image files are untrusted. PDF scripts are off. A stored web page is
  shown in a sandboxed frame without scripts and without the client's origin, or not
  at all.
- Dependencies are pinned, and an advisory check runs on them in CI. Installing them
  runs no package script that was not reviewed.

## PDF reader

The client uses PDF.js and has an annotation layer of its own. The owner decided this, and
the client stays under the MIT license. PDF.js is under the Apache license 2.0, which allows
that.

The editor that PDF.js brings covers highlight, text, ink, images and comments, and keeps
them for the PDF file. The layer stores annotations as records, and adds underline and the
selection of an area. It is the largest single part of the client, so the gate tries it
first. If it misses its limit, alpha has fewer kinds of annotation.

Zotero's reader was the alternative. It draws pages with PDF.js too, and adds EPUB and web
pages, a split view, popups for references and reading aloud. It is under the AGPL, version
3, which would then apply to the client, and it would tie the client to upstream again.

## To measure before accepting

[GATE.md](../GATE.md) holds what was measured so far and what the choices above rest on.

- Copies of 10,000 and 100,000 items on a laptop in Chromium and Firefox: time of the
  first load, time to open the list, memory and stored bytes. The same on one phone as a
  hint, because phones are not part of alpha.
- The start without "Remember this device", which loads everything each time.
- Whether each browser keeps the database when storage runs short. An unsent edit
  exists nowhere else.

Safari deletes the storage of a site after seven days of use of the browser without a
visit to the site, according to WebKit's documentation. Offline work in Safari is
therefore not part of alpha. The desktop client serves those users later.

If the large copy does not fit a phone, the phone gets a copy of chosen collections
or works online. The protocol would need a filtered feed for that, so this has to be
known before the server is built, or the owner accepts that the feed may change later.
The [roadmap](../ROADMAP.md#decisions-the-owner-has-to-make) records the choice.

## Consequences

- Two processes run the translation server. The one for lookups may reach the internet.
  The one for conversion and export may not.
- A browser can delete the local data. The client asks for persistent storage, shows
  the number of unsent edits and warns when the browser refused the request.
- A device copies every library of its account, so the first load and the stored copy
  grow with the number of groups that the account is in. The first copy of a library
  holds no bytes of files. A file that the server has takes room on a device only after
  the user opened or pinned it. A file that the user adds on a device is on its disk at
  once, and stays there at least until
  [the server applied its command](../API.md#a-file-that-the-user-chose).
- The boot page of Web Library and its adapters go with the old client.
- The desktop client avoids the limits of browser storage and is the answer for very
  large libraries.

## Alternatives

- TanStack DB with its SQLite persistence. It reads the whole copy into memory at a start,
  and opening the list of 100,000 items took 4 to 7 seconds.
- IndexedDB with one entry for each cell. The first load took 2 to 5 times as long, and
  Firefox added more than 1 GB of memory.
- The SQLite file system that locks through web locks, so that every tab opens the
  database. Firefox did not finish the first load in 10 minutes.
- PGlite. Its engine is more than ten times the size, it has one connection, and it was not measured.
- Rust for the screens. PDF.js and the mature editors for formatted text are JavaScript, so
  the client would carry both languages and the code between them.
- Rust for the sync code, compiled to WebAssembly. It would share types and rules with the
  server. The types are generated instead, and one language in the client is simpler.
- Next.js. Its main strength is rendering on the server, which an application on a local
  database does not use.
