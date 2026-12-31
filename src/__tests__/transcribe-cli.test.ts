import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runTranscribeCli, TRANSCRIPT_FORMAT } from "../cli/transcribe";
import { finalizeTranscriptionTextForSurface } from "../input";
import { processingEnv } from "../processing-settings";
import { getBackend, resetBackendCache, type STTBackend } from "../stt";
import { ParakeetServer, parakeetServer } from "../parakeet-server";
import { parakeetWavInfo } from "../parakeet-backend";
import { createMcpDaemon } from "../mcp-daemon";
import { createSpeechControl } from "../speech-control";
import { finishBarCapture, runBarCapture } from "../recording-jobs";
import { reserveStandardVoiceOperation } from "../voice-operation-reservation";
import { FileTranscriptionError } from "../file-transcription-protocol";
import { isDaemonFilePath, sweepFileTranscriptionSnapshots, transcribeFileInDaemon } from "../file-transcription";
import { getStateDir } from "../paths";
import { presenceDeps } from "../presence-daemon";
import { PresenceResidency } from "../presence-residency";
import { hasWavAudio, prepareSpeechAiff, speechFixtureAvailable } from "./setup/speech-fixture";
import { withChildFixtureEnv } from "./setup/child-env";
import { testSocket, testTmp } from "./setup/test-tmp";

// Invented speech only; never a real recording or archive file.
const SPOKEN = "The harbor lights came on just after the ferry left.";
// What the fake decoder "hears": raw decoder text that dictation's finalize rewrites.
const RAW_DECODE = "um the harbor lights came on just after the ferry left";

const dir = testTmp("transcribe-cli");
mkdirSync(dir, { recursive: true });
const aiff = join(dir, "spoken.aiff");
const wav = join(dir, "spoken.wav");
const wideWav = join(dir, "spoken-44k.wav");

function prepareFixtures(): string | null {
  const failure = prepareSpeechAiff(aiff, SPOKEN);
  if (failure) return failure;
  for (const [out, rate] of [[wav, "16000"], [wideWav, "44100"]] as const) {
    const result = Bun.spawnSync(["sox", aiff, "-r", rate, "-c", "1", "-b", "16", out], { env: process.env });
    if (result.exitCode !== 0) return `sox exited ${result.exitCode}: ${result.stderr.toString().trim()}`;
  }
  return hasWavAudio(wav) ? null : "converted WAV has no audio";
}
const speechReady = speechFixtureAvailable("transcribe-cli", prepareFixtures());
const speechTest = speechReady ? test : test.skip;

function capture() {
  const out: string[] = [], err: string[] = [];
  let shutdowns = 0;
  return {
    out, err,
    get shutdowns() { return shutdowns; },
    deps: (backend: STTBackend) => ({
      stdout: (s: string) => { out.push(s); },
      stderr: (s: string) => { err.push(s); },
      getBackend: async () => backend,
      shutdown: async () => { shutdowns++; },
    }),
  };
}

function fakeBackend(text: string, seen: { path?: string; lang?: string }): STTBackend {
  return {
    name: "whisper.cpp",
    isAvailable: async () => true,
    transcribe: async (path, options) => {
      seen.path = path;
      seen.lang = options?.languageMode;
      return { text, backend: "whisper.cpp", durationMs: 1 };
    },
  };
}

function spawnChild(command: string[], extraEnv: Record<string, string> = {}) {
  return withChildFixtureEnv(extraEnv, () => Bun.spawn(command, {
    env: { ...process.env, ...extraEnv }, stdout: "pipe", stderr: "pipe",
  }));
}

async function collect(child: ReturnType<typeof spawnChild>) {
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stdout, stderr };
}

function runWrapper(args: string[], extraEnv: Record<string, string> = {}) {
  return collect(spawnChild(["bash", "src/cli/voicelayer.sh", "transcribe", ...args], extraEnv));
}

