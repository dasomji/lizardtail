import { stat, lstat, realpath, rm, readdir } from "node:fs/promises";
import path from "node:path";
import { registry, save, run, stateHome, type Plan } from "./system.js";
import { BACKUP } from "./resources.js";
import { unitDir } from "./bridge.js";

const PROBE_TIMEOUT = 10000;
type DockerContexts = Map<string, string | undefined>;
const dockerFailure = (context: string) =>
  `Cannot inspect rootless Docker resources in context ${context} (probe failed or timed out)`;

/** Probe each daemon once per run; a failure blocks all of its candidates. */
async function dockerReady(context: string, contexts: DockerContexts) {
  if (!contexts.has(context)) {
    let failure: string | undefined;
    try {
      const options: unknown = JSON.parse(
        await run(
          "docker",
          [
            "--context",
            context,
            "info",
            "--format",
            "{{json .SecurityOptions}}",
          ],
          { timeout: PROBE_TIMEOUT },
        ),
      );
      if (
        !Array.isArray(options) ||
        !options.some(
          (option: unknown) =>
            typeof option === "string" && option.includes("rootless"),
        )
      )
        throw Error("Docker is not rootless");
    } catch {
      failure = dockerFailure(context);
    }
    contexts.set(context, failure);
  }
  return contexts.get(context);
}

async function resources(p: Plan, contexts: DockerContexts): Promise<string[]> {
  const reasons: string[] = [];
  try {
    const units = await run("systemctl", [
      "--user",
      "list-units",
      "--all",
      "--plain",
      "--no-legend",
      "--no-pager",
      `lizardtail-${p.id}*`,
    ]);
    for (const line of units.trim().split("\n")) {
      const unit = line.trim().split(/\s+/)[0];
      if (unit.startsWith(`lizardtail-${p.id}`))
        reasons.push(`systemd unit: ${unit}`);
    }
  } catch {
    reasons.push(`Cannot inspect systemd user units for lizardtail-${p.id}*`);
  }
  try {
    for (const file of await readdir(unitDir()))
      if (file.startsWith(`lizardtail-${p.id}`))
        reasons.push(`systemd unit file: ${path.join(unitDir(), file)}`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT")
      reasons.push(`Cannot inspect systemd user unit directory: ${unitDir()}`);
  }
  const context = p.host.dockerContext;
  const failure = await dockerReady(context, contexts);
  if (failure) return [...reasons, failure];
  try {
    for (const kind of ["container", "volume"]) {
      for (const filter of [
        `label=dev.lizardtail.instance=${p.id}`,
        `name=^lizardtail-${p.id}-`,
      ]) {
        const names = await run(
          "docker",
          [
            "--context",
            p.host.dockerContext,
            ...(kind === "container" ? ["ps", "--all"] : ["volume", "ls"]),
            "--filter",
            filter,
            "--format",
            kind === "container" ? "{{.Names}}" : "{{.Name}}",
          ],
          { timeout: PROBE_TIMEOUT },
        );
        for (const name of names.trim().split("\n").filter(Boolean))
          reasons.push(`Docker ${kind}: ${name}`);
      }
    }
  } catch {
    // Do not echo probe errors: diagnostics may contain private host output.
    const failure = dockerFailure(context);
    contexts.set(context, failure);
    reasons.push(failure);
  }
  return [...new Set(reasons)];
}

async function dataFiles(dir: string): Promise<string[]> {
  const reasons: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    return [`Cannot inspect state directory: ${dir}`];
  }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) reasons.push(`State symlink: ${file}`);
    else if (
      BACKUP.test(entry.name) ||
      /\.(?:sqlite3?|db|sql|dump|backup|bak)(?:$|[.-])/i.test(entry.name) ||
      /^(?:backups?|imports?|dumps?)(?:$|[.-])/i.test(entry.name)
    )
      reasons.push(`Data file: ${file}`);
    else if (entry.isDirectory()) reasons.push(...(await dataFiles(file)));
  }
  return reasons;
}

/** Refuse aliases and symlinked parents before inspecting any instance files. */
async function safeDirectory(id: string, p: Plan) {
  if (id !== p.id || !/^[a-f0-9]{16}$/.test(id)) return false;
  if (typeof p.dir !== "string" || !p.dir) return false;
  const expected = path.resolve(stateHome(), "i", id);
  if (path.resolve(p.dir) !== expected) return false;
  const home = await realpath(stateHome());
  for (const [file, resolved] of [
    [path.dirname(expected), path.join(home, "i")],
    [expected, path.join(home, "i", id)],
  ]) {
    try {
      const info = await lstat(file);
      if (
        !info.isDirectory() ||
        info.isSymbolicLink() ||
        (await realpath(file)) !== resolved
      )
        return false;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw e;
    }
  }
  return true;
}

async function missing(root: string) {
  try {
    await stat(root);
    return false;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw e;
  }
}

/** Called by managed dispatch while holding the registry lock. */
export async function prune(dryRun = false) {
  const r = await registry();
  const registered = Object.values(r.instances);
  const contexts: DockerContexts = new Map();
  const pruned: { id: string; instance: string; root: string }[] = [];
  const skipped: { id: string; reasons: string[] }[] = [];
  let kept = 0;
  for (const [id, p] of Object.entries(r.instances)) {
    try {
      if (!(await missing(p.root))) {
        kept++;
        continue;
      }
    } catch (e) {
      skipped.push({ id, reasons: [`Cannot inspect checkout: ${p.root}`] });
      continue;
    }
    if (
      typeof p.host?.dockerContext !== "string" ||
      !p.host.dockerContext.trim()
    ) {
      skipped.push({
        id,
        reasons: [
          "Unsafe registration: missing or invalid host Docker context",
        ],
      });
      continue;
    }
    let safe = false;
    try {
      safe = await safeDirectory(id, p);
    } catch {}
    if (!safe) {
      skipped.push({ id, reasons: [`Unsafe state directory: ${p.dir}`] });
      continue;
    }
    const reasons = [
      ...(await resources(p, contexts)),
      ...(await dataFiles(p.dir)),
    ];
    if (p.instance === "main")
      for (const other of registered)
        if (
          other.id !== id &&
          (other.project.project === p.project.project ||
            other.common === p.common)
        )
          reasons.push(`Registered sibling: ${other.id} (${other.instance})`);
    if (reasons.length) {
      skipped.push({ id, reasons });
      continue;
    }
    if (!dryRun) {
      // Recheck after host probes, which may take time. Cooperating writers hold
      // the same lock; recursive rm unlinks symlinks rather than traversing them.
      try {
        if (!(await missing(p.root))) {
          kept++;
          continue;
        }
        if (!(await safeDirectory(id, p))) throw Error("unsafe state");
      } catch {
        skipped.push({
          id,
          reasons: [
            `Checkout or state path changed during inspection: ${p.root}, ${p.dir}`,
          ],
        });
        continue;
      }
      delete r.instances[id];
      await save(r);
      try {
        await rm(p.dir, { recursive: true, force: true });
      } catch {
        r.instances[id] = p;
        await save(r);
        skipped.push({
          id,
          reasons: [`Cannot remove state directory: ${p.dir}`],
        });
        continue;
      }
    }
    pruned.push({ id, instance: p.instance, root: p.root });
  }
  return { pruned, skipped, kept };
}
