#!/usr/bin/env node
// Only synthetic Phase values and a disposable SQLite/systemd project.
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
  stat,
  readdir,
} from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { smokeCleanup } from "./smoke-cleanup.mjs";

const exec = promisify(execFile);
const root = await mkdtemp(path.join(os.tmpdir(), "lt-secrets-"));
const bin = path.join(root, "bin");
await mkdir(bin);
process.env.LIZARDTAIL_STATE_DIR = path.join(root, "s");
process.env.LIZARDTAIL_HOST_CONFIG = path.join(root, "host.json");
process.env.PATH = bin + path.delimiter + process.env.PATH;
process.env.PHASE_SERVICE_TOKEN = "synthetic-host-auth";
const { down } = await import("../dist/managed/cli.js");
const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const lt = async (command, ...args) =>
  exec(process.execPath, [cli, command, "--instance", "main", ...args], {
    cwd: root,
    env: process.env,
    timeout: 120000,
  });
let p;
const cleanup = smokeCleanup(async () => {
  if (p) await down(p);
  await rm(root, { recursive: true, force: true });
});
const initial = "synthetic-service-secret";
const rotated = "synthetic-rotated-secret";
const exported = (secret) => ({
  API_KEY: secret,
  SHORT: "xy",
  MULTI: "first\nsecond",
  CHOICE: "phase",
  DATABASE_URL: "remote-synthetic-database",
  PORT: "remote-port",
  APP_URL: "remote-origin",
});
const clean = (text) => {
  for (const value of [
    initial,
    rotated,
    "xy",
    "first",
    "second",
    "remote-synthetic-database",
  ])
    assert.ok(
      !text.includes(value),
      "secret appeared in diagnostics or journal",
    );
};
try {
  await writeFile(
    path.join(root, "host.json"),
    JSON.stringify({
      exposure: "none",
      portMin: 24500,
      portMax: 24999,
      caddy:
        process.env.CADDY_BIN ?? path.join(os.homedir(), ".local/bin/caddy"),
    }),
  );
  await writeFile(
    path.join(bin, "phase"),
    `#!${process.execPath}
import fs from 'node:fs';
const root = ${JSON.stringify(root)};
if (process.env.PHASE_SERVICE_TOKEN !== 'synthetic-host-auth') process.exit(24);
if (fs.existsSync(root + '/fail')) {process.stderr.write('synthetic-unlabelled-failure-value');process.exit(23);}
process.stdout.write(fs.readFileSync(root + '/export.json'));
`,
    { mode: 0o700 },
  );
  await writeFile(
    path.join(root, "export.json"),
    JSON.stringify(exported(initial)),
  );
  await writeFile(
    path.join(root, "fixture.env"),
    "API_KEY=dotenv\nCHOICE=dotenv\nFILE_ONLY=from-file\n",
  );
  await exec("python3", [
    "-c",
    "import sqlite3,sys; sqlite3.connect(sys.argv[1]).close()",
    path.join(root, "source.sqlite"),
  ]);
  await writeFile(
    path.join(root, "server.mjs"),
    `
import http from 'node:http';
const e=process.env;
const valid = !!e.API_KEY && e.API_KEY.startsWith('synthetic-') && e.SHORT==='xy' && e.MULTI==='first\\nsecond' && e.CHOICE==='service' && e.FILE_ONLY==='from-file' && e.DATABASE_URL.startsWith('sqlite://') && e.APP_URL.startsWith('http://127.0.0.1:') && e.PORT===process.argv[2];
// Deliberately print synthetic values across chunks and newlines.
process.stdout.write(e.API_KEY.slice(0, 7));
setTimeout(()=>{process.stdout.write(e.API_KEY.slice(7)+' '+e.SHORT+' '+e.MULTI+'\\n');}, 25);
http.createServer((q,r)=>{r.writeHead(valid ? 200 : 503);r.end(valid ? 'phase-service-ok' : 'environment-failed');}).listen(Number(e.PORT),'127.0.0.1');
`,
  );
  await writeFile(
    path.join(root, "lizardtail.project.json"),
    JSON.stringify({
      version: 1,
      project: "phase-smoke",
      secrets: { provider: "phase", app: "Fixture app", env: "Development" },
      envFiles: ["fixture.env"],
      env: {
        CHOICE: "manifest",
        APP_URL: "${origin.app}",
        PORT: "${port.web}",
        DATABASE_URL: "manifest-database",
      },
      database: {
        kind: "sqlite",
        source: "source.sqlite",
        migrate: [
          process.execPath,
          "-e",
          "if(!process.env.API_KEY || !process.env.DATABASE_URL.startsWith('sqlite://'))process.exit(35)",
        ],
      },
      services: {
        web: {
          command: [process.execPath, "server.mjs", "${port.web}"],
          port: true,
          env: { CHOICE: "service" },
          ready: { path: "/", timeoutMs: 15000 },
        },
      },
      endpoints: { app: { routes: [{ path: "/", service: "web" }] } },
      update: [[process.execPath, "check-update.mjs"]],
    }),
  );
  await writeFile(
    path.join(root, "check-update.mjs"),
    "import fs from 'node:fs'; if(process.env.API_KEY !== JSON.parse(fs.readFileSync('export.json')).API_KEY)process.exit(36);",
  );
  clean((await lt("plan")).stdout);
  p = Object.values(
    JSON.parse(await readFile(path.join(root, "s/registry.json"), "utf8"))
      .instances,
  )[0];
  assert.equal(
    (await stat(path.join(p.dir, "phase.json"))).mode & 0o777,
    0o600,
  );
  clean((await lt("up")).stdout);
  assert.equal(await (await fetch(p.origins.app)).text(), "phase-service-ok");
  const unit = await exec("systemctl", [
    "--user",
    "show",
    p.unit,
    "--property=Environment",
    "--property=ExecStart",
  ]);
  clean(unit.stdout);
  clean((await exec("systemctl", ["--user", "cat", p.unit])).stdout);
  await new Promise((r) => setTimeout(r, 100));
  // Inspect the raw journal as well as Lizardtail's redacted view.
  const journal = await exec("journalctl", [
    "--user",
    "-u",
    p.unit,
    "--no-pager",
  ]);
  clean(journal.stdout);
  assert.match(journal.stdout, /redacted/);
  for (const command of ["plan", "status", "doctor", "logs"])
    clean((await lt(command)).stdout);
  await writeFile(
    path.join(root, "export.json"),
    JSON.stringify(exported(rotated)),
  );
  await lt(
    "exec",
    "--",
    process.execPath,
    "-e",
    "if(process.env.API_KEY !== 'synthetic-rotated-secret' || process.env.CHOICE !== 'manifest' || !process.env.DATABASE_URL.startsWith('sqlite://')) process.exit(37)",
  );
  await lt("refresh");
  assert.equal(await (await fetch(p.origins.app)).text(), "phase-service-ok");
  clean((await lt("logs")).stdout);
  await writeFile(path.join(root, "fail"), "");
  for (const command of ["plan", "up", "refresh", "exec"]) {
    await assert.rejects(
      lt(
        command,
        ...(command === "exec"
          ? ["--", process.execPath, "-e", "process.exit(0)"]
          : []),
      ),
      (e) => {
        assert.match(e.stderr, /Phase secrets export failed \(23\)/);
        assert.ok(!e.stderr.includes("synthetic-unlabelled-failure-value"));
        return true;
      },
    );
  }
  // Failed refresh does not stop the existing service.
  assert.equal(await (await fetch(p.origins.app)).text(), "phase-service-ok");
  for (const filename of [
    "s/registry.json",
    ...(await readdir(p.dir))
      .filter((n) => n !== "phase.json")
      .map((n) => path.relative(root, path.join(p.dir, n))),
  ]) {
    const full = path.join(root, filename);
    if ((await stat(full)).isFile()) {
      const contents = await readFile(full, "utf8");
      // Infrastructure JSON legitimately contains "xy" in "reverse_proxy".
      // Check distinctive values for storage, and all values in public output.
      for (const value of [initial, rotated, "remote-synthetic-database"])
        assert.ok(
          !contents.includes(value),
          "Phase value outside private Phase state",
        );
    }
  }
  console.log(
    "PASS: Phase service/exec/refresh, managed precedence, private state, unit/journal/diagnostic redaction, fail-closed fetches",
  );
} finally {
  await cleanup();
}
