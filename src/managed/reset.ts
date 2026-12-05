// Main reset by swap-by-rename: main's data is never destroyed. A fresh,
// fenced database is created next to it, the original is renamed aside as
// main's previous database (`app_prev_<ts>`; for SQLite `backup-<ts>.sqlite`),
// the fresh one takes the name `app`, and only then are migrate and seed run.
// They therefore reach the new database even when a project derives its
// database name from somewhere other than DATABASE_URL.
//
// Every step is an injected operation, so each phase is testable by
// "crashing" between any two steps. Recovery reads the catalog (which of
// app, app_prev_<ts> and app_reset_<ts> exist, by OID) plus the journal phase:
//   prepared   nothing renamed: quiesce, optional dump, create the fenced
//              app_reset_<ts>. A failure drops only that and restores main.
//   created    rename app -> app_prev_<ts>, then app_reset_<ts> -> app.
//   swapped    migrate and seed into the new app.
//   migrating  a migrate/seed did not finish: drop that new app (by OID),
//              create a fresh one and swap it in again.
//   seeded     replay the previous database's ACL (grantors preserved).
//   unfenced   re-enable readers, end the journal, prune, restart.
// The only databases ever dropped are ones this reset created.

export interface Entry {
  oid: number;
  shape?: unknown;
}
export type Catalog = Record<string, Entry>;
export interface ResetNames {
  app: string;
  prev: string;
  reset: string;
}
export type ResetPhase =
  "prepared" | "created" | "swapped" | "migrating" | "seeded" | "unfenced";
export interface ResetJournal {
  kind: "reset";
  phase: ResetPhase;
  at: string;
  ts: number;
  /** Whether main's preview was running, so the reset restarts it. */
  running: boolean;
  /** OID of main's original database (becomes the previous database). */
  appOid: number;
  /** Owner, encoding and locale of the original, for the fresh database. */
  shape?: unknown;
  /** OID of the fresh database this reset created. */
  resetOid?: number;
  /** Optional extra plain dump of the original data. */
  backup?: string;
}
export interface RestoreJournal {
  kind: "restore";
  phase: "restoring";
  at: string;
  ts: number;
  running: boolean;
  /** The previous database to bring back, and its OID. */
  from: string;
  fromOid: number;
  /** The current app's OID; it is kept aside as a new previous database. */
  appOid: number;
}
export type Journal = ResetJournal | RestoreJournal;
export interface ResetOps {
  load(): Promise<Journal | null>;
  save(journal: Journal): Promise<void>;
  clear(): Promise<void>;
  running(): Promise<boolean>;
  /** Stop main's preview services if they run. */
  stop(): Promise<void>;
  start(): Promise<void>;
  startDatabase(): Promise<void>;
  names(ts: number): ResetNames;
  catalog(): Promise<Catalog>;
  /** Newest previous database (or file), if any. */
  previous(): Promise<string | undefined>;
  /** Shared login off and no client session on main's database. */
  quiesce(): Promise<void>;
  /** Optional plain dump of the current app before the swap. */
  backup(): Promise<string | undefined>;
  /** Create a fenced empty database shaped like the original; returns its OID. */
  create(name: string, shape: unknown): Promise<number>;
  /** Drop `name` only if it is still the database with `oid`. */
  drop(name: string, oid: number): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  migrate(): Promise<void>;
  seed(): Promise<void>;
  mark(): Promise<void>;
  /** Give `to` the database ACL of `from`, grantors preserved. */
  copyAccess(from: string, to: string): Promise<void>;
  retention(): Promise<void>;
  revalidate(): Promise<void>;
  log(message: string): void;
}

const unexpected = (n: ResetNames, cat: Catalog) =>
  Error(
    `Main's databases are not in a state this reset created (${Object.keys(cat).sort().join(", ") || "none"}; expected ${n.app}/${n.prev}/${n.reset}); not changing anything`,
  );

async function settle(ops: ResetOps) {
  await ops.stop();
  await ops.startDatabase();
  await ops.quiesce();
}

async function createFresh(ops: ResetOps, j: ResetJournal) {
  const n = ops.names(j.ts);
  const cat = await ops.catalog();
  // The name is unique to this journal: an existing one is this reset's own.
  if (cat[n.reset]) await ops.drop(n.reset, cat[n.reset].oid);
  const resetOid = await ops.create(n.reset, j.shape);
  const next: ResetJournal = { ...j, phase: "created", resetOid };
  await ops.save(next);
  return next;
}

