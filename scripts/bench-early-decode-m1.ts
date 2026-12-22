/**
 * p1 capture decode bench (M1): release-to-text with early Parakeet windows OFF
 * vs ON. Each ON take feeds the clip's PCM at real-time pace from file (no
 * microphone, nothing audible); each OFF take idles, then releases. Synthetic
 * `say` clips of 25-120 s only. Isolated HOME/state as in bench-dictation-m1.
 * Polish is off: this lane measures the decode stage.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, copyFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { execFileSync } from "node:child_process";
import { percentile } from "./dictation-stats";

const project = resolve(import.meta.dir, "..");
const root = join(project, ".build.noindex");
const reports = join(project, "docs.local/p1-bench/results");

export interface EarlyClip { id: string; reference: string; voice: string; seconds: number; wav: string }

const sentences = [
  "Please move the design review to Thursday after lunch.",
  "Can you send me the notes from our last call?",
  "Save the first draft before you edit the second paragraph.",
  "Keep the window open while the test is running.",
  "I meant the blue line just above the chart.",
  "Read the error message again and check the file name.",
  "The morning train leaves shortly before the library opens.",
  "We should bring a spare cable and two batteries.",
  "Please add a reminder to check the address tomorrow.",
  "Leave a blank line between the title and the summary.",
  "When the build finishes, write down how long it took.",
  "I saw the same thing twice on the smaller screen.",
  "Do we still need a separate copy for the printer?",
  "That change can wait until we have a better example.",
  "Try the longer version first and tell me what happens.",
  "The first request failed, but the next one went through.",
  "Let's keep both options in the document for now.",
  "Actually, change that to Friday at the same time.",
  "I would like a short explanation of what changed.",
  "Check the spelling of the last word in each sentence.",
  "The difference is easier to see when you zoom in.",
  "Please put the original photo back in the left column.",
  "Do you remember which version we used for the demo?",
  "We can finish this section on the way home.",
  "I think we missed a step near the beginning.",
  "Count the rows again before you close the spreadsheet.",
  "Can we leave the old settings alone for another week?",
  "Open the report and read the final page out loud.",
  "We need a quiet room with a large whiteboard.",
  "Send the whole team a link when the recording is ready.",
];

/** Target lengths (s). Under 40.5 s no window can be final before release. */
const targets = (process.env.EARLY_BENCH_TARGETS ?? "25,35,45,55,70,85,100,120").split(",").map(Number);

function corpus(): EarlyClip[] {
  const dir = mkdtempSync(join(root, "early-corpus-"));
  const run = (cmd: string, ...args: string[]) => execFileSync(cmd, args, {
    env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir }, timeout: 600_000, stdio: ["ignore", "pipe", "pipe"],
  });
  return targets.map((target, i) => {
    const voice = i % 2 ? "Samantha" : "Daniel";
    // `say -r 165` runs near 3.0 s per sentence here; aim a little long.
    const count = Math.ceil(target / 2.9);
    const reference = Array.from({ length: count }, (_, j) => sentences[(i * 7 + j) % sentences.length]).join(" ");
    const id = `early-${target}s`;
    const aiff = join(dir, id + ".aiff");
    const wav = join(dir, id + ".wav");
    run("say", "-v", voice, "-r", "165", "-o", aiff, reference);
    if (statSync(aiff).size < 4096) throw new Error("say produced no usable clip (GUI session required)");
    run("ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file", "-i", aiff,
      "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", "-bitexact", "-y", wav);
    const bytes = readFileSync(wav);
    const seconds = (bytes.length - 44) / 32000;
    // Same canonical 44-byte header as dictation-corpus's validateClip, without its 75 s cap.
    if (bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.readUInt32LE(4) !== bytes.length - 8 ||
        bytes.toString("ascii", 8, 16) !== "WAVEfmt " || bytes.readUInt16LE(22) !== 1 || bytes.readUInt32LE(24) !== 16000 ||
        bytes.readUInt16LE(34) !== 16 || bytes.toString("ascii", 36, 40) !== "data" || bytes.readUInt32LE(40) !== bytes.length - 44 ||
        !bytes.subarray(44).some(byte => byte !== 0)) throw new Error("Invalid fixture " + id);
    if (seconds < 20 || seconds > 130) throw new Error(`${id}: ${seconds} s outside the 25-120 s plan`);
    return { id, reference, voice, seconds, wav };
  });
}

