# Managed worktree previews

Lizardtail's managed mode uses a project manifest, persistent central port registry,
systemd user supervision, Caddy routing and private Tailscale Services. It does not
infer service identity from terminal output. The legacy command wrapper is retained.

Requires Linux, Node.js 22+, `systemctl --user`, `flock`, `ss`, `curl`, Caddy and
Tailscale. PostgreSQL and SeaweedFS use a **rootless** Docker context. Run
`scripts/host-setup.sh` to prepare it; an administrator must install `uidmap` first
if `newuidmap`/`newgidmap` are missing. Never give agents the rootful Docker socket.

```bash
lizardtail init                       # starter manifest; adapt to actual framework
lizardtail plan --instance main       # once, in the dedicated main checkout
lizardtail db import --instance main --source-env-file /private/dev.env
lizardtail up --instance main
# In a feature worktree with the manifest:
lizardtail plan                       # stable worktree identity and reservations
lizardtail db migrate                 # clone main before schema changes
lizardtail db fork                    # shared-readonly: private copy before writes
lizardtail up                         # survives the agent/terminal
lizardtail exec -- pnpm db:generate   # tools with the local instance environment
lizardtail status
lizardtail logs
lizardtail refresh                    # explicit build/collectstatic/restart workflow
lizardtail down                       # retains data and URL reservations
lizardtail finish --pr 123            # merged exact head, clean feature and main required
lizardtail prune --dry-run           # inspect stale registrations across all projects
lizardtail prune                     # remove eligible registrations and their state
```

`prune` considers only registrations whose checkout root no longer exists. It
prints JSON with `pruned` (IDs, instance labels and roots), `skipped` (IDs and
blocking-resource reasons), and `kept` (count of registrations whose root still
exists). In `--dry-run`,
`pruned` lists what would be removed; registry and instance state remain unchanged.
It operates across the registry without requiring a manifest in the current
directory. Unknown options are refused. See `src/managed/cli.ts#managedCommand`
and `src/managed/prune.ts#prune`.

A stale registration is skipped while any matching systemd user unit is loaded
or any `lizardtail-<id>*` unit file remains in the systemd user unit directory,
including disabled, unloaded bridge files. The directory is the same one used by
bridge cleanup (`src/managed/bridge.ts#unitDir`). It also skips when a container
(including stopped containers) or volume in its configured rootless
Docker context has its instance label or `lizardtail-<id>-` name prefix. Failed
probes or an unreadable unit directory also block pruning. Docker's rootless
security options are probed once per context per run with a 10-second timeout;
Docker resource listings also time out after 10 seconds. A failed Docker probe
blocks all remaining candidates in that context for this run, without retrying
the daemon (`src/managed/prune.ts#dockerReady`, `src/managed/prune.ts#resources`).
An inaccessible checkout root or missing state-directory/host metadata is skipped
as unsafe (`src/managed/prune.ts#prune`, `src/managed/prune.ts#safeDirectory`).
SQLite files and sidecars, SQL dumps/imports (including
partial files), backups and symlinks in state are reported by path and preserved;
file contents are never printed. A stale `main` is retained while another
registration shares its project name or common checkout, even if that sibling is
removed in this run. Run again after siblings have been pruned.
See `src/managed/prune.ts#resources`, `src/managed/prune.ts#dataFiles` and
`src/managed/prune.ts#prune`.

Removal is **one-way**: under the registry lock, `prune` removes the registration
and then its own state directory, releasing registry port reservations. It refuses
paths outside `stateHome()/i/<id>`, aliases to another instance and symlinked state
directories. It never stops units, deletes Docker resources, edits Tailscale Serve
or accesses the shared main database. Existing checkouts are kept. See
`src/managed/prune.ts#safeDirectory`, `src/managed/prune.ts#prune` and
`src/managed/cli.ts#managedCommand`. Review `--dry-run` before deleting state;
retained resources need their normal lifecycle cleanup first.

Projects can opt into host-authenticated Phase secrets with
`"secrets": {"provider": "phase", "app": "Example web", "env": "Development"}`
in `lizardtail.project.json`; see the [manifest reference](managed-config.md).
`plan`, `up`, `refresh` and `exec` fetch once per CLI invocation with the host's Phase authentication
and fail closed if resolution fails. Values stay in private instance state,
with no dotenv exports in the checkout or values in systemd units. Manifest
environment mappings and managed database URLs keep their precedence. Use
`refresh` to apply rotations to running services; `exec` always uses a fresh
export and never falls back to stale state. Diagnostics and captured service
logs redact current and previous eligible Phase values for that instance only.
Values/lines under eight characters, whitespace, numeric values and common config
tokens such as `true` and `development` are excluded; see the manifest reference.
Generated JSON stays intact; only free-text diagnostic fields are redacted.
Standalone `db migrate` and individual actions use the last snapshot. `finish`
re-plans main once after fast-forwarding and reuses those values through restart.
`db fork` resolves before stopping the feature and reuses the snapshot on restart.
If a private snapshot becomes unreadable, `doctor` reports a failed check; `plan`
can repair it after a successful export, with a warning that old-value redaction
history is lost.
Explicit successful `exec`
stdout remains the caller's output.

