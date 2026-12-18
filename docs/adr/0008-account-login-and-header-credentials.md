# ADR 0008: xotero accounts and a header credential on every request

- Status: Accepted. The alpha scope is in the code. The code differs from
  this record in two places. The boot page keeps its delete version
  adapter. The stream also accepts the origin
  that `XOTERO_WEB_LIBRARY_ORIGIN` names, or the API origin without it. The
  [roadmap](../ROADMAP.md#what-happens-to-the-earlier-plan) lists what
  remains.
- Replaced by: [ADR 1005](1005-accounts-and-devices.md). The code follows this record until task 1110
  deletes it
- Date: 2026-12-14
- Supersedes: the session, identity proxy and login session decisions of
  [ADR 0002](0002-web-library-client.md), and the sign-in and CSRF decisions
  of [ADR 0004](0004-web-library-boot-page.md)

## Context

[ADR 0002](0002-web-library-client.md) gave the browser a cookie session.
A trusted reverse proxy verified OIDC claims, and xotero kept the session,
its origin and a CSRF token. A cookie ties the UI to the site of the API.
Browsers that block third-party cookies do not send the session from a UI
on an unrelated site. The two browser checks, same-origin and
cross-origin, exist because the cookie behaves differently in each layout.

Three requirements do not fit that design.

- A Web Library on any site must be able to use an xotero deployment. The
  UI and the server must not be coupled.
- A deployment must work without a separate login server.
- A later MCP endpoint must accept the same credentials. MCP authorization
  expects a bearer token in the `Authorization` header and no cookie.

Zotero's own API works this way. Every request carries a key in a header,
the API answers any origin, and it sets no cookie.

A prototype ran the pinned Web Library from a second origin against the
key-authenticated data API with one API key and no cookie. Rendering, item
and collection writes, tag colours, uploads, downloads, the PDF reader,
group libraries, full-text search and RIS export worked. The page needed one
adapter, the redirect of the item template request. The stream failed,
because it accepts only the cookie. No request to the API carried a cookie.

## Decision

### Credentials

- Every request carries its credential in a header. No cookie is a
  credential, and xotero keeps no CSRF token.
- `Authorization: Bearer` is the documented header. `Zotero-API-Key` stays
  for clients that speak Zotero's API.
- xotero accepts two kinds of credential and resolves both in one place.
  A session token belongs to a login. An API key belongs to a script.
- A session is a short access token and a refresh token. Both are opaque
  and xotero checks them in PostgreSQL on every request, so disabling an
  account or revoking a session takes effect at once. A refresh rotates the
  refresh token.
- An access token lasts 10 minutes. A session lasts 1 day, or 30 days
  with "Remember this device", counted from the login. A refresh rotates
  the tokens and does not extend the session, so the user logs in again
  when it ends. A refresh token that is presented a second time revokes
  its session, because one of the two presenters stole it. Within 30
  seconds of being spent it is only refused, so two tabs that renew
  together do not end the session.
- A browser and an MCP client authenticate with a session. They never
  hold an API key.
- An API key cannot list, issue or revoke keys. Only a session manages
  keys. A key may still revoke itself. Otherwise a key that expires could
  issue one that does not.
- A user creates an API key after login and chooses its permissions and its
  expiry: 7 days, 30 days, 3 months, 6 months, 1 year, a custom date or no
  expiry. The default is 7 days. An expired key is refused like a revoked
  one.
- The data API answers any origin. Without cookies, a page on another site
  cannot borrow a user's authority.

### Accounts and login

- xotero owns accounts and passwords. Federated login is a second way into
  the same account, not a replacement for it.
- xotero serves the login page on its own origin. A UI sends the browser
  there and receives the session through an authorization code with PKCE.
  A password never passes through a UI on another site.
- xotero hands a session only to a UI whose origin the deployer listed.
  Without the list, a page on any site could borrow the real login page
  and receive the session. The stream accepts connections from the same
  list. A new UI therefore needs a change of the server's settings.
- The first administrator is created by a server command. An administrator
  invites further users. Self-registration is not part of alpha. It
  follows later behind a setting that is off by default.
- Five failed logins lock further attempts on the account for 15 minutes.
  The lock belongs to the account, not to the caller's address. A session
  that is already open is not affected.
- A browser that has signed in to the account is exempt from the lock. The
  lock alone let a client that knows only a username keep the owner out. A
  successful password login sets a device cookie, and an attempt that
  carries it counts its failures on that device. Other attempts keep the
  lock, so guessing stays at 480 attempts a day for an account. A growing
  delay in place of the lock allowed 1728 a day and still let a held
  request refuse the owner. A limit by client address, which Zotero uses,
  needs xotero to trust a forwarded address. The cookie is sent only to
  the API origin under `SameSite=Strict` and opens no route.
- Setting a password, by the user or by the administrator's command,
  revokes every session of that account.
- The rule that keeps one reachable administrator counts only an enabled
  administrator who can log in today. Until federated login exists, that
  is an administrator with a password. An external identity alone does not
  count, and xotero creates no account that has only one.
- "Remember this device" keeps the refresh token after the browser closes.
- The login page and an account page are part of xotero. The account page
  lists sessions and keys and revokes them.

### Federated login

- xotero is the OIDC client. The trusted reverse proxy that verified OIDC
  claims is removed.
- A federated login ends in an xotero session. The provider's tokens are
  not given to the browser.
- xotero stores an external identity as issuer and subject. It never
  matches accounts by email. A first federated login creates a new account,
  behind a setting. A user links a provider to an existing account from the
  account page, while logged in to that account.
- xotero verifies a federated session with the provider again at an
  interval. A user removed at the provider loses the session at the next
  verification.
- A setting can allow federated login only.

### Boot page and MCP

- The boot page of `nixosModules.web-library` sends the browser to the
  login page, keeps the session, renews the access token and puts the
  current token on each request. Its template adapter stays. Its CSRF and
  delete version adapters go.
- xotero serves the MCP endpoint itself. No separate adapter service holds
  user credentials.

### Release scope

| Release | Scope |
| --- | --- |
| Alpha | Accounts, passwords, sessions, API keys with expiry, the login and account pages, the boot page change, removal of cookie sessions |
| Beta entry | Federated login for OIDC providers, the federated-only setting, periodic verification |
| After beta | Two-factor login, mail for invitations and password reset, self-registration behind a setting, settings for the lock and the default key expiry |

Providers that do not speak OIDC need their own adapter and follow the OIDC
providers. Distribution to deployments without Nix waits until after alpha.

## Open details

These are proposed values. A review can change them without a new ADR.

- An invitation is a link that the administrator hands to the user. The
  user sets a password there. In alpha the administrator creates it with
  a server command. It lasts 7 days and works once, and the account is
  created when it is accepted.
- A password reset in alpha is an administrator command.
- The browser keeps the access token in memory and the refresh token in
  `sessionStorage`, or in `localStorage` with "Remember this device".
- `/keys/sessions` and `/login` issued keys to a browser-approved client.
  The account page issues keys now. Remove the login session path unless a
  client needs it.
- The audience and client registration that MCP authorization needs are
  decided with the MCP endpoint.

## Consequences

- xotero becomes a login server. It stores password hashes, serves two
  HTML pages and must limit login attempts. That is more code and a larger
  attack surface than the trusted proxy design.
- The browser's scripts can read the session tokens. The boot page needs a
  content security policy that admits no script from another site. A short
  access token and a revocable refresh token bound the damage.
- The session gateway under `/xotero/web/api`, `/xotero/web/session`, the
  CSRF token and the session origin check are removed. The data API gains
  CORS, the stream accepts a token in its first message and closes when the
  session ends, and the data API gains the file patch route that only the
  gateway had. The stream outlives the access token because the pinned Web
  Library cannot send a new token on an open socket, so closing at the
  token's expiry would drop every stream each ten minutes. The stream
  checks the session again at each delivery.
- One browser check replaces the same-origin and cross-origin pair, because
  the UI and the API always sit on different origins as far as credentials
  go. The reference check with oauth2-proxy and Dex goes with the trusted
  proxy. Federated login brings a provider back into the checks.
- Login, tokens, keys and their expiry are tested in the sandbox
  integration tests, without a browser.
- Storage on its own origin is the deployer's configuration of the proxy
  and the bucket. xotero's checks do not cover it.
- The decision log entries "Authenticate OIDC at a trusted reverse proxy"
  and "Keep `/keys/sessions` and `/login` login sessions" no longer hold.
