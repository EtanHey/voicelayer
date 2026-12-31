import { writeFileSync, rmSync } from "fs";
import { testTmp } from "./setup/test-tmp";
import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import * as recognizer from "../recognizer-state";
import { join } from "path";
import {
  WhisperCppBackend,
  WhisperCliError,
  WhisperServerBackend,
  WisprFlowBackend,
  getBackend,
  resetBackendCache,
  buildChunkPrompt,
  mergeChunkTranscripts,
  buildWhisperServerOptions,
} from "../stt";

// Real subprocesses: standalone p95 <= 3 ms; 4x rounded up, with a 5 s scheduling floor.
const SUBPROCESS_TEST_TIMEOUT_MS = 5_000;

function makePcm16Wav(
  durationSeconds: number,
  speechEndSeconds = durationSeconds,
): Uint8Array {
  const sampleRate = 16000;
  const channels = 1;
  const bitsPerSample = 16;
  const dataBytes = durationSeconds * sampleRate * channels * 2;
  const wav = new Uint8Array(44 + dataBytes);
  const view = new DataView(wav.buffer);
  const writeAscii = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) {
      wav[offset + i] = value.charCodeAt(i);
    }
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);

  const speechSamples = Math.max(
    0,
    Math.min(Math.floor(speechEndSeconds * sampleRate), dataBytes / 2),
  );
  const peak = 2000;
  const frequencyHz = 180;
  for (let i = 0; i < speechSamples; i++) {
    const sample = Math.round(
      peak * Math.sin((2 * Math.PI * frequencyHz * i) / sampleRate),
    );
    view.setInt16(44 + i * 2, sample, true);
  }

  return wav;
}

function addWavClick(
  wav: Uint8Array,
  timeSeconds: number,
  peak = 413,
  burstMs = 4,
): void {
  const sampleRate = 16000;
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const dataBytes = view.getUint32(40, true);
  const sampleCount = dataBytes / 2;
  const start = Math.max(
    0,
    Math.min(sampleCount - 1, Math.floor(timeSeconds * sampleRate)),
  );
  const burstSamples = Math.max(
    1,
    Math.min(sampleCount - start, Math.floor((sampleRate * burstMs) / 1000)),
  );
  const frequencyHz = 180;
  for (let i = 0; i < burstSamples; i++) {
    const sample = Math.round(
      peak * Math.sin((2 * Math.PI * frequencyHz * i) / sampleRate),
    );
    view.setInt16(44 + (start + i) * 2, sample, true);
  }
}

