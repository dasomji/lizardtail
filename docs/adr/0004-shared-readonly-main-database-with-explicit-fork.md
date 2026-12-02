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
default `copy` is unchanged). `src/managed/resources.ts` then gives an unforked
feature a `DATABASE_URL` for main's database on main's existing loopback port,
using the login role `lizardtail_readonly`. The role has `pg_read_all_data`
(SELECT and schema USAGE, no sequence USAGE) and no other membership; Lizardtail
revokes `CREATE` on `public` from `PUBLIC` and, whenever a shared feature starts, refuses
shared access if the role has any effective create, table-write or sequence-advance
privilege. `default_transaction_read_only` is set on the role only as defence in
depth: a client can `SET` it off, so it is not the enforcement. The role's
password lives in main's private `readonly.json`; plan/status never print it.

Everything stays read-only until `lizardtail db fork` explicitly creates the
feature's private copy through the existing clone path and restarts the feature
if it was running. The feature's own `database.ready` marks the fork. `db migrate`
on an unforked feature fails with a hint to fork; `up` skips migrations.
`lizardtail db reset --instance main` backs up main, disables and terminates the
read-only sessions, recreates the database empty, runs `migrate` and then
`database.seed`; a `reset.json` marker blocks shared access and forks until a
reset succeeds. Automatic backups keep the newest `database.keepBackups`
(default 10) and never touch `import.sql`.

## Consequences

Unforked features cost no copy and see main's live data and schema, including
main's later migrations. A feature with migrations, or any flow that writes (a
login that stores a session, uploads that record rows), needs a fork before it
works. Main's `down`, `finish` or `reset` interrupts shared sessions; a feature's
`up`, `exec` or `refresh` starts main's database again. Privilege enforcement
assumes main's schema does not grant writes to `PUBLIC`; the setup check refuses
such grants rather than silently allowing them. `SECURITY DEFINER` functions or
large-object creation remain possible paths that privileges on tables do not cover.
Retention now deletes older automatic backups for every project with a database,
not only shared-readonly ones.

## Rejected alternatives

- PostgreSQL template cloning (`CREATE DATABASE … TEMPLATE app`) for forks: it
  works only inside one server, so features would have to live in main's
  container, the shared lifecycle ADR 0002 rejected. It also requires that no
  other session be connected to the template, so every fork would have to
  terminate main's app and all shared read-only sessions. The existing
  pg_dump/restore path keeps per-instance volumes and cleanup ownership.
- Read-only by `default_transaction_read_only` alone: a client can turn it off.
- Forking automatically on the first migrate or write: see
  [implicit fork](../out-of-scope/implicit-fork-on-write.md).