function health(): string {
  const status = execFileSync("curl", ["-q", "-s", "-o", "/dev/null", "-w", "%{http_code}", "http://127.0.0.1:8880/health"]).toString();
  console.log("Voice health", status);
  if (status !== "401" && status !== "200") throw new Error("Voice health check failed");
  return status;
}

function load(): string { return execFileSync("sysctl", ["-n", "vm.loadavg"]).toString().trim(); }

async function measure(clips: EarlyClip[]) {
  const state = join(homedir(), ".local/state/voicelayer");
  const cache = join(homedir(), ".cache");
  const settings = JSON.parse(readFileSync(join(state, "stt-settings.json"), "utf8"));
  if (settings.version !== 1 || settings.recognizer !== "parakeet") throw new Error("This M1 benchmark requires the saved Parakeet selection");
  const runtime = JSON.parse(readFileSync(join(state, "parakeet-runtime.json"), "utf8"));
  const home = mkdtempSync(join(root, "early-decode-"));
  const tmp = join(home, "tmp");
  mkdirSync(tmp);
  mkdirSync(join(home, "state"));
  const processing = join(state, "processing-settings.json");
  if (existsSync(processing)) copyFileSync(processing, join(home, "state/processing-settings.json"));
  writeFileSync(join(home, "clips.json"), JSON.stringify(clips));
  // Allowlist only. No user tokens, live paths, dotenv, personal vocabulary or commands.
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", 'import {arm} from "./scripts/early-decode-arm"; await arm()'], {
    cwd: project, stdout: "inherit", stderr: "inherit",
    env: {
      PATH: process.env.PATH, HOME: home, TMPDIR: tmp, HF_HUB_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1",
      HF_HUB_CACHE: join(cache, "huggingface/hub"), VOICELAYER_PARAKEET_PYTHON: runtime.python,
      VOICELAYER_PARAKEET_MODEL: join(cache, "voicelayer/models/parakeet-tdt-0.6b-v3"),
      QA_VOICE_WHISPER_MODEL: join(cache, "whisper/ggml-large-v3-turbo.bin"),
      VOICELAYER_STATE_DIR: join(home, "state"), VOICELAYER_TMP_ROOT: tmp,
      VOICELAYER_CONTROL_LAYER_BASE: join(home, "control"), QA_VOICE_RECORDINGS_DIR: join(home, "archive"),
      VOICELAYER_SOCKET_PATH: join(home, "v.sock"), VOICELAYER_MCP_SOCKET_PATH: join(home, "m.sock"),
      QA_VOICE_STT_POLISH_SOCKET: join(home, "p.sock"), QA_VOICE_STT_POLISH_LOG_PATH: join(home, "polish.jsonl"),
      QA_VOICE_STT_POLISH: "off", VOICELAYER_TEST_FAKE_REC: "1", VOICELAYER_TEST_FAKE_REC_BIN: "/usr/bin/false",
      EARLY_BENCH_ROUNDS: process.env.EARLY_BENCH_ROUNDS ?? "2",
    },
  });
  const stop = () => child.kill();
  process.on("exit", stop);
  try {
    if (await child.exited !== 0) throw new Error("Benchmark child failed");
  } finally { process.off("exit", stop); }
  return readFileSync(join(home, "takes.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
}

type Row = Awaited<ReturnType<typeof measure>>[number];

export function report(rows: Row[]) {
  const pair = (r: Row) => rows.find(o => o.id === r.id && o.round === r.round && o.mode === "off")!;
  const on = rows.filter(r => r.mode === "on");
  const mismatches = on.flatMap(r => {
    const off = pair(r);
    const out: string[] = [];
    if (r.text !== off.text) out.push(`${r.id} r${r.round}: final text differs`);
    if (r.raw?.text !== off.raw?.text) out.push(`${r.id} r${r.round}: raw Parakeet text differs`);
    if (JSON.stringify(r.raw?.times) !== JSON.stringify(off.raw?.times)) out.push(`${r.id} r${r.round}: token times differ`);
    if (r.inputFrames !== off.inputFrames) out.push(`${r.id} r${r.round}: STT input length differs`);
    return out;
  });
  const lengths = [...new Set(rows.map(r => r.id))].map(id => {
    const of = (mode: string) => rows.filter(r => r.id === id && r.mode === mode);
    const total = (mode: string) => of(mode).map(r => r.stage_timings_ms.total);
    const decode = (mode: string) => of(mode).map(r => r.stage_timings_ms.decode);
    const onRows = of("on");
    const windowMs = onRows.flatMap(r => r.early.windowMs as number[]);
    return {
      id, seconds: onRows[0].seconds, n: onRows.length,
      off: { p50: percentile(total("off"), 0.5), p90: percentile(total("off"), 0.9), decodeP50: percentile(decode("off"), 0.5) },
      on: { p50: percentile(total("on"), 0.5), p90: percentile(total("on"), 0.9), decodeP50: percentile(decode("on"), 0.5) },
      reused: onRows.map(r => r.raw?.prefetch?.reused_windows ?? 0), planned: onRows[0].raw?.prefetch?.planned_windows ?? null,
      earlyWorkMs: onRows.map(r => Math.round(r.early.inferenceMs)), windowMsMax: windowMs.length ? Math.max(...windowMs) : null,
      lostVsReference: of("on").map(r => r.words.missing), lostOff: of("off").map(r => r.words.missing),
    };
  });
  const windowAll = on.flatMap(r => r.early.windowMs as number[]);
  return { mismatches, exact: on.length - new Set(mismatches.map(m => m.split(":")[0])).size, onTakes: on.length, lengths,
    windowMs: windowAll.length ? { n: windowAll.length, p50: percentile(windowAll, 0.5), p90: percentile(windowAll, 0.9), max: Math.max(...windowAll) } : null };
}

async function main() {
  const cpu = execFileSync("sysctl", ["-n", "machdep.cpu.brand_string"]).toString().trim();
  if (!cpu.startsWith("Apple M1")) throw new Error("M1 only");
  const before = { health: health(), load: load() };
  let after: { health: string; load: string } | undefined;
  try {
    mkdirSync(root, { recursive: true });
    const clips = corpus();
    console.log(clips.map(c => `${c.id}=${c.seconds.toFixed(1)}s`).join(" "));
    const rows = await measure(clips);
    after = { health: health(), load: load() };
    const result = { cpu, bunVersion: Bun.version, date: new Date().toISOString(), before, after,
      clips: clips.map(({ wav, ...info }) => info), summary: report(rows), rows };
    mkdirSync(reports, { recursive: true });
    writeFileSync(join(reports, "early-decode.json"), JSON.stringify(result, null, 2) + "\n");
    const s = result.summary;
    writeFileSync(join(reports, "early-decode.md"), [
      "# Early Parakeet windows on " + cpu, "", result.date, "",
      `Bun ${result.bunVersion}. Load before ${before.load}, after ${after.load}. Voice health ${before.health} before, ${after.health} after.`,
      "Release (PCM end) to ready text, polish off, same gates/press cut/decode/finalize as the dictation bench. Nearest rank.",
      "ON feeds each clip at real-time pace; OFF idles 3 s then releases. Order alternates per round.", "",
      "| Clip | s | n | OFF p50 | OFF p90 | ON p50 | ON p90 | decode OFF p50 | decode ON p50 | reused/planned | early work ms (wasted on cancel, and on a release that changes a window) |",
      "|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---|",
      ...s.lengths.map(r => `| ${r.id} | ${r.seconds.toFixed(1)} | ${r.n} | ${r.off.p50.toFixed(0)} | ${r.off.p90.toFixed(0)} | ${r.on.p50.toFixed(0)} | ${r.on.p90.toFixed(0)} | ${r.off.decodeP50.toFixed(0)} | ${r.on.decodeP50.toFixed(0)} | ${r.reused.join(",")}/${r.planned ?? "-"} | ${r.earlyWorkMs.join(",")} |`),
      "",
      `Exact match with the whole-file decode (final text, raw text, token times, input length): ${s.exact}/${s.onTakes}.`,
      s.mismatches.length ? "Mismatches:\n" + s.mismatches.map(m => "- " + m).join("\n") : "Mismatches: none.",
      "",
      s.windowMs ? `One early window decode, worker inference of successful windows with no competing request (not a bound on what an Ask or file waits): n ${s.windowMs.n}, p50 ${s.windowMs.p50.toFixed(0)} ms, p90 ${s.windowMs.p90.toFixed(0)} ms, max ${s.windowMs.max.toFixed(0)} ms.` : "No early window decoded.",
      "",
      "Words missing against the reference per take, ON then OFF: " + s.lengths.map(r => `${r.id} [${r.lostVsReference.join(",")}] vs [${r.lostOff.join(",")}]`).join("; "),
      "",
    ].join("\n"));
    console.log(readFileSync(join(reports, "early-decode.md"), "utf8"));
  } finally { if (!after) health(); }
}

if (import.meta.main) await main();
