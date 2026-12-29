/**
 * Handler-level tests — Phase 1 MCP Sweep.
 *
 * Tests MCP tool handlers (handleToggle, handleReplay, handleThink, etc.)
 * directly, without going through the MCP server transport.
 */

import { it, expect, spyOn, beforeEach, afterEach, mock } from "bun:test";
import { TEST_TMP } from "./setup/test-tmp";
// AIDEV-NOTE: R-014 — this file can reach the microphone, the recorder
// device probe, or files the resident VoiceBar reads. `describe` is the
// live-host guard, so the suite skips loudly rather than racing the live app.
import { describeMicTouching as describe } from "./setup/live-host-guard";
import { existsSync, unlinkSync, readFileSync } from "fs";
import * as socketClient from "../socket-client";
import * as voiceBarLauncher from "../voice-bar-launcher";
import * as actualPaths from "../paths";
import { TTS_HISTORY_FILE } from "../paths";
import {
  handleToggle,
  handleReplay,
  handleThink,
  handleVoiceSpeak,
} from "../handlers";

const TEST_TTS_DISABLED_FILE = `${TEST_TMP}/voicelayer-handlers-${process.pid}-tts-disabled`;
const TEST_MIC_DISABLED_FILE = `${TEST_TMP}/voicelayer-handlers-${process.pid}-mic-disabled`;
const TEST_VOICE_DISABLED_FILE = `${TEST_TMP}/voicelayer-handlers-${process.pid}-voice-disabled`;

mock.module("../paths", () => ({
  ...actualPaths,
  TTS_DISABLED_FILE: TEST_TTS_DISABLED_FILE,
  MIC_DISABLED_FILE: TEST_MIC_DISABLED_FILE,
  VOICE_DISABLED_FILE: TEST_VOICE_DISABLED_FILE,
}));

// Helper to clean flag files
function cleanFlags() {
  for (const f of [
    TEST_TTS_DISABLED_FILE,
    TEST_MIC_DISABLED_FILE,
    TEST_VOICE_DISABLED_FILE,
  ]) {
    try {
      if (existsSync(f)) unlinkSync(f);
    } catch {}
  }
}

function cleanHistory() {
  try {
    if (existsSync(TTS_HISTORY_FILE)) unlinkSync(TTS_HISTORY_FILE);
  } catch {}
  // AIDEV-NOTE: R-014 — this loop used to hardcode `${TEST_TMP}/voicelayer-history-N.mp3`
  // and so deleted the RESIDENT VoiceBar's replay ring buffer on every run.
  // Go through paths.ts so the preload's redirect applies.
  for (let i = 0; i < 20; i++) {
    try {
      unlinkSync(actualPaths.ttsHistoryFilePath(i));
    } catch {}
  }
}

