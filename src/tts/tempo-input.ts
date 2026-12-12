import { accessSync, closeSync, constants, openSync, readSync, rmSync } from "node:fs";
import { runSpeechGeneration } from "./generation-process";

/**
 * w11 (2.4.17): scaled-rate reads lost chunk tails. SoX's MP3 decoder ignores the gapless (LAME/Xing) tag, so
 * `sox <chunk>.mp3 ... tempo` starts 1681 samples (70 ms at 24 kHz) late and drops the last 0..~530 samples of the
 * chunk; on real clone reads 1-2 chunks per read lost an audible tail. The scaled paths therefore hand SoX a WAV that
 * Core Audio decoded (`afconvert`), the same ExtAudioFile decode the 1x native helper plays. Measured on the M1
 * (16 file lengths x 3 encoders x 0.75/1.5/2x, 20 ms tone ending 60 samples before EOF): SoX-from-MP3 lost the tone on
 * 4-9 of 16 lengths at 1.5x/2x; afconvert-then-SoX lost 0 everywhere, and on our gapless-tagged chunks
 * (`encodePCMToMp3`) its tempo output starts on time and is exactly D/rate long. On a raw FFmpeg-written MP3 Core
 * Audio starts 576 samples late, which is what the 1x helper plays too, so every speed shares one decode.
 * afconvert ships with macOS, and both scaled SoX paths are macOS-only. If it is missing, cannot start, fails or
 * outlives its deadline, the SoX input is the original file (the old behaviour), logged once. Cancellation rejects.
 */
export const AFCONVERT_PATH = "/usr/bin/afconvert";

/**
 * w11 r2: a decode gets 3 s. Measured afconvert at 20 ms for a 5 s chunk and 30 ms for a 30 s chunk on the M1, so this
 * is 100x the longest normal decode and still covers a starved host (T17 measured waveform decode ~50x slower). The
 * shortest player watchdog budget is 30 s (2 x remaining audio / rate + 30 s), so a hung decoder falls back to the MP3
 * long before the watchdog fails the clip.
 */
export const TEMPO_DECODE_TIMEOUT_MS = 3_000;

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

function remove(path: string): void {
  try { rmSync(path, { force: true }); } catch {}
}

/**
 * Decode `source` to `output` for SoX. Returns `output`, or `source` when no decode is needed or the decode cannot
 * finish (missing decoder, launch error, failure, deadline): those log once and fall back. The decoder's process group
 * is reaped and a partial `output` removed before this settles. An aborted `signal` rejects.
 */
export async function decodeTempoInput(source: string, output: string, signal: AbortSignal,
  decoder: string | null = tempoInputDecoder(), timeoutMs = TEMPO_DECODE_TIMEOUT_MS): Promise<string> {
  signal.throwIfAborted();
  if (!needsTempoInputDecode(source)) return source;
  if (!decoder) { noteTempoInputFallback("afconvert unavailable"); return source; }
  const begun = performance.now();
  let exit: number;
  try {
    exit = await runSpeechGeneration(tempoInputDecodeArgv(decoder, source, output), signal, timeoutMs);
  } catch (error) {
    remove(output);
    if (signal.aborted) throw error;
    noteTempoInputFallback(`afconvert could not run: ${error instanceof Error ? error.message : String(error)}`);
    return source;
  }
  if (exit === 0) return output;
  remove(output);
  noteTempoInputFallback(performance.now() - begun >= timeoutMs
    ? `afconvert exceeded ${timeoutMs} ms` : `afconvert exited ${exit}`);
  return source;
}

type Player = { pid: number; exited: Promise<number>; kill(signal?: number | NodeJS.Signals): void };

/** A per-file player that decodes its input first. `started` settles true when the player process is spawned. */
export interface TempoInputPlayback {
  readonly pid: number;
  readonly exited: Promise<number>;
  readonly started: Promise<boolean>;
  kill(signal?: number | NodeJS.Signals): void;
}

let sequence = 0;
const SIGNAL_EXIT: Record<string, number> = { SIGTERM: 143, SIGKILL: 137, SIGINT: 130 };

/**
 * Streaming SoX `play` on Core Audio's decode, without blocking the event loop. Returned at once so the queue owns the
 * playback while the input decodes: `kill` during the decode aborts it (decoder reaped, partial removed) and no player
 * starts. After the decode the player starts only if `owns()` still holds, so Stop/pause/seek/Ask always win. The
 * decoded WAV sits beside the source and is removed when the player exits. `pid` is a stable negative placeholder.
 */
export function playWithTempoInput(source: string, argvFor: (input: string) => string[], options: {
  /**
   * Asked once the input is decoded, before SoX may start. A promise lets the owner hold the start while something
   * newer (a pending seek) decides; `kill()` during that wait settles the handle without spawning.
   */
  owns?: () => boolean | Promise<boolean>;
  spawn?: (argv: string[]) => Player;
  decoder?: string | null;
  timeoutMs?: number;
} = {}): TempoInputPlayback {
  const spawn = options.spawn ?? ((argv: string[]) => Bun.spawn(argv, { stdout: "ignore", stderr: "ignore" }));
  const controller = new AbortController();
  const started = Promise.withResolvers<boolean>();
  const exited = Promise.withResolvers<number>();
  const placeholder = -(++sequence);
  let child: Player | undefined;
  let stopped: number | NodeJS.Signals | undefined;
  const stopCode = () => typeof stopped === "number" ? 128 + stopped : SIGNAL_EXIT[stopped ?? "SIGTERM"] ?? 143;
  void (async () => {
    let input: string;
    try {
      input = await decodeTempoInput(source, `${source}.${process.pid}-${-placeholder}.tempo.wav`, controller.signal,
        options.decoder, options.timeoutMs);
    } catch {
      started.resolve(false); exited.resolve(stopCode()); return;
    }
    const dispose = () => { if (input !== source) remove(input); };
    let owned = stopped === undefined;
    if (owned && options.owns) {
      try { owned = await options.owns(); } catch { owned = false; }
    }
    if (stopped !== undefined || !owned) {
      dispose(); started.resolve(false); exited.resolve(stopCode()); return;
    }
    try {
      child = spawn(argvFor(input));
    } catch {
      dispose(); started.resolve(false); exited.resolve(1); return;
    }
    started.resolve(true);
    child.exited.then(code => { dispose(); exited.resolve(code); }, () => { dispose(); exited.resolve(1); });
  })();
  return {
    // The queue keys termination on pid, so it never changes; it is never used to signal a process.
    pid: placeholder,
    exited: exited.promise,
    started: started.promise,
    kill(signal = "SIGTERM") {
      if (child) { child.kill(signal); return; }
      stopped ??= signal;
      controller.abort();
    },
  };
}
