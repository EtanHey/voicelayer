import { readFileSync, appendFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { scoreWords } from "./dictation-stats";
import type { EarlyClip } from "./bench-early-decode-m1";
import { TakeStageTimings, withTakeStageTimings, measureTakeStage, measureTakeStageAsync } from "../src/take-stage-timings";

/** 32 ms recorder chunks, as the capture loop delivers them. */
const CHUNK_BYTES = 1024;
const CHUNK_MS = CHUNK_BYTES / 32;
/** OFF takes idle this long before release, so both arms release from an idle GPU. */
const OFF_IDLE_MS = 3000;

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
  const { EarlyDecodeSession } = await import("./early-decode-session");
  const command = parakeetCommand();
  if (!command) throw new Error("Configured Parakeet runtime or model missing");
  const engine = new ParakeetServer({ command });
  type Raw = { text: string; times: unknown; prefetch: { reused_windows: number; planned_windows: number } | null };
  let raw = null as Raw | null;
  // The session id the next final decode names; the daemon path never sets one.
  let finalSession: string | undefined;
  const backend = new ParakeetBackend({
    transcribe: async path => {
      const session = finalSession;
      finalSession = undefined;
      const r = await engine.transcribe(path, undefined, session);
      raw = { text: r.text, times: r.raw_token_times ?? null, prefetch: r.prefetch ?? null };
      return r;
    },
    unload: () => engine.unload(),
    fallbackBackend: new WhisperCppBackend({ noVocabularyPrompt: true }),
  });
  const path = join(home, "tmp", "decode.wav");
  const windows = join(home, "tmp", "windows");
  mkdirSync(windows, { recursive: true });

  async function take(clip: EarlyClip, round: number, mode: "off" | "on") {
    const bytes = readFileSync(clip.wav);
    const pcm = bytes.subarray(44);
    const windowMs: number[] = [];
    const session = mode === "on" ? new EarlyDecodeSession({
      prefetch: async (p, start, id, active) => {
        const reply = await engine.prefetchWindow(p, start, id, active);
        if (reply) windowMs.push(reply.inferenceS * 1000);
        return reply;
      },
      discard: id => engine.discardPrefetch(id),
      directory: windows,
    }) : undefined;
    // Real-time feed: chunk i is pushed when its audio would have finished arriving.
    if (session) {
      const began = performance.now();
      for (let offset = 0, i = 1; offset < pcm.byteLength; offset += CHUNK_BYTES, i++) {
        const wait = began + i * CHUNK_MS - performance.now();
        if (wait > 0) await Bun.sleep(wait);
        session.push(pcm.subarray(offset, offset + CHUNK_BYTES));
      }
    } else await Bun.sleep(OFF_IDLE_MS);
    const inflightAtRelease = session ? session.stats.prefetched + session.stats.skipped : 0;
    raw = null as Raw | null;
    const timing = new TakeStageTimings();
    const row = await withTakeStageTimings(timing, async () => {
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
      // Same branch as waitForInput's non-chunked dictation decode, through ready text.
      finalSession = session?.release();
      const result = await measureTakeStageAsync("decode", () => backend.transcribe(path));
      const env = processingEnv();
      const boundary = input.shouldBuildBoundaryContext(result.text, env)
        ? await measureTakeStageAsync("dictionary_rules", () =>
            input.buildBoundaryContext(path, result.segments, result.segmentsAudioSha256, env))
        : undefined;
      const final = await input.finalizeTranscriptionResultForSurface(result.text, "dictation", env, boundary);
      const text = final.text.trim() ? final.text : "";
      return { text, backend: result.backend, press: press.reason, inputFrames: (press.reason === "cut" ? press.pcmData : pcm).length / 2 };
    });
    if (session) { await session.settled(); session.discard(); }
    return {
      id: clip.id, seconds: clip.seconds, round, mode, ...row,
      stage_timings_ms: timing.snapshot(), raw: raw as Raw | null, words: scoreWords(clip.reference, row.text),
      early: session ? { ...session.stats, windowMs, startedBeforeRelease: inflightAtRelease } : null,
    };
  }

  process.on("SIGTERM", () => process.exit(143));
  process.on("SIGINT", () => process.exit(130));
  process.on("exit", () => engine.killOnExit());
  try {
    const clips: EarlyClip[] = JSON.parse(readFileSync(join(home, "clips.json"), "utf8"));
    const rounds = Number(process.env.EARLY_BENCH_ROUNDS ?? "2");
    // Round 0 warms the model on the shortest clip; it is not measured.
    const warm = await take(clips[0]!, 0, "off");
    console.log("warm", warm.id, Math.round(warm.stage_timings_ms.total));
    for (let round = 1; round <= rounds; round++) {
      for (const clip of clips) {
        for (const mode of (round % 2 ? ["off", "on"] : ["on", "off"]) as ("off" | "on")[]) {
          const row = await take(clip, round, mode);
          appendFileSync(join(home, "takes.jsonl"), JSON.stringify(row) + "\n");
          console.log(round, mode, row.id, row.seconds.toFixed(1), row.backend, Math.round(row.stage_timings_ms.total),
            row.early ? JSON.stringify((row.raw as Raw | null)?.prefetch) : "");
        }
      }
    }
  } finally { await engine.shutdown(); }
}
