// Main reset by swap-by-rename: main's data is never destroyed. A fresh,
// fenced database is created next to it, the original is renamed aside as
// main's previous database (`app_prev_<ts>`), the fresh one takes the name
// `app`, and only then are migrate and seed run. They therefore reach the new
// database even when a project derives its database name from somewhere other
// than DATABASE_URL.
//
// Every step is an injected operation, so each phase is testable by
// "crashing" between any two steps. Recovery reads the catalog (by OID) plus
// the journal phase:
//   prepared   nothing renamed: quiesce, dump, create the fenced
//              app_reset_<ts>_<attempt> (its OID is journaled right after
//              CREATE) and give it the original's database settings.
//   created    rename app -> app_prev_<ts> (recorded in the ledger first),
//              then the new database -> app.
//   swapped    migrate and seed into the new app (still fenced).
//   migrating  a migrate/seed did not finish. A project command may have
//              granted access and a client may have written to it, so it is
//              never dropped: it is renamed to app_failed_<ts>_<attempt>,
//              recorded in the ledger (retention governs it), and a fresh
//              database is created and swapped in.
//   seeded     migrate and seed done; the next step makes the new app
//              reachable, so `exposing` is journaled first.
//   exposing   replay the previous database's ACL.
//   unfenced   re-enable readers, end the journal, prune, restart.
// Only a database this reset created, whose current OID equals the journaled
// OID and on which no project command ever ran, is ever dropped. Anything
// else is left alone and reported. From `seeded` on, --restore-previous swaps
// instead of dropping and keeps the replacement as a newer previous database;
// the ledger records whether its ACL was ever replayed, and a later restore
// promotes an entry without one only after replaying and verifying it.

export interface Entry {
  oid: number;
  shape?: unknown;
}
export type Catalog = Record<string, Entry>;
export interface ResetNames {
  app: string;
  prev: string;
  /** Prefix of this reset's new databases; each attempt adds `_<attempt>`. */
  reset: string;
  /** Prefix under which an attempt that ran project commands is kept. */
  failed: string;
}
export type ResetPhase =
  | "prepared"
  | "created"
  | "swapped"
  | "migrating"
  | "seeded"
  | "exposing"
  | "unfenced";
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
  /** Attempt counter; each attempt creates a database with a new name. */
  attempt?: number;
  /** The database the current attempt creates, journaled before CREATE. */
  resetName?: string;
  /** Its OID, journaled right after CREATE. Without it, it is never dropped. */
  resetOid?: number;
  /** Extra plain dump of the original data. */
  backup?: string;
  /** --restore-previous started aborting this reset; only it may finish. */
  aborting?: boolean;
}
export interface RestoreJournal {
  kind: "restore";
  phase: "restoring";
  at: string;
  ts: number;
  running: boolean;
  /** The previous database to bring back, and its OID (from the ledger). */
  from: string;
  fromOid: number;
  /** The current app's OID; it is kept aside as a new previous database. */
  appOid: number;
  /** Whether the current app's ACL is verified (recorded in the ledger). */
  appAcl: boolean;
  /** `from` never had its ACL replayed: replay it from the current app. */
  replayAcl: boolean;
}
export type Journal = ResetJournal | RestoreJournal;
/** A ledger entry: one of main's previous databases. */
export interface Previous {
  name: string;
  oid: number;
  /** Its database ACL was verified (the original's, or replayed and compared). */
  acl: boolean;
}
export interface ResetOps {
  load(): Promise<Journal | null>;
  /** Durable: on disk before it returns. */
  save(journal: Journal): Promise<void>;
  clear(): Promise<void>;
  running(): Promise<boolean>;
  /** Stop main's preview services if they run. */
  stop(): Promise<void>;
  start(): Promise<void>;
  startDatabase(): Promise<void>;
  names(ts: number): ResetNames;
  catalog(): Promise<Catalog>;
  /** Refuse a reset this design cannot carry over exactly (ACL, settings). */
  preflight(): Promise<void>;
  /** Newest previous database recorded in the ledger that still exists. */
  previous(): Promise<Previous | undefined>;
  /**
   * Record (durably) that `name` with `oid` is one of main's previous (or
   * failed) databases, and whether its ACL is verified.
   */
  remember(name: string, oid: number, acl: boolean): Promise<void>;
  forget(name: string): Promise<void>;
  /** Shared login off and no client session on main's database. */
  quiesce(): Promise<void>;
  /** Plain dump of the current app before the swap. */
  backup(): Promise<string | undefined>;
  /** Create a fenced empty database shaped like the original; returns its OID. */
  create(name: string, shape: unknown): Promise<number>;
  /** Drop `name` only if it is still the database with `oid`. */
  drop(name: string, oid: number): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** Give `to` the database-level settings of `from` (while `to` is fenced). */
  copySettings(from: string, to: string): Promise<void>;
  migrate(): Promise<void>;
  seed(): Promise<void>;
  mark(): Promise<void>;
  /** Give `to` the database ACL of `from`; this makes `to` reachable. */
  copyAccess(from: string, to: string): Promise<void>;
  /** Refuse unless copyAccess can carry `name`'s ACL over exactly. */
  assertAclCopyable(name: string): Promise<void>;
  retention(): Promise<void>;
  revalidate(): Promise<void>;
  log(message: string): void;
}

