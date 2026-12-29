# ADR 1008: Restore the database, the bucket and the clients together

- Status: Accepted on conditions on 2026-12-18. The
  [roadmap](../ROADMAP.md#conditions-of-the-acceptance) lists them
- Date: 2026-12-17

## Context

A restore takes the database back in time. The bucket and the clients do not go
back with it. Reviews of the sync protocol and of this plan found five faults at this
border. A number is given twice and hides a change. A delete that was accepted before
the restore removes a file afterwards. A finished upload that the restore brings back
vouches for an object that is gone. A revoked key or an old invitation works again. A
sequence gives the id of a lost group to a new one.

## Decision

A restored database must not be served before these steps are done. The order matters.

1. The operator stops the server and the collector.
2. The operator waits for the quiet time of a signed delete, which also covers a delete
   that the bucket has accepted and not finished. It is under a minute today. The
   operator also waits until the last signed form has expired and an upload that began
   under it has ended. Otherwise an object can arrive after step 4 has listed the bucket,
   and nothing would ever delete it. Restoring into a new bucket needs no wait.
3. The operator restores the database, and the bucket if it lost objects.
4. The operator runs `xotero restored`. The command can be repeated. It
   - deletes all upload rows, clears the marks on the retirement queue and queues their
     keys again,
   - compares size and SHA-256 of every file that the database names with the bucket, marks
     the missing ones, lists them and asks whether to go on,
   - queues every key in the bucket that the database does not name, so uploads made after
     the backup are collected once the longest upload time has passed,
   - ends all sessions and revokes all API keys, invitations, authorization codes and
     device cookies,
   - prints the roles, memberships and disabled accounts as the backup has them, with the
     time of the last change that the database records, and asks the operator to repeat
     later changes,
   - writes a new epoch.
5. The operator starts the server.

Accounts, libraries and records have random ids, as
[ADR 1003](1003-own-item-schema.md#storage) decides.

The clients act as [ADR 1002](1002-commands-and-change-feed.md#restore) says, and also send
again what the server had applied, as the next section decides. Their outbox is sent after the
user has logged in again.

### Commands that go again

A device sends again what the server had applied for it and the restore lost, as long as
it still holds the command. The owner decided this on 2026-12-29.

- A device holds what it needs to send each edit that the server applied once more, as a
  record of its own: the command, the values, and every version that the edit named, those of
  the digest of a purge and of the records below included. It stores the versions when the user
  makes the edit, because the digest does not show them. Neither the copy on the screen, nor the
  end of a value there, nor the loss of the library ends the record. Before, the device gave the
  command up once its copy showed the cell, which is about one round trip after the answer.
- The record ends 90 days after the time in the id of the edit, as long as a server decides the
  command. That ends only that the edit can go again: a value on the screen stays until the copy
  holds its cell.
- A record ends sooner when a later edit of the same device takes its place: an edit of the same
  one cell that names it as its base and wrote there. The later one then stands for both and goes
  again on the base of the first, as an unsent edit that replaces another one does. Without this
  rule a note that is saved every few seconds would keep every save for 90 days.
- When the device learns the new epoch, each edit that it holds waits again, under its id and in
  its place among its other edits. Each waiting edit that names one of its versions, by what the
  device stored, builds on it again. The outbox sends from the oldest, so an edit on its value, a
  purge that names its version and an edit of a record that it creates go after it, as the first
  time, and go aside with it when it fails alone. This holds also for a purge that was put aside
  before the restore. A waiting edit that builds on one that waits aside, or behind one, goes aside
  behind it, also an edit of the outbox that did not go again, so the wait goes down the whole chain.
  The device may hold that one as put aside while the server had applied both: the page proved the
  later one, and the answer that would have proved the first was lost. A page proves a rename and
  not the edit before it, because the rename writes both cells. An edit that the user made offline
  on the version of the rename would otherwise go out before it, be refused, and leave the item
  with one of its two names.
- A held `attachment.set_file` keeps the bytes of its file. In the transaction in which its edit
  waits again, or goes to the lost library, the bytes that are still on the device become an upload
  of the user's own again, in the library of the edit. An upload keeps its bytes, so neither a start
  of the client, nor making room, nor the loss of the library deletes them, while the downloaded
  files of a lost library still go. Such an upload is one of this library by this account, the kind
  that a command of the library may use also where only the files and the uploads of its own library
  count.
- An `applied` answer, also one that the backup kept, and a page that names the edit prove the edit
  and not the bytes: the backup of the bucket can be older than that of the database, and the
  operator can go on without the missing files. So the upload stays until the second copy is on the
  screen and the device has checked the attachment. The check compares the bytes, by SHA-256 and
  size, and not the whole value of the cell, because another user can have given the same bytes
  another name or content type. When the copy names other bytes, or the server serves the file, the
  upload ends as after any answer. A copy shown before an answer that the restored server decided
  anew holds the cell from before the edit, and the upload ends then too, because the server took
  the bytes from another attachment of the library.
  When the server answers that a restore lost the bytes, the device uploads them in the same library
  and sends a new edit on the version of the cell that the copy holds, with the name and the content
  type of the copy, which the server decides like the edit of a new file. The new edit brings back
  the bytes and changes nothing that another user stored. When the backup lacks the edit, the server
  answers `file_missing` unless a file of the library has the same bytes and the bucket kept them,
  and the device uploads the bytes and sends a new edit with the same base and value, as for any
  `file_missing`. With such a file, for example the same PDF on another attachment, the server
  applies the edit anew, and the check decides as after a kept answer. When the new edit or the
  upload is refused, the bytes stay for the user to decide, as for any file that the server will not
  take. Before, a scan without text ended its upload after a kept answer, and a start of the client
  then deleted the only bytes while the server could not serve them. A new edit with the name of the
  device would put that name back over the one that another user gave the file.
- The server applies no equal value on another base for a file whose bytes a restore lost. So an
  `attachment.set_file` that took the place of earlier ones and goes again on the first base gets
  `conflict` also when it sets the value that the backup holds: the device set F, the backup holds
  F, the device replaced F with G and set F again, and the bucket lost F. The device takes this
  `conflict` of a held `attachment.set_file` as it takes `applied`: the upload stays, and once the
  second copy is shown the same check decides. When the copy names the same bytes and the server has
  lost them, the device uploads them and sends the new edit as above. When the copy names other
  bytes, the bytes stay for the user to decide, as for any refused file. When the server serves the
  bytes, the upload ends. The refusal is a change to decide when the copy holds another value than
  the refused edit, or when the new edit or its upload fails, and not when the new edit brought back
  the file that the user had set.
- The outcome of the new edit after an upload proves the bytes, because the server took them from
  that upload, so the row ends as for a file that the user added. A second restore can come before
  the device hears that outcome, with a database that kept the new edit and a bucket that lost the
  bytes. So each time that the device learns an epoch, every upload whose edit left before it leads
  to the check after its proof, as the held edit does. Before, the kept outcome of the new edit ended
  the upload, and making room deleted the only bytes while the server answered `404 file_missing`.
- When the first list of the new epoch leaves a library out, because the restored database lacks
  the membership, the device puts what it holds of that library with the other waiting edits of
  the lost library before it deletes the copy. It does not send them. They go out when a later
  list names the same library again, after the operator has repeated the membership, and the user
  can copy or give them up before that.
- Until the copy of the new epoch is shown, the screen keeps what it showed when the device learned
  the epoch, and over it only the edits that the user makes from then on. What the new epoch says
  about an edit from before it changes nothing on the screen in that time: not an outcome, not a page
  of the copy that loads, and not a choice of the user beside it. For this the copy on the screen takes
  in the values that the edits of the device show over it, those of the outbox included, before any edit
  goes again. The owner decided this on 2027-01-01. Two other ways were built first. One showed
  each value of the second copy that the device had written, page by page. Every list, every reader
  and every change of copy then had to agree on which copy gave which value, and where one did not, a
  rename added a tag to an item that another user had taken it from, and a copy to a group took the
  text of a note from one copy and its trash from the other. The other way showed the first copy with
  the edits of the device over it. When the server then confirmed an older text of a cell and refused
  the later text that had taken its place, the older one came back on the screen, and a copy to a group
  saved it, for example a name that the user had taken out. Blocking the copy to a group while the
  library loads was considered and not chosen.
- The user can therefore see a text that the restored server has refused, or a value that the restore
  lost, until the copy of the new epoch is shown. The change to decide names the refused text at once.
  An edit on such a value is decided like any edit on a copy that is behind.
- Once the copy of the new epoch is shown, an edit that still waits shows its value over it, also when
  it goes aside, because the server had applied it. A record that the copy holds as purged stays
  purged. An edit of a cell does not show over a later edit of the same cell of the device that the
  server applied, by the order in which the device made them, also when the answer names the version of
  another user who made the same change, and also when a still later edit took the place of that one.
  The device holds such an edit without its text, and no answer will name it again, but the record of
  the later edit says that the server had applied it. The earlier one still goes again. Otherwise a
  draft that fails alone would hide the final text, which the server confirmed, until its next try.
  And after a correction of the final text that the restored server refuses, the draft would show over
  the final text that the backup holds, and an edit on the screen would be refused on the device.
- The server decides it like any other command. A server whose backup kept the outcome
  answers with it and writes nothing. One that lost it decides the command anew, with the
  permission of that moment.
- A refused one is a change to decide like any other refused edit, with the text that the device
  held, at once. The client says that the server lost the change in a restore only for such a
  refusal. Until the copy of the new epoch is shown, the present value is not known, because the
  copy on the screen can hold the user's own value that the restore lost. Nor is it known while
  the copy holds a large note without its text. An edit whose place a later one took holds no text
  of its own, so the device asks the server for it. The choices that need the present value wait,
  for each refused edit, until its value is known.
- Every restore sends the held edits again, and the operator cannot turn this off for a restore
  that is meant to undo the edits of one device. An operator who wants those edits gone clears that
  device before it reaches the restored server. The owner decided this on 2026-12-31.

[API.md](../API.md#commands-that-go-again) has the rule for a client, and
[DESIGN.md](../DESIGN.md#what-a-device-holds-for-a-restore) how the client keeps the commands.

What a device holds is a record of its own and not the rows of its log, because three parts of
the client read or end those rows for the normal case. Cleanup ends the text once the copy
covers it, the loss of a library ends it, and the screen of changes to decide takes the present
value from the copy on the screen. A review of the first design found a loss through each of
them, and a fourth one through the rows of `need`, which name only edits without an outcome.

Two ways were compared. The other one waits until the second copy has loaded, compares it
with each held edit, and sends only the edits whose effect the copy lacks, on the version
that the copy holds. It sends fewer commands, and it applies an edit of a chain that the
backup cut in the middle, where the chosen way gets a `conflict`. But no edit could leave
the device while the library loads again, or a purge that waited from before the restore
would go before the edits whose versions it names. And two places would decide what goes
again. The [model](../../spec/sync.qnt) has the rule of the order, and the variant
`syncResendLast` that sends the held edits after the others breaks it. A
[model of its own](../../spec/held_file.qnt) has the bytes of a held file: a device without the
upload, or one whose answer or page ends the upload, loses them while the server cannot serve the
file. So does one that compares the whole value of the cell after another user gave the file a new
name, and one whose new edit carries the name of the device puts it back over that of the other
user. A device whose new edit after an upload crossed a second restore loses the bytes when the
kept outcome ends the upload.

### Settled while the command was built

- PostgreSQL does not record when a dump was made, and `pg_restore` does not keep it.
  The command prints the time of the last change in the database in its place. The
  backup is not older than that, and every change after the backup is lost.
- The wait of step 2 for uploads is asked and not only written down. The mark below
  says within a minute until when a server ran. The command names the time until which
  an upload can still arrive, and stops unless the operator goes on. A bucket without a
  mark brings no question. The wait for a delete is under a minute and stays a step of
  the operator, because a collector can run without a server and leaves no mark.
- The command stops when the mark in the bucket names another database, unless the
  operator confirms it with `--take-over-bucket`. Otherwise an operator who names a
  wrong bucket has the files of another installation deleted an hour later. A mark
  that cannot be read stops the command too. A bucket without a mark does not, because
  a new bucket has none. The command then says that it cannot tell whether another
  installation uses the bucket.
- Only `xotero restored --take-over-bucket` replaces the mark of another database or one
  that cannot be read. A server that finds such a mark warns, serves and leaves it
  alone. It reads the mark before each write, and the bucket refuses a write over a mark
  that has changed since that read, so a server that still runs does not undo a
  take-over. The command writes without a condition. The owner decided this on
  2026-12-25, and the condition on the write of the server on 2026-12-27. Before, the
  server wrote its own mark over the other one, and the command then no longer noticed
  a wrong bucket. The
  price is that a new database beside a used bucket has no mark of its own until the
  command has run, so a restore of it before that is not noticed. The command also ends
  every session and API key. The server, the collector and the command each say what
  they met and what can be lost.
- The collector deletes nothing from a bucket with such a mark until that command has
  run. The owner decided this on 2026-12-25. Before, only the look for late objects
  stopped, and the collector of one installation could delete an object that the other
  one still named. The price is that a new database beside a bucket that is in use gets
  no space back until then. A mark that the bucket does not give stops the deletes of
  that run too. The rule protects the installation that the mark names. That one still
  deletes what its own database no longer uses, also when the other one has the same
  file.
- A copy of an object often has no stored SHA-256, or one of its parts. The command
  then reads the object and computes the digest. Only the bytes prove that an object of
  the right size is another one.
- "Every key in the bucket" means every key that xotero can have written, which is a
  SHA-256 in hexadecimal. The command names any other object and leaves it alone. It may
  be a dump of the operator, and a deletion cannot be undone.
- The command does not run while a server or a collector runs. Both hold a lock in the
  database, and the command takes both locks.
- A command of a client whose value equals the cell of a file marked missing goes on to
  the file, so a client can bring a lost file back with an upload and the same value.

### The mark in the bucket

The server leaves an object in the bucket that says how far the database had come, and
refuses to start when that database is behind it. A false refusal stops a healthy
server and is worse than a restore that goes unnoticed, so the trial looked for false
refusals first. The [design](../DESIGN.md#the-mark-in-the-bucket) says how the mark works
and which restores it does not notice.

| Question | What the runs showed |
| --- | --- |
| A crash between the database and the bucket | The server, PostgreSQL or the bucket was ended 1,800 times in 12 runs, with a mark every 50 milliseconds. In 797 cases the end fell between the two, so the database was ahead. No start was refused, also with `synchronous_commit=off` in 4 of the runs |
| A bucket that was restored too | With the mark of the time of the backup, the server starts and notices nothing. With a mark from a change after the backup it refuses. Three runs each |
| A new empty bucket | The server starts, warns and leaves a mark. Three runs |
| A bucket that cannot be reached at the start | The server starts. The wait is under 0.1 seconds for a bucket that refuses, 1 second for a closed connection and 5 seconds for one without an answer. A server with a restored database ends 5 seconds after the bucket is back. Three runs each |
| How long a restore can go unnoticed | A server killed 5, 20, 40 or 55 seconds after its start had left no mark for a change made after the backup, and the restore went unnoticed. At 65 and 80 seconds and after a clean stop it was noticed. Three runs each. The limit is the 60 seconds between two marks |
| The cost for an idle server | In 10 minutes 10 statements of less than 0.2 milliseconds, 1 count in the database and 10 marks, one a minute. With a change every 10 seconds, 10 counts and 10 marks. Three runs each, with equal counts. The mark is written while nothing changes too, because its time tells the command how long an upload can still arrive |

Two false refusals were found and closed. With `synchronous_commit=off`, a crash of
PostgreSQL lost the count that the bucket already had, so the server now commits the count
with `synchronous_commit=on`. A new database beside a bucket that another database had
used was taken for a restored one, so the mark now carries an id of its database and only
the mark of the same database counts.

The runs in the table are from before the server read the mark ahead of each write. That
read is one more request to the bucket a minute and no more statements in the database.

The mark is adopted. One statement and one small object a minute is a low price
for a restore that would otherwise give a number twice and hide a change. Two refusals
remain that are right about the database and still unwanted. A replica that takes over
before it has the last commits is behind the bucket. PostgreSQL with `fsync=off` can lose
the count when the machine loses power. In both cases changes are lost, and
`xotero restored` is the right step.

## Security

- A restore can give a role, a membership or an old password back. No software can know
  this. Step 4 lists roles and memberships. For passwords it asks whether all of them
  must be set anew, which is right when a password was changed because someone else knew
  it.
- A backup of the database holds password hashes, all notes and all metadata. It is as
  secret as the server. Files are in the backup of the bucket.
- The commands that devices send again are decided with the roles and memberships that the
  restored database has, until the operator repeats the later changes.

## Consequences

- A restore takes longer than today, because it looks at every object once.
- Every user logs in again, and every script needs a new key.
- A change that was acknowledged after the backup is lost only when no device holds it any
  more. A device holds its own edits for 90 days, and an edit whose place a later one took goes
  with that one. So a change is lost when it came from a device that is gone or from a script,
  or when it is older than 90 days. A file is lost also when the device had deleted its bytes
  before it learned of the restore, which an opened file can be, to make room.
- An edit that goes again can be refused, because the backup lacks what its user saw or
  someone changed the cell after the restore. The user then decides, as for any refused edit.
  A chain of edits of one cell that the backup cut in the middle is refused too, with the
  user's own text on both sides, unless the last edit sets the value that the backup holds. It
  is then applied and writes nothing, except for a file whose bytes the restore lost: that edit
  gets `conflict`, and the device brings the bytes back as above.
- A restore no longer takes back an edit that a device still holds, because the device
  sends it again.
- Each device sends every edit that it holds once more, also those that the backup kept: one
  command in a request and a stored outcome each. A device keeps about one command for each
  cell that it changed in 90 days, with its creations and its purges.
- A file that the restore lost goes again in two steps: the held edit gets `file_missing`, or the
  check after its answer or its `conflict` finds the bytes lost, and the upload and a new edit
  follow. The new edit takes the name and the content type that the cell holds, so a name that
  another user gave the file stays. The new edit has another id, so an edit of the device that
  names the version of the first one, such as a purge of the attachment, is refused, and the user
  decides it. The same holds for a `file_missing` without a restore. Each held file costs one
  request for its address after the second copy is shown.
- [ADR 1002](1002-commands-and-change-feed.md) said that a restore loses what was acknowledged
  after the backup and that a client keeps its commands as they are. This record supersedes both
  passages.

## Open

- After a restore, a PDF whose text the backup lacks can stay out of the full-text search until
  later work. Its files and edits are not lost. The search is a lookup, and words that it misses
  lose no stored data, so this can wait.
