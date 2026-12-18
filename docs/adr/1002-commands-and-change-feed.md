# ADR 1002: Sync with commands and a change feed

- Status: Accepted on conditions on 2026-12-18. The
  [roadmap](../ROADMAP.md#conditions-of-the-acceptance) lists them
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
- The server remembers the outcome of each command by account and id for 90 days.
  An id that belongs to another account, or to a cell with another value, is
  refused. A
  repeated command gets the first answer and changes nothing. After that time the
  base check still keeps a repeated command from undoing a later change.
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
  complete, and lets the user edit in the meantime.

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

[A model](../../spec/sync.qnt) runs two clients against the server over a
network that loses and repeats messages and lets requests overtake each other.
A user may edit from any value that their client ever showed, which stands for
editors left open. The model states eight properties.

- No command applies twice.
- No write replaces a value that its user was not looking at.
- Every edit is waiting, put aside, replaced by its own user, refused on the
  device or decided, and the client is told the true decision.
- A copy is complete up to its number.
- A client never shows less than a saved change of its own, unless a restore or a
  purge undid that change.
- A command whose version the cell still holds is never answered with a conflict,
  even after the server forgot its outcome.
- No command is refused only because the server has not decided the one it builds
  on.
- A client that knows of a purge shows nothing else of the record.

The base check makes the first two true by itself. The others depend on how the
rules work together.

The Nix check searches every state of small instances: two cells, purge, creation
with forgotten outcomes, equal values, forgotten outcomes, and commands put aside.
The copies become equal once edits stop in an instance with one edit for each
client. TLC was also run by hand on larger instances with replaced commands, parts
of an outbox, commands put aside and creation, and on convergence with purges and
with commands put aside. It searched every state and found no violation. Restores
and answers that overtake each other are sampled, as is one instance that allows
everything at once. An earlier form of the model with one restore was searched in
full. Convergence after a restore was not checked.

Twenty-four more instances and one test drop a rule, and the check expects each to break a
property.

Writing the model down found three gaps, which [the API](../API-NEXT.md) now closes. A
command that builds on one put aside has to go with it. An edit of a text that the
server never received is a conflict on the device. An answer that arrives after the purge
of its record must not bring a value back.

The model does not show that the API as a whole is right. It leaves out
permissions, limits, more than one record, parents and the trash.
[The file protocol](../../spec/uploads.qnt) has a model of its own. The
prototype has to test these points.

## Consequences

- A restore loses the changes that were acknowledged after the backup. The
  clients do not send them again in the first version. This is a stated exception
  to the promise that no edit is lost.
- An operator who restores a backup has to follow
  [ADR 1008](1008-restore-across-database-bucket-and-clients.md). A restore
  without a new epoch can hide changes from clients.
- Writing a new version for an equal value would be wrong. A review found the case: a
  forgotten command that is repeated would become the version of a value that someone
  else had set, and a later command that builds on it would overwrite that person.
- A user with several waiting edits of one cell gets a conflict for all of them
  if the first is refused. The client shows only the last text.
- Commands on one library run one after another. The lock is held for a batch,
  so the batch limit also bounds the wait.
- Deletions take space forever. Removing them needs a rule for clients that
  return after it.
- Every cell carries a version of 16 bytes. 100,000 items give millions of
  cells. The size and the write cost have to be measured in the prototype.