/** Phases in which the new database's ACL was never replayed. */
const UNEXPOSED: ResetPhase[] = ["prepared", "created", "swapped", "migrating"];

const unexpected = (n: ResetNames, cat: Catalog) =>
  Error(
    `Main's databases are not in a state this reset created (${Object.keys(cat).sort().join(", ") || "none"}; expected ${n.app}/${n.prev}); not changing anything`,
  );
const leftAlone = (name: string) =>
  `Left ${name} alone: this reset created it, but its OID was not journaled before the interruption, so it cannot be proven to be the same database. Inspect it and drop it by hand.`;

async function settle(ops: ResetOps) {
  await ops.stop();
  await ops.startDatabase();
  await ops.quiesce();
}

/**
 * Drop the current attempt's database if it is provably this reset's own
 * (journaled OID, same name). Otherwise keep it and return a note to report.
 */
async function dropAttempt(ops: ResetOps, j: ResetJournal, cat: Catalog) {
  if (!j.resetName || !cat[j.resetName]) return undefined;
  if (j.resetOid !== undefined && cat[j.resetName].oid === j.resetOid) {
    await ops.drop(j.resetName, j.resetOid);
    return undefined;
  }
  return leftAlone(j.resetName);
}

/**
 * A migrate or seed ran on the current attempt (now `app`), so it is never
 * dropped: rename it to app_failed_<ts>_<attempt> and record it in the ledger.
 * Without `app`, it was already set aside (or a later attempt is being built);
 * with the original back as `app`, an interrupted abort already got past it.
 */
async function setAsideFailed(ops: ResetOps, j: ResetJournal) {
  const n = ops.names(j.ts);
  const cat = await ops.catalog();
  if (!cat[n.app] || cat[n.app].oid === j.appOid) return;
  const failed = `${n.failed}_${j.attempt ?? 0}`;
  if (cat[n.app].oid !== j.resetOid || cat[failed]) throw unexpected(n, cat);
  await ops.remember(failed, j.resetOid, false);
  await ops.rename(n.app, failed);
  ops.log(
    `Kept the failed attempt as ${failed}: a migrate or seed ran on it, so it may hold writes. Retention removes it like a previous database; inspect or drop it by hand.`,
  );
}

/** Name of the database that currently holds main's original data, by OID. */
function originalName(cat: Catalog, j: ResetJournal) {
  return Object.keys(cat).find((k) => cat[k].oid === j.appOid);
}

