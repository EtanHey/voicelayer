import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "crypto";
import { chmodSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "fs";
import { ParakeetBackend } from "../parakeet-backend";
import { ParakeetServer, parakeetServer, registerParakeetDaemonOwner, type ParakeetServerOptions } from "../parakeet-server";
import { acquireProcessLock, isCurrentProcessLockOwner, releaseProcessLock } from "../process-lock";
import { testTmp } from "./setup/test-tmp";

const root = testTmp("parakeet-lock-vanishes");
const pidPath = `${root}/mcp.pid`;
const workerPath = `${root}/worker.mjs`;
const audio = `${root}/take.wav`;
let server: ParakeetServer | undefined;

beforeEach(() => {
  mkdirSync(root, { recursive: true });
  acquireProcessLock(pidPath);
});
afterEach(async () => {
  await server?.shutdown();
  server = undefined;
  releaseProcessLock(pidPath);
});

// The real recognizer class and backend, a stand-in worker, and the daemon's own lock check.
async function residentRecognizer() {
  writeFileSync(workerPath, `import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  process.stdout.write(JSON.stringify({ id: request.id, ok: true, ...(request.op === 'health'
    ? { ready: true, protocol: 1, pid: process.pid }
    : { text: 'Fast words.', complete: true, input_frames: 16000, covered_frames: 16000, sample_rate: 16000,
        last_token_end_s: 1, inference_s: 0.01, language: null }) }) + '\\n');
}`);
  const wav = Buffer.alloc(32044);
  wav.write("RIFF"); wav.writeUInt32LE(32036, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36);
  wav.writeUInt32LE(32000, 40); wav.writeInt16LE(1000, 44);
  writeFileSync(audio, wav);

  const options: ParakeetServerOptions = {
    command: [process.execPath, workerPath], canLaunch: () => isCurrentProcessLockOwner(pidPath),
    startupMs: 5000, requestMs: 5000, stopMs: 1000, idleSeconds: () => 600, unloadWhenIdle: () => false, isBusy: () => false,
  };
  const parakeet = server = new ParakeetServer(options);
  await parakeet.start();
  // The worker is resident. An explicit command skips the ownership check, so drop it: from here on
  // every recognition passes the same check as in the daemon.
  delete options.command;
  let whisperCalls = 0;
  const backend = new ParakeetBackend({
    transcribe: path => parakeet.transcribe(path), unload: () => parakeet.unload(),
    env: () => ({ QA_VOICE_WHISPER_LANG: "en" }),
    speechProbe: async path => ({ status: "COMPLETE", threshold: 0.3, frames: 16000, analyzedFrames: 16000,
      inputSha256: createHash("sha256").update(readFileSync(path)).digest("hex"), probabilities: Array(32).fill(0.01) }),
    fallbackBackend: { name: "whisper-test", isAvailable: async () => true, transcribe: async () => {
      whisperCalls++;
      return { text: "Slow words.", backend: "whisper-test", durationMs: 1 };
    } },
  });
  return { parakeet, backend, whisperCalls: () => whisperCalls };
}

test("the nightly cleaner deletes the lock file and the next dictation still uses Parakeet", async () => {
  const { parakeet, backend, whisperCalls } = await residentRecognizer();
  const child = parakeet.pid;
  expect((await backend.transcribe(audio)).text).toBe("Fast words.");

  unlinkSync(pidPath);
  const after = await backend.transcribe(audio);
  expect(after.text).toBe("Fast words.");
  expect(after.backend).toStartWith("parakeet-resident");
  expect(whisperCalls()).toBe(0);
  expect(parakeet.pid).toBe(child);
  expect(JSON.parse(readFileSync(pidPath, "utf8")).pid).toBe(process.pid);
});

test("a daemon that could not confirm its lock at registration uses Parakeet once it can", () => {
  const model = `${root}/model`;
  mkdirSync(model, { recursive: true });
  for (const name of ["config.json", "model.safetensors", "tokenizer.model"]) writeFileSync(`${model}/${name}`, "");
  const env = { QA_VOICE_MCP_PID_PATH: pidPath, VOICEBAR_PARENT_PID: String(process.ppid),
    VOICELAYER_PARAKEET_MODEL: model, VOICELAYER_PARAKEET_PYTHON: process.execPath };
  const saved = Object.keys(env).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  try {
    unlinkSync(pidPath);
    chmodSync(root, 0o500); // the file cannot be put back right now
    expect(registerParakeetDaemonOwner()).toBe(false);
    expect(parakeetServer.isAvailable()).toBe(false);
    chmodSync(root, 0o700);
    expect(parakeetServer.isAvailable()).toBe(true);
    releaseProcessLock(pidPath);
    expect(parakeetServer.isAvailable()).toBe(false);
  } finally {
    chmodSync(root, 0o700);
    for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});

test("another daemon's lock file still sends the dictation to Whisper", async () => {
  const { backend, whisperCalls } = await residentRecognizer();
  const other = JSON.stringify({ pid: process.ppid, startedAt: "other daemon" });
  writeFileSync(pidPath, other);
  expect((await backend.transcribe(audio)).text).toBe("Slow words.");
  expect(whisperCalls()).toBe(1);
  expect(readFileSync(pidPath, "utf8")).toBe(other);
  unlinkSync(pidPath);
});
