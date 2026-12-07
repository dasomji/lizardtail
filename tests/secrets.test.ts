import assert from "node:assert/strict";
import { test } from "node:test";
import { validateProject } from "../src/managed/config.js";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  stat,
  rm,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { run } from "../src/managed/system.js";
import { spawnSync } from "node:child_process";

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "lt-phase-"));
  const bin = path.join(root, "bin");
  await mkdir(bin);
  await writeFile(
    path.join(root, "host.json"),
    JSON.stringify({ exposure: "none", portMin: 26000, portMax: 26999 }),
  );
  await writeFile(
    path.join(bin, "phase"),
    `#!${process.execPath}
import fs from 'node:fs';
const root = ${JSON.stringify(root)};
fs.writeFileSync(root + '/invocation.json', JSON.stringify({args: process.argv.slice(2), authenticated: process.env.PHASE_SERVICE_TOKEN === 'fixture-auth'}));
if (fs.existsSync(root + '/fail')) { process.stderr.write('API_KEY=never-disclose-this-value bare-unlabelled-value'); process.exit(23); }
process.stdout.write(fs.readFileSync(root + '/export.json'));
`,
    { mode: 0o700 },
  );
  const env = {
    ...process.env,
    PATH: bin + path.delimiter + process.env.PATH,
    PHASE_SERVICE_TOKEN: "fixture-auth",
    LIZARDTAIL_STATE_DIR: path.join(root, "s"),
    LIZARDTAIL_HOST_CONFIG: path.join(root, "host.json"),
  };
  const manifest = {
    ...project,
    secrets: {
      provider: "phase",
      app: "Fixture app",
      appId: "fixture-id",
      env: "Development",
      path: "/web config",
    },
  };
  const configure = () =>
    writeFile(
      path.join(root, "lizardtail.project.json"),
      JSON.stringify(manifest),
    );
  await configure();
  await writeFile(
    path.join(root, "export.json"),
    JSON.stringify({
      API_KEY: "synthetic-phase-value",
      SHORT: "xy",
      MULTI: "first\nsecond",
    }),
  );
  const cli = (...args: string[]) =>
    run(
      process.execPath,
      [
        path.resolve("dist/index.js"),
        args[0],
        "--instance",
        "fixture",
        ...args.slice(1),
      ],
      { cwd: root, env },
    );
  const registered = async () =>
    Object.values(
      JSON.parse(await readFile(path.join(root, "s/registry.json"), "utf8"))
        .instances,
    )[0] as import("../src/managed/system.js").Plan;
  return {
    root,
    env,
    manifest,
    configure,
    cli,
    registered,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

async function secondFetchFails(
  f: Awaited<ReturnType<typeof fixture>>,
  expectedEnv?: string,
) {
  await writeFile(path.join(f.root, "calls"), "0");
  await writeFile(
    path.join(f.root, "bin/phase"),
    `#!${process.execPath}
import fs from 'node:fs';
const root=${JSON.stringify(f.root)};
const count=Number(fs.readFileSync(root+'/calls','utf8'))+1;
fs.writeFileSync(root+'/calls',String(count));
if(count>1 || fs.existsSync(root+'/fail')){process.stderr.write('synthetic-outage');process.exit(23);}
const expected=${JSON.stringify(expectedEnv)};
if(expected && process.argv[process.argv.indexOf('--env')+1]!==expected)process.exit(29);
process.stdout.write(fs.readFileSync(root+'/export.json'));
`,
    { mode: 0o700 },
  );
}

// External process boundaries only: no user units or containers are started.
async function fakeSupervisor(f: Awaited<ReturnType<typeof fixture>>) {
  const active = path.join(f.root, "active");
  await mkdir(active);
  await writeFile(
    path.join(f.root, "bin/systemctl"),
    `#!${process.execPath}
import fs from 'node:fs';
const [user,command,unit]=process.argv.slice(2), root=${JSON.stringify(f.root)};
if(command==='is-active'){if(!fs.existsSync(root+'/active/'+unit))process.exit(3);process.stdout.write('active');}
if(command==='stop'){fs.appendFileSync(root+'/stops',unit+'\\n');fs.rmSync(root+'/active/'+unit,{force:true});}
`,
    { mode: 0o700 },
  );
  await writeFile(
    path.join(f.root, "bin/systemd-run"),
    `#!${process.execPath}
import fs from 'node:fs';
const p=JSON.parse(fs.readFileSync(process.argv.at(-1),'utf8'));
fs.writeFileSync(p.dir+'/runtime.json',JSON.stringify({status:'ready',generation:'fixture',pid:0,endpoints:{}}));
fs.writeFileSync(${JSON.stringify(active)}+'/'+p.unit,'');
`,
    { mode: 0o700 },
  );
  for (const name of ["ss", "caddy"])
    await writeFile(
      path.join(f.root, "bin", name),
      `#!${process.execPath}\nprocess.stdout.write('fixture-ready');`,
      { mode: 0o700 },
    );
  return async (p: import("../src/managed/system.js").Plan) => {
    await writeFile(path.join(active, p.unit), "");
    await writeFile(
      path.join(p.dir, "runtime.json"),
      JSON.stringify({ status: "ready", endpoints: {} }),
    );
  };
}

const project = {
  version: 1,
  project: "phase-fixture",
  services: { web: { command: ["node", "server.js"], port: true } },
  endpoints: { app: { routes: [{ path: "/", service: "web" }] } },
};

test("Phase config validates provider, explicit app selection, environment and path", () => {
  for (const secrets of [
    null,
    {},
    { provider: "other", app: "test", env: "Development" },
    { provider: "phase", env: "Development" },
    { provider: "phase", app: "test" },
    { provider: "phase", app: " ", env: "Development" },
    { provider: "phase", appId: 42, env: "Development" },
    { provider: "phase", app: "test", env: "Development", path: 42 },
    { provider: "phase", app: "test\0", env: "Development" },
  ]) {
    assert.throws(
      () =>
        validateProject(JSON.parse(JSON.stringify({ ...project, secrets }))),
      /secrets/,
    );
  }
  for (const secrets of [
    undefined,
    { provider: "phase", app: "Test app", env: "Development" },
    { provider: "phase", appId: "fixture-id", env: "Development", path: "" },
  ]) {
    assert.doesNotThrow(() =>
      validateProject(JSON.parse(JSON.stringify({ ...project, secrets }))),
    );
  }
});

test("failed Phase fetch stops plan up refresh and exec before lifecycle work and never exposes stderr", async () => {
  const f = await fixture();
  try {
    await f.cli("plan");
    await writeFile(path.join(f.root, "fail"), "");
    await writeFile(
      path.join(f.root, "bin/systemctl"),
      `#!/bin/sh\nprintf '%s\\n' \"$*\" >> '${f.root}/lifecycle'\nexit 1\n`,
      { mode: 0o700 },
    );
    for (const command of ["plan", "up", "refresh", "exec"]) {
      await assert.rejects(
        f.cli(
          command,
          ...(command === "exec"
            ? ["--", process.execPath, "-e", "process.exit(0)"]
            : []),
        ),
        (e: Error) => {
          assert.match(e.message, /Phase secrets export failed \(23\)/);
          assert.ok(!e.message.includes("never-disclose-this-value"));
          assert.ok(!e.message.includes("bare-unlabelled-value"));
          return true;
        },
      );
    }
    const p = await f.registered();
    await assert.rejects(
      run(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import {up} from ${JSON.stringify(new URL("../dist/managed/cli.js", import.meta.url).href)};await up(${JSON.stringify(p)});`,
        ],
        { env: f.env },
      ),
      /Phase secrets export failed \(23\)/,
    );
    // plan probes is-active, but refresh must not stop anything before fetching.
    const lifecycle = await readFile(
      path.join(f.root, "lifecycle"),
      "utf8",
    ).catch(() => "");
    assert.ok(!lifecycle.includes("stop"));
  } finally {
    await f.cleanup();
  }
});

test("Phase values are redacted from free text including multiline and rotated values while short values remain", async () => {
  const f = await fixture();
  try {
    await f.cli("plan");
    const p = await f.registered();
    const text = "synthetic-phase-value xy first\nsecond";
    await writeFile(
      path.join(p.dir, "runtime.json"),
      JSON.stringify({ status: "failed", error: text }),
    );
    await writeFile(
      path.join(f.root, "bin/journalctl"),
      `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(text)});\n`,
      { mode: 0o700 },
    );
    await writeFile(
      path.join(f.root, "export.json"),
      JSON.stringify({ API_KEY: "rotated-synthetic-value" }),
    );
    await f.cli("plan");
    for (const name of ["systemctl", "ss", "caddy"])
      await writeFile(
        path.join(f.root, "bin", name),
        `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(text)});\n`,
        { mode: 0o700 },
      );
    for (const cmd of ["status", "logs", "doctor"]) {
      const output = await f.cli(cmd);
      assert.match(output, /redacted/);
      assert.ok(output.includes("xy"));
      for (const value of ["synthetic-phase-value", "first", "second"])
        assert.ok(!output.includes(value), cmd);
    }
    await assert.rejects(
      f.cli(
        "exec",
        "--",
        process.execPath,
        "-e",
        "process.stderr.write(process.env.API_KEY);process.exit(37)",
      ),
      (e: Error) => {
        assert.match(e.message, /37/);
        assert.ok(!e.message.includes("rotated-synthetic-value"));
        return true;
      },
    );
  } finally {
    await f.cleanup();
  }
});

test("plan resolves Phase with host auth and explicit scope into private state only", async () => {
  const f = await fixture();
  try {
    const output = await f.cli("plan");
    const p = await f.registered();
    const state = await readFile(path.join(p.dir, "phase.json"), "utf8");
    assert.ok(state.includes("synthetic-phase-value"));
    assert.equal(
      (await stat(path.join(p.dir, "phase.json"))).mode & 0o777,
      0o600,
    );
    assert.equal((await stat(p.dir)).mode & 0o777, 0o700);
    assert.deepEqual(
      JSON.parse(await readFile(path.join(f.root, "invocation.json"), "utf8")),
      {
        args: [
          "secrets",
          "export",
          "--app-id",
          "fixture-id",
          "--env",
          "Development",
          "--format",
          "json",
          "--path",
          "/web config",
        ],
        authenticated: true,
      },
    );
    assert.ok(!output.includes("synthetic-phase-value"));
    assert.ok(
      !(await readFile(path.join(f.root, "s/registry.json"), "utf8")).includes(
        "synthetic-phase-value",
      ),
    );
    assert.ok(
      !(
        await readFile(path.join(f.root, "lizardtail.project.json"), "utf8")
      ).includes("synthetic-phase-value"),
    );
  } finally {
    await f.cleanup();
  }
});

test("exec refetches Phase and applies envFiles then Phase then manifest and managed substitutions", async () => {
  const f = await fixture();
  try {
    Object.assign(f.manifest, {
      envFiles: ["fixture.env"],
      env: {
        CHOICE: "manifest",
        PORT: "${port.web}",
        APP_URL: "${origin.app}",
      },
    });
    await writeFile(
      path.join(f.root, "fixture.env"),
      "API_KEY=dotenv\nCHOICE=dotenv\nFILE_ONLY=from-file\n",
    );
    await f.configure();
    await f.cli("plan");
    await writeFile(
      path.join(f.root, "export.json"),
      JSON.stringify({
        API_KEY: "fresh-synthetic-value",
        CHOICE: "phase",
        PORT: "remote-port",
        APP_URL: "remote-origin",
      }),
    );
    const p = await f.registered();
    const result = await f.cli(
      "exec",
      "--",
      process.execPath,
      "-e",
      `const e=process.env; if(e.API_KEY !== 'fresh-synthetic-value' || e.CHOICE !== 'manifest' || e.FILE_ONLY !== 'from-file' || e.PORT !== '${p.ports.web}' || e.APP_URL !== '${p.origins.app}') process.exit(44); console.log('environment-ok');`,
    );
    assert.match(result, /environment-ok/);
  } finally {
    await f.cleanup();
  }
});

test("Phase refuses empty malformed masked and non-string exports without using previous state", async () => {
  const f = await fixture();
  try {
    await f.cli("plan");
    for (const data of [
      "{}",
      "[]",
      "null",
      "not-json-synthetic-sensitive",
      '{"KEY":42}',
      '{"KEY":"[REDACTED]"}',
      '{"KEY":"a\\u0000b"}',
    ]) {
      await writeFile(path.join(f.root, "export.json"), data);
      await assert.rejects(f.cli("plan"), (e: Error) => {
        assert.match(e.message, /nonempty JSON object/);
        assert.ok(!e.message.includes("not-json-synthetic-sensitive"));
        return true;
      });
    }
  } finally {
    await f.cleanup();
  }
});

test("Phase app name and user-login auth work without a service token and absent config needs no Phase CLI", async () => {
  const f = await fixture();
  try {
    Reflect.deleteProperty(f.env, "PHASE_SERVICE_TOKEN");
    Reflect.deleteProperty(f.manifest.secrets, "appId");
    f.manifest.secrets.path = "";
    await f.configure();
    await f.cli("plan");
    const invocation = JSON.parse(
      await readFile(path.join(f.root, "invocation.json"), "utf8"),
    );
    assert.deepEqual(invocation, {
      args: [
        "secrets",
        "export",
        "--app",
        "Fixture app",
        "--env",
        "Development",
        "--format",
        "json",
        "--path",
        "",
      ],
      authenticated: false,
    });
    Reflect.deleteProperty(f.manifest, "secrets");
    await f.configure();
    await writeFile(path.join(f.root, "fail"), "");
    await f.cli("plan");
    await f.cli(
      "exec",
      "--",
      process.execPath,
      "-e",
      "if(process.env.API_KEY === 'synthetic-phase-value')process.exit(45)",
    );
  } finally {
    await f.cleanup();
  }
});

test("managed shared read-only database URL overrides Phase and manifest env", async () => {
  const f = await fixture();
  try {
    await writeFile(
      path.join(f.root, "export.json"),
      JSON.stringify({ DATABASE_URL: "remote-synthetic-url" }),
    );
    await f.cli("plan");
    const feature = await f.registered();
    feature.project.database = {
      kind: "postgres",
      image: "fixture",
      features: "shared-readonly",
      migrate: ["true"],
    };
    feature.project.env = { DATABASE_URL: "manifest-synthetic-url" };
    const main = {
      ...feature,
      id: "fixture-main",
      instance: "main",
      ports: { db: 25432 },
      dir: path.join(f.root, "main-state"),
    };
    await mkdir(main.dir);
    await writeFile(
      path.join(main.dir, "readonly.json"),
      JSON.stringify({ password: "synthetic-readonly-password" }),
    );
    await writeFile(
      path.join(f.root, "s/registry.json"),
      JSON.stringify({ instances: { [main.id]: main, [feature.id]: feature } }),
    );
    await run(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import {environment} from ${JSON.stringify(new URL("../dist/managed/runtime.js", import.meta.url).href)};const {env}=await environment(${JSON.stringify(feature)});if(!env.DATABASE_URL.startsWith('postgresql://lizardtail_readonly:') || !env.DATABASE_URL.endsWith('@127.0.0.1:25432/app')) process.exit(46);`,
      ],
      { env: f.env },
    );
  } finally {
    await f.cleanup();
  }
});

