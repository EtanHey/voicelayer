/**
 * edge-tts health check and retry logic.
 *
 * Problem: edge-tts fails randomly with exit code 2 (network issues,
 * module not found, rate limiting). This causes voice_speak and voice_ask
 * to crash without recovery.
 *
 * Solution:
 * - Health check: find a Python that imports edge-tts and keep the last one that worked
 * - Retry: on failure, retry once before giving up
 * - Never hang: always return an error instead of blocking
 */

import { readFileSync, unlinkSync } from "fs";
import { failureHint, isUnverified, rememberSuccessfulSynthesis, resolvePython3Path } from "./edge-python";
import { abortErrorFor, throwIfAbortedSafe } from "./abort";
import type { WordBoundary } from "./socket-protocol";

export { checkEdgeTTSHealth, getPython3Path, resetHealthCache, resolvePython3Path } from "./edge-python";

const SYNTH_TIMEOUT_MS = 30_000; // 30s hard timeout per synthesis attempt

interface SynthesizeResult {
  success: boolean;
  attempts: number;
  audioFile?: string;
  wordBoundaries?: WordBoundary[];
  durationMs?: number;
  error?: string;
}

/**
 * Build the argv for the edge-tts word-timing script.
 *
 * AIDEV-NOTE: All caller-controlled values (--text, --voice, --rate) MUST be
 * passed in `--flag=value` form, never the two-token `--flag value` form.
 * Python argparse treats a two-token value that begins with `-` and is not a
 * negative number — e.g. text "-hello", "-h", or a lone "--word" — as a stray
 * option and aborts with exit code 2 ("expected one argument"). Because the
 * exit is deterministic, both the original attempt and the retry hit it, and the
 * failure surfaced as the misleading "edge-tts failed after 2 attempts (exit
 * code 2). Is edge-tts installed?" — even though edge-tts was installed and fine.
 * The `=` form binds the value to the flag unconditionally (argparse splits on
 * the first `=`), so any text — including one starting with a dash — passes
 * through verbatim. This was the root cause of intermittent voice_speak/voice_ask
 * failures (the intermittency was just which utterances happened to start with a
 * dash-led single token).
 */
export function buildEdgeTTSArgs(
  python3: string,
  scriptPath: string,
  text: string,
  voice: string,
  rate: string,
  audioFile: string,
  metadataFile: string,
  prosody?: EdgeProsody,
): string[] {
  return [
    python3,
    scriptPath,
    `--text=${text}`,
    `--voice=${voice}`,
    `--rate=${rate}`,
    // write paths are absolute (start with "/"), never dash-led, but keep the
    // =-form for consistency so no argument can ever be re-interpreted as a flag.
    `--write-media=${audioFile}`,
    `--write-metadata=${metadataFile}`,
    ...(prosody ? [`--pitch=${prosody.pitch}`, `--volume=${prosody.volume}`] : []),
  ];
}

/** Edge honours one top-level prosody per request; emphasized utterances are their own request. */
export interface EdgeProsody { pitch: string; volume: string }

function parseWordBoundaries(metadataFile: string): WordBoundary[] {
  try {
    const metaRaw = readFileSync(metadataFile, "utf-8");
    return metaRaw
      .trim()
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => {
        const parsed = JSON.parse(line);
        return {
          offset_ms: Math.round(parsed.offset / 10000),
          duration_ms: Math.round(parsed.duration / 10000),
          text: parsed.text as string,
        };
      });
  } catch {
    return [];
  }
}

/**
 * Synthesize with edge-tts, retrying once on failure.
 * Returns a result object instead of throwing, so callers can handle gracefully.
 */
export async function synthesizeWithRetry(
  text: string,
  voice: string,
  rate: string,
  audioFile: string,
  scriptPath: string,
  maxRetries = 1,
  signal?: AbortSignal,
  prosody?: EdgeProsody,
): Promise<SynthesizeResult> {
  const metadataFile = audioFile.replace(".mp3", ".meta.ndjson");
  let lastError = "";
  throwIfAbortedSafe(signal);
  let attempted = "";

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt > 0) {
      try { unlinkSync(metadataFile); } catch {}
    }
    const python = await resolvePython3Path(attempt > 0, signal);
    throwIfAbortedSafe(signal);
    if (!python) {
      const error = lastError ? `${lastError} using ${attempted}. ${failureHint()}` : failureHint();
      return { success: false, attempts: attempt, error };
    }
    attempted = python;
    if (attempt > 0) {
      console.error(
        `[voicelayer] edge-tts retry ${attempt}/${maxRetries} for: "${text.slice(0, 50)}..."`,
      );
    }

    try {
      const synth = Bun.spawn(
        buildEdgeTTSArgs(
          attempted,
          scriptPath,
          text,
          voice,
          rate,
          audioFile,
          metadataFile,
          prosody,
        ),
        { env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } },
      );

      const killOnExit = () => { try { synth.kill("SIGKILL"); } catch {} };
      process.once("exit", killOnExit);
      let timedOut = false;
      let escalation: ReturnType<typeof setTimeout> | undefined;
      const kill = () => {
        try { synth.kill("SIGTERM"); } catch {}
        clearTimeout(escalation);
        escalation = setTimeout(() => { try { synth.kill("SIGKILL"); } catch {} }, 250);
      };
      const timeout = setTimeout(() => { timedOut = true; kill(); }, SYNTH_TIMEOUT_MS);
      signal?.addEventListener("abort", kill, { once: true });
      let exitCode: number;
      try {
        if (signal?.aborted) kill();
        // Reap the child before retry/cleanup; a killed generation cannot write late files.
        exitCode = await synth.exited;
        throwIfAbortedSafe(signal);
        if (timedOut) exitCode = -1;
      } finally {
        process.removeListener("exit", killOnExit);
        clearTimeout(timeout);
        clearTimeout(escalation);
        signal?.removeEventListener("abort", kill);
      }

      if (exitCode === -1) {
        lastError = `edge-tts timed out after ${SYNTH_TIMEOUT_MS / 1000}s`;
        console.error(
          `[voicelayer] ${lastError} (attempt ${attempt + 1}/${maxRetries + 1})`,
        );
        continue;
      }

      if (exitCode === 0) {
        rememberSuccessfulSynthesis(attempted);
        const wordBoundaries = parseWordBoundaries(metadataFile);
        try {
          unlinkSync(metadataFile);
        } catch {}

        return {
          success: true,
          attempts: attempt + 1,
          audioFile,
          wordBoundaries,
        };
      }

      lastError = `exit code ${exitCode}`;
      console.error(
        `[voicelayer] edge-tts failed with ${lastError} (attempt ${attempt + 1}/${maxRetries + 1})`,
      );
    } catch (err) {
      if (signal?.aborted) {
        try { unlinkSync(metadataFile); } catch {}
        throw abortErrorFor(signal);
      }
      lastError = err instanceof Error ? err.message : String(err);
      console.error(`[voicelayer] edge-tts spawn error: ${lastError}`);
    }
  }

  // All retries exhausted
  try {
    unlinkSync(metadataFile);
  } catch {}

  const current = await resolvePython3Path(true, signal);
  throwIfAbortedSafe(signal);
  const base = `edge-tts synthesis failed after ${maxRetries + 1} attempts (${lastError}) using ${attempted}.`;
  const hint = !current || isUnverified(current) ? failureHint() : current !== attempted
    ? `Switched to ${current} for the next request.`
    : "edge-tts is importable, check for a runtime/network error.";

  return {
    success: false,
    attempts: maxRetries + 1,
    error: base + " " + hint,
  };
}
