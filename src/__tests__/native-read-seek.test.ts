import { describe, expect, it, spyOn } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setNarrationSource } from "../narration/source";
import * as socket from "../socket-client";
import { handleSocketCommand } from "../socket-handlers";
import type { SocketEvent } from "../socket-protocol";
import { parseWavAudioInfo } from "../stt-pause-map";
import { chunkTextForLongRead, speakLongRead, stopPlayback } from "../tts";
import { NATIVE_READ_CLIP_FAILED, NativeReadPlayer } from "../tts/native-read-player";
import { disposeSeekSlice, prepareSeekPosition } from "../tts/seek-audio";
import { TEST_TMP } from "./setup/test-tmp";

const helper = process.env.VOICELAYER_NATIVE_READ_FIXTURE;
const output = helper ? Bun.spawnSync([helper, "--check-output"], { env: process.env, stderr: "inherit" }).exitCode : undefined;
if (output === 77) console.log("SKIP muted native read seek: Core Audio has no default output device");
else if (output !== undefined && output !== 0) throw new Error(`Core Audio output probe failed (${output})`);
const sampleRate = 24_000;
const frames = sampleRate * 0.4;
const tailMs = 250;
const tailLandingMs = 150;

function wav(frameCount: number): Buffer {
  const bytes = Buffer.alloc(44 + frameCount * 2);
  bytes.write("RIFF");
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(frameCount * 2, 40);
  // A witness in the final 100 ms. The helper is always muted by the test's socket isolation.
  for (let i = sampleRate * 0.3; i < frameCount; i++) bytes.writeInt16LE(i % 64 - 32, 44 + 2 * i);
  return bytes;
}

it.skipIf(!Bun.which("ffmpeg"))("bounds a late word seek to the decoded tail and keeps its PCM", async () => {
  const source = join(TEST_TMP, "late-word-tail.wav");
  const full = wav(frames);
  writeFileSync(source, full);
  const seek = await prepareSeekPosition(source, 440, new AbortController().signal, true);
  try {
    expect(seek.offsetMs).toBe(tailLandingMs);
    const slice = readFileSync(seek.sliceFile!);
    const info = parseWavAudioInfo(slice);
    expect(info?.dataSize).toBe(sampleRate * tailMs / 1000 * 2);
    // The entire word witness comes through within this tail. Compare PCM rather than WAV metadata.
    expect(slice.subarray(info!.dataOffset, info!.dataOffset + info!.dataSize))
      .toEqual(full.subarray(44 + sampleRate * tailLandingMs / 1000 * 2));
  } finally {
    disposeSeekSlice(seek.sliceFile);
  }
});

