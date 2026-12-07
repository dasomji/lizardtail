import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import {
  writeFile,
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
import {
  run,
  json,
  atomic,
  durable,
  exists,
  registry,
  rememberSecrets,
  type Plan,
} from "./system.js";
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
  ENABLE_SQL,
  CONFIG_ERRORS_SQL,
  READER_CHECK_SQL,
  READER_ENABLED_SQL,
  applyHbaPolicy,
  assertProbes,
  ensureReader,
  type HbaOps,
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
  await waitReady(p);
  // Main left shared mode: retire the reader before anything updates main.
  if (p.instance === "main") await retireReadonly(p);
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
async function waitReady(p: Plan) {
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
      return;
    } catch (e) {
      if (i === 119) throw e;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}
export const RESET_FILE = "reset.json";
export const RESET_PENDING =
  "Main's last db reset did not complete; rerun lizardtail db reset --instance main to resume it, or add --restore-previous to put main's previous database back";
async function assertMainReady(main: Plan) {
  if (!(await exists(path.join(main.dir, "database.ready"))))
    throw Error("Import or initialize main first");
  if (await exists(path.join(main.dir, RESET_FILE))) throw Error(RESET_PENDING);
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
/**
 * Fail unless `file` is a complete plain pg_dump: it starts as one and its
 * completion footer is the end of the file (followed only by the matching
 * `\unrestrict` key that pg_dump 17.6+/16.10+ writes), so a truncated file
 * whose data merely contains the footer text is refused. CRLF line ends are
 * accepted for the check only; the file's bytes are never changed.
 */
export async function assertCompleteDump(file: string) {
  const fh = await open(file, "r");
  try {
    const { size } = await fh.stat();
    if (!size) throw Error(`Empty dump: ${file}`);
    const head = Buffer.alloc(Math.min(size, 4096));
    await fh.read(head, 0, head.length, 0);
    const tail = Buffer.alloc(Math.min(size, 4096));
    await fh.read(tail, 0, tail.length, size - tail.length);
    const headText = head.toString("utf8").replace(/\r\n/g, "\n");
    let end = tail.toString("utf8").replace(/\r\n/g, "\n").trimEnd();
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
    // `db import` restores into an existing `app`; a dump that creates or
    // switches databases would run outside it.
    if (/^(CREATE DATABASE |\\connect )/m.test(headText))
      throw Error(
        `${file} was made with pg_dump --create; dump without --create (plain format) to import it`,
      );
  } finally {
    await fh.close();
  }
}
/** Plain dump of `database` without owners or ACLs: what clones, backups and imports use. */
export const dumpCommand = (p: Plan, database = "app") => [
  "exec",
  name(p, "db"),
  "pg_dump",
  "-U",
  "postgres",
  "-d",
  database,
  "--no-owner",
  "--no-acl",
];
/**
 * Stream pg_dump bytes to a private, uniquely named temporary file, check it is
 * complete, then publish it atomically at `file`.
 */
export async function dumpToFile(
  p: Plan,
  file: string,
  command = dumpCommand(p),
) {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await docker(p, command, undefined, { stdoutFile: tmp });
    await assertCompleteDump(tmp);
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
export async function markDatabase(p: Plan) {
  if (p.project.database)
    await atomic(path.join(p.dir, "database.ready"), {
      at: new Date().toISOString(),
    });
}
export async function importDatabase(p: Plan, file: string, key: string) {
  if (p.instance !== "main" || p.project.database?.kind !== "postgres")
    throw Error("Import is only allowed into an uninitialized PostgreSQL main");
  if (await exists(path.join(p.dir, RESET_FILE))) throw Error(RESET_PENDING);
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
  if (await exists(path.join(p.dir, RESET_FILE))) throw Error(RESET_PENDING);
  if (await exists(path.join(p.dir, "database.ready")))
    throw Error("Main already initialized; refusing replacement");
  await assertCompleteDump(file).catch((e) => {
    throw Error(
      `Expected a complete plain SQL pg_dump file: ${e instanceof Error ? e.message : String(e)}`,
    );
  });
  await startDatabase(p);
  const copy = path.join(p.dir, "import.sql");
  await copyFile(file, copy + ".tmp");
  await rename(copy + ".tmp", copy);
  await restoreFile(p, copy);
  await markDatabase(p);
}
const READONLY_FILE = "readonly.json";
/** Read-only passwords for this instance's main (or all mains when omitted). */
export async function sharedSecrets(instance?: Plan) {
  const secrets: string[] = [];
  const candidates = instance
    ? [
        instance.instance === "main"
          ? instance
          : await mainPlan(instance).catch(() => instance),
      ]
    : Object.values((await registry()).instances);
  for (const p of candidates)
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
/**
 * What backs DATABASE_URL: main's own database, main's database through the
 * shared read-only login, or the instance's private copy. `copy` and `forked`
 * differ only in how the copy came about, not in what the URL reaches.
 */
export const databaseBacking = (state: DatabaseState) =>
  state === "main"
    ? "main"
    : state === "shared-readonly"
      ? "shared"
      : "private";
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
const HBA_PENDING_FILE = "hba-restart.json";
/**
 * The real steps behind applyHbaPolicy (readonly.ts) for main's container.
 * The file is changed only through HBA_SCRIPT and HBA_RESTORE_SCRIPT, which
 * replace it by rename; with the server stopped, the restore runs in a
 * throwaway container of the same image on the same volumes.
 */
async function hbaOps(main: Plan): Promise<HbaOps> {
  const hba = (await psql(main, "SHOW hba_file", "postgres")).trim();
  const marker = path.join(main.dir, HBA_PENDING_FILE);
  const script = (body: string) =>
    docker(main, [
      "exec",
      "-u",
      "postgres",
      container(main),
      "sh",
      "-c",
      body,
      "sh",
      hba,
    ]);
  const reload = async () =>
    void (await psql(main, "SELECT pg_reload_conf()", "postgres"));
  return {
    configErrors: async () =>
      (await psql(main, CONFIG_ERRORS_SQL, "postgres"))
        .trim()
        .split("\n")
        .filter(Boolean),
    pending: () => exists(marker),
    mark: () => durable(marker, { at: new Date().toISOString(), hba }),
    unmark: () => durable(marker, null),
    write: async () => (await script(HBA_SCRIPT)).trim() === "changed",
    check: async () => void (await psql(main, HBA_CHECK_SQL, "postgres")),
    // The image stops PostgreSQL with a fast shutdown; afterwards the loaded
    // hba policy is exactly the file, not whatever a reload accepted.
    restart: async () => {
      await docker(main, ["restart", "-t", "60", container(main)]);
      await waitReady(main);
    },
    reload,
    suspend: () => suspendReadonly(main),
    restore: async () => {
      await script(HBA_RESTORE_SCRIPT);
      await reload();
    },
    restoreStopped: () => restoreHbaStopped(main, hba),
  };
}
/**
 * Put main's previous hba file back while its server is stopped (it is
 * stopped first if it is still up), then start it and wait until it is ready.
 */
export async function restoreHbaStopped(main: Plan, hba: string) {
  await docker(main, ["stop", "-t", "60", container(main)]);
  await docker(main, [
    "run",
    "--rm",
    "--network",
    "none",
    "--label",
    `dev.lizardtail.instance=${main.id}`,
    "--volumes-from",
    container(main),
    "--entrypoint",
    "sh",
    main.project.database!.image!,
    "-c",
    HBA_RESTORE_SCRIPT,
    "sh",
    hba,
  ]);
  await docker(main, ["start", container(main)]);
  await waitReady(main);
}
// Connects as the read-only login over TCP inside main's container; the
// password travels on stdin, never in arguments or the environment of docker.
const PROBE_SCRIPT = `IFS= read -r PGPASSWORD; export PGPASSWORD
exec psql -X -At -h 127.0.0.1 -U ${READONLY_ROLE} -d "$1" -c "SELECT 1"`;
/**
 * Prove the loaded hba policy and the verifier while the role is still
 * NOLOGIN: into `app` the server must authenticate the password and only then
 * refuse the login (and reject a wrong password, so it is not `trust`);
 * anywhere else pg_hba.conf must reject it before auth.
 */
async function probeReadonly(main: Plan, password: string) {
  const probe = (database: string, secret = password) =>
    docker(
      main,
      ["exec", "-i", container(main), "sh", "-c", PROBE_SCRIPT, "sh", database],
      secret + "\n",
    ).then(
      (out) => `connected: ${out}`,
      (e) => String(e),
    );
  return {
    allowed: await probe("app"),
    wrong: await probe("app", randomBytes(24).toString("hex")),
    denied: await probe("postgres"),
  };
}
/**
 * Create or re-validate main's read-only login. An enabled login that passes
 * every check (contract, on-disk hba rules, real connections) is left as it
 * is, so other shared features keep connecting (ensureReader). Otherwise it is
 * disabled first and enabled only after every check passed: the hba file as
 * the server parses it (before a restart when the block is new or changed;
 * see applyHbaPolicy), the privilege contract (one transaction, still
 * NOLOGIN), real connections against the loaded policy, and the contract
 * again in the transaction that finally sets LOGIN. The password stays in
 * main's private state; the server only receives a SCRAM verifier. On
 * failure the login is disabled and its sessions drained first, then the
 * previous hba file is restored.
 */
export async function ensureReadonly(main: Plan) {
  if (main.instance !== "main" || !sharedReadonly(main))
    throw Error(
      'Shared read-only access requires main\'s manifest to set database.features "shared-readonly"',
    );
  const file = path.join(main.dir, READONLY_FILE);
  const password = async () => {
    if (!(await exists(file)))
      await atomic(file, { password: randomBytes(24).toString("hex") });
    const { password } = await json<{ password: string }>(file);
    rememberSecrets([password]);
    return password;
  };
  const ops = await hbaOps(main);
  await ensureReader(
    {
      enabled: async () =>
        (await exists(file)) &&
        (await psql(main, READER_ENABLED_SQL, "postgres")).trim() === "t",
      pending: ops.pending,
      configErrors: ops.configErrors,
      validate: async () => void (await psql(main, READER_CHECK_SQL)),
      probe: async () => probeReadonly(main, await password()),
    },
    async () => {
      await psql(main, SUSPEND_SQL, "postgres");
      await applyHbaPolicy(ops, async () => {
        await psql(main, HBA_CHECK_SQL, "postgres");
        const secret = await password();
        await psql(main, setupSql(scramVerifier(secret)));
        assertProbes(await probeReadonly(main, secret));
        await psql(main, ENABLE_SQL);
      });
    },
  );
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
/** Main left shared mode: a login Lizardtail managed before stays disabled. */
export async function retireReadonly(main: Plan) {
  if (
    main.project.database?.kind === "postgres" &&
    !sharedReadonly(main) &&
    (await exists(path.join(main.dir, READONLY_FILE)))
  )
    await suspendReadonly(main);
}
/** Main's quiet state for a reset: shared login off and no client session on `app`. */
export async function quiesceDatabase(main: Plan) {
  await psql(main, SUSPEND_SQL, "postgres");
  await drain(
    main,
    `datname = 'app' OR usename = '${READONLY_ROLE}'`,
    "Sessions on main's database",
  );
}
const literal = (s: string) => `'${s.replace(/'/g, "''")}'`;
const who = (grantee: string) =>
  `CASE WHEN ${grantee} = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(${grantee})) END`;
export interface DatabaseShape {
  owner: string;
  encoding: string;
  collate: string;
  ctype: string;
}
export type Catalog = Record<string, { oid: number; shape: DatabaseShape }>;
/** Main's `app` plus databases named like Lizardtail's previous, reset and failed ones. */
export async function databases(p: Plan): Promise<Catalog> {
  const out = await psql(
    p,
    `SELECT coalesce(json_object_agg(datname, json_build_object('oid', oid::bigint,
  'shape', json_build_object('owner', pg_get_userbyid(datdba), 'encoding', pg_encoding_to_char(encoding),
                             'collate', datcollate, 'ctype', datctype))), '{}')
FROM pg_database WHERE datname = 'app' OR datname ~ '^app_(prev_[0-9]+|(reset|failed)_[0-9]+_[0-9]+)$'`,
    "postgres",
  );
  return JSON.parse(out.trim());
}
/**
 * Create an empty database that no non-superuser can connect to: connections
 * stay disallowed until CONNECT is revoked from PUBLIC and the owner and the
 * fence is verified. Returns its OID.
 */
export async function createFenced(
  p: Plan,
  name: string,
  shape: DatabaseShape,
) {
  const db = literal(name);
  const out = await psql(
    p,
    `SELECT format('CREATE DATABASE %I TEMPLATE template0 OWNER %I ENCODING %L LC_COLLATE %L LC_CTYPE %L ALLOW_CONNECTIONS false',
  ${db}, ${literal(shape.owner)}, ${literal(shape.encoding)}, ${literal(shape.collate)}, ${literal(shape.ctype)}) \\gexec
SELECT format('REVOKE CONNECT ON DATABASE %I FROM PUBLIC', ${db}) \\gexec
SELECT format('REVOKE CONNECT ON DATABASE %I FROM %I', ${db}, ${literal(shape.owner)}) \\gexec
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE NOT rolsuper AND has_database_privilege(oid, ${db}, 'CONNECT')) THEN
    RAISE EXCEPTION 'A non-superuser role can connect to %; refusing to use it', ${db};
  END IF;
END $$;
SELECT format('ALTER DATABASE %I ALLOW_CONNECTIONS true', ${db}) \\gexec
SELECT oid::bigint FROM pg_database WHERE datname = ${db};
`,
    "postgres",
  );
  return Number(out.trim().split("\n").at(-1));
}
/** Drop `name` only if it still is the database with `oid` (one this reset created). */
export async function dropDatabase(p: Plan, name: string, oid: number) {
  const db = literal(name);
  const left = await psql(
    p,
    `SELECT format('DROP DATABASE %I%s', datname,
  CASE WHEN current_setting('server_version_num')::int >= 130000 THEN ' WITH (FORCE)' ELSE '' END)
FROM pg_database WHERE datname = ${db} AND oid = ${Number(oid)} \\gexec
SELECT count(*) FROM pg_database WHERE datname = ${db};
`,
    "postgres",
  );
  if (left.trim().split("\n").at(-1) !== "0")
    throw Error(
      `Refusing to drop ${name}: it is not the database this reset created`,
    );
}
/**
 * Rename a database once no session is connected to it. Each attempt is its
 * own psql session and transaction, so pg_stat_activity is read fresh.
 */
export async function renameDatabase(p: Plan, from: string, to: string) {
  for (let i = 0; ; i++) {
    try {
      await psql(
        p,
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
  WHERE datname = ${literal(from)} AND pid <> pg_backend_pid();
SELECT format('ALTER DATABASE %I RENAME TO %I', ${literal(from)}, ${literal(to)}) \\gexec
`,
        "postgres",
      );
      return;
    } catch (e) {
      if (i === 59 || !/is being accessed by other users/.test(String(e)))
        throw e;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}
// Grants a reset can carry over: made by the database owner (superuser grants
// are recorded as the owner's), without grant options.
const DELEGATED = (db: string) =>
  `SELECT format('%s to %s%s (granted by %s)', a.privilege_type,
                 CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)) END,
                 CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END,
                 quote_ident(pg_get_userbyid(a.grantor)))
   FROM pg_database d, aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
   WHERE d.datname = ${db} AND (a.is_grantable OR a.grantor <> d.datdba)`;
/** Refuse unless copyDatabaseAcl can carry `name`'s database ACL over exactly. */
export async function assertAclCopyable(p: Plan, name: string) {
  const delegated = (await psql(p, DELEGATED(literal(name)), "postgres"))
    .trim()
    .split("\n")
    .filter(Boolean);
  if (delegated.length)
    throw Error(
      `The database ACL of ${name} has grant options or grants made by a role other than its owner (${delegated.join("; ")}); revoke these (REVOKE ... CASCADE), grant again as the owner if needed, and rerun`,
    );
}
/**
 * Give `to` exactly the database ACL of `from`. Only grants made by the owner
 * without grant options are supported (checked before a reset starts and
 * again here); each is replayed as the superuser, which records the owner as
 * grantor, then the two ACLs must match.
 */
export async function copyDatabaseAcl(p: Plan, from: string, to: string) {
  const [src, dst] = [literal(from), literal(to)];
  const items = (db: string) =>
    `SELECT a.* FROM pg_database d, aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a WHERE d.datname = ${db}`;
  await psql(
    p,
    `DO $$ DECLARE x record; BEGIN
  IF NOT EXISTS (SELECT FROM pg_database WHERE datname = ${src}) THEN
    RAISE EXCEPTION 'No database %', ${src};
  END IF;
  IF EXISTS (${DELEGATED(src)}) THEN
    RAISE EXCEPTION 'The ACL of % has grant options or grants by another role: %', ${src},
      (SELECT string_agg(g, '; ') FROM (${DELEGATED(src)}) t(g));
  END IF;
  FOR x IN SELECT DISTINCT grantee FROM (${items(dst)}) a LOOP
    EXECUTE format('REVOKE ALL ON DATABASE %I FROM %s CASCADE', ${dst}, ${who("x.grantee")});
  END LOOP;
  FOR x IN ${items(src)} LOOP
    EXECUTE format('GRANT %s ON DATABASE %I TO %s', x.privilege_type, ${dst}, ${who("x.grantee")});
  END LOOP;
  IF ARRAY(SELECT (a.grantor, a.grantee, a.privilege_type, a.is_grantable)::text FROM (${items(dst)}) a ORDER BY 1)
     IS DISTINCT FROM
     ARRAY(SELECT (a.grantor, a.grantee, a.privilege_type, a.is_grantable)::text FROM (${items(src)}) a ORDER BY 1) THEN
    RAISE EXCEPTION 'Could not give % the database ACL of %', ${dst}, ${src};
  END IF;
END $$;
`,
    "postgres",
  );
}
/**
 * Settings whose stored value is a list of quoted names; pg_dump's
 * `variable_is_guc_list_quote` (dumputils.c) knows the same ones.
 */
const LIST_SETTINGS = new Set([
  "local_preload_libraries",
  "search_path",
  "session_preload_libraries",
  "shared_preload_libraries",
  "temp_tablespaces",
  "unix_socket_directories",
]);
/**
 * pg_dump's SplitGUCList: comma-separated names, each either double-quoted
 * (`""` is a quote) or unquoted up to a comma or whitespace. Returns undefined
 * where pg_dump's parser fails, and for an empty list.
 */
export function splitSettingList(raw: string): string[] | undefined {
  const space = (c: string | undefined) =>
    c !== undefined && " \t\n\r\f\v".includes(c);
  const out: string[] = [];
  let i = 0;
  while (space(raw[i])) i++;
  if (i === raw.length) return undefined;
  for (;;) {
    let item = "";
    if (raw[i] === '"') {
      i++;
      for (;;) {
        const end = raw.indexOf('"', i);
        if (end < 0) return undefined;
        item += raw.slice(i, end);
        i = end + 1;
        if (raw[i] !== '"') break;
        item += '"';
        i++;
      }
    } else {
      const start = i;
      while (i < raw.length && raw[i] !== "," && !space(raw[i])) i++;
      if (i === start) return undefined;
      item = raw.slice(start, i);
    }
    out.push(item);
    while (space(raw[i])) i++;
    if (raw[i] === ",") {
      i++;
      while (space(raw[i])) i++;
    } else if (i === raw.length) return out;
    else return undefined;
  }
}
const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
export interface SettingRow {
  role: string | null;
  config: string[];
}
/**
 * The ALTER statements that give `to` one stored setting, as pg_dump writes
 * them: scalar values as string literals (so `default` stays the literal
 * text), list settings split by pg_dump's rules with each element a literal.
 * Throws for a list it cannot parse.
 */
export function settingStatement(
  to: string,
  role: string | null,
  item: string,
) {
  const at = item.indexOf("=");
  if (at <= 0) throw Error(`Unparseable database setting ${item}`);
  const key = item.slice(0, at);
  const raw = item.slice(at + 1);
  let value = literal(raw);
  if (LIST_SETTINGS.has(key.toLowerCase())) {
    const list = splitSettingList(raw);
    if (!list)
      throw Error(
        `The list setting ${item} cannot be parsed safely; db reset refuses to carry it over. Set it again in a plain form (ALTER DATABASE ... SET ${key} TO 'a', 'b') or reset it, then rerun`,
      );
    value = list.map(literal).join(", ");
  }
  const target = role
    ? `ROLE ${ident(role)} IN DATABASE ${ident(to)}`
    : `DATABASE ${ident(to)}`;
  return `ALTER ${target} SET ${ident(key)} TO ${value};`;
}
async function databaseSettings(p: Plan, database: string) {
  const out = await psql(
    p,
    `SELECT coalesce(json_agg(json_build_object('role',
         CASE WHEN r.setrole = 0 THEN NULL ELSE pg_get_userbyid(r.setrole) END, 'config', r.setconfig)
         ORDER BY r.setrole), '[]')
FROM pg_db_role_setting r JOIN pg_database d ON d.oid = r.setdatabase WHERE d.datname = ${literal(database)}`,
    "postgres",
  );
  return JSON.parse(out.trim()) as SettingRow[];
}
/**
 * Refuse to start a reset that cannot be carried over exactly: grant options
 * or grants by another role on main's database, or a list setting pg_dump's
 * rules cannot parse.
 */
export async function assertResettable(p: Plan) {
  await assertAclCopyable(p, "app").catch((e) => {
    throw Error(
      `db reset carries over only grants made by the owner or a superuser without grant options. ${String(e).replace(/^Error: /, "")}. Nothing was changed.`,
    );
  });
  for (const row of await databaseSettings(p, "app"))
    for (const item of row.config) settingStatement("app", row.role, item);
}
/**
 * Settings as comparable text: per role, each setting once, with list
 * settings (GUC_LIST_INPUT) as their parsed elements (the server re-joins
 * them with ", ") and scalar values exactly as stored.
 */
export function normalizeSettings(rows: SettingRow[]) {
  return rows
    .flatMap((r) =>
      r.config.map((item) => {
        const at = item.indexOf("=");
        const key = item.slice(0, at);
        const raw = item.slice(at + 1);
        const value = LIST_SETTINGS.has(key.toLowerCase())
          ? (splitSettingList(raw) ?? raw)
          : raw;
        return JSON.stringify([r.role, key.toLowerCase(), value]);
      }),
    )
    .sort();
}
/**
 * Give `to` (still fenced) the database-level settings of `from`: ALTER
 * DATABASE ... SET and ALTER ROLE ... IN DATABASE ... SET. They must match
 * (list settings element by element, scalars exactly).
 */
export async function copyDatabaseSettings(p: Plan, from: string, to: string) {
  const rows = await databaseSettings(p, from);
  const statements = rows.flatMap((r) =>
    r.config.map((item) => settingStatement(to, r.role, item)),
  );
  await psql(
    p,
    `BEGIN;
SELECT format('ALTER DATABASE %I RESET ALL', ${literal(to)}) \\gexec
SELECT format('ALTER ROLE %I IN DATABASE %I RESET ALL', pg_get_userbyid(r.setrole), ${literal(to)})
  FROM pg_db_role_setting r JOIN pg_database d ON d.oid = r.setdatabase
  WHERE d.datname = ${literal(to)} AND r.setrole <> 0 \\gexec
${statements.join("\n")}
COMMIT;
`,
    "postgres",
  );
  const [want, got] = [rows, await databaseSettings(p, to)].map((x) =>
    normalizeSettings(x),
  );
  if (JSON.stringify(want) !== JSON.stringify(got))
    throw Error(
      `Could not give ${to} the database settings of ${from} (expected ${want.join(" ")}, got ${got.join(" ")})`,
    );
}
const LEDGER_FILE = "previous.json";
interface LedgerEntry {
  name: string;
  oid: number;
  at: string;
  /** Its database ACL is verified (an original, or replayed and compared). */
  acl?: boolean;
}
const ledgerOf = async (p: Plan) =>
  (
    await json<{ databases: LedgerEntry[] }>(path.join(p.dir, LEDGER_FILE), {
      databases: [],
    })
  ).databases;
/**
 * Durably record that `name` (with `oid`) is one of main's previous (or
 * failed) databases, and whether its database ACL is verified.
 */
export async function rememberPrevious(
  p: Plan,
  name: string,
  oid: number,
  acl: boolean,
) {
  const entries = (await ledgerOf(p)).filter((e) => e.name !== name);
  entries.push({ name, oid, at: new Date().toISOString(), acl });
  await durable(path.join(p.dir, LEDGER_FILE), { databases: entries });
}
export async function forgetPrevious(p: Plan, name: string) {
  const entries = await ledgerOf(p);
  if (entries.some((e) => e.name === name))
    await durable(path.join(p.dir, LEDGER_FILE), {
      databases: entries.filter((e) => e.name !== name),
    });
}
const PREVIOUS = /^app_prev_(\d+)$/;
const FAILED = /^app_failed_(\d+)_(\d+)$/;
/**
 * Newest first: ledger entries matching `pattern` that still exist under the
 * recorded name with the recorded OID. A database is never treated as one of
 * Lizardtail's by its name alone.
 */
async function ledgerDatabases(p: Plan, pattern: RegExp) {
  const cat = await databases(p);
  const order = (name: string) =>
    pattern
      .exec(name)!
      .slice(1)
      .map((x) => Number(x));
  return (await ledgerOf(p))
    .filter((e) => pattern.test(e.name) && cat[e.name]?.oid === e.oid)
    .map((e) => ({ name: e.name, oid: e.oid, acl: e.acl === true }))
    .sort((a, b) => {
      const [x, y] = [order(a.name), order(b.name)];
      return y[0] - x[0] || (y[1] ?? 0) - (x[1] ?? 0);
    });
}
/** Main's previous databases recorded in the ledger, newest first. */
export const previousDatabases = (p: Plan) => ledgerDatabases(p, PREVIOUS);
/** Reset attempts that ran project commands and were kept, newest first. */
export const failedDatabases = (p: Plan) => ledgerDatabases(p, FAILED);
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
 * Retention is opt-in: without `database.keepBackups` nothing is pruned. It
 * keeps the newest `keepBackups` backup files and, separately, the newest
 * `keepBackups` previous databases and failed reset attempts recorded in the
 * ledger (never matched by name alone). While a main reset is pending nothing
 * is pruned.
 */
export async function applyRetention(p: Plan) {
  const keep = p.project.database?.keepBackups;
  if (keep === undefined || (await exists(path.join(p.dir, RESET_FILE))))
    return [];
  const removed = await pruneBackups(p.dir, keep);
  if (p.project.database?.kind === "postgres") {
    const prev = await previousDatabases(p);
    const failed = await failedDatabases(p);
    const live = [...prev, ...failed];
    for (const e of [...prev.slice(keep), ...failed.slice(keep)]) {
      await dropDatabase(p, e.name, e.oid);
      await forgetPrevious(p, e.name);
      removed.push(e.name);
    }
    // Entries whose database is gone or now has another OID are not ours to
    // touch; only the ledger entry goes.
    for (const e of await ledgerOf(p))
      if (!live.some((x) => x.name === e.name && x.oid === e.oid))
        await forgetPrevious(p, e.name);
  }
  return removed;
}
/** Write a private, complete backup of main's database, then apply retention. */
export async function backupDatabase(
  p: Plan,
  options: { retention?: boolean } = {},
) {
  const db = p.project.database;
  if (!db) return undefined;
  let file: string;
  if (db.kind === "postgres") {
    file = await dumpToFile(p, path.join(p.dir, `backup-${Date.now()}.sql`));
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
