import { afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createWavBuffer } from "../input";
import { ParakeetBackend } from "../parakeet-backend";
import { EARLY_YIELD_MS, ParakeetServer, parakeetServer } from "../parakeet-server";
import { testTmp } from "./setup/test-tmp";

const root = testTmp("cancel-drain");
const fixture = join(root, "worker.mjs"), take = join(root, "take.wav");
const servers: ParakeetServer[] = [];

beforeAll(() => {
  mkdirSync(root, { recursive: true });
  writeFileSync(take, createWavBuffer(new Uint8Array(32000).fill(4)));
  writeFileSync(fixture, `import { createInterface } from "node:readline";
import { existsSync, writeFileSync } from "node:fs";
const [mode, marker] = process.argv.slice(2);
for await (const line of createInterface({ input: process.stdin })) {
  const { id, op, audio_path } = JSON.parse(line);
  if (op === "health") {
    console.log(JSON.stringify({ id, ok: true, ready: true, protocol: 1, pid: process.pid }));
    continue;
  }
  const first = !existsSync(marker);
  const response = JSON.stringify({ id, ok: true, text: first ? "Discard these words." : "Keep the second take and its tail.",
    complete: true, input_frames: 16000, covered_frames: 16000, sample_rate: 16000, last_token_end_s: 1,
    inference_s: first ? 0.3 : 0.01, language: null });
  if (first) {
    if (mode === "split") process.stdout.write(response);
    writeFileSync(marker, "decoding");
    if (mode === "split") {
      while (!existsSync(marker + ".release")) await Bun.sleep(2);
      process.stdout.write("\\n");
      continue;
    }
    await Bun.sleep(Number(mode));
  }
  if (audio_path === "partial-B") process.stdout.write("B-only");
  else console.log(response);
}`);
});
afterEach(async () => { for (const server of servers.splice(0)) await server.shutdown(); });

function scenario(mode: "split" | "300" | "10000") {
  const marker = join(root, crypto.randomUUID()), decodes: number[] = [];
  let starts = 0;
  const server = new ParakeetServer({
    command: () => { starts++; return [process.execPath, fixture, mode, marker]; },
    requestMs: mode === "split" ? 800 : 15_000, unloadWhenIdle: () => false, isBusy: () => false,
    onDecode: row => decodes.push(row.inference_ms),
  });
  servers.push(server);
  const entered = async () => {
    const deadline = performance.now() + 2500;
    while (!existsSync(marker)) {
      if (performance.now() > deadline) throw Error("worker did not start decoding");
      await Bun.sleep(2);
    }
  };
  return { server, entered, starts: () => starts, decodes, release: () => writeFileSync(marker + ".release", "go") };
}

for (const mode of ["300", "10000"] as const) {
  test(`cancel after 50 ms of a ${mode} ms decode, deliver only the next take`, async () => {
    const { server, entered, starts, decodes } = scenario(mode);
    const cancel = new AbortController(), evidence: string[] = [];
    const holds = spyOn(parakeetServer, "foreground").mockImplementation((work, signal) => server.foreground(work, signal));
    const requests = spyOn(parakeetServer, "transcribe").mockImplementation((...args) => server.transcribe(...args));
    const backend = new ParakeetBackend({
      unload: () => server.unload(), env: () => ({ QA_VOICE_WHISPER_LANG: "en" }),
      retainFallback: row => { evidence.push(row.reason); return "fixture"; },
      fallbackBackend: { name: "fixture", isAvailable: async () => true, transcribe: async () => { throw Error("unexpected fallback"); } },
    });
    try {
      const first = backend.transcribe(take, { signal: cancel.signal }).catch(error => error);
      await entered();
      const original = server.pid;
      await Bun.sleep(50);
      const at = performance.now();
      // Capture only the grace deadline installed synchronously by abort.
      // Keep the child's timers, stream draining and replacement on real time.
      const schedule = globalThis.setTimeout;
      const grace: Array<() => void> = [];
      if (mode === "10000") {
        globalThis.setTimeout = ((fire: () => void, ms: number, ...args: unknown[]) => {
          if (ms !== EARLY_YIELD_MS) return schedule(fire, ms, ...args);
          grace.push(fire);
          return undefined;
        }) as typeof setTimeout;
      }
      try { cancel.abort(); } finally { globalThis.setTimeout = schedule; }
      expect(await first).toBe(cancel.signal.reason);
      const settled = performance.now() - at;
      const pending = backend.transcribe(take);
      if (mode === "10000") {
        await Bun.sleep(0);
        expect(grace).toHaveLength(1);
        expect(server.pid).toBe(original);
        expect(starts()).toBe(1);
        grace[0]!();
      }
      const next = await pending;
      const waited = performance.now() - at;
      console.info({ mode, starts: starts(), cancelledMs: Math.round(settled), nextMs: Math.round(waited),
        manualGraceMs: grace.length ? EARLY_YIELD_MS : 0 });
      expect(settled).toBeLessThan(200);
      expect(next.text).toBe("Keep the second take and its tail.");
      expect(evidence).toEqual([]);
      expect(decodes).toEqual([10]);
      expect(starts()).toBe(mode === "300" ? 1 : 2);
      expect(server.pid === original).toBe(mode === "300");
      if (mode === "10000") {
        expect(EARLY_YIELD_MS).toBe(3000);
        expect(waited).toBeLessThan(1800);
      }
    } finally { cancel.abort(); holds.mockRestore(); requests.mockRestore(); }
  }, 8000);
}

test("the cancelled reply ends as B submits, leaving only B's bytes in its timeout evidence", async () => {
  const { server, entered, starts, decodes, release } = scenario("split");
  const cancel = new AbortController();
  const first = server.transcribe("A", undefined, undefined, cancel.signal).catch(error => error);
  await entered();
  cancel.abort();
  const second = server.transcribe("partial-B");
  release();
  const error = await second.catch(cause => cause);
  expect(await first).toBe(cancel.signal.reason);
  expect(error).toMatchObject({ status: "TIMEOUT", attempt: { partial_stdout: "B-only",
    raw_stdout_base64: Buffer.from("B-only").toString("base64") } });
  expect(decodes).toEqual([]);
  expect(starts()).toBe(1);
});

for (const end of ["unload", "shutdown"] as const) {
  test(`${end} interrupts the cancelled decode without waiting for its grace period`, async () => {
    const { server, entered, decodes } = scenario("10000");
    const cancel = new AbortController();
    const first = server.transcribe("A", undefined, undefined, cancel.signal).catch(error => error);
    await entered();
    cancel.abort();
    const at = performance.now();
    await server[end]();
    expect(performance.now() - at).toBeLessThan(1500);
    expect(server.pid).toBeNull();
    expect(decodes).toEqual([]);
    expect(await first).toBe(cancel.signal.reason);
  });
}
