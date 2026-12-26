import { dlopen, ptr } from "bun:ffi";
import { residencyBusy } from "./model-residency-busy";
import { reserveVoiceMaintenance } from "./session-booking";
import { withFreshAsyncVoiceAdmission, UpdateBusyError, VoiceAdmissionCancelledError } from "./update-gate-admission";
import { readInstallerGateState } from "./update-gate-storage";
import { asPresenceMaintenance, ModelResidency, modelIdlePolicy, modelIdleSeconds } from "./model-residency";
import { accessSync, closeSync, constants, openSync, readSync, statSync } from "fs";
import { join } from "node:path";
import { POLISH_OWNER_RETRIES } from "./presence-residency";

import { processingEnv } from "./processing-settings";
import { resolveBinary } from "./resolve-binary";
import { appendControlLayerEvent } from "./control-layer-journal";
import {
  DEFAULT_POLISH_ENDPOINT,
  DEFAULT_POLISH_MODEL,
  getSTTPolishEndpoint,
  getSTTPolishMode,
  isSTTPolishWarmupEnabled,
  polishFailureKind,
  polishWarmupMessages,
  requestPolishWarmupOverHttp,
  type STTPolishEnv,
  type STTPolishFailureKind,
} from "./stt-polish";

type ManagedPolishProcess = {
  pid: number;
  kill?: (signal?: NodeJS.Signals) => void;
  exited?: Promise<number>;
  stderr?: ReadableStream<Uint8Array> | null;
};

type StderrTail = {
  text: string;
  copyAhead: boolean;
};

type SpawnPolishProcess = (
  args: string[],
  options: {
    stdout: "pipe";
    stderr: "pipe";
    env: Record<string, string>;
  },
) => ManagedPolishProcess;

export type STTPolishServerStatus =
  | { status: "disabled" | "external" | "missing-binary" | "timeout" | "stopped" }
  | { status: "launch-failed"; error: string }
  | { status: "already-ready" | "ready" | "starting"; pid?: number };

export interface EnsureSTTPolishServerOptions {
  /**
   * Is this process the machine's resident stack? An isolated harness must never
   * reap the live polish server (see the note on the reaper). Defaults to the
   * socket-override check; tests inject it so they are not at the mercy of the
   * preload's own isolation.
   */
  isResidentStack?: () => boolean;
  env?: STTPolishEnv;
  forceRestart?: boolean;
  isProcessAlive?: (pid: number) => boolean;
  stopExitTimeoutMs?: number;
  ownerWatchIntervalMs?: number;
  findBinary?: () => string | null;
  findPortOwnerPids?: () => number[];
  findStalePortOwnerPids?: () => number[];
  killProcess?: (pid: number, signal?: NodeJS.Signals) => void;
  isEndpointReady?: (endpoint: string) => Promise<boolean>;
  spawn?: SpawnPolishProcess;
  appendEvent?: (
    type: string,
    payload: Record<string, unknown>,
    options?: { topic?: string; seat?: string | null },
  ) => void;
  sleep?: (ms: number) => Promise<void>;
  startupTimeoutMs?: number;
  log?: (message: string) => void;
  /** Presence only: false on a fresh return, which may watch an owner it already gave up on. */
  presenceRetry?: boolean;
  /** Presence only: an owner watch it starts ends after this many checks. A take or Settings lifts the limit. */
  ownerWatchChecks?: number;
  /** Does this mlx_lm.server accept the prompt-cache caps? Tests inject it; default reads `--help`, for a stock launch only. */
  probeCacheCaps?: (binary: string) => Promise<boolean | { size: boolean; bytes: boolean }>;
}

const DEFAULT_POLISH_HOST = "127.0.0.1";
import { isDefaultVoiceBarSocketPath } from "./paths";

const DEFAULT_POLISH_PORT = 8080;
const DEFAULT_STARTUP_TIMEOUT_MS = 120_000;

// A copy-ahead server exited without being asked to, or two starts in a row passed the limit:
// stock launches only, until this daemon restarts.
let copyAheadCrashed = false;
let copyAheadSlowStarts = 0;
// Children this daemon signalled: a stop, a start past its limit, a forced restart. Their exit is no crash.
const signalledPolishProcesses = new WeakSet<ManagedPolishProcess>();

// On by default. The launcher itself runs the stock server on any version pair it does not list.
// Any set value that is not a yes is a no, so a mistyped off switch still works.
// Use the console script's own interpreter. A different python on PATH may
// have a completely different MLX installation. Keep the script in argv for ps.
function polishCommand(binary: string, env: STTPolishEnv, log: (message: string) => void): string[] {
  if (copyAheadCrashed || !/^(|1|true|yes|on)$/i.test(env.VOICELAYER_STT_POLISH_COPY_AHEAD?.trim() ?? "")) return [binary];
  try {
    const launcher = join(import.meta.dir, "polish_copy_ahead.py");
    accessSync(launcher, constants.R_OK);
    const fd = openSync(binary, "r");
    try {
      const header = Buffer.alloc(512);
      readSync(fd, header);
      const python = /^#!(\/[^\s]*\/python[\d.]*)\r?\n/.exec(header.toString())?.[1];
      if (python && isExecutableFile(python)) return [python, "-B", launcher, binary];
    } finally {
      closeSync(fd);
    }
  } catch { /* Missing launcher or unreadable script. Keep stock startup. */ }
  log("[voicelayer-polish] copy-ahead unavailable, using stock launcher");
  return [binary];
}

/**
 * c8-M2 (round 2): what actually bounds the polish server's memory.
 *
 * Read in the installed mlx_lm 0.31.3 (server.py, models/cache.py): our polish requests carry `seed`,
 * so `_is_batchable` is false and they run through `_serve_single`, whose `LRUPromptCache` is built with
 * `prompt_cache_size` only (`max_bytes` stays 1 << 63). `--prompt-cache-bytes` is applied solely on the
 * batched path. So on our path the server enforces an entry count and never a byte count.
 *
 * We therefore (1) keep ONE cached sequence: the next request still reuses the shared system-prompt
 * prefix (fetch_nearest_cache trims the longer cached sequence), and (2) enforce the byte budget
 * ourselves: shortly after each polish the managed server's physical footprint is measured, and once it has grown
 * more than POLISH_CACHE_GROWTH_BUDGET_BYTES past its first post-launch sample, or the server's own logged
 * cache size exceeds the budget, the server is restarted when idle.
 * One entry can still be large (a long take's prompt plus output), which is what (2) bounds.
 */
export const POLISH_PROMPT_CACHE_ENTRIES = 1;
export const POLISH_PROMPT_CACHE_BYTES = 768 * 1024 * 1024; // passed for batched use; inert on our path
export const POLISH_CACHE_GROWTH_BUDGET_BYTES = 768 * 1024 * 1024;
type CacheCapSupport = { size: boolean; bytes: boolean };
const cacheCapSupport = new Map<string, Promise<CacheCapSupport>>();

