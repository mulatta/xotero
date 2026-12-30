# Results of the gate

This file records what the tasks of the [gate](ROADMAP.md#gate-prototype) measured. The
prototypes ran on generated data and are not in the repository. A figure with a range comes
from three runs unless the text says otherwise. Task 1113 ran two rows again on the code of
the server, and [its section](#1113-the-code-of-the-server) holds those results. Task 1118
measured the [memory](#1118-the-memory-of-the-server) again on that code, and task 1403
compared [two of its crates](#1403-the-s3-client-and-sqlx-09).

Two kinds of device were used. The workstation is a Linux machine with many cores, and its
browsers ran without a window. The laptop has an Apple Silicon processor and 16 GB of memory.

## State of the rows

| Row | State | Result |
| --- | --- | --- |
| First load of 100,000 items, 3 minutes | Passed | 33 to 43 seconds in Chrome 158 on the laptop. 35, 37 and 110 seconds in Firefox 162 |
| Opening the list after that, 1 second | Passed | 0.49 to 0.65 seconds in Chrome, 0.53 to 0.63 seconds in Firefox |
| Memory that the client adds, 1 GB | Passed | 0.30 to 0.39 GB in Chrome, 0.14 to 0.29 GB in Firefox, at the peak of the load |
| Stored bytes, 2 GB | Passed | 0.5 GB |
| A start without "Remember this device", 10,000 items, 30 seconds | Passed | 3.0 to 3.8 seconds in Chromium 156 and 3.4 to 3.9 seconds in Firefox 157, with the client of [task 1205](#1205-the-start-without-a-stored-copy) on the workstation. Not run on the laptop |
| The same copies on one phone | Done, a hint | One run on an iPhone in Firefox: first load 28 seconds, list 0.44 seconds, 0.5 GB stored. The browser did not grant persistent storage |
| A full disk and refused persistent storage | Passed | Failed edits were reported as failed and the reported ones were kept, in Chromium and in Firefox. A refusal passed in Firefox |
| Annotations on PDF.js | Passed | See below, and [again on the client](#1305-the-reader-of-the-client) |
| The worst request, page and search, 128 MiB each | Passed | 53 MiB for a request, 18 MiB for a page, 65 MiB for the text of a file |
| Eight accounts at once, 1.5 GiB | Passed | 1,404 MiB at the peak, 1,327 to 1,448 in five runs. See below for what it needs |
| 100 commands in one request, 95 percent under 200 ms | Passed | 6.3 ms with one client, 25 ms with four clients on one library |
| Database size, 5 times the values | Passed | 3.8 times after the load |
| Faults | Passed | No edit lost of 22,058 in 20 runs, and equal copies at the end of each |

The run of 110 seconds in Firefox is not explained. Calls between JavaScript and WebAssembly
are suspected. A real client inserts a page in one call, which the prototype did not.

Memory is the memory of all processes of the browser at the peak of the load, less the
same before the load. The owner chose this meaning, because the whole browser depends on
what else is open.

## 1102: the local database

The owner chose SQLite in WebAssembly on the origin private file system through the pool
of synchronous access handles, one row for each cell, and one tab that owns the database.

Measured on the workstation with 100,000 items:

| Store | First load, Chromium 156 | List, Chromium | First load, Firefox 157 | List, Firefox |
| --- | --- | --- | --- | --- |
| The choice | 38 s | 0.33 s | 43 s | 0.65 s |
| TanStack DB with SQLite persistence | 66 to 67 s | 3.7 to 3.9 s | 250 to 253 s | 6.4 to 6.8 s |
| IndexedDB, one entry for each cell | 139 to 146 s | 1.06 to 1.46 s | 96 to 97 s | 0.27 s |
| SQLite that locks through web locks | 52 to 53 s | Not measured | Not finished in 10 minutes | Not measured |

IndexedDB added about 1.3 GB of memory in Firefox. PGlite was rejected without a
measurement, as [ADR 1007](adr/1007-web-and-desktop-client.md#alternatives) says.

Edits that were reported as saved:

- The browser was killed ten times in each of Chromium and Firefox during edits. No
  reported edit was missing afterwards.
- With a full disk in Chromium the failed edits were reported as failed, and the reported
  ones were kept. Firefox ran with its profile on a file system of 220 MB. In each of three runs
  the store refused after 62 MiB more, 470 of 500 edits were reported as failed, and the
  30 reported ones were there after a restart.
- Firefox was killed ten times after it had refused persistent storage. None of 605
  reported edits was missing.
- Three tabs edited while the owning tab was closed ten times. None of 5,253 reported
  edits was missing in Chromium and none of 2,707 in Firefox. The next tab took over in at
  most 0.05 seconds in Chromium and 0.24 seconds in Firefox.

On an iPhone with Firefox, which runs on WebKit there, one run each:

- The phone stopped the owning tab when a second tab hid it. For 150 seconds the tab in
  front could save nothing. No reported edit was lost.
- When a hidden tab gives up the lock at once, the tab in front owned the database within
  0.3 seconds each time. None of 25,857 reported edits was missing.
- While the browser was in the background, no tab could write.

The copy of 100,000 items was loaded on the same phone once. The first load took 28
seconds, of which 15 were the download and 12 the writing. The list opened again in 0.44
seconds. The copy took 0.5 GB of a quota of 41 GB, and the browser did not grant persistent
storage. Memory was not measured.

Not covered: Safari itself, and tabs of an old and a new version of the client together. Task 1202 decided that a hidden tab
on a computer [keeps the lock](DESIGN.md#one-owner-among-the-tabs) until a visible tab asks.

## 1103: annotations on PDF.js

Highlight, underline, note, text, image area and ink kept their place on three PDFs at three
zoom levels and four rotations after a reload, in Chromium 156 and Firefox 157 on the
workstation. Seventeen text annotations made by Zotero's reader differed by at most
0.0005 points across and 1.8 points down. A highlight across two pages works. The content
security policy reported no violation.

The text layer that PDF.js draws is off by up to 8 points inside a line, and a selection in
a rotated page starts at the beginning of the document in Firefox. The trial therefore takes
the position of each glyph from the operator list of PDF.js. That is not a stable interface,
so the version of PDF.js is pinned and the trial runs again at each update.

Not covered: vertical text and text from right to left, scans without text, touch, changing
and deleting an annotation, and storing them in the local database. The trial of
[task 1305](#1305-the-reader-of-the-client) covers all of these.

## 1104 and 1105: the models

[ADR 1002](adr/1002-commands-and-change-feed.md#verification) and
[ADR 1004](adr/1004-files-in-the-bucket.md#consequences) say what the models cover. They
found four gaps in the plan, which the documents now close:

- A command that builds on one that was put aside goes aside with it.
- An edit whose base is a command that was replaced or put aside is a conflict on the
  device at once.
- A late answer for a purged record brings no value back.
- A restore into the same bucket waits until the last signed form has expired and its
  upload has ended. Otherwise an object could stay in the bucket for ever. Task 1207 found
  that nothing ends such an upload, so the collector now
  [looks for the object](DESIGN.md#objects-that-arrive-late).

The check of the models takes 24 minutes on the workstation, and 25 minutes after task
1120 extended them.

## 1107: the server

A throwaway server in Rust with axum and PostgreSQL 16 stored the generated library of
100,000 items, which has 2.87 million cells. All figures are from the workstation, with
the client, the server and the database on one machine. Files, sessions and permissions
are not in it yet.

One row for each cell, as the plan has it, against one row for each record:

| Figure | A row for each cell | A row for each record |
| --- | --- | --- |
| 95th percentile of a request of 100 commands, one client | 6.3 ms, 6.0 to 6.4 | 11.9 ms, 11.1 to 12.5 |
| The same with four clients on one library | 25 ms, 24 to 26 | 47 ms, 47 to 48 |
| Size after the load, against the decoded values | 3.8 times | 2.1 times |

Each figure is the median of five runs of 300 requests, with the two forms in turn. No
request failed, every outcome was `applied`, and the stored cells held what was sent.
PostgreSQL bounds the time, and the server's own work is a tenth of a millisecond. With
several clients the wait for the lock of the library row is most of it, so the time grows
with the number of requests that write to one library at once.

Memory of the server with the limits of [API.md](API.md#limits) in force, one
request at a time, five runs each:

| Work | Worst shape found | Memory in use | Resident memory |
| --- | --- | --- | --- |
| A request of commands | A body of 16 MiB that is two notes written in escapes of six bytes | 53 MiB | 56 MiB |
| A page of changes | One entry of 2 MiB that takes 12 MiB encoded | 18 MiB | 26 MiB |
| A search | 1,000 results | 0.2 MiB | 7 MiB |
| The text of a file | 16 MiB | 65 MiB | 90 MiB |

Nine shapes of a request were tried. 20,000 cells of one byte took 8 MiB. A shape counted
only when the server applied it.

Eight accounts sent their worst request and read their worst page for 30 seconds, with a
total of 1.5 GiB and a fixed reserve for each kind of work. Resident memory peaked at
1,404 MiB with a library for each account and at 1,304 MiB with one library for all. No
request failed.

The total needs two things that the plan does not name yet:

- With the allocator of the C library as it comes, resident memory reached 1,683 MiB with
  16 accounts and 1,986 MiB with 32, above the total, although the reserves stayed within
  it. The allocator kept freed memory. With its threshold for large blocks fixed, 32
  accounts peaked at 1,047 MiB. Each of these is one run.
- A database connection keeps its buffers after a large request, up to 44 MiB. That memory
  outlives the reserve of the request.

A second round tried four allocators and four ways to treat the buffers under 8, 16 and 32
accounts. The best was the allocator of the C library with its threshold for large blocks
fixed, and values of 256 KiB and more sent by `COPY`:

| Accounts | Resident memory before | With both changes |
| --- | --- | --- |
| 8 | 1,384 MiB, 1,375 to 1,491 | 246 MiB, 244 to 252 |
| 16 | 1,753 MiB, 1,601 to 1,882 | 451 MiB, 448 to 456 |
| 32 | 1,765 MiB, 1,670 to 1,851 | 713 MiB, 707 to 720 |

Each figure is the median of five runs of 30 seconds. With 32 accounts the server then held
30 MiB half a minute after the load and no longer 1,415 MiB, no request waited for a
reserve, and the request of 100 commands took as long as before. jemalloc peaked at
1,366 MiB and mimalloc at 1,742 MiB. With a total set to the reserves and 32 MiB more, 32
accounts peaked at 536 MiB under a total of 800 MiB in five runs.
Runs of hours and the driver of the real server were not measured here.
[Task 1118](#1118-the-memory-of-the-server) did that, and
[ADR 1006](adr/1006-admission-and-memory.md#settled-by-task-1118) has the rule.

What the documents do not limit yet, with the values that the prototype used: the text of
a file (4 MiB, because the database needs about 21 times the text to index it), the
results of a search (1,000), and the length of a field or tag name (1,024 bytes, because
the index refuses names near 2.7 KiB). PostgreSQL also refuses the index of a text with
more than about 1 MiB of distinct words. Task 1114 measured the index again and set the
text to 1 MiB, see [below](#1114-the-index-of-the-text-of-a-file).

After 600,000 more commands and a vacuum, the cells with their indexes took 4.5 times the
values they then held. The row above is measured after the load. The table of outcomes
grows by 13 MB for 100,000 commands. Reading the whole library through the feed took
about 4 seconds.

## 1108: faults

The sync code of the client was written as [API.md](API.md#the-outbox)
has it and ran in Chromium 156 and Firefox 157 against the server of task 1107, on the
workstation. Two devices with two tabs each edited the same 20 cells for 90 seconds. A
proxy between them dropped requests and answers, sent requests twice, delayed answers
past later ones and answered with errors. Each run killed the server four times, the
database three times and a browser four times, closed eight tabs and handed the database
over six times. Then the faults stopped.

Every edit was recorded when the client reported it as saved. At the end each had to be
applied on the server, replaced by a later edit of its device, or kept with its text as
refused or put aside.

| | Edits |
| --- | --- |
| Reported as saved, 10 seeds in each browser | 22,058 |
| Applied | 7,828 |
| Replaced by a later edit of the device | 7,802 |
| Refused on the device, text kept | 2,486 |
| Refused by the server, text kept | 3,815 |
| Put aside, text kept | 127 |
| Lost | 0 |

In all 20 runs both devices held the cells of the server at the end, no command was
applied twice, no write had a base that it had not seen, and the local databases were
sound. The copies were equal within 6.3 seconds after the faults stopped.

The check can fail. Each of four rules was broken in three seeds for each browser, and
every one of those runs failed: an outbox that is emptied at sending lost 268 edits, a
server that forgets outcomes decided 696 commands twice, a cursor that moves without its
page left unequal copies, and a server without the base check let 815 edits be overwritten
unseen.

The trial found one gap. A sound command that meets `500` three times alone is put aside
and stayed there, although the server was only ill. With `500` on a quarter of the
requests, four of six runs ended with edits listed as put aside that the server had
applied. The documents now say that such a command is sent again alone at an interval. The
same six seeds then left none aside. The trial also showed that an `applied` for an equal
value has to carry the version of the cell, or the next edit of that cell is a conflict
for no reason: 403 of the 3,815 conflicts were of that kind.

Not covered: a new epoch, files, purges, permissions, creations by clients, notes above
64 KiB, more than two devices, and phones. The code of the client met a new epoch, purges,
creations, large notes and three devices in [1206](#1206-a-restore-and-an-update).

## 1206: a restore and an update

This is a result of the client itself and not of a prototype. Three devices edited one library in
Chromium and in Firefox while the server was restored from a backup and then asked for a newer
client. [TESTING.md](TESTING.md#the-client-across-a-restore-and-an-update) has the course of a run. Each browser
played six seeds, one run for each, on the workstation.

| | Chromium | Firefox |
| --- | --- | --- |
| Reported as saved | 5,161 | 6,120 |
| Applied | 1,336 | 1,617 |
| Acknowledged after the backup and lost with it | 430 | 409 |
| Replaced by a later edit of the device | 1,526 | 2,047 |
| Refused by the server, text kept | 624 | 667 |
| Refused on the device, text kept | 298 | 311 |
| Dismissed by the user | 947 | 1,069 |
| Lost in another way | 0 | 0 |
| Sent in the old epoch and again in the new one | 384 | 372 |

The last row counts edits that the rows above it hold too. In all 12 runs the copies equalled the server at
the end. Before the update the outbox of the devices held 901 edits. 48 answers
of the old epoch arrived late: 12 while the server was away, 20 at a device that knew that its client was
too old, and 16 at a device that already worked in the new epoch. 36 kills of a browser fell into a
migration before its commit.

The copies were equal 6 to 31 seconds after the faults stopped. A device hears of a change of another
one from the list of the libraries, and it asks for the list every 30 seconds. That limits this time, not the server.

A server that kept its old epoch after the restore was found in both runs that played it.

Not covered: files, which the [trial](TESTING.md#the-client-across-a-restore-and-an-update) has
attached since then, two restores in a row, and phones.

### A chosen file on a busy disk

The check `client-restore-firefox` failed in four builds with `attach took more than 30000 ms`
while other builds wrote to the disk of the workstation. Every other rule held. `attach`
answers once the bytes and a row are on the disk, and the time went to the syncs of the disk.
No step waited for a lock.

One device chose one file of 100 KB at a time, with nothing else at work, in Firefox 157 and
Chromium 156. The profile of the browser was in memory, and a preloaded library made each
`fsync` of the browser wait first. Each figure is the median of ten files with its range.

| Each `fsync` waits | A file in Firefox | A file in Chromium | An edit in Firefox |
| --- | --- | --- | --- |
| 0 ms | 27 ms, 23 to 30 | 21 ms, 14 to 34 | 12 ms, 10 to 18 |
| 25 ms | 531 ms, 528 to 534 | Not run | Not run |
| 100 ms | 2,036 ms, 2,029 to 2,555 | 522 ms, 519 to 623 | 732 ms, 417 to 1,017 |

A file costs about 20 syncs in Firefox and 5 in Chromium. The process of Firefox that owns the
files called `fsync` 15 times for each file, in five groups for `metadata.sqlite`, its journal and
their folder. These are the records that Firefox keeps of the files of an origin. Making the file
took one group, opening it for writing two and closing it two. The bytes took one more sync and
the commit of the row about four, by their times. Chromium called `fsync` 5 times, each on the
file. On the disk of the workstation, with no other writer, a file took 138 ms, 108 to 368, in
Firefox.

The trial multiplies this time, because the six editors of a device and its sync wait for the
same thread of the browser. These are the files of one run of seeds 2 and 3 in Firefox. Here
every process of the trial waited at each `fsync`.

| Each `fsync` waits | Files | Median of each seed | Longest |
| --- | --- | --- | --- |
| 0 ms, in memory | 390 | 25 and 27 ms | 1.2 s |
| 100 ms, in memory | 89 | 11.9 and 12.7 s | 27.9 s |
| 150 ms, in memory | 93 | 14.9 and 20.6 s | 38.8 s |
| 200 ms, in memory | 76 | 25.3 and 31.0 s | 60.1 s |
| The disk while other builds wrote, two runs | 318 | 2.5 to 4.0 s | 20.0 s |

A start of the client waits for the same syncs, because the tab that takes the database opens
its files first. In the runs above, with 30 such starts in each, the files were open after
50 ms without a wait, 34 to 82. With 100 ms for each `fsync` the median was 3.4 seconds and the
longest start, the first one of a device, 11.1 seconds. With 200 ms these were 6.8 and 22.2
seconds. The trial gives a start 30 seconds, and with 200 ms some starts took longer.

The processor did not limit a file. A run that got four cores for all its processes was no
slower. Linux reported that some task waited for the processor 1 to 2 percent of the time, and
for the disk 12 to 48 percent.

Not measured: a file above 200 KB, a disk that turns, Windows and macOS, a phone, and Safari.

## 1106: SHA-256 in the bucket

The pinned RustFS checks SHA-256 in a signed form.
[ADR 1004](adr/1004-files-in-the-bucket.md#decision) has the details and the decision that
followed.

## 1113: the code of the server

Task 1113 ran again the two rows that its code decides: the time of a request and the size
of the database. The server was the packaged binary with PostgreSQL 16 on the workstation.
The client, the server and the database shared the machine, as in 1107, and PostgreSQL
again had 2 GB of shared buffers and its defaults otherwise. Unlike the prototype, the
server checks a key and the permission on every request. The measuring tool is not in the
repository. A megabyte is a million bytes in this section.

A client sent the generated library of 100,000 items through the route for commands. A
tag and a membership in a collection are commands of their own there, so the load is
851,019 commands in 8,511 requests and the feed has as many entries, where the prototype
had 300,799. The load took 109 to 113 seconds in three runs. The library then holds 2.85
million cells with 214 MB of values. An attachment has only its title until task 1114, and
every record has the cell `purged`.

### Time of a request and of a page

| Figure | Prototype of 1107 | This code |
| --- | --- | --- |
| 95th percentile of a request of 100 commands, one client | 6.3 ms | 8.0 ms, 7.0 to 9.5 |
| The same with four clients on one library | 25 ms | 31 ms, 30 to 35 |
| The same with one client, while each request deletes 1,000 outcomes | Not measured | 10.6 ms, 9.6 to 12.5 |
| 95th percentile of a page of changes | Not measured | 10.1 ms, 9.9 to 10.7 |
| Reading the whole library through the feed | About 4 seconds in 301 pages | 8.9 seconds, 8.7 to 9.7, in 852 pages |

The limit of the row is 200 ms. A run is 300 requests of the shape that 1107 used: 70
edits of a title or an abstract, 20 tags and 10 texts of notes, each with the version of
its cell as the base. A run with the cleanup is 150 requests. A figure for a request is
the median of ten runs, five in each of two sessions that start from the same copy of the
loaded database. A figure for a page is the median of five readings of the whole library.
No request failed, every outcome was `applied` with its numbers in sequence, and the feed
returned each cell as it was sent.

PostgreSQL bounds the time of a request. In a profiled run a request took 6.2 ms at the
median. The statements took 3.1 ms of that, and the flush of the write-ahead log at the
commit took 1.3 ms. A request writes 0.8 MB of log, because it changes about 90 pages for
the first time since a checkpoint and PostgreSQL logs each of them whole. With
`synchronous_commit` off the median fell to 4.3 ms. The server used 1.4 ms of processor
time for a request, where the prototype used a tenth of a millisecond. It parses a body of
74 kB, checks the key and the permission and logs the request. The client used 2 percent
of one processor, and its times were 0.2 ms above the times in the log of the server.
With four clients a request waits for the lock of the library row, as in 1107.

The processor bounds a page. The server used 5.9 ms of it for a page of 1,000 entries and
0.5 MB, and PostgreSQL 3.5 ms.

Two sets of runs were thrown away. The first ran on a copy of the database whose blocks
the file system shared with the original. The first write to such a block allocates it,
so a flush of the log took 5.2 ms, and the request of one client took 16 ms. The second
ran while other work loaded the machine and gave 11 to 13 ms.

In a new database the first requests are slow. During the first 40 seconds of a load the
time of a request rose from 14 ms to about 100 ms, 96 to 106 ms at the worst in three
loads, and then fell to 8 ms. PostgreSQL had planned the two lookups of a request, for the
outcomes and for the cells, while both tables were almost empty, and every connection kept
that plan. It reads all rows of the library and filters them. The plans changed when
autovacuum analyzed the tables for the first time, which it does within a minute. No
request passed the limit of the row. Nothing in the server was changed for it.

### Size

The row of the gate set the size of the database against the values that it holds, and
did not say whether the table of outcomes counts. In 1107 the load went around the
server, so the table of outcomes was empty. Here it holds a row for every command of the
last 91 days. The table below gives both: `cells` alone, as the
figure of 4.5 times in 1107 counted, and the database, which is `cells`, `outcomes` and
`library` with their indexes and TOAST tables. The values are the bytes of every value,
with a text counted as its decoded UTF-8 bytes and any other value as its JSON text.

| State | `cells` with indexes | `outcomes` with indexes | Values | `cells` over values | Database over values |
| --- | --- | --- | --- | --- | --- |
| After the load | 882 MB | 169 MB | 214 MB | 4.13 | 4.92 |
| A million commands later, default autovacuum | 1,545 MB, 1,545 to 1,546 | 280 MB | 378 MB, 374 to 378 | 4.09, 4.09 to 4.13 | 4.84, 4.83 to 4.87 |
| The same with the chosen setting | 1,456 MB, 1,454 to 1,459 | 288 MB | 378 MB, 374 to 378 | 3.86, 3.85 to 3.90 | 4.62, 4.61 to 4.67 |
| On day 90 of that run, default autovacuum | 1,267 MB, 1,262 to 1,268 | 267 MB | 311 MB, 306 to 313 | 4.08, 4.05 to 4.13 | 4.94, 4.90 to 5.00 |
| The same with the chosen setting | 1,192 MB, 1,190 to 1,193 | 267 MB | 311 MB, 306 to 313 | 3.84, 3.81 to 3.89 | 4.70, 4.66 to 4.77 |
| A million commands that only edit, default autovacuum | 1,150 MB, 1,149 to 1,151 | 280 MB, 280 to 283 | 262 MB, 258 to 262 | 4.39, 4.38 to 4.45 | 5.46, 5.45 to 5.54 |
| The same with the chosen setting | 1,077 MB, 1,075 to 1,078 | 286 MB | 262 MB, 258 to 262 | 4.11, 4.11 to 4.17 | 5.20, 5.20 to 5.27 |

Each row is three runs, and the runs after the load use three seeds. The three loads agree
to the megabyte. No command of these runs was refused, and at the end of every run each
cell in the feed had the version that the client held.

A run sends a million commands in 10,000 requests, 11 requests a second, and moves the
time of the library forward by a day after every 55 requests, so it covers 182 days. Of
1,000 commands, 450 edit a field of an item, 100 write the text of a note, 150 set or
clear a tag, a collection or a link, 200 create a record, 50 move a record to the trash or
back, and 50 purge a record without children. Half of the edits go to 2,000 items and six
in ten texts to 500 notes. One text in 200 is between 70 KiB and 1 MiB. At the end the
library holds 500,000 records, of which 50,000 are purged, 4.2 million cells and 81 or 82
notes above 64 KiB with 29 to 33 MB. The runs that only edit send 640 edits of a field,
150 texts and 210 tags in 1,000 commands, and the library keeps its 300,799 records.

Day 90 is the day with the most outcomes. The table then holds those of the load and of
90 days, 1,346,019 rows. With the default settings the database reached 5.00 times its
values in one of the three runs. With the chosen setting it stayed under 4.8 times.

The runs that only edit passed 5 times with either setting, because of the table of
outcomes. There `outcomes` is larger than the values, and `cells` alone is at 4.11 times
them with the setting.

The owner decided on 2026-12-23 that the limit of the row counts `cells` with its
indexes and not `outcomes`. The outcomes follow the commands of the last 91 days and not
the size of the library, and at a steady rate they stop growing, as
[the section on that table](#the-table-of-outcomes-over-91-days) measures. By that count
no run passed 4.5 times the values, so the row holds on this code. The
[roadmap](ROADMAP.md#decisions-the-owner-has-to-make) lists the decision.

Rewritten by `VACUUM FULL`, `cells` and its indexes took 1,237 MB at the end of a run,
3.27 times the values. With the chosen setting the table itself is 4 percent above that
packed size, and with the default 13 percent. The primary key stays about 40 percent above
and the index of the feed 85 percent with either setting, because a vacuum frees entries
in an index page and does not merge pages.

### The table of outcomes over 91 days

A row of `outcomes` takes 199 bytes with its two index entries when the table is packed,
so 100,000 commands take 20 MB. The table grows with the commands of 91 days and not with
the library.

- At 5,500 commands a day in 55 requests the table held 500,500 rows from day 112 on, and
  its size did not change from day 105 to day 182. The cleanup of a request deletes at
  most 1,000 rows and a request adds at most 100, so the cleanup keeps up at any steady
  rate.
- The 851,019 outcomes of the load all fell due on day 91. At 55 requests a day the
  cleanup had deleted them by day 112 and not yet by day 105.
- The files of the table do not shrink. After the load and 182 days the table took 279 to
  288 MB for 499,500 rows, about the size that its 1.35 million rows had on day 90. New
  rows use the space of the deleted ones.
- In three runs that start from a library of 3,000 records, where no load fills the
  table, it took 115 MB for 499,500 rows with the chosen setting and 128 to 129 MB with
  the default. Packed it takes 99 MB. In each of these runs 5 to 12 purges met a child
  that an earlier command of the same request had created, and were a `conflict`.
- While each request deletes 1,000 rows, the request of one client takes 10.6 ms at the
  95th percentile and not 8.0 ms.

### Autovacuum

The baseline migration sets `autovacuum_vacuum_scale_factor` to 0.02 on `cells` and on
`outcomes`, and [DESIGN.md](DESIGN.md#autovacuum-of-cells-and-outcomes) says why. The
runs with the chosen setting used a database that this migration made.

Autovacuum ran in every run. The counts are for one run of a million commands, and the
three seeds agree.

| Table | Default | Chosen setting |
| --- | --- | --- |
| `cells` | 1 run, 40 seconds, 1.2 GB of write-ahead log | 8 runs, 204 to 208 seconds, 5.3 GB of write-ahead log |
| The TOAST table of `cells` | 13 or 14 runs | 15 or 16 runs |
| `outcomes` | 6 runs | 10 runs |

The seconds and the volume of the default come from one of its three runs, whose log was
kept.

Before the choice, 0.05 was tried in one run and 0.02 in three, on both tables and on the
TOAST table of `cells`. `cells` with its indexes took 1,493 MB with 0.05 and 1,450 to
1,452 MB with 0.02. The TOAST table took 20 to 28 MB whatever its setting, so it keeps
the default.

A run compresses 182 days into 15 minutes. Autovacuum wakes once a minute and slows
itself down, so it had 15 chances for a million commands. A deployment gives it more
chances for the same work, and there the threshold decides how many dead rows a table
holds, not the pace.

Not covered: files, which task 1114 adds, more than one library in the database, a run in
real time or over hours, another disk or a database on another machine, and rebuilding the
indexes. A flush of the log takes 1.3 ms on the disk of the workstation.

## 1114: the index of the text of a file

Task 1114 measured the statement that indexes the text of a file and the statement that
searches it, so that the limit of the text can be set. A tool sent both statements to
PostgreSQL 16.15 through sqlx 0.8.6, the driver of the server, with the text as a bound
parameter and a statement timeout of 30 seconds on the connection. No server was in the
path. The table was `file_text` with its primary key and its GIN index, without the check
on the digest and without the foreign key to `files`. PostgreSQL had 2 GB of shared buffers
and its defaults otherwise, in a cluster with the encoding UTF8 and the locale `C.UTF-8`.
The client and the database shared the workstation. Builds of other users and tests of this
project ran there during the first session, and almost nothing else during the second. The
measuring tool is not in the repository. Sizes are binary in this section, so a KiB is
1,024 bytes.

Every text is generated from a seed:

- Prose draws words of 2 to 10 letters from a vocabulary of 4,096 words by rank, with
  commas, periods and line ends. Hangul prose does the same with words of 1 to 4 syllables.
- `a b c` is one letter and a space. `ab-cd-ef`, `a-b-c` and `a~b~c` have no space.
- "No spaces" is letters and digits and nothing else.
- "Most distinct words that fit" is 126,968 distinct words of 4 letters, repeated in the
  same order. By the rule under "What PostgreSQL refuses" the index takes 8 more for such
  a text.
- The two shapes of distinct words never repeat a word.

### Time and memory of an insert

The time of the insert as the client sees it, in milliseconds:

| Shape | 64 KiB | 256 KiB | 1 MiB | 2 MiB | 4 MiB | 8 MiB | 16 MiB |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Prose | 9, 9 to 11 | 24, 22 to 30 | 89, 80 to 120 | 171, 153 to 183 | 346, 310 to 484 | 691, 655 to 944 | 1,476, 1,387 to 1,730 |
| Hangul prose | 8, 7 to 9 | 21, 18 to 30 | 65, 57 to 69 | 120, 109 to 133 | 228, 215 to 265 | 496, 453 to 559 | 1,065, 985 to 1,525 |
| No spaces | 4, 4 to 12 | 11, 8 to 14 | 36, 33 to 46 | 68, 63 to 75 | 127, 121 to 139 | 252, 240 to 269 | 509, 489 to 536 |
| `a b c` | 16, 14 to 19 | 49, 43 to 52 | 182, 164 to 212 | 369, 330 to 852 | 752, 715 to 898 | 1,571, 1,520 to 2,864 | 3,249, 3,068 to 3,586 |
| `ab-cd-ef` | 17, 14 to 24 | 51, 47 to 56 | 185, 178 to 219 | 376, 353 to 436 | 786, 746 to 997 | 1,727, 1,603 to 2,491 | 3,534, 3,390 to 4,334 |
| `a-b-c` | 20, 18 to 25 | 63, 57 to 79 | 213, 206 to 256 | 427, 411 to 505 | 904, 871 to 1,078 | 1,883, 1,824 to 2,107 | 3,840, 3,717 to 4,403 |
| `a~b~c` | 18, 16 to 20 | 55, 45 to 65 | 220, 201 to 271 | 423, 397 to 507 | 857, 820 to 1,470 | 1,759, 1,697 to 2,018 | 3,571, 3,415 to 3,963 |
| Most distinct words that fit | 14, 11 to 17 | 51, 44 to 72 | 161, 139 to 184 | 289, 276 to 334 | 557, 508 to 968 | 1,182, 1,077 to 1,601 | 2,409, 2,268 to 3,606 |
| Distinct words of 5 letters | 11, 10 to 12 | 39, 32 to 52 | Refused in 106, 95 to 137 | Refused in 219, 195 to 250 | Refused in 463, 435 to 570 | Refused in 1,009, 950 to 1,261 | Refused in 2,245, 1,954 to 2,542 |
| Distinct words of 32 letters | 5, 4 to 8 | 17, 14 to 20 | Refused in 43, 37 to 59 | Refused in 85, 80 to 89 | Refused in 163, 146 to 187 | Refused in 332, 314 to 381 | Refused in 712, 651 to 817 |

The peak of the resident memory of the backend above its idle size, in MiB:

| Shape | 64 KiB | 256 KiB | 1 MiB | 2 MiB | 4 MiB | 8 MiB | 16 MiB |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Prose | 2.7 | 5.3 | 18.8 | 37.7 | 75.5 | 151.0 | 302.0 |
| Hangul prose | 2.6 | 4.1 | 12.1 | 24.3 | 48.6 | 97.1 | 194.2 |
| No spaces | 1.1 | 2.6 | 8.0 | 16.0 | 32.0 | 64.0 | 128.0 |
| `a b c` | 3.2 | 8.7 | 35.0 | 70.0 | 139.9 | 279.9 | 560.0 |
| `ab-cd-ef` | 4.9 | 13.1 | 52.3 | 104.7 | 209.4 | 418.7 | 837.4 |
| `a-b-c` | 5.7 | 17.8 | 71.0 | 142.1 | 284.1 | 568.0 | 1,136 |
| `a~b~c` | 5.9 | 18.8 | 75.0 | 150.0 | 300.1 | 600.0 | 1,200 |
| Most distinct words that fit | 4.9 | 10.0 | 22.9 | 45.9 | 92.0 | 183.9 | 367.9 |
| Distinct words of 5 letters | 4.3 | 9.8 | 20.2 | 40.6 | 81.3 | 162.6 | 325.3 |
| Distinct words of 32 letters | 3.2 | 7.8 | 16.2 | 32.4 | 64.7 | 129.6 | 259.3 |

Each figure is the median of ten runs, five in each of the two sessions, and a time has
its range after it. From 1 MiB up the ten runs of a memory figure agree within 0.3 MiB,
and below 1 MiB within 2.1 MiB. A run opens a connection, runs the statement once with a
text of four words, and then times one execution with the generated text. The pending
list of the index is empty when the run starts. Every stored run left a row with the
digest that the run sent, and every refused run left no row. An idle backend held 21.8
MiB, 21.5 to 32.9 over the 1,400 runs.

One processor bounds the time. At 4 MiB the backend was on a processor for 96.7 to 99.1
percent of the insert in each of the ten shapes, and it waited for a processor for 0.05 ms
at the median and 6.6 ms at the most. An insert of prose wrote 167 KiB of write-ahead log.
In a profiled insert of 4 MiB of prose, the sort of the words took 44 percent of the
processor time, the parser 29 percent, the dictionary with its change of case 11 percent
and the allocator 6 percent. With the most distinct words the sort took 64 percent. For
prose, `a~b~c` and the most distinct words, the second session was 10 to 20 percent faster
than the first at 1, 4 and 16 MiB, so the load of the machine is in the ranges.

The memory grows in proportion to the text. A MiB of text costs 18.9 MiB for prose, 12.1
for Hangul prose, 8.0 without spaces, 35.0 for `a b c`, 52.3 for `ab-cd-ef`, 71.0 for
`a-b-c` and 75.0 for `a~b~c`. The parser bounds it. In a profile of the page faults of 4
MiB of prose, 27 percent of the new pages were first written by the list of words of the
parser, 25 percent by copies, 21 percent by the allocation of each word, and 26 percent by
the conversion of the text to wide characters and back. For `a-b-c` the parser itself
wrote 27 percent, because it keeps a position for each hyphen. Of the 427 patterns of separators
in the screen below, `a~b~c` and its forms with digits used the most memory at 64 KiB
among those whose time grows in proportion. `1-2-3` and `1~2~3` reached the same 75.0 MiB
at 1 MiB and 300 MiB at 4 MiB in five runs each.

A refused text costs what an indexed one costs, because PostgreSQL counts the words after
it has parsed and sorted them. After a refusal the backend kept its memory until its next
statement: 298 MiB, 292 to 302, after 16 MiB of distinct words of 5 letters, and 0.7 MiB
after one more statement, in five runs. After a stored text of 16 MiB of prose it kept
26.7 MiB, 26.6 to 26.9, and kept them after the next statement.

In a table of 100,000 texts the insert was no slower than in the table of 1,000: 1 MiB of
prose took 79 ms, 78 to 85, and 4 MiB took 319 ms, 317 to 329, in five runs each, against
83 and 320 ms in the second session.

In a cluster of the locale `C`, as the integration tests make it, 4 MiB of prose took 254
ms, 249 to 258, and 60.0 MiB, and `a~b~c` took 284 MiB. In `en_US.UTF-8` the figures were
those of `C.UTF-8`: 333 ms, 323 to 334, and 75.4 MiB. Each is five runs.

### Words joined by underscores

For one family of texts the time grows with the square of the size. `a_b_c` is one letter
and an underscore, with no space:

| Size | `a_b_c` | `a-b.c-d.` |
| --- | --- | --- |
| 4 KiB | 100 ms, 98 to 109 | 53 ms, 47 to 57 |
| 8 KiB | 367 ms, 357 to 402 | 187 ms, 179 to 196 |
| 16 KiB | 1,458 ms, 1,403 to 1,474 | 716 ms, 659 to 735 |
| 32 KiB | 5,668 ms, 5,545 to 5,888 | 2,746 ms, 2,718 to 2,800 |
| 64 KiB | 22,524 ms, 22,413 to 23,689 | 11,040 ms, 10,828 to 11,601 |
| 128 KiB | Cancelled after 30,002 ms | Cancelled after 30,002 ms |

Each figure is five runs. Up to 64 KiB every run stored its row. At 128 KiB every run
ended with SQLSTATE `57014`, `canceling statement due to statement timeout`, 1 to 2 ms
after the 30 seconds, and stored nothing. The parser bounds the time: in a profiled insert
of 32 KiB it and its tests of a character took 86 percent of the processor time and the
allocator the rest. The memory stayed under 7 MiB.

The time follows the length of a run of joined words, not the size of the text. A text of
1 MiB made of such runs with a space between them took 270 ms, 267 to 317, with runs of 15
bytes, 554 ms, 539 to 571, with 63 bytes, 1,681 ms, 1,604 to 1,707, with 255 bytes and
5,925 ms, 5,731 to 6,125, with 1,023 bytes, in five runs each. The same text with spaces
for the underscores took 182 ms.

A screen ran 427 patterns of one or two separators once at 16 KiB and once at 64 KiB.
Eight of them took 15.1 to 16.7 times as long for four times the text: a letter or a digit
with an underscore, and a hyphen that alternates with an underscore, with a period or
with digits. Every other pattern took at most 5.1 times as long and at most 31 ms at 64
KiB. The quadratic shapes cost the same in the locales `C` and `en_US.UTF-8`: 1,429 and
1,378 ms at 16 KiB.

### The limit and the deadline

The text of a file is at most 1 MiB, and the statement that indexes it gets 5 seconds.

- Memory sets the limit. The worst shape found stays under 128 MiB above the idle size at
  1 MiB, with 75.0 MiB, and passes it at 2 MiB, with 150.0 MiB. 128 MiB is the figure of
  the row for the worst request of the server, taken here for a backend of PostgreSQL too.
  Prose alone would stay under it at 4 MiB, with 75.5 MiB, and pass it at 8 MiB.
- Time does not set the limit for the shapes whose time grows in proportion to the size.
  The slowest take 220 ms at 1 MiB and 3,840 ms at 16 MiB.
- No limit on the size bounds the time of words joined by underscores. They stay under 3
  seconds at 16 KiB and pass 5 seconds at 32 KiB. With the timeout of the pool alone, the
  statement would end from about 74 KiB on, after 30 seconds on one processor, and the
  server would answer `503`, which asks the client to send the text again.
- So the route sets a timeout of its own for this statement and answers `422` with
  `text_too_slow` when it ends the statement. 5 seconds is seven times the slowest insert
  of 1 MiB whose time grows in proportion, the 0.7 seconds of an insert that merges the
  pending list. It lets a text of 1 MiB with runs of 255 bytes pass, and refuses one with
  runs of 1,023 bytes. A machine that is three times as slow refuses the first too.

### Through the server

The route was then measured once, with the limit and the deadline in the code. A test
client sent a text of 1,048,576 bytes to `PUT …/text` of a debug build of the server, five
times for each shape, in the PostgreSQL of the integration tests, which has the locale `C`
and its default settings. The machine had a load average of 3 to 7.

| Shape | Answer | Time of the request |
| --- | --- | --- |
| Prose | `204` | 73 ms, 70 to 78 |
| `a b c` | `204` | 132 ms, 131 to 135 |
| `a-b-c` | `204` | 168 ms, 166 to 182 |
| `a~b~c` | `204` | 161 ms, 156 to 173 |
| Most distinct words that fit | `204` | 110 ms, 106 to 414 |
| Distinct words of 4 letters | `422`, `too_many_words` | 91 ms, 89 to 93 |
| Runs of 255 bytes of `a_a_a` | `204` | 1,476 ms, 1,474 to 1,485 |

The two runs of 404 and 414 ms merged the pending list. The server held 22.6 MiB of
resident memory before the first request and 24.8 MiB at its peak over the 35 requests, so
the text adds 2.2 MiB to the server and PostgreSQL bounds the request. A test of the
repository sends 1 MiB of `a_a_a` in one run and gets `422` with `text_too_slow` after 5
seconds, with the earlier text of the attachment still found.

### What PostgreSQL refuses

PostgreSQL refuses a text when its distinct words, each rounded up to an even number of
bytes with 4 bytes added, pass 1,048,575 bytes:

| Bytes of a word | Largest number of distinct words stored | Smallest number refused | Bytes of the refused text |
| --- | --- | --- | --- |
| 4 | 131,071 | 131,072 | 655,359 |
| 8 | 87,381 | 87,382 | 786,437 |
| 16 | 52,428 | 52,429 | 891,292 |

A search by halves found each pair, and five more runs at each side of it gave the same
outcome. The refusal is SQLSTATE `54000` with the message
`string is too long for tsvector (1048576 bytes, max 1048575 bytes)`, where the first
number is the count for the text. No row was stored after a refusal. A row that held a
text before kept its digest and its words, in five runs for each length, and the
connection ran its next statement. The largest value stored takes 1,572,860 bytes.

A word of 2,046 bytes is indexed. A word of 2,047 bytes or more is left out with the
notice `word is too long to be indexed`, and the other words of the text are stored. The
count is in bytes: 682 Hangul syllables are indexed and 683 are not. A text without
spaces is therefore stored with no word at all, and no search finds it.

PostgreSQL keeps a position up to 16,383. A phrase whose second word is the 16,384th
word of the text or a later one is not found, and each of its words alone is. That is
about 100 KiB of prose.

### Size of the row and of the index

| Text | Distinct words | Bytes of the value | Growth of the index | Merge of the pending list |
| --- | --- | --- | --- | --- |
| 64 KiB of prose | 1,947 | 40,225 | 0 | 12.4 ms, 10.2 to 13.4 |
| 1 MiB of prose | 4,085 | 86,264 | 0 | 20.8 ms, 17.5 to 23.9 |
| 16 MiB of prose | 4,097 | 86,489 | 0 | 21.5 ms, 17.0 to 24.6 |
| 1 MiB of Hangul prose | 4,070 | 91,972 | 0 | 6.4 ms, 5.2 to 7.9 |
| 256 KiB of distinct words of 5 letters | 43,691 | 611,680 | 1,304 KiB, 0 to 1,608 | 72.9 ms, 52.5 to 86.4 |
| 256 KiB of distinct words of 32 letters | 7,944 | 317,762 | 272 KiB, 112 to 448 | 21.1 ms, 15.0 to 29.5 |
| 1 MiB of the most distinct words that fit | 126,968 | 1,556,386 | 1,804 KiB, 1,608 to 5,696 | 216 ms, 172 to 236 |
| `a~b~c`, any size | 27 | 13,486 | 0 | 0.2 ms |

Each row is ten runs. The value of prose stops growing near 2 MiB, when every word of
the vocabulary has occurred and the positions have reached 16,383. The row stores the
value as it is. With the most distinct words at 1 MiB and more it stored the value
compressed to 1.00 to 1.05 MiB in 46 of 100 runs. The files of the table grew by at most
96 KiB for prose and 1,584 KiB for the most distinct words, and by less when a run used
the space of an earlier row. The index grows with the words that it does not hold yet, so
prose added no page.

The load for the search brought the table from 1,000 to 100,000 texts of 48 KiB of prose,
4.6 GiB of text in all, through 8 connections in 100 seconds. The table then took 3,343
MiB, of which 3,329 MiB are the values, the GIN index 373 MiB and the primary key 8 MiB.
That is one run.

### The pending list of the index

An insert appends its words to the pending list of the GIN index, and the figures above
leave the merge of that list out. The merge is the last column of the table above. One
processor bounds it, with the backend on a processor for 99 percent of the merge, and it
wrote 2.2 MiB of write-ahead log for prose and 12.0 MiB for the most distinct words at the
median of the second session.

When the list passes 4 MB, the insert that passes it merges the list itself. In 200
inserts of 64 KiB of prose with nothing else emptying the list, 198 took 8.3 ms, 6.5 to
21.1, and the two that merged a list of 510 pages took 68 and 85 ms. In 20 inserts of 1
MiB of the most distinct words every second one merged: 635 ms, 608 to 703, against 180
ms, 146 to 198, ten runs each.

### An insert over a row that holds a text

The statement is an upsert. Writing a second text of the same shape and size to the same
key took the same time and the same memory within the range of the runs: 1 MiB of prose
86 ms, 78 to 118, against 89 ms, and 16 MiB 1,491 ms, 1,385 to 1,683, against 1,476 ms,
with 302.0 MiB in both. Each is ten runs, and every run replaced the digest. The old row
stays in the table until a vacuum.

### Search

| Query | 1,000 texts | 100,000 texts | The library alone, 10,000 texts |
| --- | --- | --- | --- |
| A word that every text has | 0.22 ms, 0.12 to 1.96 | 99 ms, 90 to 119 | 10.2 ms, 6.8 to 14.6 |
| A word that one text has | 0.07 ms, 0.04 to 0.99 | 0.56 ms, 0.48 to 0.83 | 0.11 ms, 0.09 to 0.23 |
| A word that one text of another library has | 0.08 ms, 0.04 to 0.28 | 0.49 ms, 0.45 to 0.93 | 0.09 ms, 0.06 to 0.21 |
| A word that no text has | 0.09 ms, 0.05 to 0.17 | 0.10 ms, 0.09 to 0.19 | 0.10 ms, 0.09 to 0.23 |
| A phrase that every text has | 1.19 ms, 0.57 to 3.46 | 103 ms, 93 to 119 | 10.4 ms, 7.3 to 15.5 |
| A phrase that one text has | 0.11 ms, 0.05 to 2.09 | 0.55 ms, 0.44 to 0.76 | 0.09 ms, 0.07 to 0.40 |
| A phrase of the two most frequent words | 0.91 ms, 0.64 to 2.35 | 103 ms, 94 to 116 | 9.7 ms, 7.1 to 15.6 |
| A phrase of two rare words | 0.19 ms, 0.08 to 0.94 | 60.7 ms, 51.6 to 70.6 | 3.8 ms, 2.5 to 8.2 |
| A phrase that no text has, of two words that every text has | 0.86 ms, 0.56 to 2.10 | 1,428 ms, 1,334 to 1,555 | 102 ms, 94 to 120 |

The texts are 48 KiB of prose in 10 libraries of equal size. A figure is the median of 55
executions: the second to the twelfth on each of five connections. No query failed, and
each returned the rows it should: 1,001 where the library has more matches, else 100, 1
or 0. The last column is a table that holds only the searched library, with the same
indexes. Its runs alternated with runs on the whole table, which gave 105 ms, 0.56 ms and
1,414 ms for the first, second and last row.

The reading of the stored values bounds the search. With 100,000 texts and a word that
PostgreSQL knows to be frequent, the plan is a scan of the table that tests the words of
each row before its library. It read the values of 10,007 rows of all libraries, 80,559
pages, to find 1,001 rows. The phrase that no text has read all 100,000 values, 804,311
pages. The phrase of two rare words got 4,805 candidates of all libraries from the GIN
index and read each value before it looked at the library. A word that one text has went
through the GIN index and the primary key and read one row.

So the filter on the library after the index matters by the number of libraries. With 10
libraries every query that reads values took 10 to 17 times as long as in a table of the
library alone, and a query for one text took 0.56 ms against 0.11 ms.
[An index on the library and the words](#the-index-on-the-library-and-the-words) ends
that.

The first execution on a connection took 134 ms, 132 to 150, for the word that every text
has and 240 ms, 238 to 251, for the phrase of the two most frequent words, in five
connections each. The values of the table take more than the shared buffers, and that
execution read half of its pages from the cache of the kernel. With 1,000 texts a first
execution took 2 to 7 ms. A pending list of 70 pages after the load made no measurable
difference: 104 ms, 95 to 137, against 99 ms.

### The index on the library and the words

The owner decided on 2026-12-23 that the GIN index holds the library before the words.
The library is a `uuid`, which a GIN index takes only with the extension `btree_gin`. The
tool loaded the same 100,000 texts into two clusters with the settings of this section,
one with the index on `words` and one with the index on `(library_id, words)`. Every step
ran on the two clusters in turn, so both saw the same machine. Other work ran on the
workstation all the while, with a load average of 2 to 23.

| Query | Index on the words | Index on the library and the words | The library alone, index on the words |
| --- | --- | --- | --- |
| A word that every text has | 105 ms, 93 to 118 | 1.9 ms, 1.5 to 3.2 | 10.9 ms, 9.0 to 14.0 |
| A word that one text has | 0.55 ms, 0.41 to 0.97 | 0.13 ms, 0.11 to 0.29 | 0.10 ms, 0.07 to 0.19 |
| A word that one text of another library has | 0.50 ms, 0.39 to 0.72 | 0.12 ms, 0.08 to 0.31 | 0.12 ms, 0.08 to 0.37 |
| A word that no text has | 0.10 ms, 0.06 to 0.17 | 0.11 ms, 0.07 to 0.19 | 0.10 ms, 0.06 to 0.26 |
| A phrase that every text has | 106 ms, 87 to 128 | 14.2 ms, 11.8 to 17.0 | 12.4 ms, 9.5 to 14.9 |
| A phrase that one text has | 0.67 ms, 0.53 to 1.04 | 0.12 ms, 0.08 to 0.44 | 0.12 ms, 0.06 to 0.22 |
| A phrase of the two most frequent words | 102 ms, 98 to 133 | 13.6 ms, 10.4 to 18.7 | 11.4 ms, 8.3 to 14.1 |
| A phrase of two rare words | 61.7 ms, 55.0 to 68.8 | 7.4 ms, 3.2 to 10.0 | 6.1 ms, 4.0 to 8.7 |
| A phrase that no text has, of two words that every text has | 1,435 ms, 1,350 to 1,662 | 113 ms, 96 to 129 | 104 ms, 93 to 144 |

A figure is the median of 55 executions, as under Search, after `vacuum analyze`. No
query failed, and each returned the same number of rows on the three tables. With the
index on the library and the words, each of 63 logged executions was a bitmap scan whose
index condition names the library and the words.

The index now returns rows of the searched library alone. For the word that every text
has it returned the 10,000 rows of the library from 57 pages, and the query read 183
pages of the table and no stored value. That is why it is faster than the table of the
library alone, where the plan is still a scan that reads the values of 1,001 rows. A
phrase has to read the stored values to compare positions, and those values bound it. The
phrase that no text has read the 10,000 values of the library, 82,203 pages, against
80,230 pages in the table of the library alone and 804,714 with the index on the words.

The cost on a write:

| | Index on the words | Index on the library and the words |
| --- | --- | --- |
| Load of 99,000 texts through 8 connections | 94, 115 and 110 seconds | 100, 122 and 110 seconds |
| Write-ahead log of that load | 8.05 to 8.10 GiB | 8.49 to 8.55 GiB |
| The GIN index after the load and a vacuum | 373.1 to 374.1 MiB | 374.0 to 374.5 MiB |
| Insert of 48 KiB of prose | 7.2 ms, 6.2 to 9.2 | 7.9 ms, 6.2 to 9.0 |
| Write-ahead log of that insert | 66.3 KiB | 69.3 KiB |
| Pages that the insert adds to the pending list | 5.0 | 5.7 |
| Insert of 1 MiB of prose | 91 ms, 87 to 102 | 83 ms, 82 to 92 |
| Merge of the pending list after the most distinct words that fit | 192 ms, 157 to 220 | 225 ms, 195 to 238 |
| Merge of the pending list after 1 or 4 MiB of prose | 28 ms, 22 to 71 | 27 ms, 22 to 97 |

The loads are three for each index, in the order of the table, and the two clusters took
turns. The insert of 48 KiB is 60 runs for each index with nothing emptying the pending
list, the insert of 1 MiB is five, and each merge is 20: five runs of 1 MiB and of 4
MiB, as a first text and over a row that holds one. Every insert stored the digest that
it sent.

The size of the index changes by less than two loads of the same index differ, because
the library adds ten keys to it. An insert writes 5
percent more write-ahead log and 14 percent more pages of the pending list, since each
entry of the list names its column. The insert of 48 KiB took 0.6 ms more. The ranges
overlap, but a rank-sum test of the 60 runs puts the difference at 4.6 standard
deviations, and the backend was on a processor for 6.4 ms against 6.0. The merge of the
most distinct words took 17 percent more, with the backend on a processor throughout.
The load shows no difference in time: its repeats differ by more than the two indexes
do. The inserts of 1 MiB and of 4 MiB differ by less than their ranges for the three
shapes measured, because the parsing of the text bounds them.

Not measured with this index: a search before `analyze` has run, libraries of unequal
size, and the route of the server. A search still costs what the texts of its own
library cost, so a phrase in a library of 100,000 texts reads 100,000 values.

### What was not measured

- Several inserts or searches at once, through the server or without it. The pool of the
  server bounds how many backends parse a text at once, and each can take the 75 MiB.
- A release build of the server, and the route under the 128 MiB of the row.
- A search with a cold cache. Every search found its pages in the shared buffers or in
  the cache of the kernel.
- Real documents. The vocabulary of the prose has 4,096 words, so the index of a real
  library holds many more words than the one measured.
- The table after months of upserts and vacuums.
- Separators beyond the 427 patterns, which use one or two of 31 characters.
- The callers in the profiles. The machine allows a profile by function only, so each
  share names the function that ran or that first wrote a page.

## 1118: the memory of the server

Task 1118 gave the server one total for its memory and measured what each kind of work
takes from it. [DESIGN.md](DESIGN.md#memory) says how the total works. The figures come from
the [tests of the server](TESTING.md#the-memory-of-the-server) with a release build, PostgreSQL
16.15 and RustFS on a shared machine with 48 processors. Sizes are binary in this section.

### The worst request of each kind

Each request ran alone against a new server on one processor. The figure is the peak of the
resident memory above its size just before the request, in MiB. It is the median of five
runs with its range. The column "Before" is one run of the same request against the server
as it was before this task.

| Kind | Worst shape found | Before | Now | Reserve |
| --- | --- | --- | --- | --- |
| Commands | Notes that fill 16 MiB, 20,000 names, and as many rows to read as a request may | 76.9 | 59.5, 59.3 to 59.7 | 64 |
| Commands | 100 edits of one letter, with a stale base, of notes that take 12 MiB each | 3,111 | 0.1, 0.1 to 0.2 | 64 |
| A page | One creation of 12 MiB with a list of creators after a full page | 41.4 | 21.7, 20.8 to 22.1 | 24 |
| A page | 512 entries of 3 MiB each | 2,248 | 17.8, 14.9 to 17.9 | 24 |
| The text of a note | 2 MiB of control characters, which take 12 MiB | 47.8 | 35.5, 35.3 to 35.6 | 38 |
| A conversion | An answer of 16 MiB with 195,000 creators, and notes of up to 2 MiB in the rest | 307 | 57.8, 57.7 to 57.8 | 72 |
| A lookup | An answer of 1 MiB full of items with a title of one letter | 72.6 | 7.4, 7.3 to 7.6 | 20 |
| An export | 500 items with 50,000 cells of 4 MiB together, and an answer of 16 MiB | 42.8 | 24.9, 24.7 to 25.1 | 28 |
| A password | A login on the page. The hash takes 19 MiB | 18.9 | 19.1, 18.8 to 19.1 | 20 |
| A list | The deletion of a group with 20,000 files | 4.9 | 4.9, 4.6 to 4.9 | 6 |
| A list | The deletion of a group that 83,886 keys name | 11.6 | 0.1 in each run | 6 |
| The text of a file | 1 MiB in a body of stored gzip | Not measured | 3.2, 2.9 to 3.2 | 4 |
| A small request | A key for 728 libraries | Not measured | 0.8 in each run | 2 |
| A search | 1,000 results | Not measured | 0.1, 0.1 to 0.2 | 1 |

64 shapes were tried in all. Copies of the values bound the figures. In the first row the server
holds the values of the request, the arguments of the statement and the message to PostgreSQL,
which are 48 MiB together. The rest is the 20,000 names and the 29,000 rows that it reads.

The reserves of a lookup and of a conversion leave more room than the others. They come from a
parser that held each answer twice. An answer full of bare items and long notes then took 91.9
MiB, more than its 72. The parser now turns each item into its final form when it reads it, and
the reserves stayed. Two such conversions at once with 900 waiting requests peaked at 144 to 145 MiB
under a total of 212 in three runs.

Every limit was doubled alone, one after the other. For 14 of the 34 limits the request then
passed its reserve and the test of its kind failed. The other 20 cost little memory or stay within the
room of their reserve. For those the test failed that compares the limits with [API.md](API.md).

### More accounts than fit

Accounts sent their worst requests at once and each sent the next one when it had its answer.
The mix is a request for commands, a page, a note, an export, a conversion, a lookup, a login, the
list of libraries and a request for commands that the client gives up after 0 to 300 ms. The
server ran on all processors. The resident memory was read every 2 ms.

| Accounts and requests | Total | Run | Peak | Answers | Longest wait and work |
| --- | --- | --- | --- | --- | --- |
| 24, the mix | 256 MiB | An hour | 213 MiB | 17,731 | 31.8 seconds |
| 8, the mix | 140 MiB, the least total | An hour | 130 MiB | 5,127 | 30.4 seconds |
| 16, conversions, lookups and lists of libraries | 140 MiB | An hour | 124 MiB | 17,900 | 17.4 seconds |
| 24, the mix | 512 MiB, the default | An hour | 298 MiB | 53,643 | 24.1 seconds |
| 24, the mix | 512 MiB | Five runs of 30 seconds | 298 MiB, 289 to 307 | 592 to 689 in a run | 4.8 to 5.7 seconds |
| 8, the work of the gate: commands and pages | 512 MiB | Five runs of 30 seconds | 263 MiB, 253 to 270 | 449 to 520 in a run | 0.9 to 1.5 seconds |

Four requests in the first three rows got `503`, three with 256 MiB and one with the least total. Each
waited its full 30 seconds, and the account sent the next one. Every other request got its
answer. The peak of each tenth of an hour did
not grow: with the least total it stayed between 102 and 130 MiB. The server held 16 to 21
MiB a second after each hour. The last three rows are older. They used a server whose conversions
took more memory and which did not close the connection of a slow client.

The reserves bound the peak of the first three rows. The first row stays far below its total,
since the worst moments of the requests rarely meet. One client process made all the
requests, and in the last three rows it bound how many arrived at once. Other work used
the machine during the hours, with a load of 15 to 136 on 48 processors, so the waits are longer and
the answers fewer than on a quiet one.

The same tests ran once for 5 seconds without reserves. The three totals were passed: 189 MiB of
140, 242 MiB of 140 and 292 MiB of 256. The work of the gate stayed at 281 MiB without
reserves, so that row shows that the accounts finish and not that the reserves hold them.

Without `malloc_trim` the accounts that send conversions and lookups peaked at 166, 171 and 175 MiB
of 140 in three short runs, and the server still held 132 to 141 MiB after the load.

### A client that reads slowly

One account opened 12 connections, asked for a note of 12 MiB on each and read nothing. Before the
rule for slow clients a request of another account got `503` after 30 seconds, with the default
total and also with two such connections and the least total. Now the other account got its answer. With
the least total it waited 7.9 seconds in one run. The server closed the connections that held the memory
10 seconds after their answers began.

### Passwords that the client gave up

64 clients sent logins and gave each up after 10 to 160 ms, under the least total of 140 MiB. The
server peaked at 81 to 82 MiB in three runs. Without a reserve that the hash keeps to its end it
peaked at 175 MiB in one run.

### What a connection keeps

A server with one connection in its pool answered a large request and then rested for 0.3
seconds. The figure is its resident memory above the size before the first request, in
MiB, in five runs for each side, which took turns.

| After | Before this task | Now |
| --- | --- | --- |
| A request for commands with 16 MiB of notes | 16.2 in each run | 0.1, 0.1 to 0.6 |
| Then a note of 12 MiB | 28.2 in each run | 0.1, 0.1 to 0.6 |
| Then an export | 30.9, 28.6 to 30.9 | 0.2, 0.1 to 0.6 |

The driver keeps one buffer for what it writes and one for what it reads, each as large as the
largest message. The server now drops both when the connection goes back into the pool.

A thousand connections that had each sent a body of 1 MiB took the server from 12 to 30.4 MiB, 30.3 to
30.7 in five runs. With a request that waited for memory on each of them it was 46.8 MiB, 46.7
to 47.1, which is 36 KiB for each. The head of each request had a few hundred bytes. Before the
server read at most 4 KiB at once, the same connections held 293 MiB in one run,
because the HTTP library keeps the largest read buffer of a connection.

### The time of a request

The tool and the library of [task 1113](#time-of-a-request-and-of-a-page) measured both sides
in turn on one database. In a run each client sends 300 requests of 100 commands, one after
the other. A figure is the median of the runs with their range, in milliseconds.

| Figure | Runs for each side | Before this task | Now |
| --- | --- | --- | --- |
| 95th percentile, one client | 13 in two sessions | 12.1, 7.5 to 21.4 | 10.4, 7.9 to 24.5 |
| 95th percentile, four clients on one library | 13 in two sessions | 38.4, 30.1 to 77.8 | 42.5, 31.8 to 81.6 |
| The same with one client, without waiting for the disk | 8 | 5.9, 4.7 to 6.7 | 6.2, 5.0 to 39.5 |
| The same with four clients, without waiting for the disk | 8 | 21.9, 20.9 to 23.3 | 21.6, 20.7 to 52.5 |
| 95th percentile of a page of changes, all pages of the library | 5 | 13.4, 11.2 to 18.4 | 12.8, 9.2 to 31.4 |

Task 1113 measured 8.0 and 31 ms for the first two rows. The server as it was before this
task no longer reaches them, because other work used the disk and the processors during
these runs. In the third and fourth row PostgreSQL ran with `synchronous_commit` and
`full_page_writes` off, and both sides ran again with the server as it is now. The other rows
come from the server before it read its bodies in parts of 4 KiB. Other work arrived in some of
the eight rounds and made the longest times. The medians of the 95th percentile are equal within their
ranges. The median of a request with four clients is 18.2, 16.9 to 20.0 ms before and
19.3, 17.4 to 37.4 ms now. PostgreSQL still bounds the time.

The server uses more processor time for a request. With one client it is 1.3, 1.2 to 1.4 ms before and
1.4, 1.3 to 3.7 ms now. `malloc_trim` after each request and the smaller reads take it.

### The translation process for files

The packaged translation server converted files of 1 MiB and exported items of up to 7.9 MiB,
one and two at once. Each figure is the peak of its resident memory in one run.

| Input | Peak | Slowest answer |
| --- | --- | --- |
| Nothing, after the start | 204 MiB | |
| RIS with 58,000 empty items | 603 MiB, 686 MiB for two at once | 40 seconds |
| RIS with 131,000 keywords in one item | 603 MiB, 601 MiB for two at once | 74 seconds |
| BibTeX with 55,000 small items | 665 MiB, 715 MiB for two and 692 MiB for six at once | 196 seconds for six at once |
| CSL JSON with 65,000 bare items | 582 MiB, 591 MiB for two at once | 82 seconds |
| Export to BibTeX with titles of 64 KiB | 264 MiB, 308 MiB for two at once | 1.1 seconds |

The process works on one request at a time, so more requests take longer and hardly more
memory. The module ends the process at 1 GiB. The first four inputs take longer than the 30
seconds that the server waits, so a client gets `504` for them. A lookup was not measured, because
its answers come from the internet.

### What was not measured in this section

- Connections with a long head under load. 500 of them with 380 KB of an unfinished head took 200
  to 201 MiB in three runs, which the total does not cover. The proxy has to refuse them.
- Clients on another machine. A client that read slowly was measured alone and with twelve
  connections of one account.
- Another allocator, and a system other than Linux with glibc.

## 1403: the S3 client and SQLx 0.9

Task 1403 decided two crates apart from each other. The server now signs its own requests to
the bucket and uses no S3 crate, and it uses sqlx 0.9.1. Each figure is the median of the runs
with their range. "Before" is the server as it was, with rust-s3 0.38.0 and sqlx 0.8.6. The
packaged binaries ran on the shared workstation. Other work loaded it, so a time of a request
counts only when the load was at most 24 on 48 processors before and after its run. Sizes of memory and
the processor time of a build were taken under any load.

### The S3 client

The server sends or signs these operations: the policy of a form, a `GET` URL with three response
headers, a `DELETE` URL, `HEAD` with the stored checksum, `GET` and `PUT` of the mark,
`ListObjectsV2`, `ListMultipartUploads` and `AbortMultipartUpload`.

| | rust-s3 0.38.0 with the patch | rust-s3 0.39.1 without it | rusty-s3 0.12.0 | Own signer |
| --- | --- | --- | --- | --- |
| Integration tests against the pinned RustFS | All pass | All pass | All pass | All pass |
| What it lacks | `%20` for a space in one listing | The same | The policy of a form and the listing of uploads | Nothing that the server uses |
| Exceptions for licenses | MPL-2.0 and CC0-1.0 | The same | BSD-2-Clause | None |
| Crates in the lock file | 310 | 310 | 283 | 275 |
| Crates in the binary on Linux | 208 | 208 | 196 | 191 |
| Lines of ours without tests, `s3.rs` and `s3/sign.rs` | 523 | 523 | 736 | 771 |
| Size of the binary | 15.40 MB | 15.40 MB | 14.31 MB | 13.98 MB |
| Processor time of a release build from nothing, 5 runs | 547 s, 499 to 588 | 526 s, 484 to 566 | 513 s, 463 to 563 | 473 s, 445 to 574 |
| Resident memory of the idle server, 7 runs | 11.8 MiB, 11.5 to 12.0 | 11.7 MiB, 11.7 to 11.8 | 11.5 MiB, 11.4 to 11.8 | 11.2 MiB, 11.1 to 11.4 |

The own signer won because the crates give little that the server still needs. Both ways without
rust-s3 need the same code for sending, for the listings and for the form. rusty-s3 then replaces 35 lines, the
signature of a URL, and brings 8 crates. rust-s3 brings 35 crates, and one of them asks for the
license MPL-2.0. A newer release of it changes nothing here: the server lists uploads by keys
of hexadecimal digits, so the space that the patch encodes no longer occurs.

[`s3/sign.rs`](../xotero/src/s3/sign.rs) has 158 lines without its tests. The tests hold the two
signatures that AWS publishes, for a [URL](https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sigv4-query-string-auth.html)
and for a [form](https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sigv4-post-example.html). The
tests of the [bucket contract](TESTING.md#testing-another-bucket) sign with separate code. Reading ruled
out two other crates, because neither signs a form: object_store 0.14.3, and the SDK of AWS, where the
[request for it](https://github.com/awslabs/aws-sdk-rust/issues/863) is open. The build took 44 to 48
seconds on the clock for every column, so the crates hardly change how long a person waits.

### SQLx 0.9

0.9.1 was released on 2026-11-18. Three things changed for the server.

- A `BEGIN` that a cancelled request leaves behind is rolled back by sqlx
  ([PR #4394](https://github.com/launchbadge/sqlx/pull/4394)), so the server no longer closes such a
  connection. The [test](../integration/tests/memory.rs) that holds a `BEGIN` back fails with 0.8.6
  without that workaround and passes with 0.9.1.
- The future of `pool.acquire()` grew from 960 to 8,128 bytes in a release build, because sqlx
  [no longer puts](https://github.com/launchbadge/sqlx/pull/3525) the part that opens a connection
  on the heap. Every request held it while it waited. A thousand waiting requests took the server to
  60.2 to 60.6 MiB in three runs, above its share of 48, where 0.8.6 took 46.4. The server
  now puts that future on the heap itself, and only while it asks the pool for a connection.
- A query takes only a constant text or one that the code marks with `AssertSqlSafe`. The server
  marks 25 texts that it builds from its own constants.

The trait that begins and ends a transaction without a borrow is no longer part of `sqlx`. The server takes it
from `sqlx-core`, which does not promise a stable interface, so `Cargo.toml` pins both crates to
one exact version. The lock file loses 27 crates and the binary grows by 0.65 MB. The idle server takes 12.4 MiB,
12.2 to 12.6 in 7 runs, where it took 11.8 before. Together with the own signer the
lock file has 248 crates, 62 fewer than before, the binary 14.54 MB, and the idle server takes 11.7 MiB, 11.5 to 11.9.

### Both together

The [tool of task 1113](#time-of-a-request-and-of-a-page) measured the servers right after each
other on one database, in a turning order. PostgreSQL did not wait for the disk. The search ran on a thousand texts of
6,000 words. A figure is in milliseconds.

| Figure | Runs for each side | Before | sqlx 0.9.1 alone | Both |
| --- | --- | --- | --- | --- |
| 95th percentile of a request of 100 commands, one client | 16, 15 and 17 in two sessions | 6.8, 5.8 to 12.3 | 7.1, 4.9 to 9.1 | 7.3, 6.0 to 8.7 |
| The same with four clients on one library | 7, 7 and 6 | 25.8, 23.3 to 27.4 | 24.8, 23.6 to 27.9 | 25.4, 24.3 to 28.6 |
| 95th percentile of a page of changes, all pages of the library | 7, 6 and 7 | 9.0, 7.5 to 9.7 | 8.9, 8.3 to 9.8 | 9.0, 8.0 to 11.6 |
| 95th percentile of a search for a word that every text has | 8 | 1.8, 1.6 to 2.5 | 1.8, 1.6 to 2.0 | 1.7, 1.6 to 2.1 |
| 95th percentile of a search for a word that one text has | 8 | 0.7, 0.6 to 1.3 | 0.7, 0.6 to 1.0 | 0.7, 0.6 to 0.9 |

The figures are equal within their ranges. PostgreSQL bounds the requests for commands, and the
processor time of the server bounds the page. With one client the pairs put both changes 4 percent above the
server before. The server with the own signer alone, which changes nothing on the way of a
command, was 4 percent above it too in six runs. So these runs cannot tell such a difference from chance, and a cost of
sqlx 0.9.1 below 0.3 ms for a request would not show.

The worst requests of [task 1118](#the-worst-request-of-each-kind) take the same memory in five
pairs. The largest is 59.5 MiB on both sides, and no median moved by more than 0.2 MiB. A thousand waiting
requests took 46.5 MiB, 46.3 to 46.6, before and take 45.5 MiB, 45.4 to 45.7, now.

Not measured: a bucket other than the pinned RustFS, a bucket behind HTTPS, and the time of a
request to the bucket.

## 1207: how long an upload can live

Nothing in the bucket ends a POST that keeps sending, so the server bounds the upload
itself. [DESIGN.md](DESIGN.md#times) has the bound and what follows from it. The runs below
used the pinned RustFS on the shared workstation.

### What ends a POST in RustFS

A program sent the body of a signed form in small pieces over one connection.

| Pieces | Runs | What happened |
| --- | --- | --- |
| 1 KB, then nothing, with the limit on silence set to 5 seconds | 3 | `400 RequestTimeout` after 5.0 seconds, nothing stored |
| 1 byte every 2 seconds, with the same limit | 3 | The same after 5.0 seconds, although bytes arrived |
| 5 KB every 4 seconds, with the same limit | 3 | `201` after 320 seconds, when the file was complete |
| 70 KB every 50 seconds, with the default limit | 1 | `201` after 3,804 seconds, 3,504 after the form had expired |

[UPSTREAM.md](UPSTREAM.md#how-long-rustfs-lets-a-post-run) names the rules in the source.

### Slow lines in the browser

[`slow-upload.ts`](TESTING.md#an-upload-on-a-slow-line) sent a PDF through a line with a set
speed. The rows with three runs differed by less than half a second.

| File and line | Runs in each browser | Chromium | Firefox |
| --- | --- | --- | --- |
| 16 MiB at 64 KiB a second | 3 | Attached after 257 seconds | Attached after 257 seconds |
| 8 MiB at 256 KiB a second, and the line stands still after half | 3 | A second post after 76 seconds, attached after 109 | A second post after 316 seconds, attached after 349 |
| 16 MiB at 64 KiB a second, with the bound set to 2 minutes | 3 | `too slow` after 120 seconds | `too slow` after 121 seconds |
| 64 MiB in Chromium and 128 MiB in Firefox at 16 KiB a second | 1 | `too slow` after 3,600 seconds | `too slow` after 3,601 seconds |
| 64 MiB at 4 KiB a second | 1 | `409` after three posts that the client took for dead | `too slow` after 3,600 seconds |

- The post began at most 0.4 seconds after the user chose the file, so 300 seconds are long
  enough for a form.
- In Chromium RustFS ended the post that stood still after 60 seconds. In Firefox the client
  ended it itself after 5 minutes.
- A browser reports progress when it hands bytes to the system, and not when they arrive.
  At 64 KiB a second Chromium was silent for up to 24 seconds and Firefox for up to 16. That is
  1.5 MiB in Chromium. Below about 5 KiB a second its silence is longer than the 5 minutes after
  which the client gives a post up, so such a line sends only files of a few megabytes.

### The largest file

A file of 4 GiB less one byte needs 1.19 MB a second to arrive in 3,600 seconds. `curl` sent
one to RustFS at 1.2 MB a second: `201` after 3,581 seconds, in one run. Without a limit two posts took
19 and 31 seconds. A third got `503` after 41 seconds, because the disk of the workstation
did not finish a write in the time that RustFS allows. The client sends such a file again.

### The look for late objects

The look runs after the deletes in each run of `xotero maintenance gc --once`. The time is
that of the whole command, with nothing to delete, in five runs each.

| Bucket | Seconds, median and range |
| --- | --- |
| 10,000 objects, each named by a file | 0.41 (0.39 to 0.42) |
| 100,000 objects, each named by a file | 12.7 (11.5 to 13.3) |
| 10,000 named objects and 10,000 without the id of a database | 6.5 (5.6 to 8.4) |

The listing in RustFS sets the time. For each page it takes about 0.1 seconds with 100,000
objects and 0.02 to 0.04 seconds with 10,000, so the time grows with the square of the number of objects.
With pages of 256 keys the look at 100,000 objects took 36.4 seconds, 35.5 to 39.1 in five runs. The collector therefore asks for
1,000 keys, the most that S3 allows. A million objects were not measured. By this growth they
would take about 20 minutes in each run. The last row has one `HEAD` for each object without an id.

### The model

The [upload model](../spec/uploads.qnt) now lets a POST end at any later time, also after a
restore. TLC searched the instance with a restore in full, with 5.2 million states, and found no
violation. Without the look for late objects it finds an object that nothing deletes.

## 1204: the text of a PDF on the device

The client reads the text of a PDF with PDF.js 6.5.438 in a worker of its own. A program
that is not in the repository wrote each file to the origin private file system, called
`textOf` of `client/src/host/text.ts`, and took the memory of all processes of the browser ten
times a second. The memory in the table is the highest of these values less the one before the
call. Each figure is the median of five runs with their range. The rows from "One page that
unpacks to 1 GB of text" on had two runs, and the figure is the higher one. The browsers were
those of Playwright 1.64 on the workstation, both at the same time, and it did other work too.

| File | Chromium, seconds | Chromium, MB | Firefox, seconds | Firefox, MB |
| --- | --- | --- | --- | --- |
| 300 pages, 1.4 MB | 0.60 (0.57 to 0.86) | 82 (80 to 83) | 0.96 (0.93 to 0.97) | 154 (151 to 155) |
| 3,000 pages, 14 MB | 0.73 (0.71 to 0.84) | 121 (117 to 122) | 1.33 (1.22 to 1.61) | 201 (196 to 201) |
| 300 pages in a file of 200 MB | 0.60 (0.54 to 1.21) | 51 (26 to 78) | 1.04 (0.97 to 1.15) | 133 (127 to 138) |
| One page that unpacks to 50 MB | 0.86 (0.77 to 0.96) | 104 (95 to 120) | 1.17 (1.06 to 1.37) | 160 (152 to 161) |
| One page that unpacks to 1 GB of text | 0.92 (0.79 to 0.92) | 132 (99 to 132) | 1.19 (1.11 to 1.19) | 174 (172 to 174) |
| One page that unpacks to 1 GB of spaces | 1.07 (1.06 to 1.07) | 120 (120 to 120) | 1.05 (0.98 to 1.05) | 175 (157 to 175) |
| 300 pages and a comment of 200 MB behind the last | 120 (120 to 120) | 140 (52 to 140) | 120 (120 to 120) | 146 (66 to 146) |
| One page of 40 streams, each of 50 MB of text | 0.59 (0.40 to 0.59) | 104 (80 to 104) | 0.37 (0.34 to 0.37) | 171 (103 to 171) |
| One page that unpacks with Flate and then `RunLengthDecode` to 3.8 GB | 0.65 (0.61 to 0.65) | 78 (72 to 78) | 0.56 (0.55 to 0.56) | 111 (111 to 111) |
| A form of 1 GB of spaces | 1.23 (1.04 to 1.23) | 133 (132 to 133) | 0.95 (0.92 to 0.95) | 168 (167 to 168) |
| One page of 15 million dictionaries | 0.45 (0.42 to 0.45) | 114 (107 to 114) | 0.49 (0.47 to 0.49) | 159 (151 to 159) |
| One page with a string of 60 million letters | 5.77 (5.69 to 5.77) | 1,260 (1,259 to 1,260) | 18.16 (18.15 to 18.16) | 1,535 (1,470 to 1,535) |
| A font that maps 16 million codes to letters | 9.02 (8.82 to 9.02) | 851 (850 to 851) | 11.24 (9.36 to 11.24) | 1,184 (1,156 to 1,184) |

- The size of the file does not matter, because PDF.js asks only for the pieces that it
  needs. The limit of 1 MiB ends the text of the 3,000 pages.
- The thread that called `textOf` never stood still for more than 23 milliseconds. In the
  client that is the worker with the database and the sync.
- Without a limit for a page, and with the text of a page taken as a whole, the page of 1 GB ran
  for the full two minutes and added 5.4 GB in Chromium and 5.0 GB in Firefox. The file itself
  has 2.9 MB.
- PDF.js looks for the end of the last page behind the comment until the two minutes are
  over. The text of the pages before is kept.

The limit of 128 MiB for a page counts the arrays that PDF.js unpacks into and its
dictionaries. It does not count strings, lists and the letters of a font. That is why the last
two rows are above it. Both files have at most 0.1 MB. They end by themselves, but they show
that a hostile PDF can still take gigabytes. The worst file that was found has one page with an array of 20
million arrays. It has 0.1 MB and added 2.3 GB in Chromium and 2.0 GB in Firefox for about 7 seconds, in two
runs each. Nothing rules out a worse one. No phone ran this.

## 1205: the start without a stored copy

The client of `client/` started ten times in each browser without "Remember this device", on
the workstation and with a new profile each time. The library had 10,000 items with 84,795
entries of the feed in 85 pages. The time runs from the call of `open` to the first page of the
list, and the client then held all items in memory and nothing on the disk.

| | Chromium 156 | Firefox 157 |
| --- | --- | --- |
| Start, median and range | 3.3 seconds, 3.0 to 3.8 | 3.6 seconds, 3.4 to 3.9 |
| The first list in it | 4 ms, 3 to 6 | 4 ms, 3 to 6 |
| Memory that the browser adds | 202 MB, 162 to 241 | 186 MB, 175 to 210 |

Other work ran on the machine, with a load average between 8 and 39 on 48 cores. The pages came
from a program on the same machine that had made them before. So the time is that of the
client, which reads the pages and inserts them, and holds no time of the server or of a network.
[TESTING.md](TESTING.md#the-first-load-of-a-large-library) has the command. The run on the laptop
is open.

## 1301: the size of the client and a start offline

This is a result of the client itself. The sizes are those of the files of the package:

| Needed for | Files | Bytes | With gzip |
| --- | --- | --- | --- |
| The sign-in | 4 | 264,163 | 84,006 |
| The first list, on top | 2 | 1,236,153 | 518,613 |
| The text of a PDF, on top | 1 | 1,794,573 | 557,879 |
| Character maps for Chinese, Japanese and Korean | 168 | 1,165,667 | 978,947 |

The service worker stores all of them, 4.7 MB with two files of SQLite that nothing uses.

For the time, a browser with a stored copy of 10,000 items was killed and started again without
a network, 40 times in Chromium and 100 times in Firefox, on the workstation. The items had a
type and a title. The time runs from the navigation to the first page of the list.

| Milliseconds, median and range | Chromium 156 | Firefox 157 |
| --- | --- | --- |
| Until the page came from the service worker | 12, 10 to 71 | 89, 63 to 1,404 |
| Until the account was open | 261, 232 to 706 | 564, 432 to 9,058 |
| Until the first list | 274, 242 to 779 | 577, 442 to 9,067 |

The list itself takes about 13 ms. The rest is the start of the page, of the worker and of
SQLite. Other work ran on the machine, with a load average between 23 and 47 on 48 cores, and
the slow starts came in groups. One start in Firefox took 9.1 seconds and is not explained. The
other 99 stayed under 3.4 seconds. The runs on the laptop are open.

## 1303: the screens with 100,000 items

The page ran with a stored library of 100,000 items on the workstation. Each browser opened it
seven times, each time after a new start. The window was 1,440 by 900 pixels. The times are in
milliseconds, as median and range. They end with the last change of the list. For a key, a run gives
the median of its keys.

| | Chromium 156 | Firefox 157 |
| --- | --- | --- |
| From opening the account to the first rows | 282, 251 to 360 | 457, 381 to 1,133 |
| From opening the account to the rows and the tags | 389, 374 to 487 | 714, 574 to 1,379 |
| A key in the search | 134, 126 to 140 | 166, 144 to 189 |
| The slowest key of a run | 185, 172 to 312 | 336, 289 to 350 |
| The last key of a word that is typed at 100 ms for each key | 133, 115 to 160 | 186, 143 to 238 |
| A click on Title | 38, 33 to 45 | 55, 38 to 129 |
| A click on Year | 62, 57 to 70 | 115, 105 to 334 |
| A click on Creator | 61, 54 to 66 | 110, 94 to 152 |
| A click on Added | 100, 97 to 110 | 175, 154 to 277 |
| A click on a collection | 136, 129 to 166 | 216, 194 to 271 |
| Back to all items | 166, 150 to 179 | 241, 197 to 374 |
| A click on a tag | 56, 48 to 63 | 73, 64 to 120 |
| A click on a row, until its entry is shown | 62, 55 to 67 | 61, 55 to 97 |
| The longest frame of 300 while two rows scroll by in each | 33, 17 to 50 | 17, 17 to 50 |
| The same with ten rows in each | 33, 33 to 34 | 17, 17 to 50 |

The aim was 100 ms, and at most 1 second. The search, a collection and the way back to all items
miss 100 ms in both browsers, and the orders by year, creator and time in Firefox. Only the start
goes over 1 second, in one run of seven in Firefox. No frame was without rows while the list
scrolled.

The start depends on the load of the machine. With a load average between 48 and 76 the first rows
took 0.4 to 0.9 seconds in Chromium and 1.6 to 2.9 seconds in Firefox. Most of the other times grew
by less than a half, and Chromium then had up to 9 frames of 300 without rows at ten rows for each
frame.

The program ran again after a later change of the way in which the list takes keys, seven times in
each browser. The load average was between 20 and 40. No median is more than 6% above the table,
except the start in Firefox, with 548 ms to the first rows and 777 ms to the rows and the tags.

The search was limited by SQLite, which read the text of all items for each key. That took 50 to
110 ms of the time, measured with the same questions in Node. The rest is the way to the worker and
back, twice, and the drawing. The search now reads
[an index](#the-search-over-every-text-of-a-library).

The three new indexes make the orders by year, creator and time faster and the stored copy larger.
The program without `--screens` ran before and after them:

| | Runs | First load, seconds | The first list, ms | Order by year, ms | Stored, MB |
| --- | --- | --- | --- | --- | --- |
| Chromium, before | 2 | 34 to 35 | 158 to 204 | 194 to 215 | 807 |
| Chromium, after | 3 | 36 to 47 | 161 to 234 | 35 to 39 | 942 |
| Firefox, before | 3 | 57 to 140 | 288 to 337 | 389 to 630 | 663 |
| Firefox, after | 6 | 59 to 114 | 288 to 1,018 | 57 to 122 | 700 |

One run of the six took 1,018 ms to the first list, which is over the 1 second of the gate. The
other five took 288 to 475 ms.

Other work ran on the machine, with a load average between 10 and 24 on 48 cores for the first table
and up to 52 for the second. The runs on the laptop are open.
[TESTING.md](TESTING.md#the-first-load-of-a-large-library) has the command.

## 1305: the reader of the client

The [trial](TESTING.md#the-pdf-reader-in-a-browser) of task 1305 ran the row of the annotations again
on the code of the client, in Chromium 156 and Firefox 157 on the workstation. It adds vertical text,
text from right to left, a page turned in the file, a crop box that does not begin at zero, and a scan.
No mark was more than 2.15 points from its place, at 50, 100 and 250 percent in four rotations and after
a restart of the browser. The worst ones are at 50 percent, where a pixel has 1.5 points.

The times are the median and the range of five runs, each in a new browser profile:

| Milliseconds until the first page | Chromium 156 | Firefox 157 |
| --- | --- | --- |
| 1 MB, on the device | 208, 181 to 451 | 267, 266 to 320 |
| 1 MB, downloaded first | 268, 240 to 643 | 416, 383 to 449 |
| 100 MB, on the device | 244, 215 to 427 | 320, 270 to 977 |
| 100 MB, by range | 363, 344 to 902 | 517, 484 to 549 |
| 100 MB, by range, 50 ms more for each request | 1,812, 1,795 to 2,104 | 1,951, 1,932 to 2,016 |
| 100 MB, by range, with 1,000 pages on one node | 1,261, 1,211 to 4,204 | 2,300, 2,183 to 6,551 |

On the device the size makes no large difference, so the time is that of the start of PDF.js and of the
first drawing. By range the first page took 29 requests, 0.9 MB. They follow each other, so the way to
the bucket decides. The file with all pages on one node took 1,006 requests, 33 MB. The bucket was on
the same machine.

| | Chromium 156 | Firefox 157 |
| --- | --- | --- |
| Memory of the browser with the first page of 1,000 | 399 MB, 339 to 487 | 586 MB, 534 to 662 |
| After each of the 1,000 pages was drawn once | 581 MB, 565 to 739 | 1,005 MB, 901 to 1,372 |
| Five seconds later | 576 MB, 566 to 737 | 716 MB, 649 to 794 |
| From the end of a selection to the stored highlight, with 2,000 annotations | 22 ms, 17 to 71 | 39 ms, 32 to 69 |
| The same with at most 24 annotations | 23 ms, 17 to 101 | 34 ms, 28 to 61 |

The highlights are five in each run. The number of annotations makes no difference there, because the
page draws a new mark before the store gives the whole list again. That takes 0.3 seconds in Chromium and
0.4 in Firefox with 2,000 of them.

Other work ran on the machine, with a load average between 8 and 23 on 48 cores. A finger was emulated.
The pages have text and no pictures, so a file of scans needs more memory. Safari, a phone and the laptop
are open.

## 1304: notes

The trial of the notes measured the page on the workstation. The times are in milliseconds, as
median and range.

| | Chromium 156 | Firefox 157 |
| --- | --- | --- |
| A hostile note is shown, 125 notes, each once | 57, 50 to 403 | 100, 93 to 2,175 |
| 10 MB of nesting are pasted, once | 845 | 906 |
| The longest note opens after a start, 5 runs | 459, 119 to 564 | 808, 547 to 896 |
| The same note opens again, 5 runs | 450, 423 to 506 | 544, 519 to 794 |
| A key at the end of that note, about 80 keys in 5 runs | 24, 20 to 53 | 42, 34 to 54 |
| A key at the start of that note, about 90 keys in 5 runs | 24, 19 to 46 | 29, 21 to 43 |
| Typing that a kill takes, 10 kills | 1,582, 0 to 4,350 | 1,568, 0 to 4,578 |

The longest note has 2,034,716 bytes in 3,720 paragraphs, close to the 2 MiB that the server takes.
An opening runs from the click on the row to the last line in the editor. The trial looks every
50 ms, so the time is that coarse. A key runs from the event to the end of the next frame. The
slowest hostile note is 2 MiB of nesting. It is cut at 20,000 elements, and with 50,000 Firefox
needed 11 seconds for it.

Reading the longest note takes 4 ms, 3 to 11, and making the document of the editor 19 ms, 17 to
31, in Node with nine runs each. The rest of an opening is the way from the worker, the elements
that the editor makes and the layout of the browser. The trial does not tell these apart. Reading
the 2 MiB of nesting takes 121 ms, 113 to 131.

A kill takes the keys since the last save. The page saves 1 second after the last key and 5 seconds
after the first unsaved key at the latest, so the bound is 5 seconds and the time of one save. The
trial types about 90 characters in a second, which gave a median of 116 lost characters and at most
403. A person who types 10 characters in a second loses about 50 at most. A shorter wait would
write the whole text more often, up to 2 MiB for each save.

Chromium ran with a load average between 22 and 39 on 48 cores, Firefox with one of 16. A second
run in Firefox with a load average between 40 and 60 opened the longest note in 711 ms, 584 to
4,136, showed the slowest hostile note after 3.7 seconds and lost up to 5.7 seconds of typing in a
kill. The times of a key did not change. The row of the hostile notes is from a later run, after
three notes joined the list, with a load average of 80 for Chromium and 31 for Firefox at its end.

The editor makes the script of the first screen larger, and all stored files grow from 4.81 MB to
5.09 MB:

| | Bytes before | Bytes after | With gzip before | With gzip after |
| --- | --- | --- | --- | --- |
| The script of the page | 322,608 | 590,541 | 103,309 | 190,382 |
| The style sheet | 16,739 | 21,797 | 3,901 | 4,903 |

The editor is part of the script of the page, so the sign-in loads it too. The trial of the page
counted 196,178 bytes with gzip up to the sign-in, and 107,696 before. Since then the editor
[loads with the first note](#1321-the-reader-and-the-editor-load-when-they-are-opened).

Not measured: the laptop, a person who types, an input method, a note with many images and the
memory of the tab.

## 1307: the largest file of references

The [trial](TESTING.md#identifiers-files-and-export-in-a-browser) adds a RIS file of 1.04 MB with
29,198 entries that have a title and nothing else. The server converts at most 1 MiB. The times are
in seconds, as median and range.

| | Chromium 156, 5 runs | Firefox 157, 4 runs |
| --- | --- | --- |
| From the choice of the file to the preview | 5.5, 4.5 to 6.0 | 5.9, 5.0 to 9.3 |
| From "Add" until all items are on the device | 46, 16 to 128 | 49, 34 to 76 |
| From then until the server has all of them | 52, 14 to 115 | 78, 51 to 166 |

The items go into the database in 146 edits, one transaction each, and to the server in at least 292
requests of 100 commands. The sync works during both rows. Other builds ran on the machine, which has
48 cores. Its load average over one minute, read at the end of each run, was between 5.5 and 119. In
each browser the shortest times are from the run that ended with the lowest load, which was 18 in
Chromium and 5.5 in Firefox. The one in Chromium also had its database in memory. The load during the
file itself was not recorded. So the trial does not tell how much of the range comes from the other
builds, and it does not tell the disk, the processor and the browser apart. One more run in Firefox
was cut off after 4 minutes and is not counted.

Not measured: a quiet machine, the laptop, and the time of a real lookup, which depends on the
services on the internet.

## 1401: the browser rows on the code of the candidate

[`load.ts`](TESTING.md#the-first-load-of-a-large-library) measured the four figures of the load
again with the client as it is before the candidate, on the workstation. Each run had a new
profile of the browser on a disk. The figures are the median and the range.

| 100,000 items | Chromium 156, 5 runs | Firefox 157, 10 runs | Limit |
| --- | --- | --- | --- |
| First load, seconds | 31.5, 30.9 to 32.3 | 77.0, 55.1 to 136.9 | 180 |
| Opening the list after a restart, ms | 149, 139 to 158 | 449, 299 to 710 | 1,000 |
| Memory that the browser adds, MB | 290, 263 to 344 | 327, 274 to 402 | 1,000 |
| Stored, MB | 942 | 700 | 2,000 |

| 10,000 items without "Remember this device" | Chromium 156, 10 runs | Firefox 157, 10 runs | Limit |
| --- | --- | --- | --- |
| Start, seconds | 3.4, 2.8 to 4.4 | 3.9, 3.3 to 8.2 | 30 |
| Memory that the browser adds, MB | 194, 185 to 220 | 197, 149 to 250 | None |

No run was over a limit. In every run the list had all items, and a run without the box stored
nothing. The ten loads in Firefox took 82, 75, 67, 59, 55, 74, 87, 77, 137 and 85 seconds, in this
order.

Other work ran on the machine, which has 48 processors. Its load average was between 4 and 7
during the loads in Chromium. It rose to 43 during the loads in Firefox and was between 22 and
34 during the starts. The load of 137 seconds came in the minutes with the highest load. These
runs do not tell the browser from the other work, and nothing here measured what bounds the
load in Firefox. The memory is read once a second, so a shorter peak does not show.

The laptop is open. [TESTING.md](TESTING.md#the-browser-rows-on-a-laptop) has the steps, with
the two rows that need a person: a full disk with a refused persistent storage, and the
annotations.


## 1321: the reader and the editor load when they are opened

The reader and the editor of notes have [scripts of their own](DESIGN.md#parts-that-load-later). The
script of the page has these sizes. The last column is what nginx sent with the settings that the
NixOS module had then, which left gzip at level 1.

| Bytes | As built | With `gzip -9` | From nginx |
| --- | --- | --- | --- |
| The script of the page before | 709,577 | 232,190 | 331,244 |
| The script of the page after | 417,789 | 136,983 | 193,696 |
| The editor, with the first note | 237,059 | 75,022 | 109,992 |
| The reader, with the first PDF | 60,759 | 23,021 | 31,498 |

The module now compresses at level 6. The VM of `nixos-client` counted these bytes from nginx, with
a later build of the client:

| Bytes | As built | From nginx at level 1 | From nginx at level 6 |
| --- | --- | --- | --- |
| The page and the files that it names | 457,306 | 207,762 | 148,379 |
| The script of the page | 422,341 | 195,749 | 140,591 |
| PDF.js | 1,807,587 | 792,487 | 570,887 |
| SQLite | 909,466 | 572,670 | 420,234 |

What was in the script before, in bytes as built: 222,715 of React, 217,887 of ProseMirror, 91,080
of the library, 62,693 of the reader, 54,462 of the frame, 33,174 of the notes and 27,566 of the
rest. The settings of a group with 8,989, the dialogs for new references with 6,866 and the changes
to decide with 6,278 also serve one screen each. They stay, because the three together are 5% of the
script that is left.

The trial of the page counts all bytes up to the sign-in, with gzip at level 6: 144,961, and
240,264 before. [TESTING.md](TESTING.md#the-page-and-its-updates-in-a-browser) has the bound of the trial.

For the time, the old and the new build ran in turn against nginx, over a line of 1.6 Mbit a second
with a round trip of 150 ms. All connections of the browser shared the line, in the order in which
the bytes came. Each run had a new profile and no cache. The sign-in counts from the first request to
its heading. The list counts from the return of the login page to the first row, in a library of 201
entries, and loads the script of the page again. The times are medians and ranges.

| | Chromium 156, before | after | Firefox 157, before | after |
| --- | --- | --- | --- | --- |
| Runs of each build | 25 | 25 | 7 | 7 |
| The sign-in, seconds | 2.75, 2.72 to 2.89 | 2.06, 2.00 to 2.18 | 2.65, 2.58 to 2.68 | 1.93, 1.91 to 1.96 |
| The list, seconds | 8.15, 8.06 to 8.47 | 7.42, 7.39 to 7.83 | 28.9, 28.8 to 29.2 | 28.3, 28.2 to 28.3 |
| The first note opens, ms | 16, 10 to 42 | 41, 29 to 93 | 17, 11 to 26 | 60, 44 to 93 |
| The second note opens, ms | 11, 6 to 47 | 11, 6 to 25 | 17, 8 to 24 | 20, 15 to 29 |
| The first PDF opens, ms | 216, 182 to 360 | 236, 189 to 422 | 359, 232 to 495 | 319, 288 to 467 |
| The second PDF opens, ms | 204, 163 to 343 | 208, 166 to 389 | 338, 247 to 557 | 337, 277 to 431 |

The line decides the first two rows. The page needs 137,840 bytes less, which take 0.69 seconds on it.
The openings were measured without the slow line, after a second start from the service worker. The
script of the editor then comes from the disk and runs for the first time.

In Firefox the list of both builds waited for the service worker. The worker asked for all 202
files before the page had the list, and about 5 MB passed the line first. In Chromium 0.8 MB passed
before the list, most of them SQLite. The page now registers the worker
[after the first list](#the-first-list-before-the-service-worker).

In an earlier series one start of the new build in Chromium did not show its list within 120
seconds. The series ended there, and nothing recorded why. 36 more starts of each build in
Chromium showed the list. A later search made 692 starts of each build over the same line, with a
record of each request. None lacked its list after the sign-in, and the slowest list took 11.4
seconds. If one start in 37 failed, 692 starts would miss it with a chance of 6 in a billion. The
cause of that one start is not known.

The search found a fault in the line of the measurement and none in the client. The line delays
each part of a connection with a timer of its own. Node ran the later of two timers first in 87 of
200 rounds when they were due 0.1 ms apart. In 22 of the 1,384 starts two parts of one connection
changed places, each time in a handshake of TLS, 0.58 to 0.63 seconds after the connection opened.
Chromium ended each of these connections with `ERR_SSL_PROTOCOL_ERROR`. Nine starts lost their
first page that way, six of the new build and three of the old one. In the other thirteen it was
the connection on which the service worker fetches its files, after the list. A line that keeps
the order of each connection had no such start in 120. The times above are of runs that the
fault did not end.

On slower lines that keep the order, without the cache of the browser as in all these runs, the
list of the new build came after 37 seconds at 400 kbit a second with a round trip of 0.6 seconds,
after 78 seconds at 200 kbit and 1.5 seconds, and after 156 seconds at 100 kbit and 3 seconds. The
build before took 43 and 90 seconds on the first two. On the third it needed 73 seconds to load
its script again after the login page, and the code of a sign-in lives 60 seconds. All of its
starts ended with "The sign-in did not work. Start it again." These are 10 starts for each line
and build.

Other work ran on the machine, with a load average between 18 and 69 on 48 cores. Not measured: a
real slow connection, a phone and the laptop.

## The first list before the service worker

The page registers the service worker
[once the first list is there](DESIGN.md#starting-offline-and-updating). The build before
registered it when the stored copy was open, so the worker fetched its files while the first
load ran.

Both builds ran in turn against nginx, with the settings of the NixOS module, over the line of
[1321](#1321-the-reader-and-the-editor-load-when-they-are-opened): 1.6 Mbit a second, a round
trip of 150 ms, and all connections share it in the order in which the bytes come. The line kept
the order of each connection. Each start had a new profile and no cache, and the library had 201
entries. The sign-in counts from the first request of the visit. The list and the worker count
from the return of the login page. The numbers are medians and ranges of 10 starts of each build.

| | Firefox 157, before | after | Chromium 156, before | after |
| --- | --- | --- | --- | --- |
| The first list, seconds | 28.14, 28.12 to 28.32 | 7.39, 7.35 to 7.84 | 7.66, 7.36 to 7.96 | 7.58, 7.37 to 7.89 |
| The worker is active, seconds | 27.81, 27.79 to 27.90 | 28.76, 28.71 to 29.27 | 35.26, 34.79 to 35.74 | 35.92, 35.60 to 36.56 |
| Bytes on the line before the list | 5,418,110 | 1,215,229 | 1,238,255 | 1,213,982 |
| The sign-in, seconds | 1.92, 1.92 to 1.93 | 1.92, 1.92 to 2.10 | 2.13, 2.03 to 2.32 | 2.07, 2.02 to 2.29 |

The line decides the first three rows: 5.4 MB take 27 seconds on it, and 1.2 MB take 6. Firefox
asks for all files of the worker at once, so its list waited behind 4.2 MB. Chromium asks for a
few at a time. Its list did not wait before, and the two builds differ by less than their ranges.

A device can start offline once the worker is active. This comes 0.9 seconds later in Firefox and
0.7 seconds later in Chromium. In Firefox the worker was active 0.3 seconds before the list. Now
a first visit on this line has to stay open for 21.4 seconds after the list. In Chromium it had to
stay open for 27.6 seconds before, and has to for 28.4 now. Firefox was also closed after the list
and started again while the site was stopped. Closed 5 seconds after the list, the build before
showed its list in 2 of 2 starts and the build after in 0 of 2. Closed 25 seconds after, both did
in 2 of 2. Firefox asks the site twice for four icons of the list, about 850 bytes together,
because the list comes before the worker has them.

Without the slow line, in 5 starts of each build, the list came after 0.62 seconds in Firefox
before and after 0.52 seconds now, with ranges of 0.60 to 0.84 and 0.48 to 0.65. In Chromium it
came after 0.48 and 0.49 seconds. The worker was active after 0.70 seconds in Firefox before and
after 0.75 seconds now, with ranges of 0.64 to 0.86 and 0.72 to 0.91. In Chromium it took 1.75
and 1.80 seconds, less apart than the range of either.

Other work ran on the machine, with a load average between 5 and 103 on 48 cores. Not measured: a
line that the connections share evenly, a library that loads for more than 3 minutes, a real
slow connection, a phone and the laptop.

## The search over every text of a library

The search field reads [every text of a record](DESIGN.md#the-words-of-a-record) from an index of
FTS5. The build before read the title, the creators, the publication, the date, the numbers and
the tags of an item, and SQLite read that text of all items for each key.

[`load.ts`](TESTING.md#the-first-load-of-a-large-library) ran for both builds in turn on the
workstation, one browser at a time. The library has 100,000 items in 301,058 records. They arrive
as 850,174 changes: one for each record, and one for each tag and each collection of an item.
Each run had a new profile of the browser on a disk. Checks of other branches ran on the machine
at the same time. The figures are the median and the range of five runs in Chromium and of three
in Firefox. Each of these runs began and ended below a load average of 12 on 48 cores.

| | Chromium 156, before | now | Firefox 157, before | now | Limit |
| --- | --- | --- | --- | --- | --- |
| First load, seconds | 31.6, 31.6 to 34.0 | 51.0, 49.9 to 56.0 | 60.6, 59.6 to 65.1 | 96.6, 93.1 to 99.5 | 180 |
| Opening the list after a restart, ms | 152, 140 to 163 | 155, 141 to 191 | 314, 314 to 321 | 314, 309 to 338 | 1,000 |
| Memory that the browser adds, MB | 311, 299 to 323 | 306, 291 to 311 | 318, 296 to 338 | 326, 320 to 468 | 1,000 |
| Stored, MB | 942 | 1,076 | 700 | 816 | 2,000 |
| A search for one letter, ms | 129, 121 to 135 | 97, 94 to 119 | 236, 213 to 242 | 116, 111 to 120 | None |
| A search for a word that most rows hold, ms | 85, 78 to 88 | 53, 51 to 63 | 94, 93 to 95 | 67, 62 to 69 | None |
| A search for a name that few rows hold, ms | 56, 54 to 61 | 10, 9 to 10 | 73, 69 to 73 | 19, 17 to 20 | None |
| A search for two words, ms | 79, 72 to 83 | 87, 82 to 118 | 89, 86 to 90 | 107, 95 to 107 | None |

The searches find more rows than before: the letter 98,620 where it found 64,898, the word 73,401
where it found 32,288, and the two words 65,231 where they found 12,496. The name finds 77 rows in
both builds.

Under load the first load is slower. Three pairs of runs in Chromium began or ended above a load
average of 20. In them this build loaded in 55 to 89 seconds, and the build before in 35 to 87. In
Firefox two builds with the index passed the limit while checks of other branches raised the load
average: one in 182 seconds while it rose from 19 to 31, and one in 217 seconds while it rose from
16 to 64. The table has none of these runs.

With `--screens` the program types into the search field of the page, five times after one load.
The times are in milliseconds and end with the last change of the list. Chromium ran the build
before, the first build with the index and this build in turn, at a load average between 4 and 11
at the start. Firefox ran the build before and this build, at a load average between 4 and 9.

| | Chromium 156, before | now | Firefox 157, before | now |
| --- | --- | --- | --- | --- |
| A key in the search | 129, 127 to 138 | 77, 75 to 86 | 145, 138 to 162 | 85, 79 to 87 |
| The slowest key of a run | 176, 175 to 186 | 151, 145 to 156 | 288, 284 to 344 | 137, 131 to 166 |
| The last key of a word that is typed at 100 ms for each key | 131, 121 to 144 | 70, 68 to 79 | 188, 147 to 208 | 77, 71 to 90 |

For every other screen of [1303](#1303-the-screens-with-100000-items) the ranges of the two builds
overlap, with two exceptions. Back to all items took 156 ms in Chromium where it took 192, with
ranges of 136 to 166 and 177 to 203. A second click on Title, which turns the order round, took
95 ms in Firefox where it took 66, with ranges of 91 to 103 and 63 to 79. An earlier series had 93
and 71 ms there for the first build with the index and the build before. In Node both builds
answered that question in 18 ms, and SQLite missed its cache of pages 139 times in the build before
and 132 times in the first build with the index. The cause is not known.

A search takes the time of the rows that it finds, and no longer the time of all texts. The client
passes once over the order of the list for its largest id. For each word FTS5 reads the list of the
records that hold it, and the client marks each of them and the rows above it. When every word has
hits, the client passes a second time over the order to keep the rows that every word marked. The
first word that no record holds ends the search after its statement. The parts of this search were
timed in Node on the same library, nine times each, in one run that began at a load average of 10
and ended at 8. The statement gave the 195,041 records that hold the letter in 29 ms and the 97,369
that hold the word in 38 ms. The whole answer took 43 and 47 ms while the owner kept the order of
the list and the parents. After a commit that changed a row it read the order and the parents again
and took 103 and 120 ms. A list without words took 20 ms while the owner kept no order. That time
holds the order of the 100,000 rows and the read of the 60 rows of its window. The order was not
timed alone. The parents of the 200,839 records below others took 50 ms in a probe of its own at a
load average of 5 to 6. An answer that the owner kept took 2 ms. Two words cost two lists. Their
statements took 71 ms, and the answer 85 ms.

The rows of a search are the rows of [one commit](DESIGN.md#the-words-of-a-record). The first answer
to a search after a commit that changed a row reads the order, the parents and the hits again,
however soon it follows the last answer. A tab asks again after each notice of the owner. When
notices come while it waits for an answer, it asks once more after that answer for all of them. When
a page comes less than half a second after the owner last dropped orders, the owner drops all of
them at the end of that half second and tells the tabs, and every list and search on the screen is
computed again for the same commit. While a sync writes pages and a search is on the screen, a tab
therefore gets at most one such answer for each commit that changed rows and one more for each half
second in which pages came, and fewer when pages come faster than the answers. The bound is on the
searches in each half second, not on those for each page. A list of the trash without words is
bounded the same way: three pages within half a second that each delete one of its visible rows for
good compute its order three times, because a row of its window is missing, and the end of the half
second computes it a fourth time. `whole.test.ts` allows a search one or two answers after one page,
and it gets two. After a commit that changed no row, the answer for the letter took 38 ms in the
same run, against 43 ms with the kept order and parents. The owner makes two such commits every five
seconds. In the page a key in the search took 77 ms in Chromium where the first build with the index
took 74, with ranges of 75 to 86 and 71 to 158.

Three forms that read the parents in the statement of the hits, and so need no kept parents, were
timed in a prototype in Node on the same library. With all pairs of a record and its parent in the
statement, the letter took 79 ms and a name that 77 records hold 50 ms, where the hits and the
walk over kept parents took 35 and 3 ms. With two joins by the primary key the letter took 195 ms
and the word 121 ms, and with a recursive climb 318 and 177 ms.

The first load takes 19 seconds more in Chromium and 36 in Firefox. The cost of its parts comes
from an earlier series with the first build that had the index: three runs of each build in
Chromium and two in Firefox. The figures are those of the fastest run of each build, which began
at a load average of 2 to 3 in Chromium and of 3 to 13 in Firefox. That build loaded in 48.5
seconds in Chromium and 86.7 in Firefox, and the build before in 30.6 and 55.6. A build that
computed the tokens and wrote no row of `search` loaded in 34.1 and 59.6 seconds. It also wrote
none of the text that the build before kept, read every field and put its rows in order. Its 3.5
and 4.1 seconds are therefore the net of these changes and not the cost of the tokens alone. The
rows of the index cost the other 14.4 and 27.1 seconds. In Node the load of that build wrote
342,000 pages of the database where the build before wrote 210,000. FTS5 merges the segments of
its index while the library loads, and writes a token again with each merge. With `automerge` at
16 the load wrote 288,000 pages, and without `secure_delete` 294,000. Both settings stay as they
are, because a later merge leaves more segments for each search to read.

This build also reads the name of a file that has a title, and takes the text of a note from the
parser of the reader. It ran in turn with the first build with the index, three runs each, at a
load average between 3 and 16. In Chromium it loaded in 52.2 seconds where that build took 52.6,
with ranges of 52.0 to 52.7 and 49.0 to 60.7. In Firefox it loaded in 93.2 seconds where that
build took 90.8, with ranges of 92.3 to 97.7 and 89.5 to 92.9. In Node it loaded in 48.8 seconds
where that build took 45.7, in three runs each, with ranges of 47.9 to 49.7 and 44.8 to 47.3.
Without the name of a file that has a title it took 48.1, with a range of 46.1 to 50.8. One
profile of each build in Node puts 0.2 of the 1.9 seconds more in the function that makes the rows
and the rest in the code of SQLite. The parser of the reader took 33 ms for the 29,846 notes of
the library, which have one element each, where a pattern that cut the tags took 56 ms. For the
same notes with headings, paragraphs, lists and tables, 156 elements each, it took 4.2 seconds
where the pattern took 0.4. That is 0.90 microseconds for each of the 4,669,522 elements, and 0.82
for the time that it takes more than the pattern.

The last changes of this build part two words at a picture of a note, drop each soft hyphen, read
the count of written rows before each change, and compute a kept search again after a commit that
changed a row. Every run in a browser in this section is of the build before them. In Node the
build with them loaded in 45.9 seconds where the build before them took 44.4, three runs each in
turn at a load average of 8 to 11, with ranges of 44.6 to 46.7 and 44.0 to 47.3.

The index takes 146 MB. Firefox stored 816 MB, and a build without rows in `search` stored 670 MB.
The name of a file adds 10 MB of it, because each of the 80,260 files of the library has the
title "Full text PDF" and a name of four words with hyphens between them. Chromium counts what it
stores in steps of 134 MB, so its figure is one step higher.

The generated library has 62 distinct words of prose, 38 English and 24 Korean ones. With its
names, numbers, addresses and file names, the texts that the search reads hold 326,838 distinct
words. A variant of the program makes the same library from made-up words, of which a few are
frequent and most are rare. Its generator draws from 59,999 ranks. They give 50,961 distinct words,
because 6,666 ranks share the 312 words of two letters. All 50,961 occur in the library, among
379,330 distinct words. The most frequent one is 4.2% of all words. As a whole word it stands in
100,726 records, the second in 93,855, the word of rank 100 in 13,036 and the word of rank 3,000
in 576.

This build and the first build with the index loaded the variant in turn, two runs each, at a load
average between 3 and 9. In Chromium this build took 78.4 seconds where that build took 73.9, with
ranges of 76.2 to 80.5 and 73.7 to 74.1. In Firefox it took 139 seconds where that build took 142,
with ranges of 137 to 141 and 136 to 147. It stored 1,210 MB in Chromium and 991 MB in Firefox.
The build before loaded the variant in 35 seconds in Chromium, in two runs, and in 64 in Firefox,
in one, at a load average between 6 and 14. In other runs in Firefox this build took 155 and 157
seconds at a load average between 8 and 24. An earlier state of this build, which did not yet read
the count of written rows after each commit, took 209 seconds while the load average rose from 9
to 22. That run passed the limit.

The searches of this build in the variant took these times in milliseconds, at the median of the
two runs. The rows are those of the list that the search found:

| | Rows | Chromium 156 | Firefox 157 |
| --- | --- | --- | --- |
| One letter | 99,013 | 102 | 120 |
| The most frequent word | 83,813 | 29 | 30 |
| The second word | 77,358 | 38 | 33 |
| Both of them | 71,865 | 53 | 51 |
| The word of rank 100 | 13,274 | 13 | 13 |
| The word of rank 3,000 | 588 | 9 | 13 |
| A name | 77 | 11 | 19 |

A word that none of its rows holds took 4 ms in Chromium and 6 in Firefox, and so did two such
words. These searches end at the first word that FTS5 does not find.

Three other forms were measured:

- A scan of the whole text of each record, which is the form of the build before with every
  field, took 90 to 475 ms for one word in Node.
- Tokens of two letters were built on the first build with the index, in the earlier series. In
  the fastest runs of that series they loaded the generated library in the same time as tokens
  of three, 46.6 against 48.5 seconds in Chromium and 84.6 against 86.7 in Firefox. At the median
  their search for two words took 104 against 76 ms and 142 against 102. They loaded the library
  of made-up words in 56 and 115 seconds where tokens of three took 74 and 133, at a load average
  of 2 to 4, and stored 134 and 80 MB less. Those runs asked that library for one letter, which
  took the same time in both forms, for a name that 77 rows hold, 34 and 61 ms against 13 and 18,
  and for words that none of its rows holds, 23 and 37 ms against 5 and 7. For words that its
  rows hold, a prototype in Node timed FTS5 alone. The most frequent word took 22 ms with tokens
  of two and 7 ms with tokens of three, the second word 27 and 14 ms, the word of rank 100 10 and
  1 ms, and the word of rank 3,000 12 and 0.5 ms.
- The text and the comment of each annotation grew a database of a prototype in Node from 140.2 to
  171.7 MB, by 22%. That database held the index and a table of the 301,058 records with their
  parents, and the index alone was not measured. In the same prototype they add 33% to the time of
  the inserts into the index, 15.3 against 11.5 seconds, and 27% to the inserts and the tokens
  together, 21.6 against 17.0 seconds. The search does not read them.

Not measured: a real library, a library in a script without blanks between words, the laptop and
a phone.
