import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { loadavg } from "node:os";
import { basename, join } from "node:path";
import { frozenPCM, type Clip } from "./dictation-corpus";
import { schedule, scoreWords, type Condition, type Observation, type RequestUsage } from "./dictation-stats";
import { TakeStageTimings, withTakeStageTimings, measureTakeStage, measureTakeStageAsync } from "../src/take-stage-timings";

// Observe the private endpoint only. No proxy, extra request or payload change.
// Resolve cloned bodies after the timing snapshot. Keep failures as unknown.
export function observe(endpoint: string) {
  const original = globalThis.fetch;
  const requests: { kind: RequestUsage["kind"]; response?: Response }[] = [];
  globalThis.fetch = Object.assign(async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(url) !== endpoint || init?.method !== "POST") return original(url, init);
    const kind: RequestUsage["kind"] = JSON.parse(String(init.body)).max_tokens === 1 ? "warmup" : "polish";
    const entry: (typeof requests)[number] = { kind };
    requests.push(entry);
    const response = await original(url, init);
    entry.response = response.clone();
    return response;
  }, original);
  return () => Promise.all(requests.splice(0).map(async ({ kind, response }): Promise<RequestUsage> => {
    const payload = await response?.json().catch(() => null);
    return { kind, prompt: payload?.usage?.prompt_tokens ?? null,
      cached: payload?.usage?.prompt_tokens_details?.cached_tokens ?? null };
  }));
}

/** The private polish server: installed mlx_lm, OS-assigned loopback port, never 8080/8880. */
export async function startPrivateMLX(home: string, model: string, cacheArgs: string[], options: {
  log?: boolean;
  /** Another server than Homebrew's: its Python, script and arguments. The port in them must be 0. */
  launch?: { python: string; args: string[] };
  /** Names this server's files when one home runs two. */
  tag?: string;
  env?: NodeJS.ProcessEnv;
} = {}) {
  const binary = options.launch?.args[0] ?? "/opt/homebrew/bin/mlx_lm.server";
  const python = options.launch?.python ?? readFileSync(binary, "utf8").split("\n")[0].slice(2);
  if (!python.startsWith("/") || !python.toLowerCase().includes("python")) throw new Error("MLX Python launcher required");
  const args = options.launch?.args ?? [binary, "--host", "127.0.0.1", "--port", "0", "--model", model, ...cacheArgs];
  const ready = join(home, `ready${options.tag ?? ""}.json`);
  const server = Bun.spawn([python, "-B", join(import.meta.dir, "dictation-mlx.py"), String(process.pid), ready, ...args],
    { env: options.env ?? process.env, stdout: "ignore",
      stderr: options.log === false ? "ignore" : Bun.file(join(home, `mlx${options.tag ?? ""}.log`)) });
  const deadline = Date.now() + 120_000;
  while (!existsSync(ready)) {
    if (server.exitCode !== null || Date.now() > deadline) {
      if (server.exitCode === null) server.kill();
      throw new Error("Private MLX startup failed");
    }
    await Bun.sleep(200);
  }
  const { port, pid, version, mlx } = JSON.parse(readFileSync(ready, "utf8"));
  if (server.pid !== pid || !Number.isInteger(port) || port < 1024 || [8080, 8880].includes(port)) {
    server.kill();
    throw new Error("Invalid private MLX listener");
  }
  return { server, binary, version: String(version), mlx: String(mlx), endpoint: `http://127.0.0.1:${port}/v1/chat/completions` };
}

