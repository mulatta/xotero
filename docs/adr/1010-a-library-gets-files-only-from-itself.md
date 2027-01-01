# ADR 1010: A library gets file bytes only from itself

- Status: Proposed. The owner decided on 2026-12-29 that a copy into another library owns its
  file
- Date: 2026-12-29
- Replaces: in [ADR 1004](1004-files-in-the-bucket.md), where the command
  `attachment.set_file` may take its file, the answer `present`, and the section Security

## Context

ADR 1004 lets `attachment.set_file` take its file from a file row of any library. A credential
that may change the files of one library and knows the SHA-256 of a file of another library can
attach that file and then read it. ADR 1004 states this as the exception of one tenant.

A copy of an entry into another library that names the SHA-256 of the source and sends no bytes
depends on the source library until its command is applied. A purge or a replacement in the
source before that leaves the copy with `file_missing`. The tests of the first copy found such a
purge in another tab, on another device, and after both libraries were lost and readmitted. A
guard on the copying device closed none of them, because the device does not see the other tab
or the other device in time. A replacement of the file in the source does the same without any
purge. Zotero copies the file on the copying client and uploads it as the copy's own
(`copyAttachmentToLibrary` in `chrome/content/zotero/xpcom/attachments.js`).

`finish` sends one `HEAD` of the key and takes any object with that key. If the command looked
only in its own library and nothing else changed, a client could ask for a form, never post, and
finish an upload of bytes that another library had put in the bucket.

## Decision

- A file reaches a library only from that library. `attachment.set_file` in library L applies
  when a file row of L holds the SHA-256 and no restore lost its bytes, or when the account has
  a finished upload of it in L, which the command uses up. The rows of other libraries do not
  count.
- `POST …/uploads` answers `present` only when a file row of L holds the SHA-256.
- The form names its upload in the field `x-amz-meta-xotero-upload`. `finish` compares that
  field of the object with the upload, besides the size and the SHA-256. When another upload
  wrote the object last, `finish` answers `409 not_uploaded`, and the client posts again. The
  server therefore inserts the upload row before it signs the form. A repeated `finish` of a
  finished upload gives the first answer again and does not ask the bucket, so a later post of
  another upload does not take a finished upload back.
- A client that copies an attachment with a file into another library uploads the bytes there,
  as for a file that the user adds. The copy is all or nothing on the device, in two phases:
  1. The device prepares every file of the selection and holds its bytes for the copy, so that
     making room cannot delete them. It opens the bytes that it has and compares their SHA-256. A
     file whose bytes are gone or differ counts as absent. Absent bytes are downloaded from the
     source, compared with their SHA-256 and held the same way. The download needs the right to
     read the files of the source. Without a connection, an absent file refuses the whole copy,
     and so does every download that fails, also one that finds no file. The reason names the
     file, and the holds of the files that were held already end.
  2. The tab that asked for the copy confirms that the preparation succeeded. The confirmation
     lets the device save the copy and saves nothing by itself. Then one local transaction saves
     the records of the target and one upload for each file. From its commit on the uploads keep
     the bytes, as they keep the bytes of an added file.

  If the preparation fails, nothing of the copy is saved. The database may belong to the worker
  of another window, which goes on when the tab that asked closes. That worker therefore waits at
  most 10 seconds for the confirmation, and then ends the holds and saves nothing. The copy
  outlives the tab only once the transaction has committed, so the tab warns before it closes
  until it hears that the copy is saved. A tab that closes before it confirms leaves nothing of
  the copy. One that closes after it confirms and before the commit leaves the copy if the
  transaction commits, and nothing if the worker gives the database up first. After the commit
  the next owner of the database sends the uploads, and answers a repeated confirmation whose
  answer was lost with the saved copy, even if the source has purged the file since.
- The copy moves a file that the device can name. An attachment whose URL the device has, but not
  yet the command that set its file, is not an attachment without a file. Whether the copy then
  refuses the selection or lets the user copy only the link is left to the client that builds the
  copy.
- Only a tab with a stored copy copies files into another library. A tab without "Remember this
  device" keeps its database and its files in memory, and both end with the tab. If the user
  closed it after the server took the records and before the post ended, the copy would keep
  attachments without a file. Such a tab refuses a selection that holds a file before it saves
  anything, and asks the user to sign in with "Remember this device" to copy files.
- The update that brings this rule ends every upload that was made before it. Its migration
  deletes every row of `uploads` and queues each of their keys that no file row names, as
  `xotero restored` does with the uploads of a backup. File rows and their objects stay. A
  device whose upload was ended gets `404` from `finish` or `file_missing` for its command, and
  uploads the file again from the bytes that it kept.
- The bucket keeps one object for each SHA-256, for all libraries. The collector keeps it while
  an upload, or a file row that no restore marked missing, names the key. This is how storage
  is shared. No client can use it to get bytes.

## Security

A credential can make the server attach the bytes of SHA-256 `h` to an attachment of library L
only when it may change the files of L at the moment the server decides the command, and one
of these holds:

1. L holds a file row with `h` whose bytes no restore lost. The right to change files includes
   the right to read them, so the credential can read those bytes already.
2. Its account finished in L, less than 7 days before, an upload of `h` whose own form wrote the
   object. The form and `finish` each need the right to change the files of L, and the bucket
   takes for that form only bytes whose SHA-256 is `h`.

Knowing `h` gives nothing. A key without `files` still reads `h` in the cell `file` of every
library it reaches, and `h` gives it no bytes. An upload row from before this rule could have
been finished on an object that another upload wrote. The migration deletes all of them, so
none can serve a command.

