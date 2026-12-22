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
  /** Present only when the request named an early-decode session. */
  prefetch?: { reused_windows: number; planned_windows: number };
}

/** One window decoded during capture (p1 capture decode, off by default). */
export interface ParakeetPrefetchReply { window: [number, number]; tokens: number; inferenceS: number }

/** Preserve returned/partial provider bytes separately from the control error. */
export class ParakeetServiceError extends Error {
  cleanupFailure?: { name: string; message: string };
  constructor(readonly status: "ERROR" | "TIMEOUT" | "PARTIAL" | "INVALID", readonly attempt: unknown, message = "Parakeet provider failure") {
    super(message); this.name = "ParakeetServiceError";
  }
}

export interface ParakeetServerOptions {
  /** Tests may use an isolated protocol-only child; no model imports. */
  command?: string[] | (() => string[] | null);
  startupMs?: number;
  requestMs?: number;
  /** Early-decode window deadline; its late reply is tolerated like a file's. */
  prefetchMs?: number;
  stopMs?: number;
  idleSeconds?: () => number;
  unloadWhenIdle?: () => boolean;
  isBusy?: () => boolean;
  /** Daemon registration in production; explicit isolated owner in lab tools. */
  canLaunch?: () => boolean;
  onState?: (phase: "loading" | "ready" | "sleeping" | "error", error?: string) => void;
}

