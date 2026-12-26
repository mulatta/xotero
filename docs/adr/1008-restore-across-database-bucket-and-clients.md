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

The clients act as [ADR 1002](1002-commands-and-change-feed.md#restore) says. Their
outbox is sent after the user has logged in again.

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

## Consequences

- A restore takes longer than today, because it looks at every object once.
- Every user logs in again, and every script needs a new key.
- Changes that were acknowledged after the backup are lost.

## Open

- Whether clients send their acknowledged commands again after a restore. They still hold
  some of them, and the protocol allows it. Not in the first version.
