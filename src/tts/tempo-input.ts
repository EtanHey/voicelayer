import { accessSync, closeSync, constants, openSync, readSync, rmSync } from "node:fs";

/**
 * w11 (2.4.17): scaled-rate reads lost chunk tails. SoX's MP3 decoder ignores the gapless (LAME/Xing) tag, so
 * `sox <chunk>.mp3 ... tempo` starts 1681 samples (70 ms at 24 kHz) late and drops the last 0..~530 samples of the
 * chunk; on real clone reads 1-2 chunks per read lost an audible tail. The scaled paths therefore hand SoX a WAV that
 * Core Audio decoded (`afconvert`), the same ExtAudioFile decode the 1x native helper plays. Measured on the M1
 * (16 file lengths x 3 encoders x 0.75/1.5/2x, 20 ms tone ending 60 samples before EOF): SoX-from-MP3 lost the tone on
 * 4-9 of 16 lengths at 1.5x/2x; afconvert-then-SoX lost 0 everywhere, and on our gapless-tagged chunks
 * (`encodePCMToMp3`) its tempo output starts on time and is exactly D/rate long. On a raw FFmpeg-written MP3 Core
 * Audio starts 576 samples late, which is what the 1x helper plays too, so every speed shares one decode.
 * afconvert ships with macOS, and both scaled SoX paths are macOS-only. If it is missing or fails, the SoX input is
 * the original file (the old behaviour), logged once.
 */
export const AFCONVERT_PATH = "/usr/bin/afconvert";

let decoderCache: string | null | undefined;
let loggedFallback = false;

/** The Core Audio decoder for SoX tempo input, or null where it does not exist. */
export function tempoInputDecoder(): string | null {
  if (decoderCache === undefined) {
    decoderCache = null;
    if (process.platform === "darwin") {
      try { accessSync(AFCONVERT_PATH, constants.X_OK); decoderCache = AFCONVERT_PATH; } catch {}
    }
  }
  return decoderCache;
}

/** Float32 WAV at the source rate and channel count: SoX reads it sample-exact. */
export function tempoInputDecodeArgv(decoder: string, source: string, output: string): string[] {
  return [decoder, "-f", "WAVE", "-d", "LEF32", source, output];
}

/** A WAV source (seek slices, pre-rendered audio) already reaches SoX sample-exact; only compressed audio is decoded. */
export function needsTempoInputDecode(source: string): boolean {
  if (/\.wav$/i.test(source)) return false;
  let fd: number | undefined;
  try {
    fd = openSync(source, "r");
    const header = Buffer.alloc(12);
    if (readSync(fd, header, 0, 12, 0) === 12 && header.toString("ascii", 0, 4) === "RIFF" &&
        header.toString("ascii", 8, 12) === "WAVE") return false;
  } catch {} finally {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
  }
  return true;
}

export function noteTempoInputFallback(reason: string): void {
  if (loggedFallback) return;
  loggedFallback = true;
  console.warn(`[tts] Scaled playback decodes MP3 with SoX (${reason}); chunk tails can be cut at this speed.`);
}

let sequence = 0;

/**
 * Streaming SoX `play` input: decode beside the source and return the WAV, or the source itself when no decode is
 * needed or possible. The caller removes a returned path that differs from `source` once the player exits.
 * Synchronous so the player clock starts when SoX starts (a 30 s chunk decodes in about 30 ms).
 */
export function decodeTempoInputSync(source: string, decoder: string | null = tempoInputDecoder(),
  timeoutMs = 5_000): string {
  if (!needsTempoInputDecode(source)) return source;
  if (!decoder) { noteTempoInputFallback("afconvert unavailable"); return source; }
  const output = `${source}.${process.pid}-${++sequence}.tempo.wav`;
  try {
    const run = Bun.spawnSync(tempoInputDecodeArgv(decoder, source, output),
      { env: process.env, stdout: "ignore", stderr: "ignore", timeout: timeoutMs });
    if (run.exitCode === 0) return output;
    noteTempoInputFallback(`afconvert exited ${run.exitCode ?? run.signalCode ?? "abnormally"}`);
  } catch {
    noteTempoInputFallback("afconvert could not start");
  }
  try { rmSync(output, { force: true }); } catch {}
  return source;
}
