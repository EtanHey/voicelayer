import { writeFileSync } from "fs";
import * as binaries from "../resolve-binary";
import * as assets from "../recognizer-assets";
import { createHash } from "crypto";
import { buildRecordingProvenance } from "../recording-provenance";
import { describe, it, expect, beforeAll, afterAll, spyOn } from "bun:test";
import type { TranscriptSegment } from "../stt-transcript-alignment";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  __clearWhisperServerLaunchRecordForTests,
  __resetWhisperServerStateForTests,
  __setWhisperServerTestHooksForTests,
  buildWhisperServerLaunchPlan,
  ensureServer,
  inferenceTimeoutMsForWav,
  isServerAvailable,
  isServerHealthy,
  probeWhisperServerHealth,
  readWhisperServerHelpText,
  resolveWhisperAccelerationPlan,
  stopServer,
  stopServerAndWait,
  transcribeViaServer,
  whisperServerLaunchRecord,
} from "../whisper-server";
import {
  clearWhisperServerOwnership,
  portOwnerPids,
  readWhisperServerOwnership,
  writeWhisperServerOwnership,
} from "../whisper-server-ownership";
import {
  parseWhisperPerformanceEffort,
  whisperPerformanceArgsForEffort,
} from "../whisper-performance";

// Real subprocesses: standalone p95 <= 123 ms; 4x rounded up, with a 5 s scheduling floor.
const SUBPROCESS_TEST_TIMEOUT_MS = 5_000;

