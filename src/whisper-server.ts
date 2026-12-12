import { availableWhisperModelPath, requireWhisperModelPath, whisperAssetPath, whisperLaunchIdentity } from "./recognizer-assets";
/**
 * whisper-server lifecycle manager.
 *
 * Manages a whisper-server sidecar process for streaming STT.
 * The server is started lazily on first use and kept alive for the session.
 *
 * AIDEV-NOTE: whisper-server is the HTTP server from whisper.cpp.
 * It's installed via `brew install whisper-cpp` (includes whisper-server binary).
 * We POST WAV audio chunks to /inference and get back JSON transcriptions.
 */

import { assertRecognizerNotDownloading } from "./recognizer-state";
import { residencyBusy } from "./model-residency-busy";
import { ModelResidency, modelIdlePolicy } from "./model-residency";
import { homedir } from "os";
import { join } from "path";
import { existsSync } from "fs";
import { resolveBinary, resolveBinaryAsync } from "./resolve-binary";
import type { TranscriptSegment } from "./stt-transcript-alignment";
import {
  configureWhisperPerformanceRestart,
  getWhisperPerformanceEffort,
  parseWhisperPerformanceEffort,
  whisperPerformanceArgsForEffort,
  type WhisperPerformanceEffort,
} from "./whisper-performance";
import {
  clearWhisperServerOwnership,
  portOwnerPids,
  readWhisperServerOwnership,
  writeWhisperServerOwnership,
} from "./whisper-server-ownership";
import {
  getVoiceBarSocketPath,
  isDefaultVoiceBarSocketPath,
} from "./paths";
import { whisperLifecycleGate } from "./whisper-lifecycle-gate";
import type { UnloadResult } from "./whisper-lifecycle-gate";
import { reserveVoiceMaintenance, isVoiceBooked, EXTERNAL_VOICE_SESSION_REASON } from "./session-booking";

/** Default port for the whisper-server sidecar. */
const DEFAULT_PORT = 8178;

/** Health check timeout in ms. */
const HEALTH_TIMEOUT = 2000;

/** Max time to wait for server startup in ms. */
const STARTUP_TIMEOUT = 30000;

/** A final health probe may finish after the launch deadline; ps rounds to seconds. */
const MAX_VERIFIED_LAUNCH_WINDOW_MS = STARTUP_TIMEOUT + HEALTH_TIMEOUT + 1_000;

/** Max time to wait for `whisper-server --help` capability probing. */
const HELP_PROBE_TIMEOUT = 2000;

/** Max time to wait for a killed failed launch to release its port. */
const FAILED_LAUNCH_EXIT_TIMEOUT = 1000;

/** Max time to wait for the `lsof` port-ownership probe. */
const PORT_OWNER_PROBE_TIMEOUT = 1000;

/** Known whisper-server binary names. */
const SERVER_BINARY_NAMES = ["whisper-server"];

/** Model search (same order as stt.ts). */


interface WhisperServerState {
  /**
   * Null when the server was adopted rather than launched here. An adopted
   * server is not ours to signal: every kill path must check this first.
   */
  proc: ReturnType<typeof Bun.spawn> | null;
  port: number;
  pid: number;
  /** True when another process launched this server and we are reusing it. */
  adopted: boolean;
  stoppingRecord?: WhisperServerLaunchRecord;
}

type WhisperServerProcess = ReturnType<typeof Bun.spawn>;
type WhisperServerSpawn = (
  args: string[],
  options: {
    stdout: "pipe";
    stderr: "pipe";
    env: Record<string, string>;
  },
) => Pick<WhisperServerProcess, "pid" | "kill"> & {
  exited?: Promise<number>;
  stderr?: ReadableStream<Uint8Array> | null;
  /** null/undefined while running; a number once the child has exited. */
  exitCode?: number | null;
};

export type WhisperAccelerationRequest = "auto" | "metal" | "coreml" | "cpu";
export type WhisperAccelerationMode = "metal" | "coreml" | "cpu";

export interface WhisperAccelerationPlan {
  requested: WhisperAccelerationRequest;
  mode: WhisperAccelerationMode;
  args: string[];
  env: Record<string, string>;
  warnings: string[];
}

interface ResolveAccelerationOptions {
  requested?: WhisperAccelerationRequest;
  helpText?: string;
  metalResourcesPath?: string;
  coreMLModelPath?: string;
  exists?: (path: string) => boolean;
}

interface BuildLaunchPlanOptions {
  binary: string;
  model: string;
  port: number;
  helpText?: string;
  metalResourcesPath?: string;
  coreMLModelPath?: string;
  requestedAcceleration?: WhisperAccelerationRequest;
  performanceEffort?: WhisperPerformanceEffort;
  inheritedEnv?: Record<string, string | undefined>;
  exists?: (path: string) => boolean;
}

export interface WhisperServerLaunchPlan {
  args: string[];
  env: Record<string, string>;
  acceleration: WhisperAccelerationPlan;
}

interface WhisperServerHelpProbeResult {
  helpText: string;
  warning?: string;
}

type WhisperServerHelpRunner = (
  args: string[],
  options: {
    stdout: "pipe";
    stderr: "pipe";
    timeout: number;
    killSignal: string;
  },
) => {
  stdout?: { toString(): string } | string;
  stderr?: { toString(): string } | string;
  exitCode?: number | null;
  exitedDueToTimeout?: boolean;
  error?: unknown;
};

interface CoreMLRuntimeFlag {
  flag: string;
  requiresModelPath: boolean;
}

let serverState: WhisperServerState | null = null;
/** Includes adopted handles: disk mutation must not race any resident engine. */
export function whisperHasResidentHandle(): boolean { return serverState !== null; }
const whisperResidency = new ModelResidency(async () => {
  if (!serverState || serverState.adopted) return;
  const result = await unloadOwnedServerWithEscalation(residencyBusy, true);
  if (result.outcome === "reject") {
    console.error(`[voicelayer] Whisper unload unconfirmed: ${result.reason}`);
    return false;
  }
  return true;
}, undefined, residencyBusy, () => modelIdlePolicy().unload_when_idle);
const launchPromises = new Map<number, Promise<number>>();
const ensureOperations = new Set<Promise<number>>();
const startingChildren = new Set<KillableWhisperServerProcess>();
const ownerShutdown = new AbortController();
function assertWhisperOwnerOpen(): void {
  if (ownerShutdown.signal.aborted) throw new Error("STT owner is shut down");
}
async function whileWhisperOwnerOpen<T>(work: Promise<T>): Promise<T> {
  assertWhisperOwnerOpen();
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => { abort = () => reject(new Error("STT owner is shut down")); });
  ownerShutdown.signal.addEventListener("abort", abort, { once: true });
  try { const value = await Promise.race([work, cancelled]); assertWhisperOwnerOpen(); return value; }
  finally { ownerShutdown.signal.removeEventListener("abort", abort); }
}
/** Close admission before cancelling exact owned pre-health children. Join their
 * producer promises before stopping the ready child; never signal an adoptee. */
export async function shutdownWhisperServer(): Promise<void> {
  ownerShutdown.abort();
  for (const proc of startingChildren) killWhisperProcess(proc, "SIGKILL");
  const ready = serverState && !serverState.adopted ? serverState.proc : null;
  stopServer(true);
  const results = await Promise.allSettled([...ensureOperations]);
  if (ready && !(await waitForWhisperProcessExit(ready))) throw new Error("child exit unconfirmed");
  await stopServerAndWait();
  // Startup cancellation is expected; cleanup uncertainty must survive shutdown.
  const cleanupFailure = results.find(result => result.status === "rejected" && String(result.reason).includes("cleanup unconfirmed"));
  if (cleanupFailure?.status === "rejected") throw cleanupFailure.reason;
}

