import { closeSync, openSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, copyFileSync, rmdirSync, unlinkSync } from "node:fs";
import { dlopen, FFIType } from "bun:ffi";
import { join, resolve } from "node:path";
import { homedir, loadavg } from "node:os";
import { execFileSync } from "node:child_process";
import { corpus, type Clip } from "./dictation-corpus";
import { benchHomes } from "./bench-homes";
import type { Probe } from "./dictation-prefix-probe";
import { readRound, report } from "./dictation-report";
import { buildReceipt, groupOf, identityDigest, modelIdentity, passLoads, passPlan, passesNeeded, readPass, ROW, type RealtimeSettings } from "./dictation-realtime";

const project = resolve(import.meta.dir, "..");
const root = join(project, ".build.noindex");
const reports = join(project, "docs.local/p1-bench/results");
let homes: ReturnType<typeof benchHomes>;

function health() {
  const status = execFileSync("curl", ["-q", "-s", "-o", "/dev/null", "-w", "%{http_code}", "http://127.0.0.1:8880/health"]).toString();
  console.log("Voice health", status);
  if (status !== "401" && status !== "200") throw new Error("Voice health check failed");
}

/** A fresh isolated HOME and its allowlisted environment for one benchmark worker. `processing: false`
 * leaves the product's default processing switches instead of copying the live ones. */
export function isolatedWorker(prefix: string, extra: Record<string, string> = {}, options: { processing?: boolean; createHome?: (prefix: string) => string } = {}) {
  const state = join(homedir(), ".local/state/voicelayer");
  const cache = join(homedir(), ".cache");
  const settings = JSON.parse(readFileSync(join(state, "stt-settings.json"), "utf8"));
  if (settings.version !== 1 || settings.recognizer !== "parakeet") throw new Error("This M1 benchmark requires the saved Parakeet selection");
  const runtime = JSON.parse(readFileSync(join(state, "parakeet-runtime.json"), "utf8"));
  mkdirSync(root, { recursive: true });
  const home = options.createHome ? options.createHome(prefix) : mkdtempSync(join(root, prefix));
  const tmp = join(home, "tmp");
  mkdirSync(tmp);
  mkdirSync(join(home, "state"));
  const processing = join(state, "processing-settings.json");
  if (options.processing !== false && existsSync(processing)) copyFileSync(processing, join(home, "state/processing-settings.json"));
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
  const { home, env } = isolatedWorker("dictation-pass-", {}, { createHome: homes.create });
  writeFileSync(join(home, "task.json"), JSON.stringify({ clips, directory, round, start, prefix, probe }));
  // Allowlist only. No user tokens, live paths, dotenv, personal vocabulary or commands.
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", 'import {arm} from "./scripts/dictation-arm"; await arm()'], {
    cwd: project, stdin: homes.writer(home), stdout: "inherit", stderr: "inherit", env,
  });
  try { await supervise(child); } finally { homes.cleanup(); }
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

/** System-wide free memory as a whole percentage, or null when memory_pressure says nothing parseable. */
function freePercent(): number | null {
  const match = /free percentage:\s*(\d{1,3})%/.exec(pressure() ?? "");
  return match ? Number(match[1]) : null;
}

