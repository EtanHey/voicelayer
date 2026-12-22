import { expect, it } from "bun:test";
import { percentile, scoreWords, splitByLength, summarize, type Take } from "../../scripts/dictation-stats";
import { validateClip } from "../../scripts/dictation-corpus";
import { createWavBuffer } from "../input";

it("uses nearest rank without mutating samples or interpolating a tail", () => {
  const samples = [200, 3, 2, 8, 5, 6, 7, 1, 9, 4];
  expect(percentile(samples, .5)).toBe(5);
  expect(percentile(samples, .9)).toBe(9);
  expect(percentile(samples, 1)).toBe(200);
  expect(samples[0]).toBe(200);
  expect(percentile([.1], .9)).toBe(.1);
  for (const invalid of [[], [NaN], [Infinity], [-1]]) expect(() => percentile(invalid, .5)).toThrow();
  for (const p of [0, 2, NaN]) expect(() => percentile(samples, p)).toThrow();
});

it("scores repeated, substituted and missing words without penalizing case or order", () => {
  expect(scoreWords("Go go, don't stop.", "STOP go now")).toEqual({ reference: 4, output: 3, added: 1, missing: 2 });
  expect(scoreWords("One", "one one")).toEqual({ reference: 1, output: 2, added: 1, missing: 0 });
  expect(scoreWords("Still here", "").missing).toBe(2);
});

it("keeps the first take and excludes the entire warm-up pass from totals and outcomes", () => {
  function take(round: number, total: number): Take {
    return {
      id: "a", round, backend: "example", polishStatus: round ? "failed" : "applied",
      stage_timings_ms: { total, gates: 1, decode: 2, dictionary_rules: .1, polish: total - 4,
        delivery: 0, capture_end_to_decode: .9 },
      words: scoreWords("One two", "One"),
    };
  }
  const stats = summarize([take(0, 500), take(0, 1000), take(1, 8), take(2, 9), take(3, 10)]);
  expect(stats.cold.stage_timings_ms.total).toBe(500);
  expect(stats.total).toEqual({ stage: "total", p50: 9, p90: 10 });
  expect(stats.top.map(r => r.stage)).toEqual(["polish", "decode", "gates"]);
  expect(stats.top[0].percent).toBe(60);
  expect(stats.words).toEqual({ reference: 6, output: 3, added: 0, missing: 3 });
  expect(stats.statuses).toEqual({ failed: 3 });
  expect(() => summarize([take(0, 500)])).toThrow();
  const clips = [7.99, 8, 20, 20.01].map(seconds => ({ id: String(seconds), seconds }));
  const measured = clips.map(({ id, seconds }) => ({ ...take(1, seconds * 100), id }));
  expect(splitByLength(clips, [{ ...take(0, 9999), id: "8" }, ...measured])).toEqual([
    { length: "<8 s", n: 1, p50: 799, p90: 799 },
    { length: "8–20 s", n: 2, p50: 800, p90: 2000 },
    { length: ">20 s", n: 1, p50: 20.01 * 100, p90: 20.01 * 100 },
  ]);
});

it("requires nonempty references and a complete, non-silent 16 kHz mono PCM16 fixture", () => {
  const wav = Buffer.from(createWavBuffer(new Uint8Array(96000).fill(1)));
  expect(validateClip(wav, "three seconds")).toBe(3);
  expect(() => validateClip(wav, " ")).toThrow();
  for (const bytes of [wav.subarray(0, 44), wav.subarray(0, -2), Buffer.from(wav).fill(0, 44),
    Buffer.from(createWavBuffer(new Uint8Array(100).fill(1)))]) {
    expect(() => validateClip(bytes, "hello")).toThrow();
  }
  for (const field of [0, 4, 8, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40]) {
    const bad = Buffer.from(wav);
    bad[field] ^= 1;
    expect(() => validateClip(bad, "hello")).toThrow();
  }
});
