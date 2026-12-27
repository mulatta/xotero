# Task order

This file holds the order and dependencies of the open tasks. Scope and exit
criteria live in the [roadmap](ROADMAP.md). Task numbers start at 1101, so they
cannot be confused with the tasks 1 to 40 of the earlier plan. The roadmap says
[what becomes of those](ROADMAP.md#what-happens-to-the-earlier-plan).

## Gate

The owner confirms the limits and the devices first.

| Task | Work | Needs | Done when |
| --- | --- | --- | --- |
| 1101 | Generator for libraries in the new form, 10,000 and 100,000 items | The owner | One seed gives one library |
| 1102 | Local database in a browser, filled from generated pages without a server. Compare own code on SQLite with TanStack DB | 1101 | The browser rows of the [gate](ROADMAP.md#gate-prototype) have passed, and the phone was tried |
| 1103 | Trial of annotations on PDF.js | Nothing | The annotation row has passed, or the owner cut kinds of annotation |
| 1104 | Extend the sync model: purge, creation, equal values, a second tab, replaced and sidelined commands, parts of an outbox, replies that overtake, forgotten outcomes, a second restore | Nothing | The check runs it, and a variant without each rule fails |
| 1105 | Extend the upload model: the finished row, the attach command, a restore | Nothing | As for 1104 |
| 1106 | Test whether the pinned RustFS checks SHA-256 in a signed form | Nothing | A test shows yes or no |
| 1107 | Prototype of the server: cells, commands, feed, files, limits | 1101, 1102, 1104, 1105 | The server rows have passed |
| 1108 | Faults between 1102 and 1107 | 1107 | The row on faults has passed |
| 1109 | Change the series after the results. The owner decides the scope and the series as a whole | 1102 to 1108 | The status of every ADR is set, and the replaced ones are marked |

1101 to 1109 are done, and [GATE.md](GATE.md) holds the results. The owner accepted the series on the [conditions](ROADMAP.md#conditions-of-the-acceptance) of the roadmap. The prototype of 1107 has no files: its rows passed without them, and the model and the bucket test cover their rules until task 1114. 1102 comes before 1107, because it can stop the plan and costs less. Nothing below
starts before 1109, except 1111, 1116 and 1120.

## Phase 1: server

| Task | Work | Needs | Done when |
| --- | --- | --- | --- |
| 1110 | Tag the last revision of the first generation as `pre-0.0.1`. Delete the Zotero API: its routes, stores, contracts, fixtures and tests, the `web-library` package with module and patches, the bundled schema, the model of versions. Move the pins of the translation server out of the contract data. `getrandom`. The rust-s3 patch stays | 1109, 1120 | The rest builds, its tests pass, and no old name is left. README.md, DESIGN.md, API.md, TESTING.md and UPSTREAM.md lose what is gone. The time of the Quint check is recorded |
| 1111 | Advisory and license checks for Rust and JavaScript in CI | Nothing | A known bad version fails the check |
| 1112 | New baseline schema with random ids, accounts, groups with their rules, keys, administration | 1110 | A database of the first generation is refused and unchanged, tested in the sandbox. The server can tell a device to delete its copy, in an answer that differs from an ended session |
| 1113 | Commands, outcomes, feed, epochs. Traces of the sync model against the server | 1112, 1120 | Each broken variant of the model that concerns the server has a test that fails without the rule. The rows of the gate on the time of a request and on the size hold on this code. The size is measured again after a million commands with settings for autovacuum that are chosen here, and it is recorded whether autovacuum ran. A command just under 90 days old is decided and one of 90 days is `expired`, tested to the millisecond. A command dated more than a day ahead is `early` with the commands that build on it, and is decided when it is sent again in time. An id that was used for another cell or value is `invalid`. An outcome is kept for 91 days from its decision. The server's time never goes back when its clock does, across restarts. A creation with many cells at the limit of a page arrives under one number. A move or a trash command with a stale base and another value is refused, and one with an equal value is `applied`. A cycle is `invalid`, and a parent in another library is `gone`. If the size passes 5 times the values, the owner decides |
| 1114 | Files: finish, attach, sign, collect, text of files and its search. It replaces the tables `file` and `pending_uploads` | 1105, 1113 | Traces of the upload model pass, except those with a restore. The limit for the text of a file is set from a measurement of the index. The documentation says what a bucket other than RustFS has to do, and how an operator tests it. Two files race for one attachment, and the one with the stale base and another digest is a conflict. An upload of another account or library is refused before any file row exists. A text with more distinct words than the index takes gets a defined answer |
| 1115 | Lookup, conversion and export through two translation processes, with waiting for a slot | 1113 | Hostile answers are refused |
| 1116 | RustFS answers a refused form with the right error | Nothing | Patched in Nix, or the reason against it is recorded |
| 1117 | Permissions and limits for every route. The account routes move under `/v1`. The task settles who may look up and convert, which any session or key may today. It settles and builds the header `Xotero-Client` with the answer `426` | 1114, 1115 | Every cell of the table in [ADR 1005](adr/1005-accounts-and-devices.md#decision) has a test. A command that was denied stays denied when it is sent again after the role came back, and is `expired` once the server has forgotten it. After a restore it is decided anew, which the documentation says |
| 1118 | Reserves from one total, and the test of the worst request, page, search and export | 1117 | The test fails when a limit is raised alone, and when more accounts than fit push resident memory above the total, also in a run of one hour. The reserves and the limits that [GATE.md](GATE.md) proposes are fixed from these figures. Eight accounts finish the work of the gate within the total, work goes on when more accounts ask than fit, and the buffers that a connection keeps are measured |
| 1119 | `xotero restored`, the mark in the bucket, the documentation | 1114 | A restore into a second database and bucket passes with a scripted client, and no object is left without a row. Traces of the upload model with a restore pass against the same bucket, with uploads and deletes that arrive late. The decision on the mark is recorded in ADR 1008 |

| 1120 | Extend the models before code follows them. A command that expires: the rule of [tickets.qnt](../spec/tickets.qnt) moves into the model of the sync, the instances in which a forgotten command is decided again go, and the check runs the small model. A waiting or expired command whose id the feed delivers as the version of a cell counts as applied, and so does one that a later command names as its base and writes on, in both orders of arrival, while an `applied` for an equal value proves nothing. An `early` command with an edit that builds on it and sets the old value back. A server clock that goes back, a restore, and a valid command that is accepted. A command put aside that is decided later, and that its whole chain goes on. The version that `applied` names for an equal value, apart from the id of the command, with an edit before the feed delivers the cell. A second record: an edit that depends on a creation, a child created or moved against a purge in both orders. The text of a large note that arrives after an edit, a purge or a restore. A refused edit keeps its text. After a purge the client shows no waiting value of the record. Split the model so that it stays within the limit of the checker, and correct the deadline in the upload test | Nothing | The check runs it, and a variant without each rule fails. Copies become equal after a restore and after commands were put aside, in instances small enough to search in full. Every instance with a restore or with answers that overtake is searched in full or made smaller until it is. Each smaller one keeps a witness of its own case: two restores with an edit between them, or an answer that is delivered before an earlier one. One trace puts a creation aside together with an edit of the new record whose base is null. The instance with everything is not searched in full and stays as a sample. The document says which instances are sampled |

1110, 1111, 1112, 1113, 1114, 1115, 1116, 1117, 1118, 1119 and 1120 are done. The check of 1111 covers Rust, and 1201 added the one for JavaScript. The size of 1113 passed 5 times the values with the outcomes, and the owner decided on 2026-12-23 that the limit counts the cells only, as [GATE.md](GATE.md#size) records. [UPSTREAM.md](UPSTREAM.md#answers-of-rustfs-to-a-refused-form) records why 1116 ends without a patch. 1117 settled lookup and conversion by the table of ADR 1005, which gives them to any session and to no key, and [API.md](API.md#protocol-number-of-a-client) says what it settled for the header `Xotero-Client`. 1118 fixed the reserves and the limits, as [GATE.md](GATE.md#1118-the-memory-of-the-server) and [ADR 1006](adr/1006-admission-and-memory.md#settled-by-task-1118) record. 1114 and 1115 do not depend on each other. 1120 came first, before the deletion too, because 1113 and 1202 are written against the model and a failure there can still stop the plan.

## Phase 2: client core

| Task | Work | Needs | Done when |
| --- | --- | --- | --- |
| 1201 | Types generated for the client, a build in Nix without network, the advisory and license check for its lock file | 1111, 1113 | A change of a command breaks the client's build. A known bad package fails the check |
| 1202 | Local database, outbox, sync, one owner among tabs | 1120, 1201 | Fault tests pass in Chromium and Firefox with three devices, with creations, purges and notes above 64 KiB, and every saved edit has one of the fates that [GATE.md](GATE.md#1108-faults) lists: applied, replaced by a later edit of its device, refused with its text or put aside with its text. A test fails for each rule of the client when the rule is dropped, and the trial runs against a server without the base check and one that forgets outcomes. A command that fails alone with `400` or `413` does not hold up the edits behind it. An expired edit keeps its text, and the edits that build on it are decided on their own. The client warns before an edit without an outcome expires, sends an `early` command again, and its ids follow the time of the server when the clock of the device is wrong. One put aside is sent again at an interval, and at once after an update of the client or of the server. The first load, the list, the memory and the stored bytes keep the limits of the gate with this code on a laptop, and each of ten first loads in Firefox stays under three minutes. It is decided whether a hidden tab on a computer keeps the lock |
| 1203 | Account page: sessions by device, last password change, last use of a key. The order to delete a copy names the device and its last use, warns that unsent edits on it are lost, and can be withdrawn while it is pending | 1112 | Shown and tested |
| 1204 | Upload queue, files on the device, the text of a PDF extracted and sent | 1114, 1202 | A file added offline arrives after a restart, and its text is found. After `file_missing` the client uploads again and keeps the base and the bytes, while the command is still valid |
| 1205 | Login, online only use, accounts on a device, sign-out in all tabs, lost access | 1117, 1203, 1204 | Each device rule of ADR 1005 has a test. An ended session, an order to delete the copy and lost access are told apart, each with an unsent edit and a file that is not attached. The start without a stored copy keeps the limit of the gate |
| 1206 | New epoch, client too old, migration of the local schema | 1119, 1202 | The outbox survives each, with a real client across a restore. Every saved edit has one of the fates of task 1202, or was acknowledged after the backup and is lost with it as ADR 1002 states. This holds also when an answer of the old epoch or the text of a large note arrives late. The copies are equal afterwards |
| 1207 | Lifetime of the signed form and longest upload time | 1204 | Measured, and the wait of the collector follows from them. The server enforces the bound, for a restore and for the collector. A longest time that was only observed is not a bound |

1201 and 1206 are done. [DESIGN.md](DESIGN.md#client) describes the package and where its types come from, and [TESTING.md](TESTING.md#tier-0-source-and-documentation-checks) its two checks. [GATE.md](GATE.md#1206-a-restore-and-an-update) has the runs of 1206. They held no files. The trial has attached files since 1204 was merged.

1205 is done. [DESIGN.md](DESIGN.md#accounts-and-logins) says what a device does with a login, a sign-out, an ended session, an order to delete its copy and lost access, and a [trial](TESTING.md#accounts-and-sessions-in-a-browser) plays each of them in Chromium and Firefox. Task 1326 closed the two device rules that were still open.

1203 is done. [API.md](API.md#account-page) says what the page shows, and a check opens it in Chromium and Firefox.

1204 is done. [DESIGN.md](DESIGN.md#files) says how a file reaches the server and when its bytes leave the device. The [trial with faults](TESTING.md#the-client-against-faults-in-a-browser) proves both sentences of the row in Chromium and Firefox. A file that a device adds counts as opened once the server
has it, so it opens offline and makes room on a full disk. "Keep the files that I add on this device" turns
that off.

1207 is done. [DESIGN.md](DESIGN.md#times) says which bound the server enforces and what follows from it, and [GATE.md](GATE.md#1207-how-long-an-upload-can-live) has the runs. A post to the bucket has no end of its own, so the collector [looks for objects that arrive late](DESIGN.md#objects-that-arrive-late), also after a restore.

## Phase 3: client screens

| Task | Work | Needs | Done when |
| --- | --- | --- | --- |
| 1301 | Frame of the client: security policy, service worker, updates, state of the sync | 1205, 1206 | It starts offline, and the policy blocks a script in a note. A tab of an older version cannot write after an update, and a full outbox survives the migration during a handover |
| 1302 | NixOS module for server and client | 1112, 1301 | A VM installs both from the module, with separate origins |
| 1303 | Library, items, collections, tags, links, trash, local search, search in the text of files, opening and pinning any file | 1301 | Scope rows pass online and offline |
| 1304 | Notes with images and sanitizing, conflicts | 1204, 1301 | Hostile notes are harmless, and no refused text is lost |
| 1305 | PDF reader and annotations, large files by range | 1103, 1204, 1301 | Annotations from two devices merge. The trial of the gate runs as a test at each update of PDF.js, and covers vertical text, text from right to left, a scan without text, touch, changing and deleting. Annotations made offline are there after a restart |
| 1306 | Groups, roles and editing rules | 1303 | The permission table holds in the browser |
| 1307 | Lookup, reference files, export | 1115, 1303 | Works, and a missing service or connection is shown |

1301 is done. [DESIGN.md](DESIGN.md#the-page) describes the page, the policy and the updates. A
[trial](TESTING.md#the-page-and-its-updates-in-a-browser) plays each sentence of the row in Chromium and Firefox.

1302 is done. The [README](../README.md#install-on-nixos) says how to install both, and a
[VM check](TESTING.md#nixos-vm-checks) does it with Chromium and Firefox.

1303 is done. [DESIGN.md](DESIGN.md#the-library) describes the screens, and
[GATE.md](GATE.md#1303-the-screens-with-100000-items) has their times. A
[trial](TESTING.md#the-library-in-a-browser) does the work of the row with and without a
connection in Chromium and Firefox.

1304 is done. [DESIGN.md](DESIGN.md#notes) describes the notes and the place for the changes to
decide, and [GATE.md](GATE.md#1304-notes) has their times. A
[trial](TESTING.md#notes-in-a-browser) opens the hostile notes and looks for each saved text after
kills and refusals in Chromium and Firefox. It also decides the refused changes of annotations
that the [reader](DESIGN.md#the-annotations) lists.

1305 is done. [DESIGN.md](DESIGN.md#the-pdf-reader) describes the reader and the form of an
annotation. A [trial](TESTING.md#the-pdf-reader-in-a-browser) plays each sentence of the row in Chromium and
Firefox.

1306 is built except where the server has no route or no answer for it.
[DESIGN.md](DESIGN.md#groups-and-rights) describes it, and a
[trial](TESTING.md#groups-and-roles-in-a-browser) compares the screens and the server with the
permission table in Chromium and Firefox. Task 1322 added the role, the list of the members and
leaving. A person still cannot be invited into a group.

1307 is done. [DESIGN.md](DESIGN.md#identifiers-files-of-references-and-export) describes the
dialogs and what each says when the service or the connection is missing. A
[trial](TESTING.md#identifiers-files-and-export-in-a-browser) plays both sentences of the row in
Chromium and Firefox, and [GATE.md](GATE.md#1307-the-largest-file-of-references) has the time of the
largest file.

### Repairs before the candidate

A review of the code and the tests after 1305 found no fault in the structure of the server and
three weak places in the client, and most of the debt in the tests. The tasks below repair them in
four stages. They come before 1401, because the evidence for the candidate has to hold for the code
that is released. No task here changes what the server answers.

| Task | Stage | Work | Needs | Done when |
| --- | --- | --- | --- | --- |
| 1311 | 1, silent failures | A first install of the service worker that failed is tried again soon | 1301 | A device whose first install failed once starts offline without a reload, in Chromium and Firefox. The reason for the failures of the VM check is written down |
| 1312 | 1 | The log names the cause of each `500` | 1117 | For each kind of management route a test breaks the database under a request and finds the SQLSTATE in the log. The answer stays as [API.md](API.md) has it |
| 1313 | 1 | The places where the client drops an error | 1306, 1307, 1311 | Each one tells the user, tries again, or has a test that shows why nobody has to know |
| 1314 | 2, one job for each part | Split `client/src/host/owner.ts` | 1306, 1307, 1313 | The session, the sync, the files, the room on the disk and the sign-out each hold their own state, and no test of today changed except for its imports |
| 1315 | 2 | The count of bytes for the text of a PDF out of the worker of the reader | 1305 | The worker of the reader has the `Uint8Array` and the `Map` of the browser, and the tests of a hostile PDF hold |
| 1316 | 2 | Questions, texts and words by screen | 1306, 1307 | A new screen adds files and does not edit those of another one. One thing has one name on every screen |
| 1317 | 3, tests and CI | One runner for the browser trials | 1306, 1307 | Every trial uses it, the limits of time are in one place, no trial reads once what it has to wait for, and the trial of the reader opens a picture with 1 GiB behind it within a bound of memory |
| 1318 | 3 | A change runs the checks that read it | 1317 | A comment in one trial rebuilds the checks of that trial alone, the client is built once, a change of one model checks that model alone, and a wait ends when its result is certain. The times before and after are in [TESTING.md](TESTING.md) |
| 1319 | 4, one of each | One class saves what a user types | 1314, 1316 | Fields and notes use it, and the kill and refusal cases of both pass |
| 1320 | 4 | The model server of the client tests against the real server | 1306 | A trace of `integration/tests/traces.rs` without its twin for the model server fails a test |
| 1321 | 4 | The reader and the editor load when they are first opened | 1316 | The script before the sign-in holds neither, its size is in [GATE.md](GATE.md), and both open without a connection on a device that never opened them |

1311 is done. [DESIGN.md](DESIGN.md#starting-offline-and-updating) says when the client installs
the service worker again, and [UPSTREAM.md](UPSTREAM.md#upstream-bugs) has the fault of Firefox that
the VM check met. The page registers the service worker after the first list.
[GATE.md](GATE.md#the-first-list-before-the-service-worker) has the times.

1312 is done. [DESIGN.md](DESIGN.md#the-log) says what the log holds of a `500`, and
[`causes.rs`](TESTING.md#sandbox-integration-tests) cuts the database under each kind of route.

1313 is done. [DESIGN.md](DESIGN.md#what-happens-to-a-failure) says where a failure of the client
goes.

1314 is done. [DESIGN.md](DESIGN.md#one-owner-among-the-tabs) names the parts of the worker.

1315 is done. Both jobs keep one file, because two would store PDF.js twice on each device, 1.8 MB
more. [DESIGN.md](DESIGN.md#files) says what each of them bounds.

1316 is done. [DESIGN.md](DESIGN.md#what-a-screen-reads) says what a new screen adds, and has the
[words](DESIGN.md#words).

1317 is done. [TESTING.md](TESTING.md) describes the runner, its limits of time and what it does with a
click that the page loses. `run.ts` and `slow-upload.ts` go without the stage of the runner, and the
load has its own driver.

1318 is done. [TESTING.md](TESTING.md#what-a-change-runs) says what a change of each file runs, with
the times before and after.

1319 is done. [DESIGN.md](DESIGN.md#what-a-user-types) has the states of a text and what the kinds of text
differ in. A dialog sends what is typed only by its button, and asks before it discards it. At a
sign-out a tab leaves only with the texts that the user accepted.
[DESIGN.md](DESIGN.md#texts-at-a-sign-out) says how the tabs are asked.

1320 is done. [TESTING.md](TESTING.md#the-sync-model-against-the-server) says what holds the two servers
together. `replace` needs no twin, and a twin is found by its title, so a twin whose steps changed still
counts.

1321 is done. [DESIGN.md](DESIGN.md#parts-that-load-later) says what loads late and what a screen does
meanwhile, and [GATE.md](GATE.md) has the sizes and the times.

Tasks of one stage that need nothing from each other run at the same time. 1311,
1312 and 1315 do not wait for 1306 and 1307. The others change files that those two change.

### Decisions of 2026-12-25

The owner decided the points that the tasks before had left open. The
[roadmap](ROADMAP.md#decisions-of-the-owner) lists them. They change what the server
answers, so they come before the candidate as well.

| Task | Work | Needs | Done when |
| --- | --- | --- | --- |
| 1322 | Groups: the role in the list of libraries, the members with their names, leaving, the id of a new group from the client, 5,000 files for a deletion | 1306 | The row of 1306 holds for every role and each pair of rules. One press makes one group when the answer is lost. A group at the limit is deleted on a PostgreSQL with default settings |
| 1323 | Lookup and conversion: what was left out, and a broken file apart from a failing service | 1307 | The preview names each field that was dropped, and each of the two failures has its own line where the translation server tells them apart |
| 1324 | `xotero restored` stops at the bucket of another database, and the bucket is called `xotero` by default | 1119 | A restore with a wrong bucket queues nothing for deletion. The README says what an installation without the setting has to do |
| 1325 | An upload after a delete without an answer | 1207 | The model of the uploads holds with the smaller rule and fails without each part of it, and the refusal ends after 51 seconds without a run of the collector |
| 1326 | Copies and sign-out: a disabled account, the stored copy that stays, a file that is being stored, a device that is not ready | 1205, 1313 | A trial plays each case in Chromium and Firefox, and the two device rules of ADR 1005 hold |
| 1327 | Notes: one change to decide, images below their note, and the line about a deletion in parts | 1304, 1313 | No text that the user saw as saved is lost without a choice, and a note that is deleted for good takes its images |

1322 is done. [API.md](API.md#a-new-group) describes the id of a new group and the
[members](API.md#members-of-a-group), and [DESIGN.md](DESIGN.md#groups-and-rights) how the client uses
them.

1323 is done. [API.md](API.md#items-of-an-answer) says what an answer names as left out. A broken file and a
failing service each have their own line where the translation server tells them apart. Where it does not,
the line names both, and [UPSTREAM.md](UPSTREAM.md#files-that-the-translation-server-fails-on) says when that
can change.

1326 is done. [ADR 1005](adr/1005-accounts-and-devices.md#decision) says what a disabled account and a sign-out do to
the copies, and [DESIGN.md](DESIGN.md#signing-out) what the screens say.

1327 is done. [DESIGN.md](DESIGN.md#changes-to-decide) says what a refused note holds until the user
decides. Below a note the server takes only an image: a file of
another type, a `url`, an annotation below the image and a move of it to another parent are `invalid` with the rule `parent`. The owner
decided this on 2026-12-27, and that a device copies every library of its account.

1324 is done. [DESIGN.md](DESIGN.md#the-mark-in-the-bucket) says who replaces the mark in a bucket. A running
server writes its mark only over the one that it read, so it never undoes a take-over.

1325 is done. [ADR 1004](adr/1004-files-in-the-bucket.md) has the rule.

A record takes no cell past the 10,000 that a purge reads, so one record always fits a purge. The owner decided
on 2026-12-27 that the bound is what a purge reads.

## Phase 4: alpha candidate

| Task | Work | Needs | Done when |
| --- | --- | --- | --- |
| 1401 | Documentation, and the tests of the [security work](ROADMAP.md#security-work) on the candidate | All of phases 1 to 3 | A person installs and restores with the documentation alone, and every security row that is due before alpha has its test. The browser rows of the gate are run again on a laptop with the candidate |
| 1402 | Alpha review | 1401 | Every alpha criterion has evidence on the candidate, and every [condition of the acceptance](ROADMAP.md#conditions-of-the-acceptance) that is due before alpha is closed |
| 1403 | Compare S3 clients, SQLx 0.9 | 1110 | Decided from measurements |
| 1404 | Demo of server and client on one machine | 1301 to 1307 | One command starts everything with made-up data, a person signs in with the account that it prints, and a check runs the same command |
| 1405 | Replay sampled traces of the ticket model against the server | All of phase 1 | The integration check plays traces that another derivation sampled from `spec/tickets.qnt` with the limits of the server, compares the answers and the stored outcomes after each step, and fails for each fault in a list of planted ones |

1403 is done. [GATE.md](GATE.md#1403-the-s3-client-and-sqlx-09) has the measurements and both decisions.

1405 is done. [TESTING.md](TESTING.md#the-ticket-model-against-the-server) describes the replayer, what
its sample has to reach and the planted faults.

1404 is done. The [README](../README.md#try-the-demo) has the command, and
[TESTING.md](TESTING.md#the-demo) says what the check does with it.

## Beta

| Task | Work | Needs |
| --- | --- | --- |
| 1501 | Federated login, accounts without a password, protection of the last way to log in | 1402 |
| 1502 | Load by several users over a long time | 1402 |
| 1503 | Restore across schema versions | A second schema version |
| 1504 | Desktop client | 1402 |
| 1505 | Agent tools that read, with metadata search in the server | 1402 |
| 1506 | Audit trail, and changing the server's own secrets | 1402 |
| 1507 | Citations and bibliographies. Choose a processor first | 1402 |
| 1508 | Import of a library through the Zotero API: notes, files, annotations, trash, with a report of what was lost | 1402 |
| 1509 | Copying items between libraries | 1402 |
| 1510 | Recognizing a PDF in the installation, first by the DOI, arXiv id or ISBN in its text | 1402 |
| 1511 | Other export formats, split view, popups for references | 1402 |
| 1512 | Safari, online. The tabs and the storage are tried in Safari itself | 1402 |
| 1513 | Invitations into a group for accounts that exist | 1402 |

## After beta

| Task | Work |
| --- | --- |
| 1601 | Phones, with a filtered feed if a copy of 100,000 items does not fit one. The rule for a hidden tab is tried in Safari on a phone: the tab in front saves after the handover, and no acknowledged edit is lost |
| 1602 | EPUB and web pages, a PDF file with its annotations |
| 1603 | Public groups, saved searches, ranking of results, repeated import |
| 1604 | Files larger than one signed upload, editing one note together |
| 1605 | A browser extension |
| 1606 | Agent tools that propose changes |
| 1607 | Self-registration, two-factor login, mail, settings for the lock and the default expiry |

## The old code

Task 1110 deleted it, after task 1120.