function git(...args: string[]) {
  return execFileSync("git", args, { cwd: project }).toString().trim();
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
// a clean checkout into ratchet/receipts/m1/ for committing. `--preflight` only loads the
// recognizer in a private worker and transcribes the shortest clip; no clip is timed.
async function realtimeMain(name: string, flags: string[], lock: number) {
  const smoke = flags.indexOf("--clips");
  const limit = smoke >= 0 ? Number(flags[smoke + 1]) : undefined;
  const publish = flags.includes("--receipt");
  if (flags.some((flag, i) => !["--clips", "--receipt", "--preflight"].includes(flag) && !(smoke >= 0 && i === smoke + 1)) ||
      (limit !== undefined && !(Number.isInteger(limit) && limit > 0))) {
    throw new Error("Expected: <name> realtime [--clips N] [--receipt] [--preflight]");
  }
  if (flags.includes("--preflight")) {
    health();
    try { await realtimeWorker(lock, await corpus(root), join(reports, name), 0, 0, true); } finally { health(); }
    return;
  }
  const cpu = execFileSync("sysctl", ["-n", "machdep.cpu.brand_string"]).toString().trim();
  if (!cpu.startsWith("Apple M1")) throw new Error("M1 only");
  health();
  const directory = join(reports, name);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const memoryBefore = freePercent();
  try {
    const clips = await corpus(root);
    const selected = limit === undefined ? clips : clips.filter(c => groupOf(c.seconds) === "le20").slice(0, limit);
    const { DEFAULT_POLISH_MODEL } = await import("../src/stt-polish");
    const closure = closureState();
    const state = join(homedir(), ".local/state/voicelayer");
    const identity = await modelIdentity({ parakeetModel: join(homedir(), ".cache/voicelayer/models/parakeet-tdt-0.6b-v3"),
      hfHub: join(homedir(), ".cache/huggingface/hub"),
      parakeetPython: JSON.parse(readFileSync(join(state, "parakeet-runtime.json"), "utf8")).python }, DEFAULT_POLISH_MODEL);
    const provenance = {
      measured_sha: git("rev-parse", "HEAD"), ...closure,
      host: { cpu, memory_bytes: Number(execFileSync("sysctl", ["-n", "hw.memsize"]).toString().trim()) },
      ...identity,
    };
    const config = join(directory, "provenance.json");
    const fixed = JSON.stringify({ ...provenance, clips: selected.map(c => c.id) });
    if (!existsSync(config)) writeFileSync(config, fixed, { flag: "wx" });
    if (readFileSync(config, "utf8") !== fixed) throw new Error("Provenance changed. Use a fresh run name.");
    // Takes saved under another identity than this invocation's are measured again, never reused.
    const switches = join(directory, "rt-settings.json");
    const expected = () => existsSync(switches)
      ? identityDigest({ ...identity, settings: JSON.parse(readFileSync(switches, "utf8")).settings }) : null;
    const passes: { load1_before: number; load1_after: number; takes: ReturnType<typeof readPass> }[] = [];
    let measured = false;
    for (let pass = 0; pass < passesNeeded(passLoads(passes)); pass++) {
      const session = join(directory, `rt-session-${pass}.json`);
      if (!existsSync(session)) writeFileSync(session, JSON.stringify({ load1_before: loadavg()[0], load1_after: null }));
      const plan = passPlan(selected, pass);
      let start = readPass(directory, selected, pass, expected()).length;
      while (start < plan.length) {
        await realtimeWorker(lock, selected, directory, pass, start);
        const saved = readPass(directory, selected, pass, expected()).length;
        if (saved <= start) throw new Error("No observations saved");
        measured = true;
        start = saved;
      }
      const loads = JSON.parse(readFileSync(session, "utf8"));
      if (loads.load1_after === null) {
        loads.load1_after = loadavg()[0];
        writeFileSync(session, JSON.stringify(loads));
      }
      passes.push({ ...loads, takes: readPass(directory, selected, pass, expected()) });
    }
    // Every worker wrote or matched the run's switches; the receipt carries what they really ran.
    const ran = JSON.parse(readFileSync(join(directory, "rt-settings.json"), "utf8")) as
      { settings: RealtimeSettings; mlx_lm_version: string; polish_model: string };
    if (ran.mlx_lm_version !== provenance.runtime.mlx_lm_version || ran.polish_model !== DEFAULT_POLISH_MODEL) {
      throw new Error("Workers ran a different polish runtime than the provenance names");
    }
    const local = join(directory, "receipt.json");
    if (!measured && !existsSync(local)) throw new Error("Missing original measurement receipt. Use a fresh run name.");
    const receipt = buildReceipt({ clips, selected, passes, settings: ran.settings,
      previous: measured ? undefined : JSON.parse(readFileSync(local, "utf8")),
      provenance: { ...provenance, measured_at: new Date().toISOString() },
      memory: { free_percent_before: memoryBefore, free_percent_after: freePercent() } });
    if (closure.dirty) receipt.complete = false;
    writeFileSync(local, JSON.stringify(receipt, null, 2) + "\n");
    console.log(ROW, "value", receipt.value_ms, "groups", JSON.stringify(receipt.groups),
      "plain words", JSON.stringify(receipt.plain_words), "complete", receipt.complete);
    // The checker judges the receipt before anything is published, and its verdict is the exit status.
    const checked = Bun.spawnSync(["python3", "-B", join(project, "ratchet/dictation_ready.py"), "check-receipt", "--file", local],
      { cwd: project, env: process.env, stdout: "pipe", stderr: "inherit" });
    const verdict = JSON.parse(checked.stdout.toString()) as { status: string; failures: string[] };
    writeFileSync(join(directory, "check.json"), JSON.stringify(verdict, null, 2) + "\n");
    console.log("Receipt check", verdict.status, (verdict.failures ?? []).join("; ") || "no failures");
    if (limit !== undefined) {
      // A smoke run is incomplete by design; it succeeds only when that is its sole failure.
      if (verdict.failures.some(f => !f.startsWith("incomplete:"))) throw new Error("Smoke receipt has failures beyond being a smoke run");
      console.log("Smoke run sound: every take passed the checker; the row never counts it");
      return;
    }
    if (verdict.status === "FAIL" || checked.exitCode !== (verdict.status === "NO-CEILING" ? 3 : 0)) {
      throw new Error("Receipt check failed");
    }
    if (publish) {
      if (!receipt.complete) throw new Error("Only a complete receipt from a clean checkout can be committed");
      const target = join(project, "ratchet/receipts/m1", `${ROW}-${provenance.measured_sha.slice(0, 12)}.json`);
      writeFileSync(target, JSON.stringify(receipt, null, 2) + "\n", { flag: "wx" });
      console.log("Receipt", target);
    }
  } finally { health(); }
}

async function realtimeWorker(lock: number, clips: Clip[], directory: string, pass: number, start: number, preflightOnly = false) {
  // A Unix socket path must stay under 104 bytes, and worktree paths are long.
  const parent = join(homedir(), ".vlv");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const sockets = mkdtempSync(join(parent, "rt-"));
  const { home, env } = isolatedWorker("dictation-rt-", {}, { processing: false, createHome: homes.create });
  const python = Bun.which("python3");
  if (!python) throw new Error("python3 required for the paced recorder");
  const rec = join(home, "rec");
  writeFileSync(rec, `#!/bin/sh\nexec "${python}" -B "${join(import.meta.dir, "dictation-paced-rec.py")}" "$@"\n`, { mode: 0o700 });
  writeFileSync(join(home, "state/stt-settings.json"), JSON.stringify({ version: 1, recognizer: "parakeet" }) + "\n");
  const worker = home.split("/").at(-1)!;
  writeFileSync(join(home, "task.json"), JSON.stringify({ clips, directory, pass, start, worker, preflightOnly }));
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
    // The worker owns the resident Parakeet as the daemon does, through a lock in its private home.
    QA_VOICE_MCP_PID_PATH: join(home, "mcp.pid"), VOICEBAR_PARENT_PID: String(process.pid),
  });
  // Allowlist only, as in measure(): no user tokens, live paths, dotenv or personal vocabulary.
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e",
    'import {realtimeArm} from "./scripts/dictation-realtime"; await realtimeArm()'],
    { cwd: project, stdin: lock, stdout: "inherit", stderr: "pipe", env });
  // Product logs can carry transcript text: no stderr line is saved or shown. Only fixed codes and counts.
  const codes: Record<string, number> = { lines: 0, timeout: 0, exited: 0, refused: 0, failed: 0, error: 0 };
  const errors = (async () => {
    let rest = "";
    for await (const chunk of child.stderr as ReadableStream<Uint8Array>) {
      const lines = (rest + new TextDecoder().decode(chunk)).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        codes.lines++;
        const code = /Timed out/.test(line) ? "timeout" : /exited/.test(line) ? "exited" : /refused/i.test(line) ? "refused"
          : /failed/i.test(line) ? "failed" : /^(?:error|Error|\S*Error:)/.test(line) ? "error" : null;
        if (code) codes[code]++;
      }
    }
  })();
  const report = () => console.error("worker stderr codes", Object.entries(codes).map(([k, v]) => k + "=" + v).join(" "));
  try { await supervise(child); await errors; report(); }
  catch (error) { await errors; report(); throw error; }
  finally {
    for (const name of ["v.sock", "m.sock", "p.sock"]) { try { unlinkSync(join(sockets, name)); } catch {} }
    try { rmdirSync(sockets); } catch {}
    homes.cleanup();
  }
}

async function main() {
  const [name, pass, ...rest] = process.argv.slice(2);
  if (pass === "realtime" && /^[a-z0-9-]{1,48}$/.test(name ?? "")) {
    const directory = join(reports, name);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    // Keep the inode across restarts. The worker inherits it on unused stdin.
    const lock = openSync(join(directory, "run.lock"), "a+", 0o600);
    try {
      const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
        flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      });
      try {
        if (libc.symbols.flock(lock, 2 | 4) !== 0) { // LOCK_EX | LOCK_NB
          console.error("Another benchmark is running in this folder.");
          process.exitCode = 1;
          return;
        }
      } finally { libc.close(); }
      return await realtimeMain(name, rest, lock);
    } finally { closeSync(lock); }
  }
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

if (import.meta.main) {
  // Both arms write their rows directly to the report directory before exit.
  homes = benchHomes(root, ["dictation-pass-", "dictation-rt-"]);
  try { await main(); } finally { homes.cleanup(); }
}
