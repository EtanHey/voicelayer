import { useFixtureEdgePython } from "./setup/edge-python";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { TEST_TMP } from "./setup/test-tmp";
import { synthesizeWithRetry } from "../tts-health";
import { runAudioCommand, assembleLongReadHistory } from "../tts/long-read-audio";
import * as qwen from "../tts/qwen3";
import * as binaries from "../resolve-binary";
import { decodeAudioToPCM, PROSODY_SAMPLE_RATE } from "../tts/prosody-read";
import { disposeSeekSlice, prepareSeekSlice } from "../tts/seek-audio";

useFixtureEdgePython();

// Real subprocesses: standalone p95 <= 147 ms; 4x rounded up, with a 5 s scheduling floor.
const SUBPROCESS_TEST_TIMEOUT_MS = 5_000;

const originalSpawn = Bun.spawn;
const spies: ReturnType<typeof spyOn>[] = [];
afterEach(() => { Bun.spawn = originalSpawn; for (const spy of spies.splice(0)) spy.mockRestore(); });

// Keep native event/AbortSignal.any behavior for defensive lost-reason tests.
// The real Bun 1.3.9 default reason getter rebuilds it; the raw throw slot does
// not. The separate forced-GC Edge test below exercises that actual bug.
function lostReasonController(): AbortController {
  const controller = new AbortController();
  Object.defineProperties(controller.signal, {
    reason: { get: () => undefined },
    throwIfAborted: { value: () => { if (controller.signal.aborted) throw undefined; } },
  });
  return controller;
}

function mockQwenProfile(): void {
  spies.push(spyOn(qwen, "loadProfile").mockReturnValue({ name: "fixture", engine: "qwen3-tts", model_path: "", reference_clips: [], reference_clip: "fixture.wav", reference_text: "reference", fallback: "jenny", created: "" }));
  spies.push(spyOn(qwen, "buildDaemonRequestHeaders").mockReturnValue({ Authorization: "Bearer fixture" }));
}

