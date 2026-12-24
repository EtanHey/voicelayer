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

// Cuts where he clicked, in the recorder's own bytes. VoiceBar says how much it had captured at the click, because
// the daemon may be seconds behind and must not drop words from before it. sox says nothing: then the click is where
// the daemon has read to.
export class RecordingPauseGate {
  private seenBytes = 0;
  private admittedBytes = 0;
  private pausedAtMs: number | null = null;
  private pausedTotalMs = 0;
  private readonly cuts: Cut[] = [];

  constructor(
    private readonly startedAtMs: number,
    private readonly tailBytes = RECORDING_PAUSE_TAIL_BYTES,
  ) {}

  isPaused(): boolean {
    return this.pausedAtMs !== null;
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

  // Whether a normalized PCM chunk joins the take. Called in capture order, once per chunk.
  // `sourceBytes` is the same stretch before resampling.
  admit(bytes: number, sourceBytes = bytes): boolean {
    const at = this.seenBytes;
    this.seenBytes += sourceBytes;
    for (const cut of this.cuts) {
      if (at < cut.from && at < cut.to) continue;
      cut.keptAtBytes ??= this.admittedBytes;
      if (at < cut.to) {
        cut.droppedBytes += bytes;
        return false;
      }
    }
    this.admittedBytes += bytes;
    return true;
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