test("service stream redacts substantial multiline overlapping and escaped Phase values across chunks", async () => {
  const { redactStream } = await import("../src/managed/runtime.js");
  const { PassThrough } = await import("node:stream");
  const from = new PassThrough(),
    to = new PassThrough();
  let output = "";
  to.on("data", (b) => (output += b.toString()));
  redactStream(from, to, ["xy", "first\nsecond", "xy-longer", 'quoted"value']);
  const bytes = Buffer.from(
    'safe xy xy-longer first\nsecond quoted\\"value done',
  );
  for (const byte of bytes) from.write(Buffer.from([byte]));
  from.end();
  await new Promise((r) => setImmediate(r));
  assert.equal(output, "safe xy [redacted] [redacted] [redacted] done");
});

test("structured JSON preserves metadata and keys while free text skips trivial Phase values and lines", async () => {
  const f = await fixture();
  try {
    await writeFile(
      path.join(f.root, "export.json"),
      JSON.stringify({
        ONE: "1",
        BOOL: "true",
        MODE: "development",
        PORT: "3000",
        BLANK: "         ",
        LINES: "1\ntrue\ndevelopment",
        PROJECT: "phase-fixture",
        COMMAND: "systemctl",
        SECRET: "synthetic-private-value",
      }),
    );
    const planned = JSON.parse(await f.cli("plan", "--json"));
    assert.equal(planned.project, "phase-fixture");
    assert.equal(typeof planned.ports.web, "number");
    const p = await f.registered();
    await writeFile(
      path.join(p.dir, "runtime.json"),
      JSON.stringify({
        status: "failed",
        error: "synthetic-private-value 1 true development 3000",
      }),
    );
    const status = JSON.parse(await f.cli("status", "--json"));
    assert.equal(status[0].project, "phase-fixture");
    assert.equal(status[0].runtime.error, "[redacted] 1 true development 3000");
    for (const name of ["systemctl", "ss", "caddy", "journalctl"])
      await writeFile(
        path.join(f.root, "bin", name),
        `#!${process.execPath}\nprocess.stdout.write('systemctl synthetic-private-value 1 true development 3000         end');`,
        { mode: 0o700 },
      );
    const checks = JSON.parse(await f.cli("doctor", "--json"));
    assert.equal(checks.systemctl.ok, true);
    assert.equal(
      checks.systemctl.detail,
      "[redacted] [redacted] 1 true development 3000         end",
    );
    assert.equal(
      (await f.cli("logs")).trim(),
      "[redacted] [redacted] 1 true development 3000         end",
    );
  } finally {
    await f.cleanup();
  }
});

