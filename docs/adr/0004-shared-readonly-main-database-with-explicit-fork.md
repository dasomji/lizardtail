# 0004: Shared read-only main database with explicit fork

Status: Accepted, implemented (LIZARDTAIL-9, requested by Daniel 2026-12-02).

## Context

[ADR 0002](0002-per-instance-data-isolation.md) gives every feature a private
PostgreSQL copy on first start. For larger development datasets (audionautiq's
main dump is about 81 MB) most worktrees never write, yet each one pays a dump,
restore and volume. Main also wrote an unbounded automatic backup on every
`finish` (47 files, 3.6 GB), and there was no supported way to rebuild main from
a committed sanitized seed.

## Threat model

Shared read-only mode protects main against two things:

- accidental writes by dev tools and agents running in unforked features;
- data loss in main during reset, finish and backup retention.

It does not defend against a hostile local client that holds superuser
credentials (main's `postgres` password is in the same user's private state).
The host is single-user. These residual risks are accepted on that basis:

- Superuser clients outside Lizardtail can connect during a reset fence and
  can change privileges at any time.
- The shared login can change its own password (any role may). Readers then
  fail to authenticate until the next `up`, `exec` or `refresh` of a shared
  feature re-applies the verifier from `readonly.json`.
- A grant made by a non-owner grantor (with grant option) survives the fence's
  superuser `REVOKE`; the fence then fails closed instead of resetting.
- Explicit `lizardtail exec` output is the caller's own and is not redacted.

## Decision

Projects can opt in with `database.features: "shared-readonly"` (PostgreSQL only;
default `copy` is unchanged). The registered main's manifest decides the mode for
every feature, so a worktree whose own manifest predates the option still gets
shared access while main opts in; a feature that already has a private copy keeps it.
`src/managed/resources.ts` then gives an unforked feature a `DATABASE_URL` for
main's `app` database on main's existing loopback port, using the login role
`lizardtail_readonly`. `src/managed/readonly.ts` defines its privileges:

- No role memberships; explicit `USAGE` on the app's schemas and `SELECT` on
  their tables and sequences, plus default privileges for future ones created by
  `postgres`.
- A marked `pg_hba.conf` block allows the role only into `app` (SCRAM) and
  rejects it everywhere else. The file is written next to the live one and
  renamed into place (the previous version stays as `.lizardtail.prev`). After
  the reload, `pg_hba_file_rules` must show no errors and Lizardtail's three
  rules first (in rule order across include files on PostgreSQL 16+), and real
  connections must succeed into `app` and be rejected for `postgres`. Any
  failure restores the previous file and reloads.
- Default `PUBLIC` privileges that would let it persist something (`TEMPORARY`
  on `app`, `EXECUTE` on the large-object creators and on `SECURITY DEFINER`
  routines) are revoked from `PUBLIC` and granted back only to the
  non-superuser roles that effectively held them. Lizardtail's own app login is
  the superuser `postgres`, so the app is unaffected.
- One transaction applies the grants, validates every effective write path
  (role attributes, memberships, database/schema create, table and column
  writes, `MAINTAIN` on PostgreSQL 17+, sequences, routines, large objects,
  foreign servers, any column of `pg_authid`, the hba rules) and only then sets
  `LOGIN`. A failed check rolls back, leaves the role `NOLOGIN` and ends its
  sessions.
- Every main update path (`db migrate`, `up`, `refresh`, `finish`) uses one
  order: disable the login, terminate its sessions and wait until they are gone,
  run update commands and migrations, re-validate, and only then re-enable.
- The server receives only a client-computed SCRAM verifier. The password lives
  in main's private `readonly.json`. Lizardtail redacts it from its own errors,
  `status`, `doctor`, `logs` and from the captured output of shared features'
  services. `default_transaction_read_only` on the role is defence in depth only.

Everything stays read-only until `lizardtail db fork` explicitly creates the
feature's private copy through the existing clone path and restarts the feature
if it was running. The feature's own `database.ready` marks the fork; finished
features never provision again. `db migrate` on an unforked feature fails with a
hint to fork; `up` skips migrations.

`lizardtail db reset --instance main` is a journaled state machine
(`src/managed/reset.ts`). Before the fence goes up, `reset.json` records `app`'s
database ACL and owner and whether main's preview was running. Then:

1. `fencing`: stop main's preview, disable the shared login, revoke `CONNECT`
   from every non-superuser grantee (`PUBLIC` and direct grants), wait until no
   client session remains, and write a full-fidelity backup (`pg_dump --create`:
   owners, ACLs, database settings) that must restore into a throwaway cluster.
   A failure here restores the journaled ACL, removes the journal and restarts
   main: nothing changed.
2. `backed-up` (verified backup pinned): drop, recreate with connections
   disallowed until `CONNECT` is revoked from `PUBLIC`, migrate and seed as the
   superuser. A rerun repeats this phase on a fresh database.
3. `seeded`: restore the journaled ACL exactly.
4. `unfenced`: re-enable shared readers, remove the journal, apply retention and
   restart the preview. A rerun from here only cleans up; it never drops again.

While the journal exists, main's `up`, `exec`, `refresh`, `db migrate` and every
feature's `finish` refuse, features cannot connect, and nothing is pruned. Because
the backup is taken under the fence, it ends with a marked Lizardtail block that
restores the pre-fence database ACL.

Dumps stream bytes to a private temporary file and are renamed into place only
if pg_dump's completion footer is the end of the file (followed only by the
`\unrestrict` key matching the dump's `\restrict`, or Lizardtail's complete
trailer). The previous code decoded each 64 KiB pipe chunk separately,
corrupting multi-byte characters that crossed a boundary.
Retention is opt-in through `database.keepBackups`; without it every automatic
backup is kept, and `import.sql` is never pruned.

## Consequences

Unforked features cost no copy and see main's live data and schema, including
main's later migrations. A feature with migrations, or any flow that writes (a
login that stores a session, uploads that record rows), needs a fork before it
works. Main's `down`, `refresh`, `finish`, migrations or `reset` interrupt shared
sessions; a feature's `up`, `exec` or `refresh` starts main's database again. In
main, non-superuser roles created after the last validation do not inherit the
moved `PUBLIC` privileges. Table, column, `MAINTAIN` or sequence write grants to
`PUBLIC` are not rewritten: they make Lizardtail refuse shared access until
revoked. A recreated main gets its old database ACL and owner back but not
database-level settings (`ALTER DATABASE … SET`); the pre-reset backup keeps
them. A crash after the reset journal is removed leaves main's preview stopped
until `lizardtail up --instance main`. Reverting this feature does not undo the
hba block or the privileges moved off `PUBLIC` in an opted-in main.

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
- Verifying a backup in a scratch database inside main's cluster: a fixed name
  can collide with (and then drop) an existing database, and a `--create` dump
  names its database. A throwaway cluster in a fresh temporary directory inside
  main's container, with the roles but not their passwords, cannot collide and
  leaves main's cluster untouched.
- `ALLOW_CONNECTIONS false` on the live `app` during a reset: it also blocks the
  superuser that dumps, migrates and seeds. It is used only on the new database
  between `CREATE` and the `CONNECT` revocation.
- Fencing through `pg_hba.conf` instead of the ACL: it would keep the dumped ACL
  unchanged, but needs per-role rules that preserve the superuser's auth method;
  the ACL fence plus the backup's ACL trailer is simpler to verify.
- Forking automatically on the first migrate or write: see
  [implicit fork](../out-of-scope/implicit-fork-on-write.md).
