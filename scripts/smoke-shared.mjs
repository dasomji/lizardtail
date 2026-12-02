#!/usr/bin/env node
// Disposable shared read-only PostgreSQL journey: read-only-by-privilege access
// to main, explicit fork, main reset+seed with backup retention, and finishing
// an unforked feature. Destroys only its labeled resources and temp state.
import { smokeCleanup } from "./smoke-cleanup.mjs";
import { query } from "./pg-wire.mjs";
import { mkdtemp, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { execFileSync, spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("..", import.meta.url));
const root = await mkdtemp(path.join(os.tmpdir(), "lt-shared-"));
process.env.LIZARDTAIL_STATE_DIR = path.join(root, "s");
process.env.LIZARDTAIL_HOST_CONFIG = path.join(root, "host.json");
const { plan, down } = await import("../dist/managed/cli.js");
const { stopResources, values } = await import("../dist/managed/resources.js");
const image =
  "postgres:17-bookworm@sha256:051f7b7b3abdd564d5d1bd1e8c4b9c1b6e77087d1dd22020ede611c096a272e0";
const main = path.join(root, "main");
const feature = path.join(root, "feature");
const reader = path.join(root, "reader");
const merger = path.join(root, "merger");
const bin = path.join(root, "bin");
const metadata = path.join(root, "pr.json");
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
    child.stdout.on("data", (b) => (stdout += b));
    child.stderr.on("data", (b) => (stderr += b));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
const ok = async (cwd, instance, ...args) => {
  const r = await lt(cwd, instance, ...args);
  assert.equal(r.code, 0, `${args.join(" ")}: ${r.stderr}${r.stdout}`);
  return r;
};
const planOf = async (cwd, instance) => plan(cwd, instance);
const url = async (cwd, instance) =>
  (await values(await planOf(cwd, instance)))["database.url"];
const rows = async (u, sql) => (await query(u, sql)).map((r) => r.join("|"));
const denied = async (u, sql, code = "42501") =>
  assert.rejects(query(u, sql), (e) => {
    assert.equal(e.code, code, `${sql}: ${e.message}`);
    return true;
  });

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
    "require('http').createServer((q,r)=>r.end('ready')).listen(Number(process.env.PORT),'127.0.0.1')",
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
        keepBackups: 2,
        migrate: [
          "node",
          wire,
          "CREATE TABLE IF NOT EXISTS sample (id serial PRIMARY KEY, value text)",
        ],
        seed: ["node", wire, "INSERT INTO sample (value) VALUES ('seeded')"],
      },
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

  // Main: writable, migrated, with one main-only row.
  instances.push([main, "main"]);
  await ok(main, "main", "plan");
  await ok(main, "main", "db", "migrate");
  const mainUrl = await url(main, "main");
  await query(mainUrl, "INSERT INTO sample (value) VALUES ('main-data')");

  // Unforked feature: up/exec/refresh against main through the read-only login.
  instances.push([feature, "feature"]);
  const featurePlan = await planOf(feature, "feature");
  assert.equal(featurePlan.ports.db !== undefined, true);
  const started = await ok(feature, "feature", "up");
  assert.match(started.stderr, /read-only; run lizardtail db fork/);
  assert.equal(JSON.parse(started.stdout).database, "shared-readonly");
  const sharedUrl = await url(feature, "feature");
  const mainPort = (await planOf(main, "main")).ports.db;
  assert.equal(new URL(sharedUrl).username, "lizardtail_readonly");
  assert.equal(new URL(sharedUrl).port, String(mainPort));
  assert.doesNotMatch(
    started.stdout + started.stderr,
    new RegExp(new URL(sharedUrl).password),
  );
  assert.equal(
    (
      await ok(
        feature,
        "feature",
        "exec",
        "--",
        "node",
        wire,
        "SELECT value FROM sample",
      )
    ).stdout.trim(),
    "main-data",
  );
  await ok(feature, "feature", "refresh");
  const status = JSON.parse((await ok(feature, "feature", "status")).stdout);
  assert.equal(
    status.find((x) => x.instance === "feature").database,
    "shared-readonly",
  );
  assert.doesNotMatch(
    JSON.stringify(status),
    new RegExp(new URL(sharedUrl).password),
  );

  // Read-only by privilege, not by session default.
  await denied(
    sharedUrl,
    "INSERT INTO sample (value) VALUES ('x')",
    "25006", // default_transaction_read_only
  );
  await denied(sharedUrl, [
    "SET default_transaction_read_only = off",
    "INSERT INTO sample (value) VALUES ('x')",
  ]);
  await denied(
    sharedUrl,
    "BEGIN READ WRITE; UPDATE sample SET value = 'x'; COMMIT",
  );
  await denied(sharedUrl, "BEGIN READ WRITE; DELETE FROM sample; COMMIT");
  await denied(sharedUrl, "BEGIN READ WRITE; TRUNCATE sample; COMMIT");
  await denied(
    sharedUrl,
    "BEGIN READ WRITE; CREATE TABLE intruder (id int); COMMIT",
  );
  await denied(
    sharedUrl,
    "BEGIN READ WRITE; SELECT nextval('sample_id_seq'); COMMIT",
  );
  await denied(
    sharedUrl,
    "BEGIN READ WRITE; ALTER TABLE sample ADD COLUMN x int; COMMIT",
  );
  const wrong = new URL(sharedUrl);
  wrong.password = "0".repeat(48);
  await denied(wrong.href, "SELECT 1", "28P01");
  assert.deepEqual(await rows(mainUrl, "SELECT value FROM sample"), [
    "main-data",
  ]);
  const refused = await lt(feature, "feature", "db", "migrate");
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, /run lizardtail db fork first/);

  // Explicit fork: private copy through the clone path, running app restarted.
  const forked = await ok(feature, "feature", "db", "fork");
  assert.equal(JSON.parse(forked.stdout).database, "forked");
  const forkUrl = await url(feature, "feature");
  assert.equal(new URL(forkUrl).username, "postgres");
  assert.equal(new URL(forkUrl).port, String(featurePlan.ports.db));
  await query(forkUrl, "UPDATE sample SET value = 'feature-data'");
  assert.deepEqual(await rows(mainUrl, "SELECT value FROM sample"), [
    "main-data",
  ]);
  await ok(feature, "feature", "db", "migrate");
  await ok(feature, "feature", "refresh");
  assert.equal(
    (
      await ok(
        feature,
        "feature",
        "exec",
        "--",
        "node",
        wire,
        "SELECT value FROM sample",
      )
    ).stdout.trim(),
    "feature-data",
  );
  assert.equal(
    JSON.parse((await ok(feature, "feature", "status")).stdout).find(
      (x) => x.instance === "feature",
    ).database,
    "forked",
  );

  // Main reset: backup, end shared sessions, recreate empty, migrate, seed.
  instances.push([reader, "reader"]);
  await ok(reader, "reader", "up");
  const readerUrl = await url(reader, "reader");
  const mainDir = (await planOf(main, "main")).dir;
  for (const n of [1, 2, 3])
    await writeFile(path.join(mainDir, `backup-${n}.sql`), "old");
  await writeFile(path.join(mainDir, "import.sql"), "kept");
  const sleeping = query(readerUrl, "SELECT pg_sleep(120)", {
    timeoutMs: 300000,
  }).then(
    () => "completed",
    (e) => e.code ?? e.message,
  );
  await new Promise((r) => setTimeout(r, 1000));
  const reset = await ok(main, "main", "db", "reset");
  assert.match(reset.stderr, /Backed up main to .*backup-\d+\.sql/);
  assert.equal(await sleeping, "57P01"); // terminated by administrator command
  assert.deepEqual(await rows(mainUrl, "SELECT value FROM sample"), ["seeded"]);
  assert.deepEqual(await rows(readerUrl, "SELECT value FROM sample"), [
    "seeded",
  ]);
  await denied(readerUrl, [
    "SET default_transaction_read_only = off",
    "INSERT INTO sample (value) VALUES ('x')",
  ]);
  assert.deepEqual(await rows(forkUrl, "SELECT value FROM sample"), [
    "feature-data",
  ]);
  const backups = (await readdir(mainDir)).filter((f) =>
    /^backup-\d+\.sql$/.test(f),
  );
  assert.equal(backups.length, 2, backups.join(","));
  assert.ok(backups.includes("backup-3.sql"), backups.join(","));
  const newest = backups.find((f) => f !== "backup-3.sql");
  assert.match(await readFile(path.join(mainDir, newest), "utf8"), /main-data/);
  assert.equal(
    await readFile(path.join(mainDir, "import.sql"), "utf8"),
    "kept",
  );

  // Finishing an unforked feature: main updated and backed up, nothing to drop.
  git(main, "worktree", "add", "-b", "integrate", merger);
  git(merger, "merge", "--no-ff", "reader", "-m", "merged");
  const merge = git(merger, "rev-parse", "HEAD");
  git(merger, "push", "origin", "HEAD:main");
  await writeFile(
    metadata,
    JSON.stringify({
      state: "MERGED",
      headRefOid: git(reader, "rev-parse", "HEAD"),
      baseRefName: "main",
      mergeCommit: { oid: merge },
      url: "https://example.invalid/pull/1",
    }),
  );
  await ok(main, "main", "up");
  await ok(reader, "reader", "finish", "--pr", "1");
  const readerDir = (await planOf(reader, "reader")).dir;
  assert.equal(
    JSON.parse(await readFile(path.join(readerDir, "finish.json"), "utf8"))
      .stage,
    "cleaned",
  );
  assert.deepEqual(await rows(mainUrl, "SELECT value FROM sample"), ["seeded"]);
  assert.equal(
    (await readdir(mainDir)).filter((f) => /^backup-\d+\.sql$/.test(f)).length,
    2,
  );
  assert.notEqual((await lt(reader, "reader", "up")).code, 0);
  console.log(
    "PASS: shared read-only main access (privilege-enforced, no secrets printed), migrate refusal, explicit fork, main reset+seed with session termination and backup retention, unforked finish",
  );
} catch (error) {
  journeyError = error;
  throw error;
} finally {
  await cleanup();
}
