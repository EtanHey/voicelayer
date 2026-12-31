import { test, expect, spyOn } from "bun:test";
import { existsSync, mkdirSync, writeFileSync, readFileSync } from "fs";
import { testTmp } from "./setup/test-tmp";
import { WhisperCppBackend, WhisperCliError } from "../stt";

// The synthetic CLI hands the marker over by rename, so a complete file appears at once.
// Tolerate a partial read anyway: retry the parse for a bounded time before failing.
async function readInvocation(path: string): Promise<{ args: string[]; pid: number }> {
  let last: unknown;
  for (let n = 0; n < 200; n++) {
    try { return JSON.parse(readFileSync(path, "utf8")); } catch (error) { last = error; await Bun.sleep(5); }
  }
  throw last;
}

test("live take cancellation reaps a stuck CLI before the next take runs", async () => {
  const { runBarCapture, finishBarCapture, cancelRecordingJob } = await import("../recording-jobs");
  const root = testTmp("take-cli-stop"); mkdirSync(root, { recursive: true });
  const cli = root + "/cli", marker = root + "/ready.json";
  writeFileSync(cli, `#!${process.execPath}
import { existsSync, writeFileSync, renameSync } from "node:fs";
process.on("SIGTERM", () => {});
const marker = ${JSON.stringify(marker)};
if (existsSync(marker)) {
  const text = "The second take, including its tail.";
  const output = process.argv.indexOf("-of");
  if (output >= 0) writeFileSync(process.argv[output+1]+".json", JSON.stringify({ transcription: [{ text, offsets: { from: 0, to: 1000 } }] }));
  console.log(text);
  process.exit(0);
}
writeFileSync(marker + ".tmp", JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }));
renameSync(marker + ".tmp", marker);
setInterval(() => {}, 1000);
`, { mode: 0o700 });
  const saved = process.env.QA_VOICE_WHISPER_MODEL, owner = new AbortController();
  const probe = spyOn(Bun, "spawnSync").mockImplementation(() => ({ exitCode: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }) as ReturnType<typeof Bun.spawnSync>);
  const model = root + "/fixture.bin";
  writeFileSync(model, "isolated synthetic weights");
  process.env.QA_VOICE_WHISPER_MODEL = model;
  const backend = new WhisperCppBackend({ signal: owner.signal, noVocabularyPrompt: true });
  Object.assign(backend, { binaryPath: cli });
  const id = crypto.randomUUID();
  const first = runBarCapture(id, () => finishBarCapture(Promise.resolve(), "a.wav", async (signal?: AbortSignal) =>
    (await backend.transcribe(root + "/a.wav", { signal })).text)).catch(error => error);
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  try {
    const { pid } = await readInvocation(marker);
    const { createWavBuffer } = await import("../input");
    const audio = root + "/b.wav";
    writeFileSync(audio, createWavBuffer(new Uint8Array(32000).fill(4)));
    const delivered: string[] = [];
    const second = runBarCapture(crypto.randomUUID(), () => finishBarCapture(Promise.resolve(), audio, async signal => {
      expect(() => process.kill(pid, 0)).toThrow();
      delivered.push((await backend.transcribe(audio, { signal })).text);
      return delivered[0]!;
    }));
    watchdog = setTimeout(() => owner.abort(), 1500);
    expect(cancelRecordingJob(id)).toBe("job");
    await first;
    await second;
    expect(owner.signal.aborted).toBe(false);
    expect(delivered).toEqual(["The second take, including its tail."]);
  } finally {
    clearTimeout(watchdog); owner.abort(); await first; probe.mockRestore();
    if (saved === undefined) delete process.env.QA_VOICE_WHISPER_MODEL;
    else process.env.QA_VOICE_WHISPER_MODEL = saved;
  }
});

test("owned one-shot fallback abort waits for exit and retains raw partial provider output", async () => {
  const root = testTmp("parakeet-cli-stop"); mkdirSync(root, { recursive: true });
  const cli = root + "/cli", marker = root + "/started.json", handoff = marker + ".tmp";
  writeFileSync(cli, `#!${process.execPath}\nimport { writeFileSync, writeSync, renameSync } from 'fs';\nwriteSync(1,'raw partial provider text');\nwriteFileSync(${JSON.stringify(handoff)},JSON.stringify({pid:process.pid,args:process.argv.slice(2)}));renameSync(${JSON.stringify(handoff)},${JSON.stringify(marker)});\nsetInterval(()=>{},1000);\n`, { mode: 0o700 });
  const savedModel = process.env.QA_VOICE_WHISPER_MODEL;
  const model = root + "/fake-model";
  writeFileSync(model, "isolated synthetic weights");
  process.env.QA_VOICE_WHISPER_MODEL = model;
  const controller = new AbortController();
  const backend = new WhisperCppBackend({ signal: controller.signal, noVocabularyPrompt: true });
  Object.assign(backend, { binaryPath: cli });
  // This fixture must not resolve or probe the host's brew/engine binaries.
  const probe = spyOn(Bun, "spawnSync").mockImplementation(() => ({ exitCode: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }) as ReturnType<typeof Bun.spawnSync>);
  let earlyError: unknown;
  const result = backend.transcribe(root + "/input.wav", { language: "he" }).then(value => ({ value, error: null }), error => { earlyError = error; return { value: null, error }; });
  try {
    for (let n = 0; n < 200 && !existsSync(marker); n++) await Bun.sleep(5);
    if (!existsSync(marker)) console.error("Synthetic CLI did not start:", earlyError);
    expect(existsSync(marker)).toBe(true);
    const invocation = await readInvocation(marker);
    expect(invocation.args).not.toContain("--prompt");
    expect(invocation.args[invocation.args.indexOf("-l") + 1]).toBe("he");
    controller.abort();
    const settled = await result;
    expect(settled.value).toBeNull(); expect(settled.error).toBeInstanceOf(WhisperCliError);
    expect(settled.error.attempt.stdout).toBe("raw partial provider text");
    expect(settled.error.attempt.exitCode).not.toBe(0);
  } finally {
    controller.abort(); await result; probe.mockRestore();
    if (savedModel === undefined) delete process.env.QA_VOICE_WHISPER_MODEL;
    else process.env.QA_VOICE_WHISPER_MODEL = savedModel;
  }
});
