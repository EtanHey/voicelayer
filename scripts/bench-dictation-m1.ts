import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, copyFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { execFileSync } from "node:child_process";
import { corpus, licence, source, type Clip } from "./dictation-corpus";
import { splitByLength, summarize, type Take } from "./dictation-stats";

const project = resolve(import.meta.dir, "..");
const root = join(project, ".build.noindex");
const reports = join(project, "docs.local/p1-bench/results");

function health() {
  const status = execFileSync("curl", ["-q", "-s", "-o", "/dev/null", "-w", "%{http_code}", "http://127.0.0.1:8880/health"]).toString();
  console.log("Voice health", status);
  if (status !== "401" && status !== "200") throw new Error("Voice health check failed");
}

async function measure(clips: Clip[], mode: "off" | "on") {
  const state = join(homedir(), ".local/state/voicelayer");
  const cache = join(homedir(), ".cache");
  const settings = JSON.parse(readFileSync(join(state, "stt-settings.json"), "utf8"));
  if (settings.version !== 1 || settings.recognizer !== "parakeet") throw new Error("This M1 benchmark requires the saved Parakeet selection");
  const runtime = JSON.parse(readFileSync(join(state, "parakeet-runtime.json"), "utf8"));
  const home = mkdtempSync(join(root, "dictation-" + mode + "-"));
  const tmp = join(home, "tmp");
  mkdirSync(tmp);
  mkdirSync(join(home, "state"));
  const processing = join(state, "processing-settings.json");
  if (existsSync(processing)) copyFileSync(processing, join(home, "state/processing-settings.json"));
  writeFileSync(join(home, "clips.json"), JSON.stringify(clips));
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = listener.port;
  listener.stop(true);
  if (port === 8080) throw new Error("Refusing the production polish port");
  // Allowlist only. No user tokens, live paths, dotenv, personal vocabulary or commands.
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", 'import {arm} from "./scripts/dictation-arm"; await arm()'], {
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
      QA_VOICE_STT_POLISH: mode, QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${port}/v1/chat/completions`,
      VOICELAYER_TEST_FAKE_REC: "1", VOICELAYER_TEST_FAKE_REC_BIN: "/usr/bin/false",
    },
  });
  const stop = () => child.kill();
  process.on("exit", stop);
  try {
    if (await child.exited !== 0) throw new Error("Benchmark child failed: " + mode);
  } finally { process.off("exit", stop); }
  const takes: Take[] = readFileSync(join(home, "takes.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  if (takes.length !== clips.length * 4) throw new Error("Incomplete benchmark");
  return { ...summarize(takes), byLength: splitByLength(clips, takes), takes };
}

export function markdown(mode: string, result: Awaited<ReturnType<typeof measure>>) {
  const { n, cold, stages, words, top, statuses, backends } = result;
  return [
    "## Polish " + mode, "",
    `First take ${cold.id} took ${cold.stage_timings_ms.total.toFixed(1)} ms. Measured takes ${n}.`, "",
    "| Stage (ms) | p50 | p90 |", "|---|---:|---:|",
    ...stages.map(r => `| ${r.stage} | ${r.p50.toFixed(2)} | ${r.p90.toFixed(2)} |`), "",
    "| Clip length | Takes | Total p50 (ms) | Total p90 (ms) |", "|---|---:|---:|---:|",
    ...result.byLength.map(r => `| ${r.length} | ${r.n} | ${r.p50.toFixed(2)} | ${r.p90.toFixed(2)} |`), "",
    "Largest stage p90 / total p90 ratios (independent percentiles, non-additive)", "",
    ...top.map(r => `- ${r.stage} ${r.percent.toFixed(2)}%`), "",
    `Words across measured takes · reference ${words.reference} · output ${words.output} · added ${words.added} · missing ${words.missing}`, "",
    `Polish outcomes \`${JSON.stringify(statuses)}\` · recognizers \`${JSON.stringify(backends)}\``, "",
  ].join("\n");
}

async function main() {
  const cpu = execFileSync("sysctl", ["-n", "machdep.cpu.brand_string"]).toString().trim();
  if (!cpu.startsWith("Apple M1")) throw new Error("M1 only");
  health();
  try {
    mkdirSync(root, { recursive: true });
    const clips = await corpus(root);
    console.log(clips.length, "clips", Math.max(...clips.map(c => c.seconds)), "seconds longest");
    const off = await measure(clips, "off");
    const on = await measure(clips, "on");
    const report = { cpu, bunVersion: Bun.version, date: new Date().toISOString(), source, licence,
      clips: clips.map(({ wav, ...info }) => info), off, on };
    mkdirSync(reports, { recursive: true });
    writeFileSync(join(reports, "dictation.json"), JSON.stringify(report, null, 2) + "\n");
    writeFileSync(join(reports, "dictation.md"), [
      "# Dictation on " + cpu, "", report.date, "",
      `Bun ${report.bunVersion}. Overall percentiles depend on the clip-length mix.`, "",
      `${clips.length} clips, one warm-up pass then three measured passes per arm. Nearest rank.`,
      "Capture end to ready text. First take includes cold recognition after server readiness. Delivery excluded.",
      "Added and missing count normalized word occurrences regardless of order.", "",
      markdown("off", off), markdown("on", on), source, licence, "",
    ].join("\n"));
  } finally { health(); }
}

if (import.meta.main) await main();
