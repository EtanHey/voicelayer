import { speechArchiveWriter, type ArchiveWrite } from "./speech-archive-writer";
import { unlinkSync } from "fs";
import { Worker } from "node:worker_threads";
import type { SpeakArchiveContext } from "./speak-archive";
import type { SpeechState } from "./speech-state";

const liveArchives = new Map<string, LiveSpeechArchive>();
// One shared durability wait gets a finite backoff budget. Exhaustion keeps
// the writes and audio holds for explicit recovery and refuses update admission.
const MAX_DURABILITY_RETRIES = 12;
const deterministicWriteFailures = new Set(["CONFLICT", "FINALIZED", "INVALID_INPUT", "UNSAFE_PATH", "CORRUPT_METADATA"]);
const writeFailureCodes = new Set([...deterministicWriteFailures, "IO_ERROR", "WRITE_UNCERTAIN", "SYNC_UNCERTAIN", "ARCHIVE_WORKER_FAILED", "ARCHIVE_IO_FAILED"]);

const retainedAudio = new Map<string, Set<ArchiveWrite>>();
const cleanupRequested = new Set<string>();
/** Playback cleanup waits until every source hold is durably copied or permanently dropped. */
export function unlinkSpeechAudio(file: string): void {
  if (retainedAudio.get(file)?.size) { cleanupRequested.add(file); return; }
  unlinkSync(file);
}
function releaseAudio(operation: Extract<ArchiveWrite, { kind: "audio" }>): void {
  const holds = retainedAudio.get(operation.file);
  holds?.delete(operation);
  if (holds?.size) return;
  retainedAudio.delete(operation.file);
  if (cleanupRequested.delete(operation.file)) { try { unlinkSync(operation.file); } catch {} }
}
export interface SynthesisDiagnostics {
  rate: string | null;
  attempts: string[];
  unavailable: string[];
  fallbackReason: string | null;
}
export class LiveSpeechArchive {
  private readonly root = process.env.QA_VOICE_RECORDINGS_DIR;
  private state: SpeechState = "preparing";
  private storedContext?: SpeakArchiveContext;
  private tail: Promise<void> = Promise.resolve();
  private droppedWrite = false;
  private durableWaiters = new Set<() => void>();
  private durability?: Promise<void>;
  readonly failures: { operation: ArchiveWrite; code: string }[] = [];
  readonly key: string;
  constructor(context?: SpeakArchiveContext, text = "") {
    this.storedContext = context;
    this.key = context?.id ?? crypto.randomUUID();
    this.enqueue({ kind: "init", context, text });
  }
  get context(): SpeakArchiveContext {
    if (!this.storedContext) throw Error("Speech archive receipt is still pending; await settled()");
    return this.storedContext;
  }
  private enqueue(operation: ArchiveWrite): Promise<void> {
    return this.schedule(async () => {
      await this.retryWrites();
      if (operation.kind === "move") {
        for (let i = this.failures.length - 1; i >= 0; i--) {
          const failed = this.failures[i].operation;
          if (failed.kind !== "move" || (operation.to === "completed" && failed.to === "playing")) continue;
          this.failures.splice(i, 1);
          console.error("[speech] archive write superseded: move");
        }
      }
      await this.write(operation);
    });
  }
  private async write(operation: ArchiveWrite, retry = false): Promise<void> {
    // Completion needs the real playing edge; keep both until that edge lands.
    if (operation.kind === "move" && operation.to === "completed" && this.failures.some(
      ({ operation: failed }) => failed.kind === "move" && failed.to === "playing",
    )) {
      this.failures.push({ operation, code: "ARCHIVE_PREREQUISITE_PENDING" });
      console.error("[speech] archive write deferred: move prerequisite");
      return;
    }
    try {
      this.storedContext = (await speechArchiveWriter.write(this.key, operation, this.storedContext, this.root)).context;
      liveArchives.delete(this.key);
      liveArchives.set(this.storedContext.id, this);
      if (operation.kind === "audio") releaseAudio(operation);
    } catch (error) {
      const code = error instanceof Error && writeFailureCodes.has(error.message) ? error.message : "ARCHIVE_WRITE_FAILED";
      if (retry && deterministicWriteFailures.has(code)) {
        this.droppedWrite = true;
        // No retry will consume this temp source. Other retryable operations retain their own holds.
        if (operation.kind === "audio") releaseAudio(operation);
        console.error(`[speech] archive write dropped: ${operation.kind} ${code}`);
        return;
      }
      this.failures.push({ operation, code });
      // Keep the failure above; background retries must not flood unrelated voice diagnostics.
      if (!retry) console.error(`[speech] archive write failed: ${operation.kind}`);
    }
  }
  private async retryWrites(): Promise<void> {
    const failed = this.failures.splice(0);
    for (const { operation } of failed) await this.write(operation, true);
    // Audio/timing failures remain retryable, but cannot veto a later final status.
  }
  private schedule(run: () => Promise<void>): Promise<void> {
    liveArchives.set(this.storedContext?.id ?? this.key, this);
    const work = this.tail.then(run);
    this.tail = work;
    void work.then(() => {
      if (this.tail === work && (!this.failures.length || this.droppedWrite)) {
        for (const ready of this.durableWaiters) ready(); this.durableWaiters.clear();
      }
      if (this.tail === work && this.terminal && !this.failures.length && !this.droppedWrite) {
        liveArchives.delete(this.key);
        if (this.storedContext) liveArchives.delete(this.storedContext.id);
      }
    });
    return work;
  }
  settled(): Promise<void> { return this.tail; }
  async retryFailed(): Promise<void> {
    await this.schedule(() => this.retryWrites());
  }
  waitForDurable(): Promise<void> {
    if (this.durability) return this.durability;
    const work = this.retryUntilDurable();
    this.durability = work;
    const clear = () => { if (this.durability === work) this.durability = undefined; };
    void work.then(clear, clear);
    return work;
  }
  private async retryUntilDurable(): Promise<void> {
    let delay = 10;
    for (let retries = 0; ; retries++) {
      await this.settled();
      if (this.droppedWrite) throw Error("UPDATE_GATE_ARCHIVE_UNKNOWN");
      if (!this.failures.length) return;
      if (retries >= MAX_DURABILITY_RETRIES) throw Error("UPDATE_GATE_ARCHIVE_UNKNOWN");
      await this.retryFailed();
      if (this.droppedWrite) throw Error("UPDATE_GATE_ARCHIVE_UNKNOWN");
      if (!this.failures.length || retries + 1 === MAX_DURABILITY_RETRIES) continue;
      // Keep driving transient failures without a busy loop or another ingress.
      await new Promise<void>(resolve => {
        const ready = () => { clearTimeout(timer); this.durableWaiters.delete(ready); resolve(); };
        const timer = setTimeout(ready, delay);
        this.durableWaiters.add(ready);
      });
      delay = Math.min(delay * 2, 1000);
    }
  }
  playerStarted(): void {
    if (this.state !== "playing") this.move("playing");
    else this.enqueue({ kind: "start", at: new Date().toISOString() });
  }
  playerEnded(): void { this.enqueue({ kind: "end", at: new Date().toISOString() }); }
  move(to: SpeechState, reason: string | null = null): void {
    if (this.state === to || this.terminal) return;
    this.enqueue({ kind: "move", to, reason, at: new Date().toISOString() });
    this.state = to;
    // Keep this object until pending writes settle, including late generated audio.
  }
  get terminal(): boolean { return ["completed", "stopped", "cancelled", "failed", "interrupted"].includes(this.state); }
  finish(to: "completed" | "stopped" | "cancelled" | "failed", reason: string): void { this.move(to, reason); }
  private synthesis: SynthesisDiagnostics = { rate: null, attempts: [], unavailable: [], fallbackReason: null };
  resetSynthesisDiagnostics(): void { this.synthesis = { rate: null, attempts: [], unavailable: [], fallbackReason: null }; }
  synthesisAttempt(engine: string): void { this.synthesis.attempts.push(engine); }
  synthesisUnavailable(engine: string): void { this.synthesis.unavailable.push(engine); }
  synthesisFallback(reason: string): void { this.synthesis.fallbackReason = reason; }
  synthesisConfiguredRate(rate: string): void { this.synthesis.rate = rate; }
  synthesisDiagnostics(value?: SynthesisDiagnostics): void {
    this.resetSynthesisDiagnostics();
    if (value) this.synthesis = { ...value, attempts: [...value.attempts], unavailable: [...value.unavailable] };
  }
  generated(file: string, text: string, voice: string, profile: string, engine: string, index = 0, duration_ms: number | null = null): void {
    this.audio({ kind: "audio", file, duration_ms, generated: { text, voice, profile, engine, index, generated_at: new Date().toISOString() } });
    try {
      const words = text.trim() ? text.trim().split(/\s+/u).length : 0;
      console.error(JSON.stringify({
        event: "narration_generated", session_id: this.key,
        kind: this.storedContext?.metadata?.request_source === "ask_prompt" ? "ask" : profile === "long" ? "read" : "speak",
        engine_chosen: engine, engine_tried: this.synthesis.attempts.length ? [...this.synthesis.attempts] : null,
        engine_unavailable: [...this.synthesis.unavailable], fallback_reason: this.synthesis.fallbackReason,
        voice, configured_rate: this.synthesis.rate,
        word_count: words, audio_duration_ms: duration_ms,
        wpm: duration_ms !== null && duration_ms > 0 ? words * 60000 / duration_ms : null,
        build_sha: this.storedContext?.metadata?.build?.git_sha ?? null, chunk_index: index,
      }));
    } catch { /* Diagnostics must not prevent audio archival or playback. */ }
  }
  keepAudio(file: string, duration_ms: number | null = null): void { this.audio({ kind: "audio", file, duration_ms }); }
  private audio(operation: Extract<ArchiveWrite, { kind: "audio" }>): void {
    const holds = retainedAudio.get(operation.file) ?? new Set<ArchiveWrite>();
    retainedAudio.set(operation.file, holds);
    holds.add(operation);
    this.enqueue(operation);
  }
}
export async function flushSpeechArchives(context?: SpeakArchiveContext): Promise<void> {
  const archives = context ? [liveArchives.get(context.id)].filter((archive): archive is LiveSpeechArchive => archive !== undefined) : [...new Set(liveArchives.values())];
  for (const archive of archives) { await archive.settled(); await archive.retryFailed(); }
}
/** Only the operation's own archives can hold its admission. Successful retries release waiters. */
export async function settleSpeechArchivesForUpdate(owner: LiveSpeechArchive | SpeakArchiveContext | undefined): Promise<void> {
  const archive = owner instanceof LiveSpeechArchive ? owner : owner ? liveArchives.get(owner.id) : undefined;
  await archive?.waitForDurable();
}
export function beginSpeechArchive(text: string, context?: SpeakArchiveContext): LiveSpeechArchive {
  if (context) { const current = liveArchives.get(context.id); if (current) { current.resetSynthesisDiagnostics(); return current; } }
  const archive = new LiveSpeechArchive(context, text);
  liveArchives.set(archive.key, archive);
  return archive;
}
/** Only call after acquiring the daemon singleton; never recover another live writer. */
export function recoverSpeechArchives(): Promise<void> {
  return new Promise(resolve => {
    const worker = new Worker(new URL("./speech-archive-recovery-worker.ts", import.meta.url), { env: process.env });
    const finish = () => { clearTimeout(timeout); void worker.terminate(); resolve(); };
    let timeout = setTimeout(() => { console.error("[speech] recovery budget exhausted; remaining intents retained"); finish(); }, 5000);
    worker.on("message", ({ recovered, more }: { recovered: string[]; more: boolean }) => {
      for (const id of recovered) liveArchives.delete(id);
      if (!more) { finish(); return; }
      clearTimeout(timeout);
      timeout = setTimeout(() => { console.error("[speech] recovery budget exhausted; migration checkpoint retained"); finish(); }, 5000);
      worker.postMessage({});
    });
    worker.once("error", () => { console.error("[speech] recovery worker failed"); finish(); });
    worker.once("exit", finish);
    worker.postMessage({});
  });
}

/** Once live speech owns an entry, ingress observers share its serialized writer. */
export function finishLiveSpeechReceipt(context: SpeakArchiveContext, status: "rejected" | "failed" | "stopped", reason: string | null): boolean {
  const archive = liveArchives.get(context.id);
  if (!archive) return false;
  archive.finish(status === "stopped" ? "stopped" : "failed", status === "rejected" ? "REJECTED" : reason ?? "USER_STOP");
  return true;
}
export function cancelQueuedSpeech(context: SpeakArchiveContext): void {
  beginSpeechArchive("", context).finish("cancelled", "QUEUE_CLEARED");
}
export function interruptLiveSpeech(): void {
  for (const archive of [...liveArchives.values()]) archive.move("interrupted", "PROCESS_EXIT");
}
