# ADR 1004: Files go through the bucket

- Status: Accepted on conditions on 2026-12-18. The
  [roadmap](../ROADMAP.md#conditions-of-the-acceptance) lists them
- Date: 2026-12-17
- Replaces: [ADR 0005](0005-reused-signed-downloads.md) and
  [ADR 0007](0007-bucket-verified-uploads.md)

## Context

ADR 0007 made the bucket check each upload and named objects by MD5. A model and
tests hold it. The new API keeps this and changes the last step. A client can be
offline between the upload and the command that attaches the file. ADR 0005
reuses signed URLs because Web Library relies on the browser's cache. The new
client stores files itself.

## Decision

Kept from ADR 0007:

- The client sends the bytes to the bucket with a signed form that fixes the key,
  the exact size and the exact digest, for a short time. File bytes never pass
  through xotero.
- The key is the digest of the bytes. All libraries of a deployment share objects.
- The server compares size and digest with one `HEAD` after the upload.
- Objects are deleted only from the retirement queue, by a mark with a token and
  a delete request that expires.

Changed:

- The digest is SHA-256 and no longer MD5. The owner decided this after the
  [bucket test](../../integration/tests/bucket_contract.rs) of the gate. The pinned
  RustFS refuses a signed form whose `x-amz-checksum-sha256` field differs from the
  policy or from the bytes, stores nothing then, and returns the digest of a stored
  object on `HEAD`. The client computes the digest in pieces, so a large file is
  never held in memory as a whole.
- `finish` does the `HEAD` and marks the upload row as finished. A finished row
  counts as a reference for 7 days, so the collector leaves the object alone. An open row
  counts as one until its form has expired and the longest upload time and a margin for the
  clocks have passed.
- The command `attachment.set_file` adds the file row in its own transaction. It
  needs another file row with the key, or a finished upload of the same account
  that has not expired. It uses the upload up.
- An upload is refused while a signed delete of its object can still take effect, at
  most 51 seconds. After that the server takes the mark like a queued key, removes the
  row and issues the form. ADR 0007 kept the refusal until a later run of the collector
  got a definite answer, which could take an hour.
- An upload row belongs to an account and a library. The command checks both, and
  the permission to change files in that library.
- A file row whose object is missing after a restore is marked. It does not count as
  present, so the same bytes can be uploaded again.
- The client that adds a file extracts its text and sends it. The server never reads the
  file. The server stores the words of the text and their places with the digest of that
  file, and not the text itself. They go when the attachment gets another file or is
  purged.
- The answer `present` reserves nothing. A client keeps its bytes until the
  command has been applied.
- The old path that applies a binary patch to a PDF goes away. The client never
  changes a stored PDF. Annotations are records.
- The client keeps files that the user opened or pinned in its own storage. The
  server signs a new URL for each download and no longer reuses one. The browser is told
  not to keep a download of its own.
- A download carries `Content-Disposition: attachment` and a content type from a
  fixed list. Anything else is sent as `application/octet-stream`.
- The bucket has an origin of its own that serves neither the client nor the API.

## Security

- One deployment is one tenant. An account that may upload is trusted with the
  file bytes of the whole deployment. If it knows the SHA-256 of a file, it can attach
  and read that file. Titles, notes and annotations are not shared this way.
- A signed URL works for anyone who has it until it expires. URLs are not logged.
- With MD5 an account could make two files with one digest, and others could receive
  the wrong one. SHA-256 ends that and does not end the sharing. A deployment
  whose groups must not reach each other's files needs a key space for each library,
  or a deployment for each group.

## Consequences

- [The model](../../spec/uploads.qnt) covers the kept rules, the
  finished row, the attach command and a restore. TLC searched every state of an instance
  with one key, two uploads and one restore and found no violation. Nine variants that
  drop one of the new rules each break a property. Accounts and libraries are not in it.
  The model calls the key an MD5, as the first generation does. No rule in it depends on
  the digest.
- An S3 server that does not check `x-amz-checksum-sha256` in a signed form cannot hold
  the files. Only the pinned RustFS was tested.
- A finished upload that no command uses occupies storage for a week.
- The collector differs from the model in three traces.
  [TESTING.md](../TESTING.md#the-upload-model-against-the-server) lists them.
- The bucket has no empty file. The pinned RustFS refuses one in a signed form.

## Open

- The lifetime of the form and the longest time of an upload, which set the wait
  before a deletion. They have to be measured with the new client. Until task 1207 they are
  constants, which [DESIGN.md](../DESIGN.md#times) lists.