describe("voicelayer transcribe", () => {
  test("macOS file policy keeps protected or nonlocal locations in the CLI", async () => {
    const home = join(dir, "fixture-home");
    for (const directory of ["Desktop", "documents", "Downloads", "Library/Mobile Documents", "Pictures", ".Trash"]) {
      expect(await isDaemonFilePath(join(home, directory, "take.wav"), "darwin", home)).toBe(false);
    }
    expect(await isDaemonFilePath("/Volumes/archive/take.wav", "darwin", home)).toBe(false);
    expect(await isDaemonFilePath(join(home, ".config/audio-dashboard/work/take.wav"), "darwin", home)).toBe(true);
  });

  test("the daemon rejects an oversized regular file with a typed refusal", async () => {
    const path = join(dir, "oversized.wav");
    writeFileSync(path, "");
    truncateSync(path, 600 * 32_000 + 65_537);
    await expect(transcribeFileInDaemon({ path })).rejects.toMatchObject({ fileRefusal: "file-too-long" });
  });
  test("startup sweeps only stale daemon WAV snapshots", async () => {
    const root = getStateDir();
    mkdirSync(root, { recursive: true });
    const orphan = mkdtempSync(join(root, "file-stt-"));
    const mixed = mkdtempSync(join(root, "file-stt-"));
    const linkedFile = mkdtempSync(join(root, "file-stt-"));
    const outside = join(dir, "outside-sweep");
    const similar = join(root, "file-stt-keep-this");
    for (const directory of [outside, similar]) mkdirSync(directory);
    for (const directory of [orphan, mixed, outside, similar]) writeFileSync(join(directory, "audio.wav"), "fixture");
    writeFileSync(join(mixed, "keep.txt"), "unrelated");
    symlinkSync(outside, join(root, "file-stt-LINKED"));
    symlinkSync(join(outside, "audio.wav"), join(linkedFile, "audio.wav"));

    await sweepFileTranscriptionSnapshots();
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(join(mixed, "audio.wav"))).toBe(false);
    expect(existsSync(join(mixed, "keep.txt"))).toBe(true);
    expect(existsSync(join(root, "file-stt-LINKED", "audio.wav"))).toBe(true);
    expect(existsSync(join(linkedFile, "audio.wav"))).toBe(true);
    expect(existsSync(join(similar, "audio.wav"))).toBe(true);
  });

  test("the installed wrapper routes the command and documents the format", async () => {
    const help = await runWrapper(["--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("voicelayer transcribe <file.wav>");
    expect(help.stdout).toContain(TRANSCRIPT_FORMAT);
    expect(help.stdout).toContain("3 on an empty result");
  }, 30_000);

  test("a missing file exits nonzero and prints nothing on stdout", async () => {
    const missing = await runWrapper([join(dir, "no-such.wav"), "--json"]);
    expect(missing.code).toBe(1);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toContain("file not found");
  }, 30_000);

  speechTest("a backend failure through the real wrapper exits nonzero with no partial JSON", async () => {
    // The preload points the model at a missing file; the dictation selector refuses it.
    const failed = await runWrapper([wav, "--json"], { QA_VOICE_STT_BACKEND: "whisper", QA_VOICE_WISPR_KEY: "" });
    expect(failed.code).toBe(1);
    expect(failed.stdout).toBe("");
    expect(failed.stderr).toContain("Whisper model is missing");
    expect(failed.stderr).toContain("VoiceBar daemon is unavailable; decoding locally.");
    expect(failed.stderr).not.toContain("VoiceBar daemon does not support");
  }, 30_000);

  speechTest("a definitive old-daemon rejection uses the same local backend path", async () => {
    const socketPath = testSocket("ft-old.sock");
    const secretPath = join(dir, "old-daemon.secret");
    writeFileSync(secretPath, "test-token", { mode: 0o600 });
    const daemon = await createMcpDaemon({
      socketPath,
      speechControl: async () => { throw new Error("Invalid speech command"); },
    });
    try {
      const result = await runWrapper([wav, "--json"], {
        VOICELAYER_MCP_SOCKET_PATH: socketPath, VOICELAYER_DAEMON_SECRET_PATH: secretPath,
        HOME: join(dir, "overridden-home"),
        QA_VOICE_STT_BACKEND: "whisper",
      });
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("VoiceBar daemon does not support file transcription; decoding locally.");
      expect(result.stderr).toContain("Whisper model is missing");
    } finally { daemon.stop(); }
  }, 30_000);

  speechTest("--json gives the dictation text of the file in voicelayer-transcript/1", async () => {
    const expected = await finalizeTranscriptionTextForSurface(RAW_DECODE, "dictation", processingEnv());
    // The proof needs a finalize that changes the decode, or raw passthrough would pass too.
    expect(expected.trim()).not.toBe(RAW_DECODE);
    const saved = process.env.QA_VOICE_WHISPER_LANG;
    const seen: { path?: string; lang?: string } = {};
    const io = capture();
    expect(await runTranscribeCli([wav, "--language", "he", "--json"], io.deps(fakeBackend(RAW_DECODE, seen)))).toBe(0);
    expect(process.env.QA_VOICE_WHISPER_LANG).toBe(saved);
    expect(seen).toEqual({ path: wav, lang: "hebrew" });
    expect(io.out.length).toBe(1);
    const parsed = JSON.parse(io.out[0]!);
    expect(parsed).toEqual({ format: TRANSCRIPT_FORMAT, text: expected, backend: "whisper.cpp", model: expect.any(String), language: "he" });
    expect(parsed.model.length > 0).toBe(true);
    expect(io.shutdowns).toBe(1);
  }, 30_000);

  speechTest("the real CLI loads parked Parakeet, preserves presence, and uses the daemon's dictionary", async () => {
    const socketPath = testSocket("ft.sock");
    const secretPath = join(dir, "daemon.secret");
    const vocabularyPath = join(dir, "daemon-vocabulary.json");
    writeFileSync(secretPath, "test-token", { mode: 0o600 });
    writeFileSync(vocabularyPath, JSON.stringify({ entries: [{ canonical: "Beacon Lamps", variants: ["harbor lights"] }] }));
    const settings = {
      QA_VOICE_STT_BACKEND: "parakeet",
      QA_VOICE_WHISPER_LANG: "en",
      QA_VOICE_STT_POLISH: "off",
      QA_VOICE_STT_VOCABULARY_PATH: vocabularyPath,
    };
    const saved = new Map(Object.keys(settings).map(key => [key, process.env[key]]));
    Object.assign(process.env, settings);
    resetBackendCache();
    const workerScript = join(dir, "file-parakeet.mjs");
    const { frames } = parakeetWavInfo(readFileSync(wav));
    writeFileSync(workerScript, `
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  const reply = request.op === "health"
    ? { ready: true, protocol: 1, pid: process.pid }
    : { text: ${JSON.stringify(RAW_DECODE)}, complete: true, covered_frames: ${frames}, input_frames: ${frames},
        sample_rate: 16000, last_token_end_s: ${frames / 16000}, inference_s: 0, language: null };
  console.log(JSON.stringify({ id: request.id, ok: true, ...reply }));
}
`);
    const worker = new ParakeetServer({ command: [process.execPath, workerScript], startupMs: 3000 });
    const park = new PresenceResidency({
      ...presenceDeps, hidIdleSeconds: () => 3600, awaySeconds: () => 1800, now: () => Date.now() + 3_600_000,
      anyResident: () => worker.pid !== null, cloneActivityUnknown: () => false,
      park: async () => { await worker.unload(); return true; }, warm: async () => { throw new Error("Unexpected presence return"); },
      log: () => {},
    });
    const awayClock = presenceDeps.lastVoiceActivityMs();
    const prepare = spyOn(parakeetServer, "prepareFile").mockImplementation(async () => {});
    let readyAt: number;
    prepare.mockImplementationOnce(async signal => {
      expect(worker.pid).toBeNull();
      expect(await park.tick()).toBe("busy");
      expect(presenceDeps.lastVoiceActivityMs()).toBe(awayClock);
      await worker.prepareFile(signal);
      readyAt = performance.now();
    });
    const native = spyOn(parakeetServer, "transcribe").mockImplementation(async path => {
      const bytes = readFileSync(path);
      expect(bytes).toEqual(readFileSync(wav));
      const { frames } = parakeetWavInfo(bytes);
      return { text: RAW_DECODE, complete: true, covered_frames: frames, input_frames: frames,
        sample_rate: 16000, last_token_end_s: frames / 16000, inference_s: 0, language: null };
    });
    native.mockImplementationOnce(async (path, budget) => {
      expect(budget?.deadline).toBeGreaterThanOrEqual(readyAt + 7500);
      expect(worker.pid).not.toBeNull();
      expect(readFileSync(path)).toEqual(readFileSync(wav));
      return worker.transcribe(path, budget);
    });
    const control = createSpeechControl("test-token", () => { throw new Error("unexpected voice command"); });
    const busy = Promise.withResolvers<void>();
    const daemon = await createMcpDaemon({ socketPath, speechControl: async (...args) => {
      try { return await control(...args); }
      catch (error) {
        if (error instanceof FileTranscriptionError && error.fileRefusal === "busy") busy.resolve();
        throw error;
      }
    } });
    try {
      expect(park.bootAway()).toBe(true);
      const expected = await finalizeTranscriptionTextForSurface(RAW_DECODE, "dictation", processingEnv());
      expect(expected).toContain("Beacon Lamps");
      // A local decode in this CLI process would fail instead of using the daemon's selection.
      const cli = { VOICELAYER_MCP_SOCKET_PATH: socketPath, VOICELAYER_DAEMON_SECRET_PATH: secretPath, QA_VOICE_STT_BACKEND: "whisper" };
      const result = await runWrapper([wav, "--language", "auto", "--json"], cli);
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ text: expected, backend: "parakeet-resident", language: "auto" });
      expect(native).toHaveBeenCalledTimes(1);
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(presenceDeps.lastVoiceActivityMs()).toBe(awayClock);
      expect(await park.tick()).toBe("parked");
      expect(worker.pid).toBeNull();
      expect(process.env.QA_VOICE_WHISPER_LANG).toBe("en");

      const defaultLanguage = await runWrapper([wav, "--json"], cli);
      expect(defaultLanguage.code).toBe(0);
      expect(JSON.parse(defaultLanguage.stdout).language).toBe("en");
      expect(native).toHaveBeenCalledTimes(2);

      const wrongSecretPath = join(dir, "wrong.secret");
      writeFileSync(wrongSecretPath, "wrong-token", { mode: 0o600 });
      const rejected = await runWrapper([wav, "--json"], { ...cli, VOICELAYER_DAEMON_SECRET_PATH: wrongSecretPath });
      expect(rejected.code).toBe(1);
      expect(rejected.stderr).toContain("Unauthorized speech control");
      expect(rejected.stdout).toBe("");
      expect(native).toHaveBeenCalledTimes(2);

      // Hold the actual daemon file request at the provider boundary so the
      // F5 and Ask admission checks cannot accidentally run after it finishes.
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      native.mockImplementationOnce(async (path, background) => {
        const { frames } = parakeetWavInfo(readFileSync(path));
        expect(background?.deadline).toBeGreaterThan(performance.now());
        expect(background!.deadline - performance.now()).toBeLessThanOrEqual(7500);
        entered.resolve();
        await release.promise;
        return { text: RAW_DECODE, complete: true, covered_frames: frames, input_frames: frames,
          sample_rate: 16000, last_token_end_s: frames / 16000, inference_s: 0, language: null };
      });
      const first = runWrapper([wav, "--json"], cli);
      let concurrent: ReturnType<typeof runWrapper> | undefined;
      try {
        await Promise.race([entered.promise, first.then(result => { throw new Error(`CLI exited before decoding: ${result.stderr}`); })]);
        concurrent = runWrapper([wav, "--json"], cli);
        await Promise.race([busy.promise, concurrent.then(() => { throw new Error("Concurrent file exited instead of waiting"); })]);
        const liveQueued = Promise.withResolvers<void>();
        const backend = await getBackend();
        const live = runBarCapture("test-f5-during-file", () => finishBarCapture(Promise.resolve(), wav, async () => {
          const decode = backend.transcribe(wav);
          liveQueued.resolve();
          return (await decode).backend;
        }), { expectsAck: false });
        await Promise.race([liveQueued.promise, live.then(() => { throw new Error("Capture ended before entering the recognizer"); })]);
        expect(native).toHaveBeenCalledTimes(3);
        const releasedAt = performance.now();
        release.resolve();
        expect(await live).toBe("parakeet-resident");
        expect(performance.now() - releasedAt).toBeLessThan(1500);
        expect((await first).code).toBe(0);
        expect((await concurrent).code).toBe(0);

        // A speech reservation by itself doesn't own the recorder.
        const speech = reserveStandardVoiceOperation();
        try {
          expect(speech).not.toBeNull();
          expect((await runWrapper([wav, "--json"], cli)).code).toBe(0);
        } finally { speech?.release(); }

        const unload = spyOn(parakeetServer, "unload").mockImplementation(async () => {
          throw new Error("unexpected unload");
        });
        try {
          native.mockImplementationOnce(async () => { throw new Error("fixture could not decode"); });
          const failure = await runWrapper([wav, "--json"], cli);
          expect(failure.code).toBe(1); // Local Whisper model is deliberately absent.
          expect(failure.stderr).toContain("Resident Parakeet could not transcribe the file; decoding locally.");
          expect(failure.stderr).toContain("Whisper model is missing");
          expect(unload).not.toHaveBeenCalled();
        } finally { unload.mockRestore(); }
      } finally { release.resolve(); await first; await concurrent; }
    } finally {
      daemon.stop();
      native.mockRestore();
      prepare.mockRestore();
      await worker.shutdown();
      resetBackendCache();
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }, 30_000);

  speechTest("without --json only the text is printed", async () => {
    const expected = await finalizeTranscriptionTextForSurface(RAW_DECODE, "dictation", processingEnv());
    const io = capture();
    expect(await runTranscribeCli([wav], io.deps(fakeBackend(RAW_DECODE, {})))).toBe(0);
    expect(io.out).toEqual([`${expected}\n`]);
  }, 30_000);

  speechTest("an empty result exits 3, prints nothing on stdout and still stops owned sidecars", async () => {
    const io = capture();
    expect(await runTranscribeCli([wav, "--json"], io.deps(fakeBackend("  ", {})))).toBe(3);
    expect(io.out).toEqual([]);
    expect(io.err.join("")).toContain("empty result");
    expect(io.shutdowns).toBe(1);
  }, 30_000);

  speechTest("a result the gates emptied is an empty result (3), not a failure", async () => {
    const gated: STTBackend = {
      name: "whisper.cpp",
      isAvailable: async () => true,
      transcribe: async () => ({ text: "", backend: "whisper.cpp+outro", durationMs: 1,
        attemptEvidence: { status: "EMPTY_RESPONSE", gateRemoval: { gate: "closing-caption", removedSpans: 1, rawCharacters: 10 } } }),
    };
    const io = capture();
    expect(await runTranscribeCli([wav, "--json"], io.deps(gated))).toBe(3);
    expect(io.out).toEqual([]);
  }, 30_000);

  speechTest("a backend that throws is a real failure (1), distinct from empty", async () => {
    const broken: STTBackend = {
      name: "whisper.cpp",
      isAvailable: async () => true,
      transcribe: async () => { throw new Error("decoder crashed"); },
    };
    const io = capture();
    expect(await runTranscribeCli([wav, "--json"], io.deps(broken))).toBe(1);
    expect(io.out).toEqual([]);
    expect(io.err.join("")).toContain("decoder crashed");
    expect(io.shutdowns).toBe(1);
  }, 30_000);

  speechTest("audio the dictation path does not record is refused before any decode", async () => {
    const seen: { path?: string } = {};
    const io = capture();
    expect(await runTranscribeCli([wideWav, "--json"], io.deps(fakeBackend(RAW_DECODE, seen)))).toBe(1);
    expect(seen.path).toBeUndefined();
    expect(io.err.join("")).toContain("need 16 kHz mono 16-bit PCM");
  }, 30_000);

  test("bad arguments exit 2", async () => {
    for (const args of [[], ["a.wav", "b.wav"], ["a.wav", "--language", "fr"], ["a.wav", "--oops"]]) {
      const io = capture();
      expect(await runTranscribeCli(args, io.deps(fakeBackend(RAW_DECODE, {})))).toBe(2);
      expect(io.out).toEqual([]);
    }
  });
});