describe("whisper-server", () => {
  function makePcm16Wav(durationSeconds: number): Uint8Array {
    const sampleRate = 16_000;
    const dataBytes = durationSeconds * sampleRate * 2;
    const wav = new Uint8Array(44 + dataBytes);
    const view = new DataView(wav.buffer);
    wav.set(new TextEncoder().encode("RIFF"), 0);
    view.setUint32(4, 36 + dataBytes, true);
    wav.set(new TextEncoder().encode("WAVEfmt "), 8);
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    wav.set(new TextEncoder().encode("data"), 36);
    view.setUint32(40, dataBytes, true);
    return wav;
  }

  // Ownership records are real files. Point the whole suite at a scratch dir so
  // a test launch never stamps a bogus owner into ~/.local/state/voicelayer/.
  let ownershipDir = "";
  let previousOwnershipDir: string | undefined;

  beforeAll(() => {
    previousOwnershipDir = process.env.VOICELAYER_WHISPER_OWNERSHIP_DIR;
    ownershipDir = mkdtempSync(join(tmpdir(), "voicelayer-whisper-owner-"));
    process.env.VOICELAYER_WHISPER_OWNERSHIP_DIR = ownershipDir;
  });

  afterAll(() => {
    if (previousOwnershipDir === undefined) {
      delete process.env.VOICELAYER_WHISPER_OWNERSHIP_DIR;
    } else {
      process.env.VOICELAYER_WHISPER_OWNERSHIP_DIR = previousOwnershipDir;
    }
    rmSync(ownershipDir, { recursive: true, force: true });
  });
  describe("isServerAvailable", () => {
    it("returns a boolean", () => {
      const result = isServerAvailable();
      expect(typeof result).toBe("boolean");
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    it("checks for both binary and model", () => {
      const binary = spyOn(binaries, "resolveBinary");
      const model = spyOn(assets, "availableWhisperModelPath");
      try {
        for (const hasBinary of [true, false]) {
          for (const hasModel of [true, false]) {
            binary.mockReturnValue(hasBinary ? "/fixture/whisper-server" : null);
            model.mockReturnValue(hasModel ? "/fixture/model.bin" : null);
            expect(isServerAvailable()).toBe(hasBinary && hasModel);
          }
        }
      } finally {
        model.mockRestore();
        binary.mockRestore();
      }
    }, SUBPROCESS_TEST_TIMEOUT_MS);
  });

  describe("isServerHealthy", () => {
    it("returns false when no server is running", async () => {
      // Use a random port that won't have a server
      const healthy = await isServerHealthy(59999);
      expect(healthy).toBe(false);
    });

    it("keeps an unavailable probe distinct from not loaded", async () => {
      const healthy = await probeWhisperServerHealth(1);
      expect(healthy).toBeNull();
    });

    it("keeps a malformed successful health body unavailable", async () => {
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ ready: true }) });
      try {
        expect(await probeWhisperServerHealth(server.port)).toBeNull();
      } finally {
        server.stop(true);
      }
    });
  });

  describe("acceleration planning", () => {
    const serverHelp = `
usage: whisper-server [options]
  -ng,       --no-gpu            [false  ] do not use gpu
  -fa,       --flash-attn        [true   ] enable flash attention
`;

    it("falls back Core ML requests to Metal when the binary has no Core ML runtime support", () => {
      const plan = resolveWhisperAccelerationPlan({
        requested: "coreml",
        helpText: serverHelp,
        metalResourcesPath: "/opt/homebrew/opt/whisper-cpp/share/whisper-cpp",
        coreMLModelPath: "/tmp/large-v3-turbo.mlpackage",
        exists: () => true,
      });

      expect(plan.requested).toBe("coreml");
      expect(plan.mode).toBe("metal");
      expect(plan.args).not.toContain("--no-gpu");
      expect(plan.env.GGML_METAL_PATH_RESOURCES).toBe(
        "/opt/homebrew/opt/whisper-cpp/share/whisper-cpp",
      );
      expect(plan.warnings.join("\n")).toContain("Core ML requested");
      expect(plan.warnings.join("\n")).toContain("no Core ML runtime flag");
    });

    it("does not treat negative Core ML option names as runtime support", () => {
      const plan = resolveWhisperAccelerationPlan({
        requested: "coreml",
        helpText: "--no-coreml     disable Core ML",
        metalResourcesPath: "/opt/homebrew/opt/whisper-cpp/share/whisper-cpp",
        coreMLModelPath: "/tmp/large-v3-turbo.mlpackage",
        exists: () => true,
      });

      expect(plan.mode).toBe("metal");
      expect(plan.args).not.toContain("--no-coreml");
    });

    it("uses exact Core ML runtime option tokens when available", () => {
      const plan = resolveWhisperAccelerationPlan({
        requested: "coreml",
        helpText: "--coreml-model PATH     Core ML model package",
        metalResourcesPath: "/opt/homebrew/opt/whisper-cpp/share/whisper-cpp",
        coreMLModelPath: "/tmp/large-v3-turbo.mlpackage",
        exists: () => true,
      });

      expect(plan.mode).toBe("coreml");
      expect(plan.args).toEqual([
        "--coreml-model",
        "/tmp/large-v3-turbo.mlpackage",
      ]);
    });

    it("does not append the .mlpackage path to boolean Core ML flags", () => {
      const plan = resolveWhisperAccelerationPlan({
        requested: "coreml",
        helpText: "--coreml     enable Core ML acceleration",
        metalResourcesPath: "/opt/homebrew/opt/whisper-cpp/share/whisper-cpp",
        coreMLModelPath: "/tmp/large-v3-turbo.mlpackage",
        exists: () => true,
      });

      expect(plan.mode).toBe("coreml");
      expect(plan.args).toEqual(["--coreml"]);
    });

    it("falls back Core ML requests when the .mlpackage path is missing", () => {
      const plan = resolveWhisperAccelerationPlan({
        requested: "coreml",
        helpText: `${serverHelp}\n  --coreml-model PATH`,
        metalResourcesPath: "/opt/homebrew/opt/whisper-cpp/share/whisper-cpp",
        coreMLModelPath: "/tmp/missing.mlpackage",
        exists: () => false,
      });

      expect(plan.mode).toBe("metal");
      expect(plan.warnings.join("\n")).toContain("does not exist");
    });

    it("uses CPU mode only when explicitly requested", () => {
      const plan = resolveWhisperAccelerationPlan({
        requested: "cpu",
        helpText: serverHelp,
        metalResourcesPath: "/opt/homebrew/opt/whisper-cpp/share/whisper-cpp",
        exists: () => true,
      });

      expect(plan.mode).toBe("cpu");
      expect(plan.args).toContain("--no-gpu");
      expect(plan.env.GGML_METAL_PATH_RESOURCES).toBeUndefined();
    });

    it("builds launch args with the selected acceleration plan", () => {
      const launch = buildWhisperServerLaunchPlan({
        binary: "/opt/homebrew/bin/whisper-server",
        model: "/Users/me/.cache/whisper/ggml-large-v3-turbo.bin",
        port: 18878,
        helpText: serverHelp,
        requestedAcceleration: "cpu",
        inheritedEnv: { PATH: "/opt/homebrew/bin" },
        exists: () => true,
      });

      expect(launch.args).toEqual([
        "/opt/homebrew/bin/whisper-server",
        "-m",
        "/Users/me/.cache/whisper/ggml-large-v3-turbo.bin",
        "--port",
        "18878",
        "--host",
        "127.0.0.1",
        "-t",
        "4",
        "-bo",
        "5",
        "-bs",
        "5",
        "--no-gpu",
      ]);
      expect(launch.env.PATH).toBe("/opt/homebrew/bin");
      expect(launch.acceleration.mode).toBe("cpu");
      expect(launch.args).not.toContain("-nt");
      expect(launch.args).not.toContain("--no-timestamps");
    });

    it("maps performance effort to whisper beam/search args", () => {
      expect(whisperPerformanceArgsForEffort("fast")).toEqual([
        "-bo",
        "1",
        "-bs",
        "1",
      ]);
      expect(whisperPerformanceArgsForEffort("balanced")).toEqual([
        "-bo",
        "3",
        "-bs",
        "3",
      ]);
      expect(whisperPerformanceArgsForEffort("accurate")).toEqual([
        "-bo",
        "5",
        "-bs",
        "5",
      ]);
      expect(parseWhisperPerformanceEffort("FAST")).toBe("fast");
      expect(parseWhisperPerformanceEffort("invalid")).toBeNull();
    });

    it("uses the requested performance effort in launch args", () => {
      const launch = buildWhisperServerLaunchPlan({
        binary: "/opt/homebrew/bin/whisper-server",
        model: "/Users/me/.cache/whisper/ggml-large-v3-turbo.bin",
        port: 18878,
        helpText: serverHelp,
        performanceEffort: "balanced",
        inheritedEnv: { PATH: "/opt/homebrew/bin" },
        exists: () => true,
      });

      const boIndex = launch.args.indexOf("-bo");
      const bsIndex = launch.args.indexOf("-bs");
      expect(launch.args.slice(boIndex, boIndex + 2)).toEqual(["-bo", "3"]);
      expect(launch.args.slice(bsIndex, bsIndex + 2)).toEqual(["-bs", "3"]);
    });

    it("bounds whisper-server help probing and falls back to no help text on failure", () => {
      const result = readWhisperServerHelpText(
        "/opt/homebrew/bin/whisper-server",
        () =>
          ({
            stdout: "",
            stderr: "",
            status: null,
            error: Object.assign(new Error("spawn ETIMEDOUT"), {
              code: "ETIMEDOUT",
            }),
          }) as any,
      );

      expect(result.helpText).toBe("");
      expect(result.warning).toContain("failed");
      expect(result.warning).toContain("falling back");
    });
  });

  describe("stopServerAndWait (effort reload, #142 round 2)", () => {
    function ownedChild(exitOn: (signal: string) => boolean) {
      const signals: string[] = [];
      let exit!: () => void;
      const exited = new Promise<number>((resolve) => { exit = () => resolve(0); });
      const proc = {
        pid: 424242,
        stderr: null,
        exitCode: null,
        exited,
        kill: (signal?: string) => {
          const name = signal ?? "SIGTERM";
          signals.push(name);
          if (exitOn(name)) exit();
        },
      };
      __resetWhisperServerStateForTests({ proc: proc as any, port: 18993, pid: 424242, adopted: false } as any);
      return signals;
    }

    it("stops the owned child directly without invoking its SIGTERM handler", async () => {
      const signals = ownedChild((signal) => signal === "SIGKILL");
      try {
        await stopServerAndWait();
        expect(signals).toEqual(["SIGKILL"]);
      } finally {
        __resetWhisperServerStateForTests(null);
      }
    });

    it("fails loudly instead of letting a relaunch adopt a server that will not stop", async () => {
      const signals = ownedChild(() => false);
      try {
        await expect(stopServerAndWait()).rejects.toThrow(/did not stop/);
        expect(signals).toEqual(["SIGKILL"]);
      } finally {
        __resetWhisperServerStateForTests(null);
      }
    });
  });

  describe("ensureServer lifecycle", () => {
    it("fails promptly when a real child exits during startup", async () => {
      __setWhisperServerTestHooksForTests({
        findServerBinary: () => process.execPath,
        findModel: () => "/synthetic/nonempty-unloadable-model.bin",
        spawn: () => Bun.spawn([process.execPath, "-e", "setTimeout(() => { console.error(\"fixture fatal load diagnostic\"); process.exit(7); }, 100)"], {
          env: process.env, stdout: "pipe", stderr: "pipe",
        }),
        isServerHealthy: async () => false,
        findPortListenerPids: () => [],
      });
      try {
        const started = performance.now();
        const startup = ensureServer(18994);
        await expect(startup).rejects.toThrow("whisper-server exited during startup (code 7)");
        await expect(startup).rejects.toThrow("WHISPER_STARTUP_EXIT");
        await expect(startup).rejects.not.toThrow("fixture fatal load diagnostic");
        expect(performance.now() - started).toBeLessThan(5000);
        expect(whisperServerLaunchRecord()).toBe(null);
      } finally {
        __setWhisperServerTestHooksForTests({});
        __resetWhisperServerStateForTests(null);
        __clearWhisperServerLaunchRecordForTests();
      }
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    it("L11: warm-up reuses weight identity in a fresh daemon and invalidates changed weights", async () => {
      const root = mkdtempSync(join(ownershipDir, "identity-"));
      const model = join(root, "model.bin"); writeFileSync(model, "first model weights");
      // The preload's isolation keys win over explicit child env overrides.
      const cache = join(process.env.VOICELAYER_STATE_DIR!, "whisper-identities",
        createHash("sha256").update(model).digest("hex") + ".json");
      const launch = async (cacheRequired: boolean) => {
        const child = Bun.spawn([process.execPath, "-e", `
          import {spyOn} from "bun:test";
          import * as binaries from "./src/resolve-binary";
          spyOn(binaries, "resolveBinary").mockReturnValue(null);
          import * as identity from "./src/whisper-model-identity";
          import {ensureServer,__setWhisperServerTestHooksForTests,__resetWhisperServerStateForTests,whisperServerLaunchRecord} from "./src/whisper-server";
          if (${cacheRequired}) spyOn(identity,"hashWhisperWeights").mockImplementation(()=>{throw Error("unexpected full-model read")});
          let healthy=false;
          __setWhisperServerTestHooksForTests({findServerBinary:()=>"/synthetic/whisper-server",
            isServerHealthy:async()=>healthy,findExternalWhisperServerPids:()=>[],findPortListenerPids:()=>[],
            spawn:()=>{healthy=true;return {pid:process.pid,kill:()=>{},stderr:null}},residentLiveStack:()=>false});
          await ensureServer(18994); console.log(JSON.stringify(whisperServerLaunchRecord()));
          __resetWhisperServerStateForTests(null);
        `], { env: { ...process.env, QA_VOICE_WHISPER_MODEL: model }, stdout: "pipe", stderr: "pipe" });
        const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        expect({code, error: code ? err : null}).toEqual({code:0,error:null});
        return JSON.parse(out).modelSha256;
      };
      try {
        const first = await launch(false);
        expect(await launch(true)).toBe(first);
        writeFileSync(model, "other model weights"); // Same size; ctime/mtime must invalidate.
        const expected = createHash("sha256").update("other model weights").digest("hex");
        expect(await launch(false)).toBe(expected);
        writeFileSync(cache, "invalid cache");
        expect(await launch(false)).toBe(expected);
      } finally { rmSync(root, {recursive:true,force:true}); rmSync(cache, {force:true}); clearWhisperServerOwnership(18994); }
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    it("L11: startup notice is bounded while full stderr stays in the log", async () => {
      const diagnostic = "begin-diagnostic:" + "x".repeat(6000) + ":end-diagnostic";
      const logs: string[] = [];
      const log = spyOn(console, "error").mockImplementation((...parts) => { logs.push(parts.join(" ")); });
      __setWhisperServerTestHooksForTests({
        findServerBinary: () => process.execPath, findModel: () => "/synthetic/model.bin",
        spawn: () => Bun.spawn([process.execPath, "-e", `console.error(${JSON.stringify(diagnostic)});setTimeout(()=>process.exit(7),50)`], {
          env: process.env, stdout: "pipe", stderr: "pipe",
        }), isServerHealthy: async () => false, findPortListenerPids: () => [],
      });
      try {
        const error = await ensureServer(18994).catch(e => e as Error);
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain("WHISPER_STARTUP_EXIT");
        expect((error as Error).message.length).toBeLessThan(200);
        expect(logs.join("\n")).toContain(diagnostic);
      } finally {
        log.mockRestore(); __setWhisperServerTestHooksForTests({});
        __resetWhisperServerStateForTests(null); __clearWhisperServerLaunchRecordForTests();
      }
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    it("L11 R2: healthy Whisper logs only a bounded stderr tail on exit", async () => {
      // Synthetic child: skip host Homebrew discovery and port reclamation.
      const binary = spyOn(binaries, "resolveBinary").mockReturnValue(null);
      let spawned = false;
      let stream!: ReadableStreamDefaultController<Uint8Array>;
      const exit = Promise.withResolvers<number>(), logs: string[] = [];
      const drained = Promise.withResolvers<void>();
      let sent = false;
      const tailLogged = Promise.withResolvers<void>();
      const log = spyOn(console, "error").mockImplementation((...parts) => {
        const line = parts.join(" ");
        logs.push(line);
        if (line.includes("stderr tail:")) tailLogged.resolve();
      });
      __setWhisperServerTestHooksForTests({
        findExternalWhisperServerPids: () => [],
        findServerBinary: () => "/fixture/whisper-server", findModel: () => "/fixture/model.bin",
        spawn: () => {
          spawned = true;
          return { pid: 31338, exited: exit.promise, exitCode: null,
            stderr: new ReadableStream<Uint8Array>({
              start(c) { stream = c; },
              // With no prefetch, the next read proves the last chunk was consumed.
              pull() { if (sent) drained.resolve(); },
            }, { highWaterMark: 0 }), kill: () => exit.resolve(0) };
        }, isServerHealthy: async () => spawned, findPortListenerPids: () => spawned ? [31338] : [],
      });
      try {
        await ensureServer(18994);
        for (let i = 0; i < 300; i++) stream.enqueue(new TextEncoder().encode(`request-diagnostic-${i}: ${"x".repeat(120)}\n`));
        sent = true;
        await drained.promise;
        expect(logs.join("\n")).not.toContain("request-diagnostic-");
        stream.enqueue(new TextEncoder().encode("final-exit-diagnostic\n")); stream.close(); exit.resolve(7);
        await tailLogged.promise;
        const diagnostics = logs.filter(l => l.includes("stderr"));
        expect(diagnostics.join("\n")).toContain("final-exit-diagnostic");
        expect(diagnostics.join("\n")).not.toContain("request-diagnostic-0:");
        expect(diagnostics.join("\n").length).toBeLessThan(4500);
      } finally {
        binary.mockRestore();
        try { stream.close(); } catch {} exit.resolve(0);
        stopServer(); log.mockRestore(); __setWhisperServerTestHooksForTests({});
        __resetWhisperServerStateForTests(null); __clearWhisperServerLaunchRecordForTests();
        clearWhisperServerOwnership(18994);
      }
    });

    it("allows a slow live child with benign and Core ML fallback stderr", async () => {
      // Synthetic child: skip host Homebrew discovery and port reclamation.
      const binary = spyOn(binaries, "resolveBinary").mockReturnValue(null);
      let spawned = false, healthPolls = 0;
      const exit = Promise.withResolvers<number>();
      const warnings = "loading model\nwhisper_init_state: failed to load Core ML model from 'fixture-encoder.mlmodelc'\n";
      __setWhisperServerTestHooksForTests({
        findExternalWhisperServerPids: () => [],
        findServerBinary: () => "/fixture/whisper-server",
        findModel: () => "/fixture/model.bin",
        spawn: () => {
          spawned = true;
          return { pid: 31339, exited: exit.promise, exitCode: null,
            stderr: new ReadableStream({ start(controller) {
              controller.enqueue(new TextEncoder().encode(warnings)); controller.close();
            } }), kill: () => { exit.resolve(0); } };
        },
        isServerHealthy: async () => spawned && ++healthPolls >= 3,
        findPortListenerPids: () => spawned ? [31339] : [],
        // Readiness depends on the poll sequence, not elapsed time.
        sleep: async () => {},
      });
      try {
        await expect(ensureServer(18995)).resolves.toBe(18995);
        expect(healthPolls).toBeGreaterThanOrEqual(3);
        expect(whisperServerLaunchRecord()?.pid).toBe(31339);
      } finally {
        binary.mockRestore();
        stopServer();
        __setWhisperServerTestHooksForTests({});
        __resetWhisperServerStateForTests(null);
        __clearWhisperServerLaunchRecordForTests();
      }
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    it("does not publish a launch record when our child lost the port race", async () => {
      // The health check only proves *something* answers on the port. Here our
      // child died on startup and another process is serving: adopting it would
      // stamp every recording with a binary, args and PID that never produced
      // the transcript.
      let healthy = false;
      __setWhisperServerTestHooksForTests({
        findServerBinary: () => "/tmp/whisper-server",
        findModel: () => "/tmp/ggml-large-v3-turbo.bin",
        readHelpText: () => ({ helpText: "" }),
        spawn: () => {
          // Our child died immediately; something else is answering the port.
          healthy = true;
          return {
            pid: 31337,
            stderr: null,
            kill: () => {},
            exitCode: 1,
          };
        },
        isServerHealthy: async () => healthy,
        findPortListenerPids: () => [99999],
        sleep: async () => {},
        startupTimeoutMs: 25,
      });

      try {
        __clearWhisperServerLaunchRecordForTests();
        await expect(ensureServer(18991)).rejects.toThrow(
          /exited during startup \(code 1\)/,
        );
        expect(whisperServerLaunchRecord()).toBe(null);
      } finally {
        __setWhisperServerTestHooksForTests({});
        __resetWhisperServerStateForTests(null);
        __clearWhisperServerLaunchRecordForTests();
      }
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    it("refuses to launch a bench port while the live VoiceBar stack is resident", async () => {
      // The 2026-09-08 outage lane: three stray bench whisper-servers were
      // spawned on Etan's daily driver in one afternoon (8910, 8912, 8910), each
      // holding a second ~5 GB model resident while he dictated. The bench
      // harness only ever guarded the live PORT (scripts/measure-smart-chunk-loss.ts
      // refuses 8178); nothing guarded the live HOST.
      const previousAllow = process.env.VOICELAYER_ALLOW_LOCAL_BENCH;
      delete process.env.VOICELAYER_ALLOW_LOCAL_BENCH;
      __setWhisperServerTestHooksForTests({
        findServerBinary: () => "/tmp/whisper-server",
        findModel: () => "/tmp/ggml-large-v3-turbo.bin",
        residentLiveStack: () => true,
      });

      try {
        __clearWhisperServerLaunchRecordForTests();
        await expect(ensureServer(8910)).rejects.toThrow(
          /VOICELAYER_ALLOW_LOCAL_BENCH/,
        );
        expect(whisperServerLaunchRecord()).toBe(null);
      } finally {
        __setWhisperServerTestHooksForTests({});
        __resetWhisperServerStateForTests(null);
        __clearWhisperServerLaunchRecordForTests();
        if (previousAllow === undefined) {
          delete process.env.VOICELAYER_ALLOW_LOCAL_BENCH;
        } else {
          process.env.VOICELAYER_ALLOW_LOCAL_BENCH = previousAllow;
        }
      }
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    it("still launches a bench port when the operator opts in explicitly", async () => {
      const previousAllow = process.env.VOICELAYER_ALLOW_LOCAL_BENCH;
      process.env.VOICELAYER_ALLOW_LOCAL_BENCH = "1";
      let healthy = false;
      __setWhisperServerTestHooksForTests({
        findServerBinary: () => "/tmp/whisper-server",
        findModel: () => "/tmp/ggml-large-v3-turbo.bin",
        residentLiveStack: () => true,
        spawn: () => { healthy = true; return { pid: 31337, stderr: null, kill: () => {}, exitCode: null }; },
        isServerHealthy: async () => healthy,
        findPortListenerPids: () => [31337],
        sleep: async () => {},
      });
      try {
        __clearWhisperServerLaunchRecordForTests();
        await expect(ensureServer(8911)).resolves.toBe(8911);
      } finally {
        __setWhisperServerTestHooksForTests({});
        __resetWhisperServerStateForTests(null);
        __clearWhisperServerLaunchRecordForTests();
        if (previousAllow === undefined) {
          delete process.env.VOICELAYER_ALLOW_LOCAL_BENCH;
        } else {
          process.env.VOICELAYER_ALLOW_LOCAL_BENCH = previousAllow;
        }
      }
    });

    it("does not publish a launch record when another PID owns the healthy port", async () => {
      // Child still alive, but lsof says the listener is somebody else.
      let healthy = false;
      __setWhisperServerTestHooksForTests({
        findServerBinary: () => "/tmp/whisper-server",
        findModel: () => "/tmp/ggml-large-v3-turbo.bin",
        readHelpText: () => ({ helpText: "" }),
        spawn: () => {
          healthy = true;
          return {
            pid: 31338,
            stderr: null,
            kill: () => {},
            exitCode: null,
          };
        },
        isServerHealthy: async () => healthy,
        findPortListenerPids: () => [70001],
        sleep: async () => {},
        startupTimeoutMs: 25,
      });

      try {
        __clearWhisperServerLaunchRecordForTests();
        await expect(ensureServer(18992)).rejects.toThrow(
          /failed to start within/,
        );
        expect(whisperServerLaunchRecord()).toBe(null);
      } finally {
        __setWhisperServerTestHooksForTests({});
        __resetWhisperServerStateForTests(null);
        __clearWhisperServerLaunchRecordForTests();
      }
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    it("publishes the launch record when our own child owns the healthy port", async () => {
      let healthy = false;
      __setWhisperServerTestHooksForTests({
        findServerBinary: () => "/tmp/whisper-server",
        findModel: () => "/tmp/ggml-large-v3-turbo.bin",
        readHelpText: () => ({ helpText: "" }),
        spawn: () => {
          healthy = true;
          return {
            pid: 31339,
            stderr: null,
            kill: () => {},
            exitCode: null,
          };
        },
        isServerHealthy: async () => healthy,
        findPortListenerPids: () => [31339],
        sleep: async () => {},
        startupTimeoutMs: 25,
      });

      try {
        __clearWhisperServerLaunchRecordForTests();
        await expect(ensureServer(18993)).resolves.toBe(18993);
        const record = whisperServerLaunchRecord();
        expect(record?.pid).toBe(31339);
        expect(record?.binary).toBe("/tmp/whisper-server");
        expect(typeof record?.startedAt).toBe("string");
      } finally {
        __setWhisperServerTestHooksForTests({});
        __resetWhisperServerStateForTests(null);
        __clearWhisperServerLaunchRecordForTests();
      }
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    it("coalesces concurrent launches for the same port", async () => {
      let healthy = false;
      let spawnCalls = 0;

      __setWhisperServerTestHooksForTests({
        findServerBinary: () => "/tmp/whisper-server",
        findModel: () => "/tmp/ggml-large-v3-turbo.bin",
        readHelpText: () => ({ helpText: "" }),
        spawn: () => {
          spawnCalls += 1;
          healthy = true;
          return {
            pid: 12345,
            stderr: null,
            kill: () => {},
          };
        },
        isServerHealthy: async () => healthy,
        sleep: async () => {},
        startupTimeoutMs: 25,
      });

      try {
        const [first, second] = await Promise.all([
          ensureServer(18881),
          ensureServer(18881),
        ]);

        expect(first).toBe(18881);
        expect(second).toBe(18881);
        expect(spawnCalls).toBe(1);
      } finally {
        __setWhisperServerTestHooksForTests({});
        __resetWhisperServerStateForTests(null);
      }
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    it("skips help probing when Core ML is not requested", async () => {
      const previousAcceleration = process.env.QA_VOICE_WHISPER_ACCELERATION;
      process.env.QA_VOICE_WHISPER_ACCELERATION = "metal";

      let healthy = false;
      let helpProbeCalls = 0;

      __setWhisperServerTestHooksForTests({
        findServerBinary: () => "/tmp/whisper-server",
        findModel: () => "/tmp/ggml-large-v3-turbo.bin",
        readHelpText: () => {
          helpProbeCalls += 1;
          return { helpText: "--coreml  enable Core ML" };
        },
        spawn: () => {
          healthy = true;
          return {
            pid: 12346,
            stderr: null,
            kill: () => {},
          };
        },
        isServerHealthy: async () => healthy,
        sleep: async () => {},
        startupTimeoutMs: 25,
      });

      try {
        await expect(ensureServer(18884)).resolves.toBe(18884);
        expect(helpProbeCalls).toBe(0);
      } finally {
        if (previousAcceleration === undefined) {
          delete process.env.QA_VOICE_WHISPER_ACCELERATION;
        } else {
          process.env.QA_VOICE_WHISPER_ACCELERATION = previousAcceleration;
        }
        __setWhisperServerTestHooksForTests({});
        __resetWhisperServerStateForTests(null);
      }
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    it("reclaims a wedged whisper-server that fails the health page before launching its own sidecar", async () => {
      // Reclaim survives, but only for an occupant that does NOT answer /health.
      // A wedged server holds the port without serving; nothing else can bind.
      let wedgedServerAlive = true;
      let managedServerHealthy = false;
      let spawnCalls = 0;
      const killed: Array<{ pid: number; signal: string }> = [];

      __setWhisperServerTestHooksForTests({
        findServerBinary: () => "/tmp/whisper-server",
        findModel: () => "/tmp/ggml-large-v3-turbo.bin",
        readHelpText: () => ({ helpText: "" }),
        findExternalWhisperServerPids: () => (wedgedServerAlive ? [99881] : []),
        killExternalPid: (pid, signal) => {
          killed.push({ pid, signal });
          wedgedServerAlive = false;
        },
        isPidAlive: (pid) => pid === 99881 && wedgedServerAlive,
        spawn: () => {
          spawnCalls += 1;
          managedServerHealthy = true;
          return {
            pid: 12348,
            stderr: null,
            kill: () => {},
          };
        },
        // The wedged occupant never answers the health page.
        isServerHealthy: async () => managedServerHealthy,
        sleep: async () => {},
        startupTimeoutMs: 25,
      });

      try {
        await expect(ensureServer(18886)).resolves.toBe(18886);
        expect(killed).toEqual([{ pid: 99881, signal: "SIGTERM" }]);
        expect(spawnCalls).toBe(1);
      } finally {
        __setWhisperServerTestHooksForTests({});
        __resetWhisperServerStateForTests(null);
        __clearWhisperServerLaunchRecordForTests();
      }
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    it("refuses an unidentified healthy occupant without killing it", async () => {
      // Health alone cannot establish the configured model's identity.
      // Leave the foreign server running but refuse to use it.
      let spawnCalls = 0;
      const killed: Array<{ pid: number; signal: string }> = [];

      __setWhisperServerTestHooksForTests({
        findServerBinary: () => "/tmp/whisper-server",
        findModel: () => "/tmp/ggml-large-v3-turbo.bin",
        readHelpText: () => ({ helpText: "" }),
        findExternalWhisperServerPids: () => [],
        findPortListenerPids: () => [],
        killExternalPid: (pid, signal) => killed.push({ pid, signal }),
        spawn: () => {
          spawnCalls += 1;
          return { pid: 12349, stderr: null, kill: () => {} };
        },
        isServerHealthy: async () => true,
        sleep: async () => {},
        startupTimeoutMs: 25,
      });

      try {
        await expect(ensureServer(18887)).rejects.toThrow("model identity unverified");
        expect(killed).toEqual([]);
        expect(spawnCalls).toBe(0);
      } finally {
        __setWhisperServerTestHooksForTests({});
        __resetWhisperServerStateForTests(null);
        __clearWhisperServerLaunchRecordForTests();
      }
    });

    it("retries with Metal when Core ML startup fails", async () => {
      const previousAcceleration = process.env.QA_VOICE_WHISPER_ACCELERATION;
      process.env.QA_VOICE_WHISPER_ACCELERATION = "coreml";

      let launchMode: "coreml" | "metal" | null = null;
      const launchModes: Array<"coreml" | "metal"> = [];

      __setWhisperServerTestHooksForTests({
        findServerBinary: () => "/tmp/whisper-server",
        findModel: () => "/tmp/ggml-large-v3-turbo.bin",
        readHelpText: () => ({ helpText: "--coreml  enable Core ML" }),
        spawn: (args) => {
          launchMode = args.includes("--coreml") ? "coreml" : "metal";
          launchModes.push(launchMode);
          return {
            pid: launchModes.length,
            stderr: null,
            kill: () => {},
          };
        },
        isServerHealthy: async () => launchMode === "metal",
        sleep: async () => {},
        startupTimeoutMs: 5,
      });

      try {
        await expect(ensureServer(18882)).resolves.toBe(18882);
        expect(launchModes).toEqual(["coreml", "metal"]);
      } finally {
        if (previousAcceleration === undefined) {
          delete process.env.QA_VOICE_WHISPER_ACCELERATION;
        } else {
          process.env.QA_VOICE_WHISPER_ACCELERATION = previousAcceleration;
        }
        __setWhisperServerTestHooksForTests({});
        __resetWhisperServerStateForTests(null);
      }
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    it("reports the active startup timeout in launch failures", async () => {
      __setWhisperServerTestHooksForTests({
        findServerBinary: () => "/tmp/whisper-server",
        findModel: () => "/tmp/ggml-large-v3-turbo.bin",
        readHelpText: () => ({ helpText: "" }),
        spawn: () => ({
          pid: 12347,
          stderr: null,
          kill: () => {},
        }),
        isServerHealthy: async () => false,
        sleep: async () => {},
        startupTimeoutMs: 5,
      });

      try {
        await expect(ensureServer(18885)).rejects.toThrow(
          "whisper-server failed to start within 0.005s",
        );
      } finally {
        __setWhisperServerTestHooksForTests({});
        __resetWhisperServerStateForTests(null);
      }
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    it("waits for a failed Core ML process to exit before Metal retry", async () => {
      const previousAcceleration = process.env.QA_VOICE_WHISPER_ACCELERATION;
      process.env.QA_VOICE_WHISPER_ACCELERATION = "coreml";

      let launchMode: "coreml" | "metal" | null = null;
      let coreMLExited = false;
      let resolveCoreMLExit: (code: number) => void = () => {};
      const launchModes: Array<"coreml" | "metal"> = [];

      __setWhisperServerTestHooksForTests({
        findServerBinary: () => "/tmp/whisper-server",
        findModel: () => "/tmp/ggml-large-v3-turbo.bin",
        readHelpText: () => ({ helpText: "--coreml  enable Core ML" }),
        spawn: (args) => {
          launchMode = args.includes("--coreml") ? "coreml" : "metal";
          launchModes.push(launchMode);

          if (launchMode === "coreml") {
            return {
              pid: 1,
              stderr: null,
              exited: new Promise<number>((resolve) => {
                resolveCoreMLExit = resolve;
              }).then((code) => {
                coreMLExited = true;
                return code;
              }),
              kill: () => {
                setTimeout(() => resolveCoreMLExit(0), 0);
              },
            };
          }

          expect(coreMLExited).toBe(true);
          return {
            pid: 2,
            stderr: null,
            kill: () => {},
          };
        },
        isServerHealthy: async () => launchMode === "metal",
        sleep: async () => {},
        startupTimeoutMs: 5,
      });

      try {
        await expect(ensureServer(18883)).resolves.toBe(18883);
        expect(launchModes).toEqual(["coreml", "metal"]);
      } finally {
        if (previousAcceleration === undefined) {
          delete process.env.QA_VOICE_WHISPER_ACCELERATION;
        } else {
          process.env.QA_VOICE_WHISPER_ACCELERATION = previousAcceleration;
        }
        __setWhisperServerTestHooksForTests({});
        __resetWhisperServerStateForTests(null);
      }
    }, SUBPROCESS_TEST_TIMEOUT_MS);
  });

  describe("ownership guard", () => {
    // AIDEV-NOTE: The regression these tests exist for — 2026-09-05, five live
    // whisper-server kills in one evening. Any second process (a worker script,
    // `bun test`, the corpus verify daemon) called ensureServer(), found a
    // healthy daemon-owned server on the port, saw its own serverState was
    // null, called it a stale orphan and SIGKILLed it. Each kill cost Etan a
    // cold model load on his next dictation.
    const FAKE_MODEL = "/tmp/ggml-large-v3-turbo.bin";

    function startFakeHealthyServer(): {
      port: number;
      stop: () => void;
      alive: () => Promise<boolean>;
    } {
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          if (new URL(req.url).pathname === "/health") {
            return Response.json({ status: "ok" });
          }
          return new Response("not found", { status: 404 });
        },
      });
      return {
        port: server.port,
        stop: () => server.stop(true),
        alive: async () => {
          try {
            const resp = await fetch(`http://127.0.0.1:${server.port}/health`);
            return resp.ok;
          } catch {
            return false;
          }
        },
      };
    }

    function resetWhisperServerModule(): void {
      __setWhisperServerTestHooksForTests({});
      __resetWhisperServerStateForTests(null);
      __clearWhisperServerLaunchRecordForTests();
    }

    it("adopts a healthy server another process launched instead of killing it", async () => {
      const fake = startFakeHealthyServer();
      const killed: Array<{ pid: number; signal: string }> = [];
      let spawnCalls = 0;

      writeWhisperServerOwnership(fake.port, {
        pid: process.pid,
        owner_pid: process.pid,
        started_at: "2026-09-05T18:40:00.000Z",
        binary: "/opt/homebrew/bin/whisper-server",
        args: [
          "/opt/homebrew/bin/whisper-server",
          "-m",
          FAKE_MODEL,
          "--port",
          String(fake.port),
        ],
        model_path: FAKE_MODEL,
        performance_effort: "accurate",
        acceleration_mode: "metal",
      });

      __setWhisperServerTestHooksForTests({
        findServerBinary: () => "/tmp/whisper-server",
        findModel: () => FAKE_MODEL,
        readHelpText: () => ({ helpText: "" }),
        // Pretend the reclaim helper WOULD find a killable target: the guard
        // must refuse to kill it anyway.
        findExternalWhisperServerPids: () => [process.pid],
        killExternalPid: (pid, signal) => killed.push({ pid, signal }),
        findPortListenerPids: () => [process.pid],
        spawn: () => {
          spawnCalls += 1;
          return { pid: 4242, stderr: null, kill: () => {} };
        },
        sleep: async () => {},
        startupTimeoutMs: 25,
        // isServerHealthy deliberately NOT stubbed: the real health check runs
        // against the real fake server above.
      });

      try {
        await expect(ensureServer(fake.port)).resolves.toBe(fake.port);
        expect(killed).toEqual([]);
        expect(spawnCalls).toBe(0);
        expect(await fake.alive()).toBe(true);

        const record = whisperServerLaunchRecord();
        expect(record?.adopted).toBe(true);
        expect(record?.ownerPid).toBe(process.pid);
        expect(record?.pid).toBe(process.pid);
        expect(record?.modelPath).toBe(FAKE_MODEL);
        expect(record?.startedAt).toBe("2026-09-05T18:40:00.000Z");
      } finally {
        resetWhisperServerModule();
        clearWhisperServerOwnership(fake.port);
        fake.stop();
      }
    });

    it("preserves adopted model provenance without inventing missing effort", async () => {
      const fake = startFakeHealthyServer();
      const savedModel = process.env.QA_VOICE_WHISPER_MODEL;
      const model = join(ownershipDir, "legacy-model.bin");
      writeFileSync(model, "fixture weights");
      writeFileSync(`${model}.sha256`, "a".repeat(64));
      process.env.QA_VOICE_WHISPER_MODEL = model;
      writeWhisperServerOwnership(fake.port, {
        pid: process.pid,
        owner_pid: process.pid,
        started_at: "2026-09-05T18:40:00.000Z",
        binary: "/opt/homebrew/bin/whisper-server",
        args: ["/opt/homebrew/bin/whisper-server", "-m", model],
        model_path: model,
        performance_effort: "invalid",
        acceleration_mode: "metal",
      });
      __setWhisperServerTestHooksForTests({
        findPortListenerPids: () => [process.pid],
      });

      try {
        await expect(ensureServer(fake.port)).resolves.toBe(fake.port);
        expect(whisperServerLaunchRecord()?.modelPath).toBe(model);
        expect(whisperServerLaunchRecord()?.performanceEffort).toBeNull();
        expect(buildRecordingProvenance({ backend: "whisper-server", languageMode: "auto",
          probe: { machine: () => ({ host: null, chip: null, status: "pending" }),
            whisperCppVersion: () => ({ version: null, source: "pending" }) } }).whisper_model_sha256).toBeNull();
      } finally {
        if (savedModel === undefined) delete process.env.QA_VOICE_WHISPER_MODEL;
        else process.env.QA_VOICE_WHISPER_MODEL = savedModel;
        resetWhisperServerModule();
        clearWhisperServerOwnership(fake.port);
        fake.stop();
      }
    });

    it("L11: refuses unknown model identity without killing a healthy foreign server", async () => {
      const fake = startFakeHealthyServer(); const signals: unknown[] = [];
      __setWhisperServerTestHooksForTests({
        findModel: () => FAKE_MODEL, findPortListenerPids: () => [777001],
        killExternalPid: (...args) => { signals.push(args); },
        spawn: () => { throw Error("must not launch"); },
      });
      try {
        await expect(ensureServer(fake.port)).rejects.toThrow("Whisper server model identity unverified");
        expect(signals).toEqual([]); expect(await fake.alive()).toBe(true);
        expect(whisperServerLaunchRecord()).toBeNull();
      } finally { resetWhisperServerModule(); fake.stop(); }
    });

    it("refuses a healthy server with no ownership record without killing it", async () => {
      const fake = startFakeHealthyServer();
      const killed: Array<{ pid: number; signal: string }> = [];
      let spawnCalls = 0;

      __setWhisperServerTestHooksForTests({
        findServerBinary: () => "/tmp/whisper-server",
        findModel: () => FAKE_MODEL,
        readHelpText: () => ({ helpText: "" }),
        findExternalWhisperServerPids: () => [777001],
        killExternalPid: (pid, signal) => killed.push({ pid, signal }),
        findPortListenerPids: () => [777001],
        spawn: () => {
          spawnCalls += 1;
          return { pid: 4243, stderr: null, kill: () => {} };
        },
        sleep: async () => {},
        startupTimeoutMs: 25,
      });

      try {
        await expect(ensureServer(fake.port)).rejects.toThrow("model identity unverified");
        expect(killed).toEqual([]);
        expect(spawnCalls).toBe(0);
        expect(await fake.alive()).toBe(true);
        // No ownership record means no provenance: reporting the flags we
        // *would* have used would be a guess, not provenance.
        expect(whisperServerLaunchRecord()).toBeNull();
      } finally {
        resetWhisperServerModule();
        fake.stop();
      }
    });

    it("refuses a server whose ownership record names a dead pid", async () => {
      const fake = startFakeHealthyServer();
      const killed: Array<{ pid: number; signal: string }> = [];

      writeWhisperServerOwnership(fake.port, {
        pid: 777002,
        owner_pid: 777003,
        started_at: "2026-09-05T18:00:00.000Z",
        binary: "/opt/homebrew/bin/whisper-server",
        args: ["/opt/homebrew/bin/whisper-server", "--port", String(fake.port)],
        model_path: FAKE_MODEL,
        performance_effort: "accurate",
        acceleration_mode: "metal",
      });

      __setWhisperServerTestHooksForTests({
        findServerBinary: () => "/tmp/whisper-server",
        findModel: () => FAKE_MODEL,
        readHelpText: () => ({ helpText: "" }),
        findExternalWhisperServerPids: () => [777004],
        killExternalPid: (pid, signal) => killed.push({ pid, signal }),
        findPortListenerPids: () => [777004],
        isPidAlive: () => false,
        spawn: () => {
          throw new Error("must not relaunch over a healthy server");
        },
        sleep: async () => {},
        startupTimeoutMs: 25,
      });

      try {
        await expect(ensureServer(fake.port)).rejects.toThrow("model identity unverified");
        expect(killed).toEqual([]);
        expect(await fake.alive()).toBe(true);
        expect(whisperServerLaunchRecord()).toBeNull();
      } finally {
        resetWhisperServerModule();
        clearWhisperServerOwnership(fake.port);
        fake.stop();
      }
    });

    it("refuses a different model on the adopted server without killing it", async () => {
      const fake = startFakeHealthyServer();
      const killed: Array<{ pid: number; signal: string }> = [];

      writeWhisperServerOwnership(fake.port, {
        pid: process.pid,
        owner_pid: process.pid,
        started_at: "2026-09-05T18:40:00.000Z",
        binary: "/opt/homebrew/bin/whisper-server",
        args: ["/opt/homebrew/bin/whisper-server", "--port", String(fake.port)],
        model_path: "/tmp/ggml-base.en.bin",
        performance_effort: "fast",
        acceleration_mode: "cpu",
      });

      __setWhisperServerTestHooksForTests({
        findServerBinary: () => "/tmp/whisper-server",
        // This process would have launched a different model entirely.
        findModel: () => FAKE_MODEL,
        readHelpText: () => ({ helpText: "" }),
        findExternalWhisperServerPids: () => [process.pid],
        killExternalPid: (pid, signal) => killed.push({ pid, signal }),
        findPortListenerPids: () => [process.pid],
        spawn: () => {
          throw new Error("must not relaunch over a healthy server");
        },
        sleep: async () => {},
        startupTimeoutMs: 25,
      });

      try {
        await expect(ensureServer(fake.port)).rejects.toThrow(FAKE_MODEL);
        await expect(ensureServer(fake.port)).rejects.toThrow("/tmp/ggml-base.en.bin");
        expect(killed).toEqual([]);
        expect(await fake.alive()).toBe(true);
      } finally {
        resetWhisperServerModule();
        clearWhisperServerOwnership(fake.port);
        fake.stop();
      }
    });

    it("does not stop an adopted server on shutdown", async () => {
      // process.on("exit", stopServer) is a kill path too: a `bun test` run
      // that adopted the live server must not take it down when it exits.
      const fake = startFakeHealthyServer();

      writeWhisperServerOwnership(fake.port, {
        pid: process.pid,
        owner_pid: process.pid,
        started_at: "2026-09-05T18:40:00.000Z",
        binary: "/opt/homebrew/bin/whisper-server",
        args: ["/opt/homebrew/bin/whisper-server", "--port", String(fake.port)],
        model_path: FAKE_MODEL,
        performance_effort: "accurate",
        acceleration_mode: "metal",
      });

      __setWhisperServerTestHooksForTests({
        findServerBinary: () => "/tmp/whisper-server",
        findModel: () => FAKE_MODEL,
        readHelpText: () => ({ helpText: "" }),
        findPortListenerPids: () => [process.pid],
        sleep: async () => {},
        startupTimeoutMs: 25,
      });

      try {
        await expect(ensureServer(fake.port)).resolves.toBe(fake.port);
        stopServer();
        expect(await fake.alive()).toBe(true);
        // The adopted server's ownership record belongs to its launcher; a
        // non-owner shutdown must leave it in place.
        expect(whisperServerLaunchRecord()).toBeNull();
      } finally {
        resetWhisperServerModule();
        clearWhisperServerOwnership(fake.port);
        fake.stop();
      }
    });

    it("records ownership when this process launches the server", async () => {
      let healthy = false;

      __setWhisperServerTestHooksForTests({
        findServerBinary: () => "/tmp/whisper-server",
        findModel: () => FAKE_MODEL,
        readHelpText: () => ({ helpText: "" }),
        findPortListenerPids: () => [],
        spawn: () => {
          healthy = true;
          return { pid: 55501, stderr: null, kill: () => {} };
        },
        isServerHealthy: async () => healthy,
        sleep: async () => {},
        startupTimeoutMs: 25,
      });

      try {
        await expect(ensureServer(18890)).resolves.toBe(18890);
        const owned = readWhisperServerOwnership(18890);
        expect(owned?.pid).toBe(55501);
        expect(owned?.owner_pid).toBe(process.pid);
        expect(owned?.model_path).toBe(FAKE_MODEL);
        expect(whisperServerLaunchRecord()?.adopted).toBeUndefined();

        // The launcher clears its own record when it stops the server.
        stopServer();
        expect(readWhisperServerOwnership(18890)).toBeNull();
      } finally {
        resetWhisperServerModule();
        clearWhisperServerOwnership(18890);
      }
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    it("resolves the listening pid of a port it can see", () => {
      const fake = startFakeHealthyServer();
      try {
        expect(portOwnerPids(fake.port)).toContain(process.pid);
      } finally {
        fake.stop();
      }
    }, SUBPROCESS_TEST_TIMEOUT_MS);
  });

  describe("transcribeViaServer", () => {
    it("scales a full-WAV timeout from audio duration and recent host RTF", () => {
      const chunk = makePcm16Wav(30);
      const fullRecording = makePcm16Wav(164.78);

      expect(inferenceTimeoutMsForWav(chunk, [0.1])).toBe(8_000);
      expect(inferenceTimeoutMsForWav(fullRecording, [0.1])).toBe(
        41_195,
      );
      expect(inferenceTimeoutMsForWav(fullRecording, [0.01])).toBe(
        41_195,
      );
      expect(inferenceTimeoutMsForWav(fullRecording, [0.4])).toBe(120_000);
    });

    it("asks for plain json, and no segments, when nothing opts in", async () => {
      // Without an onSegments callback (outro gate off) the request is
      // byte-for-byte the shipped one.
      const originalFetch = globalThis.fetch;
      let inferenceForm: FormData | undefined;

      // @ts-ignore - test double
      globalThis.fetch = async (
        _url: string | URL | Request,
        init?: RequestInit,
      ) => {
        inferenceForm = init?.body as FormData;
        return new Response(JSON.stringify({ text: "hello" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };

      try {
        await transcribeViaServer(new Uint8Array([1, 2]), 5555);
        expect(inferenceForm?.get("response_format")).toBe("json");
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("asks for verbose_json and reports segments when opted in", async () => {
      const originalFetch = globalThis.fetch;
      let inferenceForm: FormData | undefined;
      const seen: TranscriptSegment[][] = [];

      // @ts-ignore - test double
      globalThis.fetch = async (
        _url: string | URL | Request,
        init?: RequestInit,
      ) => {
        inferenceForm = init?.body as FormData;
        return new Response(
          JSON.stringify({
            text: "hello there",
            segments: [
              { text: " hello", start: 0, end: 1.5 },
              { text: " there", start: 2.5, end: 3 },
              { text: " bad", start: "x", end: 4 },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      };

      try {
        const text = await transcribeViaServer(new Uint8Array([1, 2]), 5555, {
          onSegments: (segments) => seen.push(segments),
        });
        expect(text).toBe("hello there");
        expect(inferenceForm?.get("response_format")).toBe("verbose_json");
        // The malformed third entry is dropped, not thrown on.
        expect(seen[0]).toEqual([
          { text: " hello", startS: 0, endS: 1.5 },
          { text: " there", startS: 2.5, endS: 3 },
        ]);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("reports no segments when the server omits them", async () => {
      const originalFetch = globalThis.fetch;
      const seen: TranscriptSegment[][] = [];

      // @ts-ignore - test double
      globalThis.fetch = async () =>
        new Response(JSON.stringify({ text: "hello" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });

      try {
        await transcribeViaServer(new Uint8Array([1, 2]), 5555, {
          onSegments: (segments) => seen.push(segments),
        });
        expect(seen[0]).toEqual([]);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("sends language and prompt fields to whisper-server inference", async () => {
      const originalFetch = globalThis.fetch;
      let inferenceForm: FormData | undefined;

      // @ts-ignore - test double
      globalThis.fetch = async (
        _url: string | URL | Request,
        init?: RequestInit,
      ) => {
        inferenceForm = init?.body as FormData;
        return new Response(JSON.stringify({ text: "שלום" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };

      try {
        const text = await transcribeViaServer(new Uint8Array([1, 2]), 5555, {
          language: "he",
          prompt: "פוש ברנץ Pull Request",
        });

        expect(text).toBe("שלום");
        expect(inferenceForm?.get("language")).toBe("he");
        expect(inferenceForm?.get("prompt")).toBe("פוש ברנץ Pull Request");
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("normalizes timestamped-mode segment newlines from whisper-server JSON", async () => {
      const originalFetch = globalThis.fetch;

      // @ts-ignore - test double
      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({
            text: " first segment\n second segment\n\n third segment\n",
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );

      try {
        const text = await transcribeViaServer(new Uint8Array([1, 2]), 5555);

        expect(text).toBe("first segment second segment third segment");
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("throws when whisper-server returns a JSON error payload with HTTP 200", async () => {
      const originalFetch = globalThis.fetch;

      // @ts-ignore - test double
      globalThis.fetch = async () =>
        new Response(JSON.stringify({ error: "FFmpeg conversion failed." }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });

      try {
        await expect(
          transcribeViaServer(new Uint8Array([1, 2]), 5555),
        ).rejects.toThrow("FFmpeg conversion failed");
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("retries once after an inference transport failure", async () => {
      const originalFetch = globalThis.fetch;
      let attempts = 0;
      let serverHealthy = false;

      // @ts-ignore - test double
      globalThis.fetch = async (url: string | URL | Request) => {
        if (String(url).endsWith("/health")) throw new Error("use test hook");

        attempts++;
        if (attempts === 1) {
          throw new Error("connection reset");
        }
        return new Response(JSON.stringify({ text: "after restart" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };

      try {
        __setWhisperServerTestHooksForTests({
          findServerBinary: () => "/tmp/whisper-server",
          findModel: () => "/tmp/ggml-large-v3-turbo.bin",
          spawn: () => {
            serverHealthy = true;
            return {
              pid: 124,
              stderr: null,
              kill: () => {},
            };
          },
          isServerHealthy: async () => serverHealthy,
          sleep: async () => {},
          startupTimeoutMs: 25,
        });
        __resetWhisperServerStateForTests({
          proc: {
            kill: () => {
              serverHealthy = false;
            },
          } as any,
          port: 5555,
          pid: 123,
        });
        const text = await transcribeViaServer(new Uint8Array([1, 2]), 5555);

        expect(text).toBe("after restart");
        expect(attempts).toBe(2);
      } finally {
        globalThis.fetch = originalFetch;
        __setWhisperServerTestHooksForTests({});
        __resetWhisperServerStateForTests(null);
      }
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    it("does not retire a healthy server when an advisory inference times out", async () => {
      const originalFetch = globalThis.fetch;
      let attempts = 0;
      let kills = 0;

      // @ts-ignore - test double
      globalThis.fetch = async (
        _url: string | URL | Request,
        init?: RequestInit,
      ) => {
        attempts++;
        return await new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) {
            reject(new Error("missing abort signal"));
            return;
          }
          signal.addEventListener(
            "abort",
            () => reject(signal.reason),
            { once: true },
          );
        });
      };

      try {
        __setWhisperServerTestHooksForTests({
          inferenceTimeoutMs: () => 10,
        });
        __resetWhisperServerStateForTests({
          proc: {
            kill: () => {
              kills++;
            },
          },
          port: 5555,
          pid: 123,
        });

        const startedAt = Date.now();
        await expect(
          transcribeViaServer(new Uint8Array([1, 2]), 5555, {
            preserveServerOnTimeout: true,
          }),
        ).rejects.toThrow("inference timeout");
        expect(Date.now() - startedAt).toBeLessThan(250);
        expect(attempts).toBe(1);
        expect(kills).toBe(0);
      } finally {
        globalThis.fetch = originalFetch;
        __setWhisperServerTestHooksForTests({});
        __resetWhisperServerStateForTests(null);
      }
    });

    it("restarts and retries after a primary inference timeout", async () => {
      const originalFetch = globalThis.fetch;
      let attempts = 0;
      let kills = 0;
      let launches = 0;
      let serverHealthy = false;

      // @ts-ignore - test double
      globalThis.fetch = async (
        _url: string | URL | Request,
        init?: RequestInit,
      ) => {
        attempts++;
        if (attempts === 1) {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(init.signal?.reason),
              { once: true },
            );
          });
        }
        return new Response(JSON.stringify({ text: "after timeout restart" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };

      try {
        __setWhisperServerTestHooksForTests({
          inferenceTimeoutMs: () => 10,
          findServerBinary: () => "/tmp/whisper-server",
          findModel: () => "/tmp/ggml-large-v3-turbo.bin",
          spawn: () => {
            launches++;
            serverHealthy = true;
            return { pid: 124, stderr: null, kill: () => {} };
          },
          isServerHealthy: async () => serverHealthy,
          sleep: async () => {},
          startupTimeoutMs: 25,
        });
        __resetWhisperServerStateForTests({
          proc: {
            kill: () => {
              kills++;
              serverHealthy = false;
            },
          },
          port: 5555,
          pid: 123,
        });

        await expect(
          transcribeViaServer(new Uint8Array([1, 2]), 5555),
        ).resolves.toBe("after timeout restart");
        expect(attempts).toBe(2);
        expect(kills).toBe(1);
        expect(launches).toBe(1);
      } finally {
        globalThis.fetch = originalFetch;
        __setWhisperServerTestHooksForTests({});
        __resetWhisperServerStateForTests(null);
      }
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    it("does not retry a timed-out adopted server that is still healthy", async () => {
      // An adopted occupant keeps running the aborted decode: we never kill
      // it, so a retry re-adopts the same busy process and only burns a
      // second full timeout before the whisper-cli fallback.
      const originalFetch = globalThis.fetch;
      let attempts = 0;
      let launches = 0;

      // @ts-ignore - test double
      globalThis.fetch = async (
        _url: string | URL | Request,
        init?: RequestInit,
      ) => {
        attempts++;
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason),
            { once: true },
          );
        });
      };

      try {
        __setWhisperServerTestHooksForTests({
          inferenceTimeoutMs: () => 10,
          findServerBinary: () => "/tmp/whisper-server",
          findModel: () => "/tmp/ggml-large-v3-turbo.bin",
          spawn: () => {
            launches++;
            return { pid: 124, stderr: null, kill: () => {} };
          },
          isServerHealthy: async () => true,
          sleep: async () => {},
          startupTimeoutMs: 25,
        });
        __resetWhisperServerStateForTests({
          proc: null,
          port: 5555,
          pid: 123,
          adopted: true,
        });

        await expect(
          transcribeViaServer(new Uint8Array([1, 2]), 5555),
        ).rejects.toThrow("inference timeout");
        expect(attempts).toBe(1);
        expect(launches).toBe(0);
      } finally {
        globalThis.fetch = originalFetch;
        __setWhisperServerTestHooksForTests({});
        __resetWhisperServerStateForTests(null);
      }
    });

    it("does not retry a timed-out adopted server reached through the default port", async () => {
      // No explicit port: ensureServer resolves the default, finds the adopted
      // server on it, and that is the port that timed out — no retry.
      const originalFetch = globalThis.fetch;
      const defaultPort =
        parseInt(process.env.QA_VOICE_WHISPER_SERVER_PORT || "", 10) || 8178;
      const attemptedUrls: string[] = [];

      // @ts-ignore - test double
      globalThis.fetch = async (
        url: string | URL | Request,
        init?: RequestInit,
      ) => {
        attemptedUrls.push(String(url));
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason),
            { once: true },
          );
        });
      };

      try {
        __setWhisperServerTestHooksForTests({
          inferenceTimeoutMs: () => 10,
          findServerBinary: () => "/tmp/whisper-server",
          findModel: () => "/tmp/ggml-large-v3-turbo.bin",
          spawn: () => ({ pid: 124, stderr: null, kill: () => {} }),
          isServerHealthy: async () => true,
          sleep: async () => {},
          startupTimeoutMs: 25,
        });
        __resetWhisperServerStateForTests({
          proc: null,
          port: defaultPort,
          pid: 123,
          adopted: true,
        });

        await expect(
          transcribeViaServer(new Uint8Array([1, 2])),
        ).rejects.toThrow("inference timeout");
        expect(attemptedUrls).toEqual([
          `http://127.0.0.1:${defaultPort}/inference`,
        ]);
      } finally {
        globalThis.fetch = originalFetch;
        __setWhisperServerTestHooksForTests({});
        __resetWhisperServerStateForTests(null);
      }
    });

    it("still retries a timeout on an explicit port that is not the adopted server", async () => {
      // The adopted-server skip is about that one busy process. An explicit
      // port (isolated and corpus runs pass one) is a different server, and a
      // timeout there keeps the ordinary retry even while another is adopted.
      const originalFetch = globalThis.fetch;
      const attemptedUrls: string[] = [];
      let healthy = false;

      // @ts-ignore - test double
      globalThis.fetch = async (
        url: string | URL | Request,
        init?: RequestInit,
      ) => {
        attemptedUrls.push(String(url));
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason),
            { once: true },
          );
        });
      };

      try {
        __setWhisperServerTestHooksForTests({
          inferenceTimeoutMs: () => 10,
          findServerBinary: () => "/tmp/whisper-server",
          findModel: () => "/tmp/ggml-large-v3-turbo.bin",
          spawn: () => { healthy = true; return { pid: 124, stderr: null, kill: () => {} }; },
          isServerHealthy: async () => healthy,
          sleep: async () => {},
          startupTimeoutMs: 25,
        });
        __resetWhisperServerStateForTests({
          proc: null,
          port: 5555,
          pid: 123,
          adopted: true,
        });

        await expect(
          transcribeViaServer(new Uint8Array([1, 2]), 6666),
        ).rejects.toThrow("inference timeout");
        expect(attemptedUrls).toEqual([
          "http://127.0.0.1:6666/inference",
          "http://127.0.0.1:6666/inference",
        ]);
      } finally {
        globalThis.fetch = originalFetch;
        __setWhisperServerTestHooksForTests({});
        __resetWhisperServerStateForTests(null);
      }
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    it("caps an advisory witness below the overall voice_ask return budget", async () => {
      const originalFetch = globalThis.fetch;

      // @ts-ignore - test double
      globalThis.fetch = async (
        _url: string | URL | Request,
        init?: RequestInit,
      ) =>
        await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason),
            { once: true },
          );
        });

      try {
        const startedAt = Date.now();
        await expect(
          transcribeViaServer(makePcm16Wav(164.78), 5555, {
            timeoutCeilingMs: 10,
            preserveServerOnTimeout: true,
          }),
        ).rejects.toThrow("inference timeout after 10ms");
        expect(Date.now() - startedAt).toBeLessThan(250);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("waits for an unhealthy managed process to exit before retrying inference", async () => {
      const originalFetch = globalThis.fetch;
      let attempts = 0;
      let exited = false;
      let serverHealthy = false;
      let resolveExit: (code: number) => void = () => {};

      // @ts-ignore - test double
      globalThis.fetch = async (url: string | URL | Request) => {
        if (String(url).endsWith("/health")) throw new Error("use test hook");

        attempts++;
        if (attempts === 1) {
          throw new Error("connection reset");
        }

        expect(exited).toBe(true);
        return new Response(JSON.stringify({ text: "after clean restart" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };

      try {
        __setWhisperServerTestHooksForTests({
          findServerBinary: () => "/tmp/whisper-server",
          findModel: () => "/tmp/ggml-large-v3-turbo.bin",
          spawn: () => {
            expect(exited).toBe(true);
            serverHealthy = true;
            return {
              pid: 124,
              stderr: null,
              kill: () => {},
            };
          },
          isServerHealthy: async () => serverHealthy,
          sleep: async () => {},
          startupTimeoutMs: 25,
        });
        __resetWhisperServerStateForTests({
          proc: {
            kill: () => {
              setTimeout(() => resolveExit(0), 0);
            },
            exited: new Promise<number>((resolve) => {
              resolveExit = resolve;
            }).then((code) => {
              exited = true;
              serverHealthy = false;
              return code;
            }),
          } as any,
          port: 5555,
          pid: 123,
        });
        const text = await transcribeViaServer(new Uint8Array([1, 2]), 5555);

        expect(text).toBe("after clean restart");
        expect(attempts).toBe(2);
      } finally {
        globalThis.fetch = originalFetch;
        __setWhisperServerTestHooksForTests({});
        __resetWhisperServerStateForTests(null);
      }
    }, SUBPROCESS_TEST_TIMEOUT_MS);
  });
});
