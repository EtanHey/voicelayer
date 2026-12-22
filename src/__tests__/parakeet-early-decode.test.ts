/**
 * p1 capture decode: order-of-events cases through the real ParakeetServer and
 * the real worker protocol and merges, with a model-free decoder. Each final
 * decode is compared with today's whole-file decode of the same bytes.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { testTmp } from "./setup/test-tmp";
import { ParakeetServer, type ParakeetResponse } from "../parakeet-server";
import { EarlyDecodeSession, earlyDecodeEnabled, liveEarlyDecodeSession } from "../parakeet-early-decode";

const SR = 16000;
const root = testTmp("parakeet-early-decode");
mkdirSync(root, { recursive: true });
const windows = join(root, "windows");
const crashFlag = join(root, "crash");
const servers: ParakeetServer[] = [];

function server(delayMs: number): ParakeetServer {
  const instance = new ParakeetServer({
    command: ["python3", "-B", join(import.meta.dir, "parakeet-early-decode-runtime.py"),
      join(import.meta.dir, "..", "parakeet-worker.py"),
      join(import.meta.dir, "fixtures", "mlx-audio-0.6.3", "alignment.py"),
      join(import.meta.dir, "..", "parakeet_merge_bridge.py"), String(delayMs), crashFlag],
    startupMs: 20_000, requestMs: 20_000, idleSeconds: () => 3600, unloadWhenIdle: () => false, isBusy: () => false,
  });
  servers.push(instance);
  return instance;
}

afterAll(async () => { for (const instance of servers) await instance.shutdown(); });

function tickPcm(seconds: number): Uint8Array {
  const frames = Math.round(seconds * SR);
  const pcm = new Uint8Array(frames * 2);
  const view = new DataView(pcm.buffer);
  for (let i = 0; i < frames; i++) view.setInt16(i * 2, Math.floor(i / 160) & 0x7fff, true);
  return pcm;
}

let files = 0;
function wav(pcm: Uint8Array): string {
  const path = join(root, `input-${files++}.wav`);
  const out = new Uint8Array(44 + pcm.byteLength);
  const v = new DataView(out.buffer);
  const tag = (o: number, s: string) => { for (let i = 0; i < 4; i++) out[o + i] = s.charCodeAt(i); };
  tag(0, "RIFF"); v.setUint32(4, 36 + pcm.byteLength, true); tag(8, "WAVE"); tag(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, SR, true);
  v.setUint32(28, SR * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); tag(36, "data");
  v.setUint32(40, pcm.byteLength, true); out.set(pcm, 44);
  writeFileSync(path, out);
  return path;
}

function session(engine: ParakeetServer): EarlyDecodeSession {
  return new EarlyDecodeSession({
    prefetch: (path, start, id, active) => engine.prefetchWindow(path, start, id, active),
    discard: id => engine.discardPrefetch(id),
    directory: () => windows,
  });
}

/** 32 ms recorder chunks, in order, as the capture loop delivers them. */
function feed(take: EarlyDecodeSession, pcm: Uint8Array): void {
  for (let offset = 0; offset < pcm.byteLength; offset += 1024) take.push(pcm.subarray(offset, offset + 1024));
}

async function expectWholeFile(engine: ParakeetServer, pcm: Uint8Array, final: ParakeetResponse): Promise<void> {
  const whole = await engine.transcribe(wav(pcm));
  expect(final.text).toBe(whole.text);
  expect(final.raw_token_times).toEqual(whole.raw_token_times!);
  expect(final.covered_frames).toBe(pcm.byteLength / 2);
}

