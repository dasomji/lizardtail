import { spawn } from "node:child_process";
import {
  mkdir,
  readFile,
  writeFile,
  rename,
  access,
  open,
  rm,
} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { AsyncLocalStorage } from "node:async_hooks";
import { defaults, type Host, type Project } from "./config.js";
export const stateHome = () =>
  process.env.LIZARDTAIL_STATE_DIR ??
  path.join(
    process.env.XDG_STATE_HOME ?? path.join(os.homedir(), ".local/state"),
    "lizardtail",
  );
export const hostPath = () =>
  process.env.LIZARDTAIL_HOST_CONFIG ??
  path.join(
    process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"),
    "lizardtail/host.json",
  );
export interface Plan {
  id: string;
  instance: string;
  common: string;
  branch: string;
  root: string;
  project: Project;
  host: Host;
  ports: Record<string, number>;
  origins: Record<string, string>;
  names: Record<string, string>;
  externalPorts: Record<string, number>;
  dir: string;
  unit: string;
  createdAt: string;
}
export interface Registry {
  instances: Record<string, Plan>;
}
export async function json<T>(file: string, fallback?: T): Promise<T> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (e) {
    if (
      (e as NodeJS.ErrnoException).code === "ENOENT" &&
      fallback !== undefined
    )
      return fallback;
    throw e;
  }
}
export async function atomic(file: string, value: unknown) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + "." + process.pid + ".tmp";
  await writeFile(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  await rename(tmp, file);
}
async function syncDir(dir: string) {
  const fh = await open(dir, "r");
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}
/**
 * Like `atomic`, but on disk before it returns: the file is fsynced before the
 * rename and its directory after, so the write survives a crash or power loss
 * that follows. `value === null` removes the file the same way.
 */
export async function durable(file: string, value: unknown) {
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (value === null) {
    await rm(file, { force: true });
  } else {
    const tmp = file + "." + process.pid + ".tmp";
    const fh = await open(tmp, "w", 0o600);
    try {
      await fh.writeFile(JSON.stringify(value, null, 2) + "\n");
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmp, file);
  }
  await syncDir(dir);
}
export async function registry() {
  return json<Registry>(path.join(stateHome(), "registry.json"), {
    instances: {},
  });
}
export async function save(r: Registry) {
  await atomic(path.join(stateHome(), "registry.json"), r);
}
export async function host(): Promise<Host> {
  const h = { ...defaults, ...(await json<Partial<Host>>(hostPath(), {})) };
  if (
    !Number.isInteger(h.portMin) ||
    !Number.isInteger(h.portMax) ||
    h.portMin < 1024 ||
    h.portMax > 65535 ||
    h.portMin > h.portMax ||
    !["service", "port", "none"].includes(h.exposure) ||
    !Array.isArray(h.blockedPorts) ||
    h.blockedPorts.some((p) => !Number.isInteger(p) || p < 1 || p > 65535)
  )
    throw Error("Invalid host policy");
  return h;
}
export async function run(
  cmd: string,
  args: string[] = [],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    input?: string | Buffer;
    timeout?: number;
    /** Read stdin from this file instead of `input`. */
    stdinFile?: string;
    /** Stream stdout bytes to this new private file (created exclusively). */
    stdoutFile?: string;
  } = {},
): Promise<string> {
  const stdin = options.stdinFile ? await open(options.stdinFile, "r") : null;
  const stdout = options.stdoutFile
    ? await open(options.stdoutFile, "wx", 0o600)
    : null;
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(cmd, args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        stdio: [stdin ? stdin.fd : "pipe", stdout ? stdout.fd : "pipe", "pipe"],
      });
      // Decode once at the end: per-chunk decoding splits multi-byte UTF-8.
      const out: Buffer[] = [],
        err: Buffer[] = [];
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(Error(`${cmd} timed out`));
      }, options.timeout ?? 60000);
      child.stdout?.on("data", (b: Buffer) => out.push(b));
      child.stderr!.on("data", (b: Buffer) => err.push(b));
      child.stdin?.on("error", () => {});
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        code === 0
          ? resolve(Buffer.concat(out).toString("utf8"))
          : reject(
              Error(
                // Redact the whole output first: truncating could cut a secret in half.
                `${cmd} failed (${code}): ${redact(Buffer.concat(err).toString("utf8")).slice(-2000)}`,
              ),
            );
      });
      child.stdin?.end(options.input);
    });
  } finally {
    await stdin?.close();
    await stdout?.close();
  }
}
const known = new Set<string>();
const scoped = new AsyncLocalStorage<Set<string>>();
/** Async command/row boundaries prevent one instance's values reaching another. */
export function withSecrets<T>(secrets: string[], fn: () => T): T {
  return scoped.run(new Set([...(scoped.getStore() ?? []), ...secrets]), fn);
}
/** Phase values never enter the legacy process-wide read-only-password set. */
export function rememberScopedSecrets(secrets: string[]) {
  for (const s of secrets) scoped.getStore()?.add(s);
}
/** Values and escaped/line forms that may appear in diagnostics or JSON. */
export function secretForms(secrets: string[]) {
  const trivial = (s: string) =>
    /^(?:\s*|[+-]?(?:\d+(?:\.\d*)?|\.\d+)|true|false|null|undefined|none|yes|no|on|off|development|production|staging|test|localhost)$/i.test(
      s.trim(),
    );
  const eligible = (s: string) =>
    s.trim().length >= 8 && !s.split(/\r?\n/).every(trivial);
  return [
    ...new Set(
      secrets.flatMap((s) =>
        [s, ...s.split(/\r?\n/)]
          .filter(eligible)
          .flatMap((s) => [s, JSON.stringify(s).slice(1, -1)]),
      ),
    ),
  ]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
}
/** Secrets this process must never print. */
export function rememberSecrets(secrets: string[]) {
  for (const s of secretForms(secrets)) (scoped.getStore() ?? known).add(s);
}
/** Replace every occurrence of each secret (diagnostics, logs, status). */
export function redact(text: string, secrets: string[] = []) {
  const forms = secretForms([
    ...secrets,
    ...known,
    ...(scoped.getStore() ?? []),
  ]);
  if (!forms.length) return text;
  return text.replace(
    new RegExp(
      forms.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"),
      "g",
    ),
    "[redacted]",
  );
}
export async function free(port: number): Promise<boolean> {
  const probe = (address: string): Promise<boolean> =>
    new Promise((resolve) => {
      const s = net.createServer();
      s.once("error", (error: NodeJS.ErrnoException) =>
        resolve(
          address === "::1" &&
            ["EAFNOSUPPORT", "EADDRNOTAVAIL"].includes(error.code ?? ""),
        ),
      );
      s.listen({ port, host: address, exclusive: true }, () =>
        s.close(() => resolve(true)),
      );
    });
  return (await probe("127.0.0.1")) && (await probe("::1"));
}
export async function alive(unit: string) {
  try {
    return (
      (await run("systemctl", ["--user", "is-active", unit])).trim() ===
      "active"
    );
  } catch {
    return false;
  }
}
export async function exists(file: string) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}
export async function withLock(args: string[], entry: string) {
  await mkdir(stateHome(), { recursive: true, mode: 0o700 });
  return new Promise<number>((resolve, reject) => {
    const p = spawn(
      "flock",
      [
        "--exclusive",
        "--close",
        path.join(stateHome(), "registry.lock"),
        process.execPath,
        entry,
        "_managed-locked",
        ...args,
      ],
      { stdio: "inherit" },
    );
    p.on("error", reject);
    p.on("exit", (c) => resolve(c ?? 1));
  });
}
