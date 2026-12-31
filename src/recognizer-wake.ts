/**
 * Wake the recognizer while he speaks. After a break the first decode is slow (M4, takes of 5-30 s:
 * median 0.4 s within 2 minutes of the last take, 3.6 s after 10 minutes or first of the day), and a
 * model that was only loaded has never decoded. One silent decode as he begins hides that cost.
 *
 * It may never cost him anything:
 *  - it is called after the first captured audio, so not even its settings read precedes the microphone;
 *  - fire and forget: nothing waits for it, and no error leaves this module;
 *  - a wake-up that has not begun when the recording ends, or when a real decode is waiting, never begins;
 *  - a real decode waits at most EARLY_YIELD_MS for a silent one, and shares the outcome of a load;
 *  - it is maintenance: in use for the busy and unload guards, never voice use for the away clock.
 */
import { access, mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { asPresenceMaintenance } from "./model-residency";
import { parakeetServer, type WakeOutcome } from "./parakeet-server";
import { getStateDir } from "./paths";
import { isCurrentProcessLockOwner } from "./process-lock";
import { beginRecognizerRequestAfterMaintenance, finishRecognizerRequest, readRecognizerStatus, recognizerPreference, recognizerRecovery, recognizerRecoveryWhisper, type Recognizer } from "./recognizer-state";
import { ensureServer } from "./whisper-server";

/** Under 2 minutes decodes are fast; from 2 to 10 minutes 4 of 11 already took over 1 s (w91 cold.txt). */
export const WAKE_AFTER_IDLE_MS = 120_000;

export interface RecognizerWakeDeps {
  engine(): Recognizer;
  parakeet: Pick<typeof parakeetServer, "isAvailable" | "decodeIdleMs" | "wake">;
  /** Whisper's server is this daemon's, installed and not running. */
  whisperAsleep(): boolean;
  loadWhisper(): Promise<unknown>;
  /** The admission every transcription takes: waits for a load in progress, refuses during a switch. */
  admit(signal: AbortSignal): Promise<void>;
  release(): void;
  silence(): Promise<string>;
  now(): number;
  log(row: Record<string, unknown>): void;
}

/** One second of digital silence, kept in the state directory. */
async function silentWav(): Promise<string> {
  const path = join(getStateDir(), "recognizer-wake.wav");
  try { await access(path); return path; } catch { /* first wake-up on this Mac */ }
  const bytes = 32_000, wav = Buffer.alloc(44 + bytes);
  wav.write("RIFF", 0); wav.writeUInt32LE(36 + bytes, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16_000, 24); wav.writeUInt32LE(32_000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write("data", 36); wav.writeUInt32LE(bytes, 40);
  await mkdir(getStateDir(), { recursive: true, mode: 0o700 });
  const partial = `${path}.${process.pid}.tmp`;
  await writeFile(partial, wav, { mode: 0o600 });
  await rename(partial, path);
  return path;
}

// Built per call: parakeet-server imports input.ts, which imports this module, so nothing here may read it at load.
const defaults = (): RecognizerWakeDeps => ({
  engine: () => recognizerRecovery()?.engine ?? recognizerPreference().recognizer,
  parakeet: parakeetServer,
  whisperAsleep: () => {
    // The one-shot CLI and the cloud backend keep no local server to load.
    if (/^(whisper|wispr)$/i.test(process.env.QA_VOICE_STT_BACKEND?.trim() ?? "") || !isCurrentProcessLockOwner()) return false;
    const whisper = readRecognizerStatus().engines.whisper;
    return whisper.phase === "sleeping" && whisper.assets_present;
  },
  loadWhisper: () => ensureServer(),
  admit: signal => beginRecognizerRequestAfterMaintenance(signal),
  release: () => finishRecognizerRequest(),
  silence: silentWav,
  now: () => performance.now(),
  // Like recognizer_decode, keep SQLite's writer wait off the capture loop.
  log: row => console.error(`[voicelayer] ${JSON.stringify({ event: "recognizer_wake", t_ms: Date.now(), ...row })}`),
});

export interface RecognizerWake {
  /** The recording ended for any reason: a wake-up that has not begun is dropped. */
  captureEnded(): void;
  /** For tests; a take never waits for it. */
  readonly settled: Promise<void>;
}

/** Once per recording, when its first audio is in. A warm recognizer is left alone and logs nothing. */
export function wakeRecognizerAtRecordingStart(overrides: Partial<RecognizerWakeDeps> = {}): RecognizerWake {
  const deps = { ...defaults(), ...overrides };
  const ended = new AbortController();
  const run = async (): Promise<void> => {
    await null; // The capture loop goes on first.
    const started = deps.now();
    let engine: Recognizer | null = null, idleMs: number | null = null;
    let status: WakeOutcome | "failed" = "failed", error: string | null = null;
    try {
      engine = deps.engine();
      if (engine === "whisper" ? !deps.whisperAsleep() : !deps.parakeet.isAvailable()) return;
      const idle = () => engine === "parakeet" ? deps.parakeet.decodeIdleMs() : null;
      idleMs = idle();
      const due = () => {
        const current = idle();
        return !ended.signal.aborted && (current === null || current >= WAKE_AFTER_IDLE_MS);
      };
      if (!due()) return;
      await asPresenceMaintenance(async () => {
        const path = engine === "parakeet" ? await deps.silence() : "";
        if (ended.signal.aborted) { status = "yielded"; return; }
        await deps.admit(ended.signal);
        try {
          // A failed return may have restored Whisper while this wake waited for admission.
          if (engine === "parakeet") status = recognizerRecoveryWhisper() ? "yielded" : await deps.parakeet.wake(path, due);
          // Load only: Whisper encodes a full 30 s window even for silence, and a short take would wait behind it.
          else { await deps.loadWhisper(); status = "loaded"; }
        } finally { deps.release(); }
      });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "unknown";
      if (ended.signal.aborted && message.startsWith("STT request cancelled")) status = "yielded";
      else error = message.slice(0, 200);
    }
    // idle_s null: not loaded, or loaded and never used. before_capture_end: done before the recording closed.
    deps.log({ engine, status, idle_s: idleMs === null ? null : Math.round(idleMs / 1000),
      wake_ms: Math.round(deps.now() - started), before_capture_end: !ended.signal.aborted, error });
  };
  const settled = run().catch(() => {}); // A row that cannot be written is not the take's problem.
  return { captureEnded: () => ended.abort(), settled };
}