interface WhisperServerTestHooks {
  findServerBinary?: () => string | null;
  findModel?: () => string | null;
  readHelpText?: (binary: string) => WhisperServerHelpProbeResult;
  spawn?: WhisperServerSpawn;
  isServerHealthy?: (port: number) => Promise<boolean | null>;
  findExternalWhisperServerPids?: (port: number) => number[];
  findPortListenerPids?: (port: number) => number[];
  killExternalPid?: (pid: number, signal: NodeJS.Signals) => void;
  isPidAlive?: (pid: number) => boolean;
  processStartTimeMs?: (pid: number) => number | null;
  sleep?: (ms: number) => Promise<void>;
  startupTimeoutMs?: number;
  inferenceTimeoutMs?: (wavData: Uint8Array) => number;
  residentLiveStack?: () => boolean;
  reserveVoiceMaintenance?: () => (() => void) | null;
  postUnloadListeners?: (port: number) => number[] | null;
}

let testHooks: WhisperServerTestHooks = {};

export function __setWhisperServerTestHooksForTests(
  hooks: WhisperServerTestHooks,
): void {
  testHooks = hooks;
}

/** Find whisper-server binary. */
function findServerBinary(): string | null {
  for (const name of SERVER_BINARY_NAMES) {
    const resolved = resolveBinary(name, [
      `/opt/homebrew/bin/${name}`,
      `/usr/local/bin/${name}`,
    ]);
    if (resolved) return resolved;
  }
  return null;
}

/**
 * The whisper-server binary this process would launch, resolved WITHOUT
 * blocking the event loop. Exported so provenance can report the version of the
 * binary actually in play instead of whatever `brew list --versions whisper-cpp`
 * happens to say is installed.
 *
 * AIDEV-NOTE: async on purpose. The sync `findServerBinary()` goes through
 * `resolveBinary`, which spawns `which` and `<candidate> --version` with
 * `Bun.spawnSync` and no timeout — a hanging binary would block daemon startup.
 * Anything on the provenance prime path must use this, never `findServerBinary`.
 */
export function resolveWhisperServerBinaryAsync(
  timeoutMs?: number,
): Promise<string | null> {
  return resolveFirstBinaryAsync(SERVER_BINARY_NAMES, timeoutMs);
}

async function resolveFirstBinaryAsync(
  names: readonly string[],
  timeoutMs?: number,
): Promise<string | null> {
  for (const name of names) {
    const resolved = await resolveBinaryAsync(
      name,
      [`/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`],
      timeoutMs,
    );
    if (resolved) return resolved;
  }
  return null;
}

/**
 * Provenance of the resident whisper-server: the model and flags it was
 * actually launched with. Recorded so every archived recording can say which
 * whisper build produced it (see src/recording-provenance.ts).
 *
 * Null when this process neither launched the resident server nor found an
 * ownership record naming its launcher — an adopted server whose launcher left
 * no record has no provenance, and reporting the flags we *would* have used
 * would be a guess.
 */
export interface WhisperServerLaunchRecord {
  binary: string;
  modelPath: string;
  modelSha256?: string;
  args: string[];
  performanceEffort: WhisperPerformanceEffort | null;
  accelerationMode: WhisperAccelerationMode;
  /** PID of the resident server, so a server log line ties to a recording. */
  pid: number;
  /** ISO-8601 instant the server was observed healthy. */
  startedAt: string;
  /** True when another process launched this server and we adopted it. */
  adopted?: boolean;
  /** PID of the process that launched an adopted server. */
  ownerPid?: number;
  /**
   * False when an adopted server was launched with a model or effort tier that
   * differs from what this process would have used. Not a reason to kill it —
   * transcription still works — but the caller deserves to know.
   */
  flagsMatch?: boolean;
}

let lastLaunchRecord: WhisperServerLaunchRecord | null = null;
export interface WhisperModelStateEvent { reason?: "unexpected-exit" }
const modelStateListeners = new Set<(event?: WhisperModelStateEvent) => void>();

export function onWhisperModelStateChange(listener: (event?: WhisperModelStateEvent) => void): () => void {
  modelStateListeners.add(listener);
  return () => modelStateListeners.delete(listener);
}

function notifyWhisperModelStateChange(event?: WhisperModelStateEvent): void {
  for (const listener of modelStateListeners) listener(event);
}

export function whisperServerLaunchRecord(): WhisperServerLaunchRecord | null {
  return lastLaunchRecord;
}

/**
 * Return launch provenance only while the recorded process is still the live
 * listener on `port`. Health proves that some server answered; it does not
 * prove that the historical launch record belongs to that server.
 *
 * Unlike launch ownership during startup, an empty listener probe is not
 * accepted here: missing identity evidence must withhold display attribution.
 */
export function verifiedWhisperServerLaunchRecord(
  port: number = DEFAULT_PORT,
): WhisperServerLaunchRecord | null {
  const record = lastLaunchRecord;
  if (!record || !isPidAlive(record.pid)) return null;
  const listeners = findPortListenerPids(port);
  if (listeners.length === 0 || !listeners.includes(record.pid)) return null;
  const processStartedAtMs = processStartTimeMs(record.pid);
  const recordedAtMs = Date.parse(record.startedAt);
  if (
    processStartedAtMs === null ||
    !Number.isFinite(processStartedAtMs) ||
    !Number.isFinite(recordedAtMs) ||
    processStartedAtMs > recordedAtMs ||
    recordedAtMs - processStartedAtMs > MAX_VERIFIED_LAUNCH_WINDOW_MS
  ) return null;
  return record;
}

export function __clearWhisperServerLaunchRecordForTests(): void {
  lastLaunchRecord = null;
}

export function __setWhisperServerLaunchRecordForTests(
  record: WhisperServerLaunchRecord,
): void {
  lastLaunchRecord = record;
}

/** The model this process's configuration resolves to, or null if none found. */
export function resolveWhisperModelPath(): string | null {
  return testHooks.findModel?.() ?? findModel();
}

/** Find a whisper model file. */
function findModel(): string | null {
  return availableWhisperModelPath();
}

function normalizeAccelerationRequest(
  value?: string,
): WhisperAccelerationRequest {
  const normalized = (value || "auto").trim().toLowerCase();
  if (
    normalized === "auto" ||
    normalized === "metal" ||
    normalized === "coreml" ||
    normalized === "cpu"
  ) {
    return normalized;
  }
  return "auto";
}

function getRequestedAccelerationFromEnv(): WhisperAccelerationRequest {
  const explicit = process.env.QA_VOICE_WHISPER_ACCELERATION;
  if (explicit) return normalizeAccelerationRequest(explicit);

  const coreML = (process.env.QA_VOICE_WHISPER_COREML || "")
    .trim()
    .toLowerCase();
  if (coreML === "1" || coreML === "true" || coreML === "yes") {
    return "coreml";
  }

  return "auto";
}

