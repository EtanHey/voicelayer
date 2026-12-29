/** Lazy private-pipe sidecar. VoiceBar -> MCP daemon -> this exact child.
 * No launchd owner, shared port or process adoption. The daemon warms at boot.
 */
import { parakeetChildEnvironment } from "./parakeet-python-env";
import { existsSync } from "fs";
import { defaultParakeetModelPath, parakeetPython } from "./recognizer-assets";
import { migrateLegacyParakeetRuntime } from "./parakeet-runtime";
import { isAbsolute, join } from "path";
import { homedir } from "os";
import type { Subprocess } from "bun";
import { ModelResidency, modelIdleSeconds, modelIdlePolicy } from "./model-residency";
import { residencyBusy } from "./model-residency-busy";
import type { STTAttemptEvidence } from "./soundlayer/contracts";
import { isCurrentProcessLockOwner } from "./process-lock";
import { assertRecognizerNotDownloading, noteRecognizerEngine, confirmRecognizerCleanup, markRecognizerCleanupUnconfirmed } from "./recognizer-state";

export interface ParakeetResponse {
  text: string;
  complete: boolean;
  input_frames: number;
  covered_frames: number;
  sample_rate: number;
  last_token_end_s: number | null;
  inference_s: number;
  language: string | null;
  attemptEvidence?: STTAttemptEvidence;
  raw_token_times?: unknown[];
  raw_last_token_end_s?: unknown;
}

/** Preserve returned/partial provider bytes separately from the control error. */
export class ParakeetServiceError extends Error {
  cleanupFailure?: { name: string; message: string };
  constructor(readonly status: "ERROR" | "TIMEOUT" | "PARTIAL" | "INVALID", readonly attempt: unknown, message = "Parakeet provider failure") {
    super(message); this.name = "ParakeetServiceError";
  }
}

/** One finished decode in numbers: never text, a path or an id. */
export interface DecodeRow {
  /** The wake-up's second of silence, not a take. */
  silent: boolean;
  audio_ms: number;
  /** From the request's arrival at the recognizer to the moment the worker got it: other takes, and any load. */
  waited_ms: number;
  /** The model's own time. */
  inference_ms: number;
  /** The worker's graphics memory, where the model lives, that macOS had compressed when the decode began; null when unknown. */
  pushed_out_mb: number | null;
  /** What was decompressed, and what came back from swap, during the decode. */
  decompressed_mb: number | null;
  swapped_in_mb: number | null;
}

export interface ParakeetServerOptions {
  /** Tests may use an isolated protocol-only child; no model imports. */
  command?: string[] | (() => string[] | null);
  startupMs?: number;
  requestMs?: number;
  stopMs?: number;
  wakeMs?: number;
  wakeAbandonMs?: number;
  /** How long a foreground request waits for a silent decode already running. */
  earlyYieldMs?: number;
  idleSeconds?: () => number;
  unloadWhenIdle?: () => boolean;
  isBusy?: () => boolean;
  /** Daemon registration in production; explicit isolated owner in lab tools. */
  canLaunch?: () => boolean;
  onState?: (phase: "loading" | "ready" | "sleeping" | "error", error?: string) => void;
  /** Runs before the reply is handed on, so it must be quick. */
  onDecode?: (row: DecodeRow) => void;
}

type Reply = Record<string, unknown>;
export interface WindowCounts { sent: number; used: number; missed: number }
interface Child {
  windows?: WindowCounts;
  ready?: boolean;
  proc: Subprocess<"pipe", "pipe", "pipe">;
  pending: Map<number, { resolve: (value: Reply) => void; reject: (error: Error) => void; discard?: boolean }>;
  stdout: Promise<void>;
  stderr: Promise<void>;
  partial: string;
  raw: Buffer;
  /** The caller's file budget elapsed. Its late reply still belongs to this child. */
  lateFileReply?: number;
  lateFileFinishedAt?: number;
  fault: ParakeetServiceError | null;
  stopping: boolean;
  unexpectedNotified: boolean;
  /** Wall clock of its last finished decode (sleep counts as idle); unset until it has decoded once. */
  lastDecodeAt?: number;
}

