# Implicit fork on write or migrate

With `database.features: "shared-readonly"`, Lizardtail never forks a feature's
database automatically, whether on `db migrate`, on `up` with pending migrations
or after a refused write. Daniel decided on 2026-12-02 (LIZARDTAIL-9) that
everything stays read-only until `lizardtail db fork` is run explicitly.

A silent fork would hide when a worktree starts carrying its own data, cost a
full copy at an unpredictable moment, and make "my write landed somewhere" harder
to reason about than a clear database error. `db migrate` instead fails with a
hint to fork, and writes fail at the database through the role's privileges.

See [ADR 0004](../adr/0004-shared-readonly-main-database-with-explicit-fork.md)
and `src/managed/cli.ts` (`forkHint`, `fork`).
