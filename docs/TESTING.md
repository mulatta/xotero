# xotero testing

## Purpose

Test the server against its production-shaped Linux environment and upstream Web
Library. Sandbox integration tests and NixOS checks verify the backend over
HTTP. Chromium runs the pinned Web Library from a static host of its own,
signs in through xotero's login page and calls the data API with the
session's token.

## Verification tiers

### Tier 0. Source and documentation checks

Run before every code commit:

- `cargo test`
  - The Axum router tests compare public metadata lists, mappings, and regular
    item templates with the pinned schema. They check locale fallback, template
    key order and defaults, and the status and body of invalid-query responses.
- `cargo clippy --all-targets --all-features -- -D warnings`, also run by
  `checks.x86_64-linux.clippy`
- `cargo fmt --check`
- treefmt/flake formatting check
- shellcheck for changed scripts

For a documentation change, check changed paths, links, flake output names,
and contract IDs against source. Cite the check results for the revision
that supports each runtime claim.

### Tier 1. x86_64-linux sandbox and NixOS integration

Both kinds of check use real PostgreSQL and RustFS. Put a test in the sandbox
when it needs only the `xotero` binary, PostgreSQL, and RustFS. Put it in a
NixOS VM only when it needs something that a deployment provides.

`checks.x86_64-linux.api-contracts` validates the executable inventory of
supported Web API contracts, the fixtures, and the wire format. It also
reads the [record of write validation](../contracts/data/write-validation.json)
and compares its departures, schema version and structural properties with
the `xotero-model` sources. The server's unit tests run each recorded
example.

#### Sandbox integration tests

`checks.x86_64-linux.integration` builds the `integration/` crate and runs its
tests in the Nix build sandbox. The tests start PostgreSQL and RustFS on
loopback ports and run the packaged `xotero` binary that the check passes in
`XOTERO_BIN`. Each server gets its own database, database owner, and bucket.
Most tests share one PostgreSQL and one RustFS process. After the tests pass,
`contracts/validate.py --passed` fails if a contract proof in
`integration/tests/` names a test that did not pass. The check installs the
sorted names of passing tests in `passed.txt`. Use `-L` or `nix log` to see the
order of completion and elapsed time. Neither affects the installed result.

`concurrent_writes::seeded_overlapping_writes_keep_library_versions` runs
three fixed seeds of four tasks against shared keys. It checks that the
library version never goes back, that the accepted writes have contiguous
versions of their own, that a stale write is refused, that no object version
exceeds the library version, and that the listings by `since` and the
deletion log agree with a replay of the accepted writes. A failure prints
the seed and a shrunk schedule. The ignored randomized variant takes
`XOTERO_VERSION_FUZZ_SEED` and `XOTERO_VERSION_FUZZ_ROUNDS`. No Nix check
runs it, so run it with `cargo test` against local services.

The crate is a workspace member outside `default-members`, so `cargo test` in
Tier 0 does not run it. Run it from the repository root:

```sh
nix build --no-link -L .#checks.x86_64-linux.integration
```

The test files under `integration/tests/` cover these API areas:

- `items.rs`, `writes.rs`, `queries.rs`, `selection.rs`, `history.rs`,
  `fulltext.rs`, and `settings.rs`: metadata, settings, collections,
  searches, and full-text sync, conditional writes, conflicts, deletions,
  pagination, and query formats
- `files.rs`, `uploads.rs`, `pending_cleanup.rs`, `registration.rs`, and
  `storage.rs`: attachment authorization, upload, registration, download,
  and cleanup, the PDF delta write, the compressed Zotero ZIP contract, and
  pending uploads across restarts
- `metadata.rs`: schema bytes, metadata and template responses, and the
  schema version header
- `keys.rs`, `key_expiry.rs`, `login.rs`, `passwords.rs`, and `groups.rs`:
  the first administrator from `xotero init`, password files, scoped keys,
  key expiry and revocation, recovery keys, and personal and group
  authorization
- `sessions.rs`, `session_credential.rs`, `session_keys.rs`,
  `session_management.rs`, and `account.rs`: login, refresh, token reuse,
  logout and the login lock, a session as the credential on the data API,
  and the key, group, administration and account routes under a session
- `devices.rs`: the device cookie that exempts a browser from the login
  lock, its failure count, and its removal on a password change
- `verifiers.rs`: the bound on the wait for a password verifier on every
  route that checks or stores a password
- `checkouts.rs`: pool connections handed out by account. Behind a flood of
  slow reads that holds every connection, another account's read waits for
  about one checkout, the acquire deadline still answers `503`, and a
  waiter whose client left gives up its place
- `write_caps.rs`: the dataserver's caps on one write for each kind. One
  over the cap returns `413` with its message after the `403` and `412`
  checks and applies nothing, exactly the cap succeeds, and a body of
  200000 tiny objects raises the server's peak memory by less than 8 MiB
- `freed_memory.rs`: resident memory of the server falls back under 48 MiB
  within five seconds after sixteen 10 MiB writes
- `upload_slots.rs`: with every upload slot held and more registrations of
  one account waiting, another account's registration takes the next slot
  that frees
- `send_deadline.rs`: a client that reads nothing of a large response is
  disconnected after the send bound, a reader that stays slow for longer
  than the bound gets the whole response, and an idle keep-alive connection
  outlives the bound
- `write_admission.rs`: writes that wait before they read a body or take a
  connection. A flood from one account keeps one backend waiting in
  PostgreSQL, another account's read and write answer within a second, a
  group member writes after at most one transaction of a flooding member,
  a third write of a pair gets no `100 Continue`, and the deadline and the
  waiter bound answer `503`. Tests of write ordering elsewhere check that
  the second writer has not answered and that no backend waits behind the
  first
- `invitations.rs`, `authorize.rs`, and `account_page.rs`: invitations, the
  login page with the authorization code and PKCE, the UI origin list, and
  the account page
- `cors.rs` and `stream.rs`: CORS answers for any origin, and the stream's
  subscription, refusals and close codes
- `harness.rs`, `version_faults.rs`, and `sql_counts.rs`: restart, database
  failures, and statement counts