describe.skipIf(!helper || output === 77)("muted native read seek with Core Audio", () => {
  it("reports empty and unreadable WAVs without losing the helper", async () => {
    const empty = join(TEST_TMP, "empty-read.wav");
    const unreadable = join(TEST_TMP, "unreadable-read.wav");
    const valid = join(TEST_TMP, "valid-read.wav");
    writeFileSync(empty, wav(0));
    writeFileSync(unreadable, "invalid audio");
    writeFileSync(valid, wav(frames));
    const player = new NativeReadPlayer(helper!, true, null, []);
    try {
      const emptyClip = player.start(empty, 1);
      expect(await emptyClip.started).toBe(false);
      expect(await emptyClip.audible).toBeUndefined();
      expect(await emptyClip.rendered).toBe(false);
      expect(await emptyClip.exited).toBe(NATIVE_READ_CLIP_FAILED);
      const unreadableClip = player.start(unreadable, 1);
      expect(unreadableClip.pid).toBe(emptyClip.pid);
      expect(await unreadableClip.started).toBe(false);
      expect(await unreadableClip.audible).toBeUndefined();
      expect(await unreadableClip.exited).toBe(NATIVE_READ_CLIP_FAILED);
      const successor = player.start(valid, 1);
      expect(successor.pid).toBe(emptyClip.pid);
      expect(await successor.started).toBe(true);
      expect(await successor.audible).toMatchObject({ epochMs: expect.any(Number), uptimeMs: expect.any(Number), durationMs: 400 });
      expect(await successor.exited).toBe(0);
    } finally {
      await player.close();
    }
  }, 10_000);

  it.each([
    { label: "a valid last-word offset", lastWordMs: 300, landingMs: 300 },
    { label: "a last-word offset beyond decoded EOF", lastWordMs: 440, landingMs: tailLandingMs },
    { label: "resuming a paused last-word seek beyond decoded EOF", lastWordMs: 440, landingMs: tailLandingMs, paused: true },
    { label: "scrubbing beyond decoded EOF", lastWordMs: 440, landingMs: null, scrub: true },
    { label: "an empty middle clip", lastWordMs: 300, landingMs: 300, emptyMiddle: true },
  ])("keeps reading after $label", async ({ lastWordMs, landingMs, emptyMiddle, paused, scrub }) => {
    const text = Array.from({ length: 12 }, () => "These words fill several synthetic narration chunks.").join(" ");
    const chunks = chunkTextForLongRead(text, "edge");
    expect(chunks.length).toBeGreaterThan(2);
    const events: SocketEvent[] = [];
    const publish = spyOn(socket, "broadcast").mockImplementation(event => { events.push(event); });
    const oldHelper = process.env.VOICELAYER_NATIVE_READ_PLAYER;
    process.env.VOICELAYER_NATIVE_READ_PLAYER = helper!;
    let chunkIndex = 0;
    const original = setNarrationSource({
      id: "native-seek-fixture",
      async synthesize({ text, outFile, voice }) {
        const audioFile = outFile.replace(/\.mp3$/, ".wav");
        const words = text.split(/\s+/);
        const index = chunkIndex++;
        writeFileSync(audioFile, wav(emptyMiddle && index === 1 ? 0 : frames));
        return { audioFile, voice, engine: "fixture", durationMs: 500,
          wordBoundaries: words.map((text, i) => ({
            text, offset_ms: i === words.length - 1 ? lastWordMs : 250 * i / words.length, duration_ms: 30,
          })) };
      },
    });
    let read: ReturnType<typeof speakLongRead> | undefined;
    try {
      read = speakLongRead(text, { engine: "edge", voice: "fixture", rate: "+0%" });
      expect(await read.started).toEqual({});
      const first = events.find(event => event.type === "speech_words" && event.utteranceId === read!.id && event.wordOffset === 0);
      if (first?.type !== "speech_words") throw new Error("Missing first chunk's word timings");
      if (paused) expect(await handleSocketCommand({ cmd: "pause" })).toMatchObject({ outcome: "accept" });
      const seek = scrub ? { cmd: "seek", offset_ms: lastWordMs } as const
        : { cmd: "speech_seek", utteranceId: read.id, wordIndex: first.words.length - 1 } as const;
      expect(await handleSocketCommand(seek)).toMatchObject({ outcome: "accept", offset_ms: lastWordMs });
      if (paused) expect(await handleSocketCommand({ cmd: "resume" })).toMatchObject({ outcome: "accept" });
      expect(await read.completion).toEqual({});
      const speaking = events.flatMap(event => event.type === "state" && event.state === "speaking" &&
        event.playback_offset_ms !== undefined && event.long_read?.id === read!.id
        ? [{ index: event.long_read.chunk_index, offset: event.playback_offset_ms }] : []);
      const expected = [
        { index: 0, offset: 0 }, ...(landingMs === null ? [] : [{ index: 0, offset: landingMs }]),
        emptyMiddle ? { index: 2, offset: 1000 } : { index: 1, offset: 500 },
      ];
      expect(speaking.slice(0, expected.length)).toEqual(expected);
      expect(speaking.at(-1)?.index).toBe(chunks.length - 1);
      if (emptyMiddle || scrub) expect(events).toContainEqual(expect.objectContaining({
        type: "playback_outcome", status: "skipped", reason: "player-error",
      }));
    } finally {
      stopPlayback();
      await read?.playerExited;
      if (original) setNarrationSource(original);
      if (oldHelper === undefined) delete process.env.VOICELAYER_NATIVE_READ_PLAYER;
      else process.env.VOICELAYER_NATIVE_READ_PLAYER = oldHelper;
      publish.mockRestore();
    }
  }, 15_000);
});
