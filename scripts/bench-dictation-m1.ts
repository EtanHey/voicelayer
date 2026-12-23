import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, copyFileSync, rmdirSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir, loadavg } from "node:os";
import { execFileSync } from "node:child_process";
import { corpus, type Clip } from "./dictation-corpus";
import type { Probe } from "./dictation-prefix-probe";
import { readRound, report } from "./dictation-report";
import { buildReceipt, groupOf, passPlan, passesNeeded, readPass, ROW } from "./dictation-realtime";

const project = resolve(import.meta.dir, "..");
const root = join(project, ".build.noindex");
const reports = join(project, "docs.local/p1-bench/results");

function health() {
  const status = execFileSync("curl", ["-q", "-s", "-o", "/dev/null", "-w", "%{http_code}", "http://127.0.0.1:8880/health"]).toString();
  console.log("Voice health", status);
  if (status !== "401" && status !== "200") throw new Error("Voice health check failed");
}

/** A fresh isolated HOME and its allowlisted environment for one benchmark worker. */
export function isolatedWorker(prefix: string, extra: Record<string, string> = {}) {
  const state = join(homedir(), ".local/state/voicelayer");
  const cache = join(homedir(), ".cache");
  const settings = JSON.parse(readFileSync(join(state, "stt-settings.json"), "utf8"));
  if (settings.version !== 1 || settings.recognizer !== "parakeet") throw new Error("This M1 benchmark requires the saved Parakeet selection");
  const runtime = JSON.parse(readFileSync(join(state, "parakeet-runtime.json"), "utf8"));
  mkdirSync(root, { recursive: true });
  const home = mkdtempSync(join(root, prefix));
  const tmp = join(home, "tmp");
  mkdirSync(tmp);
  mkdirSync(join(home, "state"));
  const processing = join(state, "processing-settings.json");
  if (existsSync(processing)) copyFileSync(processing, join(home, "state/processing-settings.json"));
  return { home, env: {
      PATH: process.env.PATH!, HOME: home, TMPDIR: tmp, HF_HUB_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1",
      HF_HUB_CACHE: join(cache, "huggingface/hub"), VOICELAYER_PARAKEET_PYTHON: runtime.python,
      VOICELAYER_PARAKEET_MODEL: join(cache, "voicelayer/models/parakeet-tdt-0.6b-v3"),
      QA_VOICE_WHISPER_MODEL: join(cache, "whisper/ggml-large-v3-turbo.bin"),
      VOICELAYER_STATE_DIR: join(home, "state"), VOICELAYER_TMP_ROOT: tmp,
      VOICELAYER_CONTROL_LAYER_BASE: join(home, "control"), QA_VOICE_RECORDINGS_DIR: join(home, "archive"),
      VOICELAYER_SOCKET_PATH: join(home, "v.sock"), VOICELAYER_MCP_SOCKET_PATH: join(home, "m.sock"),
      QA_VOICE_STT_POLISH_SOCKET: join(home, "p.sock"), QA_VOICE_STT_POLISH_LOG_PATH: join(home, "polish.jsonl"),
      BENCH_PARENT: String(process.pid),
      VOICELAYER_TEST_FAKE_REC: "1", VOICELAYER_TEST_FAKE_REC_BIN: "/usr/bin/false",
      ...extra,
    } };
}

