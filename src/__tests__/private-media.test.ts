import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";

function fixture() {
  const root = process.env.VOICELAYER_TEST_RUN_ROOT;
  if (!root || process.env.VOICELAYER_TEST_ISOLATED !== "1") throw new Error("Requires test preload");
  const home = mkdtempSync(join(root, "media-"));
  return (body: string) => {
    const child = Bun.spawnSync([process.execPath, "-e", `
      import * as fs from "node:fs";
      const home = process.env.FIXTURE_HOME, note = home + "/note.md";
      Object.assign(process.env, {HOME: home, VOICELAYER_STATE_DIR: home + "/state",
        VOICELAYER_TMP_ROOT: home + "/scratch", QA_VOICE_THINK_FILE: note});
      process.umask(0);
      const p = await import("./src/paths.ts");
      const mode = path => fs.lstatSync(path).mode & 0o777;
      const result = value => console.log(JSON.stringify(value));
      ${body}
    `], { env: { ...process.env, FIXTURE_HOME: home }, cwd: join(import.meta.dir, "../..") });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    return JSON.parse(child.stdout.toString());
  };
}

test("private media keeps owner modes and reopens replay in a new process", () => {
  const run = fixture();
  const modes = run(`
    const {addToHistory} = await import("./src/tts.ts");
    const {handleThink} = await import("./src/handlers.ts");
    fs.writeFileSync(home + "/clip", "fixture");
    addToHistory("test item", home + "/clip", "test");
    await handleThink({thought: "first"});
    await handleThink({thought: "second"});
    const dir = require("node:path").dirname(p.TTS_HISTORY_FILE);
    result([mode(dir), mode(p.TTS_HISTORY_FILE), mode(p.ttsHistoryFilePath(0)), mode(note),
      dir.startsWith(p.STATE_DIR + "/"), fs.readFileSync(note, "utf8").includes("first")]);
  `);
  expect(run(`
    const {getHistoryEntry} = await import("./src/tts.ts");
    const entry = getHistoryEntry();
    result([entry.text, fs.readFileSync(entry.file, "utf8")]);
  `)).toEqual(["test item", "fixture"]);
  expect(modes).toEqual([0o700, 0o600, 0o600, 0o600, true, true]);
});

for (const path of ["p.TTS_HISTORY_FILE", "p.ttsHistoryFilePath(0)", "note",
  "p.TTS_DISABLED_FILE", "p.MIC_DISABLED_FILE", "p.VOICE_DISABLED_FILE"]) {
  test("private media preserves linked names and contents for " + path, () => {
    const run = fixture();
    expect(run(`
      const {addToHistory} = await import("./src/tts.ts");
      const {handleThink, handleToggle} = await import("./src/handlers.ts");
      const name = ${path}, target = home + "/original";
      fs.writeFileSync(target, "original");
      fs.symlinkSync(target, name);
      fs.writeFileSync(home + "/clip", "fixture");
      try {
        if (name === note) await handleThink({thought: "test"});
        else if (name.includes("disabled")) await handleToggle({enabled: false, scope: "all"});
        else addToHistory("test", home + "/clip", "test");
      } catch {}
      result([fs.readlinkSync(name) === target, fs.readFileSync(target, "utf8") === "original"]);
    `)).toEqual([true, true]);
  });
}

test("private media expires only old decoder copies at startup", () => {
  expect(fixture()(`
    const old = p.recordingFilePath(1, 1), young = p.recordingFilePath(2, 2);
    const linked = p.recordingFilePath(3, 3), folder = p.recordingFilePath(4, 4);
    const archive = home + "/recordings/finished";
    fs.mkdirSync(archive, {recursive:true});
    process.env.QA_VOICE_RETAINED_RECORDING_PATH = p.recordingFilePath(6, 6);
    process.env.QA_VOICE_THINK_FILE = p.recordingFilePath(7, 7);
    const kept = [archive + "/audio.wav", archive + "/voicelayer-recording-1-1.wav",
      p.TTS_HISTORY_FILE, p.ttsHistoryFilePath(0), p.recordingFilePath(5, 5) + ".bak",
      home + "/scratch/voicelayer-recording-1-1.wav", p.retainedRecordingFilePath(), p.thinkingFilePath(), note];
    const past = new Date(Date.now() - 4 * 86400000);
    for (const path of [old, ...kept]) {
      fs.writeFileSync(path, "fixture");
      fs.utimesSync(path, past, past);
    }
    fs.writeFileSync(young, "current");
    fs.mkdirSync(folder);
    fs.utimesSync(folder, past, past);
    fs.symlinkSync(kept[0], linked);
    fs.lutimesSync(linked, past, past);
    p.sweepDecoderCopies();
    result([fs.existsSync(old), fs.readFileSync(young, "utf8"), fs.lstatSync(linked).isSymbolicLink(),
      fs.lstatSync(folder).isDirectory(), kept.every(path => fs.readFileSync(path, "utf8") === "fixture")]);
  `)).toEqual([false, "current", true, true, true]);
});