async function createFresh(ops: ResetOps, j: ResetJournal) {
  const n = ops.names(j.ts);
  const cat = await ops.catalog();
  const note = await dropAttempt(ops, j, cat);
  if (note) ops.log(note);
  const attempt = (j.attempt ?? 0) + 1;
  const resetName = `${n.reset}_${attempt}`;
  if (cat[resetName]) throw unexpected(n, cat);
  j = { ...j, attempt, resetName, resetOid: undefined };
  await ops.save(j);
  const resetOid = await ops.create(resetName, j.shape);
  j = { ...j, resetOid };
  await ops.save(j);
  const source = originalName(await ops.catalog(), j);
  if (!source) throw unexpected(n, await ops.catalog());
  await ops.copySettings(source, resetName);
  j = { ...j, phase: "created" };
  await ops.save(j);
  return j;
}

export async function runReset(ops: ResetOps) {
  let j = await ops.load();
  if (j?.kind === "restore")
    throw Error(
      "A restore of main's previous database is pending; rerun lizardtail db reset --instance main --restore-previous",
    );
  if (j?.aborting)
    throw Error(
      "Aborting the interrupted reset and putting main's previous database back is pending; rerun lizardtail db reset --instance main --restore-previous",
    );
  if (j)
    ops.log(
      `Resuming the interrupted reset at phase ${j.phase}; main's previous data stays intact`,
    );
  else {
    const running = await ops.running();
    await ops.startDatabase();
    await ops.preflight();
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
      // The journal on disk is the truth (createFresh journals the new OID).
      let original = j;
      const notes: string[] = [];
      try {
        const saved = await ops.load();
        if (saved?.kind === "reset") original = saved;
        const note = await dropAttempt(ops, original, await ops.catalog());
        if (note) notes.push(note);
        await ops.revalidate();
        await ops.clear();
      } catch (undo) {
        throw Error(
          `Main reset stopped before changing main, and cleaning up failed; rerun lizardtail db reset --instance main. ${String(e)}; ${String(undo)}`,
        );
      }
      if (original.running) await ops.start().catch(() => {});
      throw Error(
        `Main reset stopped before changing main; main was not changed. ${String(e)}${notes.length ? " " + notes.join(" ") : ""}`,
      );
    }
  }
  try {
    if (j.phase === "migrating") {
      // The new app was partly migrated or seeded: keep it aside as a failed
      // attempt and build a fresh one.
      await settle(ops);
      await setAsideFailed(ops, j);
      j = await createFresh(ops, j);
    }
    if (j.phase === "created") {
      await settle(ops);
      let cat = await ops.catalog();
      if (cat[n.app]?.oid === j.appOid && !cat[n.prev]) {
        await ops.remember(n.prev, j.appOid, true);
        await ops.rename(n.app, n.prev);
        cat = await ops.catalog();
      }
      if (
        j.resetName &&
        cat[j.resetName]?.oid === j.resetOid &&
        !cat[n.app] &&
        cat[n.prev]?.oid === j.appOid
      ) {
        await ops.rename(j.resetName, n.app);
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
    // Journaled before the ACL replay makes the new app reachable: from here
    // on it is never dropped, only swapped away.
    j = { ...j, phase: "exposing" };
    await ops.save(j);
  }
  if (j.phase === "exposing") {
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
 * Put main's previous database back. A pending reset on which no project
 * command ran is aborted: its own database (journaled OID) is dropped and the
 * original renamed back; one that ran migrate or seed is kept as a failed
 * attempt. From `seeded` on, and after a completed reset, the current
 * database is kept aside as a newer previous database instead (nothing is
 * dropped), so the swap can be repeated. A previous database whose ACL was
 * never replayed is promoted only together with a verified replay of the
 * current database's ACL.
 */
export async function restorePrevious(ops: ResetOps) {
  let j = await ops.load();
  const swapTo = async (
    running: boolean,
    from: Previous,
    appOid: number,
    appAcl: boolean,
  ) => {
    // The current database is kept as app_prev_<ts>; never reuse `from`'s name.
    let ts = Date.now();
    while (ops.names(ts).prev === from.name) ts++;
    const r: RestoreJournal = {
      kind: "restore",
      phase: "restoring",
      at: new Date().toISOString(),
      ts,
      running,
      from: from.name,
      fromOid: from.oid,
      appOid,
      appAcl,
      replayAcl: !from.acl,
    };
    await ops.save(r);
    return r;
  };
  if (!j) {
    const running = await ops.running();
    await ops.startDatabase();
    const from = await ops.previous();
    const cat = await ops.catalog();
    const app = cat[ops.names(0).app];
    if (!from) throw Error("Main has no previous database");
    if (!app) throw Error("Main has no current database");
    // The ledger's OID is the one journaled; the catalog must still agree.
    if (cat[from.name]?.oid !== from.oid)
      throw Error(
        `${from.name} is no longer the database recorded in main's ledger; nothing was changed`,
      );
    if (!from.acl)
      await ops.assertAclCopyable(ops.names(0).app).catch((e) => {
        throw Error(
          `${from.name} never had main's database ACL replayed (it was set aside before its reset made it reachable), and the current database's ACL cannot be carried over to it: ${String(e).replace(/^Error: /, "")}. Nothing was changed.`,
        );
      });
    j = await swapTo(running, from, app.oid, true);
  } else if (j.kind === "reset" && !UNEXPOSED.includes(j.phase)) {
    // The replacement may have been reachable: keep it, swap the original in.
    const n = ops.names(j.ts);
    j = await swapTo(
      j.running,
      { name: n.prev, oid: j.appOid, acl: true },
      j.resetOid!,
      j.phase === "unfenced",
    );
  } else if (j.kind === "reset" && !j.aborting) {
    // From here on the original may be back as `app`: only this abort may
    // finish, a resumed reset would find main in a state it did not create.
    j = { ...j, aborting: true };
    await ops.save(j);
  }
  await settle(ops);
  let cat = await ops.catalog();
  const notes: string[] = [];
  if (j.kind === "restore") {
    const n = ops.names(j.ts);
    if (cat[n.app]?.oid === j.appOid && !cat[n.prev]) {
      // Never move the current database aside unless `from` can take its place.
      if (cat[j.from]?.oid !== j.fromOid) throw unexpected(n, cat);
      await ops.remember(n.prev, j.appOid, j.appAcl);
      await ops.rename(n.app, n.prev);
      cat = await ops.catalog();
    }
    if (cat[j.from]?.oid === j.fromOid && !cat[n.app]) {
      await ops.rename(j.from, n.app);
      cat = await ops.catalog();
    }
    if (cat[n.app]?.oid !== j.fromOid) throw unexpected(n, cat);
    // Compared exactly; until it succeeds the journal stays and a rerun
    // repeats it (the promoted database is still fenced meanwhile).
    if (j.replayAcl) await ops.copyAccess(n.prev, n.app);
    await ops.forget(j.from);
  } else {
    // Abort a reset whose new database was never reachable.
    const n = ops.names(j.ts);
    if (j.phase === "migrating") await setAsideFailed(ops, j);
    else if (j.resetOid !== undefined && cat[n.app]?.oid === j.resetOid)
      await ops.drop(n.app, j.resetOid);
    cat = await ops.catalog();
    const note = await dropAttempt(ops, j, cat);
    if (note) notes.push(note);
    cat = await ops.catalog();
    if (!cat[n.app] && cat[n.prev]?.oid === j.appOid) {
      await ops.rename(n.prev, n.app);
      cat = await ops.catalog();
    }
    if (cat[n.app]?.oid !== j.appOid) throw unexpected(n, cat);
    await ops.forget(n.prev);
  }
  ops.log(`Restored main's previous database`);
  await ops.mark();
  await ops.revalidate();
  await ops.clear();
  await ops.retention();
  if (j.running) await ops.start();
  for (const note of notes) ops.log(note);
}
