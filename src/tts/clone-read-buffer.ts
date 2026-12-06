export interface CloneReadBufferOptions {
  chars: readonly number[];
  /** The clone adapter may synthesize several pieces for one playback file. */
  requests?: readonly number[];
  /** The audio duration reported by synthesis already reflects this playback speed. */
  speed: number;
  now?: () => number;
}

/** Forecast the largest future deadline deficit using this read's measured work and audio. */
export function createCloneReadBuffer({ chars, requests, speed, now = () => performance.now() }: CloneReadBufferOptions) {
  const nominalAudioPerChar = 65 / speed;
  let requestOverheadMs = 1200;
  // E1's weighted callback rate after the estimated fixed work of each T28 piece.
  // The read updates this seed whenever it finishes another uncached callback.
  let workPerChar = 44;
  let audioPerChar = nominalAudioPerChar;
  let bufferedAudio = 0;

  return {
    now,
    observe(index: number, workMs: number, audioMs: number) {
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
