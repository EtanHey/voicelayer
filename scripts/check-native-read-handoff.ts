/** Muted two-file guard through the real daemon playback queue and Core Audio helper. */
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";

if (process.argv[2] === "--relay") {
  const helper = Bun.spawn([process.env.READ_HANDOFF_HELPER!, "--muted", "--handoff-fixture"], {
    stdin: "inherit", stdout: "pipe", stderr: "inherit",
  });
  const stop = () => helper.kill("SIGTERM");
  process.once("SIGTERM", stop);
  for await (const line of createInterface({ input: Readable.fromWeb(helper.stdout) })) {
    appendFileSync(process.env.READ_HANDOFF_TRACE!, `${line}\n`);
    console.log(line);
  }
  process.exit(await helper.exited);
}

if (process.platform !== "darwin") {
  console.log("SKIP native read handoff: requires macOS Core Audio");
  process.exit(0);
}
assert(process.argv[2], "Pass the path to the built VoiceLayerReadPlayer");
const helper = resolve(process.argv[2]);
const probe = await Bun.spawn([helper, "--check-output"], { stdout: "inherit", stderr: "inherit" }).exited;
if (probe === 77) {
  console.log("SKIP native read handoff: Core Audio has no default output device");
  process.exit(0);
}
assert.equal(probe, 0, "Core Audio output probe");

const root = mkdtempSync(join(tmpdir(), "vl-read-handoff-"));
const trace = join(root, "events");
try {
  Object.assign(process.env, {
    VOICELAYER_TMP_ROOT: join(root, "tmp"),
    VOICELAYER_STATE_DIR: join(root, "state"),
    VOICELAYER_SOCKET_PATH: join(root, "v.sock"),
    VOICELAYER_MCP_SOCKET_PATH: join(root, "m.sock"),
    VOICELAYER_CONTROL_LAYER_BASE: join(root, "journal"),
    QA_VOICE_RECORDINGS_DIR: join(root, "archive"),
    READ_HANDOFF_HELPER: helper,
    READ_HANDOFF_TRACE: trace,
    READ_HANDOFF_BUN: process.execPath,
    READ_HANDOFF_SCRIPT: import.meta.path,
  });
  const relay = join(root, "relay");
  writeFileSync(relay, '#!/bin/sh\nexec "$READ_HANDOFF_BUN" "$READ_HANDOFF_SCRIPT" --relay\n', { mode: 0o700 });
  const { NativeReadPlayer } = await import("../src/tts/native-read-player");
  const { playAudioNonBlocking } = await import("../src/tts");
  const player = new NativeReadPlayer(relay, true, null, []);
  // One second of mono PCM per file. Silence and the relay's forced --muted
  // keep the fixture quiet even if an audio route is present.
  const wav = Buffer.alloc(44 + 48_000);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(24_000, 24);
  wav.writeUInt32LE(48_000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  const files = [join(root, "first.wav"), join(root, "second.wav")];
  for (const file of files) writeFileSync(file, wav);
  try {
    for (const [index, file] of files.entries()) {
      const clip = playAudioNonBlocking(file, {
        text: "Synthetic read fixture", voice: "fixture", durationMs: 1000,
        longRead: { id: "native-read-handoff", chunk_index: index, chunk_count: files.length, chunk_start_ms: index * 1000 },
        readPlayer: player,
        readySuccessorAudio: () => files[index + 1],
      });
      assert.equal((await clip.exited).status, "completed");
      if (index === files.length - 1) await clip.playerExited;
    }
  } finally {
    await player.close();
  }
  const events = readFileSync(trace, "utf8").trim().split("\n").map(line => {
    const [phase, id, uptimeOrEpoch, audibleUptime] = line.split(" ");
    const timeMs = phase === "audible" ? audibleUptime : uptimeOrEpoch;
    const at = Number(timeMs);
    assert(timeMs && Number.isFinite(at), `Missing helper uptime timestamp in ${line}`);
    return [`${phase} ${id}`, at] as const;
  });
  const times = new Map(events);
  const render = times.get("rendered 1"), scheduled = times.get("scheduled 2");
  const drain = times.get("drained 1"), audible = times.get("audible 2");
  assert(render !== undefined && scheduled !== undefined && drain !== undefined && audible !== undefined, JSON.stringify(events));
  const submissionDelay = scheduled - render;
  const drainMargin = drain - scheduled;
  const playbackGap = audible - drain;
  // The adjacent one-frame fences play in order on one node (0.021 ms apart
  // at 48 kHz). We timestamp their .dataPlayedBack callbacks, which already
  // include device latency and can be stamped out of order (-0.02 ms on hosted CI).
  // Hosted callback delays are not bounded, so allow just under one 512-frame render
  // cycle (10.7 ms). Real overlap would skip the fixture's 100 ms tail and still fail.
  const callbackOrderAllowanceMs = 10;
  const hosted = process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted";
  // One of 81 hosted submissions took 50.27 ms, with two more at 45.77 and 47.04.
  // Allow hosted jitter while staying below the fixture's 100 ms pre-drain tail.
  const submissionBudgetMs = hosted ? 80 : 50;
  const playbackGapBudgetMs = hosted ? 150 : 50;
  console.log(`Native read handoff: render-to-scheduled ${submissionDelay.toFixed(2)} ms, ` +
    `scheduled-to-drain ${drainMargin.toFixed(2)} ms, drain-to-audible ${playbackGap.toFixed(2)} ms ` +
    `(${submissionBudgetMs} ms submission budget, ${playbackGapBudgetMs} ms gap budget, ${hosted ? "GitHub-hosted runner" : "standard"})`);
  assert(submissionDelay >= 0 && submissionDelay <= submissionBudgetMs,
    `Ready successor missed the ${submissionBudgetMs} ms submission budget`);
  assert(drainMargin > 0, "Ready successor waited for the preceding device drain");
  assert(playbackGap >= -callbackOrderAllowanceMs && playbackGap <= playbackGapBudgetMs,
    `Expected drain-to-audible callback gap between -${callbackOrderAllowanceMs} and ${playbackGapBudgetMs} ms, ` +
    `got ${playbackGap.toFixed(3)} ms`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(0);
