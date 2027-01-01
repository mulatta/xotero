# xotero roadmap

This file holds what comes next. [DESIGN.md](DESIGN.md) describes what exists
today. The [ADRs from 1000 on](adr/1000-own-offline-client.md) hold the decisions
behind this plan, and [TASK.md](TASK.md) holds the order of the work.

The owner accepted the series on 2026-12-18, after the [gate](#gate-prototype), on the
[conditions](#conditions-of-the-acceptance) below. Phases 1 to 3 are built, and the
[alpha candidate](#phase-4-alpha-candidate) is the current work.

## Direction

1. xotero is a reference manager of its own: a server and a client that works
   offline.
2. The API comes first, then a client core without screens, then the screens.
3. The web client comes before the desktop client.
4. Nothing is kept compatible before alpha. Task 1110 deleted the Zotero API and Web
   Library after the gate, as [ADR 1009](adr/1009-hard-break-before-alpha.md) decides.
5. Agents get tools that run inside the server.

## What xotero promises

- An edit that the client reported as saved is never lost silently. It is applied, or
  the user sees why not and still has the text. Three exceptions are stated: a
  [restore](adr/1008-restore-across-database-bucket-and-clients.md#consequences) loses
  what came after the backup and no device holds any more, a browser can delete its
  storage, against which the client asks for protection and warns, and a user can have the
  copy on a lost device [deleted](adr/1005-accounts-and-devices.md#decision) with what it
  had not sent.
- Nobody's change is overwritten by someone who had not seen it.
- On a remembered device the client lists, searches and edits without a connection.
- The server's work stays within a total of memory that the operator sets.
- Access is decided by the server for every command and every page. What a device
  already holds is the [stated exception](adr/1005-accounts-and-devices.md#security).
- The operator can restore a backup by following the documentation.

A statement here needs a test or a model behind it before a release repeats it.

## Alpha scope

Everything in the first three columns is part of the plan and has a task. The columns say
when it comes.

| Alpha | Beta | After beta | Not planned |
| --- | --- | --- | --- |
| Personal libraries and private groups with roles and editing rules | | Public groups | My Publications |
| Items, collections, tags with colours, notes with images, linked URLs, links between items, who added an item | Citations and bibliographies | Saved searches | Sync with Zotero |
| Trash and permanent deletion | Import of a Zotero library | Repeated import | The Zotero API |
| Files, opened and pinned for offline use | | Files larger than one signed upload | Linked local files |
| Reading a PDF and annotating it | Split view, popups for references | EPUB and web pages, a PDF file with the annotations written into it | Reading aloud |
| Adding an item by DOI, ISBN, PMID or arXiv id | Recognizing a PDF | A browser extension | |
| RIS and BibTeX in both directions | Other export formats | | |
| Search over metadata offline, over the text of files online | | Ranking of results | |
| Resolving a conflict by choosing a version | | Editing one note together | |
| Chromium and Firefox on a computer | Desktop client, Safari online, agent tools that read | Phones, agent tools that propose changes | |
| A duplicate of an item, and a copy of items with their files into another library | | | |

Why the beta column is not alpha:

| Feature | Work in the client | Work in the server | Other reason |
| --- | --- | --- | --- |
| Citations and bibliographies | Most of it | None | A citation processor with a suitable license has to be chosen |
| Recognizing a PDF | Little | Most of it | xotero has no recognizer. The demo sends text to Zotero's |
| Import of a Zotero library | None | A program of its own | |
| Safari and phones | Layout for phones | None, or a filtered feed | Safari deletes unused storage. The phone's limits are not known |

## Phases

### Gate: prototype

Done in tasks 1101 to 1109. Every row has a result in [GATE.md](GATE.md), and the owner
accepted the series on conditions.

The prototype answered whether the ADRs can be accepted, and was thrown away. It ran on
generated data only. No real library exists yet whose
longest note or most tags could shape the generated data, so the import of task 1508 reports
what the limits refuse.

| Question | Proposed limit | If it is missed |
| --- | --- | --- |
| First load of 100,000 items on a laptop, Chromium and Firefox | 3 minutes | Binary format or a prepared snapshot |
| Opening the list after that | 1 second | Another local schema |
| Memory that the client adds to the browser, and stored bytes, with 100,000 items | 1 GB and 2 GB | Another local schema |
| A start without "Remember this device", 10,000 items | 30 seconds | Another rule for shared computers |
| The same copies on one phone | A hint, no limit | The owner decides at the acceptance whether the feed may need a filter later |
| A full disk and a browser that refuses persistent storage | No edit is reported as saved and then missing | Offline editing only on the desktop |
| Annotations on PDF.js: highlight, underline, note, text, image area and ink on three PDFs, and some made by Zotero's reader | Right position after reload, zoom and rotation | Fewer kinds in alpha |
| The worst request, page and search that the limits allow | 128 MiB each | Lower limits |
| Eight accounts that send and read the worst at once | Total of 1.5 GiB | Lower limits or a larger total |
| 100 commands in one request on a library of 100,000 items | 95 percent under 200 ms | One row for each item |
| Database size for 100,000 items | 5 times the values, for the cells with their indexes. The outcomes do not count | One row for each item |
| Faults: loss, repetition and reordering, two tabs, server and client killed at random | No lost edit, equal copies at the end | Back to the model |

Each figure comes from at least three runs and is recorded with its spread, the kind of
device and the major version of the browser. The rule of the gate was this. A row passes
within its limit. If it misses, the fallback is built and the row runs again, or the owner
changes the scope or the limit in writing.

### Conditions of the acceptance

The gate ran on prototypes that are thrown away, on one workstation for most rows, and
with models that leave parts out. The series is accepted on the condition that each of
these points is settled at the task named here. A point is due at the release in whose
table it stands, and the review of that release closes it. If a point fails at its task,
the owner decides again about the ADR that it belongs to, and the work that builds on it
stops until then.

Due before the old code is deleted:

| Weak point of the gate | Settled at | By |
| --- | --- | --- |
| Restores, answers that overtake and the instance with everything were only sampled in the model. Equal copies after a restore were not checked | 1120 | A full search of smaller instances that still show the case, and convergence after a restore |
| Rules that the fault trial added are in no model. Neither is a second record: an edit against its creation, a child against a purge | 1120 | The model, with a variant for each rule |
| The rule that a command expires was checked in a small model of its own, and is not in the model of the sync | 1120 | The rule in the model of the sync, with a variant for each part of it |
| The check of the models takes 24 minutes for each change | 1120 | Measured after the split. Above 30 minutes the owner decides whether the check leaves the path of every change |

Task 1120 settled these four. [ADR 1002](adr/1002-commands-and-change-feed.md#verification)
names the instances that are searched in full, the ten that are only sampled, and the
eight rules that the model found missing in the API. One of the ten has a restore,
`syncRestorePages`. The check searches it from the state right after the restore, as
`syncPagesAfterRestore`. The check takes 25 minutes.

Due before alpha:

| Weak point of the gate | Settled at | By |
| --- | --- | --- |
| The prototypes were not reviewed and are gone. Every result rests on them | 1113, 1118, 1202, 1205, 1305, 1401 | Each row of the gate except the one on the phone is run again on the reviewed code, at the task that builds what the row measures |
| The time of the model check after the deletion | 1110 | Measured again, with the same rule as before the deletion |
| The model has no permissions, limits, parents or trash | 1113, 1117, 1118 | Tests of stale moves, cycles and parents on the server, a test for each cell of the permission table, the test of the worst request |
| Files were not in the prototype, and accounts are not in their model | 1114, 1117, 1119, 1207 | Traces of the upload model, races of two files, the restore into the same bucket, an enforced lifetime |
| Only the pinned RustFS was tested for SHA-256 | 1114 | A documented requirement and a test that an operator can run |
| A new epoch, a purge, creations and large notes were not in the fault trial, and it had two devices | 1202, 1206 | The fault tests with three devices and these cases, and every saved edit accounted for across a restore |
| The check of the fault trial was not read by a person | 1202 | A test fails for each rule of the client and of the server that is dropped |
| Most figures come from one workstation, and the laptop measured the load only | 1202, 1401 | The browser rows on a laptop with the real client, and again on the candidate |
| One first load in Firefox took 110 seconds and is not explained | 1202 | Each of ten loads in Firefox on a laptop stays under three minutes |
| Memory was measured with another database driver, for 30 seconds | 1118 | The real server for an hour, with the work of the gate done within the total |
| The database grew to 4.5 times its values under edits, and autovacuum did not run | 1113 | Size after a million commands with chosen settings, and a record of whether autovacuum ran. Above 5 times the owner decides |
| The limits for the text of a file, for search results and for names, and the reserves, are proposals | 1114, 1118 | Fixed from measurements, with a defined answer at the limit of the index |
| The annotation trial rests on an interface of PDF.js that is not stable, and left out vertical text, text from right to left, scans, touch, changing, deleting and local storage | 1305 | A test at each update of PDF.js that covers them |
| Tabs of an old and a new version of the client together were not tried | 1301 | A stale tab cannot write, and the outbox survives the migration |
| A device cannot tell an order to delete its copy from an ended session | 1112, 1205 | A distinct answer, and a test of each case with unsent work |
| Whether a hidden tab on a computer keeps the lock | 1202 | Decided. It keeps the lock until a visible tab asks |

Task 1110 settled the row on the time of the model check. Without the model of versions
the check took 24 minutes in one run, on a machine that ran other builds at the time.
That is under the 30 minutes of the rule.

Task 1113 ran the rows on the time of a request and on the size again on its code, and
settled the row on the size of the database. Autovacuum ran in every run, and the
baseline migration sets the threshold that the task chose. The database with its
outcomes passed 5 times its values in the runs that only edit. The owner decided on
2026-12-23 that the limit counts the cells with their indexes and not the outcomes. By
that count no run passed 4.5 times. [GATE.md](GATE.md#1113-the-code-of-the-server) has
the figures.

Due later, and open until then:

| Weak point of the gate | Settled at | By |
| --- | --- | --- |
| Memory and size over days | 1502 | The long load of beta |
| Safari was not run | 1512 | The tabs and the storage in Safari |
| The phone ran once, in Firefox, without persistent storage and without a figure for memory | 1601 | Safari on a phone, the copy with its memory, and what the browser does to storage that it did not promise to keep |

One risk has no task, and the owner took it with the acceptance. A condition can fail
after task 1110 has deleted the Zotero API. The owner then chooses between going on
from the tagged revision before the deletion and changing the ADR. An installation of
that revision keeps its own database and bucket.

The revision before the deletion has the tag `pre-0.0.1`. Each later checkpoint gets the
next number: the end of each phase, and any revision that the owner wants to be able to
return to.

### Phase 1: server

Done in tasks 1110 to 1120.

- Deletion of the old API, its client, contracts and tests.
- A new baseline schema with accounts and groups.
- Commands, outcomes, the feed and epochs, as ADR 1002 decides.
- Files with the new last step, as ADR 1004 decides.
- Full-text storage and search, lookup, conversion and export.
- The restore command.

Exit: the sandbox tests replay traces of [the sync model](../spec/sync.qnt) and of
the extended [upload model](../spec/uploads.qnt) against the server with real
PostgreSQL and RustFS. Every cell of the permission table in ADR 1005 has a test. The test of the worst request passes.

### Phase 2: client core

Done in tasks 1201 to 1207, except the rows of 1202 that the owner measures on a laptop.

- The local database, the outbox, the sync, uploads and refused edits.
- Accounts on a device, sign-out, lost access, a new epoch, an update of the local
  schema with a full outbox.

Exit: the core runs in Chromium and Firefox against the real server under the faults of
the gate, with a test page as its only screen.

### Phase 3: client screens

Done in tasks 1301 to 1307 and 1311 to 1327.

- The library, the item pane, notes, the trash, groups and conflicts.
- The PDF reader with annotations.
- Lookup, reference files and export.
- The NixOS module for server and client, with its origins and security policy.

Exit: each row of the alpha scope has a browser test in a personal and, where it
applies, in a group library. What works offline is tested offline. What needs the server
is tested to say so when offline.

The phase ends with repairs that a review of the code and the tests asked for, in four stages:

1. A failure that nobody sees. The client tries a failed install again, the log of the server
   names the cause of a `500`, and no error of the client is dropped in silence.
2. One job for each part. The largest file of the client is split, the worker for the text of a
   PDF keeps its byte count to itself, and the texts and questions go to their screens.
3. Tests that cost less. The browser trials share one runner, and a change runs only the checks
   that read it.
4. One of each. One class saves what a user types, and a test compares the model server of the
   client with the real one.

Tasks 1311 to 1321 in [TASK.md](TASK.md#repairs-before-the-candidate) have the order. They come
before the candidate, because its evidence has to hold for the code that is released.

### Phase 4: alpha candidate

In progress. Tasks 1403, 1404 and 1405 are done, and tasks 1401 and 1402 are open.

- README, DESIGN.md, API.md, TESTING.md and UPSTREAM.md describe what is built and nothing
  else. API.md is the one reference of the API and holds the rules for a client.
- The [security work](#security-work) and a restore are checked by following the
  documentation.
- A demo: one command starts the server, its database, a bucket and the client on one
  machine, with made-up data, so that a person can try the client in a browser. Done in
  task 1404.
- A replayer of our own reads sampled traces of the [ticket model](../spec/tickets.qnt) as ITF
  files and plays them against the server, beside the traces that are translated by hand.
  It plays 100 traces in the integration check and catches a planted fault for each rule that a
  variant of the model drops. Done in task 1405. The sync model
  and the upload model follow only after a new decision, when the ticket model has run in
  the checks for a while.

Exit: the [alpha review](#alpha).

## Releases

### Alpha

- The alpha scope works end to end on one candidate.
- A fresh installation, an update of the client and a restore were done from the
  documentation.
- The permission tests and the tests in the [security work](#security-work) that are due by alpha pass.
- From alpha on a change of the schema or the API comes with a migration.

### Beta

- Federated login with OIDC, periodic verification, linking and the setting that allows
  it only.
- Load by several users, interrupted uploads, long idle periods and restarts, with
  memory, connections and waiting uploads tracked over time.
- Restore across two schema versions.
- The audit trail of keys and sessions, and how an operator changes the server's own
  secrets.
- An image that the text of its note no longer names is deleted. In alpha it stays below
  the note until the note is deleted for good.
- The features of the beta column.

### 1.0

- The API is frozen under `/v1`. The oldest client version that can still send its
  outbox is stated.
- Upgrade, backup and restore preserve all data in tests.
- A review of security by someone who did not write the code, against a written threat
  model.
- A container image beside the NixOS module. A Helm chart and Compose files follow when someone
  needs them.

## Security work

| Risk | Answer | Test | Phase |
| --- | --- | --- | --- |
| A script in the client's origin reads the tokens and the whole copy | Content security policy, sanitized notes, an origin that serves nothing else, pinned dependencies with an advisory check | A note with known attacks runs nothing. The policy blocks an injected script. CI fails on a known bad package | 1 to 3 |
| A member sends a harmful note, file name or PDF | Untrusted at display, PDF scripts off, downloads as attachments | Hostile notes, names and PDFs make no request and run nothing | 1 and 3 |
| A member or a key reaches another library or more than its rights | Permission in the transaction of each command and page | Each cell of the table in ADR 1005 for commands, feed, notes, search, export and files | 1 |
| A removed member keeps a copy | Stated exception, deletion at next contact | The copy and the files are gone after contact. The texts of edits that were not decided, the refused texts and the files that were not attached stay until the user dismisses them | 2 |
| A lost or shared device | Nothing is stored without consent, sessions named by device | Storage is empty without the box and after sign-out | 2 |
| One account exhausts the server | Limits on counts and bytes, reserves from one total, turns by account | The worst request, and eight accounts at once | Gate and 1 |
| Forged files through MD5 collisions | Objects are named by SHA-256, and the bucket checks it | The bucket test of task 1106 | Gate |
| A restore brings back access or is served without its steps | Sessions, keys and invitations end. The operator repeats later changes | A revoked key, an old invitation and an old session are refused. The server refuses to start when the mark in the bucket is ahead of the database | 1 |
| Signed addresses and keys in logs | They are not logged | The logs of a test run contain none | 1 and 3 |
| The translation server sees data or is misused | It gets one checked identifier, a file to convert or the chosen fields, and no credential. Size and time limits. Only the process for lookups reaches the internet, and it reaches neither the host's own addresses nor private ranges | A hostile answer is refused. An identifier that is an address is refused. Conversion and export make no connection | 1 |
| The import reads hostile data or leaks a key | Rights of the user only, limits of the API, key from a file or standard input | Hostile source data, and no key in the report | Beta |
| An agent changes data on its own | Reading only at first, a user approves each change | With the tools | After alpha |

The old server had a known weakness until task 1110 deleted its routes, and an installation
that stays on its last revision keeps it: a small request with very many values can use up
its memory, and so can reads of such items. It must not serve accounts that the operator
does not trust.

## MCP integration

xotero serves the MCP endpoint itself, after alpha. An MCP client logs in like a
browser and holds a session, never an API key. The endpoint needs the authorization
server metadata and the client registration that MCP authorization expects.

An agent has no local copy. Its tools run in the server and read the cells directly:
search over metadata and text, one item with its notes and file text, collections.
The server therefore needs a metadata search that the client does not need.

Later tools propose commands. A user approves the library, the records and the
change. The proposal carries the bases that the agent read, so a change in between
is a conflict and not a loss. Provider credentials stay in the agent's runtime.

A session of an agent may need a narrower reach than its user has: some libraries,
reading only, perhaps without notes. A grant then has the shape that a key has today, a
library with what may be done in it. This is decided with the tools.

## What happens to the earlier plan

The earlier roadmap is in the history of this file. "Dropped" took effect when the series was
accepted.

| Earlier item | Now |
| --- | --- |
| Compatibility profiles A and B, contract inventory, capability discovery, tasks 22 and 40 | Dropped |
| Tasks 32 and 39, Web Library workflows, update to 1.8.4, Reader retries | Dropped. The workflow list was the input for the alpha scope |
| Comparison of a read-only prototype with Web Library before a custom client | Replaced by the gate |
| Browser check cost, journey baselines, demo diagnostics, splitting the checks | Dropped with the old check |
| PDF opening by range and large PDFs | Kept in task 1305 |
| Database rejection tests move out of the operations VM | Kept in task 1112 |
| Upload policy lifetime and body time | Kept as task 1207 |
| Rewriting the upload and isolation checks | Replaced by tasks 1114 and 1117 |
| RustFS answers a refused form with a wrong error | Kept as task 1116 |
| The rust-s3 patch for signed listings | Dropped in task 1403 with the crate |
| Item validation after the dataserver, its open details | Dropped. ADR 1003 |
| Alpha readiness of the data API, Web Library and operations | Replaced by the alpha criteria above |
| Federated login, linking, accounts without a password, other providers | Kept for beta, task 1501 |
| Self-registration, two-factor login, mail, settings for lock and expiry | Kept after beta |
| Times of the last password change and key use on the account page | Kept in task 1203 |
| A limit for unauthenticated stream connections | Dropped. The new API starts without a stream |
| Browser other than Chromium | Kept, Firefox from the gate on |
| Task 35: shutdown, deadlines, health probes, CORS | Done. The code stays |
| Larger synthetic shapes, torture VM | A new generator in task 1101. The VM is dropped |
| Central error and version headers, API version inventory, listing comparisons, collection batch cost | Dropped |
| Merging the batch and single write paths, access declared at the route, typed object kinds | Not repaired in the old code. ADR 1001 and 1002 avoid them |
| Deletion list and version read in two statements | Not repaired. The new feed reads one snapshot |
| Random bytes through `getrandom` | Kept in task 1110 |
| Advisory and license checks in CI | Kept and earlier, task 1111 |
| Load by several users before beta | Kept for beta, task 1502 |
| Quint Connect | Replaced by replaying model traces, task 1113 |
| Waiting for a translation slot | Kept in task 1115 |
| Recovery across schema versions, key rotation, key audit | Kept for beta, tasks 1503 and 1506 |
| Comparing S3 clients, SQLx 0.9 | Done in task 1403 |
| A storage trait | Dropped. There is one implementation |
| WebAssembly for shared logic, gRPC | Decided in ADR 1001 |
| Evaluating a Zotero MCP adapter | Dropped. It speaks the old API |
| Container image, Helm chart, Compose, threat model | Kept for 1.0 |
| Final audits F1 to F4 | Replaced by tasks 1401 and 1402 |

## Decisions the owner has to make

- The alpha review of task 1402. The owner decides whether the candidate is released, and
  what happens to an ADR whose [condition](#conditions-of-the-acceptance) failed.
- Whether the [item types and fields](API.md#fields-and-values) of today are those of
  alpha. From alpha on a name is never renamed or removed, as
  [ADR 1003](adr/1003-own-item-schema.md) decides.
- Whether the replayer also plays traces of the sync model and of the upload model. The
  question is due when the ticket model has run in the checks for a while.
- The citation processor, before task 1507. It needs a suitable license.
- The reach of a session of an agent, with the [tools for agents](#mcp-integration). A key
  that reads a library reads its notes today.
- Whether the feed gets a filter for phones, in task 1601.
- Two defaults of the copy and the duplicate, taken after Zotero: a duplicate goes into the
  collection on the screen only, and a copy whose earlier copy is in the trash is a new one.
- How a copy tells a link from a file that another device has not uploaded yet. An attachment
  has no field that says which it is. The copy takes one whose address came with its creation for
  a link and refuses one whose address came later, and this client gives no file its address in
  its creation. A link whose address was changed has the same cells as a file whose address came
  later and whose upload is on its way, because the feed keeps only the present cells, so the copy
  refuses it too ([DESIGN.md](DESIGN.md#the-library)). A field for the kind of an attachment, or
  the choice to copy only the link, which
  [ADR 1010](adr/1010-a-library-gets-files-only-from-itself.md) allows, would let such a link go.
  Neither is built.

[Decisions of the owner](#decisions-of-the-owner) has what is decided, by date.

## Technical debt

- **P0** can lose data or break isolation. **P1** blocks alpha. **P2** comes before
  1.0.
- P2. The Quint check of all models takes about 25 minutes. A change of one model checks
  that model alone.
- P2. After a restore, a PDF whose text the backup lacks can stay out of the full-text search
  until later work. Its files and edits are not lost. The search is a lookup, and words that it
  misses lose no stored data, so this can wait.

## Decision log

Decisions below that are not listed as replaced stay in force.

| Decision | Status | Record |
| --- | --- | --- |
| Leave the Zotero API and build an offline client | Accepted on conditions | ADR 1000 |
| Keep Rust, Axum, SQLx, PostgreSQL and HTTP with JSON | Accepted on conditions | ADR 1001, replaces ADR 0001 |
| Sync with commands and a change feed | Accepted on conditions | ADR 1002 |
| Own the item schema, store cells | Accepted on conditions | ADR 1003, replaces canonical JSONB objects and the bundled schema |
| Files through the bucket, attached by a command | Accepted on conditions | ADR 1004, replaces ADR 0005 and 0007 |
| Accounts stay, rules for permissions and devices | Accepted on conditions | ADR 1005, replaces ADR 0008 |
| Limits on counts and reserves from one total | Accepted on conditions | ADR 1006, replaces ADR 0009 to 0011 |
| One client for web and desktop on SQLite | Accepted on conditions | ADR 1007, replaces ADR 0002 and 0004 |
| TypeScript, React, shadcn/ui and PDF.js for the client, Rust for the server | Accepted | ADR 1001 and 1007 |
| Restore database, bucket and clients together | Accepted on conditions | ADR 1008 |
| No compatibility before alpha | Accepted on conditions | ADR 1009, replaces the compatibility profiles |
| A library gets file bytes only from itself | Proposed | ADR 1010, replaces a part of ADR 1004 |
| Public Zotero API completeness, delivered in profiles | Replaced, in the code until task 1110 | ADR 1000 and 1009 |
| `dataserver` as the reference of behavior | Replaced, in the code until task 1110 | ADR 1000 |
| Reject item fields that the bundled schema lacks | Replaced, in the code until task 1110 | ADR 1003 |
| One deployment equals one tenant | Accepted | Groups need no second tenancy layer |
| Identities, keys, libraries, groups and memberships are relational | Accepted | Security rules need constraints |
| Map `(issuer, subject)` to local users | Accepted | An email address is not a stable identity |
| Provider credentials stay in the agent's runtime | Accepted | No extraction of credentials |
| Upstream RustFS flake for tests | Accepted | Shares the nixpkgs input |
| Replay sampled traces of the models with a replayer of our own, beside the hand translation | Accepted for the ticket model | [TESTING.md](TESTING.md#the-sync-model-against-the-server). The traces by hand stay, because samples do not reach their scenarios |
| `quint-connect` for the replay | Rejected | It replays neither a given ITF file nor a named `run`, and adds 63 packages |
| gRPC, and WebAssembly in the server | Rejected | ADR 1001 |
| Zotero.org's internal infrastructure | Rejected | Not needed |

### Decisions of the owner

#### Decided on 2026-12-17

- Nothing is kept compatible before alpha.
- The server is written in Rust.
- The client is written in TypeScript with React and shadcn/ui, and uses PDF.js. It stays
  under the MIT license.

#### Decided on 2026-12-18

- The gate ran with the limits of its table, on the owner's laptop and phone.
- The series is accepted on the [conditions](#conditions-of-the-acceptance), and with it
  the deletion of the old code.
- When a condition fails after the deletion, the owner chooses then between the tagged
  revision `pre-0.0.1` and a changed ADR.
- The feed gets no filter for phones now. The copy of 100,000 items fitted the owner's
  phone.
- Files are named and checked by SHA-256.
- A cell whose text was refused or put aside shows the value of the server with a mark.
- What comes in alpha, in beta and later is the table of the [alpha scope](#alpha-scope).
- A command is valid for 90 days from the time in its id, and the server keeps its outcome a
  day longer. A device that was away longer gets its waiting edits back as texts.

#### Decided on 2026-12-19

- A key that may read a library also reads its notes. The question comes back with the
  tools for agents, whose sessions may need a narrower reach than their user has.
- Recovery keys go.
- A key that asks for more than its owner may do is lowered at each use and not refused
  when it is made.
- A device that is told to delete its copy gets `401` with the code `delete_copy`. The
  server keeps the order until the account is deleted, and the user can withdraw it until
  the device has received it.

#### Decided on 2026-12-23

- The size limit of the gate counts the table `cells` with its indexes and not the
  table `outcomes`. The outcomes follow the commands of the last 91 days and not the
  size of the library, and at a steady rate they stop growing, which
  [GATE.md](GATE.md#the-table-of-outcomes-over-91-days) measured. The cells alone were at
  4.11 times their values in the run that only edits. Task 1113 is done with this.
- File bytes are shared across a deployment, as
  [ADR 1004](adr/1004-files-in-the-bucket.md#security) states.
- The process for lookups must not reach private address ranges.
- The points that tasks 1113 and 1115 left open are accepted as the server has them.
  [API.md](API.md), ADR 1002, 1003 and 1006 and [TESTING.md](TESTING.md) state
  them. Two are left to task 1117: who may look up and convert, and the header
  `Xotero-Client` with the answer `426`.

#### Decided on 2026-12-24

- A request of a client without the header `Xotero-Client` gets `426` like one of a client
  that is too old.
- A credential that reaches a library and lacks the right of a route gets `403` with the
  code `denied`.
- A member who may not change records changes no files either.
- A refused credential gets one answer on every route: `401` when the request carries no
  live credential, and `403` when it carries a live one of a kind that the route does not
  take.
- A restore revokes every API key.
- The statement that indexes the text of a file has 5 seconds. A text that takes longer
  gets `422` with the code `text_too_slow`.
- The other points that tasks 1114 and 1117 left open are accepted as the server has them.
  [API.md](API.md), ADR 1004 and ADR 1005 state them. Two are left to task 1118:
  the size limits of the bodies, and the smallest budget for bodies that an operator can
  set. One is left to task 1119: whether a command with an equal value replaces a file that
  a restore lost.
- Without "Remember this device" there is no offline use, and each start loads the whole
  library.

#### Decided on 2026-12-25

- The server names the role of the user in each library, lists the members of a group with
  their names to its members, and lets a member leave. Invitations into a group come after
  alpha.
- The client chooses the id of a new group, so a request that is repeated makes one group.
- A group with more than 5,000 different files is not deleted as a whole. More key locks than
  that do not fit every PostgreSQL with default settings.
- The answer of a lookup or a conversion names the fields and the number of files that were left
  out. A file that cannot be read has another code than a service that fails, where the translation
  server [tells the two apart](UPSTREAM.md#files-that-the-translation-server-fails-on).
- The client does not look for duplicates before alpha.
- The permanent deletion of an item with more than 10,000 cells stays in parts, and the screen
  says that a part can remain.
- `xotero restored` stops when the mark in the bucket names another database, unless the
  operator confirms it.
- The default name of the bucket is `xotero`.
- After a delete of the bucket without an answer, an upload of the same bytes is refused only
  until that delete can no longer take effect.
- Disabling an account deletes its copies on the devices.
- A sign-out in a tab without "Remember this device" keeps the stored copy of the account, and
  the screen says so. A sign-out warns of a file that is still being stored. The screen says so
  while the device cannot start offline yet.
- A refused note that the user goes on writing stays one change to decide, with its latest text.
- An image of a note belongs to the note and is deleted with it.

#### Decided on 2026-12-27

- Below a note the server takes an image and nothing else, as Zotero does. Such an attachment
  gets no annotation and no other parent. [ADR 1003](adr/1003-own-item-schema.md) has the rule.
- A device copies every library that the account can read, as Zotero does by default. No
  choice of libraries is supported. [ADR 1007](adr/1007-web-and-desktop-client.md) has what
  that costs.

#### Decided on 2026-12-28

- A rename of a tag on an item is one command, `item.retag`, and the move of its colour is one
  command, `tag.recolor`. The server applies each to both cells or to neither.
  [API.md](API.md#renaming-a-tag) has the rule. The owner chose this over two other ways.
  - A condition on the removal, which takes the old name off only while the new one is on. It
    leaves a late removal of the new name: a device that saw both names takes the new one off,
    its request arrives after the rename, and the item has neither.
  - More rules on the device, which holds the removal back until it knows more. The device can
    only guess what the server and the other devices did since its last page.
- The key Enter on a row of the list opens the entry as a double click does, and as Zotero does:
  the first PDF of an item, the editor of a note, otherwise the focus in the entry beside the
  list. With several selected rows it opens nothing. The key Tab leads from the list into the
  entry.
- The list of the annotations in the reader works by selection, with the clicks and the keys of
  the list of entries. One control above the list moves the selection to the trash, and so does
  the key Delete.
- The annotations in the trash work by selection too. "Restore" and "Delete permanently" act on
  the selection, and no annotation has a button of its own.
- A deleted annotation goes to the trash first. Zotero erases it at once.
- What cannot be undone is called "Delete permanently" on every screen and in the documents, as
  Zotero calls it.
- "Move to the trash" and "Restore" are icons, in the reader and in the bar above the list of
  entries. Each has its words as its name and as its `title`. "Delete permanently" is a word, and
  a menu keeps its words.
- The search field of a list reads every text field of an item, the text of its notes and the
  titles and names of its files, and a match below an item shows the item. It has one mode, where
  Zotero has three. [DESIGN.md](DESIGN.md#the-words-of-a-record) has what it reads, and
  [GATE.md](GATE.md#the-search-over-every-text-of-a-library) what it costs.
- In the abstract and in Extra, Enter begins a line and Shift+Enter saves, as in Zotero. In every
  other field Enter saves.
- The entry of an item has a bar at its top that leads to its files and notes, its tags and its
  related items, as the side bar of Zotero does. In a window up to 45rem wide and at least 45rem
  high the bar is at the lower edge of the entry instead, because at the top it would leave too
  little of the first field in view. Of three ways that a prototype compared, the owner chose
  this one. The other two are not built: empty fields that are rare for the type
  behind "More fields", and the files, notes and tags above the fields.
- The key Delete inside a collection asks, and then takes the selected items out of that
  collection only, as Zotero does. In "My library" it moves them to the trash as before.
- A collection goes to the trash only after a question. Entries go there without one.
- A change of place, to a collection, a library, "Unfiled" or the trash, clears the search words
  and the chosen tags, as Zotero does.
- The reader puts a selection or an annotation into a note of the item, with its page, and stays
  open. Zotero has a reader beside the library for this. "Back" leads to the place before a link or
  another jump, and a file opens again where it was closed. [DESIGN.md](DESIGN.md#the-pdf-reader)
  has the rules.
- The place lives in the address: a reload and Back and Forward of the browser lead to the same
  library, collection, entry and reader. A place that is gone leads to the nearest one that is there,
  and the page says so once. The page checks each address that it writes by the same rule, so a
  reload shows what was on the screen. [DESIGN.md](DESIGN.md#the-address) names each form of the address.
  A place belongs to the account that was open there: no other account in the tab is led to it,
  and a sign-out forgets it. Back and Forward close an open dialog as Escape does and keep the place,
  and a dialog with typed text asks first, so no dialog acts on a place that it does not show. The
  reader asks before Back or sync closes it with a comment that is not saved. An arrival selects only
  an entry that the list of the place shows, and closes the menu of a row. A related item opens in All
  entries, and a search in files keeps its words in the address, so both reopen after a reload.

#### Decided on 2026-12-29

- A copy of an entry into another library owns its file, as in Zotero: the copying client
  uploads the bytes into the target. The server no longer attaches the bytes of another library
  because a credential knows their SHA-256. This ends the sharing of file bytes across a
  deployment of 2026-12-23. [ADR 1010](adr/1010-a-library-gets-files-only-from-itself.md)
  proposes the design.
- A duplicate of an item and a copy of items into another library come before alpha.
- After a restore, a device sends again each edit that the server had applied for it and that
  it still holds, under its id and in its place among its edits. A device holds its own
  edits for 90 days, and an edit whose place a later edit of the same cell took goes with
  that one. The restored server decides them like any other command.
  [ADR 1008](adr/1008-restore-across-database-bucket-and-clients.md#commands-that-go-again)
  has the rule.

#### Decided on 2026-12-31

- The words of a PDF after a restore are later work. The edits and the files that go again come
  first.
- The API gets no route or key that says whether the server keeps the text of a PDF.
- Every restore sends the held edits again. An operator who wants the edits of one device gone
  clears that device first.