test("Phase redaction belongs to each status row and selected command, leaving a non-opted-in neighbor unchanged", async () => {
  const f = await fixture();
  try {
    await f.cli("plan");
    const own = await f.registered();
    const plainRoot = path.join(f.root, "plain");
    await mkdir(plainRoot);
    await writeFile(
      path.join(plainRoot, "lizardtail.project.json"),
      JSON.stringify({ ...project, project: "plain-project" }),
    );
    await f.cli("plan", "--project-dir", plainRoot);
    const registered = JSON.parse(
      await readFile(path.join(f.root, "s/registry.json"), "utf8"),
    ).instances;
    const plain = Object.values(registered).find(
      (p: any) => p.root === plainRoot,
    ) as import("../src/managed/system.js").Plan;
    for (const p of [own, plain])
      await writeFile(
        path.join(p.dir, "runtime.json"),
        JSON.stringify({ status: "failed", error: "synthetic-phase-value" }),
      );
    const status = JSON.parse(await f.cli("status"));
    assert.equal(
      status.find((row: any) => row.root === own.root).runtime.error,
      "[redacted]",
    );
    assert.equal(
      status.find((row: any) => row.root === plain.root).runtime.error,
      "synthetic-phase-value",
    );
    for (const name of ["systemctl", "ss", "caddy", "journalctl"])
      await writeFile(
        path.join(f.root, "bin", name),
        `#!${process.execPath}\nprocess.stdout.write('synthetic-phase-value');`,
        { mode: 0o700 },
      );
    assert.equal(
      (await f.cli("logs", "--project-dir", plainRoot)).trim(),
      "synthetic-phase-value",
    );
    assert.equal(
      JSON.parse(await f.cli("doctor", "--project-dir", plainRoot)).systemctl
        .detail,
      "synthetic-phase-value",
    );
    assert.equal((await f.cli("logs")).trim(), "[redacted]");
    await assert.rejects(
      f.cli(
        "exec",
        "--project-dir",
        plainRoot,
        "--",
        process.execPath,
        "-e",
        "process.stderr.write('synthetic-phase-value');process.exit(31)",
      ),
      (e: Error) => {
        assert.ok(e.message.includes("synthetic-phase-value"));
        return true;
      },
    );
  } finally {
    await f.cleanup();
  }
});

