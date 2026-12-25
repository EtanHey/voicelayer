/** One journal row per finished decode: how long it waited, how long the model worked, what memory came back. Numbers only. */
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { ParakeetBackend } from "../parakeet-backend";
import { parakeetServer, ParakeetServer, type DecodeRow } from "../parakeet-server";
import { beginRecognizerMaintenance, configureRecognizerBusyProbe, finishRecognizerTransition } from "../recognizer-state";
import { getBackend, resetBackendCache } from "../stt";
import { testTmp } from "./setup/test-tmp";

const servers: ParakeetServer[] = [];
afterEach(async () => { for (const server of servers.splice(0)) await server.shutdown(); });
function make(onDecode: (row: DecodeRow) => void) {
  const root = testTmp("decode-row"), child = join(root, "child.mjs");
  mkdirSync(root, { recursive: true });
  writeFileSync(child, `import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  const r = JSON.parse(line), p = r.audio_path; let out = { id: r.id, ok: true, ready: true, protocol: 1, pid: process.pid };
  if (r.op === 'transcribe') {
    if (p === 'slow' || p.endsWith('.wav')) await Bun.sleep(150);
    if (p === 'broken') out = { id: r.id, ok: false, code: 'RuntimeError' };
    else out = { ...out, text: 'private words', complete: true, input_frames: 32000, covered_frames: 32000, sample_rate: 16000, last_token_end_s: 2, inference_s: 0.25, language: null,
      ...(p === 'old' ? {} : { memory: p === 'odd' ? { pushed_out_mb: 'many', decompressed_mb: -1, swapped_in_mb: 2 } : { pushed_out_mb: 900, decompressed_mb: 850, swapped_in_mb: 40, note: 'private words' } }) };
  }
  process.stdout.write(JSON.stringify(out) + '\\n');
}`);
  const server = new ParakeetServer({ command: [process.execPath, child], startupMs: 3000, requestMs: 2000, stopMs: 1000,
    idleSeconds: () => 600, unloadWhenIdle: () => false, isBusy: () => false, onDecode });
  servers.push(server);
  return server;
}

/** Runs takes down the live path, from the backend to the recognizer, with only the model replaced (150 ms per take). */
async function live(run: (wav: string, rows: DecodeRow[]) => Promise<void>) {
  const rows: DecodeRow[] = [], server = make(row => rows.push(row));
  const wav = join(testTmp("decode-row"), "take.wav"), b = Buffer.alloc(64044, 1);
  b.write("RIFF"); b.writeUInt32LE(64036, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(64000, 40);
  writeFileSync(wav, b);
  await server.start();
  const spy = spyOn(parakeetServer, "transcribe").mockImplementation((...args) => server.transcribe(...args));
  try { await run(wav, rows); } finally { spy.mockRestore(); }
}

test("a take's decode and a silent wake-up each leave one row, with nothing but numbers", async () => {
  const rows: DecodeRow[] = [], server = make(row => rows.push(row));
  await server.transcribe("take");
  expect(await server.wake("silence", () => true)).toBe("woken");
  expect(rows.map(({ waited_ms: _, ...row }) => row)).toEqual([
    { silent: false, audio_ms: 2000, inference_ms: 250, pushed_out_mb: 900, decompressed_mb: 850, swapped_in_mb: 40 },
    { silent: true, audio_ms: 2000, inference_ms: 250, pushed_out_mb: 900, decompressed_mb: 850, swapped_in_mb: 40 }]);
  expect(JSON.stringify(rows)).not.toContain("private");
});

test("time in the queue counts as waiting, not as recognition", async () => {
  const rows: DecodeRow[] = [], server = make(row => rows.push(row));
  await server.start();
  await Promise.all([server.transcribe("slow"), server.transcribe("take")]);
  expect(rows[0]!.waited_ms).toBeLessThan(100);
  expect(rows[1]!.waited_ms).toBeGreaterThanOrEqual(140);
  expect(rows[1]!.inference_ms).toBe(250);
});

test("a take behind another take in the backend's own queue counts that wait", async () => {
  await live(async (wav, rows) => {
    const unused = { name: "unused", isAvailable: async () => true, transcribe: async () => { throw new Error("Whisper must not run"); } };
    const backend = new ParakeetBackend({ fallbackBackend: unused, env: () => ({ QA_VOICE_WHISPER_LANG: "en" }) });
    await Promise.all([backend.transcribe(wav), backend.transcribe(wav)]);
    expect(rows).toHaveLength(2);
    expect(rows[1]!.waited_ms).toBeGreaterThanOrEqual(140);
    expect(rows[1]!.waited_ms - rows[0]!.waited_ms).toBeGreaterThanOrEqual(140);
  });
});

test("a take behind the model load on his return counts that wait", async () => {
  const before = process.env.QA_VOICE_STT_BACKEND;
  process.env.QA_VOICE_STT_BACKEND = "parakeet"; resetBackendCache(); configureRecognizerBusyProbe(() => null);
  try {
    await live(async (wav, rows) => {
      const backend = await getBackend();
      beginRecognizerMaintenance();
      const take = backend.transcribe(wav);
      try { await Bun.sleep(150); } finally { finishRecognizerTransition(); }
      expect((await take).text).toBe("private words");
      expect(rows).toHaveLength(1);
      expect(rows[0]!.waited_ms).toBeGreaterThanOrEqual(140);
    });
  } finally {
    if (before === undefined) delete process.env.QA_VOICE_STT_BACKEND; else process.env.QA_VOICE_STT_BACKEND = before;
    resetBackendCache();
  }
});

test("unknown or impossible memory numbers are null, a failed decode leaves no row, and a broken log costs the take nothing", async () => {
  const rows: DecodeRow[] = [], server = make(row => { rows.push(row); throw new Error("disk full"); });
  expect((await server.transcribe("old")).text).toBe("private words");
  await server.transcribe("odd");
  expect(rows.map(row => [row.pushed_out_mb, row.decompressed_mb, row.swapped_in_mb])).toEqual([[null, null, null], [null, null, 2]]);
  await server.transcribe("broken").catch(() => {});
  expect(rows).toHaveLength(2);
});

test.skipIf(process.platform !== "darwin")("the worker reads its graphics memory from the kernel, not a neighbouring number, and without root", async () => {
  const proc = Bun.spawn(["python3", "-B", join(import.meta.dir, "recognizer-decode-row.py")], { env: process.env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect([stderr, code]).toEqual(["", 0]);
  const { real, words, read, cost, unknown } = JSON.parse(stdout);
  expect(real).toHaveLength(3);
  for (const value of real) expect(value >= 0 && value < 64 * 2 ** 30).toBe(true);
  // The stand-in kernel puts a different number in every field, so reading a neighbour gives another name.
  expect(words).toBe(93);
  expect(read).toEqual(["ledger_tag_graphics_footprint_compressed", "decompressions", "ledger_swapins"]);
  expect(cost).toEqual({ pushed_out_mb: 3, decompressed_mb: 500, swapped_in_mb: 200 });
  expect(unknown).toBeNull();
});
