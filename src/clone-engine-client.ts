/**
 * The daemon's view of VoiceBar's clone TTS engine (src/tts_daemon.py, a VoiceBar child on 127.0.0.1:8880).
 *
 * VoiceBar owns the process: it publishes `type:"clone_engine"` snapshots to every socket client, and
 * only VoiceBar starts or signals it. Presence residency (src/presence-residency.ts) never stops that
 * process. Other clients call 8880 directly (SpokenLayer read-aloud among them), so a stopped process
 * means nobody can speak in the cloned voice. On 2026-12-11 a 2.4.18 candidate did exactly that on the
 * M4 while Etan was listening. Instead the park asks the engine to drop its model (`POST /unload`).
 * The listener stays up, and the next request admits, loads (about 4 s) and synthesizes.
 * Return calls `POST /load`, and `/health` reports when the engine last worked. A client
 * synthesizing on 8880 therefore counts as someone listening.
 */
import { readFileSync, rmSync } from "fs";
import { safeWriteFileSync } from "./paths";
import { onCloneEngineMessage } from "./socket-client";
import type { CloneEngineEvent } from "./socket-protocol";

const STATES = new Set(["running", "starting", "restarting", "stopped", "failed"]);
const CLONE_DAEMON_URL = "http://127.0.0.1:8880";
/** Model load plus reference preparation measured at 5-20 s on the M4; leave room on the M1. */
export const CLONE_LOAD_TIMEOUT_MS = 90_000;

export type CloneUnloadResult = "unloaded" | "not-loaded" | "busy" | "recent" | "unreachable" | "error";
/** `timeout`: the engine accepted /load but did not finish inside CLONE_LOAD_TIMEOUT_MS. Its model worker
 * keeps loading on its own; a retry would only queue another load behind it, so it is not retried. */
export type CloneLoadResult = "loaded" | "unreachable" | "error" | "timeout";
/** `modelLoaded` is the engine's own /health `model_loaded`: a parked or lazily started engine reports false. */
export interface CloneActivity { activeWork: number; idleS: number | null; modelLoaded: boolean | null }

/** The engine's own HTTP controls. Injected so tests never reach a real 8880. */
export interface CloneEngineHttp {
  /** Drop the model unless work is in flight or the last work is newer than `minIdleS`. */
  unload(minIdleS: number): Promise<CloneUnloadResult>;
  /** Load the model and prewarm the configured reference in the running process. */
  load(): Promise<CloneLoadResult>;
  /** In-flight work and seconds since the engine last worked; null when unreachable. */
  activity(): Promise<CloneActivity | null>;
}

async function defaultDaemonHeaders(json: boolean): Promise<Record<string, string> | null> {
  // qwen3 imports this module, so its header helper is resolved at call time (no import cycle at load).
  const { buildDaemonRequestHeaders } = await import("./tts/qwen3");
  return buildDaemonRequestHeaders(json);
}

export interface CloneEngineHttpOptions {
  baseUrl?: string;
  loadTimeoutMs?: number;
  headers?: (json: boolean) => Promise<Record<string, string> | null>;
}