test("corrupt Phase state in a different instance does not abort unrelated commands or healthy status rows", async () => {
  const f = await fixture();
  try {
    await f.cli("plan");
    const own = await f.registered();
    const plainRoot = path.join(f.root, "plain");
    await mkdir(plainRoot);
    await writeFile(
      path.join(plainRoot, "lizardtail.project.json"),
      JSON.stringify({ ...project, project: "plain-project" }),
    );
    await f.cli("plan", "--project-dir", plainRoot);
    await writeFile(
      path.join(own.dir, "phase.json"),
      "not-json-synthetic-sensitive",
    );
    await f.cli("plan", "--project-dir", plainRoot);
    await f.cli(
      "exec",
      "--project-dir",
      plainRoot,
      "--",
      process.execPath,
      "-e",
      "process.stdout.write('plain-ok')",
    );
    const rows = JSON.parse(await f.cli("status", "--json"));
    assert.ok(rows.some((row: any) => row.root === plainRoot));
    assert.match(
      rows.find((row: any) => row.root === own.root).runtime.error,
      /Cannot read private Phase state/,
    );
    assert.ok(!JSON.stringify(rows).includes("not-json-synthetic-sensitive"));
    await assert.rejects(f.cli("logs"), /Cannot read private Phase state/);
  } finally {
    await f.cleanup();
  }
});

