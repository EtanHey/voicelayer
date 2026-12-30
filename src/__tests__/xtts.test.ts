import { describe, it, expect, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { TEST_TMP } from "./setup/test-tmp";

describe("XTTS-v2 inference bridge", () => {
  const home = mkdtempSync(join(TEST_TMP, "xtts-"));
  const root = join(home, ".voicelayer");
  const training = join(root, "voices/fixture/fine-tuned-model/run/training");
  const trainingDir = join(training, "GPT_XTTS_FIXTURE");
  const expected = {
    trainingDir,
    checkpointPath: join(trainingDir, "best_model.pth"),
    configPath: join(trainingDir, "config.json"),
    vocabPath: join(training, "XTTS_v2.0_original_model_files/vocab.json"),
  };

  afterAll(() => rmSync(home, { recursive: true, force: true }));

  function probe() {
    const result = Bun.spawnSync({
      cmd: [process.execPath, "-e", `
        import { findXTTSCheckpoint, isXTTSAvailable } from "./src/tts/xtts";
        console.log(JSON.stringify(["fixture", "missing"].map(name => ({
          checkpoint: findXTTSCheckpoint(name), available: isXTTSAvailable(name)
        }))));
      `],
      cwd: join(import.meta.dir, "../.."),
      env: { ...process.env, HOME: home },
    });
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout.toString());
  }

  it("checks both venv and checkpoint and returns the exact training files", () => {
    mkdirSync(trainingDir, { recursive: true, mode: 0o700 });
    mkdirSync(join(training, "XTTS_v2.0_original_model_files"));
    writeFileSync(expected.checkpointPath, "");
    writeFileSync(expected.configPath, "{}");
    writeFileSync(expected.vocabPath, "{}");

    const missing = { checkpoint: null, available: false };
    expect(probe()).toEqual([{ checkpoint: expected, available: false }, missing]);

    const bin = join(root, "xtts-finetune-env/bin");
    mkdirSync(bin, { recursive: true, mode: 0o700 });
    writeFileSync(join(bin, "python3"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    expect(probe()).toEqual([{ checkpoint: expected, available: true }, missing]);
  });
});
