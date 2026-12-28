import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { processStartMs } from "./t3-optf5-proof";

const marker = ".bench-owner.json";
type Owner = { pid: number; started: number; name: string; dev: number; ino: number };

function mark(home: string, owner: Owner) {
  writeFileSync(join(home, marker), JSON.stringify(owner), { flag: "wx", mode: 0o600 });
}

function gone({ pid, started }: Owner) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff || !Number.isFinite(started) || started <= 0) return false;
  try { process.kill(pid, 0); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  // Only a later start proves PID reuse. An unreadable process may still be working.
  try { return processStartMs(pid) > started; } catch { return false; }
}

/** Only direct children we marked. A copied marker does not identify a different folder. */
export function benchHomes(root: string, prefixes: string[]) {
  mkdirSync(root, { recursive: true });
  if (realpathSync(root) !== root) throw new Error("Benchmark scratch must not be linked");
  const mine = new Map<string, Owner>();
  const started = processStartMs(process.pid);

  function remove(home: string, expected?: Owner, retain = false) {
    let owner: Owner;
    try {
      if (realpathSync(root) !== root) return;
      const dir = lstatSync(home);
      const file = join(home, marker);
      if (!dir.isDirectory() || !lstatSync(file).isFile()) return;
      owner = JSON.parse(readFileSync(file, "utf8"));
      if (owner.name !== basename(home) || owner.dev !== dir.dev || owner.ino !== dir.ino) return;
      if (expected ? owner.pid !== expected.pid || owner.started !== expected.started : !gone(owner)) return;
      // A concurrent sweep may have finished while we checked the process.
      const current = lstatSync(home);
      if (!current.isDirectory() || current.dev !== dir.dev || current.ino !== dir.ino) return;
      // A writer may outlive this owner. Revoke permission for the next run's sweep too.
      if (retain) return unlinkSync(file);
    } catch { return; } // Missing, incomplete or unreadable evidence is never permission.
    try {
      rmSync(home, { recursive: true, force: true });
    } catch (error) {
      // A partial recursive removal can already have deleted the marker. Never replace another owner's.
      try {
        const current = lstatSync(home);
        if (current.isDirectory() && current.dev === owner.dev && current.ino === owner.ino && realpathSync(root) === root) {
          mark(home, owner);
        }
      } catch { /* The marker may still exist, or a concurrent sweep may have finished. */ }
      console.error(`Could not remove benchmark home ${JSON.stringify(owner.name)}: ${(error as NodeJS.ErrnoException).code}`);
      return;
    }
    mine.delete(home);
  }

  for (const name of readdirSync(root)) {
    if (prefixes.some(prefix => name.startsWith(prefix))) remove(join(root, name));
  }
  return {
    create(prefix: string) {
      if (!prefixes.includes(prefix) || realpathSync(root) !== root) throw new Error("Unexpected benchmark home");
      const home = mkdtempSync(join(root, prefix));
      const { dev, ino } = lstatSync(home);
      const owner = { pid: process.pid, started, name: basename(home), dev, ino };
      try {
        mark(home, owner);
      } catch (error) {
        try { rmSync(home, { recursive: true, force: true }); }
        catch { /* Preserve the original marker error. */ }
        throw error;
      }
      mine.set(home, owner);
      return home;
    },
    retain(home: string) {
      const owner = mine.get(home);
      if (owner && mine.delete(home)) remove(home, owner, true);
    },
    cleanup() {
      for (const [home, owner] of mine) remove(home, owner);
    },
  };
}
