# Project and host configuration

For CLI development fixtures and checks, see [development](https://github.com/dasomji/lizardtail/blob/main/docs/agents/development.md)
and [verification](https://github.com/dasomji/lizardtail/blob/main/docs/agents/verify.md).

`lizardtail.project.json` is checked into each project and inherited by worktrees.
Commands are arrays of arguments, not shell strings. Use the actual package
manager and framework's development mode. Example:

```json
{
  "version": 1,
  "project": "example",
  "envFiles": [".env"],
  "env": { "APP_URL": "${origin.app}" },
  "services": {
    "api": {
      "command": ["node", "--watch", "server.js"],
      "port": true,
      "env": { "PORT": "${port.api}" },
      "ready": { "path": "/health", "status": 200, "timeoutMs": 60000 }
    },
    "web": {
      "command": [
        "npm",
        "run",
        "dev",
        "--",
        "--host",
        "127.0.0.1",
        "--port",
        "${port.web}",
        "--strictPort"
      ],
      "port": true,
      "dependsOn": ["api"],
      "ready": { "path": "/" }
    }
  },
  "endpoints": {
    "app": {
      "routes": [
        { "path": "/api/*", "service": "api", "stripPrefix": true },
        { "path": "/", "service": "web" }
      ]
    }
  },
  "update": [["npm", "run", "build"]]
}
```

Services may set `cwd` relative to the project root, `envFiles` and `env`.
Dependencies must become ready first. Omit `port` for queue/watch workers; they
must remain running, not exit after a one-shot task. Readiness defaults to HTTP
200 at `/`; configure an exact redirect status when needed. Port ownership is
checked against the supervised process tree. Sustained HTTP failure withdraws
the preview; brief reloads have a 30-second grace period.

Optional host-authenticated Phase secrets:

```json
{
  "secrets": {
    "provider": "phase",
    "app": "Example web",
    "env": "Development"
  }
}
```

`appId` may replace `app` (and wins if both are set). Optional `path` selects a
Phase path; omitted means Phase's root default, `""` means all paths. The setting
is project-level; `provider` must be `"phase"`, and app selection and environment
must be nonempty strings. Phase CLI must be on the invoking host's PATH and
authenticated using its inherited environment (`PHASE_SERVICE_TOKEN`, plus
`PHASE_HOST` when needed) or the user's `phase auth` login. Lizardtail runs
`phase secrets export` directly, never through a shell. Masked `[REDACTED]`
exports, empty/invalid results and command failures are refused.

Precedence is inherited environment, project/service `envFiles`, Phase values,
project `env`, service `env`, then managed identity/database variables. Map
origins and ports through manifest `env` substitutions as in the example above;
Phase cannot replace those managed substitutions or `DATABASE_URL`.

`plan`, `up`, `refresh` and `exec` fetch once per CLI invocation; a failure
aborts the
invocation, with no stale fallback even for `exec`. `refresh` fetches before
stopping existing services. An already-running service keeps its environment
until `refresh`; `plan` and idempotent `up` do not restart it. Values are handed to
the supervisor through private host state at `i/ID/phase.json` (0600, directory
0700, atomic replacement), never the registry, plan, checkout or systemd unit.
Older values remain in that private file to redact retained journals after
rotation. Removing the setting stops injection and retains redaction history.
Standalone `db migrate` and individual migration/update actions read the last
snapshot without fetching. `refresh` actions use that invocation's fresh export;
`finish` re-plans main after fast-forwarding, so its updates use freshly resolved
main values through restart with no second export. Its fetch stays after the
fast-forward to respect the merged manifest. An unforked `db fork` exports once
before stopping or provisioning and reuses the result for restart. The
no-stale-fallback promise applies to explicit fetch paths, rather than every
individual action.

If its own private snapshot is unreadable, `doctor` reports a failed Phase check
in its JSON output. A successful `plan` export replaces that snapshot atomically
and warns that earlier values are no longer available for redaction; the lost
history cannot be reconstructed. Direct API callers of `up()` receive the same
scoped redaction as managed CLI callers.

Routes are longest-prefix first; `/` is the catch-all. Prefix stripping is only
valid for `/prefix/*`; object storage must keep its URI unchanged. Endpoint
names produce independent HTTPS origins. Define a `storage` endpoint targeting
the reserved `storage` service when using managed buckets.

Optional database:

Match the source PostgreSQL major version before importing. For official PostgreSQL
18+ images set `volumePath` to `/var/lib/postgresql`; for 17 and earlier the default
is `/var/lib/postgresql/data`. Pin the image digest. Changing either the image or
mount of an existing database requires an explicit data upgrade.

```json
{
  "kind": "postgres",
  "image": "postgres:17-bookworm@sha256:PINNED_DIGEST",
  "source": "import",
  "migrate": ["pnpm", "db:migrate"]
}
```

`source: "import"` blocks starting main until its deliberate import completes.
Omit it only when a fresh main database is intended. `cwd` sets the migration and
seed working directory.

Further PostgreSQL database options:

```json
{
  "features": "shared-readonly",
  "seed": ["pnpm", "db:seed:dev"],
  "keepBackups": 20
}
```

- `features`: `"copy"` (default) gives every feature instance a private copy of
  main on first start. `"shared-readonly"` instead points an unforked feature's
  `DATABASE_URL` at main's `app` database through the login role
  `lizardtail_readonly`. The registered main's manifest decides for every
  feature (a feature with a private copy keeps it). The role has
  no role memberships, only `USAGE` on the app's schemas and `SELECT` on their
  tables and sequences (plus default privileges for future ones). Main's
  `pg_hba.conf` gets a marked block, replaced atomically and verified with real
  connections, that lets it reach only `app`. To keep the role from persisting
  anything, Lizardtail revokes these default `PUBLIC` privileges in main and
  grants them back to the non-superuser roles that held them (Lizardtail's own
  app login is the superuser `postgres` and is unaffected): `TEMPORARY` on `app`,
  `EXECUTE` on the large-object creators (`lo_create`, `lo_creat`,
  `lo_from_bytea`, `lo_import`) and on `SECURITY DEFINER` routines. It then
  checks every effective write path (table and column grants, `MAINTAIN`, sequences,
  routines, large objects, foreign servers, `pg_authid`, the hba rules) and only
  then enables `LOGIN`. Any failed check, including a later migration that
  grants writes to `PUBLIC`, leaves the login disabled and ends its sessions.
  Writes therefore fail at the database even if a client turns the session's
  `default_transaction_read_only` off. Main's migrations, `refresh` and
  `finish` disable the login and wait for its sessions to end before changing
  main, and re-validate afterwards. The server only receives a SCRAM verifier,
  never the password. `lizardtail db fork` creates the private copy (the same clone path
  as copy mode) and switches the instance to it.
- `seed`: command run after `migrate` by `lizardtail db reset --instance main`
  (PostgreSQL only), with the managed environment against the new, empty,
  migrated main database (it already carries the name `app` and main's
  database-level settings; the old one is `app_prev_<ts>`).
- `keepBackups`: opt-in retention for automatic `backup-<ms>.sql`/`.sqlite` files
  in main's state directory and for the previous databases (`app_prev_<ts>`) a
  main reset keeps. Without it everything is kept. With it, the newest
  `keepBackups` backup files and, separately, the newest `keepBackups` previous
  databases recorded in `previous.json` (same name and OID; never by name
  alone) are kept after each new backup or reset, except while a main reset is
  pending; the same count applies to SQLite `.sqlite` backups. `import.sql` and
  other files are never deleted automatically.

Registered instances keep the manifest from their last `plan`/`up`; re-plan an
instance (main included) after changing these options. SQLite uses `{"kind":"sqlite","source":"database/database.sqlite",
"migrate":["php","artisan","migrate","--force"]}` and copies the existing
main source using Python's backup API. Features always copy initialized main.

Optional storage: `{"image":"chrislusf/seaweedfs:4.56@sha256:PINNED_DIGEST"}`.
Never change a populated container's image in place; the runtime rejects that
change pending a deliberate database/storage upgrade.

Available substitutions in commands/environment:

- `${root}`, `${instance}`, `${port.SERVICE}`
- `${origin.ENDPOINT}`, `${hostname.ENDPOINT}`
- `${database.url}`, `${database.password}`, `${database.name}` (PostgreSQL); an unforked
  shared feature receives main's read-only login here
- `${database.path}`, `${database.url}` (SQLite)
- `${storage.bucket}`, `${storage.accessKey}`, `${storage.secretKey}`
- `${storage.endpoint}`, `${storage.internalEndpoint}`

Managed `DATABASE_URL` always overrides dotenv, Phase and manifest values. Framework loaders must
not overwrite it later. Additional service environment overrides project env.
Secrets, including the read-only role's password in main's `readonly.json`, are
held in private host state, never emitted by plan/status; Lizardtail's own
diagnostics and shared features' captured service logs redact the read-only
password. For Phase projects, captured service stdout/stderr and Lizardtail's
errors and free-text diagnostic fields redact that instance's Phase values.
Generated plan/status/doctor JSON fields and keys stay intact; `status` redacts
`runtime.error` independently per row and doctor redacts check details. Workers
use only their own snapshot. An unreadable snapshot does not block unrelated
instances, and a project that never opted in retains inherited service output.

Value-based redaction requires at least eight characters after trimming, for
both full values and individual multiline lines. It skips whitespace-only and
pure numeric values and these common config tokens (case-insensitive): `true`,
`false`, `null`, `undefined`, `none`, `yes`, `no`, `on`, `off`, `development`,
`production`, `staging`, `test`, `localhost`. Multiline values consisting solely
of those tokens are also skipped. Eligible multiline/JSON-escaped values are
redacted across stream chunks. Short or trivial credentials are not protected by
this heuristic and must not be logged by the application. Phase failure stderr
is entirely redacted
because an unknown bare value cannot be safely distinguished from diagnostic
text. Successful explicit `exec` stdout is passed through unchanged. Applications
must still avoid logging encoded credentials or writing them into their own
files or responses; redaction does not cover arbitrary encodings.

Host file `~/.config/lizardtail/host.json`:

```json
{
  "portMin": 20000,
  "portMax": 29999,
  "blockedPorts": [80, 443],
  "exposure": "service",
  "dockerContext": "rootless",
  "caddy": "/home/dev/.local/bin/caddy"
}
```

`service` uses named Tailscale HTTPS Services. `port` is an explicit fallback
using stable high HTTPS ports on the machine hostname. `none` is loopback-only
for local integration tests. Optional `tailnet` sets the Service DNS suffix.
Changing configuration of a running instance requires `down` first. Changing a
reserved port is not automatic, because it would silently change framework
configuration/URLs: stop the foreign listener or deliberately migrate the
instance. Registry changes are serialized with `flock`.

`LIZARDTAIL_HOST_CONFIG` and `LIZARDTAIL_STATE_DIR` override the host file and
state directory for isolated tests. Keep the state path short enough for Unix
socket limits. The registry retains reservations after stop/finish; do not edit
it while services are running.
