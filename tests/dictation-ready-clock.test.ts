// dictation-ready-le20s, bench side: the paced fake recorder plays a clip at real-time pace,
// the take clock runs from key release, and a clock started at clip start is refused by the
// same receipt check hosted CI runs (ratchet/dictation_ready.py).
import { describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { FootprintPeak, TakeClock, buildReceipt, claimParakeetOwner, treeFootprint, groupOf, identityDigest, passPlan, readPass, receiptTake, shipsRecognizer, summarize, type RecorderReceipt, type RealtimeTake } from "../scripts/dictation-realtime";

const project = resolve(import.meta.dir, "..");
const SECONDS = 0.6;

function wav(seconds: number) {
  const pcm = Buffer.alloc(Math.round(seconds * 16000) * 2);
  for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(8000 * Math.sin(i / 8)), i * 2);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(36 + pcm.length, 4); header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24); header.writeUInt32LE(32000, 28); header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34); header.write("data", 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** The broken bench: starts the clock when the clip starts playing, not at key release. */
class ClipStartClock extends TakeClock {
  override timing(recorder: RecorderReceipt) {
    const honest = super.timing(recorder);
    return { ...honest, release_to_ready_ms: honest.ready_wall_ms - recorder.first_pcm_wall_ms! };
  }
}

async function playedTake(clock: TakeClock) {
  const directory = mkdtempSync(join(process.env.VOICELAYER_TMP_ROOT!, "dr-clock-"));
  const clip = join(directory, "clip.wav");
  const receipt = join(directory, "rec.json");
  const control = join(directory, "control.json");
  writeFileSync(clip, wav(SECONDS));
  writeFileSync(control, JSON.stringify({ clip, receipt }));
  const recorder = Bun.spawn(["python3", "-B", join(project, "scripts/dictation-paced-rec.py"), "-q", "-"], {
    env: { ...process.env, DICTATION_BENCH_CONTROL: control }, stdout: "pipe", stderr: "pipe",
  });
  const drained = new Response(recorder.stdout).arrayBuffer();
  const read = (): RecorderReceipt | null => { try { return JSON.parse(readFileSync(receipt, "utf8")); } catch { return null; } };
  const deadline = performance.now() + 5000;
  while (!read()?.clip_end_wall_ms) {
    if (performance.now() > deadline) throw new Error("recorder never finished the clip");
    await Bun.sleep(2);
  }
  clock.release();
  await Bun.sleep(40);
  clock.ready();
  recorder.kill("SIGTERM");
  await recorder.exited;
  const bytes = (await drained).byteLength;
  return { timing: clock.timing(read()!), bytes };
}

// The measured clock and byte counts, inside an otherwise sound take, shaped exactly as the receipt carries it.
function asReceiptTake(timing: ReturnType<TakeClock["timing"]>, captured: number) {
  return receiptTake({ ...timing, id: "clip", pass: 0, index: 0, worker: "w", warmup: false, stop_ack: "accept",
    captured_bytes: captured, backend: "parakeet-resident", polish_status: "applied",
    plain: { backend: "parakeet-resident", polish_status: "applied", added: 0, lost: 0 },
    reference: { added: 0, missing: 0 }, load1: 2.5, tree_footprint_mb: 100, identity_sha256: "0".repeat(64) });
}

async function checkTake(take: object) {
  const checker = Bun.spawn(["python3", "-B", join(project, "ratchet/dictation_ready.py"), "check-take", "--seconds", String(SECONDS)], {
    env: process.env, stdin: Buffer.from(JSON.stringify(take)), stdout: "pipe", stderr: "pipe",
  });
  const out = await new Response(checker.stdout).text();
  return { code: await checker.exited, failures: JSON.parse(out).failures as string[] };
}

describe("dictation-ready-le20s take clock", () => {
  it("plays the clip at real-time pace and times key release to ready", async () => {
    const { timing, bytes } = await playedTake(new TakeClock());
    expect(timing.clip_bytes_emitted).toBe(SECONDS * 32000);
    expect(bytes).toBeGreaterThanOrEqual(SECONDS * 32000);
    expect(timing.clip_end_wall_ms! - timing.first_pcm_wall_ms!).toBeGreaterThanOrEqual(0.97 * SECONDS * 1000);
    expect(timing.release_to_ready_ms).toBeGreaterThanOrEqual(35);
    expect(timing.release_to_ready_ms).toBeLessThan(SECONDS * 1000);
    // Every byte the recorder sent reached the reader, and the checker accepts the take.
    expect(timing.recorder_bytes_emitted).toBe(bytes);
    expect(await checkTake(asReceiptTake(timing, bytes))).toEqual({ code: 0, failures: [] });
  }, 15_000);

  it("refuses a clock started at clip start", async () => {
    const { timing, bytes } = await playedTake(new ClipStartClock());
    expect(timing.release_to_ready_ms).toBeGreaterThan(SECONDS * 1000);
    const result = await checkTake(asReceiptTake(timing, bytes));
    expect(result.code).toBe(1);
    expect(result.failures).toContain("timing: take clip clock does not start at key release");
  }, 15_000);
});

describe("dictation-ready-le20s receipt takes", () => {
  it("carries named numbers and labels only", () => {
    let tick = 0;
    const clock = new TakeClock(() => ({ mono: tick, wall: 1000 + tick++ }));
    clock.release();
    clock.ready();
    const timing = clock.timing({ first_pcm_wall_ms: 0, clip_end_wall_ms: 0, clip_bytes_emitted: 0, emitted_bytes: 0, stopped_wall_ms: 0 });
    const sound = asReceiptTake(timing, 0);
    const leaky = receiptTake({ ...sound, pass: 0, index: 0, worker: "w", warmup: false, text: "words" } as RealtimeTake);
    expect(leaky).toEqual(sound);
    expect(Object.keys(leaky)).not.toContain("text");
    expect(Object.keys(leaky)).not.toContain("worker");
  });
});

describe("dictation-ready-le20s identity and load", () => {
  const body = { models: { recognizer: "parakeet", qwen_sha256: "d".repeat(64), polish_model: "mlx-community/Qwen3-4B-Instruct-2507-4bit" },
    runtime: { bun_version: "1.4.5", mlx_lm_version: "0.31.3" }, settings: { polish: true, smart_chunks: false } };

  it("digests the identity exactly as the checker does", async () => {
    const checker = Bun.spawn(["python3", "-B", "-c",
      "import importlib.util, json, sys\n" +
      "s = importlib.util.spec_from_file_location('d', sys.argv[1]); d = importlib.util.module_from_spec(s); s.loader.exec_module(d)\n" +
      "print(d.identity_sha256(json.load(sys.stdin)))", join(project, "ratchet/dictation_ready.py")], {
      env: process.env, stdin: Buffer.from(JSON.stringify(body)), stdout: "pipe", stderr: "pipe",
    });
    const out = (await new Response(checker.stdout).text()).trim();
    expect(await checker.exited).toBe(0);
    expect(identityDigest(body)).toBe(out);
    expect(identityDigest({ ...body, settings: { ...body.settings, smart_chunks: true } })).not.toBe(out);
  });

  it("does not reuse a take saved under another identity", () => {
    const directory = mkdtempSync(join(process.env.VOICELAYER_TMP_ROOT!, "dr-pass-"));
    const clips = [{ id: "a", seconds: 3 }, { id: "b", seconds: 4 }] as never[];
    passPlan(clips, 0).forEach((id, index) => writeFileSync(join(directory, `rt-0-${index}.json`), JSON.stringify(
      { id, pass: 0, index, warmup: false, identity_sha256: index === 0 ? "1".repeat(64) : "2".repeat(64) })));
    expect(readPass(directory, clips, 0).length).toBe(2);
    expect(readPass(directory, clips, 0, "1".repeat(64)).length).toBe(1);
    expect(readPass(directory, clips, 0, "2".repeat(64)).length).toBe(0);
  });

  it("counts a take's own load, not only the pass endpoints", () => {
    const clips = [{ id: "a", seconds: 3 }] as never[];
    const takes = [{ id: "a", release_to_ready_ms: 500, plain: { added: 0, lost: 0 }, reference: { added: 0, missing: 0 },
      load1: 13, tree_footprint_mb: 1 }] as RealtimeTake[];
    const receipt = buildReceipt({ clips, selected: clips, passes: [{ load1_before: 3, load1_after: 3, takes }], provenance: {},
      settings: {} as never, memory: { free_percent_before: 50, free_percent_after: 50 } });
    expect(receipt.loaded).toBe(true);
    expect(receipt.complete).toBe(false);
  });
});

describe("dictation-ready-le20s recognizer", () => {
  it("owns the resident Parakeet as the daemon does, through the private lock", async () => {
    const { parakeetServer } = await import("../src/parakeet-server");
    const { releaseProcessLock } = await import("../src/process-lock");
    const model = mkdtempSync(join(process.env.VOICELAYER_TMP_ROOT!, "dr-model-"));
    for (const name of ["config.json", "model.safetensors", "tokenizer.model"]) writeFileSync(join(model, name), "");
    const keys = ["VOICELAYER_PARAKEET_MODEL", "VOICELAYER_PARAKEET_PYTHON", "VOICEBAR_PARENT_PID"] as const;
    const saved = keys.map(key => process.env[key]);
    Object.assign(process.env, { VOICELAYER_PARAKEET_MODEL: model, VOICELAYER_PARAKEET_PYTHON: process.execPath,
      VOICEBAR_PARENT_PID: String(process.ppid) });
    try {
      // The failed smoke run's state: assets present, but nobody owns the resident engine.
      expect(parakeetServer.isAvailable()).toBe(false);
      await claimParakeetOwner();
      expect(parakeetServer.isAvailable()).toBe(true);
    } finally {
      releaseProcessLock();
      keys.forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; });
    }
    expect(parakeetServer.isAvailable()).toBe(false);
  });

  it("accepts only the recognizer that ships", () => {
    expect(shipsRecognizer("parakeet-resident")).toBe(true);
    expect(shipsRecognizer("parakeet-resident+trailing-gap+kept-native")).toBe(true);
    expect(shipsRecognizer("parakeet-resident+fallback-provider-error->whisper.cpp")).toBe(false);
    expect(shipsRecognizer("whisper-server")).toBe(false);
    expect(shipsRecognizer(null)).toBe(false);
  });
});

