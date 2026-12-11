/**
 * The daemon's view of VoiceBar's clone TTS engine (src/tts_daemon.py, a VoiceBar child).
 *
 * VoiceBar is the only process allowed to start or signal that Python shell. It publishes
 * `type:"clone_engine"` snapshots to every socket client and accepts `cmd:"clone_engine"`
 * start/stop. A `stop` clears VoiceBar's restart intent, so a stopped engine stays parked
 * (no respawn) until a `start`. Presence residency (src/presence-residency.ts) uses this to
 * retire the shell while Etan is away and to bring it back, warm, when he returns.
 */
import { readFileSync, rmSync } from "fs";
import { safeWriteFileSync } from "./paths";
import { onCloneEngineMessage, sendControlToBar } from "./socket-client";
import type { CloneEngineEvent } from "./socket-protocol";

export type CloneEngineAck = "accept" | "reject" | "timeout" | "disconnected";
export type CloneEngineCommandSender = (command: { cmd: "clone_engine"; action: "start" | "stop"; id: string }) => boolean;

const STATES = new Set(["running", "starting", "restarting", "stopped", "failed"]);
/** Model load plus reference preparation measured at 5-20 s on the M4; leave room on the M1. */
export const CLONE_READY_TIMEOUT_MS = 90_000;

/** Survives a daemon-only restart: VoiceBar keeps the engine stopped, so the next daemon must know it parked it. */
export interface CloneParkMarker { load(): boolean; save(parked: boolean): void }

/** One small file per VoiceBar process; a new VoiceBar starts its engine itself and ignores an old marker. */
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
  /** Set by our own `start` until the engine reports running, failed or stopped again. */
  private starting = false;
  private enabled = false;
  private sequence = 0;
  private marker: CloneParkMarker | null = null;
  private readonly acks = new Map<string, (ack: CloneEngineAck) => void>();
  private readonly waiters = new Set<() => void>();

  constructor(private readonly send: CloneEngineCommandSender, private readonly ackTimeoutMs = 5_000,
    private readonly subscribe: (client: CloneEngineClient) => void = () => {}) {}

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
  /** True while this daemon stopped the engine for presence and has not started it again. */
  get parkedByPresence(): boolean { return this.parked; }

  receive(message: Record<string, unknown>): void {
    if (message.type === "ack") {
      const id = typeof message.id === "string" ? message.id : null;
      const resolve = id ? this.acks.get(id) : undefined;
      if (resolve && id) { this.acks.delete(id); resolve(message.outcome === "accept" ? "accept" : "reject"); }
      return;
    }
    if (typeof message.state !== "string" || !STATES.has(message.state)) return;
    this.snapshot = message as unknown as CloneEngineEvent;
    if (this.snapshot.state === "running" || this.snapshot.state === "failed") this.starting = false;
    for (const wake of [...this.waiters]) wake();
  }

  /** An engine this VoiceBar launched and still supervises. An adopted foreign engine is not ours to stop. */
  resident(): boolean {
    const snapshot = this.snapshot;
    if (!snapshot || snapshot.reason === "adopted_existing") return false;
    return snapshot.state === "running" || snapshot.state === "starting" || snapshot.state === "restarting";
  }

  request(action: "start" | "stop"): Promise<CloneEngineAck> {
    const id = `presence-clone-${process.pid}-${++this.sequence}`;
    return new Promise<CloneEngineAck>(resolve => {
      const timer = setTimeout(() => { this.acks.delete(id); resolve("timeout"); }, this.ackTimeoutMs);
      timer.unref?.();
      this.acks.set(id, ack => { clearTimeout(timer); resolve(ack); });
      if (!this.send({ cmd: "clone_engine", action, id })) {
        clearTimeout(timer); this.acks.delete(id); resolve("disconnected");
      }
    });
  }

  /** Retire the shell. The flag is set before the command, so a request racing the stop restarts it. */
  async park(): Promise<"stopped" | "not-resident" | CloneEngineAck> {
    if (!this.resident()) return "not-resident";
    const wasParked = this.parked;
    this.setParked(true);
    const ack = await this.request("stop");
    if (ack !== "accept") { this.setParked(wasParked); return ack; }
    return "stopped";
  }

  /** Bring a presence-parked engine back. Its startup loads the model and the configured reference. */
  async unpark(): Promise<"started" | "not-parked" | CloneEngineAck> {
    if (!this.parked) return "not-parked";
    this.setParked(false); this.starting = true;
    const ack = await this.request("start");
    if (ack !== "accept") { this.setParked(true); this.starting = false; return ack; }
    return "started";
  }

  /**
   * Before a cloned synthesis: a parked engine starts and the request waits for it, as does a
   * request that arrives while the return warm-up is still loading. Never throws; on timeout or
   * failure the caller keeps today's behaviour (the daemon is unavailable and narration falls back).
   */
  readyForRequest(signal?: AbortSignal, timeoutMs = CLONE_READY_TIMEOUT_MS): Promise<void> | null {
    // Null when there is nothing to wait for, so a warm request reaches the daemon in the same tick (no added await).
    if (!this.enabled || !this.snapshot || (!this.parked && !this.loadPending())) return null;
    return this.waitUntilReady(signal, timeoutMs);
  }

  private loadPending(): boolean {
    return this.starting || this.snapshot?.state === "starting" || this.snapshot?.state === "restarting";
  }

  private async waitUntilReady(signal: AbortSignal | undefined, timeoutMs: number): Promise<void> {
    if (this.parked) await this.unpark();
    const pending = () => this.loadPending();
    if (!pending()) return;
    await new Promise<void>(resolve => {
      const finish = (timedOut = false) => {
        clearTimeout(timer); this.waiters.delete(check); signal?.removeEventListener("abort", onAbort);
        if (timedOut) this.starting = false; // a lost snapshot must not make every later request wait again
        resolve();
      };
      const onAbort = () => finish();
      const check = () => {
        const state = this.snapshot?.state;
        // Our own start is acknowledged before VoiceBar publishes `starting`; a stale `stopped` is not an answer.
        if (state === "running" || state === "failed" || (state === "stopped" && !this.starting)) finish();
      };
      const timer = setTimeout(() => finish(true), timeoutMs);
      timer.unref?.();
      this.waiters.add(check);
      signal?.addEventListener("abort", onAbort, { once: true });
      check();
    });
  }
}

// socket-client sits in an import cycle with the TTS path (socket-client -> recording-jobs -> ... -> qwen3 -> here),
// so nothing from it is touched at module load: the sender resolves at call time and the listener is
// registered by enable(), which only the daemon calls at runtime.
export const cloneEngineClient = new CloneEngineClient(command => sendControlToBar(command), 5_000,
  client => onCloneEngineMessage(message => client.receive(message)));