function findCoreMLRuntimeFlag(helpText: string): CoreMLRuntimeFlag | null {
  for (const line of helpText.split("\n")) {
    const optionTokens = line.match(/--[A-Za-z0-9][A-Za-z0-9-]*/g) ?? [];
    for (const token of optionTokens) {
      if (token === "--coreml" || token === "--core-ml") {
        return { flag: token, requiresModelPath: false };
      }
      if (token === "--coreml-model" || token === "--core-ml-model") {
        return { flag: token, requiresModelPath: true };
      }
    }
  }
  return null;
}

export function resolveWhisperAccelerationPlan(
  options: ResolveAccelerationOptions = {},
): WhisperAccelerationPlan {
  const requested = options.requested ?? "auto";
  const helpText = options.helpText ?? "";
  const exists = options.exists ?? existsSync;
  const warnings: string[] = [];

  const metalPlan = (): WhisperAccelerationPlan => {
    const env: Record<string, string> = {};
    if (options.metalResourcesPath) {
      env.GGML_METAL_PATH_RESOURCES = options.metalResourcesPath;
    }
    return { requested, mode: "metal", args: [], env, warnings };
  };

  if (requested === "cpu") {
    return { requested, mode: "cpu", args: ["--no-gpu"], env: {}, warnings };
  }

  if (requested === "coreml") {
    const coreMLPath = options.coreMLModelPath;
    const coreMLFlag = findCoreMLRuntimeFlag(helpText);

    if (!coreMLFlag) {
      warnings.push(
        "Core ML requested but this whisper-server binary exposes no Core ML runtime flag; falling back to Metal.",
      );
      return metalPlan();
    }

    if (!coreMLFlag.requiresModelPath) {
      return {
        requested,
        mode: "coreml",
        args: [coreMLFlag.flag],
        env: {},
        warnings,
      };
    }

    if (!coreMLPath) {
      warnings.push(
        "Core ML requested but QA_VOICE_WHISPER_COREML_MODEL is not set; falling back to Metal.",
      );
      return metalPlan();
    }

    if (!exists(coreMLPath)) {
      warnings.push(
        `Core ML requested but .mlpackage path does not exist: ${coreMLPath}; falling back to Metal.`,
      );
      return metalPlan();
    }

    return {
      requested,
      mode: "coreml",
      args: [coreMLFlag.flag, coreMLPath],
      env: {},
      warnings,
    };
  }

  return metalPlan();
}

export function buildWhisperServerLaunchPlan(
  options: BuildLaunchPlanOptions,
): WhisperServerLaunchPlan {
  const inheritedEnv = options.inheritedEnv ?? process.env;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(inheritedEnv)) {
    if (typeof v === "string") env[k] = v;
  }

  const acceleration = resolveWhisperAccelerationPlan({
    requested: options.requestedAcceleration ?? "auto",
    helpText: options.helpText,
    metalResourcesPath: options.metalResourcesPath,
    coreMLModelPath: options.coreMLModelPath,
    exists: options.exists,
  });

  Object.assign(env, acceleration.env);

  const args = [
    options.binary,
    "-m",
    options.model,
    "--port",
    String(options.port),
    "--host",
    "127.0.0.1",
    "-t",
    "4",
    ...whisperPerformanceArgsForEffort(
      options.performanceEffort ?? getWhisperPerformanceEffort(inheritedEnv),
    ),
    ...acceleration.args,
  ];

  return { args, env, acceleration };
}

export function readWhisperServerHelpText(
  binary: string,
  runner: WhisperServerHelpRunner = (args, options) =>
    Bun.spawnSync({
      cmd: args,
      stdout: options.stdout,
      stderr: options.stderr,
      timeout: options.timeout,
      killSignal: options.killSignal,
    }),
): WhisperServerHelpProbeResult {
  try {
    const result = runner([binary, "--help"], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: HELP_PROBE_TIMEOUT,
      killSignal: "SIGKILL",
    });

    if (result.exitedDueToTimeout) {
      return {
        helpText: "",
        warning:
          "whisper-server --help probe timed out; falling back to Metal-safe launch defaults.",
      };
    }

    if (result.error || result.exitCode !== 0) {
      return {
        helpText: "",
        warning:
          "whisper-server --help probe failed; falling back to Metal-safe launch defaults.",
      };
    }

    return {
      helpText: `${result.stdout?.toString() ?? ""}\n${
        result.stderr?.toString() ?? ""
      }`,
    };
  } catch (err) {
    return {
      helpText: "",
      warning: `whisper-server --help probe failed: ${
        err instanceof Error ? err.message : String(err)
      }; falling back to Metal-safe launch defaults.`,
    };
  }
}

/** Check if the server is healthy. */
export async function probeWhisperServerHealth(
  port: number = DEFAULT_PORT,
): Promise<boolean | null> {
  if (testHooks.isServerHealthy) return testHooks.isServerHealthy(port);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT);
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: controller.signal,
    });
    if (!resp.ok) return false;
    const body: unknown = await resp.json();
    if (typeof body !== "object" || body === null || !("status" in body)) return null;
    return (body as { status?: unknown }).status === "ok" ? true : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function isServerHealthy(port: number = DEFAULT_PORT): Promise<boolean> {
  return (await probeWhisperServerHealth(port)) === true;
}

async function checkServerHealthy(port: number): Promise<boolean> {
  if (testHooks.isServerHealthy) return (await testHooks.isServerHealthy(port)) === true;
  return isServerHealthy(port);
}

async function sleep(ms: number): Promise<void> {
  if (testHooks.sleep) return testHooks.sleep(ms);
  return Bun.sleep(ms);
}

function getStartupTimeoutMs(): number {
  return testHooks.startupTimeoutMs ?? STARTUP_TIMEOUT;
}

type KillableWhisperServerProcess = Pick<WhisperServerProcess, "kill"> & {
  exited?: Promise<number>;
};

function killWhisperProcess(
  proc: KillableWhisperServerProcess,
  signal: NodeJS.Signals,
): void {
  try {
    proc.kill(signal);
  } catch {}
}

async function waitForWhisperProcessExit(
  proc: KillableWhisperServerProcess,
): Promise<boolean> {
  if (!proc.exited) return true;

  const result = await Promise.race([
    proc.exited.then(
      () => "exited" as const,
      () => "unconfirmed" as const,
    ),
    Bun.sleep(FAILED_LAUNCH_EXIT_TIMEOUT).then(() => "timeout" as const),
  ]);
  return result === "exited";
}

async function terminateFailedLaunch(
  proc: KillableWhisperServerProcess,
): Promise<void> {
  killWhisperProcess(proc, "SIGKILL");
  if (await waitForWhisperProcessExit(proc)) return;

  throw new Error("Whisper cleanup unconfirmed: child exit unconfirmed");
}

function isPidAlive(pid: number): boolean {
  if (testHooks.isPidAlive) return testHooks.isPidAlive(pid);
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function processStartTimeMs(pid: number): number | null {
  if (testHooks.processStartTimeMs) return testHooks.processStartTimeMs(pid);
  try {
    const result = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], {
      stdout: "pipe",
      stderr: "ignore",
      timeout: PORT_OWNER_PROBE_TIMEOUT,
    });
    if (result.exitCode !== 0) return null;
    const startedAt = Date.parse(result.stdout.toString().trim());
    return Number.isFinite(startedAt) ? startedAt : null;
  } catch {
    return null;
  }
}

function killExternalPid(pid: number, signal: NodeJS.Signals): void {
  if (testHooks.killExternalPid) {
    testHooks.killExternalPid(pid, signal);
    return;
  }
  try {
    process.kill(pid, signal);
  } catch {}
}

