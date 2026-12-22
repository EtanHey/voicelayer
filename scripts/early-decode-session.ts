/**
 * p1 capture decode study, bench only. Nothing in src/ imports this file, so
 * no daemon path can start an early window.
 *
 * Fed a take's PCM in real time, it decodes each Parakeet plan window as soon
 * as it is final, so a release leaves only the tail. The worker keys each held
 * window by its plan geometry and the SHA-256 of its PCM; the final whole-file
 * decode reuses a window only on identical bytes at the identical position,
 * otherwise it decodes as today.
 *
 * Study shortcuts that live use must not copy (PR "Before live use"): windows
 * are handed over through a file, the take's PCM is held whole in memory, and
 * an early window can hold the serial worker for up to one window decode.
 */
import { randomUUID } from "crypto";
import { closeSync, mkdirSync, openSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import type { ParakeetPrefetchReply } from "../src/parakeet-server";

const SAMPLE_RATE = 16000;
/** The worker's plan grid: 30 s windows every 28 s (`chunk_plan`). */
const WINDOW_FRAMES = 30 * SAMPLE_RATE;
const STEP_FRAMES = 28 * SAMPLE_RATE;
/** Window k is final once the take holds its start + 28 s + 12.5 s. */
const READY_FRAMES = 40.5 * SAMPLE_RATE;
/** Matches the worker's PREFETCH_MAX_WINDOWS. */
const MAX_WINDOWS = 32;

export interface EarlyDecodeDeps {
  prefetch(path: string, startFrame: number, session: string, active: () => boolean): Promise<ParakeetPrefetchReply | null>;
  discard(session: string): Promise<void>;
  /** Private directory for one window file at a time. */
  directory: string;
}

export interface EarlyDecodeStats {
  prefetched: number;
  /** Passed over because a transcription waited or the take ended. */
  skipped: number;
  inferenceMs: number;
  failure: string | null;
}

export class EarlyDecodeSession {
  readonly id = randomUUID();
  readonly stats: EarlyDecodeStats = { prefetched: 0, skipped: 0, inferenceMs: 0, failure: null };
  private capturing = true;
  private discarded = false;
  private buffer = new Uint8Array(4 * WINDOW_FRAMES);
  private bytes = 0;
  private nextWindow = 0;
  private running: Promise<void> | null = null;

  constructor(private readonly deps: EarlyDecodeDeps) {}

  async settled(): Promise<void> { while (this.running) await this.running; }

  push(chunk: Uint8Array): void {
    if (!this.capturing || chunk.byteLength === 0) return;
    if (this.bytes + chunk.byteLength > this.buffer.byteLength) {
      const grown = new Uint8Array(Math.max(this.buffer.byteLength * 2, this.bytes + chunk.byteLength));
      grown.set(this.buffer.subarray(0, this.bytes));
      this.buffer = grown;
    }
    this.buffer.set(chunk, this.bytes);
    this.bytes += chunk.byteLength;
    this.pump();
  }

  /** The take stopped; returns the session id its final decode names. */
  release(): string {
    this.capturing = false;
    return this.id;
  }

  /** Drops held windows in the worker. Idempotent. */
  discard(): void {
    this.capturing = false;
    this.buffer = new Uint8Array(0);
    // A session that submitted no window holds nothing in the worker.
    if (this.discarded || this.nextWindow === 0) return;
    this.discarded = true;
    void this.deps.discard(this.id).catch(() => {});
  }

  private pump(): void {
    if (this.running || !this.capturing || this.stats.failure || this.nextWindow >= MAX_WINDOWS) return;
    const start = this.nextWindow * STEP_FRAMES;
    if (this.bytes / 2 < start + READY_FRAMES) return;
    this.nextWindow++;
    const pcm = this.buffer.slice(start * 2, (start + WINDOW_FRAMES) * 2);
    this.running = this.decode(start, pcm).finally(() => { this.running = null; this.pump(); });
  }

  private async decode(start: number, pcm: Uint8Array): Promise<void> {
    const path = join(this.deps.directory, `early-${this.id}-${start}.wav`);
    let written = false;
    try {
      mkdirSync(this.deps.directory, { recursive: true, mode: 0o700 });
      const fd = openSync(path, "wx", 0o400);
      written = true;
      try { writeFileSync(fd, wavBytes(pcm)); } finally { closeSync(fd); }
      const reply = await this.deps.prefetch(path, start, this.id, () => this.capturing);
      if (reply) {
        this.stats.prefetched++;
        this.stats.inferenceMs += reply.inferenceS * 1000;
      } else this.stats.skipped++;
    } catch (error) {
      // No retry: the final decode covers this window exactly as today.
      this.stats.failure ??= error instanceof Error ? error.name : "unknown";
    } finally {
      if (written) { try { unlinkSync(path); } catch {} }
    }
  }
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
