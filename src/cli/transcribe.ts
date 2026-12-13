#!/usr/bin/env bun
/**
 * `voicelayer transcribe <file.wav> [--language auto|en|he] [--json]`
 *
 * Use the VoiceBar daemon's selected backend and dictation finalizer when it
 * supports file transcription. A standalone decode cleans up its own sidecars.
 */
import { resolve } from "path";
import { isFileLanguage, FILE_REFUSALS, TRANSCRIPT_FORMAT, type FileLanguage, type FileTranscript } from "../file-transcription-protocol";
import { isDaemonFilePath, resolveFilePath, transcribeFile } from "../file-transcription";
import { requestFileTranscription, type LocalFileReason } from "./transcribe-daemon";
import type { STTBackend } from "../stt";

export { TRANSCRIPT_FORMAT };
/** No words came out: silence, or a decode the gates emptied. Not a failure. */
export const EXIT_EMPTY = 3;

const USAGE = `Usage: voicelayer transcribe <file.wav> [--language auto|en|he] [--json]

Transcribes a 16 kHz mono 16-bit PCM WAV with the speech-to-text backend and
text processing a dictation uses. Prints the text; with --json prints one line:
{"format":"${TRANSCRIPT_FORMAT}","text":...,"backend":...,"model":...,"language":...}
Without --language the dictation language setting applies (QA_VOICE_WHISPER_LANG, default auto).
Exit 0 with text; 3 on an empty result (silence, or a result the gates emptied; nothing on stdout);
1 on a real failure (missing or unsupported file, backend failure, unconfirmed sidecar shutdown); 2 on bad arguments; 130/143 on SIGINT/SIGTERM after bounded cleanup.
Convert other audio first: ffmpeg -i in.m4a -ac 1 -ar 16000 -c:a pcm_s16le out.wav
`;

export interface TranscribeCliDeps {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  /** Test seam; defaults to the dictation backend selector. */
  getBackend?: () => Promise<STTBackend>;
  /** Test seam; defaults to stopping this process's polish and STT sidecars. */
  shutdown?: () => Promise<void>;
  /** Test seam for the single daemon deadline, including all busy retries. */
  daemonTimeoutMs?: number;
}

const LOCAL_REASONS: Record<LocalFileReason, string> = {
  "file-too-long": FILE_REFUSALS["file-too-long"],
  "protected-path": FILE_REFUSALS["protected-path"],
  "parakeet-failed": FILE_REFUSALS["parakeet-failed"],
  "recognizer-failed": FILE_REFUSALS["recognizer-failed"],
  "no-daemon": "VoiceBar daemon is unavailable",
  "old-daemon": "VoiceBar daemon does not support file transcription",
};

interface ParsedArgs { file: string; language?: FileLanguage; json: boolean }

function parseArgs(argv: string[]): ParsedArgs | "help" | string {
  let file: string | null = null;
  let language: FileLanguage | undefined;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") return "help";
    if (arg === "--json") { json = true; continue; }
    if (arg === "--language" || arg.startsWith("--language=")) {
      const value = arg === "--language" ? argv[++i] : arg.slice("--language=".length);
      if (!isFileLanguage(value)) return `--language must be auto, en or he (got ${value ?? "nothing"})`;
      language = value;
      continue;
    }
    if (arg.startsWith("-")) return `unknown option ${arg}`;
    if (file !== null) return "exactly one audio file is required";
    file = arg;
  }
  return file === null ? "an audio file is required" : { file, language, json };
}

