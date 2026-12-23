# Local agent instructions

## Documentation commit policy

- Documentation is public. `README.md`, `AGENTS.md`, and `docs/**` are committed.
- Commit documentation separately from code, configuration, migrations, and
  tests.
- Before committing documentation, check it for secrets, private hostnames, and
  local paths.

## Documentation layout

- `docs/DESIGN.md` describes what exists. Keep plans out of it.
- `docs/API.md` holds the wire contract.
- `docs/API-NEXT.md` drafts the API that the ADRs from 1000 on propose. No code
  serves it.
- `docs/ROADMAP.md` holds plans, current work, and technical debt.
- `docs/TASK.md` holds the order and dependencies of open tasks.
- `docs/TESTING.md` holds verification tiers.
- `docs/UPSTREAM.md` tracks upstream bugs and xotero compatibility findings.
- `docs/adr/` holds the reasons for decisions. The ADRs from 1000 on describe the
  second generation and are proposals until their status says otherwise. Until
  then the ADRs below 1000 hold.

## Upstream compatibility

- Check the pinned dependency and relevant upstream source before assigning a
  defect. Record upstream bugs in the dedicated section of `docs/UPSTREAM.md`.
- Record the affected revision, user impact, evidence, and issue or fix link
  when available. Distinguish source findings from runtime reproductions.
- Record xotero behavior and fixture defects separately, including any local
  impact of a related upstream bug. Verify release inclusion before marking
  a fix available to xotero.

## Code commit policy

- Commit code, configuration, migrations, and tests in logical, atomic units.
- Each commit must have one coherent purpose and include the tests or fixtures
  needed to verify that purpose.
- Do not mix unrelated cleanup, dependency upgrades, refactors, or behavior
  changes in one commit.
- Before committing, inspect both the working tree and staged diff, then stage
  only the files and hunks belonging to that unit.
- Run verification proportional to the change before creating the commit.
- Keep all documentation changes out of code commits.

## Remote repository policy

- Do not run `git push` or otherwise update remote Git refs unless the user asks
  for that action in the current request.
- Rebase standalone pull requests onto current `main`. Check that
  `git rev-list --merges origin/main..HEAD` is empty before queueing them
  with `gh pr merge --auto --rebase`.
- For a GitHub stack, confirm that its destination is `main` and that it
  contains no merge commits. Starting at the lowest unmerged PR, verify each
  current head, required CI apart from the queue's own check, and operator
  approvals. Stop at the first PR with an unmet condition.
- Add the `merge-queue` label only to the highest PR in that verified,
  contiguous portion of the stack. Let gitea-mq test and land the queued
  portion against current `main`. Keep the queued branches and bases stable,
  then confirm that every intended PR merged before extending the queue.

## Agent coordination

- The root agent owns production code, documentation synthesis, integration,
  staging, and commits.
- Give every subagent a base commit, one bounded slice, explicit read scope, an
  exclusive write allowlist, the expected red/green result, and a verification
  tier.
- Only one agent may write a path. Run research and review in parallel.
- Subagents never stage, commit, amend, rebase, reset, or push.
- Handoffs contain: scope, base, evidence, observed contract, xotero gap, files
  touched, verification command/task ID/exit status, risks, and next atom.

## Verification

- Test API behavior that needs only the `xotero` binary, PostgreSQL, and
  RustFS in the sandbox integration tests under `integration/`.
  `checks.x86_64-linux.integration` runs them.
- Check the client in `client/` with `npm run lint`, `npm test` and
  `npm run build`. After a change of the API, write its types again with
  `cargo test -p xotero write_the_types_of_the_client -- --ignored`.
- Use a NixOS VM check only for behavior that a deployment shows: the NixOS
  module, systemd units, the Web Library in a browser, several hosts, restore,
  and latency to the visible result of a browser journey. See
  `docs/TESTING.md` for the tiers.
- Use real PostgreSQL and RustFS. Attachment downloads follow RustFS pre-signed
  URLs.
- Web Library is the only supported client. Never launch or modify an installed
  Zotero app or a normal profile or data directory.
- Build temporary runtimes from a `git+file://` flake so ignored Cargo targets
  and other scratch files never enter the Nix source closure.
- Cleanup requires confirmed results and exact recorded pueue task IDs. Never use
  a group-wide kill or broad deletion.
- A VM check's output path is a directory of result files, such as `*.log`
  and `*.json`. List it before reading a file in it. The test driver's own
  log is not there. Read it with `nix log <drv>`.
- Search a long log with `rg` for the failing lines, or read its end with
  `tail`. Never read a whole run log, and pass a `limit` with every `offset`.