test("worker: reused windows equal the whole-file decode; geometry, bytes and session must all match", async () => {
  const work = join(root, "worker"); mkdirSync(work, { recursive: true });
  const proc = Bun.spawn(["python3", "-B", join(import.meta.dir, "parakeet-early-decode.py"), work], {
    env: process.env, stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(stderr).toBe("");
  expect(code).toBe(0);
  expect(stdout).toContain("early decode: 11 groups equal the whole-file decode");
});

describe("early Parakeet windows during a take", () => {
  test("the switch is off by default and needs Parakeet selected", () => {
    expect(earlyDecodeEnabled({})).toBe(false);
    expect(earlyDecodeEnabled({ VOICELAYER_PARAKEET_EARLY_DECODE: "0" })).toBe(false);
    expect(earlyDecodeEnabled({ VOICELAYER_PARAKEET_EARLY_DECODE: "1" })).toBe(true);
    const saved = process.env.QA_VOICE_STT_BACKEND;
    try {
      process.env.QA_VOICE_STT_BACKEND = "parakeet";
      expect(liveEarlyDecodeSession({})).toBeUndefined();
      expect(liveEarlyDecodeSession({ VOICELAYER_PARAKEET_EARLY_DECODE: "1" })).toBeInstanceOf(EarlyDecodeSession);
      process.env.QA_VOICE_STT_BACKEND = "whisper";
      expect(liveEarlyDecodeSession({ VOICELAYER_PARAKEET_EARLY_DECODE: "1" })).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env.QA_VOICE_STT_BACKEND; else process.env.QA_VOICE_STT_BACKEND = saved;
    }
  });

  test("stable windows only: nothing before 40.5 s, window k once start + 40.5 s is held", async () => {
    const engine = server(0); await engine.start();
    const take = session(engine);
    feed(take, tickPcm(40.4)); await take.settled();
    expect(take.stats.prefetched).toBe(0);
    feed(take, tickPcm(70).subarray(Math.round(40.4 * SR) * 2, Math.round(68.6 * SR) * 2)); await take.settled();
    expect(take.stats.prefetched).toBe(2);
    take.discard();
  });

  test("release while an early window is decoding reuses it and equals the whole-file decode", async () => {
    const engine = server(150); await engine.start();
    const pcm = tickPcm(45);
    const take = session(engine);
    feed(take, pcm);
    await Bun.sleep(60); // window 0 is inside the decoder
    const final = await engine.transcribe(wav(pcm), undefined, take.release());
    expect(final.prefetch).toEqual({ reused_windows: 1, planned_windows: 2 });
    await expectWholeFile(engine, pcm, final);
    await take.settled();
    take.discard();
    expect(readdirSync(windows)).toEqual([]);
  });

  test("cancel during an early decode drops the window; the work spent is counted", async () => {
    const engine = server(150); await engine.start();
    const pcm = tickPcm(45);
    const take = session(engine);
    feed(take, pcm);
    await Bun.sleep(60);
    take.discard();
    await take.settled();
    expect(take.stats.prefetched).toBe(1);
    expect(take.stats.inferenceMs).toBeGreaterThan(100);
    const final = await engine.transcribe(wav(pcm), undefined, take.id);
    expect(final.prefetch).toEqual({ reused_windows: 0, planned_windows: 2 });
    await expectWholeFile(engine, pcm, final);
  });

  test("pause and resume: a gap between chunks changes nothing", async () => {
    const engine = server(0); await engine.start();
    const pcm = tickPcm(70);
    const take = session(engine);
    feed(take, pcm.subarray(0, 35 * SR * 2));
    await Bun.sleep(300);
    feed(take, pcm.subarray(35 * SR * 2));
    await take.settled();
    const final = await engine.transcribe(wav(pcm), undefined, take.release());
    expect(final.prefetch).toEqual({ reused_windows: 2, planned_windows: 3 });
    await expectWholeFile(engine, pcm, final);
    take.discard();
  });

  test("a worker crash during an early decode leaves the whole-file decode", async () => {
    const engine = server(0); await engine.start();
    const pcm = tickPcm(45);
    const take = session(engine);
    writeFileSync(crashFlag, "");
    try { feed(take, pcm); await take.settled(); } finally { rmSync(crashFlag); }
    expect(take.stats.failure).not.toBeNull();
    const final = await engine.transcribe(wav(pcm), undefined, take.release());
    expect(final.prefetch).toEqual({ reused_windows: 0, planned_windows: 2 });
    await expectWholeFile(engine, pcm, final);
    take.discard();
  });

  test("a new take right after: the last take's late discard never drops the new take's windows", async () => {
    const engine = server(0); await engine.start();
    const pcm = tickPcm(45);
    const first = session(engine);
    feed(first, pcm); await first.settled();
    const a = await engine.transcribe(wav(pcm), undefined, first.release());
    expect(a.prefetch?.reused_windows).toBe(1);
    const second = session(engine);
    feed(second, pcm); await second.settled();
    first.discard(); // arrives after the new take's window
    const b = await engine.transcribe(wav(pcm), undefined, second.release());
    expect(b.prefetch?.reused_windows).toBe(1);
    await expectWholeFile(engine, pcm, b);
    second.discard();
  });

  test("physical-stop trim crossing a window: that window is decoded afresh", async () => {
    const engine = server(0); await engine.start();
    const captured = tickPcm(69);
    const take = session(engine);
    feed(take, captured); await take.settled();
    expect(take.stats.prefetched).toBe(2);
    const input = captured.subarray(0, 68 * SR * 2); // 28-58 s now extends to 68 s
    const final = await engine.transcribe(wav(input), undefined, take.release());
    expect(final.prefetch).toEqual({ reused_windows: 1, planned_windows: 2 });
    await expectWholeFile(engine, input, final);
    take.discard();
  });

  test("silence expiry cuts the input to speech + 3 s: only windows inside it are reused", async () => {
    const engine = server(0); await engine.start();
    const captured = tickPcm(100);
    const take = session(engine);
    feed(take, captured); await take.settled();
    expect(take.stats.prefetched).toBe(3);
    const input = captured.subarray(0, 50 * SR * 2);
    const final = await engine.transcribe(wav(input), undefined, take.release());
    expect(final.prefetch).toEqual({ reused_windows: 1, planned_windows: 2 });
    await expectWholeFile(engine, input, final);
    take.discard();
  });

  test("a waiting transcription (Ask or file) is never queued behind an early window", async () => {
    const engine = server(200); await engine.start();
    const order: string[] = [];
    const file = engine.transcribe(wav(tickPcm(20))).then(r => { order.push("file"); return r; });
    const take = session(engine);
    feed(take, tickPcm(45));
    await take.settled();
    order.push("early-settled");
    await file;
    expect(take.stats).toEqual({ prefetched: 0, skipped: 1, inferenceMs: 0, failure: null });
    expect(order).toEqual(["early-settled", "file"]);
    take.discard();
  });

  test("no resident model: an early window never loads one", async () => {
    const engine = server(0); // never started
    const take = session(engine);
    feed(take, tickPcm(45)); await take.settled();
    expect(take.stats).toEqual({ prefetched: 0, skipped: 1, inferenceMs: 0, failure: null });
    expect(engine.pid).toBeNull();
    take.discard();
    expect(existsSync(windows) ? readdirSync(windows) : []).toEqual([]);
  });
});
