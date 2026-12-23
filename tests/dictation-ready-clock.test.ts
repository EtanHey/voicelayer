// dictation-ready-le20s, bench side: the paced fake recorder plays a clip at real-time pace,
// the take clock runs from key release, and a clock started at clip start is refused by the
// same receipt check hosted CI runs (ratchet/dictation_ready.py).
import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { TakeClock, groupOf, passPlan, receiptTake, summarize, type RecorderReceipt, type RealtimeTake } from "../scripts/dictation-realtime";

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
    reference: { added: 0, missing: 0 }, load1: 2.5, tree_rss_mb: 100 });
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
