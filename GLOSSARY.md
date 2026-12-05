# Domain terms

- **Project**: the declarative `lizardtail.project.json` manifest, identified by
  its `project` name; describes services, endpoint routes and optional data resources.
- **Instance**: one managed realization of a project. Its ID hashes the Git common
  directory, project name and instance label. Its registered checkout owns that
  identity; a different checkout cannot silently take it over.
- **Main**: the explicitly registered instance labeled `main`, in a dedicated clean
  checkout of the repository default branch. It holds persistent development data
  and supplies initial copies to features. It is not production.
- **Feature instance**: an instance other than `main`, normally tied to a worktree.
  The default label combines branch/root information; an explicit label can be used.
  Its processes, endpoints and writable data are independent of main.
- **Shared read-only feature**: with `database.features: "shared-readonly"` in
  main's registered manifest, a PostgreSQL feature instance that has not forked. Its `DATABASE_URL` reads main's
  `app` database through the privilege-limited `lizardtail_readonly` login.
- **Fork**: `lizardtail db fork`, the explicit creation of a shared feature's
  private database copy from main; afterwards the feature is **forked** and
  behaves like a copy-mode feature.
- **Main reset**: `lizardtail db reset --instance main`; fences main, backs it up,
  recreates its database empty, migrates and runs `database.seed`. Its journal
  `reset.json` marks a **pending reset** and records the phase (`fencing`,
  `backed-up`, `seeded`, `unfenced`) a rerun resumes from.
- **Fence**: during a main reset, `app` accepts no non-superuser connections:
  the read-only login is disabled and `CONNECT` is revoked from every
  non-superuser grantee until the journaled ACL is restored.
- **Automatic backup**: a `backup-<ms>.sql`/`.sqlite` file written to main's state
  directory by `finish` and main reset. Kept unless `database.keepBackups` is set.
  `import.sql` is not an automatic backup.
- **Endpoint**: a named ordered set of HTTP routes to services, with its own origin
  and gateway port. Exposure can be a named Tailscale Service, host HTTPS port or
  loopback-only HTTP for fixtures.
- **Reservation**: persisted service/gateway/external port assignments in the
  registry. They survive stop and finish. While running, gateway socket units
  additionally hold the listening ports even after upstream failure.
- **Owned resource**: a resource whose recorded identity can be checked before
  cleanup: Docker instance labels, recorded route targets, generated bridge units,
  instance-local files or a Tailscale Service ownership marker. A matching name
  alone does not authorize deleting an unrelated resource.

These meanings follow `src/managed/{config,system,cli,runtime,resources,bridge}.ts`.
