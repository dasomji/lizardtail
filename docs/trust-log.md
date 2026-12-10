# Trust log

## 2026-12-10 · Add `lizardtail prune` for stale registrations

- Case: 47 of 70 registry entries point at removed worktrees; no command removes entries, and hand-editing the registry is forbidden. Deleting dev-host state is one-way but holds no product data.
- Proposal: agent (orchestrator thread) proposed a `prune` command with --dry-run.
- Decision: Daniel chose "Add `lizardtail prune` (Recommended)", whose description included "Reviewed, merged when green, then run once here." Source: AskUserQuestion in the audionautiq-web T3 thread, 2026-12-10.
- Scope: this PR, its merge when green, and one prune run on the dev host.
- Rule: none.
- Link: this PR.