function commandForPid(pid: number): string {
  const result = Bun.spawnSync(["ps", "-p", String(pid), "-o", "command="], {
    stdout: "pipe",
    stderr: "ignore",
  });
  if (result.exitCode !== 0) return "";
  return result.stdout.toString().trim();
}

function isWhisperServerCommand(command: string): boolean {
  const firstToken = command.trim().split(/\s+/)[0] ?? "";
  const executable = firstToken.replace(/^"(.*)"$/, "$1");
  return executable.split("/").pop() === "whisper-server";
}

function findExternalWhisperServerPids(port: number): number[] {
  if (testHooks.findExternalWhisperServerPids) {
    return testHooks.findExternalWhisperServerPids(port);
  }

  const result = Bun.spawnSync(
    ["lsof", "-nP", `-tiTCP:${port}`, "-sTCP:LISTEN"],
    { stdout: "pipe", stderr: "ignore" },
  );
  if (result.exitCode !== 0) return [];

  return result.stdout
    .toString()
    .split(/\s+/)
    .map((raw) => Number.parseInt(raw, 10))
    .filter((pid) => Number.isFinite(pid) && pid > 0)
    .filter((pid) => isWhisperServerCommand(commandForPid(pid)));
}

/**
 * PIDs listening on `port`, whatever they are — unlike
 * `findExternalWhisperServerPids` this does NOT filter by command, because the
 * question here is "is the healthy listener *our* child", not "is there a stale
 * whisper-server to reclaim".
 */
function findPortListenerPids(port: number): number[] {
  if (testHooks.findPortListenerPids) {
    return testHooks.findPortListenerPids(port);
  }
  return portOwnerPids(port, PORT_OWNER_PROBE_TIMEOUT);
}

/** Null means the listener probe failed; only a confirmed empty port is unloaded. */
export function probeWhisperServerListeners(port: number): number[] | null {
  if (testHooks.postUnloadListeners) return testHooks.postUnloadListeners(port);
  try {
    const result = Bun.spawnSync(
      ["lsof", "-nP", `-tiTCP:${port}`, "-sTCP:LISTEN"],
      { stdout: "pipe", stderr: "pipe", timeout: PORT_OWNER_PROBE_TIMEOUT },
    );
    const pids = result.stdout.toString().split(/\s+/)
      .map((raw) => Number.parseInt(raw, 10))
      .filter((pid) => Number.isFinite(pid) && pid > 0);
    if (result.exitCode === 0) return pids;
    if (result.exitCode === 1 && result.stderr.toString().trim() === "") return [];
  } catch {}
  return null;
}

/**
 * Is the healthy listener on `port` the child we just spawned?
 *
 * A passing health check only proves *something* answers on the port. If our
 * child lost the race (or died on startup) and another process is serving,
 * publishing `serverState`/`lastLaunchRecord` would stamp every subsequent
 * recording with a binary, args and PID that did not produce the transcript.
 *
 * Two independent signals, cheapest first:
 *  - the child has already exited (a concrete `exitCode`) — it cannot be the
 *    listener, full stop;
 *  - the PID owning the port is not ours.
 *
 * `lsof` returning nothing is treated as "cannot tell" rather than "not ours":
 * the tool may be missing or restricted, and refusing every launch on that
 * basis would be worse than the bug being fixed. The liveness check still holds
 * in that case. Fakes in tests carry no `exitCode` field at all — `undefined`
 * means unknown, not exited.
 */
function launchIsOwnedByChild(
  proc: { pid: number; exitCode?: number | null },
  port: number,
): boolean {
  if (typeof proc.exitCode === "number") return false;
  const owners = findPortListenerPids(port);
  if (owners.length === 0) return true;
  return owners.includes(proc.pid);
}

async function waitForPidExit(
  pid: number,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await sleep(100);
  }
  return !isPidAlive(pid);
}

/**
 * Does an adopted server's configuration match what this process would launch?
 *
 * Deliberately narrow: model and effort tier are what actually change the
 * transcript. A mismatch is reported, never acted on.
 */
function adoptedFlagsMatch(record: {
  model_path: string;
  performance_effort: string;
}): boolean {
  const ourModel = testHooks.findModel?.() ?? findModel();
  if (record.model_path && ourModel && record.model_path !== ourModel) {
    return false;
  }
  const ourEffort = getWhisperPerformanceEffort();
  const theirEffort = parseWhisperPerformanceEffort(record.performance_effort);
  if (theirEffort && theirEffort !== ourEffort) return false;
  return true;
}

/**
 * Reuse a healthy server on `port` that this process did not launch.
 *
 * AIDEV-NOTE: This is the whole point of the ownership guard, and it is a
 * hard rule: a server that answers the health page is NEVER killed by a
 * process that did not launch it. On 2026-09-05 the old code read "healthy
 * server + my serverState is null" as "stale orphan" and SIGKILLed the live
 * daemon-owned sidecar five times in one evening. A second process cannot see
 * the first one's in-memory state; absence of *our* record is not evidence of
 * absence of *an* owner. Reclaim now belongs only to the unhealthy branch.
 */
function adoptHealthyServer(port: number): void {
  const record = readWhisperServerOwnership(port);
  const listeners = findPortListenerPids(port);
  const configured = testHooks.findModel?.() ?? requireWhisperModelPath();
  if (record && record.model_path !== configured) {
    throw new Error(`Whisper server model mismatch: serving ${record.model_path}; configured ${configured}`);
  }

  if (record && listeners.includes(record.pid) && isPidAlive(record.pid)) {
    const flagsMatch = adoptedFlagsMatch(record);
    console.error(
      `[voicelayer] Adopting whisper-server on port ${port} (PID ${record.pid}, launched by PID ${record.owner_pid}) — not ours to restart.`,
    );
    if (!flagsMatch) {
      console.error(
        `[voicelayer] Adopted whisper-server on port ${port} was launched with different settings than this process would use (model ${record.model_path || "unknown"}, effort ${record.performance_effort || "unknown"}); using it as-is.`,
      );
    }
    serverState = { proc: null, port, pid: record.pid, adopted: true };
    lastLaunchRecord = {
      binary: record.binary,
      modelPath: record.model_path,
      modelSha256: record.model_sha256,
      args: record.args,
      performanceEffort: parseWhisperPerformanceEffort(record.performance_effort),
      accelerationMode: normalizeAdoptedAccelerationMode(
        record.acceleration_mode,
      ),
      pid: record.pid,
      startedAt: record.started_at,
      adopted: true,
      ownerPid: record.owner_pid,
      flagsMatch,
    };
    notifyWhisperModelStateChange();
    return;
  }

  // Health proves liveness, not the loaded model. Refuse without signalling
  // or relaunching over a server whose live ownership cannot bind its identity.
  throw new Error("Whisper server model identity unverified: no live ownership record");
}

function normalizeAdoptedAccelerationMode(
  value: string,
): WhisperAccelerationMode {
  return value === "metal" || value === "coreml" || value === "cpu"
    ? value
    : "cpu";
}

async function reclaimExternalWhisperServers(port: number): Promise<boolean> {
  const pids = findExternalWhisperServerPids(port);
  if (pids.length === 0) return false;

  console.error(
    `[voicelayer] Reclaiming whisper-server port ${port} from stale PID(s): ${pids.join(", ")}`,
  );
  for (const pid of pids) killExternalPid(pid, "SIGTERM");

  const termResults = await Promise.all(
    pids.map((pid) => waitForPidExit(pid, FAILED_LAUNCH_EXIT_TIMEOUT)),
  );
  for (const [index, exited] of termResults.entries()) {
    if (!exited) killExternalPid(pids[index], "SIGKILL");
  }

  await Promise.all(
    pids.map((pid) => waitForPidExit(pid, FAILED_LAUNCH_EXIT_TIMEOUT)),
  );
  return true;
}

