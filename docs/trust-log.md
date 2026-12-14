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

## 2026-12-14 · Merge #10 (weekly dependency update) under R1

- Case: weekly dependency PR #10 changes only devDependency ranges in `package.json` and the matching `package-lock.json` entries: @types/node ^22.20.8, prettier ^3.10.3, tsx ^4.23.16, typescript ^5.9.3 (all patch/minor; no migration or configuration change). The AWS SDK bump (@aws-sdk/client-s3 and s3-request-presigner 3.1127 → 3.1189) was held back: its @smithy/node-http-handler 4.14 keeps the socket idle timeout armed while response bodies stream, no test here covers the storage clone path (`resources.ts` startStorage), and the same bump fails a real S3 write test with ECONNRESET in AI-Capella#13. Cross-family consequence check (Claude Opus): agree. Affects only Daniel; nothing deploys on merge (publish runs on `v*` tags; installs update on a pull and rebuild).
- Proposal: audit run 2026-12-14; merge once CI is green on the exact head carrying this entry.
- Decision: rule R1 (dependency PRs, level 3) in the installed register, kitchen release 9d0f05a2ae.
- Scope: this PR only; squash merge after green CI on the head; an exact revert is covered on failure.
- Rule: R1.
- Link: https://github.com/dasomji/lizardtail/pull/10
