/**
 * w11 (2.4.17): at scaled speeds SoX tempo-scales the chunk, and SoX's MP3 decoder ignores the gapless tag: its input
 * started 1681 samples (70 ms) late and lost up to ~530 tail samples, so a word ending in a chunk's last ~20 ms was
 * cut at 1.5x/2x. Both scaled paths must hand SoX Core Audio's decode (src/tts/tempo-input.ts). Round 2: the decode is
 * asynchronous, has its own deadline, falls back to the MP3 on any non-abort failure, and cancellation wins.
 * File-to-file only: SoX renders into the isolated test directory and no audio device is opened.
 */
import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { buildPlaybackArgv, startFilePlayer, TEMPO_WSOLA_PARAMS } from "../tts";
import * as generation from "../tts/generation-process";
import { NativeReadPlayer } from "../tts/native-read-player";
import { encodePCMToMp3 } from "../tts/prosody-read";
import { AFCONVERT_PATH, needsTempoInputDecode, TEMPO_DECODE_TIMEOUT_MS } from "../tts/tempo-input";
import { TEST_TMP } from "./setup/test-tmp";

const sox = Bun.which("sox");
const ffmpeg = Bun.which("ffmpeg");
const afconvert = process.platform === "darwin" && existsSync(AFCONVERT_PATH);
const tools = Boolean(sox && ffmpeg && afconvert);
const encoder = Boolean(sox && ffmpeg);
if (!tools) console.warn(`[tempo-gapless-input] SKIPPING audio cases: sox=${Boolean(sox)} ffmpeg=${Boolean(ffmpeg)} afconvert=${afconvert}`);

const SR = 24_000;
const RATE = 1.5;
const MARK_AT = 2_400; // 100 ms
const MARK_LEN = 240;
const TAIL_GAP = 60; // the tail tone ends this many samples before EOF
const TAIL_LEN = 480; // 20 ms, the WSOLA profile's guaranteed burst length (tempo-wsola.test.ts)
// 16 lengths 37 samples apart cover SoX's whole 0..~530-sample tail loss cycle (one MPEG-2 frame is 576 samples).
const LENGTHS = Array.from({ length: 16 }, (_, k) => 24_000 + k * 37);
const directory = join(TEST_TMP, "tempo-gapless-input");
mkdirSync(directory, { recursive: true });
afterAll(() => rmSync(directory, { recursive: true, force: true }));

/** A 10 ms 1.7 kHz marker at 100 ms, a -54 dBFS bed, and a 20 ms 1 kHz tone ending 60 samples before EOF. */
function chunkPcm(n: number): Float32Array {
  const pcm = new Float32Array(n);
  for (let i = 0; i < n; i++) pcm[i] = 0.002 * Math.sin(2 * Math.PI * 311 * i / SR);
  for (let i = 0; i < MARK_LEN; i++) pcm[MARK_AT + i] = 0.5 * Math.sin(2 * Math.PI * 1700 * i / SR) * Math.sin(Math.PI * i / MARK_LEN);
  for (let i = n - TAIL_GAP - TAIL_LEN; i < n - TAIL_GAP; i++) pcm[i] = 0.5 * Math.sin(2 * Math.PI * 1000 * i / SR);
  return pcm;
}

/** The product's chunk encoder, gapless tag included (encodePCMToMp3 -> writeMp3GaplessTag). */
async function productChunk(n: number, name = `chunk-${n}`): Promise<string> {
  const file = join(directory, `${name}.mp3`);
  await encodePCMToMp3(chunkPcm(n), file, new AbortController().signal);
  return file;
}

/** A raw engine file: FFmpeg's own MP3 (the clone daemon's s16le 24 kHz mono 128k encode), tag unrepaired. */
function rawEngineChunk(n: number): string {
  const file = join(directory, `raw-${n}.mp3`);
  const pcm = Int16Array.from(chunkPcm(n), value => Math.round(value * 32767));
  const run = Bun.spawnSync([ffmpeg!, "-nostdin", "-y", "-v", "error", "-f", "s16le", "-ar", String(SR), "-ac", "1",
    "-i", "pipe:0", "-b:a", "128k", file], { env: process.env, stdin: new Uint8Array(pcm.buffer), stdout: "ignore", stderr: "pipe" });
  expect(run.exitCode).toBe(0);
  return file;
}

