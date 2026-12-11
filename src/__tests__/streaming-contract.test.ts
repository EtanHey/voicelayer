import { describe, expect, it } from "bun:test";
import {
  STREAM_FRAME_SAMPLES,
  base64DecodedLength,
  splitNdjson,
  validateStream,
  validateTimedStream,
  type TimedLine,
} from "../streaming/contract";

const ID = "6f1c2b9e-3d4a-4b5c-8d7e-9f0a1b2c3d4e";

function start(extra: Record<string, unknown> = {}) {
  return JSON.stringify({ type: "start", request_id: ID, sample_rate: 24000, channels: 1, format: "s16le", state: "generating", queue_position: 0, ...extra });
}

function state(value: string, extra: Record<string, unknown> = {}) {
  return JSON.stringify({ type: "state", request_id: ID, state: value, ...extra });
}

function audio(seq: number, sampleOffset: number, samples = STREAM_FRAME_SAMPLES, extra: Record<string, unknown> = {}) {
  return JSON.stringify({ type: "audio", seq, sample_offset: sampleOffset, samples, pcm: Buffer.alloc(samples * 2).toString("base64"), ...extra });
}

function end(status: string, total: number, extra: Record<string, unknown> = {}) {
  return JSON.stringify({ type: "end", status, total_samples: total, duration_ms: (total * 1000) / 24000, ...extra });
}

const F = STREAM_FRAME_SAMPLES;

function goodStream(): string[] {
  return [start(), audio(0, 0), audio(1, F), audio(2, 2 * F, 100), end("ok", 2 * F + 100)];
}

function errorsOf(lines: string[], options = {}): string[] {
  const result = validateStream(lines, options);
  expect(result.ok).toBe(false);
  return result.errors;
}

describe("validateStream accepts the v1 grammar", () => {
  it("accepts a well-formed stream and reports delivered samples", () => {
    const result = validateStream(goodStream(), { requestId: ID });
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.deliveredSamples).toBe(2 * F + 100);
    expect(result.frames.map((f) => f.type)).toEqual(["start", "audio", "audio", "audio", "end"]);
  });

  it("accepts a tombstoned request: start then end cancelled/client with no audio", () => {
    expect(validateStream([start(), end("cancelled", 0, { reason: "client" })]).ok).toBe(true);
  });

  it("accepts runaway_cut when cut_at_sample == total_samples == delivered", () => {
    const lines = [start(), audio(0, 0), audio(1, F), end("runaway_cut", 2 * F, { reason: "duration_cap", cut_at_sample: 2 * F })];
    expect(validateStream(lines).errors).toEqual([]);
  });

  it("accepts a missing end only when the client disconnected first", () => {
    const lines = [start(), audio(0, 0)];
    expect(errorsOf(lines)).toContain("no end frame");
    expect(validateStream(lines, { clientDisconnected: true }).ok).toBe(true);
  });

  it("ignores one trailing newline", () => {
    expect(validateStream(splitNdjson(goodStream().join("\n") + "\n")).ok).toBe(true);
  });
});

