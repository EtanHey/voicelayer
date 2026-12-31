import { describe, expect, it } from "bun:test";
import {
  RECORDING_PAUSE_TAIL_BYTES,
  RecordingPauseGate,
} from "../recording-pause";

// One VAD chunk of 16 kHz mono PCM16: 512 samples, 32 ms.
const CHUNK = new Uint8Array(1024);

describe("RecordingPauseGate", () => {
  it("keeps ~200 ms after the click, then admits nothing until resume", () => {
    expect(RECORDING_PAUSE_TAIL_BYTES).toBe(6400); // 200 ms * 16 kHz * 2 bytes
    const gate = new RecordingPauseGate(1_000);
    for (let i = 0; i < 10; i++) expect(gate.admit(CHUNK)).toEqual(CHUNK);
    expect(gate.pause(1_400)).toBe(true);
    expect(gate.pause(1_401)).toBe(false); // already paused
    const tail = Array.from({ length: 7 }, () => gate.admit(CHUNK));
    expect(tail).toEqual(Array(7).fill(CHUNK)); // 7 * 1024 >= 6400: the word in flight is kept
    expect(gate.isDropping()).toBe(true);
    for (let i = 0; i < 20; i++) expect(gate.admit(CHUNK)).toBeNull();
    expect(gate.resume(3_400)).toBe(true);
    expect(gate.resume(3_401)).toBe(false);
    expect(gate.admit(CHUNK)).toEqual(CHUNK);
    expect(gate.spans(4_000)).toEqual([
      { start_ms: 400, end_ms: 2_400, audio_offset_ms: 544, dropped_ms: 640 },
    ]);
  });

  it("freezes the active clock while paused, so deadlines skip paused time", () => {
    const gate = new RecordingPauseGate(0);
    expect(gate.activeNow(5_000)).toBe(5_000);
    gate.pause(5_000);
    expect(gate.activeNow(65_000)).toBe(5_000);
    gate.resume(65_000);
    expect(gate.activeNow(70_000)).toBe(10_000);
    gate.pause(80_000);
    gate.resume(81_000);
    expect(gate.activeNow(90_000)).toBe(29_000);
  });

  it("closes an open span when the take ends while paused", () => {
    const gate = new RecordingPauseGate(0);
    gate.admit(CHUNK);
    gate.pause(100);
    for (let i = 0; i < 9; i++) gate.admit(CHUNK);
    expect(gate.spans(900)).toEqual([
      { start_ms: 100, end_ms: 900, audio_offset_ms: 256, dropped_ms: 64 },
    ]);
  });

  it("a resume inside the tail drops nothing and still records the span", () => {
    const gate = new RecordingPauseGate(0);
    gate.pause(10);
    gate.admit(CHUNK);
    gate.resume(40);
    gate.admit(CHUNK);
    expect(gate.spans(50)).toEqual([
      { start_ms: 10, end_ms: 40, audio_offset_ms: 32, dropped_ms: 0 },
    ]);
  });

  // Samples numbered from `first`, so a lost or moved one shows.
  const numbered = (first: number) => new Uint8Array(new Int16Array(512).map((_, i) => first + i).buffer);
  const samples = (part: Uint8Array | null) => part ? [...new Int16Array(part.buffer, part.byteOffset, part.byteLength / 2)] : [];

  it("a resume inside a chunk keeps every sample after it", () => {
    const gate = new RecordingPauseGate(0, 0);
    gate.pause(0, 0);
    gate.resume(10, 2 * (512 + 1)); // One sample into the second chunk; the daemon has read nothing yet.
    expect(gate.admit(numbered(0))).toBeNull();
    expect(samples(gate.admit(numbered(512)))).toEqual(Array.from({ length: 511 }, (_, i) => 513 + i));
    expect(samples(gate.admit(numbered(1024)))).toHaveLength(512);
    expect(gate.spans(20)[0]).toMatchObject({ audio_offset_ms: 0, dropped_ms: 32 });
  });

  it("sound read past the resume before the click arrived comes back", () => {
    const gate = new RecordingPauseGate(0, 0);
    gate.pause(0);
    for (let chunk = 0; chunk < 4; chunk++) expect(gate.admit(numbered(chunk * 512))).toBeNull();
    gate.resume(10, 2 * 1000); // He resumed at sample 1000; 2048 were already read and dropped.
    expect(gate.reclaim().flatMap(samples)).toEqual(Array.from({ length: 1048 }, (_, i) => 1000 + i));
    expect(gate.reclaim()).toEqual([]);
    expect(gate.spans(20)[0]).toMatchObject({ dropped_ms: Math.round(1000 / 16) });
  });

  it("counts in the recorder's own bytes at another rate", () => {
    const gate = new RecordingPauseGate(0, 0);
    gate.pause(0, 0);
    gate.resume(10, 3072 / 2); // 48 kHz: half a chunk of 1536 source samples.
    expect(samples(gate.admit(numbered(0), 3072))).toEqual(Array.from({ length: 256 }, (_, i) => 256 + i));
  });
});
