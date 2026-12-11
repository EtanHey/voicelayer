import { describe, expect, it } from "bun:test";
import {
  STREAM_FRAME_SAMPLES,
  base64DecodedLength,
  splitNdjson,
  validateStream,
} from "../streaming/contract";

const ID = "6f1c2b9e-3d4a-4b5c-8d7e-9f0a1b2c3d4e";

function start(extra: Record<string, unknown> = {}) {
  return JSON.stringify({ type: "start", request_id: ID, sample_rate: 24000, channels: 1, format: "s16le", queue_position: 0, ...extra });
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
