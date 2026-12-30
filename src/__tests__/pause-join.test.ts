import { expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { chmodSync, readdirSync, statSync } from "node:fs";
import { recordingFilePath } from "../paths";
import { recentMemoryPressure, setPreviewPressureUntil } from "../preview-pressure";
import { notePresencePressure, presenceDeps, startPresenceResidency, stopPresenceResidency } from "../presence-daemon";
import { PresenceResidency } from "../presence-residency";
import { pauseDecoder, PausePolish } from "../pause-polish";
import { bindPolishLaunch, DEFAULT_POLISH_ENDPOINT, pauseRequest, polishTranscriptionText } from "../stt-polish";

test("a cancelled preview uses private media and leaves no copy", async () => {
  const dir = dirname(recordingFilePath(process.pid, 0));
  const prefix = "voicelayer-recording-" + process.pid + "-";
  const files = () => readdirSync(dir).filter(name => name.startsWith(prefix) && name.includes(".wav."));
  let mode: number | undefined;
  chmodSync(dir, 0o500);
  try {
    await pauseDecoder(bytes => bytes)(Buffer.alloc(8), new AbortController().signal, () => {
      mode = statSync(join(dir, files()[0]!)).mode & 0o777;
      return false;
    });
  } finally { chmodSync(dir, 0o700); }
  expect(mode).toBe(0o600);
  expect(files()).toEqual([]);
});

test("preview POSTs alone renew the ten-minute hold, one-token probes do not", () => {
  const result = Bun.spawnSync(["python3", "-B", join(import.meta.dir, "pause_hold.py")], { env: process.env });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
});

test("preview respects the full presence quiet interval even after five minutes", () => {
  setPreviewPressureUntil(0);
  let now = 0;
  const controller = new PresenceResidency({ ...presenceDeps, now: () => now, hidIdleSeconds: () => 99999,
    awaySeconds: () => 60, log: () => {} });
  startPresenceResidency(null, controller);
  try {
    notePresencePressure("warning");
    now = 300001;
    expect(recentMemoryPressure()).toBe(true);
    now = 360000;
    expect(recentMemoryPressure()).toBe(false);
  } finally {
    stopPresenceResidency();
    setPreviewPressureUntil(0);
  }
});

test("managed preview uses the bound launch and only the exact release request", async () => {
  const rawText = "Open the green door.";
  const posts: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (req.headers.get("authorization") !== "Bearer synthetic") return new Response(null, { status: 403 });
    if (req.method === "GET") return new Response("ok");
    posts.push(await req.text());
    return Response.json({ choices: [{ message: { content: rawText } }] });
  } });
  const endpoint = server.url + "v1/chat/completions";
  const release = bindPolishLaunch(endpoint, "synthetic", undefined, true);
  const owner = {};
  const env = { ...process.env, QA_VOICE_STT_POLISH: "on", QA_VOICE_STT_POLISH_ENDPOINT: DEFAULT_POLISH_ENDPOINT };
  const input = { rawText, cleanedText: rawText, env };
  try {
    expect(pauseRequest(input)?.endpoint).toBe(endpoint);
    for (const changed of [false, true]) {
      posts.length = 0;
      const pause = new PausePolish(async () => rawText, () => input, () => true, () => owner);
      const speech = Buffer.alloc(32000), quiet = Buffer.alloc(10560);
      pause.observe(true, [speech], speech.length);
      pause.observe(false, [speech, quiet], 42560);
      await pause.settled;
      await pause.completed();
      pause.release();
      expect(posts).toHaveLength(1);
      expect(JSON.parse(posts[0]!)).toMatchObject({ seed: 0, stream: false, repetition_penalty: 0,
        stop: ["\nRaw Whisper text:", "\nVoiceLayer cleaned text to fix:"] });
      await polishTranscriptionText({ ...input, pause, cleanedText: changed ? "Open the Green door." : rawText,
        env: { ...env, QA_VOICE_STT_POLISH_ENDPOINT: endpoint } });
      expect(pause.finish().used).toBe(changed ? 0 : 1);
      expect(posts).toHaveLength(changed ? 2 : 1);
      if (changed) expect(posts[0]).not.toBe(posts[1]);
    }
  } finally { release(); server.stop(true); }
});
