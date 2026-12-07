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
- **Main reset**: `lizardtail db reset --instance main`; creates a fenced empty
  database, swaps it in for `app` by rename, migrates and runs `database.seed`.
  PostgreSQL only. Its journal `reset.json` marks a **pending reset** and
  records the phase (`prepared`, `created`, `swapped`, `migrating`, `seeded`,
  `exposing`, `unfenced`) a rerun resumes from. `--restore-previous` aborts it
  before `seeded` and swaps back from then on.
- **Previous database**: `app_prev_<ts>`, main's database as it was before a
  reset or a restore swap; the reset's real backup. Recorded with its OID and
  whether its ACL is verified in the **ledger** `previous.json`; retention
  prunes only ledger entries.
- **Failed attempt**: `app_failed_<ts>_<n>`, a reset attempt on which migrate
  or seed ran but did not finish. Never dropped by the reset (it may hold
  writes); recorded in the ledger, and retention keeps the newest N.
- **Fence**: the new database during a main reset accepts no non-superuser
  connections (`CONNECT` revoked from `PUBLIC` and the owner, the read-only
  login disabled) until it gets the previous database's ACL.
- **Automatic backup**: a `backup-<ms>.sql`/`.sqlite` file written to main's state
  directory by `finish` and main reset. Kept unless `database.keepBackups` is set,
  which also limits previous databases.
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
