import { readFileSync } from "node:fs";
import manifest from "./dictation-manifest.json";
import { conditions, prefixConditions, type Observation, type Condition } from "./dictation-stats";

type Row = Pick<Observation, "condition" | "id" | "round" | "transcript"> & { stage_timings_ms: { total: number } };
type Report = { status: string; clips: typeof manifest; arms: { condition: Condition; takes: Row[] }[] };

function index(report: Report) {
  if (report.status !== "COMPLETE" || report.clips.length !== manifest.length ||
      manifest.some(clip => !report.clips.some(c => c.id === clip.id && c.sha256 === clip.sha256))) {
    throw new Error("Expected a complete run of the frozen corpus");
  }
  const rows = new Map<string, Row>();
  for (const arm of report.arms) for (const t of arm.takes) {
    if (t.round === 0) continue;
    const key = [arm.condition, t.id, t.round].join("/");
    if (rows.has(key) || t.condition !== arm.condition || !Number.isFinite(t.stage_timings_ms.total) ||
        t.stage_timings_ms.total < 0 || typeof t.transcript !== "string") throw new Error("Invalid pair: " + key);
    rows.set(key, t);
  }
  if (rows.size !== manifest.length * conditions.length * 2) throw new Error("Incomplete measurements");
  return (key: string) => {
    const row = rows.get(key);
    if (!row) throw new Error("Missing pair: " + key);
    return row;
  };
}

export function compare(before: Report, after: Report) {
  const baseline = index(before), candidate = index(after);
  const modes = before.arms.some(arm => arm.condition === "on-fixed") ? prefixConditions : conditions;
  for (const report of [before, after]) {
    if (report.arms.length !== modes.length || !modes.every(mode => report.arms.some(arm => arm.condition === mode))) {
      throw new Error("Expected matching comparison arms");
    }
  }
  return modes.map(condition => {
    const pairs = manifest.flatMap(({ id, seconds }) => [1, 2].map(round => {
      const key = [condition, id, round].join("/");
      const a = baseline(key), b = candidate(key);
      return { id, round, length: seconds < 8 ? "<8 s" : seconds <= 20 ? "8–20 s" : ">20 s",
        deltaMs: b.stage_timings_ms.total - a.stage_timings_ms.total, textChanged: a.transcript !== b.transcript };
    }));
    const groups = ["all", ...new Set(pairs.map(p => p.length))].map(length => {
      const group = pairs.filter(p => length === "all" || p.length === length);
      const sorted = group.map(p => p.deltaMs).sort((a, b) => a - b);
      return { length, n: group.length, medianDeltaMs: sorted[Math.ceil(sorted.length / 2) - 1],
        textChanges: group.filter(p => p.textChanged).length };
    });
    return { condition, groups, pairs };
  });
}

if (import.meta.main) {
  const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
  if (process.argv.length !== 4) throw new Error("Expected baseline.json candidate.json");
  console.log(JSON.stringify(compare(read(process.argv[2]), read(process.argv[3])), null, 2));
}
