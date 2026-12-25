/** One journal row per finished decode: how long it waited, how long the model worked, what memory came back. Numbers only. */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { ParakeetServer, type DecodeRow } from "../parakeet-server";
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
    if (p === 'slow') await Bun.sleep(150);
    if (p === 'broken') out = { id: r.id, ok: false, code: 'RuntimeError' };
    else out = { ...out, text: 'private words', complete: true, input_frames: 32000, covered_frames: 32000, sample_rate: 16000, last_token_end_s: 1, inference_s: 0.25, language: null,
      ...(p === 'old' ? {} : { memory: p === 'odd' ? { pushed_out_mb: 'many', decompressed_mb: -1, swapped_in_mb: 2 } : { pushed_out_mb: 900, decompressed_mb: 850, swapped_in_mb: 40, note: 'private words' } }) };
  }
  process.stdout.write(JSON.stringify(out) + '\\n');
}`);
  const server = new ParakeetServer({ command: [process.execPath, child], startupMs: 3000, requestMs: 2000, stopMs: 1000,
    idleSeconds: () => 600, unloadWhenIdle: () => false, isBusy: () => false, onDecode });
  servers.push(server);
  return server;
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

test("unknown or impossible memory numbers are null, a failed decode leaves no row, and a broken log costs the take nothing", async () => {
  const rows: DecodeRow[] = [], server = make(row => { rows.push(row); throw new Error("disk full"); });
  expect((await server.transcribe("old")).text).toBe("private words");
  await server.transcribe("odd");
  expect(rows.map(row => [row.pushed_out_mb, row.decompressed_mb, row.swapped_in_mb])).toEqual([[null, null, null], [null, null, 2]]);
  await server.transcribe("broken").catch(() => {});
  expect(rows).toHaveLength(2);
});

test.skipIf(process.platform !== "darwin")("the worker reads its own memory from the kernel, without root", async () => {
  const proc = Bun.spawn(["python3", "-B", join(import.meta.dir, "recognizer-decode-row.py")], { env: process.env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect([stderr, code]).toEqual(["", 0]);
  const { start, grown, bytes, cost, unknown } = JSON.parse(stdout);
  for (const counts of [start, grown]) {
    expect(counts).toHaveLength(3);
    for (const value of counts) expect(value >= 0 && value < 64 * 2 ** 30).toBe(true);
  }
  expect(bytes).toBe(64 * 2 ** 20);
  expect(cost).toEqual({ pushed_out_mb: 3, decompressed_mb: 500, swapped_in_mb: 200 });
  expect(unknown).toBeNull();
});