/**
 * Ensure whisper-server is running. Starts it if needed.
 * Returns the port number.
 */
export function ensureServer(portOverride?: number): Promise<number> {
  if (ownerShutdown.signal.aborted) return Promise.reject(new Error("STT owner is shut down"));
  const operation = whisperResidency.use(() => whisperLifecycleGate.use(() => ensureServerReserved(portOverride)));
  ensureOperations.add(operation);
  void operation.then(() => ensureOperations.delete(operation), () => ensureOperations.delete(operation));
  return operation;
}

function ensureServerReserved(portOverride?: number): Promise<number> {
  assertWhisperOwnerOpen();
  assertRecognizerNotDownloading("whisper");
  const port =
    portOverride ||
    parseInt(process.env.QA_VOICE_WHISPER_SERVER_PORT || "", 10) ||
    DEFAULT_PORT;

  const existingLaunch = launchPromises.get(port);
  if (existingLaunch) return existingLaunch;

  const launchPromise = ensureServerUnlocked(port);
  launchPromises.set(port, launchPromise);
  const clearLaunchPromise = () => {
    if (launchPromises.get(port) === launchPromise) {
      launchPromises.delete(port);
    }
  };
  launchPromise.then(clearLaunchPromise, clearLaunchPromise);
  return launchPromise;
}

/**
 * Is a resident VoiceLayer stack serving on this machine right now?
 *
 * The signal is the REAL VoiceBar socket: an isolated harness (the bun test
 * preload, `corpus-replay-verify.ts`) points the socket env at its own root, so
 * `isDefaultVoiceBarSocketPath()` is false there and this returns false. Only a
 * process pointed at the daily driver's live socket, with that socket present,
 * sees a resident stack.
 */
function residentLiveStack(): boolean {
  if (testHooks.residentLiveStack) return testHooks.residentLiveStack();
  return isDefaultVoiceBarSocketPath() && existsSync(getVoiceBarSocketPath());
}

/**
 * AIDEV-NOTE: A bench must never load a second whisper model on the machine
 * someone is dictating on.
 *
 * On 2026-09-08 three stray bench whisper-servers were spawned on Etan's daily
 * driver in one afternoon (ports 8910, 8912, 8910). Each held a second
 * large-v3-turbo resident — roughly 5 GB — and the first was still running when
 * his MCP daemon wedged mid-recording at swap 94-96 %, costing him a 76-second
 * dictation. The bench harness guarded the live PORT
 * (`scripts/measure-smart-chunk-loss.ts` refuses 8178) and nothing guarded the
 * live HOST, so any other port looked fine.
 *
 * This refuses at the launch site, which is the only place every bench passes
 * through. Adoption of an already-healthy server is deliberately untouched:
 * attaching to a server someone else is running costs nothing.
 *
 * `VOICELAYER_ALLOW_LOCAL_BENCH=1` is the deliberate override, matching the
 * `VOICELAYER_ALLOW_PUSH_TO_END` shape. `corpus-replay-verify.ts` does not need
 * it — its isolated socket root already makes `residentLiveStack()` false.
 */
function refuseBenchLaunchOnLiveHost(port: number): void {
  if (port === DEFAULT_PORT) return;
  if (process.env.VOICELAYER_ALLOW_LOCAL_BENCH === "1") return;
  if (!residentLiveStack()) return;
  throw new Error(
    `refusing to launch a bench whisper-server on port ${port}: a live VoiceLayer ` +
      `stack is resident on this host, and a second model competes for memory with ` +
      `the dictation in progress. Run benches on the M1, or set ` +
      `VOICELAYER_ALLOW_LOCAL_BENCH=1 to override deliberately.`,
  );
}

