import { setTimeout as delay } from "node:timers/promises";

// Leave time for player admission within the six-second first-audio budget.
const CLONE_STARTUP_LIMIT_MS = 5900;
// Faster reads can optionally use the full measured reserve.
const SCALE_CLONE_STARTUP_WITH_SPEED = false;

function cloneStartupLimitMs(speed: number): number {
  return SCALE_CLONE_STARTUP_WITH_SPEED && speed > 1 ? Infinity : CLONE_STARTUP_LIMIT_MS;
}

export interface CloneReadBufferOptions {
  chars: readonly number[];
  /** The clone adapter may synthesize several pieces for one playback file. */
  requests?: readonly number[];
  /** The audio duration reported by synthesis already reflects this playback speed. */
  speed: number;
  /** Admission and preparation time already spent on this request. */
  elapsedMs?: number;
  now?: () => number;
  sleep?(ms: number, signal: AbortSignal): Promise<void>;
}

/** Forecast the largest future deadline deficit using this read's measured work and audio. */
export function createCloneReadBuffer({
  chars, requests, speed, elapsedMs = 0, now = () => performance.now(),
  sleep = (ms, signal) => delay(ms, undefined, { signal }),
}: CloneReadBufferOptions) {
  const budgetEnd = now() + cloneStartupLimitMs(speed);
  let deadline = budgetEnd - elapsedMs;
  const nominalAudioPerChar = 65 / speed;
  let requestOverheadMs = 1200;
  // Seed from E1 after fixed T28 work. The first-audio cap may release playback before this forecast clears.
  let workPerChar = 44;
  let audioPerChar = nominalAudioPerChar;
  let bufferedAudio = 0;

  return {
    now,
    timeLeft: () => Math.max(0, deadline - now()),
    async waitForDeadline(signal: AbortSignal) {
      try { await sleep(Math.max(0, deadline - now()), signal); }
      catch (error) { if (!signal.aborted) throw error; }
    },
    observe(index: number, workMs: number, audioMs: number, prepared: boolean) {
      if (index === 0 && prepared) deadline = budgetEnd - Math.max(elapsedMs, workMs);
      bufferedAudio += audioMs;
      const length = Math.max(1, chars[index]);
      const requestCount = requests?.[index] ?? 1;
      // A tiny opening can finish quickly even when the engine is slow per character.
      const fastOpening = index === 0 && workMs < Math.min(requestCount * requestOverheadMs, length * 20);
      if (fastOpening) requestOverheadMs = workMs / (2 * requestCount);
      // A short heading is noisy evidence for the body. Weight by length and cap
      // the gain so a single measurement cannot discard the earlier samples.
      const gain = fastOpening ? 1 : Math.min(0.5, length / 200);
      const variableWork = Math.max(0, workMs - requestCount * requestOverheadMs);
      workPerChar += gain * (variableWork / length - workPerChar);
      audioPerChar += gain * (audioMs / length - audioPerChar);
    },
    canStart(bufferedChunks: number) {
      // Use measured audio only to lower the forecast. Short clauses and encoded
      // pauses can play longer per character than the still unrendered body.
      const playbackPerChar = Math.min(audioPerChar, nominalAudioPerChar);
      let timeLeft = bufferedAudio - Math.min(requestOverheadMs, 1000);
      for (let index = bufferedChunks; index < chars.length; index++) {
        const length = chars[index];
        // Allow for callback variation and account for every provider request.
        timeLeft -= (requests?.[index] ?? 1) * requestOverheadMs + length * workPerChar * 1.1;
        if (timeLeft < 0) return false;
        timeLeft += length * playbackPerChar;
      }
      return true;
    },
  };
}
