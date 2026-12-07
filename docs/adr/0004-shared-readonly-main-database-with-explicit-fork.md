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
- data loss in main during reset, finish and backup retention: a reset never
  destroys main's data, it only renames it aside.

It does not defend against a hostile local client that holds superuser
credentials (main's `postgres` password is in the same user's private state).
The host is single-user. These residual risks are accepted on that basis:

- Superuser clients outside Lizardtail can connect during a reset fence and
  can change privileges at any time.
- The shared login can change its own password (any role may). Readers then
  fail to authenticate until the next `up`, `exec` or `refresh` of a shared
  feature re-applies the verifier from `readonly.json`.
- Previous databases (`app_prev_<ts>`) keep main's original ACL, so a
  non-superuser role that could connect to main can still open one by its name.
  Lizardtail never points a client at them, and the shared login's hba rules
  allow only `app`.
- Explicit `lizardtail exec` output is the caller's own and is not redacted.
- Grant options and delegated grantor chains on main's database are not
  supported by `db reset`; it refuses to start while any exist (see
  [delegated database grants](../out-of-scope/delegated-database-grants-in-reset.md)).

## Decision

Projects can opt in with `database.features: "shared-readonly"` (PostgreSQL only;
default `copy` is unchanged). The registered main's manifest decides the mode for
every feature, so a worktree whose own manifest predates the option still gets
shared access while main opts in; a feature that already has a private copy keeps it.
`src/managed/resources.ts` then gives an unforked feature a `DATABASE_URL` for
main's `app` database on main's existing loopback port, using the login role
`lizardtail_readonly`. `src/managed/readonly.ts` defines its privileges:

- No role memberships; a direct `CONNECT` grant on `app` (so it does not depend
  on `PUBLIC`), explicit `USAGE` on the app's schemas and `SELECT` on their
  tables and sequences, plus default privileges for future ones created by
  `postgres`.
- A marked `pg_hba.conf` block allows the role only into `app` (SCRAM) and
  rejects it everywhere else. The file is written next to the live one and
  renamed into place (the previous version stays as `.lizardtail.prev`).
  Nothing is written while the on-disk configuration already has errors
  (`pg_hba_file_rules`, and `pg_file_settings` apart from values that only
  wait for a restart): main would not come back from a restart. The candidate
  file is then checked the same way, as the server parses it from disk (no
  errors, Lizardtail's three rules first in rule order across include files on
  PostgreSQL 16+), before anything loads it. When the block is new or changed
  (opting in), main's server is restarted once, so the loaded policy is
  exactly the file rather than whatever a reload accepted; an unchanged file is
  only reloaded. A durable marker (`hba-restart.json`) written before the file
  is replaced and removed only after the whole validation succeeded makes a
  run interrupted between replacement and restart restart on the next try.
  If the server does not come back, the previous file is put back with the
  server stopped (a throwaway container of the same image on the same volume)
  and main is started again. Real connections then probe the loaded policy
  while the role is still `NOLOGIN`: into `app` the server must get as far as
  authenticating and refuse with "not permitted to log in" (the allow rule
  and SCRAM matched), a wrong password must fail authentication (so the rule
  is a password method, not `trust`), and into `postgres` it must refuse with
  "pg_hba.conf rejects connection". Any failure first disables the login and
  drains its sessions, then restores the previous file (only if this run
  replaced it) and reloads.
- Default `PUBLIC` privileges that would let it persist something (`TEMPORARY`
  on `app`, `CREATE` on schema `public` (a default up to PostgreSQL 14),
  `EXECUTE` on the large-object creators and on `SECURITY DEFINER` routines)
  are revoked from `PUBLIC` and granted back only to the non-superuser roles
  that effectively held them, so a non-superuser migration role keeps them. Lizardtail's own app login is
  the superuser `postgres`, so the app is unaffected.
- One transaction applies the grants and validates every effective write path
  (role attributes, memberships, database/schema create, table and column
  writes, `MAINTAIN` on PostgreSQL 17+ including views, materialized views and
  foreign tables, sequences, routines, large objects, foreign servers, any
  column of `pg_authid`, the hba rules) with the role `NOLOGIN`. Only after the
  hba probes pass does a separate transaction validate again and set `LOGIN`.
  A failed check rolls back, leaves the role `NOLOGIN` and ends its sessions.
- Re-validating a login that is already enabled (every shared feature's `up`
  and `exec`) first runs the same checks without changing anything: the
  contract and the on-disk hba rules (read-only SQL), no pending-restart
  marker or configuration errors, and real connections (the right password
  connects to `app`, a wrong one is rejected, `postgres` is refused). If all
  pass, the role stays `LOGIN` and other shared features keep connecting;
  only a failed check runs the disable-then-enable path above.
