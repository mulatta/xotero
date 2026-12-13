# ADR 0003: Direct object-storage uploads for every attachment

- Status: Superseded by [ADR 0007](0007-bucket-verified-uploads.md)
- Date: 2026-12-10

## Context

xotero has two attachment upload paths.

- A Web Library session receives a signed S3 POST policy for a staging key.
  The browser posts the file to the bucket. At registration, xotero copies the
  staging object to the final key, reads the copy to check its size and MD5,
  and publishes the file in one transaction.
- An API-key client receives a URL under `/uploads/{token}` on xotero. xotero
  hashes the request body while it streams the bytes to the bucket.

The dataserver answers every upload authorization with an S3 POST form. Its
`contentType` is `multipart/form-data` with a boundary, and `prefix` and
`suffix` frame the file. The API-key path answers `application/octet-stream`,
or `application/zip` for a compressed upload, with an empty `prefix` and
`suffix`. Its authorization responses therefore differ from upstream.
zotero-api-client builds the upload from `url`, `contentType`, `prefix`, and
`suffix`, so it accepts either form.

The streaming path also keeps uploads with an unknown outcome. If a write from
xotero to the bucket times out, the write can still land later. The pending row
stays forever, and cleanup retries the deletion every minute.

## Decision

- Every upload authorization returns a signed S3 POST policy, for an API key
  and for a web session. The policy names one staging key, requires the exact
  authorized size, and expires after 300 seconds. The response has the
  dataserver's shape.
- Registration uses the existing browser sequence for every upload: copy the
  staging object, verify the copy, and publish in one transaction. Compressed
  uploads use the same path. xotero checks the ZIP MD5 and size.
- `/uploads/{token}` and the streaming body path are removed. There is no
  fallback path through xotero.
- Cleanup deletes an upload that is not registered before its pending row
  expires. A client cannot write after the policy expires, so the deletion is
  final. Only a timed-out copy during registration keeps its row for cleanup.

## Consequences

- An API-key client must reach the object-storage endpoint. A deployment that
  exposes only xotero can no longer accept API-key uploads. Web Library
  uploads already need this access.
- xotero's storage credentials need no new permission, and the bucket stays
  private. Bucket CORS concerns browsers only, so API-key clients need no CORS
  change.
- Attachment bytes cross xotero once, when it reads the copy to verify it.
  Before, they crossed twice. Requests from xotero to the bucket rise from
  one write to a copy, a read, and a later deletion of the staging object. The
  staging object doubles the stored bytes until its retirement.
- xotero does not observe a failed post to the bucket. That failure shows in
  the object-storage logs and as an authorized upload that is never
  registered.
- The upload contract fixtures and the integration tests move to the POST
  form. The tests of the streaming path are removed with the path.