async function ensureServerUnlocked(port: number): Promise<number> {
  if (!testHooks.findModel) requireWhisperModelPath();
  if (serverState?.stoppingRecord && serverState.proc) {
    const state = serverState;
    const { proc, stoppingRecord } = serverState;
    if (!(await waitForWhisperProcessExit(proc))) {
      throw new Error("Whisper unload unconfirmed: child exit unconfirmed");
    }
    assertWhisperOwnerOpen();
    detachExitedWhisperServer(state, stoppingRecord);
  }
  if (!testHooks.findModel && lastLaunchRecord && lastLaunchRecord.modelPath !== whisperAssetPath()) {
    throw new Error(`Whisper server model does not match configured file: ${whisperAssetPath()}`);
  }
  // Already running?
  if (serverState && serverState.port === port) {
    if (await whileWhisperOwnerOpen(checkServerHealthy(port))) return port;
    // Server died — clean up and restart
    console.error("[voicelayer] whisper-server died, restarting...");
    serverState = null;
    lastLaunchRecord = null;
    notifyWhisperModelStateChange();
  }

  // A healthy occupant is somebody's live server. Adopt it — never kill it,
  // never relaunch over it. Incompatible launch flags are surfaced on the
  // launch record, not resolved with a signal.
  if (await whileWhisperOwnerOpen(checkServerHealthy(port))) {
    adoptHealthyServer(port);
    return port;
  }

  // The port is occupied but not serving: a wedged whisper-server from a
  // crashed launch. Nothing can bind until it is gone, and it is not serving
  // anyone, so reclaiming it is safe.
  if (await whileWhisperOwnerOpen(reclaimExternalWhisperServers(port))) {
    if (await whileWhisperOwnerOpen(checkServerHealthy(port))) {
      // Something healthy appeared while we were reclaiming — adopt, do not
      // race it.
      adoptHealthyServer(port);
      return port;
    }
  }

  refuseBenchLaunchOnLiveHost(port);

  // Find binary and model
  const binary = testHooks.findServerBinary?.() ?? findServerBinary();
  if (!binary) {
    throw new Error(
      "whisper-server not found. Install: brew install whisper-cpp",
    );
  }

  const model = testHooks.findModel?.() ?? findModel();
  if (!model) {
    throw new Error(`Whisper model is missing: ${whisperAssetPath()}. Download it in Settings.`);
  }

  const modelSha256 = testHooks.findModel ? undefined : await whisperLaunchIdentity(model);

  // Get brew prefix for Metal shaders
  let metalPath: string | undefined;
  const brewBinary = resolveBinary("brew", [
    "/opt/homebrew/bin/brew",
    "/usr/local/bin/brew",
  ]);
  const brewResult = brewBinary
    ? Bun.spawnSync([brewBinary, "--prefix", "whisper-cpp"])
    : null;
  if (brewResult?.exitCode === 0) {
    metalPath = join(
      brewResult.stdout.toString().trim(),
      "share",
      "whisper-cpp",
    );
  }

  const requestedAcceleration = getRequestedAccelerationFromEnv();
  const helpProbe =
    requestedAcceleration === "coreml"
      ? (testHooks.readHelpText?.(binary) ?? readWhisperServerHelpText(binary))
      : { helpText: "" };
  if (helpProbe.warning) {
    console.error(`[voicelayer] ${helpProbe.warning}`);
  }

  // Captured ONCE, before the launch plan is built, and reused for the launch
  // record below. Re-reading the setting after the async health wait would let
  // a mid-startup settings change relabel a server that was launched with the
  // old effort.
  const launchedPerformanceEffort = getWhisperPerformanceEffort();

  const buildLaunch = (
    requestedAcceleration: WhisperAccelerationRequest,
  ): WhisperServerLaunchPlan =>
    buildWhisperServerLaunchPlan({
      binary,
      model,
      port,
      helpText: helpProbe.helpText,
      metalResourcesPath: metalPath,
      coreMLModelPath: process.env.QA_VOICE_WHISPER_COREML_MODEL,
      requestedAcceleration,
      performanceEffort: launchedPerformanceEffort,
      inheritedEnv: process.env,
    });

  let launch = buildLaunch(requestedAcceleration);

  let startupFailure: string | undefined;
  const startLaunch = async (
    plan: WhisperServerLaunchPlan,
  ): Promise<boolean> => {
    console.error(
      `[voicelayer] Starting whisper-server on port ${port} with model ${model} (acceleration: ${plan.acceleration.mode})`,
    );
    for (const warning of plan.acceleration.warnings) {
      console.error(`[voicelayer] ${warning}`);
    }

    assertWhisperOwnerOpen();
    const proc =
      testHooks.spawn?.(plan.args, {
        stdout: "pipe",
        stderr: "pipe",
        env: plan.env,
      }) ??
      Bun.spawn(plan.args, {
        stdout: "pipe",
        stderr: "pipe",
        env: plan.env,
      });

    startingChildren.add(proc);
    let cleanupAttempted = false;
    try {
      let failureReason: string | undefined;
      let signalFailure!: (reason: string) => void;
      const failed = new Promise<string>((resolve) => { signalFailure = resolve; });
      const fail = (reason: string) => {
        if (failureReason) return;
        failureReason = reason;
        signalFailure(reason);
      };
      void proc.exited?.then(
        (code) => fail(`whisper-server exited during startup (code ${code}); WHISPER_STARTUP_EXIT`),
        () => { /* A rejected exit promise does not confirm termination. */ },
      );
      // Startup needs full diagnostics. Once healthy, retain only a bounded
      // tail for stream close/error (normally child exit), never per inference.
      let startupDiagnostics = true;
      if (proc.stderr) {
        const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
        (async () => {
          const decoder = new TextDecoder();
          let tail = "";
          const diagnostic = (text: string) => {
            if (!text) return;
            if (startupDiagnostics) console.error("[voicelayer] whisper-server stderr: " + text);
            else tail = (tail + text).slice(-4096).split("\n").slice(-20).join("\n");
          };
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              diagnostic(decoder.decode(value, { stream: true }));
            }
          } catch {} finally {
            diagnostic(decoder.decode());
            if (tail) console.error("[voicelayer] whisper-server stderr tail: " + tail);
            reader.releaseLock();
          }
        })();
      }

      // Wait for server to become healthy
      const startupTimeoutMs = getStartupTimeoutMs();
      const deadline = Date.now() + startupTimeoutMs;
      while (Date.now() < deadline) {
        if (proc.exitCode != null) fail(`whisper-server exited during startup (code ${proc.exitCode}); WHISPER_STARTUP_EXIT`);
        const healthy = await whileWhisperOwnerOpen(Promise.race([
          checkServerHealthy(port), failed.then(() => false),
        ]));
        if (failureReason) break;
        if (healthy) {
          assertWhisperOwnerOpen();
          // Healthy is not the same as ours. Publishing an unowned listener would
          // stamp every recording with a binary/args/PID that did not produce it.
          if (!launchIsOwnedByChild(proc, port)) {
            console.error(
              `[voicelayer] Port ${port} is served by another process, not our whisper-server child (PID ${proc.pid}); not adopting it.`,
            );
            break;
          }
          // One instant for both the launch record and the on-disk ownership
          // record: a reader that compares them must not see them disagree.
          const startedAt = new Date().toISOString();
          serverState = {
            proc: proc as WhisperServerProcess,
            port,
            pid: proc.pid,
            adopted: false,
          };
          lastLaunchRecord = {
            binary,
            modelPath: model,
            modelSha256: modelSha256,
            args: plan.args,
            performanceEffort: launchedPerformanceEffort,
            accelerationMode: plan.acceleration.mode,
            pid: proc.pid,
            startedAt,
          };
          // Tell every other process on this machine who owns this server, so
          // none of them mistakes it for an orphan and kills it.
          writeWhisperServerOwnership(port, {
            pid: proc.pid,
            owner_pid: process.pid,
            started_at: startedAt,
            binary,
            args: plan.args,
            model_path: model,
            model_sha256: modelSha256,
            performance_effort: launchedPerformanceEffort,
            acceleration_mode: plan.acceleration.mode,
          });
          startupDiagnostics = false;
          console.error(
            `[voicelayer] whisper-server ready (PID ${proc.pid}, port ${port})`,
          );
          const generation = serverState;
          const record = lastLaunchRecord;
          // Observe the actual producer, not a read/probe. Object identity prevents
          // a late old exit from clearing a replacement or another owner's record.
          void proc.exited?.then(() => {
            if (serverState !== generation || generation.stoppingRecord || lastLaunchRecord !== record) return;
            detachExitedWhisperServer(generation, record, { reason: "unexpected-exit" });
          }, () => { /* Rejected exit is not confirmed termination. */ });
          notifyWhisperModelStateChange();
          return true;
        }
        await whileWhisperOwnerOpen(Promise.race([sleep(500), failed]));
      }

      startupFailure = failureReason
        ? failureReason
        : `whisper-server failed to start within ${startupTimeoutMs / 1000}s; WHISPER_STARTUP_TIMEOUT`;
      console.error(`[voicelayer] ${startupFailure}`);
      // Failed startup — kill and report failure to caller.
      cleanupAttempted = true;
      await terminateFailedLaunch(proc);
      return false;
    } catch (error) {
      if (!cleanupAttempted) await terminateFailedLaunch(proc);
      throw error;
    } finally { startingChildren.delete(proc); }
  };

  if (await startLaunch(launch)) return port;

  assertWhisperOwnerOpen();
  if (launch.acceleration.mode === "coreml") {
    console.error(
      "[voicelayer] whisper-server Core ML startup failed; retrying with Metal fallback.",
    );
    launch = buildLaunch("metal");
    if (await startLaunch(launch)) return port;
  }

  throw new Error(startupFailure);
}

/**
 * Stop the whisper-server sidecar this process launched.
 *
 * AIDEV-NOTE: This runs on `process.on("exit")`, which makes it a kill path
 * for anything that adopted a server it does not own — a `bun test` run that
 * touched ensureServer() would otherwise take down Etan's live sidecar on the
 * way out. An adopted server is detached from, never signalled.
 */
let activeTranscriptions = 0;
let pendingStop = false;
let pendingStopDeadline: ReturnType<typeof setTimeout> | undefined;
const transcriptionDrainers: (() => void)[] = [];

