import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { source, licence, type Clip } from "./dictation-corpus";
import { conditions, prefixConditions, percentile, schedule, splitByLength, summarize, wordEdits, type Observation } from "./dictation-stats";

export function readRound(directory: string, clips: Clip[], round: number, prefix = false) {
  const rows: Observation[] = [];
  for (const [i, { condition, clip }] of schedule(round, prefix).entries()) {
    const path = join(directory, `take-${round}-${i}.json`);
    if (!existsSync(path)) break;
    const row: Observation = JSON.parse(readFileSync(path, "utf8"));
    if (row.round !== round || row.condition !== condition || row.id !== clips[clip].id) throw new Error("Invalid checkpoint");
    rows.push(row);
  }
  return rows;
}

function describe(clips: Clip[], takes: Observation[]) {
  // Render the first complete pass as a provisional warm-up comparison.
  const measured = takes.filter(t => t.round > 0);
  const samples = measured.length ? measured : takes.map(t => ({ ...t, round: 1 }));
  const stats = summarize(takes, samples);
  const loads = samples.map(t => t.load1);
  const edits: Record<string, number> = {};
  const warmups: Record<string, number> = {};
  for (const t of samples) {
    const reference = clips.find(c => c.id === t.id)!.reference;
    for (const edit of wordEdits(reference, t.transcript)) edits[edit] = (edits[edit] ?? 0) + 1;
    warmups[t.warmup.status] = (warmups[t.warmup.status] ?? 0) + 1;
  }
  const first = samples.map(t => t.requests.find(r => r.kind === "polish"));
  const known = first.filter(r => r && r.cached != null && r.prompt != null);
  const requests = samples.flatMap(t => t.requests);
  return { ...stats, byLength: splitByLength(clips, samples), edits, warmups,
    wer: Object.values(edits).reduce((a, b) => a + b, 0) / stats.words.reference,
    load: { min: Math.min(...loads), p50: percentile(loads, .5), max: Math.max(...loads) },
    requests: requests.length, unknown: requests.filter(r => r.cached == null || r.prompt == null).length,
    firstPolish: { known: known.length, cached: known.reduce((n, r) => n + r!.cached!, 0),
      prompt: known.reduce((n, r) => n + r!.prompt!, 0) },
    takes };
}

const ms = (n: number) => n.toFixed(2);

