# Results of the gate

This file records what the tasks of the [gate](ROADMAP.md#gate-prototype) measured. The
prototypes ran on generated data and are not in the repository. A figure with a range comes
from three runs unless the text says otherwise. Task 1113 ran two rows again on the code of
the server, and [its section](#1113-the-code-of-the-server) holds those results.

Two kinds of device were used. The workstation is a Linux machine with many cores, and its
browsers ran without a window. The laptop has an Apple Silicon processor and 16 GB of memory.

## State of the rows

| Row | State | Result |
| --- | --- | --- |
| First load of 100,000 items, 3 minutes | Passed | 33 to 43 seconds in Chrome 158 on the laptop. 35, 37 and 110 seconds in Firefox 162 |
| Opening the list after that, 1 second | Passed | 0.49 to 0.65 seconds in Chrome, 0.53 to 0.63 seconds in Firefox |
| Memory that the client adds, 1 GB | Passed | 0.30 to 0.39 GB in Chrome, 0.14 to 0.29 GB in Firefox, at the peak of the load |
| Stored bytes, 2 GB | Passed | 0.5 GB |
| A start without "Remember this device", 10,000 items, 30 seconds | Passed | 3.2 to 3.3 seconds in Chromium 156 and 2.8 to 2.9 seconds in Firefox 157, on the workstation |
| The same copies on one phone | Done, a hint | One run on an iPhone in Firefox: first load 28 seconds, list 0.44 seconds, 0.5 GB stored. The browser did not grant persistent storage |
| A full disk and refused persistent storage | Passed | Failed edits were reported as failed and the reported ones were kept, in Chromium and in Firefox. A refusal passed in Firefox |
| Annotations on PDF.js | Passed | See below |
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

Not covered: Safari itself, and tabs of an old and a new version of the client together. Whether a hidden tab on a computer should keep the lock
until another tab asks is decided with task 1202.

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
and deleting an annotation, and storing them in the local database.

## 1104 and 1105: the models

[ADR 1002](adr/1002-commands-and-change-feed.md#verification) and
[ADR 1004](adr/1004-files-in-the-bucket.md#consequences) say what the models cover. They
found four gaps in the plan, which the documents now close:

- A command that builds on one that was put aside goes aside with it.
- An edit whose base is a command that was replaced or put aside is a conflict on the
  device at once.
- A late answer for a purged record brings no value back.
- A restore into the same bucket waits until the last signed form has expired and its
  upload has ended. Otherwise an object could stay in the bucket for ever.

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

Memory of the server with the limits of [API-NEXT.md](API-NEXT.md#limits) in force, one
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
[ADR 1006](adr/1006-admission-and-memory.md#open) proposes the rule. Runs of hours and the
driver of the real server were not measured.

What the documents do not limit yet, with the values that the prototype used: the text of
a file (4 MiB, because the database needs about 21 times the text to index it), the
results of a search (1,000), and the length of a field or tag name (1,024 bytes, because
the index refuses names near 2.7 KiB). PostgreSQL also refuses the index of a text with
more than about 1 MiB of distinct words.

After 600,000 more commands and a vacuum, the cells with their indexes took 4.5 times the
values they then held. The row above is measured after the load. The table of outcomes
grows by 13 MB for 100,000 commands. Reading the whole library through the feed took
about 4 seconds.

## 1108: faults

The sync code of the client was written as [API-NEXT.md](API-NEXT.md#what-the-client-keeps)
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
64 KiB, more than two devices, and phones.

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
