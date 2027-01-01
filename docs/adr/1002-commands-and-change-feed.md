# ADR 1002: Sync with commands and a change feed

- Status: Accepted on conditions on 2026-12-18. The
  [roadmap](../ROADMAP.md#conditions-of-the-acceptance) lists them.
  [ADR 1008](1008-restore-across-database-bucket-and-clients.md#commands-that-go-again)
  supersedes two passages below, marked where they stand: a client sends again what the server
  had applied and the restore lost, so a restore loses such a change only when no device holds
  it. The rest stands
- Date: 2026-12-17

## Context

[ADR 1000](1000-own-offline-client.md) gives xotero a client that works on a
local copy. The copy and the server have to agree again after any time apart,
and the network between them can lose, repeat and reorder messages.

Four failures matter to a user: a change that silently disappears, a change
that is applied twice, a change by someone else that is overwritten unseen, and
a copy that never catches up.

The server has to bound the memory of a request before it reads it, which
whole-item documents do not allow.

## Decision

### Data

- The unit of storage, of conflict and of sync is a cell: one field of one
  record. A title is a cell. So is the membership of an item in a collection,
  and the text of a note.
- The version of a cell is the id of the command that last wrote it. A client
  creates the id, and no id is used twice.
- Every library has a number that grows by one with each applied command. A
  cell keeps the number of its last change. The number orders the feed and
  decides nothing else.
- PostgreSQL holds all cells, note text included. The bucket holds files only.

### Commands

- A client sends commands, such as "set the title of this item". It does not
  send items, and the answer does not return them.
- Every command that changes a cell names its base: the version that the user was
  looking at when they began to edit. The server applies it if the cell still has
  that version. If the cell has another version but already the value that the
  command sets, the answer is `applied` and nothing is written. The cell keeps its
  version. Otherwise the answer is `conflict`. The client keeps the
  refused text and shows both versions.
- A command that builds on an edit still waiting in the outbox names that
  command as its base. It succeeds if the earlier one was applied and wrote the cell. An edit that started
  from another version, for example in a second tab, is a conflict on the device
  already, and the client shows both texts.
- A purge names a digest of the versions of all cells of the record that the user
  saw. It fails when any cell has another version or a cell was added. The last version of
  the record alone is not enough: an own edit that is applied first would hide the
  edit of someone else before it.
- A membership, such as a tag on an item, is a cell with the value true or false
  and follows the same rule. A tag that two devices add is no conflict.
- A command is valid for 90 days from the time in its id, like a ticket with a date.
  The server remembers the outcome of each command by account and id for a day longer.
  An id that belongs to another account, or to a cell with another value, is
  refused. A repeated command gets the first answer and changes nothing. A command
  that is at least 90 days old and has no remembered outcome is refused as expired, and
  the client keeps its text. So the server never decides a command whose outcome it
  has forgotten. It treats an outcome that is 91 days old as forgotten, whether or not
  the row is deleted yet. It measures both times on a clock that it stores for each
  library and that never goes back. A restore is the exception: it loses the decisions
  after the backup.
- The server decides a request in one transaction that locks the library's row.
  It takes the numbers under that lock, so they become visible in order.
- A command that breaks a rule gets an outcome of its own. It does not hold up
  the commands behind it.

### Changes

- A client asks for the cells with a number above the last one it has. The
  server returns their present state in the order of the numbers, and no older
  state. A page ends at the last number it contains, and never in the middle of
  a command.
- A deletion is a cell too and is never removed from the feed.
- A value that the server applied stays visible in the client until the feed
  has delivered its cell.

### Restore

- A restore from a backup starts a new epoch. Every request that
  sends commands or reads changes names its epoch, and the server refuses another one. Numbers are comparable within one epoch
  only.
- A client that learns of a new epoch keeps its commands as they are. It loads
  the library again into a second copy, shows the first until the second is
  complete, and lets the user edit in the meantime. Superseded in part by
  [ADR 1008](1008-restore-across-database-bucket-and-clients.md#commands-that-go-again):
  the client also puts back into its outbox each command that the server had
  applied and that it still holds.

### Files

- [ADR 1004](1004-files-in-the-bucket.md) decides how files move. A command
  attaches a file after its upload. Uploads wait in a queue of their own, so a
  large file does not hold up the commands.

## Alternatives

- Numbered commands. An earlier draft gave each copy a replica id, numbered its
  commands without gaps, and compared bases by library number. It needed rules
  for gaps, for confirmed outcomes, for a new replica after a restore and for
  two devices with one replica id. Two reviews found lost changes in it: a
  second restore gave one number to two versions, a tab with an old editor
  passed the check as the same replica, and a copied local database wrote over
  the original. One command that the server could not read also blocked all
  later ones. Versions that are never reused need none of these rules.
- Memberships without a base. The last command would win and no conflict could
  arise. A command repeated after its outcome was forgotten would then bring back
  a tag that someone had removed.
- Commands that stay valid for ever while outcomes are forgotten after 90 days. The
  series had this first. A command that returned after its outcome was gone needed a
  rule of its own, and under that rule a command that was denied could be applied
  later. A date on the command removes the case. The price is that a device which was
  away for more than 90 days gets its waiting edits back as texts to apply again.
- A general merge of concurrent edits (CRDT). It merges without asking, but two
  people who rewrite one abstract get a text that neither wrote. It also stores
  an editing history for each text. Cells with a base solve the common case,
  edits of different fields, and leave the rare one to the user. Notes edited
  by several people at once would need a new decision.
- The last write wins everywhere. It is simpler, and it loses a change of
  another person without telling anyone.
- A log of all commands as the feed. The client could replay it, but it grows
  without end and a new device would read all of history.
- Notes in the bucket. It makes two systems agree on each edit and gives search
  a second place to read from. The size of a note is bounded, and its text is
  one value, so it costs the server no more than its bytes.
- Whole items with an item version, as in the Zotero API. Two people who change
  different fields of one item get a conflict, and the memory problem stays.

## Verification

[A model](../../spec/sync.qnt) runs two clients against the server over a network that
loses and repeats messages. A user may edit from any value that their client ever
showed, which stands for editors left open. The model has the rule of the ticket with
the clocks of both sides, a restore, commands put aside, a second record with a parent,
a note whose text the feed leaves out, a rename of a tag, the commands that a client
sends again after a restore. It states eighteen properties.

- No command is decided twice in one history of the server.
- A command whose outcome the server holds is never called expired.
- A valid command that builds on no `early` one is decided when it arrives.
- No write replaces a value that its user was not looking at.
- Every edit stays in the log of its client with its text. One that the client holds as
  applied or refused was decided so by the server, with that text, and one that was
  replaced was never applied.
- The server decides no command while one that it builds on still waits at its client.
- A client does not hold a command as waiting or expired when its copy, a later command
  of its own or an answer that it received shows that the command was applied.
- The value that a client shows for an applied command has the version that the server
  holds at that number.
- A copy is complete up to its number.
- A client never shows less than a saved change of its own, unless a restore or a purge
  undid that change, and never shows a waiting edit of its own over a later one that the
  server confirmed. An edit that waits to go again after a restore stays on its screen.
- While a second copy loads, each cell on the screen of a client shows what it showed when the
  client learned the new epoch, unless the user has written it since.
- A copy holds the text of a large note that its own client wrote, as long as the client
  has kept that text. A client keeps no text of an edit whose place a later one took.
- A client that knows of a purge shows nothing else of the record, and no waiting edit
  of it.
- No live record is inside a purged one.
- A child is purged only with the record that it was in.
- No decision takes both names of a tag from an item that had one, unless an edit of the
  user removed the name that it saw.
- An applied rename leaves both cells with its id, its values and one number.
- For each command that the server applied and whose history a restore lost, a client that
  knows the new epoch holds it with its text, as waiting, refused or expired, or its user gave
  it up beside a value that the restored server has, with its text. A command whose place a
  later one took has that later one in the decisions of the server.

The base check makes the first and the fourth true where time plays no part. The others
depend on how the rules work together. One more property says that the copies become
equal once edits stop.

Each of [the instances](../../spec/sync_instances.qnt) allows one case, because TLC
cannot search the model with every case at once. The Nix check searches every state of
these thirty-eight and finds no violation.

| Instance | Case | States |
| --- | --- | --- |
| `syncPages` | two cells and pages of the feed | 82,532 |
| `syncConverges` | one edit for each client, with convergence | 21,668 |
| `syncRecords` | a purge against an edit | 51,812 |
| `syncCreation` | a creation put aside with an edit of the new record | 73,068 |
| `syncEqual` | two clients set the same value | 21,668 |
| `syncEqualEdit` | an edit on a value that was applied as equal | 70,349 |
| `syncAside` | a command put aside and one that builds on it | 54,922 |
| `syncAsideConverges` | the same, with convergence | 28,012 |
| `syncOvertake` | an answer or a page delivered before an earlier one | 177,728 |
| `syncRestore` | a restore, with convergence | 28,133 |
| `syncRestoreTwoEdits` | a restore with two edits | 86,757 |
| `syncPagesAfterRestore` | pages of the feed after a restore, while the other client writes two cells | 1,693,916 |
| `syncTwoRestores` | two restores with an edit between them | 1,028,632 |
| `syncResendAfterRestore` | a write that the restore lost goes again, while the other client can write | 163,785 |
| `syncResendPurge` | an edit and the purge that names its version, both lost and sent again | 140,253 |
| `syncResendSplit` | an edit of a child and the purge of the family, with requests that fail alone, before and after the restore | 2,706,351 |
| `syncResendCreation` | a creation and an edit of its record go again and can go aside | 398,693 |
| `syncResendLost` | a list after the restore that leaves the library out, and a later one that names it | 1,212 |
| `syncResendDecide` | a chain of two edits of a large note that the backup cut, refused while the second copy loads | 247,529 |
| `syncResendDraft` | a draft, a revision of the other client, a final text and an edit of a second cell, all sent again after a restore, from the state right after it | 355,117 |
| `syncResendEqual` | a draft and a final text that the server applied with the version of the other client, who made the same fix first, sent again after a restore, from the state right after it | 17,267 |
| `syncResendCovered` | a draft, a revision of the other client and a final text of a large note in the backup, and a correction after it that took the place of the final text, sent again after a restore, from the state right after it | 536,775 |
| `syncResendBehind` | an edit of each of two cells in the backup and a later one that took the place of the first, sent again after a restore, with the second copy in two pages, from the state right after it | 294,317 |
| `syncTickets` | the ticket, a client clock that is off, a server clock that goes back | 71,020 |
| `syncTicketsRestore` | the ticket with a restore | 868,086 |
| `syncExpired` | an expired command and an edit that builds on it | 336,317 |
| `syncLateAnswer` | an answer that comes after `expired` | 6,638 |
| `syncEarly` | an `early` command and an edit on it that sets the old value back | 83,036 |
| `syncFamily` | a child created against the purge of its parent | 164,356 |
| `syncFamilyMoved` | a child moved against the purge | 154,820 |
| `syncFamilyWhole` | a purge of a record and its child against an edit of the record or a move of the child | 262,340 |
| `syncFamilyCreation` | a child created in a record whose creation was put aside | 194,094 |
| `syncMoveReplaced` | a move that another one replaces, with a creation put aside | 578,993 |
| `syncNote` | the text of a large note after an edit | 98,308 |
| `syncNotePurge` | the text after a purge | 173,764 |
| `syncNoteRestore` | the text after a restore | 43,150 |
| `syncRename` | a rename of a tag against an edit of either name | 565,924 |
| `syncRenameForgotten` | a rename whose outcome the server forgot, with an edit that builds on it | 1,027,120 |

The copies become equal in `syncConverges`, `syncRestore` and `syncAsideConverges`.
The property assumes that a request which is sent again and again is received and
answered at some time, and that a client does not put off for ever a step that stays
possible. In `syncAsideConverges` the network loses messages and does not repeat them.
With repeats the model can deliver the answer to an old request for ever in place of the
one that the client waits for. That comes from the one place that the model has for an
answer, not from a rule.

Twelve larger instances are sampled and not searched: `syncTwoEdits`,
`syncTwoEditsPages`, `syncRecordsTwoFields`, `syncCreationTwo`, `syncEqualTexts`,
`syncReplace`, `syncParts`, `syncAsideTwo`, `syncRestorePages`, `syncResendConflict`,
`syncRenameExpires`, and `syncEverything`, which allows every case at once. A sample is 5,000 runs of 40 steps, and 10,000 for the last one.
TLC searched five of them in full by hand, which takes four to seven minutes each:
`syncTwoEdits` and `syncParts` with 2,194,982 states, `syncReplace` with 1,913,564,
`syncCreationTwo` with 1,301,882 and `syncAsideTwo` with 5,106,698. A part that begins
with the oldest command is a request that the client sent before, and the network
repeats requests, so `syncParts` adds no state. `syncTwoEditsPages`,
`syncRecordsTwoFields` and `syncEqualTexts` did not end in fifteen minutes each. By
hand TLC also searched larger forms of the instances with a restore, with answers that
overtake, with an expired and with an `early` command, of 0.7 to 3 million states each.
It found no violation. `syncResendRename` has a rename beside a restore, a tag that one client
adds, renames and adds again offline, and a rename whose old name the other client puts back,
and its traces run in the check. With the edits of one client TLC had not ended its search at six
million states.

`syncRestorePages` has a restore while the feed comes in pages and another client
writes. TLC did not end its search in forty minutes and had found 29 million states.
An instance with fewer commands cannot stand for it. The rule that the first copy is shown until a page
ends at the `head` that it names matters only when the client that loads its second copy
has a write that the backup kept, and the other client writes two cells after the
restore. So `syncPagesAfterRestore` is the same instance from the state right after the
restore. The backup kept a write of the first client, that client knows of the write,
and no message is on its way. A trace of the check shows that the model reaches this
state, and the check searches every state from there. By hand, the same search without
the rule found a client that shows less than a saved change of its own, after 10,038
states, while clients did not send their edits again after a restore. Now the client's
own write goes again and shows over any copy, and the search without the rule finds no
such state in 1,255,312 states. `rebuild_test` shows the rule on the copy itself. What
the clients do before the restore, and a restore that takes the write away, stay in the
sample of `syncRestorePages`.

For each searched instance the check also shows that it reaches its case, with a trace
or with a sample.

[Seventy more instances](../../spec/sync_variants.qnt) and two tests each drop a
rule, and the check expects each to break a property.
One rule of the model has no such instance: that the text of a note is stored only when
its answer has the epoch of the copy. A version is the id of one command, and a command
has one text, so the version decides alone. TLC searched two instances without the rule,
of 22,390 and 13,218,723 states, and found no violation.

[A small model](../../spec/tickets.qnt) has the rule of the ticket alone, over a longer
time. TLC searched all of its 328,579 states, and all 2,011,847 with a restore. No
command is decided twice in one history, none is called expired while its outcome is
known, and a valid command is accepted. Six variants each break one of the three: no
expiry, an outcome kept only as long as the command is valid, no check for a time ahead
of the clock, the expiry checked before the remembered outcome, a server that trusts a
clock that went back, and no day of tolerance.

Writing the model down found three gaps, which [the API](../API.md) closes. A
command that builds on one put aside has to go with it. An edit of a text that the
server never received is a conflict on the device. An answer that arrives after the
purge of its record must not bring a value back.

Extending the model found eight rules that the API had left open and now states. The
model holds each one, and the instance without it breaks a property. A command also builds on the one
that creates its record or the parent that it names. Commands that were put aside go
out oldest first, and one that builds on another waits for its outcome. A client that
learns of a purge shows no waiting edit of the record. A client keeps the text of a
large note of its own when the feed delivers the entry without it. A creation or a move
into a purged record is refused, and a purge takes a record with its child or nothing. After
a restore the first copy is shown until a page of the second ends at the `head` that it
names. An edit that replaces another waits for what it builds on itself, and not for what
the replaced one built on. A command put aside waits also for one in the outbox.

The model forgets an outcome at any time after 91 days. The server forgets it at 91
days exactly, which is one of the times that the model allows.

The server is stricter than the model in one place, on purpose. In the model a purge
builds on an `early` command when its digest names the id of that command as a
version, and the model reads the versions out of the digest. The digest that a client
sends is a hash and does not show them. So the server answers a purge with `early`
when an `early` command of the same request changes or purges a record that it deletes,
or creates or moves a record below one of them. The model has no collections and no
links. The server also answers `early` to a command
that names the record of an `early` creation as its collection or as the other item of
a link. An `early` answer decides nothing, and the client sends the command again, so
the wider rule can only delay a command. The third property holds on the server with
this wider meaning of building on. The model stays as it is.

The model does not show that the API as a whole is right. It leaves out permissions,
limits, a command on several cells other than a creation and a purge, more than two
records, the purge of a child alone, the trash, an id that is used for two commands, and time
together with convergence. It counts three units of time where the API has 90 days and
one where the API has a day.
[The file protocol](../../spec/uploads.qnt) has a model of its own, and so has
[the file of an edit that goes again](../../spec/held_file.qnt) after a restore. The prototype has
to test these points.

## Consequences

- A restore loses the changes that were acknowledged after the backup. The
  clients do not send them again in the first version. This is a stated exception
  to the promise that no edit is lost. Superseded by
  [ADR 1008](1008-restore-across-database-bucket-and-clients.md#consequences): a
  restore loses such a change only when no device holds it any more.
- An operator who restores a backup has to follow
  [ADR 1008](1008-restore-across-database-bucket-and-clients.md). A restore
  without a new epoch can hide changes from clients.
- Writing a new version for an equal value would be wrong. The person who had set the
  value first would get a conflict on their next edit, although the value never changed.
- A user with several waiting edits of one cell gets a conflict for all of them
  if the first is refused. The client shows only the last text.
- Commands on one library run one after another. The lock is held for a batch,
  so the batch limit also bounds the wait.
- Deletions take space forever. Removing them needs a rule for clients that
  return after it.
- A purge deletes a record with every record below it, and its digest names
  the cells of all of them. [API.md](../API.md#digest-of-a-purge) has the
  rule.
- Every cell carries a version of 16 bytes. 100,000 items give millions of
  cells. The size and the write cost have to be measured in the prototype.