export async function runReset(ops: ResetOps) {
  let j = await ops.load();
  if (j?.kind === "restore")
    throw Error(
      "A restore of main's previous database is pending; rerun lizardtail db reset --instance main --restore-previous",
    );
  if (j)
    ops.log(
      `Resuming the interrupted reset at phase ${j.phase}; main's previous data stays intact`,
    );
  else {
    const running = await ops.running();
    await ops.startDatabase();
    const ts = Date.now();
    const n = ops.names(ts);
    const app = (await ops.catalog())[n.app];
    if (!app) throw Error("Main has no database to reset");
    j = {
      kind: "reset",
      phase: "prepared",
      at: new Date().toISOString(),
      ts,
      running,
      appOid: app.oid,
      shape: app.shape,
    };
    await ops.save(j);
  }
  const n = ops.names(j.ts);
  if (j.phase === "prepared") {
    try {
      await settle(ops);
      if (!j.backup) {
        const backup = await ops.backup();
        if (backup) {
          j = { ...j, backup };
          await ops.save(j);
          ops.log(`Dumped main to ${backup}`);
        }
      }
      j = await createFresh(ops, j);
    } catch (e) {
      // Nothing was renamed: drop only this reset's own database, put main back.
      const original = j;
      try {
        const cat = await ops.catalog();
        if (cat[n.reset]) await ops.drop(n.reset, cat[n.reset].oid);
        await ops.revalidate();
        await ops.clear();
      } catch (undo) {
        throw Error(
          `Main reset stopped before changing main, and cleaning up failed; rerun lizardtail db reset --instance main. ${String(e)}; ${String(undo)}`,
        );
      }
      if (original.running) await ops.start().catch(() => {});
      throw Error(
        `Main reset stopped before changing main; nothing was changed. ${String(e)}`,
      );
    }
  }
  try {
    if (j.phase === "migrating") {
      // The new app was partly migrated or seeded: replace it with a fresh one.
      await settle(ops);
      const cat = await ops.catalog();
      if (cat[n.app] && cat[n.app].oid === j.resetOid)
        await ops.drop(n.app, j.resetOid);
      else if (cat[n.app]) throw unexpected(n, cat);
      j = await createFresh(ops, j);
    }
    if (j.phase === "created") {
      await settle(ops);
      let cat = await ops.catalog();
      if (cat[n.app]?.oid === j.appOid && !cat[n.prev]) {
        await ops.rename(n.app, n.prev);
        cat = await ops.catalog();
      }
      if (cat[n.reset]?.oid === j.resetOid && !cat[n.app]) {
        await ops.rename(n.reset, n.app);
        cat = await ops.catalog();
      }
      if (cat[n.app]?.oid !== j.resetOid || cat[n.prev]?.oid !== j.appOid)
        throw unexpected(n, cat);
      j = { ...j, phase: "swapped" };
      await ops.save(j);
    }
    if (j.phase === "swapped") {
      await settle(ops);
      j = { ...j, phase: "migrating" };
      await ops.save(j);
      await ops.migrate();
      await ops.seed();
      await ops.mark();
      j = { ...j, phase: "seeded" };
      await ops.save(j);
    }
  } catch (e) {
    throw Error(
      `Main reset did not finish; main's previous data is intact (${n.prev} once swapped). Fix the cause and rerun lizardtail db reset --instance main to resume, or add --restore-previous to put it back. ${String(e)}`,
    );
  }
  if (j.phase === "seeded") {
    await ops.startDatabase();
    await ops.copyAccess(n.prev, n.app);
    j = { ...j, phase: "unfenced" };
    await ops.save(j);
  }
  // Readers rejoin before the journal goes; after it, only retention (which
  // also runs with every later backup) and restarting the preview remain.
  await ops.startDatabase();
  await ops.revalidate();
  await ops.clear();
  await ops.retention();
  if (j.running) await ops.start();
}

/**
 * Put main's previous database back. With a pending reset this aborts it:
 * this reset's own new database is dropped and the original renamed back.
 * After a completed reset the current database is kept aside as a new
 * previous database (nothing is dropped), so the swap can be repeated.
 */
export async function restorePrevious(ops: ResetOps) {
  let j = await ops.load();
  if (!j) {
    const running = await ops.running();
    await ops.startDatabase();
    const from = await ops.previous();
    const cat = await ops.catalog();
    const ts = Date.now();
    const app = cat[ops.names(ts).app];
    if (!from || !cat[from]) throw Error("Main has no previous database");
    if (!app) throw Error("Main has no current database");
    j = {
      kind: "restore",
      phase: "restoring",
      at: new Date().toISOString(),
      ts,
      running,
      from,
      fromOid: cat[from].oid,
      appOid: app.oid,
    };
    await ops.save(j);
  }
  const n = ops.names(j.ts);
  await settle(ops);
  let cat = await ops.catalog();
  if (j.kind === "restore") {
    if (cat[n.app]?.oid === j.appOid && !cat[n.prev]) {
      await ops.rename(n.app, n.prev);
      cat = await ops.catalog();
    }
    if (cat[j.from]?.oid === j.fromOid && !cat[n.app]) {
      await ops.rename(j.from, n.app);
      cat = await ops.catalog();
    }
    if (cat[n.app]?.oid !== j.fromOid) throw unexpected(n, cat);
  } else {
    if (cat[n.app] && cat[n.app].oid === j.resetOid)
      await ops.drop(n.app, j.resetOid);
    if (cat[n.reset]) await ops.drop(n.reset, cat[n.reset].oid);
    cat = await ops.catalog();
    if (!cat[n.app] && cat[n.prev]?.oid === j.appOid) {
      await ops.rename(n.prev, n.app);
      cat = await ops.catalog();
    }
    if (cat[n.app]?.oid !== j.appOid) throw unexpected(n, cat);
  }
  ops.log(`Restored main's previous database`);
  await ops.mark();
  await ops.revalidate();
  await ops.clear();
  if (j.running) await ops.start();
}