describe("validateStream rejects broken streams", () => {
  it("a gap in seq", () => {
    const lines = [start(), audio(0, 0), audio(2, F), end("ok", 2 * F)];
    expect(errorsOf(lines).join("\n")).toContain("seq 2, expected 1");
  });

  it("overlapping audio (sample_offset behind the previous frame's end)", () => {
    const lines = [start(), audio(0, 0), audio(1, F - 10), end("ok", 2 * F - 10)];
    expect(errorsOf(lines).join("\n")).toContain("gap or overlap");
  });

  it("a sample gap between frames", () => {
    const lines = [start(), audio(0, 0), audio(1, F + 10), end("ok", 2 * F + 10)];
    expect(errorsOf(lines).join("\n")).toContain("gap or overlap");
  });

  it("two end frames", () => {
    const lines = [start(), audio(0, 0), end("ok", F), end("ok", F)];
    const errors = errorsOf(lines).join("\n");
    expect(errors).toContain("second end frame");
    expect(errors).toContain("frame after end");
  });

  it("audio after the end", () => {
    const lines = [start(), audio(0, 0), end("ok", F), audio(1, F)];
    expect(errorsOf(lines).join("\n")).toContain("not the last line");
  });

  it("start missing, late, or repeated", () => {
    expect(errorsOf([audio(0, 0), end("ok", F)]).join("\n")).toContain("no start frame");
    expect(errorsOf([start(), start(), end("ok", 0)]).join("\n")).toContain("second start frame");
    expect(errorsOf([start({ request_id: "other" })], { requestId: ID, clientDisconnected: true }).join("\n")).toContain("!= " + ID);
  });

  it("audio after the cancel ack point", () => {
    const lines = [start(), audio(0, 0), audio(1, F), end("cancelled", 2 * F, { reason: "client" })];
    expect(validateStream(lines, { ackIndex: 3 }).ok).toBe(true);
    expect(errorsOf(lines, { ackIndex: 2 }).join("\n")).toContain("audio after the cancel ack");
  });

  it("an end after the ack that is not cancelled/client", () => {
    const lines = [start(), audio(0, 0), end("ok", F)];
    expect(errorsOf(lines, { ackIndex: 2 }).join("\n")).toContain("must be cancelled/client");
  });

  it("a runaway cut whose cut_at_sample does not match", () => {
    const lines = [start(), audio(0, 0), audio(1, F), end("runaway_cut", 2 * F, { reason: "duration_cap", cut_at_sample: 3 * F })];
    expect(errorsOf(lines).join("\n")).toContain("cut_at_sample == total_samples");
    const missing = [start(), audio(0, 0), end("runaway_cut", F, { reason: "token_cap" })];
    expect(errorsOf(missing).join("\n")).toContain("cut_at_sample == total_samples");
  });

  it("total_samples that is not the sum of delivered samples", () => {
    expect(errorsOf([start(), audio(0, 0), end("ok", F + 1)]).join("\n")).toContain("!= delivered samples");
  });

  it("pcm that does not decode to 2 × samples bytes, or is not base64", () => {
    const short = [start(), audio(0, 0, F, { pcm: Buffer.alloc(F).toString("base64") }), end("ok", F)];
    expect(errorsOf(short).join("\n")).toContain(`expected ${F * 2}`);
    const junk = [start(), audio(0, 0, F, { pcm: "not base64!" }), end("ok", F)];
    expect(errorsOf(junk).join("\n")).toContain("not valid base64");
  });

  it("unknown statuses, reasons and misplaced fields", () => {
    expect(errorsOf([start(), end("done", 0)]).join("\n")).toContain("end.status");
    expect(errorsOf([start(), end("cancelled", 0, { reason: "bored" })]).join("\n")).toContain("cancelled reason");
    expect(errorsOf([start(), end("runaway_cut", 0, { reason: "client", cut_at_sample: 0 })]).join("\n")).toContain("runaway_cut reason");
    expect(errorsOf([start(), end("error", 0)]).join("\n")).toContain("error end needs a reason");
    expect(errorsOf([start(), end("ok", 0, { reason: "client" })]).join("\n")).toContain("end ok carries a reason");
    expect(errorsOf([start(), end("ok", 0, { cut_at_sample: 0 })]).join("\n")).toContain("cut_at_sample on a ok end");
    expect(errorsOf([start(), JSON.stringify({ type: "end", status: "ok", total_samples: 0, duration_ms: 5 })]).join("\n")).toContain("duration_ms");
  });

  it("wrong format fields and non-JSON lines", () => {
    expect(errorsOf([start({ sample_rate: 16000 }), end("ok", 0)]).join("\n")).toContain("sample_rate");
    expect(errorsOf([start({ format: "f32le" }), end("ok", 0)]).join("\n")).toContain("format");
    expect(errorsOf([start(), "{not json", end("ok", 0)]).join("\n")).toContain("not JSON");
    expect(errorsOf([start(), JSON.stringify({ type: "progress" }), end("ok", 0)]).join("\n")).toContain("unknown frame type");
    expect(errorsOf([]).join("\n")).toContain("empty stream");
  });
});

describe("base64DecodedLength", () => {
  it("counts decoded bytes with and without padding", () => {
    for (const n of [0, 1, 2, 3, 4, 5, 15360]) {
      expect(base64DecodedLength(Buffer.alloc(n).toString("base64"))).toBe(n);
    }
    expect(base64DecodedLength("abc")).toBeNull();
  });
});

