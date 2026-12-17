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

Every request carries its credential in a header. No cookie is a
credential: the one cookie xotero sets, `xotero_device`, only marks a
browser that has signed in for the [login lock](#login-lock). It checks each credential in PostgreSQL on every request, so a
revoked key, an ended session or a disabled account is refused on the next
request.

| Credential | Shape | Source |
| --- | --- | --- |
| Access token of a login session | `xoa` and 64 lowercase hexadecimal characters | [Login](#login-sessions) |
| API key | 64 lowercase hexadecimal characters | [`POST /xotero/me/keys`](#api-keys) or the [account page](#account-page) |
| Recovery key | A single-line token that the deployer chooses | The deployment's [recovery manifest](#recovery-keys) |

Send an access token or an API key as `Authorization: Bearer <credential>`
or in `Zotero-API-Key`. When a request has a nonempty `Zotero-API-Key`,
xotero reads that header and ignores `Authorization`. xotero tells an access
token from a key by the `xoa` prefix. A recovery key works in
`Zotero-API-Key` only.

| Routes | Access token | API key | Recovery key |
| --- | --- | --- | --- |
| Data routes under `/users/<id>` and `/groups/<id>`, and `GET /keys/current` | The user's own authority. All four permissions in the personal library. In a group, what the user's role and the group's policy allow. | The key's grants, limited by the owner's current membership and the group's policy. | The configured user's authority, without writes for an `ro` entry. |
| `/xotero/me/keys`, `/xotero/groups` and `/xotero/admin` | Accepted. `/xotero/admin` also requires an instance administrator. | Refused. | Refused. |
| `/xotero/me/sessions` and `/xotero/me/password` | Accepted as `Authorization: Bearer` only. | Refused. | Refused. |
| `DELETE /keys/current` | Refused. | Accepted in `Zotero-API-Key` only. The key revokes itself. | Refused with `403`. |
| First message of the [stream](#personal-item-updates) | Accepted. | Refused. | Refused. |

A request to a personal library must name the user ID of the credential's
user. Another user ID returns `403`. An API key cannot list, issue or
revoke keys, so a key that expires cannot issue one that does not.

Matched routes refuse a credential as follows. Unmatched paths return `404`
whatever the credential.

| Case | Data routes and `GET /keys/current` | `/xotero/me/keys` | `/xotero/groups` and `/xotero/admin` | `/xotero/me/sessions` and `/xotero/me/password` |
| --- | --- | --- | --- | --- |
| No credential | `403` with the body `invalid API key` | `401` | `401` | `401` with `WWW-Authenticate: Bearer` |
| An API key or a recovery key | Accepted | `403` in `Zotero-API-Key`, `401` as a Bearer credential | `401` | `403` |
| An unknown, revoked or expired API key, or a key of a disabled user | `403` with the body `invalid API key` | As for a valid key | `401` | `403` |
| An access token that opens no live session | `401` with `WWW-Authenticate: Bearer error="invalid_token"` | The same `401` | The same `401` | The same `401` |
| A session without the required role | `403` | Does not apply | `403` | Does not apply |

An access token opens no live session when it is unknown or malformed, when
a refresh replaced it, when it or its session expired, when the session was
logged out or revoked, when the account is disabled, and after a password
change. A client that receives the `invalid_token` challenge refreshes the
session and repeats the request. `/xotero/me/sessions` and
`/xotero/me/password` answer `403` to any request with a `Zotero-API-Key`
header, even when the header holds an access token.

On data routes a Bearer credential must be one or more ASCII letters and
digits. Another value returns `400` with the body
`Invalid Authorization header format`. An `Authorization` header with
another scheme counts as no credential.

The [public metadata routes](#public-metadata-and-group-discovery) need no
credential. A credential that a request presents there must still be valid.

### Recovery keys

Optional recovery keys come from the deployment's `XOTERO_KEYS` manifest.
Each `ro:<path>` or `rw:<path>` entry names a single-line secret file. All
entries authorize the database user named by `XOTERO_RECOVERY_USER_ID`. The
server stores only the digest of each key. The user must have a personal
library and be enabled. Reassigning a recovery key prevents it from
completing uploads it authorized under the previous user.

### Read your personal library

Use your deployment's HTTPS URL and an API key with personal library access.

```sh
curl --fail-with-body -H "Authorization: Bearer ${XOTERO_KEY}" \
  "${XOTERO_URL}/keys/current"
```

Set `XOTERO_USER_ID` to the response's `userID`. Fetch the first page as JSON.

```sh
curl --fail-with-body -H "Authorization: Bearer ${XOTERO_KEY}" \
  "${XOTERO_URL}/users/${XOTERO_USER_ID}/items?format=json"
```

### Current credential

| Request | Response |
| --- | --- |
| `GET /keys/current` | `200` with `userID`, `username`, `displayName` and `access`. An API key or a recovery key also gets its own value in `key`. A session gets no `key`. `HEAD` returns the headers. |
| `DELETE /keys/current` | `204` revokes the API key in `Zotero-API-Key`. `401` without that header or for a key that is not live. `403` for a recovery key. |

`access.user` holds the granted flags among `library`, `notes`, `write` and
`files`, and is absent when none is granted. `access.groups` maps a group ID
or `all` to `{"library": true, "write": <boolean>}` and is absent when the
credential reads no group. A key with only group access can read its grants
here although it cannot read the personal library. A session reports full
personal access and `{"all": {"library": true, "write": true}}`.

```json
{
  "userID": 101,
  "username": "alice",
  "displayName": "Alice",
  "access": {
    "user": {"library": true, "files": true, "notes": true, "write": true},
    "groups": {"all": {"library": true, "write": true}}
  }
}
```

## Login sessions

A login opens a session and returns two opaque tokens. The access token
authenticates requests. The refresh token gets the next pair. xotero stores
the SHA-256 digest of each token and never the token.

| Token | Shape | Lifetime |
| --- | --- | --- |
| Access token | `xoa` and 64 lowercase hexadecimal characters | 600 seconds |
| Refresh token | `xor` and 64 lowercase hexadecimal characters | One use, within the session |
| Authorization code | `xoc` and 64 lowercase hexadecimal characters | One use, within 60 seconds |
| Invitation token | `xoi` and 64 lowercase hexadecimal characters | One use, within 7 days |

A session lasts 86,400 seconds from the login, or 2,592,000 seconds when the
login asked xotero to remember the device. A refresh does not extend the
session. The user logs in again when it ends.

Login, refresh and the code exchange answer `200` with the token response.

```json
{
  "accessToken": "xoa…",
  "accessTokenExpiresIn": 600,
  "refreshToken": "xor…",
  "refreshTokenExpiresIn": 86400,
  "remember": false
}
```

Both lifetimes are in seconds. After a refresh, `refreshTokenExpiresIn` is
the whole seconds that remain of the session.

| Request | Body | Response |
| --- | --- | --- |
| `POST /xotero/auth/login` | JSON with `username`, `password` and an optional boolean `remember` | `200` with the token response. `401` with `{"error":"Invalid username or password"}`. |
| `POST /xotero/auth/refresh` | JSON with `refreshToken` | `200` with a new token response. `409` with `{"error":"Refresh token already used"}`. `401` with `{"error":"Invalid refresh token"}`. |
| `POST /xotero/auth/logout` | JSON with `refreshToken` | `204`, also for an unknown token or a session that already ended. |
| `GET /xotero/auth/authorize` | Query parameters of the [code flow](#authorization-code-flow-with-pkce) | `200` with the login page. `400` with an error page. |
| `POST /xotero/auth/authorize` | The login form | `303` to the redirect URI. `401` with the login page. `400` with an error page. |
| `POST /xotero/auth/token` | Form with `grant_type`, `code`, `code_verifier` and `redirect_uri` | `200` with the token response. `400` with `{"error":"<code>"}`. |
| `GET /xotero/auth/accept` | None | `200` with the [invitation](#invitations) page. |
| `POST /xotero/auth/accept` | JSON with `token` and `password` | `204`. `401` with `{"error":"Invalid or expired invitation"}`. `400` with the password rule that failed. |
| `GET /xotero/account` | None | `200` with the [account page](#account-page). |

Send JSON bodies with `Content-Type: application/json`. A JSON body with a
missing, unknown or mistyped field returns `400` with
`{"error":"Invalid request body"}`. A body over 1 MiB returns `413`. Every
response under `/xotero/auth` and from `/xotero/account` carries
`Cache-Control: no-store`.

### Password login

`POST /xotero/auth/login` compares the username without regard to case. A
password has 12 to 128 characters. Every refused login gets the same `401`:
an unknown username, an account without a password, a wrong password, a
disabled account and a locked account. A successful login also sets the
`xotero_device` cookie of the [login lock](#login-lock).

```sh
curl --fail-with-body -H 'Content-Type: application/json' \
  -d "{\"username\":\"alice\",\"password\":\"${XOTERO_PASSWORD}\"}" \
  "${XOTERO_URL}/xotero/auth/login"
```

This route answers no CORS preflight, so a page on another origin cannot
send it a password. Such a page uses the
[code flow](#authorization-code-flow-with-pkce).

### Refresh and reuse

A refresh spends the refresh token and returns a new access token and a new
refresh token. The earlier access token stops working at once.

A refresh token presented a second time within 30 seconds of its use returns
`409`, and the session stays open. Two tabs that renew together reach this
case, and the tab that got `409` takes the tokens the other tab received.
Presented again after 30 seconds, the token revokes its session and returns
`401`, because one of the two presenters copied it. A refresh token of an
ended session or of a disabled account returns `401`.

### Login lock

Five failed logins in a row lock the account for 15 minutes. The count
covers `POST /xotero/auth/login`, the login page and a wrong
`currentPassword` on `POST /xotero/me/password`. A successful login resets
the count. While the lock holds, a login or a password change is refused,
and a further failure does not count. The lock belongs to the account and
not to the caller's address. A session that is already open keeps working
and can refresh.

A browser that has signed in is exempt, so a client that knows only the
username cannot keep the owner out. A successful login through
`POST /xotero/auth/login` or the login page sets

```text
Set-Cookie: xotero_device=<token>; Path=/xotero; Max-Age=15552000; HttpOnly; Secure; SameSite=Strict
```

xotero stores the SHA-256 digest of the token, at most 32 devices for an
account, and drops the least recently used. An attempt that carries the
cookie of a device of the account it names ignores the lock. Its failures
count on the device and not on the account, and the fifth in a row deletes
the device. A success renews the cookie for another 180 days and does not
reset the account's count. A cookie of another account, an expired one and
an unknown one are treated as no cookie, with the same answers. A changed
password deletes the account's other devices. `xotero user set-password`
clears the lock and deletes every device of the account.

### Authorization code flow with PKCE

A UI on another origin sends the browser to xotero's login page and receives
the session through an authorization code. The password never passes
through the UI.

1. The UI makes a random `code_verifier` of 43 to 128 characters from
   `A-Z`, `a-z`, `0-9`, `-`, `.`, `_` and `~`. It computes `code_challenge`,
   the SHA-256 digest of the verifier in base64url without padding, which
   has 43 characters. It makes a random `state`.
2. The UI navigates the browser to `GET /xotero/auth/authorize` with the
   query parameters `response_type=code`, `redirect_uri`, `code_challenge`,
   `code_challenge_method=S256` and a nonempty `state`. xotero answers with
   the login page, which names the origin it returns to.
3. The user submits the form to `POST /xotero/auth/authorize`. The form
   carries the same five fields, `username`, `password` and `remember=on`
   when the user ticked "Remember this device". A successful login returns
   `303` with `Location` set to the redirect URI and `code` and `state`
   added to its query. A refused login returns `401` with the same page and
   counts toward the [login lock](#login-lock).
4. The UI checks that `state` matches. It sends `POST /xotero/auth/token`
   with the form fields `grant_type=authorization_code`, `code`,
   `code_verifier` and the same `redirect_uri`. The answer is the token
   response.

xotero hands a code only to a redirect URI that it knows.

- The origin of the redirect URI is in `XOTERO_UI_ORIGINS`, the NixOS option
  `services.xotero.uiOrigins`. The list holds HTTPS origins. The redirect
  URI can have any path and query on a listed origin and no fragment. The
  list is empty by default, so no UI receives a session until the deployer
  lists it.
- Or the redirect URI is exactly `/xotero/account` on xotero's own public
  origin, and that origin uses HTTPS.

A request to either authorize route that lacks a parameter, repeats one,
asks for another response type or challenge method, or names a redirect URI
outside these rules returns `400` with an HTML error page. xotero redirects
nowhere in that case.

`POST /xotero/auth/token` returns `400` with one of three codes in `error`.

| Code | Cause |
| --- | --- |
| `invalid_request` | The form cannot be read, repeats a field, or lacks `grant_type`, `code`, `code_verifier` or `redirect_uri`. |
| `unsupported_grant_type` | `grant_type` is not `authorization_code`. |
| `invalid_grant` | The code is unknown, expired or malformed, the redirect URI differs from the one the code was issued for, the verifier does not match the challenge, or the account is disabled. |

A second exchange of a code within its 60 seconds also returns
`invalid_grant`, and it revokes the session that the first exchange opened.
A new password discards the account's codes.

The login page, the invitation page and the account page carry
`Content-Security-Policy` with `default-src 'none'`, scripts and styles from
xotero's own origin only and `frame-ancestors 'none'`, and they carry
`Referrer-Policy: no-referrer` and `X-Content-Type-Options: nosniff`. The
login page's policy allows its form to post to xotero and to redirect to
the origin of the redirect URI.

### Invitations

An administrator creates an invitation with a server command and hands the
link to the user.

```console
$ xotero user invite --username bob --display-name Bob
link: /xotero/auth/accept#xoi…
expires: 2027-01-07T09:30:00Z
```

The link is a path on xotero's public URL with the invitation token in its
fragment. A browser does not send the fragment to the server.
`GET /xotero/auth/accept` serves a page that reads the token and posts it
with the new password to `POST /xotero/auth/accept`. `204` creates the
account with its personal library and stores the password. The user then
logs in.

A password outside 12 to 128 characters returns `400` with the rule in
`error`, and the invitation stays open. An unknown, expired or accepted
token returns `401`. An invitation lasts 7 days and works once. While it is
open it holds its username without regard to case, so no account and no
second invitation can take that name. `POST /xotero/auth/accept` answers no
CORS preflight.

### Account page

`GET /xotero/account` serves a page that signs in through the code flow on
xotero's own origin and then calls the [account routes](#account-routes).
The page lists and revokes the user's sessions, creates and revokes API
keys, shows a new key once, and changes the password. It needs an HTTPS
public URL, because xotero returns a code to its own origin only over HTTPS.

## Account routes

These routes act on the user of the session that calls them.

### Sessions and password

Send the access token as `Authorization: Bearer`. A request with a
`Zotero-API-Key` header returns `403`.

| Request | Response |
| --- | --- |
| `GET /xotero/me/sessions` | `200` with an array of the user's live sessions. |
| `DELETE /xotero/me/sessions/<id>` | `204` revokes the session, which can be the caller's own. `404` for an unknown ID and for a session of another user. |
| `POST /xotero/me/password` | JSON with `currentPassword` and `newPassword`. `204` stores the new password and ends every session of the account, the caller's too. `403` with `{"error":"Invalid current password"}`. `400` with `{"error":"Invalid request body"}` or the password rule that failed. `413` for a body over 16 KiB. |

A session record has `id`, `createdAt` and `expiresAt` as RFC 3339 UTC
times, `remember`, `method`, which is `password`, and `current`, which is
true for the session that made the request.

### API keys

| Request | Response |
| --- | --- |
| `GET /xotero/me/keys` | `200` with an array of the user's key records, revoked and expired keys included. |
| `POST /xotero/me/keys` | `201` with the new key record and the key itself in `token`. `400` for an invalid body. `403` for a group grant the user cannot give. |
| `DELETE /xotero/me/keys/<id>` | `204` revokes the key, also when it was already revoked. `404` for an unknown ID and for a key of another user. `400` for an ID that is not a positive integer. |

A creation request names the key and states every grant.

```json
{
  "name": "Backup script",
  "access": {
    "user": {"library": true, "notes": true, "write": false, "files": true},
    "groups": {
      "all": {"library": false, "write": false},
      "individual": [{"groupID": 12, "library": true, "write": false}]
    }
  },
  "expiresAt": "2027-06-01T00:00:00Z"
}
```

- `name` is nonempty text of at most 255 bytes.
- `access.user` needs all four flags. `notes`, `write` and `files` require
  `library`.
- `access.groups.all` needs both flags, and `access.groups.individual` is an
  array that can be empty. `write` requires `library`. Each `groupID`
  appears once. The user must be a member of each named group, and a write
  grant requires that the user can write to the group. Otherwise the request
  returns `403`.
- Without `expiresAt` the key expires 7 days after its creation. `null`
  means that the key does not expire. A string is an RFC 3339 time in the
  future. A past or malformed time returns `400`.
- An unknown field returns `400`.

A key record has `id`, `name`, `createdAt`, `revokedAt`, `expiresAt` and
`access` in the shape of the request. `revokedAt` and `expiresAt` are RFC
3339 times or `null`. `token` is 64 hexadecimal characters and appears only
in the creation response. xotero stores its SHA-256 digest.

An expired key is refused like a revoked one, with `403` and the body
`invalid API key`. Its record stays in the list.

## Group management

`/xotero/groups` manages the groups of the session's user by the user's role
in each group. `/xotero/admin/groups` takes the same requests for every
group and requires an instance administrator, who needs no membership. Send
an access token in either header.

| Request | Role | Response |
| --- | --- | --- |
| `GET /xotero/groups` | Any | `200` with an array of group records for the user's groups, and their number in `Total-Results`. The admin route lists every group. |
| `POST /xotero/groups` | Any | `201` with `groupID` and `libraryID`. The caller becomes the owner. |
| `GET /xotero/groups/<id>` | Member | `200` with the group record and its version in `ETag`. |
| `PATCH /xotero/groups/<id>` | Owner or admin | `204`. |
| `DELETE /xotero/groups/<id>` | Owner | `204`. Deletes the group and the data of its library. |
| `PUT /xotero/groups/<id>/members/<userId>` | Owner | `204`. JSON with `role`, which is `member` or `admin`. Adds the user or changes the role. |
| `DELETE /xotero/groups/<id>/members/<userId>` | Owner | `204`. Removes the member and the grants that the member's keys held for this group. |
| `POST /xotero/groups/<id>/owner` | Owner | `204`. JSON with `ownerUserID`, which names a current member. The earlier owner becomes an admin. |

A group record has `groupID`, `libraryID`, `ownerUserID`, `version`, `name`,
`description`, `url`, `type`, `libraryReading`, `libraryEditing` and
`fileEditing`.

A creation body has `name` and can have `description`, `url`,
`libraryEditing` and `fileEditing`. `POST /xotero/admin/groups` also
requires `ownerUserID`, and the ordinary route refuses that field. A `PATCH`
body has one or more of the five fields. `name` has at most 255 bytes,
`description` at most 1024 characters and `url` at most 2048 bytes.
`libraryEditing` is `members` or `admins`. `fileEditing` is `members`,
`admins` or `none`. A `null` value or an unknown field returns `400`.

Every request that changes an existing group sends the group's version in
`If-Match`, as `ETag` returned it and with the quotes. For example,
`If-Match: "4"` matches version 4. A change that takes effect adds one to
the version. Read the group again to get the new value.

| Status | Cause |
| --- | --- |
| `400` | A malformed ID, body or `If-Match` value, such as a bare `4`, or a body on a `DELETE`. |
| `403` | The user is not a member, or the role does not allow the request. On the admin routes, the user is not an instance administrator. |
| `404` | An unknown group, or an unknown user in the path or in `ownerUserID`. |
| `409` | The request names the owner as the member to change or remove, a disabled user as a member or owner, or a new owner who is not a member. |
| `412` | `If-Match` names another version. |
| `428` | `If-Match` is missing. |

## Instance administration

`/xotero/admin` requires the session of an instance administrator. Send an
access token in either header.

| Request | Body | Response |
| --- | --- | --- |
| `GET /xotero/admin/users` | None | `200` with an array of users. |
| `PATCH /xotero/admin/users/<id>` | `displayName`, `disabled`, or both | `204`. `404`. `409`. |
| `PUT /xotero/admin/users/<id>/instance-admin` | `enabled` | `204`. `404`. `409`. |
| `POST /xotero/admin/users/<id>/identities` | `issuer`, `subject` | `204`. `404`. `409` when the identity belongs to another user. |
| `DELETE /xotero/admin/users/<id>/identities` | `issuer`, `subject` | `204`. `404`. |
| `GET /xotero/admin/users/<id>/keys` | None | `200` with the user's [key records](#api-keys). `404` for an unknown user. |
| `DELETE /xotero/admin/users/<id>/keys/<keyId>` | None | `204`. `404` when the user has no such key. |
| `/xotero/admin/groups` and below | As for [group management](#group-management) | As for group management. |

A user record has `userID`, `libraryID`, `username`, `displayName`,
`disabled` and `instanceAdmin`. Bodies are JSON. A malformed body, an
unknown field or a malformed ID returns `400`.

- No administration route creates an account. Create one with an
  [invitation](#invitations).
- Disabling a user revokes the user's sessions and API keys. Enabling the
  user again restores neither. Unlinking an identity revokes nothing.
- `409` protects reachability. xotero keeps one enabled instance
  administrator who has a password, and refuses to disable that
  administrator or to take the role away. An external identity is not a
  way to sign in, so it does not count, and unlinking one is never
  refused. xotero refuses to disable a user who owns a group, to enable an
  account that has no password, and to make such an account or a disabled
  one an administrator.

xotero writes an audit record for a request to `/xotero/me/keys`,
`/xotero/groups` or `/xotero/admin`, also when it refuses the request for a
missing credential or role.

## Browser clients

A page on any origin can call xotero with a header credential. The data
routes, `GET /keys/current`, `/xotero/me`, `/xotero/groups`, `/xotero/admin`,
and the refresh, logout and token routes answer CORS preflights and send
these headers.

| Header | Value |
| --- | --- |
| `Access-Control-Allow-Origin` | `*` |
| `Access-Control-Allow-Methods` | The methods of the route, among `GET`, `HEAD`, `POST`, `PUT`, `PATCH` and `DELETE` |
| `Access-Control-Allow-Headers` | `Authorization`, `Content-Type`, `If-Match`, `If-None-Match`, `If-Modified-Since-Version`, `If-Unmodified-Since-Version`, `Zotero-API-Key`, `Zotero-API-Version`, `Zotero-Schema-Version`, `Zotero-Write-Token` |
| `Access-Control-Expose-Headers` | `Backoff`, `ETag`, `Last-Modified-Version`, `Link`, `Retry-After`, `Total-Results`, `WWW-Authenticate`, `Zotero-API-Version`, `Zotero-Full-Text-Reindexing`, `Zotero-Schema-Version` |
| `Access-Control-Max-Age` | `86400` |

xotero never sends `Access-Control-Allow-Credentials`. A browser therefore
refuses a request that would attach its own stored credentials, and a page
can use only a token that it holds itself. Refusals from these routes carry
the same headers, so a page can read a `401` and its challenge.

`POST /xotero/auth/login`, both authorize routes, both accept routes, the
account page and `DELETE /keys/current` send no CORS headers. A page on
another origin cannot call them.

A response to a request that a login session authenticated carries
`Cache-Control: no-store`, on data routes and on `GET /keys/current`, for
successes and refusals. The public metadata routes leave it out. Every
response of `/xotero/me`, `/xotero/groups` and `/xotero/admin` carries it. A
response to an API key carries it only where the route sets it, as the
[signed download URL](#attachments) does.

## Personal item updates

`XOTERO_STREAMING=true`, the NixOS option `services.xotero.streaming.enable`,
adds a WebSocket at `/xotero/web/stream`. Without it the path returns `404`.
The stream reports new versions of the user's personal library after item
changes. Each socket holds one subscription.

The upgrade request needs no credential. Its `Origin` header must equal the
[Web Library origin](#web-library-links) or an entry of `XOTERO_UI_ORIGINS`.
Another origin returns `403`, and a query string returns `400`. xotero holds
at most 256 sockets that have not subscribed yet, and a further upgrade
returns `503`. It holds at most 128 subscribed sockets, and at most 16 of
them for one account.

1. xotero sends `{"event":"connected","retry":10000}`.
2. The client sends its first message within 5 seconds. The message names
   one subscription, and `apiKey` holds the access token.

   ```json
   {"action":"createSubscriptions","subscriptions":[{"apiKey":"xoa…"}]}
   ```

3. xotero answers with the topic of the user's personal library.

   ```json
   {"event":"subscriptionsCreated","subscriptions":[{"topics":["/users/101"]}],"errors":[]}
   ```

4. xotero sends the current library version when it is above zero, and
   then the new version after each committed item change. The client
   fetches the changes with a `since` read.

   ```json
   {"event":"topicUpdated","topic":"/users/101","version":42}
   ```

xotero sends a WebSocket ping every 20 seconds and closes the socket when no
pong arrives within 10 seconds. It checks the session again before each
update and closes the socket without the update when the session has ended.
An open socket stays subscribed after its access token expires, while the
session lives. A client can send the same message again with a new access
token of the same user.

| Close code | Reason |
| --- | --- |
| `4400` | The first message did not arrive in time, is not one subscription with one `apiKey`, or names topics. A later message is malformed or belongs to another user. |
| `4403` | The token opens no live session, or the session ended. An API key and a refresh token get this code too. |
| `4429` | The account already holds 16 subscribed sockets. |
| `1013` | xotero could not check the session in time, or 128 sockets are already subscribed. |
| `1001` | The server is stopping, or the client missed a heartbeat. |

## Web Library links

`links.alternate` gives the HTML view of a record. Its `type` is `text/html`
and its `href` uses the Web Library origin, `XOTERO_WEB_LIBRARY_ORIGIN` or
the NixOS option `services.xotero.webLibraryOrigin`. The value is an HTTPS
origin, with its port when the port is not 443, and it requires an HTTPS
public URL. Without it, the server takes the scheme, host and port from
`XOTERO_PUBLIC_URL`. The request's `Host` and `Origin` headers do not set
the link destination. Pagination, `self`, `up` and `enclosure` links use
the public URL.

For example, a deployment with separate hosts returns these links for a
personal item.

```json
{
  "self": {
    "href": "https://api.example.test/users/101/items/PRVREAD2",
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

The boot page of `nixosModules.web-library` translates these paths to client
routes after sign-in. When the browser has no session, the page keeps the
path through the login. It compares the user ID of a personal library path
with the signed-in user before it loads the client, and shows a notice when
they differ. Opening a link grants no permissions. If the group settings
request returns `403`, the packaged client shows an access message and a
link to the personal library. An item's `data.url` still identifies the
source described by the item.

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
  accept requests without credentials or with a valid credential. Metadata
  responses carry `Zotero-Schema-Version`.
- `GET /users/<id>/groups` returns visible group metadata or a
  `{groupID: version}` map with `format=versions`. Visibility intersects
  membership and, for an API key, the key's grants. A user with no visible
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
| `503` | The server could not get a database connection in time: every connection stayed in use, or PostgreSQL did not accept a new one. Requests that wait for a connection take turns by account. Or PostgreSQL canceled a database statement, because it passed the statement or lock timeout, an operator canceled it, or it ended a deadlock between concurrent requests. | Yes, in whole seconds. | Yes, after the `Retry-After` delay. The request did not apply. A repeated file registration or PDF delta `PATCH` can return `400`; see below. |
| `503` | A write waited for the pool's acquire timeout, 30 seconds by default, behind other writes of the same account to the same library, for its share of the memory budget that running writes use, or for the library's turn behind other writers. Or 256 writes of the account, or 4096 in all, already waited. | Yes, `1`. | Yes, after the `Retry-After` delay. The request did not apply. |
| `503` | Request bodies already held the server's buffering budget for two seconds. | Yes, in whole seconds. | Yes, after the `Retry-After` delay. The request did not apply. |
| `503` | A login, a login page submission, a password change or an invitation acceptance waited two seconds for a password verifier. The attempt was not checked and does not count as a failed login. The login page comes back with its form. | Yes, `2`. | Yes, after the `Retry-After` delay. The request did not apply. |
| `503` | A file authorization named bytes whose stored object is being deleted. | Yes, in whole seconds, at least 1. | Yes, after the `Retry-After` delay. The request did not apply. |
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
upgrade returns `503` without `Retry-After` while the server stops or while
256 sockets wait for their first message. A group list request with `start`
above 1000 returns an empty `503` without `Retry-After`.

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

With a credential that can write, use
`<prefix>/{items,collections,searches}/<key>`.
`PUT` replaces the object's data. `PATCH` preserves omitted fields.
Both accept a JSON object. For an existing object, supply its version in
`If-Unmodified-Since-Version` or the JSON `version`. If both are present,
they must agree. `DELETE` requires the header.

A missing required version returns `428`. A version older than the object
returns `412` with the object's current version. A missing object can be
created with an unconditional PUT or with a PUT or PATCH at version zero.
The body of such a write is the whole object, so an item without `itemType`
returns `400`. A PATCH without a version for a missing object returns `404`.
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

One write takes at most 50 collections, searches or items, and a settings
`POST` at most 270 settings, the dataserver's caps. A write over the cap
returns `413` with the plain text body `Cannot add more than 50 items at a
time`, with `collections`, `searches` or `270 settings` in its place, and no
`Last-Modified-Version`. Nothing is applied. The cap is checked after write
access (`403`) and the library version (`412`) and before any object is
validated. A settings write over the cap returns `413` even when it names a
protected setting that would otherwise return `403`. The server reads past
the cap only to check the JSON syntax, so a body that is not valid JSON
still returns `400` for objects.

A collection's `parentCollection` is a collection key, `false`, or `null`.
These rules apply to bulk writes and single-object writes in both library
scopes. An empty value such as `false`, `0` or `""` stores `false`. `null`
keeps the parent on a partial write and clears it on a full replacement.
A string that is not a key returns `400`, and so does any other value.
A collection or search name is stored trimmed and in Unicode NFC. The
limit counts the name as sent and again as stored. A collection is always
returned with `relations`, `{}` when it has none. A name that is empty as
sent or after the trim returns `400`, and a name over 255 characters as
sent returns `413` with `data.value` set to its first 50 characters. A
collection name that passes 255 characters only once stored returns `413`
without `data.value`, and such a search name returns `400`. Relations accept `owl:sameAs` and
`mendeleyDB:remoteFolderUUID`. `deleted` is returned only when it is
true.

A search needs a name of at most 255 characters and a `conditions` array
that is not empty. Each condition needs the strings `condition`,
`operator` and `value`, of at most 50, 25 and 255 bytes, and no other
key. A search takes no `relations` and no `parentCollection`. A key that names no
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
The rules apply to single PUT and bulk POST. A refused write returns `400`
with an `error` message and stores nothing. A name outside the table below
is refused with `Invalid setting '<name>'`. In a bulk POST,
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
`embedded_image` in any letter case. A linked file is accepted in a
personal library only, and the `filename` of a stored file holds no
directory path. It uses the lowercase mode for group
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

### Item validation

An item write is checked as on the dataserver. A property that is neither
one of the item properties nor a field of the pinned schema returns `400`,
and so does a field that the item's type lacks, unless its value is empty.
A value that is too long returns `413`: 65535 bytes for a field, 500000
characters for a note, 255 characters for a tag or a creator name. A
missing collection or parent returns `409`. A full replacement of an
existing item requires `itemType`, `tags`, `relations`, and `collections`
for a top-level item. A change of item type clears the fields that the new
type lacks and carries a value across where the schema maps a base field.

An accepted write returns what was stored, and that can differ from what
was sent. String fields are trimmed, and `null`, `false` or an empty value
stores the field as `""`. A number or a boolean becomes a string. An
`accessDate` of `CURRENT_TIMESTAMP` becomes the time of the write, a date
and time becomes UTC `YYYY-MM-DDTHH:MM:SSZ`, and a bare date stays. An
`accessDate` that names no day of the calendar, such as `2020-02-31`,
returns `400`. Creator
names are trimmed, and the first creator without a name ends the list, so
the template's empty creator yields `creators: []`. Tag names are trimmed
and an empty one is dropped. A relation with one value returns a string.
An `annotationText` over 7500 characters is cut. A new annotation without
a color gets `#ffd400`.

Six answers differ from the dataserver. A write that the dataserver
fails on with a `500` returns `400` with a message that names the faulty
property: an invalid `deleted`, an object or array where a string belongs,
a `linkMode` on an item that is no attachment, an annotation without
`annotationType`, a relation value that is an object, a search name over
255 characters once stored. A change of item type to or from a note or an
attachment returns `400`. Three more are writes the dataserver accepts
and whose stored value it would not take back: an `accessDate` that names
no day of the calendar, a collection name that is empty after the trim,
and an array inside the value list of a `mendeleyDB:remoteFolderUUID`
relation. Each returns `400`. The sixth concerns collections.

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
a change of parent returns `400`. A new image that names its own key as
the parent, without a `key` in the body, returns `409`, because that
parent does not exist yet. An image takes no tags and no relations. A parent that does not exist in this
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
`400`. A batch with more than 10 entries returns `413` with the body
`Cannot add full text for more than 10 items at a time`, after the version
check.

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

Upload a file in three requests. An API key and a login session use the same
routes.

1. Authorize with `POST <prefix>/items/<key>/file`. Send the form fields
   `md5`, `filename`, `filesize`, and `mtime` in milliseconds. For a
   compressed upload, send `zipMD5` and `zipFilename` together. Use
   `If-None-Match: *` for a new file or `If-Match: <old-md5>` for a
   replacement. A missing precondition returns `428`. A changed file
   returns `412`. When the deployment already stores the bytes,
   for this item or any other in any library, the server records the file
   on the item and returns `200` with `{"exists":1}` and no upload. This
   holds with `If-Match` too. Otherwise `200` includes the storage `url`, a
   `multipart/form-data` `contentType`, `prefix`, `suffix`, and `uploadKey`.
   For a compressed upload, `filesize` is the ZIP size.
2. POST `prefix`, the file bytes, and `suffix` to `url` with the returned
   content type. The signed form expires after five minutes and permits one
   object key, the declared size and the declared MD5, which is `zipMD5`
   for a compressed upload. The `prefix` carries the MD5 as a `Content-MD5`
   field, so send it unchanged. Storage returns `201`, and refuses other
   bytes with a `4xx` and stores nothing. Send this request without the
   xotero credential.
3. Register with `POST <prefix>/items/<key>/file` and form field
   `upload=<uploadKey>`. The server asks storage for the object's size
   and MD5, and rechecks the authorization and stored precondition.
   Success returns `204` with `Last-Modified-Version`. The attachment data
   records the original `md5` and `mtime`.

Registration checks the credential that authorized the upload again. An
upload that an API key authorized can be registered with any API key that
can write files to the library. The server refuses it with `403` when the
authorizing key has since been revoked or has lost the grant. An upload that
a login session authorized must be registered with an access token of the
same session. A token that the session got from a refresh counts. Another
session returns `403`, also for the same user, and an ended session returns
`401`. A key cannot register a session's upload, and a session cannot
register a key's.

For a compressed file, supply the original file digest in `md5` and the ZIP
digest in `zipMD5`. The server verifies the ZIP size and digest. It stores
the supplied original digest without unpacking the archive.

In a group library, file requests require the group's `fileEditing` policy
to allow the user. `members` allows any member who can write, and `admins`
allows the owner and the admins. Otherwise the request returns `403` before
the server records an upload.

A login session can rename a stored file without an upload. It authorizes
with `If-Match` set to the same MD5 that it sends in `md5`, the stored
`filesize`, and the new `filename` and `mtime`. xotero stores the name and
the time and returns `200` with `{"exists":1}` and `Last-Modified-Version`.
Another stored MD5 returns `412`. A compressed file or another size returns
`400`.

To save an edit to an existing uncompressed personal PDF, authorize the new
size and MD5 with the same filename. Use the current file MD5 as `If-Match`
for both authorization and the subsequent
`PATCH /users/<id>/items/<key>/file?upload=<uploadKey>&algorithm=xdelta`.
Send the binary patch with the credential that authorized it. The body
can have no Content-Type or use `application/octet-stream`. The patch limit is
8 MiB. The existing and reconstructed PDFs each have a 32 MiB limit. The
configured upload size limit also applies to all three. A successful PATCH
registers the reconstructed PDF and returns 204 with `Last-Modified-Version`.
A missing file precondition returns 428, and a stale MD5 returns 412. Group
libraries have no such route. An authenticated request returns `405` with
an empty body.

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

Send storage requests without the xotero credential.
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
[Web Library link](#web-library-links) at `links.alternate`. The creator
does not limit who can edit or delete an item. The group's permissions
decide.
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
