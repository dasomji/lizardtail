# 0006: Conservative stale-registration pruning

Status: Accepted, implemented.

## Context

Stop and finish retain port reservations (see [ADR 0003](0003-flock-protected-port-registry.md)).
Removed worktrees consequently leave registrations that cannot be retired through
those commands. Removing state is irreversible, and a missing checkout alone does
not establish that an instance's resources or data are disposable.

## Decision

Provide an explicit registry-wide `prune`, with a JSON dry-run, under the existing
registry lock. Keep registrations when resource probes fail, data files remain,
or state paths cannot be proven to be the instance's own directory. Do not start
or stop resources to make an instance eligible. See `src/managed/cli.ts#managedCommand`
and `src/managed/prune.ts#prune`, `src/managed/prune.ts#resources`,
`src/managed/prune.ts#dataFiles`, `src/managed/prune.ts#safeDirectory`.

Evaluate main's sibling references against the starting registry snapshot. This
deliberately requires a later invocation to retire main after its last sibling:
eligibility cannot depend on registry iteration order. Any same-project or
same-common-checkout registration counts as a reference.
See `src/managed/prune.ts#prune` and
`tests/managed.test.ts` ("prune keeps main while a registered sibling shares its project or common checkout").

## Consequences

Unavailable systemd or Docker prevents cleanup even for an instance that never
started. Symlinks are blockers, including links inside state, rather than objects
to traverse. Partial SQL dumps and SQLite sidecars count as retained data.
See `src/managed/prune.ts#resources`, `src/managed/prune.ts#safeDirectory` and
`src/managed/prune.ts#dataFiles`.

The registry is saved before state removal; a failed removal restores its
registration and reports the directory. Limitation: a crash between the registry
write and state deletion can leave an unregistered state directory. Limitation:
the lock serializes cooperating CLI writers; filesystem checks are not a security
boundary against another process running as the same Unix user.
See `src/managed/prune.ts#prune` and `src/managed/system.ts#withLock`.