describe("validateStream: request states and ids", () => {
  it("accepts queued heartbeats, then loading heartbeats, then generating, then audio", () => {
    const lines = [start({ state: "queued", queue_position: 2 }), state("queued", { queue_position: 1 }), state("queued", { queue_position: 0 }),
      state("loading"), state("loading"), state("generating"), audio(0, 0), end("ok", F)];
    expect(validateStream(lines).errors).toEqual([]);
  });

  it("accepts a queued request cancelled before it ever generates", () => {
    expect(validateStream([start({ state: "queued" }), state("queued"), end("cancelled", 0, { reason: "client" })]).ok).toBe(true);
  });

  it("rejects a start without a state, or with an unknown one", () => {
    const { state: _omit, ...bare } = JSON.parse(start()) as Record<string, unknown>;
    expect(errorsOf([JSON.stringify(bare), end("ok", 0)]).join("\n")).toContain("start.state");
    expect(errorsOf([start({ state: "warming" }), end("ok", 0)]).join("\n")).toContain("start.state");
  });

  it("rejects a state frame after the first audio frame", () => {
    expect(errorsOf([start(), audio(0, 0), state("generating"), end("ok", F)]).join("\n")).toContain("after the first audio frame");
  });

  it("rejects a state that moves backwards", () => {
    expect(errorsOf([start({ state: "loading" }), state("queued"), end("cancelled", 0, { reason: "client" })]).join("\n")).toContain("moved backwards");
    expect(errorsOf([start(), state("loading"), audio(0, 0), end("ok", F)]).join("\n")).toContain("moved backwards");
  });

  it("accepts a repeated state in any state, generating included, as a heartbeat (lead ruling 21:20)", () => {
    const lines = [start({ state: "loading" }), state("generating"), state("generating"), state("generating"), audio(0, 0), end("ok", F)];
    expect(validateStream(lines).errors).toEqual([]);
    expect(validateStream([start(), state("generating"), audio(0, 0), end("ok", F)]).errors).toEqual([]);
  });

  it("rejects audio before generating was announced", () => {
    expect(errorsOf([start({ state: "queued" }), audio(0, 0), end("ok", F)]).join("\n")).toContain("generating was never announced");
    expect(errorsOf([start({ state: "loading" }), audio(0, 0), end("ok", F)]).join("\n")).toContain("still loading");
  });

  it("rejects a state frame for another request", () => {
    const other = JSON.stringify({ type: "state", request_id: "00000000-0000-4000-8000-000000000000", state: "generating" });
    expect(errorsOf([start({ state: "queued" }), other, end("cancelled", 0, { reason: "client" })]).join("\n")).toContain("does not match start");
  });

  it("compares request ids case-insensitively, and requires the lowercase canonical form in start", () => {
    expect(validateStream(goodStream(), { requestId: ID.toUpperCase() }).ok).toBe(true);
    expect(errorsOf([start({ request_id: ID.toUpperCase() }), end("ok", 0)]).join("\n")).toContain("lowercase canonical");
  });
});

/** Build timed events: [line, atMs] pairs. */
function timed(...pairs: [string, number][]): TimedLine[] {
  return pairs.map(([line, atMs]) => ({ line, atMs }));
}

