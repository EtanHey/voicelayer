import { readFileSync, unlinkSync } from "fs";
import { throwIfAbortedSafe } from "../abort";
import { resolveBinaryAsync } from "../resolve-binary";
import { parseWavAudioInfo } from "../stt-pause-map";
import { runAudioCommand } from "./long-read-audio";

export type PreparedSeek = { offsetMs: number; sliceFile?: string };

const WORD_SEEK_TAIL_MS = 250;
let sliceCounter = 0;
export function disposeSeekSlice(file?: string): void {
  if (file) { try { unlinkSync(file); } catch {} }
}

/** Preflight a replacement without stopping the player that owns the utterance. */
export async function prepareSeekSlice(file: string, offsetMs: number, signal: AbortSignal): Promise<string | undefined> {
  throwIfAbortedSafe(signal);
  if (offsetMs === 0) return undefined;
  return renderSeekWave(file, offsetMs, signal);
}

async function renderSeekWave(file: string, offsetMs: number, signal: AbortSignal): Promise<string> {
  const slice = `${file}.${process.pid}-${++sliceCounter}.seek.wav`;
  try {
    const ffmpeg = await resolveBinaryAsync("ffmpeg");
    throwIfAbortedSafe(signal);
    if (!ffmpeg) throw new Error("ffmpeg unavailable for seek");
    // Trim decoded audio so MP3 gapless delay and seek-table rounding cannot
    // shift the cut away from the published word coordinate.
    await runAudioCommand([ffmpeg, "-nostdin", "-y", "-i", file, "-ss", String(offsetMs / 1000),
      "-vn", "-c:a", "pcm_s16le", slice], signal);
    return slice;
  } catch (error) {
    disposeSeekSlice(slice);
    throw error;
  }
}

export async function prepareSeekPosition(file: string, offsetMs: number, signal: AbortSignal,
  preserveWord: boolean): Promise<PreparedSeek> {
  const sliceFile = await prepareSeekSlice(file, offsetMs, signal);
  if (!sliceFile || !preserveWord) return { offsetMs, sliceFile };
  try {
    // FFmpeg can exit successfully with zero data frames if the published timing
    // runs past decoded EOF. Measure the source's decoded samples before retrying.
    if (parseWavAudioInfo(readFileSync(sliceFile))) return { offsetMs, sliceFile };
  } catch (error) {
    disposeSeekSlice(sliceFile);
    throw error;
  }
  disposeSeekSlice(sliceFile);

  let decodedFile: string;
  try {
    decodedFile = await renderSeekWave(file, 0, signal);
  } catch {
    // The native helper can still try the source. Cancellation must cancel the seek.
    throwIfAbortedSafe(signal);
    return { offsetMs: 0 };
  }
  try {
    const audio = parseWavAudioInfo(readFileSync(decodedFile));
    if (!audio) return { offsetMs: 0 };
    const bytesPerFrame = audio.channels * audio.bitsPerSample / 8;
    const decodedMs = audio.dataSize / bytesPerFrame / audio.sampleRate * 1000;
    const landing = Math.max(0, Math.min(offsetMs, decodedMs - WORD_SEEK_TAIL_MS));
    return { offsetMs: landing, sliceFile: await prepareSeekSlice(decodedFile, landing, signal) };
  } finally {
    disposeSeekSlice(decodedFile);
  }
}