/** `yielded`: a real decode was waiting, or the take had ended. `loaded`: loaded the model, then yielded. */
export type WakeOutcome = "woken" | "loaded-and-woken" | "loaded" | "yielded";
/** A silent decode this late is stuck: the worker is retired. */
const WAKE_REPLY_MS = 15_000;
/** How long a wake-up's load goes on after the last recording or decode that wanted it. */
const WAKE_ABANDON_MS = 10_000;
/** The longest a foreground request waits for a silent decode already running; then a fresh worker takes it. */
export const EARLY_YIELD_MS = 3_000;

/** Same multilingual v3 checkpoint as the measured SPEED lane. No download. */
export const DEFAULT_PARAKEET_CHECKPOINT = "mlx-community/parakeet-tdt-0.6b-v3";
export { defaultParakeetModelPath } from "./recognizer-assets";
export function parakeetCommand(env: NodeJS.ProcessEnv = process.env): string[] | null {
  const python = parakeetPython(env);
  const model = env.VOICELAYER_PARAKEET_MODEL || defaultParakeetModelPath(env);
  if (!python || !model || !isAbsolute(python) || !isAbsolute(model) || !existsSync(python) ||
      !["config.json", "model.safetensors", "tokenizer.model"].every(name => existsSync(join(model, name)))) return null;
  return [python, "-u", join(import.meta.dir, "parakeet-worker.py"), "--model", model, "--parent-pid", String(process.pid)];
}

export class ParakeetServer {
  private child: Child | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private sequence = 0;
  private closed = false;
  private readonly residency: ModelResidency;

  constructor(private readonly options: ParakeetServerOptions = {}) {
    this.residency = new ModelResidency(() => this.serial(async () => {
      if (this.residency.inUse || (options.isBusy ?? residencyBusy)() ||
          !(options.unloadWhenIdle?.() ?? modelIdlePolicy().unload_when_idle)) return false;
      try { await this.stopChild(); }
      catch (error) { this.notify("error", "cleanup-unconfirmed"); throw error; }
      return true; // only `false` re-arms the idle timer (ModelResidency); success = unloaded
    }),
      options.idleSeconds ?? modelIdleSeconds, options.isBusy ?? residencyBusy,
      options.unloadWhenIdle ?? (() => modelIdlePolicy().unload_when_idle));
  }

  refreshIdlePolicy(): void { this.residency.refresh(); }

  /** A pressure event is dropped while busy, never deferred into a dictation.
   * Recheck inside the pipe queue; a request may arrive before this turn runs. */
  async unloadForMemoryPressure(): Promise<boolean> {
    const busy = () => this.residency.inUse || (this.options.isBusy ?? residencyBusy)();
    if (busy()) return false;
    return this.serial(async () => {
      if (busy() || !this.child) return false;
      try { await this.stopChild(); }
      catch (error) { this.notify("error", "cleanup-unconfirmed"); throw error; }
      console.error('[voicelayer] {"event":"parakeet_unloaded","cause":"memory-pressure"}');
      return true;
    });
  }

  isAvailable(): boolean {
    return !!(this.options.command ?? (this.options.canLaunch?.() ? parakeetCommand() : null));
  }

