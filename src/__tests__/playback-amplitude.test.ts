import { describe, expect, it, spyOn } from "bun:test";
import * as binaries from "../resolve-binary";
import { fixtureCheckpoint } from "./long-read-fixture-barriers";
import {
  PLAYBACK_AMPLITUDE_INTERVAL_MS,
  PLAYBACK_AMPLITUDE_MAX_EVENT_SAMPLES,
  buildPlaybackAmplitudeEnvelope,
  extractPlaybackAmplitudeEnvelope,
  startPlaybackAmplitudeEnvelopeExtraction,
} from "../playback-amplitude";

function pcm16(samples: number[]): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  samples.forEach((sample, index) => {
    view.setInt16(index * 2, sample, true);
  });
  return bytes;
}

describe("playback amplitude", () => {
  const maximumPcmBytes = 2_400_000;

  it("builds one truthful zero sample for a silent window", () => {
    expect(
      buildPlaybackAmplitudeEnvelope(pcm16([0, 0]), 40),
    ).toEqual({
      source: "decoded-rms",
      sample_interval_ms: PLAYBACK_AMPLITUDE_INTERVAL_MS,
      samples: [0],
    });
  });

  it("preserves fixed-scale amplitude differences across windows", () => {
    const envelope = buildPlaybackAmplitudeEnvelope(
      pcm16([1000, 1000, 8000, 8000]),
      40,
    );

    expect(envelope.source).toBe("decoded-rms");
    expect(envelope.samples).toHaveLength(2);
    expect(envelope.samples[0]).toBeGreaterThan(0);
    expect(envelope.samples[1]).toBeGreaterThan(envelope.samples[0]);
    expect(envelope.samples[1]).toBeLessThanOrEqual(1);
  });

  it("does not peak-normalize otherwise identical quiet clips", () => {
    const quiet = buildPlaybackAmplitudeEnvelope(
      pcm16([1000, 1000]),
      40,
    );
    const loud = buildPlaybackAmplitudeEnvelope(
      pcm16([8000, 8000]),
      40,
    );

    expect(loud.samples[0]).toBeGreaterThan(quiet.samples[0]);
  });

  it("decodes files to mono PCM16 at the declared sample rate", () => {
    let receivedCommand: string[] = [];
    const envelope = extractPlaybackAmplitudeEnvelope(
      "/tmp/example audio.mp3",
      (command) => {
        receivedCommand = command;
        return { exitCode: 0, stdout: pcm16([0, 0]) };
      },
    );

    expect(receivedCommand).toEqual([
      "ffmpeg",
      "-v",
      "error",
      "-i",
      "/tmp/example audio.mp3",
      "-vn",
      "-ac",
      "1",
      "-ar",
      "1000",
      "-f",
      "s16le",
      "pipe:1",
    ]);
    expect(envelope).toEqual({
      source: "decoded-rms",
      sample_interval_ms: PLAYBACK_AMPLITUDE_INTERVAL_MS,
      samples: [0],
    });
  });

  it("reports unavailable instead of inventing motion when decode fails", () => {
    expect(
      extractPlaybackAmplitudeEnvelope("/tmp/corrupt.mp3", () => ({
        exitCode: 1,
        stdout: new Uint8Array(),
      })),
    ).toEqual({
      source: "unavailable",
      sample_interval_ms: PLAYBACK_AMPLITUDE_INTERVAL_MS,
      samples: [],
    });
  });

  it("reports unavailable for an empty successful decode", () => {
    expect(
      extractPlaybackAmplitudeEnvelope("/tmp/empty.mp3", () => ({
        exitCode: 0,
        stdout: new Uint8Array(),
      })),
    ).toEqual({
      source: "unavailable",
      sample_interval_ms: PLAYBACK_AMPLITUDE_INTERVAL_MS,
      samples: [],
    });
  });

  it("rejects truncated odd-byte PCM16 instead of decoding a partial frame", () => {
    expect(
      buildPlaybackAmplitudeEnvelope(new Uint8Array([1, 0, 1]), 1000),
    ).toEqual({
      source: "unavailable",
      sample_interval_ms: PLAYBACK_AMPLITUDE_INTERVAL_MS,
      samples: [],
    });
  });

  it("rejects non-finite sample rates and intervals", () => {
    const pcm = pcm16([1000, -1000]);

    for (const sampleRate of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(buildPlaybackAmplitudeEnvelope(pcm, sampleRate).source).toBe(
        "unavailable",
      );
    }
    for (const interval of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(buildPlaybackAmplitudeEnvelope(pcm, 1000, interval).source).toBe(
        "unavailable",
      );
    }
  });

  it("rejects decoded audio beyond the 20-minute PCM duration bound", () => {
    expect(
      buildPlaybackAmplitudeEnvelope(
        new Uint8Array(maximumPcmBytes + 2),
        1000,
      ).source,
    ).toBe("unavailable");
  });

  it("downsamples long envelopes to the on-wire budget and scales the interval", () => {
    const envelope = buildPlaybackAmplitudeEnvelope(
      pcm16(Array.from({ length: 4000 }, (_, index) =>
        index < 2000 ? 1000 : 8000,
      )),
      40,
    );

    expect(envelope.source).toBe("decoded-rms");
    expect(envelope.samples).toHaveLength(PLAYBACK_AMPLITUDE_MAX_EVENT_SAMPLES);
    expect(envelope.sample_interval_ms).toBe(100);
    expect(envelope.samples.at(-1)).toBeGreaterThan(envelope.samples[0]);
    expect(
      envelope.samples.length * envelope.sample_interval_ms,
    ).toBe(100_000);
  });

  it("rejects intervals that do not contain a whole PCM sample count", () => {
    expect(
      buildPlaybackAmplitudeEnvelope(pcm16([1000, -1000]), 1000, 1.5).source,
    ).toBe("unavailable");
  });

  it("terminates asynchronous decoding as soon as PCM exceeds the byte bound", async () => {
    // The fake represents the decoder only. Binary lookup can otherwise
    // consume it as a version probe or inherit another test's resolver state.
    const resolve = spyOn(binaries, "resolveBinaryAsync").mockResolvedValue("/fixture/ffmpeg");
    const exit = Promise.withResolvers<number>();
    const signals: string[] = [];
    // @ts-ignore — focused process seam for the default async decoder.
    const spawn = spyOn(Bun, "spawn").mockImplementation(() => ({
      exited: exit.promise,
      stdout: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(maximumPcmBytes));
          controller.enqueue(new Uint8Array(1));
        },
      }),
      kill: (signal: string) => {
        signals.push(signal);
        exit.resolve(143);
      },
    }));

    try {
      const extraction = startPlaybackAmplitudeEnvelopeExtraction(
        "/tmp/oversized.mp3",
      );

      await fixtureCheckpoint();
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(signals).toEqual(["SIGTERM"]);
      expect(await extraction.result).toEqual({
        source: "unavailable",
        sample_interval_ms: PLAYBACK_AMPLITUDE_INTERVAL_MS,
        samples: [],
      });
    } finally {
      exit.resolve(143);
      spawn.mockRestore();
      resolve.mockRestore();
    }
  });
});
