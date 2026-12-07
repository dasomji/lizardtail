# 0005: Phase secrets in private instance state

Status: Accepted, implemented (LIZARDTAIL-10).

## Context

Projects currently read `envFiles` in their checkout. Worktrees should instead
resolve development secrets from Phase without copying dotenv files. Managed
database URLs, especially the shared read-only login from
[ADR 0004](0004-shared-readonly-main-database-with-explicit-fork.md), must keep
their existing precedence. The systemd user manager does not necessarily inherit
the invoking terminal's Phase authentication.

## Decision

An optional project-level `secrets` object selects `provider: "phase"`, an `app`
name or `appId`, a required `env`, and optional `path`. If both app selectors are
present, `appId` wins. Omitting `path` preserves Phase's root default; an empty
path explicitly selects all paths. Projects without the setting keep the
existing environment behavior and do not invoke Phase.

The host CLI invokes `phase secrets export --app NAME --env ENV --format json`
(or `--app-id ID`, optionally `--path PATH`) without a shell and with its
inherited environment. Phase uses the host's service token when configured or
the user's authenticated login. No Phase login or export runs in the supervisor.
Stdout is parsed only in memory. An empty object, invalid JSON, non-string or
NUL-containing values, invalid environment names, and masked `[REDACTED]` values
fail closed. Export is bounded to 60 seconds and 4 MiB.

`plan`, `up`, `refresh` and `exec` fetch once per CLI invocation, including when an
instance is already
running. A failed fetch aborts that invocation; `refresh` fetches before stopping
anything. `exec` never falls back to the last snapshot: silently using revoked
credentials would undermine rotation and make commands depend on past success.
The snapshot also serves existing supervisors, diagnostic redaction, and
commands without their own fetch: standalone `db migrate` and individual
migration/update actions use the last snapshot. Actions in `refresh` use that
invocation's fresh export. `finish` calls `plan` for main after fast-forwarding
its checkout, so its update actions and restart use that single newly resolved
main snapshot. This fetch remains after the fast-forward because the merged
manifest may change Phase selection; a failure there leaves main stopped until
retried. An unforked `db fork` fetches once before stopping or provisioning, then
reuses that snapshot if it restarts the feature.
Successful `plan` or idempotent `up` does not replace a
running process's environment; use `refresh` to restart it with new values.

Precedence, lowest first:

1. Inherited environment, then project and service `envFiles`.
2. Phase values.
3. Project `env`, then service `env`, with managed substitutions expanded.
4. Lizardtail's managed identity and database variables, including `DATABASE_URL`.

Ports and origins continue through `${port.SERVICE}` and `${origin.ENDPOINT}`
in commands or manifest environment mappings. Phase cannot override those
substitutions or the shared read-only database URL.

`src/managed/secrets.ts` writes only `phase.json` in the instance's private state
directory (normally `~/.local/state/lizardtail/i/ID/`). It creates an exclusive
0600 temporary file in the 0700 directory and atomically renames it. Exports never
enter the checkout, registry, persisted plan or systemd unit. Environment
assembly inside the supervisor reads that snapshot alongside existing sources.
Commands run by the invoking CLI use it too; Phase values are not substituted
into command arguments.

The same file retains previous values for redaction across rotations and retained
journals. Commands and workers load only the selected instance's values;
`status` scopes each row independently. An unreadable snapshot is reported on
its own status row and fails its own commands, while unrelated commands keep
working. `doctor` returns an unreadable snapshot as a failed Phase check rather
than aborting its JSON report. After a successful export, `plan` can atomically
replace an unreadable snapshot; it warns that earlier values are no longer
available for redaction. Fresh values remain protected, but unreadable rotation
history cannot be recovered. The exported `up()` API establishes its own async
redaction scope, including when called without the managed CLI; its values do
not escape into the caller's scope.

A project that never opted in keeps inherited service stdout/stderr.
For opted-in services, output is redacted before journald captures it.

Generated JSON metadata and keys are preserved. Redaction applies to free-text
fields (`runtime.error`, doctor check details), command errors and logs, before
JSON serialization. Eligible values and individual multiline segments must have
at least eight characters after trimming. Whitespace-only values, pure numeric
values and common config tokens (`true`, `false`, `null`, `undefined`, `none`,
`yes`, `no`, `on`, `off`, `development`, `production`, `staging`, `test`,
`localhost`, case-insensitive) are excluded. Multiline values made entirely of
those trivial tokens are excluded too. Eligible full multiline values and their
JSON-escaped forms remain protected across stream chunks; short lines are not
redacted independently. Phase failure stderr is **entirely redacted**,
preserving its presence and the exit code: arbitrary stderr may be an unlabelled
value, so attempting a readable excerpt would risk disclosure. Successful
explicit `exec` stdout remains the caller's output, as in ADR 0004; its errors
are redacted.

## Consequences

Phase availability and host authentication are required for every fresh
invocation above. The state file is a supervisor handoff, not an offline cache.
Masked exports are refused rather than starting with unusable credentials.
This does not provision dynamic-secret leases or renew them during an
already-running service's lifetime.

The single-user host remains trusted: the owner can read process environments
and private state. Filesystem permissions protect values, without encryption at
rest. Redaction matches literal/JSON/line forms, not arbitrary application
encodings, hashes, HTTP responses or application-owned log files. Short or trivial credentials are not protected by
value-based redaction;
applications must avoid printing them. Long values can still match unrelated
free text within the same instance. Rotation history grows until
the private instance state is deliberately removed; keeping it protects older
journals. Removing `secrets` stops injection but retains that redaction history.

## Rejected alternatives

- Dotenv exports in a worktree: put credentials in the checkout and depend on
  every worktree's file lifecycle.
- `systemd-run --setenv=KEY=VALUE`: exposes values in process arguments and unit
  metadata. Only the existing PATH and state-directory handoff remains.
- Fetching under the user manager: loses the caller's token or login context.
- Stale fallback: hides access revocation and configuration mistakes, especially
  for `exec`.
- Guessing which words in Phase stderr are values: cannot protect unknown bare
  secrets on the first failed fetch.