describe("handleToggle", () => {
  let broadcastSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    cleanFlags();
    broadcastSpy = spyOn(socketClient, "broadcast").mockImplementation(
      () => {},
    );
  });

  afterEach(() => {
    cleanFlags();
    broadcastSpy.mockRestore();
  });

  it("returns error for missing enabled parameter", async () => {
    const result = await handleToggle({});
    expect(result.isError).toBe(true);
  });

  it("returns error for invalid args (no enabled)", async () => {
    const result = await handleToggle({ scope: "tts" });
    expect(result.isError).toBe(true);
  });

  it("disables TTS when scope is tts", async () => {
    const result = await handleToggle({ enabled: false, scope: "tts" });
    expect(result.isError).toBeUndefined();
    expect(existsSync(TEST_TTS_DISABLED_FILE)).toBe(true);
    expect(existsSync(TEST_MIC_DISABLED_FILE)).toBe(false);
  });

  it("disables mic when scope is mic", async () => {
    const result = await handleToggle({ enabled: false, scope: "mic" });
    expect(result.isError).toBeUndefined();
    expect(existsSync(TEST_MIC_DISABLED_FILE)).toBe(true);
    expect(existsSync(TEST_TTS_DISABLED_FILE)).toBe(false);
  });

  it("disables all (tts + mic + combined) when scope is all", async () => {
    const result = await handleToggle({ enabled: false, scope: "all" });
    expect(result.isError).toBeUndefined();
    expect(existsSync(TEST_TTS_DISABLED_FILE)).toBe(true);
    expect(existsSync(TEST_MIC_DISABLED_FILE)).toBe(true);
    expect(existsSync(TEST_VOICE_DISABLED_FILE)).toBe(true);
  });

  it("defaults scope to all when not provided", async () => {
    const result = await handleToggle({ enabled: false });
    expect(result.isError).toBeUndefined();
    expect(existsSync(TEST_TTS_DISABLED_FILE)).toBe(true);
    expect(existsSync(TEST_MIC_DISABLED_FILE)).toBe(true);
    expect(existsSync(TEST_VOICE_DISABLED_FILE)).toBe(true);
  });

  it("enables all removes all flag files", async () => {
    // First disable
    await handleToggle({ enabled: false, scope: "all" });
    // Then enable
    const result = await handleToggle({ enabled: true, scope: "all" });
    expect(result.isError).toBeUndefined();
    expect(existsSync(TEST_TTS_DISABLED_FILE)).toBe(false);
    expect(existsSync(TEST_MIC_DISABLED_FILE)).toBe(false);
    expect(existsSync(TEST_VOICE_DISABLED_FILE)).toBe(false);
  });

  it("mic-on after all-off clears the combined flag and keeps TTS muted", async () => {
    await handleToggle({ enabled: false, scope: "all" });
    await handleToggle({ enabled: true, scope: "mic" });
    expect(existsSync(TEST_VOICE_DISABLED_FILE)).toBe(false);
    expect(existsSync(TEST_MIC_DISABLED_FILE)).toBe(false);
    expect(existsSync(TEST_TTS_DISABLED_FILE)).toBe(true);
  });

  it("returns descriptive action text", async () => {
    const result = await handleToggle({ enabled: false, scope: "tts" });
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("TTS disabled");
  });
});

describe("handleReplay", () => {
  let broadcastSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    cleanHistory();
    broadcastSpy = spyOn(socketClient, "broadcast").mockImplementation(
      () => {},
    );
  });

  afterEach(() => {
    cleanHistory();
    broadcastSpy.mockRestore();
  });

  it("returns error when no audio in history", async () => {
    const result = await handleReplay({});
    expect(result.isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("No audio in history");
  });

  it("returns error for out-of-range index (clamps to 0)", async () => {
    // Index > 19 fails Zod validation, defaults to 0
    const result = await handleReplay({ index: 999 });
    expect(result.isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("No audio in history");
  });
});

describe("handleThink", () => {
  const THINK_FILE =
    process.env.QA_VOICE_THINK_FILE || `${TEST_TMP}/voicelayer-thinking.md`;

  afterEach(() => {
    try {
      if (existsSync(THINK_FILE)) unlinkSync(THINK_FILE);
    } catch {}
  });

  it("returns error for missing thought", async () => {
    const result = await handleThink({});
    expect(result.isError).toBe(true);
  });

  it("returns error for empty thought", async () => {
    const result = await handleThink({ thought: "" });
    expect(result.isError).toBe(true);
  });

  it("writes thought to thinking log", async () => {
    const result = await handleThink({ thought: "Test insight" });
    expect(result.isError).toBeUndefined();
    expect(existsSync(THINK_FILE)).toBe(true);
    const content = readFileSync(THINK_FILE, "utf-8");
    expect(content).toContain("Test insight");
  });

  it("preserves code-shaped content routed through voice_speak think mode", async () => {
    const ensureBarSpy = spyOn(
      voiceBarLauncher,
      "ensureVoiceBarRunning",
    ).mockImplementation(() => {});

    try {
      const thought = "Use Array<string> inside <button>";
      const result = await handleVoiceSpeak({
        message: thought,
        mode: "think",
      });

      expect(result.content[0].text).toContain(thought);
      expect(readFileSync(THINK_FILE, "utf-8")).toContain(thought);
    } finally {
      ensureBarSpy.mockRestore();
    }
  });

  it("includes category in output", async () => {
    const result = await handleThink({
      thought: "Check the queue",
      category: "question",
    });
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("question: Check the queue");
  });
});
