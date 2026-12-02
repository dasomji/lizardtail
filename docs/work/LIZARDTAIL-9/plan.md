# LIZARDTAIL-9 plan

Outcome: opt-in `database.features: "shared-readonly"` (PostgreSQL), explicit
`db fork`, main `db reset` with `database.seed`, and `database.keepBackups`
retention for main's automatic backups. Default behaviour (`copy`) unchanged.

Owner: one implementation agent (delegated by the orchestrator thread); no
sub-delegation. Single coherent chunk, serialized in this worktree.

| Chunk                                                                      | Files                                                                                                      | Status |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------ |
| Manifest options and validation                                            | `src/managed/config.ts`                                                                                    | done   |
| Read-only role, shared values, fork/reset/backup helpers                   | `src/managed/resources.ts`                                                                                 | done   |
| CLI: `db fork`, `db reset`, migrate refusal, up/exec/status, finish backup | `src/managed/cli.ts`                                                                                       | done   |
| Unit/CLI tests                                                             | `tests/managed.test.ts`                                                                                    | done   |
| L3 journey with a real PostgreSQL wire client                              | `scripts/smoke-shared.mjs`, `scripts/pg-wire.mjs`, `scripts/verify-app.mjs`, `tests/smoke-cleanup.test.ts` | done   |
| Docs, ADR 0004, out-of-scope, glossary                                     | `docs/managed*.md`, `docs/adr/0004-*`, `docs/out-of-scope/*`, `GLOSSARY.md`, `docs/agents/verify.md`       | done   |

Blockers: none. Door: one-way (new secret handling, data deletion in backup
retention and main reset); needs Daniel's per-PR G7 approval. Delete this
directory before merge.
