import { execFile } from "node:child_process";
import { chmod, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { rememberScopedSecrets, type Plan } from "./system.js";

interface PhaseState {
  env: Record<string, string>;
  /** Previous values still need redaction from retained journals. */
  redactions: string[];
}
const file = (p: Plan) => path.join(p.dir, "phase.json");

async function state(p: Plan): Promise<PhaseState> {
  try {
    const saved: PhaseState = JSON.parse(await readFile(file(p), "utf8"));
    if (
      !saved ||
      !saved.env ||
      typeof saved.env !== "object" ||
      Array.isArray(saved.env) ||
      Object.values(saved.env).some((value) => typeof value !== "string") ||
      !Array.isArray(saved.redactions) ||
      saved.redactions.some((value) => typeof value !== "string")
    )
      throw Error();
    return saved;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT")
      return { env: {}, redactions: [] };
    // JSON parser errors can quote the offending input.
    throw Error(
      "Cannot read private Phase state; re-run plan to resolve secrets",
    );
  }
}

/** Resolve under the invoking host's auth, never in the systemd worker. */
export async function resolveSecrets(p: Plan) {
  const s = p.project.secrets;
  if (!s) return;
  const args = [
    "secrets",
    "export",
    s.appId ? "--app-id" : "--app",
    s.appId ?? s.app!,
    "--env",
    s.env,
    "--format",
    "json",
  ];
  if (s.path !== undefined) args.push("--path", s.path);
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(
      "phase",
      args,
      {
        cwd: p.root,
        env: process.env,
        timeout: 60000,
        maxBuffer: 4 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          // Free-form stderr may consist entirely of an unlabelled secret. No
          // value detector can safely preserve words from it before we know them.
          const code = error.code ?? (error.killed ? "timeout" : "unknown");
          reject(
            Error(
              `Phase secrets export failed (${code}); stderr: ${stderr ? "[redacted]" : "[empty]"}. Check host Phase authentication and app/env access; no cached values used.`,
            ),
          );
        } else resolve(stdout);
      },
    );
  });
  let env: Record<string, string>;
  try {
    env = JSON.parse(stdout);
    if (
      !env ||
      Array.isArray(env) ||
      typeof env !== "object" ||
      !Object.keys(env).length ||
      Object.entries(env).some(
        ([k, v]) =>
          !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ||
          typeof v !== "string" ||
          v.includes("\0") ||
          v.includes("[REDACTED]"),
      )
    )
      throw Error();
  } catch {
    throw Error(
      "Phase export must contain a nonempty JSON object of environment strings with no masked values; no cached values used",
    );
  }
  const old = await state(p).catch(() => {
    console.error(
      "Warning: Replacing unreadable Phase state; earlier values are no longer available for redaction.",
    );
    return { env: {}, redactions: [] };
  });
  const redactions = [
    ...new Set([...old.redactions, ...Object.values(env)]),
  ].filter(Boolean);
  rememberScopedSecrets(redactions);
  await mkdir(p.dir, { recursive: true, mode: 0o700 });
  await chmod(p.dir, 0o700);
  const tmp = file(p) + "." + randomBytes(8).toString("hex") + ".tmp";
  try {
    const fh = await open(tmp, "wx", 0o600);
    try {
      await fh.writeFile(JSON.stringify({ env, redactions }));
    } finally {
      await fh.close();
    }
    await rename(tmp, file(p));
  } finally {
    await rm(tmp, { force: true });
  }
}

/** Only consumers of an already resolved invocation use the private snapshot. */
export async function phaseEnvironment(p: Plan) {
  if (!p.project.secrets) return {};
  const saved = await state(p);
  if (!Object.keys(saved.env).length)
    throw Error("Phase secrets not resolved; run plan first");
  rememberScopedSecrets(saved.redactions);
  return saved.env;
}

export async function phaseSecrets(p: Plan) {
  return (await state(p)).redactions;
}
