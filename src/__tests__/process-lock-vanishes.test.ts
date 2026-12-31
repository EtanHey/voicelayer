// macOS's nightly tmp_cleaner deletes a PID file older than three days while its daemon still runs.
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "fs";
import { join } from "path";
import { acquireProcessLock, isCurrentProcessLockOwner, releaseProcessLock } from "../process-lock";
import { TEST_TMP } from "./setup/test-tmp";

const PROCESS_LOCK_MODULE = join(import.meta.dir, "..", "process-lock.ts");
const children: ReturnType<typeof Bun.spawn>[] = [];
let dir = "";
let path = "";

beforeEach(() => {
  dir = mkdtempSync(join(TEST_TMP, "lock-vanishes-"));
  path = join(dir, "mcp.pid");
});
afterEach(async () => {
  releaseProcessLock(path);
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child.exited;
  }
  rmSync(dir, { recursive: true, force: true });
});

/** The lock record of a live process that is not this one. */
function otherOwner(): string {
  const child = Bun.spawn(["/bin/sleep", "3600"], { stdout: "ignore", stderr: "ignore", env: process.env });
  children.push(child);
  return JSON.stringify({ pid: child.pid, startedAt: "other owner" });
}

describe("process lock file deleted under a live owner", () => {
  it("stays the owner and puts the same record back, privately and without leftovers", () => {
    acquireProcessLock(path);
    const written = readFileSync(path, "utf-8");
    expect(JSON.parse(written).pid).toBe(process.pid);
    for (let night = 0; night < 2; night++) {
      unlinkSync(path);
      expect(isCurrentProcessLockOwner(path)).toBe(true);
      expect(readFileSync(path, "utf-8")).toBe(written);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(readdirSync(dir)).toEqual(["mcp.pid"]);
    }
    releaseProcessLock(path);
    expect(existsSync(path)).toBe(false);
  });

  it("is not the owner once the file names another live process, and never takes it back", () => {
    acquireProcessLock(path);
    const other = otherOwner();
    unlinkSync(path);
    writeFileSync(path, other);
    expect(isCurrentProcessLockOwner(path)).toBe(false);
    expect(readFileSync(path, "utf-8")).toBe(other);
    // The other owner released it, or the cleaner took it: this process had still lost the lock.
    unlinkSync(path);
    expect(isCurrentProcessLockOwner(path)).toBe(false);
    expect(existsSync(path)).toBe(false);
  });

  it("a refused acquire ends an earlier claim", () => {
    acquireProcessLock(path);
    writeFileSync(path, otherOwner());
    expect(acquireProcessLock(path, { killAlive: false }).acquired).toBe(false);
    unlinkSync(path);
    expect(isCurrentProcessLockOwner(path)).toBe(false);
    expect(existsSync(path)).toBe(false);
  });

  it("a starting process judges an owner that appears after it saw no file, and does not overwrite it", () => {
    const other = otherOwner();
    // The start stamps its record after it saw no file and before it creates one: the other owner lands there.
    const stamp = spyOn(Date.prototype, "toISOString").mockImplementationOnce(() => {
      writeFileSync(path, other, { flag: "wx" });
      return "stamp";
    });
    try {
      const result = acquireProcessLock(path, { killAlive: false });
      expect(stamp).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ acquired: false, killedStale: false, stalePid: JSON.parse(other).pid });
      expect(readFileSync(path, "utf-8")).toBe(other);
      expect(isCurrentProcessLockOwner(path)).toBe(false);
    } finally {
      stamp.mockRestore();
    }
  });

  it("a lost create followed by a missing file leaves the third live owner's record intact", () => {
    const third = otherOwner();
    // Only A (the child) sees the file hooks. B is this test process, C is a live sibling.
    const script = join(dir, "contender.ts");
    writeFileSync(script, `
      import { mock } from "bun:test";
      import * as real from "fs";
      const fs = { ...real };
      const [path, second, third] = process.argv.slice(2);
      let lost = false;
      let published = false;
      mock.module("fs", () => ({ ...fs, default: fs,
        linkSync(from, to) {
          if (to !== path || lost) return fs.linkSync(from, to);
          fs.writeFileSync(path, second, { flag: "wx" });
          try { fs.linkSync(from, to); }
          catch (error) {
            if (error.code === "EEXIST") {
              lost = true;
              fs.unlinkSync(path);
            }
            throw error;
          }
        },
        readFileSync(file, ...args) {
          try { return fs.readFileSync(file, ...args); }
          catch (error) {
            if (file === path && lost && !published && error.code === "ENOENT") {
              fs.writeFileSync(path, third, { flag: "wx" });
              published = true;
            }
            throw error;
          }
        },
      }));
      const lock = await import(${JSON.stringify(PROCESS_LOCK_MODULE)});
      const result = lock.acquireProcessLock(path, { killAlive: false });
      console.log(JSON.stringify({ published, result }));
    `);
    const second = JSON.stringify({ pid: process.pid, startedAt: "second owner" });
    const child = Bun.spawnSync([process.execPath, script, path, second, third], { env: process.env });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    const { published, result } = JSON.parse(child.stdout.toString());
    expect(published).toBe(true);
    expect({ result, record: readFileSync(path, "utf-8") }).toEqual({
      result: { acquired: false, killedStale: false, stalePid: JSON.parse(third).pid },
      record: third,
    });
  });

  it("a start that finds its own PID in the file holds the lock too", () => {
    writeFileSync(path, JSON.stringify({ pid: process.pid, startedAt: "earlier" }));
    expect(acquireProcessLock(path).acquired).toBe(true);
    unlinkSync(path);
    expect(isCurrentProcessLockOwner(path)).toBe(true);
  });

  it("release ends the claim, with the file present, already gone, or taken over", () => {
    for (const state of ["present", "gone", "taken over"]) {
      acquireProcessLock(path);
      if (state === "gone") unlinkSync(path);
      if (state === "taken over") writeFileSync(path, otherOwner());
      releaseProcessLock(path);
      if (state === "taken over") unlinkSync(path);
      expect([state, isCurrentProcessLockOwner(path)]).toEqual([state, false]);
      expect(existsSync(path)).toBe(false);
    }
  });

  it("asking never takes a lock this process did not acquire", () => {
    expect(isCurrentProcessLockOwner(path)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
    // Holding one lock says nothing about another path.
    acquireProcessLock(path);
    expect(isCurrentProcessLockOwner(join(dir, "other.pid"))).toBe(false);
    expect(readdirSync(dir)).toEqual(["mcp.pid"]);
  });

  it("a damaged file is not a missing file", () => {
    acquireProcessLock(path);
    for (const damaged of ["", "{", "{}"]) {
      writeFileSync(path, damaged);
      expect(isCurrentProcessLockOwner(path)).toBe(false);
      expect(readFileSync(path, "utf-8")).toBe(damaged);
    }
  });

  it("the test path guard still answers first", () => {
    acquireProcessLock(path);
    unlinkSync(path);
    const target = join(dir, "target");
    symlinkSync(target, path);
    expect(() => isCurrentProcessLockOwner(path)).toThrow(/test PID lock refused/);
    expect(existsSync(target)).toBe(false);
    unlinkSync(path);
  });

  it("an unwritable directory is logged once per outage and answers no", () => {
    acquireProcessLock(path);
    const log = spyOn(console, "error").mockImplementation(() => {});
    const failures = () => log.mock.calls.filter(call => /could not write.*PID lock/i.test(String(call[0]))).length;
    try {
      unlinkSync(path);
      chmodSync(dir, 0o500);
      for (let i = 0; i < 3; i++) expect(isCurrentProcessLockOwner(path)).toBe(false);
      expect(failures()).toBe(1);
      chmodSync(dir, 0o700);
      expect(isCurrentProcessLockOwner(path)).toBe(true);
      expect(failures()).toBe(1);
    } finally {
      chmodSync(dir, 0o700);
      log.mockRestore();
    }
  });

  it("two former owners writing at the same moment: exactly one wins", () => race("holds"), 30_000);
  it("an owner writing back while another daemon starts: exactly one wins", () => race("starts"), 30_000);
});

