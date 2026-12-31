/**
 * The numbers of the "release to text" bench: arms, pairs, passes and the report. No process, file or
 * model is touched here. scripts/bench-release-to-text.ts runs it; docs/dictation-benchmark.md explains it.
 *
 * Rows hold numbers, public clip ids and text hashes, never text.
 */
import { percentile } from "./dictation-stats";

export const ARMS = ["today", "new"] as const;
export type ArmName = typeof ARMS[number];
export const LEVELS = ["calm", "loaded"] as const;
export type Level = typeof LEVELS[number];
/** Which process an arm's setting belongs to. Arms that agree on a process share it. */
export const TARGETS = ["recognizer", "polish", "client"] as const;
export type Target = typeof TARGETS[number];
export type ArmSettings = Record<Target, Record<string, string>>;

export const METRICS = ["total", "wait", "recognition", "polish"] as const;
export type Metric = typeof METRICS[number];
export interface Take extends Record<Metric, number> {
  /** sha256 of the delivered text and of the recognizer's own text. */
  text: string;
  raw: string;
  // sha256 of the delivered words alone: no capitals, no punctuation.
  words: string;
  polish_status: string;
  /** With --beside: one polish while the recognizer works without a break, and those recognitions. */
  beside?: { polish: number; recognitions: number[] };
}
// What an arm's two processes were really started from: files, not the names of settings.
export interface Ran { recognizer: string; polish: string }
export interface Pair extends Record<ArmName, Take> {
  level: Level;
  pass: number;
  id: string;
  first: ArmName;
  ran?: Record<ArmName, Ran>;
}
/** Idle is the share of all cores that did nothing: before the pass starts, and while it runs. */
export interface PassLoad {
  level: Level;
  pass: number;
  idle_before: number;
  idle_during: number | null;
  load1_before: number;
  load1_after: number | null;
}

// The words of a text, so that a changed comma or capital is not a changed word.
export const plainWords = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}'’]+/gu, " ").trim();

export const GROUPS = [
  { name: "up to 6 s", over: 0, upTo: 6 },
  { name: "6 to 10 s", over: 6, upTo: 10 },
  { name: "10 to 20 s", over: 10, upTo: 20 },
  { name: "20 to 40 s", over: 20, upTo: 40 },
  { name: "over 40 s", over: 40, upTo: Infinity },
] as const;

export function groupName(seconds: number): string {
  const group = GROUPS.find(g => seconds > g.over && seconds <= g.upTo);
  if (!group) throw new Error("Invalid clip length");
  return group.name;
}

/** `recognizer:NAME=value`, `polish:NAME=value` or `client:NAME=value` (the daemon side of a take). */
export function parseSettings(specs: string[]): ArmSettings {
  const settings: ArmSettings = { recognizer: {}, polish: {}, client: {} };
  for (const spec of specs) {
    const match = /^(recognizer|polish|client):([A-Z][A-Z0-9_]*)=(.*)$/.exec(spec);
    if (!match) throw new Error("A setting is recognizer:, polish: or client: followed by NAME=value");
    if (match[2] === "VOICELAYER_STT_POLISH_COPY_AHEAD" && match[1] !== "polish") {
      throw new Error("Copy-ahead is set when the polish server starts. Use polish:VOICELAYER_STT_POLISH_COPY_AHEAD=value.");
    }
    settings[match[1] as Target][match[2]!] = match[3]!;
  }
  return settings;
}

/** Every clip once per pass, from another start each time. The arm that goes first alternates by clip and by pass. */
export function passPlan(ids: string[], pass: number): { id: string; order: ArmName[] }[] {
  const start = (pass * 7) % Math.max(1, ids.length);
  return ids.map((id, i) => ({ id, order: (i + pass) % 2 ? ["new", "today"] as ArmName[] : ["today", "new"] as ArmName[] }))
    .map((_, i, plan) => plan[(i + start) % plan.length]!);
}

