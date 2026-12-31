import assert from "node:assert/strict";
import * as fs from "fs";
import { join } from "node:path";
import { mock, spyOn } from "bun:test";

const [scenario, mode] = process.argv.slice(2);
const root = process.env.VOICELAYER_TEST_RUN_ROOT;
assert(root && process.env.VOICELAYER_TEST_ISOLATED === "1", "isolated preload required");
assert(mode === "control" || mode === "fault" || (scenario === "toggle" && ["read", "corrupt", "shape"].includes(mode)));
const fault = mode === "fault";
const dir = fs.mkdtempSync(join(root, "dictionary-settings-"));
const path = join(dir, "words.json");
const lock = path + ".lock";
const ioError = () => Object.assign(new Error("fixture I/O failure"), { code: "EIO" });

async function variant() {
  const { runVocabularyCli } = await import("../../cli/vocab");
  const { cleanupTranscriptionText } = await import("../../stt-cleanup");
  const env = { ...process.env, QA_VOICE_STT_VOCABULARY_PATH: path,
    QA_VOICE_STT_VOCABULARY_DISABLED: "", QA_VOICE_STT_COMMANDS_DIR: join(dir, "commands") };
  const add = (from: string, to: string) => runVocabularyCli(
    ["add", "--wrong", from, "--right", to], { env, stdout() {}, stderr() {} },
  );
  assert.equal(await add("domekin", "Domica"), 0);
  assert.equal(cleanupTranscriptionText("domekin", env), "Domica");
  const before = fs.readFileSync(path, "utf8");
  const priorText = cleanupTranscriptionText("dom kin", env);
  const exit = await add("dom kin", fault ? "domekin" : "Quartz");
  assert.deepEqual({
    exit, unchanged: fs.readFileSync(path, "utf8") === before,
    old: cleanupTranscriptionText("domekin", env), added: cleanupTranscriptionText("dom kin", env),
  }, { exit: fault ? 1 : 0, unchanged: fault, old: "Domica", added: fault ? priorText : "Quartz" });
}

async function remove() {
  Object.assign(process.env, {
    VOICELAYER_STATE_DIR: dir, VOICELAYER_MODEL_SETTINGS_PATH: join(dir, "residency.json"),
    VOICELAYER_PARAKEET_MODEL: dir, VOICELAYER_PARAKEET_PYTHON: join(dir, "python"),
    QA_VOICE_WHISPER_MODEL: join(dir, "whisper.bin"), QA_VOICE_STT_BACKEND: "auto",
  });
  mock.module("../../stt", () => ({ resetBackendCache() {} }));
  mock.module("../../recognizer-controller", () => ({ stopRecognizer: async () => assert.fail("unexpected stop") }));
  const { persistRecognizer, recognizerPreference, readRecognizerStatus } = await import("../../recognizer-state");
  const { deleteRecognizer } = await import("../../recognizer-management");
  const names = ["config.json", "model.safetensors", "tokenizer.model"];
  for (const name of [...names, "python", "whisper.bin"]) fs.writeFileSync(join(dir, name), name);
  persistRecognizer("parakeet");
  assert.equal(recognizerPreference().recognizer, "parakeet");
  const { engines } = readRecognizerStatus();
  assert(engines.parakeet.assets_present && engines.whisper.assets_present);
  const unlink = fs.unlinkSync;
  let stopped = false, injected = false;
  const spy = spyOn(fs, "unlinkSync").mockImplementation(file => {
    if (fault && !injected && file === join(dir, "model.safetensors")) {
      injected = true;
      throw ioError();
    }
    unlink(file);
  });
  try {
    const result = await deleteRecognizer("parakeet", async engine => { stopped = engine === "parakeet"; });
    const files = names.map(name => fs.existsSync(join(dir, name)) ? fs.readFileSync(join(dir, name), "utf8") : null);
    assert.deepEqual({ stopped, injected, outcome: result.outcome, files, saved: recognizerPreference().recognizer,
      desired: result.recognizer_status.desired, present: result.recognizer_status.engines.parakeet.assets_present },
    { stopped: true, injected: fault, outcome: fault ? "reject" : "accept", files: fault ? names : [null, null, null],
      saved: fault ? "parakeet" : "whisper", desired: fault ? "parakeet" : "whisper", present: fault });
    assert.equal(fs.readFileSync(join(dir, "whisper.bin"), "utf8"), "whisper.bin");
  } finally { spy.mockRestore(); }
}