function readFloatWav(path: string): Float32Array {
  const bytes = readFileSync(path);
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const size = bytes.readUInt32LE(offset + 4);
    if (bytes.toString("ascii", offset, offset + 4) === "data") {
      const data = bytes.subarray(offset + 8, offset + 8 + size);
      return new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.length - data.length % 4));
    }
    offset += 8 + size + (size % 2);
  }
  throw new Error(`no data chunk in ${path}`);
}

/** Lead of the tempo output vs the source timeline / rate, the tail tone's peak, and the length error, at `rate`. */
function measure(output: Float32Array, n: number, rate: number) {
  let onset = -1;
  for (let i = 0; i < Math.min(output.length, SR * 0.3); i++) if (Math.abs(output[i]) > 0.1) { onset = i; break; }
  const lag = onset - MARK_AT / rate;
  const from = Math.max(0, Math.round((n - TAIL_GAP - TAIL_LEN) / rate + lag - 0.01 * SR));
  const to = Math.min(output.length, Math.round((n - TAIL_GAP) / rate + lag + 0.01 * SR));
  let tailPeak = 0;
  for (let i = from; i < to; i++) tailPeak = Math.max(tailPeak, Math.abs(output[i]));
  return { leadMs: lag / SR * 1000, tailPeak, lengthErrorMs: (output.length - n / rate) / SR * 1000 };
}

function judge(failures: string[], n: number, m: ReturnType<typeof measure>, leadMs = 0): void {
  if (m.tailPeak < 0.4) failures.push(`${n}: tail tone peak ${m.tailPeak.toFixed(3)} (source 0.5)`);
  if (Math.abs(m.leadMs - leadMs) > 8) failures.push(`${n}: starts ${m.leadMs.toFixed(1)} ms late`);
}

/** A scaled `play` argv rendered to a file instead of the device: `sox -q <input> <out> tempo ...`. */
function renderPlayArgv(argv: string[], output: string): Float32Array {
  const run = Bun.spawnSync([sox!, argv[1], argv[2], "-e", "floating-point", "-b", "32", output, ...argv.slice(3)],
    { env: process.env, stdout: "ignore", stderr: "pipe" });
  expect(run.exitCode).toBe(0);
  return readFloatWav(output);
}

/**
 * A decoder that writes a partial output, reports its pid through a FIFO (the deterministic barrier: the read finishes
 * only once the partial file exists), then hangs. Returns the script and the pending pid.
 */