export function report(directory: string, clips: Clip[], round: number, prefix = false) {
  const rows = Array.from({ length: round + 1 }, (_, i) => readRound(directory, clips, i, prefix)).flat();
  if (rows.length !== (round + 1) * clips.length * 3) throw new Error("Incomplete round");
  // Replaying an earlier pass must retain later finished passes, never a partial one.
  while (round < 2) {
    const next = readRound(directory, clips, round + 1, prefix);
    if (next.length !== clips.length * 3) break;
    rows.push(...next);
    round++;
  }
  const arms = (prefix ? prefixConditions : conditions).map(condition => ({ condition, ...describe(clips, rows.filter(t => t.condition === condition)) }));
  const [product, comparison, off] = arms;
  const timed = (takes: Observation[]) => takes.filter(t => round ? t.round > 0 : t.round === 0);
  const pairs = timed(product.takes).map(t => {
    const other = comparison.takes.find(o => o.id === t.id && o.round === t.round)!;
    return { id: t.id, round: t.round, exact: t.transcript === other.transcript, sameRaw: t.raw === other.raw,
      total: t.stage_timings_ms.total - other.stage_timings_ms.total,
      polish: t.stage_timings_ms.polish - other.stage_timings_ms.polish };
  });
  const median = (values: number[]) => values.sort((a, b) => a - b)[Math.ceil(values.length / 2) - 1];
  const paired = { total: median(pairs.map(t => t.total)), polish: median(pairs.map(t => t.polish)) };
  const read = (file: string) => JSON.parse(readFileSync(join(directory, file), "utf8"));
  const provenance = read("provenance.json");
  const settings = read("settings.json");
  const sessions = readdirSync(directory).filter(name => name.startsWith("session-")).map(read);
  const primers = readdirSync(directory).filter(name => name.startsWith("primer-")).map(read);
  const status = ["WARM-UP ONLY", "INTERIM", "COMPLETE"][round];
  const load = arms.some(a => a.load.max > 10) ? "LOADED" : "load ≤10";
  const data = { status, load, provenance, settings, sessions, source, licence, primers,
    clips: clips.map(({ wav, ...c }) => c), arms, pairs, paired };
  writeFileSync(join(directory, "dictation.json"), JSON.stringify(data, null, 2) + "\n");
  const interval = (t: {p50: number; p90: number}) => ms(t.p50) + " / " + ms(t.p90);
  const ratios = (key: "p50" | "p90") => [comparison, off].map(a => ms(product.total[key] / a.total[key]) + "×").join(" / ");
  const label = prefix ? "fixed" : "no-warmup";
  const lines = [
    `# ${provenance.cpu} dictation · ${status} · ${load}`, "",
    `Product / ${label} and product / off ratios of total p50 are ${ratios("p50")}, p90 ${ratios("p90")}.`,
    `Median paired product minus ${label} across ${pairs.length} pairs is ${ms(paired.total)} ms total and ${ms(paired.polish)} ms polish.`,
    `Exact final text matches ${pairs.filter(p => p.exact).length}/${pairs.length}, raw matches ${pairs.filter(p => p.sameRaw).length}/${pairs.length}.`,
    `Bun ${provenance.bunVersion}, ${provenance.sha}. 40 distinct clips, ${round} measured passes after one warm-up pass. ` +
      (round ? "Warm-up and restart primers excluded." : "Only warm-up observations shown."), "",
    "Nearest-rank p50 / p90 in ms. Overall percentiles depend on the clip-length mix. Five roughly 50–61 s takes occupy the longest eighth.", "",
    `| Duration | Takes per arm | on-product | on-${label} | off |`, "|---|---:|---:|---:|---:|",
    ...product.byLength.map((bucket, i) => `| ${bucket.length} | ${bucket.n} | ${arms.map(a => interval(a.byLength[i])).join(" | ")} |`), "",
    `| Stage | on-product | on-${label} | off |`, "|---|---:|---:|---:|",
    ...product.stages.map((s, i) => `| ${s.stage} | ${arms.map(a => interval(a.stages[i])).join(" | ")} |`), "",
    "Total spans completed PCM to ready text for a physical press stop. capture_end_to_decode omits recorder and queue drain.",
    "No backend selection, maintenance, post-ready archive or delivery. Compare with the dictation processing receipt. Only the first overall take starts with both models cold.", "",
    "Product and fixed conditions await recording-start warm-up outside timing. First polish cache sums exclude warm-ups and retries. JSON includes every POST, transcript and one-minute load.", "",
    ...arms.flatMap(a => [
      "## " + a.condition, "",
      `Load min / p50 / max ${[a.load.min,a.load.p50,a.load.max].map(ms).join(" / ")}. First take ${ms(a.cold.stage_timings_ms.total)} ms.`,
      `Cached / total prompt tokens ${a.firstPolish.cached} / ${a.firstPolish.prompt} from ${a.firstPolish.known} first polish responses. All POSTs ${a.requests}, missing usage ${a.unknown}.`,
      `Warm-up \`${JSON.stringify(a.warmups)}\`, polish \`${JSON.stringify(a.statuses)}\`, backend \`${JSON.stringify(a.backends)}\`.`,
      `Reference ${a.words.reference}, output ${a.words.output}, added ${a.words.added}, missing ${a.words.missing}. WER ${ms(100 * a.wer)}%.`,
      `Aligned edits \`${JSON.stringify(a.edits)}\`.`, "",
    ]),
    "Added and missing ignore word order. WER uses ordered edits. Two → 2 changes notation. One → 1 corrupts the pronoun in “the next one went through”. No retractions or fragments were tested.", "",
    `Configuration \`${JSON.stringify(settings)}\`.`, "", source, licence, "",
  ];
  writeFileSync(join(directory, "dictation.md"), lines.join("\n"));
  console.log(lines.slice(0, 5).join("\n"));
}