type Reply = Record<string, unknown>;
interface Child {
  proc: Subprocess<"pipe", "pipe", "pipe">;
  pending: Map<number, { resolve: (value: Reply) => void; reject: (error: Error) => void }>;
  stdout: Promise<void>;
  stderr: Promise<void>;
  partial: string;
  raw: Buffer;
  /** Requests whose caller stopped waiting (file budget, early window, discard). Their late replies still
   * belong to this child; each is tolerated once, so a second timeout never faults a healthy child. */
  lateReplies: Set<number>;
  fault: ParakeetServiceError | null;
  stopping: boolean;
  unexpectedNotified: boolean;
}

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
  /** Transcriptions queued or running. An early-decode window never starts while one waits. */
  private demand = 0;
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

  private fail(child: Child, error: Error): void {
    for (const pending of child.pending.values()) pending.reject(error);
    child.pending.clear();
  }

  private notify(phase: "loading" | "ready" | "sleeping" | "error", reason?: string): void {
    try { this.options.onState?.(phase, reason); } catch { console.error("[voicelayer] Could not publish recognizer state"); }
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
          if (pending) {
            child.pending.delete(value.id);
            if (reply.ok !== true) pending.reject(new ParakeetServiceError(reply.status === "PARTIAL" ? "PARTIAL" : reply.status === "INVALID" ? "INVALID" : "ERROR", reply));
            else pending.resolve(reply);
          } else if (child.lateReplies.delete(value.id)) {
            // A reply its caller stopped waiting for; nothing to resolve.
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

  private async command(child: Child, value: Reply, timeoutMs: number, allowLateFileReply = false): Promise<Reply> {
    if (child.fault) throw child.fault;
    if (child.proc.exitCode !== null) throw new ParakeetServiceError("ERROR", { process_exit: child.proc.exitCode }, "Parakeet child already exited");
    const id = ++this.sequence;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reply = new Promise<Reply>((resolve, reject) => {
      child.pending.set(id, { resolve, reject });
      timer = setTimeout(() => {
        if (allowLateFileReply) child.lateReplies.add(id);
        child.pending.delete(id); reject(new ParakeetServiceError("TIMEOUT", { partial_stdout: child.partial, raw_stdout_base64: child.raw.toString("base64") }, "Parakeet request timeout"));
      }, timeoutMs);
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

  private async ensure(loadOnly = false): Promise<Child> {
    assertRecognizerNotDownloading("parakeet");
    if (this.closed) throw new Error("Parakeet owner is shut down");
    if (!this.options.command && !this.options.canLaunch?.()) throw new Error("Parakeet must be owned by the VoiceBar MCP daemon");
    if (this.child) {
      if (this.child.proc.exitCode === null && !this.child.fault && !this.child.stopping) return this.child;
      if (loadOnly) throw new Error("Existing Parakeet worker is unavailable for file transcription");
      await this.stopChild();
    }
    migrateLegacyParakeetRuntime();
    const configured = this.options.command;
    const command = typeof configured === "function" ? configured() : configured ?? parakeetCommand();
    if (!command) throw new Error("Configure local Parakeet Python and model paths");
    if (process.env.VOICELAYER_TEST_ISOLATED === "1" && !this.options.command) {
      throw new Error("Real Parakeet loading is disabled under the unit-test preload");
    }
    const proc = Bun.spawn(command, { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: parakeetChildEnvironment() });
    this.notify("loading");
    const child: Child = { proc, pending: new Map(), stdout: Promise.resolve(), stderr: Promise.resolve(), partial: "", raw: Buffer.alloc(0), lateReplies: new Set(), fault: null, stopping: false, unexpectedNotified: false };
    this.child = child;
    child.stdout = this.read(child);
    // Always drain diagnostics, but do not echo potentially private provider text.
    child.stderr = (async () => { for await (const _chunk of proc.stderr) { /* drain */ } })().catch(() => {});
    void proc.exited.then(code => {
      const error = new ParakeetServiceError("ERROR", { process_exit: code, partial_stdout: child.partial }, "Parakeet child exited");
      this.fail(child, error); this.unexpected(child, error);
    });
    try {
      const health = await this.command(child, { op: "health" }, this.options.startupMs ?? 300_000);
      if (child.fault) throw child.fault;
      if (health.ready !== true || health.protocol !== 1 || health.pid !== proc.pid) throw new ParakeetServiceError("INVALID", health, "Parakeet health identity mismatch");
      this.notify("ready");
      return child;
    } catch (error) { await this.stopPreserving(error); this.notify("error", "parakeet-startup-failed"); throw error; }
  }

  async start(): Promise<void> {
    await this.residency.use(() => this.serial(async () => { await this.ensure(); }));
  }

  async prepareFile(signal?: AbortSignal): Promise<void> {
    await this.residency.use(() => this.serial(async () => {
      signal?.throwIfAborted();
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

  async transcribe(audioPath: string, background?: { deadline: number; signal?: AbortSignal }, prefetchSession?: string): Promise<ParakeetResponse> {
    this.demand++;
    try { return await this.transcribeDemanded(audioPath, background, prefetchSession); }
    finally { this.demand--; }
  }

  /**
   * p1 capture decode: one full plan window of a live dictation take. Never
   * loads the model, never starts while a transcription waits or after the take
   * stopped capturing, and never stops the child on its own failure. The only
   * delay it can add to Ask or a file is the one window already decoding.
   */
  async prefetchWindow(audioPath: string, startFrame: number, session: string, active: () => boolean): Promise<ParakeetPrefetchReply | null> {
    if (this.demand > 0 || !active()) return null;
    return this.serial(async () => {
      const child = this.child;
      if (this.demand > 0 || !active() || !child || child.stopping || child.fault ||
          child.lateReplies.size > 0 || child.proc.exitCode !== null) return null;
      const reply = await this.command(child, { op: "prefetch", session, audio_path: audioPath, start_frame: startFrame },
        this.options.prefetchMs ?? 30_000, true);
      const window = reply.window;
      if (!Array.isArray(window) || window[0] !== startFrame || window[1] !== startFrame + 30 * 16000 ||
          typeof reply.inference_s !== "number" || !Number.isFinite(reply.inference_s) || typeof reply.tokens !== "number") {
        throw new ParakeetServiceError("INVALID", reply, "Parakeet prefetch reply mismatch");
      }
      return { window: [window[0], window[1]], tokens: reply.tokens, inferenceS: reply.inference_s };
    });
  }

  /** Drops a take's early windows. Never loads the model; a missing child has none. */
  async discardPrefetch(session: string): Promise<void> {
    await this.serial(async () => {
      const child = this.child;
      if (!child || child.stopping || child.fault || child.proc.exitCode !== null) return;
      await this.command(child, { op: "discard", session }, this.options.prefetchMs ?? 5000, true);
    }).catch(() => {});
  }

  private async transcribeDemanded(audioPath: string, background?: { deadline: number; signal?: AbortSignal }, prefetchSession?: string): Promise<ParakeetResponse> {
    return this.residency.use(() => this.serial(async () => {
      background?.signal?.throwIfAborted();
      const child = background ? this.child : await this.ensure();
      if (!child || (background && (child.stopping || child.fault || child.lateReplies.size > 0 ||
          child.proc.exitCode !== null || (!this.options.command && !this.options.canLaunch?.())))) {
        throw new Error("Resident Parakeet is unavailable for file transcription");
      }
      const budgetMs = background && Math.floor(background.deadline - performance.now());
      if (budgetMs !== undefined && budgetMs <= 0) throw new Error("Parakeet file decode budget exhausted");
      try {
        const result = await this.command(child, {
          op: "transcribe", audio_path: audioPath, ...(budgetMs === undefined ? {} : { budget_ms: budgetMs }),
          ...(prefetchSession === undefined || background ? {} : { prefetch_session: prefetchSession }),
        }, budgetMs === undefined ? this.options.requestMs ?? 120_000 : budgetMs + 2_000, background !== undefined);
        if (child.fault) throw child.fault;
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
        return result as unknown as ParakeetResponse;
      } catch (error) {
        if (!background) await this.stopPreserving(error);
        throw error;
      }
    }));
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
    try { await this.serial(() => this.stopChild()); }
    catch (error) { this.notify("error", "cleanup-unconfirmed"); throw error; }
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
  if (!expected || !/^[1-9][0-9]*$/.test(expected) || Number(expected) <= 1 || Number(expected) !== process.ppid || !isCurrentProcessLockOwner()) return false;
  daemonParent = Number(expected);
  return true;
}

export const parakeetServer = new ParakeetServer({ canLaunch: () => daemonParent !== null && process.ppid === daemonParent && isCurrentProcessLockOwner(),
  onState: (phase, error) => {
    if (phase === "sleeping") confirmRecognizerCleanup("parakeet");
    if (error === "cleanup-unconfirmed") markRecognizerCleanupUnconfirmed("parakeet");
    noteRecognizerEngine("parakeet", { phase, ...(phase === "ready" ? { available: true } : {}), error: error ?? null });
  } });
export async function shutdownParakeetEngines(): Promise<void> {
  // Also abort a one-shot Whisper fallback, before a failing P request can
  // dispatch another model during daemon shutdown.
  ownerShutdown.abort();
  await parakeetServer.shutdown();
}
process.on("exit", () => { ownerShutdown.abort(); parakeetServer.killOnExit(); });
