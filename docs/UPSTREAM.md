# Upstream compatibility

## Upstream bugs

An entry marked `To report` was searched for and has no upstream report
yet. Patch such a defect in Nix where a patch is practical, and send the
reports together.

| Component | Defect and impact | Evidence and status |
| --- | --- | --- |
| RustFS | A signed POST whose form fails a policy condition is answered `403 InvalidAccessKeyId`, the answer for an unknown access key. The upload is refused, but the answer does not say which input to correct. | The [bucket test](../integration/tests/bucket_contract.rs) pins it at [8bca554](https://github.com/rustfs/rustfs/tree/8bca554a3ffd842911ba0db1299803d9a63908fc) for a missing and a changed `x-amz-checksum-sha256` field. To report. Not patched, see [below](#answers-of-rustfs-to-a-refused-form). |
| RustFS | A signed POST whose bytes differ from its `x-amz-checksum-sha256` field is answered `400 BadDigest` with a text about `Content-Md5`, a field the form does not carry. The upload is refused and the code is right. | The same test pins it at the same revision. To report. Not patched, see [below](#answers-of-rustfs-to-a-refused-form). |
| RustFS | A signed POST whose file has no bytes is answered `400 UnexpectedContent`, and nothing is stored. S3 stores an empty object. xotero therefore takes no empty file: a request for an upload with the size 0 is `400`. | The same test pins it at the same revision. A search of the issues of rustfs and of its gateway for the code and for an empty POST found no report. The cause was not traced in the source. To report. |
| PostgreSQL | The default parser of the text search takes time that grows with the square of a run of words joined by `_`, or by `-` and `.` in turn. `to_tsvector('simple', …)` took 22 seconds for 64 KiB of `a_b_c` in PostgreSQL 16.15. xotero therefore ends the statement that indexes the text of a file after 5 seconds and answers `422`. | [GATE.md](GATE.md#words-joined-by-underscores) has the measurement. Two reports of 2009 concern the same parser: [BUG #4697](https://www.postgresql.org/message-id/49B1965A.30705@enterprisedb.com) for a text with many `@`, and [a patch](https://www.postgresql.org/message-id/200911081700.53726.andres@anarazel.de) for a text with many URLs or addresses. One search of the mailing lists found no report for `_`. The cause was not traced in the source. To report. |
| Firefox | A browser that is killed while it deletes a file of a page can leave the file half deleted. If the page then opens it, no page of the origin can open a file for writing again, until the user clears the data of the site. | Firefox 157 and ESR 140 do this. The source of 158 and ESR 153 no longer opens such a file under an empty id. The client avoids it, see [below](#half-deleted-files-in-firefox). |
| Firefox | A browser that is killed after a page held its files open for more than 5 minutes without a change of their size opens none of the files of the origin at the next starts. All accounts on the device stay closed until Firefox is killed again or updated. | [Bug 2076609](https://bugzilla.mozilla.org/show_bug.cgi?id=2076609), fixed in Firefox 163. By the source, 154 to 162 have it. It was reproduced in 157 and 158. The client avoids it, see [below](#files-that-firefox-does-not-open-after-a-kill). |
| Firefox | The end of a complete HTTP/2 answer can get lost. If an answer of more than 786,432 bytes on the wire has arrived before the page read it, Firefox can close the stream with `NS_ERROR_ABORT` and drop the rest. The first install of the service worker failed at the file that holds the worker of PDF.js while nginx sent it with gzip at level 1. At level 6 the file has 570,887 bytes. A server that compresses less can still meet the defect. | [Bug 2089558](https://bugzilla.mozilla.org/show_bug.cgi?id=2089558), fixed in Firefox 162. It was reproduced in 157, the browser of Playwright 1.64.1. By the source, 160, 161, ESR 140 and ESR 153 have it too. The client [installs the worker again](DESIGN.md#starting-offline-and-updating) after 2 seconds. |
| Chromium | An update of a service worker can hang although the new worker called `skipWaiting`. If a page sends a request while the old worker stops, Chromium starts the old one again and forgets that it has to go. The page then shows "Updating" for 30 seconds to 5 minutes. | [Bug 565375480](https://crbug.com/565375480) and [bug 586796535](https://crbug.com/586796535), [fixed](https://github.com/chromium/chromium/commit/1d9fb2baf7ff8daab659e0a2331f19f4fb955e89) in Chromium 161. It was reproduced in 156, the browser of Playwright 1.64.1, and in 159. By the source, 160 has it too. The client [reminds Chromium](#updates-that-chromium-forgets) every 2 seconds. |
| Zotero translation server | `POST /import` answers a file that a translator fails on with `500 Internal Server Error`, the answer to a fault of the server itself. A client of the server cannot tell a damaged file from a failed service. | By the [source at 672d4f3](https://github.com/zotero/translation-server/blob/672d4f3b6254c3afd4d62cdeef5aed7602d84078/src/importEndpoint.js#L31-L53), the pinned revision. It was reproduced with the packaged server for one BibTeX file. A search of the issues and pull requests for `import`, `500`, `bibtex` and `No suitable translators` found no report. To report. xotero says both, see [below](#files-that-the-translation-server-fails-on). |

## xotero compatibility findings

### Files that the translation server fails on

The handler of `POST /import` in the pinned translation server
[catches no error](https://github.com/zotero/translation-server/blob/672d4f3b6254c3afd4d62cdeef5aed7602d84078/src/importEndpoint.js#L31-L53).
It answers `500` with the text `No suitable translators found` when no translator takes the file. An
error that a translator throws while it reads the file leaves the handler, and the server answers
`500 Internal Server Error`. A fault of the server itself gets the same status and text. The default
branch as reviewed,
[dc641b4](https://github.com/zotero/translation-server/blob/dc641b4e03bd0ac9060ece42e4b823301475afbd/src/importEndpoint.js#L31-L53),
has the same handler.

One such file is a BibTeX file with `@string{a = }` before an entry. The packaged translation server
answered it with `500 Internal Server Error` in one run by hand, and the check `nixos-translation`
holds the answer of xotero to it. Which other damaged files take this path was not searched, and the
cause in the BibTeX translator was not traced.

xotero takes only the first answer as a file that cannot be read, with
[`file_unreadable`](API.md#conversion). It answers every other `500` with `502` and the rule `status`.
The client then says that the service failed on this file, and that the file may be damaged or the
service has a fault. It offers "Try again", because a fault of the service can pass.

The workaround can go when the service that converts files answers a damaged file apart from a fault
of its own. A fix upstream does that, and so does a translation service that xotero brings itself.
Then give the damaged file `file_unreadable`, take the damaged file out of `refused.convert` in
`client/src/library/texts.ts`, and change the scenario "what can go wrong with a file" of `client/trial/lookup.ts` and
the sentences of [API.md](API.md#conversion) and [DESIGN.md](DESIGN.md#identifiers-files-of-references-and-export).

### Half-deleted files in Firefox

Firefox keeps the names of the files of an origin in `metadata.sqlite`. It deletes a file in three
steps that share no transaction: the bytes, the id of the file, and its name. A kill after the
second step leaves a name without an id. Firefox 157 opens such a file under an empty id. All
files in this state then share one file on the disk, and SQLite reports `no such table: meta`.
Each opening also adds a row to the table `Usages` that no later step can remove.

A row that is left there runs into
[bug 2076609](https://bugzilla.mozilla.org/show_bug.cgi?id=2076609). One query of Firefox has a
parenthesis too many and fails. From the next start on, `createSyncAccessHandle` fails with
`UnknownError: Unknown failure` for every file of the origin, also for a new one.

Deleting the name repairs the state, as long as nothing opened the file before. The client
therefore [deletes first](DESIGN.md#signing-out).

### Files that Firefox does not open after a kill

[Bug 2076609](https://bugzilla.mozilla.org/show_bug.cgi?id=2076609) has a second way in, which needs
no deletion. Firefox has a row in `metadata.sqlite` for each file that a page holds open. After a kill,
the next start clears these rows if the origin is marked as changed in `storage.sqlite`. Since
version 154, Firefox takes this mark away when no file of the origin has changed its size for
5 minutes. It looks every 2 minutes. If Firefox is killed after that, the rows stay, the query with
the parenthesis fails, and `createSyncAccessHandle` fails for every file of the origin.
The bytes are still there, and `getFile` reads them. A second kill, an update of Firefox or clearing the
data of the site ends the state. The last one also deletes the work that was not sent.

The client avoids this. While it holds a database open in Firefox before 163, it changes the size of
the file `pulse` beside the database between 0 and 1 byte, [once a minute](DESIGN.md#the-disk). A change
of the size also puts the mark back when Firefox has taken it away. The timers of a worker
run on in a hidden tab of a released Firefox.

A short gap stays after sleep. On Windows the clock of Firefox goes on while the computer sleeps, so
Firefox can take the mark away as soon as the computer wakes. The change that is due then puts it
back. In a test on Linux that stopped Firefox for 7 minutes, the mark was back about a second after
Firefox went on. A kill within this second still leads to the state. The client also cannot repair
a copy that is in the state already.

The workaround can go when the client no longer supports Firefox 162 and older. Then remove `pulse`,
`hasRoom` and `losesFiles` from `client/src/host/disk.ts` and the scenario "a quiet copy that is
killed" from `client/trial/accounts.ts`.

### Updates that Chromium forgets

When a new service worker calls `skipWaiting`, Chromium asks the old one to stop as soon as it has
nothing to do. The new one takes over once the old one has stopped. An event that arrives in between
makes Chromium [start the old worker again](https://github.com/chromium/chromium/blob/156.0.8078.4/content/browser/service_worker/service_worker_version.cc#L3245-L3248),
and that start [clears the note](https://github.com/chromium/chromium/blob/156.0.8078.4/content/browser/service_worker/service_worker_version.cc#L2774)
that it has to go. It then stops 30 seconds after its last event. Chromium ends the wait after
[5 minutes](https://github.com/chromium/chromium/blob/156.0.8078.4/content/browser/service_worker/service_worker_registration.cc#L464-L468)
in any case. While DevTools or Playwright is attached, the old worker does not stop on its own, and the
wait always lasts 5 minutes.

Every request of a page or of its workers is an event for the service worker, also one that it does not
answer. The client asks the API at least every 30 seconds. In the two runs of the trial that hung under
a trace, it was the outbox that asked at that moment.

Chromium [repeats the order](https://github.com/chromium/chromium/blob/156.0.8078.4/content/browser/service_worker/service_worker_controllee_request_handler.cc#L360-L365)
to the old worker when a page loads or a worker starts. So the page starts an empty worker every
2 seconds until the new version is there. The new service worker cannot help itself: Chromium ignores a
second `skipWaiting` while the first one waits.

Static routes, `addRoutes` in the install event, do not help. They keep requests away from the service
worker, but Chromium
[does not apply them](https://github.com/chromium/chromium/blob/156.0.8078.4/content/renderer/renderer_blink_platform_impl.cc#L985-L988)
to the requests of a dedicated worker, and `client/src/host/owner.ts`, which asks the API, is one.

Firefox 157 does not have this fault. The workaround can go when the client no longer supports
Chromium 160 and older. Then remove `remind` from `client/src/frame/update.ts` and
`client/src/frame/reminder.ts`.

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
  [API.md](API.md#asking-for-an-upload) gives the client no rule that depends on
  the code or the text of a refusal. A person who reads the answer of a failed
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

### Conditional writes in RustFS

The server writes [the mark](DESIGN.md#the-mark-in-the-bucket) with `If-Match` and the
`ETag` that it read, or with `If-None-Match: *` when it read no mark. The pinned RustFS
keeps both conditions, also for two writes at once. This is no defect. It is recorded
because the take-over of a bucket rests on it.

- A `PUT` that names the `ETag` of an object that was replaced since gets
  `412 PreconditionFailed`. So does a `PUT` with `If-None-Match: *` for a key that has an
  object. Nothing is stored then.
- Of two writes that carry the same condition and arrive together, RustFS stores one and
  answers the other with `412`.

Both were reproduced at the pinned revision. The tests `a_put_over_an_object_that_was_replaced_…`
and `of_two_puts_that_race_…` of the [bucket test](../integration/tests/bucket_contract.rs)
pin the first point and that one of two writes is stored. The second test also takes `409`
for the write that loses, which S3
[documents](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html#conditional-error-response)
for writes that collide. With 500 rounds and only `412` allowed, run three times, it had one
stored write and one `412` in each of its 3,000 races. The write that was sent second won 52
of them, which does not prove that the two were in RustFS at the same time. A test of RustFS at
the pinned revision holds one body back across the other write and so forces the overlap.

By the source, RustFS checks the condition twice. The
[first check](https://github.com/rustfs/rustfs/blob/8bca554a3ffd842911ba0db1299803d9a63908fc/crates/ecstore/src/set_disk/ops/object.rs#L4843-L4857)
runs before the body is read and only ends a write early that cannot succeed. The
[second check](https://github.com/rustfs/rustfs/blob/8bca554a3ffd842911ba0db1299803d9a63908fc/crates/ecstore/src/set_disk/ops/object.rs#L5639-L5643)
runs after the write has taken the lock of the key and before it commits. RustFS has
[a test](https://github.com/rustfs/rustfs/blob/8bca554a3ffd842911ba0db1299803d9a63908fc/crates/ecstore/src/set_disk/ops/object.rs#L28019)
for a write that passes the first check and fails the second. This is the path of a store
with one pool, which the tests of xotero start. By the source, a `PUT` with `If-Match` for a
key without an object is
[answered as a missing key](https://github.com/rustfs/rustfs/blob/8bca554a3ffd842911ba0db1299803d9a63908fc/crates/ecstore/src/set_disk/core/io_primitives.rs#L8525-L8541)
and not with `412`. No test of xotero reads that answer. The server takes it for an error of
the bucket, writes nothing and reads the mark again a minute later.

The two tests fail when a new pin answers differently, and so do the tests
`a_take_over_after_…` of [`bucket_mark.rs`](../integration/tests/bucket_mark.rs). A running
server can then write its mark over a take-over, so do not take such a pin.

### How long RustFS lets a POST run

The pinned RustFS ends a form POST for these reasons only:

- No byte of the body came for 300 seconds. The variable
  `RUSTFS_HTTP_REQUEST_BODY_READ_TIMEOUT` sets this time.
  With a time of 5 seconds a POST that sent a byte every half second ended too, so a
  few bytes do not count as progress there. The cause was not traced in the source.
- [Less than 64 KiB came in 60 seconds](https://github.com/rustfs/rustfs/blob/8bca554a3ffd842911ba0db1299803d9a63908fc/rustfs/src/app/object/request_body.rs#L41-L42)
  of waiting. No setting changes this.
- A POST without `Content-Length` took
  [2 hours](https://github.com/rustfs/rustfs/blob/8bca554a3ffd842911ba0db1299803d9a63908fc/rustfs/src/app/object/post_body.rs#L64).
  RustFS stages such a body first and takes two of them at a time. Browsers
  send `Content-Length`.

A POST with `Content-Length` has no limit on its whole time. The
[comment on the settings of the gateway](https://github.com/rustfs/rustfs/blob/8bca554a3ffd842911ba0db1299803d9a63908fc/rustfs/src/server/gateway_stack.rs#L620-L626)
says so. By the second rule a POST of 4 GiB could take 45 days. This is no
defect, and S3 promises no limit either.
[GATE.md](GATE.md#1207-how-long-an-upload-can-live) has the runs that show it, and
[DESIGN.md](DESIGN.md#times) says how xotero bounds an upload itself.
