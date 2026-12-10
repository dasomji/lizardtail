# Trust log

## 2026-12-10 · Add `lizardtail prune` for stale registrations

- Case: 47 of 70 registry entries point at removed worktrees; no command removes entries, and hand-editing the registry is forbidden. Deleting dev-host state is one-way but holds no product data.
- Proposal: agent (orchestrator thread) proposed a `prune` command with --dry-run.
- Decision: Daniel chose "Add `lizardtail prune` (Recommended)", whose description included "Reviewed, merged when green, then run once here." Source: AskUserQuestion in the audionautiq-web T3 thread, 2026-12-10.
- Scope: this PR, its merge when green, and one prune run on the dev host.
- Rule: none.
- Link: this PR.

## 2026-12-10 · Smoke images PostgreSQL 17.12 and SeaweedFS 4.56 (PR 9)

- Case: security refresh of the L3 smoke fixture images. Affects only Daniel (dev tooling); no runtime code; if wrong, L3 journeys fail and a revert undoes it in seconds. A merge does not publish (publish runs on `v*` tags only).
- Proposal: agent (thread "Service-Updates ohne Breaking Changes", audit item 24) stopped at merge-ready because no register rule covers test-fixture images.
- Decision: Daniel, "lizardtail 9 kann gemerged werden"; T3 thread "Audit-Entscheidungen", 2026-12-10.
- Scope: this PR's merge.
- Rule: none.
- Link: https://github.com/dasomji/lizardtail/pull/9
