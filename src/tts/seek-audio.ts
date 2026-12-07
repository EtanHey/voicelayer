import { readFileSync, unlinkSync } from "fs";
import { throwIfAbortedSafe } from "../abort";
import { resolveBinaryAsync } from "../resolve-binary";
import { parseWavAudioInfo } from "../stt-pause-map";
import { runAudioCommand } from "./long-read-audio";

export type PreparedSeek = { offsetMs: number; sliceFile?: string };

let sliceCounter = 0;
export function disposeSeekSlice(file?: string): void {
  if (file) { try { unlinkSync(file); } catch {} }
}

/** Preflight a replacement without stopping the player that owns the utterance. */
export async function prepareSeekSlice(file: string, offsetMs: number, signal: AbortSignal): Promise<string | undefined> {
  throwIfAbortedSafe(signal);
  if (offsetMs === 0) return undefined;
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
    // runs past decoded EOF. Replay the source so that the clicked word is heard.
    if (parseWavAudioInfo(readFileSync(sliceFile))) return { offsetMs, sliceFile };
    disposeSeekSlice(sliceFile);
    return { offsetMs: 0 };
  } catch (error) {
    disposeSeekSlice(sliceFile);
    throw error;
  }
}
