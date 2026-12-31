import { afterEach, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { basename, join } from "node:path";
import { benchHomes } from "../scripts/bench-homes";
import { testTmp } from "../src/__tests__/setup/test-tmp";

const fixtures: string[] = [];
function scratch() {
  const root = fs.mkdtempSync(testTmp("bench-homes-"));
  fixtures.push(root);
  return root;
}
afterEach(() => {
  for (const root of fixtures.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

for (const [prefix, mode] of [["release-to-text-", ""], ["side-", ""], ["polish-", "retain"]] as const)
it.skipIf(process.platform !== "darwin")(`protects a stopped ${prefix} worker until the inherited lock closes (${mode || "kill"})`, async () => {
  const project = scratch();
  const root = join(project, ".build.noindex");
  const parent = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "fixtures/bench-home-parent.ts"), project, prefix, mode], {
    env: { ...process.env, HOME: project }, stdout: "pipe", stderr: "inherit",
  });
  const reader = parent.stdout.getReader();
  let worker: number | undefined;
  let home: string;
  try {
    const ready: { home: string; pid: number } = JSON.parse(new TextDecoder().decode((await reader.read()).value));
    home = ready.home;
    worker = ready.pid;
    process.kill(ready.pid, "SIGSTOP");
    parent.kill("SIGKILL");
    await parent.exited;
    benchHomes(root, [prefix]);
    expect(fs.existsSync(home)).toBe(true);
  } finally {
    if (parent.exitCode === null && !parent.signalCode) parent.kill("SIGKILL");
    if (worker) process.kill(worker, "SIGKILL");
    await parent.exited;
    if (worker) {
      for (let i = 0; i < 100; i++) {
        try { process.kill(worker, 0); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") break;
          throw error;
        }
        await Bun.sleep(5);
      }
    }
  }
  benchHomes(root, [prefix]);
  expect(fs.existsSync(home)).toBe(false);
});

it("reports a failed marker restore separately from removal", () => {
  const homes = benchHomes(scratch(), ["new-"]);
  const home = homes.create("new-");
  const warn = spyOn(console, "error").mockImplementation(() => {});
  const remove = spyOn(fs, "rmSync").mockImplementationOnce(() => {
    fs.unlinkSync(join(home, ".bench-owner.json"));
    throw Object.assign(new Error(), { code: "EACCES" });
  });
  const write = spyOn(fs, "writeFileSync").mockImplementationOnce(() => {
    throw Object.assign(new Error(), { code: "ENOSPC" });
  });
  try {
    homes.cleanup();
    expect(warn.mock.calls.flat().join(" ")).toContain("EACCES");
    expect(warn.mock.calls.flat().join(" ")).toMatch(new RegExp("restore.*" + basename(home) + ".*ENOSPC"));
  } finally {
    write.mockRestore();
    remove.mockRestore();
    warn.mockRestore();
  }
});

it("reports failed rollback and rethrows the original marker error", () => {
  const homes = benchHomes(scratch(), ["new-"]);
  const original = new Error("marker failed");
  const warn = spyOn(console, "error").mockImplementation(() => {});
  const remove = spyOn(fs, "rmSync").mockImplementationOnce(() => {
    throw Object.assign(new Error(), { code: "EPERM" });
  });
  const write = spyOn(fs, "writeFileSync").mockImplementationOnce(() => { throw original; });
  try {
    expect(() => homes.create("new-")).toThrow(original);
    expect(warn.mock.calls.flat().join(" ")).toMatch(/roll back.*new-.*EPERM/);
  } finally {
    write.mockRestore();
    remove.mockRestore();
    warn.mockRestore();
  }
});