test("plan up refresh and exec fetch once per invocation even when a second fetch would fail after stop", async () => {
  const f = await fixture();
  try {
    await f.cli("plan");
    const p = await f.registered();
    await writeFile(
      path.join(p.dir, "runtime.json"),
      JSON.stringify({ status: "ready", endpoints: {} }),
    );
    await writeFile(
      path.join(f.root, "bin/systemctl"),
      `#!/bin/sh\nif [ "$2" = "is-active" ]; then printf active; fi\nif [ "$2" = "stop" ]; then touch '${f.root}/stopped'; fi\n`,
      { mode: 0o700 },
    );
    await secondFetchFails(f);
    for (const command of ["plan", "up", "refresh", "exec"]) {
      await writeFile(path.join(f.root, "calls"), "0");
      await f.cli(
        command,
        ...(command === "exec"
          ? [
              "--",
              process.execPath,
              "-e",
              "if(!process.env.API_KEY)process.exit(32)",
            ]
          : []),
      );
      assert.equal(
        await readFile(path.join(f.root, "calls"), "utf8"),
        "1",
        command,
      );
    }
    await stat(path.join(f.root, "stopped"));
  } finally {
    await f.cleanup();
  }
});

test("fork fetches once before stopping, then restarts with that snapshot despite a second-call outage", async () => {
  const f = await fixture();
  try {
    await f.cli("plan");
    const p = await f.registered();
    p.project.database = {
      kind: "postgres",
      image: "fixture",
      features: "shared-readonly",
      migrate: ["true"],
    };
    p.ports.db = 26142;
    const main = {
      ...p,
      id: "0000000000000001",
      instance: "main",
      dir: path.join(f.root, "main-state"),
      unit: "lizardtail-0000000000000001.service",
    };
    await mkdir(main.dir);
    await writeFile(path.join(main.dir, "database.ready"), "{}");
    await writeFile(
      path.join(f.root, "s/registry.json"),
      JSON.stringify({ instances: { [main.id]: main, [p.id]: p } }),
    );
    const ready = await fakeSupervisor(f);
    await ready(p);
    const dump =
      "-- PostgreSQL database dump\n--\n-- PostgreSQL database dump complete\n--\n";
    await writeFile(
      path.join(f.root, "bin/docker"),
      `#!${process.execPath}
const args=process.argv.slice(4), command=args[0];
if(command==='info')process.stdout.write('["rootless"]');
else if(command==='container' && args[1]==='inspect'){
 const name=args[2],id=/^lizardtail-([a-f0-9]{16})-db$/.exec(name)?.[1];
 if(!id)process.exit(17);
 process.stdout.write(JSON.stringify([{Config:{Image:'fixture',Labels:{'dev.lizardtail.instance':id}},State:{Running:true},Mounts:[{Name:name,Destination:'/var/lib/postgresql/data'}]}]));
}else if(command==='exec' && args.includes('pg_dump'))process.stdout.write(${JSON.stringify(dump)});
else if(command!=='exec' && command!=='stop')process.exit(17);
process.stdin.resume();
`,
      { mode: 0o700 },
    );
    await secondFetchFails(f);
    await writeFile(path.join(f.root, "fail"), "");
    await assert.rejects(
      f.cli("db", "fork"),
      /Phase secrets export failed \(23\)/,
    );
    await assert.rejects(stat(path.join(f.root, "stops")), { code: "ENOENT" });
    await assert.rejects(stat(path.join(p.dir, "database.ready")), {
      code: "ENOENT",
    });
    await rm(path.join(f.root, "fail"));
    await writeFile(path.join(f.root, "calls"), "0");
    const result = JSON.parse(await f.cli("db", "fork"));
    assert.equal(result.database, "forked");
    assert.equal(await readFile(path.join(f.root, "calls"), "utf8"), "1");
    await stat(path.join(f.root, "active", p.unit));
  } finally {
    await f.cleanup();
  }
});