export function stopServer(terminal = false): void {
  if (!terminal && activeTranscriptions > 0) {
    pendingStop = true;
    pendingStopDeadline ??= setTimeout(() => stopServer(true), 5000);
    return;
  }
  clearTimeout(pendingStopDeadline);
  pendingStopDeadline = undefined;
  pendingStop = false;
  whisperResidency.reset();
  launchPromises.clear();
  if (!serverState) return;

  const state = serverState;
  serverState = null;
  lastLaunchRecord = null;
  notifyWhisperModelStateChange();

  if (state.adopted || !state.proc) {
    console.error(
      `[voicelayer] Detaching from adopted whisper-server (PID ${state.pid}) — this process did not launch it.`,
    );
    return;
  }

  // whisper.cpp SIGTERM calls exit() during Metal teardown and can abort.
  // Owned children hold no user data; bypass that handler after requests drain.
  console.error(`[voicelayer] Stopping whisper-server (PID ${state.pid})`);
  try {
    state.proc.kill("SIGKILL");
  } catch {}
  void state.proc.exited?.then(() => {
    if (!serverState) notifyWhisperModelStateChange();
  });
  clearWhisperServerOwnership(state.port);
}

/**
 * `stopServer`, then wait for the owned child to exit. A relaunch that does not
 * wait finds the dying server still answering health and adopts it (seen in the
 * E2 real-client check: "adopting … PID 0", then nothing loaded).
 */
export async function stopServerAndWait(): Promise<void> {
  const proc = serverState && !serverState.adopted ? serverState.proc : null;
  if (activeTranscriptions > 0) {
    await new Promise<void>(resolve => {
      const finish = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => {
        const index = transcriptionDrainers.indexOf(finish);
        if (index >= 0) transcriptionDrainers.splice(index, 1);
        resolve();
      }, 5000);
      transcriptionDrainers.push(finish);
    });
  }
  stopServer(true);
  if (proc && !(await waitForWhisperProcessExit(proc))) {
    throw new Error(`the old model server (PID ${proc.pid}) did not stop`);
  }
}

/** Explicit user unload. Only the live child this process launched may be stopped. */
export function unloadOwnedServer(isBusy: () => boolean): Promise<UnloadResult> {
  return unloadOwnedServerWithEscalation(isBusy, false);
}

function detachExitedWhisperServer(state: WhisperServerState, record: WhisperServerLaunchRecord, event?: WhisperModelStateEvent): void {
  if (serverState === state) {
    serverState = null;
    lastLaunchRecord = null;
    notifyWhisperModelStateChange(event);
  }
  const owner = readWhisperServerOwnership(state.port);
  if (owner?.pid === state.pid && owner.owner_pid === process.pid && owner.started_at === record.startedAt) {
    clearWhisperServerOwnership(state.port);
  }
}

function unloadOwnedServerWithEscalation(isBusy: () => boolean, escalate: boolean): Promise<UnloadResult> {
  return whisperLifecycleGate.unload(isBusy, async () => {
    const release = (testHooks.reserveVoiceMaintenance ?? reserveVoiceMaintenance)(isBusy);
    if (!release) {
      const booking = isVoiceBooked();
      throw new Error(booking.booked && !booking.ownedByUs
        ? EXTERNAL_VOICE_SESSION_REASON : "busy");
    }
    try {
      const state = serverState;
      if (!state || state.adopted || !state.proc) {
        throw new Error("not owned");
      }
      const record = state.stoppingRecord ?? verifiedWhisperServerLaunchRecord(state.port);
      if (!record || record.adopted || record.pid !== state.pid) {
        throw new Error("owner identity unavailable");
      }
      if (!state.proc.exited) throw new Error("child exit unavailable");

      if (whisperLifecycleGate.shouldYieldToCapture) throw new Error("capture took priority");

      state.stoppingRecord = record;
      state.proc.kill("SIGKILL");
      if (!(await waitForWhisperProcessExit(state.proc))) {
        throw new Error("child exit unconfirmed");
      }
      detachExitedWhisperServer(state, record);
      const listeners = probeWhisperServerListeners(state.port);
      const healthy = await checkServerHealthy(state.port);
      if (listeners === null || listeners.length !== 0 || healthy) {
        throw new Error("fresh residency is not not_loaded");
      }
      if (whisperLifecycleGate.shouldYieldToCapture) throw new Error("capture took priority");
      return "not_loaded";
    } finally {
      release();
    }
  });
}

configureWhisperPerformanceRestart(stopServerAndWait);

/**
 * Transcribe a WAV audio buffer via whisper-server HTTP API.
 *
 * @param wavData - Complete WAV file as Uint8Array (with header)
 * @returns Transcription text (may be empty for silence)
 */
/** Short requests still fail fast at the shipped eight-second floor. */
const MIN_INFERENCE_TIMEOUT_MS = 8_000;
/**
 * Cold-start allowance before this process has measured the resident host.
 * A quarter of real time gives the 30-35s chunk requests 8-8.75s while a
 * full-recording witness receives time proportional to the audio it carries.
 */
const COLD_INFERENCE_RTF_MARGIN = 0.25;
const OBSERVED_RTF_MULTIPLIER = 2.5;
const MAX_INFERENCE_RTF_MARGIN = 1;
const MAX_INFERENCE_TIMEOUT_MS = 120_000;
const MAX_RECENT_INFERENCE_SAMPLES = 8;
const recentInferenceRtfs: number[] = [];

function wavDurationSeconds(wavData: Uint8Array): number | null {
  if (wavData.byteLength < 44) return null;
  const view = new DataView(
    wavData.buffer,
    wavData.byteOffset,
    wavData.byteLength,
  );
  const ascii = (offset: number, length: number): string =>
    String.fromCharCode(...wavData.subarray(offset, offset + length));
  if (ascii(0, 4) !== "RIFF" || ascii(8, 4) !== "WAVE") return null;

  let byteRate = 0;
  let dataBytes = 0;
  for (let offset = 12; offset + 8 <= wavData.byteLength; ) {
    const id = ascii(offset, 4);
    const size = view.getUint32(offset + 4, true);
    const dataOffset = offset + 8;
    if (dataOffset + size > wavData.byteLength) return null;
    if (id === "fmt " && size >= 12) {
      byteRate = view.getUint32(dataOffset + 8, true);
    } else if (id === "data") {
      dataBytes = size;
    }
    offset = dataOffset + size + (size % 2);
  }
  if (byteRate <= 0 || dataBytes <= 0) return null;
  return dataBytes / byteRate;
}

/**
 * Bound one inference from its own audio duration and this host's recent
 * successful decode speed. The 1x-real-time ceiling still cuts off a hung
 * server; the eight-second floor preserves fast failure for normal chunks.
 */
export function inferenceTimeoutMsForWav(
  wavData: Uint8Array,
  observedRtfs: readonly number[] = recentInferenceRtfs,
): number {
  const durationSeconds = wavDurationSeconds(wavData);
  if (!durationSeconds) return MIN_INFERENCE_TIMEOUT_MS;
  const validRtfs = observedRtfs.filter(
    (rtf) => Number.isFinite(rtf) && rtf > 0,
  );
  const measuredMargin =
    validRtfs.length > 0
      ? Math.max(...validRtfs) * OBSERVED_RTF_MULTIPLIER
      : COLD_INFERENCE_RTF_MARGIN;
  const rtfMargin = Math.max(
    COLD_INFERENCE_RTF_MARGIN,
    Math.min(MAX_INFERENCE_RTF_MARGIN, measuredMargin),
  );
  return Math.min(
    MAX_INFERENCE_TIMEOUT_MS,
    Math.max(
      MIN_INFERENCE_TIMEOUT_MS,
      Math.ceil(durationSeconds * rtfMargin * 1_000),
    ),
  );
}

function isInferenceTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