// Older mlx_lm builds reject unknown flags and would never start, so ask the binary before a stock launch.
// That takes over a second. The copy-ahead launcher looks into the installed package itself instead.
async function binarySupportsCacheCaps(binary: string): Promise<CacheCapSupport> {
  try {
    const proc = Bun.spawn([binary, "--help"], { stdout: "pipe", stderr: "pipe", env: process.env });
    const timer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} }, 15_000);
    const [out] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    clearTimeout(timer);
    return { size: out.includes("--prompt-cache-size"), bytes: out.includes("--prompt-cache-bytes") };
  } catch {
    return { size: false, bytes: false };
  }
}

/** The cache arguments for a binary with the given flag support. Exported for the real-server test. */
export function polishCacheArgs(support: CacheCapSupport): string[] {
  return [
    ...(support.size ? ["--prompt-cache-size", String(POLISH_PROMPT_CACHE_ENTRIES)] : []),
    ...(support.bytes ? ["--prompt-cache-bytes", String(POLISH_PROMPT_CACHE_BYTES)] : []),
  ];
}

async function polishCacheCapArgs(binary: string, options: EnsureSTTPolishServerOptions): Promise<string[]> {
  let support: Promise<CacheCapSupport>;
  if (options.probeCacheCaps) {
    support = options.probeCacheCaps(binary).then(value => typeof value === "boolean" ? { size: value, bytes: value } : value);
  } else {
    // A package update writes the script anew: ask again then.
    let key = binary;
    try { key += `:${statSync(binary).ctimeMs}`; } catch { /* The question itself fails too. */ }
    support = cacheCapSupport.get(key) ?? binarySupportsCacheCaps(binary);
    cacheCapSupport.set(key, support);
  }
  return polishCacheArgs(await support);
}

/** Byte budget decision, shared by the daemon and the real-server test. */
export function polishCacheResetNeeded(baselineRssMb: number, rssMb: number): boolean {
  return (rssMb - baselineRssMb) * 1024 * 1024 > POLISH_CACHE_GROWTH_BUDGET_BYTES;
}

let polishBaseline: { pid: number; rssMb: number } | null = null;
let awaitingModelLoad = false;
let launchProbe: AbortController | null = null;
// Object identities distinguish a joined launch from a later health check,
// including a replacement which happened to get the same PID.
let primed: { proc: ManagedPolishProcess; probe: AbortController; ready: STTPolishServerStatus } | null = null;
let polishRssProbe: (pid: number) => Promise<number | null> = async pid => processFootprintMb(pid);
/** Tests only. */
export function setPolishRssProbeForTests(probe: ((pid: number) => Promise<number | null>) | null): void {
  polishRssProbe = probe ?? (async pid => processFootprintMb(pid));
}

export type PolishMemoryCheck =
  | { action: "none"; reason: "not-running" | "unmeasured" | "within-budget"; rss_mb?: number; baseline_rss_mb?: number }
  | { action: "owed"; rss_mb: number; baseline_rss_mb: number; logged_cache_gb: number | null };

/**
 * c8-M2 round 3 (RM-memory-r2 R2-1): the budget restart is a small state machine, so a decision taken while
 * a take is still transcribing is never forgotten:
 *
 *   ok --over budget--> owed --voice idle, no polish user--> restarting --stopped and relaunched--> ok
 *
 * `owed` is bound to the server process it was measured on (a server that went away for another reason
 * clears it). It is retried on a short timer until the voice path is idle and no polish request holds the
 * server, then runs exactly once. A polish request that arrives while `restarting` waits for the fresh server;
 * the caller's polish deadline (stt-polish.ts) bounds that wait and delivers the take unpolished at expiry,
 * so text is never lost.
 */
type BudgetState =
  | { state: "ok" }
  | { state: "owed"; pid: number; rssMb: number; baselineMb: number }
  | { state: "restarting"; done: Promise<void> };
let budget: BudgetState = { state: "ok" };
let budgetTimer: ReturnType<typeof setTimeout> | undefined;
let budgetPollMs = 1_000;
let lastEnsureOptions: EnsureSTTPolishServerOptions = {};
/** Tests only. */
export function setPolishBudgetPollMsForTests(ms: number | null): void { budgetPollMs = ms ?? 1_000; }
export function polishBudgetState(): BudgetState["state"] { return budget.state; }

/**
 * The server hands its spare memory back before it replies, but macOS counts those pages for about 20 ms
 * more. A look right after the reply therefore reads memory that is already free. Wait well past that.
 */
export const POLISH_MEMORY_SETTLE_MS = 250;
let settleMs = POLISH_MEMORY_SETTLE_MS;
let settleTimer: ReturnType<typeof setTimeout> | undefined;
/** Tests only. */
export function setPolishMemorySettleMsForTests(ms: number | null): void { settleMs = ms ?? POLISH_MEMORY_SETTLE_MS; }

/** One look after the last request. Working memory of a running one is not growth; its own end looks again. */
function checkPolishMemoryOnceSettled(): void {
  clearTimeout(settleTimer);
  settleTimer = setTimeout(() => {
    if (!polishResidency.inUse) void checkPolishMemoryAfterRequest().catch(() => {});
  }, settleMs);
  settleTimer.unref?.();
}

/** Measure now; over budget makes a restart owed (it runs at idle, see above). */
export async function checkPolishMemoryAfterRequest(): Promise<PolishMemoryCheck> {
  const proc = polishProcess;
  if (!proc) return { action: "none", reason: "not-running" };
  // Failed requests also run this check. Require a successful generation or
  // this child's cache report before the post-use minimum can include a sample.
  if (awaitingModelLoad && !lastPolishCache) return { action: "none", reason: "unmeasured" };
  const rss = await polishRssProbe(proc.pid);
  if (rss === null || polishProcess !== proc) return { action: "none", reason: "unmeasured" };
  // Baseline: the smallest post-use footprint of this process (model plus at most one small entry). A large
  // first take cannot hide behind itself for long: the server's own logged cache size is checked every time,
  // and the warm-up request at the next take's start logs the previous take's entry.
  if (!polishBaseline || polishBaseline.pid !== proc.pid || rss < polishBaseline.rssMb) polishBaseline = { pid: proc.pid, rssMb: rss };
  const baseline = polishBaseline.rssMb;
  const loggedGb = lastPolishCache?.gb ?? null;
  const over = polishCacheResetNeeded(baseline, rss) || (loggedGb ?? 0) * 1e9 > POLISH_CACHE_GROWTH_BUDGET_BYTES;
  if (!over) return { action: "none", reason: "within-budget", rss_mb: rss, baseline_rss_mb: baseline };
  if (budget.state === "ok") {
    budget = { state: "owed", pid: proc.pid, rssMb: rss, baselineMb: baseline };
    console.error(`[voicelayer] ${JSON.stringify({ event: "polish_cache_restart_owed", rss_mb: rss, baseline_rss_mb: baseline,
      logged_cache_gb: loggedGb, budget_bytes: POLISH_CACHE_GROWTH_BUDGET_BYTES })}`);
  }
  void runOwedPolishRestart();
  return { action: "owed", rss_mb: rss, baseline_rss_mb: baseline, logged_cache_gb: loggedGb };
}

