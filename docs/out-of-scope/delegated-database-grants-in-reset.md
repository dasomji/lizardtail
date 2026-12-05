# Delegated database grants in main reset

`lizardtail db reset --instance main` refuses to start while main's `app`
database ACL has a grant option (`GRANT … WITH GRANT OPTION`) or an entry
granted by a role other than the database owner (a delegated grantor chain).
It names the offending entries; revoke them (`REVOKE GRANT OPTION FOR … CASCADE`)
and grant again as the owner or a superuser, then rerun.

The swap-by-rename reset replays the previous database's ACL on the new `app`
as the superuser, which PostgreSQL records as grants by the owner, and then
requires an exact match. Reproducing delegated chains needs replaying each entry
as its original grantor in dependency order. Lizardtail runs on a single-user
development host where main's grants come from its owner, so that machinery
would add risk for no current project. Decided in review of LIZARDTAIL-9
(PR #6, follow-up 4). Evidence: `assertResettable` and `copyDatabaseAcl` in
`src/managed/resources.ts`; the refusal is exercised by
`scripts/smoke-shared.mjs`. See
[ADR 0004](../adr/0004-shared-readonly-main-database-with-explicit-fork.md).