async function directory() {
  const { addPromptTerm } = await import("../../stt-vocabulary-store");
  fs.mkdirSync(lock);
  if (fault) fs.utimesSync(lock, 1, 1);
  const start = performance.now();
  assert.throws(() => addPromptTerm("Quartz", { path, lockTimeoutMs: 50, staleLockMs: 60_000 }), /timed out/i);
  assert(performance.now() - start < 500, "50 ms lock budget exceeded by more than 450 ms");
  assert(fs.statSync(lock).isDirectory());
  assert(!fs.existsSync(path));
  fs.rmdirSync(lock);
  assert(addPromptTerm("Quartz", { path }).changed);
}

async function sync() {
  const { addAlias } = await import("../../stt-vocabulary-store");
  const edit = () => addAlias({ from: "domekin", to: "Domica" }, { path, lockTimeoutMs: 50 });
  const syncFile = fs.fsyncSync;
  let descriptor: number | undefined;
  const spy = spyOn(fs, "fsyncSync").mockImplementation(fd => {
    if (descriptor === undefined) {
      const inode = fs.fstatSync(fd).ino;
      const owner = fs.readdirSync(dir).find(name => name === "words.json.lock" || name.startsWith("words.json.lock."));
      assert(owner && fs.statSync(join(dir, owner)).ino === inode, "first fsync must be the lock owner");
      descriptor = fd;
      if (fault) throw ioError();
    }
    syncFile(fd);
  });
  try {
    if (fault) assert.throws(edit, /fixture I\/O failure/);
    else assert(edit().changed);
  } finally { spy.mockRestore(); }
  assert(descriptor !== undefined);
  let closed = false;
  try { fs.fstatSync(descriptor); } catch (error) { closed = (error as NodeJS.ErrnoException).code === "EBADF"; }
  assert.deepEqual({ closed, files: fs.readdirSync(dir) }, { closed: true, files: fault ? [] : ["words.json"] });
  if (fault) assert(edit().changed, "next writer should acquire immediately");
}

async function toggle() {
  const { setProcessingSetting, readProcessingSettings } = await import("../../processing-settings");
  const settings = join(dir, "processing-settings.json");
  const env = { VOICELAYER_PROCESSING_SETTINGS_PATH: settings };
  setProcessingSetting("model_polish", false, env);
  if (mode === "corrupt" || fault) fs.writeFileSync(settings, "{broken\n");
  if (mode === "shape") fs.writeFileSync(settings, "[]");
  const before = fs.readFileSync(settings, "utf8");
  const stamp = 1700000000000;
  const prior = settings + ".corrupt-" + stamp;
  const collision = mode !== "corrupt";
  if (collision) fs.writeFileSync(prior, "previous backup");
  if (mode === "corrupt" || mode === "shape") {
    assert.deepEqual(readProcessingSettings(env), {});
    assert.equal(fs.readFileSync(settings, "utf8"), before);
  }
  const clock = spyOn(Date, "now").mockReturnValue(stamp);
  const rename = fs.renameSync;
  let backupAttempted = false;
  const move = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (from === settings && String(to).startsWith(settings + ".corrupt-")) {
      backupAttempted = true;
      if (fault) throw ioError();
    }
    rename(from, to);
  });
  const read = fs.readFileSync;
  const readError = ioError();
  let injected = false, rejected = false;
  const spy = spyOn(fs, "readFileSync").mockImplementation(((file, ...args) => {
    if (mode === "read" && !injected && file === settings) {
      injected = true;
      throw readError;
    }
    return Reflect.apply(read, fs, [file, ...args]);
  }) as typeof fs.readFileSync);
  try { setProcessingSetting("pause_paragraphs", true, env); }
  catch (error) {
    if (mode === "read") assert.equal(error, readError);
    rejected = true;
  }
  finally { spy.mockRestore(); move.mockRestore(); clock.mockRestore(); }
  assert.equal(read(prior, "utf8"), collision ? "previous backup" : before);
  const backups = fs.readdirSync(dir).filter(name => name.startsWith("processing-settings.json.corrupt-"))
    .map(name => join(dir, name)).filter(file => !collision || file !== prior);
  assert.deepEqual({ injected, backupAttempted, rejected, unchanged: read(settings, "utf8") === before,
    preserved: backups.map(file => read(file, "utf8")), values: readProcessingSettings(env) },
    { injected: mode === "read", backupAttempted: fault || mode === "corrupt" || mode === "shape",
      rejected: fault || mode === "read", unchanged: fault || mode === "read",
      preserved: mode === "corrupt" || mode === "shape" ? [before] : [],
      values: fault ? {} : mode === "read" ? { model_polish: false } : mode === "control"
        ? { model_polish: false, pause_paragraphs: true } : { pause_paragraphs: true } });
}

const cases = { variant, remove, directory, sync, toggle };
assert(Object.hasOwn(cases, scenario));
await cases[scenario as keyof typeof cases]();
console.log(scenario, mode, "complete");