function armBudgetTimer(): void {
  if (budgetTimer) return;
  budgetTimer = setTimeout(() => { budgetTimer = undefined; void runOwedPolishRestart(); }, budgetPollMs);
  budgetTimer.unref?.();
}

/** Runs an owed restart if the server is idle now; otherwise re-arms. Exactly one restart per owed state. */
async function runOwedPolishRestart(): Promise<void> {
  const owed = budget;
  if (owed.state !== "owed") return;
  if (polishProcess?.pid !== owed.pid) { budget = { state: "ok" }; return; } // that server is gone already
  if (polishResidency.inUse || polishLaunch || stoppingPolishProcess) { armBudgetTimer(); return; }
  const release = reserveVoiceMaintenance(residencyBusy);
  if (!release) { armBudgetTimer(); return; }
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  budget = { state: "restarting", done };
  const generationBefore = polishGeneration;
  let next: BudgetState = { state: "ok" };
  try {
    try { await stopSTTPolishServerAndWait(); }
    catch {
      console.error('[voicelayer] {"event":"polish_cache_restart","outcome":"unload-unconfirmed"}');
      next = { state: "owed", pid: owed.pid, rssMb: owed.rssMb, baselineMb: owed.baselineMb };
      return;
    } finally { release(); }
    polishBaseline = null;
    lastPolishCache = null;
    publishSTTPolishServerStatus({ status: "stopped" });
    console.error(`[voicelayer] ${JSON.stringify({ event: "polish_cache_restart", outcome: "stopped",
      rss_mb: owed.rssMb, baseline_rss_mb: owed.baselineMb, bytes_freed: owed.rssMb * 1024 * 1024 })}`);
    // RM-memory-r3 R3-2: our stop bumps the generation once. Any other stop (polish turned Off, shutdown)
    // or a current setting of Off supersedes this restart: the server stays down.
    if (polishGeneration !== generationBefore + 1 || !polishEnabledProbe()) {
      console.error('[voicelayer] {"event":"polish_cache_restart","outcome":"relaunch-abandoned"}');
      return;
    }
    try {
      const status = await ensureSTTPolishServer(lastEnsureOptions);
      console.error(`[voicelayer] ${JSON.stringify({ event: "polish_cache_restart", outcome: "relaunched", status: status.status })}`);
    } catch {
      console.error('[voicelayer] {"event":"polish_cache_restart","outcome":"relaunch-failed"}');
    }
  } finally {
    // RM-memory-r3 R3-3: every exit settles the promise waiters hold, then re-arms an owed restart if any.
    if (budget.state === "restarting" && budget.done === done) budget = next;
    finish();
    if (budget.state === "owed") armBudgetTimer();
  }
}

/** Current settings, read fresh (never the saved launch snapshot). Tests replace it. */
let polishEnabledProbe: () => boolean = () => getSTTPolishMode(processingEnv()) !== "off";
export function setPolishEnabledProbeForTests(probe: (() => boolean) | null): void {
  polishEnabledProbe = probe ?? (() => getSTTPolishMode(processingEnv()) !== "off");
}

/**
 * Measure the loaded model and the probe's single cache entry before admitting user requests.
 * Without a measurement the post-use minimum stays the fallback.
 */
async function settlePolishBaseline(proc: ManagedPolishProcess, options: EnsureSTTPolishServerOptions, env: STTPolishEnv): Promise<AbortController | undefined> {
  if (awaitingModelLoad) {
    // A waiting take can fill the cache and confirm load itself.
    if (queuedPolishDeadline > performance.now()) return;
    // /v1/models lists downloads while MLX loads weights on another thread. Even two
    // identical samples can precede loading. Require one synthetic token from this
    // child first, without re-entering the manager or sending any dictation.
    const probe = new AbortController();
    launchProbe = probe;
    try { await requestPolishWarmupOverHttp(DEFAULT_POLISH_ENDPOINT, env, 10_000, probe.signal); }
    catch (error) {
      const reason = probe.signal.aborted ? "cancelled" : polishFailureKind(error);
      (options.log ?? console.error)(`[voicelayer] ${JSON.stringify({ event: "polish_baseline_probe_failed", reason })}`);
      return;
    }
    finally { if (launchProbe === probe) launchProbe = null; }
    if (probe.signal.aborted || polishProcess !== proc || stoppingPolishProcess === proc) return;
    awaitingModelLoad = false;
    const sample = await polishRssProbe(proc.pid);
    if (sample !== null && polishProcess === proc && stoppingPolishProcess !== proc) {
      polishBaseline = { pid: proc.pid, rssMb: sample };
    }
    return probe;
  }
  // Escape hatch only: estimate readiness from two similar samples, as before the probe.
  let previous: number | null = null;
  let highest = 0;
  for (let i = 0; i < 40; i++) {
    const sample = await polishRssProbe(proc.pid);
    if (sample === null || polishProcess !== proc || stoppingPolishProcess === proc) return;
    highest = Math.max(highest, sample);
    if (previous !== null && Math.abs(sample - previous) <= 32) { polishBaseline = { pid: proc.pid, rssMb: sample }; return; }
    previous = sample;
    await (options.sleep ?? Bun.sleep)(250);
  }
  // RM-memory-r4 R4-1: readings that never agree must not leave the first request to become its own baseline.
  // No user request has been admitted yet, so use the highest pre-request reading.
  if (polishProcess === proc) polishBaseline = { pid: proc.pid, rssMb: highest };
  return undefined;
}

/** Last `Prompt Cache: N sequences, X GB` line the server logged; sizes only, never prompt text. */
let lastPolishCache: { sequences: number; gb: number } | null = null;
let polishCacheLinePending = "";
export function lastPolishPromptCache(): { sequences: number; gb: number } | null { return lastPolishCache; }
/** Complete lines only: a `Prompt Cache` line split across two pipe reads is read whole. */
function notePolishCacheLine(text: string): void {
  const lines = (polishCacheLinePending + text).split(/\r?\n/u);
  polishCacheLinePending = (lines.pop() ?? "").slice(-512);
  for (const line of lines) {
    const match = /Prompt Cache: (\d+) sequences, ([\d.]+) GB/u.exec(line);
    if (match) lastPolishCache = { sequences: Number(match[1]), gb: Number(match[2]) };
  }
}

