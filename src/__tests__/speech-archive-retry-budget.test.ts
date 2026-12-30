import { expect, jest, spyOn, test } from "bun:test";
import { beginSpeechArchive, settleSpeechArchivesForUpdate } from "../speech-archive-live";
import { speechArchiveWriter } from "../speech-archive-writer";
import type { SpeakArchiveContext } from "../speak-archive";
import { fixtureCheckpoint } from "./long-read-fixture-barriers";

for (const persistent of [false, true]) {
  test(`speech update hold settles after ${persistent ? "persistent" : "transient"} completion IO_ERROR`, async () => {
    // Only this synthetic receipt uses the stub. No real worker opens its archive.
    const context = { id: crypto.randomUUID() } as SpeakArchiveContext;
    const original = speechArchiveWriter.write.bind(speechArchiveWriter);
    let attempts = 0, recovering = false;
    const writer = spyOn(speechArchiveWriter, "write").mockImplementation(async (...args) => {
      const [key, operation] = args;
      if (key !== context.id) return original(...args);
      if (operation.kind === "move" && operation.to === "completed") {
        attempts++;
        if (!recovering && (persistent || attempts <= 2)) throw Error("IO_ERROR");
      }
      return { context };
    });
    jest.useFakeTimers();
    const archive = beginSpeechArchive("synthetic", context);
    try {
      archive.playerStarted();
      await archive.settled();
      expect(archive.failures).toHaveLength(0);
      archive.finish("completed", "fixture");
      await archive.settled();
      expect(attempts).toBe(1);
      let outcome = "pending";
      void settleSpeechArchivesForUpdate(archive).then(
        () => { outcome = "durable"; },
        error => { outcome = error.message; },
      );
      // Drain each retry's promise chain before advancing to its next wake-up.
      await fixtureCheckpoint();
      for (let step = 0; step < 600; step++) {
        jest.advanceTimersByTime(100);
        await fixtureCheckpoint();
      }
      const atMinute = attempts;
      jest.advanceTimersByTime(1000);
      await fixtureCheckpoint();
      expect(outcome).toBe(persistent ? "UPDATE_GATE_ARCHIVE_UNKNOWN" : "durable");
      expect(atMinute).toBeGreaterThanOrEqual(3);
      expect(atMinute).toBeLessThan(60);
      expect(attempts).toBe(atMinute);
    } finally {
      // Wake even an unbounded retry driver before restoring the real writer.
      recovering = true;
      try { await archive.retryFailed(); await fixtureCheckpoint(); }
      finally { jest.useRealTimers(); writer.mockRestore(); }
    }
  }, 3000);
}
