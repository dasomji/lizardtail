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
const {
  stopResources,
  values,
  docker,
  restoreFile,
  assertCompleteDump,
  startDatabase,
  restoreHbaStopped,
  psql,
} = await import("../dist/managed/resources.js");
// Same pinned image as smoke-resources.mjs (verify:app preflights it there).
const image =
  "postgres:17.12-bookworm@sha256:1eff563f6c868b9b433566e9f3cf6e5c79fbd3b95bf70ec7277d376cdbfc50d7";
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
// Restore a dump file the way db import does (into a test-owned scratch
// database) and return its checksum.
const restored = async (mainPlan, superUrl, file) => {
  await assertCompleteDump(file);
  await restoreFile(mainPlan, file, "smoke_restore");
  const sum = await checksum(withDb(superUrl, "smoke_restore"));
  await query(
    withDb(superUrl, "postgres"),
    "DROP DATABASE smoke_restore WITH (FORCE)",
  );
  return sum;
};
// A database's ACL as a sorted set of grantor>grantee:privilege[*] entries.
const aclOf = async (superUrl, database) =>
  (
    await rows(
      withDb(superUrl, "postgres"),
      `SELECT string_agg(x, ' ' ORDER BY x) FROM (
         SELECT format('%s>%s:%s%s', a.grantor::regrole,
                       CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END,
                       a.privilege_type, CASE WHEN a.is_grantable THEN '*' ELSE '' END) x
         FROM pg_database d, aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
         WHERE d.datname = '${database}') s`,
    )
  )[0];
// Database-level settings (ALTER DATABASE / ALTER ROLE IN DATABASE SET).
const settingsOf = async (superUrl, database) =>
  (
    await rows(
      withDb(superUrl, "postgres"),
      `SELECT string_agg(format('%s:%s', CASE WHEN r.setrole = 0 THEN '*' ELSE r.setrole::regrole::text END, r.setconfig), ' ' ORDER BY 1)
       FROM pg_db_role_setting r JOIN pg_database d ON d.oid = r.setdatabase WHERE d.datname = '${database}'`,
    )
  )[0];