What is left:

- `503` on `POST …/uploads` says, for at most 51 seconds, that the bucket is deleting an object
  with this key. That is one bit about another library, and no bytes.
- A credential that holds the bytes attaches them in every library where it may change files.
  It has them already.
- A signed download URL works for anyone who has it until it expires, as ADR 1004 says.
- The operator of the bucket reaches the files of every library.

## Consequences

- Bytes that a user adds in a second library are posted again. Storage does not grow, because
  the post writes the same object.
- A copy of one item with one PDF costs this, without retries. A file other than a PDF sends no
  text, so it makes one request to xotero less. The counts are inferred from the steps of the
  client and have not been measured.

  | The target | The device | Requests to xotero | Requests to the bucket | The device sends | The device receives |
  | --- | --- | --- | --- | --- | --- |
  | Lacks the file | Holds the bytes | 6: 1 `uploads`, 1 `finish`, 2 `commands`, 1 `changes`, 1 text | 1 post | The file | Nothing |
  | Lacks the file | Lacks the bytes | 7: the same and 1 `files/<attachment>` in the source | 2: 1 download, 1 post | The file | The file |
  | Holds the file | Holds the bytes | 5: `uploads` answers `present`, so no `finish` | None | Nothing | Nothing |
  | Holds the file | Lacks the bytes | 6: the same and 1 `files/<attachment>` in the source | 1 download | Nothing | The file |
  | Either | Lacks the bytes, offline | None. The copy is refused | None | Nothing | Nothing |

  A target that answers `present` saves 1 `finish` and the post, and the text still goes. A `409`
  after the post of another upload adds 1 `uploads`, 1 post and 1 `finish`, because the client
  asks for a new form after a `409`. A `file_missing` adds 1 `uploads`, 1 post, 1 `finish` and 1
  `commands`. A tab without a stored copy makes no request for a copy with files, because the
  copy is refused before it saves anything.
- Two uploads of the same bytes at the same moment can each make the other's `finish` answer
  `409`. The client posts again.
- No purge, replacement or cleanup in the source library takes the file of a copy. The copy's
  upload and its bytes on the device belong to the copy. The collector deletes no object while
  the copy's upload or file row names the key, unless a restore marked that row missing.
- An upload that a device had begun or finished before the update and not yet attached costs
  one more post after the update.
- A restore loses a copy's command that the server applied after the backup only when no device
  holds it any more, as [ADR 1008](1008-restore-across-database-bucket-and-clients.md) decides for
  every command. The device keeps the bytes of its file until the restored server serves them, as
  long as the bytes were still on the device when it learned the new epoch: an opened file can give
  way to make room before that. When the library as the restored server holds it names other bytes
  on the attachment, because a later edit replaced the file, the bytes go, and after a refusal they
  stay for the user, as ADR 1008 says.
- [The model](../../spec/uploads.qnt) gives each attachment a library and gains two
  invariants. `filesBacked` says that an attach takes its file from a row of its own library, or
  from an upload of its own library whose own post landed and which is finished, unexpired and of
  the same SHA-256. The trace `attachLaterTest` checks that the attach uses that upload up.
  `librariesApart` says that no step of one library makes a file of another library
  unattachable. The variant `uploadsAnyLibrary` keeps the rule of ADR 1004 and breaks
  `librariesApart`. The variant `uploadsFinishByKey` takes any object at `finish` and breaks
  `filesBacked`. Accounts are not in the model.
- The server rests on these answers of the bucket. The tests of
  [the bucket](../../integration/tests/bucket_contract.rs) with `writer` in their names show
  them for the pinned RustFS:
  - A form whose `x-amz-meta-xotero-upload` differs from the policy, or lacks it, is refused,
    and nothing is stored.
  - `HEAD` returns the size, the checksum and `x-amz-meta-xotero-upload` of the same post.
  - A post with the form of a second upload over a key that the bucket holds is stored, and
    `HEAD` then names the second upload.
  - A post that the bucket refuses over a key that it holds leaves the bytes and the
    `x-amz-meta-xotero-upload` of the earlier post. The refusals are other bytes, a changed
    field of the upload and a policy that expired.

## Alternatives

- Uploads of an account, with the target libraries named at `finish`. One post serves several
  libraries for 7 days. It moves two routes, adds a table of references, and gives one upload
  several consumers.
- A copy by reference on the server, from an attachment that the credential may read. No byte
  moves, and it costs one request. A copy made offline reaches the server later, and by then the
  source can have purged or replaced the file.
- Keep the rule of ADR 1004 and keep a purged or replaced file row for 7 days, for credentials
  that may read the files of its library. It closes three of the five orders, keeps the rule
  that a known SHA-256 attaches bytes, and keeps a purged file reachable through its SHA-256 for
  a week.
- In a tab without a stored copy, a copy that posts and finishes every upload before it saves
  the records. A tab that closes before the save leaves only finished uploads, which expire. It holds
  only if the records and every `attachment.set_file` of the copy reach the server together, and
  the outbox does not promise that.
- A copy that saves its records first and asks for each upload afterwards, as an added file
  does. A tab that closes in between leaves attachments with no file and no upload to resume,
  and a purge in the source then takes the only bytes.
- A clean start at the update instead of the migration. [ADR 1009](1009-hard-break-before-alpha.md)
  allows it before alpha, and it would also leave no upload of the earlier forms. It deletes
  every library of an installation, with their files. The migration keeps them and costs one
  more post for each file that was not attached yet.