`lizardtail db reset --instance main` rebuilds a PostgreSQL main from
`database.seed` without destroying its data. SQLite main has no reset; the
command refuses it. A reset refuses to start while main's database ACL has
grant options or grants made by a role other than the owner (see
[delegated database grants](out-of-scope/delegated-database-grants-in-reset.md)).
It stops main's preview, disables the shared login and waits until no session
remains, writes an extra plain dump, and creates a fresh database next to `app`
that no non-superuser can connect to, with `app`'s database-level settings
(`ALTER DATABASE … SET`, `ALTER ROLE … IN DATABASE … SET`) already in place.
It then renames `app` to `app_prev_<ts>` (main's **previous database**, the
real backup, recorded in `previous.json`), renames the fresh database to `app`,
runs `database.migrate` and `database.seed` as the superuser, gives `app` the
previous database's ACL, re-enables shared readers and restarts main if it was
running. Every step is journaled durably in `reset.json`. While it exists,
features neither connect nor fork; main's `up`, `exec`, `refresh`,
`db migrate`, `db import` and `finish` refuse; backup and previous-database
retention pauses (`src/managed/resources.ts#applyRetention`). Rerunning
`db reset` resumes; a failed migrate or seed is retried on a fresh database,
and the failed one is kept as `app_failed_<ts>_<n>` (a migration may have
granted access and a client written to it; retention treats it like a
previous database). A rerun drops only a database this reset created, under
the name and OID it journaled, on which no migrate or seed ran; anything it
cannot prove is its own is left alone and reported.

`lizardtail db reset --instance main --restore-previous` puts main's previous
database back. On a pending reset whose new database was never reachable
(before seeding finished) it aborts: the new database is dropped (or kept as
`app_failed_<ts>_<n>` if migrate or seed ran on it) and `app_prev_<ts>`
renamed back to `app`, with its data, ACL and settings untouched (an
interrupted abort is finished by rerunning `--restore-previous`). From then
on, and after a completed reset, it swaps the newest previous database in and
keeps the current one as a newer `app_prev_<ts>`, so the swap can be repeated
and nothing is dropped. A previous database that was set aside before it got
main's ACL is promoted only with the current database's ACL replayed onto it;
if that ACL cannot be carried over, the restore refuses. Forks are independent
and unaffected.

Shared read-only mode protects main against accidental writes from unforked
features and against data loss during reset, finish and retention. It does not
defend against a hostile local client with superuser credentials; see
[ADR 0004](adr/0004-shared-readonly-main-database-with-explicit-fork.md) for the
accepted residual risks.

`db import` is only for an uninitialized PostgreSQL main. Verify the source is
**development** before invoking it. It copies data without changing the remote
source; it never deletes Neon branches. For local main initialized by migrations,
omit `database.source`; SQLite main requires an existing source file.

See [the manifest reference](managed-config.md) for commands and interpolation.
Register main in a clean dedicated checkout of the default branch, not whichever
feature branch happens to occupy the original repository directory. Plans print
intended URLs; only `up` plus remote verification establishes reachability.

Caddy provides ordered API path routing and WebSocket/HMR proxying, including
independent Laravel app/Vite origins. Each instance has its own proxy process and
per-run Unix sockets. A systemd user socket reserves each loopback gateway port and socket-proxyd
forwards it to the per-run Unix socket. This bridge is necessary because the
system Tailscale daemon restricts direct Unix targets to local administrators.
The gateway survives a supervisor crash and keeps the TCP port occupied until
route cleanup, preventing reassignment to another dev process. After host reboot,
the socket units rebind, but there is no guarantee about startup ordering relative
to unrelated system services; registry ports must stay dedicated to Lizardtail.
`down` removes only routes still pointing to this instance's recorded targets.
Do not globally reset Serve or prune Docker resources.