/** The engine's HTTP controls at `baseUrl` (8880 by default; tests point it at a stub on a spare port). */
export function cloneEngineHttp({ baseUrl = CLONE_DAEMON_URL, loadTimeoutMs = CLONE_LOAD_TIMEOUT_MS,
  headers: headersFor = defaultDaemonHeaders }: CloneEngineHttpOptions = {}): CloneEngineHttp {
  /** null = unreachable (no auth token, refused, reset); "timeout" = it did not answer within `timeoutMs`. */
  async function daemonFetch(path: string, init: RequestInit, timeoutMs: number): Promise<Response | "timeout" | null> {
    const headers = await headersFor(init.body !== undefined);
    if (!headers) return null;
    try {
      return await fetch(`${baseUrl}${path}`, { ...init, headers, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) { return error instanceof Error && error.name === "TimeoutError" ? "timeout" : null; }
  }
  return {
    async unload(minIdleS) {
      const res = await daemonFetch("/unload", { method: "POST", body: JSON.stringify({ min_idle_s: minIdleS }) }, 30_000);
      if (!res || res === "timeout") return "unreachable";
      if (!res.ok) return "error";
      const status = ((await res.json().catch(() => null)) as { status?: string } | null)?.status;
      return status === "unloaded" || status === "not-loaded" || status === "busy" || status === "recent" ? status : "error";
    },
    async load() {
      const res = await daemonFetch("/load", { method: "POST" }, loadTimeoutMs);
      if (res === "timeout") return "timeout";
      if (!res) return "unreachable";
      if (!res.ok) return "error";
      return ((await res.json().catch(() => null)) as { status?: string } | null)?.status === "loaded" ? "loaded" : "error";
    },
    async activity() {
      const res = await daemonFetch("/health", { method: "GET" }, 5_000);
      if (!res || res === "timeout" || !res.ok) return null;
      // active_work and idle_s count client work only; the engine reports its own /load as maintenance_work (2.4.19).
      const body = (await res.json().catch(() => null)) as { active_work?: unknown; idle_s?: unknown; model_loaded?: unknown } | null;
      if (!body || typeof body.active_work !== "number") return null; // an engine older than 2.4.18
      return { activeWork: body.active_work, idleS: typeof body.idle_s === "number" ? body.idle_s : null,
        modelLoaded: typeof body.model_loaded === "boolean" ? body.model_loaded : null };
    },
  };
}

export const httpCloneEngine: CloneEngineHttp = cloneEngineHttp();

/** Survives a daemon-only restart: the next daemon must know the model was dropped for presence. */
export interface CloneParkMarker { load(): boolean; save(parked: boolean): void }

/** One small file per VoiceBar process; a new VoiceBar starts its engine with the model loaded and ignores an old marker. */
export function fileCloneParkMarker(path: string, voicebarPid: number | null): CloneParkMarker {
  return {
    load() {
      if (voicebarPid === null) return false;
      try { return JSON.parse(readFileSync(path, "utf8"))?.voicebar_pid === voicebarPid; } catch { return false; }
    },
    save(parked) {
      try {
        if (parked && voicebarPid !== null) safeWriteFileSync(path, JSON.stringify({ voicebar_pid: voicebarPid }) + "\n");
        else rmSync(path, { force: true });
      } catch { console.error("[voicelayer] Could not record the clone engine's parked state"); }
    },
  };
}

export class CloneEngineClient {
  private snapshot: CloneEngineEvent | null = null;
  private parked = false;
  private enabled = false;
  private marker: CloneParkMarker | null = null;
  private activityAt = -Infinity;
  /** The model's state inside the live process, from /health; null until read (then assumed loaded). */
  private modelLoaded: boolean | null = null;
  /** The last /health read of a live engine failed: its activity since then is unknown. */
  private activityReadFailed = false;

  constructor(private readonly http: CloneEngineHttp = httpCloneEngine,
    private readonly subscribe: (client: CloneEngineClient) => void = () => {},
    private readonly now: () => number = Date.now) {}

  /** Only the daemon parks the engine; other processes keep the legacy behaviour. */
  enable(marker: CloneParkMarker | null = null): void {
    this.enabled = true; this.marker = marker;
    if (marker?.load()) this.parked = true;
    this.subscribe(this);
  }

  private setParked(parked: boolean): void {
    if (this.parked === parked) return;
    this.parked = parked; this.marker?.save(parked);
  }

  get state(): CloneEngineEvent["state"] | null { return this.snapshot?.state ?? null; }
  /** True while this daemon dropped the engine's model for presence and has not loaded it again. */
  get parkedByPresence(): boolean { return this.parked; }
  /** Wall ms the engine last worked for any client (read through /health); -Infinity when unknown. */
  get lastActivityMs(): number { return this.activityAt; }

  receive(message: Record<string, unknown>): void {
    if (typeof message.state !== "string" || !STATES.has(message.state)) return;
    this.snapshot = message as unknown as CloneEngineEvent;
  }

  /** An engine this VoiceBar launched and still supervises. An adopted foreign engine is not ours to unload. */
  resident(): boolean {
    const snapshot = this.snapshot;
    if (!snapshot || snapshot.reason === "adopted_existing") return false;
    return snapshot.state === "running" || snapshot.state === "starting" || snapshot.state === "restarting";
  }

  /** VoiceBar missed one /health probe of its own child, which is still alive and is probed again: a
   * transient state, not a stop. An explicit stop, a failure without a live child and adoption are not this. */
  private transientHealthMiss(): boolean {
    const snapshot = this.snapshot;
    return snapshot?.state === "failed" && snapshot.reason === "health_unavailable" && snapshot.pid !== null;
  }

  /** Our live engine (running, or between VoiceBar probes) whose last /health read failed: a client may be
   * synthesizing on 8880 right now, so its activity is unknown until a fresh read. The park waits for one. */
  activityUnknown(): boolean {
    if (!this.enabled || this.snapshot?.reason === "adopted_existing") return false;
    if (this.transientHealthMiss()) return true;
    return this.snapshot?.state === "running" && this.activityReadFailed;
  }

  /** The process is ours and its model is (or may be) loaded: something presence can unload. A parked or
   * lazily started engine is not, so a complete park is not repeated every poll. A relaunched engine, or one
   * another client's request loaded again, reads loaded on the next /health and is unloaded again. */
  modelResident(): boolean { return this.resident() && this.modelLoaded !== false; }

  /** Read when the engine last worked, so a client synthesizing on 8880 (a read-aloud) keeps Etan present,
   * and whether its model is loaded. */
  async refreshActivity(): Promise<void> {
    if (!this.enabled || this.snapshot?.state !== "running") return;
    const activity = await this.http.activity();
    this.activityReadFailed = !activity;
    if (!activity) return;
    this.modelLoaded = activity.modelLoaded;
    const at = activity.activeWork > 0 ? this.now() : activity.idleS === null ? -Infinity : this.now() - activity.idleS * 1000;
    this.activityAt = Math.max(this.activityAt, at);
  }

  /** Drop the model, keep the process and its 8880 listener. The engine refuses while work is in
   * flight or newer than `minIdleS` (someone is listening), which also closes the race with a request. */
  async park(minIdleS: number): Promise<CloneUnloadResult | "not-resident"> {
    if (!this.resident()) return "not-resident";
    const result = await this.http.unload(minIdleS);
    if (result === "unloaded" || result === "not-loaded") { this.setParked(true); this.modelLoaded = false; }
    return result;
  }

  /** Bring the model back in the running engine: one presence parked, or one that started lazily because
   * it launched while Etan was away. No snapshot yet (VoiceBar not connected) is unreachable, so the warm-up
   * stays owed; an unreachable engine (VoiceBar relaunching it) too. A load the engine answered with an
   * error, or that timed out while its worker keeps loading, is not retried (the next request loads on demand). An engine of ours whose model state is not
   * known yet (still starting, or /health unread) may have started lazily, so it stays owed too until
   * /health says loaded (done) or unloaded (load it). */
  async unpark(keepWarm = true): Promise<CloneLoadResult | "not-parked"> {
    // A lazy return owes no network work, even during a relaunch or a daemon-only restart.
    if (!keepWarm) { this.setParked(false); return "not-parked"; }
    if (!this.parked && this.modelLoaded === null && this.resident()) return "unreachable";
    if (!this.parked && this.modelLoaded !== false) return "not-parked";
    if (!this.snapshot) return "unreachable";
    // One missed VoiceBar probe of a live child is VoiceBar about to probe again, like a relaunch: stay owed.
    if (this.transientHealthMiss()) return "unreachable";
    if (!this.resident()) { this.setParked(false); return "not-parked"; }
    const result = await this.http.load();
    if (result === "loaded") this.modelLoaded = true;
    if (result !== "unreachable") this.setParked(false);
    return result;
  }
}

// socket-client sits in an import cycle with the TTS path (socket-client -> recording-jobs -> ... -> qwen3 -> here),
// so nothing from it is touched at module load: the listener is registered by enable(), which only the daemon calls.
export const cloneEngineClient = new CloneEngineClient(httpCloneEngine,
  client => onCloneEngineMessage(message => client.receive(message)));
