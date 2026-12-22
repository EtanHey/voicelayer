import { normalizeWords } from "../src/stt-decode-benchmark";
import type { TakeStageTimings } from "../src/take-stage-timings";

export type Timings = ReturnType<TakeStageTimings["snapshot"]>;
export interface Take {
  id: string;
  round: number;
  stage_timings_ms: Timings;
  backend: string;
  polishStatus: string;
  words: ReturnType<typeof scoreWords>;
}

/** Nearest rank. Even medians are the lower of the two middle observations. */
export function percentile(values: number[], p: number): number {
  if (!(p > 0 && p <= 1) || !values.length || values.some(v => !Number.isFinite(v) || v < 0)) {
    throw new Error("Invalid percentile input");
  }
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1];
}

/** Multiset differences retain repetitions. Substitution counts once on each side. */
export function scoreWords(reference: string, output: string) {
  const expected = normalizeWords(reference);
  const actual = normalizeWords(output);
  const remaining = new Map<string, number>();
  for (const word of expected) remaining.set(word, (remaining.get(word) ?? 0) + 1);
  let added = 0;
  for (const word of actual) {
    const count = remaining.get(word) ?? 0;
    if (count) remaining.set(word, count - 1);
    else added++;
  }
  return { reference: expected.length, output: actual.length, added, missing: expected.length - actual.length + added };
}

export function summarize(takes: Take[]) {
  const warm = takes.filter(t => t.round > 0);
  if (!warm.length || takes[0].round !== 0) throw new Error("Need cold and measured takes");
  const keys = Object.keys(takes[0].stage_timings_ms) as (keyof Timings)[];
  const stages = keys.map(stage => {
    const samples = warm.map(t => t.stage_timings_ms[stage]);
    return { stage, p50: percentile(samples, .5), p90: percentile(samples, .9) };
  });
  const total = stages.find(row => row.stage === "total")!;
  const top = stages.filter(row => row !== total).sort((a, b) => b.p90 - a.p90).slice(0, 3)
    .map(row => ({ ...row, percent: total.p90 ? 100 * row.p90 / total.p90 : 0 }));
  const words = { reference: 0, output: 0, added: 0, missing: 0 };
  const statuses: Record<string, number> = {};
  const backends: Record<string, number> = {};
  for (const take of warm) {
    for (const key of Object.keys(words) as (keyof typeof words)[]) words[key] += take.words[key];
    statuses[take.polishStatus] = (statuses[take.polishStatus] ?? 0) + 1;
    backends[take.backend] = (backends[take.backend] ?? 0) + 1;
  }
  return { n: warm.length, cold: takes[0], total, stages, top, words, statuses, backends };
}

export function splitByLength(clips: { id: string; seconds: number }[], takes: Take[]) {
  const durations = new Map(clips.map(clip => [clip.id, clip.seconds]));
  const buckets = ["<8 s", "8–20 s", ">20 s"].map(length => ({ length, samples: [] as number[] }));
  for (const take of takes) {
    if (take.round === 0) continue;
    const seconds = durations.get(take.id);
    if (!seconds || !Number.isFinite(seconds) || seconds < 0) throw new Error("Missing clip duration");
    buckets[seconds < 8 ? 0 : seconds <= 20 ? 1 : 2].samples.push(take.stage_timings_ms.total);
  }
  return buckets.map(({ length, samples }) => ({
    length, n: samples.length, p50: percentile(samples, .5), p90: percentile(samples, .9),
  }));
}