describe("validateTimedStream enforces the §5 deadlines", () => {
  it("accepts a long queue kept alive by heartbeats (no first-audio clock while queued)", () => {
    const events = timed([start({ state: "queued", queue_position: 3 }), 100], [state("queued"), 4_100], [state("queued"), 8_000],
      [state("queued"), 12_500], [state("generating"), 15_000], [audio(0, 0), 17_500], [end("ok", F), 17_600]);
    const result = validateTimedStream(events, { requestStartMs: 0 });
    expect(result.errors).toEqual([]);
    expect(result.firstAudioClock).toBe("generating");
    expect(result.firstAudioAfterMs).toBe(2_500);
  });

  it("accepts a 3.8 s load, where the 10 s loading clock keeps running through generating", () => {
    const events = timed([start({ state: "loading" }), 50], [state("loading"), 2_050], [state("generating"), 3_850],
      [audio(0, 0), 7_000], [end("ok", F), 7_100]);
    const result = validateTimedStream(events, { requestStartMs: 0 });
    expect(result.errors).toEqual([]);
    expect(result.firstAudioClock).toBe("loading");
  });

  it("rejects a warm first audio after 3 s (slow first frame)", () => {
    const events = timed([start(), 50], [audio(0, 0), 4_050], [end("ok", F), 4_100]);
    expect(validateTimedStream(events, { requestStartMs: 0 }).errors.join("\n")).toContain("after generating was announced (limit 3000 ms)");
  });

  it("rejects a queued request whose heartbeat goes missing", () => {
    const events = timed([start({ state: "queued" }), 50], [state("queued"), 4_000], [state("queued"), 10_000],
      [state("generating"), 11_000], [audio(0, 0), 11_200], [end("ok", F), 11_300]);
    expect(validateTimedStream(events, { requestStartMs: 0 }).errors.join("\n")).toContain("6000 ms since the previous frame (limit 5000 ms)");
  });

  it("rejects a load over 10 s even with heartbeats", () => {
    const events = timed([start({ state: "loading" }), 50], [state("loading"), 4_050], [state("loading"), 8_050],
      [state("generating"), 10_000], [audio(0, 0), 10_600], [end("ok", F), 10_700]);
    expect(validateTimedStream(events, { requestStartMs: 0 }).errors.join("\n")).toContain("after loading was announced (limit 10000 ms)");
  });

  it("rejects a late start, and silence before observation stopped", () => {
    expect(validateTimedStream(timed([start(), 2_500], [audio(0, 0), 2_600], [end("ok", F), 2_700]), { requestStartMs: 0 })
      .errors.join("\n")).toContain("start arrived 2500 ms after the request");
    const truncated = timed([start({ state: "queued" }), 50], [state("queued"), 4_000]);
    expect(validateTimedStream(truncated, { requestStartMs: 0, clientDisconnected: true, observedUntilMs: 9_500 })
      .errors.join("\n")).toContain("no frame for 5500 ms");
  });

  it("applies the same deadline to an end that arrives with no audio", () => {
    const events = timed([start(), 50], [end("error", 0, { reason: "stub synthesis error" }), 3_500]);
    expect(validateTimedStream(events, { requestStartMs: 0 }).errors.join("\n")).toContain("limit 3000 ms");
  });

  it("does not hold a client cancel to the first-audio deadline", () => {
    const events = timed([start(), 50], [end("cancelled", 0, { reason: "client" }), 4_500]);
    expect(validateTimedStream(events, { requestStartMs: 0 }).errors).toEqual([]);
    const preempted = timed([start(), 50], [end("cancelled", 0, { reason: "preempted" }), 4_500]);
    expect(validateTimedStream(preempted, { requestStartMs: 0 }).ok).toBe(false);
  });

  it("accepts a generating -> generating heartbeat stream that keeps every gap under 5 s (lead ruling 21:20)", () => {
    const events = timed([start({ state: "loading" }), 50], [state("generating"), 1_000], [state("generating"), 5_000],
      [audio(0, 0), 7_000], [end("ok", F), 7_100]);
    const result = validateTimedStream(events, { requestStartMs: 0 });
    expect(result.errors).toEqual([]);
    expect(result.firstAudioClock).toBe("loading");
    expect(result.maxGapMs).toBe(4_000);
  });

  it("rejects loading -> generating followed by a 6 s silence with no generating heartbeat", () => {
    const events = timed([start({ state: "loading" }), 50], [state("generating"), 1_000], [audio(0, 0), 7_000], [end("ok", F), 7_100]);
    const errors = validateTimedStream(events, { requestStartMs: 0 }).errors;
    expect(errors.join("\n")).toContain("6000 ms since the previous frame (limit 5000 ms)");
    expect(errors.join("\n")).not.toContain("after loading was announced");
  });

  it("rejects a late no-audio end that is not a client cancel, even with heartbeats", () => {
    for (const [status, extra] of [["error", { reason: "stub synthesis error" }], ["cancelled", { reason: "engine_stopped" }]] as const) {
      const events = timed([start(), 50], [state("generating"), 2_000], [end(status, 0, extra), 3_500]);
      expect(validateTimedStream(events, { requestStartMs: 0 }).errors.join("\n")).toContain("limit 3000 ms");
    }
    const onTime = timed([start(), 50], [end("error", 0, { reason: "stub synthesis error" }), 2_900]);
    expect(validateTimedStream(onTime, { requestStartMs: 0 }).errors).toEqual([]);
  });

  it("accepts a late client-cancel end with no audio, kept alive by heartbeats", () => {
    const events = timed([start({ state: "loading" }), 50], [state("generating"), 3_000], [state("generating"), 7_000],
      [state("generating"), 11_000], [end("cancelled", 0, { reason: "client" }), 12_000]);
    expect(validateTimedStream(events, { requestStartMs: 0 }).errors).toEqual([]);
  });

  it("does not apply observedUntilMs to the first-audio deadline of a stream that has an end (review r2 nit)", () => {
    const cancelled = timed([start(), 50], [end("cancelled", 0, { reason: "client" }), 4_500]);
    const result = validateTimedStream(cancelled, { requestStartMs: 0, observedUntilMs: 4_500 });
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    // A late non-client end still breaches, measured at the end frame, not at observedUntilMs.
    const late = timed([start(), 50], [end("error", 0, { reason: "stub synthesis error" }), 3_500]);
    const lateResult = validateTimedStream(late, { requestStartMs: 0, observedUntilMs: 60_000 });
    expect(lateResult.firstAudioAfterMs).toBe(3_450);
    expect(lateResult.errors.join("\n")).toContain("limit 3000 ms");
  });

  it("scales every deadline with timeScale (for paced stubs)", () => {
    const events = timed([start(), 1], [audio(0, 0), 40], [end("ok", F), 41]);
    expect(validateTimedStream(events, { requestStartMs: 0, timeScale: 0.01 }).errors.join("\n")).toContain("limit 30 ms");
    expect(validateTimedStream(events, { requestStartMs: 0, timeScale: 0.1 }).ok).toBe(true);
  });

  it("rejects receive times that go backwards, and keeps grammar errors", () => {
    const events = timed([start(), 10], [audio(0, 0), 5], [audio(2, F), 20], [end("ok", 2 * F), 30]);
    const errors = validateTimedStream(events, { requestStartMs: 0 }).errors.join("\n");
    expect(errors).toContain("receive time goes backwards");
    expect(errors).toContain("seq 2, expected 1");
  });
});