PostgreSQL copies use pg_dump/restore; SQLite uses its online backup API. A feature
gets independent data, unless the project opts into `database.features:
"shared-readonly"`. Then an unforked feature reads main's live database through a
privilege-limited login on main's loopback port, skips migrations on `up`, and
`db migrate` refuses until `lizardtail db fork`. Anything that writes, including
logging in to an app that stores sessions, needs a fork. `status` reports each
instance's `database` as `main`, `copy`, `shared-readonly` or `forked`. Stopping
main or its database interrupts shared features until main's database runs again;
a feature's `up`, `exec` or `refresh` starts it. `exec` on a shared main runs
like `db migrate`: shared readers are disabled and their sessions ended while
the command runs, then re-validated. A feature's `up` or `exec` leaves an
enabled reader that still passes every check untouched. Stopping containers retains volumes; restarting resumes
existing state. Finishing fetches/fast-forwards main, creates a private backup,
runs update actions/migrations and waits for supervised startup before deleting
feature resources. It does not merge feature data rows into main or remove Git
worktrees. Its journal is `finish.json` in the instance state directory. If main
fails, feature resources remain. Review main in the browser before removing the
feature worktree. An unforked shared feature has no database to remove. Backups
are streamed to a private temporary file, checked to end with pg_dump's completion
footer and renamed into place. They are plain SQL (`--no-owner --no-acl`) and load
with `db import --source-dump-file` into an uninitialized main; `pg_dump --create`
dumps are refused with a message. Backups and previous databases are kept
indefinitely unless `database.keepBackups` is set (`.sqlite` backups follow the
same setting; previous databases are pruned only when recorded in
`previous.json` under the same name and OID); `import.sql` is never pruned.
Opting main into shared read-only mode restarts its PostgreSQL once so the
loaded `pg_hba.conf` is exactly the file. It refuses while main's
`pg_hba.conf` or `postgresql.conf` on disk has errors, checks the new file
before the restart, and puts the previous file back (starting main again) if
the server does not come back. If main's mode changes what backs a running
feature's database (shared versus a private copy), that feature's `up` fails
with a hint instead of serving the old database URL; a forked feature is
unaffected. Lizardtail redacts the shared read-only password from its own errors,
`status`, `doctor`, `logs` and the captured output of shared features'
services; output of an explicit `lizardtail exec` is passed through unchanged. Lizardtail 0.2.0 and earlier decoded dump
output chunk by chunk, so their `backup-*.sql` files, feature clones, and both
`import.sql` and main's data from `db import --source-env-file` can contain U+FFFD
where a multi-byte character crossed a 64 KiB pipe boundary. Treat those backups
as suspect; `db import --source-dump-file` read its file directly and was not
affected.

SeaweedFS uses a separate bucket store per instance. Feature initialization copies
main objects. Use the browser storage origin for presigning and the loopback
endpoint for server SDK operations. Caddy must preserve the signed path/Host;
CORS permits only the instance's configured application origins. GCS integrations
can remain cloud-backed and outside Lizardtail's cleanup ownership.

## Named Tailscale Services

Prepare `tag:lizardtail-host` for the serving node and `tag:lizardtail-preview` for
Service definitions. Preserve the host's existing SSH/network access when moving
from user ownership to tags. Configure grants and Service auto-approvers in the
Tailnet policy; project startup never edits global ACLs or retags the host.

Store an API token as `~/.config/lizardtail/tailscale-token` with mode 600. Managed
`up` creates missing Service definitions, marking ownership as `lizardtail:ID` and
refuses foreign definitions. `down` preserves them; `finish` removes owned
Services. A short-lived personal API token is suitable for bootstrap, but renewal
is required; it has broad API rights. Do not commit it or pass it on a command line.
Service definition creation, host advertisement approval and client access grants
are separate requirements. Local readiness cannot prove a different tailnet
client's access. Some Tailscale versions cannot hairpin to their own hosted
Services: use internal endpoints for backend traffic and test from another device.

## Checks

See [verification](https://github.com/dasomji/lizardtail/blob/main/docs/agents/verify.md) for local, CI and disposable Coolify checks,
including their tailnet reachability limits, and [development](https://github.com/dasomji/lizardtail/blob/main/docs/agents/development.md)
for isolated fixture setup.

For continuous API access, `tailscale-oauth.json` (mode 600, beside the host file)
can contain `{"clientId":"...","clientSecret":"..."}`. Lizardtail obtains and
renews short-lived tokens automatically; configure the client with the Services
permissions exposed by Tailscale. This file takes precedence over the bootstrap
API token. OAuth credentials are never forwarded into project environments.

Port 443 on a named Service is its own virtual endpoint; it does not replace
the machine's port 443. Existing Serve mappings, including their stale local
proxy destinations, are excluded from new allocations. Legacy mappings are not
automatically removed because their ownership cannot be established.

Managed app supervisors currently survive agent/logout, not host reboot. The
reserved gateway sockets persist; run `lizardtail up` to restart apps after reboot.