  /** Local owned handle only; no OS process inventory or foreign adoption. */
  get pid(): number | null { return this.child?.proc.exitCode === null ? this.child.proc.pid : null; }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => {});
    return next;
  }

  /** The caller may leave while queued or decoding. The serial queue and residency
   * still own the command until its reply has been consumed or the worker retired. */
  private queueDecode<T>(signal: AbortSignal | undefined, work: (cancel?: () => void) => Promise<T>): Promise<T> {
    if (!signal) return this.residency.use(() => this.serial(work));
    signal.throwIfAborted();
    const cancelled = Promise.withResolvers<never>();
    const cancel = () => cancelled.reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    const queued = this.residency.use(() => this.serial(() => {
      signal.removeEventListener("abort", cancel);
      signal.throwIfAborted();
      return work(cancel);
    }));
    return Promise.race([queued, cancelled.promise]);
  }

  private fail(child: Child, error: Error): void {
    for (const pending of child.pending.values()) pending.reject(error);
    child.pending.clear();
  }

  private notify(phase: "loading" | "ready" | "sleeping" | "error", reason?: string): void {
    try { this.options.onState?.(phase, reason); } catch { console.error("[voicelayer] Could not publish recognizer state"); }
  }

  private logDecode(silent: boolean, waitedMs: number, reply: Reply): void {
    if (!this.options.onDecode) return;
    const memory = (typeof reply.memory === "object" && reply.memory !== null ? reply.memory : {}) as Record<string, unknown>;
    const mb = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
    try {
      this.options.onDecode({ silent, audio_ms: Math.round(Number(reply.input_frames) / 16), waited_ms: Math.round(waitedMs),
        inference_ms: Math.round(Number(reply.inference_s) * 1000), pushed_out_mb: mb(memory.pushed_out_mb),
        decompressed_mb: mb(memory.decompressed_mb), swapped_in_mb: mb(memory.swapped_in_mb) });
    } catch { /* A number that cannot be logged is not the take's problem. */ }
  }

  private unexpected(child: Child, error: ParakeetServiceError): void {
    if (child.stopping || this.child !== child || child.unexpectedNotified) return;
    child.unexpectedNotified = true; child.fault ??= error;
    this.notify("error", "parakeet-process-or-channel-exited");
  }

  private async read(child: Child): Promise<void> {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let buffer = "";
    try {
      for await (const chunk of child.proc.stdout) {
        const remaining = 8 * 1024 * 1024 - child.raw.length;
        child.raw = Buffer.concat([child.raw, Buffer.from(chunk.subarray(0, remaining))]);
        if (chunk.length > remaining) throw new Error("Parakeet response exceeds 8MiB");
        buffer += decoder.decode(chunk, { stream: true });
        child.partial = buffer;
        if (Buffer.byteLength(buffer, "utf8") > 8 * 1024 * 1024) throw new Error("Parakeet response exceeds 8MiB");
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
          child.partial = line;
          const value: unknown = JSON.parse(line);
          if (!value || typeof value !== "object" || !("id" in value) || typeof value.id !== "number") throw new Error("Parakeet protocol error");
          const pending = child.pending.get(value.id);
          const reply = value as Reply;
          if (reply.decode_fallback === true) console.error('[voicelayer] {"event":"parakeet_decode_fallback"}');
          if (pending) {
            child.pending.delete(value.id);
            if (pending.discard) pending.resolve({});
            else if (reply.ok !== true) pending.reject(new ParakeetServiceError(reply.status === "PARTIAL" ? "PARTIAL" : reply.status === "INVALID" ? "INVALID" : "ERROR", reply));
            else pending.resolve(reply);
          } else if (value.id === child.lateFileReply) {
            child.lateFileFinishedAt = performance.now();
            child.lateFileReply = undefined;
          } else throw new Error("Parakeet response identity mismatch");
          const rawNewline = child.raw.indexOf(10);
          child.raw = rawNewline < 0 ? Buffer.alloc(0) : child.raw.subarray(rawNewline + 1);
          child.partial = buffer;
        }
      }
      buffer += decoder.decode();
      if (buffer.length) throw new Error("Parakeet partial response");
      const error = new ParakeetServiceError("ERROR", { partial_stdout: child.partial, raw_stdout_base64: child.raw.toString("base64") }, "Parakeet channel closed");
      this.fail(child, error); this.unexpected(child, error);
    } catch (error) {
      child.fault = new ParakeetServiceError("INVALID", { partial_stdout: child.partial, raw_stdout_base64: child.raw.toString("base64") }, error instanceof Error ? error.message : "Parakeet channel error");
      this.fail(child, child.fault);
      this.unexpected(child, child.fault);
      // A malformed/unmatched response never leaves an untrusted child serving.
      try { child.proc.kill("SIGTERM"); } catch {}
    }
  }

  /** Cleanup remains a barrier, but may not erase the original provider bytes. */
  private async stopPreserving(error: unknown): Promise<void> {
    try { await this.stopChild(); }
    catch (cleanupError) {
      const cleanupFailure = { name: cleanupError instanceof Error ? cleanupError.name : "unknown", message: cleanupError instanceof Error ? cleanupError.message : "Owned cleanup failed" };
      if (error instanceof ParakeetServiceError) error.cleanupFailure = cleanupFailure;
      else if (error instanceof Error) { try { Object.defineProperty(error, "cleanupFailure", { value: cleanupFailure }); } catch {} }
      // stopChild keeps its owned handle until both exit and streams settle.
      // unload/replacement therefore still refuses while cleanup is unknown.
    }
  }

  private async command(child: Child, value: Reply, timeoutMs: number, allowLateFileReply = false,
    onSent?: (expire: () => void, discard: () => void) => void): Promise<Reply> {
    if (child.fault) throw child.fault;
    if (child.proc.exitCode !== null) throw new ParakeetServiceError("ERROR", { process_exit: child.proc.exitCode }, "Parakeet child already exited");
    const id = ++this.sequence;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reply = new Promise<Reply>((resolve, reject) => {
      child.pending.set(id, { resolve, reject });
      const expire = () => {
        if (allowLateFileReply) child.lateFileReply = id;
        child.pending.delete(id); reject(new ParakeetServiceError("TIMEOUT", { partial_stdout: child.partial, raw_stdout_base64: child.raw.toString("base64") }, "Parakeet request timeout"));
      };
      timer = setTimeout(expire, timeoutMs);
      onSent?.(expire, () => {
        const pending = child.pending.get(id);
        if (!pending) return;
        pending.discard = true;
        clearTimeout(timer);
        timer = setTimeout(expire, this.options.earlyYieldMs ?? EARLY_YIELD_MS);
      });
    });
    // A stream error can arrive while flush is pending. Keep its original
    // rejection handled and let the same command deadline bound both phases.
    void reply.catch(() => {});
    try {
      child.proc.stdin.write(JSON.stringify({ ...value, id }) + "\n");
      await Promise.race([Promise.resolve(child.proc.stdin.flush()), reply.then(() => undefined)]);
      return await reply;
    } finally { child.pending.delete(id); clearTimeout(timer); }
  }

  private async ensure(loadOnly = false, wake?: { onSent(expire: () => void): void; abandoned(): boolean }, signal?: AbortSignal): Promise<Child> {
    assertRecognizerNotDownloading("parakeet");
    if (this.closed) throw new Error("Parakeet owner is shut down");
    if (!this.options.command && !this.options.canLaunch?.()) throw new Error("Parakeet must be owned by the VoiceBar MCP daemon");
    if (this.child) {
      if (this.child.proc.exitCode === null && !this.child.fault && !this.child.stopping) return this.child;
      if (loadOnly) throw new Error("Existing Parakeet worker is unavailable for file transcription");
      await this.stopChild();
    }
    signal?.throwIfAborted();
    migrateLegacyParakeetRuntime();
    const configured = this.options.command;
    const command = typeof configured === "function" ? configured() : configured ?? parakeetCommand();
    if (!command) throw new Error("Configure local Parakeet Python and model paths");
    if (process.env.VOICELAYER_TEST_ISOLATED === "1" && !this.options.command) {
      throw new Error("Real Parakeet loading is disabled under the unit-test preload");
    }
    const proc = Bun.spawn(command, { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: parakeetChildEnvironment() });
    this.notify("loading");
    const child: Child = { proc, pending: new Map(), stdout: Promise.resolve(), stderr: Promise.resolve(), partial: "", raw: Buffer.alloc(0), fault: null, stopping: false, unexpectedNotified: false };
    this.child = child;
    child.stdout = this.read(child);
    // Always drain diagnostics, but do not echo potentially private provider text.
    child.stderr = (async () => { for await (const _chunk of proc.stderr) { /* drain */ } })().catch(() => {});
    void proc.exited.then(code => {
      const error = new ParakeetServiceError("ERROR", { process_exit: code, partial_stdout: child.partial }, "Parakeet child exited");
      this.fail(child, error); this.unexpected(child, error);
    });
    try {
      const health = await this.command(child, { op: "health" }, this.options.startupMs ?? 300_000, false, wake?.onSent);
      if (child.fault) throw child.fault;
      if (health.ready !== true || health.protocol !== 1 || health.pid !== proc.pid) throw new ParakeetServiceError("INVALID", health, "Parakeet health identity mismatch");
      this.sharedLoadFailure = null;
      child.ready = true;
      this.notify("ready");
      return child;
    } catch (error) { await this.stopPreserving(error); if (!wake?.abandoned()) this.notify("error", "parakeet-startup-failed"); throw error; }
  }

  async start(): Promise<void> {
    await this.residency.use(() => this.serial(async () => { await this.ensure(); }));
  }

  async prepareFile(signal?: AbortSignal): Promise<void> {
    await this.residency.use(() => this.serial(async () => {
      signal?.throwIfAborted();
      this.throwSharedLoadFailure();
      await this.ensure(true);
      signal?.throwIfAborted();
    }));
  }

  async health(): Promise<boolean> {
    // Monitoring must not keep an unused model loaded indefinitely. The serial
    // queue still orders this non-inference message against unload/inference.
    return this.serial(async () => {
      const child = this.child;
      if (!child || child.stopping || child.fault || child.proc.exitCode !== null) return false;
      try {
        const reply = await this.command(child, { op: "health" }, this.options.requestMs ?? 5000);
        const healthy = reply.ready === true && reply.pid === child.proc.pid && reply.protocol === 1;
        if (!healthy) await this.stopChild();
        return healthy;
      } catch { await this.stopChild(); return false; }
    });
  }

  /** Foreground decodes not yet finished. */
  private foregroundHolds = 0;
  private abandonUnwantedLoad?: () => void;

  /** Expire silence or a different take’s window. An owner needs its own decode. */
  private expireEarly: ((owner?: WindowCounts) => void) | null = null;

  /**
   * A foreground decode (dictation, Ask, file, re-transcribe): no silent decode starts until it ends, and one already
   * running gets EARLY_YIELD_MS from now. Owned windows retain their normal reply deadline.
   * The timer looks up what to end when it fires, so it never ends a
   * foreground request that followed. The hold ends with the work, or at once when `signal` aborts: a cancelled take
   * may still be queued behind the very load that nobody wants any more.
   */
  async foreground<T>(work: () => Promise<T>, signal?: AbortSignal, owner?: WindowCounts): Promise<T> {
    if (signal?.aborted) return work();
    this.foregroundHolds++;
    const yieldTimer = setTimeout(() => this.expireEarly?.(owner), this.options.earlyYieldMs ?? EARLY_YIELD_MS);
    let held = true;
    const release = () => {
      if (!held) return;
      held = false;
      clearTimeout(yieldTimer);
      signal?.removeEventListener("abort", release);
      if (--this.foregroundHolds === 0) {
        this.sharedLoadFailure = null;
        if (signal?.aborted) this.abandonUnwantedLoad?.();
      }
    };
    signal?.addEventListener("abort", release);
    try { return await work(); } finally { release(); }
  }

  /** Milliseconds since the loaded model last decoded; null when it is not loaded or has never decoded. */
  decodeIdleMs(): number | null {
    const at = this.pid === null ? undefined : this.child?.lastDecodeAt;
    return at === undefined ? null : Math.max(0, Date.now() - at);
  }

  /** `wanted` of every wake-up called and not yet finished. */
  private readonly wakes = new Set<() => boolean>();
  /**
   * A wake-up's load that failed while foreground decodes waited for it: the outcome of every one of them. It stays
   * until no foreground decode is left or a load succeeds, so one that joins while the others still hold shares it
   * too. An unload does not clear it: the first decode's fallback unloads before the next one has read it.
   */
  private sharedLoadFailure: { error: unknown } | null = null;

  /** One load serves them all: a waiting decode goes to its fallback now, never through a second load. */
  private throwSharedLoadFailure(): void {
    if (this.sharedLoadFailure) throw this.sharedLoadFailure.error;
  }

  /** A wake or take can start a load. Only abandon it once its last user is gone. */
  private async loadForWake(signal?: AbortSignal): Promise<Child> {
    let expire: (() => void) | undefined, abandoned = false, unwantedMs = 0;
    const abandonMs = this.options.wakeAbandonMs ?? WAKE_ABANDON_MS, stepMs = Math.min(1000, abandonMs / 4);
    const needed = () => (signal && !signal.aborted) || this.foregroundHolds > 0 || [...this.wakes].some(wanted => wanted());
    const abandon = this.abandonUnwantedLoad = () => {
      if (expire && !abandoned && !needed()) { abandoned = true; expire(); }
    };
    const watch = setInterval(() => {
      unwantedMs = needed() ? 0 : unwantedMs + stepMs;
      if (unwantedMs >= abandonMs) abandon();
    }, stepMs);
    try { return await this.ensure(false, { onSent: value => { expire = value; }, abandoned: () => abandoned }, signal); }
    catch (error) {
      // Giving up is not a failed load: a decode that arrives after it starts its own.
      if (abandoned) throw new Error("Load abandoned: no recording wants it");
      if (!signal && this.foregroundHolds > 0) this.sharedLoadFailure = { error };
      throw error;
    } finally { clearInterval(watch); this.abandonUnwantedLoad = undefined; }
  }

  /**
   * One silent decode so the next real one finds the model warm, loading it first if needed.
   * It never starts ahead of a waiting decode or once `wanted` is false. One that outlives its limit, or a waiting
   * decode's patience, still owes its reply: whole or partial, those bytes would land in the next request's saved
   * evidence, so the worker is retired before any other request uses it, and that request starts a fresh one.
   */
  async wake(silentPath: string, wanted: () => boolean, ahead?: WindowCounts, preview?: (text: string) => void): Promise<WakeOutcome> {
    const yields = () => this.foregroundHolds > 0 || !wanted();
    if (yields()) return "yielded";
    if (!ahead && !preview) this.wakes.add(wanted);
    const asked = performance.now();
    try {
      return await this.residency.use(() => this.serial(async (): Promise<WakeOutcome> => {
        if (yields()) return "yielded";
        const load = this.pid === null;
        const child = ahead || preview ? this.child : await this.loadForWake();
        if (!child || ((ahead || preview) && !this.loaded)) return "yielded";
        if (yields() || child.lateFileReply !== undefined) return load ? "loaded" : "yielded";
        try {
          const waitedMs = performance.now() - asked;
          const request = preview ? { op: "preview" } : ahead ? { op: "ahead", first: child.windows !== ahead } :
            { op: "transcribe", ...(child.windows && { preserve_windows: true }) };
          const reply = await this.command(child, { ...request, audio_path: silentPath },
            this.options.wakeMs ?? WAKE_REPLY_MS, true, expire => {
              // A preview borrows cached windows but never owns the foreground deadline.
              this.expireEarly = owner => { if (preview || !ahead || owner !== ahead) expire(); };
              if (ahead && !preview) { child.windows = ahead; ahead.sent++; }
            });
          if (preview) {
            if (!yields() && reply.complete === true && typeof reply.text === "string") preview(reply.text);
          } else if (!ahead) this.logDecode(true, waitedMs, reply);
        } catch (error) {
          if (child.lateFileReply !== undefined && this.child === child) await this.stopPreserving(error);
          throw error;
        } finally { this.expireEarly = null; }
        child.lastDecodeAt = Date.now();
        return load ? "loaded-and-woken" : "woken";
      }));
    } finally { this.wakes.delete(wanted); }
  }

  get loaded(): boolean {
    return !!this.child?.ready && !this.child.stopping && !this.child.fault && !this.closed && this.pid !== null;
  }

  /** Aborted or gated out before the take reached this worker. Never launch a replacement. */
  async forgetWindows(owner: WindowCounts): Promise<void> {
    if (this.child?.windows !== owner) return;
    await this.serial(async () => {
      const child = this.child;
      if (!child || child.windows !== owner || !this.loaded || child.lateFileReply !== undefined) return;
      child.windows = undefined;
      try { await this.command(child, { op: "forget" }, EARLY_YIELD_MS, true); }
      catch (error) { await this.stopPreserving(error); }
    });
  }

  private expireCancelledDecode?: () => void;
  private pendingUnloads = 0;

  async transcribe(audioPath: string, background?: { deadline: number; signal?: AbortSignal },
    requestedAt = performance.now(), takeSignal?: AbortSignal, owner?: WindowCounts): Promise<ParakeetResponse> {
    return this.queueDecode(takeSignal, async cancel => {
      background?.signal?.throwIfAborted();
      this.throwSharedLoadFailure();
      const child = background ? this.child : await (takeSignal ? this.loadForWake(takeSignal) : this.ensure());
      takeSignal?.throwIfAborted();
      if (!child || (background && (child.stopping || child.fault || child.lateFileReply !== undefined ||
          child.proc.exitCode !== null || (!this.options.command && !this.options.canLaunch?.())))) {
        throw new Error("Resident Parakeet is unavailable for file transcription");
      }
      const budgetMs = background && Math.floor(background.deadline - performance.now());
      if (budgetMs !== undefined && budgetMs <= 0) throw new Error("Parakeet file decode budget exhausted");
      let cancelDecode: (() => void) | undefined;
      try {
        const sentAt = performance.now();
        const result = await this.command(child, {
          ...(child.windows && child.windows !== owner && { preserve_windows: true }),
          op: "transcribe", audio_path: audioPath, ...(budgetMs === undefined ? {} : { budget_ms: budgetMs }),
        }, budgetMs === undefined ? this.options.requestMs ?? 120_000 : budgetMs + 2_000, background !== undefined,
        (expire, discard) => {
          if (!takeSignal || !cancel) return;
          cancelDecode = () => {
            cancel();
            discard();
            this.expireCancelledDecode = expire;
            if (this.pendingUnloads) expire();
          };
          takeSignal.addEventListener("abort", cancelDecode, { once: true });
        });
        takeSignal?.throwIfAborted();
        if (child.fault) throw child.fault;
        child.lastDecodeAt = Date.now();
        if (typeof result.text !== "string" || result.complete !== true || result.sample_rate !== 16000 ||
            !Number.isSafeInteger(result.input_frames) || (result.input_frames as number) <= 0 ||
            !Number.isSafeInteger(result.covered_frames) || (result.covered_frames as number) < 0 ||
            (result.covered_frames as number) > (result.input_frames as number) || typeof result.inference_s !== "number" ||
            !Number.isFinite(result.inference_s) || result.inference_s < 0 ||
            (result.language !== null && typeof result.language !== "string")) {
          throw new ParakeetServiceError(result.complete === false ? "PARTIAL" : "INVALID", result, "Parakeet incomplete response");
        }
        // A valid coverage discrepancy belongs to native coverage qualification,
        // not a protocol failure that destroys usable words and switches engines.
        const end = result.last_token_end_s;
        if (end !== null && (typeof end !== "number" || !Number.isFinite(end) || end < 0 || end > (result.input_frames as number) / 16000)) {
          result.raw_last_token_end_s = end;
          result.last_token_end_s = typeof end === "number" ? end : null;
          result.attemptEvidence = { ...(typeof result.attemptEvidence === "object" && result.attemptEvidence !== null ? result.attemptEvidence : {}), timesValid: false };
        }
        if (child.proc.exitCode !== null && child.proc.exitCode !== 0) throw new ParakeetServiceError("ERROR", result, "Parakeet child failed after response");
        if (owner && child.windows === owner) {
          child.windows = undefined;
          owner.used = Number(result.windows_used) || 0;
          owner.missed = Number(result.windows_missed) || 0;
        }
        // The serial worker can accept a queued command before finishing a timed-out file.
        const availableAt = Math.max(sentAt, child.lateFileFinishedAt ?? sentAt);
        this.logDecode(false, availableAt - requestedAt, result);
        return result as unknown as ParakeetResponse;
      } catch (error) {
        if (!background && !(takeSignal?.aborted && error === takeSignal.reason)) await this.stopPreserving(error);
        throw error;
      } finally {
        if (cancelDecode) takeSignal?.removeEventListener("abort", cancelDecode);
        this.expireCancelledDecode = undefined;
      }
    });
  }

  private async stopChild(): Promise<void> {
    const child = this.child;
    if (!child) return;
    child.stopping = true;
    this.fail(child, new Error("Parakeet stopped"));
    if (child.proc.exitCode === null) {
      try { child.proc.kill("SIGTERM"); } catch {}
      const wait = async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try { return await Promise.race([child.proc.exited.then(() => true), new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), this.options.stopMs ?? 3000); })]); }
        finally { clearTimeout(timer); }
      };
      if (!await wait()) { child.proc.kill("SIGKILL"); if (!await wait()) throw new Error("Owned Parakeet child did not stop"); }
    }
    child.proc.stdin.end();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all([child.proc.exited, child.stdout, child.stderr]),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Parakeet child streams did not close")), this.options.stopMs ?? 3000); }),
      ]);
    } finally { clearTimeout(timer); }
    if (this.child === child) this.child = null;
    this.residency.reset();
    this.notify("sleeping");
  }

  /** Restart is serialized after active requests and confirms owned exit first. */
  async restart(): Promise<void> {
    await this.residency.use(() => this.serial(async () => { await this.stopChild(); await this.ensure(); }));
  }

  /** Explicit language/failure fallback unloads P before asking Whisper to load. */
  async unload(): Promise<void> {
    this.pendingUnloads++;
    this.expireCancelledDecode?.();
    try { await this.serial(() => this.stopChild()); }
    catch (error) { this.notify("error", "cleanup-unconfirmed"); throw error; }
    finally { this.pendingUnloads--; }
  }

  /** Daemon shutdown: reject future use and stop only this instance's child. */
  async shutdown(): Promise<void> {
    this.closed = true;
    // Abort an active request rather than waiting its full inference deadline.
    if (this.child) { this.fail(this.child, new Error("Parakeet owner shut down")); try { this.child.proc.kill("SIGTERM"); } catch {} }
    await this.serial(() => this.stopChild());
    this.residency.reset();
  }

  killOnExit(): void {
    if (this.child && this.child.proc.exitCode === null) { try { this.child.proc.kill("SIGTERM"); } catch {} }
  }
}

