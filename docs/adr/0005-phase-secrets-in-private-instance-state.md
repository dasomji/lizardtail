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

`plan`, `up`, `refresh` and `exec` refetch, including when an instance is already
running. A failed fetch aborts that invocation; `refresh` fetches before stopping
anything. `exec` never falls back to the last snapshot: silently using revoked
credentials would undermine rotation and make commands depend on past success.
The previous snapshot is retained solely for an existing supervisor and
diagnostic redaction. Successful `plan` or idempotent `up` does not replace a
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
journals. Lizardtail loads those values before diagnostics and errors. Service
stdout/stderr is piped through the supervisor's redactor before journald captures
it. Redaction covers short values, multiline values and escaped JSON/line forms,
including across stream chunks. Phase failure stderr is **entirely redacted**,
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
encodings, hashes, HTTP responses or application-owned log files. Short values
may redact coincidentally matching diagnostic text. Rotation history grows until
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
