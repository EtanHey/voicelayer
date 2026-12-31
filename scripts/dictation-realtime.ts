/**
 * dictation-ready-le20s, the bench side: each corpus clip plays through the product's F5
 * capture loop at real-time pace, and the clock runs from key release to text ready.
 *
 * The worker stands in for VoiceBar only. It listens on an isolated socket, the product's
 * socket client connects to it and hands every command to the product's handleSocketCommand,
 * exactly as the daemon wires them. A take is the app's own sequence: `record` (press_to_talk,
 * a take id) at key press, `stop` with that take id at key release, then the `transcription`
 * event and the `dictation_delivered` acknowledgement. The microphone is a fake `rec`
 * (scripts/dictation-paced-rec.py) that plays the clip against a sample clock and then
 * emits silence like an open device. The release is sent only after the recorder reports the
 * clip's last byte, so the measured span holds no speech time.
 *
 * Only two large models are resident: Parakeet (the selected recognizer) and the private
 * Qwen polish server. A polished take needs both, so they cannot be loaded one at a time
 * without measuring a cold load instead of the release path. The worker exits after a fixed
 * take count or when its process tree passes the memory budget; the parent starts a fresh
 * worker, which discards two warm-up takes first.
 *
 * Takes record numbers and public corpus ids only, never text.
 */
import { existsSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { Clip } from "./dictation-corpus";
import { percentile, scoreWords } from "./dictation-stats";

export const ROW = "dictation-ready-le20s";
export const SCHEMA = 5;
export const WARMUPS = 2;
export const TAKES_PER_WORKER = 12;
/** heavy-run stops the job above 12 GiB of summed physical footprint (heavy_watchdog.py measure);
 * a worker restarts after a take whose sampled peak passed this. Measured on the M1 (w20-diag-b8ad44765):
 * a fresh worker holds about 5.8 GiB (Parakeet 2.8, polish 2.9), and Parakeet keeps MLX's buffer cache
 * after every take up to 30 s (src/parakeet-worker.py clears it only on the long path), so the tree
 * reaches 10.5 GiB after a 28 s take. A long take started on top of that cache passed 12 GiB at
 * b3ca23b82. Above 8 GiB the next take starts in a fresh worker; the largest rise seen within one take
 * was 2.1 GiB. */
export const TREE_FOOTPRINT_BUDGET_MB = 8_000;
export const LOADED_LOAD1 = 12;
export const LOADED_PASSES = 3;

export type Group = "le20" | "20to40" | "gt40";
export function groupOf(seconds: number): Group {
  if (!(seconds > 0)) throw new Error("Invalid clip length");
  return seconds <= 20 ? "le20" : seconds <= 40 ? "20to40" : "gt40";
}

export interface RecorderReceipt {
  first_pcm_wall_ms: number | null;
  clip_end_wall_ms: number | null;
  clip_bytes_emitted: number;
  emitted_bytes: number;
  stopped_wall_ms: number | null;
}

export interface Stamp { mono: number; wall: number }

/** Key release to text ready. Both ends are stamped in this process, on the same two clocks. */
export class TakeClock {
  protected released?: Stamp;
  protected readied?: Stamp;
  constructor(protected now: () => Stamp = () => ({ mono: performance.now(), wall: Date.now() })) {}
  release(): Stamp { return this.released = this.now(); }
  ready(at: Stamp = this.now()): void { this.readied = at; }
  timing(recorder: RecorderReceipt) {
    if (!this.released || !this.readied) throw new Error("Take clock incomplete");
    return {
      release_to_ready_ms: this.readied.mono - this.released.mono,
      release_wall_ms: this.released.wall, ready_wall_ms: this.readied.wall,
      first_pcm_wall_ms: recorder.first_pcm_wall_ms, clip_end_wall_ms: recorder.clip_end_wall_ms,
      clip_bytes_emitted: recorder.clip_bytes_emitted, recorder_bytes_emitted: recorder.emitted_bytes,
    };
  }
}

export type TakeTiming = ReturnType<TakeClock["timing"]>;
export interface RealtimeTake extends TakeTiming {
  id: string;
  pass: number;
  index: number;
  worker: string;
  warmup: boolean;
  /** The stop command's ack outcome, and the PCM bytes the product archived for the take. */
  stop_ack: string;
  captured_bytes: number | null;
  /** The recognizer label and polish outcome each path really used (archive metadata / the result). */
  backend: string | null;
  polish_status: string | null;
  plain: { backend: string | null; polish_status: string | null; added: number; lost: number };
  reference: { added: number; missing: number };
  load1: number;
  tree_footprint_mb: number | null;
  /** Digest of the models, runtime and switches this take's worker really loaded (identityDigest). */
  identity_sha256: string;
}

/** Fixed order per pass. Pass 0 holds every selected clip; later passes only the row's clips. */
export function passPlan(clips: Pick<Clip, "id" | "seconds">[], pass: number) {
  const chosen = pass === 0 ? clips : clips.filter(clip => groupOf(clip.seconds) === "le20");
  const offset = (pass * 7) % Math.max(1, chosen.length);
  return [...chosen.slice(offset), ...chosen.slice(0, offset)].map(clip => clip.id);
}

const p50 = (values: number[]) => percentile(values, .5);

/** The row's number: p50 per pass over <=20 s takes, then the lower median of those. */
export function summarize(clips: Pick<Clip, "id" | "seconds">[], passes: { takes: RealtimeTake[] }[]) {
  const seconds = new Map(clips.map(clip => [clip.id, clip.seconds]));
  const groups: Record<Group, number[]> = { le20: [], "20to40": [], gt40: [] };
  const values: number[] = [];
  const words = { added: 0, lost: 0 };
  for (const { takes } of passes) {
    const le20: number[] = [];
    for (const take of takes) {
      const group = groupOf(seconds.get(take.id)!);
      groups[group].push(take.release_to_ready_ms);
      if (group === "le20") le20.push(take.release_to_ready_ms);
      words.added += take.plain.added;
      words.lost += take.plain.lost;
    }
    if (le20.length) values.push(p50(le20));
  }
  return {
    value_ms: values.length ? p50(values) : null,
    groups: Object.fromEntries(Object.entries(groups).map(([name, v]) =>
      [name, { n: v.length, p50: v.length ? p50(v) : null, p90: v.length ? percentile(v, .9) : null }])),
    plain_words: words,
  };
}

/**
 * Physical footprint (MiB) of the bench's whole process tree, the quantity heavy-run's 12 GiB limit sums
 * (proc_pid_rusage ri_phys_footprint per process; `ps` RSS misses MLX's Metal buffers and compressed
 * pages, and read 5.2 GB when heavy-run measured 12.1 GiB). Split by role: a `selves` pid counts only
 * itself, a `subtrees` pid counts with its descendants, and `other` is whatever else is in the tree, such
 * as a process left from an earlier worker.
 */
export type Footprint = { total: number; roles: Record<string, number>; other: number };
export function treeFootprint(root: number, selves: Record<string, number | null>,
  subtrees: Record<string, number | null>, read: (pid: number) => number | null): Footprint {
  const rows = execFileSync("/bin/ps", ["-axo", "pid=,ppid="]).toString().trim().split("\n")
    .map(line => line.trim().split(/\s+/).map(Number));
  const children = new Map<number, number[]>();
  for (const [pid, ppid] of rows) children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  const self = new Map<number, string>(), tree = new Map<number, string>();
  for (const [role, pid] of Object.entries(selves)) if (pid) self.set(pid, role);
  for (const [role, pid] of Object.entries(subtrees)) if (pid) tree.set(pid, role);
  const roles: Record<string, number> = Object.fromEntries([...Object.keys(selves), ...Object.keys(subtrees)].map(role => [role, 0]));
  let total = 0, other = 0;
  for (const todo: [number, string | null][] = [[root, null]]; todo.length;) {
    const [pid, inherited] = todo.pop()!;
    const subtree = tree.get(pid) ?? inherited;
    const role = subtree ?? self.get(pid) ?? null;
    const mb = read(pid) ?? 0;
    total += mb;
    if (role) roles[role] += mb; else other += mb;
    for (const child of children.get(pid) ?? []) todo.push([child, subtree]);
  }
  return { total, roles, other };
}

// Samples treeFootprint every second while a take runs and keeps the highest total (with its split).
export class FootprintPeak {
  peak: Footprint | null = null;
  private timer: ReturnType<typeof setInterval>;
  constructor(private sample: () => Footprint | null, onStep: (at: Footprint) => void, step = 512) {
    let printed = 0;
    const tick = () => {
      const now = this.sample();
      if (!now) return;
      if (!this.peak || now.total > this.peak.total) this.peak = now;
      if (now.total >= printed + step) { printed = now.total - (now.total % step); onStep(now); }
    };
    tick();
    this.timer = setInterval(tick, 1000);
  }
  stop(): Footprint | null { clearInterval(this.timer); return this.peak; }
}
export const footprintLine = (f: Footprint | null) => f === null ? "footprint unavailable" :
  "footprint MiB total=" + f.total + " " + Object.entries(f.roles).map(([k, v]) => k + "=" + v).join(" ") + " other=" + f.other;

interface Event { data: Record<string, unknown>; at: Stamp }

/** The VoiceBar end of the socket: NDJSON in, every event stamped on arrival. */
function voiceBarStandIn(path: string) {
  const events: Event[] = [];
  let peer: { write(data: string): number } | undefined;
  let buffer = "";
  const server = Bun.listen({
    unix: path,
    socket: {
      open(socket) { peer = socket; },
      data(_socket, chunk) {
        const at = { mono: performance.now(), wall: Date.now() };
        buffer += chunk.toString();
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line.trim()) events.push({ data: JSON.parse(line), at });
        }
      },
      close() { peer = undefined; },
    },
  });
  async function until(predicate: (event: Event) => boolean, from: number, timeoutMs: number, label: string) {
    const deadline = performance.now() + timeoutMs;
    for (let seen = from; ; await Bun.sleep(2)) {
      for (; seen < events.length; seen++) {
        if (predicate(events[seen])) return events[seen];
      }
      if (performance.now() > deadline) throw new Error("Timed out waiting for " + label);
    }
  }
  return {
    events, until, stop: () => server.stop(true),
    connected: () => peer !== undefined,
    send(command: Record<string, unknown>) {
      if (!peer) throw new Error("Product socket client is not connected");
      peer.write(JSON.stringify(command) + "\n");
    },
  };
}