/** One process holds 150 locks whose files are gone; it and a second process act on each at one instant. */
async function race(second: "holds" | "starts") {
  const paths = Array.from({ length: 150 }, (_, i) => join(dir, `race-${i}.pid`));
  const script = join(dir, "racer.ts");
  writeFileSync(script, `
import { acquireProcessLock, isCurrentProcessLockOwner } from ${JSON.stringify(PROCESS_LOCK_MODULE)};
import { unlinkSync } from "fs";
const [role, ...paths] = process.argv.slice(2);
if (role === "holds") for (const path of paths) { acquireProcessLock(path); unlinkSync(path); }
console.log("ready");
const input = console[Symbol.asyncIterator]();
const start = Number((await input.next()).value);
const answers = paths.map((path, i) => {
  while (performance.timeOrigin + performance.now() < start + i * 2) {}
  return role === "holds" ? isCurrentProcessLockOwner(path) : acquireProcessLock(path, { killAlive: false }).acquired;
});
console.log(JSON.stringify(answers));
// Stay alive until both have answered: a dead owner may rightly be replaced.
await input.next();
`);
  const racers: { pid: number; send: (line: string) => void; line: () => Promise<string> }[] = [];
  for (const role of ["holds", second]) {
    const child = Bun.spawn([process.execPath, script, role, ...paths], {
      stdin: "pipe", stdout: "pipe", stderr: "ignore", env: process.env,
    });
    children.push(child);
    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const line = async () => {
      while (!buffer.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) throw new Error("racer exited early");
        buffer += decoder.decode(value, { stream: true });
      }
      const end = buffer.indexOf("\n");
      const text = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      return text;
    };
    // One at a time: the first has deleted its files before the second takes the same locks.
    expect(await line()).toBe("ready");
    racers.push({ pid: child.pid, line, send: text => { child.stdin.write(`${text}\n`); child.stdin.flush(); } });
  }
  const start = Date.now() + 100;
  for (const racer of racers) racer.send(String(start));
  const answers: boolean[][] = [];
  for (const racer of racers) answers.push(JSON.parse(await racer.line()));
  paths.forEach((racePath, i) => {
    expect([i, answers.filter(answer => answer[i]).length]).toEqual([i, 1]);
    expect(JSON.parse(readFileSync(racePath, "utf-8")).pid).toBe(racers[answers[0][i] ? 0 : 1].pid);
  });
}