- Every main update path (`db migrate`, `exec`, `up`, `refresh`, `finish`)
  uses one order: disable the login, terminate its sessions and wait until
  they are gone, run update commands, migrations or the exec'd command,
  re-validate (for `db migrate` and `exec` also when the command failed), and
  only then re-enable. `exec` on main may run a migration too, and a grant it
  adds must not reach shared features before the re-validation.
- The server receives only a client-computed SCRAM verifier. The password lives
  in main's private `readonly.json`. Lizardtail redacts it from its own errors,
  `status`, `doctor`, `logs` and from the captured output of shared features'
  services. `default_transaction_read_only` on the role is defence in depth only.

Everything stays read-only until `lizardtail db fork` explicitly creates the
feature's private copy through the existing clone path and restarts the feature
if it was running. The feature's own `database.ready` marks the fork; finished
features never provision again. `db migrate` on an unforked feature fails with a
hint to fork; `up` skips migrations.

`lizardtail db reset --instance main` (PostgreSQL main only) swaps databases
by rename and never destroys main's data (`src/managed/reset.ts`). Before
anything changes it refuses grant options or grants made by another role on
`app` and list settings that pg_dump's rules cannot parse. `reset.json` is
written durably (file and directory fsynced) before every step that destroys
or exposes something; it records the start time `<ts>`, the OID, owner,
encoding and locale of `app`, and whether main's preview was running. Then:

1. `prepared`: stop main's preview, disable the shared login and wait until no
   session on `app` or of the reader remains. Dump `app` to an extra
   `backup-<ms>.sql` (plain and importable; cheap insurance, not what protects
   the data). Journal the attempt's name, `app_reset_<ts>_<attempt>`, then
   `CREATE DATABASE` it from `template0` with the original owner, encoding and
   locale and connections disallowed; revoke `CONNECT` from `PUBLIC` and the
   owner, verify no non-superuser can connect, allow connections, and journal
   its OID. While it is still fenced, give it the original's database-level
   settings (`ALTER DATABASE … SET`, `ALTER ROLE … IN DATABASE … SET`), written
   as pg_dump writes them: scalar values as string literals, list settings
   split by pg_dump's `SplitGUCList` rules. They are then compared with the
   original's: list settings (`GUC_LIST_INPUT`, e.g. `search_path`) element
   by element, since the server re-joins the elements with `, ` (a value set
   with `FROM CURRENT` may be stored as `public,pg_catalog`), scalars exactly.
   A failure drops only that database (journaled OID and name; no project
   command ran on it), removes the journal and restarts main.
2. `created`: record `app_prev_<ts>` in the ledger (`previous.json` in main's
   state directory), rename `app` to it, then rename the new database to
   `app`. Each rename attempt is its own session, so it sees sessions fresh,
   terminates those on its source and retries while one reconnects.
3. `swapped` → `migrating`: migrate and seed as the superuser into the new,
   still fenced `app`. If either fails the journal stays at `migrating`. A
   project command may have granted an app role `CONNECT` and write
   privileges, and a client may have committed a write, so that attempt is
   never dropped: a rerun (or an abort) records it in the ledger as
   `app_failed_<ts>_<attempt>` and renames it to that name, then swaps in a
   fresh database under the next attempt's name.
4. `seeded` → `exposing`: `exposing` is journaled before the previous
   database's ACL is replayed (as the superuser, so every grant is recorded as
   the owner's, then compared exactly). From here the new database may have
   been reachable and is never dropped.
5. `unfenced`: re-validate and re-enable shared readers, remove the journal,
   apply retention and restart the preview. A rerun from here only cleans up.

