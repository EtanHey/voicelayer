import { rmdir, unlink, writeFile } from "node:fs/promises";
import { asPresenceMaintenance } from "./model-residency";
import { parakeetServer, type ParakeetServer } from "./parakeet-server";
import { createSnapshotPaths } from "./file-transcription";
import { beginRecognizerRequestAfterMaintenance, finishRecognizerRequest, recognizerPreference, recognizerRecovery } from "./recognizer-state";

const second = 32_000, stride = 28 * second, size = 30 * second;
type Wav = (pcm: Uint8Array) => Uint8Array;
const selected = () => (recognizerRecovery()?.engine ?? recognizerPreference().recognizer) === "parakeet";

// The capture loop only advances the byte count. Do the copy in a later turn, from
// the admitted chunks, including a partial first/last chunk when necessary.
export function copyWindow(chunks: Uint8Array[], index: number, skip: number): Uint8Array {
  const pcm = new Uint8Array(size);
  for (let at = 0; at < size; index++, skip = 0) {
    const part = chunks[index]!.subarray(skip, skip + size - at);
    pcm.set(part, at);
    at += part.length;
  }
  return pcm;
}

export class RecordingWindows {
  static start(wav: Wav, active: () => boolean, server = parakeetServer, enabled = selected) {
    return process.env.VOICELAYER_STT_WINDOWS_AHEAD === "0" ? undefined : new RecordingWindows(wav, active, server, enabled);
  }

  readonly counts = { sent: 0, used: 0, missed: 0 };
  private readonly ended = new AbortController();
  private startByte = 0;
  private index = 0;
  private chunkStart = 0;
  settled = Promise.resolve();

  private constructor(private wav: Wav, private active: () => boolean,
    private server: ParakeetServer, private enabled: () => boolean) {}

  keep(chunks: Uint8Array[], bytes: number): void {
    // chunk_plan folds a tail shorter than 12.5s. Leave takes through 40.5s alone.
    if (bytes <= this.startByte + 40.5 * second || this.ended.signal.aborted) return;
    const start = this.startByte;
    this.startByte += stride;
    if (!this.server.loaded) return;
    this.settled = this.settled.then(() => new Promise<void>(resolve => setImmediate(resolve)))
      .then(() => asPresenceMaintenance(() => this.send(chunks, start)))
      .catch(() => {}); // Optional work. The final request always has the original audio.
  }

  private async send(chunks: Uint8Array[], start: number) {
    const wanted = () => !this.ended.signal.aborted && this.server.loaded && this.enabled() && this.active();
    if (!wanted()) return;
    while (this.chunkStart + chunks[this.index]!.length <= start) {
      this.chunkStart += chunks[this.index++]!.length;
    }
    const bytes = this.wav(copyWindow(chunks, this.index, start - this.chunkStart));
    // The daemon startup sweep also finds this WAV if the process dies mid-write.
    const { directory, path } = await createSnapshotPaths();
    try {
      await writeFile(path, bytes, { mode: 0o600, flag: "wx" });
      if (!wanted()) return;
      await beginRecognizerRequestAfterMaintenance(this.ended.signal);
      try { await this.server.wake(path, wanted, this.counts); }
      finally { finishRecognizerRequest(); }
    } finally {
      try { await unlink(path); } finally { await rmdir(directory); }
    }
  }

  end(): void { this.ended.abort(); }

  finish(): void {
    this.end();
    if (!this.counts.sent) return;
    void asPresenceMaintenance(() => this.server.forgetWindows(this.counts)).catch(() => {});
    console.error(`[voicelayer] windows_ahead ${JSON.stringify(this.counts)}`);
  }
}