describe("Qwen3 synthesis sessions", () => {
  it.each([200, 404])("holds one session across clone pieces and releases it (status %d)", async status => {
    mockQwenProfile();
    let closed = false;
    const paths: string[] = [];
    const fetch = spyOn(globalThis, "fetch").mockImplementation(async url => {
      const path = new URL(String(url)).pathname;
      paths.push(path);
      if (path === "/synthesis-session") {
        if (status === 404) return new Response(null, { status });
        return new Response(new ReadableStream({
          start: controller => controller.enqueue(new TextEncoder().encode("ready")),
          cancel: () => { closed = true; },
        }));
      }
      expect(path).toBe("/synthesize");
      expect(closed).toBe(false);
      return Response.json({ audio_b64: "Y2xvbmU=", duration_ms: 42 });
    });
    spies.push(fetch);

    await qwen.withCloneSynthesisSession(async () => {
      expect(await qwen.synthesizeCloned("first", "fixture")).toEqual(Buffer.from("clone"));
      expect(closed).toBe(false);
      expect(await qwen.synthesizeCloned("second", "fixture")).toEqual(Buffer.from("clone"));
    });
    expect(paths).toEqual(["/synthesis-session", "/synthesize", "/synthesize"]);
    expect(closed).toBe(status === 200);
  });

  it("aborts the session handshake when speech stops before it is ready", async () => {
    mockQwenProfile();
    const controller = new AbortController();
    const fetch = spyOn(globalThis, "fetch").mockImplementation(async (_url, options) => {
      const signal = options!.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    spies.push(fetch);
    const pending = qwen.withCloneSynthesisSession(() => qwen.synthesizeCloned("piece", "fixture", controller.signal));
    controller.abort();
    await expect(pending).rejects.toHaveProperty("name", "AbortError");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("adapters after the abort reason is lost", () => {
  it("rejects already-aborted Qwen3 work as cancellation without fetching", async () => {
    const controller = lostReasonController(); controller.abort();
    const fetch = spyOn(globalThis, "fetch"); spies.push(fetch);
    await expect(qwen.synthesizeCloned("hello", "fixture", controller.signal)).rejects.toHaveProperty("name", "AbortError");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("Qwen3 normalizes an undefined fetch rejection after cancellation", async () => {
    mockQwenProfile();
    let received: AbortSignal | undefined;
    const fetch = spyOn(globalThis, "fetch").mockImplementation(async (_url, options) => {
      received = options!.signal as AbortSignal;
      return await new Promise<Response>((_resolve, reject) => received!.addEventListener("abort", () => reject(undefined), { once: true }));
    }); spies.push(fetch);
    const log = spyOn(console, "error").mockImplementation(() => {}); spies.push(log);
    const controller = lostReasonController();
    const pending = qwen.synthesizeCloned("hello", "fixture", controller.signal);
    expect(received).toBeDefined(); controller.abort();
    await expect(pending).rejects.toHaveProperty("name", "AbortError");
    expect(received!.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
  });

  it("Qwen3 rejects cancellation during response parsing", async () => {
    mockQwenProfile();
    const controller = lostReasonController();
    spies.push(spyOn(globalThis, "fetch").mockResolvedValue({ ok: true, json: async () => {
      controller.abort(); return { audio_b64: "", duration_ms: 0 };
    } } as Response));
    await expect(qwen.synthesizeCloned("hello", "fixture", controller.signal)).rejects.toHaveProperty("name", "AbortError");
  });

  it("Qwen3 tolerates an undefined non-cancellation failure", async () => {
    mockQwenProfile();
    spies.push(spyOn(globalThis, "fetch").mockRejectedValue(undefined));
    spies.push(spyOn(console, "error").mockImplementation(() => {}));
    expect(await qwen.synthesizeCloned("hello", "fixture")).toBeNull();
  });

  it("rejects already-aborted conversion and edge work without spawning", async () => {
    const controller = lostReasonController(); controller.abort();
    const spawn = spyOn(Bun, "spawn"); spies.push(spawn);
    await expect(runAudioCommand(["unused"], controller.signal)).rejects.toHaveProperty("name", "AbortError");
    await expect(synthesizeWithRetry("hello", "fixture", "+0%", join(TEST_TMP, "lost.mp3"), "fixture.py", 1, controller.signal)).rejects.toHaveProperty("name", "AbortError");
    expect(spawn).not.toHaveBeenCalled();
  });

  for (const adapter of ["conversion", "edge"] as const) {
    it(`${adapter} reaps its owned child and reports cancellation without retries`, async () => {
      const controller = lostReasonController();
      let exit!: (code: number) => void;
      const kill = spyOn({ kill: () => exit(143) }, "kill"); spies.push(kill);
      const spawn = spyOn(Bun, "spawn").mockImplementation((() => ({
        exited: new Promise<number>(resolve => { exit = resolve; }), kill,
      })) as any); spies.push(spawn);
      const pending = adapter === "conversion" ? runAudioCommand(["fixture-converter"], controller.signal)
        : synthesizeWithRetry("hello", "fixture", "+0%", join(TEST_TMP, "lost-running.mp3"), "fixture.py", 1, controller.signal);
      if (adapter === "edge") await Promise.resolve(); // Allow asynchronous Python selection to finish.
      controller.abort();
      await expect(pending).rejects.toHaveProperty("name", "AbortError");
      expect(kill).toHaveBeenCalledWith("SIGTERM");
      expect(spawn).toHaveBeenCalledTimes(1);
    });
  }

  it("rejects seek cancellation before even a zero-offset shortcut", async () => {
    const controller = lostReasonController(); controller.abort();
    const spawn = spyOn(Bun, "spawn"); spies.push(spawn);
    await expect(prepareSeekSlice(join(TEST_TMP, "seek.mp3"), 0, controller.signal)).rejects.toHaveProperty("name", "AbortError");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("conversion and seek recheck cancellation after binary resolution", async () => {
    for (const adapter of ["conversion", "seek"]) {
      const controller = lostReasonController();
      const resolve = spyOn(binaries, "resolveBinaryAsync").mockImplementation(async () => {
        controller.abort(); return "/fixture/ffmpeg";
      }); spies.push(resolve);
      const spawn = spyOn(Bun, "spawn"); spies.push(spawn);
      const pending = adapter === "conversion" ? runAudioCommand(["ffmpeg"], controller.signal)
        : prepareSeekSlice(join(TEST_TMP, "seek.mp3"), 200, controller.signal);
      await expect(pending).rejects.toHaveProperty("name", "AbortError");
      expect(spawn).not.toHaveBeenCalled();
      spawn.mockRestore(); resolve.mockRestore();
    }
  });
});

describe("long-read synthesis adapters", () => {
  it("edge abort reaps its exact child and skips all retries", async () => {
    const controller = new AbortController(); let count = 0, killed = false;
    let exit!: (code: number) => void;
    Bun.spawn = (() => {
      count++;
      return { pid: 91234, exited: new Promise<number>((r) => { exit = r; }), kill: () => { killed = true; exit(143); } };
    }) as any;
    const pending = synthesizeWithRetry("hello", "fixture", "+0%", join(TEST_TMP, "edge-abort.mp3"), "fixture.py", 1, controller.signal);
    await Promise.resolve(); // Allow asynchronous Python selection to finish.
    controller.abort();
    await expect(pending).rejects.toHaveProperty("name", "AbortError");
    expect(killed).toBe(true); expect(count).toBe(1);
  });

  it("already-aborted edge work cannot spawn a child", async () => {
    const controller = new AbortController(); controller.abort();
    // Exercise the original Bun 1.3.9 flake: classification must survive GC.
    Bun.gc(true);
    const spawn = spyOn(Bun, "spawn"); spies.push(spawn);
    await expect(synthesizeWithRetry("hello", "fixture", "+0%", join(TEST_TMP, "abort.mp3"), "fixture.py", 1, controller.signal)).rejects.toHaveProperty("name", "AbortError");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("Qwen3 forwards the generation signal to fetch and propagates cancellation", async () => {
    spies.push(spyOn(qwen, "loadProfile").mockReturnValue({ name: "fixture", engine: "qwen3-tts", model_path: "", reference_clips: [], reference_clip: "fixture.wav", reference_text: "reference", fallback: "jenny", created: "" }));
    spies.push(spyOn(qwen, "buildDaemonRequestHeaders").mockReturnValue({ Authorization: "Bearer fixture" }));
    let received: AbortSignal | undefined;
    const fetch = spyOn(globalThis, "fetch").mockImplementation(async (_url, options) => {
      received = options!.signal as AbortSignal;
      return await new Promise<Response>((_resolve, reject) => received!.addEventListener("abort", () => reject(received!.reason), { once: true }));
    }); spies.push(fetch);
    const controller = new AbortController(); const pending = qwen.synthesizeCloned("hello", "fixture", controller.signal);
    expect(received).toBeDefined(); controller.abort();
    await expect(pending).rejects.toHaveProperty("name", "AbortError");
    expect(received!.aborted).toBe(true); expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("audio conversion cancellation reaps an owned real process", async () => {
    const controller = new AbortController(); let childPid = 0;
    Bun.spawn = ((argv: string[], options: any) => {
      const child = originalSpawn(argv, { ...options, env: { ...process.env, ...options?.env } }); childPid = child.pid; return child;
    }) as any;
    const pending = runAudioCommand([process.execPath, "-e", "setInterval(() => {}, 1000)"], controller.signal);
    controller.abort(); await expect(pending).rejects.toHaveProperty("name", "AbortError");
    expect(() => process.kill(childPid, 0)).toThrow();
  }, SUBPROCESS_TEST_TIMEOUT_MS);
});

describe("long-read replay audio with real ffmpeg, no speaker", () => {
  it("seeks a PCM WAV to the exact requested sample", async () => {
    const dir = mkdtempSync(join(TEST_TMP, "seek-wav-"));
    const source = join(dir, "source.wav");
    const signal = new AbortController().signal;
    let slice: string | undefined;
    try {
      await runAudioCommand(["ffmpeg", "-nostdin", "-y", "-f", "lavfi", "-i",
        `sine=frequency=440:sample_rate=${PROSODY_SAMPLE_RATE}:duration=1`, "-c:a", "pcm_s16le", source]);
      const original = await decodeAudioToPCM(source, signal);
      const offsetMs = 503;
      slice = await prepareSeekSlice(source, offsetMs, signal);
      expect(slice).toBeDefined();
      const decoded = await decodeAudioToPCM(slice!, signal);
      const requestedSample = offsetMs * PROSODY_SAMPLE_RATE / 1000;
      expect(decoded).toEqual(original.subarray(requestedSample));
    } finally {
      disposeSeekSlice(slice);
      rmSync(dir, { recursive: true, force: true });
    }
  }, SUBPROCESS_TEST_TIMEOUT_MS);
  it("keeps exactly the heard ranges after a seek, checked against decoded signal energy", async () => {
    const dir = mkdtempSync(join(TEST_TMP, "seek-history-"));
    try {
      const source = join(dir, "source.wav"), output = join(dir, "history.mp3");
      await runAudioCommand(["ffmpeg", "-nostdin", "-y", "-f", "lavfi", "-i",
        "aevalsrc=if(lt(t\\,0.5)\\,0\\,0.5*sin(2*PI*440*t)):s=16000:d=1", source]);
      const chunk = { audioFile: source, durationMs: 1000, wordBoundaries: [] };
      await assembleLongReadHistory([
        { chunk, text: "tone tail", startMs: 500, playedMs: 200 },
        { chunk, text: "silent prefix", playedMs: 200 },
      ], output);
      const pcm = Bun.spawnSync(["ffmpeg", "-v", "error", "-i", output, "-f", "f32le", "-ac", "1", "-ar", "16000", "pipe:1"], { env: process.env });
      expect(pcm.exitCode).toBe(0);
      const samples = new Float32Array(pcm.stdout.buffer, pcm.stdout.byteOffset, pcm.stdout.byteLength / 4);
      const rms = (from: number, to: number) => Math.sqrt(samples.slice(from, to).reduce((sum, x) => sum + x*x, 0) / (to-from));
      expect(samples.length / 16000).toBeCloseTo(0.4, 1);
      expect(rms(400, 2400)).toBeGreaterThan(0.2);
      expect(rms(4000, 6000)).toBeLessThan(0.01);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, SUBPROCESS_TEST_TIMEOUT_MS);
  it("concatenates full chunks and trims the stopped tail using an independent duration probe", async () => {
    const dir = mkdtempSync(join(TEST_TMP, "long-read-audio-"));
    try {
      const first = join(dir, "one.mp3"), second = join(dir, "two.mp3"), output = join(dir, "replay.mp3");
      for (const path of [first, second]) {
        await runAudioCommand(["ffmpeg", "-nostdin", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", path]);
      }
      await assembleLongReadHistory([
        { chunk: { audioFile: first, durationMs: 1000, wordBoundaries: [] }, text: "one", playedMs: 1000 },
        { chunk: { audioFile: second, durationMs: 1000, wordBoundaries: [] }, text: "two", playedMs: 250 },
      ], output);
      const probe = Bun.spawnSync(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", output], { env: process.env });
      expect(probe.exitCode).toBe(0);
      const duration = Number(probe.stdout.toString().trim());
      expect(duration).toBeGreaterThanOrEqual(1.25); expect(duration).toBeLessThan(1.35);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, SUBPROCESS_TEST_TIMEOUT_MS);
});