/** Both arms of one clip, in the given order, each stored under its own name. */
export async function runPair(entry: { id: string; order: ArmName[] }, level: Level, pass: number,
  take: (arm: ArmName, id: string) => Promise<Take>): Promise<Pair> {
  const takes = {} as Record<ArmName, Take>;
  for (const arm of entry.order) takes[arm] = await take(arm, entry.id);
  return { level, pass, id: entry.id, first: entry.order[0]!, ...takes };
}

/** Saved pairs, one JSON line each. A line cut off by a stop is dropped, so its clip runs again. */
export function readLines<T>(text: string): T[] {
  return text.split("\n").slice(0, -1).filter(Boolean).map(line => JSON.parse(line) as T);
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length / 2;
  return sorted.length % 2 ? sorted[Math.floor(middle)]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};
/** Where the slowest tenth starts: the nearest-rank 90th percentile. */
const slowestTenth = (values: number[]) => percentile(values, .9);

export interface Row {
  group: string;
  takes: number;
  today: number;
  new: number;
  /** Median of new minus today, clip by clip. Below zero, the new arm is faster. */
  difference: number;
  /** The same median inside each pass, lowest and highest. */
  spread: [number, number];
  slowest: Record<ArmName, number>;
}

export function clipsByPass(pairs: Pair[], level: Level) {
  const passes = new Map<number, Set<string>>();
  for (const { level: savedLevel, pass, id } of pairs) {
    if (savedLevel !== level) continue;
    const ids = passes.get(pass) ?? new Set<string>();
    if (ids.has(id)) throw new Error(`Clip ${id} appears twice in ${level} pass ${pass + 1}. Use a new run name.`);
    passes.set(pass, ids.add(id));
  }
  return passes;
}

/** Only passes that hold every clip count, so no group is weighted by where a run stopped. */
export function completePasses(pairs: Pair[], level: Level, clips: number): Pair[] {
  const passes = clipsByPass(pairs, level);
  return pairs.filter(pair => pair.level === level && passes.get(pair.pass)!.size === clips);
}

export function rows(pairs: Pair[], seconds: Map<string, number>, metric: Metric): Row[] {
  const named = (pair: Pair) => groupName(seconds.get(pair.id)!);
  return [...GROUPS.map(g => g.name as string), "all"].flatMap(group => {
    const mine = pairs.filter(pair => group === "all" || named(pair) === group);
    if (!mine.length) return [];
    const difference = (pair: Pair) => pair.new[metric] - pair.today[metric];
    const passes = [...new Set(mine.map(pair => pair.pass))]
      .map(pass => median(mine.filter(pair => pair.pass === pass).map(difference)));
    return [{ group, takes: mine.length,
      today: median(mine.map(p => p.today[metric])), new: median(mine.map(p => p.new[metric])),
      difference: median(mine.map(difference)), spread: [Math.min(...passes), Math.max(...passes)] as [number, number],
      slowest: { today: slowestTenth(mine.map(p => p.today[metric])), new: slowestTenth(mine.map(p => p.new[metric])) } }];
  });
}

/** Clips whose text is not the same in both arms in some pass, and clips the arm "today" itself did not repeat. */
export function differing(pairs: Pair[], field: "text" | "raw" | "words") {
  const between = new Set(pairs.filter(pair => pair.today[field] !== pair.new[field]).map(pair => pair.id));
  const first = new Map<string, string>();
  const unstable = new Set<string>();
  for (const pair of pairs) {
    const seen = first.get(pair.id);
    if (seen === undefined) first.set(pair.id, pair.today[field]);
    else if (seen !== pair.today[field]) unstable.add(pair.id);
  }
  return { between: [...between].sort(), unstable: [...unstable].sort() };
}

const ms = (value: number) => (Math.round(value) || 0).toLocaleString("en-US"); // || 0: never "-0"
const signed = (value: number) => (Math.round(value) > 0 ? "+" : "") + ms(value);
const percent = (value: number | null) => value === null ? "?" : Math.round(value * 100) + "%";
const change = (today: number, now: number) => today ? signed(100 * (now - today) / today) + "%" : "0%";

