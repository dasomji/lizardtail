import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, writeFile, readFile, rm, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  validateProject,
  expand,
  identity,
  type Project,
} from "../src/managed/config.js";
import { caddyConfig, routeAt, ownsPort } from "../src/managed/runtime.js";
import { run, registry } from "../src/managed/system.js";
import net from "node:net";
const project: Project = {
  version: 1,
  project: "demo",
  services: { web: { command: ["node", "server.js"], port: true } },
  endpoints: { app: { routes: [{ path: "/", service: "web" }] } },
};
test("rejects dependency cycles and endpoints with missing services before starting anything", () => {
  assert.throws(
    () =>
      validateProject({
        ...project,
        services: { a: { command: ["true"], dependsOn: ["a"] } },
      }),
    /Cyclic/,
  );
  assert.throws(
    () =>
      validateProject({
        ...project,
        endpoints: { app: { routes: [{ path: "/", service: "absent" }] } },
      }),
    /Invalid/,
  );
});
test("unresolved variables fail instead of leaving a default port or remote database", () => {
  assert.equal(expand("${port.web}", { "port.web": "20100" }), "20100");
  assert.throws(() => expand("${database.url}", {}), /Unresolved/);
});
test("worktree identities differ and remain stable", async () => {
  const a = await identity("/tmp/lt-a", "demo"),
    b = await identity("/tmp/lt-b", "demo");
  assert.notEqual(a.id, b.id);
  assert.deepEqual(a, await identity("/tmp/lt-a", "demo"));
});
test("port readiness rejects a foreign listener", async () => {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  try {
    const port = (s.address() as net.AddressInfo).port;
    assert.equal(await ownsPort(port, [99999999]), false);
    assert.equal(await ownsPort(port, [process.pid]), true);
  } finally {
    await new Promise<void>((r) => s.close(() => r()));
  }
});
test("Caddy routes preserve signed storage URI and explicitly strip API prefixes", () => {
  const p: any = {
    ports: { web: 20000, storage: 20001 },
    origins: {
      app: "https://app.tail.ts.net",
      storage: "https://storage.tail.ts.net",
    },
    project: {
      endpoints: {
        app: {
          routes: [
            { path: "/", service: "web" },
            { path: "/api/*", service: "web", stripPrefix: true },
          ],
        },
        storage: { routes: [{ path: "/", service: "storage" }] },
      },
    },
  };
  const cfg: any = caddyConfig(p, {
    app: "unix//tmp/a.sock",
    storage: "unix//tmp/s.sock",
  });
  assert.equal(cfg.admin.disabled, true);
  assert.equal(
    cfg.apps.http.servers.app.routes[0].handle[0].routes[0].handle[0]
      .strip_path_prefix,
    "/api",
  );
  assert.equal(
    cfg.apps.http.servers.storage.routes[0].handle[0].routes[0].handle.length,
    1,
  );
});
test("Serve ownership lookup includes named-service identity", () => {
  const p: any = {
    host: { exposure: "service" },
    names: { app: "demo" },
    origins: { app: "https://demo.tail.ts.net" },
  };
  assert.equal(
    routeAt(
      {
        Services: {
          "svc:demo": {
            Web: {
              "demo.tail.ts.net:443": {
                Handlers: { "/": { Proxy: "unix:/tmp/own" } },
              },
            },
          },
        },
      },
      p,
      "app",
    ),
    "unix:/tmp/own",
  );
  assert.equal(
    routeAt(
      {
        Web: {
          "demo.tail.ts.net:443": { Handlers: { "/": { Proxy: "foreign" } } },
        },
      },
      p,
      "app",
    ),
    undefined,
  );
});
test("concurrent plan calls allocate distinct durable ports and duplicate instances reuse them", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "lt-plan-"));
  try {
    await writeFile(
      path.join(temp, "host.json"),
      JSON.stringify({ exposure: "none", portMin: 27000, portMax: 27999 }),
    );
    await writeFile(
      path.join(temp, "lizardtail.project.json"),
      JSON.stringify(project),
    );
    const env = {
      ...process.env,
      LIZARDTAIL_STATE_DIR: path.join(temp, "state"),
      LIZARDTAIL_HOST_CONFIG: path.join(temp, "host.json"),
    };
    const cli = path.resolve("dist/index.js");
    const plans = await Promise.all(
      ["one", "two", "one"].map((n) =>
        run(process.execPath, [cli, "plan", "--instance", n], {
          cwd: temp,
          env,
        }),
      ),
    );
    const [a, b, c] = plans.map((x) => JSON.parse(x));
    assert.notEqual(a.ports.web, b.ports.web);
    assert.equal(a.ports.web, c.ports.web);
    assert.equal(a.urls.app, c.urls.app);
    if (process.platform === "linux") {
      const [portMin, portMax] = (
        await readFile("/proc/sys/net/ipv4/ip_local_port_range", "utf8")
      )
        .trim()
        .split(/\s+/)
        .map(Number);
      await writeFile(
        path.join(temp, "host.json"),
        JSON.stringify({ exposure: "none", portMin, portMax }),
      );
      await assert.rejects(
        run(process.execPath, [cli, "plan", "--instance", "ephemeral"], {
          cwd: temp,
          env,
        }),
        /Host port range exhausted/,
      );
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("Service provisioning refuses foreign ownership without changing the API resource", async () => {
  const { ensureServices } = await import("../src/managed/tailscale-api.js");
  const dir = await mkdtemp(path.join(os.tmpdir(), "lt-api-"));
  const oldHost = process.env.LIZARDTAIL_HOST_CONFIG,
    original = globalThis.fetch;
  try {
    process.env.LIZARDTAIL_HOST_CONFIG = path.join(dir, "host.json");
    await writeFile(path.join(dir, "tailscale-token"), "test-token", {
      mode: 0o600,
    });
    const methods: string[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      methods.push(init?.method ?? "GET");
      return Response.json({ comment: "someone-else", ports: ["tcp:443"] });
    }) as typeof fetch;
    await assert.rejects(
      ensureServices({
        id: "owned",
        host: { exposure: "service" },
        names: { app: "example" },
      } as any),
      /not the expected/,
    );
    assert.deepEqual(methods, ["GET"]);
  } finally {
    globalThis.fetch = original;
    if (oldHost === undefined) delete process.env.LIZARDTAIL_HOST_CONFIG;
    else process.env.LIZARDTAIL_HOST_CONFIG = oldHost;
    await rm(dir, { recursive: true, force: true });
  }
});

test("port reservations include stale existing Serve targets and IPv6 listeners", async () => {
  const { portsFromServe } = await import("../src/managed/cli.js");
  assert.deepEqual(
    new Set(
      portsFromServe({
        TCP: { 8443: { HTTPS: true } },
        Web: {
          host: { Handlers: { "/": { Proxy: "http://127.0.0.1:25000" } } },
        },
        Services: {
          "svc:old": {
            Web: {
              host: { Handlers: { "/": { Proxy: "http://[::1]:25001" } } },
            },
          },
        },
      }),
    ),
    new Set([8443, 25000, 25001]),
  );
  const { free } = await import("../src/managed/system.js");
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "::1", port: 0, ipv6Only: true }, resolve);
  });
  try {
    assert.equal(await free((server.address() as net.AddressInfo).port), false);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

const sharedDatabase = {
  kind: "postgres" as const,
  image: "postgres:17@sha256:" + "0".repeat(64),
  features: "shared-readonly" as const,
  migrate: ["true"],
};
test("database options validate feature mode, seed command and backup retention", () => {
  assert.doesNotThrow(() =>
    validateProject({
      ...project,
      database: {
        ...sharedDatabase,
        seed: ["pnpm", "db:seed:dev"],
        keepBackups: 3,
      },
    }),
  );
  assert.throws(
    () =>
      validateProject({
        ...project,
        database: { ...sharedDatabase, features: "shared" as any },
      }),
    /database.features must be/,
  );
  assert.throws(
    () =>
      validateProject({
        ...project,
        database: {
          kind: "sqlite",
          source: "db.sqlite",
          migrate: ["true"],
          features: "shared-readonly",
        },
      }),
    /requires PostgreSQL/,
  );
  assert.throws(
    () =>
      validateProject({
        ...project,
        database: { ...sharedDatabase, seed: "pnpm db:seed" as any },
      }),
    /nonempty argument array/,
  );
  for (const keepBackups of [0, 1.5, -1])
    assert.throws(
      () =>
        validateProject({
          ...project,
          database: { ...sharedDatabase, keepBackups },
        }),
      /keepBackups/,
    );
});
test("backup retention keeps the newest automatic backups and never import.sql", async () => {
  const { pruneBackups } = await import("../src/managed/resources.js");
  const dir = await mkdtemp(path.join(os.tmpdir(), "lt-backups-"));
  try {
    const files = [
      "backup-100.sql",
      "backup-300.sql",
      "backup-200.sqlite",
      "backup-50.sql",
      "import.sql",
      "backup-notes.sql",
      "credentials.json",
    ];
    for (const f of files) await writeFile(path.join(dir, f), "x");
    assert.deepEqual(
      new Set(await pruneBackups(dir, 2)),
      new Set(["backup-100.sql", "backup-50.sql"]),
    );
    const { readdir } = await import("node:fs/promises");
    assert.deepEqual(
      new Set(await readdir(dir)),
      new Set([
        "backup-300.sql",
        "backup-200.sqlite",
        "import.sql",
        "backup-notes.sql",
        "credentials.json",
      ]),
    );
    assert.deepEqual(await pruneBackups(dir, 2), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("read-only setup sends only a SCRAM verifier, grants explicit reads and enables LOGIN only in a separate final step", async () => {
  const {
    setupSql,
    scramVerifier,
    validateSql,
    SUSPEND_SQL,
    HBA_RULES,
    HBA_CHECK_SQL,
    HBA_SCRIPT,
    HBA_RESTORE_SCRIPT,
    ENABLE_SQL,
  } = await import("../src/managed/readonly.js");
  const password = "ab".repeat(24);
  // The verifier for a fixed salt matches an independent SCRAM derivation.
  const { createHash, createHmac, pbkdf2Sync } = await import("node:crypto");
  const salt = Buffer.alloc(16, 7);
  const salted = pbkdf2Sync(password, salt, 4096, 32, "sha256");
  const stored = createHash("sha256")
    .update(createHmac("sha256", salted).update("Client Key").digest())
    .digest("base64");
  const verifier = scramVerifier(password, salt);
  assert.match(verifier, /^SCRAM-SHA-256\$4096:/);
  assert.ok(verifier.includes(`$${stored}:`));
  const sql = setupSql(verifier);
  assert.ok(!sql.includes(password), "plaintext password must not be sent");
  assert.doesNotMatch(sql, /GRANT pg_/);
  assert.match(sql, /REVOKE %I FROM lizardtail_readonly/);
  for (const grant of [
    "GRANT USAGE ON SCHEMA %I TO lizardtail_readonly",
    "GRANT SELECT ON ALL TABLES IN SCHEMA %I TO lizardtail_readonly",
    "GRANT SELECT ON ALL SEQUENCES IN SCHEMA %I TO lizardtail_readonly",
    "ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT SELECT ON TABLES TO lizardtail_readonly",
  ])
    assert.ok(sql.includes(grant), grant);
  assert.match(sql, /REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC/);
  assert.match(sql, /lo_create\(oid\)/);
  assert.match(sql, /p\.prosecdef/);
  // Setup never enables LOGIN; ENABLE_SQL (run after the hba probes)
  // re-validates and sets LOGIN as the last statement of its transaction.
  assert.doesNotMatch(sql, /lizardtail_readonly LOGIN|WITH LOGIN/);
  assert.match(sql, /NOLOGIN/);
  assert.match(sql, /GRANT CONNECT ON DATABASE %I TO lizardtail_readonly/);
  assert.deepEqual(ENABLE_SQL.trim().split("\n").slice(-2), [
    "ALTER ROLE lizardtail_readonly LOGIN;",
    "COMMIT;",
  ]);
  assert.ok(ENABLE_SQL.indexOf(validateSql) < ENABLE_SQL.indexOf("LOGIN;"));
  assert.ok(ENABLE_SQL.indexOf(HBA_CHECK_SQL) < ENABLE_SQL.indexOf("LOGIN;"));
  assert.match(
    validateSql,
    /relkind IN \('r', 'p', 'v', 'm', 'f'\) AND has_table_privilege\(\$1, c\.oid, 'MAINTAIN'\)/,
  );
  assert.match(SUSPEND_SQL, /ALTER ROLE lizardtail_readonly NOLOGIN/);
  for (const check of [
    "has_any_column_privilege(r, c.oid, 'UPDATE')",
    "has_any_column_privilege(r, c.oid, 'INSERT')",
    "lo_compat_privileges",
    "has_any_column_privilege(r, 'pg_catalog.pg_authid', 'SELECT')",
    "has_table_privilege($1, c.oid, 'MAINTAIN')",
    "has_server_privilege",
  ])
    assert.ok(validateSql.includes(check), check);
  // The hba check runs inside the same transaction, before LOGIN, and orders
  // rules across include files (rule_number) on PostgreSQL 16+.
  assert.ok(sql.includes(HBA_CHECK_SQL));
  assert.match(HBA_CHECK_SQL, /ORDER BY rule_number/);
  assert.match(HBA_CHECK_SQL, /file_name = current_setting\('hba_file'\)/);
  assert.match(HBA_CHECK_SQL, /error IS NOT NULL/);
  // Atomic hba replacement: temp file beside the live one, previous kept.
  assert.match(
    HBA_SCRIPT,
    /if cmp -s "\$tmp" "\$f"; then echo unchanged; exit 0; fi\ncp -p "\$f" "\$f\.lizardtail\.prev"\nmv -f "\$tmp" "\$f"\necho changed$/,
  );
  assert.match(HBA_RESTORE_SCRIPT, /mv -f "\$tmp" "\$f"$/);
  // TEMPORARY and EXECUTE go back only to roles that effectively held them.
  assert.match(
    sql,
    /had := ARRAY\(SELECT quote_ident\(rolname\)[^;]*has_database_privilege\(oid, current_database\(\), 'TEMPORARY'\)\);\n\s*EXECUTE format\('REVOKE TEMPORARY/,
  );
  // So does CREATE on schema public (a PUBLIC default up to PostgreSQL 14).
  assert.match(
    sql,
    /had := ARRAY\(SELECT quote_ident\(rolname\)[^;]*has_schema_privilege\(oid, 'public', 'CREATE'\)\);\n\s*REVOKE CREATE ON SCHEMA public FROM PUBLIC;\n\s*FOREACH o IN ARRAY had LOOP\n\s*EXECUTE format\('GRANT CREATE ON SCHEMA public TO %s', o\);/,
  );
  assert.doesNotMatch(sql, /FOR o IN SELECT/);
  assert.deepEqual(HBA_RULES, [
    "host app lizardtail_readonly all scram-sha-256",
    "host all lizardtail_readonly all reject",
    "local all lizardtail_readonly reject",
  ]);
  assert.throws(() => setupSql("x'; DROP ROLE postgres; --"), /Invalid/);
});
test("retention is opt-in and paused while a main reset is pending", async () => {
  const { applyRetention } = await import("../src/managed/resources.js");
  const { unlink } = await import("node:fs/promises");
  const dir = await mkdtemp(path.join(os.tmpdir(), "lt-retain-"));
  try {
    for (const f of ["backup-1.sql", "backup-2.sqlite", "backup-3.sql"])
      await writeFile(path.join(dir, f), "x");
    const plan = (keepBackups?: number) =>
      ({
        dir,
        project: {
          database: {
            kind: "sqlite",
            migrate: ["true"],
            ...(keepBackups === undefined ? {} : { keepBackups }),
          },
        },
      }) as any;
    assert.deepEqual(await applyRetention(plan()), []);
    await writeFile(path.join(dir, "reset.json"), "{}");
    assert.deepEqual(await applyRetention(plan(1)), []);
    await unlink(path.join(dir, "reset.json"));
    assert.deepEqual(
      new Set(await applyRetention(plan(1))),
      new Set(["backup-1.sql", "backup-2.sqlite"]),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("run() keeps multi-byte UTF-8 intact across pipe chunks and streams exact bytes to a private file", async () => {
  const { stat } = await import("node:fs/promises");
  const script =
    "process.stdout.write(Buffer.concat([Buffer.alloc(65535, 97), Buffer.from('€😀é'.repeat(30000))]))";
  const expected = "a".repeat(65535) + "€😀é".repeat(30000);
  const out = await run(process.execPath, ["-e", script]);
  assert.equal(out.match(/�/g), null);
  assert.equal(out, expected);
  const dir = await mkdtemp(path.join(os.tmpdir(), "lt-run-"));
  try {
    const file = path.join(dir, "out.sql");
    assert.equal(
      await run(process.execPath, ["-e", script], { stdoutFile: file }),
      "",
    );
    assert.equal((await readFile(file)).toString("utf8"), expected);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    await assert.rejects(
      run(process.execPath, ["-e", "1"], { stdoutFile: file }),
      /EEXIST/,
    );
    const echoed = await run(
      process.execPath,
      ["-e", "process.stdin.pipe(process.stdout)"],
      { stdinFile: file },
    );
    assert.equal(echoed, expected);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("shared read-only features refuse migrate until forked and report shared/forked state without secrets", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "lt-shared-"));
  const oldState = process.env.LIZARDTAIL_STATE_DIR;
  try {
    await writeFile(
      path.join(temp, "host.json"),
      JSON.stringify({ exposure: "none", portMin: 27000, portMax: 27999 }),
    );
    const manifest = { ...project, database: sharedDatabase };
    await writeFile(
      path.join(temp, "lizardtail.project.json"),
      JSON.stringify(manifest),
    );
    const env = {
      ...process.env,
      LIZARDTAIL_STATE_DIR: path.join(temp, "state"),
      LIZARDTAIL_HOST_CONFIG: path.join(temp, "host.json"),
    };
    const cli = path.resolve("dist/index.js");
    const lt = (...args: string[]) =>
      run(process.execPath, [cli, ...args], { cwd: temp, env });
    const main = JSON.parse(await lt("plan", "--instance", "main"));
    const feature = JSON.parse(await lt("plan", "--instance", "feature"));
    assert.equal(main.database, "main");
    assert.equal(feature.database, "shared-readonly");
    await assert.rejects(
      lt("db", "migrate", "--instance", "feature"),
      /run lizardtail db fork first/,
    );
    await assert.rejects(
      lt("db", "fork", "--instance", "main"),
      /Main is always writable/,
    );
    await assert.rejects(
      lt("db", "reset", "--instance", "feature"),
      /db reset applies to main/,
    );
    await assert.rejects(
      lt("db", "reset", "--instance", "main"),
      /requires a database.seed/,
    );
    process.env.LIZARDTAIL_STATE_DIR = env.LIZARDTAIL_STATE_DIR;
    const { values } = await import("../src/managed/resources.js");
    const reg = await registry();
    const mainPlan = Object.values(reg.instances).find(
      (p) => p.instance === "main",
    )!;
    const featurePlan = Object.values(reg.instances).find(
      (p) => p.instance === "feature",
    )!;
    await assert.rejects(values(featurePlan), /not prepared/);
    const password = "cd".repeat(24);
    await writeFile(
      path.join(mainPlan.dir, "readonly.json"),
      JSON.stringify({ password }),
    );
    const shared = await values(featurePlan);
    assert.equal(
      shared["database.url"],
      `postgresql://lizardtail_readonly:${password}@127.0.0.1:${mainPlan.ports.db}/app`,
    );
    const status = await lt("status");
    assert.equal(
      JSON.parse(status).find((x: any) => x.instance === "feature").database,
      "shared-readonly",
    );
    assert.doesNotMatch(status + JSON.stringify(feature), new RegExp(password));
    // A fork is marked by the feature's own initialized copy.
    await writeFile(path.join(featurePlan.dir, "database.ready"), "{}");
    assert.equal(
      JSON.parse(await lt("status")).find((x: any) => x.instance === "feature")
        .database,
      "forked",
    );
    const forked = await values(featurePlan);
    assert.match(
      forked["database.url"],
      new RegExp(
        `^postgresql://postgres:[a-f0-9]+@127.0.0.1:${featurePlan.ports.db}/app$`,
      ),
    );
    // Forking an already forked feature is a no-op rather than a reclone.
    JSON.parse(await lt("db", "fork", "--instance", "feature"));
    // Main's registered manifest decides: a worktree whose own (older)
    // manifest says "copy" still gets shared access while main opts in.
    await writeFile(
      path.join(temp, "lizardtail.project.json"),
      JSON.stringify({
        ...manifest,
        database: { ...sharedDatabase, features: "copy" },
      }),
    );
    const older = JSON.parse(await lt("plan", "--instance", "older-feature"));
    assert.equal(older.database, "shared-readonly");
    // Main re-planned in copy mode: features get private copies, nothing to fork,
    // even if their own manifest asks for shared access; existing copies stay.
    await lt("plan", "--instance", "main");
    await writeFile(
      path.join(temp, "lizardtail.project.json"),
      JSON.stringify(manifest),
    );
    const late = JSON.parse(await lt("plan", "--instance", "late-feature"));
    assert.equal(late.database, "copy");
    await assert.rejects(
      lt("db", "fork", "--instance", "late-feature"),
      /requires main's database.features "shared-readonly"/,
    );
    assert.equal(
      JSON.parse(await lt("status")).find((x: any) => x.instance === "feature")
        .database,
      "copy",
    );
    // A finished feature never provisions a private copy again.
    await writeFile(
      path.join(featurePlan.dir, "finish.json"),
      JSON.stringify({ stage: "cleaned" }),
    );
    await rm(path.join(featurePlan.dir, "database.ready"));
    await assert.rejects(
      lt("db", "fork", "--instance", "feature"),
      /Instance was finished/,
    );
    await assert.rejects(
      lt("exec", "--instance", "feature", "--", "true"),
      /Instance was finished/,
    );
    // Finish is terminal: a repeat returns early and leaves the journal as is.
    const finished = await readFile(
      path.join(featurePlan.dir, "finish.json"),
      "utf8",
    );
    await lt("finish", "--pr", "1", "--instance", "feature");
    assert.equal(
      await readFile(path.join(featurePlan.dir, "finish.json"), "utf8"),
      finished,
    );
  } finally {
    if (oldState === undefined) delete process.env.LIZARDTAIL_STATE_DIR;
    else process.env.LIZARDTAIL_STATE_DIR = oldState;
    await rm(temp, { recursive: true, force: true });
  }
});
test("main reset by swap-by-rename recovers from a crash between any two steps, never drops main's data, anything reachable or anything a project command ran on", async () => {
  const { runReset, restorePrevious } = await import("../src/managed/reset.js");
  const ORIGINAL_ACL = "{=Tc/owner,owner=CTc/owner,app=c/owner}";
  const SETTINGS = 'search_path="$user", public, odd';
  type Db = {
    oid: number;
    data: string;
    acl: string;
    settings: string;
    exposed?: boolean;
    /** A migrate or seed ran on it (it may hold a client's writes). */
    ran?: boolean;
  };
  type World = {
    journal: any;
    dbs: Record<string, Db>;
    ledger: Record<string, { oid: number; acl: boolean }>;
    nextOid: number;
    running: boolean;
    drops: number[];
    calls: string[];
    logs: string[];
  };
  const fresh = (): World => ({
    journal: null,
    dbs: {
      app: {
        oid: 1,
        data: "original",
        acl: ORIGINAL_ACL,
        settings: SETTINGS,
        exposed: true,
      },
    },
    ledger: {},
    nextOid: 100,
    running: true,
    drops: [],
    calls: [],
    logs: [],
  });
  const realNow = Date.now;
  // `crashAt` stops the run for good before that step (the process died).
  const ops = (w: World, crashAt = -1, failing?: string) => {
    let n = 0;
    let crashed!: () => void;
    const crash = new Promise<void>((r) => (crashed = r));
    const step =
      <A extends unknown[], R>(name: string, fn: (...a: A) => R) =>
      async (...a: A): Promise<R> => {
        if (n++ === crashAt) {
          crashed();
          await new Promise(() => {});
        }
        w.calls.push(name);
        if (name === failing) throw Error(`${name} failed`);
        return fn(...a);
      };
    return {
      crash,
      ops: {
        load: step("load", () => structuredClone(w.journal)),
        save: step("save", (j: any) => void (w.journal = structuredClone(j))),
        clear: step("clear", () => void (w.journal = null)),
        running: step("running", () => w.running),
        stop: step("stop", () => void (w.running = false)),
        start: step("start", () => void (w.running = true)),
        startDatabase: step("startDatabase", () => {}),
        names: (ts: number) => ({
          app: "app",
          prev: `app_prev_${ts}`,
          reset: `app_reset_${ts}`,
          failed: `app_failed_${ts}`,
        }),
        catalog: step("catalog", () =>
          Object.fromEntries(
            Object.entries(w.dbs).map(([k, v]) => [
              k,
              { oid: v.oid, shape: "s" },
            ]),
          ),
        ),
        preflight: step("preflight", () => {}),
        previous: step("previous", () => {
          const name = Object.keys(w.ledger)
            .filter(
              (k) =>
                k.startsWith("app_prev_") && w.dbs[k]?.oid === w.ledger[k].oid,
            )
            .sort()
            .at(-1);
          return name && { name, ...w.ledger[name] };
        }),
        remember: step(
          "remember",
          (name: string, oid: number, acl: boolean) => {
            w.ledger[name] = { oid, acl };
          },
        ),
        forget: step("forget", (name: string) => {
          delete w.ledger[name];
        }),
        quiesce: step("quiesce", () => {}),
        backup: step("backup", () => {
          assert.equal(w.dbs.app.data, "original");
          return "backup-1.sql";
        }),
        create: step("create", (name: string) => {
          assert.ok(!w.dbs[name]);
          w.dbs[name] = {
            oid: w.nextOid++,
            data: "empty",
            acl: "{}",
            settings: "",
          };
          return w.dbs[name].oid;
        }),
        drop: step("drop", (name: string, oid: number) => {
          assert.equal(w.dbs[name]?.oid, oid);
          assert.ok(!w.dbs[name].exposed, `dropped reachable ${name}`);
          assert.ok(
            !w.dbs[name].ran,
            `dropped ${name} after a project command`,
          );
          w.drops.push(oid);
          delete w.dbs[name];
        }),
        rename: step("rename", (from: string, to: string) => {
          assert.ok(w.dbs[from] && !w.dbs[to], `${from} -> ${to}`);
          w.dbs[to] = w.dbs[from];
          delete w.dbs[from];
        }),
        copySettings: step("copySettings", (from: string, to: string) => {
          assert.ok(!w.dbs[to].exposed);
          w.dbs[to].settings = w.dbs[from].settings;
        }),
        migrate: step("migrate", () => {
          assert.equal(w.dbs.app.data, "empty");
          // Settings are in place before migrate, and the database is fenced.
          assert.equal(w.dbs.app.settings, SETTINGS);
          assert.ok(!w.dbs.app.exposed);
          w.dbs.app.ran = true;
          w.dbs.app.data = "migrated";
        }),
        seed: step("seed", () => {
          assert.equal(w.dbs.app.data, "migrated");
          w.dbs.app.ran = true;
          w.dbs.app.data = "seeded";
        }),
        mark: step("mark", () => {}),
        copyAccess: step("copyAccess", (from: string, to: string) => {
          assert.ok(
            w.journal.phase === "exposing" || w.journal.replayAcl,
            "ACL replayed outside exposing or a journaled restore",
          );
          assert.ok(w.dbs[from].exposed, `replaying a fenced ACL from ${from}`);
          w.dbs[to].acl = w.dbs[from].acl;
          w.dbs[to].exposed = true;
        }),
        assertAclCopyable: step("assertAclCopyable", () => {}),
        retention: step("retention", () => {}),
        revalidate: step("revalidate", () => {}),
        log: (m: string) => void w.logs.push(m),
      },
    };
  };
  Date.now = () => 1000;
  try {
    const clean = fresh();
    await runReset(ops(clean).ops);
    assert.deepEqual(clean.dbs, {
      app: {
        oid: 100,
        data: "seeded",
        acl: ORIGINAL_ACL,
        settings: SETTINGS,
        exposed: true,
        ran: true,
      },
      app_prev_1000: {
        oid: 1,
        data: "original",
        acl: ORIGINAL_ACL,
        settings: SETTINGS,
        exposed: true,
      },
    });
    assert.deepEqual(clean.ledger, { app_prev_1000: { oid: 1, acl: true } });
    assert.equal(clean.journal, null);
    assert.equal(clean.running, true);
    const finalState = (w: World, where: string) => {
      // The original database is never dropped and keeps its data and ACL.
      assert.ok(!w.drops.includes(1), where);
      const original = Object.values(w.dbs).find((d) => d.oid === 1);
      assert.deepEqual(
        original && { ...original },
        {
          oid: 1,
          data: "original",
          acl: ORIGINAL_ACL,
          settings: SETTINGS,
          exposed: true,
        },
        where,
      );
      // A leftover new database exists only if its OID was never journaled,
      // and then it was reported, not dropped.
      for (const k of Object.keys(w.dbs).filter((k) =>
        k.startsWith("app_reset_"),
      ))
        assert.ok(
          w.logs.some((l) => l.startsWith(`Left ${k} alone`)),
          `${where}: ${k} silently left`,
        );
      // The ledger lists exactly the previous and failed databases that
      // exist, and an ACL as verified only where it was replayed.
      assert.deepEqual(
        Object.fromEntries(
          Object.entries(w.ledger).map(([k, v]) => [k, v.oid]),
        ),
        Object.fromEntries(
          Object.entries(w.dbs)
            .filter(([k]) => /^app_(prev|failed)_/.test(k))
            .map(([k, v]) => [k, v.oid]),
        ),
        where,
      );
      for (const [k, v] of Object.entries(w.ledger))
        assert.ok(!v.acl || w.dbs[k].exposed, `${where}: ${k} acl`);
      assert.equal(w.journal, null, where);
      assert.equal(w.running, true, where);
    };
    const seen = {
      orphan: 0,
      exposingRestore: 0,
      unfencedResume: 0,
      failedKept: 0,
    };
    for (let at = 0; at < clean.calls.length; at++) {
      for (const recovery of ["resume", "restore"] as const) {
        const w = fresh();
        const first = ops(w, at);
        void runReset(first.ops);
        await first.crash;
        const phase = w.journal?.phase;
        const step = clean.calls[at];
        const where = `crash before step ${at} (${step}, phase ${phase}), ${recovery}`;
        if (!w.journal && w.dbs.app.data === "seeded") {
          // Crashed after the journal was removed: the reset is complete.
          assert.ok(["retention", "start"].includes(step), where);
          continue;
        }
        if (!w.journal) {
          // Crashed before the journal was written: nothing changed.
          assert.deepEqual(Object.keys(w.dbs), ["app"], where);
          continue;
        }
        const orphan =
          w.journal.resetName &&
          w.dbs[w.journal.resetName] &&
          w.journal.resetOid === undefined;
        if (orphan) seen.orphan++;
        w.calls = [];
        if (recovery === "resume") {
          await runReset(ops(w).ops);
          finalState(w, where);
          assert.equal(w.dbs.app.data, "seeded", where);
          assert.equal(w.dbs.app.acl, ORIGINAL_ACL, where);
          assert.equal(w.dbs.app.settings, SETTINGS, where);
          if (phase === "migrating" && w.dbs.app_failed_1000_1) {
            seen.failedKept++;
            assert.ok(!w.drops.includes(100), where);
          }
          if (phase === "unfenced") {
            seen.unfencedResume++;
            assert.ok(!w.calls.includes("drop"), where);
            assert.ok(!w.calls.includes("rename"), where);
          }
        } else {
          await restorePrevious(ops(w).ops);
          finalState(w, where);
          assert.equal(w.dbs.app.oid, 1, where);
          if (["seeded", "exposing", "unfenced"].includes(phase)) {
            // The replacement may have been reachable: kept, never dropped.
            if (phase === "exposing") seen.exposingRestore++;
            assert.deepEqual(w.drops, [], where);
            const kept = Object.entries(w.dbs).find(([, d]) => d.oid === 100);
            assert.match(kept?.[0] ?? "", /^app_prev_\d+$/, where);
            assert.equal(kept?.[1].data, "seeded", where);
          } else
            assert.deepEqual(
              Object.keys(w.dbs).filter(
                (k) =>
                  !k.startsWith("app_reset_") &&
                  // A migrate or seed ran on it: kept as a failed attempt.
                  !(phase === "migrating" && k === "app_failed_1000_1"),
              ),
              ["app"],
              where,
            );
        }
      }
    }
    assert.ok(seen.orphan >= 2, `orphan cases: ${seen.orphan}`);
    assert.ok(seen.exposingRestore >= 1, "restore during exposing");
    assert.ok(seen.unfencedResume >= 1, "resume after unfence");
    assert.ok(seen.failedKept >= 1, "failed attempt kept on resume");

    // A preflight refusal changes nothing and leaves no journal.
    const refused = fresh();
    await assert.rejects(
      runReset(ops(refused, -1, "preflight").ops),
      /preflight failed/,
    );
    assert.equal(refused.journal, null);
    assert.deepEqual(Object.keys(refused.dbs), ["app"]);

    // A failure before anything is renamed drops only this reset's database.
    const early = fresh();
    await assert.rejects(
      runReset(ops(early, -1, "copySettings").ops),
      /stopped before changing main; main was not changed/,
    );
    assert.deepEqual(Object.keys(early.dbs), ["app"]);
    assert.deepEqual(early.drops, [100]);
    assert.equal(early.journal, null);
    assert.equal(early.running, true);

    // A failed seed keeps the journal. A migration may have granted access
    // and a client written meanwhile, so the rerun keeps that attempt as
    // app_failed_<ts>_<n> (ledger, ACL unverified) and builds a fresh one.
    const seedFails = fresh();
    await assert.rejects(
      runReset(ops(seedFails, -1, "seed").ops),
      /Fix the cause and rerun/,
    );
    assert.equal(seedFails.journal.phase, "migrating");
    assert.equal(seedFails.dbs.app.data, "migrated");
    assert.equal(seedFails.dbs.app_prev_1000.oid, 1);
    seedFails.dbs.app.data = "client-write";
    await runReset(ops(seedFails).ops);
    finalState(seedFails, "after failed seed");
    assert.deepEqual(seedFails.drops, []);
    assert.equal(seedFails.dbs.app.oid, 101);
    assert.equal(seedFails.dbs.app.data, "seeded");
    assert.equal(seedFails.dbs.app_failed_1000_1.data, "client-write");
    assert.deepEqual(seedFails.ledger.app_failed_1000_1, {
      oid: 100,
      acl: false,
    });
    assert.match(
      seedFails.logs.join("\n"),
      /Kept the failed attempt as app_failed_1000_1/,
    );
    // Aborting such a reset keeps the attempt too and puts the original back.
    const abortFailed = fresh();
    await assert.rejects(runReset(ops(abortFailed, -1, "seed").ops));
    abortFailed.dbs.app.data = "client-write";
    await restorePrevious(ops(abortFailed).ops);
    finalState(abortFailed, "abort after failed seed");
    assert.equal(abortFailed.dbs.app.oid, 1);
    assert.equal(abortFailed.dbs.app_failed_1000_1.data, "client-write");
    assert.deepEqual(abortFailed.drops, []);

    // Both of those runs crashed between any two steps (inside setAsideFailed
    // and in createFresh's journal writes still at `migrating`), then resumed
    // with db reset and with --restore-previous: the attempt with the
    // client's write is kept and recorded, main's original stays intact.
    const failedSeed = async () => {
      const w = fresh();
      await assert.rejects(runReset(ops(w, -1, "seed").ops));
      w.dbs.app.data = "client-write";
      w.calls = [];
      return w;
    };
    const keptAttempt = (w: World, where: string) => {
      assert.equal(w.dbs.app_failed_1000_1?.oid, 100, where);
      assert.equal(w.dbs.app_failed_1000_1.data, "client-write", where);
      assert.deepEqual(
        w.ledger.app_failed_1000_1,
        { oid: 100, acl: false },
        where,
      );
    };
    const crashSeen = { midSetAside: 0, interimCreate: 0, abortRefused: 0 };
    for (const path of ["rebuild", "abort"] as const) {
      const command = path === "rebuild" ? runReset : restorePrevious;
      const probe = await failedSeed();
      await command(ops(probe).ops);
      for (let at = 0; at < probe.calls.length; at++) {
        for (const recovery of ["resume", "restore"] as const) {
          const w = await failedSeed();
          const first = ops(w, at);
          void command(first.ops);
          await first.crash;
          const j = w.journal;
          const where = `${path}: crash before step ${at} (${probe.calls[at]}, phase ${j?.phase}, attempt ${j?.attempt}), ${recovery}`;
          if (!j) {
            // Crashed after the journal was removed: only retention and the
            // restart were left.
            assert.ok(["retention", "start"].includes(probe.calls[at]), where);
            keptAttempt(w, where);
            continue;
          }
          if (w.dbs.app?.oid === 100 && w.ledger.app_failed_1000_1)
            crashSeen.midSetAside++;
          if (j.phase === "migrating" && j.attempt === 2)
            crashSeen.interimCreate++;
          if (recovery === "resume" && j.aborting) {
            // A started abort is finished by --restore-previous, not reset.
            const before = structuredClone(w.dbs);
            await assert.rejects(
              runReset(ops(w).ops),
              /putting main's previous database back is pending; rerun .*--restore-previous/,
            );
            assert.deepEqual(w.dbs, before, where);
            crashSeen.abortRefused++;
            await restorePrevious(ops(w).ops);
            assert.equal(w.dbs.app.oid, 1, where);
          } else if (recovery === "resume") {
            await runReset(ops(w).ops);
            assert.equal(w.dbs.app.data, "seeded", where);
            assert.equal(w.dbs.app.acl, ORIGINAL_ACL, where);
            assert.equal(w.dbs.app.settings, SETTINGS, where);
          } else {
            await restorePrevious(ops(w).ops);
            assert.equal(w.dbs.app.oid, 1, where);
          }
          finalState(w, where);
          keptAttempt(w, where);
        }
      }
    }
    assert.ok(
      crashSeen.midSetAside >= 4,
      `mid set-aside: ${crashSeen.midSetAside}`,
    );
    assert.ok(
      crashSeen.interimCreate >= 4,
      `interim create: ${crashSeen.interimCreate}`,
    );
    assert.ok(
      crashSeen.abortRefused >= 2,
      `abort refused: ${crashSeen.abortRefused}`,
    );

    // After a completed reset, restore-previous swaps without dropping: the
    // seeded database is kept as a newer previous database.
    const done = structuredClone(clean);
    done.calls = [];
    await restorePrevious(ops(done).ops);
    assert.equal(done.dbs.app.oid, 1);
    assert.equal(done.dbs.app_prev_1001.oid, 100); // never reuses `from`'s name
    assert.deepEqual(done.ledger, { app_prev_1001: { oid: 100, acl: true } });
    assert.deepEqual(done.drops, []);

    // Restore before the ACL replay keeps the fenced replacement with an
    // unverified ACL; a second restore promotes it only together with a
    // verified replay of the current database's ACL, also across crashes.
    const fencedRestore = async (crashAt = -1) => {
      const w = fresh();
      await assert.rejects(runReset(ops(w, -1, "copyAccess").ops));
      assert.equal(w.journal.phase, "exposing");
      await restorePrevious(ops(w).ops);
      assert.equal(w.dbs.app.oid, 1);
      assert.deepEqual(w.ledger.app_prev_1001, { oid: 100, acl: false });
      assert.ok(!w.dbs.app_prev_1001.exposed);
      w.calls = [];
      const first = ops(w, crashAt);
      let finished = false;
      void restorePrevious(first.ops).then(() => (finished = true));
      await Promise.race([first.crash, new Promise((r) => setTimeout(r, 20))]);
      if (!finished && w.journal) await restorePrevious(ops(w).ops);
      return { w, finished };
    };
    for (let at = 0; ; at++) {
      const { w, finished } = await fencedRestore(at);
      if (w.dbs.app.oid === 1 && !w.journal) continue; // crashed before the journal
      const where = `second restore, crash at ${at}`;
      assert.equal(w.dbs.app.oid, 100, where);
      assert.equal(w.dbs.app.acl, ORIGINAL_ACL, where);
      assert.ok(w.dbs.app.exposed, where);
      assert.deepEqual(w.drops, [], where);
      assert.equal(w.journal, null, where);
      if (finished) break;
    }
    // When the current ACL cannot be carried over, the restore refuses first.
    {
      const w = fresh();
      await assert.rejects(runReset(ops(w, -1, "copyAccess").ops));
      await restorePrevious(ops(w).ops);
      const before = structuredClone(w.dbs);
      await assert.rejects(
        restorePrevious(ops(w, -1, "assertAclCopyable").ops),
        /never had main's database ACL replayed .*assertAclCopyable failed\. Nothing was changed/,
      );
      assert.deepEqual(w.dbs, before);
      assert.equal(w.journal, null);
    }
    // The restore uses the ledger's OID; a database recreated under the
    // recorded name is refused before anything changes.
    {
      const w = structuredClone(clean);
      const o = ops(w).ops;
      o.previous = async () => ({ name: "app_prev_1000", oid: 7, acl: true });
      await assert.rejects(
        restorePrevious(o),
        /no longer the database recorded/,
      );
      assert.equal(w.dbs.app.oid, 100);
      assert.equal(w.journal, null);
    }
    // A crash in that restore resumes from its own journal.
    let resumedRestores = 0;
    for (let at = 0; ; at++) {
      const w = structuredClone(clean);
      const first = ops(w, at);
      let finished = false;
      void restorePrevious(first.ops).then(() => (finished = true));
      await Promise.race([first.crash, new Promise((r) => setTimeout(r, 20))]);
      if (finished) break;
      if (w.journal) await restorePrevious(ops(w).ops);
      else continue;
      resumedRestores++;
      assert.equal(w.dbs.app.oid, 1, `restore crash at ${at}`);
      assert.deepEqual(w.drops, []);
      assert.equal(w.journal, null);
    }
    assert.ok(resumedRestores >= 3, String(resumedRestores));
  } finally {
    Date.now = realNow;
  }
});
test("database settings are carried over as pg_dump writes them; unsafe lists refuse", async () => {
  const { settingStatement, splitSettingList } =
    await import("../src/managed/resources.js");
  assert.equal(
    settingStatement("app", null, "application_name=default"),
    `ALTER DATABASE "app" SET "application_name" TO 'default';`,
  );
  assert.equal(
    settingStatement("app_reset_1_1", "smoke_app", "application_name=it's; x"),
    `ALTER ROLE "smoke_app" IN DATABASE "app_reset_1_1" SET "application_name" TO 'it''s; x';`,
  );
  assert.equal(
    settingStatement(
      "app",
      null,
      'search_path="$user", public, "Odd ""q"" Schema"',
    ),
    `ALTER DATABASE "app" SET "search_path" TO '$user', 'public', 'Odd "q" Schema';`,
  );
  assert.deepEqual(splitSettingList('""'), [""]);
  assert.deepEqual(splitSettingList(" a ,b\t"), ["a", "b"]);
  for (const bad of ['"open', "a b", "a,,b", "", "  "])
    assert.equal(splitSettingList(bad), undefined, JSON.stringify(bad));
  assert.throws(
    () => settingStatement("app", null, 'search_path="open'),
    /cannot be parsed safely/,
  );
  // Only the known list settings are split; anything else is one literal.
  assert.equal(
    settingStatement("app", null, 'work_mem="8MB", x'),
    `ALTER DATABASE "app" SET "work_mem" TO '"8MB", x';`,
  );
});
test("list settings compare element by element, scalars exactly", async () => {
  const { normalizeSettings } = await import("../src/managed/resources.js");
  // FROM CURRENT can store a list without the space the server adds when it
  // joins the elements of ALTER ... SET search_path TO 'public', 'pg_catalog'.
  assert.deepEqual(
    normalizeSettings([
      { role: "r", config: ["search_path=public,pg_catalog", "work_mem=8MB"] },
    ]),
    normalizeSettings([
      { role: "r", config: ["work_mem=8MB", "search_path=public, pg_catalog"] },
    ]),
  );
  assert.notDeepEqual(
    normalizeSettings([
      { role: null, config: ["search_path=public,pg_catalog"] },
    ]),
    normalizeSettings([
      { role: null, config: ["search_path=pg_catalog, public"] },
    ]),
  );
  // Scalars stay exact, including a list-looking value of a scalar setting.
  for (const [a, b] of [
    ["application_name=a,b", "application_name=a, b"],
    ["application_name=default", "application_name=DEFAULT"],
  ])
    assert.notDeepEqual(
      normalizeSettings([{ role: null, config: [a] }]),
      normalizeSettings([{ role: null, config: [b] }]),
    );
  // The role is part of the setting.
  assert.notDeepEqual(
    normalizeSettings([{ role: "a", config: ["work_mem=8MB"] }]),
    normalizeSettings([{ role: null, config: ["work_mem=8MB"] }]),
  );
});
test("hba opt-in checks the on-disk configuration first and never leaves main down", async () => {
  const { applyHbaPolicy } = await import("../src/managed/readonly.js");
  const world = (o: {
    errors?: string[][];
    pending?: boolean;
    changed?: boolean;
    failing?: string;
  }) => {
    const calls: string[] = [];
    let marker = !!o.pending;
    let i = 0;
    const step =
      <R>(name: string, fn: () => R) =>
      async () => {
        calls.push(name);
        if (name === o.failing) throw Error(`${name} failed`);
        return fn();
      };
    const ops = {
      configErrors: step("configErrors", () => o.errors?.[i++] ?? []),
      pending: step("pending", () => marker),
      mark: step("mark", () => void (marker = true)),
      unmark: step("unmark", () => void (marker = false)),
      write: step("write", () => !!o.changed),
      check: step("check", () => {}),
      restart: step("restart", () => {}),
      reload: step("reload", () => {}),
      suspend: step("suspend", () => {}),
      restore: step("restore", () => {}),
      restoreStopped: step("restoreStopped", () => {}),
    };
    const validate = step("validate", () => {});
    return { calls, ops, validate, marker: () => marker };
  };
  // Errors already on disk: refuse before writing or marking anything.
  let w = world({ errors: [["pg_hba.conf line 3: invalid"]], changed: true });
  await assert.rejects(
    applyHbaPolicy(w.ops, w.validate),
    /configuration on disk has errors \(pg_hba.conf line 3: invalid\)/,
  );
  assert.deepEqual(w.calls, ["configErrors"]);
  // The candidate does not parse: put the previous file back, no restart.
  w = world({ errors: [[], ["pg_hba.conf line 1: bad"]], changed: true });
  await assert.rejects(applyHbaPolicy(w.ops, w.validate), /would not load/);
  assert.deepEqual(w.calls.slice(-2), ["suspend", "restore"]);
  assert.ok(!w.calls.includes("restart"));
  // The server does not come back: the previous file goes back with the
  // server stopped, and it is started again; the marker stays for a retry.
  w = world({ changed: true, failing: "restart" });
  await assert.rejects(
    applyHbaPolicy(w.ops, w.validate),
    /did not come back .*previous pg_hba.conf was put back/,
  );
  assert.deepEqual(w.calls.slice(-3), ["restart", "restoreStopped", "suspend"]);
  assert.ok(!w.calls.includes("restore"));
  assert.ok(w.marker());
  // A new or changed block: marker before the write, one restart, cleared
  // only after validation.
  w = world({ changed: true });
  await applyHbaPolicy(w.ops, w.validate);
  assert.deepEqual(w.calls, [
    "configErrors",
    "pending",
    "mark",
    "write",
    "configErrors",
    "check",
    "restart",
    "validate",
    "unmark",
  ]);
  // A failed validation drains readers, then restores; the marker stays.
  w = world({ changed: true, failing: "validate" });
  await assert.rejects(applyHbaPolicy(w.ops, w.validate));
  assert.deepEqual(w.calls.slice(-3), ["validate", "suspend", "restore"]);
  assert.ok(w.marker());
  // A crash between replacing the file and restarting left the marker: the
  // unchanged file is still restarted once.
  w = world({ pending: true, changed: false });
  await applyHbaPolicy(w.ops, w.validate);
  assert.ok(w.calls.includes("restart") && !w.calls.includes("reload"));
  assert.ok(!w.marker());
  // Unchanged and nothing pending: a reload only.
  w = world({ changed: false });
  await applyHbaPolicy(w.ops, w.validate);
  assert.ok(w.calls.includes("reload") && !w.calls.includes("restart"));
  assert.ok(!w.marker());
});
test("reader probes require password authentication, not trust", async () => {
  const { assertProbes } = await import("../src/managed/readonly.js");
  const ok = {
    allowed: 'FATAL:  role "lizardtail_readonly" is not permitted to log in',
    wrong:
      'FATAL:  password authentication failed for user "lizardtail_readonly"',
    denied:
      'FATAL:  pg_hba.conf rejects connection for host "127.0.0.1", user "lizardtail_readonly", database "postgres"',
  };
  assertProbes(ok);
  // Under `trust` a wrong password reaches the login check just the same.
  assert.throws(
    () => assertProbes({ ...ok, wrong: ok.allowed }),
    /a wrong password was not rejected/,
  );
  assert.throws(
    () => assertProbes({ ...ok, denied: ok.allowed }),
    /does not reject the shared read-only login outside app/,
  );
  // Once enabled, the right password must connect; a refusal is a failure.
  assertProbes({ ...ok, allowed: "connected: 1\n" }, true);
  assert.throws(() => assertProbes(ok, true), /not authenticated/);
  assert.throws(() => assertProbes({ ...ok, allowed: "connected: 1\n" }));
});
test("re-validating an enabled reader that passes never sets NOLOGIN; any failed check repairs it", async () => {
  const { ensureReader, READER_CHECK_SQL, READER_ENABLED_SQL } =
    await import("../src/managed/readonly.js");
  const good = {
    allowed: "connected: 1\n",
    wrong:
      'FATAL:  password authentication failed for user "lizardtail_readonly"',
    denied:
      'FATAL:  pg_hba.conf rejects connection for host "127.0.0.1", user "lizardtail_readonly", database "postgres"',
  };
  const attempt = async (
    over: {
      enabled?: boolean;
      pending?: boolean;
      errors?: string[];
      invalid?: boolean;
      probe?: Partial<typeof good>;
    } = {},
  ) => {
    const calls: string[] = [];
    const result = await ensureReader(
      {
        enabled: async () => (calls.push("enabled"), over.enabled ?? true),
        pending: async () => (calls.push("pending"), over.pending ?? false),
        configErrors: async () => (calls.push("errors"), over.errors ?? []),
        validate: async () => {
          calls.push("validate");
          if (over.invalid) throw Error("can write sample");
        },
        probe: async () => (calls.push("probe"), { ...good, ...over.probe }),
      },
      async () => void calls.push("repair (NOLOGIN first)"),
    );
    return { result, calls };
  };
  const passing = await attempt();
  assert.equal(passing.result, "valid");
  assert.deepEqual(passing.calls, [
    "enabled",
    "pending",
    "errors",
    "validate",
    "probe",
  ]);
  for (const [why, over] of Object.entries({
    disabled: { enabled: false },
    marker: { pending: true },
    "config errors": { errors: ["pg_hba.conf line 3: x"] },
    "contract fails": { invalid: true },
    "login refused": {
      probe: {
        allowed:
          'FATAL:  role "lizardtail_readonly" is not permitted to log in',
      },
    },
    trust: { probe: { wrong: "connected: 1" } },
    "other database": { probe: { denied: "connected: 1" } },
  })) {
    const r = await attempt(over);
    assert.equal(r.result, "repaired", why);
    assert.equal(r.calls.at(-1), "repair (NOLOGIN first)", why);
  }
  // The checks behind "valid" only read.
  for (const sql of [READER_CHECK_SQL, READER_ENABLED_SQL])
    assert.doesNotMatch(
      sql,
      /^\s*(ALTER|GRANT|REVOKE|DROP|SET|INSERT|UPDATE|DELETE|CREATE)\b|NOLOGIN|EXECUTE format/m,
    );
});
test("exec and db migrate on a shared main suspend readers first and re-validate after, also when the command fails", async () => {
  const { changingMain } = await import("../src/managed/cli.js");
  const plan = (instance: string, features: string) =>
    ({
      instance,
      project: { database: { kind: "postgres", features } },
    }) as any;
  const order = async (p: any, fail = false) => {
    const calls: string[] = [];
    const done = changingMain(
      p,
      async () => {
        calls.push("command");
        if (fail) throw Error("command failed");
        return "output";
      },
      {
        suspend: async () => void calls.push("suspend"),
        revalidate: async () => void calls.push("revalidate"),
      },
    );
    if (fail) await assert.rejects(done, /command failed/);
    else assert.equal(await done, "output");
    return calls;
  };
  const shared = plan("main", "shared-readonly");
  assert.deepEqual(await order(shared), ["suspend", "command", "revalidate"]);
  assert.deepEqual(await order(shared, true), [
    "suspend",
    "command",
    "revalidate",
  ]);
  assert.deepEqual(await order(plan("main", "copy")), ["command"]);
  assert.deepEqual(await order(plan("feature", "shared-readonly")), [
    "command",
  ]);
});
test("a running feature's mode check compares what backs DATABASE_URL, not labels", async () => {
  const { databaseBacking } = await import("../src/managed/resources.js");
  // A forked feature keeps its private copy when main switches to copy mode.
  assert.equal(databaseBacking("forked"), databaseBacking("copy"));
  assert.notEqual(databaseBacking("shared-readonly"), databaseBacking("copy"));
  assert.notEqual(
    databaseBacking("shared-readonly"),
    databaseBacking("forked"),
  );
  assert.equal(databaseBacking("main"), "main");
});
test("durable state writes are fsynced files that can also be removed", async () => {
  const { durable } = await import("../src/managed/system.js");
  const dir = await mkdtemp(path.join(os.tmpdir(), "lt-durable-"));
  try {
    const file = path.join(dir, "sub", "reset.json");
    await durable(file, { phase: "prepared" });
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), {
      phase: "prepared",
    });
    await durable(file, null);
    await assert.rejects(readFile(file), /ENOENT/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("db reset refuses SQLite main before touching anything", async () => {
  const { reset } = await import("../src/managed/cli.js");
  const dir = await mkdtemp(path.join(os.tmpdir(), "lt-sqlite-reset-"));
  try {
    const main = {
      instance: "main",
      dir,
      project: { database: { kind: "sqlite", seed: ["true"] } },
    } as any;
    for (const restore of [false, true])
      await assert.rejects(
        reset(main, restore),
        /support PostgreSQL main only; SQLite main has no reset/,
      );
    await assert.rejects(readFile(path.join(dir, "reset.json")), /ENOENT/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("dump completeness requires the footer at the end, not just somewhere in the data", async () => {
  const { assertCompleteDump, importDump } =
    await import("../src/managed/resources.js");
  const dir = await mkdtemp(path.join(os.tmpdir(), "lt-dump-"));
  const footer = "--\n-- PostgreSQL database dump complete\n--\n\n";
  const head = "--\n-- PostgreSQL database dump\n--\n\n";
  const restricted = (key: string) => `\\restrict ${key}\n`;
  const write = async (name: string, text: string) => {
    await writeFile(path.join(dir, name), text);
    return path.join(dir, name);
  };
  try {
    const body =
      "COPY public.t (v) FROM stdin;\n" +
      "-- PostgreSQL database dump complete\n".repeat(3) +
      "more\n\\.\n\n";
    await assertCompleteDump(await write("old.sql", head + body + footer));
    const key = "AbC123";
    await assertCompleteDump(
      await write(
        "new.sql",
        head + restricted(key) + body + footer + `\\unrestrict ${key}\n\n`,
      ),
    );
    // Truncated in the data, which itself contains the footer text.
    const truncated = await write(
      "truncated.sql",
      head + restricted(key) + body.slice(0, -10),
    );
    await assert.rejects(assertCompleteDump(truncated), /Incomplete/);
    await assert.rejects(
      assertCompleteDump(
        await write(
          "footer-in-data.sql",
          head + "COPY public.t (v) FROM stdin;\n" + footer + "x\n",
        ),
      ),
      /Incomplete/,
    );
    // A footer without the matching unrestrict key (or a different key) is refused.
    for (const tail of ["", "\\unrestrict other\n"])
      await assert.rejects(
        assertCompleteDump(
          await write(
            "keyless.sql",
            head + restricted(key) + body + footer + tail,
          ),
        ),
        /Incomplete/,
      );
    // --source-dump-file refuses the truncated import before touching Docker.
    const main = {
      instance: "main",
      dir,
      project: { database: { kind: "postgres", migrate: ["true"] } },
    } as any;
    await assert.rejects(
      importDump(main, truncated),
      /complete plain SQL pg_dump file: Incomplete or non-pg_dump file/,
    );
    // CRLF line ends are accepted by the check (bytes untouched).
    const crlf = (
      head +
      restricted(key) +
      body +
      footer +
      `\\unrestrict ${key}\n`
    ).replace(/\n/g, "\r\n");
    const crlfFile = await write("crlf.sql", crlf);
    await assertCompleteDump(crlfFile);
    assert.equal(await readFile(crlfFile, "utf8"), crlf);
    // A --create dump would run outside `app`: refused with a clear message.
    await assert.rejects(
      assertCompleteDump(
        await write(
          "create.sql",
          head +
            "CREATE DATABASE app WITH TEMPLATE = template0;\n\\connect app\n" +
            body +
            footer,
        ),
      ),
      /made with pg_dump --create/,
    );
    // importDump keeps that actionable message.
    await assert.rejects(
      importDump(main, path.join(dir, "create.sql")),
      /made with pg_dump --create; dump without --create/,
    );
    // Both imports refuse while a main reset is pending.
    await writeFile(path.join(dir, "reset.json"), "{}");
    await assert.rejects(
      importDump(main, crlfFile),
      /db reset did not complete/,
    );
    const { importDatabase } = await import("../src/managed/resources.js");
    await assert.rejects(
      importDatabase(main, crlfFile, "DATABASE_URL"),
      /db reset did not complete/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("redaction removes shared secrets from diagnostics and streamed service output", async () => {
  const { redactStream } = await import("../src/managed/runtime.js");
  const { redact } = await import("../src/managed/system.js");
  const { PassThrough } = await import("node:stream");
  const secret = "ef".repeat(24);
  assert.equal(
    redact(`postgresql://u:${secret}@h/app ${secret}`, [secret]),
    "postgresql://u:[redacted]@h/app [redacted]",
  );
  const from = new PassThrough();
  const to = new PassThrough();
  let out = "";
  to.on("data", (b) => (out += b));
  redactStream(from, to, [secret]);
  const text = `url=${secret}\n€ ${"x".repeat(70000)}${secret}y\nend ${secret}`;
  const bytes = Buffer.from(text);
  // Chunk boundaries split the secret and multi-byte characters.
  for (let i = 0; i < bytes.length; i += 7)
    from.write(bytes.subarray(i, i + 7));
  from.end();
  await new Promise((r) => setImmediate(r));
  assert.equal(out, redact(text, [secret]));
  assert.ok(!out.includes(secret));
  // Command errors are redacted before the stderr tail is cut, so no part of
  // a secret straddling the cut survives.
  const { rememberSecrets } = await import("../src/managed/system.js");
  rememberSecrets([secret]);
  const failure = await run(process.execPath, [
    "-e",
    `process.stderr.write("A".repeat(10) + ${JSON.stringify(secret)} + "x".repeat(1980)); process.exit(3)`,
  ]).catch((e) => String(e));
  assert.match(failure, /failed \(3\)/);
  assert.ok(!failure.includes(secret.slice(-20)), failure.slice(0, 80));
});

// The public CLI is the pruning seam; every host probe stays in these fixtures.
async function pruneFixture() {
  const temp = await mkdtemp(path.join(os.tmpdir(), "lt-prune-"));
  const state = path.join(temp, "state");
  const bin = path.join(temp, "bin");
  await mkdir(bin);
  await writeFile(
    path.join(temp, "host.json"),
    JSON.stringify({ exposure: "none" }),
  );
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    LIZARDTAIL_STATE_DIR: state,
    LIZARDTAIL_HOST_CONFIG: path.join(temp, "host.json"),
    XDG_CONFIG_HOME: path.join(temp, "config"),
    PRUNE_FIXTURE: temp,
  };
  for (const command of ["systemctl", "docker", "tailscale"])
    await writeFile(
      path.join(bin, command),
      `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.PRUNE_FIXTURE + '/probes', JSON.stringify(['${command}', ...args]) + '\\n');
const all = JSON.parse(fs.readFileSync(process.env.PRUNE_FIXTURE + '/responses', 'utf8'));
const probes = all.contexts?.[args[1]] ?? all;
const key = '${command}' === 'systemctl' ? 'units' : args[2] === 'info' ? 'info' : args[2] === 'ps' ? 'containers' : 'volumes';
if ('${command}' === 'tailscale' || probes.fail === key) process.exit(1);
if ('${command}' === 'docker' && (args[0] !== '--context' || !['rootless', 'second-rootless'].includes(args[1]))) process.exit(1);
const output = probes[key] ?? (key === 'info' ? '["name=rootless"]' : '');
if (key === 'info' && probes.stallMs) setTimeout(() => process.stdout.write(output), probes.stallMs);
else process.stdout.write(output);
`,
      { mode: 0o700 },
    );
  await writeFile(path.join(temp, "responses"), "{}");
  const cli = (...args: string[]) =>
    run(process.execPath, [path.resolve("dist/index.js"), ...args], {
      cwd: temp,
      env,
    });
  const entries = async () =>
    JSON.parse(await readFile(path.join(state, "registry.json"), "utf8"))
      .instances as Record<string, import("../src/managed/system.js").Plan>;
  const add = async (
    instance: string,
    root = path.join(temp, "checkout"),
    name = "demo",
  ) => {
    await mkdir(root, { recursive: true });
    await writeFile(
      path.join(root, "lizardtail.project.json"),
      JSON.stringify({ ...project, project: name }),
    );
    await cli("plan", "--project-dir", root, "--instance", instance);
    const p = Object.values(await entries()).find(
      (p) => p.instance === instance,
    )!;
    await writeFile(path.join(p.dir, "fixture.json"), "{}");
    return p;
  };
  return {
    temp,
    state,
    cli,
    entries,
    add,
    cleanup: () => rm(temp, { recursive: true, force: true }),
  };
}

test("prune dry-run preserves state, then removes only missing checkouts and frees reservations", async () => {
  const f = await pruneFixture();
  try {
    const stale = await f.add("stale");
    const live = await f.add("live", path.join(f.temp, "live"));
    await writeFile(path.join(stale.dir, "finish.json"), '{"stage":"cleaned"}');
    await rm(stale.root, { recursive: true });
    const before = await readFile(path.join(f.state, "registry.json"), "utf8");
    const dry = JSON.parse(await f.cli("prune", "--dry-run"));
    assert.deepEqual(
      dry.pruned.map((p: any) => p.id),
      [stale.id],
    );
    assert.deepEqual(dry.skipped, []);
    assert.equal(dry.kept, 1);
    assert.equal(
      await readFile(path.join(f.state, "registry.json"), "utf8"),
      before,
    );
    assert.equal(
      await readFile(path.join(stale.dir, "finish.json"), "utf8"),
      '{"stage":"cleaned"}',
    );
    const result = JSON.parse(await f.cli("prune"));
    assert.deepEqual(result, dry);
    assert.deepEqual(Object.keys(await f.entries()), [live.id]);
    await assert.rejects(readFile(path.join(stale.dir, "finish.json")), {
      code: "ENOENT",
    });
    await readFile(path.join(live.dir, "fixture.json"));
    const replacement = await f.add(
      "replacement",
      path.join(f.temp, "replacement"),
    );
    assert.equal(replacement.ports.web, stale.ports.web);
    assert.deepEqual(JSON.parse(await f.cli("prune")), {
      pruned: [],
      skipped: [],
      kept: 2,
    });
    const probes = await readFile(path.join(f.temp, "probes"), "utf8");
    assert.doesNotMatch(probes, /tailscale|stop|remove|destroy/);
  } finally {
    await f.cleanup();
  }
});

test("prune reports loaded units, labelled Docker resources and name-only resources", async () => {
  const f = await pruneFixture();
  try {
    const p = await f.add("blocked");
    await rm(p.root, { recursive: true });
    const cases = [
      {
        units: `lizardtail-${p.id}.service loaded inactive dead supervisor\nlizardtail-${p.id}-gateway.socket loaded active listening bridge\n`,
        resource: `lizardtail-${p.id}-gateway.socket`,
      },
      {
        containers: "labelled-foreign-name\n",
        resource: "labelled-foreign-name",
      },
      {
        containers: `lizardtail-${p.id}-db\n`,
        resource: `lizardtail-${p.id}-db`,
      },
      { volumes: "labelled-volume\n", resource: "labelled-volume" },
      {
        volumes: `lizardtail-${p.id}-storage\n`,
        resource: `lizardtail-${p.id}-storage`,
      },
    ];
    for (const { resource, ...response } of cases) {
      await writeFile(path.join(f.temp, "responses"), JSON.stringify(response));
      const result = JSON.parse(await f.cli("prune"));
      assert.deepEqual(result.pruned, []);
      assert.equal(result.skipped[0].id, p.id);
      assert.ok(
        result.skipped[0].reasons.some((reason: string) =>
          reason.includes(resource),
        ),
        JSON.stringify(result),
      );
      assert.ok((await f.entries())[p.id]);
      await readFile(path.join(p.dir, "fixture.json"));
    }
    const probes = (await readFile(path.join(f.temp, "probes"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    for (const kind of ["ps", "volume"])
      for (const filter of [
        `label=dev.lizardtail.instance=${p.id}`,
        `name=^lizardtail-${p.id}-`,
      ])
        assert.ok(
          probes.some((args) => args[3] === kind && args.includes(filter)),
          `${kind}: ${filter}`,
        );
  } finally {
    await f.cleanup();
  }
});

test("prune fails closed when systemd or rootless Docker cannot be inspected", async () => {
  const f = await pruneFixture();
  try {
    const p = await f.add("unverified");
    await rm(p.root, { recursive: true });
    for (const fail of ["units", "info", "containers", "volumes"]) {
      await writeFile(path.join(f.temp, "responses"), JSON.stringify({ fail }));
      const result = JSON.parse(await f.cli("prune"));
      assert.deepEqual(result.pruned, []);
      assert.match(
        result.skipped[0].reasons.join(" "),
        /Cannot inspect.*(systemd|Docker)/,
      );
      assert.ok((await f.entries())[p.id]);
    }
    await writeFile(
      path.join(f.temp, "responses"),
      JSON.stringify({ info: '["name=seccomp"]' }),
    );
    assert.match(
      JSON.parse(await f.cli("prune")).skipped[0].reasons.join(" "),
      /rootless/,
    );
  } finally {
    await f.cleanup();
  }
});

test("prune preserves SQLite sidecars, SQL imports, partial dumps and backups by filename", async () => {
  const f = await pruneFixture();
  try {
    const files = [
      "database.sqlite",
      "database.sqlite-wal",
      "database.sqlite-shm",
      "database.sqlite-journal",
      "import.sql",
      "clone-123.sql",
      "backup-123.sqlite",
      "backup-123.sql",
      "import.sql.123.abcdef.tmp",
      "nested/snapshot.db",
      "backups/snapshot",
      "nested/restore.dump",
      "snapshot.backup",
      "snapshot.bak",
    ];
    const plans = [];
    for (const [i, file] of files.entries()) {
      const p = await f.add(`data-${i}`);
      const target = path.join(p.dir, file);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, "private-fixture-content");
      plans.push(p);
    }
    await rm(plans[0].root, { recursive: true });
    const result = JSON.parse(await f.cli("prune"));
    assert.deepEqual(result.pruned, []);
    assert.equal(result.skipped.length, files.length);
    for (const [i, p] of plans.entries()) {
      const row = result.skipped.find((row: any) => row.id === p.id);
      assert.ok(
        row.reasons.some((reason: string) =>
          reason.includes(
            path.join(
              p.dir,
              files[i] === "backups/snapshot" ? "backups" : files[i],
            ),
          ),
        ),
      );
      assert.equal(
        await readFile(path.join(p.dir, files[i]), "utf8"),
        "private-fixture-content",
      );
    }
    assert.doesNotMatch(JSON.stringify(result), /private-fixture-content/);
  } finally {
    await f.cleanup();
  }
});

test("prune refuses escaped, aliased or symlinked state paths without reading targets", async () => {
  const { symlink, rename } = await import("node:fs/promises");
  const f = await pruneFixture();
  try {
    const p = await f.add("unsafe");
    const neighbor = await f.add("neighbor", path.join(f.temp, "live"));
    await rm(p.root, { recursive: true });
    const original = await f.entries();
    for (const dir of [
      f.temp,
      path.join(f.state, "i"),
      neighbor.dir,
      path.join(f.state, "i", "..", "outside"),
    ]) {
      await writeFile(
        path.join(f.state, "registry.json"),
        JSON.stringify({ instances: { ...original, [p.id]: { ...p, dir } } }),
      );
      const result = JSON.parse(await f.cli("prune"));
      assert.deepEqual(result.pruned, []);
      assert.match(
        result.skipped[0].reasons.join(" "),
        /Unsafe state directory/,
      );
    }
    await writeFile(
      path.join(f.state, "registry.json"),
      JSON.stringify({ instances: original }),
    );
    const outside = path.join(f.temp, "outside");
    await mkdir(outside);
    await writeFile(
      path.join(outside, "credentials.json"),
      "private-target-content",
    );
    await rename(p.dir, p.dir + "-saved");
    await symlink(outside, p.dir);
    let result = JSON.parse(await f.cli("prune"));
    assert.deepEqual(result.pruned, []);
    assert.match(
      result.skipped[0].reasons.join(" "),
      /symlink|Unsafe state directory/,
    );
    assert.equal(
      await readFile(path.join(outside, "credentials.json"), "utf8"),
      "private-target-content",
    );
    await rm(p.dir);
    await rename(p.dir + "-saved", p.dir);
    await symlink(outside, path.join(p.dir, "nested"));
    result = JSON.parse(await f.cli("prune"));
    assert.match(result.skipped[0].reasons.join(" "), /symlink/);
    assert.doesNotMatch(JSON.stringify(result), /private-target-content/);
    await rm(path.join(p.dir, "nested"));
    await rename(path.join(f.state, "i"), path.join(f.state, "saved-i"));
    await symlink(path.join(f.state, "saved-i"), path.join(f.state, "i"));
    result = JSON.parse(await f.cli("prune"));
    assert.deepEqual(result.pruned, []);
    assert.match(result.skipped[0].reasons.join(" "), /Unsafe state directory/);
  } finally {
    await f.cleanup();
  }
});

test("prune keeps main while a registered sibling shares its project or common checkout", async () => {
  const f = await pruneFixture();
  try {
    const main = await f.add("main");
    const projectSibling = await f.add(
      "same-project",
      path.join(f.temp, "same-project"),
    );
    const commonSibling = await f.add(
      "same-common",
      main.root,
      "other-project",
    );
    await rm(main.root, { recursive: true });
    let result = JSON.parse(await f.cli("prune"));
    assert.equal(result.kept, 1);
    assert.deepEqual(
      result.pruned.map((p: any) => p.id),
      [commonSibling.id],
    );
    assert.ok(
      result.skipped[0].reasons.some((reason: string) =>
        reason.includes(projectSibling.id),
      ),
    );
    assert.ok(
      result.skipped[0].reasons.some((reason: string) =>
        reason.includes(commonSibling.id),
      ),
    );
    await rm(projectSibling.root, { recursive: true });
    result = JSON.parse(await f.cli("prune"));
    assert.deepEqual(
      result.pruned.map((p: any) => p.id),
      [projectSibling.id],
    );
    assert.equal(result.skipped[0].id, main.id);
    // Main becomes eligible only on a subsequent invocation with no registered siblings.
    result = JSON.parse(await f.cli("prune"));
    assert.deepEqual(
      result.pruned.map((p: any) => p.id),
      [main.id],
    );
  } finally {
    await f.cleanup();
  }
});

test("prune tolerates missing instance state and rechecks roots after host probes", async () => {
  const f = await pruneFixture();
  try {
    const p = await f.add("returning");
    await rm(p.root, { recursive: true });
    // The info probe recreates the checkout while prune is inspecting resources.
    const fake = path.join(f.temp, "bin", "docker");
    const original = await readFile(fake, "utf8");
    await writeFile(
      fake,
      original.replace(
        "const key =",
        `fs.mkdirSync(${JSON.stringify(p.root)}, { recursive: true });\nconst key =`,
      ),
      { mode: 0o700 },
    );
    let result = JSON.parse(await f.cli("prune"));
    assert.deepEqual(result, { pruned: [], skipped: [], kept: 1 });
    assert.ok((await f.entries())[p.id]);
    await writeFile(fake, original, { mode: 0o700 });
    await rm(p.root, { recursive: true });
    await rm(p.dir, { recursive: true });
    result = JSON.parse(await f.cli("prune"));
    assert.deepEqual(
      result.pruned.map((p: any) => p.id),
      [p.id],
    );
    assert.deepEqual(await f.entries(), {});
  } finally {
    await f.cleanup();
  }
});

test("prune retains the registration and reports a state deletion failure", async () => {
  const { chmod } = await import("node:fs/promises");
  const f = await pruneFixture();
  let protectedDir = "";
  try {
    const p = await f.add("undeletable");
    await rm(p.root, { recursive: true });
    protectedDir = path.join(p.dir, "locked");
    await mkdir(protectedDir);
    await writeFile(path.join(protectedDir, "metadata.json"), "{}");
    await chmod(protectedDir, 0o500);
    const result = JSON.parse(await f.cli("prune"));
    assert.deepEqual(result.pruned, []);
    assert.ok(
      result.skipped[0].reasons.includes(
        `Cannot remove state directory: ${p.dir}`,
      ),
    );
    assert.ok((await f.entries())[p.id]);
    await readFile(path.join(protectedDir, "metadata.json"));
  } finally {
    if (protectedDir) await chmod(protectedDir, 0o700).catch(() => {});
    await f.cleanup();
  }
});

test("prune preserves unloaded bridge unit files and fails closed on an unreadable unit directory", async () => {
  const { chmod } = await import("node:fs/promises");
  const f = await pruneFixture();
  const dir = path.join(f.temp, "config/systemd/user");
  try {
    const p = await f.add("unloaded");
    await rm(p.root, { recursive: true });
    await writeFile(path.join(p.dir, "runtime.json"), '{"bridges":[]}');
    await mkdir(dir, { recursive: true });
    const files = ["a.socket", "a.service", "b.socket", "b.service"].map(
      (suffix) => `lizardtail-${p.id}-${suffix}`,
    );
    for (const file of files)
      await writeFile(path.join(dir, file), "fixture unit");
    const before = await readFile(path.join(f.state, "registry.json"), "utf8");
    for (const args of [["--dry-run"], []]) {
      const result = JSON.parse(await f.cli("prune", ...args));
      assert.deepEqual(result.pruned, []);
      assert.equal(result.skipped[0].id, p.id);
      for (const file of files)
        assert.ok(
          result.skipped[0].reasons.some((reason: string) =>
            reason.includes(path.join(dir, file)),
          ),
        );
      assert.equal(
        await readFile(path.join(p.dir, "runtime.json"), "utf8"),
        '{"bridges":[]}',
      );
      assert.equal(
        await readFile(path.join(f.state, "registry.json"), "utf8"),
        before,
      );
    }
    for (const file of files) await rm(path.join(dir, file));
    await writeFile(path.join(dir, "unrelated.service"), "fixture neighbor");
    await chmod(dir, 0o000);
    const blocked = JSON.parse(await f.cli("prune"));
    assert.deepEqual(blocked.pruned, []);
    assert.ok(
      blocked.skipped[0].reasons.some((reason: string) => reason.includes(dir)),
    );
    await chmod(dir, 0o700);
    const cleared = JSON.parse(await f.cli("prune"));
    assert.deepEqual(
      cleared.pruned.map((p: any) => p.id),
      [p.id],
    );
    assert.equal(
      await readFile(path.join(dir, "unrelated.service"), "utf8"),
      "fixture neighbor",
    );
  } finally {
    await chmod(dir, 0o700).catch(() => {});
    await f.cleanup();
  }
});

test("prune caches a failed Docker info probe per context without blocking a healthy context", async () => {
  const f = await pruneFixture();
  try {
    const a = await f.add("offline-a");
    const b = await f.add("offline-b");
    const healthy = await f.add("healthy");
    const healthyB = await f.add("healthy-b");
    const entries = await f.entries();
    entries[healthy.id].host.dockerContext = "second-rootless";
    entries[healthyB.id].host.dockerContext = "second-rootless";
    await writeFile(
      path.join(f.state, "registry.json"),
      JSON.stringify({ instances: entries }),
    );
    await rm(a.root, { recursive: true });
    await writeFile(
      path.join(f.temp, "responses"),
      JSON.stringify({
        contexts: { rootless: { fail: "info" }, "second-rootless": {} },
      }),
    );
    const result = JSON.parse(await f.cli("prune"));
    assert.deepEqual(
      result.pruned.map((p: any) => p.id),
      [healthy.id, healthyB.id],
    );
    assert.deepEqual(
      result.skipped.map((p: any) => p.id),
      [a.id, b.id],
    );
    assert.deepEqual(result.skipped[0].reasons, result.skipped[1].reasons);
    assert.match(
      result.skipped[0].reasons.join(" "),
      /Cannot inspect rootless Docker.*rootless/,
    );
    const probes = (await readFile(path.join(f.temp, "probes"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    for (const context of ["rootless", "second-rootless"])
      assert.equal(
        probes.filter(
          (args) =>
            args[0] === "docker" && args[2] === context && args[3] === "info",
        ).length,
        1,
      );
    assert.ok(
      !probes.some(
        (args) =>
          args[0] === "docker" && args[2] === "rootless" && args[3] !== "info",
      ),
    );
    assert.deepEqual(Object.keys(await f.entries()), [a.id, b.id]);
  } finally {
    await f.cleanup();
  }
});

test("prune skips an inaccessible checkout root without treating EACCES as absence", async () => {
  const { chmod } = await import("node:fs/promises");
  const f = await pruneFixture();
  const parent = path.join(f.temp, "private");
  try {
    const p = await f.add("inaccessible", path.join(parent, "checkout"));
    const before = await readFile(path.join(f.state, "registry.json"), "utf8");
    await chmod(parent, 0o000);
    const result = JSON.parse(await f.cli("prune"));
    assert.deepEqual(result.pruned, []);
    assert.equal(result.kept, 0);
    assert.deepEqual(result.skipped, [
      { id: p.id, reasons: [`Cannot inspect checkout: ${p.root}`] },
    ]);
    assert.equal(
      await readFile(path.join(f.state, "registry.json"), "utf8"),
      before,
    );
    await readFile(path.join(p.dir, "fixture.json"));
  } finally {
    await chmod(parent, 0o700).catch(() => {});
    await f.cleanup();
  }
});

test("prune skips registrations missing dir or host as unsafe without aborting the run", async () => {
  const f = await pruneFixture();
  try {
    const p = await f.add("incomplete");
    const healthy = await f.add("healthy");
    await rm(p.root, { recursive: true });
    const original = await f.entries();
    for (const field of ["dir", "host"]) {
      const incomplete = { ...p, [field]: undefined };
      const entries = { ...original, [p.id]: incomplete };
      const before = JSON.stringify({ instances: entries });
      await writeFile(path.join(f.state, "registry.json"), before);
      // A metadata-only healthy neighbor still gets processed in a dry-run.
      const dry = JSON.parse(await f.cli("prune", "--dry-run"));
      assert.deepEqual(
        dry.pruned.map((p: any) => p.id),
        [healthy.id],
      );
      assert.equal(dry.skipped[0].id, p.id);
      assert.match(dry.skipped[0].reasons.join(" "), /Unsafe/);
      assert.equal(
        await readFile(path.join(f.state, "registry.json"), "utf8"),
        before,
      );
      await readFile(path.join(p.dir, "fixture.json"));
    }
  } finally {
    await f.cleanup();
  }
});

test("prune times out a stalled Docker daemon once and keeps every registration on it", async () => {
  const f = await pruneFixture();
  try {
    const a = await f.add("stalled-a");
    const b = await f.add("stalled-b");
    await rm(a.root, { recursive: true });
    // Completes eventually so a timeout regression still leaves no hung fake process.
    await writeFile(
      path.join(f.temp, "responses"),
      JSON.stringify({ stallMs: 14000 }),
    );
    const started = Date.now();
    const result = JSON.parse(await f.cli("prune"));
    const elapsed = Date.now() - started;
    assert.deepEqual(result.pruned, []);
    assert.deepEqual(
      result.skipped.map((p: any) => p.id),
      [a.id, b.id],
    );
    assert.deepEqual(result.skipped[0].reasons, result.skipped[1].reasons);
    assert.match(
      result.skipped[0].reasons.join(" "),
      /Docker.*rootless.*timed out/,
    );
    assert.ok(elapsed < 13500, `stalled daemon held the lock for ${elapsed}ms`);
    const probes = (await readFile(path.join(f.temp, "probes"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    assert.equal(
      probes.filter((args) => args[0] === "docker" && args[3] === "info")
        .length,
      1,
    );
    assert.ok(
      !probes.some((args) => args[0] === "docker" && args[3] !== "info"),
    );
    assert.deepEqual(Object.keys(await f.entries()), [a.id, b.id]);
    await readFile(path.join(a.dir, "fixture.json"));
    await readFile(path.join(b.dir, "fixture.json"));
  } finally {
    await f.cleanup();
  }
});
