# ADR 0004: The Web Library module owns the boot page

- Status: Accepted. [ADR 0008](0008-account-login-and-header-credentials.md)
  supersedes the sign-in and CSRF decisions below. The module still builds
  the boot page from its options and has no option for a custom page. The
  page no longer relies on an identity proxy, a sign-in URL,
  `/xotero/web/session` or a CSRF token. It signs in through xotero's login
  page. The consequences about fixture proxies, the reference VM and the
  stored CSRF token no longer hold.
- Replaced by: [ADR 1007](1007-web-and-desktop-client.md). The code follows this record until task 1110
  deletes it
- Date: 2026-12-11

## Context

ADR 0002 left the Web Library entry page to the deployer. The pinned client
cannot run against xotero on its own. A host-side adapter must sign in, fetch
`/xotero/web/config`, route the template request that the client sends to
api.zotero.org, add the session CSRF token to writes, and track the library
version for permanent deletion. Each deployer had to write that adapter. The
VM checks, the operations check, and the demo all copied one test page with a
fixture bearer token.

A model of the browser session found two faults in that page. A tab opened
after sign-in held no CSRF token, so it was read-only and its Sign out
failed. A sign-in from a second tab replaced the session, and the first tab
kept a stale token that a reload did not replace.

## Decision

- `nixosModules.web-library` builds the boot page from its options. The
  deployer supplies the API origin, the identity proxy's sign-in URL, whether
  to list groups, and extra Web Library settings. There is no option for a
  custom page.
- The page sends no identity of its own. The identity proxy authenticates
  the browser on `/xotero/web/session` and answers `401` when it cannot. The
  page then opens the sign-in URL once and finishes the sign-in when the
  browser returns.
- Tabs of one browser share the session's CSRF token through `localStorage`
  and keep a per-tab copy in `sessionStorage` that a `storage` event updates.
  A tab with a live session and no token offers Sign in.
- The module does not configure TLS, the identity proxy, or the API routes.

The rest of ADR 0002 stands.

## Consequences

- The VM checks, the operations check, and the demo serve the page that
  deployers serve. Their fixture proxies map a request without an
  `Authorization` header to the default fixture user.
- A change to the adapter is a module change, verified by the browser checks
  and the reference VM with oauth2-proxy and Dex.
- The CSRF token persists in `localStorage` after the browser closes. It is
  useless without the session cookie, which expires with the server session.
