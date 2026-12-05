// Main reset as a journaled state machine. Every step is an injected operation,
// so each phase's recovery is testable by "crashing" between any two steps.
//
// The journal is written before the fence goes up and advanced after each
// phase; a rerun resumes from the recorded phase:
//   fencing   nothing destroyed yet: (re)fence and take a verified backup.
//             A failure here restores the original access and removes the
//             journal, so main is exactly as before.
//   backed-up the verified backup is pinned: recreate, migrate, seed (a rerun
//             repeats all three on a fresh database).
//   seeded    data is final: restore the journaled access only.
//   unfenced  done: re-enable shared readers, remove the journal, prune and
//             restart the preview. Never drops the database again.

export type ResetPhase = "fencing" | "backed-up" | "seeded" | "unfenced";
export interface Access {
  /** The `app` database ACL before the fence (aclitem[] text); null if unknown. */
  acl: string | null;
  owner: string | null;
}
export interface ResetJournal extends Access {
  phase: ResetPhase;
  at: string;
  /** Whether main's preview was running, so the reset restarts it. */
  running: boolean;
  backup?: string;
  /** Set once the backup was restored successfully into a throwaway cluster. */
  verified?: boolean;
}
export interface ResetOps {
  load(): Promise<ResetJournal | null>;
  save(journal: ResetJournal): Promise<void>;
  clear(): Promise<void>;
  running(): Promise<boolean>;
  /** Stop main's preview services (and its database container). */
  stop(): Promise<void>;
  /** Start main's preview again. */
  start(): Promise<void>;
  startDatabase(): Promise<void>;
  access(): Promise<Access>;
  fence(): Promise<void>;
  /**
   * A complete backup that restores cleanly, keeping the pre-fence access;
   * undefined when there is nothing to back up.
   */
  backup(original: Access): Promise<string | undefined>;
  exists(file: string): Promise<boolean>;
  recreate(owner: string | null): Promise<void>;
  migrate(): Promise<void>;
  seed(): Promise<void>;
  mark(): Promise<void>;
  unfence(acl: string | null): Promise<void>;
  retention(): Promise<void>;
  revalidate(): Promise<void>;
  log(message: string): void;
}

export async function runReset(ops: ResetOps) {
  let j = await ops.load();
  if (j) {
    if (j.phase === "backed-up" && j.backup && !(await ops.exists(j.backup)))
      throw Error(
        `Pre-reset backup ${j.backup} is missing; restore main deliberately before resetting`,
      );
    ops.log(
      `Resuming the interrupted reset at phase ${j.phase}; pre-reset backup ${j.backup ?? "(none)"} stays pinned`,
    );
  } else {
    const running = await ops.running();
    await ops.startDatabase();
    j = {
      phase: "fencing",
      at: new Date().toISOString(),
      running,
      ...(await ops.access()),
    };
    await ops.save(j);
  }
  if (j.phase === "fencing") {
    try {
      await ops.stop();
      await ops.startDatabase();
      await ops.fence();
      const backup = await ops.backup(j);
      j = { ...j, phase: "backed-up", backup, verified: true };
      await ops.save(j);
      if (backup) ops.log(`Backed up main to ${backup}`);
    } catch (e) {
      // Nothing was destroyed: put main back exactly as it was.
      const original = j;
      try {
        await ops.startDatabase();
        await ops.unfence(original.acl);
        await ops.clear();
        await ops.revalidate();
      } catch (undo) {
        throw Error(
          `Main reset stopped before changing data, and restoring access failed; rerun lizardtail db reset --instance main. ${String(e)}; ${String(undo)}`,
        );
      }
      if (original.running) await ops.start().catch(() => {});
      throw Error(
        `Main reset stopped before changing data; main's original access is restored. ${String(e)}`,
      );
    }
  }
  if (j.phase === "backed-up") {
    try {
      await ops.stop();
      await ops.startDatabase();
      await ops.fence();
      await ops.recreate(j.owner);
      await ops.migrate();
      await ops.seed();
      await ops.mark();
    } catch (e) {
      throw Error(
        `Main reset failed; pre-reset backup ${j.backup ?? "(none)"} is kept. Fix the cause and rerun lizardtail db reset --instance main to resume. ${String(e)}`,
      );
    }
    j = { ...j, phase: "seeded" };
    await ops.save(j);
  }
  if (j.phase === "seeded") {
    await ops.startDatabase();
    await ops.unfence(j.acl);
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