test("finish fetches once after fast-forwarding the manifest and reuses it through restart", async () => {
  const f = await fixture();
  try {
    await fakeSupervisor(f);
    const main = path.join(f.root, "main"),
      feature = path.join(f.root, "feature"),
      integrate = path.join(f.root, "integrate"),
      remote = path.join(f.root, "remote.git");
    await mkdir(main);
    const git = (cwd: string, ...args: string[]) =>
      run("git", args, { cwd, env: f.env });
    const at = (cwd: string, instance: string, ...args: string[]) =>
      run(
        process.execPath,
        [
          path.resolve("dist/index.js"),
          ...args,
          "--project-dir",
          cwd,
          "--instance",
          instance,
        ],
        { env: f.env },
      );
    await writeFile(
      path.join(main, "lizardtail.project.json"),
      JSON.stringify(f.manifest),
    );
    await git(main, "init", "-b", "main");
    await git(main, "config", "user.name", "Lizardtail test");
    await git(main, "config", "user.email", "lizardtail-test@example.invalid");
    await git(main, "add", ".");
    await git(main, "commit", "-m", "fixture");
    await git(f.root, "clone", "--bare", main, remote);
    await git(main, "remote", "add", "origin", remote);
    await git(main, "worktree", "add", "-b", "feature", feature);
    await writeFile(
      path.join(feature, "lizardtail.project.json"),
      JSON.stringify({
        ...f.manifest,
        secrets: { ...f.manifest.secrets, env: "Staging" },
      }),
    );
    await git(feature, "add", ".");
    await git(feature, "commit", "-m", "new Phase environment");
    const head = (await git(feature, "rev-parse", "HEAD")).trim();
    await git(main, "worktree", "add", "-b", "integrate", integrate);
    await git(integrate, "merge", "--no-ff", "feature", "-m", "merged");
    const merge = (await git(integrate, "rev-parse", "HEAD")).trim();
    await git(integrate, "push", "origin", "HEAD:main");
    await writeFile(
      path.join(f.root, "bin/gh"),
      `#!${process.execPath}\nconsole.log(JSON.stringify(process.argv[2]==='repo'?{defaultBranchRef:{name:'main'}}:{state:'MERGED',headRefOid:${JSON.stringify(head)},baseRefName:'main',mergeCommit:{oid:${JSON.stringify(merge)}},url:'https://example.invalid/pull/1'}));`,
      { mode: 0o700 },
    );
    await at(main, "main", "up");
    await at(feature, "feature", "up");
    await secondFetchFails(f, "Staging");
    await at(feature, "feature", "finish", "--pr", "1");
    assert.equal(await readFile(path.join(f.root, "calls"), "utf8"), "1");
    assert.equal((await git(main, "rev-parse", "HEAD")).trim(), merge);
    const instances = Object.values(
      JSON.parse(await readFile(path.join(f.root, "s/registry.json"), "utf8"))
        .instances,
    ) as import("../src/managed/system.js").Plan[];
    const mainPlan = instances.find((p) => p.instance === "main")!,
      featurePlan = instances.find((p) => p.instance === "feature")!;
    assert.equal(mainPlan.project.secrets?.env, "Staging");
    await stat(path.join(f.root, "active", mainPlan.unit));
    assert.equal(
      JSON.parse(
        await readFile(path.join(featurePlan.dir, "finish.json"), "utf8"),
      ).stage,
      "cleaned",
    );
  } finally {
    await f.cleanup();
  }
});

