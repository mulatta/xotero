# xotero API

This reference describes the HTTP API that is left after task 1110 deleted
the Zotero Web API: authentication, login sessions, the account routes, group
management and instance administration. [API-NEXT.md](API-NEXT.md) drafts the
API of the second generation. Of its routes the server has only
[`GET /v1/libraries`](#libraries-of-a-credential) so far.

Every ID of a user, a library, a group, an API key and a session is a random
UUID. JSON carries it as a string and a path as one segment, in lowercase
with hyphens, as in `8d4b6f0a-2c1e-4a39-b7f5-1e3c5a7d9b02`.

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

Send an access token or an API key as `Authorization: Bearer <credential>`.
xotero reads a credential from no other header. It tells an access token
from a key by the `xoa` prefix. A deployment has no recovery keys. An
operator with access to the host uses the `xotero` commands there. The
removal of recovery keys is an
[open decision of the owner](ROADMAP.md#decisions-the-owner-has-to-make).

| Routes | Access token | API key |
| --- | --- | --- |
| `GET /v1/libraries` | Accepted. | Accepted. |
| `/xotero/me/keys` except `current`, `/xotero/groups` and `/xotero/admin` | Accepted. `/xotero/admin` also requires an instance administrator. | Refused. |
| `/xotero/me/sessions` and `/xotero/me/password` | Accepted. | Refused. |
| `DELETE /xotero/me/keys/current` | Refused. | Accepted. The key revokes itself. |

An API key cannot list, issue or revoke keys, so a key that expires cannot
issue one that does not.

Matched routes refuse a credential as follows. Unmatched paths return `404`
whatever the credential.

| Case | `GET /v1/libraries` | `/xotero/me/keys` except `current` | `/xotero/groups` and `/xotero/admin` | `/xotero/me/sessions` and `/xotero/me/password` |
| --- | --- | --- | --- | --- |
| No credential | `403` with the body `invalid API key` | `401` | `401` | `401` with `WWW-Authenticate: Bearer` |
| An API key | Accepted | `403` | `401` | `403` |
| An unknown, revoked or expired API key, or a key of a disabled user | `403` with the body `invalid API key` | As for a valid key | `401` | `403` |
| An access token that opens no live session | `401` with `WWW-Authenticate: Bearer error="invalid_token"` | The same `401` | The same `401` | The same `401` |
| A session without the required role | Does not apply | Does not apply | `403` | Does not apply |

An access token opens no live session when it is unknown or malformed, when
a refresh replaced it, when it or its session expired, when the session was
logged out or revoked, when the account is disabled, and after a password
change. A client that receives the `invalid_token` challenge refreshes the
session and repeats the request. A session that was ended with an
[order to delete the copy](#sessions-and-password) gets a `401` with a code.

On `GET /v1/libraries` a Bearer credential must be one or more ASCII letters
and digits. Another value returns `400` with the body
`Invalid Authorization header format`. An `Authorization` header with
another scheme counts as no credential.

### Libraries of a credential

| Request | Response |
| --- | --- |
| `GET /v1/libraries` | `200` with the libraries that the credential reaches. |

`GET /v1/libraries` is the only route under `/v1` so far. A client calls it
to check that a credential works.

```json
{
  "libraries": [
    {
      "id": "8d4b6f0a-2c1e-4a39-b7f5-1e3c5a7d9b02",
      "kind": "personal",
      "group": null,
      "write": true,
      "files": true,
      "write_files": true
    },
    {
      "id": "5a0c8e2f-9d6b-4b17-a3c4-e6f8a0b2d4c6",
      "kind": "group",
      "group": "b1e7c3a9-4f2d-4c68-8e0b-7a9d1c3e5f24",
      "write": false,
      "files": true,
      "write_files": false
    }
  ]
}
```

The list holds the user's personal library and the library of each group
that the user is a member of, in the order of the library IDs. `kind` is
`personal` or `group`, and `group` is the ID of the group or `null`.
`write` says whether the credential may change records, `files` whether it
may read files, and `write_files` whether it may change files. An API key
gets only the libraries that it [names](#api-keys), and each flag is the
lower of the key's flag and of what the user may do in the library now.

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

Send the access token as `Authorization: Bearer`.

| Request | Response |
| --- | --- |
| `GET /xotero/me/sessions` | `200` with an array of the user's live sessions and of the ended sessions that carry an order to delete the copy. |
| `DELETE /xotero/me/sessions/<id>` | `204` revokes the session, which can be the caller's own. `404` for an unknown ID and for a session of another user. |
| `DELETE /xotero/me/sessions/<id>?copy=delete` | `204` revokes the session and orders the copy on its device deleted. |
| `DELETE /xotero/me/sessions/<id>/copy-order` | `204` withdraws the order while it is pending. The session stays ended. `409` with `{"error":"The device already received the order"}` for a delivered order. `404` for a session without an order, for an unknown ID and for a session of another user. |
| `POST /xotero/me/password` | JSON with `currentPassword` and `newPassword`. `204` stores the new password and ends every session of the account, the caller's too. `403` with `{"error":"Invalid current password"}`. `400` with `{"error":"Invalid request body"}` or the password rule that failed. `413` for a body over 16 KiB. |

A session record has `id`, `createdAt` and `expiresAt` as RFC 3339 UTC
times, `remember`, `method`, which is `password`, and `current`, which is
true for the session that made the request. An ended session with an order
also has `copyOrder`. It is `pending` until xotero has answered a request
of that session with the order, and `delivered` from then on. A live
session has no `copyOrder`.

xotero stores an order to delete the copy with the ended session and sets no
time after which it forgets the order. The device learns of the order at its
next contact. A request that presents the access token of that session gets
its `401` with the JSON body `{"code":"delete_copy"}`, on every route, and
with the same `WWW-Authenticate` header as an ended session.
`POST /xotero/auth/refresh` with a refresh token of that session returns
`401` with `"code":"delete_copy"` in its JSON body. A session that expired,
was logged out, was revoked without the order or ended with a password
change gets `401` without a code, so a client can tell the two cases apart.
[ADR 1005](adr/1005-accounts-and-devices.md) says what a device does with
the order.

xotero records the time of the first of these answers, and the order counts
as delivered from that time, whether or not the answer reached the device.
Until then the account can withdraw the order. The device of a withdrawn
order gets the `401` without a code, and the session leaves the list. A
delivered order cannot be withdrawn. The account page has no control for
the order or its withdrawal yet, and it shows an ended session with an order
in the same way as a live one.

### API keys

| Request | Response |
| --- | --- |
| `GET /xotero/me/keys` | `200` with an array of the user's key records, revoked and expired keys included. |
| `POST /xotero/me/keys` | `201` with the new key record and the key itself in `token`. `400` for an invalid body. `403` for a library that the user does not reach. |
| `DELETE /xotero/me/keys/<id>` | `204` revokes the key, also when it was already revoked. `404` for an unknown ID and for a key of another user. `400` for an ID that is not a UUID. |
| `DELETE /xotero/me/keys/current` | `204` revokes the API key that the request presents. `401` without a credential, for an access token and for a key that is not live. |

The first three requests need an access token. The last one needs the API
key as its Bearer credential.

A creation request names the key and the libraries that it reaches.

```json
{
  "name": "Backup script",
  "libraries": [
    {"library": "8d4b6f0a-2c1e-4a39-b7f5-1e3c5a7d9b02", "write": false, "files": true},
    {"library": "5a0c8e2f-9d6b-4b17-a3c4-e6f8a0b2d4c6", "write": true, "files": false}
  ],
  "expiresAt": "2027-06-01T00:00:00Z"
}
```

- `name` is nonempty text of at most 255 bytes.
- `libraries` is an array with one entry for each library. An entry needs
  `library`, `write` and `files`. `library` is the ID of the user's personal
  library or of the library of a group that the user is a member of. Another
  library returns `403`. A library that appears twice returns `400`. The
  array can be empty, and such a key reaches no library.
- An entry lets the key read the library, its notes included. `write` lets
  the key change records. `files` lets it read files and, with `write`,
  change them. That a key always reads the notes is an
  [open decision of the owner](ROADMAP.md#decisions-the-owner-has-to-make).
- At each use xotero gives the key the lower of its flag and of what the
  user may do in the library at that moment. A request can therefore ask
  for `write` in a group whose members may not edit.
- An entry stays when the user leaves the group, and the key reaches the
  library again when the user is a member again. When a group is deleted,
  its library leaves every key.
- Without `expiresAt` the key expires 7 days after its creation. `null`
  means that the key does not expire. A string is an RFC 3339 time in the
  future. A past or malformed time returns `400`.
- An unknown field returns `400`.

A key record has `id`, `name`, `createdAt`, `revokedAt`, `expiresAt` and
`libraries` in the shape of the request. `revokedAt` and `expiresAt` are RFC
3339 times or `null`. `token` is 64 hexadecimal characters and appears only
in the creation response. xotero stores its SHA-256 digest.

An expired key is refused like a revoked one, with `403` and the body
`invalid API key`. Its record stays in the list.

## Group management

`/xotero/groups` manages the groups of the session's user by the user's role
in each group. `/xotero/admin/groups` takes the same requests for every
group and requires an instance administrator, who needs no membership. Send
an access token as `Authorization: Bearer`.

| Request | Role | Response |
| --- | --- | --- |
| `GET /xotero/groups` | Any | `200` with an array of group records for the user's groups, and their number in `Total-Results`. The admin route lists every group. |
| `POST /xotero/groups` | Any | `201` with `groupID` and `libraryID`. The caller becomes the owner. |
| `GET /xotero/groups/<id>` | Member | `200` with the group record and its version in `ETag`. |
| `PATCH /xotero/groups/<id>` | Owner or admin | `204`. |
| `DELETE /xotero/groups/<id>` | Owner | `204`. Deletes the group and the data of its library. |
| `PUT /xotero/groups/<id>/members/<userId>` | Owner | `204`. JSON with `role`, which is `member` or `admin`. Adds the user or changes the role. |
| `DELETE /xotero/groups/<id>/members/<userId>` | Owner | `204`. Removes the member. The member's keys keep their entries for the library of the group. |
| `POST /xotero/groups/<id>/owner` | Owner | `204`. JSON with `ownerUserID`, which names a current member. The earlier owner becomes an admin. |

A group record has `groupID`, `libraryID`, `ownerUserID`, `version`, `name`,
`description`, `url`, `libraryEditing` and `fileEditing`.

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
access token as `Authorization: Bearer`.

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

A page on any origin can call xotero with a header credential.
`GET /v1/libraries`, `/xotero/me`, `/xotero/groups`, `/xotero/admin`,
and the refresh, logout and token routes answer CORS preflights and send
these headers.

| Header | Value |
| --- | --- |
| `Access-Control-Allow-Origin` | `*` |
| `Access-Control-Allow-Methods` | The methods of the route, among `GET`, `HEAD`, `POST`, `PUT`, `PATCH` and `DELETE` |
| `Access-Control-Allow-Headers` | `Authorization`, `Content-Type`, `If-Match` |
| `Access-Control-Expose-Headers` | `ETag`, `Retry-After`, `Total-Results`, `WWW-Authenticate` |
| `Access-Control-Max-Age` | `86400` |

xotero never sends `Access-Control-Allow-Credentials`. A browser therefore
refuses a request that would attach its own stored credentials, and a page
can use only a token that it holds itself. Refusals from these routes carry
the same headers, so a page can read a `401` and its challenge.

`POST /xotero/auth/login`, both authorize routes, both accept routes and
the account page send no CORS headers. A page on another origin cannot call
them.

A response to a request that a login session authenticated carries
`Cache-Control: no-store` on `GET /v1/libraries`, for successes and refusals.
Every response of `/xotero/me`, `/xotero/groups` and `/xotero/admin` carries
it.

## Responses common to every request

A route that uses the database can return `503` or `500` in place of its
documented response. Both have an empty body.

| Status | When | `Retry-After` | Safe to retry |
| --- | --- | --- | --- |
| `503` | The server could not get a database connection in time: every connection stayed in use, or PostgreSQL did not accept a new one. Requests that wait for a connection take turns by account. Or PostgreSQL canceled a database statement, because it passed the statement or lock timeout, an operator canceled it, or it ended a deadlock between concurrent requests. | Yes, in whole seconds. | Yes, after the `Retry-After` delay. The request did not apply. |
| `503` | Request bodies already held the server's buffering budget for two seconds. | Yes, in whole seconds. | Yes, after the `Retry-After` delay. The request did not apply. |
| `503` | A login, a login page submission, a password change or an invitation acceptance waited two seconds for a password verifier. The attempt was not checked and does not count as a failed login. The login page comes back with its form. | Yes, `2`. | Yes, after the `Retry-After` delay. The request did not apply. |
| `500` | Any other internal error, such as a failed database query. | No. | Repeat a read. |

A write that returns `500` can have applied.