A change to a file in `integration/tests/` rebuilds this check and
`checks.x86_64-linux.api-contracts`. The server package and the VM checks keep
their derivations. The check skips the latency probes in
`integration/tests/perf.rs`. See
[Performance comparisons](#performance-comparisons).

#### NixOS VM checks

A VM check covers behavior that only a deployment shows:

- the NixOS module and the configuration it writes
- systemd units, credentials, drop-ins, journals, and stop behavior
- the Web Library in Chromium
- traffic between several hosts
- restore into a separate database and bucket
- latency to the visible result of a browser journey

The server VMs check:

- `checks.x86_64-linux.nixos-admin`
  - instance authority, one-time administrator registration and audit
  - login sessions on the data routes and on the key, group and
    administration routes, including a session that ends while a request
    waits
  - user, identity, key, group, membership, and ownership administration
  - `global.admin.groups.list` checks the array, group fields and count.
    `global.admin.groups.patch` rejects an unquoted version and verifies
    the saved changes after an update with the group's quoted ETag.
- `checks.x86_64-linux.nixos-backend-boot`
  - after administrator fixture setup, systemd starts xotero on normal boot
    without the Web Library module or a manual service start
  - readiness returns `204` with local PostgreSQL and a provisioned RustFS
    bucket; this check does not cover TLS or login
- `checks.x86_64-linux.nixos-exports`
  - every pinned translator exports authorized items with the local
    translation engine
  - remote export URLs are refused before translation, and the request and
    response limits hold
  - a stopped translator and disabled exports return `503`
- `checks.x86_64-linux.nixos-operations`
  - `xotero migrate` installs the current schema without opening a listener
    or creating identity rows. It supports reruns and exits 2 for unknown arguments.
  - an uninitialized database keeps the listener closed; database-only
    `xotero init` registers one administrator and supports retry after rollback
  - earlier migration history and unversioned application tables are rejected
    before database or bucket changes
  - a failed baseline application rolls back schema changes and allows retry
  - a `pg_trgm` extension outside `public` blocks fresh migration before the
    ledger is created and remains in its original schema
  - invalid migration history keeps the listener closed and observes the
    configured service start limit
  - `xotero-gc.timer` is active, and `xotero-gc.service` deletes a due
    retired blob from the database and bucket while the server keeps serving

### Tier 2. Real browser Web Library

`checks.x86_64-linux.nixos-web-library` runs the pinned Web Library 1.8.3 in
Chromium with PostgreSQL and RustFS on one machine. Nginx serves the UI at
`https://library.example.test` with the boot page that
`nixosModules.web-library` builds, and forwards `https://api.example.test`
to xotero. RustFS answers on a third origin. The UI origin is in
`services.xotero.uiOrigins`. The fixture sets the reader's password with
`xotero user set-password`, and every journey signs in through xotero's
login page with the authorization code flow. The operations check and the
demo serve the same boot page.

Beside the workflows below, the check verifies these rules.

- Chromium's preflights for `GET /keys/current`, `POST /xotero/auth/refresh`,
  item creation, upload authorization and an item `PATCH` reach xotero and
  succeed.
- The UI host and a third host receive no cookie, no `Authorization` header
  and no API key.
- The requests that the journeys inspect carry the access token as
  `Authorization: Bearer` and no API key. The only cookie is `xotero_device`,
  and only on the API origin's `/xotero/` paths. A fetch that asks the
  browser to attach its own credentials fails.
- Pagination, schema, group and attachment links use the configured API
  origin, and a signed download URL points to the storage origin.
- The boot page and the Reader and note editor pages send the module's
  Content-Security-Policy. The login page cannot be framed.
- The session and account journeys end with one cookie in the browser
  context, `xotero_device`, with the documented attributes.

The subtest "An invited user signs in, works, and signs out across tabs"
runs [`session_journeys.py`](../nix/checks/nixos-web-library/session_journeys.py).

1. The user opens the link that `xotero user invite` printed and sets a
   password.
2. The first visit to the UI lands on the login page with a code challenge.
   A wrong password returns `401` and the page's alert. The right one
   returns to the UI with the library open.
3. The user creates, edits, trashes and deletes a book, uploads a file,
   opens a PDF in the Reader and opens a group library.
4. A second browser signs in with "Remember this device". A book it creates
   appears in the first browser through the stream, whose subscriptions
   carry access tokens.
5. With the access token expired in the database, the next write gets the
   `invalid_token` challenge. The page refreshes, repeats the write and
   shows no error. Closed stream sockets subscribe again with the new token
   and deliver the next update.
6. A reload keeps the session. A browser that lost its `sessionStorage`
   lands on the login page again, and the remembered browser does not.
7. The navigation bar shows the user's name with the account link and
   "Sign out", on a desktop and a mobile width, and the page shows no
   sign-out button of its own. Sign out from the bar revokes the session,
   shows the signed-out notice in both tabs and removes the refresh token.
   The old refresh token returns `401`.
8. After the sessions are revoked in the database, the next action shows
   the notice that the session ended and offers Sign in.

The subtest "A user manages sessions, keys and the password on the account
page" runs [`account_journeys.py`](../nix/checks/nixos-web-library/account_journeys.py).
The account page signs in on xotero's own origin, lists two sessions and
revokes the other one, creates an API key after a refresh, reads with the
key, revokes it and gets `403` with it. A wrong current password is
refused. The right one changes the password, ends the session, and only
the new password signs in again.

The [sandbox tests](#sandbox-integration-tests) cover the login contract
without a browser: the lock, rotation and reuse, the code exchange and its
refusals, invitations, key expiry and the account routes.

The streaming scenario uses xotero's native browser WebSocket and real
PostgreSQL notifications. It checks that a committed edit refreshes a tab
after listener recovery, with the same socket and without a second write.

#### Verified Web Library workflows

The browser check runs every workflow in the table. Each row describes the
scope exercised by the fixture. The
[API contract inventory](../contracts/data/web-api.json) records
upstream wire coverage for each case.

| Library and workflow | Verified behavior |
| --- | --- |
| Packaged assets | The check compares the [pinned paths](../contracts/data/web-api.json) with the built package. The [asset check](../nix/checks/nixos-web-library/web_assets.py) fetches every static file from the UI and the citation processor and locales from the citation host over HTTPS. It checks status, bytes and the media types used by the browser. |
| Personal sign-in, navigation, and session writes | Open the private list, fetch a template, create a book, edit the title, and read the saved version after reload. After sign-out, a copied refresh token and the old access token return `401`. A session revoked in the database prevents further writes. [Browser scenario](../nix/checks/nixos-web-library/browser.py) |
| [Web Library links](API.md#web-library-links) | Follow the HTML links for a personal item and a group item. Check the selected library and row in each case. [Navigation](../nix/checks/nixos-web-library/group_navigation.py) |
| Personal search, filters, and selection | Search by title or indexed text. Search by creator within a personal collection and verify the scoped request and matching row again after reload. Navigate by tag, Trash, and My Publications. The [sorting and paging check](../nix/checks/nixos-web-library/sorting.py) verifies title and creator order. It sorts by Date and Year in both directions and checks the selected item after reload. It reloads the first item on the second page with normal and delayed timers. It checks the row number, selection and visibility before reopening two selected rows across the page boundary. [Browser scenario](../nix/checks/nixos-web-library/browser.py) |
| Full-text refresh | Reload an empty Everything search after indexing a personal attachment. Check the search term, item key and version. A second run simulates a rebuild signal and checks automatic refresh. [Search scenario](../nix/checks/nixos-web-library/fulltext_refresh.py) |
| Personal editing and conflicts | Save notes, create and rename collections, move a collection or item, trash a collection, add or remove tags on an item, delete a library-wide tag, and assign or clear a tag color. Move an item to Trash, restore it, and delete it permanently. A stale title edit reports a conflict and preserves the first save. [VM scenarios](../nix/checks/nixos-web-library/test.py) |
| Private group trash | Move a book to Trash, restore it, trash it again and reload. A higher version from another group leaves the deletion guard unchanged. The owner deletes the book permanently and checks its key in the deletion feed. [Trash scenario](../nix/checks/nixos-web-library/item_trash.py) |
| Collection trash and deletion | Move a personal collection to Trash and delete it permanently. In a private group, the owner creates and renames a parent, moves a child to the root and back, then trashes and restores the tree. A second trip to Trash ends with permanent deletion. Compare the deleted keys with the deletion feed and the remaining list. A read-only member cannot add a collection. [Collection checks](../nix/checks/nixos-web-library/collection_trash.py) |
| Private group reads and edits | Search within a tag and reload the empty result. Clear the search to recover the tagged book, then clear the tag to see the whole group. Sort by Added By in both directions. Check the selected row and the order of display names and missing creators before and after reload. Members can open and download registered attachments. Authorized editors can change an existing item's title. The owner can add and remove a tag on an initially untagged item; the result persists after reload and leaves the same item key in another group unchanged. Read-only and stale writes are rejected, and owner removal revokes group reads and new file URLs. [Group scenarios](../nix/checks/nixos-web-library/group_navigation.py) |
| Linked URLs and related items | Add a linked URL in a personal library and as a group editor without file permission. Reload the attachment and check that no file or upload was registered. Search for a second book, link it and reload. Follow the link to remove it from the second book. Check both ends and the same keys in other libraries. A read-only member sees neither add button. [Item links](../nix/checks/nixos-web-library/item_links.py) |
| Images in notes | Paste a PNG into a personal or private group note. Compare the note HTML, attachment key and file digest with the database. Download the image from storage, reload the note and check its dimensions. A read-only member opens the same group note. [Image checks](../nix/checks/nixos-web-library/note_images.py) |
| Copies between libraries | [Copy a book](../nix/checks/nixos-web-library/library_copy.py) to a group and another book from a read-only group. Check both references to a repeated image, parents, source relations and downloaded file bytes after a reload. An editor without upload permission can copy a book and a text note. When the target disallows uploads, check that a mixed selection, a nested image, a new child missing from the listing and a failed child lookup each produce no writes. |
| Manual parents | Create a document from a file and a web page from a linked URL in personal and group libraries. Check the title and collection. Only the web page inherits the URL and access date. Move both attachments to another book. Detach the file and verify its collection and bytes. The [client](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/component/modal/change-parent-item.jsx#L33-L42) keeps the link attached. A read-only member can view the file but cannot create a parent. [Manual parents](../nix/checks/nixos-web-library/manual_parent.py) |
| Private group sessions | Sign out and replay the copied refresh token and the old access token. The refresh and the item, download and view URL requests return `401`. Sign in again to reopen the group and download the file. When the owner removes the member, those requests return `403`. Reload the selected group item. The settings request returns `403` and the browser makes no collection request for the group. Follow the link back to the personal library. The owner retains access. [Group sessions](../nix/checks/nixos-web-library/group_navigation.py) |
| Group tag colors and deletion | The owner assigns a color and deletes the tag. A read-only member sees the color after reload and has no Manage Tags menu entry. After deletion the member sees the item without the tag. Check the setting, the item version and both deletion records. [Tag checks](../nix/checks/nixos-web-library/item_tags.py) |
| Private group role changes | The owner promotes a member through the group API. In the same browser session the new admin uploads a file, downloads the bytes and edits a child note. The owner reads back the note and its author. After demotion, the open tab gets `403` on note edits and file replacement. A reload shows the saved note and attachment without the write controls. [Group scenarios](../nix/checks/nixos-web-library/group_navigation.py) |
| Private group files | The owner adds and replaces files. The browser downloads both files and checks that a sibling attachment stays unchanged. An item editor without file permission gets `403` on upload authorization and creates no pending upload. [Group scenarios](../nix/checks/nixos-web-library/group_navigation.py) |
| Personal files | Upload a standalone attachment or attach it to a selected book, and replace a registered file. Reload to check registration and download the original or replacement bytes. Open an uploaded file twice from the [parent's attachment list](../nix/checks/nixos-web-library/parent_attachment.py). Read a byte range, wait for the download URL to return `403`, then double-click the row and verify the original bytes through a fresh URL. [Browser scenario](../nix/checks/nixos-web-library/browser.py), [Add File](../nix/checks/nixos-web-library/parent_attachment.py), [replacement](../nix/checks/nixos-web-library/replace_file.py). Attach bytes whose stored object carries a deletion mark and check that the upload registers once the collector clears it. [Upload retry](../nix/checks/nixos-web-library/upload_retry.py) |
| Personal PDF Reader | Open a PDF, render a stored highlight, and verify a new first-page note after rotation and reload. Draw a second-page area annotation, compare its saved rectangle with the creation request, then follow its HTML link and check that the Reader selects it in the sidebar. Saving sends no item deletion requests. Deleting the note sends just its key, and the attachment still has the highlight and the area annotation. [Reader scenario](../nix/checks/nixos-web-library/pdf_reader.py) |
| Personal PDF annotation tools | Highlight one word, underline another, draw a stroke and type in the margin. After reload, check the position and size of the visible stroke, the marked words and the margin text. Compare all four sets of coordinates with the saved annotations. [Annotation tools](../nix/checks/nixos-web-library/reader_annotations.py) |
| Private group PDF Reader | A member can read the owner's highlight and cannot delete it from the Reader. The member creates and edits a note, loses access to all six annotation tools when the group restricts editing to admins, then deletes the note when editing resumes. Check the remaining highlight and the deletion feed. [Reader scenario](../nix/checks/nixos-web-library/pdf_reader.py) |
| Selected item exports | The personal and private group menus list all 16 formats. A read-only group member exports two books, including one with the same key as a personal book. The export request carries the access token and no cookie or API key. The check compares the CSL JSON file with the API response and checks the library in each ID. It also checks RIS and BibTeX. [Export checks](../nix/checks/nixos-web-library/selected_exports.py) |
| Citations and styles | In a personal library and as a read-only group member, copy MLA and Turabian citations and bibliographies as text and HTML. Create an MLA bibliography from a collection and check the two keys it includes. The group books include publication places so the two styles give different bibliographies. Each run checks that the style and processor requests carry no credentials. A personal user also installs a style from the configured catalog. [Clipboard checks](../nix/checks/nixos-web-library/citation_clipboard.py) and [style installation](../nix/checks/nixos-web-library/style_installer.py) |
| Configured services | Add items by PMID, DOI, arXiv ID and ISBN to a personal library and a private group collection using local metadata fixtures. Import RIS and report invalid input. Recognize a PDF in each library, rename it, and undo recognition. Refresh a subscribed personal view after an item edit commits. [VM scenarios](../nix/checks/nixos-web-library/test.py) |

Run the browser check from the repository root:

```sh
nix build --no-link -L .#checks.x86_64-linux.nixos-web-library
```

Web Library 1.8.3 has no saved-search entry in its
[collection tree](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/component/libraries/collection-tree.jsx#L1014-L1057).
Its [routes](https://github.com/zotero/web-library/blob/4cfa48994ab31c67c9fe10311c4abe57c0882188/src/js/routes.js#L6-L25)
support a search term and mode. Saved searches have direct API coverage.

#### Remaining browser journeys

The browser check runs the verified workflows above. For each journey below
that the pinned client exposes, add it to the
[journey baseline](#browser-journey-baselines). Record the API result and
stored state for writes.

| Journey | Personal library follow-up | Private group and role follow-up |
| --- | --- | --- |
| Sign-in and sessions | Keep the sign-in, refresh, sign-out and revocation checks. Keep the three link journeys: returning to a library link after signing in, the notice on a link to another user's library, and a tag's HTML link with a comma, percent sign, slash and plus sign in its name. | Keep the session replay and removal checks. |
| Editing and permissions | Keep existing create, move, trash, restore, and conflict evidence in the matrix. | Keep group edit, tag and collection checks in the matrix. Member self-removal is deferred. |
| Attachments and reader | Keep the annotation and full-text refresh checks in the matrix. | Keep the group annotation and editing policy checks in the matrix. |
| Exports and citations | The pinned collection menu can create a bibliography but does not offer whole-collection file export. | Keep the read-only member checks for selection exports, citations and collection bibliographies. |
| Lookup and recognition | Keep the outage and recovery checks for recognition, DOI lookup and RIS import. | Keep identifier and RIS imports, recognition and undo, and read-only access in the matrix. |
| Live refresh | With the packaged Web Library patch, the first update reaches an empty personal library without a reload. The check also holds the initial item list while an update arrives and verifies catch-up when the list is released. | This covers personal views with the packaged client, not the unpatched upstream client or a latency budget. |

For the Reader, check the following cases.

- Download a PDF with annotations and inspect the exported file for the
  expected marks and note text independently of the Reader's saved state.
- When updating Web Library, save one PDF note, create a second and delete
  it before autosave. Confirm the second note had no save request before
  deletion. Check for a warning or uncaught exception and fail on either.
  Reload and verify that only the first note remains in the UI and API.
- For [repeated attachment URL requests](UPSTREAM.md#repeated-attachment-url-requests),
  fail a lookup while the Reader is open, the path the source leaves
  unbounded. Trace the browser action that starts the requests and count
  lookups per attachment. Exercise `401` and `404` separately. Check that requests stop while the
  browser is idle and that a different accessible PDF still opens.

#### Demo diagnostics

For a slow open, capture one first open and one reopen of the same
synthetic PDF. Record file size, cache state, signing lifetime and whether
the file opened in a new tab. Start at the user's click and measure time
to the URL lookup, the lookup itself, first byte, end of transfer, Reader
initialization and first visible page. Compare the demo's 120-second
lifetime with the [300-second cache test](#large-pdf-open) in isolation.
[ADR 0005](adr/0005-reused-signed-downloads.md) explains why the default
leaves no reuse window. Compare network bytes as well as time to paint.

For a retry loop, correlate browser exceptions and initiating actions
with request counts by route, status, duration, response size and pool
wait. Each request leaves one `request` line with `method`, `path`,
`route`, `status`, `duration_ms`, `bytes`, `pool_wait_ms` and `account`.
The duration runs until the response head is ready. The pool wait is the
time the request waited for database connections, its place in the rotation
by account included. `account` is
the numeric id of the account the request authenticated as, or `none` when
it presented no valid credential. A client that leaves
first gives a `request canceled` line. A response with a `5xx` status
writes its line at warn, and every other line is at info. The demo console follows these
lines. Distinguish the open file
from other tabs using temporary labels.
Keep summaries local. Omit document contents, object keys, signed URLs
and tokens. Replay failures with synthetic data before adding
a regression to the browser suite.

#### Synthetic library checks

Start with a fixed seed and generated data. Keep the demo disk untouched.
Record the seed, dataset shape and client revision. Use the API for changes
after setup. Compare an ordinary library with these proposed cases.

| Case | Example scale | Observe |
| --- | --- | --- |
| Library | 10,000 then 100,000 items, including multilingual titles | First visible rows, search, sort order and selection after paging |
| Collections and tags | 25,000 items in one collection, 20 nested levels, 10,000 tags | Tree navigation, filter latency and row counts |
| Reader | 10, 50 and 200 MB PDFs, up to 1,000 annotations | First paint, bytes read, visible marks and edits after reload |
| Updates | Steady edits, bursts and an interrupted stream | Request counts, catch-up and convergence across tabs |

Vary one dimension at a time. Keep these samples separate from the
[existing browser baselines](#browser-journey-baselines).

`nix run .#synthetic-library -- sandbox --seed 1 --shape small --out DIR`
builds the library through the public API on a server of its own and
records the seed, the shape, a digest of what the API returns and a
summary of the request log by route. The same seed and shape give the
same digest. `shapes` lists the named cases, and each varies one
dimension of the small shape. `generate` fills a server that already
runs. The record does not hold the client revision, so a browser run
records that itself. Only the small shape has been run.

### Upload and write checks

Typecheck each Quint model. Sample traces with `quint run` and explore
small finite instances with `quint verify --backend tlc`. Check that each
upload registers at most once, cleanup preserves referenced files and a
failed replacement leaves the old file readable. For eventual cleanup,
state how late an upload may still land and how often cleanup gets to
run.
Require a counterexample to the intended property in a faulty model.
A tool error does not count, so match the reported violation and not
only a failing exit status. The [upload model](../spec/uploads.qnt) keeps
ten such faulty variants, one for each rule of the design, and the check
requires the named violation from each. The
[retirement tests](../integration/tests/retirement.rs) replay each
variant's counterexample against PostgreSQL and RustFS and are named
after the variants. A relay between xotero and the bucket loses, refuses
or delays a delete where a counterexample needs it.

Replay failing sequences with PostgreSQL and RustFS alongside the
[pending upload tests](../integration/tests/pending_cleanup.rs).
Race edits, deletions and replacements on shared keys. Record the seed
and observed order of operations. Check version changes, file contents
and completion within the configured deadlines. Turn each reproducible
failure into a focused regression.

### Performance comparisons

Compare the candidate with main on the same worker class, deployment
topology, data fixture, and client version. Warm up with five samples and
collect at least thirty successful samples for each origin or API request
shape. Alternate base and candidate runs when possible. Measure p95 to the
visible result for a browser journey and to the completed HTTP response for
an API request. Record request counts and relevant SQL statement counts
alongside latency.

The API latency probes in `integration/tests/perf.rs` follow this procedure
for filtered item listings, single-object reads and writes, and bulk settings
writes. CI builds the check attributes and not their `passthru`, so the
probes run only when you build them:

```sh
nix build --no-link -L .#checks.x86_64-linux.integration.perf
```

Each of these probes prints one line per request shape with 30 samples and
the p95, minimum, and maximum in milliseconds.

The file upload probe departs from the procedure, because a sample moves up
to 256 MiB. It times the authorization, the POST to the bucket and the
registration separately for 1 MiB, 32 MiB and 256 MiB, with one warm-up and
31, 11 and 5 samples, and prints the minimum, median and maximum of each.
Every sample uploads bytes that no earlier sample uploaded. Two runs of one
revision before the [upload change](ROADMAP.md#upload-verification-in-the-bucket)
gave these medians, with registration differing by at most 3% between the
runs.

| Size | Authorization | POST to the bucket | Registration |
| --- | --- | --- | --- |
| 1 MiB | 1.2 ms | 21 ms | 33 ms |
| 32 MiB | 1.0 to 1.2 ms | 124 ms | 163 to 168 ms |
| 256 MiB | 1.2 to 1.4 ms | 730 to 739 ms | 979 to 981 ms |

Registration grew by about 3.7 ms for each MiB, because it copied the
object and read the copy. Two runs after registration changed to one `HEAD`
gave these medians.

| Size | Authorization | POST to the bucket | Registration |
| --- | --- | --- | --- |
| 1 MiB | 1.1 to 1.2 ms | 21 ms | 4.0 to 4.2 ms |
| 32 MiB | 1.1 ms | 122 to 124 ms | 5.3 to 5.5 ms |
| 256 MiB | 1.1 to 1.2 ms | 758 to 806 ms | 4.4 to 5.6 ms |

Registration no longer grows with the file. What remains is one `HEAD` to
the local bucket and the registration's database statements; their shares
were not measured. The change does not touch the POST, so the higher
256 MiB POST median is not explained by it. The machine carried other load
during these runs. The sandbox PostgreSQL runs with
`fsync=off`, so compare probe lines only with other probe lines. Nix runs a
derivation once. Before you repeat a run of the same revision, delete its
output:

```sh
nix store delete "$(nix eval --raw .#checks.x86_64-linux.integration.perf.outPath)"
```

The browser side of an upload has its own opt-in run. It signs in to the
pinned Web Library, uploads fresh bytes of three sizes through the page and
times the requests in the page's own clock:

```sh
nix build --no-link -L .#checks.x86_64-linux.nixos-web-library.uploadTiming
```

One run in the check's VM gave these medians, after one warm-up for each
size. The gap runs from the end of the authorization response to the start
of the POST to the bucket.

| Size | Samples | Gap | POST |
| --- | --- | --- | --- |
| 23 B | 20 | 1.6 ms | 17 ms |
| 5 MB | 5 | 61 ms | 87 ms |
| 21 MB | 10 | 266 ms | 166 ms |

The gap grows with the file, by about 12 ms for each MB. The client copies
the file into the request body after the authorization arrives, and almost
all of the gap passes inside the browser's `fetch` before the request
starts. The hash of the file is computed before the authorization and is
not in the gap. Every sample made exactly one authorization, one POST and
one registration. The browser and the bucket share one VM, so the POST
time says nothing about a real network, and the gap leaves out the time
the POST's first bytes need to reach the bucket. Sizes above 21 MB and
browsers other than Chromium were not measured. The run takes its setup
from the part of the browser check's script before the first subtest, so a
subtest added at the top of that script breaks it.

`integration/tests/sql_counts.rs` asserts the SQL statement count of the same
request shapes in every `integration` run. The counter excludes the exact
statement that sets both timeouts on a new pool connection. It counts
that statement if it includes another query. A changed count fails the test.
Update the expected count in the same commit and review the added or removed
statements.

The latency gate fails when candidate p95 increases by more than both 20%
and 50 ms. An unstable baseline is inconclusive and needs a controlled
rerun. Review added calls separately, including on paths that pass the
latency gate.

#### Restore timing

The operations VM times two intervals in the restore subtest and fails when
either exceeds its limit. Every CI run of
`checks.x86_64-linux.nixos-operations` applies the limits to one sample.

- `ready_seconds` in the `O06_RESTORE` line starts after the `restore` VM
  runs RustFS and answers on port 9000. The VM starts the `restore` node at
  the beginning of the subtest, so its boot stays outside the interval. The
  interval covers the database dump and restore, the bucket copy into the
  `restore` RustFS, the manifest comparison of every table and sequence, and
  the xotero start against the restored database and bucket. It ends when
  xotero listens on port 8189.
- `browser_journey_seconds` in the `O06_RESTORE_BROWSER` line times the Web
  Library check in `restored_library.py`: sign-in, reload, three downloads,
  and the PDF viewer.

`verified_seconds` and `browser_verified_seconds` run from the same start to
the end of the authenticated session check and to the end of the browser
check. They have no
limit. The comparison of the restored copy with the backup runs after both
intervals.

`O06_RESTORE` also prints `dataset`, the size of the backup that the interval
restores: `dump_bytes` of the `pg_dump -Fc` file, and `object_count` and
`bucket_bytes` of the copied bucket. `O06_RESTORE_BROWSER` prints the size of
each object in the restored bucket. Compare samples only when the dataset
and the restore steps match.

The baseline below comes from five consecutive runs on one x86_64-linux
builder. Each VM has 1 vCPU. The `machine` node has 3072 MiB of memory, and
the `restore` node has 1024 MiB. The dataset is a dump of about 155,630
bytes and 10 objects of 2,840 bytes in total. The dump size varies by about
20 bytes between runs.

| Interval | Commit | Samples, s | Median, s | Min, s | Max, s |
| --- | --- | --- | --- | --- | --- |
| `ready_seconds` | gate change on `e396316` | 9.96, 8.89, 9.19, 9.16, 8.21 | 9.16 | 8.21 | 9.96 |
| `browser_journey_seconds` | gate change on `e396316` | 14.00, 15.02, 15.29, 14.35, 13.98 | 14.35 | 13.98 | 15.29 |
| `ready_seconds` without the boot | `31cff4f` | 9.11, 8.10, 8.37, 8.94, 9.21 | 8.94 | 8.10 | 9.21 |
| `browser_journey_seconds` | `31cff4f` | 15.51, 13.95, 14.11, 15.42, 16.04 | 15.42 | 13.95 | 16.04 |

On `31cff4f` the interval also contained the `restore` VM boot, and
`ready_seconds` had a median of 25.3 s. The `31cff4f` rows subtract the
logged wait for the `restore` RustFS unit from each sample.

Process start-up bounds `ready_seconds`, not data size. About 60 `psql`,
`pg_dump`, and `pg_restore` commands take 3.3 to 3.9 s together. Five `aws`
commands take about 1 s each. Reloading systemd and starting xotero take
about 0.4 s. The `ready_seconds` samples spread by 19% of the median.

The limits are 15 s for `ready_seconds` and 25 s for
`browser_journey_seconds`. A failure message prints the measured value, the
limit, and the dataset. The `ready_seconds` limit is 1.6 times the median
and 1.5 times the slowest sample. The `browser_journey_seconds` limit is 1.7
times the median and 1.6 times the slowest sample. Scale the five
`ready_seconds` samples of the gate change by a constant factor. At +50% all
five pass, at +64% half fail, and at +83% all fail. For
`browser_journey_seconds`, the same points are +63%, +74%, and +79%. One CI
run therefore fails on a regression of +85% or more. It fails about half the
time on a regression of +65%. Find a smaller regression with five samples
compared against the table. A change to the dataset size or the restore
steps needs five new samples and a new table row.

Collect samples with this procedure.

1. Build the check once without `--rebuild`.
2. Build it four more times with `--rebuild`:

   ```sh
   nix build --no-link -L --rebuild .#checks.x86_64-linux.nixos-operations
   ```

3. Read `ready_seconds`, `browser_journey_seconds`, and `dataset` from the
   `O06_RESTORE` and `O06_RESTORE_BROWSER` lines in each log.

A `--rebuild` run can exit with status 1 when the output differs from the
first build. Read the test result from the log in that case.

#### Browser check comparison

Compare the same revision and builder class with equivalent cache state
and parallel capacity. Record queue time separately. Compare the time
until the check finishes with its builder seconds. Include VM boot,
fixture setup, browser launches, peak memory and time per subtest. Repeat
with a change to one Reader script and with a server change to measure
which checks Nix can reuse.

When a change splits or regroups the check, match the old journey names,
assertions and visible timings to the new checks. Account for differences
in flags and profile counts. Reject missing or duplicate journeys. Keep
the [baseline comparison](#browser-journey-baselines) complete across the
change, including the separate large PDF samples. Investigate shifts
caused by different setup or CPU contention before changing a threshold.

#### Browser journey order

The journeys run in one VM in one order, and many rely on what an earlier
step left behind. This list comes from reading `test.py` and the journey
scripts. No journey has run alone yet. The split will show what the
reading missed.

- **`browser` runs first on the seeded personal library.** It expects
  exactly four rows in the item list and one item in the trash. The steps
  after it expect seven personal items and four collections in the
  database. `replace_file` and both streaming journeys take keys and a
  title from its report. The preflight and credential subtests read the
  logs it wrote.
- **The attachment journeys share two parent books** that `test.py`
  inserts between subtests. `attachment_exploration` expects one child and
  must run before `parent_attachment` adds a second. The first group
  journey also expects one of those books in the personal list.
- **The group journeys form one chain.** The first group subtest inserts
  the groups, the owner and a second personal library. `group_navigation`
  then removes the reader from the group. `item_tags --colors` expects the
  reader to be removed. The `--edit` subtest inserts the membership again
  along with a viewer and a read-only group, and its journey removes the
  reader once more. `item_links --group` inserts the membership a third
  time, and `library_copy` needs it. Every later group journey needs the
  viewer and the read-only group. Each insert fails if the row is still
  there.
- **Four personal journeys need the group seed as well.** `pdf_reader`,
  `native_stream`, `item_links` and `manual_parent` use the owner or the
  owner's personal library.
- **`reader_annotations` opens the PDF that `pdf_reader` uploaded.**
- **The identifier and import journeys compare whole proxy logs.** The
  PubMed, DOI, ISBN and RIS subtests each expect an exact number of lines
  in a log that only they have written to so far. `group_imports` writes
  to the same logs and runs after them.
- **`personal_notes` expects one note without a parent** in the personal
  library, so it runs before the tag and image journeys that add notes.
- **`style_installer` uses the books of `citation_clipboard`.**
- **The `origin_links` journey adds the reader to a group of its own**,
  and the group journeys after it expect that group in the reader's list.
- **The session journey invites its own user**, `ines`, and the account
  journey after it signs in as that user.
- **Two subtests restart xotero with other settings** and restore them:
  disabled streaming and the large PDF.
- **The last subtest fails when a journey in the baseline did not run.**
  A split check needs the part of the baseline that names its journeys.

The page and asset checks, the proxy deadlines, the full-text refreshes,
the personal tag, trash, conflict, sorting and collection journeys, PDF
recognition, the first stream update and the large PDF need only the seed
and what they insert themselves.

#### Browser journey baselines

The browser check compares every journey with
[`journey-baseline.json`](../nix/checks/nixos-web-library/journey-baseline.json)
in its last subtest. A journey is one run of one script with its `--`
flags, such as `identifiers-isbn`. `launch_browser` in `origin_links.py`
watches every browser context it creates through Playwright events. It
writes each finished or failed request and each WebSocket to a JSON-lines
journal under `/tmp/web-library-requests`, one file per launch. Launches in
one process add up to one run. `journey_metrics.py check` reads the journals
and the receipts of the journeys, prints one `WEB_LIBRARY_JOURNEYS` line
with the report, and fails
on a regression past the bounds below. A deviation inside the bounds prints
a `recorded:` line.

The `assets` field in `web-library-journeys.json` lists the distinct
origins and paths requested under `/static/` by each journey. The check
matches even failed requests to the package and the expected host. It
discards query strings. The separate HTTPS probes run after the journeys
and do not count toward request or time limits. They verify what the
server delivers on a fresh request, including files the browser cached
or stopped loading.

Each run records three kinds of number.

- Requests by route class. A request counts when the page issued it,
  whether the server or the HTTP cache answered. The count includes `fetch`
  calls that the journey itself makes from the page and requests that a
  Playwright route fulfills. It excludes requests from Playwright's API
  client and CORS preflights, which Playwright does not report. The
  preflight limits in `browser.py` and the proxy's preflight log cover
  preflights.
- Active seconds. For each browser launch, the time from the first to the
  last counted request, summed over the launches. It leaves out Chromium
  start-up and fixture setup and keeps every step and assertion in between.
  It is the length of the journey, not the latency of one visible result.
- Visible milliseconds, for the journeys that time a visible result: the
  first private list, creating and titling a book, and saving the title in
  `browser.py`, the Attachments tab in `attachment_exploration.py`, and the
  first page of a large PDF in `large_pdf.py`. Playwright polls `expect` at
  intervals of up to one second, so the first three have that resolution.
  `large_pdf.py` polls every 20 ms.

| Class | Requests |
| --- | --- |
| `document` | UI pages and frames outside `/static/` |
| `static` | Web Library assets under `/static/` |
| `session` | `/keys/current` and the paths under `/xotero/auth/` |
| `api-read`, `api-write` | other requests to the API origin outside `/xotero/`, with GET or HEAD, and with other methods |
| `stream` | the `/xotero/web/stream` WebSocket |
| `storage` | signed RustFS reads and uploads |
| `services` | the third, translation, and recognizer hosts |
| `xotero-other` | other `/xotero/` paths |
| `external` | anything else; recorded, never gated |

The baseline holds the range of every class and the active-second and
visible samples under the layout name `login`, which the check passes to
`journey_metrics.py check`. A check fails when a class exceeds the
recorded maximum by more than the larger of 50% and 3 requests, when a
class the baseline always saw drops to zero, or when the p95 of a timing
exceeds twice the recorded p95 plus 5 s or 1000 ms. It also fails when a
journey or visible metric is missing from either the run or the baseline,
so a run that recorded nothing cannot pass.

Some counts differ between runs. In the recorded baseline, `api-read` is 20
to 24 in `collection_membership`, 10 to 14 in `file_import` and 66 to 74 in
`item_trash`. A baseline that saw only the lower value must still accept
the higher one, so the count bound allows 50%. It catches a class that
grows by more than half, such as one extra request per listed item, and
reports smaller changes as `recorded:` lines. The timing bounds allow a
factor of two, because load from parallel VM builds has slowed journeys
before. They catch a journey that doubles, not one that slows by 20%.

The [personal note image check](../nix/checks/nixos-web-library/note_images.py)
counts 19 API reads for a paste and reload. While the browser creates the
attachment, registers the file and saves the note, a library update can
trigger four more reads. The browser fetches tag colors and asks for items,
collections and deletions since its last version. The check accepts up to
three such refreshes and only complete sets of those reads, so one
unrelated read fails even below the general limit.

The baseline holds three samples of each journey from VMs with 4 vCPUs and
3072 MiB, the size the check runs with. The medians of the journeys' active
seconds add up to 315 s. Record a new baseline when the VM size changes,
because a baseline from slower VMs widens every timing bound. The session
and account journeys keep their own request records and are not in the
baseline.

To replace the whole baseline, build the check once, then twice more
with `--rebuild`. Save the log of each build and pool the logs with these
commands.

```sh
python3 nix/checks/nixos-web-library/journey_metrics.py baseline login-*.log \
  > nix/checks/nixos-web-library/journey-baseline.json
python3 nix/checks/nixos-web-library/journey_metrics.py summary \
  nix/checks/nixos-web-library/journey-baseline.json
```

A new journey reports `no baseline` until the file includes it.

#### Large PDF open

`large_pdf.py` generates a 21,043,249-byte PDF in the VM: ten letter pages,
each an uncompressed 1275 by 1650 grayscale noise image with a red square in
the center. It opens the PDF eleven times from a dedicated collection, closing
the reader popup in between. Each open runs from the double click to the
first moment the canvas of page 1 shows red at its center. The reader
frame's Resource Timing entry measures the signed URL lookup from start
to finish, including any CORS preflight. This avoids [counting the preflight
twice](UPSTREAM.md#upstream-bugs). Playwright measures the storage request.
The journey fails when the phases are out of order by more than 50 ms.

The subtest restarts xotero with a 300-second signing TTL, since the VM's
4-second TTL leaves nothing to reuse, and restores it afterwards. Chromium
runs with a persistent profile and a 256 MiB disk cache. The journey fails
unless the first open downloads the whole file and every reopen gets the
same signed URL and reads 0 body bytes from the network. See
[ADR 0005](adr/0005-reused-signed-downloads.md).

The [journey baseline](#browser-journey-baselines) records the total time
of each open. Its three first opens took 2490 to 2631 ms. Its 30 reopens
have a median of 1399 ms and a p95 of 1619 ms. The baseline does not record
the phases.

### Release verification

Use the Tier 1 sandbox tests for backend and wire behavior, the Tier 1 VMs for
deployment behavior, and Tier 2 for the browser workflows
above. Task 39 still calls for a complete feature inventory. The
[journey baselines](#browser-journey-baselines) cover the existing journeys.

The browser check verifies that an Everything search finds committed content
without polling. It also reloads an empty search after writing matching
attachment text. The result must carry the version returned by the write.

xotero reports `{"status":"indexed"}` and does not start a background
rebuild. The rebuild run adds `Zotero-Full-Text-Reindexing: 1` to
one empty search response. It holds the client's status request while
writing the text, then lets the request reach xotero. The client must
repeat the search and display the matching row without a reload.

The Attachments tab offers a file input to the group owner and hides it
from a read-only member. Group member self-removal is deferred.

The [PDF recognition check](../nix/checks/nixos-web-library/pdf_recognition.py)
stops the recognizer service. It verifies the proxy returns `502` and the
browser shows an error without writing to the library. After restarting the
service and reloading the page, the browser recognizes the same PDF. The test
also covers a separate recognizer `503`, a successful rename, and undo.

A group owner repeats the check with a different PDF under the same
attachment key. Undo detaches the PDF, restores its original filename
and deletes the parent with its item version. After reload, the standalone
attachment remains visible and the parent is gone. The test compares
the downloaded bytes before and after undo. It checks the other group
items and both personal libraries, including a different PDF with the
same key in the owner's library. A read-only member selects the group
PDF and sees no Retrieve Metadata action.

The [RIS import check](../nix/checks/nixos-web-library/file_import.py) stops the
translation service and verifies a browser error with no library write. After
restart, it retries the same file and checks that exactly one item is saved and
visible after reload. An invalid file still receives `500`. For the outage,
invalid input, and successful retry, the proxy log checks `502`, `500`, and
`200` respectively, with no credentials sent to the translation host.

The [DOI lookup check](../nix/checks/nixos-web-library/identifiers.py) also stops
that service. Add By Identifier shows a lookup error and sends no item creation
request. After restart, the browser retries the same DOI and finds the saved
article after reload. The proxy log checks `502` for the failed lookup and `200`
for both the DOI retry and the following arXiv lookup, with no credentials sent
to the translation host.

The [group import check](../nix/checks/nixos-web-library/group_imports.py)
opens the same group with two accounts. The read-only member sees neither
import control. The owner selects a collection, retries a DOI lookup and
an RIS import after separate outages, and adds an arXiv article, a PubMed
article and a book by ISBN. The test matches each of the five writes to a
saved item in that collection. It checks that all prior items and the items
in other libraries are unchanged. The VM checks the service logs for
cookies, authorization headers and API keys.

The operations VM covers fresh installation, rejection of earlier database
histories, retry after failed baseline application, single-server startup,
SIGTERM and its drain deadline, and health
checks during dependency outages. With RustFS frozen, liveness stays at `204`
and readiness returns HTTP `503` within the probe's four-second limit. After
thaw, readiness returns `204` again. A client-side timeout does not satisfy the
readiness check. Separately, a signed download times out during the freeze and
returns the expected bytes from the same URL after thaw without changing the
attachment's stored object key.

The [operations VM](../nix/checks/nixos-operations/test.py) checks a
fresh migration against the expected catalog digest and the SHA-384
checksum of the initial SQL file. Before `xotero init`, the VM verifies
that `storage_policy.max_issued_presign_ttl` is zero and that no libraries
or identities exist. Repeating the migration preserves all tables and
sequences. A misplaced `pg_trgm` extension blocks installation.

The VM checks three migration failures separately. It tries an unknown
version with a valid checksum, a known version with a bad checksum and
an incomplete migration. It also checks that a fresh installation fails
if the search path selects a schema other than `public`.

On an incompatible database, the VM tries
`migrate`, `init`, `serve` and `maintenance gc --once`. Each command
fails before the API listener opens. The schema, tables, sequences
and bucket listing stay unchanged.

The VM restores a separate database and RustFS bucket with separate credentials.
API-key reads verify metadata.
In the pinned Web Library, the owner signs in, reloads the library, and
uses Download Attachment to retrieve original, compressed, and replacement
files. The test verifies the restored bucket and the SHA-256 of each download.
A second browser session can read its own library but receives `403` for
all three owner download URLs. See the [restore browser check](../nix/checks/nixos-operations/restored_library.py).
The VM also makes a later database dump and a separate object copy. It boots
xotero against the later database and bucket, reads a library setting unique
to that backup, and verifies four signed attachment downloads. It then
restores the unchanged original dump into a fresh database, boots against the
first bucket,
and verifies the original API manifest and the same four attachment hashes.
Both boots use the API and fall outside the browser timing interval.

For Task 37, the owner opens a restored PDF in the pinned viewer. The VM
checks that the popup fetches the signed object from the restored bucket,
that the response matches the expected SHA-256, and that the first page has
the expected text in its text layer and a visible canvas. The compressed and
replacement files are checked as downloads, not rendered in the viewer.

Before emitting the browser receipt, the VM compares the entire restored
copy against the backup by path and bytes. The
[restore timing](#restore-timing) section describes the timed intervals and
their limits.

Production readiness also requires the remaining
runtime limits and audits F1 to F4. See the
[release plan](ROADMAP.md#wave-f-operations-and-release-gates).

### Role and isolation coverage

The integration suite uses PostgreSQL and RustFS. The browser check
exercises the group roles. Check the following results on the candidate.

| Case | Expected result | Evidence |
| --- | --- | --- |
| Two personal libraries share an item key | Each session sees its own title and library. The other user's listing returns `403`. | [Admin VM](../nix/checks/nixos-admin/web_admin.py) |
| Two personal attachments share a key and filename | Each owner reads the matching MD5 and downloads their own bytes. The storage keys differ. Exchanging credentials gives `403` for the item, file GET and HEAD, view URL and replacement request. Both items, files and pending uploads stay unchanged. | [Upload tests](../integration/tests/uploads.rs) |
| Group owner and member | The owner can edit the group and replace a file. A member with item editing rights but no file permission cannot authorize an upload. Changes to a tag in one group leave the item with the same key in the other group unchanged. | [Group browser check](../nix/checks/nixos-web-library/group_navigation.py) |
| Promotion and demotion | With the same key granting access to all groups, promotion allows the new admin to register a file. After demotion the member can download the file through the view URL. The group restricts uploads to admins, so another upload request returns `403`. | [Group API tests](../integration/tests/groups.rs) |
| Removal from a private group | The former member sees `404` for the group. Item reads, file GET and HEAD, view URL and upload authorization return `403`. The owner can still get a download redirect. | [Group API tests](../integration/tests/groups.rs), [member removal](../nix/checks/nixos-web-library/group_navigation.py) |
| Revoked key | The key fails on `/keys/current` and cannot register an upload authorized before revocation. | [Keys](../integration/tests/keys.rs), [upload registration](../integration/tests/uploads.rs) |

The group API test obtains a download redirect before removal and follows
it afterward. RustFS returns the same bytes until the [signed URL
expires](API.md#attachments).

### API contract entries

The [contract inventory](../contracts/data/web-api.json) records source
references and proof state for each case. See the
[API support levels](API.md#support-levels) for the meaning of each state.

## Historical desktop compatibility run

A historical run passed a two-user private-group sync
with a stock Zotero client, migrations 1 through 13, and a compressed attachment.
Desktop support has since been removed, so this run is history and not a gate.

## Current status

The flake registers these checks on x86_64-linux:

- `checks.x86_64-linux.api-contracts`
- `checks.x86_64-linux.backend-only-closure`
- `checks.x86_64-linux.clippy`
- `checks.x86_64-linux.demo`
- `checks.x86_64-linux.formatting`
- `checks.x86_64-linux.integration`
- `checks.x86_64-linux.nixos-admin`
- `checks.x86_64-linux.nixos-backend-boot`
- `checks.x86_64-linux.nixos-exports`
- `checks.x86_64-linux.nixos-install-config`
- `checks.x86_64-linux.nixos-operations`
- `checks.x86_64-linux.nixos-web-library`
- `checks.x86_64-linux.quint`

Structure status:

- repository root has a Cargo workspace, so `cargo clippy` works from the
  repository root;
- Nix expressions live under `nix/`;
- `xotero/src/main.rs` is reduced to bootstrap logic;
- HTTP handlers live under `xotero/src/handlers/`;
- request access, middleware, headers, and path checks live under
  `xotero/src/http/`;
- the bundled schema and the object checks that need no stored state live
  in the `xotero-model` crate, which has no database or HTTP dependency;
- store facade remains in `xotero/src/store/mod.rs`, with each domain in its own
  module.

The standalone Linux release builds the backend, pinned schema, and translation
engine separately. The operations VM starts the backend and exercises its
authenticated HTTP service.

## Remaining release-gate work

For alpha, match the required [API cases](API.md#support-levels) and
[browser journeys](#remaining-browser-journeys) to checks on the same
candidate. Verify role and library isolation, follow the installation guide,
and repeat recovery from a current-format backup. Record unsupported cases
and missing evidence separately. See the [release criteria](ROADMAP.md#alpha-readiness)
for later upgrade and production checks.
