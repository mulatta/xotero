# xotero API

This reference describes xotero's HTTP API for authenticated personal and
private group libraries. xotero targets Zotero Web API v3. Use the
[roadmap](ROADMAP.md) for compatibility and release plans.

## Support levels

The [contract inventory](../contracts/data/web-api.json) records the
expected wire shape and the proof state for each case. A single route can
have several cases.

| State | Meaning |
| --- | --- |
| `covered` | The inventory names a proving integration test or NixOS VM subtest. |
| `partial` | Tests exercise part of the contract. The inventory records the gaps. |
| `pending` | The fixture describes a target that still needs proof. |
| `unsupported` | The inventory records an intentionally unsupported case. |

Routes described below can work while their upstream contract proof remains
partial or pending. Runtime proof for the browser workflows is tracked
separately in the [verified Web Library workflows](TESTING.md#verified-web-library-workflows).

## Authentication

Send a user-owned database key in `Zotero-API-Key` or as an
`Authorization: Bearer <key>` credential on Web API data routes. Recovery
credentials use `Zotero-API-Key`. Matched data routes return `403` for a
missing, invalid or revoked key and `400` for a malformed Bearer credential.
Unmatched paths return `404`. A valid key must grant the operation in the
library named in the URL.
A request to a personal library must name the key owner's user ID. For group
data, effective access depends on the key grants, current membership, and
group role and policy. Revocation takes effect on the next request.

The server stores database key digests and permissions. Browser approval and
self-service management can issue user-owned keys. Optional recovery keys
come from the deployment's `XOTERO_KEYS` manifest. Each `ro:<path>` or
`rw:<path>` entry names a single-line secret file. All entries authorize the
database user named by `XOTERO_RECOVERY_USER_ID`. The server stores only the
credential digest. The user must have a personal library and be enabled.
Reassigning a recovery key prevents it from completing uploads it authorized
under the previous user.

| Request | Current response |
| --- | --- |
| `GET /keys/current` | `200` with `key`, `userID`, `username`, `displayName`, and `access`. Personal permissions include only granted flags. Group grants appear in `access.groups`. |
| `DELETE /keys/current` | Send the database key in `Zotero-API-Key`. `204` revokes that key. |
| `POST /keys/sessions` | `201` with `sessionToken` and `loginURL`. The session starts pending. |
| `GET /keys/sessions/<token>` | `200` with `status` of `pending`, `cancelled`, or `completed`. A completed response includes `apiKey`, `userID`, and `username`. Unknown and expired sessions return `404` and `410`. |
| `GET /login?session=<token>` | Render the consent page for a pending session. The page leaves the session pending. |
| `POST /login` | Approve the session named in the `session` form field. This requires a verified OIDC issuer and subject mapped to an enabled user. A foreign `Origin`, if present, returns `403`. |
| `DELETE /keys/sessions/<token>` | `204` cancels a pending session. |

Session creation, polling, and cancellation use the session flow without an
API key. Put the browser consent route behind OIDC at the trusted reverse
proxy. The proxy must remove caller-supplied `X-Xotero-OIDC-Issuer` and
`X-Xotero-OIDC-Subject` headers and set them from verified claims.

Both `POST /login` and `POST /xotero/web/session` require the immediate
TCP peer to match `XOTERO_TRUSTED_PROXY_IP`. If the setting is absent or
the peer differs, the server rejects login with `403`. Neither a forwarded
address nor the browser's `Origin` grants this authority. Each OIDC header
must occur once and have a nonempty value.

### Read your personal library

Use your deployment's HTTPS URL and a key with personal library access.

```sh
curl --fail-with-body -H "Zotero-API-Key: ${XOTERO_READ_KEY}" \
  "${XOTERO_URL}/keys/current"
```

Set `XOTERO_USER_ID` to the response's `userID`. Fetch the first page as JSON.

```sh
curl --fail-with-body -H "Zotero-API-Key: ${XOTERO_READ_KEY}" \
  "${XOTERO_URL}/users/${XOTERO_USER_ID}/items?format=json"
```

### Browser sessions and administration

| Request | Current response |
| --- | --- |
| `GET /xotero/web/session` | Set the browser binding cookie and return a challenge `csrfToken`. |
| `POST /xotero/web/session` | Exchange the challenge, browser cookie, exact `Origin`, and verified OIDC claims for a server-side session. Send the challenge as `X-Xotero-CSRF`. The response sets a session cookie and returns `userID` and the session's `csrfToken`. A browser has at most one live session: a login revokes the browser's earlier session and its key, whether or not the request carries that session's cookie. |
| `POST /xotero/web/session/logout` | Revoke the session and clear the session cookie. Send both cookies, the exact `Origin`, and the session `X-Xotero-CSRF`. |
| `GET /xotero/me/keys`, `POST /xotero/me/keys`, `DELETE /xotero/me/keys/<id>` | List, issue, or revoke user-owned keys. Creation returns the raw token in `token`. |
| `/xotero/groups` and `/xotero/groups/<id>/…` | Group management under the caller's session and group authority, including membership and ownership. |
| `/xotero/admin/…` | Instance administration of users, identities, keys, and groups. Requires a live instance-admin session. |

Session-authenticated mutations require the configured UI origin and the
session CSRF header. The UI origin defaults to the origin of `XOTERO_PUBLIC_URL`. Regular API keys
authenticate data requests.

`GET /xotero/admin/groups` returns an array of group records. Each record
contains `groupID`, `libraryID`, `ownerUserID`, `version`, `name`, `description`,
`url`, `type`, `libraryReading`, `libraryEditing` and `fileEditing`.
`Total-Results` gives the number of records. These administration responses
carry `Cache-Control: no-store`.

Read `GET /xotero/admin/groups/<id>` before editing a group. Copy its `ETag`
into `If-Match` on `PATCH /xotero/admin/groups/<id>`, including the quotes.
For example, `If-Match: "4"` matches version 4. A bare `4` returns `400`.
A successful update returns `204` with an empty body. Read the group again
to get the new version.

`GET /xotero/web/config` returns the browser's API configuration after login.
The session gateway at `/xotero/web/api/…` supports library GET and HEAD
requests subject to the user's permissions. A request to
`GET /xotero/web/api/keys/current` returns `404` with `Cache-Control: no-store`
and no session cookie in the response. A direct API key request to
`GET /keys/current` returns that key and its grants. A key with only group
access can inspect its grants even if it cannot read the personal library.

Every gateway mutation requires the session cookie, exact Origin and
session CSRF token. The server checks the live session again inside the
write transaction.

Under `/xotero/web/api/users/<id>`, a signed-in user can create personal
items with `POST /items` and edit one with `PATCH /items/<key>` and the
current item version. A personal attachment uses
`POST /items/<key>/file` for upload authorization and registration.

The personal and group gateways accept `DELETE /items?itemKey=<keys>`.
Send the library version in `If-Unmodified-Since-Version` to reject a
stale deletion with 412. Without the header the server checks permissions
and skips the version check. The Web Library host tracks the latest version
from trash listings and successful writes separately for each library.
It supplies that version when available unless the caller sent one.

A successful deletion returns 204 and records the keys in the deletion
feed. A group member needs a write grant and permission to edit the
library. If the batch includes a stored attachment the member cannot
delete, the whole batch fails with 403. The Reader makes an annotation
read-only when its known creator is another member. The server checks
the editor's group permissions for deletion regardless of the creator.

Both gateways also accept `DELETE /items/<key>`. Send the item's current
version in `If-Unmodified-Since-Version`. A missing version returns 428
and a stale one returns 412. Group permissions apply as for batch
deletions. The Web Library uses this route to remove the new parent
when the user undoes PDF metadata retrieval.

The gateway accepts collection writes under both `/xotero/web/api/users/<id>`
and `/xotero/web/api/groups/<id>`. Group writes require current membership,
a write grant and permission under the group's library editing policy.

| Request | Web Library behavior |
| --- | --- |
| `POST /collections` | Create a root collection or a subcollection. To trash or restore a tree, the client sends the parent and child keys with `deleted` set to `1` or `0` and the library version in `If-Unmodified-Since-Version`. |
| `PATCH /collections/<key>` | Send `name` to rename or `parentCollection` to move. The current collection version goes in `If-Unmodified-Since-Version`. An older version returns 412. Root collections use `false` for `parentCollection`. |
| `DELETE /collections?collectionKey=<keys>` | Permanently delete the comma-separated keys. The pinned client omits the optional library version. A stale version returns 412. Success returns 204 and records the removed keys in `GET /deleted`. |

The personal and group gateways accept `PUT` and `DELETE` on
`/settings/tagColors` for the library's ordered tag colors. A group editor
needs the same write access as for a collection. Only the personal gateway
accepts Reader settings. The Reader saves custom themes in
`readerCustomThemes` and the last-read page of an attachment in
`lastPageIndex_u_<itemKey>` for a personal item and
`lastPageIndex_g<groupID>_<itemKey>` for a group item. The group ID is a
positive integer without leading zeros, and the item key is
eight characters from `A-Z` and `0-9`. The Reader stores a group item's page
in the user's personal library. Other setting names return 405.

The client sends the current setting version in `If-Unmodified-Since-Version`
on PUT. Creating the setting accepts a missing version or version zero.
Updating an existing setting requires a version and returns 428 when it is
missing or 412 when it is stale. DELETE ignores the version header.

Both gateways accept `DELETE /tags?tag=<name>` for sessions with
library write permission. Send the current library version in
`If-Unmodified-Since-Version`. A missing header returns 428, a malformed
value returns 400 and a version mismatch returns 412. A successful deletion
returns 204, removes the tag from items in the library and records the tag
name in the deletion feed. When the Web Library deletes the last colored
tag, it first deletes `tagColors`. It uses the library version returned by
that request to delete the tag.

A signed-in group editor can update one item with
`PATCH /xotero/web/api/groups/<id>/items/<key>` and the current item version.
The server checks the live session, group membership, editing policy, and
write grant in the transaction that saves the edit. A missing group item
returns 404, including when the client supplies version zero.
The group gateway also accepts `POST /items` to create items and
`POST /items/<key>/file` for upload authorization and registration, as the
personal gateway does. A group file `PATCH` returns 405, as
`private-group.file.patch.unsupported` records. File requests require the
group's `fileEditing` policy to allow the user:
`members` allows any member with write access, and `admins` allows the owner
and admins. Otherwise the request returns 403 before the server records an
upload.
See `global.web.config` and
`global.web.gateway` in the contract inventory.

### Personal item updates

When enabled, `GET /xotero/web/config` includes the WebSocket address in
`streamingApiUrl`. A disabled server returns an empty string. The WebSocket
at `/xotero/web/stream` requires both browser cookies and the configured UI
Origin. It checks the user’s personal library read permission.

The server sends `connected`. The client sends an empty `createSubscriptions`
request and receives `subscriptionsCreated` with its personal library topic.
The server reports the committed version in a `topicUpdated` event. Clients
use their current version in a `since` read. The server rechecks permission
before sending an update and closes unauthorized subscriptions with code
`4403`.

### Web Library session origins

The Web Library host supplies the public API origin when it boots the client.
Set `services.xotero.publicUrl` to the public HTTPS API address. When the UI
uses another origin, set `services.xotero.webLibraryOrigin` to the UI's HTTPS
origin, including its port if it uses a nondefault port. The corresponding
environment variable is `XOTERO_WEB_LIBRARY_ORIGIN`.

The host requests a challenge and signs in through the trusted identity proxy
at the API origin. It fetches `/xotero/web/config` there and gives the returned
`apiConfig` to the client. The client and host must use `credentials: "include"`
for requests to the separate API, including templates. Session writes send the
CSRF token to the API. Pagination, `self`, `up` and `enclosure` links use the
API address. Credentialed CORS applies to the session, config and Web Library API
paths for the configured UI origin. The same origin can read the group ETag
with `GET /xotero/groups/<id>` and use it in `If-Match` when the owner sends
`DELETE /xotero/groups/<id>/members/<userId>` with the session CSRF token.

The session and browser cookies are host-only, Secure and HttpOnly. The default
deployment uses SameSite=Lax. The separate-origin configuration uses
SameSite=None. Browsers that block third-party cookies may still block a
deployment across different sites. Two HTTPS hosts under the same registrable
domain support separate origins while keeping cookies in a same-site context.

### Web Library links

`links.alternate` gives the HTML view of a record. Its `type` is `text/html`
and its `href` uses the configured UI origin. If `webLibraryOrigin` is unset,
the server takes the scheme, host and port from `publicUrl`. The request's
`Host` and `Origin` headers do not set the link destination.

For example, a browser using separate hosts can receive these links for a
personal item.

```json
{
  "self": {
    "href": "https://api.example.test/xotero/web/api/users/101/items/PRVREAD2",
    "type": "application/json"
  },
  "alternate": {
    "href": "https://library.example.test/library/users/101/items/PRVREAD2",
    "type": "text/html"
  }
}
```

The library path is `/library/users/<userId>` or `/library/groups/<groupId>`.
Group records link to the group library. Full item, collection and saved
search responses include `library.links.alternate`. A saved search has no
separate HTML view. The other records add these paths to the library path.

| Record | Path |
| --- | --- |
| Item | `/items/<key>` |
| Trashed item | `/trash/items/<key>` |
| Item in a Publications response | `/publications/items/<key>` |
| Annotation | `/items/<attachmentKey>/annotations/<key>` |
| Collection | `/collections/<key>` |
| Tag | `/tags?tag=<form-encoded name>` |

The Web Library host translates these paths to client routes after sign-in.
It checks the personal library ID against the signed-in account before
loading the client. Opening a link grants no permissions. If the group
settings request returns `403`, the packaged client shows an access
message and a link to the personal library. An item's `data.url` still
identifies the source described by the item.

The pinned Web Library identifies related items by the URI
`http://zotero.org/users/<userId>/items/<key>` or
`http://zotero.org/groups/<groupId>/items/<key>` in `data.relations`.
It stores each end of a related pair under `dc:relation`. Rewriting that
identifier to the Web Library host would break the client's lookup.
Use `links.alternate` to open the hosted page.

## Public metadata and group discovery

- `GET /schema` returns the pinned schema. `/itemTypes`, `/itemFields`,
  `/creatorFields`, `/itemTypeFields`, `/itemTypeCreatorTypes`, and
  `/items/new` derive names and templates from that schema. These routes
  accept requests without credentials or with a valid key. Metadata
  responses carry `Zotero-Schema-Version`.
- `GET /users/<id>/groups` returns visible group metadata or a
  `{groupID: version}` map with `format=versions`. Visibility intersects
  membership and the requesting key's grants. A user with no visible
  memberships receives an empty array or an empty map.
- `GET /groups/<id>` returns a visible group's metadata with
  `Last-Modified-Version`. `HEAD` returns the headers without a body.
  An unavailable group returns `404`. Group list fixtures exercise sorting,
  pagination and membership removal.

## Responses common to every request

A route that uses the database can return `503` or `500` in place of its
documented response. File registration and a PDF delta `PATCH` can also
return `408`. These three responses have an empty body.

| Status | When | `Retry-After` | Safe to retry |
| --- | --- | --- | --- |
| `503` | The server could not get a database connection in time: every connection stayed in use, or PostgreSQL did not accept a new one. Or PostgreSQL canceled a database statement, because it passed the statement or lock timeout, an operator canceled it, or it ended a deadlock between concurrent requests. | Yes, in whole seconds. | Yes, after the `Retry-After` delay. The request did not apply. A repeated file registration or PDF delta `PATCH` can return `400`; see below. |
| `503` | Request bodies already held the server's buffering budget for two seconds. | Yes, in whole seconds. | Yes, after the `Retry-After` delay. The request did not apply. |
| `408` | File registration or a PDF delta `PATCH` passed the server's upload deadline. | No. | Yes, after you authorize the file again. |
| `500` | Any other internal error, such as a failed database query. | No. | Repeat a read. Read the library version before you repeat a library write. |

A write that returns `500` can have applied. A repeat of a write that sends
`If-Unmodified-Since-Version` returns `412` when the earlier attempt changed
the library. After a registration applied, authorizing the same file again
returns `412` with `If-Match` and the replaced MD5, or `200` with
`{"exists":1}` with `If-None-Match: *`.

File registration and a PDF delta `PATCH` claim the `uploadKey` before they
copy or store the object. After that claim, a repeat with the same `uploadKey`
returns `400`, also after a `408`, `500`, or `503`. Authorize the file again
to get a new `uploadKey`.

[Item exports](#item-exports) return their own `503` with a JSON body when
the translator is busy or unavailable. The `/xotero/web/stream` WebSocket
handshake returns `503` without `Retry-After` for any database failure or
delay. A group list request with `start` above 1000 returns an empty `503`
without `Retry-After`.

## Data requests and versions

In the following routes, `<prefix>` means `/users/<userID>` or
`/groups/<groupID>`. Send JSON for data writes, or URL-encoded forms for file
authorization and registration. Buffered request bodies can use
`Content-Encoding: gzip` or identity encoding.

Each library has a monotonic version counter. A mutation that changes library
data bumps it and stamps affected objects. A listing with `since=<v>` selects
objects whose version exceeds `v`. A version listing with no changes returns
`200` and an empty map. A full-text item read reports the full-text row's
version.

A listing of items, collections, searches, settings or tags returns `304` with
`Last-Modified-Version` and no body when the request carries
`If-Modified-Since-Version` and the library version is not greater than it.
This holds in every format and in My Publications. The check runs before query
parameters are parsed. A missing or non-integer header never returns `304`,
and `since` alone never returns `304` on these routes. Single-object reads
ignore the header.

The library version is optional for object batches (POST, PATCH and DELETE)
and bulk settings (POST and DELETE). Tag deletion and full-text POST require
`If-Unmodified-Since-Version`. On these two routes a missing header returns
`428` and a value that cannot be parsed as a signed 64-bit integer returns
`400`. Neither response includes `Last-Modified-Version`. A version mismatch
returns `412` with the current library version in `Last-Modified-Version`.
File authorization uses an MD5 precondition as described in
[Attachments](#attachments).

### Reads

| Request | Current response |
| --- | --- |
| `GET <prefix>/settings` | `200` with a map from each setting name to its `value` and `version`. With `since=<v>`, only settings newer than `v` appear. An empty result is `{}`. |
| `GET <prefix>/deleted?since=<v>` | `200` with string arrays for `collections`, `searches`, `items`, `settings`, and `tags`. |

Omitting `since` on a settings list, leaving it empty or setting it to `0`
returns all settings. A nonnumeric value or multiple nonempty values return
`400` without a version header. A matching conditional header takes precedence.

Individual item, collection and search routes accept GET and HEAD under either
library prefix. They use the object's version. Individual settings accept GET,
HEAD, PUT and DELETE. PUT on an existing setting requires its current version.
A missing version returns `428` and a stale version returns `412`. DELETE
accepts a request without a version precondition.

### Single-object writes

With a writable API key, use `<prefix>/{items,collections,searches}/<key>`.
`PUT` replaces the object's data. `PATCH` preserves omitted fields.
Both accept a JSON object. For an existing object, supply its version in
`If-Unmodified-Since-Version` or the JSON `version`. If both are present,
they must agree. `DELETE` requires the header.

A missing required version returns `428`. A version older than the object
returns `412` with the object's current version. A missing object can be
created with an unconditional PUT or with a PUT or PATCH at version zero.
A positive version for a missing object returns `412`.

A changed write returns `204` and the new library version. When the submitted
data matches the stored object, the object keeps its version. The library
counter advances and the response reports the previous library version.
Deleting an item removes its eligible child notes, attachments and annotations.
Deleting a collection removes its subcollections and updates surviving items'
collection lists. All deletions in the transaction share one version in the
deletion feed. A denied descendant note or stored-file deletion returns
`403` and rolls back the transaction. Bulk deletion uses the same rules.

### Bulk writes

| Request | Current response |
| --- | --- |
| `POST` or `PATCH <prefix>/{collections,searches,items}` | `200` with batch results. The request is an array of objects. For an existing key, supplied top-level fields replace stored values and omitted fields stay intact. A keyless new object gets a generated key. |
| `DELETE <prefix>/{collections,searches,items}?{objectKey}=k1,k2` | `204`. Use `collectionKey`, `searchKey`, or `itemKey`. |
| `DELETE <prefix>/tags?tag=t1 \|\| t2` | `204`. Only `  \|\|  ` with a space on each side separates names, and `\\|\|` stands for a literal `\|\|` in a name. `tags` is accepted in place of `tag`. Tag names appear as strings in the deletion feed. |
| `POST <prefix>/settings` | `204`. Send a mapping from setting name to `{"value": ...}`. |
| `DELETE <prefix>/settings?settingKey=k1,k2` | `204`. |

For an object POST or PATCH, a library version older than the current one
rejects the request with `412`. A malformed version header returns `400`.
Without the header, a keyed entry needs a JSON `version`. To create a new
object with a chosen key, use version zero. Omitting both the key and version
lets the server assign a key. An empty batch returns `200` and the current
library version.

A collection's `parentCollection` is a collection key, `false`, or `null`.
These rules apply to bulk writes, single-object writes and the browser gateway
in both library scopes. Another value returns `400`. A key that names no
collection in the library returns `409` with the message
`Parent collection <key> not found` and `data.collection` set to the key. A bulk
entry sees the collections that earlier entries of the same request wrote, so
a batch that lists a parent before its child succeeds, and a child listed
before its parent fails. A new collection that names itself as parent fails
with `409`, because it does not exist yet. Moving an existing collection into
itself returns `400`. Moving a collection into one of its own descendants first
moves that descendant to the top, at the version of the write. A write that
leaves the stored parent unchanged does not check the parent again. In a bulk
write, a refused entry fails alone, and the other entries proceed.

An object bulk DELETE without `If-Unmodified-Since-Version` deletes the listed
keys and returns `204` with the new library version. A supplied version older
than the current one returns `412` with the current library version, and a
malformed version header returns `400`.

Bulk settings POST and DELETE accept an optional `If-Unmodified-Since-Version`
header. A supplied version must match the current library version. A mismatch
returns `412`, and a malformed header returns `400`. A successful write returns
`Last-Modified-Version` with the resulting library version.

Setting writes accept the names and values that the Zotero dataserver accepts.
The rules apply to single PUT, bulk POST and the browser gateway. A refused
write returns `400` with an `error` message and stores nothing. In a bulk POST,
one refused entry refuses the whole request. Each bulk entry must be an object
with a non-null `value`.

| Setting name | Accepted value |
| --- | --- |
| `tagColors`, `readerCustomThemes` | A non-empty array. |
| `feeds` | An object. |
| `autoRenameFiles` | A boolean. |
| `attachmentRenameTemplate`, `autoRenameFilesFileTypes` | A non-empty string. |
| `lastPageIndex_u_<itemKey>`, `lastPageIndex_g<groupID>_<itemKey>` | An integer, a non-empty string, or a decimal from 0 to 100 with at most one decimal place. |
| `lastRead_g<groupID>_<itemKey>` | An integer. |
| `lastReadAloudPosition_u_<itemKey>`, `lastReadAloudPosition_g<groupID>_<itemKey>` | An object. |

An item key is eight characters from `A-Z` and `0-9`, and a group ID is one or
more digits. A string value can have at most 30000 characters. Any other value
can have at most 30000 characters after PHP `json_encode`, which writes `/` as
two characters and each non-ASCII UTF-16 unit as six. Group libraries refuse
`lastPageIndex_*` and `lastRead_*` settings. Settings stored before these rules
existed stay readable as they are. Deleting an attachment other than a linked
URL, alone or with its parent, removes its page setting without a deletion
entry or a library version change: the owner's `lastPageIndex_u_<itemKey>`
for a personal attachment, and `lastPageIndex_g<groupID>_<itemKey>` from every
current group member's personal library for a group attachment.

An HTTP 200 object batch reports an outcome for each submitted index.
`successful` contains the saved object in the envelope a read returns:
`key`, `version`, `library`, `links`, and `data`, and `meta` for items and
collections. An item's or collection's `meta` counts its children right after
that entry is written, so a later entry in the same batch does not change it.
The example shortens each saved object to its key, version, and data.
`success` repeats the key for older clients. `unchanged` contains keys. Each
`failed` entry contains a code and a message. One input can fail while
another in the same batch is stored.

```json
{
  "successful": {"0": {"key": "BQQK2222", "version": 8, "data": {"key": "BQQK2222", "version": 8, "itemType": "book"}}},
  "success": {"0": "BQQK2222"},
  "unchanged": {"1": "SAME2222"},
  "failed": {"2": {"key": "LATE2222", "code": 412, "message": "Object has been modified since specified version"}}
}
```

A successful or unchanged entry advances the library version. An unchanged
object keeps its own version. A failed entry consumes no version. The
`Last-Modified-Version` response header carries the final library version.
A rejected library or key grant prevents the entire batch. A key without
write access receives a plain-text `403` with the body `Write access denied`.
In a writable group library, an attachment that requires a missing file-edit
grant receives a per-entry 403 and other eligible entries can succeed.

### Item types and attachment modes

Use an `itemType` name from `/schema` when creating an item or replacing
one with `PUT`. Use `webpage` for a web page. A partial update of an
existing item can omit the type. An unknown name, a number or an explicit
`null` returns `400`.

Creating or replacing an attachment also requires `linkMode`. xotero
accepts `imported_file`, `imported_url`, `linked_file`, `linked_url` and
`embedded_image` in any letter case. It uses the lowercase mode for group
file permissions and storage. A partial update can omit the mode if
the item already has one. Changing the mode of an existing attachment
returns `400` and leaves the item and its file intact.

Changing `itemType` returns `400` if the new type cannot have the existing
children. For example, a note with an embedded image cannot become a URL
attachment. A change from `attachment` to a regular type removes the file
registration. Switching back does not restore the file. In a group,
these changes to stored files require permission to edit files.

A batch reports these errors in `failed` for each invalid entry. Other
entries can succeed.

### Item dates and collections

Item writes, single and batch, stamp dates with the time the write
transaction started, in UTC seconds such as `2024-03-02T00:00:00Z`. Every
entry of one batch gets the same time. A new item without `dateAdded` gets
it. An item without a supplied `dateModified` gets it when any field other
than `collections`, `inPublications`, or `relations` changed. A PUT that
leaves out `dateAdded` keeps the stored value.

Supply `dateAdded` and `dateModified` as UTC `YYYY-MM-DD hh:mm:ss` or
as an ISO 8601 timestamp with whole seconds and a zone such as `Z`,
`-0400` or `+09:00`. xotero converts the timestamp to UTC before comparing
or storing it. An invalid timestamp, including an empty string or `null`,
returns `400` for that item. The free-form bibliographic `date` field is
independent of these timestamps.

A write that supplies both a parent key and a nonempty `collections` array
fails with `400` and `Child items cannot be assigned to collections`. In a
batch, only that entry fails. An empty array is valid. A child item has
no `collections` field in the response.

On a PATCH or a batch update of a child note or attachment, a nonempty
`collections` array makes the item top-level if `parentItem` is absent,
`null`, or `false`. The response then includes the collections and omits
`parentItem`. Annotations and embedded images must keep a parent.
See the [item validation rules](UPSTREAM.md#item-write-validation).

Item reads and write responses carry `tags` and `relations`, and
top-level items also `collections`, empty when unset. An embedded image
attachment carries none of the three, and the Publications routes leave
them and the dates out.

In an item's `tags` array, omitting `type` and sending `"type": 0` both
mean a manual tag. Responses omit the manual type and keep `"type": 1`
for automatic tags. Switching between the two manual spellings leaves
the item version and `dateModified` intact. The library version still
advances. Tag listings report both types in `meta.type`.

### Images in notes

An image pasted into a note is a separate attachment with
`linkMode: "embedded_image"`. Supply an `image/` content type and a
`parentItem` in the same library. The parent can be a regular item or a
note, including a child note. A missing parent key, a self-reference or
a change of parent returns `400`. A parent that does not exist in this
library, an attachment or an annotation causes a `409` conflict. A
failed batch entry identifies that key in `data.parentItem`.

Upload the image through the [attachment routes](#attachments). The note
HTML references its key in `data-attachment-key`. Deleting the note
deletes its images and requires permission to delete the attached files.

The notes grant governs access to the note and its children list. A
caller with file access who knows an image key can still download that
image without the notes grant. A caller without file access sees no
`links.enclosure` and gets `403` on the file route.

## Full-text sync

Use `/users/<userID>` for a personal library and `/groups/<groupID>` for a group
library as `<prefix>`. These endpoints require library access. For a personal
library, the key must belong to the enabled user. For a group library, the key's
user must be a member with a group library grant. Both writes also require write
access. A group write must satisfy the group's library editing policy. These
endpoints use library permissions independently of file permissions. The server
returns `403` when the key lacks the required access.

| Request | Successful response |
|---|---|
| `GET <prefix>/fulltext/index` | `200` with `{"status":"indexed"}` and no `Last-Modified-Version` header. The status is constant, including for an empty library. |
| `GET <prefix>/fulltext?format=versions&since=<v>` | `200` with a map from item keys to full-text row versions greater than `since`. The cursor defaults to `0`. An empty result is `{}`. `Last-Modified-Version` gives the current library version. |
| `GET <prefix>/items/<key>/fulltext` | `200` with `content` and the nonzero counters. `Last-Modified-Version` gives the full-text row version, which matches the entry in the versions map. |
| `PUT <prefix>/items/<key>/fulltext` | `204` with an empty body and the new version in `Last-Modified-Version`. |
| `POST <prefix>/fulltext` | `200` with a report keyed by input index. `Last-Modified-Version` gives the library version after the batch. |

The versions map includes only keys that still identify attachments. The
versions request returns `200` even when the cursor is at the current library
version. The item GET returns `404` when the item is missing, is not an
attachment, has `linkMode: "linked_url"`, or has no stored full text. The response
omits each of `indexedChars`, `totalChars`, `indexedPages`, and `totalPages`
whose value is zero.

Both writes accept `Content-Type: application/json` or
`Content-Type: application/json; charset=UTF-8`. Send plain JSON or gzip it and
set `Content-Encoding: gzip`. The request body and the decoded body each have a
256 MiB limit. The four counters are optional and default to zero, including when
a write replaces existing text. The server stores integers. It truncates
fractional numbers toward zero, parses numeric strings, and converts `true`,
nonempty arrays, and objects to `1`. It converts `false`, `null`, empty arrays,
and nonnumeric strings to `0`. Both writes strip ASCII control characters from
content before storage, except for tabs and line feeds.

### Write one item's full text

Send a JSON object with `content` and any counters. `content` accepts strings,
including an empty string, numbers, and booleans. The server converts numbers to
strings, `true` to `"1"`, and `false` to `""`. For an eligible attachment, an
unsupported content type, malformed JSON, or missing, null, array, or object
`content` returns `400`.

PUT returns `404` for a missing item, a non-attachment, or a linked URL
attachment. PUT ignores `If-Unmodified-Since-Version`. Every successful PUT
advances the library version by one and assigns that version to the full-text
row, including when the submitted text matches the stored text.

### Write a batch of full text

Send a JSON array of up to 10 entries. Each entry has an attachment `key` and
can include `content` and the counters. The server accepts linked URL attachments
in the batch and includes their full-text versions in the versions map. The item
GET and PUT return `404` for those attachments. A version entry for a linked
URL therefore does not guarantee that the item endpoint can return its text.

Set `If-Unmodified-Since-Version` to the current library version. A missing
header returns `428` and a malformed value returns `400`. A version mismatch
returns `412` with the current library version in `Last-Modified-Version`.
An unsupported content type or a body that is not a JSON array returns
`400`. A batch with more than 10 entries returns `413`.

The report uses zero-based input indexes as JSON object keys. Each stored entry
appears in `successful` as an object with `key`, and in `success` as the key
string. `unchanged` is always empty. Each rejected entry appears in `failed`
with a numeric `code` and a `message`. The report includes the supplied `key`
and omits it for a missing key, a JSON null, or an empty string.

```json
{
  "successful": {"0": {"key": "ATTACH22"}},
  "success": {"0": "ATTACH22"},
  "unchanged": {},
  "failed": {"1": {"code": 400, "message": "Item key not provided"}}
}
```

The batch converts absent, null, and `false` content to `""`, converts `true`
to `"1"`, and converts numbers and arrays to strings. Arrays become `"Array"`.
An object supplied as content produces a per-entry failure with code `400`.

Each successful entry advances the library version by one and gets its own
version in input order. Failed entries leave the version unchanged. An empty
batch or a batch with only per-entry failures returns the current version
without advancing it.

## Attachments

With an API key, upload a file in three requests.

1. Authorize with `POST <prefix>/items/<key>/file`. Send the form fields
   `md5`, `filename`, `filesize`, and `mtime` in milliseconds. For a
   compressed upload, send `zipMD5` and `zipFilename` together. Use
   `If-None-Match: *` for a new file or `If-Match: <old-md5>` for a
   replacement. A missing precondition returns `428`. A changed file
   returns `412`. An already present file can return `200` with
   `{"exists":1}`. Otherwise `200` includes the storage `url`, a
   `multipart/form-data` `contentType`, `prefix`, `suffix`, and `uploadKey`.
   For a compressed upload, `filesize` is the ZIP size.
2. POST `prefix`, the file bytes, and `suffix` to `url` with the returned
   content type. The signed form expires after five minutes and permits one
   object key and the declared size. Storage returns `201`.
3. Register with `POST <prefix>/items/<key>/file` and form field
   `upload=<uploadKey>`. The server copies the uploaded object, checks its
   size and MD5, and rechecks the authorization and stored precondition.
   Success returns `204` with `Last-Modified-Version`. The attachment data
   records the original `md5` and `mtime`.

A Web Library session can upload a file to a personal or group library at
`POST /xotero/web/api/users/<id>/items/<key>/file` or
`POST /xotero/web/api/groups/<id>/items/<key>/file`. Send the same authorization
form and file precondition, the session cookies, the configured UI origin and
`X-Xotero-CSRF`. The response and the storage POST are the same as for an API
key. Keep session cookies and the CSRF header on the API origin.

For a new compressed file, send exactly one `If-None-Match: *` header
and omit `If-Match`. A session cannot use a ZIP to replace a file.
Supply the original file digest in `md5` and the ZIP digest in `zipMD5`.
The server verifies the ZIP size and digest. It stores the supplied
original digest without unpacking the archive.

Register the file at the same API path with `upload=<uploadKey>` using the
session that authorized it. The server copies the uploaded object, checks its
size and MD5, and rechecks file write access and the original precondition.
Registration returns 204 with `Last-Modified-Version`. Logging out before
registration makes the session request return 401.

To save an edit to an existing uncompressed personal PDF, authorize the new
size and MD5 with the same filename. Use the current file MD5 as `If-Match`
for both authorization and the subsequent
`PATCH /xotero/web/api/users/<id>/items/<key>/file?upload=<uploadKey>&algorithm=xdelta`.
Send the binary patch with the authorizing session and CSRF token. The body
can have no Content-Type or use `application/octet-stream`. The patch limit is
8 MiB. The existing and reconstructed PDFs each have a 32 MiB limit. The
configured upload size limit also applies to all three. A successful PATCH
registers the reconstructed PDF and returns 204 with `Last-Modified-Version`.
A missing file precondition returns 428, and a stale MD5 returns 412.

`GET <prefix>/items/<key>/file` and `HEAD` on the same path return `302`
with `Location`, `Zotero-File-MD5`, `Zotero-File-Modification-Time` and
`Zotero-File-Size`. The `Zotero-File-Compressed` header is `Yes` or `No`.
Both redirects omit `Last-Modified-Version` and have an empty body.
Follow the short-lived URL with the same method. GET downloads the bytes.
HEAD returns `200` with `Content-Type`, `Content-Length` and no body.
RustFS rejects a change of method with `403`. A missing file returns `404`.

`GET <prefix>/items/<key>/file/view/url` returns the signed GET URL as
`200 text/plain` with `Cache-Control: no-store`. Both routes check the
current file grant before issuing a URL. Revoking the grant prevents
issuance of another URL. A URL already issued remains valid until expiry.
GET requests for the same stored object and media type return the same URL
while at least 120 seconds of its life remain, unless the signing TTL is 120
seconds or less. Storage answers the URL with
`Cache-Control: private, max-age=<TTL>`, so a browser may keep the bytes. See
[ADR 0005](adr/0005-reused-signed-downloads.md).

Send storage requests without API or session credentials.
A satisfiable byte range on GET returns `206`
with `Content-Range`. An unsatisfiable range returns `416` with an XML
`InvalidRange` error. Storage serves compressed uploads as `application/zip`.
For other uploads it uses the attachment's media type, with
`application/octet-stream` as the fallback for a missing or invalid type.

Serve signed downloads from a dedicated storage origin. A browser can
render an uploaded HTML or SVG document with the storage origin's
permissions. Keep the API and the Web Library on separate origins from
that content.

Configure the bucket's CORS rule with the Web Library origin in `AllowedOrigins`,
`GET` and `POST` in `AllowedMethods`, `Range` and `Content-Type` in
`AllowedHeaders`, and
`Content-Range` in `ExposeHeaders`. Use a storage endpoint reachable by
the browser over HTTPS. The signed URL includes the storage host.

## Listings

### Listings verified by the integration tests

The `integration/tests/history.rs` tests
`personal_listings_match_the_22a_fixtures` and
`private_group_listings_match_the_22a_fixtures` seed
`contracts/data/listing-seed.json` into a user and a group library,
then replay each Task 22a fixture and page every listing to its end. See
`personal.items.json` and `private-group.items.json` for authenticated item
list examples.

For a personal library, `/users/<id>/publications/items` includes published
children. `/users/<id>/publications/items/top` lists only published
top-level items. Web Library uses JSON to display the list and `format=keys`
to locate a selected item. `/users/<id>/publications/items/tags` returns
tags for visible published items. The corresponding group routes return
`404` with the plain-text body `Not found` and no `Last-Modified-Version`.

Routes, under `/users/<id>` and `/groups/<id>`: `/items`, `/items/top`,
`/items/trash`, `/items/<key>/children`, `/collections/<key>/items`,
`/collections/<key>/items/top`,
`/collections`, `/collections/top`, `/searches`.

- Listings accept `format=json` (default), `keys` or `versions`. Item listings
  also accept `biblatex`, `bibtex`, `bookmarks`, `coins`, `csljson`, `csv`,
  `endnote_xml`, `mods`, `rdf_bibliontology`, `rdf_dc`, `rdf_zotero`, `refer`,
  `refworks_tagged`, `ris`, `tei` and `wikipedia`. Unsupported formats,
  including `atom` and `evernote`, return `400`
  `{"error":"Unsupported API combination"}`.
- `sort` must be a dataserver sort field for the route, and `direction` must
  be `asc` or `desc`; otherwise the same `400`. Without `direction`, date
  fields sort descending and other fields ascending. Ties order by object
  version, then key, in the same direction.
- For group items, `sort=addedBy` uses the display name in
  `meta.createdByUser.name`. Items without a known creator come last in
  ascending order and first in descending order. Personal libraries and
  groups with no known creators use `dateAdded` instead. The default
  direction for `addedBy` remains ascending in both cases.
- For item `sort=title`, cases use `caseName`, email uses `subject`, and
  statutes use `nameOfAct`. A note without a title uses the first line of its
  text, capped at 79 UTF-8 bytes. For an untitled letter, the sort key uses
  the authors' surnames when present, the label `Letter` or `Letter to` and
  the recipients' surnames, and the date when present. An untitled interview
  uses the interviewees' surnames, `Interview` or `Interview by` and the
  interviewers' surnames, and the date, with the same omissions. These are
  sort keys only; sorting does not write a title back to the item.
- For `sort=date`, cases use `dateDecided`, patents use `issueDate`, and
  statutes use `dateEnacted`. Other item types use `date`. Dates written
  as `YYYY-MM` or `YYYY-MM-DD` sort by month or day within the year.
  A year alone precedes its months in ascending order. Free-form dates
  use the first four-digit year. Items without a year sort first in
  ascending order and last in descending order.
- `limit` defaults to 25 (max 100) for `json`. `keys` and `versions` are
  unlimited unless `limit` is given. With an `itemKey` selection the page size
  is fixed at 100 for all three formats. `start` offsets the page. `since` keeps
  objects whose version is greater.
- Successful listings carry `Last-Modified-Version` and `Total-Results`, the
  full match count.
- `Link` lists non-default parameters in name order. Repeated `tag` parameters
  remain separate so following a page link preserves the intersection.
  `first` and `last` appear only when they differ from the requested page.
  Item, collection and search listings use this header for pagination only.
  Single-page listings of these objects have no `Link`. The JSON body carries
  [Web Library links](#web-library-links).
- `keys` is `text/plain`, one key per line with a trailing newline.
  `versions` is a `{key: version}` object.
- `/items` excludes trashed items in every format unless `includeTrashed` is
  set. `/items/trash` lists only trashed items.
- On `/items`, `itemKey` limits the listing to the given keys in `json`,
  `keys`, and `versions`. Selected JSON items use the normal item envelope.
  `Total-Results` counts all matches, and `Link` carries pagination links
  when another page exists. The page size is 100 even if the request supplies
  a different `limit`. Use `includeTrashed=1` to include selected items
  in the trash.
- On `/collections` and `/searches`, `collectionKey` and `searchKey` limit
  the listing to the given keys in `json`, `keys`, and `versions`.
- `itemKey=` or a list containing only invalid keys returns `Total-Results: 0`
  on `/items`. Upstream Zotero drops the key filter when no valid keys remain
  and lists items subject to the other filters and a page size of 100.
  For `sort=itemKeyList`, xotero returns `400` if no valid keys remain.
- Use `sort=collectionKeyList` with `collectionKey` and `sort=searchKeyList`
  with `searchKey` to follow the supplied key order. The listing applies
  `direction`, `start`, and `limit` after matching existing keys. Omit the key
  parameter or supply an empty list and the request returns `400`.
- `json` entries are dataserver envelopes:
  - item: `{key, version, library, links, meta, data}`. `links.self`, and
    `links.up` for a child. `meta` holds `creatorSummary` and `parsedDate` for
    regular items, and `numChildren` for regular items, notes and PDF
    attachments. A registered personal or group attachment includes `links.enclosure`
    when the caller can read files. Its `href` points to
    `<prefix>/items/<key>/file`. It includes `type` when `contentType` is a
    nonempty string. Uncompressed files also include the byte length and,
    when present, the stored filename.
  - collection: the same, with `links.up` for a subcollection and `meta`
    `{numCollections, numItems}`.
  - search: `{key, version, library, links, data}` with no `meta`.
  - `library` contains `type`, `id`, `name` and `links.alternate`. The name is
    the user's display name or the group name.

### Group item authors

Group item details, JSON listings and successful batch entries include
`meta.createdByUser` when the creator is known. They include
`meta.lastModifiedByUser` when the last editor is known and differs from
the creator. If the creator is unknown, an edit adds only the editor.
Personal items omit both fields.

Each user has a numeric `id`, a `username`, a display `name` and a
[Web Library link](#web-library-links) at `links.alternate`.
Changing only `collections`, `inPublications` or `relations` preserves the
last editor. Recreating a deleted key in the same group keeps its known
creator and records the user who recreated it as the editor.

### Item exports

Enable the local translator with `services.xotero.translationServer.enable`.
Exports use the item listing's access rules, filters, and pagination.
A successful nonempty export includes the format's `Content-Type` and a
`Content-Disposition` attachment header. An empty export returns an empty
`text/plain` body.

xotero admits up to two export requests per server process. It returns
`503` immediately when both slots are in use or the translator is disabled.
The JSON body sent to the translator is limited to 32 MiB. xotero returns
`413` if the body exceeds that limit. The translator's response body has a
separate 32 MiB limit. xotero returns `503` if the translator is unreachable,
returns an invalid or oversized response, or misses the 30-second HTTP
deadline. The deadline covers the translator HTTP request through receipt
of the response body.

### Preferred attachment

Item details and JSON listings can include `links.attachment` on a regular
item. Its `href` points to the child item on this API server and its `type`
is `application/json`. The link includes `attachmentType` when the child has
a content type and `attachmentSize` when an uncompressed file has a positive
size in bytes.

Only direct stored attachments outside Trash qualify. PDFs take priority.
Within each group, an attachment with the parent's URL comes first, then
one with another URL, then one without a URL. The comparison uses the item
sort collation. The oldest `dateAdded` wins within each rank. The item key
breaks ties.

Publications requests consider only published children. If the selected
child has no registered file or the caller cannot read files, the parent
has no attachment link. Batch write reports omit this link.

### Legacy batch reads

A key-only JSON request on `/items/top` returns `{key, version, data}` entries.
A downloadable attachment in either library also includes `links.enclosure`.
A key-only JSON request on `/collections` or `/searches` returns the same
three-field shape. Adding `q`, `since`, `sort`, `order`, `direction`, `limit`,
or `start` to a `collectionKey` or `searchKey` request returns the listing
envelope with those parameters applied.

## Query filters

Item listings accept `q` and `qmode` for search, `itemType` and `tag` for
filtering, and the paging and sorting parameters above. Use `||` for
alternatives and a leading `-` to exclude an item type. Repeat `tag` to
require a match for each tag parameter. Within one `tag` value, `||` separates
alternatives only when whitespace surrounds it, so `a||b` names one tag. A
leading `-` excludes items that carry any named tag. A leading `\-` names a tag
that starts with a hyphen, and `\||` stands for a literal `||` in a tag name.
The pinned dataserver keeps that backslash in the name it looks up. See
[UPSTREAM.md](UPSTREAM.md). The same rules apply to `itemTag` on tag listings.
Listings exclude trashed items unless the request includes `includeTrashed=1`.
The default `titleCreatorYear` mode searches titles, creators, and dates. When
the reader has notes access, this search also matches the first-line title of a
note.
Item listings and item-scoped tag listings use the same case-insensitive search.
`qmode=everything` also searches stored full text.

Item listings include `/items/top` for items without a parent and `/items/trash`
for trashed items. `/items/<key>/children` lists direct children. Regular items
can have child notes and attachments. Notes can have child attachments. PDF,
EPUB and HTML attachments can have child annotations. A linked URL or an
attachment with an unsupported content type returns 400. A missing parent
returns 404. A key without note access also receives 404 for a note parent,
matching xotero's single-item read. Upstream allows that key to list the
note's attachments.

`/collections/top` lists collections without a parent collection. It accepts
the `/collections` parameters, and a `collectionKey` selection returns only
the selected top-level collections.

Collection listings use `/collections/<key>/items` and
`/collections/<key>/items/top`. These routes accept the item search, filter,
sort and pagination parameters. The top listing also supports `format=versions`
and `itemKey`.

The library `/tags` endpoint returns 25 rows by default and accepts `start`
and `limit` up to 100 rows per page. The default sort is `dateModified`
descending. Each row contains the tag name, a self link, its type and
`meta.numItems`. The library listing also returns the count as `numItems`
for existing clients. On item and collection tag listings, the count uses only
visible items that match the filters. `Total-Results` counts matched tags
before pagination. Follow the response's `Link` header for another page.

## Historical sync evidence

The original desktop sync runs established wire details retained by the
backend, including gzip JSON writes, full canonical objects in bulk write
results, and the attachment redirect. They also exposed JSON field-order
requirements. xotero emits `linkMode` before dependent attachment fields and
`annotationType` before dependent annotation fields. The server validates
object keys as eight characters from `23456789ABCDEFGHIJKLMNPQRSTUVWXYZ`.

See [testing](TESTING.md#historical-desktop-compatibility-run) for the
historical run and [ADR 0002](adr/0002-web-library-client.md) for the current
client policy.