const lizardtailDatabases = async (superUrl) =>
  rows(
    withDb(superUrl, "postgres"),
    "SELECT datname FROM pg_database WHERE datname ~ '^app_(prev|reset|failed)_' ORDER BY datname",
  );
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
CREATE SCHEMA IF NOT EXISTS "Odd Schema";
CREATE OR REPLACE FUNCTION "Odd Schema".odd_tag() RETURNS text LANGUAGE sql AS $$ SELECT 'odd' $$;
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
  const mainPlan = await planOf(main, "main");
  // A syntax error in main's pg_hba.conf before the first opt-in: the opt-in
  // refuses without writing the file or restarting main (a restart would not
  // come back), and main's migrate still succeeds.
  await startDatabase(mainPlan);
  const hbaFile = (await psql(mainPlan, "SHOW hba_file", "postgres")).trim();
  const hbaText = () => execIn(mainPlan, `cat "$1"`, "sh", hbaFile);
  const postmasterStart = async () =>
    (
      await psql(mainPlan, "SELECT pg_postmaster_start_time()", "postgres")
    ).trim();
  await execIn(mainPlan, `echo 'host bogus' >> "$1"`, "sh", hbaFile);
  const brokenHba = await hbaText();
  const bootBroken = await postmasterStart();
  const refusedOptIn = await ok(main, "main", "db", "migrate");
  assert.match(
    refusedOptIn.stderr,
    /Shared read-only access stays disabled: .*configuration on disk has errors \(pg_hba\.conf line \d+: /,
  );
  assert.equal(await hbaText(), brokenHba);
  assert.equal(await postmasterStart(), bootBroken);
  await assert.rejects(readFile(path.join(mainPlan.dir, "hba-restart.json")));
  await execIn(mainPlan, `sed -i '/^host bogus$/d' "$1"`, "sh", hbaFile);
  const mainUrl = await url(main, "main");
  await query(
    mainUrl,
    "INSERT INTO sample (value, note) SELECT 'main-data', repeat('€😀é', g) FROM generate_series(1, 400) g",
  );
  const mainSum = await checksum(mainUrl);
  // Database-level settings (a list search_path that a later migration
  // depends on, a per-role value that is the word default) and grants,
  // including a delegated one a reset must refuse to carry over.
  await query(withDb(mainUrl, "postgres"), [
    "ALTER DATABASE app SET work_mem = '8MB'",
    `ALTER DATABASE app SET search_path = "$user", public, "Odd Schema"`,
    "CREATE ROLE smoke_app LOGIN PASSWORD 'smoke-app-password'",
    "CREATE ROLE smoke_delegate LOGIN PASSWORD 'smoke-delegate-password'",
    // A delegated grant: smoke_delegate's CONNECT is granted by smoke_app.
    "GRANT CONNECT ON DATABASE app TO smoke_app WITH GRANT OPTION",
    "SET ROLE smoke_app",
    "GRANT CONNECT ON DATABASE app TO smoke_delegate",
    "RESET ROLE",
    "ALTER ROLE smoke_app IN DATABASE app SET application_name = 'default'",
    // Stored without the space the server puts between list elements.
    "SELECT set_config('search_path', 'public,pg_catalog', false)",
    "ALTER ROLE smoke_delegate IN DATABASE app SET search_path FROM CURRENT",
  ]);
  const appUrl = (() => {
    const x = new URL(mainUrl);
    x.username = "smoke_app";
    x.password = "smoke-app-password";
    return x.href;
  })();
  // PostgreSQL 14 and older grant CREATE on schema public to PUBLIC: a
  // non-superuser migration role that relies on it keeps it after the opt-in.
  await query(mainUrl, "GRANT CREATE ON SCHEMA public TO PUBLIC");
  // Statement logging on: the read-only password must never reach the server log.
  await query(mainUrl, [
    "ALTER SYSTEM SET log_statement = 'all'",
    "SELECT pg_reload_conf()",
  ]);

  // Unforked feature: up/exec/refresh against main through the read-only login.
  instances.push([feature, "feature"]);
  const featurePlan = await planOf(feature, "feature");
  const bootTime = async () =>
    (
      await rows(
        withDb(mainUrl, "postgres"),
        "SELECT pg_postmaster_start_time()",
      )
    )[0];
  const started = await ok(feature, "feature", "up");
  // Opting in restarted main's server after Lizardtail wrote its hba block,
  // so the loaded policy is the file; later validations with an unchanged
  // file only reload.
  assert.deepEqual(
    await rows(
      withDb(mainUrl, "postgres"),
      "SELECT pg_postmaster_start_time() > (pg_stat_file(current_setting('hba_file'))).modification",
    ),
    ["t"],
  );
  // The rollback for a server that does not come back from that restart:
  // the previous file goes back with main's container stopped, then it starts.
  await restoreHbaStopped(mainPlan, hbaFile);
  assert.doesNotMatch(await hbaText(), /BEGIN lizardtail_readonly/);
  await ok(feature, "feature", "exec", "--", "true");
  assert.match(await hbaText(), /^# BEGIN lizardtail_readonly/);
  const bootOptedIn = await bootTime();
  await ok(feature, "feature", "exec", "--", "true");
  assert.equal(await bootTime(), bootOptedIn);
  // A run interrupted between replacing the file and restarting left its
  // marker: the next validation restarts although the file is unchanged.
  const hbaMarker = path.join(mainPlan.dir, "hba-restart.json");
  await writeFile(hbaMarker, "{}");
  await ok(feature, "feature", "exec", "--", "true");
  assert.notEqual(await bootTime(), bootOptedIn);
  await assert.rejects(readFile(hbaMarker));
  assert.deepEqual(
    await rows(
      mainUrl,
      `SELECT has_schema_privilege('public', 'public', 'CREATE'),
              has_schema_privilege('smoke_app', 'public', 'CREATE'),
              has_schema_privilege('lizardtail_readonly', 'public', 'CREATE')`,
    ),
    ["f|t|f"],
  );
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
  // Re-validating an enabled reader that passes changes nothing: other
  // shared clients keep connecting while a feature's exec runs.
  {
    let done = false;
    const attempts = [];
    const exec = ok(feature, "feature", "exec", "--", "true").finally(
      () => (done = true),
    );
    while (!done)
      attempts.push(
        await query(sharedUrl, "SELECT 1").then(
          () => "ok",
          (e) => e.code ?? e.message,
        ),
      );
    await exec;
    assert.ok(attempts.length >= 5, `only ${attempts.length} attempts`);
    assert.deepEqual(
      attempts.filter((a) => a !== "ok"),
      [],
      "a passing validation set the reader NOLOGIN",
    );
  }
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

  // exec on a shared main runs like db migrate: readers are disabled and
  // drained while the command runs, and a PUBLIC write grant it adds keeps
  // them disabled afterwards.
  const execMain = await ok(
    main,
    "main",
    "exec",
    "--",
    "node",
    wire,
    "DO $$ BEGIN IF EXISTS (SELECT FROM pg_stat_activity WHERE usename = 'lizardtail_readonly') OR (SELECT rolcanlogin FROM pg_roles WHERE rolname = 'lizardtail_readonly') THEN RAISE EXCEPTION 'shared readers active during exec'; END IF; END $$; CREATE TABLE exec_open (v text); GRANT INSERT ON exec_open TO PUBLIC",
  );
  assert.match(
    execMain.stderr,
    /Shared read-only access stays disabled: .*can write exec_open/,
  );
  await denied(sharedUrl, "SELECT 1", "28000");
  await query(mainUrl, "DROP TABLE exec_open");
  await ok(feature, "feature", "exec", "--", "true");
  assert.deepEqual(await rows(sharedUrl, "SELECT 1"), ["1"]);

  // An hba error anywhere fails closed; the file is replaced atomically and
  // the previous version is kept beside it.
  await execIn(mainPlan, `echo 'host bogus' >> "$1"`, "sh", hbaFile);
  await fails(
    /configuration on disk has errors \(pg_hba\.conf line/,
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

  // Main reset by swap-by-rename. A failing seed leaves main's original data
  // untouched as app_prev_<ts>; --restore-previous puts it back.
  instances.push([reader, "reader"]);
  await ok(reader, "reader", "up");
  const readerUrl = await url(reader, "reader");
  for (const n of [1, 2, 3])
    await writeFile(path.join(mainPlan.dir, `backup-${n}.sql`), "old");
  await writeFile(path.join(mainPlan.dir, "import.sql"), "kept");
  // A migration that resolves odd_tag() only through main's database-level
  // search_path: a reset must give the new database its settings before
  // migrate. (Added after the fork: clones do not carry database settings.)
  await appendFile(
    migrations,
    `CREATE OR REPLACE FUNCTION odd_probe() RETURNS text LANGUAGE sql AS $$ SELECT odd_tag() $$;
`,
  );
  await ok(main, "main", "db", "migrate");
  assert.deepEqual(await rows(mainUrl, "SELECT odd_probe()"), ["odd"]);

  // A delegated grant (grant option, another grantor) cannot be carried over
  // exactly: the reset refuses before changing anything.
  assert.match(await aclOf(mainUrl, "app"), /smoke_app>smoke_delegate:CONNECT/);
  await fails(
    /grant options or grants made by a role other than its owner .*smoke_delegate/,
    main,
    "main",
    "db",
    "reset",
  );
  await assert.rejects(readFile(path.join(mainPlan.dir, "reset.json")));
  assert.deepEqual(await lizardtailDatabases(mainUrl), []);
  await query(withDb(mainUrl, "postgres"), [
    "REVOKE GRANT OPTION FOR CONNECT ON DATABASE app FROM smoke_app CASCADE",
    "GRANT CONNECT ON DATABASE app TO smoke_delegate",
  ]);
  const aclBefore = await aclOf(mainUrl, "app");
  const settingsBefore = await settingsOf(mainUrl, "app");
  assert.match(settingsBefore, /work_mem=8MB/);
  assert.match(settingsBefore, /search_path=.*\$user.*public.*Odd Schema/);
  assert.match(settingsBefore, /smoke_app:\{application_name=default\}/);
  assert.match(aclBefore, /postgres>smoke_delegate:CONNECT/);
  assert.doesNotMatch(aclBefore, /\*/);
  assert.match(aclBefore, /postgres>lizardtail_readonly:CONNECT/); // direct grant
  const delegateUrl = (() => {
    const x = new URL(appUrl);
    x.username = "smoke_delegate";
    x.password = "smoke-delegate-password";
    return x.href;
  })();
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
  const prevName = `app_prev_${pending.ts}`;
  assert.equal(pending.phase, "migrating");
  assert.equal(pending.running, true);
  assert.deepEqual(await lizardtailDatabases(mainUrl), [prevName]);
  // The original is untouched under its new name: data and exact ACL.
  assert.equal(await checksum(withDb(mainUrl, prevName)), mainSum);
  assert.equal(await aclOf(mainUrl, prevName), aclBefore);
  // The new app is fenced: the shared login and direct grants.
  await denied(readerUrl, "SELECT 1", "28000");
  await denied(appUrl, "SELECT 1", "42501");
  await denied(delegateUrl, "SELECT 1", "42501");
  await fails(/did not complete/, main, "main", "exec", "--", "true");
  await fails(/did not complete/, main, "main", "refresh");
  await fails(/did not complete/, main, "main", "up");
  await fails(/did not complete/, reader, "reader", "exec", "--", "true");
  // Neither import variant may overwrite the new app mid-reset.
  const dumpFile = path.join(root, "import-me.sql");
  const envFile = path.join(root, "import-me.env");
  await writeFile(dumpFile, "-- nothing\n");
  await writeFile(envFile, `DATABASE_URL=${appUrl}\n`);
  await fails(
    /did not complete/,
    main,
    "main",
    "db",
    "import",
    "--source-dump-file",
    dumpFile,
  );
  await fails(
    /did not complete/,
    main,
    "main",
    "db",
    "import",
    "--source-env-file",
    envFile,
  );
  // Crash between the two renames: no app, the fresh database still under
  // its reset name. The rerun swaps it in, and seed fails again.
  assert.equal(pending.resetName, `app_reset_${pending.ts}_1`);
  await query(
    withDb(mainUrl, "postgres"),
    `ALTER DATABASE app RENAME TO ${pending.resetName}`,
  );
  await writeFile(
    path.join(mainPlan.dir, "reset.json"),
    JSON.stringify({ ...pending, phase: "created" }),
  );
  await fails(/Fix the cause and rerun/, main, "main", "db", "reset");
  assert.deepEqual(await lizardtailDatabases(mainUrl), [prevName]);
  assert.equal(await checksum(withDb(mainUrl, prevName)), mainSum);
  // A client commits a write to the attempt (as if a migration had granted
  // it access). Abort: the original comes back exactly, and the attempt that
  // ran migrate and seed is kept as app_failed_<ts>_1, never dropped.
  await query(mainUrl, "INSERT INTO sample (value) VALUES ('client-write')");
  const aborted = await ok(main, "main", "db", "reset", "--restore-previous");
  assert.match(aborted.stderr, /Restored main's previous database/);
  const failedName = `app_failed_${pending.ts}_1`;
  assert.match(
    aborted.stderr,
    new RegExp(`Kept the failed attempt as ${failedName}`),
  );
  assert.deepEqual(await lizardtailDatabases(mainUrl), [failedName]);
  assert.deepEqual(
    await rows(
      withDb(mainUrl, failedName),
      "SELECT count(*) FROM sample WHERE value = 'client-write'",
    ),
    ["1"],
  );
  assert.deepEqual(
    JSON.parse(
      await readFile(path.join(mainPlan.dir, "previous.json"), "utf8"),
    ).databases.map((e) => [e.name, e.acl]),
    [[failedName, false]],
  );
  // Inspected; dropped by hand (its stale ledger entry goes with retention).
  await query(
    withDb(mainUrl, "postgres"),
    `DROP DATABASE ${failedName} WITH (FORCE)`,
  );
  assert.equal(await checksum(mainUrl), mainSum);
  assert.equal(await aclOf(mainUrl, "app"), aclBefore);
  assert.deepEqual(await rows(appUrl, "SELECT 1"), ["1"]);
  assert.deepEqual(await rows(delegateUrl, "SELECT 1"), ["1"]);
  await ok(reader, "reader", "exec", "--", "true");
  assert.deepEqual(await rows(readerUrl, values_), ["main-data"]);

  // A successful reset: fresh app, original kept as the previous database
  // (recorded in the ledger) with its ACL and settings. The settings were in
  // place before migrate: a migration resolves odd_tag() through search_path.
  await rm(failSeed);
  await ok(main, "main", "db", "reset");
  const [previous] = await lizardtailDatabases(mainUrl);
  assert.match(previous, /^app_prev_\d+$/);
  assert.deepEqual(await rows(mainUrl, "SELECT odd_probe()"), ["odd"]);
  const ledger = JSON.parse(
    await readFile(path.join(mainPlan.dir, "previous.json"), "utf8"),
  ).databases;
  assert.deepEqual(
    ledger.map((e) => e.name),
    [previous],
  );
  assert.equal(await checksum(withDb(mainUrl, previous)), mainSum);
  assert.deepEqual(await rows(mainUrl, values_), ["seeded"]);
  assert.equal(await aclOf(mainUrl, "app"), aclBefore);
  assert.equal(await aclOf(mainUrl, previous), aclBefore);
  // The list stored as public,pg_catalog compares equal to the server's
  // re-joined form.
  assert.match(
    settingsBefore,
    /smoke_delegate:\{"search_path=public,pg_catalog"\}/,
  );
  assert.equal(
    (await settingsOf(mainUrl, "app")).replace(
      "search_path=public, pg_catalog",
      "search_path=public,pg_catalog",
    ),
    settingsBefore,
  );
  assert.equal(await settingsOf(mainUrl, previous), settingsBefore);
  assert.deepEqual(await rows(delegateUrl, "SELECT 1"), ["1"]);
  // keepBackups: 1 keeps the reset's extra dump only; it restores like an import.
  const backups = await backupsIn(mainPlan.dir);
  assert.equal(backups.length, 1);
  const pinned = backups[0];
  assert.equal(
    await restored(mainPlan, mainUrl, path.join(mainPlan.dir, pinned)),
    mainSum,
  );
  assert.equal(
    await readFile(path.join(mainPlan.dir, "import.sql"), "utf8"),
    "kept",
  );
  await ok(reader, "reader", "exec", "--", "true");
  assert.deepEqual(await rows(readerUrl, values_), ["seeded"]);
  await denied(readerUrl, rw("INSERT INTO sample (value) VALUES ('x')"));
  await denied(readerUrl, rw("SELECT bump2()"));
  assert.deepEqual(await rows(forkUrl, values_), ["feature-data"]);

  // up of a running shared feature repairs the reader, e.g. after someone
  // changed the shared login's password.
  await query(
    withDb(mainUrl, "postgres"),
    "ALTER ROLE lizardtail_readonly PASSWORD 'changed-by-someone'",
  );
  await denied(readerUrl, "SELECT 1", "28P01");
  await ok(reader, "reader", "up");
  assert.deepEqual(await rows(readerUrl, "SELECT 1"), ["1"]);

  // Crash after the ACL was replayed but before the journal was removed: the
  // rerun only cleans up and never drops or renames anything.
  await query(mainUrl, "INSERT INTO sample (value) VALUES ('after-reset')");
  const ids = await rows(
    withDb(mainUrl, "postgres"),
    `SELECT oid FROM pg_database WHERE datname IN ('app', '${previous}') ORDER BY datname = 'app' DESC`,
  );
  await writeFile(
    path.join(mainPlan.dir, "reset.json"),
    JSON.stringify({
      kind: "reset",
      phase: "unfenced",
      at: new Date().toISOString(),
      ts: Number(previous.slice("app_prev_".length)),
      running: false,
      resetOid: Number(ids[0]),
      appOid: Number(ids[1]),
    }),
  );
  await fails(/did not complete/, main, "main", "up");
  const cleaned = await ok(main, "main", "db", "reset");
  assert.match(
    cleaned.stderr,
    /Resuming the interrupted reset at phase unfenced/,
  );
  assert.deepEqual(await rows(mainUrl, values_), ["after-reset", "seeded"]);
  assert.deepEqual(await lizardtailDatabases(mainUrl), [previous]);
  await query(mainUrl, "DELETE FROM sample WHERE value = 'after-reset'");

  // --restore-previous at `seeded`, before the ACL replay: the new app is
  // still fenced. It is kept (not dropped) as a newer previous database whose
  // ACL the ledger records as unverified, and the original comes back.
  const seededIds = await rows(
    withDb(mainUrl, "postgres"),
    `SELECT oid FROM pg_database WHERE datname IN ('app', '${previous}') ORDER BY datname = 'app' DESC`,
  );
  await query(withDb(mainUrl, "postgres"), [
    "REVOKE ALL ON DATABASE app FROM PUBLIC, smoke_app, smoke_delegate, lizardtail_readonly",
    "REVOKE CONNECT ON DATABASE app FROM postgres",
  ]);
  const fencedAcl = await aclOf(mainUrl, "app");
  await writeFile(
    path.join(mainPlan.dir, "reset.json"),
    JSON.stringify({
      kind: "reset",
      phase: "seeded",
      at: new Date().toISOString(),
      ts: Number(previous.slice("app_prev_".length)),
      running: false,
      attempt: 1,
      resetName: `${previous.replace("prev", "reset")}_1`,
      resetOid: Number(seededIds[0]),
      appOid: Number(seededIds[1]),
    }),
  );
  await ok(main, "main", "db", "reset", "--restore-previous");
  assert.equal(await checksum(mainUrl), mainSum);
  assert.equal(await aclOf(mainUrl, "app"), aclBefore);
  const [setAside] = await lizardtailDatabases(mainUrl);
  assert.equal((await lizardtailDatabases(mainUrl)).length, 1);
  assert.equal(await aclOf(mainUrl, setAside), fencedAcl);
  assert.deepEqual(
    JSON.parse(
      await readFile(path.join(mainPlan.dir, "previous.json"), "utf8"),
    ).databases.map((e) => [e.name, e.acl]),
    [[setAside, false]],
  );
  await ok(reader, "reader", "exec", "--", "true");
  assert.deepEqual(await rows(readerUrl, values_), ["main-data"]);
  // A second restore promotes it only with main's ACL replayed onto it.
  await ok(main, "main", "db", "reset", "--restore-previous");
  assert.deepEqual(await rows(mainUrl, values_), ["seeded"]);
  assert.equal(await aclOf(mainUrl, "app"), aclBefore);
  assert.deepEqual(await rows(delegateUrl, "SELECT 1"), ["1"]);
  assert.deepEqual(await rows(appUrl, "SELECT 1"), ["1"]);
  assert.equal(
    await checksum(withDb(mainUrl, (await lizardtailDatabases(mainUrl))[0])),
    mainSum,
  );

  // Main switched to copy mode: starting main's database retires the reader
  // before any update, and a running shared feature refuses to keep serving
  // the old shared URL.
  const canLogin = async () =>
    (
      await rows(
        withDb(mainUrl, "postgres"),
        "SELECT rolcanlogin FROM pg_roles WHERE rolname = 'lizardtail_readonly'",
      )
    )[0];
  assert.equal(await canLogin(), "t");
  const manifestFile = path.join(main, "lizardtail.project.json");
  const sharedManifest = JSON.parse(await readFile(manifestFile, "utf8"));
  await ok(main, "main", "down");
  await writeFile(
    manifestFile,
    JSON.stringify({
      ...sharedManifest,
      database: { ...sharedManifest.database, features: "copy" },
    }),
  );
  await ok(main, "main", "plan");
  try {
    await ok(main, "main", "db", "migrate");
    assert.equal(await canLogin(), "f");
    await fails(
      /running with database mode "shared-readonly", but main's manifest now gives it "copy"\. Run lizardtail down and lizardtail up/,
      reader,
      "reader",
      "up",
    );
    // A forked feature keeps its private copy: copy mode still backs it the
    // same way, so its up succeeds.
    await ok(feature, "feature", "up");
  } finally {
    git(main, "checkout", "--", "lizardtail.project.json");
  }
  await ok(main, "main", "plan");
  await ok(main, "main", "up");
  assert.equal(await canLogin(), "t");
  await ok(reader, "reader", "up");
  assert.deepEqual(await rows(readerUrl, values_), ["seeded"]);

  // Retention trusts only the ledger: a database merely named like a
  // previous database is never pruned.
  await query(withDb(mainUrl, "postgres"), "CREATE DATABASE app_prev_1");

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
    await restored(mainPlan, mainUrl, path.join(mainPlan.dir, afterFinish[0])),
    await checksum(mainUrl),
  );
  // Retention (keepBackups: 1) also keeps just one ledger-tracked previous
  // database, and leaves the untracked app_prev_1 alone.
  const remaining = await lizardtailDatabases(mainUrl);
  assert.equal(remaining.length, 2);
  assert.equal(remaining[0], "app_prev_1");
  await query(
    withDb(mainUrl, "postgres"),
    "DROP DATABASE app_prev_1 WITH (FORCE)",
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
    "PASS: shared read-only access enforced by privilege (routines, large objects, temp, column and MAINTAIN grants, pg_authid, other databases, hba errors; no plaintext in server or service logs), main refresh drains readers, exec on main suspends and re-validates them, a passing re-validation never disables them, CREATE on public kept for its holders, fork with exact non-ASCII clone, opt-in refuses a broken on-disk hba, restarts main once (marker retried, stopped-container rollback), swap-by-rename reset (delegated grants refused up front; original kept intact with its ACL; fenced new app incl. direct grants; settings incl. a 'default' value and a search_path a migration needs carried over before migrate; failed seed, mid-swap and post-unfence crashes recover; abort keeps the failed attempt with a client write; restore at seeded keeps the fenced replacement and a second restore replays the ACL; extra dump restores like an import), up repairs a running feature's reader, copy-mode main retires it and a running shared feature refuses the stale URL, ledger-only retention of backups and previous databases, unforked, forked and repeated finish",
  );
} catch (error) {
  journeyError = error;
  throw error;
} finally {
  await cleanup();
}