test("private media reports cleanup failure once and continues without file names", () => {
  expect(fixture()(`
    const dir = require("node:path").dirname(p.TTS_HISTORY_FILE);
    fs.renameSync(dir, dir + "-saved");
    fs.symlinkSync(home, dir);
    const messages = [];
    console.error = (...args) => messages.push(args.join(" "));
    p.sweepDecoderCopies();
    result([messages.length, messages.join("").includes(home)]);
  `)).toEqual([1, false]);
});

test("private media answers a refused VoiceBar switch with its request ID", () => {
  expect(fixture()(`
    const {handleSocketCommand} = await import("./src/socket-handlers.ts");
    fs.writeFileSync(p.MIC_DISABLED_FILE, "fixture");
    const uid = process.getuid;
    process.getuid = () => uid() + 1;
    let reply;
    try { reply = await handleSocketCommand({cmd:"toggle", scope:"mic", enabled:false, id:"request"}); }
    catch { reply = null; }
    process.getuid = uid;
    result([reply?.outcome, reply?.id, !!reply?.reason, fs.readFileSync(p.MIC_DISABLED_FILE, "utf8")]);
  `)).toEqual(["reject", "request", true, "fixture"]);
});

test("private media checks socket switches at their existing names", () => {
  expect(fixture()(`
    const {handleSocketCommand} = await import("./src/socket-handlers.ts");
    const toggle = () => handleSocketCommand({cmd:"toggle", enabled:false, scope:"all"});
    const first = await toggle();
    const flags = [p.TTS_DISABLED_FILE, p.MIC_DISABLED_FILE, p.VOICE_DISABLED_FILE];
    const modes = flags.map(mode);
    fs.unlinkSync(p.VOICE_DISABLED_FILE);
    fs.symlinkSync(home + "/absent", p.VOICE_DISABLED_FILE);
    try { await toggle(); } catch {}
    result([first.outcome, modes, flags.every(file => file.startsWith(p.TMP_ROOT + "/")),
      fs.lstatSync(p.VOICE_DISABLED_FILE).isSymbolicLink(), fs.existsSync(home + "/absent")]);
  `)).toEqual(["accept", [0o600, 0o600, 0o600], true, true, false]);
});

test("private media reopens only regular replay files", () => {
  const run = fixture();
  expect(run(`
    const {addToHistory} = await import("./src/tts.ts");
    fs.writeFileSync(home + "/clip", "fixture");
    addToHistory("fixture", home + "/clip", "test");
    fs.unlinkSync(p.ttsHistoryFilePath(0));
    fs.symlinkSync(home + "/clip", p.ttsHistoryFilePath(0));
    result(true);
  `)).toBe(true);
  expect(run(`
    const {getHistoryEntry} = await import("./src/tts.ts");
    result(getHistoryEntry());
  `)).toBeNull();
});

test("private media accepts an owned local fine-tuning environment", () => {
  expect(fixture()(`
    process.umask(0o077);
    const base = home + "/.voicelayer", bin = base + "/xtts-finetune-env/bin";
    const training = base + "/voices/demo/fine-tuned-model/run/training";
    fs.mkdirSync(bin, {recursive:true});
    fs.mkdirSync(training + "/GPT_XTTS_test", {recursive:true});
    fs.mkdirSync(training + "/XTTS_v2.0_original_model_files");
    for (const file of ["GPT_XTTS_test/config.json", "GPT_XTTS_test/best_model.pth",
      "XTTS_v2.0_original_model_files/vocab.json"]) fs.writeFileSync(training + "/" + file, "");
    const python = bin + "/python3";
    fs.writeFileSync(python, "", {mode:0o700});
    const {isXTTSAvailable} = await import("./src/tts/xtts.ts");
    const available = () => isXTTSAvailable("demo");
    const checks = [available()];
    const uid = process.getuid;
    process.getuid = () => uid() + 1;
    checks.push(available());
    process.getuid = uid;
    fs.chmodSync(bin, 0o777);
    checks.push(available());
    fs.chmodSync(bin, 0o700);
    fs.chmodSync(python, 0o600);
    checks.push(available());
    fs.chmodSync(python, 0o700);
    fs.renameSync(python, home + "/other");
    fs.symlinkSync(home + "/other", python);
    checks.push(available());
    result(checks);
  `)).toEqual([true, false, false, false, false]);
});