function readRecorder(path: string): RecorderReceipt | null {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

/** PCM bytes in an archived take: the RIFF data chunk, checked against the file size. */
export function archivedPcmBytes(wav: string): number | null {
  try {
    const bytes = readFileSync(wav);
    if (bytes.length < 44 || bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 36, 40) !== "data") return null;
    const size = bytes.readUInt32LE(40);
    return size === bytes.length - 44 ? size : null;
  } catch { return null; }
}

/** The archive's recognizer label for a take (metadata.json beside audio.wav). */
function archivedBackend(wav: string): string | null {
  try {
    const backend = JSON.parse(readFileSync(join(dirname(wav), "metadata.json"), "utf8")).backend;
    return typeof backend === "string" ? backend : null;
  } catch { return null; }
}

/** Where a worker's models and Pythons live: the same paths the parent and the isolated worker resolve. */
export interface IdentityPaths { parakeetModel: string; hfHub: string; parakeetPython: string }

async function fileSha256(path: string) {
  const hash = new Bun.CryptoHasher("sha256");
  for await (const bytes of Bun.file(path).stream()) hash.update(bytes);
  return hash.digest("hex");
}

/** sha256 of a Python's version and installed distributions (name==version, sorted). */
function pythonDigest(python: string) {
  const listing = execFileSync(python, ["-I", "-c",
    "import importlib.metadata as m, sys\nprint(sys.version)\nprint('\\n'.join(sorted({(d.metadata['Name'] or '?').lower() + '==' + d.version for d in m.distributions()})))"],
    { stdio: ["ignore", "pipe", "ignore"] }).toString();
  return new Bun.CryptoHasher("sha256").update(listing).digest("hex");
}

