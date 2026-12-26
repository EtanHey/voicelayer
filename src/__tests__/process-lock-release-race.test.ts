// A daemon that is shutting down while its successor starts, just after macOS deleted the lock file.
// Each order is forced: a process stops inside a real file step until the test lets it go on.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { TEST_TMP } from "./setup/test-tmp";

const PROCESS_LOCK_MODULE = join(import.meta.dir, "..", "process-lock.ts");
const children: ReturnType<typeof Bun.spawn>[] = [];
let dir = "";
let path = "";

beforeEach(() => {
  dir = mkdtempSync(join(TEST_TMP, "lock-release-"));
  path = join(dir, "mcp.pid");
});
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child.exited;
  }
  rmSync(dir, { recursive: true, force: true });
});

const CHILD = `
import { mock } from "bun:test";
import * as real from "fs";
const fs = { ...real };
const [role, path, dir] = process.argv.slice(2);
let armed = false;
const stopHere = () => {
  if (!armed) return;
  armed = false;
  fs.writeFileSync(dir + "/" + role + ".stopped", "");
  while (!fs.existsSync(dir + "/" + role + ".go")) Bun.sleepSync(1);
};
mock.module("fs", () => ({ ...fs, default: fs,
  readFileSync(file, ...rest) {
    try { return fs.readFileSync(file, ...rest); }
    catch (error) { if (role === "old" && file === path) stopHere(); throw error; }
  },
  linkSync(from, to) { fs.linkSync(from, to); if (role === "new" && to === path) stopHere(); },
}));
const lock = await import(${JSON.stringify(PROCESS_LOCK_MODULE)});
if (role === "old") {
  lock.acquireProcessLock(path);
  fs.unlinkSync(path); // the nightly cleaner
  armed = true;
  lock.releaseProcessLock(path); // stops after reading "missing"
  console.log("{}");
} else {
  armed = true;
  const { acquired } = lock.acquireProcessLock(path, { killAlive: false }); // stops after linking its file
  if (fs.existsSync(dir + "/clean")) fs.unlinkSync(path);
  console.log(JSON.stringify({ acquired, owner: lock.isCurrentProcessLockOwner(path) }));
}
await Bun.sleep(60_000); // both stay alive until the test has looked
`;

/** Start one daemon and wait until it stands inside its file step. */
async function stoppedDaemon(role: "old" | "new") {
  const script = join(dir, "daemon.ts");
  writeFileSync(script, CHILD);
  const child = Bun.spawn([process.execPath, script, role, path, dir], { stdout: "pipe", stderr: "ignore", env: process.env });
  children.push(child);
  while (!existsSync(join(dir, `${role}.stopped`))) {
    if (child.exitCode !== null) throw new Error(`${role} daemon exited early`);
    await Bun.sleep(2);
  }
  return {
    pid: child.pid,
    async finish(): Promise<{ acquired?: boolean; owner?: boolean }> {
      writeFileSync(join(dir, `${role}.go`), "");
      const { value } = await child.stdout.getReader().read();
      return JSON.parse(new TextDecoder().decode(value));
    },
  };
}

const filePid = () => JSON.parse(readFileSync(path, "utf-8")).pid;

test("a release that read no file leaves the successor's file alone", async () => {
  const oldDaemon = await stoppedDaemon("old");
  const newDaemon = await stoppedDaemon("new");
  expect(filePid()).toBe(newDaemon.pid);
  await oldDaemon.finish();
  expect(filePid()).toBe(newDaemon.pid);
  expect(await newDaemon.finish()).toEqual({ acquired: true, owner: true });
}, 15_000);

test("a start whose fresh file is deleted at once keeps its claim and puts it back", async () => {
  const newDaemon = await stoppedDaemon("new");
  rmSync(path); // as a daemon of an older version does when it releases in this order
  expect(await newDaemon.finish()).toEqual({ acquired: true, owner: true });
  expect(filePid()).toBe(newDaemon.pid);
}, 15_000);

test("a start whose fresh file is replaced gives up its claim, also when that file is gone before its first check", async () => {
  const newDaemon = await stoppedDaemon("new");
  writeFileSync(path, JSON.stringify({ pid: process.pid, startedAt: "other owner" }));
  writeFileSync(join(dir, "clean"), "");
  expect((await newDaemon.finish()).owner).toBe(false);
  expect(existsSync(path)).toBe(false);
}, 15_000);
