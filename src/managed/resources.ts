import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import {
  writeFile,
  appendFile,
  readFile,
  rm,
  readdir,
  rename,
  open,
  copyFile,
} from "node:fs/promises";
import path from "node:path";
import { parseEnv } from "node:util";
import {
  S3Client,
  PutBucketCorsCommand,
  ListObjectsV2Command,
} from "@aws-sdk/client-s3";
import { run, json, atomic, exists, registry, type Plan } from "./system.js";
export { redact } from "./system.js";
import {
  READONLY_ROLE,
  scramVerifier,
  setupSql,
  SUSPEND_SQL,
  TERMINATE_SQL,
  HBA_SCRIPT,
  HBA_RESTORE_SCRIPT,
  HBA_CHECK_SQL,
} from "./readonly.js";
export { READONLY_ROLE } from "./readonly.js";
export const docker = (
  p: Plan,
  args: string[],
  input?: string,
  files: { stdinFile?: string; stdoutFile?: string } = {},
) =>
  run("docker", ["--context", p.host.dockerContext, ...args], {
    input,
    timeout: 1800000,
    ...files,
  });
const name = (p: Plan, kind: string) => `lizardtail-${p.id}-${kind}`;
export async function rootless(p: Plan) {
  const data = JSON.parse(
    await docker(p, ["info", "--format", "{{json .SecurityOptions}}"]),
  );
  if (!Array.isArray(data) || !data.some((s: string) => s.includes("rootless")))
    throw Error(
      "Lizardtail requires a rootless Docker context; do not grant agents the rootful Docker socket",
    );
}
async function inspect(p: Plan, kind: string, type = "container") {
  try {
    return JSON.parse(await docker(p, [type, "inspect", name(p, kind)]))[0];
  } catch (e) {
    if (/no such (container|object|volume)/i.test(String(e))) return undefined;
    throw e;
  }
}
function owned(p: Plan, x: any, volume = false) {
  const labels = volume ? x.Labels : x.Config?.Labels;
  if (labels?.["dev.lizardtail.instance"] !== p.id)
    throw Error("Refusing foreign Docker resource");
}
async function provision(
  p: Plan,
  kind: string,
  image: string,
  port: number,
  internal: number,
  env: Record<string, string>,
  args: string[] = [],
) {
  const volumePath =
    kind === "db"
      ? (p.project.database?.volumePath ?? "/var/lib/postgresql/data")
      : "/data";
  let c = await inspect(p, kind);
  if (c) {
    owned(p, c);
    if (c.Config.Image !== image)
      throw Error(`${kind}: image changed; explicit data upgrade required`);
    if (
      !c.Mounts?.some(
        (m: any) => m.Name === name(p, kind) && m.Destination === volumePath,
      )
    )
      throw Error(
        `${kind}: volume mount changed; explicit data upgrade required`,
      );
    if (!c.State.Running) await docker(p, ["start", name(p, kind)]);
    return;
  }
  const v = await inspect(p, kind, "volume");
  if (v) owned(p, v, true);
  else
    await docker(p, [
      "volume",
      "create",
      "--label",
      `dev.lizardtail.instance=${p.id}`,
      name(p, kind),
    ]);
  const envFile = path.join(p.dir, kind + ".env");
  await writeFile(
    envFile,
    Object.entries(env)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n"),
    { mode: 0o600 },
  );
  await docker(p, [
    "run",
    "-d",
    "--name",
    name(p, kind),
    "--label",
    `dev.lizardtail.instance=${p.id}`,
    "--env-file",
    envFile,
    "--publish",
    `127.0.0.1:${port}:${internal}`,
    "--mount",
    `type=volume,src=${name(p, kind)},dst=${volumePath}`,
    image,
    ...args,
  ]);
}
export async function credentials(p: Plan) {
  const file = path.join(p.dir, "credentials.json");
  if (!(await exists(file)))
    await atomic(file, {
      password: randomBytes(24).toString("hex"),
      access: randomBytes(12).toString("hex"),
      secret: randomBytes(24).toString("hex"),
    });
  return json<{ password: string; access: string; secret: string }>(file);
}
export async function values(p: Plan) {
  const result: Record<string, string> = { root: p.root, instance: p.instance };
  for (const [k, v] of Object.entries(p.ports)) result["port." + k] = String(v);
  for (const [k, v] of Object.entries(p.origins)) {
    result["origin." + k] = v;
    result["hostname." + k] = new URL(v).hostname;
  }
  const c = await credentials(p);
  if ((await databaseState(p)) === "shared-readonly") {
    const main = await mainPlan(p);
    const ro = await json<{ password: string }>(
      path.join(main.dir, READONLY_FILE),
    ).catch(() => {
      throw Error(
        "Shared read-only access is not prepared; run lizardtail up or exec first",
      );
    });
    result["database.url"] =
      `postgresql://${READONLY_ROLE}:${ro.password}@127.0.0.1:${main.ports.db}/app`;
    result["database.password"] = ro.password;
    result["database.name"] = "app";
  } else if (p.project.database?.kind === "postgres") {
    result["database.url"] =
      `postgresql://postgres:${c.password}@127.0.0.1:${p.ports.db}/app`;
    result["database.password"] = c.password;
    result["database.name"] = "app";
  } else if (p.project.database) {
    result["database.path"] = path.join(p.dir, "database.sqlite");
    result["database.url"] = "sqlite://" + result["database.path"];
  }
  if (p.project.storage) {
    result["storage.bucket"] = "assets";
    result["storage.accessKey"] = c.access;
    result["storage.secretKey"] = c.secret;
    result["storage.internalEndpoint"] = `http://127.0.0.1:${p.ports.storage}`;
    result["storage.endpoint"] =
      p.origins.storage ?? result["storage.internalEndpoint"];
  }
  return result;
}
async function mainPlan(p: Plan) {
  const r = await registry();
  const source = Object.values(r.instances).find(
    (x) =>
      x.common === p.common &&
      x.project.project === p.project.project &&
      x.instance === "main",
  );
  if (!source)
    throw Error("Register and initialize main before creating feature data");
  return source;
}
/**
 * Start (and for features, initialize) the instance's database. A shared
 * read-only feature instead starts main's database and prepares the read-only
 * role; `fork` forces the private copy through the existing clone path.
 */