describe("dictation-ready-le20s summary", () => {
  const clips = [{ id: "a", seconds: 3 }, { id: "b", seconds: 19 }, { id: "c", seconds: 30 }, { id: "d", seconds: 55 }];
  const take = (id: string, ms: number) => ({ id, release_to_ready_ms: ms, plain: { added: 0, lost: 0 } }) as RealtimeTake;

  it("uses only takes of 20 s or less for the row and reports the longer groups apart", () => {
    expect(clips.map(c => groupOf(c.seconds))).toEqual(["le20", "le20", "20to40", "gt40"]);
    expect(passPlan(clips, 1).sort()).toEqual(["a", "b"]);
    const result = summarize(clips, [{ takes: [take("a", 500), take("b", 900), take("c", 2000), take("d", 4000)] },
      { takes: [take("a", 600), take("b", 700)] }, { takes: [take("a", 800), take("b", 1000)] }]);
    expect(result.value_ms).toBe(600);
    expect(result.groups["20to40"]).toEqual({ n: 1, p50: 2000, p90: 2000 });
    expect(result.groups.gt40.p50).toBe(4000);
  });
});

describe("dictation-ready-le20s memory: the quantity heavy-run limits", () => {
  it("splits the tree by role: selves alone, subtrees with descendants, the rest as other", async () => {
    // A labelled subtree (a shell and its sleep) and an unlabelled sleep, both children of this process.
    const owned = Bun.spawn(["/bin/sh", "-c", "/bin/sleep 30 & wait"], { env: process.env });
    const loose = Bun.spawn(["/bin/sleep", "30"], { env: process.env });
    try {
      await Bun.sleep(300);
      const read = (pid: number) => pid === process.pid ? 1000 : 10;
      const split = treeFootprint(process.pid, { worker: process.pid }, { parakeet: owned.pid }, read);
      expect(split.roles.worker).toBe(1000);
      expect(split.roles.parakeet).toBe(20);
      expect(split.other).toBeGreaterThanOrEqual(10);
      expect(split.total).toBe(split.roles.worker + split.roles.parakeet + split.other);
    } finally { owned.kill(); loose.kill(); }
  });

  it("keeps the highest sampled total of a take, not the last one", () => {
    const values = [5000, 9000, 6000];
    let i = 0;
    let tick: (() => void) | undefined;
    const interval = spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void) => {
      tick = callback;
      return 0;
    }) as unknown as typeof setInterval);
    let peak: FootprintPeak | undefined;
    try {
      peak = new FootprintPeak(() => ({ total: values[i++], roles: {}, other: 0 }), () => {});
      expect(i).toBe(1);
      expect(interval).toHaveBeenCalledWith(expect.any(Function), 1000);
      tick!();
      tick!();
      expect(i).toBe(3);
      expect(peak.stop()?.total).toBe(9000);
      peak = undefined;
    } finally {
      peak?.stop();
      interval.mockRestore();
    }
  });
});
