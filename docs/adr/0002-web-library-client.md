# ADR 0002: Web Library as the only human-facing client

- Status: Accepted. [ADR 0008](0008-account-login-and-header-credentials.md)
  supersedes two of the decisions below. xotero no longer owns an
  OIDC-backed session, a browser configuration route or a session-bound
  gateway, and no trusted reverse proxy verifies OIDC claims. `/keys/sessions`
  and `/login` no longer exist. The three consequences about the login
  session path, `loginKdfKeyFile` and the `login_sessions` table no longer
  hold. The rest stands.
- Replaced by: [ADR 1007](1007-web-and-desktop-client.md). The code follows this record until task 1110
  deletes it
- Date: 2026-11-02

## Context

xotero started as a sync target for a URL-patched Zotero desktop app. ADR 0001
also left room for later custom clients, and the earlier roadmap planned a
dedicated agent-first client and a custom browser client.

Supporting several client surfaces multiplies packaging, compatibility testing,
and credential boundaries. Upstream `zotero/web-library` already covers the library
workflows that this server needs.

## Decision

- Pinned upstream `zotero/web-library` is the only human-facing client target.
- xotero ships the backend. The deployer supplies the pinned UI assets through
  a separate host. The host can share a public HTTPS origin with xotero
  through a reverse proxy or use a configured API on a separate HTTPS origin.
  A release of either component can be deployed independently.
- Desktop Zotero support ends. The patched `zotero` package and
  `homeModules.zotero` are removed from the supported outputs.
- There is no dedicated client and no custom browser client.
- xotero owns OIDC-backed, server-side sessions and the browser configuration
  and session-bound API gateway. The trusted reverse proxy verifies OIDC claims.
- `/keys/sessions` and `/login` stay available as a browser-approved way to issue
  user-owned API keys.
- Future MCP tools use the public HTTP API with user-owned keys. The adapter
  inherits API permissions and revocation from xotero.

This supersedes the custom-client direction in ADR 0001. The rest of ADR 0001
stands.

## Consequences

- Compatibility follows requests from pinned Web Library. The browser gate
  loads separately served assets and checks their requests to xotero.
- The backend release installs without a UI package. Web Library compatibility
  and production readiness each need their own evidence.
- The login session path remains a credential-issuing surface, so it stays under
  the same authorization and test coverage as other key paths. It keeps
  `loginKdfKeyFile` and the `login_sessions` table.
- Keeping the login path does not make desktop Zotero a supported client.
- Removing the login path later needs a new decision, a forward migration, and
  test migration.