export async function startDatabase(p: Plan, options: { fork?: boolean } = {}) {
  if (!p.project.database) return;
  await assertNotFinished(p);
  const db = p.project.database;
  const readyFile = path.join(p.dir, "database.ready");
  if (!options.fork && (await databaseState(p)) === "shared-readonly") {
    const main = await mainPlan(p);
    await assertMainReady(main);
    await startDatabase(main);
    await ensureReadonly(main);
    return;
  }
  if (db.kind === "sqlite") {
    if (!(await exists(readyFile))) {
      let source = db.source ? path.resolve(p.root, db.source) : undefined;
      if (p.instance !== "main") {
        const main = await mainPlan(p);
        if (!(await exists(path.join(main.dir, "database.ready"))))
          throw Error("Main database not initialized");
        source = path.join(main.dir, "database.sqlite");
      }
      if (!source || !(await exists(source)))
        throw Error("SQLite main needs an existing source file");
      await run("python3", [
        "-c",
        "import sqlite3,sys; s=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True); d=sqlite3.connect(sys.argv[2]); s.backup(d); d.close(); s.close()",
        source,
        path.join(p.dir, "database.sqlite"),
      ]);
      await atomic(readyFile, { at: new Date().toISOString(), source });
    }
    return;
  }
  await rootless(p);
  const c = await credentials(p);
  await provision(p, "db", db.image!, p.ports.db, 5432, {
    POSTGRES_PASSWORD: c.password,
    POSTGRES_DB: "app",
  });
  for (let i = 0; ; i++) {
    try {
      await docker(p, [
        "exec",
        name(p, "db"),
        // TCP, not the socket: the image's init-time server listens only on the socket.
        "pg_isready",
        "-h",
        "127.0.0.1",
        "-U",
        "postgres",
        "-d",
        "app",
      ]);
      break;
    } catch (e) {
      if (i === 59) throw e;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  if (!(await exists(readyFile)) && p.instance !== "main") {
    const main = await mainPlan(p);
    await assertMainReady(main);
    await startDatabase(main);
    const clone = path.join(p.dir, `clone-${Date.now()}.sql`);
    await dumpToFile(main, clone);
    try {
      await restoreFile(p, clone);
    } finally {
      await rm(clone, { force: true });
    }
    await atomic(readyFile, { at: new Date().toISOString(), source: main.id });
  }
}
export const RESET_FILE = "reset.json";
async function assertMainReady(main: Plan) {
  if (!(await exists(path.join(main.dir, "database.ready"))))
    throw Error("Import or initialize main first");
  if (await exists(path.join(main.dir, RESET_FILE)))
    throw Error(
      "Main's last db reset did not complete; rerun lizardtail db reset --instance main or restore its backup",
    );
}
/** Finished features never get resources again; use a new instance for new work. */
export async function assertNotFinished(p: Plan) {
  if (p.instance === "main") return;
  const finished = await json<{ stage?: string }>(
    path.join(p.dir, "finish.json"),
    {},
  );
  if (finished.stage === "cleaned")
    throw Error("Instance was finished; create a new --instance for new work");
}
const TRAILER_BEGIN =
  "-- Lizardtail: restore app's database ACL from before the reset fence";
const TRAILER_END = "-- Lizardtail backup complete";
/**
 * Fail unless `file` is a complete plain pg_dump: it starts as one and its
 * completion footer is the end of the file (followed only by the matching
 * `\unrestrict` key that pg_dump 17.6+/16.10+ writes), so a truncated file
 * whose data merely contains the footer text is refused.
 */
export async function assertCompleteDump(file: string) {
  const fh = await open(file, "r");
  try {
    const { size } = await fh.stat();
    if (!size) throw Error(`Empty dump: ${file}`);
    const head = Buffer.alloc(Math.min(size, 4096));
    await fh.read(head, 0, head.length, 0);
    const tail = Buffer.alloc(Math.min(size, 65536));
    await fh.read(tail, 0, tail.length, size - tail.length);
    const headText = head.toString("utf8");
    let end = tail.toString("utf8").trimEnd();
    // A reset backup ends with Lizardtail's own block after pg_dump's footer.
    if (end.endsWith(TRAILER_END)) {
      const start = end.lastIndexOf(`\n${TRAILER_BEGIN}\n`);
      if (start < 0) throw Error(`Incomplete or non-pg_dump file: ${file}`);
      end = end.slice(0, start).trimEnd();
    }
    const key = /^\\restrict (\S+)$/m.exec(headText)?.[1];
    if (key) {
      const unrestrict = `\n\\unrestrict ${key}`;
      if (!end.endsWith(unrestrict))
        throw Error(`Incomplete or non-pg_dump file: ${file}`);
      end = end.slice(0, -unrestrict.length).trimEnd();
    }
    if (
      !headText.includes("-- PostgreSQL database dump") ||
      !end.endsWith("\n--\n-- PostgreSQL database dump complete\n--")
    )
      throw Error(`Incomplete or non-pg_dump file: ${file}`);
  } finally {
    await fh.close();
  }
}
/**
 * Stream pg_dump bytes to a private, uniquely named temporary file, check it is
 * complete, then publish it atomically at `file`.
 */
export async function dumpToFile(
  p: Plan,
  file: string,
  command = [
    "exec",
    name(p, "db"),
    "pg_dump",
    "-U",
    "postgres",
    "-d",
    "app",
    "--no-owner",
    "--no-acl",
  ],
  trailer?: string,
) {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await docker(p, command, undefined, { stdoutFile: tmp });
    await assertCompleteDump(tmp);
    if (trailer) {
      await appendFile(tmp, `\n${TRAILER_BEGIN}\n${trailer}${TRAILER_END}\n`);
      await assertCompleteDump(tmp);
    }
    await rename(tmp, file);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
  return file;
}
/** Replace `database` in the instance's container with the contents of a dump file. */
export async function restoreFile(p: Plan, file: string, database = "app") {
  await docker(p, [
    "exec",
    name(p, "db"),
    "dropdb",
    "-U",
    "postgres",
    "--if-exists",
    database,
  ]);
  await docker(p, [
    "exec",
    name(p, "db"),
    "createdb",
    "-U",
    "postgres",
    database,
  ]);
  await docker(
    p,
    [
      "exec",
      "-i",
      name(p, "db"),
      "psql",
      "-X",
      "-q",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "postgres",
      "-d",
      database,
    ],
    undefined,
    { stdinFile: file },
  );
}
/** Full-fidelity dump of main's `app` for recovery: ownership, ACLs and database-level settings. */
export const backupCommand = (p: Plan) => [
  "exec",
  name(p, "db"),
  "pg_dump",
  "-U",
  "postgres",
  "-d",
  "app",
  "--create",
];
// Restores a `--create` dump into a private, throwaway cluster inside the
// instance's container (unix socket in a fresh mktemp directory, no TCP port),
// with the source cluster's roles but not their passwords, then runs $1 there.
// Main's own cluster never gets a scratch database; the cluster is always removed.
const TEMP_CLUSTER_SCRIPT = `set -eu
d=$(mktemp -d /tmp/lizardtail-verify.XXXXXX)
cleanup() { pg_ctl -D "$d/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$d"; }
trap cleanup EXIT
initdb -D "$d/data" -U postgres --auth=trust >/dev/null
pg_ctl -D "$d/data" -o "-c listen_addresses= -k $d" -w -l "$d/log" start >/dev/null
pg_dumpall -U postgres --roles-only --no-role-passwords | psql -X -q -h "$d" -U postgres -d postgres >/dev/null 2>&1 || true
psql -X -q -v ON_ERROR_STOP=1 -h "$d" -U postgres -d postgres >/dev/null
psql -X -At -v ON_ERROR_STOP=1 -h "$d" -U postgres -d app -c "$1"`;
/** Restore a `--create` backup into a throwaway cluster and return `sql`'s output there. */
export async function queryDump(p: Plan, file: string, sql = "SELECT 1") {
  await assertCompleteDump(file);
  return docker(
    p,
    [
      "exec",
      "-i",
      "-u",
      "postgres",
      name(p, "db"),
      "sh",
      "-c",
      TEMP_CLUSTER_SCRIPT,
      "sh",
      sql,
    ],
    undefined,
    { stdinFile: file },
  );
}
/** Prove a backup restores cleanly before relying on it. */
export async function verifyRestorable(p: Plan, file: string) {
  await queryDump(p, file);
}
export async function markDatabase(p: Plan) {
  if (p.project.database)
    await atomic(path.join(p.dir, "database.ready"), {
      at: new Date().toISOString(),
    });
}
export async function importDatabase(p: Plan, file: string, key: string) {
  if (p.instance !== "main" || p.project.database?.kind !== "postgres")
    throw Error("Import is only allowed into an uninitialized PostgreSQL main");
  if (await exists(path.join(p.dir, "database.ready")))
    throw Error("Main already initialized; refusing replacement");
  await startDatabase(p);
  const env = parseEnv(await readFile(file, "utf8"));
  if (!env[key]) throw Error(`Missing ${key}`);
  const url = new URL(env[key]);
  if (!["postgres:", "postgresql:"].includes(url.protocol))
    throw Error("Expected PostgreSQL URL");
  const remoteFile = path.join(p.dir, "import.env");
  const caFile = `/tmp/lizardtail-import-${p.id}.crt`;
  const sourceCA = url.searchParams.get("sslrootcert");
  await docker(p, [
    "cp",
    sourceCA && sourceCA !== "system"
      ? path.resolve(path.dirname(file), sourceCA)
      : "/etc/ssl/certs/ca-certificates.crt",
    `${name(p, "db")}:${caFile}`,
  ]);
  await writeFile(
    remoteFile,
    Object.entries({
      PGHOST: url.hostname.endsWith(".neon.tech")
        ? url.hostname.replace("-pooler.", ".")
        : url.hostname,
      PGPORT: url.port || "5432",
      PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
      PGUSER: decodeURIComponent(url.username),
      PGPASSWORD: decodeURIComponent(url.password),
      PGSSLMODE: url.searchParams.get("sslmode") ?? "require",
      PGSSLROOTCERT: caFile,
    })
      .map(([k, v]) => {
        if (/[\r\n]/.test(v)) throw Error("Invalid connection value");
        return `${k}=${v}`;
      })
      .join("\n"),
    { mode: 0o600 },
  );
  try {
    const dump = await dumpToFile(p, path.join(p.dir, "import.sql"), [
      "exec",
      "--env-file",
      remoteFile,
      name(p, "db"),
      "pg_dump",
      "--no-owner",
      "--no-acl",
    ]);
    await restoreFile(p, dump);
    await markDatabase(p);
  } finally {
    await rm(remoteFile, { force: true });
    await docker(p, ["exec", name(p, "db"), "rm", "-f", caFile]);
  }
}
export async function importDump(p: Plan, file: string) {
  if (p.instance !== "main" || p.project.database?.kind !== "postgres")
    throw Error("Dump import requires PostgreSQL main");
  if (await exists(path.join(p.dir, "database.ready")))
    throw Error("Main already initialized; refusing replacement");
  await assertCompleteDump(file).catch(() => {
    throw Error("Expected a complete plain SQL pg_dump file");
  });
  await startDatabase(p);
  const copy = path.join(p.dir, "import.sql");
  await copyFile(file, copy + ".tmp");
  await rename(copy + ".tmp", copy);
  await restoreFile(p, copy);
  await markDatabase(p);
}
const READONLY_FILE = "readonly.json";
/** Every shared read-only password in Lizardtail's private state, for redaction. */
export async function sharedSecrets() {
  const secrets: string[] = [];
  for (const p of Object.values((await registry()).instances))
    if (p.instance === "main") {
      const ro = await json<{ password?: string }>(
        path.join(p.dir, READONLY_FILE),
        {},
      ).catch(() => ({}) as { password?: string });
      if (ro.password) secrets.push(ro.password);
    }
  return secrets;
}
export type DatabaseState = "main" | "copy" | "shared-readonly" | "forked";
export const sharedReadonly = (p: Plan) =>
  p.project.database?.kind === "postgres" &&
  p.project.database.features === "shared-readonly";
/**
 * How an instance's DATABASE_URL is backed. The registered main's manifest
 * decides the mode (a feature worktree may predate the option); a feature that
 * already has a private copy (`database.ready`) keeps it.
 */
export async function databaseState(
  p: Plan,
): Promise<DatabaseState | undefined> {
  if (!p.project.database) return undefined;
  if (p.instance === "main") return "main";
  const main = await mainPlan(p).catch(() => undefined);
  const shared = main ? sharedReadonly(main) : sharedReadonly(p);
  if (await exists(path.join(p.dir, "database.ready")))
    return shared ? "forked" : "copy";
  return shared ? "shared-readonly" : "copy";
}
export async function psql(p: Plan, sql: string, database = "app") {
  return docker(
    p,
    [
      "exec",
      "-i",
      name(p, "db"),
      "psql",
      "-X",
      "-q",
      "-At",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "postgres",
      "-d",
      database,
    ],
    sql,
  );
}
const container = (p: Plan) => name(p, "db");
/**
 * Replace Lizardtail's pg_hba block atomically, reload, and check the rules the
 * server parsed. Returns a function that puts the previous file back; it is
 * also called here when the check fails.
 */
async function applyHba(main: Plan) {
  const hba = (await psql(main, "SHOW hba_file", "postgres")).trim();
  const restore = async () => {
    await docker(main, [
      "exec",
      "-u",
      "postgres",
      container(main),
      "sh",
      "-c",
      HBA_RESTORE_SCRIPT,
      "sh",
      hba,
    ]);
    await psql(main, "SELECT pg_reload_conf()", "postgres");
  };
  await docker(main, [
    "exec",
    "-u",
    "postgres",
    container(main),
    "sh",
    "-c",
    HBA_SCRIPT,
    "sh",
    hba,
  ]);
  try {
    await psql(main, "SELECT pg_reload_conf()", "postgres");
    await psql(main, HBA_CHECK_SQL, "postgres");
  } catch (e) {
    await restore().catch(() => {});
    throw e;
  }
  return restore;
}
// Connects as the read-only login over TCP inside main's container; the
// password travels on stdin, never in arguments or the environment of docker.
const PROBE_SCRIPT = `IFS= read -r PGPASSWORD; export PGPASSWORD
exec psql -X -At -h 127.0.0.1 -U ${READONLY_ROLE} -d "$1" -c "SELECT 1"`;
/** The loaded rules, not just the file: the reader reaches `app` and is rejected elsewhere. */
async function probeReadonly(main: Plan, password: string) {
  const probe = (database: string) =>
    docker(
      main,
      ["exec", "-i", container(main), "sh", "-c", PROBE_SCRIPT, "sh", database],
      password + "\n",
    )
      .then((out) => ({ ok: true, out }))
      .catch((e) => ({ ok: false, out: String(e) }));
  const allowed = await probe("app");
  if (!allowed.ok || allowed.out.trim() !== "1")
    throw Error(
      `Shared read-only login cannot reach main's app database: ${allowed.out}`,
    );
  const denied = await probe("postgres");
  if (denied.ok || !/pg_hba\.conf rejects connection/.test(denied.out))
    throw Error(
      `pg_hba.conf does not reject the shared read-only login outside app: ${denied.out}`,
    );
}
/**
 * Create or re-validate main's read-only login and enable it only if every
 * check passes: the hba rules as parsed, the privilege contract in one
 * transaction, then real allowed and denied connections. The password stays
 * in main's private state; the server only receives a SCRAM verifier. On
 * failure the login is disabled, its sessions end and the hba file is restored.
 */
export async function ensureReadonly(main: Plan) {
  if (main.instance !== "main" || !sharedReadonly(main))
    throw Error(
      'Shared read-only access requires main\'s manifest to set database.features "shared-readonly"',
    );
  await psql(main, SUSPEND_SQL, "postgres");
  let restoreHba: (() => Promise<void>) | undefined;
  try {
    restoreHba = await applyHba(main);
    const file = path.join(main.dir, READONLY_FILE);
    if (!(await exists(file)))
      await atomic(file, { password: randomBytes(24).toString("hex") });
    const { password } = await json<{ password: string }>(file);
    await psql(main, setupSql(scramVerifier(password)));
    try {
      await probeReadonly(main, password);
    } catch (e) {
      await restoreHba().catch(() => {});
      throw e;
    }
  } catch (e) {
    await psql(main, SUSPEND_SQL + TERMINATE_SQL, "postgres").catch(() => {});
    throw e;
  }
}
/** Terminate matching client sessions until none remain (they may take a moment to exit). */
async function drain(main: Plan, where: string, what: string) {
  for (let i = 0; ; i++) {
    const left = Number(
      (
        await psql(
          main,
          `SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity
  WHERE backend_type = 'client backend' AND pid <> pg_backend_pid() AND (${where});
SELECT count(*) FROM pg_stat_activity
  WHERE backend_type = 'client backend' AND pid <> pg_backend_pid() AND (${where});
`,
          "postgres",
        )
      )
        .trim()
        .split("\n")
        .at(-1),
    );
    if (!left) return;
    if (i === 60) throw Error(`${what} did not exit; main was not changed`);
    await new Promise((r) => setTimeout(r, 250));
  }
}
/**
 * Disable new read-only logins and wait until existing ones are gone, before
 * main changes underneath them. The next successful re-validation enables it.
 */
export async function suspendReadonly(main: Plan) {
  await psql(main, SUSPEND_SQL, "postgres");
  await drain(
    main,
    `usename = '${READONLY_ROLE}'`,
    "Shared read-only sessions",
  );
}
/** Main's `app` ACL (and owner) before a reset fences it, to restore exactly. */
export async function databaseAccess(main: Plan) {
  const [acl, owner] = (
    await psql(
      main,
      "SELECT coalesce(datacl, acldefault('d', datdba))::text, pg_get_userbyid(datdba) FROM pg_database WHERE datname = 'app'",
      "postgres",
    )
  )
    .trim()
    .split("|");
  return { acl: acl || null, owner: owner || null };
}
const who = (grantee: string) =>
  `CASE WHEN ${grantee} = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(${grantee})) END`;
const literal = (s: string) => `'${s.replace(/'/g, "''")}'`;
/**
 * Fence main's app database: no read-only logins, CONNECT revoked from every
 * non-superuser grantee (PUBLIC and direct grants), and no remaining client
 * sessions. Lizardtail's superuser (dump, migrate, seed) passes; main's own
 * services are stopped by the caller. Fails closed if any non-superuser could
 * still connect (e.g. a grant made by another grantor).
 */
export async function fenceDatabase(main: Plan) {
  await psql(
    main,
    `${SUSPEND_SQL}DO $$ DECLARE x record; BEGIN
  FOR x IN SELECT DISTINCT a.grantee FROM pg_database d,
             aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
           WHERE d.datname = 'app' AND a.privilege_type = 'CONNECT'
             AND NOT coalesce((SELECT rolsuper FROM pg_roles WHERE oid = a.grantee), false) LOOP
    EXECUTE format('REVOKE CONNECT ON DATABASE app FROM %s', ${who("x.grantee")});
  END LOOP;
  IF EXISTS (SELECT FROM pg_database WHERE datname = 'app')
     AND EXISTS (SELECT FROM pg_roles WHERE NOT rolsuper
                 AND has_database_privilege(oid, 'app', 'CONNECT')) THEN
    RAISE EXCEPTION 'A non-superuser role can still connect to app; refusing to reset';
  END IF;
END $$;
`,
    "postgres",
  );
  await drain(
    main,
    `datname = 'app' OR usename = '${READONLY_ROLE}'`,
    "Sessions on main's database",
  );
}
/**
 * Replace main's database with an empty one that stays fenced: it is created
 * with connections disallowed, loses PUBLIC's CONNECT, and only then accepts
 * (superuser) connections for migrate and seed. Callers stop main's apps first.
 */
export async function recreateDatabase(p: Plan, owner?: string | null) {
  const db = p.project.database;
  if (!db) throw Error("No database");
  if (db.kind === "sqlite") {
    await writeFile(path.join(p.dir, "database.sqlite"), "", { mode: 0o600 });
    return;
  }
  await fenceDatabase(p);
  const force =
    Number((await psql(p, "SHOW server_version_num", "postgres")).trim()) >=
    130000
      ? " WITH (FORCE)"
      : "";
  const ownerClause = owner
    ? ` OWNER ${(await psql(p, `SELECT quote_ident(${literal(owner)})`, "postgres")).trim()}`
    : "";
  await psql(
    p,
    `DROP DATABASE IF EXISTS app${force};
CREATE DATABASE app${ownerClause} ALLOW_CONNECTIONS false;
REVOKE CONNECT ON DATABASE app FROM PUBLIC;
ALTER DATABASE app ALLOW_CONNECTIONS true;
`,
    "postgres",
  );
}
/** Lift the reset fence: restore main's journaled database ACL exactly (default ACL if unknown). */
export async function unfenceDatabase(p: Plan, acl?: string | null) {
  if (p.project.database?.kind !== "postgres") return;
  await psql(p, restoreAclSql(acl), "postgres");
}
/** Set app's database ACL to exactly `acl` (aclitem[] text; the default ACL if null). */
export const restoreAclSql = (acl?: string | null) =>
  `DO $$ DECLARE x record; orig aclitem[]; BEGIN
  SELECT coalesce(${acl ? `${literal(acl)}::aclitem[]` : "NULL"}, acldefault('d', datdba)) INTO orig
    FROM pg_database WHERE datname = 'app';
  FOR x IN SELECT DISTINCT a.grantee FROM pg_database d,
             aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
           WHERE d.datname = 'app' LOOP
    EXECUTE format('REVOKE ALL ON DATABASE app FROM %s', ${who("x.grantee")});
  END LOOP;
  FOR x IN SELECT * FROM aclexplode(orig) LOOP
    EXECUTE format('GRANT %s ON DATABASE app TO %s%s', x.privilege_type, ${who("x.grantee")},
                   CASE WHEN x.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END);
  END LOOP;
END $$;
`;
export const BACKUP = /^backup-(\d+)\.(sql|sqlite)$/;
/** Keep the newest `keep` automatic backups; never touches import.sql or other files. */
export async function pruneBackups(dir: string, keep: number) {
  const backups = (await readdir(dir))
    .map((f) => ({ f, m: BACKUP.exec(f) }))
    .filter((x) => x.m)
    .sort((a, b) => Number(b.m![1]) - Number(a.m![1]));
  const removed = backups.slice(keep).map((x) => x.f);
  for (const f of removed) await rm(path.join(dir, f));
  return removed;
}
/**
 * Retention is opt-in: without `database.keepBackups` nothing is pruned. While
 * a main reset is pending, nothing is pruned either, so its pre-reset backup
 * stays pinned.
 */
export async function applyRetention(p: Plan) {
  const keep = p.project.database?.keepBackups;
  if (keep === undefined || (await exists(path.join(p.dir, RESET_FILE))))
    return [];
  return pruneBackups(p.dir, keep);
}
/** Write a private, complete backup of main's database, then apply retention. */
export async function backupDatabase(
  p: Plan,
  options: {
    verify?: boolean;
    retention?: boolean;
    /**
     * The database ACL from before a reset fence: the backup then ends with a
     * block restoring it, so the fence's revocations are not what it keeps.
     */
    acl?: string | null;
  } = {},
) {
  const db = p.project.database;
  if (!db) return undefined;
  let file: string;
  if (db.kind === "postgres") {
    file = await dumpToFile(
      p,
      path.join(p.dir, `backup-${Date.now()}.sql`),
      backupCommand(p),
      options.acl ? restoreAclSql(options.acl) : undefined,
    );
    if (options.verify) await verifyRestorable(p, file);
  } else {
    file = path.join(p.dir, `backup-${Date.now()}.sqlite`);
    const tmp = `${file}.${process.pid}.tmp`;
    await run("python3", [
      "-c",
      "import sqlite3,sys; s=sqlite3.connect(sys.argv[1]);d=sqlite3.connect(sys.argv[2]);s.backup(d);d.execute('PRAGMA integrity_check');d.close();s.close()",
      path.join(p.dir, "database.sqlite"),
      tmp,
    ]);
    await rename(tmp, file);
  }
  if (options.retention !== false) await applyRetention(p);
  return file;
}
export async function storageClient(p: Plan) {
  const c = await credentials(p);
  return new S3Client({
    endpoint: `http://127.0.0.1:${p.ports.storage}`,
    region: "us-east-1",
    forcePathStyle: true,
    requestChecksumCalculation: "WHEN_REQUIRED",
    credentials: { accessKeyId: c.access, secretAccessKey: c.secret },
  });
}
export async function startStorage(p: Plan) {
  if (!p.project.storage) return;
  await assertNotFinished(p);
  await rootless(p);
  const c = await credentials(p);
  await provision(
    p,
    "storage",
    p.project.storage.image,
    p.ports.storage,
    8333,
    {
      AWS_ACCESS_KEY_ID: c.access,
      AWS_SECRET_ACCESS_KEY: c.secret,
      S3_BUCKET: "assets",
    },
    ["mini", "-dir=/data"],
  );
  const client = await storageClient(p);
  for (let i = 0; ; i++) {
    try {
      await client.send(
        new ListObjectsV2Command({ Bucket: "assets", MaxKeys: 1 }),
      );
      break;
    } catch (e) {
      if (i === 59) throw e;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  await client.send(
    new PutBucketCorsCommand({
      Bucket: "assets",
      CORSConfiguration: {
        CORSRules: [
          {
            AllowedOrigins: Object.entries(p.origins)
              .filter(([k]) => k !== "storage")
              .map(([, v]) => v),
            AllowedMethods: ["GET", "HEAD", "PUT", "POST", "DELETE"],
            AllowedHeaders: ["*"],
            ExposeHeaders: ["ETag"],
            MaxAgeSeconds: 300,
          },
        ],
      },
    }),
  );
  // Independent stores: clone objects through SDK streams so no shared write path exists.
  if (
    p.instance !== "main" &&
    !(await exists(path.join(p.dir, "storage.ready")))
  ) {
    const main = await mainPlan(p);
    await startStorage(main);
    const source = await storageClient(main);
    const { GetObjectCommand, PutObjectCommand } =
      await import("@aws-sdk/client-s3");
    let token: string | undefined;
    do {
      const page = await source.send(
        new ListObjectsV2Command({
          Bucket: "assets",
          ContinuationToken: token,
        }),
      );
      for (const o of page.Contents ?? []) {
        if (!o.Key) continue;
        const obj = await source.send(
          new GetObjectCommand({ Bucket: "assets", Key: o.Key }),
        );
        await client.send(
          new PutObjectCommand({
            Bucket: "assets",
            Key: o.Key,
            Body: obj.Body as Readable,
            ContentLength: obj.ContentLength,
            ContentType: obj.ContentType,
            CacheControl: obj.CacheControl,
            ContentDisposition: obj.ContentDisposition,
            Metadata: obj.Metadata,
          }),
        );
      }
      token = page.NextContinuationToken;
    } while (token);
    source.destroy();
  }
  await atomic(path.join(p.dir, "storage.ready"), {
    at: new Date().toISOString(),
  });
  client.destroy();
}
export async function stopResources(p: Plan, destroy = false) {
  for (const kind of ["storage", "db"]) {
    if (
      (kind === "db" && p.project.database?.kind !== "postgres") ||
      (kind === "storage" && !p.project.storage)
    )
      continue;
    const c = await inspect(p, kind);
    if (c) {
      owned(p, c);
      await docker(p, ["stop", "--time", "10", name(p, kind)]);
      if (destroy) await docker(p, ["rm", name(p, kind)]);
    }
    if (destroy) {
      const v = await inspect(p, kind, "volume");
      if (v) {
        owned(p, v, true);
        await docker(p, ["volume", "rm", name(p, kind)]);
      }
    }
  }
  if (destroy && p.project.database?.kind === "sqlite")
    await rm(path.join(p.dir, "database.sqlite"), { force: true });
}
