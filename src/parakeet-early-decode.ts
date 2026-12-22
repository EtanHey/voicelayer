/**
 * p1 capture decode (draft, OFF unless VOICELAYER_PARAKEET_EARLY_DECODE is truthy).
 *
 * While a push-to-talk dictation take is still recording, decode the Parakeet
 * plan windows that are already complete, so release leaves only the tail.
 * The worker keeps each window keyed by its plan geometry and the SHA-256 of
 * its PCM; the take's final whole-file decode reuses a window only when the
 * final input holds the identical bytes at the identical position. Anything
 * else (trim, silence-expiry cut, pause rewrite, a crashed worker, another
 * take) is a cache miss and decoded exactly as today. Correctness never
 * depends on this file's bookkeeping; only the speed-up does.
 */
import { randomUUID } from "crypto";
import { closeSync, mkdirSync, openSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { getStateDir } from "./paths";
import { parakeetServer, type ParakeetPrefetchReply } from "./parakeet-server";
import { recognizerPreference } from "./recognizer-state";

export const EARLY_DECODE_ENV = "VOICELAYER_PARAKEET_EARLY_DECODE";
const SAMPLE_RATE = 16000;
/** The worker's plan grid: 30 s windows every 28 s (`chunk_plan`). */
export const EARLY_WINDOW_FRAMES = 30 * SAMPLE_RATE;
export const EARLY_STEP_FRAMES = 28 * SAMPLE_RATE;
/**
 * Window k is decoded once the take holds its start + 40.5 s. From then on a
 * release at the captured length keeps window k whole: the worker only extends
 * a window when the remainder after it is under 12.5 s (start + 28 + 12.5).
 */
export const EARLY_READY_FRAMES = 40.5 * SAMPLE_RATE;
/** Matches the worker's PREFETCH_MAX_WINDOWS (about 15 minutes of take). */
export const EARLY_MAX_WINDOWS = 32;

export function earlyDecodeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[EARLY_DECODE_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on" || raw === "yes";
}

export interface EarlyDecodeDeps {
  prefetch(path: string, startFrame: number, session: string, active: () => boolean): Promise<ParakeetPrefetchReply | null>;
  discard(session: string): Promise<void>;
  /** Private directory for one window file at a time. */
  directory?: () => string;
}

export interface EarlyDecodeStats {
  /** Windows the worker decoded and holds for this take. */
  prefetched: number;
  /** Windows passed over because a transcription waited or the take ended. */
  skipped: number;
  /** Worker inference spent on early windows; wasted if the take is discarded. */
  inferenceMs: number;
  failure: string | null;
}

type Phase = "capturing" | "released" | "discarded";

export class EarlyDecodeSession {
  readonly id = randomUUID();
  readonly stats: EarlyDecodeStats = { prefetched: 0, skipped: 0, inferenceMs: 0, failure: null };
  private phase: Phase = "capturing";
  private buffer = new Uint8Array(4 * EARLY_WINDOW_FRAMES);
  private bytes = 0;
  private nextWindow = 0;
  private running: Promise<void> | null = null;

  constructor(private readonly deps: EarlyDecodeDeps) {}

  get capturedFrames(): number { return this.bytes / 2; }
  /** Resolves when no early window is being written or decoded (tests, bench). */
  async settled(): Promise<void> { while (this.running) await this.running; }

  /** Same chunks, same order as the take's PCM. Never throws into capture. */
  push(chunk: Uint8Array): void {
    if (this.phase !== "capturing" || chunk.byteLength === 0) return;
    try {
      if (this.bytes + chunk.byteLength > this.buffer.byteLength) {
        const grown = new Uint8Array(Math.max(this.buffer.byteLength * 2, this.bytes + chunk.byteLength));
        grown.set(this.buffer.subarray(0, this.bytes));
        this.buffer = grown;
      }
      this.buffer.set(chunk, this.bytes);
      this.bytes += chunk.byteLength;
      this.pump();
    } catch (error) { this.fail(error); }
  }

  /** The take stopped; its final decode may reuse what is held. Returns the session id. */
  release(): string {
    if (this.phase === "capturing") this.phase = "released";
    return this.id;
  }

  /** Cancel, no speech, error, abort, or after the final decode: drop held windows. Idempotent. */
  discard(): void {
    const first = this.phase !== "discarded";
    this.phase = "discarded";
    this.buffer = new Uint8Array(0);
    if (first) void this.deps.discard(this.id).catch(() => {});
  }

  private fail(error: unknown): void {
    this.stats.failure ??= error instanceof Error ? error.name : "unknown";
  }

  private pump(): void {
    if (this.running || this.phase !== "capturing" || this.stats.failure) return;
    if (this.nextWindow >= EARLY_MAX_WINDOWS) return;
    const start = this.nextWindow * EARLY_STEP_FRAMES;
    if (this.capturedFrames < start + EARLY_READY_FRAMES) return;
    this.nextWindow++;
    const pcm = this.buffer.slice(start * 2, (start + EARLY_WINDOW_FRAMES) * 2);
    this.running = this.decode(start, pcm).finally(() => { this.running = null; this.pump(); });
  }

  private async decode(start: number, pcm: Uint8Array): Promise<void> {
    const directory = this.deps.directory?.() ?? join(getStateDir(), "parakeet-inputs");
    const path = join(directory, `early-${this.id}-${start}.wav`);
    let written = false;
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const fd = openSync(path, "wx", 0o400);
      written = true;
      try { writeFileSync(fd, wavBytes(pcm)); } finally { closeSync(fd); }
      const reply = await this.deps.prefetch(path, start, this.id, () => this.phase === "capturing");
      if (reply) {
        this.stats.prefetched++;
        this.stats.inferenceMs += reply.inferenceS * 1000;
      } else this.stats.skipped++;
    } catch (error) {
      // No retry: the final decode covers this window exactly as today.
      this.fail(error);
    } finally {
      if (written) { try { unlinkSync(path); } catch {} }
    }
  }
}

/**
 * The daemon's session for one VoiceBar push-to-talk take, or undefined when the
 * switch is off or Parakeet is not the selected recognizer. A prefetch never
 * loads the model: with no resident child it is skipped.
 */
export function liveEarlyDecodeSession(env: NodeJS.ProcessEnv = process.env): EarlyDecodeSession | undefined {
  if (!earlyDecodeEnabled(env) || recognizerPreference().recognizer !== "parakeet") return undefined;
  return new EarlyDecodeSession({
    prefetch: (path, start, session, active) => parakeetServer.prefetchWindow(path, start, session, active),
    discard: session => parakeetServer.discardPrefetch(session),
  });
}

function wavBytes(pcm: Uint8Array): Uint8Array {
  const out = new Uint8Array(44 + pcm.byteLength);
  const view = new DataView(out.buffer);
  const tag = (offset: number, text: string) => { for (let i = 0; i < 4; i++) out[offset + i] = text.charCodeAt(i); };
  tag(0, "RIFF"); view.setUint32(4, 36 + pcm.byteLength, true); tag(8, "WAVE");
  tag(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, SAMPLE_RATE, true); view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  tag(36, "data"); view.setUint32(40, pcm.byteLength, true);
  out.set(pcm, 44);
  return out;
}
