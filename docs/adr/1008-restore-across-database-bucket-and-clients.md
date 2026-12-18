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
     time of the backup, and asks the operator to repeat later changes,
   - writes a new epoch.
5. The operator starts the server.

Accounts, libraries and records have random ids, as
[ADR 1003](1003-own-item-schema.md#storage) decides.

The clients act as [ADR 1002](1002-commands-and-change-feed.md#restore) says. Their
outbox is sent after the user has logged in again.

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

- How a server notices that the command was forgotten. Until it can, this rests on the
  operator. A mark in the bucket with the last epoch and number could make the server
  refuse to start. Task 1119 tries it and records the decision here.
- Whether clients send their acknowledged commands again after a restore. They still hold
  some of them, and the protocol allows it. Not in the first version.
