import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { getLanguageModeFromEnv, type LanguageMode } from "./language-config";
import type { STTBackend } from "./stt";

export const TRANSCRIPT_FORMAT = "voicelayer-transcript/1";
export const FILE_TRANSCRIPTION_COMMAND = "transcribe_file";
export const FILE_TRANSCRIPTION_LANGUAGES = { auto: "auto", en: "english", he: "hebrew" } as const;
export type FileLanguage = keyof typeof FILE_TRANSCRIPTION_LANGUAGES;

export interface FileTranscript {
  format: typeof TRANSCRIPT_FORMAT;
  text: string;
  backend: string;
  model: string;
  language: FileLanguage;
}

export function isFileLanguage(value: unknown): value is FileLanguage {
  return value === "auto" || value === "en" || value === "he";
}

async function readWav(path: string): Promise<Buffer> {
  let file: FileHandle;
  try { file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`file not found: ${path}`);
    throw error;
  }
  try {
    if (!(await file.stat()).isFile()) throw new Error(`not a regular file: ${path}`);
    return await file.readFile();
  } finally { await file.close(); }
}

async function modelForBackend(backend: string): Promise<string> {
  const { normalizeWhisperBackend } = await import("./recording-provenance");
  const { whisperServerLaunchRecord } = await import("./whisper-server");
  const { whisperAssetPath, defaultParakeetModelPath } = await import("./recognizer-assets");
  const kind = normalizeWhisperBackend(backend);
  if (kind === "server") return basename(whisperServerLaunchRecord()?.modelPath ?? whisperAssetPath());
  if (kind === "cli") return basename(whisperAssetPath());
  const produced = backend.split("->").pop()?.trim() ?? "";
  if (produced.startsWith("parakeet")) return basename(process.env.VOICELAYER_PARAKEET_MODEL || defaultParakeetModelPath());
  if (produced.startsWith("wispr")) return "wispr-flow";
  return "unknown";
}

/** Decode a file as dictation, without capture, paste, or a History entry. */
export async function transcribeFile(
  path: string,
  language: FileLanguage | undefined,
  signal?: AbortSignal,
  selectBackend?: () => Promise<STTBackend>,
): Promise<FileTranscript> {
  signal?.throwIfAborted();
  const { parseWavAudioInfo } = await import("./stt-pause-map");
  const info = parseWavAudioInfo(await readWav(path));
  if (!info) throw new Error(`${path}: not a readable WAV file`);
  if (info.audioFormat !== 1 || info.sampleRate !== 16000 || info.channels !== 1 || info.bitsPerSample !== 16) {
    throw new Error(`${path}: unsupported WAV (${info.sampleRate} Hz, ${info.channels} channel(s), ${info.bitsPerSample}-bit, format ${info.audioFormat}); need 16 kHz mono 16-bit PCM`);
  }
  if (info.dataSize === 0) throw new Error(`${path}: the WAV holds no audio`);

  const { getBackend } = await import("./stt");
  const { buildBoundaryContext, finalizeTranscriptionResultForSurface, shouldBuildBoundaryContext } = await import("./input");
  const { processingEnv } = await import("./processing-settings");
  const languageMode: LanguageMode = language ? FILE_TRANSCRIPTION_LANGUAGES[language] : getLanguageModeFromEnv();
  const backend = await (selectBackend ?? getBackend)();
  signal?.throwIfAborted();
  const result = await backend.transcribe(path, { signal, languageMode });
  signal?.throwIfAborted();
  const env = processingEnv();
  const boundary = shouldBuildBoundaryContext(result.text, env)
    ? await buildBoundaryContext(path, result.segments, result.segmentsAudioSha256, env)
    : undefined;
  signal?.throwIfAborted();
  const finalized = await finalizeTranscriptionResultForSurface(result.text, "dictation", env, boundary);
  return {
    format: TRANSCRIPT_FORMAT,
    text: finalized.text.trim() ? finalized.text : "",
    backend: result.backend,
    model: await modelForBackend(result.backend),
    language: languageMode === "english" ? "en" : languageMode === "hebrew" ? "he" : "auto",
  };
}

let fileRequestActive = false;

export async function transcribeFileInDaemon(params: Record<string, unknown>, signal?: AbortSignal): Promise<FileTranscript> {
  const { path, language } = params;
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0")) throw new Error("Expected an absolute WAV path");
  if (language !== undefined && !isFileLanguage(language)) throw new Error("Expected language auto, en or he");
  const { withAsyncVoiceAdmission } = await import("./update-gate-admission");
  const { residencyBusy } = await import("./model-residency-busy");
  const { getBackend } = await import("./stt");
  return withAsyncVoiceAdmission(async () => {
    signal?.throwIfAborted();
    const busy = () => new Error("VoiceLayer is busy; retry file transcription when idle");
    if (fileRequestActive || residencyBusy()) throw busy();
    // This reservation only excludes other files. A live take or Ask can start
    // during a file decode without waiting to acquire the microphone.
    fileRequestActive = true;
    try {
      return await transcribeFile(path, language, signal, async () => {
        const backend = await getBackend();
        if (residencyBusy()) throw busy();
        return backend;
      });
    } finally { fileRequestActive = false; }
  }, { kind: "capture" });
}
