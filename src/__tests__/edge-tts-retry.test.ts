import { useFixtureEdgePython } from "./setup/edge-python";
import { describe, it, expect, afterEach } from "bun:test";
import { TEST_TMP } from "./setup/test-tmp";

useFixtureEdgePython();

// Real subprocesses: standalone p95 <= 156 ms; 4x rounded up, with a 5 s scheduling floor.
const SUBPROCESS_TEST_TIMEOUT_MS = 5_000;

const originalSpawn = Bun.spawn;

describe("edge-tts health and retry", () => {
  afterEach(() => {
    Bun.spawn = originalSpawn;
  });

  it("synthesizeWithRetry retries once on failure then succeeds", async () => {
    let attempts = 0;
    // @ts-ignore — mock Bun.spawn for edge-tts calls
    Bun.spawn = (cmd: string[], opts?: unknown) => {
      attempts++;
      if (attempts === 1) {
        // First attempt fails
        return { exited: Promise.resolve(2), pid: 99999, kill: () => {} };
      }
      // Second attempt succeeds — create a dummy file
      const writeMediaIdx = (cmd as string[]).indexOf("--write-media");
      if (writeMediaIdx >= 0) {
        const { writeFileSync } = require("fs");
        writeFileSync((cmd as string[])[writeMediaIdx + 1], "fake-mp3-data");
        const writeMetaIdx = (cmd as string[]).indexOf("--write-metadata");
        if (writeMetaIdx >= 0) {
          writeFileSync((cmd as string[])[writeMetaIdx + 1], "");
        }
      }
      return { exited: Promise.resolve(0), pid: 99998, kill: () => {} };
    };

    const { synthesizeWithRetry } = await import("../tts-health");
    const result = await synthesizeWithRetry(
      "test text",
      "en-US-JennyNeural",
      "+0%",
      `${TEST_TMP}/voicelayer-retry-test-${process.pid}.mp3`,
      "src/scripts/edge-tts-words.py",
    );

    expect(result.success).toBe(true);
    expect(result.attempts).toBe(2);

    // Cleanup
    try {
      require("fs").unlinkSync(`${TEST_TMP}/voicelayer-retry-test-${process.pid}.mp3`);
    } catch {}
  });

  it("synthesizeWithRetry fails after max retries with error context", async () => {
    // @ts-ignore — always fail
    Bun.spawn = () => ({
      exited: Promise.resolve(2),
      pid: 99999,
      kill: () => {},
    });

    const { synthesizeWithRetry } = await import("../tts-health");
    const result = await synthesizeWithRetry(
      "test text",
      "en-US-JennyNeural",
      "+0%",
      `${TEST_TMP}/voicelayer-retry-test-${process.pid}.mp3`,
      "src/scripts/edge-tts-words.py",
    );

    expect(result.success).toBe(false);
    expect(result.attempts).toBe(2); // 1 original + 1 retry
    // Error should include the actual exit code, not a misleading message
    expect(result.error).toContain("exit code 2");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  it("synthesizeWithRetry preserves spawn errors in failure message", async () => {
    // @ts-ignore — throw on spawn
    Bun.spawn = () => {
      throw new Error("python3 not found");
    };

    const { synthesizeWithRetry } = await import("../tts-health");
    const result = await synthesizeWithRetry(
      "test text",
      "en-US-JennyNeural",
      "+0%",
      `${TEST_TMP}/voicelayer-retry-test-${process.pid}.mp3`,
      "src/scripts/edge-tts-words.py",
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("python3 not found");
  }, SUBPROCESS_TEST_TIMEOUT_MS);
});
