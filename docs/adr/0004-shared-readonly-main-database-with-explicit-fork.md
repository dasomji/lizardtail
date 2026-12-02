# 0004: Shared read-only main database with explicit fork

Status: Accepted, implemented (LIZARDTAIL-9, requested by Daniel 2026-12-02).

## Context

[ADR 0002](0002-per-instance-data-isolation.md) gives every feature a private
PostgreSQL copy on first start. For larger development datasets (audionautiq's
main dump is about 81 MB) most worktrees never write, yet each one pays a dump,
restore and volume. Main also wrote an unbounded automatic backup on every
`finish` (47 files, 3.6 GB), and there was no supported way to rebuild main from
a committed sanitized seed.

## Decision

Projects can opt in with `database.features: "shared-readonly"` (PostgreSQL only;
default `copy` is unchanged); main's registered manifest must opt in as well.
`src/managed/resources.ts` then gives an unforked feature a `DATABASE_URL` for
main's `app` database on main's existing loopback port, using the login role
`lizardtail_readonly`. `src/managed/readonly.ts` defines its privileges:

- No role memberships; explicit `USAGE` on the app's schemas and `SELECT` on
  their tables and sequences, plus default privileges for future ones created by
  `postgres`.
- A marked `pg_hba.conf` block allows the role only into `app` (SCRAM) and
  rejects it everywhere else.
- Default `PUBLIC` privileges that would let it persist something (`TEMPORARY`
  on `app`, `EXECUTE` on the large-object creators and on `SECURITY DEFINER`
  routines) move to the existing non-superuser roles. Lizardtail's own app login
  is the superuser `postgres`, so the app is unaffected.
- One transaction applies the grants, validates every effective write path
  (role attributes, memberships, database/schema create, table and column
  writes, sequences, routines, large objects, foreign servers, `pg_authid`, the
  hba rules) and only then sets `LOGIN`. A failed check rolls back, leaves the
  role `NOLOGIN` and ends its sessions. Main's migrations suspend the login and
  re-validate afterwards, so later objects are checked before readers return.
- The server receives only a client-computed SCRAM verifier. The password lives
  in main's private `readonly.json`; plan/status never print it.
  `default_transaction_read_only` on the role is defence in depth only.

Everything stays read-only until `lizardtail db fork` explicitly creates the
feature's private copy through the existing clone path and restarts the feature
if it was running. The feature's own `database.ready` marks the fork; finished
features never provision again. `db migrate` on an unforked feature fails with a
hint to fork; `up` skips migrations.

`lizardtail db reset --instance main` fences `app` (login disabled, `CONNECT`
revoked from `PUBLIC`, sessions terminated), writes a backup and proves it
restores, journals `reset.json`, then drops/recreates, migrates and seeds under
the fence. A retry resumes from the journal, also after a crash between drop and
create, and never re-dumps the empty or partial database; nothing is pruned while
the journal exists, so the pre-reset backup stays pinned.

Dumps stream bytes to a private temporary file, must contain pg_dump's completion
marker and are renamed into place. The previous code decoded each 64 KiB pipe
chunk separately, corrupting multi-byte characters that crossed a boundary.
Retention is opt-in through `database.keepBackups`; without it every automatic
backup is kept, and `import.sql` is never pruned.

## Consequences

Unforked features cost no copy and see main's live data and schema, including
main's later migrations. A feature with migrations, or any flow that writes (a
login that stores a session, uploads that record rows), needs a fork before it
works. Main's `down`, `finish`, migrations or `reset` interrupt shared sessions; a
feature's `up`, `exec` or `refresh` starts main's database again. In main,
non-superuser roles created after the last validation do not inherit the moved
`PUBLIC` privileges. Table, column or sequence write grants to `PUBLIC` are not
rewritten: they make Lizardtail refuse shared access until revoked. Superuser
clients outside Lizardtail are not fenced during a reset.

## Rejected alternatives

- PostgreSQL template cloning (`CREATE DATABASE … TEMPLATE app`) for forks: it
  works only inside one server, so features would have to live in main's
  container, the shared lifecycle ADR 0002 rejected. It also requires that no
  other session be connected to the template, so every fork would have to
  terminate main's app and all shared read-only sessions. The existing
  pg_dump/restore path keeps per-instance volumes and cleanup ownership.
- Read-only by `default_transaction_read_only` alone: a client can turn it off.
- `pg_read_all_data`: it is cluster-wide, includes system relations such as
  `pg_authid` on PostgreSQL 17, and with the default `PUBLIC CONNECT` reaches
  every database on the server.
- Revoking `CONNECT` from `PUBLIC` on main's other databases: the hba block
  restricts only this role and leaves other roles' access unchanged.
- Forking automatically on the first migrate or write: see
  [implicit fork](../out-of-scope/implicit-fork-on-write.md).
