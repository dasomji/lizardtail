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
import { run, json, atomic, exists, registry, type Plan } from "./system.js";
import {
  READONLY_ROLE,
  scramVerifier,
  setupSql,
  SUSPEND_SQL,
  TERMINATE_SQL,
  HBA_SCRIPT,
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
    if (!sharedReadonly(main))
      throw Error(
        'Main\'s registered manifest does not set database.features "shared-readonly"; opt main in and run lizardtail plan --instance main first',
      );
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
const DUMP_COMPLETE = "-- PostgreSQL database dump complete";
/** Fail unless `file` is a non-empty plain pg_dump that reached its end marker. */
export async function assertCompleteDump(file: string) {
  const fh = await open(file, "r");
  try {
    const { size } = await fh.stat();
    if (!size) throw Error(`Empty dump: ${file}`);
    const head = Buffer.alloc(Math.min(size, 4096));
    await fh.read(head, 0, head.length, 0);
    const tail = Buffer.alloc(Math.min(size, 4096));
    await fh.read(tail, 0, tail.length, size - tail.length);
    if (
      !head.toString("utf8").includes("PostgreSQL database dump") ||
      !tail.toString("utf8").includes(DUMP_COMPLETE)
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
/** Prove a dump restores cleanly into a scratch database before relying on it. */
export async function verifyRestorable(p: Plan, file: string) {
  try {
    await restoreFile(p, file, "lizardtail_verify");
  } finally {
    await docker(p, [
      "exec",
      name(p, "db"),
      "dropdb",
      "-U",
      "postgres",
      "--if-exists",
      "lizardtail_verify",
    ]);
  }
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
export type DatabaseState = "main" | "copy" | "shared-readonly" | "forked";
export const sharedReadonly = (p: Plan) =>
  p.project.database?.kind === "postgres" &&
  p.project.database.features === "shared-readonly";
/** How an instance's DATABASE_URL is backed; a feature forks by gaining `database.ready`. */
export async function databaseState(
  p: Plan,
): Promise<DatabaseState | undefined> {
  if (!p.project.database) return undefined;
  if (p.instance === "main") return "main";
  if (!sharedReadonly(p)) return "copy";
  return (await exists(path.join(p.dir, "database.ready")))
    ? "forked"
    : "shared-readonly";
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
/**
 * Create or re-validate main's read-only login and enable it only if every
 * check passes. The password stays in main's private state; the server only
 * receives a SCRAM verifier. On failure the login stays disabled and existing
 * read-only sessions are terminated.
 */
export async function ensureReadonly(main: Plan) {
  if (main.instance !== "main" || !sharedReadonly(main))
    throw Error(
      'Shared read-only access requires main\'s manifest to set database.features "shared-readonly"',
    );
  await psql(main, SUSPEND_SQL, "postgres");
  try {
    const hba = (await psql(main, "SHOW hba_file", "postgres")).trim();
    await docker(main, [
      "exec",
      "-u",
      "postgres",
      name(main, "db"),
      "sh",
      "-c",
      HBA_SCRIPT,
      "sh",
      hba,
    ]);
    await psql(main, "SELECT pg_reload_conf()", "postgres");
    const file = path.join(main.dir, READONLY_FILE);
    if (!(await exists(file)))
      await atomic(file, { password: randomBytes(24).toString("hex") });
    const { password } = await json<{ password: string }>(file);
    await psql(main, setupSql(scramVerifier(password)));
  } catch (e) {
    await psql(main, TERMINATE_SQL, "postgres").catch(() => {});
    throw e;
  }
}
/** Block new read-only logins and end existing ones (before main changes underneath them). */
export async function suspendReadonly(main: Plan) {
  await psql(main, SUSPEND_SQL + TERMINATE_SQL, "postgres");
}
/**
 * Fence main's app database: no read-only logins, no non-superuser CONNECT,
 * and no remaining sessions. Lizardtail's superuser (migrate/seed/dump) and the
 * operation lock pass the fence; main's own app is stopped by the caller.
 */
export async function fenceDatabase(main: Plan) {
  await psql(
    main,
    `${SUSPEND_SQL}DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_database WHERE datname = 'app') THEN
    REVOKE CONNECT ON DATABASE app FROM PUBLIC;
  END IF;
END $$;
SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity
  WHERE (datname = 'app' OR usename = '${READONLY_ROLE}') AND pid <> pg_backend_pid();
`,
    "postgres",
  );
}
/** Replace main's database with an empty one, keeping the fence; callers stop main's apps first. */
export async function recreateDatabase(p: Plan) {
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
  await psql(
    p,
    `DROP DATABASE IF EXISTS app${force};
CREATE DATABASE app;
REVOKE CONNECT ON DATABASE app FROM PUBLIC;
`,
    "postgres",
  );
}
/** Lift the reset fence once main is complete again. */
export async function unfenceDatabase(p: Plan) {
  if (p.project.database?.kind === "postgres")
    await psql(p, "GRANT CONNECT ON DATABASE app TO PUBLIC;", "postgres");
}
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
  options: { verify?: boolean; retention?: boolean } = {},
) {
  const db = p.project.database;
  if (!db) return undefined;
  let file: string;
  if (db.kind === "postgres") {
    file = await dumpToFile(p, path.join(p.dir, `backup-${Date.now()}.sql`));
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
