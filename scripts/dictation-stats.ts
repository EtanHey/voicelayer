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

export function summarize(takes: Take[], warm = takes.filter(t => t.round > 0)) {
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

export const conditions = ["on-product", "on-no-warmup", "off"] as const;
export const prefixConditions = ["on-product", "on-fixed", "off"] as const;
export type Condition = typeof conditions[number] | typeof prefixConditions[number];
export interface RequestUsage {
  kind: "warmup" | "polish";
  cached: number | null;
  prompt: number | null;
}
export interface Observation extends Take {
  condition: Condition;
  load1: number;
  warmup: { status: string; latencyMs: number };
  requests: RequestUsage[];
  transcript: string;
  raw: string;
  session: string;
}

// Stagger inputs as well as rotating order. Even across off takes, never put the
// same complete prompt into the single-entry MLX cache twice in succession.
export function schedule(round: number, prefix = false) {
  const modes = prefix ? prefixConditions : conditions;
  return Array.from({ length: 40 }, (_, i) => modes.map((_, j) => {
    const index = (j + i + round) % 3;
    return { condition: modes[index], clip: (i + index * 13 + round * 7) % 40 };
  })).flat();
}

export function wordEdits(reference: string, output: string) {
  const a = normalizeWords(reference), b = normalizeWords(output);
  const cost = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => i + j));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      cost[i][j] = Math.min(cost[i - 1][j] + 1, cost[i][j - 1] + 1,
        cost[i - 1][j - 1] + Number(a[i - 1] !== b[j - 1]));
    }
  }
  const edits: string[] = [];
  let i = a.length, j = b.length;
  while (i || j) {
    if (i && j && a[i - 1] === b[j - 1]) { i--; j--; }
    else if (i && j && cost[i][j] === cost[i - 1][j - 1] + 1) edits.push(a[--i] + " → " + b[--j]);
    else if (i && cost[i][j] === cost[i - 1][j] + 1) edits.push(a[--i] + " → ∅");
    else edits.push("∅ → " + b[--j]);
  }
  return edits.reverse();
}