for (const mode of ["disconnect", "timeout", "busy-timeout", "SIGINT", "SIGTERM"] as const) {
  speechTest(`daemon file request ${mode} settles with no partial JSON or replay`, async () => {
    const root = join(dir, mode);
    mkdirSync(root, { recursive: true });
    const label = mode === "disconnect" ? "disc" : mode === "busy-timeout" ? "busy" : mode.toLowerCase();
    const socket = testSocket(`ft-${label}.sock`);
    const path = join(root, "secret");
    const seen = join(root, "requests");
    writeFileSync(path, "test-token", { mode: 0o600 });
    const daemonFixture = join(root, "daemon.ts");
    const cliFixture = join(root, "cli.ts");
    writeFileSync(daemonFixture, `
import { createMcpDaemon } from ${JSON.stringify(join(import.meta.dir, "../mcp-daemon.ts"))};
import { FileTranscriptionError } from ${JSON.stringify(join(import.meta.dir, "../file-transcription-protocol.ts"))};
import { appendFileSync, existsSync, renameSync } from "node:fs";
const seen = ${JSON.stringify(seen)};
await createMcpDaemon({ socketPath: ${JSON.stringify(socket)}, speechControl: async () => {
  if (existsSync(seen)) appendFileSync(seen, ".");
  else {
    appendFileSync(seen + ".pending", ".");
    renameSync(seen + ".pending", seen);
  }
  if (${mode === "busy-timeout"}) throw new FileTranscriptionError("busy");
  await new Promise(() => {});
  throw new Error("unreachable");
}});
`);
    writeFileSync(cliFixture, `
import { runTranscribeCli } from ${JSON.stringify(join(import.meta.dir, "../cli/transcribe.ts"))};
process.exit(await runTranscribeCli(process.argv.slice(2), { daemonTimeoutMs: ${mode.endsWith("timeout") ? 1500 : 6000} }));
`);
    const fixtureEnv = { VOICELAYER_MCP_SOCKET_PATH: socket, VOICELAYER_DAEMON_SECRET_PATH: path, QA_VOICE_STT_BACKEND: "whisper" };
    const daemon = spawnChild([process.execPath, daemonFixture], fixtureEnv);
    let cli: ReturnType<typeof spawnChild> | undefined;
    try {
      const start = performance.now();
      while (!existsSync(socket) && daemon.exitCode === null && performance.now() - start < 3000) await Bun.sleep(10);
      expect(existsSync(socket)).toBe(true);
      cli = spawnChild([process.execPath, cliFixture, wav, "--json"], fixtureEnv);
      const requestStart = performance.now();
      while (!existsSync(seen) && cli.exitCode === null && performance.now() - requestStart < 3000) await Bun.sleep(10);
      expect(existsSync(seen)).toBe(true);
      if (mode === "disconnect") daemon.kill("SIGKILL");
      if (mode === "SIGINT" || mode === "SIGTERM") cli.kill(mode);
      const result = await collect(cli);
      expect(result.code).toBe(mode === "SIGINT" ? 130 : mode === "SIGTERM" ? 143 : 1);
      expect(result.stdout).toBe("");
      expect(result.stderr).not.toContain("decoding locally");
      if (mode === "disconnect") expect(result.stderr).toMatch(/daemon closed|ECONNRESET/i);
      if (mode === "timeout") expect(result.stderr).toContain("Daemon file transcription timed out");
      if (mode === "busy-timeout") expect(result.stderr).toContain("still busy");
      const requests = readFileSync(seen, "utf8").length;
      if (mode === "busy-timeout") expect(requests).toBeGreaterThan(1);
      else expect(requests).toBe(1);
    } finally {
      if (cli?.exitCode === null) cli.kill("SIGKILL");
      if (daemon.exitCode === null) daemon.kill("SIGKILL");
      await Promise.all([daemon.exited, cli?.exited]);
    }
  }, 12_000);
}

