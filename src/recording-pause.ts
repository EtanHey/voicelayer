/**
 * Recording pause (Etan, 2026-11-08): read something aloud mid-dictation without it being captured, then
 * continue the same take. The gate sits where the recorder's PCM enters the take, so the recorder keeps
 * running and nothing is restarted. Model: formal/ptt-silence-timeout (NoPausedAudio, UnpausedRetained,
 * NoTimeoutDuringPause, StopCancelFromPaused, PausedSpansClosed).
 */

const SAMPLE_RATE = 16000;
const BYTES_PER_SAMPLE = 2;
const BYTES_PER_MS = (SAMPLE_RATE * BYTES_PER_SAMPLE) / 1000;

/** Audio kept after a Pause click so the word being spoken at the click is not clipped. */
export const RECORDING_PAUSE_TAIL_MS = 200;
export const RECORDING_PAUSE_TAIL_BYTES = RECORDING_PAUSE_TAIL_MS * BYTES_PER_MS;

/**
 * One paused span, for the archive's `paused_spans`. `start_ms`/`end_ms` are wall time since the recorder
 * opened; `audio_offset_ms` is where in the kept audio the cut sits; `dropped_ms` is how much audio was not
 * kept. A span with `dropped_ms: 0` was resumed inside the click tail.
 */
export interface RecordingPauseSpan {
  start_ms: number;
  end_ms: number;
  audio_offset_ms: number;
  dropped_ms: number;
}

// Resume names a moment VoiceBar has captured and the daemon may already have read past, by a scheduling delay.
const RECLAIM_BYTES = 30 * SAMPLE_RATE * BYTES_PER_SAMPLE;

const toMs = (bytes: number) => Math.round(bytes / BYTES_PER_MS);

interface Cut {
  startMs: number;
  endMs: number | null;
  // The dropped stretch in the recorder's own bytes: after the click tail, up to where Resume was clicked.
  from: number;
  to: number;
  keptAtBytes: number | null;
  droppedBytes: number;
}

interface Dropped { chunk: Uint8Array; at: number; sourceBytes: number }

// Cuts where he clicked, in the recorder's own bytes. VoiceBar says how much it had captured at the click, because
// the daemon may be seconds behind and must not drop words from before it. sox says nothing: then the click is where
// the daemon has read to.
export class RecordingPauseGate {
  private seenBytes = 0;
  private admittedBytes = 0;
  private pausedAtMs: number | null = null;
  private pausedTotalMs = 0;
  private readonly cuts: Cut[] = [];
  // The last seconds an open pause dropped, in memory only.
  private recent: Dropped[] = [];

  constructor(
    private readonly startedAtMs: number,
    private readonly tailBytes = RECORDING_PAUSE_TAIL_BYTES,
    private readonly soxBytesPerSample?: number,
  ) {}

  isPaused(): boolean {
    return this.pausedAtMs !== null;
  }

  readPosition(pendingBytes: number): number {
    return this.seenBytes + pendingBytes;
  }

  // True once the click tail is spent: from here on the take gets no audio until resume.
  isDropping(): boolean {
    return this.isPaused() && this.seenBytes >= this.cuts.at(-1)!.from;
  }

  pause(nowMs: number, atBytes = this.seenBytes): boolean {
    if (this.isPaused()) return false;
    this.pausedAtMs = nowMs;
    this.cuts.push({ startMs: nowMs, endMs: null, from: atBytes + this.tailBytes, to: Infinity, keptAtBytes: null, droppedBytes: 0 });
    return true;
  }

  resume(nowMs: number, atBytes = this.seenBytes): boolean {
    if (!this.isPaused()) return false;
    this.close(nowMs, atBytes);
    return true;
  }

  // Once, right after resume: sound from after the click that was already dropped. It belongs to the take.
  reclaim(): Uint8Array[] {
    const cut = this.cuts.at(-1);
    const parts = this.recent.splice(0).flatMap(({ chunk, at, sourceBytes }) => {
      const part = chunk.slice(offsetIn(chunk, at, sourceBytes, cut!.to));
      return part.byteLength > 0 ? [part] : [];
    });
    for (const part of parts) {
      cut!.droppedBytes -= part.byteLength;
      this.admittedBytes += part.byteLength;
    }
    return parts;
  }

  // The part of a normalized PCM chunk that joins the take, or null. Called in capture order, once per chunk.
  // `sourceBytes` is the same stretch before resampling. The click tail ends on a whole chunk; a resume may fall
  // inside one, and every sample after it stays.
  admit(chunk: Uint8Array, sourceBytes = chunk.byteLength): Uint8Array | null {
    const at = this.seenBytes;
    this.seenBytes += sourceBytes;
    let from = at;
    for (const cut of this.cuts) {
      if (from < cut.from && at < cut.to) continue;
      cut.keptAtBytes ??= this.admittedBytes;
      const before = offsetIn(chunk, at, sourceBytes, from, this.soxBytesPerSample);
      from = Math.max(from, Math.min(cut.to, this.seenBytes));
      cut.droppedBytes += offsetIn(chunk, at, sourceBytes, from, this.soxBytesPerSample) - before;
    }
    const part = chunk.slice(offsetIn(chunk, at, sourceBytes, from, this.soxBytesPerSample));
    if (part.byteLength === 0 && this.isPaused()) {
      this.recent.push({ chunk, at, sourceBytes });
      while (this.recent.length * chunk.byteLength > RECLAIM_BYTES) this.recent.shift();
    }
    this.admittedBytes += part.byteLength;
    return part.byteLength > 0 ? part : null;
  }

  // Wall time minus time spent paused; it stands still during a pause. Silence deadlines use this clock.
  activeNow(nowMs: number): number {
    const current = this.pausedAtMs === null ? 0 : Math.max(0, nowMs - this.pausedAtMs);
    return nowMs - this.pausedTotalMs - current;
  }

  // Every span, an open one closed at `nowMs` (a take that ends while paused). Nothing is admitted after this.
  spans(nowMs: number): RecordingPauseSpan[] {
    if (this.isPaused()) this.close(nowMs, Infinity);
    return this.cuts.map((cut) => ({
      start_ms: Math.max(0, cut.startMs - this.startedAtMs),
      end_ms: Math.max(0, cut.endMs! - this.startedAtMs),
      audio_offset_ms: toMs(cut.keptAtBytes ?? this.admittedBytes),
      dropped_ms: toMs(cut.droppedBytes),
    }));
  }

  private close(nowMs: number, atBytes: number): void {
    const cut = this.cuts.at(-1)!;
    this.pausedTotalMs += Math.max(0, nowMs - this.pausedAtMs!);
    this.pausedAtMs = null;
    cut.endMs = nowMs;
    cut.to = atBytes;
    if (this.seenBytes >= cut.to) cut.keptAtBytes ??= this.admittedBytes;
  }
}

// Where a moment, counted in the recorder's own bytes, falls inside a normalized chunk: whole samples.
function offsetIn(chunk: Uint8Array, at: number, sourceBytes: number, moment: number, soxBytesPerSample?: number): number {
  if (moment <= at) return 0;
  if (moment >= at + sourceBytes) return chunk.byteLength;
  // SoX output sample i starts at i * stride in the source. Keep the first
  // sample starting at or after Resume, even in a short final block.
  if (soxBytesPerSample !== undefined) {
    return Math.min(chunk.byteLength, Math.ceil((moment - at) / soxBytesPerSample) * BYTES_PER_SAMPLE);
  }
  return Math.floor(((chunk.byteLength / BYTES_PER_SAMPLE) * (moment - at)) / sourceBytes) * BYTES_PER_SAMPLE;
}
