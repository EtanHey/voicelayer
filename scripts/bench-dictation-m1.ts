import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, copyFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { execFileSync } from "node:child_process";
import { corpus, type Clip } from "./dictation-corpus";
import type { Probe } from "./dictation-prefix-probe";
import { readRound, report } from "./dictation-report";

const project = resolve(import.meta.dir, "..");
const root = join(project, ".build.noindex");
const reports = join(project, "docs.local/p1-bench/results");

function health() {
  const status = execFileSync("curl", ["-q", "-s", "-o", "/dev/null", "-w", "%{http_code}", "http://127.0.0.1:8880/health"]).toString();
  console.log("Voice health", status);
  if (status !== "401" && status !== "200") throw new Error("Voice health check failed");
}

async function measure(clips: Clip[], directory: string, round: number, start: number, prefix: boolean, probe?: Probe) {
  const state = join(homedir(), ".local/state/voicelayer");
  const cache = join(homedir(), ".cache");
  const settings = JSON.parse(readFileSync(join(state, "stt-settings.json"), "utf8"));
  if (settings.version !== 1 || settings.recognizer !== "parakeet") throw new Error("This M1 benchmark requires the saved Parakeet selection");
  const runtime = JSON.parse(readFileSync(join(state, "parakeet-runtime.json"), "utf8"));
  const home = mkdtempSync(join(root, "dictation-pass-"));
  const tmp = join(home, "tmp");
  mkdirSync(tmp);
  mkdirSync(join(home, "state"));
  const processing = join(state, "processing-settings.json");
  if (existsSync(processing)) copyFileSync(processing, join(home, "state/processing-settings.json"));
  writeFileSync(join(home, "task.json"), JSON.stringify({ clips, directory, round, start, prefix, probe }));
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
      BENCH_PARENT: String(process.pid),
      VOICELAYER_TEST_FAKE_REC: "1", VOICELAYER_TEST_FAKE_REC_BIN: "/usr/bin/false",
    },
  });
  await supervise(child);
}

export async function supervise(child: ReturnType<typeof Bun.spawn>) {
  let interrupted = false;
  const stop = () => {
    interrupted = true;
    if (child.exitCode === null) child.kill("SIGTERM");
  };
  process.on("exit", stop);
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    const status = await child.exited;
    if (interrupted || status !== 0) throw new Error("Benchmark worker stopped: " + status);
  } finally {
    process.off("exit", stop);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

function pressure() {
  return execFileSync("/usr/bin/memory_pressure", ["-Q"]).toString().trim().split("\n").at(-1);
}

async function main() {
  const [name, pass, flag] = process.argv.slice(2);
  if (flag && flag !== "--prefix") throw new Error("Unknown comparison");
  const prefix = flag === "--prefix";
  if (!/^[a-z0-9-]{1,48}$/.test(name ?? "") || !/^(?:[012]|probe)$/.test(pass ?? "")) {
    throw new Error("Expected a run name and one pass number (0, 1 or 2) or probe");
  }
  const round = Number(pass);
  const cpu = execFileSync("sysctl", ["-n", "machdep.cpu.brand_string"]).toString().trim();
  if (!cpu.startsWith("Apple M1")) throw new Error("M1 only");
  health();
  const directory = join(reports, name);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const session = join(directory, "session-" + Date.now() + ".json");
  const before = pressure();
  try {
    if (pass === "probe") {
      writeFileSync(join(directory, "probe.jsonl"), "", { flag: "wx" });
      for (const delay of [500, 1000, 3000]) {
        for (const fixed of delay === 1000 ? [true, false] : [false, true]) {
          await measure([], directory, 0, 0, false, { fixed, delay });
        }
      }
      return;
    }
    const clips = await corpus(root);
    const cache = join(homedir(), ".cache");
    const weights = join(cache, "voicelayer/models/parakeet-tdt-0.6b-v3/model.safetensors");
    const hash = new Bun.CryptoHasher("sha256");
    for await (const bytes of Bun.file(weights).stream()) hash.update(bytes);
    const provenance = JSON.stringify({
      ...(prefix ? { comparison: "on-fixed" } : {}),
      sha: execFileSync("git", ["rev-parse", "HEAD"], { cwd: project }).toString().trim(), cpu,
      bunVersion: Bun.version, parakeetSha256: hash.digest("hex"),
      qwenRevision: readFileSync(join(cache, "huggingface/hub/models--mlx-community--Qwen3-4B-Instruct-2507-4bit/refs/main"), "utf8").trim(),
      manifestSha256: new Bun.CryptoHasher("sha256").update(readFileSync(join(import.meta.dir, "dictation-manifest.json"))).digest("hex"),
    });
    const config = join(directory, "provenance.json");
    if (!existsSync(config)) writeFileSync(config, provenance, { flag: "wx" });
    if (readFileSync(config, "utf8") !== provenance) throw new Error("Provenance changed. Use a fresh run name.");
    if (round && readRound(directory, clips, round - 1, prefix).length !== 120) throw new Error("Previous pass incomplete");
    let start = readRound(directory, clips, round, prefix).length;
    if (start < 120) {
      const initial = { round, start, before };
      writeFileSync(session, JSON.stringify({ ...initial, after: null }));
      try {
        while (start < 120) {
          await measure(clips, directory, round, start, prefix);
          const saved = readRound(directory, clips, round, prefix).length;
          if (saved <= start) throw new Error("No observations saved");
          start = saved;
        }
      }
      finally { writeFileSync(session, JSON.stringify({ ...initial, after: pressure() })); }
    }
    report(directory, clips, round, prefix);
  } finally { health(); }
}

if (import.meta.main) await main();