// Imported only by a fresh child with isolated HOME and state already installed.
export async function arm() {
  const home = process.env.HOME!;
  if (process.env.VOICELAYER_STATE_DIR !== join(home, "state") ||
      process.env.QA_VOICE_RECORDINGS_DIR !== join(home, "archive") ||
      process.env.VOICELAYER_TMP_ROOT !== join(home, "tmp")) throw new Error("Missing benchmark isolation");
  const parent = Number(process.env.BENCH_PARENT);
  if (process.ppid !== parent) throw new Error("Missing benchmark parent");
  setInterval(() => { if (process.ppid !== parent) process.exit(1); }, 500).unref();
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
  const { DEFAULT_POLISH_MODEL, warmPolishEndpoint } = await import("../src/stt-polish");
  const { polishCacheArgs } = await import("../src/stt-polish-server");
  const { clips, round, start, directory, probe, prefix }: {
    clips: Clip[]; round: number; start: number; directory: string; prefix: boolean; probe?: import("./dictation-prefix-probe").Probe;
  } = JSON.parse(readFileSync(join(home, "task.json"), "utf8"));
  let usage: ReturnType<typeof observe>;
  async function take(clip: Clip, condition: Condition): Promise<Observation> {
    const pcm = frozenPCM(clip);
    // Serial and local to this isolated worker. Keep MLX and Parakeet resident
    // across all conditions, with exactly one cached sequence and no saved changes.
    process.env.QA_VOICE_STT_POLISH = condition === "off" ? "off" : "on";
    const load1 = loadavg()[0];
    process.env.VOICELAYER_STT_POLISH_WARM_PREFIX = condition === "on-fixed" ? "1" : "0";
    const warmup = condition === "on-product" || condition === "on-fixed"
      ? await warmPolishEndpoint(processingEnv())
      : { status: "omitted", latencyMs: 0 };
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
      return { id: clip.id, round, condition, session: basename(home), load1,
        warmup, requests: await usage(), raw: result.text, transcript: text,
        stage_timings_ms: timings, backend: result.backend,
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
    const mlx = await startPrivateMLX(home, DEFAULT_POLISH_MODEL, polishCacheArgs({ size: true, bytes: true }));
    server = mlx.server;
    const { binary, version, endpoint } = mlx;
    process.env.QA_VOICE_STT_POLISH_ENDPOINT = endpoint;
    usage = observe(endpoint);
    const env = processingEnv();
    const settings = {
      smart_chunks: (await import("../src/stt")).isSmartWavChunkingEnabled(env),
      outro_gate: (await import("../src/stt-outro-gate")).outroGateEnabled(env),
      coherent_paragraphs: (await import("../src/stt-coherent-paragraphs")).coherentParagraphsEnabled(env),
      pause_paragraphs: (await import("../src/stt-paragraphs")).pauseParagraphsEnabled(env),
      chunked_stt: input.isChunkedSTTEnabled(),
    };
    const info = { binary, version, model: DEFAULT_POLISH_MODEL, settings };
    writeFileSync(join(home, "settings.json"), JSON.stringify(info));
    const config = join(directory, "settings.json");
    if (!existsSync(config)) writeFileSync(config, JSON.stringify(info), { flag: "wx" });
    if (readFileSync(config, "utf8") !== JSON.stringify(info)) throw new Error("Benchmark settings changed");
    if (probe) {
      await (await import("./dictation-prefix-probe")).coldProbe(probe, directory, usage);
      return;
    }
    const plan = schedule(round, prefix);
    // A fresh server/recognizer after a chunk boundary must not add another
    // cold sample to the measured distribution. Retain this extra row separately.
    if (round || start) {
      const primer = await take(clips.find((_, i) => !plan.slice(start, start + 3).some(t => t.clip === i))!, "on-product");
      writeFileSync(join(directory, "primer-" + basename(home) + ".json"), JSON.stringify(primer));
    }
    // Limit resident recognizer growth between private worker restarts.
    const end = prefix ? Math.min(start + 15, plan.length) : plan.length;
    for (let i = start; i < end; i++) {
      if (server.exitCode !== null) throw new Error("Private MLX server exited");
      const { condition, clip } = plan[i];
      const row = await take(clips[clip], condition);
      const file = join(directory, `take-${round}-${i}.json`);
      writeFileSync(file + ".pending", JSON.stringify(row));
      renameSync(file + ".pending", file);
      console.log(round, i, condition, row.id, row.polishStatus, Math.round(row.stage_timings_ms.total),
        row.requests.map(r => [r.cached, r.prompt]));
    }
  } finally {
    try { await engine.shutdown(); } finally {
      stop();
      if (server) await server.exited;
    }
  }
}
