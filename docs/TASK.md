# Task order

This file holds the order and dependencies of the open tasks. Task scope and
acceptance live in the [roadmap](ROADMAP.md).

Dependencies are inferred from each task's acceptance criteria. Confirm an edge
against the code when the task starts, and update this file when it changes.

## Prerequisite cleanup

- P1. Done. The VM uses the upstream RustFS flake with the root nixpkgs input.
  [xotero PR 128](https://github.com/mulatta/xotero/pull/128) removed the
  RustFS source patch.
- P2. Done. Each VM test keeps its Nix wiring and script together in
  `nix/checks/<name>/`. The root `checks/` directory holds the contract inventory.
- P3. Done upstream in [RustFS PR 9835](https://github.com/rustfs/rustfs/pull/9835).
  The locked RustFS revision includes the multipart listing fix.
- Keep the separate Nix-applied rust-s3 signing patch until a released SDK fix
  passes the multipart checks in the Nix build and direct Cargo build. Track
  [rust-s3 PR 488](https://github.com/durch/rust-s3/pull/488).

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

The [contract inventory](../checks/contracts/data/web-api.json) owns the proof
state for each API case. The table identifies the next work for each open
numbered task.

| Task | Available now | Next work |
| --- | --- | --- |
| 22 | Listing envelopes and paging, named key-list sort VM cases, full-text indexing and per-item writes | Finish filter, tag, version, and full-text wire proofs in the sync and key-auth VMs. |
| 23 | Conditional single writes and mixed batch outcomes | Complete exact personal and group wire cases for single and batch operations. |
| 24 | Children, nested collections, and personal publications scenarios | Finish hierarchy and publications wire proofs, indexes where needed, and group author metadata. |
| 25 | Read and version-checked settings writes | Close partial single and bulk fixtures and the remaining list and failure cases. |
| 29 | Source-built pinned packages and a static NixOS module | Verify the required assets across all pinned workflows and reconcile the evidence. |
| 30 | Session gateway, origin and CSRF behavior, and personal and selected group edits | Complete the proxy and session contract proofs. |
| 31 | Backend-only package and NixOS check | Prove a reproducible external UI deployment example. |
| 32 | Shared and split HTTPS browser checks | Reconcile browser and session proofs with Tasks 30 and 39. |
| 35 | SIGTERM, in-flight drain, and drain deadline | Finish database, HTTP, and object storage limits. |
| 37 | Database and bucket restore, Web session, and signed attachment bytes | Open restored attachments in the pinned browser. |
| 39 | [Verified workflows](TESTING.md#verified-web-library-workflows), including native personal streaming | Close the journey gaps and collect request and timing baselines. |
| 40 and F1–F4 | Published support criteria and individual evidence | Complete the compatibility handoff, operations gates, and final audits. |

For the single-user upgrade criterion, the VM checks already cover v7 identity
migration, v13 populated database startup, and a legacy attachment download.
Collect the supported schema and storage steps into one reproducible migration
procedure and exercise it before the alpha gate.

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
- Task 32 already exercises version-checked editing and stale-edit recovery.
  Finish the remaining Task 23 contract proofs before closing the gateway and
  browser evidence.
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
