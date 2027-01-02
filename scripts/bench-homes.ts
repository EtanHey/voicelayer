import { closeSync, constants, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dlopen, FFIType } from "bun:ffi";
import { basename, dirname, join } from "node:path";
import { processStartMs } from "./t3-optf5-proof";

const marker = ".bench-owner.json";
// The child inherits the marker descriptor on unused stdin. A sweep can
// acquire it only after both parent and child have closed their copies.
function lockMarker(home: string) {
  const fd = openSync(join(home, marker), constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    });
    try {
      if (libc.symbols.flock(fd, 2 | 4) !== 0) throw new Error("Benchmark home is busy");
      return fd;
    } finally { libc.close(); }
  } catch (error) { closeSync(fd); throw error; }
}

function groupFinished(home: string) {
  const path = join(home, ".writer-group");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return true;
  if (!stat.isFile()) return false;
  const group = Number(readFileSync(path, "utf8"));
  if (!Number.isSafeInteger(group) || group <= 1 || group > 0x7fffffff) return false;
  try { process.kill(-group, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}
type Owner = { pid: number; started: number; name: string; dev: number; ino: number };

function mark(home: string, owner: Owner) {
  writeFileSync(join(home, marker), JSON.stringify(owner), { flag: "wx", mode: 0o600 });
}

function report(action: string, name: string, error: unknown) {
  console.error(`Could not ${action} benchmark home ${JSON.stringify(name)}: ${(error as NodeJS.ErrnoException)?.code ?? "unknown error"}`);
}

// Different run names share the scratch folder. The worker inherits its run's
// exclusive lock on stdin, even if the parent dies before it can clean up.
function workerFinished(root: string, home: string) {
  const task = join(home, "task.json");
  try {
    if (!lstatSync(task).isFile()) return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"; // No worker launched yet.
  }
  const { directory } = JSON.parse(readFileSync(task, "utf8"));
  const runs = join(dirname(root), basename(home).startsWith("dictation-rt-")
    ? "docs.local/p1-bench/results" : "docs.local/release-to-text");
  if (process.platform !== "darwin" || typeof directory !== "string" ||
      !/^[a-z0-9-]{1,48}$/.test(basename(directory)) || directory !== join(runs, basename(directory)) ||
      realpathSync(directory) !== directory) return false;
  const lock = join(directory, "run.lock");
  if (!lstatSync(lock).isFile()) return false;
  // Darwin open(2) takes the shared lock atomically. Contention or missing
  // evidence throws into remove's fail-closed path. Never create a new lock.
  const O_SHLOCK = 0x10;
  const fd = openSync(lock, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | O_SHLOCK);
  closeSync(fd);
  return true;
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

  const locks = new Map<string, number>();
  function release(home: string) {
    const fd = locks.get(home);
    if (fd !== undefined) { locks.delete(home); closeSync(fd); }
  }

  function remove(home: string, expected?: Owner) {
    let owner: Owner;
    try {
      if (realpathSync(root) !== root) return;
      const dir = lstatSync(home);
      const file = join(home, marker);
      if (!dir.isDirectory() || !lstatSync(file).isFile()) return;
      owner = JSON.parse(readFileSync(file, "utf8"));
      if (owner.name !== basename(home) || owner.dev !== dir.dev || owner.ino !== dir.ino) return;
      if (expected ? owner.pid !== expected.pid || owner.started !== expected.started : !gone(owner)) return;
      if (!expected && /^(release-to-text-|dictation-rt-)/.test(owner.name) && !workerFinished(root, home)) return;
      if (/^(side-|polish-|dictation-pass-)/.test(owner.name)) {
        closeSync(lockMarker(home));
        if (!groupFinished(home)) return;
      }
      // A concurrent sweep may have finished while we checked the process.
      const current = lstatSync(home);
      if (!current.isDirectory() || current.dev !== dir.dev || current.ino !== dir.ino) return;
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
      } catch (restore) {
        const code = (restore as NodeJS.ErrnoException).code;
        // The original marker may still exist, or another sweep finished.
        if (code !== "EEXIST" && code !== "ENOENT") report("restore marker for", owner.name, restore);
      }
      report("remove", owner.name, error);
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
        catch (rollback) { report("roll back", owner.name, rollback); }
        throw error;
      }
      mine.set(home, owner);
      return home;
    },
    writer(home: string) {
      if (!mine.has(home) || locks.has(home)) throw new Error("Unexpected benchmark writer");
      const fd = lockMarker(home);
      locks.set(home, fd);
      return fd;
    },
    trackGroup(home: string, pid: number) {
      if (!mine.has(home)) throw new Error("Unexpected benchmark group");
      writeFileSync(join(home, ".writer-group"), String(pid), { flag: "wx" });
    },
    retain(home: string) {
      release(home);
      mine.delete(home);
    },
    cleanup() {
      for (const [home, owner] of mine) {
        release(home);
        remove(home, owner);
      }
    },
  };
}