describe("STT backends", () => {
  beforeEach(() => {
    resetBackendCache();
  });

  afterEach(() => {
    resetBackendCache();
  });

  describe("WhisperCppBackend", () => {
    it("has correct name", () => {
      const backend = new WhisperCppBackend();
      expect(backend.name).toBe("whisper.cpp");
    });

    it("isAvailable checks for binary and model", async () => {
      const backend = new WhisperCppBackend();
      expect(await backend.isAvailable()).toBe(false);
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    it("getModelInfo returns binary and model paths", () => {
      const backend = new WhisperCppBackend();
      const info = backend.getModelInfo();
      expect(info).toHaveProperty("binary");
      expect(info).toHaveProperty("model");
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    it("transcribe throws when binary not found", async () => {
      const backend = new WhisperCppBackend();

      // Prevent transcribe() from re-detecting a real local install.
      Object.defineProperty(backend, "binaryPath", {
        configurable: true,
        get: () => null,
        set: () => {},
      });
      Object.defineProperty(backend, "modelPath", {
        configurable: true,
        get: () => "/some/model.bin",
        set: () => {},
      });

      const savedModel = process.env.QA_VOICE_WHISPER_MODEL;
      const fixtureModel = testTmp("missing-binary-model.bin");
      writeFileSync(fixtureModel, "fixture weights");
      process.env.QA_VOICE_WHISPER_MODEL = fixtureModel;
      try {
        await expect(backend.transcribe("/tmp/test.wav")).rejects.toThrow("whisper-cpp");
      } finally {
        rmSync(fixtureModel, { force: true });
        if (savedModel === undefined) delete process.env.QA_VOICE_WHISPER_MODEL;
        else process.env.QA_VOICE_WHISPER_MODEL = savedModel;
      }
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    it("transcribe resolves brew by absolute path for launchd-style PATHs", async () => {
      const savedModel = process.env.QA_VOICE_WHISPER_MODEL;
      const fixtureModel = testTmp("cli-model.bin");
      writeFileSync(fixtureModel, "fixture weights");
      process.env.QA_VOICE_WHISPER_MODEL = fixtureModel;
      const savedGate = process.env.VOICELAYER_STT_OUTRO_GATE;
      process.env.VOICELAYER_STT_OUTRO_GATE = "0"; // This case isolates CLI environment/prompt wiring.
      const backend = new WhisperCppBackend();
      const originalSpawn = Bun.spawn;
      const originalSpawnSync = Bun.spawnSync;
      const spawnSyncCalls: string[][] = [];
      let whisperEnv: Record<string, string> | undefined;

      Object.defineProperty(backend, "binaryPath", {
        configurable: true,
        get: () => "/opt/homebrew/bin/whisper-cli",
        set: () => {},
      });
      Object.defineProperty(backend, "modelPath", {
        configurable: true,
        get: () => fixtureModel,
        set: () => {},
      });

      // @ts-ignore - test double
      Bun.spawnSync = (cmd: string[]) => {
        spawnSyncCalls.push([...cmd]);

        if (cmd[0] === "which" && cmd[1] === "brew") {
          return {
            exitCode: 1,
            stdout: new Uint8Array(0),
            stderr: new Uint8Array(0),
          };
        }

        if (cmd[0] === "/opt/homebrew/bin/brew" && cmd[1] === "--version") {
          return {
            exitCode: 0,
            stdout: Buffer.from("Homebrew 4.0.0\n"),
            stderr: new Uint8Array(0),
          };
        }

        if (
          cmd[0] === "/opt/homebrew/bin/brew" &&
          cmd[1] === "--prefix" &&
          cmd[2] === "whisper-cpp"
        ) {
          return {
            exitCode: 0,
            stdout: Buffer.from("/opt/homebrew/opt/whisper-cpp\n"),
            stderr: new Uint8Array(0),
          };
        }

        return {
          exitCode: 1,
          stdout: new Uint8Array(0),
          stderr: new Uint8Array(0),
        };
      };

      // @ts-ignore - test double
      Bun.spawn = (cmd: string[], opts?: { env?: Record<string, string> }) => {
        whisperEnv = opts?.env;
        const stdout = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("transcribed text\n"));
            controller.close();
          },
        });
        const stderr = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        });
        return {
          stdout,
          stderr,
          exited: Promise.resolve(0),
          pid: 12345,
          kill: () => {},
        };
      };

      try {
        const result = await backend.transcribe("/tmp/test.wav");
        expect(result.text).toBe("transcribed text");
        expect(whisperEnv?.GGML_METAL_PATH_RESOURCES).toBe(
          "/opt/homebrew/opt/whisper-cpp/share/whisper-cpp",
        );
        expect(spawnSyncCalls).toContainEqual([
          "/opt/homebrew/bin/brew",
          "--prefix",
          "whisper-cpp",
        ]);
      } finally {
        rmSync(fixtureModel, { force: true });
        if (savedModel === undefined) delete process.env.QA_VOICE_WHISPER_MODEL;
        else process.env.QA_VOICE_WHISPER_MODEL = savedModel;
        if (savedGate === undefined) delete process.env.VOICELAYER_STT_OUTRO_GATE;
        else process.env.VOICELAYER_STT_OUTRO_GATE = savedGate;
        Bun.spawn = originalSpawn;
        Bun.spawnSync = originalSpawnSync;
      }
    });

    it("transcribe uses the whisper-cli prompt flag for explicit language modes", async () => {
      const savedModel = process.env.QA_VOICE_WHISPER_MODEL;
      const fixtureModel = testTmp("cli-model.bin");
      writeFileSync(fixtureModel, "fixture weights");
      process.env.QA_VOICE_WHISPER_MODEL = fixtureModel;
      const savedGate = process.env.VOICELAYER_STT_OUTRO_GATE;
      process.env.VOICELAYER_STT_OUTRO_GATE = "0"; // This case isolates CLI environment/prompt wiring.
      const backend = new WhisperCppBackend();
      const originalSpawn = Bun.spawn;
      const originalSpawnSync = Bun.spawnSync;
      let whisperCmd: string[] | undefined;
      const savedLang = process.env.QA_VOICE_WHISPER_LANG;
      process.env.QA_VOICE_WHISPER_LANG = "english";

      Object.defineProperty(backend, "binaryPath", {
        configurable: true,
        get: () => "/opt/homebrew/bin/whisper-cli",
        set: () => {},
      });
      Object.defineProperty(backend, "modelPath", {
        configurable: true,
        get: () => fixtureModel,
        set: () => {},
      });

      // @ts-ignore - test double
      Bun.spawnSync = (_cmd: string[]) => ({
        exitCode: 1,
        stdout: new Uint8Array(0),
        stderr: new Uint8Array(0),
      });

      // @ts-ignore - test double
      Bun.spawn = (cmd: string[]) => {
        whisperCmd = [...cmd];
        const stdout = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("transcribed text\n"));
            controller.close();
          },
        });
        const stderr = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        });
        return {
          stdout,
          stderr,
          exited: Promise.resolve(0),
          pid: 12345,
          kill: () => {},
        };
      };

      try {
        const result = await backend.transcribe("/tmp/test.wav");
        expect(result.text).toBe("transcribed text");
        expect(whisperCmd).toContain("--prompt");
        expect(whisperCmd).not.toContain("--initial-prompt");
        const promptIndex = whisperCmd!.indexOf("--prompt");
        expect(promptIndex).toBeGreaterThan(-1);
        expect(whisperCmd![promptIndex + 1]).toContain("Wispr Flow");
        expect(whisperCmd![promptIndex + 1]).toContain("VoiceLayer");
      } finally {
        rmSync(fixtureModel, { force: true });
        if (savedModel === undefined) delete process.env.QA_VOICE_WHISPER_MODEL;
        else process.env.QA_VOICE_WHISPER_MODEL = savedModel;
        if (savedGate === undefined) delete process.env.VOICELAYER_STT_OUTRO_GATE;
        else process.env.VOICELAYER_STT_OUTRO_GATE = savedGate;
        if (savedLang) process.env.QA_VOICE_WHISPER_LANG = savedLang;
        else delete process.env.QA_VOICE_WHISPER_LANG;
        Bun.spawn = originalSpawn;
        Bun.spawnSync = originalSpawnSync;
      }
    });
  });

  describe("WisprFlowBackend", () => {
    it("has correct name", () => {
      const backend = new WisprFlowBackend();
      expect(backend.name).toBe("wispr-flow");
    });

    it("isAvailable returns true when WISPR_KEY is set", async () => {
      const saved = process.env.QA_VOICE_WISPR_KEY;
      process.env.QA_VOICE_WISPR_KEY = "test-key";
      try {
        const backend = new WisprFlowBackend();
        expect(await backend.isAvailable()).toBe(true);
      } finally {
        if (saved) process.env.QA_VOICE_WISPR_KEY = saved;
        else delete process.env.QA_VOICE_WISPR_KEY;
      }
    });

    it("isAvailable returns false when WISPR_KEY is not set", async () => {
      const saved = process.env.QA_VOICE_WISPR_KEY;
      delete process.env.QA_VOICE_WISPR_KEY;
      try {
        const backend = new WisprFlowBackend();
        expect(await backend.isAvailable()).toBe(false);
      } finally {
        if (saved) process.env.QA_VOICE_WISPR_KEY = saved;
      }
    });

    it("transcribe throws when WISPR_KEY is not set", async () => {
      const saved = process.env.QA_VOICE_WISPR_KEY;
      delete process.env.QA_VOICE_WISPR_KEY;
      try {
        const backend = new WisprFlowBackend();
        await expect(backend.transcribe("/tmp/test.wav")).rejects.toThrow(
          "QA_VOICE_WISPR_KEY",
        );
      } finally {
        if (saved) process.env.QA_VOICE_WISPR_KEY = saved;
      }
    });
  });

  describe("WhisperServerBackend", () => {
    it("has correct name", () => {
      const backend = new WhisperServerBackend();
      expect(backend.name).toBe("whisper-server");
    });

    it("transcribes an existing WAV file through the resident server", async () => {
      const wavPath = testTmp("voicelayer-whisper-server-backend-test.wav");
      await Bun.write(wavPath, new Uint8Array([1, 2, 3, 4]));
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async (wavData) => {
          expect(Array.from(wavData)).toEqual([1, 2, 3, 4]);
          return "resident text";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe("resident text");
      expect(result.backend).toBe("whisper-server");
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    });

    async function captureTailVerifyLog<T>(
      run: () => Promise<T>,
    ): Promise<{ value: T; lines: string[] }> {
      const lines: string[] = [];
      const originalError = console.error;
      console.error = (...args: unknown[]) => {
        const line = args.map(String).join(" ");
        if (line.includes("tail verify")) lines.push(line);
      };
      try {
        return { value: await run(), lines };
      } finally {
        console.error = originalError;
      }
    }

    it("returns the full-decode text verbatim when tail verify would append a duplicated last sentence", async () => {
      const wavPath = testTmp("voicelayer-whisper-server-tail-log-dup-test.wav");
      await Bun.write(wavPath, makePcm16Wav(31));
      const fullText =
        "We should ship the plan today. Then we can test the release build.";
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async (_wavData, options) =>
          options?.prompt
            ? "Then we can test the release build. Then we can test the release build."
            : fullText,
      });

      const { value: result, lines } = await captureTailVerifyLog(() =>
        backend.transcribe(wavPath),
      );

      expect(result.text).toBe(fullText);
      expect(result.backend).toBe("whisper-server");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("would append");
      expect(lines[0]).toContain("+7 words");
      expect(lines[0]).toContain("backend=whisper-server");
      expect(lines[0]).not.toContain("release build");
    });

    it("keeps the text unchanged and logs the word count when the tail decode finds extra words", async () => {
      const wavPath = testTmp("voicelayer-whisper-server-tail-log-extra-test.wav");
      await Bun.write(wavPath, makePcm16Wav(31));
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async (_wavData, options) =>
          options?.prompt
            ? "backfill migration. And lastly, how long will it take?"
            : "Let's plan the backfill migration",
      });

      const { value: result, lines } = await captureTailVerifyLog(() =>
        backend.transcribe(wavPath),
      );

      expect(result.text).toBe("Let's plan the backfill migration");
      expect(result.backend).toBe("whisper-server");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("would append");
      expect(lines[0]).toContain("+7 words");
      expect(lines[0]).toContain("prompted");
      expect(lines[0]).toContain("backend=whisper-server");
      expect(lines[0]).not.toContain("lastly");
    });

    // TAILLOG1 R1 (Sol): a 31 s take with loud speech to 24 s, background
    // peak 40, and a final closer at 28-28.8 s. Peak 180 sits under the outro
    // gate's floor+16 dB threshold, so only the stale-segments skip protects it.
    function quietCloserWav(closerPeak: number): Uint8Array {
      const seconds = 31;
      const out = new Uint8Array(44 + seconds * 16000 * 2);
      const view = new DataView(out.buffer);
      for (const [offset, tag] of [[0, "RIFF"], [8, "WAVE"], [12, "fmt "], [36, "data"]] as const) {
        for (let j = 0; j < tag.length; j++) out[offset + j] = tag.charCodeAt(j);
      }
      view.setUint32(4, out.length - 8, true);
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true);
      view.setUint16(22, 1, true);
      view.setUint32(24, 16000, true);
      view.setUint32(28, 32000, true);
      view.setUint16(32, 2, true);
      view.setUint16(34, 16, true);
      view.setUint32(40, out.length - 44, true);
      for (let i = 0; i < seconds * 16000; i++) {
        const t = i / 16000;
        const peak = t < 24 ? 2000 : t >= 28 && t < 28.8 ? closerPeak : 40;
        view.setInt16(44 + i * 2, Math.round(peak * Math.sin(2 * Math.PI * 180 * t)), true);
      }
      return out;
    }

    async function transcribeWithFinalCloser(
      closer: string,
      closerPeak: number,
      tailText: string,
    ) {
      const savedGate = process.env.VOICELAYER_STT_OUTRO_GATE;
      process.env.VOICELAYER_STT_OUTRO_GATE = "1";
      try {
        const wavPath = testTmp(`voicelayer-tail-closer-${closerPeak}-${closer.length}-${tailText.length}.wav`);
        await Bun.write(wavPath, quietCloserWav(closerPeak));
        let calls = 0;
        const backend = new WhisperServerBackend({
          isServerAvailable: () => true,
          transcribeViaServer: async (_wavData, options) => {
            calls++;
            if (calls === 1) {
              options?.onSegments?.([
                { text: "We should ship the release build.", startS: 0, endS: 24 },
                { text: ` ${closer}`, startS: 28, endS: 28.8 },
              ]);
              return `We should ship the release build. ${closer}`;
            }
            return tailText;
          },
        });
        return await captureTailVerifyLog(() => backend.transcribe(wavPath));
      } finally {
        if (savedGate === undefined) delete process.env.VOICELAYER_STT_OUTRO_GATE;
        else process.env.VOICELAYER_STT_OUTRO_GATE = savedGate;
      }
    }

    it("keeps a quiet real final closer when tail verify would have rewritten the text", async () => {
      // Main skipped the outro gate as segments-stale here; log-only must keep that skip.
      const { value: result, lines } = await transcribeWithFinalCloser(
        "Thank you.",
        180,
        "release build. Thank you. Keep going with the plan.",
      );

      expect(lines[0]).toContain("would append +5 words");
      expect(result.text).toBe("We should ship the release build. Thank you.");
      expect(result.backend).toBe("whisper-server");
    });

    it("keeps a loud real final closer when tail verify would have rewritten the text", async () => {
      const { value: result } = await transcribeWithFinalCloser(
        "Thank you.",
        2000,
        "release build. Thank you. Keep going with the plan.",
      );

      expect(result.text).toBe("We should ship the release build. Thank you.");
      expect(result.backend).toBe("whisper-server");
    });

    it("still gates the same quiet closer when tail verify confirms the ending", async () => {
      // Control: the outro gate is live on this fixture; only a would-rewrite skips it.
      const { value: result, lines } = await transcribeWithFinalCloser(
        "Thank you.",
        180,
        "release build. Thank you.",
      );

      expect(lines[0]).toContain("would not append");
      expect(result.text).toBe("We should ship the release build.");
      expect(result.backend).toBe("whisper-server+outro");
    });

    // TAILLOG2 (Sol R2): main returned the artifact-stripped merge. When the
    // strip undoes the whole change, main's text was unchanged and its gates
    // ran; the gate skip must follow the same post-strip comparison.
    for (const decode of ["prompted", "unprompted"] as const) {
      it(`still gates an interior outro when the artifact strip undoes the ${decode} tail merge`, async () => {
        const savedGate = process.env.VOICELAYER_STT_OUTRO_GATE;
        process.env.VOICELAYER_STT_OUTRO_GATE = "1";
        try {
          const wavPath = testTmp(`voicelayer-tail-artifact-edge-${decode}.wav`);
          await Bun.write(wavPath, quietCloserWav(180));
          const full = "We should ship the release build. Thank you. Is it ready?";
          let calls = 0;
          const backend = new WhisperServerBackend({
            isServerAvailable: () => true,
            transcribeViaServer: async (_wavData, options) => {
              calls++;
              if (calls === 1) {
                options?.onSegments?.([
                  { text: "We should ship the release build.", startS: 0, endS: 24 },
                  { text: " Thank you.", startS: 25, endS: 25.8 },
                  { text: " Is it ready?", startS: 28, endS: 28.8 },
                ]);
                return full;
              }
              if (decode === "unprompted" && calls === 2) return "unrelated noise";
              return "Is it ready? okay.";
            },
          });

          const { value: result, lines } = await captureTailVerifyLog(() =>
            backend.transcribe(wavPath),
          );

          expect(calls).toBe(decode === "prompted" ? 2 : 3);
          expect(result.text).toBe("We should ship the release build. Is it ready?");
          expect(result.backend).toBe("whisper-server+outro");
          expect(lines[0]).toContain("would not append");
          expect(lines[0]).toContain(`via ${decode} decode`);
        } finally {
          if (savedGate === undefined) delete process.env.VOICELAYER_STT_OUTRO_GATE;
          else process.env.VOICELAYER_STT_OUTRO_GATE = savedGate;
        }
      });
    }

    it("keeps a quiet final caption-class line when tail verify would have rewritten the text", async () => {
      // Main's caption gate refused stale segments too; log-only must keep that refusal.
      const { value: result, lines } = await transcribeWithFinalCloser(
        "Transcription by CastingWords.",
        180,
        "release build. Transcription by CastingWords. Keep going with the plan.",
      );

      expect(lines[0]).toContain("would append");
      expect(result.text).toBe("We should ship the release build. Transcription by CastingWords.");
      expect(result.backend).toBe("whisper-server");
    });

    it("still gates the same quiet caption-class line when tail verify confirms the ending", async () => {
      const { value: result, lines } = await transcribeWithFinalCloser(
        "Transcription by CastingWords.",
        180,
        "release build. Transcription by CastingWords.",
      );

      expect(lines[0]).toContain("would not append");
      expect(result.text).toBe("We should ship the release build.");
      expect(result.backend).toBe("whisper-server+caption");
    });

    it("verifies long recordings with a tail decode but keeps the full-decode text (log-only)", async () => {
      const wavPath = testTmp("voicelayer-whisper-server-tail-verify-test.wav");
      await Bun.write(wavPath, makePcm16Wav(31));
      const requestSizes: number[] = [];
      const prompts: Array<string | undefined> = [];
      const languages: Array<string | undefined> = [];
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async (wavData, options) => {
          requestSizes.push(wavData.byteLength);
          prompts.push(options?.prompt);
          languages.push(options?.language);
          return requestSizes.length === 1
            ? "Let's plan the backfill migration"
            : "backfill migration. And lastly, how long do you think it'll take to do the backfill? Okay.";
        },
      });

      const previousLanguage = process.env.QA_VOICE_WHISPER_LANG;
      process.env.QA_VOICE_WHISPER_LANG = "en";
      const result = await backend.transcribe(wavPath, { languageMode: "hebrew" }).finally(() => {
        if (previousLanguage === undefined) delete process.env.QA_VOICE_WHISPER_LANG;
        else process.env.QA_VOICE_WHISPER_LANG = previousLanguage;
      });

      expect(requestSizes).toHaveLength(2);
      expect(requestSizes[1]).toBeLessThan(requestSizes[0]);
      expect(prompts[1]).toContain("Let's plan the backfill migration");
      expect(languages).toEqual(["he", "he"]);
      // Etan's ruling B (2026-10-19): tail verify is log-only, so the full-decode text stands.
      expect(result.text).toBe("Let's plan the backfill migration");
      expect(result.backend).toBe("whisper-server");
    });

    it("does not append All right / Thank you from a silent 12s tail on a sub-chunked recording", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-silent-tail-thank-you-test.wav");
      const wav = makePcm16Wav(64.8, 16);
      addWavClick(wav, 35.25, 655);
      addWavClick(wav, 64.5, 413);
      await Bun.write(wavPath, wav);
      const transcripts: string[] = [];
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async (_wavData, options) => {
          if (!options?.prompt) {
            transcripts.push("Should we ship the plan now? All right.");
            return "Should we ship the plan now? All right.";
          }
          transcripts.push("All right. Thank you.");
          return "All right. Thank you.";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(transcripts).toEqual(["Should we ship the plan now? All right."]);
      expect(result.text).toBe("Should we ship the plan now? All right.");
      expect(result.text).not.toMatch(/thank you/i);
      expect(result.backend).toBe("whisper-server");
    });

    it("still runs the tail decode but keeps the full-decode text when a sub-chunked recording has speech in the last 12s", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-subchunked-energetic-tail-test.wav");
      await Bun.write(wavPath, makePcm16Wav(64.8));
      const requestSizes: number[] = [];
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async (wavData, options) => {
          requestSizes.push(wavData.byteLength);
          return options?.prompt
            ? "backfill migration. And lastly, how long do you think it'll take to do the backfill? Okay."
            : "Let's plan the backfill migration";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(requestSizes).toHaveLength(2);
      expect(requestSizes[1]).toBeLessThan(requestSizes[0]);
      // Etan's ruling B (2026-10-19): tail verify is log-only, so the full-decode text stands.
      expect(result.text).toBe("Let's plan the backfill migration");
      expect(result.backend).toBe("whisper-server");
    });

    it("keeps full-window text when tail verification has no overlap", async () => {
      const wavPath = testTmp("voicelayer-whisper-server-tail-no-overlap-test.wav");
      await Bun.write(wavPath, makePcm16Wav(31));
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async (_wavData, _options) =>
          _options?.prompt
            ? "unrelated prompt-biased hallucination"
            : "the original complete transcript",
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe("the original complete transcript");
      expect(result.backend).toBe("whisper-server");
    });

    it("keeps full-window text when tail verification only overlaps one word", async () => {
      const wavPath = testTmp("voicelayer-whisper-server-tail-one-word-test.wav");
      await Bun.write(wavPath, makePcm16Wav(31));
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          return calls === 1
            ? "we should keep the"
            : "the unrelated hallucinated ending";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe("we should keep the");
      expect(result.backend).toBe("whisper-server");
    });

    it("rejects prompted tail verification when it replays an earlier phrase instead of extending the transcript", async () => {
      const wavPath = testTmp("voicelayer-whisper-server-tail-replay-test.wav");
      await Bun.write(wavPath, makePcm16Wav(71));
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          return calls === 1
            ? "arrange the brass lanterns carefully beside the arch, because the silver turtles need every basket for the parade, well the turtles"
            : "the silver turtles need every basket for the parade, the silver turtles need every basket for the parade";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe(
        "arrange the brass lanterns carefully beside the arch, because the silver turtles need every basket for the parade, well the turtles",
      );
      expect(result.backend).toBe("whisper-server");
    });

    it("does not append a tail extension that intentionally repeats an earlier phrase (log-only)", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-tail-repeat-extension-test.wav");
      await Bun.write(wavPath, makePcm16Wav(71));
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          return calls === 1
            ? "intro alpha beta gamma delta prior thought and then alpha beta"
            : "alpha beta gamma delta new words";
        },
      });

      const result = await backend.transcribe(wavPath);

      // Etan's ruling B (2026-10-19): tail verify is log-only, so the full-decode text stands.
      expect(result.text).toBe(
        "intro alpha beta gamma delta prior thought and then alpha beta",
      );
      expect(result.backend).toBe("whisper-server");
    });

    it("does not append a one-word tail extension after an intentionally repeated phrase (log-only)", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-tail-one-word-extension-test.wav");
      await Bun.write(wavPath, makePcm16Wav(71));
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          return calls === 1
            ? "intro alpha beta gamma delta prior thought and then alpha beta"
            : "alpha beta gamma delta finale";
        },
      });

      const result = await backend.transcribe(wavPath);

      // Etan's ruling B (2026-10-19): tail verify is log-only, so the full-decode text stands.
      expect(result.text).toBe(
        "intro alpha beta gamma delta prior thought and then alpha beta",
      );
      expect(result.backend).toBe("whisper-server");
    });

    it("repairs a leading punctuation-only resident decode when retry preserves the start", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-leading-punctuation-test.wav");
      await Bun.write(wavPath, makePcm16Wav(8));
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          return calls === 1
            ? ", the brass lantern is another ornament"
            : "Well now, the brass lantern is another ornament";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe("Well now, the brass lantern is another ornament");
      expect(result.backend).toBe("whisper-server+head");
    });

    it("keeps leading punctuation retry text when the retry does not preserve the start", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-leading-punctuation-no-overlap-test.wav");
      await Bun.write(wavPath, makePcm16Wav(8));
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          return calls === 1
            ? ", the brass lantern is another ornament"
            : "unrelated retry hallucination";
        },
        fallbackBackend: {
          name: "whisper-cpp",
          isAvailable: async () => true,
          transcribe: async () => ({
            text: "also unrelated fallback text",
            backend: "whisper-cpp",
            durationMs: 1,
          }),
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe(", the brass lantern is another ornament");
      expect(result.backend).toBe("whisper-server");
    });

    for (const [resident, interruption] of [
      [", keep every word from this complete recording", "timed out"],
      [", keep every word from this complete recording", "cancelled"],
      ["", "timed out"],
    ] as const) {
      it(`resident ${resident ? "head check" : "empty fallback"} ${interruption} never retries the CLI`, async () => {
        const wavPath = testTmp("interrupted-resident-check.wav");
        await Bun.write(wavPath, makePcm16Wav(8));
        const failure = new WhisperCliError({ stdout: "partial", stderr: "", exitCode: 1 }, interruption);
        let attempts = 0;
        const backend = new WhisperServerBackend({
          isServerAvailable: () => true,
          transcribeViaServer: async () => resident,
          fallbackBackend: {
            name: "whisper.cpp",
            isAvailable: async () => true,
            transcribe: async () => { attempts++; throw failure; },
          },
        });
        const result = backend.transcribe(wavPath);
        if (resident && interruption === "timed out") expect((await result).text).toBe(resident);
        else await expect(result).rejects.toBe(failure);
        expect(attempts).toBe(1);
      });
    }

    it("falls back to whisper-cli when resident head retry keeps leading punctuation", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-leading-punctuation-cli-fallback-test.wav");
      await Bun.write(wavPath, makePcm16Wav(8));
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () =>
          ", the painted pavilion is rather unusual, but it is much",
        fallbackBackend: {
          name: "whisper-cpp",
          isAvailable: async () => true,
          transcribe: async () => ({
            text: "Well now, the painted pavilion is rather unusual, but it is much",
            backend: "whisper-cpp",
            durationMs: 1,
          }),
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe(
        "Well now, the painted pavilion is rather unusual, but it is much",
      );
      expect(result.backend).toBe("whisper-server+head-cli");
    });

    it("preserves a repeated trailing phrase without occurrence-to-audio evidence", async () => {
      const wavPath = testTmp("voicelayer-whisper-server-tail-echo-test.wav");
      await Bun.write(wavPath, makePcm16Wav(31));
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async (_wavData, options) =>
          options?.prompt
            ? "unrelated tail text"
            : "what we were supposed to. For fuck's sake, this is getting sickening. For fuck's sake.",
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe(
        "what we were supposed to. For fuck's sake, this is getting sickening. For fuck's sake.",
      );
      expect(result.backend).toBe("whisper-server");
    });

    it("keeps a compressed final sentence when prompted tail decode has no overlap (log-only)", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-tail-compressed-sentence-test.wav");
      await Bun.write(wavPath, makePcm16Wav(31));
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async (_wavData, options) => {
          calls++;
          if (calls === 1) {
            return "Are these two garden paths separate or parallel or are they connected? The gardener is puzzled about those paths. Paths.";
          }
          if (options?.prompt) {
            return "The brass arch connects both paths.";
          }
          return "or are they connected? The gardener is puzzled about those paths. The brass arch connects both paths.";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(calls).toBe(3);
      // Etan's ruling B (2026-10-19): tail verify is log-only, so the full-decode text stands.
      expect(result.text).toBe(
        "Are these two garden paths separate or parallel or are they connected? The gardener is puzzled about those paths. Paths.",
      );
      expect(result.backend).toBe("whisper-server");
    });

    it("keeps a repeated non-short orphan instead of repairing it from the prompted tail (log-only)", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-tail-prompted-orphan-test.wav");
      await Bun.write(wavPath, makePcm16Wav(31));
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          return calls === 1
            ? "The gardener is puzzled about those paths. Paths."
            : "The gardener is puzzled about those paths. The brass arch connects both paths.";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(calls).toBe(2);
      // Etan's ruling B (2026-10-19): tail verify is log-only, so the full-decode text stands.
      expect(result.text).toBe("The gardener is puzzled about those paths. Paths.");
      expect(result.backend).toBe("whisper-server");
    });

    it("verifies medium recordings with a tail decode but keeps the full-decode text (log-only)", async () => {
      const wavPath = testTmp("voicelayer-whisper-server-medium-tail-test.wav");
      await Bun.write(wavPath, makePcm16Wav(17));
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          return calls === 1
            ? "can you just do this and then veleeora me when you have the velexora veleyora for the velexora veldwora velezora velfaora do you"
            : "and then veleeora me when you have the velexora veleyora for the velexora veldwora velezora velfaora do you have the velexora veleyora for the velexora veldwora velezora velfaora";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(calls).toBe(2);
      // Etan's ruling B (2026-10-19): tail verify is log-only, so the full-decode text stands.
      expect(result.text).toBe(
        "can you just do this and then veleeora me when you have the velexora veleyora for the velexora veldwora velezora velfaora do you",
      );
      expect(result.backend).toBe("whisper-server");
    });

    it("skips unprompted tail retry when prompted tail confirms the current ending", async () => {
      const wavPath = testTmp("voicelayer-whisper-server-tail-confirmed-test.wav");
      await Bun.write(wavPath, makePcm16Wav(17));
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async (_wavData, options) => {
          calls++;
          if (calls === 1) return "we should keep this current ending";
          if (options?.prompt) return "this current ending";
          return "this current ending hallucinated continuation";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(calls).toBe(2);
      expect(result.text).toBe("we should keep this current ending");
      expect(result.backend).toBe("whisper-server");
    });

    it("still retries unprompted tail when the confirmed ending is a dangling cue, but keeps the full-decode text (log-only)", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-dangling-confirmed-tail-test.wav");
      await Bun.write(wavPath, makePcm16Wav(17));
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async (_wavData, options) => {
          calls++;
          if (calls === 1) return "we should talk about it do you";
          if (options?.prompt) return "talk about it do you";
          return "talk about it do you want the next goal";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(calls).toBe(3);
      // Etan's ruling B (2026-10-19): tail verify is log-only, so the full-decode text stands.
      expect(result.text).toBe("we should talk about it do you");
      expect(result.backend).toBe("whisper-server");
    });

    it("refuses to drop a repeated short common word as a tail orphan", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-tail-short-orphan-test.wav");
      await Bun.write(wavPath, makePcm16Wav(31));
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          return calls === 1
            ? "I can do it. It."
            : "I can do it. Then it should continue.";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe("I can do it. It.");
      expect(result.backend).toBe("whisper-server");
    });

    it("preserves adjacent repeated phrases in long resident decodes when they appear only twice", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-adjacent-tail-echo-test.wav");
      await Bun.write(wavPath, makePcm16Wav(31));
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async (_wavData, options) =>
          options?.prompt
            ? "unrelated tail text"
            : "we should keep working through the night please repeat after me please repeat after me",
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe(
        "we should keep working through the night please repeat after me please repeat after me",
      );
      expect(result.backend).toBe("whisper-server");
    });

    it("preserves intentional adjacent repeated phrases in short resident decodes", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-short-intentional-repeat-test.wav");
      await Bun.write(wavPath, makePcm16Wav(8));
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () =>
          "please repeat after me please repeat after me",
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe("please repeat after me please repeat after me");
      expect(result.backend).toBe("whisper-server");
    });

    it("preserves adjacent repeated phrases in medium resident decodes", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-medium-intentional-repeat-test.wav");
      await Bun.write(wavPath, makePcm16Wav(17));
      const repeated = "please repeat after me";
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async (_wavData, options) =>
          options?.prompt
            ? "repeat after me"
            : `${repeated} ${repeated} ${repeated}`,
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe(`${repeated} ${repeated} ${repeated}`);
      expect(result.backend).toBe("whisper-server");
    });

    it("preserves separated repeated phrases in medium resident decodes", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-medium-separated-echo-test.wav");
      await Bun.write(wavPath, makePcm16Wav(17));
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async (_wavData, options) =>
          options?.prompt
            ? "unrelated tail text"
            : "what we were supposed to. For fuck's sake, this is getting sickening. For fuck's sake.",
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe(
        "what we were supposed to. For fuck's sake, this is getting sickening. For fuck's sake.",
      );
      expect(result.backend).toBe("whisper-server");
    });

    it("preserves all adjacent repeated phrases without acoustic rejection", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-multi-adjacent-tail-echo-test.wav");
      await Bun.write(wavPath, makePcm16Wav(71));
      const repeated = "the silver turtles need every basket for the parade";
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async (_wavData, options) =>
          options?.prompt
            ? "unrelated tail text"
            : `we should keep working through the night, ${repeated}, ${repeated}, ${repeated}`,
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe(
        `we should keep working through the night, ${repeated}, ${repeated}, ${repeated}`,
      );
      expect(result.backend).toBe("whisper-server");
    });

    it("preserves real tail filler when it was already in the full-window decode", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-tail-real-filler-test.wav");
      await Bun.write(wavPath, makePcm16Wav(31));
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          return calls === 1 ? "we are shipping? okay" : "are shipping? okay";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe("we are shipping? okay");
      expect(result.backend).toBe("whisper-server");
    });

    it("does not strip dictated filler from chunked long recordings", async () => {
      const wavPath = testTmp("voicelayer-whisper-server-chunked-filler-test.wav");
      await Bun.write(wavPath, makePcm16Wav(95));
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "first chunk asks are we shipping";
          if (calls === 2) return "are we shipping? okay";
          return "okay and done";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe(
        "first chunk asks are we shipping? okay and done",
      );
      expect(result.backend).toBe("whisper-server+chunks");
    });

    it("repairs leading punctuation in chunked long recordings with a clean head decode", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-chunked-leading-punctuation-test.wav");
      await Bun.write(wavPath, makePcm16Wav(95));
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return ", what? Lantern six. The gardener thinks the owl stayed";
          if (calls === 2) return "owl stayed beside the fountain";
          if (calls === 3) return "the fountain and the brass gate should remain open";
          if (calls === 4) return "remain open before the parade";
          return "uh what lantern six the gardener thinks the owl stayed";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe(
        "uh what? Lantern six. The gardener thinks the owl stayed beside the fountain and the brass gate should remain open before the parade",
      );
      expect(result.backend).toBe("whisper-server+chunks+head");
    });

    it("falls back from chunked mode when a chunk decodes empty", async () => {
      const wavPath = testTmp("voicelayer-whisper-server-chunk-empty-test.wav");
      await Bun.write(wavPath, makePcm16Wav(95));
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "first chunk";
          if (calls === 2) return "";
          return "full-window fallback text";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe("full-window fallback text");
      expect(result.backend).toBe("whisper-server");
    });

    it("uses overlapping chunk decode for very long recordings instead of a single compressed window", async () => {
      const wavPath = testTmp("voicelayer-whisper-server-chunked-test.wav");
      await Bun.write(wavPath, makePcm16Wav(95));
      const requestSizes: number[] = [];
      const prompts: Array<string | undefined> = [];
      const languages: Array<string | undefined> = [];
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async (wavData, options) => {
          requestSizes.push(wavData.byteLength);
          prompts.push(options?.prompt);
          languages.push(options?.language);
          if (requestSizes.length === 1) return "first chunk has setup";
          if (requestSizes.length === 2)
            return "setup and middle chunk continues";
          return "chunk continues with final decision";
        },
      });

      const previousLanguage = process.env.QA_VOICE_WHISPER_LANG;
      process.env.QA_VOICE_WHISPER_LANG = "en";
      const result = await backend.transcribe(wavPath, { languageMode: "auto" }).finally(() => {
        if (previousLanguage === undefined) delete process.env.QA_VOICE_WHISPER_LANG;
        else process.env.QA_VOICE_WHISPER_LANG = previousLanguage;
      });

      expect(requestSizes).toHaveLength(4);
      expect(requestSizes.every((size) => size < 95 * 16000 * 2)).toBe(true);
      // Chunk decodes carry no transcript prompt: a prompted beam decode runs
      // away at a chunk that ends mid-phrase (S1, 2.2.24).
      expect(prompts).toEqual([undefined, undefined, undefined, undefined]);
      expect(languages).toEqual(["auto", "auto", "auto", "auto"]);
      expect(result.text).toBe(
        "first chunk has setup and middle chunk continues with final decision",
      );
      expect(result.backend).toBe("whisper-server+chunks");
    });

    describe("prompted chunk runaway (S1 specimen shapes)", () => {
      // A synthetic decoder with the specimens' behaviour: one word per second
      // of audio; an UNPROMPTED decode of a slice returns exactly that slice's
      // words, a PROMPTED decode skips the words its prompt already holds and,
      // at the runaway chunk, repeats itself the way beam search did live.
      const SECONDS = 95;
      const RUNAWAY_START = 25;
      const speech = Array.from({ length: SECONDS }, (_, i) => `tok${i}`);

      function markedWav(): Uint8Array {
        const wav = makePcm16Wav(SECONDS);
        const view = new DataView(wav.buffer);
        // Second i's first sample is a zero crossing of the tone; stamp it so
        // the fake decoder can tell which slice it was sent.
        for (let i = 0; i < SECONDS; i++) view.setInt16(44 + i * 32_000, 1_000 + i, true);
        return wav;
      }

      function sliceOf(wavData: Uint8Array): { start: number; seconds: number } {
        const view = new DataView(wavData.buffer, wavData.byteOffset, wavData.byteLength);
        return {
          start: view.getInt16(44, true) - 1_000,
          seconds: Math.round(view.getUint32(40, true) / 32_000),
        };
      }

      function decoder(
        words: string[],
        runaway: (clean: string[]) => string[],
        requests: Array<{ start: number; seconds: number; prompt?: string }>,
      ) {
        return async (wavData: Uint8Array, options?: { prompt?: string }) => {
          const { start, seconds } = sliceOf(wavData);
          requests.push({ start, seconds, prompt: options?.prompt });
          const clean = words.slice(start, start + seconds);
          if (!options?.prompt) return clean.join(" ");
          const held = new Set(options.prompt.split(/\s+/));
          const skipped = clean.filter((word) => !held.has(word));
          return (start === RUNAWAY_START && seconds === 30 ? runaway(skipped) : skipped).join(" ");
        };
      }

      it("keeps one copy when a prompted chunk decode re-transcribes itself (specimen A: rewind)", async () => {
        const wavPath = testTmp("voicelayer-s1-rewind-test.wav");
        await Bun.write(wavPath, markedWav());
        const requests: Array<{ start: number; seconds: number; prompt?: string }> = [];
        const backend = new WhisperServerBackend({
          isServerAvailable: () => true,
          transcribeViaServer: decoder(speech, (clean) => [...clean, ...clean], requests),
        });

        const result = await backend.transcribe(wavPath);

        expect(result.text).toBe(speech.join(" "));
        expect(requests.filter((r) => r.seconds === 30 && r.prompt)).toEqual([]);
      });

      it("keeps one copy when a prompted chunk decode loops a short phrase (specimen B)", async () => {
        const wavPath = testTmp("voicelayer-s1-short-loop-test.wav");
        await Bun.write(wavPath, markedWav());
        const requests: Array<{ start: number; seconds: number; prompt?: string }> = [];
        const loop = (clean: string[]) => [
          ...clean.slice(0, 10),
          ...Array.from({ length: 5 }, () => clean.slice(10, 13)).flat(),
          ...clean.slice(13),
        ];
        const backend = new WhisperServerBackend({
          isServerAvailable: () => true,
          transcribeViaServer: decoder(speech, loop, requests),
        });

        const result = await backend.transcribe(wavPath);

        expect(result.text).toBe(speech.join(" "));
      });

      it("keeps genuine repeats, retractions and fragments the audio carries", async () => {
        const said = [...speech];
        // A five-word phrase said three times, a retraction, a cut-off word.
        // On the seams (review #139): the phrase spans the 25–30 s overlap, the
        // retraction the 50–55 s one, and "fu…" sits inside 75–80 s.
        said.splice(22, 15, ...Array.from({ length: 3 }, () => ["we", "need", "to", "ship", "this"]).flat());
        said.splice(49, 6, "the", "red", "—", "no,", "the", "blue");
        said[77] = "fu…";
        const wavPath = testTmp("voicelayer-s1-word-safety-test.wav");
        await Bun.write(wavPath, markedWav());
        const requests: Array<{ start: number; seconds: number; prompt?: string }> = [];
        const backend = new WhisperServerBackend({
          isServerAvailable: () => true,
          transcribeViaServer: decoder(said, (clean) => clean, requests),
        });

        const result = await backend.transcribe(wavPath);

        expect(result.text).toBe(said.join(" "));
      });
    });

    it("re-decodes a prompted internal loop with agreeing extended acoustic witnesses", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-chunked-internal-loop-test.wav");
      const wav = makePcm16Wav(95);
      addWavClick(wav, 52, 12_000);
      addWavClick(wav, 92, 14_000);
      await Bun.write(wavPath, wav);
      const repeated =
        "circle arrows are actually circling while transcription runs";
      let calls = 0;
      let fifthCallContainedMarker = false;
      let fifthCallContainedEndMarker = false;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async (wavData) => {
          calls++;
          if (calls === 1) return "intro leads into that's fine for now we";
          if (calls === 2) {
            return `that 's fine for now we ${repeated} ${repeated} ${repeated} next detail`;
          }
          if (calls === 3) {
            return `that's fine for now we ${repeated} next detail and more context`;
          }
          if (calls === 4) {
            return `that's fine for now we circle arrows are actually circling while trans cription runs next detail and more context`;
          }
          if (calls === 5) {
            const view = new DataView(
              wavData.buffer,
              wavData.byteOffset,
              wavData.byteLength,
            );
            let maxAmplitude = 0;
            for (let offset = 44; offset + 1 < wavData.byteLength; offset += 2) {
              maxAmplitude = Math.max(
                maxAmplitude,
                Math.abs(view.getInt16(offset, true)),
              );
            }
            fifthCallContainedMarker =
              maxAmplitude > 10_000 && maxAmplitude < 13_000;
            fifthCallContainedEndMarker = maxAmplitude > 13_000;
            return fifthCallContainedEndMarker
              ? "more context continues onward final decision"
              : "more context continues onward";
          }
          return "continues onward final decision";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(calls).toBe(9);
      expect(fifthCallContainedMarker).toBe(true);
      expect(fifthCallContainedEndMarker).toBe(false);
      expect(result.text).toBe(
        `intro leads into that's fine for now we ${repeated} next detail more context continues onward final decision`,
      );
      expect(result.backend).toBe("whisper-server+chunks+witness");
    });

    it("re-decodes a prompted chunk that drops its overlap and middle words", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-chunked-compressed-middle-test.wav");
      await Bun.write(wavPath, makePcm16Wav(95));
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "intro setup and bridge";
          if (calls === 2) return "later detail";
          if (calls === 3 || calls === 4) {
            return "bridge keeps every word in the middle later detail and more context";
          }
          if (calls === 5) {
            return "more context continues onward final decision";
          }
          return "continues onward final decision";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(calls).toBe(5);
      expect(result.text).toBe(
        "intro setup and bridge keeps every word in the middle later detail and more context continues onward final decision",
      );
      expect(result.backend).toBe("whisper-server+chunks+witness");
    });

    it("keeps the original loop when a clean third witness omits its suffix boundary", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-chunked-invented-suffix-test.wav");
      await Bun.write(wavPath, makePcm16Wav(95));
      const repeated = "circle arrows keep circling during the transcription";
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "intro reaches boundary before";
          if (calls === 2) {
            return `boundary before ${repeated} ${repeated} ${repeated} then invented continuation`;
          }
          if (calls === 3) {
            return `boundary before ${repeated} ${repeated} ${repeated} real spoken continuation with enough words after loop`;
          }
          if (calls === 4) {
            return `boundary before ${repeated} real spoken continuation with enough words after loop`;
          }
          if (calls === 5) {
            return `intro reaches boundary before ${repeated} real speech continuation with enough words after loop and final context`;
          }
          return "after loop and final context";
        },
      });

      const result = await backend.transcribe(wavPath);

      // A second suspect chunk reuses the first full-file third witness; the
      // first suspect also performs one isolated extension-boundary decode.
      expect(calls).toBe(10);
      expect(result.text).toBe(
        `intro reaches boundary before ${repeated} ${repeated} ${repeated} then invented continuation after loop and final context`,
      );
      expect(result.backend).toBe("whisper-server+chunks");
    });

    it("requires a suffix anchor when a suspect loop starts at the chunk head", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-chunked-head-loop-coverage-test.wav");
      await Bun.write(wavPath, makePcm16Wav(95));
      const repeated = "head loop repeats these six exact spoken words";
      const suspect = `${repeated} ${repeated} ${repeated} original suffix must remain`;
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "intro reaches the boundary";
          if (calls === 2) return suspect;
          if (calls === 3 || calls === 4) {
            return `${repeated} replacement suffix omits the original words`;
          }
          if (calls === 5) {
            return `intro reaches the boundary ${repeated} replacement suffix omits the original words`;
          }
          if (calls === 6) return "original suffix must remain and continue";
          return "continue to the end";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe(
        `intro reaches the boundary ${suspect} and continue to the end`,
      );
      expect(result.backend).toBe("whisper-server+chunks");
    });

    it("preserves original non-loop words when agreeing witnesses omit them", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-chunked-word-loss-guard-test.wav");
      await Bun.write(wavPath, makePcm16Wav(95));
      const repeated = "loop phrase contains these six clearly repeated words";
      const suspect = `boundary unique words must survive context one two three four five six ${repeated} ${repeated} ${repeated} suffix words remain here`;
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "intro reaches boundary";
          if (calls === 2) return suspect;
          if (calls === 3 || calls === 4) {
            return `boundary one two three four five six ${repeated} suffix words remain here`;
          }
          if (calls === 5) return "remain here continue toward final";
          return "toward final finish";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(calls).toBe(6);
      expect(result.text).toBe(
        `intro reaches boundary unique words must survive context one two three four five six ${repeated} suffix words remain here continue toward final finish`,
      );
      expect(result.backend).toBe("whisper-server+chunks+witness");
    });

    it("does not reward a witness merely for containing more loop copies", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-chunked-loop-inflation-test.wav");
      await Bun.write(wavPath, makePcm16Wav(95));
      const repeated = "repeat this genuine phrase exactly as it was spoken";
      const threeCopies = `${repeated} ${repeated} ${repeated}`;
      const fourCopies = `${threeCopies} ${repeated}`;
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "intro reaches the emphasis";
          if (calls === 2) return `the emphasis ${threeCopies} after emphasis`;
          if (calls === 3) return `the emphasis ${threeCopies} after emphasis with real context`;
          if (calls === 4) return `the emphasis ${fourCopies} after emphasis`;
          if (calls === 5) return "after emphasis with real context continue";
          return "real context continue to the end";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe(
        `intro reaches the emphasis ${threeCopies} after emphasis with real context continue to the end`,
      );
      expect(result.backend).toBe("whisper-server+chunks");
    });

    it("preserves genuine repeated speech when both extended acoustic witnesses repeat it", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-chunked-genuine-repeat-test.wav");
      await Bun.write(wavPath, makePcm16Wav(95));
      const repeated = "please keep every word that I actually repeated";
      const genuine = `${repeated} ${repeated} ${repeated}`;
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "intro reaches the emphasis";
          if (calls >= 2 && calls <= 4) {
            return `the emphasis ${genuine} after emphasis`;
          }
          if (calls === 5) return "after emphasis continue to the end";
          return "continue to the end";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(calls).toBe(6);
      expect(result.text).toBe(
        `intro reaches the emphasis ${genuine} after emphasis continue to the end`,
      );
      expect(result.backend).toBe("whisper-server+chunks");
    });

    it("preserves the two genuine repetitions supported by both witnesses", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-chunked-two-supported-repeats-test.wav");
      await Bun.write(wavPath, makePcm16Wav(95));
      const repeated = "please preserve this exact genuinely repeated phrase";
      const original = `${repeated} ${repeated} ${repeated}`;
      const witnessed = `${repeated} ${repeated}`;
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "intro reaches the emphasis";
          if (calls === 2) return `the emphasis ${original} after emphasis`;
          if (calls === 3 || calls === 4) {
            return `the emphasis ${witnessed} after emphasis`;
          }
          if (calls === 5) return "after emphasis continue to the end";
          return "continue to the end";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe(
        `intro reaches the emphasis ${witnessed} after emphasis continue to the end`,
      );
      expect(result.backend).toBe("whisper-server+chunks+witness");
    });

    it("does not let an empty full-file witness validate one extended decode", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-chunked-empty-third-witness-test.wav");
      await Bun.write(wavPath, makePcm16Wav(95));
      const repeated = "empty evidence cannot authorize removing repeated words";
      const original = `${repeated} ${repeated} ${repeated}`;
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "intro reaches the boundary";
          if (calls === 2) {
            return `the boundary ${original} original suffix stays here`;
          }
          if (calls === 3) {
            return `the boundary ${repeated} original suffix stays here`;
          }
          if (calls === 4 || calls === 5) return "";
          if (calls === 6) return "suffix stays here continue onward";
          return "continue onward to the end";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe(
        `intro reaches the boundary ${original} original suffix stays here continue onward to the end`,
      );
      expect(result.backend).toBe("whisper-server+chunks");
    });

    it("keeps the original count when agreeing witnesses report different repetition counts", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-chunked-count-disagreement-test.wav");
      await Bun.write(wavPath, makePcm16Wav(95));
      const repeated = "count agreement protects genuinely repeated spoken words";
      const original = Array(5).fill(repeated).join(" ");
      const fourCopies = Array(4).fill(repeated).join(" ");
      const threeCopies = Array(3).fill(repeated).join(" ");
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "intro reaches the emphasis";
          if (calls === 2) {
            return `the emphasis ${original} original suffix stays here`;
          }
          if (calls === 3) {
            return `the emphasis ${fourCopies} original suffix stays here`;
          }
          if (calls === 4) {
            return `the emphasis ${threeCopies} original suffix stays here`;
          }
          if (calls === 5) return "suffix stays here continue onward";
          return "continue onward to the end";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe(
        `intro reaches the emphasis ${original} original suffix stays here continue onward to the end`,
      );
      expect(result.backend).toBe("whisper-server+chunks");
    });

    it("preserves witness-supported primitive copies when the raw loop also has a compound period", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-chunked-primitive-loop-period-test.wav");
      await Bun.write(wavPath, makePcm16Wav(95));
      const repeated = "primitive period keeps these six spoken words";
      const original = Array(6).fill(repeated).join(" ");
      const witnessed = Array(3).fill(repeated).join(" ");
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "intro reaches the emphasis";
          if (calls === 2) {
            return `the emphasis ${original} original suffix stays here`;
          }
          if (calls === 3 || calls === 4) {
            return `the emphasis ${witnessed} original suffix stays here`;
          }
          if (calls === 5) return "suffix stays here continue onward";
          return "continue onward to the end";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe(
        `intro reaches the emphasis ${witnessed} original suffix stays here continue onward to the end`,
      );
      expect(result.backend).toBe("whisper-server+chunks+witness");
    });

    it("counts genuine witness repetitions across tokenization drift", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-chunked-loop-tokenization-drift-test.wav");
      await Bun.write(wavPath, makePcm16Wav(95));
      const originalPhrase = "we re test this token drift today";
      const witnessPhrase = "we retest this token drift today";
      const original = Array(3).fill(originalPhrase).join(" ");
      const witnessed = Array(2).fill(witnessPhrase).join(" ");
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "intro reaches the boundary";
          if (calls === 2) {
            return `the boundary ${original} original suffix stays here`;
          }
          if (calls === 3 || calls === 4) {
            return `the boundary ${witnessed} original suffix stays here`;
          }
          if (calls === 5) return "suffix stays here continue onward";
          return "continue onward to the end";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe(
        `intro reaches the boundary ${originalPhrase} ${originalPhrase} original suffix stays here continue onward to the end`,
      );
      expect(result.backend).toBe("whisper-server+chunks+witness");
    });

    it("independently repairs two distinct witnessed loops in one chunk", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-chunked-two-distinct-loops-test.wav");
      await Bun.write(wavPath, makePcm16Wav(95));
      const firstLoop = "first acoustic loop repeats these exact spoken words";
      const secondLoop = "second acoustic loop repeats another exact phrase";
      const suspect = `the boundary ${firstLoop} ${firstLoop} ${firstLoop} bridge words separate both failures ${secondLoop} ${secondLoop} ${secondLoop} original suffix stays here`;
      const witnessed = `the boundary ${firstLoop} bridge words separate both failures ${secondLoop} original suffix stays here`;
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "intro reaches the boundary";
          if (calls === 2) return suspect;
          if (calls === 3 || calls === 4) return witnessed;
          if (calls === 5) return "suffix stays here continue onward";
          return "continue onward to the end";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe(
        `intro reaches the boundary ${witnessed.replace("the boundary ", "")} continue onward to the end`,
      );
      expect(result.backend).toBe("whisper-server+chunks+witness");
    });

    it("rescans after collapsing a loop to remove an overlapping connector loop", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-chunked-overlapping-loops-test.wav");
      await Bun.write(wavPath, makePcm16Wav(95));
      const repeated = "core acoustic phrase repeats these exact spoken words";
      const connector = "and I do not know if I should continue";
      const suspect = `the boundary ${repeated} ${connector} ${repeated} ${connector} ${repeated} ${connector} original suffix stays here`;
      const witnessed = `the boundary ${repeated} original suffix stays here`;
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "intro reaches the boundary";
          if (calls === 2) return suspect;
          if (calls === 3 || calls === 4) return witnessed;
          if (calls === 5) return "suffix stays here continue onward";
          return "continue onward to the end";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe(
        `intro reaches the boundary ${repeated} ${connector} original suffix stays here continue onward to the end`,
      );
      expect(result.backend).toBe("whisper-server+chunks+witness");
    });

    it("does not count a loop copy after the original-chunk suffix as support", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-chunked-witness-extension-count-test.wav");
      await Bun.write(wavPath, makePcm16Wav(95));
      const repeated = "extension audio repeats these six exact spoken words";
      const original = `${repeated} ${repeated} ${repeated}`;
      const witnessed = `the boundary ${repeated} original suffix stays here ${repeated} extension only context`;
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "intro reaches the boundary";
          if (calls === 2) {
            return `the boundary ${original} original suffix stays here`;
          }
          if (calls === 3 || calls === 4) return witnessed;
          if (calls === 5) return "suffix stays here continue onward";
          return "continue onward to the end";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe(
        `intro reaches the boundary ${repeated} original suffix stays here continue onward to the end`,
      );
      expect(result.backend).toBe("whisper-server+chunks+witness");
    });

    it("locates the original-chunk suffix after the witnessed loop phrase", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-chunked-suffix-before-loop-test.wav");
      await Bun.write(wavPath, makePcm16Wav(95));
      const repeated = "suffix ordering keeps these six spoken words";
      const original = Array(3).fill(repeated).join(" ");
      const witnessed = Array(2).fill(repeated).join(" ");
      const suffix = "original suffix stays here after the loop";
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "intro reaches the boundary";
          if (calls === 2) {
            return `the boundary ${original} ${suffix}`;
          }
          if (calls === 3 || calls === 4) {
            return `the boundary ${suffix} before emphasis ${witnessed} ${suffix}`;
          }
          if (calls === 5) return "the loop continues onward";
          return "continues onward to the end";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe(
        `intro reaches the boundary ${witnessed} ${suffix} continues onward to the end`,
      );
      expect(result.backend).toBe("whisper-server+chunks+witness");
    });

    it("uses a separate extension decode to bound a loop at the chunk tail", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-chunked-tail-loop-boundary-test.wav");
      const wav = makePcm16Wav(95);
      addWavClick(wav, 57, 12_000);
      await Bun.write(wavPath, wav);
      const repeated = "tail loop repeats these six exact spoken words";
      const original = `${repeated} ${repeated} ${repeated}`;
      const witness = `the boundary ${repeated} extension begins with acoustic context`;
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "intro reaches the boundary";
          if (calls === 2) return `the boundary ${original}`;
          if (calls === 3 || calls === 4) return witness;
          if (calls === 5) return "extension begins with acoustic context";
          if (calls === 6) return "acoustic context continues onward";
          return "continues onward to the end";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe(
        `intro reaches the boundary ${repeated} acoustic context continues onward to the end`,
      );
      expect(result.backend).toBe("whisper-server+chunks+witness");
    });

    it("keeps three spoken tail repetitions when the extension boundary is missing", async () => {
      const wavPath = testTmp("voicelayer-whisper-server-tail-missing-boundary-test.wav");
      await Bun.write(wavPath, makePcm16Wav(95));
      const repeated = "please keep these exact spoken words";
      const spoken = Array(3).fill(repeated).join(" ");
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "intro reaches the boundary";
          if (calls === 2) return `the boundary ${spoken}`;
          if (calls === 3 || calls === 4) {
            return `the boundary ${repeated} ${repeated} extension was reworded`;
          }
          if (calls === 5) return "separate acoustic extension begins now";
          return "next topic continues onward";
        },
      });

      const result = await backend.transcribe(wavPath);
      expect(result.text.match(/please keep these exact spoken words/gu)).toHaveLength(3);
    });

    for (const chunkCopies of [4, 3]) {
      it(`collapses ${chunkCopies} tail loop copies to one with an unlocated extension boundary`, async () => {
        const wavPath = testTmp(`voicelayer-whisper-server-tail-margin-${chunkCopies}-test.wav`);
        await Bun.write(wavPath, makePcm16Wav(95));
        const repeated = "these repeated words are an unsupported loop";
        let calls = 0;
        const backend = new WhisperServerBackend({
          isServerAvailable: () => true,
          transcribeViaServer: async () => {
            calls++;
            if (calls === 1) return "intro reaches the boundary";
            if (calls === 2) {
              return `the boundary ${Array(chunkCopies).fill(repeated).join(" ")}`;
            }
            if (calls === 3 || calls === 4) {
              return `the boundary ${repeated} extension was reworded`;
            }
            if (calls === 5) return "separate acoustic extension begins now";
            return "next topic continues onward";
          },
        });

        const result = await backend.transcribe(wavPath);
        expect(result.text.match(/these repeated words are an unsupported loop/gu)).toHaveLength(1);
        expect(result.backend).toBe("whisper-server+chunks+witness");
      });
    }

    it("collapses a tail loop when two acoustic witnesses agree but the extension wording drifts", async () => {
      const wavPath = testTmp("voicelayer-whisper-server-tail-loop-drift-test.wav");
      await Bun.write(wavPath, makePcm16Wav(95));
      const repeated = "the spoken status remains correct today";
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "intro reaches the boundary";
          if (calls === 2) return `the boundary ${Array(7).fill(repeated).join(" ")}`;
          if (calls === 3) return `the boundary ${Array(4).fill(repeated).join(" ")} next topic begins here`;
          if (calls === 4) return `the boundary ${repeated} next topic begins here`;
          if (calls === 5) return `intro reaches the boundary ${repeated} next topic begins here and finishes`;
          if (calls === 6) return "a differently worded next topic begins";
          if (calls === 7) return "next topic begins here and finishes";
          return "and finishes";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe(`intro reaches the boundary ${repeated} next topic begins here and finishes`);
      expect(result.backend).toBe("whisper-server+chunks+witness");
    });

    it("keeps a retraction and cutoff fragment outside an acoustically rejected loop", async () => {
      const wavPath = testTmp("voicelayer-whisper-server-loop-retraction-test.wav");
      await Bun.write(wavPath, makePcm16Wav(95));
      const spoken = "I want the red — no, the blue one fu…";
      const repeated = "the spoken status remains correct today";
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "intro reaches the boundary";
          if (calls === 2) return `the boundary ${spoken} ${Array(7).fill(repeated).join(" ")}`;
          if (calls === 3) return `the boundary ${spoken} ${Array(4).fill(repeated).join(" ")} next topic begins here`;
          if (calls === 4) return `the boundary ${spoken} ${repeated} next topic begins here`;
          if (calls === 5) return `intro reaches the boundary ${spoken} ${repeated} next topic begins here and finishes`;
          if (calls === 6) return "a differently worded next topic begins";
          if (calls === 7) return "next topic begins here and finishes";
          return "and finishes";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toContain(spoken);
      expect(result.text.match(/the spoken status remains correct today/gu)).toHaveLength(1);
      expect(result.backend).toBe("whisper-server+chunks+witness");
    });

    it("keeps different consecutive sentences that share a long prefix beside a loop", async () => {
      const wavPath = testTmp("voicelayer-whisper-server-shared-prefix-test.wav");
      await Bun.write(wavPath, makePcm16Wav(95));
      const repeated = "the status remains correct for this recording";
      const different = "the status remains correct for this session";
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "intro reaches the boundary";
          if (calls === 2) return `the boundary ${Array(7).fill(repeated).join(". ")}. ${different}.`;
          if (calls === 3) return `the boundary ${Array(4).fill(repeated).join(". ")}. ${different}. next topic begins here`;
          if (calls === 4) return `the boundary ${repeated}. ${different}. next topic begins here`;
          if (calls === 5) return `intro reaches the boundary ${repeated}. ${different}. next topic begins here and finishes`;
          if (calls === 6) return "a differently worded next topic begins";
          if (calls === 7) return "next topic begins here and finishes";
          return "and finishes";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toContain(`${repeated}. ${different}.`);
      expect(result.text.match(/the status remains correct for this recording/gu)).toHaveLength(1);
      expect(result.text.match(/the status remains correct for this session/gu)).toHaveLength(1);
    });

    it("removes acoustically unsupported five-word copies without losing intervening words", async () => {
      const wavPath = testTmp("voicelayer-whisper-server-five-word-loop-test.wav");
      await Bun.write(wavPath, makePcm16Wav(95));
      const repeated = "the status stays correct today";
      const bridges = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"];
      const loop = [repeated, ...bridges.flatMap((bridge) => [bridge, repeated])].join(" ");
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "intro reaches the boundary";
          if (calls === 2) return `the boundary ${loop}`;
          if (calls === 3) return `the boundary ${Array(3).fill(repeated).join(" ")} a later topic follows`;
          if (calls === 4) return `the boundary ${repeated} a later topic follows`;
          if (calls === 5) return `intro reaches the boundary ${repeated} a later topic follows and finishes`;
          if (calls === 6) return "different later topic starts here";
          if (calls === 7) return "a later topic follows and finishes";
          return "and finishes";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text.match(/the status stays correct today/gu)).toHaveLength(1);
      for (const bridge of bridges) expect(result.text).toContain(bridge);
      expect(result.backend).toBe("whisper-server+chunks+witness");
    });

    it("keeps five-word repetition when acoustic witnesses hear all copies", async () => {
      const wavPath = testTmp("voicelayer-whisper-server-five-word-genuine-test.wav");
      await Bun.write(wavPath, makePcm16Wav(95));
      const repeated = "repeat this thought exactly today";
      const spoken = Array(3).fill(repeated).join(" ");
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "intro reaches the boundary";
          if (calls === 2) return `the boundary ${spoken} and then continue`;
          if (calls === 3 || calls === 4) return `the boundary ${spoken} and then continue onward`;
          if (calls === 5) return "continue onward to the end";
          return "onward to the end";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text.match(/repeat this thought exactly today/gu)).toHaveLength(3);
      expect(result.backend).toBe("whisper-server+chunks");
    });

    it("preserves a tail loop when the extension boundary repeats the same phrase", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-chunked-ambiguous-tail-boundary-test.wav");
      const wav = makePcm16Wav(95);
      addWavClick(wav, 57, 12_000);
      await Bun.write(wavPath, wav);
      const repeated = "ambiguous boundary repeats these exact spoken words";
      const original = Array(3).fill(repeated).join(" ");
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "intro reaches the boundary";
          if (calls === 2) return `the boundary ${original}`;
          if (calls === 3 || calls === 4) {
            return `the boundary ${original} extension context follows`;
          }
          if (calls === 5) return `${repeated} extension context follows`;
          if (calls === 6) return "extension context follows onward";
          return "follows onward to the end";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe(
        `intro reaches the boundary ${original} extension context follows onward to the end`,
      );
      expect(result.backend).toBe("whisper-server+chunks");
    });

    it("keeps a suspect chunk unchanged when extended acoustic witnesses disagree", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-chunked-witness-disagreement-test.wav");
      await Bun.write(wavPath, makePcm16Wav(95));
      const repeated = "keep this repeated phrase through disagreement";
      const suspect = `boundary ${repeated} ${repeated} ${repeated} preserved suffix`;
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "intro reaches boundary";
          if (calls === 2) return suspect;
          if (calls === 3) return `boundary ${repeated} preserved suffix`;
          if (calls === 4) return "boundary changed testimony without suffix";
          if (calls === 5) return "whole recording third witness also disagrees";
          if (calls === 6) return "preserved suffix continue";
          return "continue to the end";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(calls).toBe(7);
      expect(result.text).toBe(
        `intro reaches boundary ${repeated} ${repeated} ${repeated} preserved suffix continue to the end`,
      );
      expect(result.backend).toBe("whisper-server+chunks");
    });

    it("preserves repeated tails after chunked recordings are merged", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-chunked-tail-loop-test.wav");
      await Bun.write(wavPath, makePcm16Wav(95));
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "first chunk";
          if (calls === 2) return "chunk middle";
          if (calls === 3) return "middle near final";
          return "near final leave for anthropic leave for anthropic leave for anthropic";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe(
        "first chunk middle near final leave for anthropic leave for anthropic leave for anthropic",
      );
      expect(result.backend).toBe("whisper-server+chunks");
    });

    it("preserves a non-overlapping final chunk when a witness disagrees", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-chunked-short-final-hallucination-test.wav");
      await Bun.write(wavPath, makePcm16Wav(108));
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "intro setup";
          if (calls === 2) return "setup middle";
          if (calls === 3) return "middle plan";
          if (calls === 4) return "plan look at ponytail skill";
          if (calls === 5)
            return "so I am velfbora to put it in the velfcora of the velfdora";
          return "thank you";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(calls).toBe(6);
      expect(result.text).toBe(
        "intro setup middle plan look at ponytail skill so I am velfbora to put it in the velfcora of the velfdora",
      );
      expect(result.backend).toBe("whisper-server+chunks");
    });

    it("rejects hallucinated text from a no-speech low-energy chunk in a long recording", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-chunked-silence-reject-test.wav");
      await Bun.write(wavPath, makePcm16Wav(95, 16));
      const transcripts: string[] = [];
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async (_wavData, options) => {
          const prompted = Boolean(options?.prompt);
          if (transcripts.length === 0 && !prompted) {
            transcripts.push("real speech about the plan");
            return "real speech about the plan";
          }
          transcripts.push("All right. Thank you.");
          return "All right. Thank you.";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(
        transcripts.every((text) => text !== "All right. Thank you."),
      ).toBe(true);
      expect(result.text).toBe("real speech about the plan");
      expect(result.backend).toBe("whisper-server+chunks");
    });

    it("keeps a short final chunk when unprompted decode agrees on an inflected last token", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-chunked-short-final-gloss-test.wav");
      await Bun.write(wavPath, makePcm16Wav(108));
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "intro setup";
          if (calls === 2) return "setup middle";
          if (calls === 3) return "middle plan";
          if (calls === 4) return "plan look at ponytail skill";
          if (calls === 5) return "look at the gloss";
          return "look at the glosses";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(calls).toBe(6);
      expect(result.text).toBe(
        "intro setup middle plan look at ponytail skill look at the gloss",
      );
      expect(result.backend).toBe("whisper-server+chunks");
    });

    it("preserves the original final chunk when both witness tokens differ", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-chunked-short-final-double-edit-test.wav");
      await Bun.write(wavPath, makePcm16Wav(108));
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "intro setup";
          if (calls === 2) return "setup middle";
          if (calls === 3) return "middle plan";
          if (calls === 4) return "plan look at ponytail skill";
          if (calls === 5) return "house plane";
          return "horse plant";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(calls).toBe(6);
      expect(result.text).toBe(
        "intro setup middle plan look at ponytail skill house plane",
      );
      expect(result.backend).toBe("whisper-server+chunks");
    });

    it("keeps non-overlapping speech from a very short final chunk when unprompted decode agrees", async () => {
      const wavPath =
        testTmp("voicelayer-whisper-server-chunked-short-final-real-tail-test.wav");
      await Bun.write(wavPath, makePcm16Wav(108));
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          if (calls === 1) return "intro setup";
          if (calls === 2) return "setup middle";
          if (calls === 3) return "middle plan";
          if (calls === 4) return "plan look at ponytail skill";
          return "please restart voicebar now";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(calls).toBe(6);
      expect(result.text).toBe(
        "intro setup middle plan look at ponytail skill please restart voicebar now",
      );
      expect(result.backend).toBe("whisper-server+chunks");
    });

    it("keeps short resident recordings on a single decode", async () => {
      const wavPath = testTmp("voicelayer-whisper-server-short-test.wav");
      await Bun.write(wavPath, makePcm16Wav(8));
      let calls = 0;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          calls++;
          return "short text";
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(calls).toBe(1);
      expect(result.text).toBe("short text");
      expect(result.backend).toBe("whisper-server");
    });

    it("passes explicit language and prompt context to the resident server", async () => {
      const wavPath = testTmp("voicelayer-whisper-server-language-test.wav");
      await Bun.write(wavPath, new Uint8Array([1, 2, 3, 4]));
      const savedLang = process.env.QA_VOICE_WHISPER_LANG;
      process.env.QA_VOICE_WHISPER_LANG = "hebrew";
      let capturedOptions: { language?: string; prompt?: string } | undefined;

      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async (_wavData, options) => {
          capturedOptions = options;
          return "resident text";
        },
      });

      try {
        const result = await backend.transcribe(wavPath, {
          promptOverride: "previous chunk context",
        });

        expect(result.text).toBe("resident text");
        expect(capturedOptions?.language).toBe("he");
        expect(capturedOptions?.prompt).toContain("פוש ברנץ");
        expect(capturedOptions?.prompt).toContain("previous chunk context");
      } finally {
        if (savedLang) process.env.QA_VOICE_WHISPER_LANG = savedLang;
        else delete process.env.QA_VOICE_WHISPER_LANG;
      }
    });

    it("falls back to whisper-cli when resident inference fails", async () => {
      const wavPath = testTmp("voicelayer-whisper-server-fallback-test.wav");
      await Bun.write(wavPath, new Uint8Array([5, 6]));
      const fallback = {
        name: "whisper.cpp",
        isAvailable: async () => true,
        transcribe: async (_audioPath: string) => ({
          text: "fallback text",
          backend: "whisper.cpp",
          durationMs: 12,
        }),
      };
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => {
          throw new Error("server crashed");
        },
        fallbackBackend: fallback,
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe("fallback text");
      expect(result.backend).toBe(
        "whisper-server+fallback-server-error->whisper.cpp",
      );
    });

    it("finishes the Hebrew chunk path when the full-WAV witness times out", async () => {
      const wavPath = join(
        process.env.VOICELAYER_TEST_RUN_ROOT!,
        "hebrew-witness-timeout.wav",
      );
      const wav = makePcm16Wav(164.78);
      await Bun.write(wavPath, wav);
      const preservedClause = "בניתי לעצמי מערכת לשיחה";
      let calls = 0;
      let fallbackCalls = 0;
      let fullWitnessRequests = 0;
      let fullWitnessTimeoutCeilingMs: number | undefined;
      let preservesServerOnFullWitnessTimeout = false;
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async (wavData, options) => {
          calls++;
          if (wavData.byteLength === wav.byteLength) {
            fullWitnessRequests++;
            fullWitnessTimeoutCeilingMs = options?.timeoutCeilingMs;
            preservesServerOnFullWitnessTimeout =
              options?.preserveServerOnTimeout === true;
            const error = new Error("The operation was aborted.");
            error.name = "TimeoutError";
            throw error;
          }
          if (calls === 1) return "פתיח ארוך ואז המשכתי להסביר את המערכת";
          if (calls === 2) return "קטע מאוחר בלי חפיפה";
          if (calls === 3) return "עד אחד מחזיר נוסח אחד עם הקשר מספיק";
          if (calls === 4) return "עד שני מחזיר נוסח אחר עם הקשר מספיק";
          if (calls === 6) {
            return `קטע המשך שבו ${preservedClause} עם האייג'נטים ב CLI`;
          }
          return "קטע המשך ששומר את סוף ההקלטה";
        },
        fallbackBackend: {
          name: "whisper.cpp",
          isAvailable: async () => true,
          transcribe: async () => {
            fallbackCalls++;
            return {
              text: "פתיח ארוך ואז המשכתי להסביר את המערכת",
              backend: "whisper.cpp",
              durationMs: 40_000,
            };
          },
        },
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toContain(preservedClause);
      expect(result.backend).toStartWith("whisper-server+chunks");
      expect(calls).toBeGreaterThan(6);
      expect(fullWitnessRequests).toBe(1);
      expect(fullWitnessTimeoutCeilingMs).toBe(30_000);
      expect(preservesServerOnFullWitnessTimeout).toBe(true);
      expect(fallbackCalls).toBe(0);
    });

    it("falls back to whisper-cli when resident inference returns empty text", async () => {
      const wavPath = testTmp("voicelayer-whisper-server-empty-fallback-test.wav");
      await Bun.write(wavPath, new Uint8Array([7, 8]));
      const fallback = {
        name: "whisper.cpp",
        isAvailable: async () => true,
        transcribe: async (_audioPath: string) => ({
          text: "fallback from empty",
          backend: "whisper.cpp",
          durationMs: 15,
        }),
      };
      const backend = new WhisperServerBackend({
        isServerAvailable: () => true,
        transcribeViaServer: async () => "",
        fallbackBackend: fallback,
      });

      const result = await backend.transcribe(wavPath);

      expect(result.text).toBe("fallback from empty");
      expect(result.backend).toBe(
        "whisper-server+fallback-empty-response->whisper.cpp",
      );
    });
  });

  describe("getBackend", () => {
    async function withAutoResident(check: () => Promise<void>) {
      const saved = process.env.QA_VOICE_STT_BACKEND;
      const preference = spyOn(recognizer, "recognizerPreference").mockReturnValue({
        recognizer: "whisper", source: "default",
      });
      const recovery = spyOn(recognizer, "recognizerRecovery").mockReturnValue(null);
      const available = spyOn(WhisperServerBackend.prototype, "isAvailable").mockResolvedValue(true);
      try {
        process.env.QA_VOICE_STT_BACKEND = "auto";
        await check();
        expect(available).toHaveBeenCalledTimes(1);
      } finally {
        available.mockRestore();
        recovery.mockRestore();
        preference.mockRestore();
        if (saved === undefined) delete process.env.QA_VOICE_STT_BACKEND;
        else process.env.QA_VOICE_STT_BACKEND = saved;
      }
    }

    it("caches the backend on repeated calls", () => withAutoResident(async () => {
      const first = await getBackend();
      expect(await getBackend()).toBe(first);
    }), SUBPROCESS_TEST_TIMEOUT_MS);

    it("throws clear error when wispr explicitly requested but key missing", async () => {
      const savedBackend = process.env.QA_VOICE_STT_BACKEND;
      const savedKey = process.env.QA_VOICE_WISPR_KEY;
      process.env.QA_VOICE_STT_BACKEND = "wispr";
      delete process.env.QA_VOICE_WISPR_KEY;
      try {
        await expect(getBackend()).rejects.toThrow("QA_VOICE_WISPR_KEY");
      } finally {
        if (savedBackend) process.env.QA_VOICE_STT_BACKEND = savedBackend;
        else delete process.env.QA_VOICE_STT_BACKEND;
        if (savedKey) process.env.QA_VOICE_WISPR_KEY = savedKey;
      }
    });

    it("handles whisper explicitly requested with nonexistent model", async () => {
      const savedBackend = process.env.QA_VOICE_STT_BACKEND;
      const savedModel = process.env.QA_VOICE_WHISPER_MODEL;
      process.env.QA_VOICE_STT_BACKEND = "whisper";
      process.env.QA_VOICE_WHISPER_MODEL = "/nonexistent/model.bin";
      try {
        await expect(getBackend()).rejects.toThrow("Whisper model is missing: /nonexistent/model.bin");
      } finally {
        if (savedBackend) process.env.QA_VOICE_STT_BACKEND = savedBackend;
        else delete process.env.QA_VOICE_STT_BACKEND;
        if (savedModel) process.env.QA_VOICE_WHISPER_MODEL = savedModel;
        else delete process.env.QA_VOICE_WHISPER_MODEL;
      }
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    it("respects QA_VOICE_STT_BACKEND=auto", () => withAutoResident(async () => {
      expect((await getBackend()).name).toBe("whisper-server");
    }), SUBPROCESS_TEST_TIMEOUT_MS);

    it("supports explicit QA_VOICE_STT_BACKEND=whisper-server", async () => {
      const saved = process.env.QA_VOICE_STT_BACKEND;
      process.env.QA_VOICE_STT_BACKEND = "whisper-server";
      try {
        const backend = await getBackend();
        expect(backend.name).toBe("whisper-server");
      } catch (err: any) {
        expect(err.message).toContain("Whisper model is missing");
      } finally {
        if (saved) process.env.QA_VOICE_STT_BACKEND = saved;
        else delete process.env.QA_VOICE_STT_BACKEND;
      }
    }, SUBPROCESS_TEST_TIMEOUT_MS);
  });

  describe("Phase 7 chunk assembly", () => {
    describe("unprompted overlap re-decodes (S1)", () => {
      it("drops a word cut off at the seam when the next chunk re-says it", () => {
        expect(
          mergeChunkTranscripts([
            "we moved the cursor to the top and then it",
            "the cursor to the top and then it's gone from view",
          ]),
        ).toBe("we moved the cursor to the top and then it's gone from view");
      });

      it("matches a split token across the seam", () => {
        expect(
          mergeChunkTranscripts([
            "and the panel whenever it 's dragged out it",
            "whenever it's dragged out it snaps back",
          ]),
        ).toBe("and the panel whenever it 's dragged out it snaps back");
      });

      it("matches a compound written two ways across the seam", () => {
        expect(
          mergeChunkTranscripts([
            "a quick check like DarkMode has to just",
            "like dark mode has to just stay on",
          ]),
        ).toBe("a quick check like DarkMode has to just stay on");
      });

      it("drops a word the next chunk adds inside the overlap", () => {
        expect(
          mergeChunkTranscripts([
            "earlier we said the build step became a",
            "we said like the build step became a separate job now",
          ]),
        ).toBe("earlier we said the build step became a separate job now");
      });

      it("takes the next chunk's reading of one word cut at the seam", () => {
        expect(
          mergeChunkTranscripts([
            "you can ask a helper to check it against the harbor",
            "a helper to check it against the harness and report back",
          ]),
        ).toBe("you can ask a helper to check it against the harness and report back");
      });

      it("keeps two cut-edge words the next chunk does not re-say", () => {
        const merged = mergeChunkTranscripts([
          "we will ship the whole build tonight maybe",
          "we will ship the whole build now and check it",
        ]);
        expect(merged.split(" ")).toEqual(
          expect.arrayContaining(["tonight", "maybe", "now"]),
        );
      });

      it("keeps a genuine phrase said three times across the seam (review #139 P1)", () => {
        const merged = mergeChunkTranscripts([
          "one two three alpha beta we need to ship this we need to ship this",
          "ship this we need to ship this we need to ship this and then gamma",
        ]);
        expect(merged.split("we need to ship this").length - 1).toBe(3);
        expect(merged.endsWith("and then gamma")).toBe(true);
      });

      it("keeps a re-said sentence after a garbled overlap (review #139 P2)", () => {
        const merged = mergeChunkTranscripts([
          "we talked about the orchard plan and then I said we need to fix the orchard wheel",
          "we need to fits the orchard wheel. Okay so again, we need to fix the orchard wheel before the release",
        ]);
        expect(merged).toContain("Okay so again,");
        expect(merged.split("fix the orchard wheel").length - 1).toBe(2);
      });

      it("keeps both attempts of a retraction restarted at the seam (review #139 P3)", () => {
        const merged = mergeChunkTranscripts([
          "right so the thing I want to",
          "so the thing I want to — so the thing I want to say is ship it",
        ]);
        expect(merged.split("the thing I want to").length - 1).toBe(2);
      });

      // KNOWN LIMITATION (lead's call, #139 round 2): one cut-edge word is replaced
      // by the next chunk's reading, so a genuine "fu…" the next decode omits is lost.
      // Needs segment timing; see the AIDEV-NOTE on findCompactChunkSeam.
      it("keeps a cut-off fragment at the seam when the next decode omits it (review #139 P4)", () => {
        expect(mergeChunkTranscripts([
          "Start with the long shared anchor fu…",
          "the long shared anchor frustrating and continue",
        ])).toBe("Start with the long shared anchor fu… frustrating and continue");
      });

      it("keeps next-chunk lead-in words the earlier chunk never had (review #139)", () => {
        const merged = mergeChunkTranscripts([
          "we need to test the new build",
          "and then the assistant said we need to test the new build now",
        ]);
        expect(merged).toContain("and then the assistant said");
        expect(merged.endsWith("now")).toBe(true);
      });

      // Pre-existing on main, not this PR: the exact merge's ≤3-word prefix shift
      // drops a short lead-in the earlier chunk missed (Macroscope #139, stt.ts:433).
      it.todo("keeps a lead-in of three words or fewer the earlier chunk never had");

      it("never equates code tokens that differ only by operators (review #139)", () => {
        const merged = mergeChunkTranscripts([
          "the service is written in C++ and",
          "is written in C# and the client too",
        ]);
        expect(merged.split(" ")).toContain("C#");
      });

      it("keeps a trailing word the next chunk does not re-say", () => {
        const merged = mergeChunkTranscripts([
          "then we ship the build tomorrow",
          "ship the build now and check it",
        ]);
        expect(merged.split(" ")).toContain("tomorrow");
        expect(merged).toContain("now and check it");
      });
    });

    it("buildChunkPrompt carries recent tokens for continuity", () => {
      expect(
        buildChunkPrompt(
          "console log the result in TypeScript and then switch to עברית בבקשה",
          6,
        ),
      ).toBe("TypeScript and then switch to עברית בבקשה");
    });

    it("deduplicates overlap text at the application layer", () => {
      expect(
        mergeChunkTranscripts([
          "hello world from voice layer",
          "world from voice layer and beyond",
        ]),
      ).toBe("hello world from voice layer and beyond");
    });

    it("deduplicates mixed Hebrew-English overlap on the same pipeline", () => {
      expect(
        mergeChunkTranscripts([
          "אני בודק TypeScript היום",
          "TypeScript היום עם עוד טקסט",
        ]),
      ).toBe("אני בודק TypeScript היום עם עוד טקסט");
    });

    it("concatenates across a silence seam instead of reconciling an overlap", () => {
      // The two chunks met inside a pause, so they share only silence and the
      // texts are disjoint by construction. Reconciling anyway is what invented
      // "and I mean … and I mean" on golden clip B.
      expect(
        mergeChunkTranscripts(
          ["The gardener needs a basket and well", "the violet paper lantern, perhaps the turtle can carry it"],
          ["anchor", "silence"],
        ),
      ).toBe(
        "The gardener needs a basket and well the violet paper lantern, perhaps the turtle can carry it",
      );
    });

    it("keeps a coincidental repeat at a silence seam — losing words is worse", () => {
      // The anchor merge would fold "the plan" away. Across a silence seam the
      // chunks cannot really overlap, so a matching phrase is speech Etan said
      // twice, and AGENTS.md is explicit that a genuine repeat must survive.
      expect(
        mergeChunkTranscripts(["so that is the plan", "the plan is fine"], [
          "anchor",
          "silence",
        ]),
      ).toBe("so that is the plan the plan is fine");
      expect(
        mergeChunkTranscripts(["so that is the plan", "the plan is fine"]),
      ).toBe("so that is the plan is fine");
    });

    it("keeps a repeated phrase across a gap left by a skipped chunk", () => {
      // Chunk B was skipped as low-energy, so A and C are separated by audio
      // that was never decoded and cannot share words. Anchor-merging them lets
      // findChunkOverlap fold a genuine repeat away — a word loss, which
      // AGENTS.md ranks worse than the duplicate it would be preventing.
      expect(
        mergeChunkTranscripts(
          ["and then we ship it", "we ship it on Friday"],
          ["anchor", "silence"],
        ),
      ).toBe("and then we ship it we ship it on Friday");
    });

    it("still reconciles anchor seams when some other seam is silence", () => {
      expect(
        mergeChunkTranscripts(
          ["alpha beta gamma", "delta epsilon", "epsilon zeta eta"],
          ["anchor", "silence", "anchor"],
        ),
      ).toBe("alpha beta gamma delta epsilon zeta eta");
    });

    it("treats every seam as an anchor when no seam kinds are supplied", () => {
      expect(
        mergeChunkTranscripts(["hello world", "world and then continue"]),
      ).toBe("hello world and then continue");
    });

    it("deduplicates chunk overlap when punctuation differs at the boundary", () => {
      expect(
        mergeChunkTranscripts(["hello world,", "world and then continue"]),
      ).toBe("hello world, and then continue");
    });

    it("deduplicates quoted chunk overlap when quote spacing differs at the boundary", () => {
      expect(
        mergeChunkTranscripts([
          'Would"distill whisper"work if it is English only',
          '"distill whisper" work if it is English only, though',
        ]),
      ).toBe('Would "distill whisper" work if it is English only, though');
    });

    it("reconciles a single substituted alphabetic edge token without duplicating it", () => {
      expect(
        mergeChunkTranscripts(["hello world gloss", "world glosses continue"]),
      ).toBe("hello world glosses continue");
    });

    it("does not treat a one-word fuzzy neighbor as chunk overlap", () => {
      expect(
        mergeChunkTranscripts(["submit the form", "farm the server"]),
      ).toBe("submit the form farm the server");
    });

    it("does not collapse distinct operator-only tokens at chunk boundaries", () => {
      // Regression: `normalizeChunkWordForOverlap` previously stripped all
      // non-alphanumeric chars, so punctuation-only tokens like `==` and
      // `!=` both became `""` and falsely overlapped, dropping the second
      // chunk's operator in code dictation.
      expect(mergeChunkTranscripts(["if value ==", "!= null"])).toBe(
        "if value == != null",
      );
      expect(
        mergeChunkTranscripts(["totalCount +", "- delta then continue"]),
      ).toBe("totalCount + - delta then continue");
    });

    it("still deduplicates when identical operator-only tokens overlap", () => {
      // Sanity check: same operator on both sides should still merge as a
      // single overlap.
      expect(mergeChunkTranscripts(["if value ==", "== check"])).toBe(
        "if value == check",
      );
    });

    it("preserves symbol-bearing code tokens during overlap (regression: C++ / C#)", () => {
      // Blanket non-alphanumeric stripping collapsed `C++` and `C#` (both ->
      // `c`), falsely overlapping and dropping the second chunk's token.
      // Strip only natural-language sentence punctuation from token edges
      // so trailing operator/symbol chars (++, #, --, .) survive as
      // identifying suffixes.
      expect(mergeChunkTranscripts(["write in C++", "C# is different"])).toBe(
        "write in C++ C# is different",
      );
      expect(mergeChunkTranscripts(["counter is i++", "x-- elsewhere"])).toBe(
        "counter is i++ x-- elsewhere",
      );
    });

    it("still deduplicates trailing sentence punctuation (regression guard)", () => {
      // Comma-tagged token should still match the bare word so natural-
      // language chunk overlap still de-dupes after the operator-aware fix.
      expect(
        mergeChunkTranscripts(["hello world,", "world and then continue"]),
      ).toBe("hello world, and then continue");
    });

    it("preserves leading `!` operator while still stripping sentence-ending `!`", () => {
      // Regression (Cursor Bugbot Low on 94d85d8): `!` was in the leading
      // strip set, so `!flag` collapsed to `flag` and `!=` collapsed to `=`.
      // That made distinct operator tokens at chunk boundaries falsely
      // overlap. Strip `!` only from the trailing edge (sentence-ending
      // exclamation) so leading-`!` operator tokens keep their identity.
      expect(mergeChunkTranscripts(["set flag", "!flag elsewhere"])).toBe(
        "set flag !flag elsewhere",
      );
      expect(mergeChunkTranscripts(["if value =", "!= null"])).toBe(
        "if value = != null",
      );
      // Sentence-ending `!` still strips so natural-language overlap works.
      expect(mergeChunkTranscripts(["hello world!", "world is great"])).toBe(
        "hello world! is great",
      );
    });

    it("deduplicates tail verification overlap after a short filler prefix", () => {
      expect(
        mergeChunkTranscripts([
          "The gardener wonders whether the owl should inspect different kinds of lanterns. Or perhaps with the garden maps, paper garden maps,?",
          "Yeah, The gardener wonders whether the owl should inspect different kinds of lanterns. Or perhaps with the garden maps, paper garden maps, you know?",
        ]),
      ).toBe(
        "The gardener wonders whether the owl should inspect different kinds of lanterns. Or perhaps with the garden maps, paper garden maps, you know?",
      );
    });

    it("preserves dictated filler after a question in generic chunk merging", () => {
      expect(mergeChunkTranscripts(["Are we shipping? okay"])).toBe(
        "Are we shipping? okay",
      );
    });
  });

  describe("buildWhisperServerOptions", () => {
    let savedLang: string | undefined;

    beforeEach(() => {
      savedLang = process.env.QA_VOICE_WHISPER_LANG;
    });

    afterEach(() => {
      if (savedLang === undefined) {
        delete process.env.QA_VOICE_WHISPER_LANG;
      } else {
        process.env.QA_VOICE_WHISPER_LANG = savedLang;
      }
    });

    it("includes promptOverride even when language mode is auto (default)", () => {
      // Regression: previously the auto-mode early-return dropped
      // options.promptOverride, breaking transcribeChunkSequence's
      // previous-chunk continuity prompt for chunked dictation in the
      // default (unset/auto) configuration.
      delete process.env.QA_VOICE_WHISPER_LANG;
      const result = buildWhisperServerOptions({
        promptOverride: "previous chunk transcript here",
      });
      expect(result).toBeDefined();
      expect(result?.language).toBe("auto");
      expect(result?.prompt).toContain("previous chunk transcript here");
    });

    it("includes language and prompt when an explicit language is configured", () => {
      process.env.QA_VOICE_WHISPER_LANG = "hebrew";
      const result = buildWhisperServerOptions({
        promptOverride: "extra context",
      });
      expect(result?.language).toBe("he");
      expect(result?.prompt).toContain("extra context");
    });

    it("omits prompt in auto mode when no promptOverride is present", () => {
      delete process.env.QA_VOICE_WHISPER_LANG;
      const result = buildWhisperServerOptions();
      // Keep parity with language-config: auto mode avoids prompt priming on
      // one-shot audio so borderline silence/noise cannot decode into
      // prompt-biased dev phrases. promptOverride is still forwarded by the
      // previous test for chunk-continuity.
      expect(result).toEqual({ language: "auto" });
    });
  });
});