Recovery reads `pg_database` by OID plus the journal phase, so a crash between
any two statements resumes. A database is dropped only if this reset created
it, its current OID equals the journaled OID under the same name, and no
project command ever ran on it. A database whose OID was not journaled before
a crash (the window between `CREATE` and the journal write) is left alone and
reported; the next attempt uses a new name. `db reset --restore-previous`
aborts a pending reset before `seeded` (drops this reset's own database if
migrate never started on it, otherwise keeps it as `app_failed_<ts>_<n>`;
renames the original back). The abort is journaled first (`aborting`): once
the original may be back as `app`, a plain `db reset` refuses and points to
`--restore-previous`, and a rerun abort recognises the original by OID. From `seeded` on, and after a completed reset, it
swaps the original (or newest previous database) back in and keeps the
replacement as a newer `app_prev_<ts>`; that swap is journaled too (with the
ledger entry's OID) and drops nothing.

Each ledger entry records whether its database ACL is verified: the original's
is, and so is a replacement whose ACL replay completed. A replacement set
aside before its replay is still fenced; a later `--restore-previous` promotes
it only after checking that the current database's ACL can be carried over,
and replays and compares it before the journal goes. Otherwise it refuses and
changes nothing.

Migrate and seed run after the swap, not before: the only way to aim them at a
database is `DATABASE_URL`, and a project that reads its database name from
elsewhere (`DB_DATABASE`, `PG*` variables, a hard-coded name) would otherwise
write into the original, which is the backup.

While the journal exists, main's `up`, `exec`, `refresh`, `db migrate`,
`db import` (both variants) and every feature's `finish` refuse, features
cannot connect, and nothing is pruned.

Dumps stream bytes to a private temporary file and are renamed into place only
if pg_dump's completion footer is the end of the file (followed only by the
`\unrestrict` key matching the dump's `\restrict`; CRLF line endings are
accepted, the bytes are kept). Every dump Lizardtail writes is plain
(`--no-owner --no-acl`) and imports with `db import --source-dump-file`; a
`pg_dump --create` dump is refused with a message. The previous code decoded
each 64 KiB pipe chunk separately, corrupting multi-byte characters that
crossed a boundary. Retention is opt-in through `database.keepBackups`: it
keeps the newest N backup files and, separately, the newest N previous
databases and the newest N failed attempts recorded in the ledger with the
same name and OID. A database merely named like `app_prev_<ts>` or
`app_failed_<ts>_<n>` is never pruned. Without the option everything is
kept, and `import.sql` is never pruned.

## Consequences

Unforked features cost no copy and see main's live data and schema, including
main's later migrations. A feature with migrations, or any flow that writes (a
login that stores a session, uploads that record rows), needs a fork before it
works. Main's `down`, `refresh`, `finish`, migrations or `reset` interrupt shared
sessions; a feature's `up`, `exec` or `refresh` starts main's database again and
repairs the reader. Opting in restarts main's server once (which also applies
any `postgresql.conf` change that was only waiting for a restart). When main
switches back to `copy`, starting main's database (before any update action in
`up`, `refresh`, `finish` or `db migrate`) disables the previously managed
reader, and `up` of a feature still running on the shared URL fails with a
hint to restart it (a private copy is created) or re-plan main. The check
compares what backs the URL (main's database shared, or a private copy), so a
forked feature keeps running when main switches to `copy`. In
main, non-superuser roles created after the last validation do not inherit the
moved `PUBLIC` privileges. Table, column, `MAINTAIN` or sequence write grants to
`PUBLIC` are not rewritten: they make Lizardtail refuse shared access until
revoked. Each reset keeps a full copy of main as a previous database, so disk
use grows with every reset until `keepBackups` is set. Objects outside `app`
(roles, other databases) are not part of a reset. Feature copies and forks are
plain dumps of `app` and, as in copy mode before, do not carry database-level
settings; a migration that depends on main's `ALTER DATABASE … SET` fails on a
fork. A crash after the reset
journal is removed leaves main's preview stopped until
`lizardtail up --instance main`. Reverting this feature does not undo the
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
- Resetting in place (dump under a fence, verify the dump in a throwaway
  cluster, drop and recreate `app`, restore the ACL from a trailer in the dump).
  Its safety rested on the dump being valid; a bug or a missed object there
  meant data loss, and a crash after the drop left only the file. Renaming
  keeps the original database itself, which is cheaper to verify and to
  restore. The throwaway cluster and the ACL trailer went with it.
- Migrating and seeding the new database under its temporary name before the
  swap: see the decision above.
- Replaying each ACL entry as its original grantor (`SET ROLE`, several
  passes for grantor chains): exact for delegated grants, but the extra
  machinery buys nothing on a single-user dev host. Such ACLs are refused.
- Copying database settings after migrate and seed, or by executing the
  stored `name=value` text: migrations may depend on them (`search_path`), and
  re-parsing the stored text turns a literal `default` into `RESET`.
- SQLite main reset (files and inodes instead of databases and OIDs): no
  project needs it yet; it can return as its own ticket. `db reset` refuses
  SQLite main.
- `ALLOW_CONNECTIONS false` on the live `app` during a reset: it also blocks the
  superuser that migrates and seeds. It is used only on the new database
  between `CREATE` and the `CONNECT` revocation.
- Forking automatically on the first migrate or write: see
  [implicit fork](../out-of-scope/implicit-fork-on-write.md).