test("doctor reports unreadable own Phase state and plan repairs it with a lost-history warning", async () => {
  const f = await fixture();
  try {
    await f.cli("plan");
    const p = await f.registered();
    for (const name of ["systemctl", "ss", "caddy"])
      await writeFile(
        path.join(f.root, "bin", name),
        `#!${process.execPath}\nprocess.stdout.write('fixture-ready');`,
        { mode: 0o700 },
      );
    for (const corrupt of [
      "not-json-synthetic-sensitive",
      '{"env":null,"redactions":[123]}',
    ]) {
      await writeFile(path.join(p.dir, "phase.json"), corrupt);
      const diagnose = spawnSync(
        process.execPath,
        [path.resolve("dist/index.js"), "doctor", "--instance", "fixture"],
        { cwd: f.root, env: f.env, encoding: "utf8", timeout: 10000 },
      );
      assert.equal(diagnose.status, 1);
      const checks = JSON.parse(diagnose.stdout);
      assert.equal(checks.phase.ok, false);
      assert.match(checks.phase.detail, /Cannot read private Phase state/);
      assert.ok(!diagnose.stdout.includes("not-json-synthetic-sensitive"));
      const repair = spawnSync(
        process.execPath,
        [path.resolve("dist/index.js"), "plan", "--instance", "fixture"],
        { cwd: f.root, env: f.env, encoding: "utf8", timeout: 10000 },
      );
      assert.equal(repair.status, 0, repair.stderr);
      JSON.parse(repair.stdout);
      assert.match(repair.stderr, /earlier values.*redact/);
      assert.ok(!repair.stderr.includes("not-json-synthetic-sensitive"));
      assert.equal(
        JSON.parse(await readFile(path.join(p.dir, "phase.json"), "utf8")).env
          .API_KEY,
        "synthetic-phase-value",
      );
      assert.equal(
        (await stat(path.join(p.dir, "phase.json"))).mode & 0o777,
        0o600,
      );
      const healthy = JSON.parse(await f.cli("doctor"));
      assert.equal(healthy.phase.ok, true);
    }
  } finally {
    await f.cleanup();
  }
});

