# Task order

This file holds the order and dependencies of the open tasks. Task scope and
acceptance live in the [roadmap](ROADMAP.md).

Dependencies are inferred from each task's acceptance criteria. Confirm an edge
against the code when the task starts, and update this file when it changes.

## Prerequisite cleanup

- P1. Pin RustFS to its own nixpkgs input so nixpkgs bumps stop rebuilding the
  patched fixture. Remove the input and the patch once an upstream release
  emits StorageClass in multipart listings.
- P2. Done. Each VM test keeps its Nix wiring and script together in
  `nix/checks/<name>/`; `checks/` holds only the contract inventory.
- P3. Report the missing StorageClass in ListMultipartUploads to RustFS.

## Available features and remaining checks

- 21 and 22a serve pinned metadata, templates, and listing envelopes.
- 25 serves individual settings and checks the version on updates. Task 25 in the
  roadmap lists the remaining contract cases.
- 26 serves short-lived URLs for stored attachments. Chromium reads a
  byte range directly from the bucket and checks that the URL expires.
- 27 supplies the pinned translation engine.
- 33, 34, and 36 are verified in `nixos-operations`. The VM covers the
  database-only migration command, systemd retry limits, single-server
  startup, and readiness during dependency outages.

## Work that can proceed in parallel

- API. Continue 22b, the remaining full-text contract cases in 22c, and the
  writes from 23 as their files become available. Only one change at a time
  owns shared routes, contract data, or VM drivers. Record the verified
  key-list sorts in the Task 22b inventory.
- External Web Library. The pinned UI exercises session edits and separate
  HTTPS origins in both [browser checks](TESTING.md#tier-2-real-browser-web-library).
  Complete the remaining feature coverage and request baselines in Task 39.
- Operations. Finish the runtime limits in 35 and open a restored attachment
  through the pinned Web Library for 37.
- Release. Keep the support inventory and the tested workflow table current
  as each check passes. Run Task 40 and the final audits after the browser
  and operations checks meet the release criteria.

## Dependencies

- 24 uses the single-object reads already in main and needs the remaining
  filters from 22b. Its attachment `enclosure` links depend on the working
  file-view route in 26.
- Task 32 uses the single-object version checks and per-entry batch results
  from 23 to verify Web editing.
- 28 needs the listing behavior in 22b and the engine from 27. Verify exports
  over HTTP with the real engine before the full Web Library workflows in 39.
- 31 needs the routes in 30 for its external UI example. Its backend-only
  install check can proceed independently. 38 needs the completed deployment
  and release guidance from 31.
- 37 needs 33, 26, and the browser login from 32 to verify restored attachments.
- 39 needs 28, both deployment checks from 32, and the remaining Wave D
  contracts used by the pinned client. Finish navigation and editing before
  checking group access removal and file permissions. Then verify PDF,
  full-text, export, citations, and configured services. 40 follows the full
  Web Library feature inventory in 39. Run F1 to F4 against the handoff and
  completed operations work.
- The MCP adapter evaluation needs public search, object detail, group access,
  and attachment full text. Product read tools follow that evaluation and
  the Web Library compatibility handoff in 40. Write tools also need the
  version-checked writes from 23.
