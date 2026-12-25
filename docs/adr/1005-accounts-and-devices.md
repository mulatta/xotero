# ADR 1005: Accounts, permissions and devices with a copy

- Status: Accepted on conditions on 2026-12-18. The
  [roadmap](../ROADMAP.md#conditions-of-the-acceptance) lists them
- Date: 2026-12-17
- Replaces:
  [ADR 0008](0008-account-login-and-header-credentials.md)

## Context

ADR 0008 gave xotero its own accounts, opaque sessions and header credentials.
The code exists and is kept. A client with an offline copy adds three questions:
what a device may keep, what happens when a session ends while the device is
offline, and what losing access means.

## Decision

Kept from ADR 0008:

- xotero owns accounts and passwords, the login and account pages, the login lock,
  invitations and the rule that keeps one reachable administrator.
- Every request carries a credential in the `Authorization` header. No cookie is a
  credential. The server checks each credential in the database.
- A login gives an access token of 10 minutes and a refresh token that rotates. A
  session lasts 1 day, or 30 days with "Remember this device".
- A client in a browser gets a session through the authorization code with PKCE, and
  only if the deployer listed its origin. The desktop client gets a redirect of its
  own.
- The data API answers any origin, because no cookie carries authority.
- API keys are for scripts. The user chooses an expiry, 7 days unless they say
  otherwise, or none. A key cannot manage keys and can revoke itself.
- Federated login follows for beta, with linking and providers that do not speak
  OIDC. Self-registration, two-factor login, mail and settings for the lock and the
  default expiry follow after it.

Changed:

- The `Zotero-API-Key` header and the recovery keys from the deployment's manifest
  go. An operator with access to the host uses the commands there.
- A key names libraries, and for each whether it may write and whether it may read
  files. It can no longer hide the notes of a library that it may read.

Permissions, checked in the transaction that decides a command or reads a page:

| | Own library | Group: owner | Group: admin | Group: member | Not a member | API key |
| --- | --- | --- | --- | --- | --- | --- |
| Read records, notes, changes, export | Yes | Yes | Yes | Yes | No | If it names the library |
| Read files and their text, search in it | Yes | Yes | Yes | Yes | No | If it also has files |
| Change records, trash and purge | Yes | Yes | Yes | If members may edit | No | If it also may write |
| Change files and their text | Yes | Unless files are off | Unless files are off | If members may change files | No | If it has write and files |
| Change name, description and editing rules | | Yes | Yes | No | No | No |
| Add, remove and promote members, delete, hand over | | Yes | No | No | No | No |
| List the members with their names and roles | | Yes | Yes | Yes | No | No |
| Leave the group | | After handing it over | Yes | Yes | No | No |
| Lookup and conversion | Any signed-in account | | | | | No |

A member who may not change records changes no files. A purge of an attachment that has a
file needs the right to change records and none on files. A key without files still reads
the cell `file` of an attachment, with the name, the size and the SHA-256 of the file. It
cannot get the bytes.

A credential that reaches a library and lacks the right of a route gets `403`, and one
that does not reach it gets `404`. The route for commands needs reach only, and each
command without its right gets the outcome `denied`. A client hides and later deletes its
copy after a `404`, so a `404` for a missing right would cost the user a copy that the
account may still read.

One rule holds for a refused credential on every route. The answer is `401` when the
request carries no live credential: none, or one that is malformed, unknown, expired or
revoked. It is `403` when the request carries a live one of a kind that the route does not
take. A client therefore knows from the status alone whether a new login helps.

The list of the libraries names the role of the account to a session. A key gets no role,
because no role gives it a right. The list of the members gives the account id, the name
and the role of each. It answers `404` to every account outside the group. A member leaves by
removing their own membership. The owner hands the group over first, so a group always
has an owner.

An instance administrator manages every group as its owner does and reads no library
and no list of members without being a member.
The two settings for editing records and files exist today and are kept. The server lets
a member who may change records change the annotations of others too. The client offers
this for one's own annotations only, as Web Library does today. A key never has more
than its owner. The server does not refuse a key that asks for more when it is made. It
takes the lower of the two at each use, so the key follows its owner's rights when they
change.

Devices:

- The cookie that exempts a browser from the login lock is set only with "Remember this
  device".
- Without "Remember this device" nothing is written to the device. The client works
  online only, says that a change is saved only when the server has answered, and
  warns before a tab with unsaved changes closes.
- With it the copy is stored. It opens without a login while the device is offline,
  also after the session has ended. Syncing needs a login. A session that ended does
  not delete unsent edits.
- Each account has a local database of its own. An edit is sent only with a session
  of the account that made it.
- Signing out deletes the copy and the files on the device, in all tabs. If unsent
  edits, refused texts or waiting files exist, the client shows them and asks first. A
  file that is still being stored is a waiting file.
- A tab without "Remember this device" has no part in a stored copy of the same account.
  Signing out there ends the tabs without it. The stored copy stays, with its own
  session, and the screen says so.
- The account page can end a session and have its copy deleted. The device deletes
  everything at its next contact, unsent edits too. A session that expired or ended with
  a password change deletes nothing. The server keeps the order until the account is
  deleted, so that a device that was off for long still gets it. The user can withdraw
  the order until the device has received it. The account page names the device and its
  last use, and warns that the unsent edits on it are lost.
- Disabling an account deletes its copies. The server gives the same order to every
  session of the account with "Remember this device", also to one that had ended before.
  A device that is offline gets it at its next contact, and the unsent edits on it are
  lost. Enabling the account again does not take the order back, but the user can then
  withdraw it for each device that has not received it. To give the order to every device,
  the server keeps an ended session with "Remember this device" until the account is
  deleted. A tab without it stores nothing and only learns that its session has ended.
- When a member has lost access to a group, the client deletes the group's copy at the
  next contact with the server. It keeps the text of edits that were not decided,
  the refused texts and the files that were not attached yet, until the user dismisses
  them.
- The server applies the permission of the moment at which a command arrives. An edit
  that arrives while the role is too low is `denied` for good, within one history of the
  database. A restore loses the decisions after the backup. If access was lost and
  given back while a device was offline, its edits are applied as if nothing had
  happened.

## Security

- A stored copy is readable by anyone who can use that browser profile or that user
  account. The client does not encrypt it, because the key would lie beside it. Disk
  encryption is the user's part. The box says this where the user ticks it.
- Access that was taken away cannot be taken back from a device that stays offline.
  The same is true for a downloaded file.
- After a restore the server does not know the sessions that began after the backup. A
  device with such a session gets no order, and its copy stays until its user signs out.
- A script that runs in the client's origin can read the tokens and the whole copy.
  The rules in [ADR 1007](1007-web-and-desktop-client.md#security) exist for this
  reason. The origin of the client serves nothing else.
- The account page names each session by device, so a user can end a lost one. The copy
  on it goes only if the device connects again.

## Consequences

- The client has to tell the user which state it is in: offline, signed out with edits
  waiting, or online only.
- Without "Remember this device" every start loads the library again. With a large
  library that takes as long as a first load. The gate measures it.

## Open

- Whether the desktop client should keep the refresh token in the system's key
  store. Decided with the desktop client.