/**
 * Physical footprint in MiB (proc_pid_rusage RUSAGE_INFO_V2 ri_phys_footprint, offset 72). On Apple
 * Silicon MLX keeps its KV caches in Metal buffers that RSS does not show: measured 2026-11-12 on the
 * installed server, the logged prompt cache reached 7.56 GB while `ps` RSS stayed near 2.4 GB. The
 * footprint counts them. Falls back to `ps` RSS only where the call is unavailable.
 */
const libproc = (() => {
  if (process.platform !== "darwin") return null;
  try {
    return dlopen("/usr/lib/libSystem.B.dylib", { proc_pid_rusage: { args: ["i32", "i32", "ptr"], returns: "i32" } });
  } catch { return null; }
})();
function processFootprintMb(pid: number | null | undefined): number | null {
  if (!pid) return null;
  if (libproc) {
    const buf = new Uint8Array(512);
    if (libproc.symbols.proc_pid_rusage(pid, 2, ptr(buf)) === 0) {
      const bytes = new DataView(buf.buffer).getBigUint64(72, true);
      if (bytes > 0n) return Math.round(Number(bytes) / (1024 * 1024));
    }
    return null;
  }
  try {
    const result = Bun.spawnSync(["ps", "-o", "rss=", "-p", String(pid)], { stdout: "pipe", stderr: "pipe", env: process.env });
    const kb = Number(result.stdout.toString().trim());
    return Number.isFinite(kb) && kb > 0 ? Math.round(kb / 1024) : null;
  } catch { return null; }
}
export { processFootprintMb };

export type PolishPressureRelease =
  | { released: true; cache: { sequences: number; gb: number } | null; rss_mb: number | null }
  | { released: false; reason: "not-running" | "voice-busy" | "unload-unconfirmed" };

/**
 * c8-M2: memory pressure releases the polish server (its prompt cache and model) first. It is
 * relaunched on the next polish (withSTTPolishServer loads on demand). Never while a voice
 * operation runs: a pressure event is dropped then, not deferred into a dictation.
 */
export async function releaseSTTPolishServerForMemoryPressure(): Promise<PolishPressureRelease> {
  const proc = polishProcess;
  if (!sttPolishServerResident()) return { released: false, reason: "not-running" };
  const release = reserveVoiceMaintenance(residencyBusy);
  if (!release) return { released: false, reason: "voice-busy" };
  try {
    const cache = lastPolishCache;
    const rss = processFootprintMb(proc?.pid);
    try { await stopSTTPolishServerAndWait(); }
    catch { return { released: false, reason: "unload-unconfirmed" }; }
    lastPolishCache = null;
    publishSTTPolishServerStatus({ status: "stopped" });
    return { released: true, cache, rss_mb: rss };
  } finally { release(); }
}

let polishProcess: ManagedPolishProcess | null = null;
let stoppingPolishProcess: ManagedPolishProcess | null = null;
let polishLaunch: Promise<STTPolishServerStatus> | null = null;
let queuedPolishDeadline = 0;
let idleEnv: STTPolishEnv | undefined;
const polishResidency = new ModelResidency(async () => {
  if (!polishProcess) return;
  const release = reserveVoiceMaintenance(residencyBusy);
  if (!release) return false;
  try {
    await stopSTTPolishServerAndWait();
    publishSTTPolishServerStatus({ status: "stopped" });
    return true;
  } finally { release(); }
}, () => modelIdleSeconds(idleEnv), residencyBusy, () => modelIdlePolicy(idleEnv).unload_when_idle);

export function withSTTPolishServer<T>(work: (confirmGeneration: () => void, joinedProbe?: AbortSignal) => Promise<T>, options: EnsureSTTPolishServerOptions & {
  loadOnDemand?: boolean;
  /** Monotonic deadline for a take, absent for warm-up and maintenance. */
  polishDeadline?: number;
} = {}): Promise<T> {
  idleEnv = options.env;
  lastEnsureOptions = options;
  return (async () => {
    // A budget restart in progress: wait for the fresh server rather than the dying one. The caller's polish
    // deadline bounds this wait (the take is then delivered unpolished, never lost).
    if (budget.state === "restarting") await budget.done.catch(() => {});
  })().then(() => polishResidency.use(async () => {
    let joined: STTPolishServerStatus | undefined;
    if (options.loadOnDemand !== false && (!polishProcess || polishLaunch || stoppingPolishProcess)) {
      try { joined = await ensureSTTPolishServerReserved(options, options.polishDeadline); }
      catch (error: unknown) { console.error("[voicelayer] Lazy polish launch failed:", error); }
    }
    // Only a validated generation from the child serving this use proves load.
    // A late response must never confirm a replacement, even with PID reuse.
    const proc = polishProcess;
    return work(() => {
      if (proc && polishProcess === proc && stoppingPolishProcess !== proc &&
          (options.polishDeadline === undefined || performance.now() < options.polishDeadline)) {
        awaitingModelLoad = false;
      }
    }, primed && primed.ready === joined && primed.proc === proc && stoppingPolishProcess !== proc
      ? primed.probe.signal : undefined);
  })).finally(() => {
    // c8-M2: the byte budget the server itself does not enforce on our path (owed until idle, see above).
    checkPolishMemoryOnceSettled();
  });
}

const reapedOwnerPids = new Set<number>();
type OwnerWatch = { pid: number; timer?: ReturnType<typeof setTimeout>; checksLeft?: number };
let ownerWatch: OwnerWatch | null = null;
/** The owner whose presence-limited watch ran out during this return; a fresh return clears it. */
let presenceWatchSpent: number | null = null;
/** Set when the daemon begins to quit; no path spawns a polish child after that. */
let shuttingDown = false;
/**
 * Bumped by every stop. A launch captures it at start and re-checks it after
 * each await: a stale launch spawns nothing more, terminates what it spawned,
 * and its result is never published (P1 #146 round 2, Polish off mid-load).
 */
let polishGeneration = 0;
const POLISH_STOP_EXIT_TIMEOUT_MS = 1_500;
const polishStatusListeners = new Set<(status: STTPolishServerStatus) => void>();

export function onSTTPolishServerStatus(
  listener: (status: STTPolishServerStatus) => void,
): () => void {
  polishStatusListeners.add(listener);
  return () => polishStatusListeners.delete(listener);
}

function publishSTTPolishServerStatus(
  status: STTPolishServerStatus,
): STTPolishServerStatus {
  for (const listener of polishStatusListeners) listener(status);
  return status;
}

function cancelSTTPolishLaunch(): void {
  polishGeneration++;
  presenceStart = null;
  primed?.probe.abort();
  primed = null;
  launchProbe?.abort();
  launchProbe = null;
  if (ownerWatch?.timer) clearTimeout(ownerWatch.timer);
  ownerWatch = null;
  polishLaunch = null;
}