export function report(input: { pairs: Pair[]; loads: PassLoad[]; clips: { id: string; seconds: number }[]; header: string[] }): string {
  const { pairs, loads, clips } = input;
  const seconds = new Map(clips.map(clip => [clip.id, clip.seconds]));
  const out = [...input.header, ...ARMS.flatMap(arm => [...new Set(pairs.flatMap(pair => pair.ran ? [`${pair.ran[arm].recognizer}. Polish: ${pair.ran[arm].polish}`] : []))]
    .map(ran => `Started for the ${arm} arm: recognizer ${ran}.`)), ""];
  for (const level of LEVELS) {
    const all = pairs.filter(pair => pair.level === level);
    if (!all.length) continue;
    const kept = completePasses(pairs, level, clips.length);
    const passes = [...new Set(kept.map(pair => pair.pass))].sort((a, b) => a - b);
    out.push(`## ${level === "calm" ? "Calm" : "Loaded, 6 busy workers"}`, "",
      `${passes.length} complete passes of ${clips.length} clips. ${all.length - kept.length} pairs of unfinished passes are left out.`, "");
    for (const load of loads.filter(l => l.level === level && (passes.includes(l.pass)))) {
      out.push(`- Pass ${load.pass + 1}: ${percent(load.idle_before)} idle before, ${percent(load.idle_during)} during; ` +
        `load ${load.load1_before.toFixed(1)} before, ${load.load1_after?.toFixed(1) ?? "?"} after`);
    }
    if (!kept.length) { out.push("", "No complete pass, so no table.", ""); continue; }
    for (const metric of METRICS) {
      const title = { total: "Release to text", wait: "Wait after release", recognition: "Recognition", polish: "Polish" }[metric];
      out.push("", `**${title}, ms**`, "",
        "| Length | Takes per arm | Today | New | Median difference (lowest, highest pass) | Slowest tenth starts at: today, new |",
        "|---|---:|---:|---:|---:|---:|");
      for (const row of rows(kept, seconds, metric)) {
        out.push(`| ${row.group} | ${row.takes} | ${ms(row.today)} | ${ms(row.new)} | ${signed(row.difference)} (${signed(row.spread[0])}, ${signed(row.spread[1])}) | ` +
          `${ms(row.slowest.today)}, ${ms(row.slowest.new)} (${change(row.slowest.today, row.slowest.new)}) |`);
      }
    }
    const beside = kept.filter(pair => pair.today.beside && pair.new.beside);
    if (beside.length) {
      const polish = (arm: ArmName) => beside.map(pair => pair[arm].beside!.polish);
      const recognitions = (arm: ArmName) => beside.flatMap(pair => pair[arm].beside!.recognitions);
      const difference = median(beside.map(pair => pair.new.beside!.polish - pair.today.beside!.polish));
      out.push("", "**Both at once, ms** (one polish while the recognizer works without a break)", "",
        "| | Today | New | Slowest tenth starts at: today, new |", "|---|---:|---:|---:|",
        ...([["Polish", polish], ["Recognition", recognitions]] as const).map(([name, of]) =>
          `| ${name} | ${ms(median(of("today")))} | ${ms(median(of("new")))} | ${ms(slowestTenth(of("today")))}, ${ms(slowestTenth(of("new")))} |`),
        "", `Polish, median difference clip by clip: ${signed(difference)} ms over ${beside.length} pairs.`);
    }
    const line = (name: string, field: "text" | "raw" | "words") => {
      const { between, unstable } = differing(kept, field);
      return `- ${name}: ${between.length} of ${clips.length} clips differ between the arms${between.length ? " (" + between.join(", ") + ")" : ""}. ` +
        (passes.length > 1 ? `Today against itself over the passes: ${unstable.length}.` : "One pass, so today was not compared with itself.");
    };
    const unpolished = (arm: ArmName) => kept.filter(pair => pair[arm].polish_status !== "applied").length;
    out.push("", line("Delivered words, without capitals and punctuation", "words"), line("Delivered text", "text"), line("Recognizer's text", "raw"),
      `- Takes whose polish was not fully applied: today ${unpolished("today")}, new ${unpolished("new")}, of ${kept.length} each.`, "");
  }
  return out.join("\n") + "\n";
}
