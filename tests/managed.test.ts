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
test("read-only setup sends only a SCRAM verifier, grants explicit reads and enables LOGIN last", async () => {
  const {
    setupSql,
    scramVerifier,
    validateSql,
    SUSPEND_SQL,
    HBA_RULES,
    HBA_CHECK_SQL,
    HBA_SCRIPT,
    HBA_RESTORE_SCRIPT,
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
  // Fail closed: LOGIN is the last statement of the validated transaction.
  assert.deepEqual(sql.trim().split("\n").slice(-2), [
    "ALTER ROLE lizardtail_readonly LOGIN;",
    "COMMIT;",
  ]);
  assert.ok(sql.indexOf(validateSql) < sql.indexOf("LOGIN;\nCOMMIT"));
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
  assert.ok(sql.indexOf(HBA_CHECK_SQL) < sql.indexOf("LOGIN;\nCOMMIT"));
  assert.match(HBA_CHECK_SQL, /ORDER BY rule_number/);
  assert.match(HBA_CHECK_SQL, /file_name = current_setting\('hba_file'\)/);
  assert.match(HBA_CHECK_SQL, /error IS NOT NULL/);
  // Atomic hba replacement: temp file beside the live one, previous kept.
  assert.match(
    HBA_SCRIPT,
    /cp -p "\$f" "\$f\.lizardtail\.prev"\nmv -f "\$tmp" "\$f"$/,
  );
  assert.match(HBA_RESTORE_SCRIPT, /mv -f "\$tmp" "\$f"$/);
  // TEMPORARY and EXECUTE go back only to roles that effectively held them.
  assert.match(
    sql,
    /had := ARRAY\(SELECT quote_ident\(rolname\)[^;]*has_database_privilege\(oid, current_database\(\), 'TEMPORARY'\)\);\n\s*EXECUTE format\('REVOKE TEMPORARY/,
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
test("main reset resumes from a crash between any two steps without losing data, the backup or access", async () => {
  const { runReset } = await import("../src/managed/reset.js");
  const ORIGINAL = "{=Tc/postgres,postgres=CTc/postgres,app=c/postgres}";
  const FENCED = "{postgres=CTc/postgres}";
  type World = {
    journal: any;
    data: "original" | "empty" | "migrated" | "seeded";
    acl: string;
    running: boolean;
    backups: string[];
    calls: string[];
  };
  const fresh = (): World => ({
    journal: null,
    data: "original",
    acl: ORIGINAL,
    running: true,
    backups: [],
    calls: [],
  });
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
        access: step("access", () => ({ acl: w.acl, owner: "postgres" })),
        fence: step("fence", () => void (w.acl = FENCED)),
        backup: step("backup", () => {
          // Only ever a backup of the original data, never of a partial reset.
          assert.equal(w.data, "original");
          w.backups.push(`backup-${w.backups.length}`);
          return w.backups.at(-1);
        }),
        exists: step("exists", (f: string) => w.backups.includes(f)),
        recreate: step("recreate", () => {
          assert.equal(w.acl, FENCED);
          w.data = "empty";
        }),
        migrate: step("migrate", () => void (w.data = "migrated")),
        seed: step("seed", () => {
          assert.equal(w.data, "migrated");
          w.data = "seeded";
        }),
        mark: step("mark", () => {}),
        unfence: step("unfence", (acl: string | null) => void (w.acl = acl!)),
        retention: step("retention", () => {}),
        revalidate: step("revalidate", () => {}),
        log: () => {},
      },
    };
  };
  const clean = fresh();
  await runReset(ops(clean).ops);
  assert.deepEqual(
    { ...clean, calls: undefined },
    {
      journal: null,
      data: "seeded",
      acl: ORIGINAL,
      running: true,
      backups: ["backup-0"],
      calls: undefined,
    },
  );
  let afterUnfence = false;
  for (let at = 0; at < clean.calls.length; at++) {
    const w = fresh();
    const first = ops(w, at);
    void runReset(first.ops);
    await first.crash;
    const phase = w.journal?.phase;
    const step = clean.calls[at];
    if (step === "clear" && phase === "unfenced") afterUnfence = true;
    if (!w.journal && w.data === "seeded") {
      // Crashed after the journal was removed: the reset is complete and a
      // rerun would be a new reset; only retention/restart were left.
      assert.equal(w.acl, ORIGINAL);
      assert.ok(["retention", "start"].includes(step), step);
      continue;
    }
    w.calls = [];
    await runReset(ops(w).ops);
    const where = `crash before step ${at} (${step}, phase ${phase})`;
    assert.equal(w.journal, null, where);
    assert.equal(w.data, "seeded", where);
    assert.equal(w.acl, ORIGINAL, where);
    assert.equal(w.running, true, where);
    assert.ok(w.backups.length >= 1, where);
    // Once the data is final, recovery never drops the database again.
    if (phase === "seeded" || phase === "unfenced")
      assert.ok(!w.calls.includes("recreate"), where);
    // After the verified backup is journaled, recovery never takes another.
    if (phase && phase !== "fencing")
      assert.ok(!w.calls.includes("backup"), where);
  }
  assert.ok(afterUnfence, "crash after unfence, before journal removal");

  // A failed backup (before anything destructive) restores the original state.
  const failed = fresh();
  await assert.rejects(
    runReset(ops(failed, -1, "backup").ops),
    /stopped before changing data; main's original access is restored/,
  );
  assert.equal(failed.journal, null);
  assert.equal(failed.acl, ORIGINAL);
  assert.equal(failed.running, true);
  assert.equal(failed.data, "original");

  // A failed seed keeps the fence and the pinned backup for a resume.
  const seedFails = fresh();
  await assert.rejects(
    runReset(ops(seedFails, -1, "seed").ops),
    /pre-reset backup backup-0 is kept/,
  );
  assert.equal(seedFails.journal.phase, "backed-up");
  assert.equal(seedFails.journal.verified, true);
  assert.equal(seedFails.journal.acl, ORIGINAL);
  assert.equal(seedFails.journal.running, true);
  assert.equal(seedFails.acl, FENCED);
  // The pinned backup must still exist before anything is dropped again.
  seedFails.backups = [];
  await assert.rejects(runReset(ops(seedFails).ops), /backup-0 is missing/);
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
    await assert.rejects(importDump(main, truncated), /complete plain SQL/);
    // A reset backup's Lizardtail trailer must be complete too.
    const trailer =
      "\n-- Lizardtail: restore app's database ACL from before the reset fence\nDO $$ BEGIN END $$;\n";
    const full =
      head + restricted(key) + body + footer + `\\unrestrict ${key}\n`;
    await assertCompleteDump(
      await write(
        "trailer.sql",
        full + trailer + "-- Lizardtail backup complete\n",
      ),
    );
    await assert.rejects(
      assertCompleteDump(
        await write("cut-trailer.sql", full + trailer.slice(0, 40)),
      ),
      /Incomplete/,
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
});
