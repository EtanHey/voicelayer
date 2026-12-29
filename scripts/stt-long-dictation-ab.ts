import { existsSync, mkdirSync, writeFileSync } from "fs";
import { basename, join } from "path";
import {
  buildWhisperEnv,
  findDefaultAudio,
  readStream,
  requiredValue,
  resolveBinary,
  resolveModel,
  waitForHealthy,
} from "./benchmark-stt-decode";
import { WhisperServerBackend } from "../src/stt";
import { transcribeViaServer } from "../src/whisper-server";
import {
  buildWhisperServerArgs,
  scoreTranscript,
} from "../src/stt-decode-benchmark";

interface CliOptions {
  audio: string;
  outputDir: string;
  expected: string[];
  port: number;
}

interface AbResult {
  id: "bare-server-full-wav" | "backend-pipeline";
  audio: string;
  latencyMs: number;
  text: string;
  backend?: string;
  score: ReturnType<typeof scoreTranscript>;
}

interface AbReport {
  createdAt: string;
  audio: string;
  results: AbResult[];
}

const DEFAULT_PORT = 18893;

function parseArgs(argv: string[]): CliOptions {
  let expectedOverridden = false;
  const options: CliOptions = {
    audio: "",
    outputDir: ".verified/stt-long-dictation",
    port: DEFAULT_PORT,
    expected: [
      "I don't want to leave anything for Anthropic",
      "Codex",
      "CLAUDE.md",
    ],
  };

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--audio") {
      options.audio = requiredValue(argv, ++index, arg);
    } else if (arg === "--output-dir") {
      options.outputDir = requiredValue(argv, ++index, arg);
    } else if (arg === "--port") {
      options.port = Number(requiredValue(argv, ++index, arg));
    } else if (arg === "--expected") {
      const expected = requiredValue(argv, ++index, arg);
      if (expectedOverridden) {
        options.expected.push(expected);
      } else {
        options.expected = [expected];
        expectedOverridden = true;
      }
    } else if (arg === "--help" || arg === "-h") {
      printUsage();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (options.port === 8080 || options.port === 8880) {
    throw new Error(`Reserved port: ${options.port}. Choose a different --port.`);
  }
  if (!options.audio) {
    options.audio = findDefaultAudio()[0] ?? "";
    if (!options.audio) {
      printUsage();
      throw new Error("No audio recordings found. Pass --audio PATH.");
    }
  }

  return options;
}

function printUsage(): void {
  console.log(`Usage: bun run scripts/stt-long-dictation-ab.ts [options]

Options:
  --audio PATH       Long WAV to test. Defaults to the newest recording in
                     ~/.local/share/voicelayer/recordings.
  --output-dir DIR   Local receipt directory. Default: .verified/stt-long-dictation.
  --port PORT        Temporary whisper-server port. Default: ${DEFAULT_PORT}.
  --expected TEXT    Expected phrase to score. Repeatable.

Compares bare transcribeViaServer(fullWav) with WhisperServerBackend.transcribe(),
which adds VoiceLayer's long-recording verification and cleanup pipeline.`);
}

async function time<T>(
  fn: () => Promise<T>,
): Promise<{ value: T; latencyMs: number }> {
  const start = performance.now();
  const value = await fn();
  return { value, latencyMs: performance.now() - start };
}

async function runBareServer(
  audio: string,
  expected: string[],
  port: number,
): Promise<AbResult> {
  const wavData = new Uint8Array(await Bun.file(audio).arrayBuffer());
  const { value: text, latencyMs } = await time(() =>
    transcribeViaServer(wavData, port),
  );
  return {
    id: "bare-server-full-wav",
    audio,
    latencyMs,
    text,
    score: scoreTranscript(text, expected),
  };
}