// Signal proof uses a synthetic PCM file and a slow injected decoder, no microphone.
for (const [signal, exitCode] of [["SIGTERM", 143], ["SIGINT", 130]] as const) {
  for (const outcome of ["pending", "late", "cleanup-timeout"]) {
  if (signal === "SIGINT" && outcome === "cleanup-timeout") continue;
  const settles = outcome === "late";
  test(`${signal} (${outcome}) mid-decode awaits owned-sidecar cleanup and discards output`, async () => {
    const root = join(dir, `${signal}-${outcome}`);
    mkdirSync(root, { recursive: true });
    const audio = join(root, "silence.wav");
    const pcm = Buffer.alloc(364);
    pcm.write("RIFF"); pcm.writeUInt32LE(356, 4); pcm.write("WAVEfmt ", 8);
    pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(1, 22);
    pcm.writeUInt32LE(16000, 24); pcm.writeUInt32LE(32000, 28);
    pcm.writeUInt16LE(2, 32); pcm.writeUInt16LE(16, 34); pcm.write("data", 36); pcm.writeUInt32LE(320, 40);
    writeFileSync(audio, pcm);
    const ready = join(root, "ready"), cleaned = join(root, "cleaned");
    const fixture = join(root, "signal-fixture.ts");
    writeFileSync(fixture, `
import { runTranscribeCli } from ${JSON.stringify(join(import.meta.dir, "../cli/transcribe.ts"))};
import { renameSync, writeFileSync } from "node:fs";
const sidecar = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { env: process.env, stdout: "ignore", stderr: "ignore" });
process.exit(await runTranscribeCli([${JSON.stringify(audio)}], {
  getBackend: async () => ({ name: "slow", isAvailable: async () => true,
    transcribe: async () => new Promise(resolve => {
      if (${settles}) process.once(${JSON.stringify(signal)}, () => resolve({ text: "late result", backend: "slow", durationMs: 1 }));
      const ready = ${JSON.stringify(ready)};
      writeFileSync(ready + ".pending", String(sidecar.pid));
      renameSync(ready + ".pending", ready);
    }) }),
  shutdown: async () => {
    sidecar.kill("SIGTERM"); await sidecar.exited;
    await Bun.sleep(50); writeFileSync(${JSON.stringify(cleaned)}, "owned sidecar reaped");
    if (${outcome === "cleanup-timeout"}) await new Promise(() => {});
  },
}));
`);
    const child = Bun.spawn([process.execPath, fixture], { env: process.env, stdout: "pipe", stderr: "pipe" });
    let timedOut = false;
    const deadline = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 8000);
    try {
      const start = Date.now();
      while (!existsSync(ready) && Date.now() - start < 4000) await Bun.sleep(10);
      expect(existsSync(ready)).toBe(true);
      child.kill(signal);
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(timedOut).toBe(false);
      expect(code).toBe(exitCode);
      expect(stdout).toBe("");
      if (outcome === "cleanup-timeout") expect(stderr).toContain("signal cleanup timed out; sidecar shutdown unconfirmed");
      expect(readFileSync(cleaned, "utf8")).toBe("owned sidecar reaped");
      const pid = Number(readFileSync(ready, "utf8"));
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      clearTimeout(deadline);
      child.kill("SIGKILL"); await child.exited;
      if (existsSync(ready)) { try { process.kill(Number(readFileSync(ready, "utf8")), "SIGKILL"); } catch {} }
    }
  }, 12000);
}
}