test("direct up scopes Phase redaction without managed and does not leak it into the caller", async () => {
  const f = await fixture();
  try {
    await f.cli("plan");
    const p = await f.registered();
    await writeFile(
      path.join(f.root, "bin/systemctl"),
      `#!/bin/sh\n[ "$2" != "is-active" ]\n`,
      { mode: 0o700 },
    );
    await writeFile(
      path.join(f.root, "bin/ss"),
      `#!${process.execPath}\nprocess.exit(0)`,
      { mode: 0o700 },
    );
    await writeFile(
      path.join(f.root, "bin/caddy"),
      `#!${process.execPath}\nprocess.stderr.write('synthetic-phase-value');process.exit(33)`,
      { mode: 0o700 },
    );
    const result = await run(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import {up} from ${JSON.stringify(new URL("../dist/managed/cli.js", import.meta.url).href)};import {redact} from ${JSON.stringify(new URL("../dist/managed/system.js", import.meta.url).href)};let error;try{await up(${JSON.stringify(p)})}catch(e){error=e.message}process.stdout.write(JSON.stringify({error,after:redact('synthetic-phase-value')}));`,
      ],
      { env: f.env },
    );
    const { error, after } = JSON.parse(result);
    assert.match(error, /redacted/);
    assert.ok(!error.includes("synthetic-phase-value"));
    assert.equal(
      after,
      "synthetic-phase-value",
      "the direct up scope must not contaminate the caller",
    );
  } finally {
    await f.cleanup();
  }
});
