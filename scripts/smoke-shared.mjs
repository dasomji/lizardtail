#!/usr/bin/env node
// Disposable shared read-only PostgreSQL journey: privilege-enforced read-only
// access to main (including routines, large objects, temporary objects, column
// grants, catalogs and other databases), explicit fork, journaled main reset
// with seed, failure recovery and pinned backups, opt-in retention, non-ASCII
// dumps verified by restore, and finishing unforked and forked features.
// Destroys only its labeled resources and temp state.
import { smokeCleanup } from "./smoke-cleanup.mjs";
import { query } from "./pg-wire.mjs";
import {
  mkdtemp,
  writeFile,
  appendFile,
  readFile,
  readdir,
  rm,
} from "node:fs/promises";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("..", import.meta.url));
const root = await mkdtemp(path.join(os.tmpdir(), "lt-shared-"));
process.env.LIZARDTAIL_STATE_DIR = path.join(root, "s");
process.env.LIZARDTAIL_HOST_CONFIG = path.join(root, "host.json");
const { plan, down } = await import("../dist/managed/cli.js");
const { stopResources, values, docker, queryDump } =
  await import("../dist/managed/resources.js");
// Same pinned image as smoke-resources.mjs (verify:app preflights it there).
const image =
  "postgres:17-bookworm@sha256:051f7b7b3abdd564d5d1bd1e8c4b9c1b6e77087d1dd22020ede611c096a272e0";
