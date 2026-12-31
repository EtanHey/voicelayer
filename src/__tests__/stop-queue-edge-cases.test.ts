/**
 * Edge case tests for stopPlayback() queue clearing.
 *
 * Verifies that stopPlayback() correctly clears the queue to prevent
 * queued audio from playing after user explicitly stops playback.
 */

import { it, expect, beforeEach, afterEach, spyOn } from "bun:test";
// AIDEV-NOTE: R-014 — this file can reach the microphone, the recorder
// device probe, or files the resident VoiceBar reads. `describe` is the
// live-host guard, so the suite skips loudly rather than racing the live app.
import { describeMicTouching as describe } from "./setup/live-host-guard";
import * as socketClient from "../socket-client";
import * as admission from "../update-gate-admission";

// Real subprocesses: standalone p95 <= 360 ms; 4x rounded up, with a 5 s scheduling floor.
const SUBPROCESS_TEST_TIMEOUT_MS = 5_000;

interface MockPlayer {
  cmd: string[];
  resolveExit: () => void;
  rejectExit: (error: Error) => void;
}

describe("stopPlayback queue clearing", () => {
  let broadcastSpy: ReturnType<typeof spyOn>;
  let broadcasts: unknown[];
  let playerMocks: MockPlayer[];
  const originalSpawn = Bun.spawn;
  const originalSpawnSync = Bun.spawnSync;

  beforeEach(() => {
    broadcasts = [];
    playerMocks = [];

    broadcastSpy = spyOn(socketClient, "broadcast").mockImplementation(
      (event: unknown) => {
        broadcasts.push(JSON.parse(JSON.stringify(event)));
      },
    );

    // @ts-ignore — mock Bun.spawnSync for getAudioPlayer
    Bun.spawnSync = (cmd: string[]) => {
      if (cmd[0] === "which" && ["ffmpeg", "ffprobe"].includes(cmd[1])) return {exitCode: 0, stdout: Buffer.from(`${cmd[1]}\n`), stderr: Buffer.alloc(0)};
      if (cmd[1] === "-version") return {exitCode: ["ffmpeg", "ffprobe"].includes(cmd[0]) ? 0 : 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0)};
      if (Array.isArray(cmd) && cmd[0] === "which") {
        return {
          exitCode: 1,
          stdout: new Uint8Array(0),
          stderr: new Uint8Array(0),
        };
      }
      return originalSpawnSync(cmd, { env: process.env });
    };

    // @ts-ignore — mock Bun.spawn: audio players are controllable
    Bun.spawn = (cmd: string[], _opts?: unknown) => {
      if (cmd[0] === "which" && cmd[1] === "ffmpeg") return {pid: 89990, exited: Promise.resolve(0), stdout: new Blob(["ffmpeg\n"]).stream(), kill() {}};
      if (cmd[1] === "-version") return {pid: 89991, exited: Promise.resolve(cmd[0] === "ffmpeg" ? 0 : 1), kill() {}};
      const cmdArray = Array.isArray(cmd) ? [...cmd] : [String(cmd)];
      if (cmdArray[0] === "ffmpeg") {
        return {
          exited: Promise.resolve(0),
          pid: 98000,
          stdout: new Blob([new Uint8Array([0, 0])]).stream(),
          kill: () => {},
        };
      }
      let resolveExit!: () => void;
      let rejectExit!: (error: Error) => void;
      const exited = new Promise<number>((r, reject) => {
        resolveExit = () => r(0);
        rejectExit = reject;
      });
      playerMocks.push({ cmd: cmdArray, resolveExit, rejectExit });
      return { exited, pid: 99000 + playerMocks.length, kill: () => {} };
    };
  });

  afterEach(async () => {
    // Drain queue before restoring spawn
    for (let i = 0; i < playerMocks.length; i++) {
      try {
        playerMocks[i].resolveExit();
      } catch {}
    }
    await Bun.sleep(100);

    broadcastSpy.mockRestore();
    Bun.spawn = originalSpawn;
    Bun.spawnSync = originalSpawnSync;
  });

  it("stopPlayback clears queue — queued items do not play after stop", async () => {
    const { playAudioNonBlocking, stopPlayback } = await import("../tts");

    // Queue two items
    const first = playAudioNonBlocking("/tmp/stop-test1.mp3", {
      text: "First",
      voice: "TestVoice",
    });
    const second = playAudioNonBlocking("/tmp/stop-test2.mp3", {
      text: "Second",
      voice: "TestVoice",
    });

    await Bun.sleep(50);

    // First item should be playing
    expect(playerMocks.length).toBe(1);
    const speakingBefore = broadcasts.filter(
      (b: any) => b.type === "state" && b.state === "speaking",
    );
    expect(speakingBefore.length).toBe(1);
    expect((speakingBefore[0] as any).text).toBe("First");

    // Stop playback
    const stopped = stopPlayback();
    expect(stopped).toBe(true);

    // Idle should be broadcast immediately
    const idlesAfterStop = broadcasts.filter(
      (b: any) => b.type === "state" && b.state === "idle",
    );
    expect(idlesAfterStop.length).toBe(1);

    // Pending jobs can only be promoted after the terminating player exits.
    playerMocks[0].resolveExit();
    await first.playerExited;
    // Stop settles queued jobs synchronously. Never wait for a surviving player.
    const outcome = await Promise.race([second.exited, { status: "still pending" }]);
    expect(outcome).toMatchObject({ status: "skipped", reason: "stopped" });

    // Second item should NOT have played (queue was cleared)
    const allSpeaking = broadcasts.filter(
      (b: any) => b.type === "state" && b.state === "speaking",
    );
    expect(allSpeaking.length).toBe(1); // Only first item spoke

    // Only one player should have been spawned (second was cancelled)
    expect(playerMocks.length).toBe(1);
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  it("stopPlayback is idempotent — multiple calls are safe", async () => {
    const { playAudioNonBlocking, stopPlayback } = await import("../tts");

    playAudioNonBlocking("/tmp/stop-idempotent.mp3");

    await Bun.sleep(50);

    // Stop twice
    const stopped1 = stopPlayback();
    const stopped2 = stopPlayback();

    expect(stopped1).toBe(true);
    expect(stopped2).toBe(false); // No playback to stop

    // Should only broadcast idle once
    const idles = broadcasts.filter(
      (b: any) => b.type === "state" && b.state === "idle",
    );
    expect(idles.length).toBe(1);
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  it("queueSize does not go negative after stop + error", async () => {
    const { getPlaybackQueueDepth, playAudioNonBlocking, stopPlayback } = await import("../tts");

    // Queue one item
    // A rejected exit normally retains update admission for recovery. The mock
    // has no child to recover, so release its admission once the exit settles.
    const hold = admission.holdVoiceAdmission;
    const observer = spyOn(admission, "holdVoiceAdmission")
      .mockImplementation(work => hold(work.catch(() => {})));
    let player: ReturnType<typeof playAudioNonBlocking>;
    try {
      player = playAudioNonBlocking("/tmp/stop-negative.mp3");
    } finally {
      observer.mockRestore();
    }

    await Bun.sleep(50);

    expect(playerMocks).toHaveLength(1);
    expect(getPlaybackQueueDepth()).toBe(1);
    expect(stopPlayback()).toBe(true);
    const terminatingDepth = getPlaybackQueueDepth();
    const failure = new Error("player failed during termination");
    playerMocks[0].rejectExit(failure);
    await expect(player.playerExited).rejects.toBe(failure);
    expect(terminatingDepth).toBe(1);
    expect(getPlaybackQueueDepth()).toBe(0);

    // Idle should be broadcast (queueSize should be 0, not negative)
    const idles = broadcasts.filter(
      (b: any) => b.type === "state" && b.state === "idle",
    );
    expect(idles.length).toBeGreaterThanOrEqual(1);
  }, SUBPROCESS_TEST_TIMEOUT_MS);
});

describe("playback error handling", () => {
  let broadcastSpy: ReturnType<typeof spyOn>;
  let broadcasts: unknown[];
  const originalSpawn = Bun.spawn;
  const originalSpawnSync = Bun.spawnSync;

  beforeEach(() => {
    broadcasts = [];
    broadcastSpy = spyOn(socketClient, "broadcast").mockImplementation(
      (event: unknown) => {
        broadcasts.push(JSON.parse(JSON.stringify(event)));
      },
    );

    // @ts-ignore
    Bun.spawnSync = (cmd: string[]) => {
      if (cmd[0] === "which" && ["ffmpeg", "ffprobe"].includes(cmd[1])) return {exitCode: 0, stdout: Buffer.from(`${cmd[1]}\n`), stderr: Buffer.alloc(0)};
      if (cmd[1] === "-version") return {exitCode: ["ffmpeg", "ffprobe"].includes(cmd[0]) ? 0 : 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0)};
      if (Array.isArray(cmd) && cmd[0] === "which") {
        return {
          exitCode: 1,
          stdout: new Uint8Array(0),
          stderr: new Uint8Array(0),
        };
      }
      return originalSpawnSync(cmd, { env: process.env });
    };
  });

  afterEach(async () => {
    await Bun.sleep(100);
    broadcastSpy.mockRestore();
    Bun.spawn = originalSpawn;
    Bun.spawnSync = originalSpawnSync;
  });

  it("broadcasts idle when audio player spawn fails", async () => {
    // @ts-ignore — mock spawn to throw
    Bun.spawn = () => {
      throw new Error("afplay not found");
    };

    const { playAudioNonBlocking } = await import("../tts");

    playAudioNonBlocking("/tmp/spawn-error.mp3", {
      text: "Test",
      voice: "TestVoice",
    });

    await Bun.sleep(100);

    // Should broadcast idle after error
    const idles = broadcasts.filter(
      (b: any) => b.type === "state" && b.state === "idle",
    );
    expect(idles.length).toBeGreaterThanOrEqual(1);
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  it("awaitCurrentPlayback swallows queue errors", async () => {
    // @ts-ignore — mock spawn to throw
    Bun.spawn = () => {
      throw new Error("player crashed");
    };

    const { playAudioNonBlocking, awaitCurrentPlayback } =
      await import("../tts");

    playAudioNonBlocking("/tmp/await-error.mp3");

    // Should not throw — errors are swallowed
    await expect(awaitCurrentPlayback()).resolves.toBeUndefined();
  }, SUBPROCESS_TEST_TIMEOUT_MS);
});
