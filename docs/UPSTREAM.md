# Upstream compatibility

## Upstream bugs

An entry marked `To report` was searched for and has no upstream report
yet. Patch such a defect in Nix where a patch is practical, and send the
reports together.

| Component | Defect and impact | Evidence and status |
| --- | --- | --- |
| rust-s3 | Multipart listing uses form-style `+` for spaces in request query values. Signed RustFS listings can fail for these inputs. | [PR #488](https://github.com/durch/rust-s3/pull/488) is open and reports a RustFS failure. The [reviewed default branch](https://github.com/durch/rust-s3/tree/e4200619) still uses this encoding. xotero did not rerun the report during this source review. |
| RustFS | A signed POST whose form fails a policy condition is answered `403 InvalidAccessKeyId`, the answer for an unknown access key. The upload is refused, but the answer does not say which input to correct. | The sandbox reproduced it at [8bca554](https://github.com/rustfs/rustfs/tree/8bca554a3ffd842911ba0db1299803d9a63908fc) with a missing and a mismatched `Content-MD5` field. A matching field with other file bytes returned `400 BadDigest`. Source reading shows that the [pinned gateway authenticator](https://github.com/rustfs/gateway/blob/68d0671ded53d0a4039861bcf5da3cf06979ccbc/crates/gateway/src/ext/authenticator.rs#L484-L499) drops the policy error before it looks up the key, and that an expired policy takes the same path. The [reviewed default branch](https://github.com/rustfs/gateway/blob/152c6a931337a7a457f4be6c0d27e7898af0b914/crates/gateway/src/ext/authenticator.rs#L484-L499) has the same code. The [S3 error table](https://docs.aws.amazon.com/AmazonS3/latest/developerguide/ErrorResponses.html) lists `400 InvalidPolicyDocument` for this case, and the gateway maintainers [chose `403 AccessDenied`](https://github.com/rustfs/gateway/issues/1444#issuecomment-6446175376) for every policy violation. To report. No local patch yet. |

## xotero compatibility findings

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