function resetSTTPolishServerManager(retainReapedOwners: boolean): void {
  cancelSTTPolishLaunch();
  if (polishProcess) {
    stoppingPolishProcess = polishProcess;
    terminatePolishProcess(polishProcess);
  }
  if (!retainReapedOwners) {
    reapedOwnerPids.clear();
    polishProcess = null;
    stoppingPolishProcess = null;
  }
}

export function resetSTTPolishServerManagerForTests(): void {
  polishResidency.reset();
  shuttingDown = false;
  copyAheadCrashed = false;
  copyAheadSlowStarts = 0;
  presenceWatchSpent = null;
  cacheCapSupport.clear();
  polishBaseline = null;
  awaitingModelLoad = false;
  budget = { state: "ok" };
  if (budgetTimer) clearTimeout(budgetTimer);
  budgetTimer = undefined;
  clearTimeout(settleTimer);
  lastEnsureOptions = {};
  lastPolishCache = null;
  polishCacheLinePending = "";
  resetSTTPolishServerManager(false);
}

// Include pre-spawn work in the park inventory, even during admission and binary discovery.
let presenceStart: object | null = null;
export function sttPolishServerResident(): boolean { return polishProcess !== null || presenceStart !== null; }

/** Done, owed after a refusal (retried soon), or owed because 8080 has an
 * owner that does not answer health yet (retried with backoff). */
export type PresencePolishWarm = boolean | "owner-unready";

/** Background only. Do not book voice or hold a model-use guard: F5 can join
 * the launch and park must be able to cancel it, even before a child exists.
 * The update gate is checked under a brief admission that ends before the
 * launch: a drain must not wait up to the 120 s startup timeout for a load
 * that holds no take. An update's quit stops the server with the daemon. */
export function warmSTTPolishForPresence(options: EnsureSTTPolishServerOptions = {}): Promise<PresencePolishWarm> {
  return asPresenceMaintenance(async () => {
    const start = {};
    presenceStart = start;
    if (!options.presenceRetry) presenceWatchSpent = null;
    // Let the caller start recognizer admission first, even on a cold boot.
    await Promise.resolve();
    if (presenceStart !== start) return true;
    try {
      const env = options.env ?? processingEnv();
      if (getSTTPolishMode(env) === "off" || !isSTTPolishWarmupEnabled(env) ||
          getSTTPolishEndpoint(env) !== DEFAULT_POLISH_ENDPOINT || modelIdlePolicy(env).unload_when_idle) return true;
      const gateOpen = () => {
        try { return readInstallerGateState().kind === "OPEN"; }
        catch { return false; }
      };
      // After an update the installer opens the gate once it has checked this daemon. Look every 100 ms, as the
      // recognizer does, instead of on the next 3 s tick. A park or a stop ends the wait.
      for (let i = 0; i < 1_200 && !gateOpen() && presenceStart === start; i++) await (options.sleep ?? Bun.sleep)(100);
      const admitted = await withFreshAsyncVoiceAdmission(() => {
        if (residencyBusy() || stoppingPolishProcess || budget.state === "restarting") return false;
        return gateOpen();
      }, { maxWaitMs: 0 });
      // A contended gate lock runs the check on a later turn. A park in between
      // bumped the generation, and this start must not capture the new one.
      if (presenceStart !== start) return true;
      if (!admitted) return false;
      const status = await ensureSTTPolishServerReserved({ ...options, env, forceRestart: false, ownerWatchChecks: POLISH_OWNER_RETRIES });
      return status.status === "starting" ? "owner-unready" : true;
    } catch (error) {
      if (error instanceof UpdateBusyError || error instanceof VoiceAdmissionCancelledError) return false;
      (options.log ?? console.error)('[voicelayer] {"event":"presence_polish_failed"}');
      return true;
    } finally {
      if (presenceStart === start) presenceStart = null;
    }
  });
}

export function stopSTTPolishServer(): void {
  resetSTTPolishServerManager(true);
}

/** Daemon quit: SIGTERM, this long, SIGKILL, this long again (600 ms in all). VoiceBar gives the daemon
 * 1.0 s after its own SIGTERM before SIGKILL, and the installer allows 5 s for both participants to exit. */
export const POLISH_SHUTDOWN_STEP_MS = 300;

/**
 * Stop the child this daemon spawned and wait for its exit, even mid-launch.
 * Never touches an adopted or foreign owner, and nothing starts a child after
 * this. False when the exit could not be confirmed (logged only).
 */
export async function stopSTTPolishServerForShutdown(options: EnsureSTTPolishServerOptions = {}): Promise<boolean> {
  shuttingDown = true;
  const children = [...new Set([polishProcess, stoppingPolishProcess])].filter((proc): proc is ManagedPolishProcess => proc !== null);
  cancelSTTPolishLaunch();
  let confirmed = true;
  for (const proc of children) {
    stoppingPolishProcess = proc;
    let exited = false;
    try {
      proc.kill?.("SIGTERM");
      exited = await escalatePolishProcessExit(proc, options.stopExitTimeoutMs ?? POLISH_SHUTDOWN_STEP_MS, options);
    } catch { exited = false; }
    if (!exited) { confirmed = false; continue; }
    if (polishProcess === proc) polishProcess = null;
    if (stoppingPolishProcess === proc) stoppingPolishProcess = null;
  }
  if (!confirmed) (options.log ?? console.error)('[voicelayer] {"event":"polish_shutdown_unconfirmed"}');
  return confirmed;
}

/**
 * Stop the polish server this process launched and WAIT for it to exit
 * (SIGKILL after a timeout), so a following "on" never finds the dying server
 * still answering and reports it ready. Cancels any in-flight launch.
 */
export async function stopSTTPolishServerAndWait(): Promise<void> {
  const proc = polishProcess;
  cancelSTTPolishLaunch();
  if (!proc) return;
  stoppingPolishProcess = proc;
  proc.kill?.("SIGTERM");
  if (!(await escalatePolishProcessExit(proc, POLISH_STOP_EXIT_TIMEOUT_MS))) {
    throw new Error(`Polish server unload unconfirmed (PID ${proc.pid})`);
  }
  if (polishProcess === proc) polishProcess = null;
  if (stoppingPolishProcess === proc) stoppingPolishProcess = null;
}

export function ensureSTTPolishServer(options: EnsureSTTPolishServerOptions = {}): Promise<STTPolishServerStatus> {
  idleEnv = options.env;
  return polishResidency.use(() => ensureSTTPolishServerReserved(options));
}