async function stopOwnedSidecars(): Promise<void> {
  const { shutdownSTTBackends } = await import("../stt");
  const { stopSTTPolishServerAndWait } = await import("../stt-polish-server");
  const results = await Promise.allSettled([stopSTTPolishServerAndWait(), shutdownSTTBackends()]);
  const failed = results.find(result => result.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
}

export async function runTranscribeCli(argv: string[], deps: TranscribeCliDeps = {}): Promise<number> {
  const stdout = deps.stdout ?? ((text: string) => { process.stdout.write(text); });
  const stderr = deps.stderr ?? ((text: string) => { process.stderr.write(text); });
  const parsed = parseArgs(argv);
  if (parsed === "help") { stdout(USAGE); return 0; }
  if (typeof parsed === "string") { stderr(`voicelayer transcribe: ${parsed}\n${USAGE}`); return 2; }

  const file = resolve(parsed.file);
  const controller = new AbortController();
  let code = 1;
  let interrupted = false;
  let local = false;
  let cleanup: Promise<void> | undefined;
  const shutdown = () => cleanup ??= local ? Promise.resolve().then(deps.shutdown ?? stopOwnedSidecars) : Promise.resolve();
  const stop = (signal: "SIGINT" | "SIGTERM") => {
    if (interrupted) return;
    interrupted = true;
    controller.abort();
    // This command owns its process. Cleanup may need to join a stuck decoder;
    // cap that join, then process exit ends every abandoned local request.
    const deadline = setTimeout(() => {
      stderr("voicelayer transcribe: signal cleanup timed out; sidecar shutdown unconfirmed\n");
      process.exit(signal === "SIGTERM" ? 143 : 130);
    }, 5000);
    void shutdown().catch(error => {
      stderr(`voicelayer transcribe: sidecar shutdown unconfirmed: ${error instanceof Error ? error.message : String(error)}\n`);
    }).finally(() => {
      clearTimeout(deadline);
      process.exit(signal === "SIGTERM" ? 143 : 130);
    });
  };
  const onInt = () => stop("SIGINT"), onTerm = () => stop("SIGTERM");
  // Install before imports: shared modules also register signal listeners, but
  // cannot own the lifetime of this one-shot command.
  process.on("SIGINT", onInt); process.on("SIGTERM", onTerm);
  try {
    let result: FileTranscript | LocalFileReason | undefined;
    if (!deps.getBackend) {
      const canonical = await resolveFilePath(file);
      result = await isDaemonFilePath(canonical)
        ? await requestFileTranscription(canonical, parsed.language, controller.signal, deps.daemonTimeoutMs)
        : "protected-path";
    }
    if (result === undefined || typeof result === "string") {
      if (interrupted) return 1;
      const reason = result;
      if (reason) stderr(`voicelayer transcribe: ${LOCAL_REASONS[reason]}; decoding locally.\n`);
      // Invalid files must not close a local backend that was never selected.
      result = await transcribeFile(file, parsed.language, controller.signal, async () => {
        controller.signal.throwIfAborted();
        local = true;
        return (deps.getBackend ?? (await import("../stt")).getBackend)();
      });
      if (reason) result.backend = `local+fallback-${reason}->${result.backend}`;
    }
    if (interrupted) return 1;
    if (!result.text) {
      stderr(`voicelayer transcribe: empty result: no words recognised in ${parsed.file} (backend ${result.backend})\n`);
      code = EXIT_EMPTY;
    } else {
      stdout(`${parsed.json ? JSON.stringify(result) : result.text}\n`);
      code = 0;
    }
  } catch (error) {
    if (!interrupted) stderr(`voicelayer transcribe: ${error instanceof Error ? error.message : String(error)}\n`);
    code = 1;
  } finally {
    try { await shutdown(); }
    catch (error) {
      stderr(`voicelayer transcribe: sidecar shutdown unconfirmed: ${error instanceof Error ? error.message : String(error)}\n`);
      code = 1;
    }
    // Only the signal handler exits on interruption, including when the request
    // settles while cleanup is pending. Do not return a competing exit code.
    if (interrupted) await new Promise<never>(() => {});
    if (!interrupted) {
      process.off("SIGINT", onInt); process.off("SIGTERM", onTerm);
    }
  }
  return code;
}

if (import.meta.main) {
  // Exit explicitly: idle timers in the shared STT modules must not hold the CLI open.
  process.exit(await runTranscribeCli(process.argv.slice(2)));
}