// report=false: a short deadline can kill the script before it writes, so take the pid from recordGenerations().
function hangingDecoder(name: string, report = true): { path: string; pid: Promise<number> } {
  const fifo = join(directory, `${name}.fifo`);
  rmSync(fifo, { force: true });
  expect(Bun.spawnSync(["mkfifo", fifo], { env: process.env }).exitCode).toBe(0);
  const path = join(directory, `${name}.sh`);
  writeFileSync(path, `#!/bin/sh\nprintf partial > "$6"\n${report ? `echo $$ > '${fifo}'\n` : ""}exec sleep 30\n`);
  chmodSync(path, 0o755);
  return { path, pid: report ? readFile(fifo, "utf8").then(text => Number(text.trim())) : Promise.resolve(NaN) };
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** Calls through to runSpeechGeneration, recording every argv. */
function recordGenerations() {
  const real = generation.runSpeechGeneration;
  const calls: string[][] = [];
  const pids: number[] = [];
  const spy = spyOn(generation, "runSpeechGeneration").mockImplementation((argv, signal, timeoutMs, onSpawn) => {
    calls.push(argv);
    return real(argv, signal, timeoutMs, pid => { pids.push(pid); onSpawn?.(pid); });
  });
  return { calls, pids, restore: () => spy.mockRestore(), [Symbol.dispose]: () => spy.mockRestore() };
}

/**
 * Start a scaled clip on a NativeReadPlayer whose helper is faked. Resolves with the WAV it was handed and its scratch
 * listing, or rejects if the clip ends first. `stop` closes the player.
 */
function nativeTempoInput(source: string, decode: { decoder?: string | null; timeoutMs?: number } = {}) {
  const realSpawn = Bun.spawn;
  const submitted = Promise.withResolvers<{ pcm: Float32Array; scratch: string[] }>();
  const spawn = spyOn(Bun, "spawn").mockImplementation(((argv: string[], options: Parameters<typeof Bun.spawn>[1]) => {
    if (argv[0] !== "vl-test-read-helper") return realSpawn(argv, { ...options, env: { ...process.env, ...options?.env } });
    let close!: () => void;
    const stdout = new ReadableStream<Uint8Array>({ start(controller) { close = () => controller.close(); } });
    const exited = Promise.withResolvers<number>();
    return {
      pid: 8100, stdout, exited: exited.promise,
      stdin: {
        write(line: string) {
          try {
            const { path } = JSON.parse(line) as { path: string };
            submitted.resolve({ pcm: readFloatWav(path), scratch: readdirSync(dirname(path)) });
          } catch (error) { submitted.reject(error); }
        },
        flush() {},
      },
      kill() { close(); exited.resolve(143); },
    };
  }) as typeof Bun.spawn);
  const player = new NativeReadPlayer("vl-test-read-helper", true, sox ?? "/vl-test/sox", TEMPO_WSOLA_PARAMS, decode);
  const clip = player.start(source, RATE);
  void clip.exited.then(code => submitted.reject(new Error(`clip ended before submission (${code})`)));
  submitted.promise.catch(() => {});
  let stopped: Promise<void> | undefined;
  const stop = () => stopped ??= player.close().finally(() => spawn.mockRestore());
  return { submitted: submitted.promise, clip, stop };
}

async function nativeSubmission(source: string, decode: { decoder?: string | null; timeoutMs?: number } = {}) {
  const run = nativeTempoInput(source, decode);
  try { return await run.submitted; } finally { await run.stop(); }
}

/** A fake `play`: records the argv and renders it to a file with SoX; never opens a device. */
function renderingSpawn(output: string) {
  const argvs: string[][] = [];
  const spawn = (argv: string[]) => {
    argvs.push(argv);
    renderPlayArgv(argv, output);
    return { pid: 8300, exited: Promise.resolve(0), kill() {} };
  };
  return { argvs, spawn };
}

describe("w11: scaled-rate tempo input keeps every sample of each chunk", () => {
  it.skipIf(!tools)("streaming SoX play: the scaled player reads Core Audio's decode, with the tail and without the 70 ms lead", async () => {
    const failures: string[] = [];
    for (const n of LENGTHS) {
      const mp3 = await productChunk(n);
      const output = join(directory, `play-${n}.wav`);
      const { argvs, spawn } = renderingSpawn(output);
      const { proc, started } = startFilePlayer(mp3, RATE, () => true,
        { player: "afplay", isResidentStack: true, tempoPlayer: "/sox/play", spawn });
      expect(await started).toBe(true);
      expect(await proc.exited).toBe(0);
      const argv = argvs[0];
      expect(argv.slice(0, 2)).toEqual(["/sox/play", "-q"]);
      expect(argv.slice(3)).toEqual(["tempo", "-s", String(RATE), ...TEMPO_WSOLA_PARAMS]);
      expect(argv[2]).not.toBe(mp3);
      expect(existsSync(argv[2])).toBe(false); // the decoded WAV is removed once the player exits
      const m = measure(readFloatWav(output), n, RATE);
      judge(failures, n, m);
      if (Math.abs(m.lengthErrorMs) > 1) failures.push(`${n}: length off D/rate by ${m.lengthErrorMs.toFixed(1)} ms`);
    }
    expect(failures).toEqual([]);
  });

  it.skipIf(!tools)("native read player: the pre-rendered tempo WAV keeps the tail and starts on time", async () => {
    const failures: string[] = [];
    for (const n of LENGTHS) {
      const { pcm, scratch } = await nativeSubmission(await productChunk(n));
      const m = measure(pcm, n, RATE);
      // The decoded intermediate is gone before the tempo WAV is submitted.
      if (scratch.some(name => name.includes(".decoded."))) failures.push(`${n}: decoded input left in scratch: ${scratch}`);
      judge(failures, n, m);
      if (Math.abs(m.lengthErrorMs) > 1) failures.push(`${n}: length off D/rate by ${m.lengthErrorMs.toFixed(1)} ms`);
    }
    expect(failures).toEqual([]);
  });

  it.skipIf(!tools)("a raw FFmpeg-written engine MP3 keeps its tail too (Core Audio's 576-sample start, as at 1x)", async () => {
    const failures: string[] = [];
    for (const n of LENGTHS) {
      // 576 samples is 24 ms of source audio: the same start the 1x helper decodes for this file.
      judge(failures, n, measure((await nativeSubmission(rawEngineChunk(n))).pcm, n, RATE), 576 / SR * 1000 / RATE);
    }
    expect(failures).toEqual([]);
  });

  it("the decode deadline sits far below the 30 s player watchdog floor", () => {
    expect(TEMPO_DECODE_TIMEOUT_MS).toBeLessThanOrEqual(5_000);
    expect(TEMPO_DECODE_TIMEOUT_MS).toBeGreaterThanOrEqual(1_000);
  });

  it.skipIf(!encoder)("native: a hung decoder is reaped at its deadline and SoX renders the original MP3", async () => {
    const mp3 = await productChunk(24_000, "hang-native");
    const hang = hangingDecoder("hang-native", false);
    const generations = recordGenerations();
    try {
      const begun = performance.now();
      const { pcm, scratch } = await nativeSubmission(mp3, { decoder: hang.path, timeoutMs: 300 });
      const elapsed = performance.now() - begun;
      expect(generations.pids).toHaveLength(2); // the decoder, then SoX
      expect(alive(generations.pids[0])).toBe(false);
      expect(elapsed).toBeLessThan(10_000);
      expect(scratch.filter(name => name.includes(".decoded."))).toEqual([]);
      expect(generations.calls.map(argv => argv[0])).toEqual([hang.path, sox!]);
      expect(generations.calls[1][1]).toBe(mp3);
      expect(pcm.length).toBeGreaterThan(0);
    } finally {
      generations.restore();
    }
  });

  it.skipIf(!encoder)("native: a decoder that cannot launch falls back to the MP3 instead of failing the clip", async () => {
    const mp3 = await productChunk(24_000, "launch-native");
    const generations = recordGenerations();
    try {
      const { pcm } = await nativeSubmission(mp3, { decoder: join(directory, "no-such-afconvert") });
      expect(generations.calls.map(argv => argv[0])).toEqual([join(directory, "no-such-afconvert"), sox!]);
      expect(generations.calls[1][1]).toBe(mp3);
      expect(pcm.length).toBeGreaterThan(0);
    } finally {
      generations.restore();
    }
  });

  it.skipIf(!encoder)("native: closing during the decode reaps the decoder, removes its partial output and never runs SoX", async () => {
    const mp3 = await productChunk(24_000, "abort-native");
    const hang = hangingDecoder("abort-native");
    const generations = recordGenerations();
    try {
      const run = nativeTempoInput(mp3, { decoder: hang.path, timeoutMs: 30_000 });
      const pid = await hang.pid; // the partial output exists now
      const partial = generations.calls[0][6];
      expect(existsSync(partial)).toBe(true);
      await run.stop();
      expect(alive(pid)).toBe(false);
      expect(existsSync(partial)).toBe(false);
      expect(generations.calls.map(argv => argv[0])).toEqual([hang.path]);
      await expect(run.submitted).rejects.toThrow();
    } finally {
      generations.restore();
    }
  });

  it("streaming: Stop during the decode wins: the decoder is reaped, its partial removed and no player spawns", async () => {
    const mp3 = join(directory, "stop-stream.mp3");
    writeFileSync(mp3, "ID3 not a wav");
    const hang = hangingDecoder("stop-stream");
    const spawned: string[][] = [];
    const { proc, started } = startFilePlayer(mp3, RATE, () => true, {
      player: "afplay", isResidentStack: true, tempoPlayer: "/sox/play", decoder: hang.path, decodeTimeoutMs: 30_000,
      spawn: argv => { spawned.push(argv); return { pid: 8400, exited: Promise.resolve(0), kill() {} }; },
    });
    const pid = await hang.pid;
    const partials = () => readdirSync(directory).filter(name => name.startsWith("stop-stream.mp3.") && name.endsWith(".tempo.wav"));
    expect(partials().length).toBe(1);
    expect(proc.pid).toBeLessThan(0); // a stable placeholder until (and after) the player exists
    proc.kill("SIGTERM");
    expect(await proc.exited).toBe(143);
    expect(await started).toBe(false);
    expect(alive(pid)).toBe(false);
    expect(partials()).toEqual([]);
    expect(spawned).toEqual([]);
  });

  it.skipIf(!tools)("streaming: a job that lost playback during the decode never starts SoX", async () => {
    const mp3 = await productChunk(24_000, "owner-stream");
    const spawned: string[][] = [];
    const { proc, started } = startFilePlayer(mp3, RATE, () => false, {
      player: "afplay", isResidentStack: true, tempoPlayer: "/sox/play",
      spawn: argv => { spawned.push(argv); return { pid: 8500, exited: Promise.resolve(0), kill() {} }; },
    });
    expect(await started).toBe(false);
    expect(await proc.exited).toBe(143);
    expect(spawned).toEqual([]);
    expect(readdirSync(directory).filter(name => name.startsWith("owner-stream.mp3."))).toEqual([]);
  });

  it("streaming: a hung or unlaunchable decoder falls back to SoX on the original file", async () => {
    const mp3 = join(directory, "fallback-stream.mp3");
    writeFileSync(mp3, "ID3 not a wav");
    const hang = hangingDecoder("fallback-stream", false);
    // Always leaves a partial output, which the hung decoder may be killed too early to write.
    const failing = join(directory, "failing-decoder.sh");
    writeFileSync(failing, `#!/bin/sh\nprintf partial > "$6" && : > '${failing}.wrote'\nexit 3\n`, { mode: 0o755 });
    using generations = recordGenerations();
    for (const decoder of [hang.path, failing, join(directory, "no-such-afconvert"), null]) {
      const spawned: string[][] = [];
      const { proc, started } = startFilePlayer(mp3, RATE, () => true, {
        player: "afplay", isResidentStack: true, tempoPlayer: "/sox/play", decoder, decodeTimeoutMs: decoder === failing ? 4_000 : 300,
        spawn: argv => { spawned.push(argv); return { pid: 8600, exited: Promise.resolve(0), kill() {} }; },
      });
      expect(await started).toBe(true);
      expect(await proc.exited).toBe(0);
      expect(spawned.map(argv => argv[2])).toEqual([mp3]);
    }
    expect(existsSync(`${failing}.wrote`)).toBe(true);
    expect(generations.pids).toHaveLength(2); // the hung decoder and the failing one
    expect(alive(generations.pids[0])).toBe(false);
    expect(readdirSync(directory).filter(name => name.startsWith("fallback-stream.mp3."))).toEqual([]);
  });

  it("logs the fallback exactly once per process (isolated process)", () => {
    const module = join(import.meta.dir, "..", "tts", "tempo-input.ts");
    const missing = join(directory, "no-such-afconvert");
    const source = join(directory, "warn-once.mp3");
    writeFileSync(source, "ID3 not a wav");
    const script = `
      const { decodeTempoInput } = await import(${JSON.stringify(module)});
      const signal = new AbortController().signal;
      const out = ${JSON.stringify(join(directory, "warn-once.out.wav"))};
      const results = [await decodeTempoInput(${JSON.stringify(source)}, out, signal, null),
        await decodeTempoInput(${JSON.stringify(source)}, out, signal, ${JSON.stringify(missing)}),
        await decodeTempoInput(${JSON.stringify(source)}, out, signal, null)];
      console.log(JSON.stringify(results));`;
    const run = Bun.spawnSync([process.execPath, "-e", script], { env: process.env, stdout: "pipe", stderr: "pipe" });
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout.toString().trim())).toEqual([source, source, source]);
    const warnings = run.stderr.toString().split("\n").filter(line => line.includes("Scaled playback decodes MP3 with SoX"));
    expect(warnings).toHaveLength(1);
  });

  it("an aborted decode rejects instead of falling back", async () => {
    const { decodeTempoInput } = await import("../tts/tempo-input");
    const source = join(directory, "aborted.mp3");
    writeFileSync(source, "ID3 not a wav");
    const controller = new AbortController();
    controller.abort();
    await expect(decodeTempoInput(source, join(directory, "aborted.out.wav"), controller.signal, "/usr/bin/true")).rejects.toThrow();
  });

  it("WAV input (seek slices) reaches SoX untouched; only compressed audio is decoded", () => {
    expect(needsTempoInputDecode("/x/chunk.mp3.123-4.seek.wav")).toBe(false);
    expect(needsTempoInputDecode("/x/chunk.mp3")).toBe(true);
    let decoded = false;
    const argv = buildPlaybackArgv("afplay", "/x/chunk.mp3", true, 1, "/sox/play", file => { decoded = true; return file; });
    expect(decoded).toBe(false);
    expect(argv[0]).toBe("afplay");
    buildPlaybackArgv("afplay", "/x/chunk.mp3", false, RATE, "/sox/play", file => { decoded = true; return file; });
    expect(decoded).toBe(false);
    const spawned: string[][] = [];
    const { started } = startFilePlayer("/x/chunk.mp3.1-1.seek.wav", RATE, () => true, {
      player: "afplay", isResidentStack: true, tempoPlayer: "/sox/play",
      spawn: argv => { spawned.push(argv); return { pid: 8700, exited: Promise.resolve(0), kill() {} }; },
    });
    expect(started).toBeUndefined();
    expect(spawned[0][2]).toBe("/x/chunk.mp3.1-1.seek.wav");
  });
});