async function ensureSTTPolishServerReserved(options: EnsureSTTPolishServerOptions, takeDeadline = 0): Promise<STTPolishServerStatus> {
  const env = options.env ?? processingEnv();
  const endpoint = getSTTPolishEndpoint(env);
  if (getSTTPolishMode(env) === "off") {
    if (ownerWatch?.timer) clearTimeout(ownerWatch.timer);
    ownerWatch = null;
    return publishSTTPolishServerStatus({ status: "disabled" });
  }
  if (endpoint !== DEFAULT_POLISH_ENDPOINT) {
    if (ownerWatch?.timer) clearTimeout(ownerWatch.timer);
    ownerWatch = null;
    return publishSTTPolishServerStatus({ status: "external" });
  }
  if (stoppingPolishProcess) {
    return publishSTTPolishServerStatus({ status: "launch-failed",
      error: `Polish server unload unconfirmed (PID ${stoppingPolishProcess.pid})` });
  }

  // The daemon is quitting: nothing starts a child again.
  if (shuttingDown) return { status: "disabled" };
  const generation = polishGeneration;
  if (polishLaunch) {
    queuedPolishDeadline = Math.max(queuedPolishDeadline, takeDeadline);
    return polishLaunch;
  }
  // Share the initial health check too: two independent checks can finish
  // on opposite sides of a launch, or even outlive a failed launch.
  queuedPolishDeadline = takeDeadline;
  const tracked = findOrStartPolishServer(endpoint, options, generation, env).finally(() => {
    if (polishLaunch === tracked) polishLaunch = null;
  });
  polishLaunch = tracked;
  return tracked.then(status => generation === polishGeneration ? publishSTTPolishServerStatus(status) : status);
}

async function findOrStartPolishServer(
  endpoint: string, options: EnsureSTTPolishServerOptions, generation: number, env: STTPolishEnv,
): Promise<STTPolishServerStatus> {
  const ready = await isReady(endpoint, options);
  if (generation !== polishGeneration) return { status: "disabled" };
  // Explicit user recovery reaps only an unready filtered MLX owner.
  if (ready) {
    if (ownerWatch?.timer) clearTimeout(ownerWatch.timer);
    ownerWatch = null;
    return { status: "already-ready", pid: polishProcess?.pid };
  }

  // A slow health probe is not proof of death. Preserve an existing owner,
  // including a managed child still loading before it binds the port.
  if (!options.forceRestart) {
    const pid = existingPolishOwner(options);
    if (pid) return watchPolishOwner(endpoint, pid, options, generation);
  }
  return startAndWaitForPolishServer(endpoint, options, generation, env);
}

export function recoverDefaultSTTPolishServerAfterFailure(
  env: STTPolishEnv = processingEnv(),
  options: Omit<EnsureSTTPolishServerOptions, "env" | "forceRestart"> & {
    failureKind?: STTPolishFailureKind;
  } = {},
): void {
  if (!options.failureKind || options.failureKind === "timeout" || options.failureKind === "endpoint-error") return;
  if (getSTTPolishMode(env) === "off") return;
  if (getSTTPolishEndpoint(env) !== DEFAULT_POLISH_ENDPOINT) return;
  void ensureSTTPolishServer({ ...options, env }).catch((error: unknown) => {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(
      `[voicelayer] STT polish server recovery failed: ${detail}`,
    );
    publishSTTPolishServerStatus({ status: "launch-failed", error: detail });
  });
}

async function startAndWaitForPolishServer(
  endpoint: string,
  options: EnsureSTTPolishServerOptions,
  generation: number,
  env: STTPolishEnv,
): Promise<STTPolishServerStatus> {
  const cancelled = () => generation !== polishGeneration;
  const appendEvent = options.appendEvent ?? appendControlLayerEvent;
  const log = options.log ?? console.error;
  const binary = options.findBinary
    ? options.findBinary()
    : findPolishServerBinary();

  if (!binary) {
    appendEvent(
      "transcription.polish_server_missing_binary",
      { endpoint },
      { topic: "voice.transcription" },
    );
    return { status: "missing-binary" };
  }

  if (options.forceRestart) await reapStaleDefaultPolishPortOwners(options, appendEvent);
  if (cancelled()) return { status: "disabled" };

  // Even an explicit restart must wait for the previous owner to exit.
  const existingPid = existingPolishOwner(options);
  if (existingPid) return watchPolishOwner(endpoint, existingPid, options, generation);

  const command = polishCommand(binary, env, log);
  const copyAhead = command.length > 1;
  const args = [
    ...command,
    "--model",
    DEFAULT_POLISH_MODEL,
    "--host",
    DEFAULT_POLISH_HOST,
    "--port",
    String(DEFAULT_POLISH_PORT),
    ...(copyAhead && !options.probeCacheCaps ? polishCacheArgs({ size: true, bytes: true }) : await polishCacheCapArgs(binary, options)),
  ];
  if (cancelled()) return { status: "disabled" };
  appendEvent(
    "transcription.polish_server_starting",
    {
      endpoint,
      model: DEFAULT_POLISH_MODEL,
      host: DEFAULT_POLISH_HOST,
      port: DEFAULT_POLISH_PORT,
      binary,
      timeout_ms: options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
    },
    { topic: "voice.transcription" },
  );
  log(
    `[voicelayer] Starting STT polish server on ${DEFAULT_POLISH_HOST}:${DEFAULT_POLISH_PORT} with model ${DEFAULT_POLISH_MODEL}`,
  );

  if (ownerWatch?.timer) clearTimeout(ownerWatch.timer);
  ownerWatch = null;
  if (shuttingDown) return { status: "disabled" };
  const proc = spawnPolishServer(args, options, copyAhead ? { VOICELAYER_STT_POLISH_WARMUP_MESSAGES: JSON.stringify(polishWarmupMessages(env)) } : {});
  polishProcess = proc;
  awaitingModelLoad = !/^(0|false|no|off)$/i.test(env.VOICELAYER_STT_POLISH_LOADED_BASELINE?.trim() ?? "");
  polishBaseline = null;
  lastPolishCache = null;
  polishCacheLinePending = "";
  // Retain custody until exit is observed, including after a startup timeout.
  let exited = false;
  void proc.exited?.then(
    () => {
      exited = true;
      if (copyAhead && polishProcess === proc && !signalledPolishProcesses.has(proc) && !shuttingDown) {
        copyAheadCrashed = true;
        log("[voicelayer-polish] copy-ahead server exited on its own, using stock launcher until VoiceLayer restarts");
      }
      if (primed?.proc === proc) { primed.probe.abort(); primed = null; }
      // A normal or unexpected exit is just as final as an explicit stop.
      // A late callback from a superseded child must not mark its successor stopped.
      if (polishProcess !== proc && stoppingPolishProcess !== proc) return;
      if (polishProcess === proc) polishProcess = null;
      if (stoppingPolishProcess === proc) stoppingPolishProcess = null;
      publishSTTPolishServerStatus({ status: "stopped" });
    },
    () => {},
  );
  const abandon = (): STTPolishServerStatus => {
    if (polishProcess === proc && stoppingPolishProcess !== proc) {
      stoppingPolishProcess = proc;
      terminatePolishProcess(proc);
    }
    return { status: "disabled" };
  };
  const stderrTail = drainPolishServerLogs(proc, log);

  const timeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  let readinessChecks = 0;
  while (Date.now() < deadline) {
    if (cancelled()) return abandon();
    if (exited) {
      // It never served a take, so today's launch gets its turn at once. That one cannot come back here.
      if (copyAhead && copyAheadCrashed) return startAndWaitForPolishServer(endpoint, { ...options, forceRestart: false }, generation, env);
      return { status: "launch-failed", error: stderrTail.text || "Polish server exited during startup" };
    }
    readinessChecks++;
    if (
      (await isReady(endpoint, options)) &&
      isSpawnedPolishProcessServingPort(proc, options)
    ) {
      if (cancelled() || polishProcess !== proc || getSTTPolishMode(env) === "off") return abandon();
      const probe = await settlePolishBaseline(proc, options, env);
      if (cancelled() || polishProcess !== proc || getSTTPolishMode(env) === "off") return abandon();
      appendEvent(
        "transcription.polish_server_ready",
        {
          endpoint,
          model: DEFAULT_POLISH_MODEL,
          host: DEFAULT_POLISH_HOST,
          port: DEFAULT_POLISH_PORT,
          binary,
          pid: proc.pid,
          readiness_checks: readinessChecks,
          copy_ahead: stderrTail.copyAhead,
          stderr_tail: stderrTail.text || null,
        },
        { topic: "voice.transcription" },
      );
      if (copyAhead) copyAheadSlowStarts = 0;
      const ready = { status: "ready", pid: proc.pid } as const;
      if (probe) primed = { proc, probe, ready };
      return ready;
    }
    await Promise.race([(options.sleep ?? Bun.sleep)(500), proc.exited ?? new Promise<never>(() => {})]);
  }
  if (cancelled()) return abandon();
  // Once can be a busy Mac. A server that never gets ready must not keep polish away for good.
  if (copyAhead && !copyAheadCrashed && ++copyAheadSlowStarts >= 2) {
    copyAheadCrashed = true;
    log("[voicelayer-polish] copy-ahead server not ready in time twice in a row, using stock launcher until VoiceLayer restarts");
  }

  appendEvent(
    "transcription.polish_server_timeout",
    {
      endpoint,
      model: DEFAULT_POLISH_MODEL,
      host: DEFAULT_POLISH_HOST,
      port: DEFAULT_POLISH_PORT,
      binary,
      pid: proc.pid,
      readiness_checks: readinessChecks,
      stderr_tail: stderrTail.text || null,
      timeout_ms: timeoutMs,
    },
    { topic: "voice.transcription" },
  );
  terminatePolishProcess(proc);
  await escalatePolishProcessExit(proc, options.stopExitTimeoutMs ?? POLISH_STOP_EXIT_TIMEOUT_MS, options);
  return { status: "timeout" };
}