async function measure(clips: Clip[], directory: string, round: number, start: number, prefix: boolean, probe?: Probe) {
  const { home, env } = isolatedWorker("dictation-pass-");
  writeFileSync(join(home, "task.json"), JSON.stringify({ clips, directory, round, start, prefix, probe }));
  // Allowlist only. No user tokens, live paths, dotenv, personal vocabulary or commands.
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", 'import {arm} from "./scripts/dictation-arm"; await arm()'], {
    cwd: project, stdout: "inherit", stderr: "inherit", env,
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

function git(...args: string[]) {
  return execFileSync("git", args, { cwd: project }).toString().trim();
}

async function modelProvenance() {
  const cache = join(homedir(), ".cache");
  const weights = join(cache, "voicelayer/models/parakeet-tdt-0.6b-v3/model.safetensors");
  const hash = new Bun.CryptoHasher("sha256");
  for await (const bytes of Bun.file(weights).stream()) hash.update(bytes);
  return { parakeetSha256: hash.digest("hex"),
    qwenRevision: readFileSync(join(cache, "huggingface/hub/models--mlx-community--Qwen3-4B-Instruct-2507-4bit/refs/main"), "utf8").trim() };
}

// The row's closure digest, and whether any closure file differs from HEAD in this checkout.
function closureState() {
  const result = JSON.parse(execFileSync("python3", ["-B", join(project, "ratchet/dictation_ready.py"), "closure", "--files"],
    { cwd: project }).toString());
  const files = Object.keys(result.files);
  const dirty = git("status", "--porcelain", "--", ...files) !== "";
  return { closure_sha256: result.sha256 as string, closure_files: files.length, dirty };
}

// dictation-ready-le20s: every clip through the F5 capture loop at real-time pace, key release
// to text ready. `--clips N` is a smoke run over the first N clips of 20 s or less; its receipt
// is marked incomplete and the row never counts it. `--receipt` copies a complete receipt from
// a clean checkout into ratchet/receipts/m1/ for committing.
async function realtimeMain(name: string, flags: string[]) {
  const smoke = flags.indexOf("--clips");
  const limit = smoke >= 0 ? Number(flags[smoke + 1]) : undefined;
  const publish = flags.includes("--receipt");
  if (flags.some((flag, i) => !["--clips", "--receipt"].includes(flag) && !(smoke >= 0 && i === smoke + 1)) ||
      (limit !== undefined && !(Number.isInteger(limit) && limit > 0))) {
    throw new Error("Expected: <name> realtime [--clips N] [--receipt]");
  }
  const cpu = execFileSync("sysctl", ["-n", "machdep.cpu.brand_string"]).toString().trim();
  if (!cpu.startsWith("Apple M1")) throw new Error("M1 only");
  health();
  const directory = join(reports, name);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const memoryBefore = pressure();
  try {
    const clips = await corpus(root);
    const selected = limit === undefined ? clips : clips.filter(c => groupOf(c.seconds) === "le20").slice(0, limit);
    const { DEFAULT_POLISH_MODEL } = await import("../src/stt-polish");
    const closure = closureState();
    const models = await modelProvenance();
    const provenance = {
      measured_sha: git("rev-parse", "HEAD"), ...closure,
      host: { cpu, memory_bytes: Number(execFileSync("sysctl", ["-n", "hw.memsize"]).toString().trim()) },
      models: { recognizer: "parakeet", parakeet_sha256: models.parakeetSha256, qwen_revision: models.qwenRevision,
        polish_model: DEFAULT_POLISH_MODEL, stop: "physical" },
      bun_version: Bun.version,
    };
    const config = join(directory, "provenance.json");
    const fixed = JSON.stringify({ ...provenance, clips: selected.map(c => c.id) });
    if (!existsSync(config)) writeFileSync(config, fixed, { flag: "wx" });
    if (readFileSync(config, "utf8") !== fixed) throw new Error("Provenance changed. Use a fresh run name.");
    const passes: { load1_before: number; load1_after: number; takes: ReturnType<typeof readPass> }[] = [];
    for (let pass = 0; pass < passesNeeded(passes.map(p => [p.load1_before, p.load1_after])); pass++) {
      const session = join(directory, `rt-session-${pass}.json`);
      if (!existsSync(session)) writeFileSync(session, JSON.stringify({ load1_before: loadavg()[0], load1_after: null }));
      const plan = passPlan(selected, pass);
      let start = readPass(directory, selected, pass).length;
      while (start < plan.length) {
        await realtimeWorker(selected, directory, pass, start);
        const saved = readPass(directory, selected, pass).length;
        if (saved <= start) throw new Error("No observations saved");
        start = saved;
      }
      const loads = JSON.parse(readFileSync(session, "utf8"));
      if (loads.load1_after === null) {
        loads.load1_after = loadavg()[0];
        writeFileSync(session, JSON.stringify(loads));
      }
      passes.push({ ...loads, takes: readPass(directory, selected, pass) });
    }
    const takes = passes.flatMap(p => p.takes);
    const receipt = buildReceipt({ clips, selected, passes, provenance: { ...provenance, measured_at: new Date().toISOString() },
      memory: { pressure_before: memoryBefore, pressure_after: pressure(),
        max_tree_rss_mb: Math.max(...takes.map(t => t.tree_rss_mb ?? 0)) } });
    if (closure.dirty) receipt.complete = false;
    const local = join(directory, "receipt.json");
    writeFileSync(local, JSON.stringify(receipt, null, 2) + "\n");
    console.log(ROW, "value", receipt.value_ms, "groups", JSON.stringify(receipt.groups),
      "plain words", JSON.stringify(receipt.plain_words), "complete", receipt.complete);
    if (publish) {
      if (!receipt.complete) throw new Error("Only a complete receipt from a clean checkout can be committed");
      const target = join(project, "ratchet/receipts/m1", `${ROW}-${provenance.measured_sha.slice(0, 12)}.json`);
      writeFileSync(target, JSON.stringify(receipt, null, 2) + "\n", { flag: "wx" });
      console.log("Receipt", target);
    }
    try {
      execFileSync("python3", ["-B", join(project, "ratchet/dictation_ready.py"), "check-receipt", "--file", local],
        { cwd: project, stdio: "inherit" });
    } catch { console.log("Receipt check did not pass (see the reasons above)"); }
  } finally { health(); }
}

async function realtimeWorker(clips: Clip[], directory: string, pass: number, start: number) {
  // A Unix socket path must stay under 104 bytes, and worktree paths are long.
  const parent = join(homedir(), ".vlv");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const sockets = mkdtempSync(join(parent, "rt-"));
  const { home, env } = isolatedWorker("dictation-rt-");
  const python = Bun.which("python3");
  if (!python) throw new Error("python3 required for the paced recorder");
  const rec = join(home, "rec");
  writeFileSync(rec, `#!/bin/sh\nexec "${python}" -B "${join(import.meta.dir, "dictation-paced-rec.py")}" "$@"\n`, { mode: 0o700 });
  writeFileSync(join(home, "state/stt-settings.json"), JSON.stringify({ version: 1, recognizer: "parakeet" }) + "\n");
  const worker = home.split("/").at(-1)!;
  writeFileSync(join(home, "task.json"), JSON.stringify({ clips, directory, pass, start, worker }));
  // Parakeet is selected, but any Whisper fallback must never adopt or kill the resident 8178 server.
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const whisperPort = probe.port;
  probe.stop(true);
  if ([8080, 8178, 8179, 8880].includes(whisperPort)) throw new Error("Unsafe private port");
  Object.assign(env, {
    QA_VOICE_WHISPER_SERVER_PORT: String(whisperPort), VOICELAYER_WHISPER_OWNERSHIP_DIR: join(home, "whisper-ownership"),
    VOICELAYER_SOCKET_PATH: join(sockets, "v.sock"), VOICELAYER_MCP_SOCKET_PATH: join(sockets, "m.sock"),
    QA_VOICE_STT_POLISH_SOCKET: join(sockets, "p.sock"), DICTATION_BENCH_SOCKETS: sockets,
    DICTATION_BENCH_CONTROL: join(home, "rec-control.json"), VOICELAYER_TEST_FAKE_REC_BIN: rec,
  });
  // Allowlist only, as in measure(): no user tokens, live paths, dotenv or personal vocabulary.
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e",
    'import {realtimeArm} from "./scripts/dictation-realtime"; await realtimeArm()'],
    { cwd: project, stdout: "inherit", stderr: Bun.file(join(home, "worker.log")), env });
  try { await supervise(child); }
  finally {
    for (const name of ["v.sock", "m.sock", "p.sock"]) { try { unlinkSync(join(sockets, name)); } catch {} }
    try { rmdirSync(sockets); } catch {}
  }
}

async function main() {
  const [name, pass, ...rest] = process.argv.slice(2);
  if (pass === "realtime" && /^[a-z0-9-]{1,48}$/.test(name ?? "")) return realtimeMain(name, rest);
  if (rest.length > 1) throw new Error("Unknown comparison");
  const flag = rest[0];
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