/** The models and runtime, by content: Parakeet's weights, config and tokenizer, every file of the
 * polish model's snapshot, both Pythons and Bun. Read from disk each time it is called. */
export async function modelIdentity(paths: IdentityPaths, polishModel: string) {
  const repo = join(paths.hfHub, "models--" + polishModel.replace("/", "--"));
  const qwenRevision = readFileSync(join(repo, "refs/main"), "utf8").trim();
  const snapshot = join(repo, "snapshots", qwenRevision);
  const qwen = new Bun.CryptoHasher("sha256");
  for (const name of readdirSync(snapshot).sort()) qwen.update(name + " " + await fileSha256(join(snapshot, name)) + "\n");
  const mlx = readFileSync("/opt/homebrew/bin/mlx_lm.server", "utf8").split("\n")[0].slice(2);
  const mlxVersion = execFileSync(mlx, ["-I", "-c", "import importlib.metadata as m; print(m.version('mlx-lm'))"],
    { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  return {
    models: { recognizer: "parakeet",
      parakeet_weights_sha256: await fileSha256(join(paths.parakeetModel, "model.safetensors")),
      parakeet_config_sha256: await fileSha256(join(paths.parakeetModel, "config.json")),
      parakeet_tokenizer_sha256: await fileSha256(join(paths.parakeetModel, "tokenizer.model")),
      qwen_revision: qwenRevision, qwen_sha256: qwen.digest("hex"), polish_model: polishModel, stop: "physical" },
    runtime: { bun_version: Bun.version, parakeet_python_sha256: pythonDigest(paths.parakeetPython),
      mlx_python_sha256: pythonDigest(mlx), mlx_lm_version: mlxVersion },
  };
}

function canonical(value: unknown): string {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return "{" + Object.keys(value).sort().map(key =>
      JSON.stringify(key) + ":" + canonical((value as Record<string, unknown>)[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

/** The receipt's identity: canonical JSON of models, runtime and switches (ratchet/dictation_ready.py identity_sha256). */
export function identityDigest(body: { models: unknown; runtime: unknown; settings: unknown }) {
  return new Bun.CryptoHasher("sha256").update(canonical({ models: body.models, runtime: body.runtime, settings: body.settings })).digest("hex");
}

/** The processing switches a worker really ran with. */
export interface RealtimeSettings {
  /** 2.4.21: the polish prompt-prefix warm-up runs (the warm-up on and its prefix on). */
  polish: boolean; warm_prefix: boolean; smart_chunks: boolean; outro_gate: boolean;
  coherent_paragraphs: boolean; pause_paragraphs: boolean; chunked_stt: boolean;
}

/** The resident Parakeet launches only for its owner, VoiceBar's MCP daemon (registerParakeetDaemonOwner in
 * src/parakeet-server.ts): VOICEBAR_PARENT_PID names the parent and this process holds the daemon lock. The F5
 * path runs inside that daemon, so the worker takes the same ownership, through a lock at QA_VOICE_MCP_PID_PATH
 * in its private home, never the live one. Without it every request is a provider error and falls back to Whisper. */
export async function claimParakeetOwner() {
  const { acquireProcessLock, getMcpPidFilePath } = await import("../src/process-lock");
  const { registerParakeetDaemonOwner } = await import("../src/parakeet-server");
  if (!acquireProcessLock(getMcpPidFilePath(), { killAlive: false }).acquired) throw new Error("Private daemon lock unavailable");
  if (!registerParakeetDaemonOwner()) throw new Error("Parakeet ownership refused");
}

/** The recognizer that ships: resident Parakeet with no fallback (the checker's wrong-runtime rule). */
export function shipsRecognizer(label: string | null): boolean {
  return !!label && label.startsWith("parakeet-resident") && !/whisper|fallback|mixed\(/.test(label);
}

// Imported only by a fresh child with isolated HOME and state already installed.
export async function realtimeArm() {
  const home = process.env.HOME!;
  if (process.env.VOICELAYER_STATE_DIR !== join(home, "state") ||
      process.env.QA_VOICE_RECORDINGS_DIR !== join(home, "archive") ||
      process.env.VOICELAYER_TMP_ROOT !== join(home, "tmp") ||
      !process.env.DICTATION_BENCH_SOCKETS?.includes("/.vlv/rt-") ||
      process.env.VOICELAYER_SOCKET_PATH !== join(process.env.DICTATION_BENCH_SOCKETS, "v.sock") ||
      process.env.VOICELAYER_MCP_SOCKET_PATH !== join(process.env.DICTATION_BENCH_SOCKETS, "m.sock") ||
      process.env.DICTATION_BENCH_CONTROL !== join(home, "rec-control.json") ||
      process.env.VOICELAYER_CONTROL_LAYER_BASE !== join(home, "control") ||
      process.env.QA_VOICE_STT_POLISH_LOG_PATH !== join(home, "polish.jsonl") ||
      process.env.QA_VOICE_MCP_PID_PATH !== join(home, "mcp.pid")) throw new Error("Missing benchmark isolation");
  const parent = Number(process.env.BENCH_PARENT);
  if (process.ppid !== parent || process.env.VOICEBAR_PARENT_PID !== String(parent)) throw new Error("Missing benchmark parent");
  setInterval(() => { if (process.ppid !== parent) process.exit(1); }, 500).unref();
  await claimParakeetOwner();
  const task: { clips: Clip[]; directory: string; pass: number; start: number; worker: string; preflightOnly?: boolean } =
    JSON.parse(readFileSync(join(home, "task.json"), "utf8"));
  const shortest = [...task.clips].sort((a, b) => a.seconds - b.seconds);
  const { getBackend } = await import("../src/stt");
  // Before anything else loads: the recognizer that ships must load and answer, or the run stops here.
  const probe = await (await getBackend()).transcribe(shortest[0].wav);
  if (!shipsRecognizer(probe.backend)) throw new Error("Recognizer preflight failed: " + String(probe.backend).slice(0, 80));
  console.log("Recognizer preflight", probe.backend, Math.round(probe.durationMs) + " ms");
  const { shutdownParakeetEngines } = await import("../src/parakeet-server");
  if (task.preflightOnly) return shutdownParakeetEngines();
  process.env.QA_VOICE_STT_POLISH = "on";
  const { startPrivateMLX } = await import("./dictation-arm");
  const { DEFAULT_POLISH_MODEL } = await import("../src/stt-polish");
  const mlx = await startPrivateMLX(home, { log: false });
  const server = mlx.server;
  process.env.QA_VOICE_STT_POLISH_ENDPOINT = mlx.endpoint;
  // The app starts its managed polish server at launch and primes it before any take with one synthetic
  // one-token request carrying the first polish prefix (settlePolishBaseline). That server is fixed to
  // 8080, which is the live app's, so this worker's private server gets the same request here. Each take
  // then sends its own recording-start warm-up, as on an already resident server.
  const polishModule = await import("../src/stt-polish");
  const launchEnv = (await import("../src/processing-settings")).processingEnv();
  await polishModule.requestPolishWarmupOverHttp(mlx.endpoint, launchEnv, 10_000, new AbortController().signal);
  const bar = voiceBarStandIn(process.env.VOICELAYER_SOCKET_PATH!);
  const stopAll = () => { if (server.exitCode === null) server.kill(); };
  process.on("exit", stopAll);
  process.on("SIGTERM", () => process.exit(143));
  process.on("SIGINT", () => process.exit(130));
  const input = await import("../src/input");
  const { physicalStopInput } = await import("../src/physical-stop-input");
  const { processingEnv } = await import("../src/processing-settings");
  const { handleSocketCommand } = await import("../src/socket-handlers");
  const client = await import("../src/socket-client");
  client.onCommand(handleSocketCommand);
  client.connectToBar(process.env.VOICELAYER_SOCKET_PATH, { role: "test", acceptsCommands: true });
  await bar.until(e => e.data.type === "client_hello", 0, 10_000, "client hello");
  const env = processingEnv();
  const settings: RealtimeSettings = {
    polish: polishModule.getSTTPolishMode(env) === "on",
    warm_prefix: polishModule.isSTTPolishWarmupEnabled(env) && polishModule.isPolishWarmPrefixEnabled(env),
    smart_chunks: (await import("../src/stt")).isSmartWavChunkingEnabled(env),
    outro_gate: (await import("../src/stt-outro-gate")).outroGateEnabled(env),
    coherent_paragraphs: (await import("../src/stt-coherent-paragraphs")).coherentParagraphsEnabled(env),
    pause_paragraphs: (await import("../src/stt-paragraphs")).pauseParagraphsEnabled(env),
    chunked_stt: input.isChunkedSTTEnabled(),
  };
  // Every worker of a run must run the same switches: the first one writes them, the rest compare.
  const pinned = join(task.directory, "rt-settings.json");
  const mine = JSON.stringify({ settings, mlx_lm_version: mlx.version, polish_model: DEFAULT_POLISH_MODEL });
  try { writeFileSync(pinned, mine, { flag: "wx" }); } catch {
    if (readFileSync(pinned, "utf8") !== mine) throw new Error("Worker settings differ from the run's first worker");
  }
  // What this worker really loads, hashed from disk now; every take it saves carries it.
  const identity = identityDigest({ ...(await modelIdentity({ parakeetModel: process.env.VOICELAYER_PARAKEET_MODEL!,
    hfHub: process.env.HF_HUB_CACHE!, parakeetPython: process.env.VOICELAYER_PARAKEET_PYTHON! }, DEFAULT_POLISH_MODEL)), settings });

  const control = process.env.DICTATION_BENCH_CONTROL!;
  const recorderPath = join(home, "rec-receipt.json");
  const plainPath = join(home, "tmp", "plain.wav");

  async function realtime(clip: Clip) {
    if (existsSync(recorderPath)) unlinkSync(recorderPath);
    writeFileSync(control, JSON.stringify({ clip: clip.wav, receipt: recorderPath }));
    const take = randomUUID();
    const from = bar.events.length;
    bar.send({ cmd: "record", id: "r-" + take, take_id: take, silence_mode: "thoughtful", timeout_seconds: 3600, press_to_talk: true });
    const ack = await bar.until(e => e.data.type === "ack" && e.data.id === "r-" + take, from, 10_000, "record ack");
    if (ack.data.outcome !== "accept") throw new Error("Record refused: " + String(ack.data.reason ?? ack.data.outcome));
    const deadline = performance.now() + clip.seconds * 1000 * 2 + 15_000;
    while (!readRecorder(recorderPath)?.clip_end_wall_ms) {
      if (performance.now() > deadline) throw new Error("Recorder never finished the clip");
      await Bun.sleep(2);
    }
    const clock = new TakeClock();
    const release = bar.events.length;
    clock.release();
    bar.send({ cmd: "stop", id: "s-" + take, take_id: take, scope: "capture", physical_press: true });
    const stopAck = await bar.until(e => e.data.type === "ack" && e.data.id === "s-" + take, release, 10_000, "stop ack");
    const ready = await bar.until(e => e.data.type === "transcription" && e.data.take_id === take, release, 120_000, "transcription");
    clock.ready(ready.at);
    bar.send({ cmd: "dictation_delivered", take_id: take, delivery_id: take });
    await bar.until(e => e.data.type === "state" && e.data.state === "idle" && e.data.source === "recording",
      bar.events.indexOf(ready), 30_000, "idle after delivery");
    const stopDeadline = performance.now() + 10_000;
    while (!readRecorder(recorderPath)?.stopped_wall_ms) {
      if (performance.now() > stopDeadline) throw new Error("Recorder never stopped");
      await Bun.sleep(5);
    }
    const wav = typeof ready.data.recording_path === "string" ? ready.data.recording_path : null;
    return { timing: clock.timing(readRecorder(recorderPath)!), text: String(ready.data.text ?? ""),
      stop_ack: String(stopAck.data.outcome), captured_bytes: wav ? archivedPcmBytes(wav) : null,
      backend: wav ? archivedBackend(wav) : null,
      polish: typeof ready.data.polish_status === "string" ? ready.data.polish_status : null };
  }

  // The existing bench's whole-file path: the same audio handed to the same recognizer at once.
  async function plain(clip: Clip) {
    const pcm = readFileSync(clip.wav).subarray(44);
    const press = physicalStopInput(pcm, true);
    writeFileSync(plainPath, input.createWavBuffer(press.pcmData));
    const result = await (await getBackend()).transcribe(plainPath);
    const env = processingEnv();
    const boundary = input.shouldBuildBoundaryContext(result.text, env)
      ? await input.buildBoundaryContext(plainPath, result.segments, result.segmentsAudioSha256, env) : undefined;
    const final = await input.finalizeTranscriptionResultForSurface(result.text, "dictation", env, boundary);
    return { text: final.text.trim() ? final.text : "", backend: result.backend ?? null, polish_status: final.polishStatus ?? null };
  }

  const { processFootprintMb } = await import("../src/stt-polish-server");
  const { parakeetServer } = await import("../src/parakeet-server");
  const sampleTree = () => {
    try {
      return treeFootprint(parent, { bench: parent, worker: process.pid },
        { parakeet: parakeetServer.pid, polish: server.pid }, processFootprintMb);
    } catch { return null; }
  };
  async function measure(clip: Clip, index: number, warmup: boolean): Promise<RealtimeTake> {
    const load1 = loadavg()[0];
    const sampler = new FootprintPeak(sampleTree, at => console.log(task.pass, index, "step", footprintLine(at)));
    let peak: Footprint | null;
    let live, whole;
    try {
      live = await realtime(clip);
      whole = await plain(clip);
    } finally { peak = sampler.stop(); }
    console.log(task.pass, index, "peak", footprintLine(peak));
    const words = scoreWords(whole.text, live.text);
    const reference = scoreWords(clip.reference, live.text);
    return { id: clip.id, pass: task.pass, index, worker: task.worker, warmup, ...live.timing,
      stop_ack: live.stop_ack, captured_bytes: live.captured_bytes, backend: live.backend, polish_status: live.polish,
      plain: { backend: whole.backend, polish_status: whole.polish_status, added: words.added, lost: words.missing },
      reference: { added: reference.added, missing: reference.missing }, load1, tree_footprint_mb: peak?.total ?? null, identity_sha256: identity };
  }

  try {
    const plan = passPlan(task.clips, task.pass);
    const byId = new Map(task.clips.map(clip => [clip.id, clip]));
    for (let w = 0; w < WARMUPS; w++) {
      const row = await measure(shortest[w % shortest.length], -1 - w, true);
      writeFileSync(join(task.directory, `warmup-${task.worker}-${w}.json`), JSON.stringify(row));
    }
    let done = 0;
    for (let i = task.start; i < plan.length && done < TAKES_PER_WORKER; i++, done++) {
      if (server.exitCode !== null) throw new Error("Private MLX server exited");
      const row = await measure(byId.get(plan[i])!, i, false);
      const file = join(task.directory, `rt-${task.pass}-${i}.json`);
      writeFileSync(file + ".pending", JSON.stringify(row));
      renameSync(file + ".pending", file);
      console.log(task.pass, i, row.id, row.stop_ack, row.polish_status + "/" + row.plain.polish_status,
        Math.round(row.release_to_ready_ms), "ms", "captured " + row.captured_bytes + "/" + row.recorder_bytes_emitted,
        "plain +" + row.plain.added + "/-" + row.plain.lost, row.tree_footprint_mb + " MB");
      if ((row.tree_footprint_mb ?? 0) > TREE_FOOTPRINT_BUDGET_MB) { console.log("Memory budget reached; restarting worker"); break; }
    }
  } finally {
    client.disconnectFromBar();
    bar.stop();
    stopAll();
    await server.exited;
    await shutdownParakeetEngines();
  }
}

/** Saved takes for one pass, in plan order, stopping at the first gap. A take saved under another
 * model, runtime or switch identity than `identity` is not reused: it is a gap and is measured again. */
export function readPass(directory: string, clips: Clip[], pass: number, identity?: string | null): RealtimeTake[] {
  const rows: RealtimeTake[] = [];
  for (const [i, id] of passPlan(clips, pass).entries()) {
    const path = join(directory, `rt-${pass}-${i}.json`);
    if (!existsSync(path)) break;
    const row: RealtimeTake = JSON.parse(readFileSync(path, "utf8"));
    if (row.pass !== pass || row.index !== i || row.id !== id || row.warmup) throw new Error("Invalid realtime checkpoint");
    if (identity && row.identity_sha256 !== identity) break;
    rows.push(row);
  }
  return rows;
}

export function sessions(directory: string) {
  return readdirSync(directory).filter(name => name.startsWith("rt-session-"))
    .map(name => JSON.parse(readFileSync(join(directory, name), "utf8")));
}

/** Passes needed: one, or three once any load sample (pass endpoints or any take's own) is above 12. */
export function passesNeeded(loads: number[][]): number {
  return loads.some(pass => pass.some(load => load > LOADED_LOAD1)) ? LOADED_PASSES : 1;
}

/** A take as the receipt carries it: named numbers and labels only, nothing else. */
export function receiptTake(take: RealtimeTake) {
  return {
    id: take.id, release_to_ready_ms: take.release_to_ready_ms, release_wall_ms: take.release_wall_ms,
    ready_wall_ms: take.ready_wall_ms, first_pcm_wall_ms: take.first_pcm_wall_ms,
    clip_end_wall_ms: take.clip_end_wall_ms, clip_bytes_emitted: take.clip_bytes_emitted,
    recorder_bytes_emitted: take.recorder_bytes_emitted, captured_bytes: take.captured_bytes,
    stop_ack: take.stop_ack, backend: take.backend, polish_status: take.polish_status,
    plain: { backend: take.plain.backend, polish_status: take.plain.polish_status, added: take.plain.added, lost: take.plain.lost },
    reference: { added: take.reference.added, missing: take.reference.missing },
    load1: take.load1, tree_footprint_mb: take.tree_footprint_mb, identity_sha256: take.identity_sha256,
  };
}

/** Every load sample of each pass: its endpoints and each take's own. */
export function passLoads(passes: { load1_before: number; load1_after: number; takes: { load1: number }[] }[]) {
  return passes.map(p => [p.load1_before, p.load1_after, ...p.takes.map(t => t.load1)]);
}

export function buildReceipt(input: {
  clips: Clip[]; selected: Clip[]; passes: { load1_before: number; load1_after: number; takes: RealtimeTake[] }[];
  provenance: Record<string, unknown>; settings: RealtimeSettings;
  memory: { free_percent_before: number | null; free_percent_after: number | null };
  previous?: { measured_at: unknown; passes: unknown; memory: { free_percent_before: number | null; free_percent_after: number | null } };
}) {
  const { clips, selected, passes, previous } = input;
  const observations = passes.map(p => ({ load1_before: p.load1_before, load1_after: p.load1_after, takes: p.takes.map(receiptTake) }));
  if (previous !== undefined && (typeof previous?.measured_at !== "string" ||
      JSON.stringify(previous.passes) !== JSON.stringify(observations))) {
    throw new Error("Original receipt does not match saved observations. Use a fresh run name.");
  }
  const memory = previous ? previous.memory : input.memory;
  const summary = summarize(clips, passes);
  const all = selected.length === clips.length && selected.every((clip, i) => clip.id === clips[i].id);
  const loaded = passesNeeded(passLoads(passes)) === LOADED_PASSES;
  const full = passes.length === (loaded ? LOADED_PASSES : 1) && passes.every((p, i) =>
    p.takes.length === passPlan(clips, i).length);
  const rss = passes.flatMap(p => p.takes.map(t => t.tree_footprint_mb)).filter((v): v is number => v !== null);
  return {
    row: ROW, schema: SCHEMA, ...input.provenance, settings: input.settings, polish: "on", complete: all && full, loaded,
    measured_at: previous ? previous.measured_at : input.provenance.measured_at,
    passes: observations,
    ...summary,
    memory: { free_percent_before: memory.free_percent_before, free_percent_after: memory.free_percent_after,
      max_tree_footprint_mb: rss.length ? Math.max(...rss) : null },
  };
}
