# Upstream compatibility

Web Library is xotero's supported client. Use the
[pinned contract sources](../contracts/data/web-api.json) to identify the
client and dataserver revisions under test.

## Upstream bugs

An entry marked `To report` was searched for and has no upstream report
yet. Patch such a defect in Nix where a patch is practical, and send the
reports together.

| Component | Defect and impact | Evidence and status |
| --- | --- | --- |
| Zotero Web Library | Copying a note and attachments together can leave the source note pointing to an item named `undefined`. | The [1.8.3 copy action](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/actions/items-write.js#L1101-L1106) filters only the target keys. We reproduced the broken relation in a browser. The [package patch](../nix/patches/web-library-copy-items.patch) pairs keys before filtering. [Upstream 6a49c1b](https://github.com/zotero/web-library/commit/6a49c1b7b5d36b1e3e65d2b28092e3e398967fc4) fixes this after 1.8.4. See [issue 315](https://github.com/zotero/web-library/issues/315). The patch also passes the source library explicitly when writing relations, as [1.8.4 does](https://github.com/zotero/web-library/blob/v1.8.4/src/js/actions/items-write.js#L1350). |
| Zotero Web Library | When a copied note shows one image twice, only the first reference points to the new attachment. The second image can disappear. | [Web Library 1.8.3](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/actions/items-write.js#L1194-L1197) replaces the first match. The VM saved a note with the old key in its second image. [1.8.4](https://github.com/zotero/web-library/blob/v1.8.4/src/js/actions/items-write.js#L1279-L1282) and [e0852cd](https://github.com/zotero/web-library/blob/e0852cda879474dd52be91b5d7db93a275711822/src/js/actions/items-write.js#L1284-L1287) still replace one match. The [package patch](../nix/patches/web-library-copy-items.patch) updates every reference. To report. |
| Zotero Web Library | A read-only group member can open Create Parent Item and submit a manual entry. The API rejects the write with `403`. | The [1.8.3 menu](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/hooks/use-items-actions.js#L20-L28) skips the library permission check. The [package patch](../nix/patches/web-library-parent-items.patch) takes that check from [5263b08](https://github.com/zotero/web-library/commit/5263b08f7f887698f41da7c4f336d4c52cc677ad). Drop this part when updating to [1.8.4](https://github.com/zotero/web-library/blob/v1.8.4/src/js/hooks/use-items-actions.js#L20-L29) or a later version that hides the command for read-only members. |
| Zotero Web Library | Manual Entry for a linked URL sends `website` and drops the URL and access date. The schema calls this type `webpage`. | The browser reproduced both errors in [1.8.3](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/actions/parent.js#L28-L38). [1.8.4](https://github.com/zotero/web-library/blob/v1.8.4/src/js/actions/parent.js#L28-L38) has the same code. The [package patch](../nix/patches/web-library-parent-items.patch) follows [Zotero's parent creation](https://github.com/zotero/zotero/blob/8041d7d4df89d7c174f9aae1b371cc0d20823872/chrome/content/zotero/zoteroPane.js#L5973-L6000). Drop this part when the client creates a `webpage` with both fields for a link and a `document` for a file. To report. |
| Zotero Web Library | Reloading a group item after removal leaves the user on the loading screen. | The [1.8.3 loader](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/component/loader.jsx#L74-L110) waits for settings and collections. The [collection loader](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/actions/collections.js#L54-L74) keeps retrying a denied first page. Both browser deployments reproduced a `403` on settings and repeated `403` responses on collections. [1.8.4](https://github.com/zotero/web-library/blob/v1.8.4/src/js/component/loader.jsx#L74-L110) has the same startup code. Remove the [package patch](../nix/patches/web-library-group-access.patch) when the client handles denied group access without retrying and provides a way back to the personal library. To report. |
| Zotero Web Library | Deleting a new PDF note before autosave can show "Some updates failed." | In a same-origin Chromium VM, deleting the second note before its first save returned 204. The [1.8.3 trash tag reducer](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/reducers/libraries/tags-in-trash-items.js#L50-L54) tried to read tags on an unloaded item. The first saved note survived. Applying only the reducer change from [dc3401f6](https://github.com/zotero/web-library/commit/dc3401f6ee87f9e378e93dc1a5ac9a696289811f) in a temporary build removed the exception and warning. Release 1.8.4 includes the fix. The pinned package still uses 1.8.3. |
| Zotero Web Library | Saving a PDF annotation sends a redundant `DELETE /items?itemKey=` before the save. | The [Reader](https://github.com/zotero/reader/blob/fd9e949b0517f3eba4b8266295dcbf99dc395a56/src/common/annotation-manager.js#L409-L432) reports deletions on every save. [1.8.3](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/component/reader.jsx#L340-L347) dispatches [an API request](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/actions/items-write.js#L284-L325) even for an empty list. [1.8.4](https://github.com/zotero/web-library/blob/v1.8.4/src/js/component/reader.jsx#L345-L347) still dispatches it. Chromium reproduced the empty request in both personal and group libraries on 1.8.3. The personal request returned 204 and left the items unchanged. The [package patch](../nix/patches/web-library-reader-deletion.patch) skips empty lists. Remove it when a release passes the [Reader check](../nix/checks/nixos-web-library/pdf_reader.py) without it. To report. |
| Zotero Web Library | After users sort a fully loaded list by Added By, Date or Year, reloading can move items to different rows. | The [1.8.3 comparator](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/utils.js#L197-L257) uses usernames after [#432](https://github.com/zotero/web-library/issues/432) and places missing dates last in ascending order. The [1.8.4 source](https://github.com/zotero/web-library/blob/v1.8.4/src/js/utils.js#L186-L246) still does both. The pinned dataserver uses [display names](#item-ordering) and [empty dates first](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/API.inc.php#L743-L750). Both differences reproduced in Chromium with 1.8.3. The [package patch](../nix/patches/web-library-server-sort.patch) fetches the server order for those columns. Remove it when a release passes the [personal](../nix/checks/nixos-web-library/sorting.py) and [group](../nix/checks/nixos-web-library/group_navigation.py) checks without it. |
| Zotero Web Library | Reloading a selected item beyond the first page can scroll to the right position but leave the selected row blank. | The [pinned list](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/component/common/react-window-list.jsx#L45-L60) drops visible ranges until a timer fires. The [1.8.4 source](https://github.com/zotero/web-library/blob/v1.8.4/src/js/component/common/react-window-list.jsx#L45-L60) has the same guard. With 1.8.3, the row disappeared during an ordinary same-origin reload. Delaying the timer reproduced the missed request on both deployments. The [package patch](../nix/patches/web-library-selected-row.patch) passes a range containing the scroll target to the loader immediately. Remove it once a released client passes both [reload cases](../nix/checks/nixos-web-library/sorting.py) without the patch. Issues [253](https://github.com/zotero/web-library/issues/253) and [629](https://github.com/zotero/web-library/issues/629) cover scrolling to the selected item, not the blank row. To report. |
| Zotero Web Library | The attachment column requests 12 px `document.svg` for generic files and `link.svg` for items whose URL or DOI supplies the action. The two files are missing. The generic attachment cell can appear blank even when the file opens. | Both browser deployments reproduced the document request returning 404 on Web Library 1.8.3. The [1.8.4 column renderer](https://github.com/zotero/web-library/blob/v1.8.4/src/js/component/common/table-cell.jsx#L123-L145) still references the missing assets in the [12 px icon directory](https://github.com/zotero/web-library/tree/v1.8.4/src/static/icons/12/item-type). The missing link asset is confirmed in the source. xotero supplies both sprites using the pinned package's 12 px artwork. Its browser check loads and renders both icons in the attachment column. To report. |
| Zotero dataserver | Web Library escapes the OR delimiter inside a literal tag before sending it. The dataserver avoids splitting it as an OR expression but preserves the escape backslash in the tag name it looks up. A stored tag without that backslash can be missed. | The [pinned parser](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/API.inc.php#L1319-L1356) and the [reviewed default-branch parser](https://github.com/zotero/dataserver/blob/a30cfeee27b28ca450fcfc39ebb9415c972f9329/model/API.inc.php#L1319-L1356) both pass the escaped name to the [tag lookup](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Tags.inc.php#L109-L125). Hosted service behavior has not been verified. [Issue #112](https://github.com/zotero/dataserver/issues/112) tracks the defect. [PR #143](https://github.com/zotero/dataserver/pull/143) proposes removing the escape after splitting and remains open. |
| Zotero Web Library | A connected tab can miss the first item in an empty library. The stream handler ignores version notifications when the local version is `0`. A notification can also arrive before the first item list is applied. | The first missed update was reproduced in both browser deployments with the pinned 1.8.3 client. The [1.8.4 stream handler](https://github.com/zotero/web-library/blob/ae1f1661ff0ddd3bd86845e13d4fa669de1e18dc/src/js/actions/remote.js#L15-L28) has the same early return. The xotero [package patch](../nix/patches/web-library-first-stream-update.patch) retains the pending version until the initial top-level item list is ready. Remove the patch when an upstream release passes the first-update regression. To report. |
| Zotero Web Library | The Reader can repeat a failed attachment URL lookup with no limit and no delay. | A source finding in 1.8.3 and 1.8.4, described under [repeated attachment URL requests](#repeated-attachment-url-requests). No browser run has reproduced the loop. To report. |
| Playwright Core | After a CORS preflight, adding `responseEnd` to `startTime` can put the end of a signed URL lookup after the file request it enabled. | In Chromium, a 150 ms preflight delay produced a negative interval of about 150 ms. Playwright 1.64.1 adjusts [the start](https://github.com/microsoft/playwright/blob/v1.64.1/packages/playwright-core/src/server/chromium/crNetworkManager.ts#L387) to the network request but measures [the duration](https://github.com/microsoft/playwright/blob/v1.64.1/packages/playwright-core/src/server/chromium/crNetworkManager.ts#L485) from the earlier event. [dcbcc87](https://github.com/microsoft/playwright/blob/dcbcc870499b8c4f05da35d9a52cc9c930cc5b7a/packages/playwright-core/src/server/chromium/crNetworkManager.ts#L411-L511) still uses those two starting points. The [large PDF check](TESTING.md#large-pdf-open) uses Resource Timing for the lookup. To report. |
| Playwright Python | Each completed `Response.finished()` in a browser check can leave a task waiting for the tab to close. Its exception obscures failures in the VM log. | Each HTTPS deployment logged 27 unhandled exceptions with [1.64.0](https://github.com/microsoft/playwright-python/blob/v1.64.0/playwright/_impl/_network.py#L905-L919). The checks now track `requestfinished` instead. [PR #3053](https://github.com/microsoft/playwright-python/pull/3053) reported the leak. [PR #3280](https://github.com/microsoft/playwright-python/pull/3280) shipped a different [implementation in 1.65.0](https://github.com/microsoft/playwright-python/blob/v1.65.0/playwright/_impl/network.py#L1047-L1048) that [cancels the pending task](https://github.com/microsoft/playwright-python/blob/v1.65.0/playwright/_impl/isomorphic/manual_promise.py#L132-L139). The VM still uses 1.64.0. |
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

### Literal tag search

The [pinned Web Library](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/common/actions.js#L1-L23)
escapes a leading hyphen and writes a spaced ` || ` inside a tag as ` \|| `.
The pinned client and its API client's URL builder emit
`tag=%5C-literal%20%5C%7C%7C%20delimiter` for the tag `-literal || delimiter`.
[xotero's query parser](../xotero/src/query.rs) decodes the escaped delimiter as
part of the tag name in item lists and the `itemTag` filter. It still supports
ordinary OR, repeated-parameter AND, and leading-hyphen negation. As in the
pinned dataserver, `||` separates alternatives only with whitespace on both
sides, so `a||b` is one tag name; the `\||` unescape follows
[dataserver PR 143](https://github.com/zotero/dataserver/pull/143).
`DELETE /tags` splits names only on ` || `, as the dataserver's `explode`
does, and applies the same PR 143 unescape. The pinned Web Library sends
names to delete unescaped, so a tag whose name contains ` || ` still cannot
be deleted from it, as upstream
([dataserver issue 118](https://github.com/zotero/dataserver/issues/118)).

### Annotation subtype

The [pinned PDF reader](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/component/reader.jsx#L508-L515)
pages through `GET /items/{attachmentKey}/children` and selects annotation
items in the browser. For a new highlight it can request a blank item from
`GET /items/new?itemType=annotation&annotationType=highlight`. The subtype in
that [template request](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/actions/meta.js#L12)
chooses defaults for a new annotation.

The [dataserver listing parameters](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/API.inc.php#L92-L109)
include `itemType`. The xotero inventory uses `annotationType` as a query
parameter only for the template request.

### Settings reads

The pinned dataserver compares the
[conditional header](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/controllers/ApiController.php#L1051-L1064)
with the library version [before parsing the query](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/controllers/ApiController.php#L487-L502).
Its [settings query](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Settings.inc.php#L61-L73)
selects rows newer than `since`. The [upstream test](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/tests/remote/tests/3/settings.test.js#L569-L626)
expects two settings, one setting and an empty map at successive versions.
These are source findings.

xotero previously returned every setting or a `304` for a query cursor.
The [integration tests](../integration/tests/settings.rs) now verify both
library scopes, including a `200` with an empty map when the cursor reaches
the library version. The xotero `304` carries `Last-Modified-Version`.

### Bulk settings responses

The [pinned dataserver](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/controllers/SettingsController.php#L125-L230)
and the [reviewed default branch](https://github.com/zotero/dataserver/blob/a30cfeee27b28ca450fcfc39ebb9415c972f9329/controllers/SettingsController.php#L125-L230)
return `204` for successful bulk settings writes and deletes. A
[2016 revision](https://github.com/zotero/dataserver/blob/ba7c5ee4e5/controllers/SettingsController.php#L116-L145)
already returned `204` for bulk writes. The [batch delete endpoint](https://github.com/zotero/dataserver/commit/638b1b403bb8d4d69ff27cb43591da7b84481637)
was added in March 2026 and returned `204` from the start.

The [upstream settings test](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/tests/remote-php/tests/API/3/SettingsTest.php#L154-L177)
checks `204` and `Last-Modified-Version` on the write and checks JSON content
type on the subsequent GET. The
[response handler](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/controllers/ApiController.php#L1227-L1257)
sets the format's content type for `200` and has no JSON content-type
requirement for `204`. xotero VM checks observed successful writes and
deletes with an empty `204` and the version header in both library scopes.
The fixtures for both scopes record an empty response without `Content-Type`.
The runtime replay checks the version and reads the stored setting or
deletion record.


### Linked URL full-text sync

At the pinned dataserver revision, the [batch writer](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/FullText.inc.php#L125-L147)
passes attachment entries to the [indexer](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/FullText.inc.php#L33-L44),
which accepts linked URLs. The [version listing](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/FullText.inc.php#L225-L246)
returns stored versions. The [item endpoint](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/controllers/FullTextController.php#L121-L135)
rejects linked URLs with `404` on GET and PUT.

A local xotero run reproduced the same sequence. A linked URL appeared in
the versions map after a successful batch write, and item GET and PUT
returned `404`. xotero keeps this contract. The dataserver finding comes
from source inspection. Hosted Zotero behavior remains unverified.

### Copies between libraries

The [Web Library 1.8.3 copy action](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/actions/items-write.js#L1112-L1130)
skips files without a length, including ZIPs. For a regular file, the
[API client](https://github.com/tnajdek/zotero-api-client/blob/db6103bb14a09e558d578027285327461957f887/src/api.js#L522-L541)
sends the source MD5 as `If-Match` and requests registration without
sending bytes. In the VM the new target had no file. xotero returned
`412` and the new attachment could not be downloaded. The
[pinned dataserver](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/controllers/ItemsController.php#L899-L926)
also requires an existing storage hash for this precondition. We did
not run the copy against hosted Zotero.

The [package patch](../nix/patches/web-library-copy-items.patch) reads
each source through an authorized download URL, then uploads it with
`If-None-Match: *` in the target library. A missing enclosure length on
a registered file identifies a ZIP. The client keeps the original MD5
and calculates the ZIP digest from the downloaded bytes.

A user who could edit items but could not upload files could copy part
of a selection before xotero rejected a file. The patch checks the
selection before the first write to such a library. It fetches children
even when the original listing showed none. If any page fails to load,
the copy stops. Each write still requires authorization. Copies span several
requests. A lost connection or a change of permissions during a copy can
leave some items in the target.

### File replacement precondition

At the pinned dataserver revision, the [file authorization](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/controllers/ItemsController.php#L903-L906)
accepts an `If-Match` md5 with or without surrounding double quotes. xotero
accepts both forms. The pinned fixtures for `personal.file.replace` and
`private-group.file.replace` send the quoted form, and
[`file_contracts.rs`](../integration/tests/file_contracts.rs) replays them.
[`files.rs`](../integration/tests/files.rs) also replaces a stored file with
a quoted md5 and downloads the new bytes. The dataserver finding comes from
source inspection.

### Required library versions

The pinned [tag deletion](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/controllers/TagsController.php#L40-L58)
and [full-text POST](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/controllers/FullTextController.php#L49-L71)
handlers require a library version. The [version check](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/controllers/ApiController.php#L1025-L1043)
distinguishes an absent header (428), a nonnumeric value (400) and an
older version (412). Both handlers check the request before setting the
response version. The [response writer](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/controllers/ApiController.php#L1286-L1289)
therefore omits `Last-Modified-Version` on these early errors. This finding
comes from source inspection.

xotero used to return 428 for a nonnumeric value. The [write tests](../integration/tests/writes.rs)
now check all three outcomes in both library scopes. xotero sends the
current version on 412 and requires an integer equal to that version.
The dataserver's initial check accepts numeric values at least as large
as the current version.

### Listing 304 headers

A multi-object read answered with 304 for `If-Modified-Since-Version`
carries `Last-Modified-Version` with the current library version. The pinned
dataserver answers 304 from its request setup before it sets the library
version, so its 304 has no such header
([ApiController.php](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/controllers/ApiController.php#L1051-L1062)).
Clients read the version only from 200 responses. This is a source finding,
not a runtime reproduction.

### Collection parent checks

At the pinned dataserver revision, the
[collection validator](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Collections.inc.php#L399-L405)
accepts a string or an `empty()` value for `parentCollection`. The
[collection save](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Collection.inc.php#L97-L121)
looks the parent up inside each object's transaction, which the
[batch writer](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/DataObjects.inc.php#L317-L395)
opens one at a time. A missing parent becomes the `409` failure that the
[error mapper](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Errors.inc.php#L109-L126)
writes. When the new parent is a descendant, the save first moves that
descendant to the top. A move into itself raises `E_USER_ERROR`, which the
[API controller's error handler](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/controllers/ApiController.php#L1448-L1476)
turns into a `500` for the whole request.

xotero follows these rules with three differences. A move into itself returns
`400` for that write, as the dataserver does for an item set as its own parent.
PHP's `empty()` lets the dataserver treat `0`, `"0"`, `""`, and `[]` as no
parent. xotero accepts only `false` and `null` for no parent, so `0` and `[]`
return `400` and `"0"` and `""` return `409`. The dataserver checks the parent
whenever a changed collection is saved. xotero checks it only when the write
changes the parent, so collections stored before this check with a missing
parent can still be renamed. These are source findings.
[`collection_hierarchy.rs`](../integration/tests/collection_hierarchy.rs)
replays the xotero rules in both library scopes.

### HTML links in JSON responses

The pinned dataserver puts an HTML link in each
[library](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Libraries.inc.php#L460-L502)
and in the links of an
[item](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Item.inc.php#L4343-L4356),
[collection](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Collection.inc.php#L663-L682),
[tag](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Tag.inc.php#L471-L485)
or [group](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Group.inc.php#L780-L789).
A [saved search](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Search.inc.php#L227-L243)
has only the library's HTML link. These are source findings.

xotero previously built group links with local IDs under `www.zotero.org`
and omitted other HTML links. Its [Web Library links](API.md#web-library-links) now use
the configured UI origin. The [boot page](../nix/modules/nixos/web-library/session.js)
encodes a tag as one name because the pinned client decodes the
[route parameters](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/common/state.js#L70-L80)
before it splits and decodes the
[tag list](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/common/navigation.js#L10-L12).
The Web Library check follows a tag's alternate link in a browser, with a
comma, percent sign, slash and plus sign in the tag's name.

### Group item authors

The pinned dataserver [records the creator](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Item.inc.php#L1164-L1194)
on insertion and recovers a known creator from the deletion log.
It [preserves the last editor](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Items.inc.php#L1915-L1932)
when only collections, Publications membership or relations change.
The [group item response](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Item.inc.php#L4405-L4434)
omits unknown users and an editor who is also the creator. These are
source findings. The [reader](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/common/annotations.js#L17-L32)
uses the creator to identify another member's annotations.

xotero previously omitted both users. The [group tests](../integration/tests/groups.rs)
now exercise list, detail and batch responses with two members. The
[bulk fixtures](../contracts/data/private-group.json) cover both new items
and edits to items with an unknown creator.

Moving a top-level note into a collection used to change its editor and
modification date if the note had an explicit `parentItem: false`. The
dataserver [treats that value as no parent](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Item.inc.php#L2812-L2826)
and [omits the key](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Item.inc.php#L4722-L4726)
in its response. xotero now normalizes the field before comparing content.
Detaching a child note still counts as an edit.

### Bulk write envelopes

At the pinned dataserver revision, the
[batch writer](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/DataObjects.inc.php#L317-L368)
saves each object and serializes it in place, the same way a read does. A
[collection](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Collection.inc.php#L636-L699)
carries `library`, `links`, and `meta` with `numCollections` and
`numItems`. A [search](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Search.inc.php#L222-L255)
carries `library` and `links` and has no `meta`. The `up` link of a
[child note or annotation](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Item.inc.php#L4374-L4384)
names its parent, and its
[`meta`](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Item.inc.php#L4436-L4455)
has no creator summary. A key without write access gets the message
[`Write access denied`](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/controllers/CollectionsController.php#L36-L40)
from every object, settings, and full-text controller. The controller sets
no content type for it.

An item [insert](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Item.inc.php#L1095-L1135)
uses the transaction time for omitted `dateAdded` and `dateModified` fields.
The API [validates supplied dates](#item-write-validation) before insertion. An
[update](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Items.inc.php#L1915-L1932)
sets `dateModified` to that time when a field other than `collections`,
`inPublications`, or `relations` changed, unless the client supplied it.
A supplied value counts only from a
[Zotero or Firefox client](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Items.inc.php#L1702-L1709)
or when it differs from the stored one. The
[item JSON](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Item.inc.php#L4894-L4940)
includes `tags`, `relations`, and, for top-level items, `collections`,
except on an embedded image attachment.

xotero answered collection and search writes with only `key`, `version`,
and `data`, and denied a write with `read-only API key`. It stored item data
as sent, so an item the Web Library created had no `dateAdded` or
`dateModified`, and an item without tags had no `tags` field. All of these
now match the dataserver, with these differences. xotero sends the denial
as `text/plain`. It takes one time for a whole batch, where the dataserver
opens a transaction for each object. It keeps any supplied `dateModified`,
whatever the client.

The [contract inventory](../contracts/data/web-api.json) records four
fixture corrections as discrepancies. The book writes did not match the
seeded book at the version they were recorded against. The collection and
search carried an item's `meta`. The child note and annotation carried a
book's `meta` and no `up` link, and the annotation's parent was a book
rather than a PDF attachment. The denied write expected a JSON body.
`integration/tests/history.rs` replays every corrected fixture in both
scopes and checks server-chosen dates against the request's time window.
These are source findings checked by replay against xotero, not runs of the
dataserver.

### Write size caps

- Source finding at the pinned dataserver revision: one write takes at most
  50 items, 50 collections, 50 searches, 270 settings and 10 full-text
  entries (`model/API.inc.php`, `$maxWrite*`). A larger write gets `413`
  with a plain text message, after the access and version checks and
  before any object is validated.
- xotero applies the same caps, statuses and messages.
- Web Library 1.8.3 sends item and collection writes in chunks of 50 and
  settings one key at a time, so it stays under every cap. Source finding.
- Two differences remain. xotero also caps a multi-object `PATCH`, which the
  dataserver does not accept at all. The dataserver reports a protected
  group setting sent by a non-admin as a failure of that key and counts the
  rest against the cap. xotero refuses the whole request with `403`, or with
  `413` when the request is over the cap.

### Item write validation

The pinned dataserver [validates each item before saving it](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Items.inc.php#L1661-L1679).
If a request supplies `dateAdded` or `dateModified`, the
[date check](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Items.inc.php#L2515-L2520)
requires a SQL timestamp or an ISO 8601 date and time. An empty string or
`null` fails that check before the insert runs. The pinned
[date tests](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/tests/remote-php/tests/API/3/ItemTest.php#L283-L340)
expect UTC output for SQL timestamps and ISO 8601 values with an offset.
xotero used to store the input unchanged. Its
[write tests](../integration/tests/writes.rs) now check rejection and UTC
conversion for personal and group libraries. The supported
[timestamp formats](API.md#item-dates-and-collections) use whole seconds
and valid calendar dates.

The [collection check](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Items.inc.php#L2170-L2182)
rejects a nonempty `collections` array when the item will remain a child.
An empty array passes. For an existing child, a
[partial update](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Items.inc.php#L2008-L2037)
with a nonempty array treats a missing or null `parentItem` as `false`
before that check. The dataserver [rejects a change of attachment link mode](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Items.inc.php#L2391-L2394).
The [save step](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Item.inc.php#L1887-L1938)
rejects detaching an annotation or embedded image. The dataserver maps
invalid input to
[code 400](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Errors.inc.php#L47-L52).

[xotero's write path](../xotero/src/store/objects.rs) used to merge the
stored parent into the request and silently drop the assignment. It now
checks the submitted fields first. The [write tests](../integration/tests/writes.rs)
verify the error, stored parent, collections and version in personal and
private group libraries. The dataserver findings come from source inspection.

The dataserver walks every property of a submitted item through
[one switch](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Items.inc.php#L1994-L2533). A property outside the
switch must be the name of a field, or the request answers `400` with
`Invalid property`. A field with a value that the item type lacks answers
`400` in the [field setter](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Item.inc.php#L779-L783). An empty
value is dropped. xotero does the same. These findings come from the
source at the pinned revision. No request was sent to a dataserver.

The dataserver validates the submitted JSON and not the stored object. A
[change of item type](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Item.inc.php#L543-L640) clears the fields
that the new type lacks, carries a value across a base field mapping and
resets a creator type that the new type lacks. The pinned Web Library
[omits the keys of the old type](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/actions/items-write.js#L1578-L1658)
from the request and leaves the clearing to the server. xotero clears
them as the type setter does.

The [error mapping](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Errors.inc.php#L32-L197) gives `400` for
invalid input, `413` for a value that is too long and `409` for a missing
collection or parent. An exception without an error code becomes `500`.
The checks of `deleted` and of a `parentCollection` key throw without a
code. The record shows no intent behind that. The commit that added the
`deleted` check to [collections and searches](https://github.com/zotero/dataserver/commit/fdfb097) says nothing
about a status, and the dataserver has turned such answers into `400`
when it found them, for an [empty tag](https://github.com/zotero/dataserver/commit/88b5dc3) and for an
[item that is not an object](https://github.com/zotero/dataserver/commit/d2342ad).
xotero answers `400` for an invalid `deleted` and for a malformed key.

The same holds for every item write that the dataserver fails on without a
coded error: an internal assertion (`trigger_error`), an exception without
a code, a PHP type error from an object or array where a string belongs,
or a database error. Such a request answers `500` there and stores
nothing. xotero answers `400` and names the property. The cases found in
the source are a `linkMode` on an item that is no attachment, an
`annotationColor` that passes the setter's `[0-9a-z]` and fails the save
step's `[0-9a-f]`, an annotation without `annotationType`, a parent on a
regular item, tags or relations on a new embedded image, an item that
names itself as parent without a `key` in the body, a relation value that
is an object, and an object or array as the value of a field, a date, a
key, a creator name or an attachment property. These are source findings.
No request was sent to a dataserver.

A collection's parent key goes through an
[anchored key check](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/DataObjectUtilities.inc.php#L57-L65)
before the lookup, and a value that fails it throws without a code. Only
a key followed by a newline passes the pattern and reaches the lookup,
which answers `409`. An earlier reading of an unanchored check in another
function was wrong for this path.

Collections and searches follow the same rules as items. The dataserver
fails without a coded error on an invalid `deleted`, on a collection moved
[into itself](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Collection.inc.php#L113),
on a relation value that is an object or a nested array, and on a search
name that is empty after the trim. A search name that passes 255
characters once trimmed and composed fails as well, where the
[column holds 255 characters](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/misc/shard.sql#L278)
and the server runs in strict mode. xotero answers `400` for each. These
differences remain, from source inspection:

- A collection relation with several values is stored as an array. The
  dataserver returns one value for each predicate.
- The dataserver's [comparison of search conditions](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Search.inc.php#L172-L194)
  compares a count with an array, so a search whose conditions were only
  removed is not saved there. xotero saves it.

The dataserver's remote tests assert `409` for a
[missing collection](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/tests/remote/tests/3/item.test.js#L2947), a
[missing parent](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/tests/remote/tests/3/item.test.js#L2877) and a
[parent that is a note](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/tests/remote/tests/3/item.test.js#L2967),
and `413` for a [field that is too long](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/tests/remote/tests/3/object.test.js#L467).
No test covers an unknown property, a field that the type lacks, an
invalid `deleted` or a malformed `parentCollection`.

A partial write may change an item to an attachment without a `linkMode`,
because a [partial write requires no property](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Items.inc.php#L2038-L2061).
The source [notes that this should be blocked](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Item.inc.php#L548).
xotero rejects a change to or from a note or an attachment with `400`.
The pinned Web Library leaves notes, attachments and annotations out of
its [type selector](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/constants/item-types.js#L13),
so its users cannot ask for that change. With the failures above and the
malformed parent collection key, these are three of the six departures.

The other three are writes the dataserver accepts and whose stored value
it does not take back unchanged, all from source inspection. An access
date in SQL form is
[returned without a calendar check](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Date.inc.php#L318-L338),
so `2020-02-31` is stored. A collection name is
[checked for emptiness before the trim](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Collections.inc.php#L375-L382),
so a name of white space is stored empty. Under a
`mendeleyDB:remoteFolderUUID` predicate an inner array is
[joined into the key as text](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Relations.inc.php#L156-L158),
which by inference stores the word `Array`. xotero answers `400` for
each on the first write. A row stored before this rule keeps its value,
and a full replacement that sends it back is refused.

xotero stores an accepted write in the form the dataserver returns. It
[trims a string field](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Item.inc.php#L685-L687),
stores a number or a boolean as a string, turns an access date of
`CURRENT_TIMESTAMP` into the time of the write, returns a date and time
as UTC, trims creator names and
[ends the creators at the first one without a name](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Items.inc.php#L1743-L1746),
trims tags, and collapses repeated relation values.

Known differences that remain, all from source inspection:

- Some rejection texts differ while the status agrees. xotero leaves out
  the item's library and key at the end of a length message.
- `relations: []` is stored and returned as `[]`. The dataserver returns
  `{}`.
- The dataserver looks an item type or a creator type up by numeric ID as
  well as by name. xotero accepts names only.
- A date field is stored as sent. The dataserver stores a multipart value.
- The dataserver's patterns for an MD5, a color and a key match before a
  final newline. xotero requires the exact form.
- xotero rejects a date and time with an impossible calendar date or a
  time zone name. The dataserver's parser accepts some of them.
- For a new item xotero checks field and creator lengths before a missing
  parent. The dataserver answers the `409` first.
- A relation value over 255 characters and an `annotationAuthorName` over
  80 have no check in either.
- Items written before the validation keep an access date in SQL form,
  untrimmed creators and relations as sent until they are written again.

The packaged translation server was run with RIS and BibTeX input. Its
output holds the key, the version, the item type, creators, tags and
fields of the item's type, and it drops a field that it does not know. Its
schema is version 44, whose fields are a subset of the bundled version 45.
It checks a creator type against all item types, not the item's own.

An `annotationText` over 7500 characters was rejected from
[one commit](https://github.com/zotero/dataserver/commit/360363a) and is cut since [a later one](https://github.com/zotero/dataserver/commit/c18e6f4).
The [issue](https://github.com/zotero/dataserver/issues/127) behind the
change says that a hard error has no real advantage where the PDF itself
is the problem. xotero cuts it too.

The structural properties that xotero types by hand follow the
dataserver's switch at the pinned revision. The dataserver added
`inPublications` in 2017, the annotation properties in 2020,
`annotationAuthorName` in 2022 and `lastRead` in March 2026. Between the
pinned revision and the dataserver of 1 December 2026 the only change to
the item checks lets an annotation change between highlight and underline.
Compare the switch again when the dataserver revision that xotero follows
changes.

The pinned Web Library [parses one rejection text](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/reducers/errors.js#L12-L66),
the one for a date. It shows every other text as it arrives.

### Item types and attachment modes

The pinned dataserver [requires the type on creation and replacement](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Items.inc.php#L2038-L2069).
It [checks the supplied type](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Items.inc.php#L2106-L2115)
as a string. Its [lookup](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/ItemTypes.inc.php#L37-L61)
also searches numeric IDs. xotero accepts schema names only. The dataserver
requires more fields on some replacements, including `tags` and
`relations` on regular items. xotero requires them too.

The dataserver [normalizes each mode and rejects changes](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Items.inc.php#L2382-L2395).
Its [five mode names](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Attachments.inc.php#L30-L53)
match the attachment template options. These comparisons come from source.

xotero accepted `website` from the unpatched Manual Entry action. It also
allowed a change from `imported_file` to `linked_url` without a collection
assignment. The write returned `204` and the next download returned `404`
in both library types. Uppercase file modes skipped the group file check.
A change of type from attachment to book is now rejected, and the file
stays registered.
The [write tests](../integration/tests/writes.rs) cover rejection, partial
updates, permissions and downloading the original bytes after a refusal.

### Images in notes

The [pinned editor](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/component/rich-editor.jsx#L41-L73)
creates an `embedded_image` attachment for a pasted image. The dataserver
[counts it as a stored file](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Item.inc.php#L850-L853),
[checks the parent and MIME type](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Item.inc.php#L1440-L1465)
and [rejects a parent change](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Item.inc.php#L1932-L1939).

The [generic parent error](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Errors.inc.php#L147-L156)
mentions notes even though the save path accepts a note as the parent of
an embedded image. xotero preserves the error text on a rejected parent.

In Chromium the pasted image appeared while editing. xotero returned
`404` on upload authorization and `204` for the note update. After a reload
the image had zero width and height. The [browser test](../nix/checks/nixos-web-library/note_images.py)
checks the stored attachment, downloaded bytes and image dimensions
after reload in both library types.

With image uploads enabled, changing a note to a URL attachment and
deleting it left the image downloadable in both library types. xotero
rejects a change of type to or from a note or an attachment. The [dataserver type setter](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Item.inc.php#L543-L551)
notes a missing restriction on type changes. The xotero rule comes from
the local reproduction.

### Manual tag types

The pinned dataserver [defaults an omitted type to zero](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Item.inc.php#L3843-L3862)
and [omits zero from item responses](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Item.inc.php#L4915-L4921).
The setter also marks a nonempty tag list as changed on resubmission.
These findings come from source inspection.

xotero follows the [API rule for unchanged objects](https://www.zotero.org/support/dev/web_api/v3/write_requests)
when the only difference is an explicit zero. It used to treat that
as an edit. The [write tests](../integration/tests/writes.rs) check both
stored spellings, including older items with an explicit zero. They also
check that switching to an automatic tag changes the item version.

### Item ordering

The pinned dataserver joins [mapped title fields](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Items.inc.php#L172-L193)
and [mapped date fields](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Items.inc.php#L234-L256).
It stores a [year, month and day prefix](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Date.inc.php#L279-L299)
and [orders by the date value](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Items.inc.php#L570-L624).
These are source findings.

xotero used to treat the mapped fields as empty and compare only years.
The [selection tests](../integration/tests/selection.rs) check the
[supported fields and date formats](API.md#listings-verified-by-the-integration-tests) in complete
lists and across page boundaries. Free-form dates such as `March 2009`
still sort by year in xotero.

For `sort=addedBy`, the pinned dataserver
[looks up group creators](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Items.inc.php#L286-L319)
by [display name](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Users.inc.php#L238-L246)
and [falls back to the date added](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Items.inc.php#L583-L590)
when it finds none. This is a source finding. xotero used the date for
every group. The [group tests](../integration/tests/groups.rs) distinguish
display names from usernames and check unknown creators, filtered results,
page offsets and the personal library fallback.

### Publications listings

The personal fixture used to include a next link for a single result
and fields from an ordinary library item. The [listing tests](../integration/tests/history.rs)
now check the full JSON response and the top-level response for the same
published book. A separate test publishes a child and checks that only
the full version map includes it.

xotero returns `404` on the three unsupported group Publications routes.
The fixtures used to expect `400`. The pinned dataserver's
[router](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/include/config/routes.inc.php#L82-L118)
selects a missing controller for the item and top-level routes, which
[returns 404](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/htdocs/index.php#L62-L64).
The tags path instead reaches the
[tag controller](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/controllers/TagsController.php#L160-L190),
which does not handle this scope. The tags response here describes
xotero. The upstream findings come from source inspection.

### Preferred attachment

The dataserver [orders a regular item's attachments](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Item.inc.php#L3504-L3513)
before [looking up the selected file](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Item.inc.php#L4164-L4180).
A missing registration on the first choice leaves the parent without
a link. A MySQL test of the ordering expression with the pinned
[URL collation](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/misc/shard.sql#L159-L166)
ranked a different URL above a missing one and matched URLs that differed
only in case. xotero uses its ICU item collation for these comparisons.
It breaks ties by key.

For My Publications, the pinned server [filters child counts](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/model/Item.inc.php#L2603-L2626)
but selects the preferred file from all children. xotero considers only
published children and requires file access so the link cannot reveal a
private attachment.

The pinned [collection picker](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/component/modal/add-items-to-collections.jsx#L29-L33)
uses `links.attachment` to rule out destinations where the user cannot
upload a file. Without the link, Chromium let a group editor copy a book
and a child note before the server rejected its attachments. The link
alone cannot cover a file in a child note or a selection dragged by
another row.

### Repeated attachment URL requests

In the demo with Web Library 1.8.3, requests to `/file/view/url` for one
attachment repeatedly returned `401` and then `404`. Lookups for the PDF
open in the Reader returned `200` during the same period. The requests
eventually stopped. The logs do not identify the caller or the trigger.
We have no evidence linking these retries to the note deletion warning
or to a [signed URL expiring in storage](#opening-a-stored-attachment).

The 1.8.3 source can repeat a failed lookup without a limit. The
[attachment details](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/component/item-details/attachment-details.jsx#L124-L128)
and the [Reader](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/component/reader.jsx#L518-L523)
each request the URL when they hold no fresh URL and no lookup is in
flight. A [failed lookup](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/reducers/libraries/attachments-url.js#L26-L33)
clears the in-flight flag and stores no URL, so the request repeats with
no delay. Upstream stopped the loop in the attachment details with
[55c4e8e5](https://github.com/zotero/web-library/commit/55c4e8e5f6509f4492899c1874e8814f67b485be),
released in 1.8.4. The [1.8.4 Reader](https://github.com/zotero/web-library/blob/v1.8.4/src/js/component/reader.jsx#L518-L523)
keeps the 1.8.3 code. The [package patch](../nix/patches/web-library-attachment-url.patch)
requests the URL from the attachment details only when the user opens
the file, so the Reader is the remaining path. This is a source finding.
No browser run has reproduced the loop.

### Opening a stored attachment

[Web Library 1.8.3](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/component/item-details/attachment-details.jsx#L114-L128)
requests a signed URL when the user selects an attachment. Its
[URL action](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/actions/items-read.js#L204-L229)
can reuse a completed request for 60 seconds. The same lifetime appears
in [1.8.4](https://github.com/zotero/web-library/blob/v1.8.4/src/js/actions/items-read.js#L238-L250)
and [e0852cd](https://github.com/zotero/web-library/blob/e0852cda879474dd52be91b5d7db93a275711822/src/js/actions/items-read.js#L251-L264).

xotero lets operators set a shorter lifetime. In the VM, opening the
selected item or double-clicking it again after its four-second URL had
expired returned `403` from RustFS. A second click on the parent's
[attachment icon](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/component/item-details/attachments.jsx#L187-L210)
reused the same expired URL. Both
[1.8.4](https://github.com/zotero/web-library/blob/v1.8.4/src/js/component/item-details/attachments.jsx#L188-L211)
and [e0852cd](https://github.com/zotero/web-library/blob/e0852cda879474dd52be91b5d7db93a275711822/src/js/component/item-details/attachments.jsx#L188-L211)
still use the cached link.

The [package patch](../nix/patches/web-library-attachment-url.patch)
asks for a URL at open time. Concurrent requests can share the same
pending lookup. The [server](API.md#attachments) checks access on
each lookup and can reuse a signature with enough time left.

[Upstream issue 452](https://github.com/zotero/web-library/issues/452)
describes a popup blocker on iOS. In Chromium with popup blocking enabled,
opening a new tab after a slow lookup also failed. The patch opens preview
tabs during the click. The [parent attachment check](../nix/checks/nixos-web-library/parent_attachment.py)
holds the response until the preview opens. Files with no media type, ZIPs
and generic binary files use a download link in the current tab.

### Metadata retrieval after an upload

The pinned Web Library looks for the metadata of a PDF right after it
uploads one. It [downloads the file again](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/actions/recognize.js)
from storage, extracts the text in the browser, sends it to the
recognizer and then searches by the identifier it got. In one capture
from a Firefox-based browser through an SSH tunnel, a 19 MB PDF took 2.6
seconds to upload and 3.7 seconds to come back, the recognizer and the
identifier search took 2.5 seconds together, and every request to xotero
answered within 40 ms. The first PDF of the session also showed 6.4
seconds without any request between the registration and the download,
which the second did not. Its cause was not traced. The time is spent in
the browser and in the external services, so xotero changes nothing.

### Upload authorization during a deletion

xotero refuses an upload authorization with `503` and `Retry-After` while
the stored object of the same bytes carries a deletion mark, at most 50
seconds after the delete is signed. The pinned Web Library uses
zotero-api-client 0.51.0, whose
[defaults](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/constants/defaults.js)
set `retry: 2`. It retries after 1 and 2 seconds and does not read
`Retry-After`. It has created the attachment item by then, so an upload of
the same bytes during a deletion left an item without a file and the error
"Received error from Zotero server." The browser check reproduced this
without the patch. zotero-api-client 0.54.0 reads `Retry-After` for `429`
and `503` but does not retry when it exceeds `maxRetryAfter`, 30 seconds by
default.

The [package patch](../nix/patches/web-library-upload-retry.patch) sets
`retry: 6` on the upload and PDF delta authorizations, 63 seconds of waiting
in all. The [upload retry check](../nix/checks/nixos-web-library/upload_retry.py)
seeds a mark and asserts that the upload registers once the collector
clears it. Remove the patch when a Web Library release retries a `503`
upload authorization for at least 50 seconds and the check passes without
it.

### Attachment redirects

The personal download fixtures used a group library path. The download
fixtures in both scopes used a stale expiry and expected a version header
on redirects. The [file tests](../integration/tests/file_contracts.rs)
now check the library, upload key, signature format and default 300-second
lifetime. They follow GET URLs to RustFS and compare the requested bytes.

The pinned dataserver's
[file handler](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/controllers/ItemsController.php#L826-L846)
sets the file headers without setting `Last-Modified-Version`. The pinned
[Web Library](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/actions/items-read.js#L213-L217)
requests the view URL with GET. Both findings come from source inspection.
The [storage tests](../integration/tests/files.rs) compare the RustFS
`InvalidRange` response with a synthetic XML example and check that the
request ID in the body matches the response header.

xotero used to return a GET signature on an API HEAD redirect. RustFS
returned `403` when the client followed the redirect with HEAD. The
[personal and group tests](../integration/tests/files.rs) now follow
the HEAD redirect and verify the file metadata. The personal test also
checks that neither signature permits the other method.

The pinned [rust-s3 0.38.0](https://docs.rs/crate/rust-s3/0.38.0/source/src/request/request_trait.rs)
provides presigning helpers for GET, PUT and DELETE. For HEAD, xotero
uses the library's unsigned URL, canonical request and signing key.
It signs each HEAD request separately and leaves the GET cache intact.

### Page rotation in group libraries

[Web Library 1.8.3](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/component/reader.jsx#L262-L277)
saves a page rotation in the reader as an xdelta patch against the stored
PDF. It asks for an upload authorization and then sends
`PATCH …/items/{key}/file?algorithm=xdelta`. It falls back to a full
upload only when it cannot compute the patch. A refused `PATCH` ends in
an [error action](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/actions/items-write.js#L613-L660)
and the rotation is not saved. The reader does not limit rotation to
personal libraries.

At the pinned dataserver revision, the
[file handler](https://github.com/zotero/dataserver/blob/9a9d1f1b73bdca25aac78eec4e1307300f8f6361/controllers/ItemsController.php#L1158-L1163)
applies the patch for any library the key may write files to.

xotero serves the patch for personal libraries only. It registers the
route under `/users/{id}`, so the same request for a group library
returns `405` with an empty body to a caller who passed authentication. A
rotation in a group library is therefore lost when the page reloads. The
Web Library and dataserver findings come from source inspection. The xotero
behavior is measured in [`files.rs`](../integration/tests/files.rs), for
the personal route and for the group refusal. The loss was not reproduced
in a browser. Group support needs the stored PDF delta registration checked for
group libraries first.