let daemonParent: number | null = null;
const ownerShutdown = new AbortController();
export const parakeetOwnerShutdownSignal = ownerShutdown.signal;

/** Called only after mcp-server-daemon's parent and singleton-lock admission. */
export function registerParakeetDaemonOwner(): boolean {
  const expected = process.env.VOICEBAR_PARENT_PID;
  if (!expected || !/^[1-9][0-9]*$/.test(expected) || Number(expected) <= 1 || Number(expected) !== process.ppid) return false;
  // Kept even if the lock cannot be confirmed at this instant: this runs once, and every launch checks the lock again.
  daemonParent = Number(expected);
  return isCurrentProcessLockOwner();
}

export const parakeetServer = new ParakeetServer({ canLaunch: () => daemonParent !== null && process.ppid === daemonParent && isCurrentProcessLockOwner(),
  onState: (phase, error) => {
    if (phase === "sleeping") confirmRecognizerCleanup("parakeet");
    if (error === "cleanup-unconfirmed") markRecognizerCleanupUnconfirmed("parakeet");
    noteRecognizerEngine("parakeet", { phase, ...(phase === "ready" ? { available: true } : {}), error: error ?? null });
  },
  // The app log, not the event journal: its database can wait a second, and his text comes right after this.
  onDecode: row => console.error(`[voicelayer] ${JSON.stringify({ event: "recognizer_decode", t_ms: Date.now(), ...row })}`) });
export async function shutdownParakeetEngines(): Promise<void> {
  // Also abort a one-shot Whisper fallback, before a failing P request can
  // dispatch another model during daemon shutdown.
  ownerShutdown.abort();
  await parakeetServer.shutdown();
}
process.on("exit", () => { ownerShutdown.abort(); parakeetServer.killOnExit(); });
