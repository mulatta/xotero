# ADR 0007: Verify uploads in the bucket and share objects by MD5

- Status: Accepted
- Replaced by: [ADR 1004](1004-files-in-the-bucket.md). Task 1110 deleted the upload code that followed
  this record. The retirement queue and the collector still follow it. ADR 1004 changes how long a
  key is refused
- Date: 2026-12-13
- Supersedes: [ADR 0003](0003-direct-object-storage-uploads.md)

## Context

[ADR 0003](0003-direct-object-storage-uploads.md) sends every upload to the
bucket through a signed S3 POST policy. The policy names a staging key. At
registration xotero copies the staging object to its final key and reads the
copy to check its size and MD5. The read sends every byte through xotero, so
registration takes time in proportion to the file. The staging object doubles
the stored bytes until its retirement.

A sandbox probe posted to the pinned RustFS with a policy that carries an
exact `Content-MD5` condition. It ran each case once.

- RustFS stored a body whose MD5 matched the condition. It rejected a body
  with another MD5, a changed field and an omitted field, and stored nothing.
- `HEAD` returned the hex MD5 of the stored bytes as the `ETag`.
- RustFS tests a policy's expiry when the request starts. A POST that began
  before the expiry and ended after it was stored.
- A POST whose connection dropped halfway left no object.
- A policy cannot limit a key to one write. RustFS accepts `If-None-Match`
  as a policy condition and stores a second POST all the same.

The dataserver names an attachment object by the MD5 of its bytes, keeps one
bucket for all libraries, and answers an upload of bytes it already holds
with `exists` and no transfer.

## Decision

- Every upload authorization still returns a signed S3 POST policy in the
  dataserver's shape. No upload passes through xotero.
- The policy requires the exact authorized size and the exact `Content-MD5`
  of the authorized bytes. The bucket refuses any other body.
- The policy names the final key. The key is made from the MD5 of the
  uploaded bytes, and all libraries of the deployment share it. There is no
  staging key and no copy.
- Registration sends one `HEAD`. It checks that the object exists, that it
  has the authorized size and that its `ETag` is the authorized MD5. It keeps
  its checks of the pending row, the permission and the item. xotero reads
  no uploaded byte. The PDF delta path keeps its verified read, because
  xotero builds those bytes itself.
- An upload of bytes that the deployment already holds is answered `exists`
  without a transfer. The attachment gets a file row that names the existing
  object. The deployment holds a file when a file row names its key. xotero
  decides that inside the transaction that adds the new row. It does not
  ask the bucket, because the collector can delete the object between the
  answer and the new row.
- xotero sets no single-write condition. A policy cannot require one on the
  pinned RustFS, and with a shared key it would fail the second of two
  uploads of one new file.
- A policy lasts less than the 300 seconds of ADR 0003. It has to cover only
  the time until the POST starts. The value comes from a measurement of the
  pinned Web Library. That time is not a constant. The client builds the
  request body after the authorization arrives, so the wait grows with the
  file, and the lifetime has to cover the largest file a deployment allows.
- Objects are deleted from the retirement queue only. A collector run takes a
  key whose wait has passed. In one transaction it checks again that no file
  row and no pending upload names the key, and writes a mark on the queue row
  with a fresh token and the time until which the delete it is about to send
  can still take effect. Only then does it send the delete. It holds no lock
  while the bucket answers, and several runs may work at once.
- The delete is sent as a signed URL with a short expiry. The bucket refuses a
  signed request once its expiry has passed, so the time on the mark is the
  time of signing plus the expiry and a margin for the bucket's own work and
  for a difference between the clocks. A timeout on xotero's side does not
  bound a delete, because the bucket carries out a request that xotero gave up
  on.
- An answer changes the queue row only if the row still carries the token of
  the send that the answer belongs to, and only once the time on every earlier
  mark of the key has passed. Then `deleted` or `no such object` removes the
  row, and a refusal puts the key back on the queue. No answer, an answer that
  says neither, or a collector that stops after sending leaves the mark, and a
  later run sends the delete again.
- Cleanup removes the pending row of an upload that was never registered
  once the policy lifetime, the longest time a request body may take and a
  margin have passed, and puts the key on the retirement queue. It does not
  delete the object itself. A cleanup that checks for references and then
  deletes can delete an object that was registered in between.
- A retired key waits for the same three times before the collector may
  take it, so that a POST still on its way lands before the deletion.
- An authorization answers by what the database holds, in one transaction.
  When a file row names the key it answers `exists`. When the key carries a
  mark it answers `503` with `Retry-After`. When the key is only queued it
  removes the queue row and issues an upload, as for a file the deployment
  never held. A queued key is never answered `exists`, because cleanup also
  queues the key of an upload that never arrived, and that key has no object.
  Registration keeps its `HEAD` outside the transaction.
- One deployment is one tenant. Every account that may upload to some library
  is trusted with the attachment bytes of the whole deployment.

## Consequences

- Attachment bytes no longer cross xotero on upload. Registration costs one
  `HEAD` whatever the file size. The copy, the verification read and the
  deletion of the staging object are gone.
- The deployment stores a file once, however many attachments in however many
  libraries have its bytes.
- The bytes of a file are no longer private to its library.
  - An account that can make two files with one MD5 can make other libraries
    receive the file it uploaded. MD5 collisions are cheap to make.
  - An account that knows a file's MD5 can attach the file to its own item
    and download it, and can learn whether the deployment holds it.
  - Items, notes, annotations and the permissions on them are not shared. A
    request for another library's item or file stays refused.
- xotero relies on the bucket for two things: it enforces the `Content-MD5`
  condition, and it reports the MD5 of a form upload as the `ETag`. An
  integration test holds the pinned RustFS to both. The `ETag` comparison
  runs on every registration, so a bucket that reports another `ETag`
  registers nothing, and xotero runs no check at startup.
- A registered object can be written again while a policy for its key lasts.
  The bucket accepts only bytes of the same MD5, so the write changes the
  stored bytes only for a collision.
- A slow POST can land after its policy expires and after its pending row is
  gone. The cleanup delay has to cover the longest body time for that reason.
- A key outlives one object. An upload of a file whose object is being deleted
  is refused with `503` until the mark clears. When the bucket answers the
  delete, that lasts as long as the request. Without an answer it lasts until
  the signed request has expired and a later run got a definite answer.
- A file that was deleted and whose object still waits on the queue is
  uploaded again and not reused.
- The pinned Web Library retries an upload authorization twice and does not
  read `Retry-After`. It has created the attachment item by then, so a `503`
  it gives up on leaves an item without a file and shows an error. The
  `web-library` package patches it to retry six times, after 1, 2, 4, 8, 16
  and 32 seconds, which covers the 50 seconds after signing. A mark that
  outlasts them, because the delete got no answer, still fails the upload.
  A client that reads `Retry-After` with a limit of at least 50 seconds needs
  no patch.
- The bound on a sent delete rests on the bucket's check of the signing time.
  The clocks of xotero and the bucket have to agree to within the margin, and
  xotero cannot enforce that.
- A [model of the design](../../spec/uploads.qnt) holds its properties with
  several collector runs at once and yields a counterexample when a rule above
  is dropped. An earlier form of this decision had the collector claim a key
  with a lease and refuse authorizations for a wait after the deletion. The
  model showed that no finite wait made that refusal truthful once a delete
  failed, and the form was given up.
- xotero does not observe a failed post to the bucket. That failure shows in
  the object-storage logs and as an authorized upload that is never
  registered.
- The upload contract fixtures, the upload tests and the isolation tests
  change with the code. Two attachments with the same bytes then share a
  storage key.
