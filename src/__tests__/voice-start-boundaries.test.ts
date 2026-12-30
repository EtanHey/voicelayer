import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { describeMicTouching as describe } from "./setup/live-host-guard";

const fixture = join(import.meta.dir, "fixtures", "voice-start-child.ts");
const children: ReturnType<typeof Bun.spawn>[] = [];
let dir: string;

function start(role: string, timeout = 5500) {
  const child = Bun.spawn([process.execPath, fixture, role, dir], {
    env: process.env, stdout: "ignore", stderr: "inherit", timeout, killSignal: "SIGKILL",
  });
  children.push(child);
  return child;
}

async function result(role: string, child = start(role)) {
  expect(await child.exited).toBe(0);
  return JSON.parse(readFileSync(join(dir, role + ".json"), "utf8"));
}

describe("isolated voice startup", () => {
  beforeEach(() => {
    const run = process.env.VOICELAYER_TEST_RUN_ROOT;
    if (!run || process.env.VOICELAYER_TEST_ISOLATED !== "1") throw Error("preload required");
    dir = mkdtempSync(join(run, "start-"));
  });
  afterEach(async () => {
    for (const child of children.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await child.exited;
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  for (const role of ["empty", "partial"]) {
    test(`booking recovers after ENOSPC leaves an ${role} lock`, async () => {
      expect(await result(role)).toEqual({ injected: true, refused: true, success: true, owner: "second" });
    }, 6500);
  }

  test("an idle legacy Ask booking cannot block independent F5 dictation", async () => {
    const holder = start("holder", 10500);
    const deadline = performance.now() + 3500;
    while (!existsSync(join(dir, "idle"))) {
      if (holder.exitCode !== null || performance.now() >= deadline) throw Error("Ask never became idle");
      await Bun.sleep(5);
    }
    const duringIdle = await result("f5");
    expect(holder.exitCode).toBeNull();
    writeFileSync(join(dir, "finish"), "");
    expect(await result("holder", holder)).toEqual({ kind: "answered", prompts: 1, captures: 1 });
    const accepted = { outcome: "accept", captures: 1 };
    expect(await result("after")).toEqual(accepted);
    expect(duringIdle).toEqual(accepted);
  }, 16500);

  for (const role of ["fast", "stall"]) {
    test(`cold recording reaches VAD within budget with a ${role} format probe`, async () => {
      const take = await result(role, start(role, 7500));
      expect(take.seen).toBe("x");
      expect(take.format).toEqual({ sampleRate: role === "fast" ? 48000 : 16000, channels: 1 });
      expect(take.elapsed).toBeLessThan(2000);
    }, 8500);
  }
});