async function runBackendPipeline(
  audio: string,
  expected: string[],
  port: number,
): Promise<AbResult> {
  const backend = new WhisperServerBackend({
    transcribeViaServer: (wavData, options) =>
      transcribeViaServer(wavData, port, options),
  });
  const { value: result, latencyMs } = await time(() => backend.transcribe(audio));
  return {
    id: "backend-pipeline",
    audio,
    latencyMs,
    text: result.text,
    backend: result.backend,
    score: scoreTranscript(result.text, expected),
  };
}

async function withTempWhisperServer<T>(
  port: number,
  fn: (checkOwner: () => void) => Promise<T>,
): Promise<T> {
  const binary = resolveBinary("whisper-server", [
    "/opt/homebrew/bin/whisper-server",
    "/usr/local/bin/whisper-server",
  ]);
  const model = resolveModel();
  const proc = Bun.spawn(
    buildWhisperServerArgs({
      binary,
      model,
      port,
      decodeArgs: ["-bo", "5", "-bs", "5"],
    }),
    {
      stdout: "pipe",
      stderr: "pipe",
      env: buildWhisperEnv(),
    },
  );

  // A different run may answer /health before our child reports a bind failure.
  const checkOwner = () => {
    const listeners = Bun.spawnSync(["lsof", "-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"],
      { env: process.env, stdout: "pipe", stderr: "pipe", timeout: 5000 });
    const pids = listeners.stdout.toString().trim().split(/\s+/);
    if (proc.exitCode !== null || listeners.exitCode !== 0 || !pids.every(pid => Number(pid) === proc.pid)) {
      throw new Error(`Cannot confirm whisper-server owns port ${port}`);
    }
  };
  try {
    await waitForHealthy(port);
    checkOwner();
    return await fn(checkOwner);
  } finally {
    proc.kill();
    const exited = await Promise.race([
      proc.exited.then(() => true),
      Bun.sleep(5000).then(() => false),
    ]);
    if (!exited) {
      proc.kill("SIGKILL");
      await Promise.race([proc.exited, Bun.sleep(5000)]);
    }
    await Promise.all([
      readStream(proc.stdout).catch(() => ""),
      readStream(proc.stderr).catch(() => ""),
    ]);
  }
}

function summarizeResult(result: AbResult): string {
  const repeatedTail = result.score.repeatedTail.repeated
    ? `${result.score.repeatedTail.count}x ${result.score.repeatedTail.phrase}`
    : "none";
  const expectedHits = Object.entries(result.score.expectedPhraseHits)
    .map(([phrase, hit]) => `${hit ? "hit" : "miss"}:${phrase}`)
    .join(", ");
  return [
    result.id,
    `backend=${result.backend ?? "n/a"}`,
    `chars=${result.score.charCount}`,
    `words=${result.score.wordCount}`,
    `repeatedTail=${repeatedTail}`,
    `latencyMs=${Math.round(result.latencyMs)}`,
    `expected=${expectedHits || "n/a"}`,
  ].join(" | ");
}

async function main(): Promise<void> {
  const options = parseArgs(Bun.argv.slice(2));
  if (!existsSync(options.audio)) {
    throw new Error(`Audio not found: ${options.audio}`);
  }

  await withTempWhisperServer(options.port, async (checkOwner) => {
    const bare = await runBareServer(options.audio, options.expected, options.port);
    checkOwner();
    const pipeline = await runBackendPipeline(options.audio, options.expected, options.port);
    checkOwner();
    const results = [bare, pipeline];
    const report: AbReport = {
      createdAt: new Date().toISOString(),
      audio: options.audio,
      results,
    };

    mkdirSync(options.outputDir, { recursive: true });
    const stamp = report.createdAt.replace(/[:.]/g, "-");
    const outputPath = join(
      options.outputDir,
      `stt-long-dictation-ab-${basename(options.audio, ".wav")}-${stamp}.json`,
    );
    writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`, {
      mode: 0o600,
    });

    for (const result of results) console.log(summarizeResult(result));
    console.log(`Wrote ${outputPath}`);
  });
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : error);
    process.exit(1);
  });
}