const main = path.join(root, "main");
const feature = path.join(root, "feature");
const reader = path.join(root, "reader");
const merger = path.join(root, "merger");
const bin = path.join(root, "bin");
const metadata = path.join(root, "pr.json");
const migrations = path.join(root, "migrate.sql");
const failSeed = path.join(root, "fail-seed");
const wire = path.join(repo, "scripts/pg-wire.mjs");
const env = {
  ...process.env,
  PATH: bin + path.delimiter + process.env.PATH,
};
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
// Asynchronous so SIGINT/SIGTERM cleanup can run while a CLI step is blocked.
const lt = (cwd, instance, ...args) =>
  new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [path.join(repo, "dist/index.js"), ...args, "--instance", instance],
      { cwd, env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "",
      stderr = "";
    child.stdout.setEncoding("utf8").on("data", (b) => (stdout += b));
    child.stderr.setEncoding("utf8").on("data", (b) => (stderr += b));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
const ok = async (cwd, instance, ...args) => {
  const r = await lt(cwd, instance, ...args);
  assert.equal(r.code, 0, `${args.join(" ")}: ${r.stderr}${r.stdout}`);
  return r;
};
const fails = async (pattern, cwd, instance, ...args) => {
  const r = await lt(cwd, instance, ...args);
  assert.notEqual(r.code, 0, `${args.join(" ")} should fail: ${r.stdout}`);
  assert.match(r.stderr, pattern);
  return r;
};
const planOf = async (cwd, instance) => plan(cwd, instance);
const url = async (cwd, instance) =>
  (await values(await planOf(cwd, instance)))["database.url"];
const withDb = (u, database) => {
  const x = new URL(u);
  x.pathname = "/" + database;
  return x.href;
};
const rows = async (u, sql) => (await query(u, sql)).map((r) => r.join("|"));
const denied = async (u, sql, code = "42501") =>
  assert.rejects(query(u, sql), (e) => {
    assert.equal(e.code, code, `${JSON.stringify(sql)}: ${e.message}`);
    return true;
  });
const values_ = "SELECT DISTINCT value FROM sample ORDER BY 1";
const CHECKSUM =
  "SELECT md5(string_agg(value || '|' || coalesce(note, ''), ',' ORDER BY id)) FROM sample";
const checksum = async (u) => (await rows(u, CHECKSUM))[0];
const backupsIn = async (dir) =>
  (await readdir(dir))
    .filter((f) => /^backup-\d+\.sql$/.test(f))
    .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
const container = (p) => `lizardtail-${p.id}-db`;
// Restore a full-fidelity backup into a throwaway cluster and query it there.
const restored = async (mainPlan, file, sql = CHECKSUM) =>
  (await queryDump(mainPlan, file, sql)).trim();
const appAcl = async (superUrl) =>
  (
    await rows(
      withDb(superUrl, "postgres"),
      "SELECT datacl::text FROM pg_database WHERE datname = 'app'",
    )
  )[0];
const execIn = (p, ...args) =>
  docker(p, ["exec", "-u", "postgres", container(p), "sh", "-c", ...args]);

await writeFile(
  process.env.LIZARDTAIL_HOST_CONFIG,
  JSON.stringify({
    exposure: "none",
    caddy: process.env.CADDY_BIN ?? "caddy",
    portMin: 22000,
    portMax: 22999,
  }),
);
const instances = [];
let journeyError;
const cleanup = smokeCleanup(async () => {
  const errors = [];
  for (const [cwd, instance] of instances.reverse()) {
    try {
      const p = await planOf(cwd, instance);
      await down(p);
      await stopResources(p, true);
    } catch (error) {
      errors.push(error);
    }
  }
  if (!errors.length) {
    try {
      await rm(root, { recursive: true, force: true });
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length)
    throw new AggregateError(
      journeyError ? [journeyError, ...errors] : errors,
      `Cleanup failed; fixture retained at ${root}`,
      { cause: journeyError },
    );
});

try {
  // Fixture repository: main checkout, bare origin and two feature worktrees.
  execFileSync("mkdir", ["-p", main, bin]);
  git(main, "init", "-b", "main");
  git(main, "config", "user.name", "Lizardtail test");
  git(main, "config", "user.email", "lizardtail-test@example.invalid");
  await writeFile(
    path.join(main, "server.cjs"),
    "console.log('db', process.env.DATABASE_URL);require('http').createServer((q,r)=>r.end('ready')).listen(Number(process.env.PORT),'127.0.0.1')",
  );
  // Migrations live outside the checkout so later ones keep main clean for finish.
  await writeFile(
    migrations,
    `CREATE TABLE IF NOT EXISTS sample (id serial PRIMARY KEY, value text, note text);
CREATE OR REPLACE FUNCTION bump() RETURNS void LANGUAGE sql SECURITY DEFINER
  AS $$ INSERT INTO sample (value) VALUES ('definer') $$;
`,
  );
  await writeFile(
    path.join(main, "lizardtail.project.json"),
    JSON.stringify({
      version: 1,
      project: "smoke-shared",
      database: {
        kind: "postgres",
        image,
        features: "shared-readonly",
        keepBackups: 1,
        migrate: ["node", wire, "--file", migrations],
        seed: [
          "node",
          wire,
          "--unless",
          failSeed,
          "INSERT INTO sample (value) VALUES ('seeded')",
        ],
      },
      // Every main update runs with the read-only login disabled and drained
      // (on a shared feature this runs as the reader itself and is skipped).
      update: [
        [
          "node",
          wire,
          "DO $$ BEGIN IF current_user = 'postgres' AND (EXISTS (SELECT FROM pg_stat_activity WHERE usename = 'lizardtail_readonly') OR (SELECT rolcanlogin FROM pg_roles WHERE rolname = 'lizardtail_readonly')) THEN RAISE EXCEPTION 'shared readers active during update'; END IF; END $$",
        ],
      ],
      services: {
        web: {
          command: ["node", "server.cjs"],
          port: true,
          env: { PORT: "${port.web}" },
        },
      },
      endpoints: { app: { routes: [{ path: "/", service: "web" }] } },
    }),
  );
  git(main, "add", ".");
  git(main, "commit", "-m", "fixture");
  git(root, "clone", "--bare", main, path.join(root, "remote.git"));
  git(main, "remote", "add", "origin", path.join(root, "remote.git"));
  for (const [dir, branch] of [
    [feature, "feature"],
    [reader, "reader"],
  ]) {
    git(main, "worktree", "add", "-b", branch, dir);
    await writeFile(path.join(dir, `${branch}.txt`), branch);
    git(dir, "add", ".");
    git(dir, "commit", "-m", branch);
  }
  await writeFile(
    path.join(bin, "gh"),
    `#!/usr/bin/env node\nconst fs=require("fs");console.log(process.argv[2]==="repo"?JSON.stringify({defaultBranchRef:{name:"main"}}):fs.readFileSync(${JSON.stringify(metadata)},"utf8"))\n`,
    { mode: 0o755 },
  );

  // Main: writable and migrated, with enough non-ASCII rows that dumps cross
  // many pipe-chunk boundaries inside multi-byte characters.
  instances.push([main, "main"]);
  await ok(main, "main", "plan");
  await ok(main, "main", "db", "migrate");
  const mainPlan = await planOf(main, "main");
  const mainUrl = await url(main, "main");
  await query(
    mainUrl,
    "INSERT INTO sample (value, note) SELECT 'main-data', repeat('€😀é', g) FROM generate_series(1, 400) g",
  );
  const mainSum = await checksum(mainUrl);
  // Database-level setting and a direct CONNECT grant: backups keep both, the
  // reset fence revokes the grant and lifting it restores the exact ACL.
  await query(withDb(mainUrl, "postgres"), [
    "ALTER DATABASE app SET work_mem = '8MB'",
    "CREATE ROLE smoke_app LOGIN PASSWORD 'smoke-app-password'",
    "GRANT CONNECT ON DATABASE app TO smoke_app",
  ]);
  const appUrl = (() => {
    const x = new URL(mainUrl);
    x.username = "smoke_app";
    x.password = "smoke-app-password";
    return x.href;
  })();
  // Statement logging on: the read-only password must never reach the server log.
  await query(mainUrl, [
    "ALTER SYSTEM SET log_statement = 'all'",
    "SELECT pg_reload_conf()",
  ]);

  // Unforked feature: up/exec/refresh against main through the read-only login.
  instances.push([feature, "feature"]);
  const featurePlan = await planOf(feature, "feature");
  const started = await ok(feature, "feature", "up");
  assert.match(started.stderr, /read-only; run lizardtail db fork/);
  assert.equal(JSON.parse(started.stdout).database, "shared-readonly");
  const sharedUrl = await url(feature, "feature");
  const password = new URL(sharedUrl).password;
  assert.equal(new URL(sharedUrl).username, "lizardtail_readonly");
  assert.equal(new URL(sharedUrl).port, String(mainPlan.ports.db));
  assert.doesNotMatch(started.stdout + started.stderr, new RegExp(password));
  assert.equal(
    (
      await ok(feature, "feature", "exec", "--", "node", wire, values_)
    ).stdout.trim(),
    "main-data",
  );
  await ok(feature, "feature", "refresh");
  const status = JSON.parse((await ok(feature, "feature", "status")).stdout);
  assert.equal(
    status.find((x) => x.instance === "feature").database,
    "shared-readonly",
  );
  assert.doesNotMatch(JSON.stringify(status), new RegExp(password));
  // The service printed its DATABASE_URL: captured logs carry it redacted.
  const serviceLogs = (await ok(feature, "feature", "logs")).stdout;
  assert.match(
    serviceLogs,
    /db postgresql:\/\/lizardtail_readonly:\[redacted\]@/,
  );
  assert.doesNotMatch(serviceLogs, new RegExp(password));
  const journal = spawnSync(
    "journalctl",
    ["--user", "-u", featurePlan.unit, "--no-pager"],
    { encoding: "utf8" },
  );
  assert.doesNotMatch(journal.stdout, new RegExp(password));
  const logs = spawnSync(
    "docker",
    ["--context", mainPlan.host.dockerContext, "logs", container(mainPlan)],
    { encoding: "utf8" },
  );
  assert.match(logs.stdout + logs.stderr, /SCRAM-SHA-256\$4096:/);
  assert.doesNotMatch(logs.stdout + logs.stderr, new RegExp(password));

  // Read-only by privilege, not by session default.
  await denied(sharedUrl, "INSERT INTO sample (value) VALUES ('x')", "25006");
  const rw = (sql) => [
    "SET default_transaction_read_only = off",
    "BEGIN READ WRITE",
    sql,
    "COMMIT",
  ];
  for (const sql of [
    "INSERT INTO sample (value) VALUES ('x')",
    "UPDATE sample SET value = 'x'",
    "UPDATE sample SET note = 'x'",
    "DELETE FROM sample",
    "TRUNCATE sample",
    "CREATE TABLE intruder (id int)",
    "CREATE TEMP TABLE scratch (id int)",
    "ALTER TABLE sample ADD COLUMN x int",
    "SELECT nextval('sample_id_seq')",
    "SELECT bump()",
    "SELECT lo_create(0)",
    "SELECT lo_creat(-1)",
    "SELECT lo_from_bytea(0, 'x')",
    "SELECT rolpassword FROM pg_authid",
  ])
    await denied(sharedUrl, rw(sql));
  for (const database of ["postgres", "template1"])
    await denied(withDb(sharedUrl, database), "SELECT 1", "28000");
  const wrong = new URL(sharedUrl);
  wrong.password = "0".repeat(48);
  await denied(wrong.href, "SELECT 1", "28P01");
  assert.equal(await checksum(mainUrl), mainSum);
  await fails(
    /run lizardtail db fork first/,
    feature,
    "feature",
    "db",
    "migrate",
  );

  // A later migration adds a SECURITY DEFINER routine and a table: readers
  // are suspended meanwhile and re-validated afterwards.
  await appendFile(
    migrations,
    `CREATE OR REPLACE FUNCTION bump2() RETURNS void LANGUAGE sql SECURITY DEFINER
  AS $$ INSERT INTO sample (value) VALUES ('definer2') $$;
CREATE TABLE IF NOT EXISTS later (v text);
`,
  );
  await ok(main, "main", "db", "migrate");
  await denied(sharedUrl, rw("SELECT bump2()"));
  await denied(sharedUrl, rw("INSERT INTO later VALUES ('x')"));
  assert.deepEqual(await rows(sharedUrl, "SELECT count(*) FROM later"), ["0"]);

  // A column-level write grant to PUBLIC makes Lizardtail fail closed.
  await query(mainUrl, "GRANT UPDATE (note) ON sample TO PUBLIC");
  await fails(/can write sample/, feature, "feature", "exec", "--", "true");
  await denied(sharedUrl, "SELECT 1", "28000"); // login disabled
  await query(mainUrl, "REVOKE UPDATE (note) ON sample FROM PUBLIC");
  await ok(feature, "feature", "exec", "--", "true");
  assert.deepEqual(await rows(sharedUrl, "SELECT 1"), ["1"]);

  // MAINTAIN (PostgreSQL 17) is a write path too: fail closed.
  await query(mainUrl, "GRANT MAINTAIN ON sample TO PUBLIC");
  await fails(/can maintain sample/, feature, "feature", "exec", "--", "true");
  await query(mainUrl, "REVOKE MAINTAIN ON sample FROM PUBLIC");

  // An hba error anywhere fails closed; the file is replaced atomically and
  // the previous version is kept beside it.
  const hbaFile = (await rows(withDb(mainUrl, "postgres"), "SHOW hba_file"))[0];
  await execIn(mainPlan, `echo 'host bogus' >> "$1"`, "sh", hbaFile);
  await fails(
    /pg_hba.conf has an error/,
    feature,
    "feature",
    "exec",
    "--",
    "true",
  );
  await denied(sharedUrl, "SELECT 1", "28000");
  await execIn(mainPlan, `sed -i '/^host bogus$/d' "$1"`, "sh", hbaFile);
  await ok(feature, "feature", "exec", "--", "true");
  assert.match(
    await execIn(
      mainPlan,
      `ls "$1.lizardtail.prev" && head -1 "$1"`,
      "sh",
      hbaFile,
    ),
    /lizardtail\.prev\n# BEGIN lizardtail_readonly/,
  );

  // Refreshing main: the update command itself asserts that the read-only
  // login is disabled and its sessions are gone; afterwards readers rejoin.
  const reading = query(sharedUrl, "SELECT pg_sleep(120)", {
    timeoutMs: 300000,
  }).then(
    () => "completed",
    (e) => e.code ?? e.message,
  );
  await new Promise((r) => setTimeout(r, 1000));
  await ok(main, "main", "refresh");
  assert.equal(await reading, "57P01");
  assert.deepEqual(await rows(sharedUrl, "SELECT 1"), ["1"]);

  // Explicit fork: private copy through the clone path, running app restarted.
  const forked = await ok(feature, "feature", "db", "fork");
  assert.equal(JSON.parse(forked.stdout).database, "forked");
  const forkUrl = await url(feature, "feature");
  assert.equal(new URL(forkUrl).username, "postgres");
  assert.equal(new URL(forkUrl).port, String(featurePlan.ports.db));
  assert.equal(await checksum(forkUrl), mainSum); // non-ASCII clone is exact
  await query(forkUrl, "UPDATE sample SET value = 'feature-data'");
  assert.equal(await checksum(mainUrl), mainSum);
  await ok(feature, "feature", "db", "migrate");
  await ok(feature, "feature", "refresh");
  assert.equal(
    (
      await ok(feature, "feature", "exec", "--", "node", wire, values_)
    ).stdout.trim(),
    "feature-data",
  );
  assert.equal(
    JSON.parse((await ok(feature, "feature", "status")).stdout).find(
      (x) => x.instance === "feature",
    ).database,
    "forked",
  );

  // Main reset that fails at seed: fenced, journaled, pre-reset backup pinned.
  instances.push([reader, "reader"]);
  await ok(reader, "reader", "up");
  const readerUrl = await url(reader, "reader");
  for (const n of [1, 2, 3])
    await writeFile(path.join(mainPlan.dir, `backup-${n}.sql`), "old");
  await writeFile(path.join(mainPlan.dir, "import.sql"), "kept");
  const aclBefore = await appAcl(mainUrl);
  assert.match(aclBefore, /smoke_app=\w*c\w*\//);
  const sleeping = query(readerUrl, "SELECT pg_sleep(120)", {
    timeoutMs: 300000,
  }).then(
    () => "completed",
    (e) => e.code ?? e.message,
  );
  await new Promise((r) => setTimeout(r, 1000));
  await writeFile(failSeed, "");
  await fails(/Fix the cause and rerun/, main, "main", "db", "reset");
  assert.equal(await sleeping, "57P01"); // terminated by administrator command
  const pending = JSON.parse(
    await readFile(path.join(mainPlan.dir, "reset.json"), "utf8"),
  );
  const pinned = path.basename(pending.backup);
  assert.deepEqual(await backupsIn(mainPlan.dir), [
    "backup-1.sql",
    "backup-2.sql",
    "backup-3.sql",
    pinned,
  ]);
  assert.equal(pending.phase, "backed-up");
  assert.equal(pending.verified, true);
  assert.equal(pending.running, true);
  assert.equal(pending.acl, aclBefore);
  // The pinned backup restores with data, database settings, owners and ACLs.
  assert.equal(await restored(mainPlan, pending.backup), mainSum);
  assert.equal(
    await restored(
      mainPlan,
      pending.backup,
      "SELECT (SELECT array_to_string(setconfig, ',') FROM pg_db_role_setting WHERE setdatabase = (SELECT oid FROM pg_database WHERE datname = 'app') AND setrole = 0) || ' ' || (SELECT tableowner FROM pg_tables WHERE tablename = 'sample') || ' ' || has_table_privilege('lizardtail_readonly', 'sample', 'SELECT') || ' ' || has_database_privilege('smoke_app', 'app', 'CONNECT')",
    ),
    "work_mem=8MB postgres true true",
  );
  // Fenced: neither the shared login nor a role with a direct grant connects.
  await denied(readerUrl, "SELECT 1", "28000");
  await denied(appUrl, "SELECT 1", "42501");
  await fails(/did not complete/, main, "main", "exec", "--", "true");
  await fails(/did not complete/, main, "main", "refresh");
  await fails(/did not complete/, reader, "reader", "exec", "--", "true");
  await fails(/did not complete/, main, "main", "up");
  // Crash between DROP and CREATE: the retry must recreate, not back up.
  await query(withDb(mainUrl, "postgres"), "DROP DATABASE app WITH (FORCE)");
  await fails(/Fix the cause and rerun/, main, "main", "db", "reset");
  assert.deepEqual(await backupsIn(mainPlan.dir), [
    "backup-1.sql",
    "backup-2.sql",
    "backup-3.sql",
    pinned,
  ]);
  await rm(failSeed);
  const resumed = await ok(main, "main", "db", "reset");
  assert.match(resumed.stderr, /Resuming the interrupted reset/);
  assert.deepEqual(await backupsIn(mainPlan.dir), [pinned]); // keepBackups: 1
  assert.equal(await restored(mainPlan, pending.backup), mainSum);
  assert.equal(await appAcl(mainUrl), aclBefore); // exact ACL, direct grant back
  assert.deepEqual(await rows(appUrl, "SELECT 1"), ["1"]);
  assert.equal(
    await readFile(path.join(mainPlan.dir, "import.sql"), "utf8"),
    "kept",
  );
  assert.deepEqual(await rows(mainUrl, values_), ["seeded"]);
  await ok(reader, "reader", "exec", "--", "true");
  assert.deepEqual(await rows(readerUrl, values_), ["seeded"]);
  await denied(readerUrl, rw("INSERT INTO sample (value) VALUES ('x')"));
  await denied(readerUrl, rw("SELECT bump2()"));
  assert.deepEqual(await rows(forkUrl, values_), ["feature-data"]);
  // Crash after the fence was lifted but before the journal was removed: the
  // rerun only cleans up and never drops main again.
  await query(mainUrl, "INSERT INTO sample (value) VALUES ('after-reset')");
  await writeFile(
    path.join(mainPlan.dir, "reset.json"),
    JSON.stringify({
      ...pending,
      phase: "unfenced",
      running: false,
      acl: await appAcl(mainUrl),
    }),
  );
  await fails(/did not complete/, main, "main", "up");
  const cleaned = await ok(main, "main", "db", "reset");
  assert.match(
    cleaned.stderr,
    /Resuming the interrupted reset at phase unfenced/,
  );
  assert.deepEqual(await rows(mainUrl, values_), ["after-reset", "seeded"]);
  await query(mainUrl, "DELETE FROM sample WHERE value = 'after-reset'");

  // Finishing an unforked feature: main updated and backed up, nothing to drop.
  git(main, "worktree", "add", "-b", "integrate", merger);
  const merged = async (branch, number) => {
    git(merger, "merge", "--no-ff", branch, "-m", `merge ${branch}`);
    git(merger, "push", "origin", "HEAD:main");
    await writeFile(
      metadata,
      JSON.stringify({
        state: "MERGED",
        headRefOid: git(path.join(root, branch), "rev-parse", "HEAD"),
        baseRefName: "main",
        mergeCommit: { oid: git(merger, "rev-parse", "HEAD") },
        url: `https://example.invalid/pull/${number}`,
      }),
    );
  };
  await merged("reader", 1);
  await ok(main, "main", "up");
  await ok(reader, "reader", "finish", "--pr", "1");
  const readerDir = (await planOf(reader, "reader")).dir;
  assert.equal(
    JSON.parse(await readFile(path.join(readerDir, "finish.json"), "utf8"))
      .stage,
    "cleaned",
  );
  assert.deepEqual(await rows(mainUrl, values_), ["seeded"]);
  const afterFinish = await backupsIn(mainPlan.dir);
  assert.equal(afterFinish.length, 1);
  assert.notEqual(afterFinish[0], pinned);
  assert.equal(
    await restored(mainPlan, path.join(mainPlan.dir, afterFinish[0])),
    await checksum(mainUrl),
  );
  assert.notEqual((await lt(reader, "reader", "up")).code, 0);
  // Finish is terminal: a repeat returns early without rewriting the journal.
  const finishJournal = await readFile(
    path.join(readerDir, "finish.json"),
    "utf8",
  );
  const again = await ok(reader, "reader", "finish", "--pr", "1");
  assert.match(again.stderr, /already finished/);
  assert.equal(
    await readFile(path.join(readerDir, "finish.json"), "utf8"),
    finishJournal,
  );

  // Finishing a forked feature removes its private container and volume only.
  await merged("feature", 2);
  await ok(feature, "feature", "finish", "--pr", "2");
  for (const kind of ["container", "volume"]) {
    const inspected = spawnSync(
      "docker",
      [
        "--context",
        featurePlan.host.dockerContext,
        kind,
        "inspect",
        container(featurePlan),
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(inspected.status, 0, `${kind} still exists`);
  }
  assert.deepEqual(await rows(mainUrl, values_), ["seeded"]);
  await fails(/finished/, feature, "feature", "db", "fork");
  await fails(/finished/, feature, "feature", "exec", "--", "true");
  console.log(
    "PASS: shared read-only access enforced by privilege (routines, large objects, temp, column and MAINTAIN grants, pg_authid, other databases, hba errors; no plaintext in server or service logs), main refresh drains readers, fork with exact non-ASCII clone, journaled reset (fence incl. direct grants, failed seed, dropped database and post-unfence crash recover; pinned full-fidelity backup restores data, settings, owners and ACLs), opt-in retention, unforked, forked and repeated finish",
  );
} catch (error) {
  journeyError = error;
  throw error;
} finally {
  await cleanup();
}
