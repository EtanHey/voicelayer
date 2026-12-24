// Dictations no daemon take came for (w99): a second take cancelled while the first still finished, a refused `record`,
// or a take nobody fetched in time. VoiceBar writes each as a WAV into the state directory; here it reaches the
// archive, and only then is the file removed. Swift side: `flow-bar/Sources/VoiceBar/KeptTakes.swift`.
import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { archiveVoiceBarUntranscribedRecording, createWavBuffer, toTakePCM } from "./input";
import { getStateDir } from "./paths";
import { broadcast } from "./socket-client";

const NAME = /^kept-(\d{1,15})-(cancelled|captured)-[A-Za-z0-9-]{1,64}\.wav$/;
const WAV_HEADER_BYTES = 44;
const BYTES_PER_SAMPLE = 2;

export function keptTakesDirectory(): string { return join(getStateDir(), "kept-takes"); }

// Returns how many reached the archive. A file that fails stays for the next try, so nothing is lost by an error here.
export function archiveKeptTakes(directory = keptTakesDirectory()): number {
  if (!existsSync(directory)) return 0;
  let archived = 0;
  for (const name of readdirSync(directory).sort()) {
    const match = NAME.exec(name);
    if (!match) continue; // Still being written.
    const file = join(directory, name);
    try {
      const { sound, sampleRate, channels } = readWav(readFileSync(file));
      const pcm = toTakePCM(sound, sampleRate, channels);
      const path = archiveVoiceBarUntranscribedRecording({
        createdAt: new Date(Number(match[1])), audioBytes: createWavBuffer(pcm), source: "voicebar",
        silenceMode: "standard", pushToEnd: true, durationMs: Math.round(pcm.byteLength / 32),
        backend: "not-transcribed", reason: match[2] as "cancelled" | "captured",
      });
      unlinkSync(file);
      archived++;
      broadcast({ type: "archive_metadata_updated", recording_path: join(path, "audio.wav") });
    } catch (error) {
      console.error(`[voicelayer] A dictation VoiceBar kept could not be archived yet: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (archived > 0) console.error(`[voicelayer] ${archived} dictation(s) VoiceBar had kept are in the archive`);
  return archived;
}

function readWav(file: Buffer): { sound: Uint8Array; sampleRate: number; channels: number } {
  if (file.length < WAV_HEADER_BYTES || file.toString("latin1", 0, 4) !== "RIFF" || file.toString("latin1", 8, 16) !== "WAVEfmt " ||
      file.readUInt16LE(20) !== 1 || file.readUInt16LE(34) !== 16 || file.toString("latin1", 36, 40) !== "data") {
    throw new Error("not a 16-bit WAV file");
  }
  const channels = file.readUInt16LE(22), sampleRate = file.readUInt32LE(24);
  if (channels < 1 || channels > 64 || sampleRate < 8000 || sampleRate > 384_000) throw new Error("unsupported WAV format");
  const sound = new Uint8Array(file.subarray(WAV_HEADER_BYTES));
  if (sound.byteLength < channels * BYTES_PER_SAMPLE) throw new Error("no sound in the file");
  return { sound, sampleRate, channels };
}
