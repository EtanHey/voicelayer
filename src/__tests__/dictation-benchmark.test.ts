import { expect, it } from "bun:test";
import { conditions, schedule, wordEdits, percentile, scoreWords, splitByLength, summarize, type Take } from "../../scripts/dictation-stats";
import { compare } from "../../scripts/compare-dictation";
import manifest from "../../scripts/dictation-manifest.json";
import { corpus, frozenPCM, validateClip } from "../../scripts/dictation-corpus";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testTmp } from "./setup/test-tmp";
import { createWavBuffer } from "../input";

it("checks shared or overridden WAVs before rendering and leaves mismatches untouched", async () => {
  const scratch = testTmp("bench-root");
  const home = testTmp("bench-home");
  const shared = join(home, ".local/share/voicelayer-bench/dictation-corpus");
  const custom = testTmp("bench-custom");
  for (const [i, dir] of [shared, custom, join(scratch, "dictation-corpus")].entries()) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `synthetic-${i}.wav`), "unchanged");
  }
  await expect(corpus(scratch, { HOME: home })).rejects.toThrow("Frozen WAV mismatch: synthetic-0");
  await expect(corpus(scratch, { HOME: home, VOICELAYER_BENCH_CORPUS_DIR: custom }))
    .rejects.toThrow("Frozen WAV mismatch: synthetic-1");
  expect(readFileSync(join(shared, "synthetic-0.wav"), "utf8")).toBe("unchanged");
  expect(readFileSync(join(custom, "synthetic-1.wav"), "utf8")).toBe("unchanged");
});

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
  expect(wordEdits("the next one went through", "the next 1 went through")).toEqual(["one → 1"]);
  expect(wordEdits("go home", "home go")).toHaveLength(2);
  expect(wordEdits("go go", "go")).toEqual(["go → ∅"]);
});

it("keeps the first take and excludes the entire warm-up pass from totals and outcomes", () => {
  for (const round of [0, 1, 2]) {
    const plan = schedule(round);
    for (const mode of conditions) {
      const indices = plan.filter(t => t.condition === mode).map(t => t.clip);
      expect(new Set(indices).size).toBe(40);
    }
    const polished = plan.filter(t => t.condition !== "off");
    expect(polished.every((t, i) => t.clip !== polished[i - 1]?.clip)).toBe(true);
    expect(plan).toHaveLength(120);
  }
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

it("pairs the prefix experiment on the same staggered clips and leaves the ordinary plan intact", () => {
  for (const round of [0, 1, 2]) {
    const ordinary = schedule(round);
    const fixed = schedule(round, true);
    expect(ordinary.filter(t => t.condition === "on-no-warmup")).toHaveLength(40);
    expect(fixed).toEqual(ordinary.map(t => t.condition === "on-no-warmup" ? { ...t, condition: "on-fixed" } : t));
    expect(new Set(fixed.filter(t => t.condition === "on-fixed").map(t => t.clip)).size).toBe(40);
  }
});

it("requires nonempty references and a complete, non-silent 16 kHz mono PCM16 fixture", () => {
  const wav = Buffer.from(createWavBuffer(new Uint8Array(96000).fill(1)));
  expect(validateClip(wav, "three seconds")).toBe(3);
  const clip = { id: "fixture", wav: testTmp("p1.wav"), reference: "hello", voice: "fixture", seconds: 3,
    sha256: new Bun.CryptoHasher("sha256").update(wav).digest("hex") };
  writeFileSync(clip.wav, wav);
  expect(frozenPCM(clip).length).toBe(96000);
  writeFileSync(clip.wav, Buffer.from(wav).fill(2, 44));
  expect(() => frozenPCM(clip)).toThrow("Frozen WAV mismatch");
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

it("pairs measured rows by condition, clip and pass across complete frozen reports", () => {
  const report = {
    status: "COMPLETE", clips: manifest,
    arms: conditions.map(condition => ({ condition, takes: manifest.flatMap(({ id }) =>
      [0, 1, 2].map(round => ({ condition, id, round, transcript: "same", stage_timings_ms: { total: 10 } }))) })),
  };
  const next = structuredClone(report);
  const rows = next.arms[0].takes;
  rows[0].stage_timings_ms.total = 999;
  rows[1].stage_timings_ms.total = 7;
  rows[1].transcript = "changed";
  rows.reverse();
  const result = compare(report, next);
  expect(result[0].pairs[0]).toMatchObject({ id: "synthetic-0", round: 1, deltaMs: -3, textChanged: true });
  expect(result[0].groups.map(g => [g.n, g.textChanges])).toEqual([[80, 1], [26, 1], [26, 0], [28, 0]]);
  expect(result[1].groups[0].textChanges).toBe(0);
  expect(() => compare(report, { ...next, status: "INTERIM" })).toThrow();
  rows[0] = rows[1];
  expect(() => compare(report, next)).toThrow("Invalid pair");
  next.clips[0].sha256 = "mismatch";
  expect(() => compare(report, next)).toThrow("frozen corpus");
});