async function reapStaleDefaultPolishPortOwners(
  options: EnsureSTTPolishServerOptions,
  appendEvent: NonNullable<EnsureSTTPolishServerOptions["appendEvent"]>,
): Promise<void> {
  // AIDEV-NOTE: An isolated harness must never reap the machine's live polish server.
  //
  // `corpus-replay-verify.ts` isolates sockets, roots and the whisper port, but the
  // polish port is shared. So a harness daemon ran this reaper against the LIVE 8080
  // and SIGTERMed the resident polish server. On 2026-09-08 two of my own release-gate
  // runs killed Etan's polish mid-session that way, and because the daemon only ensures
  // polish at startup (`mcp-server-daemon.ts:215`) it stayed dead until the child was
  // restarted — every dictation in between shipped unpolished.
  //
  // The discriminator is the one a harness cannot fake and cannot forget: it always
  // overrides the socket path, and `corpus-replay-verify.ts:79-82` refuses the live
  // sockets outright. CI has no override, so CI still reaps normally.
  if (!(options.isResidentStack ?? isDefaultVoiceBarSocketPath)()) return;

  const pids = getStaleDefaultPolishPortOwnerPids(options);
  const reapablePids = [...new Set(pids)].filter(
    (pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid,
  );
  if (reapablePids.length === 0) return;

  const killProcess = options.killProcess ?? process.kill;
  const killed: number[] = [];
  for (const pid of reapablePids) {
    reapedOwnerPids.add(pid);
    try {
      killProcess(pid, "SIGTERM");
      killed.push(pid);
      // Reaping is an explicit user action. Wait for the exact owner to exit
      // before the duplicate-owner guard decides whether a replacement is safe.
      const proc = polishProcess?.pid === pid ? polishProcess : {
        pid,
        kill: (signal: NodeJS.Signals = "SIGTERM") => {
          // A reused PID must not turn escalation into an unrelated-process kill.
          if (signal === "SIGKILL" && !options.killProcess && !isPolishServerPid(pid)) return;
          killProcess(pid, signal);
        },
      };
      await escalatePolishProcessExit(proc, options.stopExitTimeoutMs ?? POLISH_STOP_EXIT_TIMEOUT_MS, options);
    } catch {}
    if (!isPolishProcessAlive(pid, options)) reapedOwnerPids.delete(pid);
  }
  if (killed.length === 0) return;

  appendEvent(
    "transcription.polish_server_stale_owner_reaped",
    { port: DEFAULT_POLISH_PORT, pids: killed },
    { topic: "voice.transcription" },
  );
}

function getStaleDefaultPolishPortOwnerPids(
  options: EnsureSTTPolishServerOptions,
): number[] {
  if (options.findStalePortOwnerPids) return options.findStalePortOwnerPids();

  const hasTestHooks =
    options.findBinary !== undefined ||
    options.isEndpointReady !== undefined ||
    options.spawn !== undefined ||
    options.killProcess !== undefined;
  if (hasTestHooks) return [];

  return findDefaultPolishPortOwnerPids();
}

function findDefaultPolishPortOwnerPids(): number[] {
  return findDefaultPolishPortOwnerPidsUnfiltered().filter((pid) =>
    isPolishServerPid(pid),
  );
}

function findDefaultPolishPortOwnerPidsUnfiltered(): number[] {
  const result = Bun.spawnSync(
    ["lsof", "-nP", `-iTCP:${DEFAULT_POLISH_PORT}`, "-sTCP:LISTEN", "-t"],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (result.exitCode !== 0) return [];
  return new TextDecoder()
    .decode(result.stdout)
    .split(/\s+/u)
    .map((value) => Number(value))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

function isPolishServerPid(pid: number): boolean {
  const result = Bun.spawnSync(["ps", "-p", String(pid), "-o", "command="], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) return false;
  const command = new TextDecoder().decode(result.stdout);
  return (
    command.includes("mlx_lm.server") &&
    new RegExp(`--port(?:=|\\s+)${DEFAULT_POLISH_PORT}(?:\\s|$)`, "u").test(command)
  );
}

function isSpawnedPolishProcessServingPort(
  proc: ManagedPolishProcess,
  options: EnsureSTTPolishServerOptions,
): boolean {
  const owners = getDefaultPolishPortOwnerPids(options);
  return owners.includes(proc.pid);
}

function getDefaultPolishPortOwnerPids(
  options: EnsureSTTPolishServerOptions,
): number[] {
  if (options.findPortOwnerPids) return options.findPortOwnerPids();

  const hasTestHooks =
    options.findBinary !== undefined ||
    options.isEndpointReady !== undefined ||
    options.spawn !== undefined ||
    options.killProcess !== undefined ||
    options.findStalePortOwnerPids !== undefined;
  if (hasTestHooks) return polishProcess?.pid ? [polishProcess.pid] : [];

  return findDefaultPolishPortOwnerPidsUnfiltered();
}

function existingPolishOwner(options: EnsureSTTPolishServerOptions): number | undefined {
  if (polishProcess) {
    if (isPolishProcessAlive(polishProcess.pid, options)) return polishProcess.pid;
    polishProcess = null;
  }
  // A terminating orphan can release its port before releasing its model.
  for (const pid of reapedOwnerPids) {
    if (isPolishProcessAlive(pid, options)) return pid;
    reapedOwnerPids.delete(pid);
  }
  return getDefaultPolishPortOwnerPids(options)[0];
}

function isPolishProcessAlive(pid: number, options: EnsureSTTPolishServerOptions = {}): boolean {
  if (options.isProcessAlive) return options.isProcessAlive(pid);
  try { process.kill(pid, 0); return true; } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function watchPolishOwner(endpoint: string, pid: number, options: EnsureSTTPolishServerOptions, generation: number): STTPolishServerStatus {
  if (ownerWatch && ownerWatch.pid !== pid) { clearTimeout(ownerWatch.timer); ownerWatch = null; }
  // A take or Settings reaching the same owner keeps watching it: lift a presence limit.
  if (ownerWatch && options.ownerWatchChecks === undefined) ownerWatch.checksLeft = undefined;
  // Presence already used up its watch on this owner during this return: do not start another.
  if (!ownerWatch && options.ownerWatchChecks !== undefined && presenceWatchSpent === pid) return { status: "starting", pid };
  if (!ownerWatch) {
    const watch: OwnerWatch = { pid, checksLeft: options.ownerWatchChecks };
    let degraded = false;
    const arm = (ms: number) => {
      watch.timer = setTimeout(check, ms);
      watch.timer.unref?.();
    };
    const check = async () => {
      if (generation !== polishGeneration || ownerWatch !== watch) return;
      const alive = isPolishProcessAlive(pid, options);
      const ready = alive && await isReady(endpoint, options).catch(() => false);
      if (generation !== polishGeneration || ownerWatch !== watch) return;
      if (ready) {
        ownerWatch = null;
        publishSTTPolishServerStatus({ status: "already-ready", pid });
        return;
      }
      if (!degraded) { degraded = true; publishSTTPolishServerStatus({ status: "timeout" }); }
      if (!alive) { ownerWatch = null; return; }
      // Presence's watch ends with the same bound as its retries; the next return starts again.
      if (watch.checksLeft !== undefined && --watch.checksLeft <= 0) { ownerWatch = null; presenceWatchSpent = pid; return; }
      arm(options.ownerWatchIntervalMs ?? 5_000);
    };
    ownerWatch = watch;
    arm(options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS);
  }
  return { status: "starting", pid };
}

// Call it right after SIGTERM, before anything is awaited.
async function escalatePolishProcessExit(proc: ManagedPolishProcess, timeoutMs: number, options: EnsureSTTPolishServerOptions = {}): Promise<boolean> {
  signalledPolishProcesses.add(proc);
  const wait = async (): Promise<boolean> => {
    if (!proc.exited) {
      const deadline = Date.now() + timeoutMs;
      while (isPolishProcessAlive(proc.pid, options)) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return false;
        await (options.sleep ?? Bun.sleep)(Math.min(50, remaining));
      }
      return true;
    }
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      void proc.exited!.then(() => { clearTimeout(timer); resolve(true); }, () => { clearTimeout(timer); resolve(false); });
    });
  };
  if (await wait()) return true;
  if (!proc.exited && !isPolishProcessAlive(proc.pid, options)) return true;
  proc.kill?.("SIGKILL");
  return wait();
}

function findPolishServerBinary(): string | null {
  const knownCandidates = [
    "/Library/Frameworks/Python.framework/Versions/3.13/bin/mlx_lm.server",
    "/opt/homebrew/bin/mlx_lm.server",
    "/usr/local/bin/mlx_lm.server",
  ];
  for (const candidate of knownCandidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return resolveBinary("mlx_lm.server");
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function spawnPolishServer(
  args: string[],
  options: EnsureSTTPolishServerOptions,
  extra: Record<string, string>,
): ManagedPolishProcess {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.env ?? process.env)) {
    if (typeof value === "string") env[key] = value;
  }
  Object.assign(env, extra);
  return (
    options.spawn?.(args, { stdout: "pipe", stderr: "pipe", env }) ??
    Bun.spawn(args, { stdout: "pipe", stderr: "pipe", env })
  );
}

function drainPolishServerLogs(
  proc: ManagedPolishProcess,
  log: (message: string) => void,
): StderrTail {
  const tail: StderrTail = { text: "", copyAhead: false };
  if (!proc.stderr) return tail;
  const reader = proc.stderr.getReader();
  void (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const raw = new TextDecoder().decode(value);
        if (polishProcess === proc) notePolishCacheLine(raw);
        const text = raw.trim();
        if (text) {
          // The launcher says this only with a checked version pair. Later lines may push it out of the tail.
          if (/^copy-ahead installed$/m.test(text)) tail.copyAhead = true;
          tail.text = `${tail.text}\n${text}`.trim().slice(-2_000);
          log(`[voicelayer-polish] ${text}`);
        }
      }
    } catch {}
  })();
  return tail;
}

function terminatePolishProcess(proc: ManagedPolishProcess): void {
  signalledPolishProcesses.add(proc);
  try {
    proc.kill?.("SIGTERM");
  } catch {}
}

async function isReady(
  endpoint: string,
  options: EnsureSTTPolishServerOptions,
): Promise<boolean> {
  if (options.isEndpointReady) return options.isEndpointReady(endpoint);
  const url = endpoint.replace(/\/v1\/chat\/completions\/?$/u, "/v1/models");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 1_500);
  try {
    const response = await fetch(url, { signal: controller.signal });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}