describe("default resident silence conservation", () => {
  it("returns empty for a silent WAV with same-decode segment evidence, without enabling a special gate", async () => {
    const keys = ["VOICELAYER_STT_OUTRO_GATE", "VOICELAYER_PROCESSING_SETTINGS_PATH"];
    const saved = keys.map(key => process.env[key]);
    delete process.env.VOICELAYER_STT_OUTRO_GATE;
    process.env.VOICELAYER_PROCESSING_SETTINGS_PATH = testTmp("silent-default-processing.json");
    const audioPath = testTmp("silent-default.wav");
    await Bun.write(audioPath, makePcm16Wav(4, 0));
    let calls = 0;
    const backend = new WhisperServerBackend({
      isServerAvailable: () => true,
      transcribeViaServer: async (_wav, options) => {
        calls++;
        options?.onSegments?.([{ text: "Thank you.", startS: 0.75, endS: 1.5 }]);
        return "Thank you.";
      },
      fallbackBackend: { name:"forbidden-fallback", isAvailable:async()=>false,
        transcribe:async()=>{ throw new Error("silent resident success must not invoke fallback"); } },
    });
    try {
      const result = await backend.transcribe(audioPath);
      expect(result.text).toBe("");
      expect(calls).toBe(1);
    } finally {
      keys.forEach((key,index) => { if(saved[index]===undefined) delete process.env[key]; else process.env[key]=saved[index]; });
    }
  });
});
