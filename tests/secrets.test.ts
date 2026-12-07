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

test("Phase values are redacted from status doctor logs and exec errors including short multiline and rotated values", async () => {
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
      for (const value of ["synthetic-phase-value", "xy", "first", "second"])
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

test("service stream redacts short multiline overlapping and escaped Phase values across chunks", async () => {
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
  assert.equal(output, "safe [redacted] [redacted] [redacted] [redacted] done");
});
