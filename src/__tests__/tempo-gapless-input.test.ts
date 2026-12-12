/**
 * w11 (2.4.17): at scaled speeds SoX tempo-scales the chunk, and SoX's MP3 decoder ignores the gapless tag: its input
 * started 1681 samples (70 ms) late and lost up to ~530 tail samples, so a word ending in a chunk's last ~20 ms was
 * cut at 1.5x/2x. Both scaled paths must hand SoX Core Audio's decode (src/tts/tempo-input.ts).
 * File-to-file only: SoX renders into the isolated test directory and no audio device is opened.
 */
import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildPlaybackArgv, TEMPO_WSOLA_PARAMS } from "../tts";
import * as generation from "../tts/generation-process";
import { NativeReadPlayer } from "../tts/native-read-player";
import { encodePCMToMp3 } from "../tts/prosody-read";
import { AFCONVERT_PATH, decodeTempoInputSync, needsTempoInputDecode } from "../tts/tempo-input";
import { TEST_TMP } from "./setup/test-tmp";

const sox = Bun.which("sox");
const ffmpeg = Bun.which("ffmpeg");
const afconvert = process.platform === "darwin" && existsSync(AFCONVERT_PATH);
const tools = Boolean(sox && ffmpeg && afconvert);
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
async function productChunk(n: number): Promise<string> {
  const file = join(directory, `chunk-${n}.mp3`);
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

/** Run a scaled `play` argv into a file instead of the device: `sox -q <input> <out> tempo ...`. */
function renderPlayArgv(argv: string[], output: string): Float32Array {
  const run = Bun.spawnSync([sox!, argv[1], argv[2], "-e", "floating-point", "-b", "32", output, ...argv.slice(3)],
    { env: process.env, stdout: "ignore", stderr: "pipe" });
  expect(run.exitCode).toBe(0);
  return readFloatWav(output);
}

/** Start a scaled clip on a NativeReadPlayer whose helper is faked; return the WAV it was handed and its scratch files. */
async function nativeTempoInput(source: string): Promise<{ pcm: Float32Array; scratch: string[] }> {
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
  const player = new NativeReadPlayer("vl-test-read-helper", true, sox!, TEMPO_WSOLA_PARAMS);
  try {
    const clip = player.start(source, RATE);
    void clip.exited.then(code => submitted.reject(new Error(`clip ended before submission (${code})`)));
    return await submitted.promise;
  } finally {
    await player.close();
    spawn.mockRestore();
  }
}

describe("w11: scaled-rate tempo input keeps every sample of each chunk", () => {
  it.skipIf(!tools)("streaming SoX play: the scaled argv reads Core Audio's decode, with the tail and without the 70 ms lead", async () => {
    const failures: string[] = [];
    for (const n of LENGTHS) {
      const mp3 = await productChunk(n);
      const argv = buildPlaybackArgv("afplay", mp3, true, RATE, "/sox/play", source => decodeTempoInputSync(source));
      expect(argv.slice(0, 2)).toEqual(["/sox/play", "-q"]);
      expect(argv.slice(3)).toEqual(["tempo", "-s", String(RATE), ...TEMPO_WSOLA_PARAMS]);
      try {
        const m = measure(renderPlayArgv(argv, join(directory, `play-${n}.wav`)), n, RATE);
        if (m.tailPeak < 0.4) failures.push(`${n}: tail tone peak ${m.tailPeak.toFixed(3)} (source 0.5)`);
        if (Math.abs(m.leadMs) > 8) failures.push(`${n}: starts ${m.leadMs.toFixed(1)} ms late`);
        if (Math.abs(m.lengthErrorMs) > 1) failures.push(`${n}: length off D/rate by ${m.lengthErrorMs.toFixed(1)} ms`);
      } finally {
        if (argv[2] !== mp3) rmSync(argv[2], { force: true });
      }
    }
    expect(failures).toEqual([]);
    expect(readdirSync(directory).filter(name => name.endsWith(".tempo.wav"))).toEqual([]);
  });

  it.skipIf(!tools)("native read player: the pre-rendered tempo WAV keeps the tail and starts on time", async () => {
    const failures: string[] = [];
    for (const n of LENGTHS) {
      const { pcm, scratch } = await nativeTempoInput(await productChunk(n));
      const m = measure(pcm, n, RATE);
      // The decoded intermediate is gone before the tempo WAV is submitted.
      if (scratch.some(name => name.includes(".decoded."))) failures.push(`${n}: decoded input left in scratch: ${scratch}`);
      if (m.tailPeak < 0.4) failures.push(`${n}: tail tone peak ${m.tailPeak.toFixed(3)} (source 0.5)`);
      if (Math.abs(m.leadMs) > 8) failures.push(`${n}: starts ${m.leadMs.toFixed(1)} ms late`);
      if (Math.abs(m.lengthErrorMs) > 1) failures.push(`${n}: length off D/rate by ${m.lengthErrorMs.toFixed(1)} ms`);
    }
    expect(failures).toEqual([]);
  });

  it.skipIf(!tools)("a raw FFmpeg-written engine MP3 keeps its tail too (Core Audio's 576-sample start, as at 1x)", async () => {
    const failures: string[] = [];
    for (const n of LENGTHS) {
      const raw = rawEngineChunk(n);
      const m = measure((await nativeTempoInput(raw)).pcm, n, RATE);
      if (m.tailPeak < 0.4) failures.push(`${n}: tail tone peak ${m.tailPeak.toFixed(3)}`);
      // 576 samples is 24 ms of source audio: the same start the 1x helper decodes for this file.
      if (Math.abs(m.leadMs - 576 / SR * 1000 / RATE) > 8) failures.push(`${n}: lead ${m.leadMs.toFixed(1)} ms`);
    }
    expect(failures).toEqual([]);
  });

  it("without a decoder, or when it fails, SoX reads the original file (the pre-w11 behaviour)", async () => {
    const calls: string[][] = [];
    const generate = spyOn(generation, "runSpeechGeneration").mockImplementation(async argv => {
      calls.push(argv);
      return argv[0] === "/vl-test/failing-afconvert" ? 1 : 0;
    });
    const spawn = spyOn(Bun, "spawn").mockImplementation((() => {
      const exited = Promise.withResolvers<number>();
      return { pid: 8200, stdout: new ReadableStream(), exited: exited.promise,
        stdin: { write() {}, flush() {} }, kill() { exited.resolve(143); } };
    }) as unknown as typeof Bun.spawn);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const source = join(directory, "fallback-source.mp3");
    try {
      for (const decoder of [null, "/vl-test/failing-afconvert"]) {
        calls.length = 0;
        const player = new NativeReadPlayer("vl-test-read-helper", true, "/vl-test/sox", TEMPO_WSOLA_PARAMS, decoder);
        player.start(source, RATE);
        for (let i = 0; i < 200 && !calls.some(argv => argv[0] === "/vl-test/sox"); i++) await Bun.sleep(5);
        await player.close();
        const soxCall = calls.find(argv => argv[0] === "/vl-test/sox");
        expect(soxCall?.[1]).toBe(source);
        expect(calls.length).toBe(decoder ? 2 : 1);
      }
      expect(decodeTempoInputSync(source, null)).toBe(source);
      expect(decodeTempoInputSync(source, "/vl-test/missing-afconvert")).toBe(source);
      expect(readdirSync(directory).filter(name => name.startsWith("fallback-source.mp3."))).toEqual([]);
      // One warning per process at most, whatever triggered it first.
      expect(warn.mock.calls.filter(([line]) => String(line).includes("Scaled playback decodes MP3 with SoX")).length).toBeLessThanOrEqual(1);
    } finally {
      warn.mockRestore();
      spawn.mockRestore();
      generate.mockRestore();
    }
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
  });
});
