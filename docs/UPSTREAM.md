# Upstream compatibility

## Upstream bugs

An entry marked `To report` was searched for and has no upstream report
yet. Patch such a defect in Nix where a patch is practical, and send the
reports together.

| Component | Defect and impact | Evidence and status |
| --- | --- | --- |
| rust-s3 | Multipart listing uses form-style `+` for spaces in request query values. Signed RustFS listings can fail for these inputs. | [PR #488](https://github.com/durch/rust-s3/pull/488) is open and reports a RustFS failure. The [reviewed default branch](https://github.com/durch/rust-s3/tree/e4200619) still uses this encoding. xotero did not rerun the report during this source review. |
| RustFS | A signed POST whose form fails a policy condition is answered `403 InvalidAccessKeyId`, the answer for an unknown access key. The upload is refused, but the answer does not say which input to correct. | The [bucket test](../integration/tests/bucket_contract.rs) pins it at [8bca554](https://github.com/rustfs/rustfs/tree/8bca554a3ffd842911ba0db1299803d9a63908fc) for a missing and a changed `x-amz-checksum-sha256` field. To report. Not patched, see [below](#answers-of-rustfs-to-a-refused-form). |
| RustFS | A signed POST whose bytes differ from its `x-amz-checksum-sha256` field is answered `400 BadDigest` with a text about `Content-Md5`, a field the form does not carry. The upload is refused and the code is right. | The same test pins it at the same revision. To report. Not patched, see [below](#answers-of-rustfs-to-a-refused-form). |
| RustFS | A signed POST whose file has no bytes is answered `400 UnexpectedContent`, and nothing is stored. S3 stores an empty object. xotero therefore takes no empty file: a request for an upload with the size 0 is `400`. | The same test pins it at the same revision. A search of the issues of rustfs and of its gateway for the code and for an empty POST found no report. The cause was not traced in the source. To report. |
| PostgreSQL | The default parser of the text search takes time that grows with the square of a run of words joined by `_`, or by `-` and `.` in turn. `to_tsvector('simple', …)` took 22 seconds for 64 KiB of `a_b_c` in PostgreSQL 16.15. xotero therefore ends the statement that indexes the text of a file after 5 seconds and answers `422`. | [GATE.md](GATE.md#words-joined-by-underscores) has the measurement. Two reports of 2009 concern the same parser: [BUG #4697](https://www.postgresql.org/message-id/49B1965A.30705@enterprisedb.com) for a text with many `@`, and [a patch](https://www.postgresql.org/message-id/200911081700.53726.andres@anarazel.de) for a text with many URLs or addresses. One search of the mailing lists found no report for `_`. The cause was not traced in the source. To report. |
| sqlx | A future that is dropped while `BEGIN` waits for its answer leaves the transaction open, and the pool hands the connection to the next request. That request got `500`, because PostgreSQL refuses `SET TRANSACTION` after a query. xotero closes such a connection. | A [test](../integration/tests/memory.rs) holds the `BEGIN` back and fails with sqlx 0.8.6 without the fix in xotero. [PR #4394](https://github.com/launchbadge/sqlx/pull/4394) fixes it in 0.9.1, by the source. Drop the workaround in `store/handle.rs` with that update. |

## xotero compatibility findings

### Answers of RustFS to a refused form

The pinned RustFS is revision
[8bca554](https://github.com/rustfs/rustfs/tree/8bca554a3ffd842911ba0db1299803d9a63908fc),
which builds its S3 front from the gateway revision
[68d0671](https://github.com/rustfs/gateway/tree/68d0671ded53d0a4039861bcf5da3cf06979ccbc).
It refuses every form that it has to refuse and stores nothing then. Two of its
answers mislead the reader.

A form that fails a policy condition gets `403 InvalidAccessKeyId`. The gateway
[reads the policy and checks its conditions](https://github.com/rustfs/gateway/blob/68d0671ded53d0a4039861bcf5da3cf06979ccbc/crates/gateway/src/ext/authenticator_presented.rs#L92-L103)
before it looks up the access key, and that step
[maps a failed condition to `AccessDenied`](https://github.com/rustfs/gateway/blob/68d0671ded53d0a4039861bcf5da3cf06979ccbc/crates/sig/src/post_policy.rs#L135-L143).
The [authenticator](https://github.com/rustfs/gateway/blob/68d0671ded53d0a4039861bcf5da3cf06979ccbc/crates/gateway/src/ext/authenticator.rs#L487-L499)
then drops that error and answers as for an unknown key. Its comment gives the
reason: a caller must not learn how far the reading got before a key was found.
By the source, an expired policy and a field that the policy does not name take
the same path. No test of xotero reads their answers.
The gateway maintainers
[chose `403 AccessDenied`](https://github.com/rustfs/gateway/issues/1444#issuecomment-6446175376)
for every policy violation, and
[PR #1522](https://github.com/rustfs/gateway/pull/1522) delivered it for forms
signed with signature version 2 only. That change is in the pinned revision.

A form whose bytes differ from its `x-amz-checksum-sha256` field gets
`400 BadDigest` with the text "The Content-Md5 you specified did not match what
we received." RustFS
[maps a checksum mismatch to `BadDigest`](https://github.com/rustfs/rustfs/blob/8bca554a3ffd842911ba0db1299803d9a63908fc/rustfs/src/error.rs#L579-L580)
and has [one text for that code](https://github.com/rustfs/rustfs/blob/8bca554a3ffd842911ba0db1299803d9a63908fc/rustfs/src/error.rs#L429).
[Issue #8808](https://github.com/rustfs/rustfs/issues/8808) reported the same
text for a wrong `x-amz-content-sha256` header. Its fix gave that header a code
of its own and left the other checksums as they were.
[PR #9953](https://github.com/rustfs/rustfs/pull/9953) names the algorithm in
the answer to a part of a multipart upload only.

Both defects are in release 1.1.0 and in the default branches as reviewed,
[rustfs 61e0eb9](https://github.com/rustfs/rustfs/tree/61e0eb9fda3374700a9c71e9413bfd3991f6f1fe)
and
[gateway c659513](https://github.com/rustfs/gateway/tree/c6595130a171b025c2bd799c624bda18e64c77cc).
A search of the issues and pull requests of both repositories for the two codes,
the text and the POST policy found no report of either defect for a form signed
with signature version 4.

xotero does not patch them, for three reasons.

- Nothing in xotero reads these answers. The client sends the form to the
  bucket, and the server learns the result from its own `HEAD`, as
  [ADR 1004](adr/1004-files-in-the-bucket.md#decision) decides.
  [API-NEXT.md](API-NEXT.md#files) gives the client no rule that depends on the
  code or the text of a refusal. A person who reads the answer of a failed
  upload is the only one misled.
- The first defect has no small fix. The gateway checks the conditions before it
  has verified the signature, so an honest `AccessDenied` there would tell a
  caller without a key which condition failed. A fix has to verify the signature
  first, which is a change to the order of the authenticator and not a line that
  a patch can carry across revisions.
- The second defect is one line, but a patch for it alone still makes xotero
  carry a patch against a file that upstream changes often. Every change of the
  patch or of the pin builds RustFS again from source. The flake input is a
  source build today as well, of about 880 crates, and one build takes about
  half an hour.

The tests of the bucket contract whose names end in `is_answered_as_…` pin both
answers. They fail when a new pin answers differently. Then change the tests to
the new answers and remove the rows above.

### Multipart list query encoding

The [pinned rust-s3 0.38.0 request builder](https://github.com/durch/rust-s3/blob/v0.38.0/s3/src/request/request_trait.rs)
can emit `+` for spaces in multipart listing query parameters. xotero's
[Nix patch](../nix/patches/rust-s3-multipart-query-space.patch) emits `%20` for
spaces and preserves `%2B` for literal plus signs. Direct Cargo builds do not
apply that patch.

The [0.39.0 source](https://github.com/durch/rust-s3/tree/60a616cf) normalizes
the canonical query for signing but does not change the multipart request URL.
The [reviewed default branch](https://github.com/durch/rust-s3/tree/e4200619)
also retains the URL behavior. [PR #488](https://github.com/durch/rust-s3/pull/488)
is open and is not a released fix. These are source findings; this review did
not replay the requests against RustFS. Retire the patch only after a released
fix passes the same signed multipart listing against real RustFS in both Nix
and direct Cargo builds.
