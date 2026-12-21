import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { validateClip, type Clip } from "./dictation-corpus";
import { scoreWords, type Take } from "./dictation-stats";
import { TakeStageTimings, withTakeStageTimings, measureTakeStage, measureTakeStageAsync } from "../src/take-stage-timings";

// Imported only by a fresh child with isolated HOME and state already installed.
export async function arm() {
  const home = process.env.HOME!;
  if (process.env.VOICELAYER_STATE_DIR !== join(home, "state") ||
      process.env.QA_VOICE_RECORDINGS_DIR !== join(home, "archive") ||
      process.env.VOICELAYER_TMP_ROOT !== join(home, "tmp")) throw new Error("Missing benchmark isolation");
  const input = await import("../src/input");
  const { physicalStopInput } = await import("../src/physical-stop-input");
  const { processingEnv } = await import("../src/processing-settings");
  const { ParakeetServer, parakeetCommand } = await import("../src/parakeet-server");
  const { ParakeetBackend } = await import("../src/parakeet-backend");
  const { WhisperCppBackend } = await import("../src/stt");
  const command = parakeetCommand();
  if (!command) throw new Error("Configured Parakeet runtime or model missing");
  const engine = new ParakeetServer({ command });
  const backend = new ParakeetBackend({
    transcribe: path => engine.transcribe(path), unload: () => engine.unload(),
    fallbackBackend: new WhisperCppBackend({ noVocabularyPrompt: true }),
  });
  const path = join(home, "tmp", "decode.wav");
  async function take(clip: Clip, round: number): Promise<Take> {
    const bytes = readFileSync(clip.wav);
    validateClip(bytes, clip.reference);
    const pcm = bytes.subarray(44);
    const timing = new TakeStageTimings();
    return withTakeStageTimings(timing, async () => {
      timing.captureEnded();
      const retained = input.createWavBuffer(pcm);
      const press = physicalStopInput(pcm, true);
      const archive = input.archiveVoiceBarUntranscribedRecording({
        audioBytes: retained, source: "voicebar", silenceMode: "quick", pushToEnd: true,
        durationMs: pcm.length / 32, transcribedDurationMs: press.pcmData.length / 32,
        backend: "not-transcribed", reason: "captured",
      });
      const energy = measureTakeStage("gates", () => input.evaluateNoSpeechGate(press.pcmData));
      const speech = await measureTakeStageAsync("gates", () => input.evaluatePushToEndSpeechGate(press.pcmData));
      if (!energy.allowed || !speech.detected) throw new Error("Speech gate rejected " + clip.id);
      input.retainLastCaptureForRecovery(retained, "dictation");
      input.linkRetainedCaptureToArchive(join(archive, "audio.wav"));
      writeFileSync(path, press.reason === "cut" ? input.createWavBuffer(press.pcmData) : retained);

      // Match waitForInput's non-chunked dictation branch through finalTranscriptReadyAtMs.
      const result = await measureTakeStageAsync("decode", () => backend.transcribe(path));
      const env = processingEnv();
      const boundary = input.shouldBuildBoundaryContext(result.text, env)
        ? await measureTakeStageAsync("dictionary_rules", () =>
            input.buildBoundaryContext(path, result.segments, result.segmentsAudioSha256, env))
        : undefined;
      const final = await input.finalizeTranscriptionResultForSurface(result.text, "dictation", env, boundary);
      const text = final.text.trim() ? final.text : "";
      const timings = timing.snapshot();
      return { id: clip.id, round, stage_timings_ms: timings, backend: result.backend,
        polishStatus: final.polishStatus ?? "unknown", words: scoreWords(clip.reference, text) };
    });
  }

  let server: ReturnType<typeof Bun.spawn> | undefined;
  function stop() {
    engine.killOnExit();
    if (server && server.exitCode === null) server.kill();
  }
  process.on("exit", stop);
  process.on("SIGTERM", () => process.exit(143));
  process.on("SIGINT", () => process.exit(130));
  try {
    const mode = process.env.QA_VOICE_STT_POLISH;
    if (mode === "on") {
      const { DEFAULT_POLISH_MODEL } = await import("../src/stt-polish");
      const { polishCacheArgs } = await import("../src/stt-polish-server");
      const url = new URL(process.env.QA_VOICE_STT_POLISH_ENDPOINT!);
      const flags = Bun.spawnSync(["mlx_lm.server", "--help"], { env: process.env }).stdout.toString();
      server = Bun.spawn(["mlx_lm.server", "--host", "127.0.0.1", "--port", url.port, "--model", DEFAULT_POLISH_MODEL,
        ...polishCacheArgs({ size: flags.includes("--prompt-cache-size"), bytes: flags.includes("--prompt-cache-bytes") })],
        { env: process.env, stdout: "ignore", stderr: Bun.file(join(home, "mlx.log")) });
      const deadline = Date.now() + 120_000;
      while (true) {
        if (server.exitCode !== null || Date.now() > deadline) throw new Error("Private MLX server unavailable");
        const health = await fetch(new URL("/v1/models", url), { signal: AbortSignal.timeout(2000) }).catch(() => null);
        if (health?.ok && server.exitCode === null) break;
        await Bun.sleep(500);
      }
    }
    const clips: Clip[] = JSON.parse(readFileSync(join(home, "clips.json"), "utf8"));
    for (let round = 0; round <= 3; round++) {
      for (const clip of clips) {
        if (server && server.exitCode !== null) throw new Error("Private MLX server exited");
        const row = await take(clip, round);
        appendFileSync(join(home, "takes.jsonl"), JSON.stringify(row) + "\n");
        console.log(mode, round, row.id, row.backend, row.polishStatus, Math.round(row.stage_timings_ms.total));
      }
    }
  } finally {
    try { await engine.shutdown(); } finally {
      stop();
      if (server) await server.exited;
    }
  }
}
