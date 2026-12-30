import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { RecordingTakeQueue } from "../recording-take-queue";
import { WhisperCliError, WhisperCppBackend } from "../stt";
import { testTmp } from "./setup/test-tmp";

async function until(predicate: () => boolean, ms = 2000) {
  const end = performance.now() + ms;
  while (!predicate() && performance.now() < end) await Bun.sleep(10);
  return predicate();
}

function alive(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

for (const mode of ["stall", "ignore", "cancel", "inherited", "slow"]) {
  test(`one-shot Whisper releases the FIFO after ${mode} and keeps both archives`, async () => {
    const root = testTmp("whisper-deadline-" + mode);
    mkdirSync(root, { recursive: true });
    const cli = root + "/cli", model = root + "/model", marker = root + "/pid";
    writeFileSync(model, "synthetic weights");
    writeFileSync(cli, `#!${process.execPath}
import { writeFileSync, writeSync } from "node:fs";
const marker = ${JSON.stringify(marker)}, mode = ${JSON.stringify(mode)};
if (process.argv.includes("--descendant")) {
  process.on("SIGTERM", () => {});
  writeFileSync(marker + ".grandchild", String(process.pid));
  setInterval(() => {}, 1000);
} else {
  if (process.argv.includes(${JSON.stringify(root + "/second.wav")})) {
    writeSync(1, "second only");
    process.exit(0);
  }
  if (mode === "ignore") process.on("SIGTERM", () => writeFileSync(marker + ".term", "received"));
  writeSync(1, "first only");
  writeFileSync(marker, String(process.pid));
  if (mode === "inherited") {
    const child = Bun.spawn([process.execPath, process.argv[1], "--descendant"], {
      env: process.env, stdout: "inherit", stderr: "inherit"
    });
    child.unref();
    process.exit(0);
  } else if (mode === "slow") {
    setTimeout(() => process.exit(0), 800);
  } else setInterval(() => {}, 1000);
}
`, { mode: 0o700 });
    const savedModel = process.env.QA_VOICE_WHISPER_MODEL;
    const savedGate = process.env.VOICELAYER_STT_OUTRO_GATE;
    process.env.QA_VOICE_WHISPER_MODEL = model;
    process.env.VOICELAYER_STT_OUTRO_GATE = "0";
    const probe = spyOn(Bun, "spawnSync").mockImplementation(() =>
      ({ exitCode: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }) as ReturnType<typeof Bun.spawnSync>);
    const lifecycle = { noVocabularyPrompt: true, deadlineMs: mode === "cancel" || mode === "slow" ? 10_000 : 1000 };
    const backend = new WhisperCppBackend(lifecycle);
    Object.assign(backend, { binaryPath: cli });
    const queue = new RecordingTakeQueue<string>();
    const delivered: string[] = [];
    const pid = (path: string) => Number(readFileSync(path, "utf8"));
    const archived = Buffer.alloc(320);
    let exitedBeforeSecond = false;
    function submit(id: string) {
      const take = queue.beginCapture(id, id);
      const done = queue.finishCapture(take, {
        recorderExited: Promise.resolve(),
        archive: async () => {
          const path = root + "/" + id + ".wav";
          writeFileSync(path, archived);
          return path;
        },
        transcribe: async (path, signal) => {
          if (id === "second") exitedBeforeSecond = !alive(pid(marker));
          return (await backend.transcribe(path, { signal })).text;
        },
        deliver: async text => { delivered.push(text); },
      }).then(() => null, error => error);
      return { take, done };
    }
    const first = submit("first");
    try {
      expect(await until(() => existsSync(marker))).toBe(true);
      if (mode === "inherited") expect(await until(() => existsSync(marker + ".grandchild"))).toBe(true);
      const second = submit("second");
      if (mode === "cancel") queue.cancel(first.take);
      // "slow" must finish by itself: on a loaded Mac starting the stand-in alone can take hundreds of ms.
      const finished = await until(() => queue.jobs.length === 0, mode === "slow" ? 8000 : 2500);
      for (const name of ["first", "second"]) expect(readFileSync(root + "/" + name + ".wav")).toEqual(archived);
      expect(finished).toBe(true);
      expect(exitedBeforeSecond).toBe(true);
      expect(await second.done).toBeNull();
      if (mode === "slow") expect(await first.done).toBeNull();
      else expect(await first.done).toBeInstanceOf(WhisperCliError);
      expect(delivered).toEqual(mode === "slow" ? ["first only", "second only"] : ["second only"]);
      if (mode === "ignore") expect(existsSync(marker + ".term")).toBe(true);
      if (mode === "inherited") expect(await until(() => !alive(pid(marker + ".grandchild")))).toBe(true);
    } finally {
      for (const file of [marker, marker + ".grandchild"]) {
        if (existsSync(file) && pid(file) > 1 && alive(pid(file))) process.kill(pid(file), "SIGKILL");
      }
      await until(() => queue.jobs.length === 0);
      probe.mockRestore();
      if (savedModel === undefined) delete process.env.QA_VOICE_WHISPER_MODEL;
      else process.env.QA_VOICE_WHISPER_MODEL = savedModel;
      if (savedGate === undefined) delete process.env.VOICELAYER_STT_OUTRO_GATE;
      else process.env.VOICELAYER_STT_OUTRO_GATE = savedGate;
    }
  }, 8000);
}