function recordSuccessfulInferenceRtf(
  wavData: Uint8Array,
  elapsedMs: number,
): void {
  const durationSeconds = wavDurationSeconds(wavData);
  if (!durationSeconds || elapsedMs <= 0) return;
  recentInferenceRtfs.push(elapsedMs / 1_000 / durationSeconds);
  if (recentInferenceRtfs.length > MAX_RECENT_INFERENCE_SAMPLES) {
    recentInferenceRtfs.shift();
  }
}

export interface WhisperServerTranscribeOptions {
  language?: string;
  prompt?: string;
  /** Optional request-specific cap, used by advisory work inside a larger deadline. */
  timeoutCeilingMs?: number;
  /** A timed-out advisory request must not retire a server healthy enough for primary work. */
  preserveServerOnTimeout?: boolean;
  /**
   * Request segment timestamps for the outro gate and pause paragraphs. This
   * switches the request to `response_format=verbose_json`; the default-on
   * outro gate therefore makes that the normal single-pass request shape.
   *
   * AIDEV-NOTE: verbose_json also carries per-word times. Do NOT use them —
   * measured on `2026-09-06T12-56-44-855Z-28f3916c` they interpolate straight
   * across silence (whisper claims speech through a window whose RMS is -60 dB).
   * Segment ends are the trustworthy field, to ~0.15 s.
   */
  onSegments?: (segments: TranscriptSegment[]) => void;
}

/** Parsed `segments[]` from a `verbose_json` inference response. */
function parseVerboseSegments(payload: unknown): TranscriptSegment[] {
  if (!payload || typeof payload !== "object") return [];
  const raw = (payload as { segments?: unknown }).segments;
  if (!Array.isArray(raw)) return [];
  const segments: TranscriptSegment[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const { text, start, end } = entry as {
      text?: unknown;
      start?: unknown;
      end?: unknown;
    };
    if (
      typeof text !== "string" ||
      typeof start !== "number" ||
      typeof end !== "number" ||
      !Number.isFinite(start) ||
      !Number.isFinite(end)
    ) {
      continue;
    }
    segments.push({ text, startS: start, endS: end });
  }
  return segments;
}

export async function transcribeViaServer(
  wavData: Uint8Array,
  port?: number,
  options?: WhisperServerTranscribeOptions,
): Promise<string> {
  activeTranscriptions++;
  try {
    return await whisperResidency.use(() => whisperLifecycleGate.use(() =>
      transcribeViaServerAttempt(wavData, port, true, options)
    ));
  } finally {
    if (--activeTranscriptions === 0) {
      if (pendingStop) { pendingStop = false; stopServer(); }
      for (const resolve of transcriptionDrainers.splice(0)) resolve();
    }
  }
}

function normalizeTranscriptionText(text: string): string {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ")
    .trim();
}

async function transcribeViaServerAttempt(
  wavData: Uint8Array,
  port: number | undefined,
  allowRetry: boolean,
  options?: WhisperServerTranscribeOptions,
): Promise<string> {
  const serverPort = port ?? (await ensureServer());

  const formData = new FormData();
  formData.append(
    "file",
    new Blob([wavData as BlobPart], { type: "audio/wav" }),
    "audio.wav",
  );
  formData.append(
    "response_format",
    options?.onSegments ? "verbose_json" : "json",
  );
  formData.append("temperature", "0.0");
  if (options?.language) {
    formData.append("language", options.language);
  }
  if (options?.prompt) {
    formData.append("prompt", options.prompt);
  }

  const controller = new AbortController();
  const scaledTimeoutMs =
    testHooks.inferenceTimeoutMs?.(wavData) ??
    inferenceTimeoutMsForWav(wavData);
  const timeoutMs = Math.min(
    scaledTimeoutMs,
    options?.timeoutCeilingMs && options.timeoutCeilingMs > 0
      ? options.timeoutCeilingMs
      : scaledTimeoutMs,
  );
  const attemptStartedAt = Date.now();
  const timer = setTimeout(() => {
    const error = new Error(
      `whisper-server inference timeout after ${timeoutMs}ms`,
    );
    error.name = "TimeoutError";
    controller.abort(error);
  }, timeoutMs);
  try {
    let resp: Response;
    try {
      resp = await fetch(`http://127.0.0.1:${serverPort}/inference`, {
        method: "POST",
        body: formData,
        signal: controller.signal,
      });
    } catch (err) {
      // The request exceeded its audio/host-specific bound. That says nothing
      // about server health: killing a process that just served adjacent
      // chunks turns one oversized request into a needless model restart.
      if (controller.signal.aborted || isInferenceTimeout(err)) {
        if (options?.preserveServerOnTimeout) {
          throw controller.signal.reason ?? err;
        }
        // An adopted server is never killed, so it is still running the
        // aborted decode: a retry re-adopts the same busy process and spends
        // a second full timeout before the whisper-cli fallback. The skip is
        // for that server only; `serverPort` is the port this attempt hit
        // (explicit or from ensureServer), so another port keeps its retry.
        const timedOutOnAdoptedServer =
          serverState?.adopted === true && serverState.port === serverPort;
        if (allowRetry && !timedOutOnAdoptedServer) {
          await markServerUnhealthy();
          const retryPort = await ensureServer(port);
          return transcribeViaServerAttempt(wavData, retryPort, false, options);
        }
        throw controller.signal.reason ?? err;
      }
      if (allowRetry) {
        await markServerUnhealthy();
        const retryPort = await ensureServer(port);
        return transcribeViaServerAttempt(wavData, retryPort, false, options);
      }
      throw err;
    }

    if (!resp.ok) {
      if (allowRetry && resp.status >= 500) {
        await markServerUnhealthy();
        const retryPort = await ensureServer(port);
        return transcribeViaServerAttempt(wavData, retryPort, false, options);
      }
      throw new Error(
        `whisper-server inference failed: ${resp.status} ${resp.statusText}`,
      );
    }

    const result = (await resp.json()) as { text?: string; error?: string };
    if (result.error) {
      throw new Error(`whisper-server inference error: ${result.error}`);
    }
    // Segments are advisory: a response without them still transcribes, the
    // pause-paragraph stage just gets nothing to judge and leaves the text alone.
    options?.onSegments?.(parseVerboseSegments(result));
    recordSuccessfulInferenceRtf(wavData, Date.now() - attemptStartedAt);
    return normalizeTranscriptionText(result.text || "");
  } finally {
    clearTimeout(timer);
  }
}

async function markServerUnhealthy(): Promise<void> {
  if (!serverState) return;
  const unhealthyState = serverState;
  serverState = null;
  lastLaunchRecord = null;
  notifyWhisperModelStateChange();
  // An adopted server is not ours to terminate, however sick it looks: the
  // process that launched it owns its lifecycle. Drop our reference instead.
  if (unhealthyState.adopted || !unhealthyState.proc) return;
  await terminateFailedLaunch(unhealthyState.proc);
  clearWhisperServerOwnership(unhealthyState.port);
}

export function __resetWhisperServerStateForTests(
  state: WhisperServerState | null,
): void {
  whisperResidency.reset();
  serverState = state;
  launchPromises.clear();
  recentInferenceRtfs.length = 0;
}

/** Check if whisper-server binary is available (for feature detection). */
export function isServerAvailable(): boolean {
  return findServerBinary() !== null && findModel() !== null;
}

// Clean up on process exit
process.on("exit", () => stopServer(true));
process.on("SIGTERM", () => {
  stopServer(true);
});
process.on("SIGINT", () => {
  stopServer(true);
});
