# ADR 0007: Verify uploads in the bucket and share objects by MD5

- Status: Accepted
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
  decides that inside the transaction that adds the new row, under the lock
  of the key. It does not ask the bucket, because the collector can delete
  the object between the answer and the new row.
- xotero sets no single-write condition. A policy cannot require one on the
  pinned RustFS, and with a shared key it would fail the second of two
  uploads of one new file.
- A policy lasts less than the 300 seconds of ADR 0003. It has to cover only
  the time until the POST starts. The value comes from a measurement of the
  pinned Web Library. That time is not a constant. The client builds the
  request body after the authorization arrives, so the wait grows with the
  file, and the lifetime has to cover the largest file a deployment allows.
- One collector deletes objects, from the retirement queue. It claims a key
  only when no file row and no pending upload names it.
- Cleanup removes the pending row of an upload that was never registered
  once the policy lifetime, the longest time a request body may take and a
  margin have passed, and puts the key on the retirement queue. It does not
  delete the object itself. A cleanup that checks for references and then
  deletes can delete an object that was registered in between.
- A retired key waits for the same three times before the collector may
  claim it, so that a POST still on its way lands before the deletion.
- A key that the collector has deleted becomes usable again at
  authorization. While the collector holds a key, and for a short time
  after it has finished, an authorization for that key is refused. After
  that time the authorization clears the record of the deletion and
  proceeds. The wait covers a `DELETE` that xotero gave up on and that can
  still arrive. Registration keeps refusing a key that the collector holds
  or has deleted, and keeps its `HEAD` outside the transaction.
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
- A key outlives one object. An upload of a file whose object is being
  deleted, or was deleted a moment ago, is refused at authorization and
  succeeds when the client tries again. This holds for a key whose upload
  never arrived too, because cleanup retires that key all the same.
- The other place to make a deleted key usable again is registration. That
  needs the `HEAD` inside the transaction that holds the key's lock, so a
  slow bucket would hold up every other write to that key. A
  [model of the design](../../spec/uploads.qnt) held its properties with
  either choice. It now carries the chosen one and yields a counterexample
  when a rule above is dropped.
- xotero does not observe a failed post to the bucket. That failure shows in
  the object-storage logs and as an authorized upload that is never
  registered.
- The upload contract fixtures, the upload tests and the isolation tests
  change with the code. Two attachments with the same bytes then share a
  storage key.