describe("validators: review findings (CodeRabbit on #1068)", () => {
  it("rejects a state frame written after the cancel ack (the fence covers state frames too)", () => {
    const lines = [start({ state: "queued" }), state("queued"), end("cancelled", 0, { reason: "client" })];
    expect(errorsOf(lines, { ackIndex: 1 }).join("\n")).toContain("state frame after the cancel ack");
    expect(validateStream(lines, { ackIndex: 2 }).errors).toEqual([]);
  });

  it("requires start.request_id to be a UUIDv4, not just a lowercase string", () => {
    expect(errorsOf([start({ request_id: "invalid" }), end("cancelled", 0, { reason: "client" })]).join("\n")).toContain("UUIDv4");
  });

  it("returns errors instead of throwing on fields whose values cannot be stringified", () => {
    const poisoned = { toString: null };
    const bySeq = validateStream([start(), audio(0, 0, F, { seq: poisoned }), end("ok", F)]);
    expect(bySeq.ok).toBe(false);
    expect(bySeq.errors.join("\n")).toContain("seq must be a non-negative integer");
    const byOffset = validateStream([start(), audio(0, 0, F, { sample_offset: poisoned }), end("ok", F)]);
    expect(byOffset.errors.join("\n")).toContain("sample_offset must be a non-negative integer");
    const byCut = validateStream([start(), audio(0, 0), end("runaway_cut", F, { reason: "duration_cap", cut_at_sample: poisoned })]);
    expect(byCut.ok).toBe(false);
    expect(byCut.errors.join("\n")).toContain("runaway_cut needs cut_at_sample");
    // Ordinary sequence gaps keep the actual and expected numbers.
    expect(errorsOf([start(), audio(0, 0), audio(2, F), end("ok", 2 * F)]).join("\n")).toContain("seq 2, expected 1");
  });

  it("counts delivered samples as the sum of audio samples, separately from the claimed offset", () => {
    const result = validateStream([start(), audio(0, 5, 1), end("ok", 1)]);
    expect(result.deliveredSamples).toBe(1);
    expect(result.errors.join("\n")).toContain("sample_offset 5, expected 0");
    expect(result.errors.join("\n")).not.toContain("total_samples");
  });

  it("requires every stage value to be a finite number", () => {
    expect(errorsOf([start(), audio(0, 0), end("ok", F, { stages: { load_ms: "3800" } })]).join("\n")).toContain("stages.load_ms");
    expect(validateStream([start(), audio(0, 0), end("ok", F, { stages: { load_ms: 3800, extra_ms: 1.5 } })]).errors).toEqual([]);
  });

  it("rejects non-finite or misordered timestamps instead of passing the deadlines", () => {
    const nan = timed([start(), Number.NaN], [audio(0, 0), 4_000], [end("ok", F), 4_100]);
    const result = validateTimedStream(nan, { requestStartMs: 0 });
    expect(result.ok).toBe(false);
    expect(result.errors.join("\n")).toContain("line 0: receive time is not a finite number");
    const good = timed([start(), 50], [audio(0, 0), 100], [end("ok", F), 100]);
    expect(validateTimedStream(good, { requestStartMs: Number.NaN }).errors.join("\n")).toContain("requestStartMs must be a finite number");
    expect(validateTimedStream(good, { requestStartMs: 60 }).errors.join("\n")).toContain("start arrived before the request");
    const open = timed([start({ state: "queued" }), 50], [state("queued"), 2_000]);
    expect(validateTimedStream(open, { requestStartMs: 0, clientDisconnected: true, observedUntilMs: 1_000 })
      .errors.join("\n")).toContain("observedUntilMs is before the last frame");
    // Equal receive times (one chunk) stay valid.
    expect(validateTimedStream(good, { requestStartMs: 0 }).errors).toEqual([]);
  });
});
