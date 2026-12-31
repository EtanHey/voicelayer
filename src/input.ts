import { canonicalDeliveryInput, formatDeliveryDashes, joinAutomaticConditionalParagraphs } from "./stt-delivery-format";
import { captureLifecycle } from "./capture-lifecycle";
import { recordingAppBuild, tagTranscription, type RecordingAppBuild } from "./recording-build";
import { TakeStageTimings, withTakeStageTimings, measureTakeStage, measureTakeStageAsync } from "./take-stage-timings";
import { userVoicePresent } from "./voice-away-policy";
import { withCaptureVoiceAdmission, withAsyncVoiceAdmission, withVoiceAdmission, holdVoiceAdmission } from "./update-gate-admission";
/**
 * Input module — mic recording + STT transcription.
 *
 * Records audio via sox `rec` command (16kHz 16-bit mono PCM),
 * saves to WAV, then transcribes with the selected STT backend
 * (whisper.cpp local or Wispr Flow cloud).
 *
 * Two recording modes:
 *   - VAD mode (default): Silero VAD neural network detects speech/silence
 *   - Push-to-end (manual stop): User explicitly controls the stop signal
 *
 * AIDEV-NOTE: Energy-based VAD (amplitude threshold) removed in Phase 2.
 * False positives in noisy environments. Use Silero VAD or push-to-end instead.
 * calculateRMS() in audio-utils.ts is retained only for Wispr Flow volume data.
 *
 * Stops recording on:
 *   1. User stop signal (touch ~/.local/state/voicelayer/stop-{TOKEN}) — PRIMARY
 *   2. Silero VAD silence detection (configurable mode) — only in VAD mode
 *   3. Timeout — SAFETY NET
 *
 * Prerequisites:
 *   brew install sox
 *   brew install whisper-cpp (or set QA_VOICE_WISPR_KEY for cloud fallback)
 */

import { applyPauseParagraphs, MIN_PARAGRAPH_CHARS, pauseParagraphsEnabled } from "./stt-paragraphs";
import { applyCoherentParagraphFallback, coherentParagraphsEnabled, hasParagraphCodeBlock, preservesInlineCode } from "./stt-coherent-paragraphs";
import { processingEnv } from "./processing-settings";
import { wakeRecognizerAtRecordingStart, type RecognizerWake } from "./recognizer-wake";
import { RecordingWindows } from "./recording-windows";
import { pauseDecoder, PausePolish, pauseReady } from "./pause-polish";
import { clickWindowMs, physicalStopInput, STOP_CAPTURE_DRAIN_MS as PUSH_TO_END_STOP_CAPTURE_DRAIN_MS, STOP_POLL_MS } from "./physical-stop-input";
import { createHash, randomBytes } from "crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
  writeFileSync,
} from "fs";
import {
  recordingsArchiveRoot,
  fsyncPath,
  atomicWriteFile,
  archiveId,
} from "./recordings-archive-fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "path";
import {
  hasStopSignal,
  clearStopSignal,
  hasCancelSignal,
  clearCancelSignal,
} from "./session-booking";
import { getBackend } from "./stt";
import {
  recordingFilePath,
  requireMediaDirectory,
  retainedRecordingFilePath,
  retainedRecordingMetadataFilePath,
  keptTakesDirectory,
  MIC_DISABLED_FILE,
  VOICE_DISABLED_FILE,
  STOP_FILE,
  CANCEL_FILE,
} from "./paths";
import {
  processVADChunk,
  isSpeech,
  resetVAD,
  silenceChunksForMode,
  evaluateChunkBoundary,
  VAD_CHUNK_BYTES,
  VAD_CHUNK_SAMPLES,
  type SilenceMode,
} from "./vad";
import { broadcastInputEvent as broadcast, setInputRecordingState as setRecordingState,
  finishBarCapture, ownsRecordingJob, ownsHistoryJob, ownsBarCapture, mayUpdateRetainedCapture, noteRetainedCapture,
  recordingJobCancelled, recordingJobSignal, deliverInputTranscription, registerBarRecorderExit, recordingJobsSnapshot, ownsClientNamedCapture } from "./recording-jobs";
import {
  calculateRMS,
  detectNativeInputFormat,
  downmixPCM16ToMono,
  noteRecorderStderrForNativeInputFormat,
  resamplePCM16,
} from "./audio-utils";
import { captureSTTDictionary, cleanupTranscriptionText, type STTDictionary } from "./stt-cleanup";
import type { STTAttemptEvidence, TextToSpeechEngine } from "./soundlayer";
import { restoreSentencePunctuation } from "./stt-punctuation";
import {
  correctTranscriptionText,
  getSTTCorrectorMode,
  type STTCorrectorEnv,
} from "./stt-corrector";
import { hasActiveVoiceOperation, reserveArchiveRetranscription } from "./voice-operation-reservation";
import { computePauseMap } from "./stt-pause-map";
import type { PauseSpan } from "./stt-pause-map";
import type { TranscriptSegment } from "./stt-transcript-alignment";
import {
  polishTranscriptionText,
  DEFAULT_POLISH_ENDPOINT, DEFAULT_POLISH_MODEL, getSTTPolishEndpoint, getSTTPolishMode,
  warmPolishEndpoint,
  type STTPolishEnv,
  type STTPolishWarmupResult,
  type STTPolishSurface,
  type STTPolishStatus,
} from "./stt-polish";
import { recoverDefaultSTTPolishServerAfterFailure } from "./stt-polish-server";
import {
  buildRecordingProvenance,
  fallbackReasonFromBackend,
  type RecordingProvenance,
  type RecordingProvenanceProbe,
} from "./recording-provenance";
import { resolveRecorderBinary } from "./recorder-binary";
import { startRecordingInputDeviceSnapshots, type RecordingInputDevice } from "./recording-input-device";
import {
  buildChunkPrompt,
  mergeChunkTranscripts,
  type STTBackend,
} from "./stt";
import { getLanguageModeFromEnv } from "./language-config";
import type { MicCapture, MicCaptureOptions } from "./soundlayer";
import {
  getEffectiveRecordingState,
  isRecordingConflictError,
} from "./recording-state";
import { appendControlLayerEvent } from "./control-layer-journal";
import { RECORDING_PAUSE_TAIL_MS, RecordingPauseGate, type RecordingPauseSpan } from "./recording-pause";
import { openVoiceBarRecorder, RECORDER_END_LIMIT_MS, VoiceBarRecorderStuckError, type RecorderSource, type VoiceBarRecorder } from "./voicebar-recorder";
import {
  RecordingSilenceAutoClosePolicy,
  clearRecordingHold,
  isRecordingHoldEngaged,
} from "./recording-hold";
import { buildDictationReceipt } from "./dictation-receipt";
import {
  confirmDeviceReport,
  locateMicLoss,
  micDisconnectNote,
  type DeviceLossReason,
  type MicDisconnect,
  type MicLossReason,
} from "./mic-disconnect";

const SAMPLE_RATE = 16000;
const BYTES_PER_SAMPLE = 2;
const CHANNELS = 1;
const BITS_PER_SAMPLE = 16;
// AIDEV-TODO: expose these no-speech gate thresholds in VoiceBar Settings.
const MIN_TRANSCRIBE_DURATION_MS = 600;
const MIN_TRANSCRIBE_DBFS = -55;
const MIN_PUSH_TO_END_SPEECH_CHUNKS = 2;
const MIN_LOW_ENERGY_TRANSCRIBE_DURATION_MS = 1500;
const TRAILING_SILENCE_TRIM_WINDOW_MS = 250;
const TRAILING_SILENCE_TRIM_THRESHOLD_RMS = 300;
const TRAILING_SILENCE_TRIM_SPEECHLIKE_MIN_RMS = 100;
const TRAILING_SILENCE_TRIM_SPEECHLIKE_MIN_PEAK = 350;
const TRAILING_SILENCE_TRIM_SPEECHLIKE_MAX_ZCR = 0.12;
const TRAILING_SILENCE_TRIM_QUIET_SPEECHLIKE_MIN_RMS = 30;
const TRAILING_SILENCE_TRIM_QUIET_SPEECHLIKE_MIN_PEAK = 400;
const TRAILING_SILENCE_TRIM_MIN_QUIET_MS = 4000;
const TRAILING_SILENCE_TRIM_PAD_MS = 1000;
const PRE_ROLL_MS = 500;
const PRE_ROLL_CHUNKS = Math.ceil(
  (PRE_ROLL_MS / 1000) * (SAMPLE_RATE / VAD_CHUNK_SAMPLES),
);

/**
 * Pre-speech timeout: if no speech is detected within this many seconds,
 * stop recording early and return null. Prevents long silent waits.
 * Only applies to VAD mode (not push-to-end).
 */
const PRE_SPEECH_TIMEOUT_SECONDS = 15;

/** Allow already captured PCM a bounded chance to reach Silero at the no-answer edge. */
export const NO_ANSWER_CLASSIFY_GRACE_MS = 2_000;
const MIN_ASK_LISTEN_MS = 15_000;
const LOCKED_SILENCE_TIMEOUT_MS = 10 * 60_000;

// Re-export for backward compat (used by stt.ts Wispr Flow volume data only)
export { calculateRMS };

interface RetainedRecordingMetadata {
  schema_version: 1;
  polish_surface: STTPolishSurface;
  audio_sha256: string;
  archive_audio_path?: string;
  /** SHA-256 of the ARCHIVED file at link time, so a replaced archive is detectable. */
  archive_audio_sha256?: string;
}

function clearRetainedRecordingMetadata(): void {
  const metadataPath = retainedRecordingMetadataFilePath();
  try {
    if (existsSync(metadataPath)) unlinkSync(metadataPath);
  } catch (err) {
    console.error(
      `[voicelayer] Failed to clear retained recording metadata: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function persistRetainedPolishSurface(
  surface: STTPolishSurface | null,
  wavData: Uint8Array,
): void {
  if (!surface) return;
  const metadata: RetainedRecordingMetadata = {
    schema_version: 1,
    polish_surface: surface,
    audio_sha256: createHash("sha256").update(wavData).digest("hex"),
  };
  try {
    atomicWriteFile(
      retainedRecordingMetadataFilePath(),
      `${JSON.stringify(metadata, null, 2)}\n`,
    );
  } catch (err) {
    console.error(
      `[voicelayer] Failed to persist retained recording metadata: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function retainedRecordingAudioSha256(): string {
  return createHash("sha256")
    .update(readFileSync(retainedRecordingFilePath()))
    .digest("hex");
}

function readRetainedRecordingMetadata(): RetainedRecordingMetadata | null {
  const metadataPath = retainedRecordingMetadataFilePath();
  if (!existsSync(metadataPath)) return null;

  try {
    const metadata: unknown = JSON.parse(readFileSync(metadataPath, "utf8"));
    if (
      metadata &&
      typeof metadata === "object" &&
      "schema_version" in metadata &&
      "polish_surface" in metadata &&
      "audio_sha256" in metadata &&
      metadata.schema_version === 1 &&
      (metadata.polish_surface === "dictation" ||
        metadata.polish_surface === "voice_ask") &&
      typeof metadata.audio_sha256 === "string"
    ) {
      // A damaged link does not invalidate the capture's polish surface.
      if ("archive_audio_path" in metadata && typeof metadata.archive_audio_path !== "string") {
        delete metadata.archive_audio_path;
      }
      return metadata as RetainedRecordingMetadata;
    }
  } catch (err) {
    console.error(
      `[voicelayer] Failed to read retained recording metadata: ${archiveDiagnosticReason(err)}`,
    );
  }

  return null;
}

// Archive errors may contain a full path or invalid JSON's private contents.
// Only fixed categories/codes belong in diagnostics; wire errors stay actionable.
function archiveDiagnosticReason(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (typeof code === "string" && ["ENOENT", "EACCES", "EPERM", "EIO", "ENOSPC",
    "EEXIST", "ENOTDIR", "EISDIR", "ELOOP", "EROFS", "EMFILE", "ENFILE"].includes(code)) return code;
  return error instanceof SyntaxError ? "invalid-metadata" : "archive-operation-failed";
}

export function linkRetainedCaptureToArchive(archiveAudioPath: string): void {
  if (!mayUpdateRetainedCapture()) return;
  const trimmedPath = archiveAudioPath.trim();
  if (!trimmedPath || !existsSync(retainedRecordingFilePath())) return;

  try {
    const audioSha256 = retainedRecordingAudioSha256();
    const existing = readRetainedRecordingMetadata();
    const metadata: RetainedRecordingMetadata = {
      schema_version: 1,
      polish_surface:
        existing?.audio_sha256 === audioSha256
          ? existing.polish_surface
          : "dictation",
      audio_sha256: audioSha256,
      archive_audio_path: trimmedPath,
      archive_audio_sha256: existsSync(trimmedPath)
        ? archivedAudioSha256(trimmedPath)
        : undefined,
    };
    atomicWriteFile(
      retainedRecordingMetadataFilePath(),
      `${JSON.stringify(metadata, null, 2)}\n`,
    );
  } catch (err) {
    console.error(
      `[voicelayer] Failed to link retained capture to archive: ${archiveDiagnosticReason(err)}`,
    );
  }
}

function matchingLinkedArchive(
  audioPath: string | undefined,
  expectedHash: string | undefined,
): { path: string; sha256: string } | null {
  if (!audioPath?.trim()) return null;
  try {
    // Retained and archived bytes can differ. Legacy links have no archive hash,
    // so pin the archived bytes at the start of this retry even for those links.
    const sha256 = archivedAudioSha256(requireArchivedRecordingAudioPath(audioPath));
    if (expectedHash !== undefined && expectedHash !== sha256) {
      console.error(
        "[voicelayer] Linked archive no longer matches the retained capture; skipping archive update",
      );
      return null;
    }
    return { path: audioPath, sha256 };
  } catch (err) {
    console.error(
      `[voicelayer] Ignoring invalid linked archive audio path: ${archiveDiagnosticReason(err)}`,
    );
    return null;
  }
}

function pushToEndForArchivedAudio(audioPath: string): boolean {
  const metadataPath = join(dirname(audioPath), "metadata.json");
  if (!existsSync(metadataPath)) return true;

  try {
    const metadata: unknown = JSON.parse(readFileSync(metadataPath, "utf8"));
    if (
      metadata &&
      typeof metadata === "object" &&
      "mode" in metadata &&
      metadata.mode === "vad"
    ) {
      return false;
    }
  } catch (err) {
    console.error(
      `[voicelayer] Failed to read archived recording mode: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return true;
}

function readWavPcmData(wavPath: string): Uint8Array {
  const wavData = readFileSync(wavPath);
  const validationError = wavHeaderValidationError(
    wavPath,
    wavData,
    wavData.byteLength,
  );
  if (validationError) {
    throw new Error(validationError);
  }
  return new Uint8Array(wavData.subarray(44));
}

function writeDecoderCopy(data: Uint8Array): string {
  try {
    requireMediaDirectory();
    const path = recordingFilePath(process.pid, Date.now() + Math.random());
    // Only unlink after our exclusive open succeeded. A collision belongs to someone else.
    const fd = openSync(path, "wx", 0o600);
    try {
      try { writeFileSync(fd, data); } finally { closeSync(fd); }
      return path;
    } catch (error) {
      unlinkSync(path);
      throw error;
    }
  } catch (error) {
    throw new Error("Cannot prepare private transcription copy. Audio kept for retry.", { cause: error });
  }
}

function prepareRetranscribeWavForSTT(
  sourceWavPath: string,
  pushToEnd: boolean,
): {
  sttWavPath: string;
  cleanup: () => void;
  transcribedDurationMs: number;
} {
  const sttTrim = trimTrailingSilenceForSTT(
    readWavPcmData(sourceWavPath),
    pushToEnd,
  );
  if (!sttTrim.trimmed) {
    return {
      sttWavPath: sourceWavPath,
      cleanup: () => {},
      transcribedDurationMs: sttTrim.transcribedDurationMs,
    };
  }

  console.error(
    `[voicelayer] Trimmed trailing silence before retranscription: raw=${sttTrim.rawDurationMs}ms, transcribed=${sttTrim.transcribedDurationMs}ms`,
  );
  return prepareRetranscriptionCopy(createWavBuffer(sttTrim.pcmData), sttTrim.transcribedDurationMs);
}

function prepareRetranscriptionCopy(wav: Uint8Array, transcribedDurationMs: number) {
  const tempPath = writeDecoderCopy(wav);
  return {
    sttWavPath: tempPath,
    cleanup: () => {
      try {
        if (existsSync(tempPath)) unlinkSync(tempPath);
      } catch {}
    },
    transcribedDurationMs,
  };
}

export function retainLastCaptureForRecovery(
  wavData: Uint8Array,
  polishSurface: STTPolishSurface | null,
): void {
  if (!mayUpdateRetainedCapture()) return;
  atomicWriteFile(retainedRecordingFilePath(), wavData);
  noteRetainedCapture();
  clearRetainedRecordingMetadata();
  persistRetainedPolishSurface(polishSurface, wavData);
}

export function isChunkedSTTEnabled(): boolean {
  const raw = process.env.QA_VOICE_CHUNKED_STT?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

export function finalizeTranscriptionText(
  text: string,
  env: STTCorrectorEnv = process.env,
  dictionary?: STTDictionary,
): string {
  const mode = getSTTCorrectorMode(env);
  // identity mode is the baseline-eval escape hatch: return raw text untouched,
  // with no cleanup AND no punctuation restoration, so eval baselines stay pure.
  if (mode === "identity") return text;
  const cleaned =
    mode === "off"
      ? cleanupTranscriptionText(text, env, dictionary)
      : correctTranscriptionText(text, { mode, env, dictionary }).text;
  // Deterministic terminal-punctuation floor — guarantees punctuation-rich
  // output even when the optional LLM polish server is unavailable. See
  // src/stt-punctuation.ts for the regression this closes.
  return restoreSentencePunctuation(cleaned);
}

export async function finalizeTranscriptionTextForSurface(
  rawText: string,
  surface: STTPolishSurface | null,
  env: STTFinalizeEnv = processingEnv(),
): Promise<string> {
  return (await finalizeTranscriptionResultForSurface(rawText, surface, env))
    .text;
}

/** Short paragraph-only dictations need no audio read, SHA or Silero pass. */
export function shouldBuildBoundaryContext(text: string, env: STTFinalizeEnv = processingEnv()): boolean {
  return pauseParagraphsEnabled(env) && !coherentParagraphsEnabled(env) &&
    text.length >= 2 * MIN_PARAGRAPH_CHARS;
}

/** Where Etan stopped: whisper segments plus the Silero pause map over the same WAV. */
export interface BoundaryContext {
  segments: TranscriptSegment[];
  pauses: PauseSpan[];
}

/**
 * Where Etan stopped, for the pause-paragraph stage.
 *
 * Returns undefined — the documented "leave today's behaviour alone" answer —
 * unless pause paragraphs are enabled AND the decode handed back segment
 * timestamps. Costs one Silero pass over the finished WAV, so it runs only
 * when timing evidence is present. Never throws: a recording it cannot analyse just gets no
 * boundary validation, and the reason is logged.
 */
export async function buildBoundaryContext(
  wavPath: string,
  segments: TranscriptSegment[] | undefined,
  segmentsAudioSha256: string | undefined,
  env: STTFinalizeEnv = processingEnv(),
  signal?: AbortSignal,
): Promise<BoundaryContext | undefined> {
  // Coherent paragraphs replace pause paragraphs and read only the text.
  if (!pauseParagraphsEnabled(env) || coherentParagraphsEnabled(env)) return undefined;
  // Never pair unbound segment times with an arbitrary WAV.
  if (!segmentsAudioSha256) return undefined;
  if (signal?.aborted) return undefined;
  if (!segments || segments.length === 0) {
    console.error(
      "[voicelayer] pause-aware boundaries: decode returned no segments; skipping",
    );
    return undefined;
  }
  try {
    const wavData = new Uint8Array(await Bun.file(wavPath).arrayBuffer());
    // The segments must come from THIS audio. A retranscribe can hand us a
    // different file than the one the decode ran on, and pairing one decode's
    // words with another's timings would silently move every boundary.
    if (segmentsAudioSha256) {
      const digest = createHash("sha256").update(wavData).digest("hex");
      if (digest !== segmentsAudioSha256) {
        console.error(
          "[voicelayer] pause-aware boundaries: segments belong to a different decode; skipping",
        );
        return undefined;
      }
    }
    // Only an abort or an unreadable file drops the stage.
    const pauses = await computePauseMap(wavData, { signal });
    if (signal?.aborted) return undefined;
    return { segments, pauses };
  } catch (err) {
    console.error(
      `[voicelayer] pause-aware boundaries: pause map failed, skipping: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return undefined;
  }
}

export interface FinalizedTranscriptionResult {
  text: string;
  polished?: boolean;
  polishStatus?: STTPolishStatus;
  polishReason?: string;
}

function preparePolishText(raw: string, env: STTFinalizeEnv) {
  return canonicalDeliveryInput(finalizeTranscriptionText(raw, env));
}

export async function finalizeTranscriptionResultForSurface(
  rawText: string,
  surface: STTPolishSurface | null,
  env: STTFinalizeEnv = processingEnv(),
  boundaryContext?: BoundaryContext,
  pause?: PausePolish,
): Promise<FinalizedTranscriptionResult> {
  const dictionary = rawText.trim() ? measureTakeStage("dictionary_rules", () => captureSTTDictionary(env)) : undefined;
  const clean = (raw: string) => canonicalDeliveryInput(finalizeTranscriptionText(raw, env, dictionary));
  const cleanedText = measureTakeStage("dictionary_rules", () => clean(rawText));
  // A long unformatted final needs paragraphs regardless of polish state.
  // Existing layout and safe acoustic boundaries win; the floor changes only whitespace.
  const paragraphText = (text: string): string => measureTakeStage("dictionary_rules", () => {
    // Code whitespace is content: abstain before either paragraph stage.
    if (hasParagraphCodeBlock(text)) return formatDeliveryDashes(text);
    const candidate = !coherentParagraphsEnabled(env) && pauseParagraphsEnabled(env) && boundaryContext
      ? applyPauseParagraphs(text, boundaryContext.segments, boundaryContext.pauses)
      : text;
    const paused = preservesInlineCode(text, candidate) ? candidate : text;
    const formatted = applyCoherentParagraphFallback(paused);
    const strip = (value: string) => value.replace(/\s/gu, "");
    return formatDeliveryDashes(strip(formatted) === strip(text) ? formatted : text);
  });
  if (!surface) return { text: paragraphText(cleanedText) };
  const polished = await measureTakeStageAsync("polish", () => polishTranscriptionText({
    signal: recordingJobSignal(),
    pause,
    rawText,
    cleanedText,
    surface,
    env,
    clean,
    dictionaryCommands: dictionary?.commands,
  }));
  appendControlLayerEvent(
    "transcription.polish",
    {
      mode: polished.mode,
      status: polished.status,
      surface: polished.surface,
      changed: polished.changed,
      retried: polished.retried,
      latency_ms: Math.round(polished.latencyMs),
      raw_chars: rawText.length,
      cleaned_chars: cleanedText.length,
      polished_chars: polished.polishedText?.length ?? null,
      final_chars: polished.text.length,
      polished: polished.polished,
      reason: polished.reason ?? null,
      failure_kind: polished.failureKind ?? null,
      error: polished.error ?? null,
    },
    { topic: "voice.transcription" },
  );
  if (polished.status === "rejected") console.error(`[voicelayer] ${JSON.stringify({
    event: "polish_rejected", reason: polished.reason ?? "unspecified", latency_ms: Math.round(polished.latencyMs),
  })}`);
  if ((polished.status === "failed" || polished.status === "partial") && polished.failureKind &&
      polished.failureKind !== "timeout" && polished.failureKind !== "endpoint-error") {
    recoverDefaultSTTPolishServerAfterFailure(env, { failureKind: polished.failureKind });
  }
  return {
    text: paragraphText(joinAutomaticConditionalParagraphs(cleanedText, polished.text)),
    polished: polished.polished,
    polishStatus: polished.status,
    ...(polished.reason ? { polishReason: polished.reason } : {}),
  };
}

function transcriptionPolishMetadata(
  result: FinalizedTranscriptionResult,
): Pick<
  import("./socket-protocol").TranscriptionEvent,
  "polished" | "polish_status" | "polish_reason"
> {
  if (result.polished === undefined) return {};
  return {
    polished: result.polished,
    ...(result.polishStatus ? { polish_status: result.polishStatus } : {}),
    ...(result.polishReason ? { polish_reason: result.polishReason } : {}),
  };
}

export function polishSurfaceForWaitOptions(
  options: WaitForInputOptions,
): STTPolishSurface | null {
  if (options.archiveSource === "voicebar") return "dictation";
  if (options.archiveSource === "voice_ask") return "voice_ask";
  return null;
}

export function warmPolishEndpointAtRecordingStart(
  options: {
    env?: STTPolishEnv;
    warm?: (env: STTPolishEnv) => Promise<STTPolishWarmupResult>;
    appendEvent?: typeof appendControlLayerEvent;
  } = {},
): void {
  const env = options.env ?? processingEnv();
  const warm = options.warm ?? warmPolishEndpoint;
  const appendEvent = options.appendEvent ?? appendControlLayerEvent;

  void warm(env).then(
    (result) => {
      appendEvent(
        "transcription.polish.warmup",
        {
          status: result.status,
          latency_ms: Math.round(result.latencyMs),
          error: result.error ?? null,
        },
        { topic: "voice.transcription" },
      );
    },
    (err) => {
      appendEvent(
        "transcription.polish.warmup",
        {
          status: "failed",
          latency_ms: null,
          error: err instanceof Error ? err.message : String(err),
        },
        { topic: "voice.transcription" },
      );
    },
  );
}

export interface NoSpeechGateResult {
  allowed: boolean;
  durationMs: number;
  rms: number;
  dbfs: number;
  reason?: "invalid-sample-rate" | "too-short" | "too-quiet";
}

export interface RecordingCaptureState {
  pause?: PausePolish;
  windows?: RecordingWindows;
  onStopSeen?: () => void;
  inputDevice?: RecordingInputDevice | null;
  inputDeviceSnapshot?: Promise<RecordingInputDevice | null>;
  recorderExited?: Promise<void>;
  physicalPressStop?: boolean;
  /** Only with VoiceBar's recorder: how far back from the end the click of that press may be. Null: nowhere. */
  clickWindowMs?: number | null;
  /** Locked PTT silence expiry keeps the complete archive and bounds only STT input. */
  pttSilenceTimeout?: true;
  /** The native silence drain ended without reliable classification of every sample. */
  pttUncheckedAudio?: true;
  /** End-exclusive sample offset of the last Silero speech chunk in captured mono 16 kHz PCM. */
  pttLastSpeechEndSample?: number;
  vadSpeechDetected?: boolean;
  noAnswerExpired?: "silence" | "unclassified";
  noAnswerStartedAtMs?: number;
  onCaptureStart?: () => void;
  /** Once, after the take's first captured chunk is kept: work that must not delay the microphone. */
  onFirstAudio?: () => void;
  onSpeechStart?: () => void;
  onRecordingHoldChange?: (engaged: boolean) => void;
  /** MICDROP2/3: a labelled loss. EOF evidence, or a CoreAudio report confirmed by a flat tail. */
  micDisconnect?: MicDisconnect;
  /** MICDROP3: a CoreAudio report the audio after it did not confirm. Journal-only, never shown. */
  unconfirmedDeviceLoss?: { reason: DeviceLossReason; eventOffsetMs: number };
  /** Recording pause: the take's paused spans, written to the archive as `paused_spans`. */
  pausedSpans?: RecordingPauseSpan[];
  /** c8-M3: sox reported CoreAudio buffer overruns (audio dropped before it reached us). */
  captureOverruns?: CaptureOverruns;
  /** c8-M3: the recorder's stderr reached EOF, so `captureOverruns` is final. */
  captureOverrunsFinal?: boolean;
  /** c8-M3: called once at stderr EOF; stamps the archive row if it already exists. */
  onCaptureOverrunsFinal?: () => void;
  /**
   * The take ended while paused. Its end is the Pause click, not the user's own end of speech, so STT, the
   * archive and recovery all keep the complete gated PCM: no trailing-silence trim and no physical-stop cut.
   */
  endedWhilePaused?: true;
  /**
   * Who owns this capture. Forwarded to Voice Bar on the `recording` state event.
   * AIDEV-NOTE: Voice Bar cannot otherwise distinguish a voice_ask capture from a dropped-ack
   * F5 press, so its late-record-start recovery claims the ask and auto-pastes the answer into
   * the frontmost app instead of returning it to the blocked caller.
   */
  archiveSource?: "voicebar" | "voice_ask";
  // VoiceBar's own recorder holds this take's sound; sox is the fallback.
  recorder?: RecorderSource;
}

// MICDROP2: each capture's generation, sent on its `recording` state event as `capture_id`.
let captureGeneration = 0;
// The live capture's sink for VoiceBar's CoreAudio device-loss evidence.
let activeDeviceLoss: { captureId: number; sink: (reason: DeviceLossReason) => void } | null = null;
// The live capture's pause control. Only push-to-talk takes can pause: a VAD take ends on its own silence.
type RecordingPauseOutcome = { outcome: "accept" | "noop" | "reject"; reason?: string };
let activeRecordingPause: { captureId: number; set: (paused: boolean, recorderSamples?: number) => RecordingPauseOutcome } | null = null;
let activeCaptureId: number | null = null;

/**
 * Pauses or resumes the live take. While paused no audio joins it (after a ~200 ms click tail) and the
 * silence deadline stands still; resume continues the same take. `captureId` guards a stale click.
 */
export function setRecordingPaused(paused: boolean, captureId?: number, recorderSamples?: number): RecordingPauseOutcome {
  if (captureId !== undefined && activeCaptureId !== null && captureId !== activeCaptureId) {
    return { outcome: "noop", reason: "stale capture" };
  }
  if (!activeRecordingPause) {
    return activeCaptureId === null
      ? { outcome: "noop", reason: "not recording" }
      : { outcome: "reject", reason: "pause needs push-to-talk" };
  }
  return activeRecordingPause.set(paused, recorderSamples);
}

/**
 * Records that capture `captureId`'s input device went away. Evidence only: the capture keeps
 * recording (MICDROP3). False when it is not the live capture.
 */
export function reportInputDeviceLost(reason: DeviceLossReason, captureId: number): boolean {
  if (!activeDeviceLoss || activeDeviceLoss.captureId !== captureId) return false;
  activeDeviceLoss.sink(reason);
  return true;
}

export function consumeCancelSignalForRecording(): boolean {
  const owned = recordingJobCancelled();
  if (owned !== undefined) return owned;
  if (!hasCancelSignal()) return false;
  clearCancelSignal();
  return true;
}

export interface VoiceBarRecordingArchiveInput {
  inputDevice?: RecordingInputDevice | null;
  audioBytes: Uint8Array;
  transcript: string | null;
  createdAt?: Date;
  source: "voicebar";
  silenceMode: SilenceMode;
  pushToEnd: boolean;
  durationMs: number;
  transcribedDurationMs?: number;
  backend: string;
  /** Polish outcome for this utterance, recorded in metadata provenance. */
  polishStatus?: STTPolishStatus | null;
  /** Injectable provenance probes — tests pass fakes so nothing shells out. */
  provenanceProbe?: RecordingProvenanceProbe;
}

export interface VoiceBarUntranscribedRecordingArchiveInput extends Omit<
  VoiceBarRecordingArchiveInput,
  "transcript"
> {
  reason: "cancelled" | "captured" | "recording-failed";
}

export interface WaitForInputOptions {
  archiveSource?: "voicebar" | "voice_ask";
  recorder?: RecorderSource;
  voiceAskArtifacts?: {
    promptDelivery: "text-only";
    agentTranscript: string;
    createdAt?: Date;
  } | {
    promptDelivery?: "audio";
    agentAudioBytes: Uint8Array;
    agentAudioFormat: "mp3";
    agentTranscript: string;
    agentTtsEngine: TextToSpeechEngine;
    agentTtsVoice: string;
    createdAt?: Date;
  };
  onCaptureStart?: () => void;
  onSpeechStart?: () => void;
  onRecordingHoldChange?: (engaged: boolean) => void;
  onArchiveCreated?: (archivePath: string) => void;
  /** Decoded PCM duration, excluding silence omitted by the existing STT input rule. */
  onCaptureEnd?: (transcribedDurationMs?: number) => void;
  onPhaseChange?: (phase: "transcribing") => void;
  onNoSpeech?: () => void;
  onNoAnswer?: (unclassified: boolean) => void;
  signal?: AbortSignal;
  /** Monotonic clock seam for receipt tests; production uses performance.now(). */
  monotonicNow?: () => number;
}

function readReceiptMonotonicNow(clock?: () => number): number | undefined {
  try {
    const value = clock ? clock() : performance.now();
    return Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function invokeCaptureObserver(
  observerName: "capture_start" | "first_audio" | "speech_start" | "recording_hold" | "no_speech" | "no_answer" | "phase_change",
  observer: (() => void) | undefined,
): void {
  if (!observer) return;
  try {
    observer();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(
      `[voicelayer] Capture ${observerName} observer failed: ${detail}`,
    );
    appendControlLayerEvent("capture.observer_failed", {
      observer: observerName,
      error: detail,
    });
  }
}

function invokeArchiveCreatedObserver(
  archivePath: string,
  observer: ((archivePath: string) => void) | undefined,
): void {
  if (!observer) return;
  try {
    observer(archivePath);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(
      `[voicelayer] Capture archive_created observer failed: ${detail}`,
    );
    appendControlLayerEvent("capture.observer_failed", {
      observer: "archive_created",
      error: detail,
      archive_path: archivePath,
    });
  }
}

function waitForInputAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error("voice input aborted");
  error.name = "AbortError";
  return error;
}

function throwIfWaitForInputAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw waitForInputAbortError(signal);
}

class RecordingFailureWithCapturedPcm extends Error {
  constructor(
    readonly originalError: Error,
    readonly pcmData: Uint8Array,
  ) {
    super(originalError.message);
    this.name = originalError.name;
    this.stack = originalError.stack;
  }
}

type STTFinalizeEnv = STTCorrectorEnv & STTPolishEnv;

interface WaitForInputArchiveInput {
  inputDevice?: RecordingInputDevice | null;
  options: WaitForInputOptions;
  audioBytes: Uint8Array;
  transcript: string | null;
  silenceMode: SilenceMode;
  pushToEnd: boolean;
  durationMs: number;
  transcribedDurationMs?: number;
  backend: string;
  polishStatus?: STTPolishStatus | null;
}

export interface VoiceAskCaptureArchiveInput {
  inputDevice?: RecordingInputDevice | null;
  options: WaitForInputOptions;
  audioBytes: Uint8Array;
  silenceMode: SilenceMode;
  pushToEnd: boolean;
  durationMs: number;
  transcribedDurationMs?: number;
  provenanceProbe?: RecordingProvenanceProbe;
}

export interface VoiceAskArchiveFinalizationInput {
  transcript: string;
  backend: string;
  transcribedDurationMs?: number;
  polishStatus?: STTPolishStatus | null;
  provenanceProbe?: RecordingProvenanceProbe;
}

interface VoiceBarRecordingMetadata {
  input_device_name?: string;
  input_device_uid?: string | null;
  id: string;
  created_at: string;
  source: "voicebar";
  mode: "vad" | "ptt";
  silence_mode: SilenceMode;
  duration_ms: number;
  raw_duration_ms: number;
  transcribed_duration_ms: number;
  sample_rate: number;
  channels: number;
  backend: string;
  language_mode: string;
  voicelayer_transcript_chars: number;
  transcription_status: "transcribed" | "cancelled" | "captured" | "recording-failed";
  audio_sha256: string;
  app_version: string | null;
  app_build: RecordingAppBuild;
  transcribed_by?: RecordingAppBuild;
  provenance: RecordingProvenance;
  schema_version: number;
}

const VOICE_ASK_ARTIFACT_NAMES = {
  agent_audio: "agent-audio.mp3",
  agent_transcript: "agent-transcript.txt",
  user_audio: "audio.wav",
  user_transcript: "voicelayer-transcript.txt",
} as const;

interface VoiceAskRecordingMetadata {
  input_device_name?: string;
  input_device_uid?: string | null;
  id: string;
  created_at: string;
  source: "voice_ask";
  mode: "vad" | "ptt";
  silence_mode: SilenceMode;
  duration_ms: number;
  raw_duration_ms: number;
  transcribed_duration_ms: number;
  sample_rate: number;
  channels: number;
  backend: string | null;
  agent_tts_engine: TextToSpeechEngine | null;
  agent_tts_voice: string | null;
  language_mode: string;
  transcription_status: "captured" | "transcribed";
  retention_policy: "indefinite";
  voicelayer_transcript_chars: number;
  agent_transcript_chars: number;
  user_transcript_chars: number;
  audio_sha256: string;
  agent_audio_sha256: string | null;
  user_audio_sha256: string;
  artifacts: Omit<typeof VOICE_ASK_ARTIFACT_NAMES, "agent_audio"> & { agent_audio: "agent-audio.mp3" | null };
  prompt_delivery?: "text-only";
  app_version: string | null;
  app_build: RecordingAppBuild;
  transcribed_by?: RecordingAppBuild;
  provenance: RecordingProvenance;
  schema_version: 4 | 5;
}

function resolvedRecordingsArchiveRoot(): string {
  const root = recordingsArchiveRoot();
  try {
    return realpathSync(root);
  } catch {
    return resolve(root);
  }
}

function requireArchivedRecordingAudioPath(audioPath: string): string {
  const trimmed = audioPath.trim();
  if (!trimmed) {
    throw new Error("Archived recording audio path is required.");
  }

  let resolvedAudioPath: string;
  try {
    resolvedAudioPath = realpathSync(trimmed);
  } catch (err) {
    throw new Error(
      `Archived recording audio does not exist: ${trimmed} (${err instanceof Error ? err.message : String(err)}).`,
    );
  }

  if (basename(resolvedAudioPath) !== "audio.wav") {
    throw new Error(
      `Archived recording path must point to an audio.wav file: ${trimmed}`,
    );
  }

  const archiveRoot = resolvedRecordingsArchiveRoot();
  const relativePath = relative(archiveRoot, resolvedAudioPath);
  if (
    !relativePath ||
    relativePath.startsWith("..") ||
    isAbsolute(relativePath)
  ) {
    throw new Error(
      `Archived recording path must be inside ${archiveRoot}: ${trimmed}`,
    );
  }

  return resolvedAudioPath;
}

function readAscii(data: Uint8Array, start: number, end: number): string {
  return Buffer.from(data.subarray(start, end)).toString("ascii");
}

function wavHeaderValidationError(
  path: string,
  header: Uint8Array,
  fileSize: number,
): string | null {
  if (fileSize < 44 || header.byteLength < 44) {
    return `Retained recording is not a valid WAV: ${path} is ${fileSize} bytes, expected at least a 44-byte RIFF/WAVE header. The file was kept so you can inspect or replace it.`;
  }
  if (
    readAscii(header, 0, 4) !== "RIFF" ||
    readAscii(header, 8, 12) !== "WAVE"
  ) {
    return `Retained recording is not a valid WAV: ${path} is missing the RIFF/WAVE header. The file was kept so you can inspect or replace it.`;
  }
  if (readAscii(header, 36, 40) !== "data") {
    return `Retained recording is not a valid WAV: ${path} is missing the PCM data chunk. The file was kept so you can inspect or replace it.`;
  }

  const view = new DataView(
    header.buffer,
    header.byteOffset,
    header.byteLength,
  );
  const dataSize = view.getUint32(40, true);
  if (dataSize === 0) {
    return `Retained recording is not a valid WAV: ${path} contains no audio data. The file was kept so you can retry after making a new recording.`;
  }
  if (dataSize > fileSize - 44) {
    return `Retained recording is not a valid WAV: ${path} is truncated (${fileSize - 44} audio bytes on disk, header expects ${dataSize}). The file was kept so you can inspect or replace it.`;
  }

  return null;
}

function repairRetainedWavHeader(
  path: string,
  data: Buffer,
  dataSize: number,
): Buffer {
  if (dataSize > 0xffffffff - 36) {
    throw new Error(
      `Retained recording is too large to repair as WAV: ${path} has ${dataSize} audio bytes on disk.`,
    );
  }
  const repaired = Buffer.from(data);
  repaired.writeUInt32LE(36 + dataSize, 4);
  repaired.writeUInt32LE(dataSize, 40);
  atomicWriteFile(path, repaired);
  return repaired;
}

function requireValidRetainedWav(path: string): { data: Buffer; repaired: boolean } {
  let data: Buffer;
  try {
    data = readFileSync(path);
  } catch (err) {
    throw new Error(
      `Retained recording is not a valid WAV: could not read ${path} (${err instanceof Error ? err.message : String(err)}).`,
    );
  }

  const validationError = wavHeaderValidationError(path, data, data.byteLength);
  if (validationError) {
    throw new Error(validationError);
  }

  const headerDataSize = data.readUInt32LE(40);
  const audioBytesOnDisk = data.byteLength - 44;
  if (audioBytesOnDisk > headerDataSize) {
    return { data: repairRetainedWavHeader(path, data, audioBytesOnDisk), repaired: true };
  }
  return { data, repaired: false };
}

function retainedRetranscriptionError(path: string, err: unknown): Error {
  const detail = err instanceof Error ? err.message : String(err);
  return new Error(
    `Could not retranscribe the retained recording. The retained WAV was kept at ${path}; retry "transcribe last recording" after the speech backend is available. Backend error: ${detail}`,
  );
}

function writeAllSync(fd: number, data: Uint8Array, position: number): void {
  let writtenTotal = 0;
  while (writtenTotal < data.byteLength) {
    const written = writeSync(
      fd,
      data,
      writtenTotal,
      data.byteLength - writtenTotal,
      position + writtenTotal,
    );
    if (written <= 0) {
      throw new Error("Failed to write retained recording data");
    }
    writtenTotal += written;
  }
}

function readWavDataSizeFromFd(fd: number, path: string): number {
  const header = Buffer.alloc(44);
  const bytesRead = readSync(fd, header, 0, header.byteLength, 0);
  if (bytesRead < header.byteLength) {
    throw new Error(
      `Retained recording is not a valid WAV: ${path} is missing a complete header`,
    );
  }
  const validationError = wavHeaderValidationError(
    path,
    header,
    fstatSync(fd).size,
  );
  if (validationError) {
    throw new Error(validationError);
  }
  return header.readUInt32LE(40);
}

function writeWavSizeHeader(fd: number, dataSize: number): void {
  const riffSize = Buffer.alloc(4);
  riffSize.writeUInt32LE(36 + dataSize, 0);
  const dataSizeBytes = Buffer.alloc(4);
  dataSizeBytes.writeUInt32LE(dataSize, 0);
  writeAllSync(fd, riffSize, 4);
  writeAllSync(fd, dataSizeBytes, 40);
}

function appendPcmChunkToRetainedWav(
  path: string,
  chunk: Uint8Array,
  shouldFsync: boolean,
): void {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r+");
    const fileSize = fstatSync(fd).size;
    let previousDataSize = readWavDataSizeFromFd(fd, path);
    const logicalSize = 44 + previousDataSize;
    if (fileSize < logicalSize) {
      throw new Error(
        `Retained recording is not a valid WAV: ${path} is truncated (${fileSize - 44} audio bytes on disk, header expects ${previousDataSize})`,
      );
    }
    if (fileSize > logicalSize) {
      previousDataSize = fileSize - 44;
    }

    const nextDataSize = previousDataSize + chunk.byteLength;
    writeAllSync(fd, chunk, 44 + previousDataSize);
    writeWavSizeHeader(fd, nextDataSize);
    if (shouldFsync) {
      fsyncSync(fd);
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function archiveVoiceBarRecording(
  input: VoiceBarRecordingArchiveInput,
): string | null {
  if (!input.transcript || input.transcript.trim().length === 0) {
    return null;
  }

  return writeVoiceBarRecordingArchive({
    ...input,
    transcript: input.transcript,
    transcriptionStatus: "transcribed",
  });
}

export function archiveVoiceBarUntranscribedRecording(
  input: VoiceBarUntranscribedRecordingArchiveInput,
): string {
  return writeVoiceBarRecordingArchive({
    ...input,
    transcript: null,
    transcriptionStatus: input.reason,
  });
}

// How long sound that could be neither written nor archived waits in memory for the next try, as in VoiceBar.
export const lateSoundRetry = { ms: 30_000 };

// Sound that reached the daemon only after its take was over: kept as a recording of its own, untranscribed. VoiceBar
// has let go of it, so it is a file first, and that file goes only once the archive has it (`src/kept-takes.ts`).
// On a full disk neither may work: then it stays in memory, and both are tried again until one does.
function archiveLateSound(
  pcm: Uint8Array, silenceMode: SilenceMode, inputDevice?: RecordingInputDevice | null, createdAt = new Date(),
): void {
  if (pcm.byteLength === 0) return;
  const durationMs = pcmDurationMs(pcm);
  const audioBytes = createWavBuffer(pcm);
  let file: string | null = join(keptTakesDirectory(), `kept-${createdAt.getTime()}-captured-${randomBytes(8).toString("hex")}.wav`);
  try {
    mkdirSync(keptTakesDirectory(), { recursive: true, mode: 0o700 });
    writeFileSync(`${file}.partial`, audioBytes, { mode: 0o600, flush: true });
    renameSync(`${file}.partial`, file);
  } catch (error) {
    console.error(`[voicelayer] Late sound could not be written before archiving: ${archiveDiagnosticReason(error)}`);
    try { rmSync(`${file}.partial`, { force: true }); } catch { /* Its folder is not there either. */ }
    file = null;
  }
  try {
    const path = archiveVoiceBarUntranscribedRecording({
      createdAt, inputDevice, audioBytes, source: "voicebar", silenceMode, pushToEnd: true,
      durationMs, backend: "not-transcribed", reason: "captured",
    });
    if (file) unlinkSync(file);
    console.error(`[voicelayer] Sound that arrived after its take had ended is kept as its own recording (${durationMs} ms)`);
    broadcast({ type: "archive_metadata_updated", recording_path: join(path, "audio.wav") });
  } catch (error) {
    console.error(`[voicelayer] Sound that arrived after its take could not be archived yet, ${file ? "its file stays" : "it stays in memory"} (${durationMs} ms): ${archiveDiagnosticReason(error)}`);
    if (!file) setTimeout(() => archiveLateSound(pcm, silenceMode, inputDevice, createdAt), lateSoundRetry.ms);
  }
}

async function readWholeRecording(recorder: VoiceBarRecorder): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for await (const part of recorder.stdout) parts.push(new Uint8Array(part));
  return toTakePCM(flattenChunks(parts), recorder.sampleRate, recorder.channels);
}

// 16-bit sound of any rate and channel count as the archive keeps it: 16 kHz mono.
export function toTakePCM(sound: Uint8Array, sampleRate: number, channels: number): Uint8Array {
  const frameBytes = channels * BYTES_PER_SAMPLE;
  const whole = sound.slice(0, sound.byteLength - (sound.byteLength % frameBytes));
  const mono = channels === CHANNELS ? whole : downmixPCM16ToMono(whole, channels);
  return sampleRate === SAMPLE_RATE ? mono : resamplePCM16(mono, sampleRate, SAMPLE_RATE);
}

// A resume inside a chunk leaves a shorter one. Silero needs a whole one; the take keeps the short one.
function wholeVADChunk(chunk: Uint8Array): Uint8Array {
  if (chunk.byteLength >= VAD_CHUNK_BYTES) return chunk;
  const whole = new Uint8Array(VAD_CHUNK_BYTES);
  whole.set(chunk);
  return whole;
}

function writeVoiceBarRecordingArchive(
  input: VoiceBarRecordingArchiveInput & {
    transcriptionStatus: VoiceBarRecordingMetadata["transcription_status"];
  },
): string {
  const createdAt = input.createdAt ?? new Date();
  const createdAtIso = createdAt.toISOString();
  const id = archiveId(createdAt);
  const archiveRoot = recordingsArchiveRoot();
  const dayDir = join(archiveRoot, createdAtIso.slice(0, 10));
  const stagingDir = join(dayDir, `.tmp-${id}`);
  const finalDir = join(dayDir, id);
  const languageMode = getLanguageModeFromEnv();
  const provenance = buildRecordingProvenance({
    backend: input.backend,
    languageMode,
    polishStatus: input.polishStatus,
    probe: input.provenanceProbe,
  });
  const metadata: VoiceBarRecordingMetadata = {
    ...(input.inputDevice ? { input_device_name: input.inputDevice.name, input_device_uid: input.inputDevice.uid } : {}),
    id,
    created_at: createdAtIso,
    source: input.source,
    mode: input.pushToEnd ? "ptt" : "vad",
    silence_mode: input.silenceMode,
    duration_ms: input.durationMs,
    raw_duration_ms: input.durationMs,
    transcribed_duration_ms: input.transcribedDurationMs ?? input.durationMs,
    sample_rate: SAMPLE_RATE,
    channels: CHANNELS,
    backend: input.backend,
    language_mode: languageMode,
    voicelayer_transcript_chars: input.transcript?.length ?? 0,
    transcription_status: input.transcriptionStatus,
    audio_sha256: createHash("sha256").update(input.audioBytes).digest("hex"),
    app_version: provenance.app_version,
    app_build: recordingAppBuild(),
    ...(input.transcript ? { transcribed_by: recordingAppBuild() } : {}),
    provenance,
    schema_version: 2,
  };

  try {
    mkdirSync(dayDir, { recursive: true, mode: 0o700 });
    fsyncPath(archiveRoot);
    mkdirSync(stagingDir, { mode: 0o700 });
    atomicWriteFile(join(stagingDir, "audio.wav"), input.audioBytes);
    if (input.transcript) {
      atomicWriteFile(
        join(stagingDir, "voicelayer-transcript.txt"),
        input.transcript,
      );
    }
    atomicWriteFile(
      join(stagingDir, "metadata.json"),
      `${JSON.stringify(metadata, null, 2)}\n`,
    );
    renameSync(stagingDir, finalDir);
    fsyncPath(dayDir);
  } catch (err) {
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {}
    throw err;
  }

  return finalDir;
}

function requireVoiceAskArtifacts(options: WaitForInputOptions) {
  const artifacts = options.voiceAskArtifacts;
  if (
    options.archiveSource !== "voice_ask" ||
    !artifacts ||
    (artifacts.promptDelivery !== "text-only" && (artifacts.agentAudioFormat !== "mp3" ||
      artifacts.agentAudioBytes.byteLength === 0)) ||
    !artifacts.agentTranscript.trim()
  ) {
    throw new Error(
      "voice_ask archive requires immutable agent audio and transcript artifacts",
    );
  }
  if (artifacts.promptDelivery !== "text-only" && (!artifacts.agentTtsEngine || !artifacts.agentTtsVoice.trim())) {
    throw new Error(
      "voice_ask archive requires actual-used TTS engine and voice",
    );
  }
  return artifacts;
}

export function archiveVoiceAskCapture(
  input: VoiceAskCaptureArchiveInput,
): string {
  const artifacts = requireVoiceAskArtifacts(input.options);

  const createdAt = artifacts.createdAt ?? new Date();
  const createdAtIso = createdAt.toISOString();
  const id = archiveId(createdAt);
  const archiveRoot = recordingsArchiveRoot();
  const dayDir = join(archiveRoot, createdAtIso.slice(0, 10));
  const stagingDir = join(dayDir, `.tmp-${id}`);
  const finalDir = join(dayDir, id);
  const agentAudioBytes = artifacts.promptDelivery === "text-only" ? null : artifacts.agentAudioBytes;
  const userAudioSha256 = createHash("sha256")
    .update(input.audioBytes)
    .digest("hex");
  const languageMode = getLanguageModeFromEnv();
  const provenance = buildRecordingProvenance({
    // The transcript does not exist yet at capture time — the backend that
    // produced it is stamped in by finalizeVoiceAskArchive().
    backend: null,
    languageMode,
    probe: input.provenanceProbe,
  });
  const metadata: VoiceAskRecordingMetadata = {
    ...(input.inputDevice ? { input_device_name: input.inputDevice.name, input_device_uid: input.inputDevice.uid } : {}),
    id,
    created_at: createdAtIso,
    source: "voice_ask",
    mode: input.pushToEnd ? "ptt" : "vad",
    silence_mode: input.silenceMode,
    duration_ms: input.durationMs,
    raw_duration_ms: input.durationMs,
    transcribed_duration_ms: input.transcribedDurationMs ?? input.durationMs,
    sample_rate: SAMPLE_RATE,
    channels: CHANNELS,
    backend: null,
    agent_tts_engine: artifacts.promptDelivery === "text-only" ? null : artifacts.agentTtsEngine,
    agent_tts_voice: artifacts.promptDelivery === "text-only" ? null : artifacts.agentTtsVoice,
    language_mode: languageMode,
    transcription_status: "captured",
    retention_policy: "indefinite",
    voicelayer_transcript_chars: 0,
    agent_transcript_chars: artifacts.agentTranscript.length,
    user_transcript_chars: 0,
    audio_sha256: userAudioSha256,
    agent_audio_sha256: agentAudioBytes ? createHash("sha256").update(agentAudioBytes).digest("hex") : null,
    user_audio_sha256: userAudioSha256,
    artifacts: { ...VOICE_ASK_ARTIFACT_NAMES, agent_audio: agentAudioBytes ? VOICE_ASK_ARTIFACT_NAMES.agent_audio : null },
    ...(agentAudioBytes ? {} : { prompt_delivery: "text-only" as const }),
    app_version: provenance.app_version,
    app_build: recordingAppBuild(),
    provenance,
    schema_version: artifacts.promptDelivery === "text-only" ? 5 : 4,
  };

  let stagingCreated = false;
  try {
    mkdirSync(dayDir, { recursive: true, mode: 0o700 });
    fsyncPath(archiveRoot);
    mkdirSync(stagingDir, { mode: 0o700 });
    stagingCreated = true;
    if (agentAudioBytes) atomicWriteFile(
      join(stagingDir, VOICE_ASK_ARTIFACT_NAMES.agent_audio), agentAudioBytes,
    );
    atomicWriteFile(
      join(stagingDir, VOICE_ASK_ARTIFACT_NAMES.agent_transcript),
      artifacts.agentTranscript,
    );
    atomicWriteFile(
      join(stagingDir, VOICE_ASK_ARTIFACT_NAMES.user_audio),
      input.audioBytes,
    );
    atomicWriteFile(
      join(stagingDir, "metadata.json"),
      `${JSON.stringify(metadata, null, 2)}\n`,
    );
    renameSync(stagingDir, finalDir);
    fsyncPath(dayDir);
  } catch (err) {
    if (stagingCreated) {
      try {
        rmSync(stagingDir, { recursive: true, force: true });
      } catch {}
    }
    throw err;
  }

  return finalDir;
}

/**
 * A voice_ask metadata.json as found on disk: schema_version is whatever that
 * recording was written with, and `provenance` is absent on pre-v4 archives.
 */
type StoredVoiceAskRecordingMetadata = Omit<
  VoiceAskRecordingMetadata,
  "schema_version" | "provenance"
> & {
  schema_version: number;
  provenance?: RecordingProvenance;
};

function requireVoiceAskArchiveDirectory(archivePath: string): {
  path: string;
  metadata: StoredVoiceAskRecordingMetadata;
} {
  const resolvedPath = realpathSync(archivePath);
  const archiveRoot = resolvedRecordingsArchiveRoot();
  const relativePath = relative(archiveRoot, resolvedPath);
  if (
    !relativePath ||
    relativePath.startsWith("..") ||
    isAbsolute(relativePath)
  ) {
    throw new Error(
      `voice_ask archive path must be inside ${archiveRoot}: ${archivePath}`,
    );
  }

  // Read as a widened schema_version: a v3 capture on disk must still finalize
  // (every recording is kept); v5 represents a text-only question.
  const metadata = JSON.parse(
    readFileSync(join(resolvedPath, "metadata.json"), "utf8"),
  ) as StoredVoiceAskRecordingMetadata;
  if (
    metadata.source !== "voice_ask" ||
    // v4 adds provenance; v5 explicitly has no synthesized question audio.
    (metadata.schema_version !== 3 && metadata.schema_version !== 4 && metadata.schema_version !== 5) ||
    metadata.id !== basename(resolvedPath)
  ) {
    throw new Error(`Invalid voice_ask archive metadata: ${archivePath}`);
  }
  return { path: resolvedPath, metadata };
}

export function finalizeVoiceAskArchive(
  archivePath: string,
  input: VoiceAskArchiveFinalizationInput,
): string {
  if (!input.transcript.trim()) {
    throw new Error("voice_ask archive transcript must not be empty");
  }
  if (!input.backend.trim()) {
    throw new Error("voice_ask archive backend must not be empty");
  }

  const archive = requireVoiceAskArchiveDirectory(archivePath);
  if (archive.metadata.transcription_status !== "captured") {
    throw new Error(`voice_ask archive is already finalized: ${archivePath}`);
  }
  const metadata: VoiceAskRecordingMetadata = {
    ...archive.metadata,
    app_build: archive.metadata.app_build ?? recordingAppBuild({}),
    transcribed_by: recordingAppBuild(),
    ...(input.transcribedDurationMs === undefined
      ? {}
      : { transcribed_duration_ms: input.transcribedDurationMs }),
    backend: input.backend,
    transcription_status: "transcribed",
    voicelayer_transcript_chars: input.transcript.length,
    user_transcript_chars: input.transcript.length,
    provenance: buildRecordingProvenance({
      backend: input.backend,
      languageMode:
        archive.metadata.provenance?.language_mode ??
        archive.metadata.language_mode,
      polishStatus: input.polishStatus,
      probe: input.provenanceProbe,
    }),
    schema_version: archive.metadata.prompt_delivery === "text-only" ? 5 : 4,
  };
  commitTranscriptPair(archive.path, input.transcript, metadata);
  return archivePath;
}

export function archiveWaitForInputRecording(
  input: WaitForInputArchiveInput,
): string | null {
  if (input.options.archiveSource === "voicebar") {
    throwIfWaitForInputAborted(input.options.signal);
    return archiveVoiceBarRecording({
      inputDevice: input.inputDevice,
      audioBytes: input.audioBytes,
      transcript: input.transcript,
      source: input.options.archiveSource,
      silenceMode: input.silenceMode,
      pushToEnd: input.pushToEnd,
      durationMs: input.durationMs,
      transcribedDurationMs: input.transcribedDurationMs,
      backend: input.backend,
      polishStatus: input.polishStatus,
    });
  }

  if (input.options.archiveSource !== "voice_ask") return null;
  if (!input.transcript?.trim()) return null;
  const archivePath = archiveVoiceAskCapture({
    inputDevice: input.inputDevice,
    options: input.options,
    audioBytes: input.audioBytes,
    silenceMode: input.silenceMode,
    pushToEnd: input.pushToEnd,
    durationMs: input.durationMs,
    transcribedDurationMs: input.transcribedDurationMs,
  });
  return finalizeVoiceAskArchive(archivePath, {
    transcript: input.transcript,
    backend: input.backend,
    transcribedDurationMs: input.transcribedDurationMs,
    polishStatus: input.polishStatus,
  });
}

export interface CaptureFailure {
  type: "broken-mic";
  message: string;
}

export interface PushToEndSpeechGateResult {
  detected: boolean;
  speechChunks: number;
  totalChunks: number;
}

interface PushToEndSpeechGateOptions {
  processChunk?: (chunk: Uint8Array) => Promise<number>;
  reset?: () => Promise<void>;
  isSpeechPredicate?: (probability: number) => boolean;
  minSpeechChunks?: number;
}

export function evaluateNoSpeechGate(
  pcmData: Uint8Array,
  sampleRate = SAMPLE_RATE,
): NoSpeechGateResult {
  const rms = calculateRMS(pcmData);
  const dbfs = rms > 0 ? 20 * Math.log10(rms / 32768) : -Infinity;
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    return {
      allowed: false,
      durationMs: 0,
      rms,
      dbfs,
      reason: "invalid-sample-rate",
    };
  }

  const samples = Math.floor(pcmData.byteLength / BYTES_PER_SAMPLE);
  const durationMs = Math.round((samples / sampleRate) * 1000);

  if (durationMs < MIN_TRANSCRIBE_DURATION_MS) {
    return { allowed: false, durationMs, rms, dbfs, reason: "too-short" };
  }
  if (
    dbfs < MIN_TRANSCRIBE_DBFS &&
    (rms === 0 || durationMs < MIN_LOW_ENERGY_TRANSCRIBE_DURATION_MS)
  ) {
    return { allowed: false, durationMs, rms, dbfs, reason: "too-quiet" };
  }
  return { allowed: true, durationMs, rms, dbfs };
}

export interface STTTrimResult {
  pcmData: Uint8Array;
  trimmed: boolean;
  rawDurationMs: number;
  transcribedDurationMs: number;
}

function pcmDurationMs(pcmData: Uint8Array, sampleRate = SAMPLE_RATE): number {
  const samples = Math.floor(pcmData.byteLength / BYTES_PER_SAMPLE);
  return Math.round((samples / sampleRate) * 1000);
}

type TrimWindowKind = "inactive" | "speech" | "quiet-speechlike";

function classifyTrimWindow(pcmData: Uint8Array): TrimWindowKind {
  const sampleCount = Math.floor(pcmData.byteLength / BYTES_PER_SAMPLE);
  if (sampleCount === 0) return "inactive";

  const view = new DataView(
    pcmData.buffer,
    pcmData.byteOffset,
    pcmData.byteLength,
  );
  let sumSquares = 0;
  let peak = 0;
  let zeroCrossings = 0;
  let previousSign = 0;
  let hasPreviousSign = false;

  for (let i = 0; i < sampleCount; i++) {
    const sample = view.getInt16(i * BYTES_PER_SAMPLE, true);
    const absSample = Math.abs(sample);
    sumSquares += sample * sample;
    peak = Math.max(peak, absSample);

    const sign = sample > 0 ? 1 : sample < 0 ? -1 : 0;
    if (sign !== 0) {
      if (hasPreviousSign && sign !== previousSign) {
        zeroCrossings += 1;
      }
      previousSign = sign;
      hasPreviousSign = true;
    }
  }

  const rms = Math.sqrt(sumSquares / sampleCount);
  if (rms >= TRAILING_SILENCE_TRIM_THRESHOLD_RMS) return "speech";

  const zeroCrossingRate = zeroCrossings / sampleCount;
  const speechlikeZeroCrossing =
    zeroCrossingRate <= TRAILING_SILENCE_TRIM_SPEECHLIKE_MAX_ZCR;
  if (
    rms >= TRAILING_SILENCE_TRIM_SPEECHLIKE_MIN_RMS &&
    peak >= TRAILING_SILENCE_TRIM_SPEECHLIKE_MIN_PEAK &&
    speechlikeZeroCrossing
  ) {
    return "speech";
  }

  if (
    rms >= TRAILING_SILENCE_TRIM_QUIET_SPEECHLIKE_MIN_RMS &&
    peak >= TRAILING_SILENCE_TRIM_QUIET_SPEECHLIKE_MIN_PEAK &&
    speechlikeZeroCrossing
  ) {
    return "quiet-speechlike";
  }

  return "inactive";
}

function isActiveTrimWindow(pcmData: Uint8Array): boolean {
  return classifyTrimWindow(pcmData) !== "inactive";
}

export function trimTrailingSilenceForSTT(
  pcmData: Uint8Array,
  pushToEnd: boolean,
  sampleRate = SAMPLE_RATE,
): STTTrimResult {
  const rawDurationMs = pcmDurationMs(pcmData, sampleRate);
  // Manual-stop captures can contain a long quiet tail before the explicit
  // stop signal; VAD captures already end at their silence boundary.
  if (!pushToEnd || pcmData.byteLength === 0) {
    return {
      pcmData,
      trimmed: false,
      rawDurationMs,
      transcribedDurationMs: rawDurationMs,
    };
  }

  const windowBytes = Math.floor(
    (sampleRate * TRAILING_SILENCE_TRIM_WINDOW_MS * BYTES_PER_SAMPLE) / 1000,
  );
  const alignedWindowBytes = Math.max(
    BYTES_PER_SAMPLE,
    Math.floor(windowBytes / BYTES_PER_SAMPLE) * BYTES_PER_SAMPLE,
  );

  // TRIM2 (Etan's #1 law): the trim end is never before the last speech or
  // quiet-speechlike window anywhere in the capture. A tail is trimmable only
  // when every window after that point is inactive.
  let lastActiveEnd = 0;
  for (
    let offset = 0;
    offset < pcmData.byteLength;
    offset += alignedWindowBytes
  ) {
    const windowEnd = Math.min(offset + alignedWindowBytes, pcmData.byteLength);
    if (isActiveTrimWindow(pcmData.subarray(offset, windowEnd))) {
      lastActiveEnd = windowEnd;
    }
  }

  if (lastActiveEnd === 0) {
    return {
      pcmData,
      trimmed: false,
      rawDurationMs,
      transcribedDurationMs: rawDurationMs,
    };
  }

  const padBytes = Math.floor(
    (sampleRate * TRAILING_SILENCE_TRIM_PAD_MS * BYTES_PER_SAMPLE) / 1000,
  );
  const trimEnd = Math.min(pcmData.byteLength, lastActiveEnd + padBytes);
  const quietTailMs = pcmDurationMs(pcmData.slice(trimEnd), sampleRate);
  if (quietTailMs < TRAILING_SILENCE_TRIM_MIN_QUIET_MS) {
    return {
      pcmData,
      trimmed: false,
      rawDurationMs,
      transcribedDurationMs: rawDurationMs,
    };
  }

  const trimmedPcm = pcmData.slice(0, trimEnd);
  return {
    pcmData: trimmedPcm,
    trimmed: true,
    rawDurationMs,
    transcribedDurationMs: pcmDurationMs(trimmedPcm, sampleRate),
  };
}

// AIDEV-NOTE: F1, reported 2026-09-27: distinguish capture duration from speech. Estimate at 250 ms
// trim-window grain, using the same speech classifier as the trailing-silence trim: a
// quiet speech-like window counts only beside an active one. Pauses shorter than a window
// are not resolved, so the History calls it "≈ spoken".
export function measureSpokenDurationMs(
  pcmData: Uint8Array,
  sampleRate = SAMPLE_RATE,
): number {
  const windowBytes = Math.max(
    BYTES_PER_SAMPLE,
    Math.floor((sampleRate * TRAILING_SILENCE_TRIM_WINDOW_MS) / 1000) *
      BYTES_PER_SAMPLE,
  );
  const kinds: TrimWindowKind[] = [];
  const sizes: number[] = [];
  for (let offset = 0; offset < pcmData.byteLength; offset += windowBytes) {
    const window = pcmData.subarray(
      offset,
      Math.min(offset + windowBytes, pcmData.byteLength),
    );
    kinds.push(classifyTrimWindow(window));
    sizes.push(window.byteLength);
  }
  let spokenBytes = 0;
  for (let index = 0; index < kinds.length; index++) {
    const kind = kinds[index];
    const counts =
      kind === "speech" ||
      (kind === "quiet-speechlike" &&
        ((index > 0 && kinds[index - 1] !== "inactive") ||
          (index + 1 < kinds.length && kinds[index + 1] !== "inactive")));
    if (counts) spokenBytes += sizes[index];
  }
  return pcmDurationMs(pcmData.subarray(0, spokenBytes), sampleRate);
}

/** Writes `spoken_duration_ms` into an archive entry. Callers run it after the transcript is delivered. */
export function recordArchivedSpokenDuration(
  audioPath: string,
  pcmData: Uint8Array,
): void {
  const spokenDurationMs = measureSpokenDurationMs(pcmData);
  // Required: a missing entry throws, so the caller never announces a write that did not happen.
  updateArchivedRecordingMetadata(
    audioPath,
    (metadata) => {
      metadata.spoken_duration_ms = spokenDurationMs;
    },
    true,
  );
}

export function classifyCaptureFailure(
  gate: NoSpeechGateResult,
): CaptureFailure | null {
  if (
    gate.reason === "too-quiet" &&
    gate.rms === 0 &&
    gate.durationMs >= MIN_TRANSCRIBE_DURATION_MS
  ) {
    return {
      type: "broken-mic",
      message: "Microphone returned silence",
    };
  }
  return null;
}

export async function evaluatePushToEndSpeechGate(
  pcmData: Uint8Array,
  options: PushToEndSpeechGateOptions = {},
): Promise<PushToEndSpeechGateResult> {
  const processChunk = options.processChunk ?? processVADChunk;
  const reset = options.reset ?? resetVAD;
  const isSpeechPredicate = options.isSpeechPredicate ?? isSpeech;
  const minSpeechChunks =
    options.minSpeechChunks ?? MIN_PUSH_TO_END_SPEECH_CHUNKS;

  if (pcmData.byteLength === 0) {
    return { detected: false, speechChunks: 0, totalChunks: 0 };
  }

  await reset();

  let speechChunks = 0;
  let totalChunks = 0;
  for (let offset = 0; offset < pcmData.byteLength; offset += VAD_CHUNK_BYTES) {
    const chunk = new Uint8Array(VAD_CHUNK_BYTES);
    chunk.set(
      pcmData.subarray(
        offset,
        Math.min(offset + VAD_CHUNK_BYTES, pcmData.byteLength),
      ),
    );
    const probability = await processChunk(chunk);
    totalChunks++;
    if (!isSpeechPredicate(probability)) continue;

    speechChunks++;
    if (speechChunks >= minSpeechChunks) {
      return { detected: true, speechChunks, totalChunks };
    }
  }

  return { detected: false, speechChunks, totalChunks };
}

function flattenChunks(chunks: Uint8Array[]): Uint8Array {
  const totalBytes = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const flat = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    flat.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return flat;
}

class IncrementalRecoveryWavWriter {
  private static readonly fsyncChunkInterval = 10;
  private initialized = false;
  private chunksSinceFsync = 0;

  constructor(private readonly polishSurface: STTPolishSurface | null) {}

  appendCapturedChunk(chunk: Uint8Array, allChunks: Uint8Array[]): void {
    if (chunk.byteLength === 0) return;
    if (!this.initialized || !existsSync(retainedRecordingFilePath())) {
      this.flushSnapshot(allChunks);
      this.initialized = true;
      return;
    }

    try {
      const shouldFsync =
        this.chunksSinceFsync + 1 >=
        IncrementalRecoveryWavWriter.fsyncChunkInterval;
      appendPcmChunkToRetainedWav(
        retainedRecordingFilePath(),
        chunk,
        shouldFsync,
      );
      this.chunksSinceFsync = shouldFsync ? 0 : this.chunksSinceFsync + 1;
    } catch {
      this.flushSnapshot(allChunks);
    }
  }

  flushSnapshot(chunks: Uint8Array[]): void {
    const pcmData = flattenChunks(chunks);
    if (pcmData.byteLength === 0) return;
    retainLastCaptureForRecovery(createWavBuffer(pcmData), this.polishSurface);
    this.initialized = true;
    this.chunksSinceFsync = 0;
  }
}

export function selectChunksWithPreRoll(
  chunks: Uint8Array[],
  firstSpeechChunkIndex: number,
  preRollChunks = PRE_ROLL_CHUNKS,
): Uint8Array[] {
  if (chunks.length === 0) return [];
  if (firstSpeechChunkIndex <= 0) return [...chunks];

  const startIndex = Math.max(0, firstSpeechChunkIndex - preRollChunks);
  return chunks.slice(startIndex);
}

export class ChunkedRecordingSession {
  private readonly sampleRate: number;
  private readonly silenceMode: SilenceMode;
  private activeChunks: Uint8Array[] = [];
  private activeBytes = 0;
  private completedSegments: Uint8Array[] = [];
  private overlapBuffer = new Uint8Array(0);
  private hasSpeech = false;
  private silenceChunks = 0;

  constructor(sampleRate = SAMPLE_RATE, silenceMode: SilenceMode = "standard") {
    this.sampleRate = sampleRate;
    this.silenceMode = silenceMode;
  }

  pushChunk(chunk: Uint8Array, speechDetected: boolean): void {
    this.activeChunks.push(chunk);
    this.activeBytes += chunk.byteLength;

    if (speechDetected) {
      this.hasSpeech = true;
      this.silenceChunks = 0;
    } else {
      this.silenceChunks += 1;
    }

    const decision = evaluateChunkBoundary({
      hasSpeech: this.hasSpeech,
      silenceChunks: this.silenceChunks,
      silenceMode: this.silenceMode,
      chunkDurationSeconds:
        this.activeBytes / (this.sampleRate * BYTES_PER_SAMPLE),
      sampleRate: this.sampleRate,
    });

    if (decision.shouldCloseChunk && this.activeBytes > 0) {
      const flat = flattenChunks(this.activeChunks);
      this.completedSegments.push(flat);
      this.overlapBuffer = flat.slice(
        -Math.min(decision.overlapBytes, flat.byteLength),
      );
      this.activeChunks =
        this.overlapBuffer.byteLength > 0 ? [this.overlapBuffer] : [];
      this.activeBytes = this.overlapBuffer.byteLength;
      this.hasSpeech = this.overlapBuffer.byteLength > 0;
      this.silenceChunks = 0;
    }
  }

  replaceWithPCM(pcmData: Uint8Array, speechDetected: boolean): void {
    this.activeChunks = [];
    this.activeBytes = 0;
    this.completedSegments = [];
    this.overlapBuffer = new Uint8Array(0);
    this.hasSpeech = false;
    this.silenceChunks = 0;

    for (
      let offset = 0;
      offset < pcmData.byteLength;
      offset += VAD_CHUNK_BYTES
    ) {
      this.pushChunk(
        pcmData.slice(offset, offset + VAD_CHUNK_BYTES),
        speechDetected,
      );
    }
  }

  finalize(): void {
    if (this.activeBytes === 0) return;
    const flat = flattenChunks(this.activeChunks);
    const lastCompleted =
      this.completedSegments[this.completedSegments.length - 1];
    if (
      lastCompleted &&
      lastCompleted.byteLength >= flat.byteLength &&
      flat.every(
        (byte, index) =>
          lastCompleted[lastCompleted.byteLength - flat.byteLength + index] ===
          byte,
      )
    ) {
      return;
    }
    this.completedSegments.push(flat);
  }

  consumeSegments(): Uint8Array[] {
    const segments = this.completedSegments;
    this.completedSegments = [];
    return segments;
  }

  currentOverlapBytes(): number {
    return this.overlapBuffer.byteLength;
  }
}

export async function transcribeChunkSequence(
  chunks: Uint8Array[],
  transcribeChunk: (chunk: Uint8Array, prompt: string) => Promise<string>,
): Promise<string> {
  const rawText = await transcribeChunkSequenceRaw(chunks, transcribeChunk);
  return finalizeTranscriptionText(rawText);
}

async function transcribeChunkSequenceRaw(
  chunks: Uint8Array[],
  transcribeChunk: (chunk: Uint8Array, prompt: string) => Promise<string>,
): Promise<string> {
  const transcripts: string[] = [];

  for (const chunk of chunks) {
    const prompt =
      transcripts.length === 0
        ? ""
        : buildChunkPrompt(mergeChunkTranscripts(transcripts), 24);
    const text = (await transcribeChunk(chunk, prompt)).trim();
    if (text) {
      transcripts.push(text);
    }
  }

  return mergeChunkTranscripts(transcripts);
}

/**
 * Create a WAV file buffer from raw PCM data.
 * Writes standard 44-byte RIFF/WAV header + PCM payload.
 */
export function createWavBuffer(pcmData: Uint8Array): Uint8Array {
  const byteRate = (SAMPLE_RATE * CHANNELS * BITS_PER_SAMPLE) / 8;
  const blockAlign = (CHANNELS * BITS_PER_SAMPLE) / 8;
  const dataSize = pcmData.byteLength;

  const header = new ArrayBuffer(44);
  const view = new DataView(header);

  // RIFF header
  writeString(view, 0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeString(view, 8, "WAVE");

  // fmt sub-chunk
  writeString(view, 12, "fmt ");
  view.setUint32(16, 16, true); // sub-chunk size (PCM = 16)
  view.setUint16(20, 1, true); // audio format (1 = PCM)
  view.setUint16(22, CHANNELS, true); // channels
  view.setUint32(24, SAMPLE_RATE, true); // sample rate
  view.setUint32(28, byteRate, true); // byte rate
  view.setUint16(32, blockAlign, true); // block align
  view.setUint16(34, BITS_PER_SAMPLE, true); // bits per sample

  // data sub-chunk
  writeString(view, 36, "data");
  view.setUint32(40, dataSize, true);

  const wav = new Uint8Array(44 + dataSize);
  wav.set(new Uint8Array(header));
  wav.set(pcmData, 44);
  return wav;
}

function writeString(view: DataView, offset: number, str: string): void {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

/** Shared microphone admission policy for direct capture and socket commands. */
export function micAllowed(): boolean {
  return !existsSync(MIC_DISABLED_FILE) && !existsSync(VOICE_DISABLED_FILE);
}

type RecorderKillSignal = Parameters<ReturnType<typeof Bun.spawn>["kill"]>[0];

interface RecorderProcess {
  readonly pid?: number;
  stdout?: ReadableStream<Uint8Array> | null;
  stderr?: ReadableStream<Uint8Array> | null;
  kill(signal?: RecorderKillSignal): void;
  exited: Promise<unknown>;
}

export interface RecorderStderrWatcher {
  /** Feed one stderr chunk. Corrections apply immediately. */
  push(chunk: Uint8Array): void;
  /** Close the stream; returns the accumulated text for the diagnostic log. */
  finish(): string;
}

/**
 * Watch a recorder's stderr and apply sox's format corrections as they arrive.
 *
 * AIDEV-NOTE: both recorder spawns pass `-V2` so sox reports a format it could
 * not honour ("can't set sample rate 8000; using 48000"). That warning is the
 * only signal this side gets that the microphone changed under the cached
 * format — see `noteRecorderStderrForNativeInputFormat`. `-q` still suppresses
 * the progress meter, so this costs nothing but the warning lines.
 *
 * AIDEV-NOTE: this MUST apply the correction per chunk, not at EOF. The first
 * cut of the format cache only fed the cache once the stderr stream ended,
 * which was wrong: `finish()` in `recordToBuffer` resolves the recording
 * without awaiting either the recorder's exit or this reader, so the NEXT press
 * could spawn `rec` with the stale format before the correction landed — two
 * degraded captures after a device swap instead of one. sox prints these
 * warnings while opening the device, long before EOF, so scanning every chunk
 * closes that window.
 *
 * It rescans the whole accumulated text each time rather than only
 * newline-complete lines, so it does not depend on sox terminating its last
 * warning with a newline (the channels warning is the last thing it writes).
 * A chunk boundary inside one of the numbers would read low for an instant;
 * sox emits each warning as a single short write and macOS pipe writes under
 * PIPE_BUF are atomic, so that is not a practical concern, and the next chunk
 * plus the EOF pass rescan the complete text regardless.
 */
/**
 * c8-M3: audio CoreAudio dropped because sox's ring buffer was full (the reader was starved).
 * Only a count: the stderr line is read on its own pipe, independently of the PCM on stdout, so the
 * position at which we read it says nothing provable about where the samples were lost (RM-overrun P2).
 */
export interface CaptureOverruns {
  count: number;
}
const SOX_OVERRUN_LINE = /buffer overrun/iu;

/**
 * Counts sox's `coreaudio: unhandled buffer overrun. Data discarded.` lines as stderr streams in.
 * sox prints one per CoreAudio callback that found its ring full, so the count is the number of
 * callbacks that lost audio, not a sample count. Only complete lines count; `finish()` reads the rest.
 */
export function createRecorderOverrunCounter(onOverrun: () => void): { push(text: string): void; finish(): void } {
  let pending = "";
  const scan = (lines: string[]) => { for (const line of lines) if (SOX_OVERRUN_LINE.test(line)) onOverrun(); };
  return {
    push(text: string) {
      const lines = (pending + text).split(/\r?\n/u);
      pending = lines.pop() ?? "";
      scan(lines);
    },
    finish() { if (pending) scan([pending]); pending = ""; },
  };
}

export function noteCaptureOverrun(overruns: CaptureOverruns | undefined): CaptureOverruns {
  return { count: (overruns?.count ?? 0) + 1 };
}

/** The History line for a take with a hole in it. */
export function captureOverrunNote(overruns: CaptureOverruns): string {
  const times = overruns.count === 1 ? "once" : `${overruns.count} times`;
  return `The system dropped audio during this take (${times}). The transcript may be missing words.`;
}

export function createRecorderStderrWatcher(
  label: string,
): RecorderStderrWatcher {
  const chunks: Uint8Array[] = [];
  /** Last outcome announced, so a rescan does not re-log the same correction. */
  let announced = "";

  const scan = () => {
    const text = Buffer.concat(chunks).toString("utf-8");
    if (!text.trim()) return;

    const outcome = noteRecorderStderrForNativeInputFormat(text);
    if (!outcome) return;

    const signature =
      outcome === "invalidated"
        ? "invalidated"
        : `${outcome.channels}x${outcome.sampleRate}`;
    if (signature === announced) return;
    announced = signature;

    if (outcome === "invalidated") {
      console.error(
        `[voicelayer] ${label} reported a device failure — dropping cached input format`,
      );
    } else {
      console.error(
        `[voicelayer] Device input format changed under us — recording at the wrong format; corrected cache to ${outcome.channels}ch @ ${outcome.sampleRate}Hz`,
      );
    }
  };

  return {
    push(chunk: Uint8Array) {
      if (!chunk || chunk.length === 0) return;
      // Defensive copy: Bun may recycle the underlying ArrayBuffer (R65).
      chunks.push(new Uint8Array(chunk));
      scan();
    },
    finish(): string {
      scan();
      return Buffer.concat(chunks).toString("utf-8").trim();
    },
  };
}

export async function terminateRecorderProcess(
  recorder: RecorderProcess,
  graceMs = 300,
): Promise<void> {
  const waitForExit = async () =>
    Promise.race([
      recorder.exited.then(
        () => true,
        () => true,
      ),
      Bun.sleep(graceMs).then(() => false),
    ]);

  try {
    recorder.kill("SIGTERM");
  } catch {}

  if (await waitForExit()) return;

  try {
    recorder.kill("SIGKILL");
  } catch {}

  await waitForExit();
}

export interface MicChunkStreamHandle {
  exited: Promise<void>;
  stop(): void;
}

export const startMicChunkStream = (...args: Parameters<typeof startMicChunkStreamAdmitted>): ReturnType<typeof startMicChunkStreamAdmitted> =>
  withVoiceAdmission(() => startMicChunkStreamAdmitted(...args));
function startMicChunkStreamAdmitted(options: {
  onChunk: (chunk: Uint8Array, capturedAtMs: number) => Promise<boolean | void>;
}): MicChunkStreamHandle {
  const recPath = resolveRecorderBinary();
  if (!recPath) {
    throw new Error("sox not installed. Install: brew install sox");
  }

  const nativeInputFormat = detectNativeInputFormat();
  const nativeRate = nativeInputFormat.sampleRate;
  const nativeChannels = nativeInputFormat.channels;
  const needsResample = nativeRate !== SAMPLE_RATE;
  const needsDownmix = nativeChannels !== CHANNELS;
  const nativeChunkFrames = Math.ceil(
    VAD_CHUNK_SAMPLES * (nativeRate / SAMPLE_RATE),
  );
  const nativeChunkBytes =
    nativeChunkFrames * nativeChannels * BYTES_PER_SAMPLE;

  const recorder = Bun.spawn(
    [
      recPath,
      // Keeps sox's format-mismatch warnings on stderr; `-q` below still drops
      // the progress meter. See reportRecorderStderrToFormatCache.
      "-V2",
      "-r",
      String(nativeRate),
      "-c",
      String(nativeChannels),
      "-b",
      "16",
      "-e",
      "signed",
      "-t",
      "raw",
      "-q",
      "-",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );

  let stopped = false;
  let readBuffer: Uint8Array[] = [];
  let readBufferLen = 0;
  const chunkQueue: Uint8Array[] = [];
  let readerDone = false;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    void terminateRecorderProcess(recorder);
  };

  const drainStderr = async () => {
    if (!recorder.stderr) return;
    const reader = (recorder.stderr as ReadableStream<Uint8Array>).getReader();
    const watcher = createRecorderStderrWatcher("barge-in rec");
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) watcher.push(value);
      }
    } catch {}
    const text = watcher.finish();
    if (text) console.error(`[voicelayer] barge-in rec stderr: ${text}`);
  };

  const pipeReader = async () => {
    if (!recorder.stdout) {
      throw new Error("rec: stdout not available");
    }
    const reader = (recorder.stdout as ReadableStream<Uint8Array>).getReader();
    while (!stopped) {
      const { value, done } = await reader.read();
      if (done || stopped) break;
      if (!value || value.length === 0) continue;

      const safeCopy = new Uint8Array(value);
      readBuffer.push(safeCopy);
      readBufferLen += safeCopy.length;

      while (readBufferLen >= nativeChunkBytes) {
        const flat = new Uint8Array(readBufferLen);
        let off = 0;
        for (const buf of readBuffer) {
          flat.set(buf, off);
          off += buf.length;
        }
        const nativeChunk = flat.slice(0, nativeChunkBytes);
        const remainder = flat.slice(nativeChunkBytes);
        readBuffer = remainder.length > 0 ? [remainder] : [];
        readBufferLen = remainder.length;

        const monoChunk = needsDownmix
          ? downmixPCM16ToMono(nativeChunk, nativeChannels)
          : nativeChunk;
        const chunk = needsResample
          ? resamplePCM16(monoChunk, nativeRate, SAMPLE_RATE)
          : monoChunk;
        chunkQueue.push(chunk);
      }
    }
    readerDone = true;
  };

  const chunkProcessor = async () => {
    while (!stopped) {
      if (chunkQueue.length === 0) {
        if (readerDone) break;
        await Bun.sleep(1);
        continue;
      }
      const chunk = chunkQueue.shift()!;
      const shouldStop = await options.onChunk(chunk, Date.now());
      if (shouldStop) {
        stop();
        break;
      }
    }
  };

  // A processing/read failure requests termination, but is not an exit receipt.
  // Wait for every monitor task and the recorder before surfacing the error.
  const ownedTask = async (task: Promise<void>) => {
    try { await task; }
    catch (error) { stop(); throw error; }
  };
  const settled = Promise.allSettled([
    ownedTask(drainStderr()),
    ownedTask(pipeReader()),
    ownedTask(chunkProcessor()),
    ownedTask(recorder.exited.then(code => {
      if (!stopped && code !== 0) throw new Error(`Barge-in recorder exited with code ${code}`);
    })),
  ]);
  const exited = settled.then(results => {
    const failure = results.find(result => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  });

  holdVoiceAdmission(settled.then(() => recorder.exited));
  return { exited, stop };
}

export function isPushToEndStopDrainComplete(
  stopRequestedAtMs: number,
  nowMs: number,
  drainMs = PUSH_TO_END_STOP_CAPTURE_DRAIN_MS,
): boolean {
  return nowMs - stopRequestedAtMs >= drainMs;
}

/** BARE-STOP: the mic admission of a client-named VoiceBar take is scoped (an id-less stop spares it while it waits on
 *  the update-gate lock). Anonymous records and voice_ask stay unscoped, so an id-less stop still cancels them (SF1). */
function withScopedCaptureAdmission<T>(work: () => T): Promise<Awaited<T>> {
  return withCaptureVoiceAdmission(work, { scoped: ownsClientNamedCapture() });
}
/**
 * Record audio from mic to a PCM buffer.
 * Returns the raw PCM data as a Uint8Array.
 *
 * Two modes:
 * - VAD mode (default): Silero VAD detects speech/silence, auto-stops on silence
 * - push-to-end mode (pushToEnd=true): Stop signal or speech-renewed silence deadline; no short VAD close
 *
 * @param timeoutMs - Recording limit; MCP VAD asks use it only before first speech
 * @param silenceMode - VAD silence threshold (ignored in push-to-end mode)
 * @param pushToEnd - If true, use Silero for silence timing and decoder boundaries, preserving captured PCM
 */
export async function recordToBuffer(
  timeoutMs: number,
  silenceMode: SilenceMode = "standard",
  pushToEnd: boolean = false,
  chunkedSession?: ChunkedRecordingSession,
  signal?: AbortSignal,
  preserveNoSpeechCapture = false,
  captureState?: RecordingCaptureState,
): Promise<Uint8Array | null> {
  return withScopedCaptureAdmission(async () => {
  throwIfWaitForInputAborted(signal);
  // Check mic disabled flag
  if (!micAllowed()) {
    console.error(
      "[voicelayer] Mic disabled via flag file — skipping recording",
    );
    return null;
  }

  const currentRecordingState = getEffectiveRecordingState();
  if (currentRecordingState !== "idle" && !ownsBarCapture()) {
    throw new Error(
      `Recording already in progress (state: ${currentRecordingState})`,
    );
  }
  // Clear stale cross-process HOLD before exposing the new recording state.
  // If secure-state cleanup fails, the daemon remains truthfully idle.
  clearRecordingHold();
  setRecordingState("recording");

  const silenceChunksNeeded = pushToEnd
    ? Infinity
    : silenceChunksForMode(silenceMode);

  const voiceAsk = captureState?.archiveSource === "voice_ask";
  const voiceAskVad = !pushToEnd && voiceAsk;
  // MCP asks use the post-question no-answer deadline, not the dictation chunk cap.
  const preSpeechChunks = pushToEnd || voiceAskVad
    ? Infinity
    : Math.ceil(PRE_SPEECH_TIMEOUT_SECONDS * (SAMPLE_RATE / VAD_CHUNK_SAMPLES));

  // VoiceBar offered to record this take: its sound begins at the key press. If it does not come, the start fails. Sox
  // never stands in for it, because VoiceBar may already be recording the next press.
  let native: VoiceBarRecorder | null = null;
  if (pushToEnd && captureState?.recorder) {
    try {
      native = await openVoiceBarRecorder(captureState.recorder, (stages) => captureLifecycle("press-to-ready",
        { take_id: recordingJobsSnapshot().mic_take_id, ...stages }));
    } catch (err) {
      if (err instanceof VoiceBarRecorderStuckError) {
        // Its microphone may be open, so nothing else opens until it is proven closed. A take that still comes is kept.
        captureState.recorderExited = err.exited.then(() => {});
        registerBarRecorderExit(captureState.recorderExited);
        holdVoiceAdmission(err.exited);
        void err.late.then(async (late) => { if (late) archiveLateSound(await readWholeRecording(late), silenceMode); })
          .catch((error) => console.error(`[voicelayer] A late take could not be kept: ${archiveDiagnosticReason(error)}`));
      }
      setRecordingState("idle");
      throw err;
    }
  }
  // Resolve rec (sox) binary — probes Homebrew paths for daemon/LaunchAgent context
  const recPath = native ? null : resolveRecorderBinary();
  if (!recPath && !native) {
    setRecordingState("idle");
    throw new Error(
      "sox not installed. Install:\n" +
        "  macOS: brew install sox\n" +
        "  Linux: apt install sox / dnf install sox\n" +
        "Also grant microphone access to your terminal app (macOS: System Settings > Privacy > Microphone).",
    );
  }

  // Detect native device sample rate to avoid sox resampling during pipe
  // AIDEV-NOTE: Sox buffer-overruns when resampling during streaming (e.g., AirPods at 24kHz → 16kHz).
  // Recording at native rate and resampling in our code avoids this entirely.
  const nativeInputFormat = native ?? detectNativeInputFormat();
  const nativeRate = nativeInputFormat.sampleRate;
  const nativeChannels = nativeInputFormat.channels;
  const needsResample = nativeRate !== SAMPLE_RATE;
  const needsDownmix = nativeChannels !== CHANNELS;
  // Native chunk size: how many bytes at native rate correspond to one VAD chunk (512 samples at 16kHz)
  const nativeChunkFrames = Math.ceil(
    VAD_CHUNK_SAMPLES * (nativeRate / SAMPLE_RATE),
  );
  const nativeChunkBytes =
    nativeChunkFrames * nativeChannels * BYTES_PER_SAMPLE;

  if (needsResample || needsDownmix) {
    console.error(
      `[voicelayer] Device input format: ${nativeChannels}ch @ ${nativeRate}Hz — ${needsDownmix ? "downmixing to mono, " : ""}${needsResample ? `resampling to ${SAMPLE_RATE}Hz` : "keeping native rate"}`,
    );
  }

  // PTT keeps all captured PCM. Silero renews the deadline and records the decoder-only end boundary.
  let pttSpeechDetectionAvailable = true;
  try {
    await resetVAD();
  } catch (err) {
    if (!pushToEnd) {
      setRecordingState("idle");
      throw err;
    }
    // Missing speech evidence cannot authorize a mid-sentence timeout. Explicit Stop/Cancel still work.
    pttSpeechDetectionAvailable = false;
    console.error("[voicelayer] PTT speech detection unavailable; silence timeout disabled");
  }
  if (signal?.aborted) {
    native?.kill();
    setRecordingState("idle");
  }
  throwIfWaitForInputAborted(signal);

  // Clear any leftover stop/cancel signals from previous recording
  clearStopSignal();
  clearCancelSignal();

  return new Promise<Uint8Array | null>((resolve, reject) => {
    let totalChunksProcessed = 0;
    let processedPcmBytes = 0;
    let hasSpeech = false;
    let firstSpeechChunkIndex = -1;
    let readBuffer: Uint8Array[] = [];
    let readBufferLen = 0;
    const nativeFrameBytes = nativeChannels * BYTES_PER_SAMPLE;
    const pcmChunks: Uint8Array[] = [];
    let pttChunksSent = 0;
    const chunkQueue: Uint8Array[] = [];
    let resolved = false;
    let deviceSnapshots: ReturnType<typeof startRecordingInputDeviceSnapshots> | undefined;
    let recorder: RecorderProcess | null = null;
    let processingSettled: Promise<void> = Promise.resolve();
    let stopSignalPoll: ReturnType<typeof setInterval> | undefined;
    let abortHandler: (() => void) | undefined;
    let pushToEndStopRequestedAtMs: number | null = null;
    // MICDROP2: OS evidence only, kept from the moment it is seen whichever stop wins later.
    let micLossReason: MicLossReason | null = null;
    const noteMicLoss = (reason: MicLossReason) => {
      if (resolved || micLossReason) return;
      micLossReason = reason;
      console.error(`[voicelayer] Input device lost mid-recording (${reason}) — keeping the whole recording`);
    };
    // MICDROP3: a CoreAudio report and the 16 kHz PCM bytes captured when it arrived. Never ends anything.
    let deviceReport: { reason: DeviceLossReason; offsetBytes: number } | null = null;
    let capturedPcmBytesSoFar = 0;
    const captureId = ++captureGeneration;
    const takeID = ownsBarCapture() ? recordingJobsSnapshot().mic_take_id : null;
    const recoveryWriter = new IncrementalRecoveryWavWriter(null);
    // Recording pause gates PCM where it enters the take; the recorder itself keeps running.
    // Its cuts count in the recorder's own bytes, and VoiceBar's sound may be older than this moment.
    const nativeBytesPerMs = (nativeRate * nativeChannels * BYTES_PER_SAMPLE) / 1000;
    const pauseGate = pushToEnd ? new RecordingPauseGate(
      Date.now() - (native ? Math.round(native.heldBytes / nativeBytesPerMs) : 0),
      RECORDING_PAUSE_TAIL_MS * nativeBytesPerMs,
      native ? undefined : (nativeRate / SAMPLE_RATE) * nativeFrameBytes,
    ) : null;
    // Silence deadlines run on this clock, which stands still while the take is paused.
    const activeNow = () => pauseGate ? pauseGate.activeNow(Date.now()) : Date.now();
    const silencePolicy = new RecordingSilenceAutoClosePolicy({
      preSpeechChunks,
      postSpeechSilenceChunks: silenceChunksNeeded,
    });

    const queueFinalPcm = () => {
      if (readBufferLen === 0) return;

      const pendingNativePcm = flattenChunks(readBuffer);
      readBuffer = [];
      readBufferLen = 0;
      const alignedBytes =
        Math.floor(pendingNativePcm.byteLength / nativeFrameBytes) *
        nativeFrameBytes;
      if (alignedBytes === 0) return;

      const nativeTail = pendingNativePcm.slice(0, alignedBytes);
      const monoTail = needsDownmix
        ? downmixPCM16ToMono(nativeTail, nativeChannels)
        : nativeTail;
      const normalizedTail = needsResample
        ? resamplePCM16(monoTail, nativeRate, SAMPLE_RATE)
        : monoTail;
      const keptTail = pauseGate ? pauseGate.admit(normalizedTail, alignedBytes) : normalizedTail;
      if (keptTail && keptTail.byteLength > 0) chunkQueue.push(keptTail);
    };
    const drainPendingCapturedPcm = (): Uint8Array[] => {
      queueFinalPcm();
      return chunkQueue.splice(0);
    };

    let consumedStopTakeID: string | null = null;
    let controlCancelled = false, controlPhysicalPress = false;
    let spawnedAt: number | null = null, firstPCMAt: number | null = null;
    const traceConsumedStop = (applyPhysicalStop = false) => {
      captureState?.onStopSeen?.();
      try {
        const control = JSON.parse(readFileSync(STOP_FILE, "utf8"));
        consumedStopTakeID = typeof control.take_id === "string" ? control.take_id : null;
        controlCancelled = control.cancelled === true;
        controlPhysicalPress = control.physical_press === true;
        if (applyPhysicalStop && captureState?.archiveSource === "voicebar") captureState.physicalPressStop = controlPhysicalPress;
      } catch { /* Legacy text controls have no structured flags. */ }
      captureLifecycle("consume-stop", { capture_id: captureId, recorder_pid: recorder?.pid ?? null,
        take_id: takeID, stop_take_id: consumedStopTakeID, signal_file: STOP_FILE,
        control_cancelled: controlCancelled, physical_press: controlPhysicalPress,
        job_cancelled: recordingJobCancelled() ?? false,
        frames_at_stop: capturedPcmBytesSoFar / BYTES_PER_SAMPLE });
    };
    const beginPushToEndStopDrain = (silenceTimeout = false) => {
      if (pushToEndStopRequestedAtMs !== null) {
        if (native && !silenceTimeout && captureState?.pttSilenceTimeout) {
          traceConsumedStop();
          captureState.pttUncheckedAudio = true;
        }
        return;
      }
      // A press while paused is not in the take's audio, so it can never mark where the take ends.
      captureState?.windows?.end();
      captureState?.pause?.release();
      if (!silenceTimeout) traceConsumedStop(!pauseGate?.isPaused());
      if (silenceTimeout || controlCancelled || recordingJobCancelled()) captureState?.pause?.discard();
      pushToEndStopRequestedAtMs = Date.now();
      native?.stop();
      console.error(
        silenceTimeout ? "[voicelayer] Silence timeout — waiting for VoiceBar's last samples"
          : native ? "[voicelayer] Stop signal received — the take ends when VoiceBar's recorder does"
          : `[voicelayer] Stop signal received — capturing ${PUSH_TO_END_STOP_CAPTURE_DRAIN_MS}ms push-to-end tail before ending recording`,
      );
    };

    // Set once every byte VoiceBar's recorder held has been read. sox has no end to wait for.
    let nativeReadToEndAtMs: number | null = null;
    let nativeEnded = false, lastSoundAtMs = 0;
    let readerDone = false;
    // What still arrives from VoiceBar after this take had to end without it: a recording of its own.
    let lateParts: Uint8Array[] | null = null;
    const finishIfPushToEndStopDrainComplete = () => {
      if (
        pushToEndStopRequestedAtMs !== null &&
        (native || isPushToEndStopDrainComplete(pushToEndStopRequestedAtMs, Date.now()))
      ) {
        // VoiceBar owns the microphone and decides how long it stays open: the take ends at its last byte.
        if (native && nativeReadToEndAtMs === null) {
          // While sound still comes, however slowly, the take goes on. Only silence on the line ends the wait.
          if (Date.now() - Math.max(pushToEndStopRequestedAtMs, lastSoundAtMs) < RECORDER_END_LIMIT_MS) return false;
          console.error("[voicelayer] VoiceBar's recorder never confirmed its end — keeping what arrived; the rest becomes its own recording");
        }
        // Only a silence decision needs VAD evidence. The existing stop poll bounds this wait.
        if (native && captureState?.pttSilenceTimeout && !captureState.pttUncheckedAudio &&
            nativeReadToEndAtMs !== null && pttSpeechDetectionAvailable &&
            (!readerDone || chunkQueue.length > 0 || pttVadPending) &&
            Date.now() - nativeReadToEndAtMs < RECORDER_END_LIMIT_MS) return false;
        console.error(
          "[voicelayer] push-to-end tail capture complete — ending recording",
        );
        finish();
        return true;
      }
      return false;
    };

    const finish = (error?: Error, stopReason = "capture-policy") => {
      if (resolved) return;
      resolved = true;
      captureState?.windows?.end();
      if (captureState?.pause && (error || captureState.pttSilenceTimeout || pushToEndStopRequestedAtMs === null ||
          recordingJobCancelled() || hasCancelSignal())) captureState.pause.discard();
      captureState?.pause?.release();
      const recorderPid = recorder?.pid ?? null;
      deviceSnapshots?.finish();
      if (activeDeviceLoss?.captureId === captureId) activeDeviceLoss = null;
      if (activeCaptureId === captureId) { activeCaptureId = null; activeRecordingPause = null; }
      setRecordingState("idle");
      try {
        clearRecordingHold();
      } catch (err) {
        console.error(
          `[voicelayer] Failed to clear recording HOLD: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      clearTimeout(timer);
      if (stopSignalPoll) clearInterval(stopSignalPoll);
      if (abortHandler && signal) {
        signal.removeEventListener("abort", abortHandler);
      }

      if (captureState) {
        if (native) captureState.clickWindowMs = clickWindowMs(native.tail());
        captureState.recorderExited = (recorder?.exited ?? Promise.resolve()).then(async () => { if (!voiceAsk) await processingSettled; });
        // Observe rejection now without converting the original exit proof to success.
        // The queue still receives that rejected promise and keeps admission closed.
        void captureState.recorderExited.catch(() => {});
        registerBarRecorderExit(captureState.recorderExited);
      }
      if (native && recorder && !nativeEnded && (error || pushToEndStopRequestedAtMs !== null)) {
        // VoiceBar still owes sound that was spoken into this take. Do not tell it to forget it: read on.
        lateParts = [];
        native.stop();
        recorder = null;
      }
      if (recorder) {
        void terminateRecorderProcess(recorder).catch((err) => {
          console.error(
            `[voicelayer] Failed to terminate recorder: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
        recorder = null;
      }

      let finishError = error;
      if (native && captureState?.pttSilenceTimeout && (!readerDone || !pttSpeechDetectionAvailable ||
          pttVadPending || chunkQueue.length > 0 || readBufferLen > 0)) captureState.pttUncheckedAudio = true;
      const capturedChunks = [...pcmChunks, ...drainPendingCapturedPcm()];
      if (captureState && pauseGate) {
        if (pauseGate.isPaused()) captureState.endedWhilePaused = true;
        // A take that ends while paused closes its open span here.
        const spans = pauseGate.spans(Date.now());
        if (spans.length > 0) captureState.pausedSpans = spans;
      }
      const capturedPcmBytes = capturedChunks.reduce(
        (sum, chunk) => sum + chunk.byteLength,
        0,
      );
      captureLifecycle("finish", { capture_id: captureId, recorder_pid: recorderPid,
        stop_reason: error ? stopReason === "abort" ? "abort" : "error"
          : pushToEndStopRequestedAtMs !== null && !captureState?.pttSilenceTimeout ? "stop-signal" : stopReason,
        error: error?.message ?? null, take_id: takeID, stop_take_id: consumedStopTakeID,
        no_answer_expired: captureState?.noAnswerExpired ?? null, silence_timeout: captureState?.pttSilenceTimeout ?? false,
        frames_written: capturedPcmBytes / BYTES_PER_SAMPLE, tail_ms: native?.tail().ms ?? null, spoke_on: native?.tail().spokeOn ?? null,
        first_pcm_ms: firstPCMAt === null || spawnedAt === null ? null : firstPCMAt - spawnedAt,
        control_cancelled: controlCancelled, physical_press: controlPhysicalPress,
        job_cancelled: recordingJobCancelled() ?? false,
        stop_file: STOP_FILE, cancel_present: hasCancelSignal(),
      });
      if (capturedPcmBytes > 0) {
        try {
          recoveryWriter.flushSnapshot(capturedChunks);
        } catch (err) {
          console.error(
            `[voicelayer] Failed to flush retained recovery WAV: ${err instanceof Error ? err.message : String(err)}`,
          );
          if (!finishError) {
            finishError = err instanceof Error ? err : new Error(String(err));
          }
        }
      }

      if (finishError) {
        reject(
          capturedPcmBytes > 0
            ? new RecordingFailureWithCapturedPcm(
                finishError,
                flattenChunks(capturedChunks),
              )
            : finishError,
        );
      } else if (native && firstPCMAt === null && !hasCancelSignal() && !recordingJobCancelled()) {
        // He spoke into a microphone that gave nothing. Without a word it would look like any other short take.
        // One he ended before its first sound may only be slow.
        reject(nativeEnded ? new Error(native.endReason() === "stopped" ? "no sound arrived yet. Try again."
          : "the microphone gave no sound. Check the microphone.") : new VoiceBarRecorderStuckError(native.exited, Promise.resolve(null)));
      } else if (capturedPcmBytes === 0) {
        // Even a stalled device's empty no-answer take gets an archive receipt.
        resolve(captureState?.noAnswerExpired || captureState?.pttSilenceTimeout ? new Uint8Array() : null);
      } else if (!pushToEnd && !hasSpeech && !preserveNoSpeechCapture) {
        resolve(null);
      } else {
        if (!pushToEnd && captureState) {
          captureState.vadSpeechDetected = hasSpeech;
        }
        // Stop can land during VAD, with whole blocks queued or a partial block
        // still in the reader. Feed only the unsent suffix of the saved take.
        if (pushToEnd && chunkedSession) {
          for (let i = pttChunksSent; i < capturedChunks.length; i++) {
            chunkedSession.pushChunk(capturedChunks[i]!, true);
          }
        }
        const selectedChunks =
          !pushToEnd && hasSpeech && firstSpeechChunkIndex >= 0
            ? selectChunksWithPreRoll(capturedChunks, firstSpeechChunkIndex)
            : capturedChunks;
        const selectedPcmBytes = selectedChunks.reduce(
          (sum, chunk) => sum + chunk.byteLength,
          0,
        );
        if (captureState?.pttLastSpeechEndSample !== undefined) {
          // Ask pre-roll selection changes the origin of the shared D3b decode window.
          captureState.pttLastSpeechEndSample = Math.max(0, captureState.pttLastSpeechEndSample -
            (capturedPcmBytes - selectedPcmBytes) / BYTES_PER_SAMPLE);
        }
        // Concatenate all PCM chunks
        const result = new Uint8Array(selectedPcmBytes);
        let offset = 0;
        for (const chunk of selectedChunks) {
          result.set(chunk, offset);
          offset += chunk.byteLength;
        }
        if (captureState && deviceReport) {
          // The offset counts from the capture start; VAD pre-roll selection drops leading chunks.
          const offsetBytes = deviceReport.offsetBytes - (capturedPcmBytes - selectedPcmBytes);
          const confirmed = confirmDeviceReport(selectedChunks, deviceReport.reason, offsetBytes, SAMPLE_RATE);
          if (confirmed) captureState.micDisconnect = confirmed;
          else captureState.unconfirmedDeviceLoss = {
            reason: deviceReport.reason,
            eventOffsetMs: Math.round((Math.max(0, offsetBytes) / BYTES_PER_SAMPLE / SAMPLE_RATE) * 1000),
          };
        }
        if (captureState && micLossReason && !captureState.micDisconnect) {
          captureState.micDisconnect = locateMicLoss(selectedChunks, micLossReason, SAMPLE_RATE);
        }
        resolve(result);
      }
    };

    // HOLD already suppresses VAD silence close. The wall-clock deadline must
    // obey the same lock, including when the recorder produces no PCM chunks.
    // PTT has a silence deadline, renewed by detected speech; Stop still keeps its full tail.
    let pttLastSpeechAtMs = activeNow();
    let pttVadPending = false;
    let recordingHeld = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let noAnswerDeadlineAtMs = 0;
    let noAnswerRemainingMs = timeoutMs;
    let classificationGraceEndsAtMs: number | undefined;
    const pttSilenceTimeoutMs = voiceAskVad || captureState?.archiveSource === "voicebar" ? LOCKED_SILENCE_TIMEOUT_MS : timeoutMs;
    const synchronizeRecordingHold = () => {
      if (pushToEnd || resolved) return false;
      const held = isRecordingHoldEngaged();
      if (held !== recordingHeld) {
        recordingHeld = held;
        clearTimeout(timer);
        if (voiceAsk) {
          if (held) {
            noAnswerRemainingMs = Math.max(0, noAnswerDeadlineAtMs - Date.now());
            pttLastSpeechAtMs = Date.now();
            timer = setTimeout(onTimeout, pttSilenceTimeoutMs);
          } else if (!hasSpeech) {
            noAnswerDeadlineAtMs = Date.now() + noAnswerRemainingMs;
            classificationGraceEndsAtMs = undefined;
            timer = setTimeout(onTimeout, noAnswerRemainingMs);
          }
        }
        // Preserve speech detection, but discard silence accumulated before
        // either edge, even if no VAD chunk arrived while the lock was held.
        silencePolicy.observe({ speechDetected: false, holdEngaged: true });
        if (!held && !voiceAsk) {
          timer = setTimeout(onTimeout, timeoutMs);
        }
        invokeCaptureObserver("recording_hold", () => captureState?.onRecordingHoldChange?.(held));
      }
      return held;
    };
    const onTimeout = () => {
      const previouslyHeld = recordingHeld;
      if (resolved) return;
      // Time out on silence, not on a pause: resume re-arms the deadline with the paused time left out.
      if (pauseGate?.isPaused()) return;
      const held = synchronizeRecordingHold();
      if (!voiceAsk && (held || previouslyHeld)) return;
      if (voiceAskVad && hasSpeech && !held) return;
      if (voiceAsk && !hasSpeech && !held) {
        if (!pttSpeechDetectionAvailable) return; // Missing VAD evidence cannot prove absence.
        if (activeNow() < noAnswerDeadlineAtMs) {
          timer = setTimeout(onTimeout, noAnswerDeadlineAtMs - activeNow());
          return;
        }
        // Classify queued/in-flight PCM before concluding that no speech occurred.
        const unclassified = pttVadPending || chunkQueue.length > 0;
        if (unclassified) {
          classificationGraceEndsAtMs ??= noAnswerDeadlineAtMs + NO_ANSWER_CLASSIFY_GRACE_MS;
          if (activeNow() < classificationGraceEndsAtMs) {
            timer = setTimeout(onTimeout, STOP_POLL_MS);
            return;
          }
        }
        if (captureState) captureState.noAnswerExpired = unclassified ? "unclassified" : "silence";
        finish();
        return;
      }
      if (pushToEnd || (voiceAskVad && held)) {
        if (!pttSpeechDetectionAvailable) return;
        // A slow inference or queued PCM may contain speech. Classify it before deciding it was silence.
        const remaining = pttSilenceTimeoutMs - (activeNow() - pttLastSpeechAtMs);
        if (pttVadPending || chunkQueue.length > 0 || remaining > 0) {
          timer = setTimeout(onTimeout, pttVadPending || chunkQueue.length > 0 ? STOP_POLL_MS : remaining);
          return;
        }
      }
      if (native && pushToEnd && pushToEndStopRequestedAtMs !== null) return;
      if (captureState && (pushToEnd || held)) captureState.pttSilenceTimeout = true;
      if (native && pushToEnd) {
        beginPushToEndStopDrain(true);
        finishIfPushToEndStopDrainComplete();
        return;
      }
      finish();
    };
    // PTT and MCP VAD start their silence budget only once the microphone opens.
    if (!voiceAskVad && !pushToEnd) timer = setTimeout(onTimeout, timeoutMs);
    if (signal) {
      abortHandler = () => finish(waitForInputAbortError(signal), "abort");
      if (signal.aborted) {
        abortHandler();
        return;
      }
      signal.addEventListener("abort", abortHandler, { once: true });
    }
    const pollStop = () => {
      synchronizeRecordingHold();
      if (pushToEnd && finishIfPushToEndStopDrainComplete()) return;
      if (!hasStopSignal()) {
        // VoiceBar ended the take itself; its stop command (with the flags) is still on the way, or was lost.
        if (nativeReadToEndAtMs !== null && pushToEndStopRequestedAtMs === null &&
            Date.now() - nativeReadToEndAtMs >= RECORDER_END_LIMIT_MS) finish(undefined, "recorder-stopped");
        return;
      }
      if (pushToEnd) {
        beginPushToEndStopDrain();
        clearStopSignal();
        finishIfPushToEndStopDrainComplete(); // VoiceBar's end can be here before its stop command.
        return;
      }
      traceConsumedStop();
      clearStopSignal();
      console.error("[voicelayer] Stop signal received — ending recording");
      finish(undefined, "stop-signal");
    };
    const pollStopEvery = (ms: number) => {
      clearInterval(stopSignalPoll);
      stopSignalPoll = setInterval(pollStop, ms);
      stopSignalPoll.unref?.();
    };
    pollStopEvery(STOP_POLL_MS);
    // MICDROP3: CoreAudio can name the wrong device (Sol R2 #1), so its report only notes evidence.
    activeDeviceLoss = { captureId, sink: (reason) => {
      if (resolved || deviceReport) return;
      deviceReport = { reason, offsetBytes: capturedPcmBytesSoFar };
      console.error(`[voicelayer] CoreAudio reports the input device lost (${reason}) — evidence only, still recording`);
    } };

    try {
      // Start mic recording via sox — raw PCM to stdout at device's native rate
      if (captureState) {
        deviceSnapshots = startRecordingInputDeviceSnapshots();
        captureState.inputDeviceSnapshot = deviceSnapshots.settled;
      }
      // AIDEV-NOTE: We record at native rate (not 16kHz) to avoid sox buffer overruns
      // when the device rate differs (e.g., AirPods at 24kHz). Resampling happens in JS.
      const spawnedRecorder: RecorderProcess & { signalCode?: string | null } = native ?? Bun.spawn(
        [
          recPath!,
          // Keeps sox's format-mismatch warnings on stderr; `-q` below still
          // drops the progress meter. See reportRecorderStderrToFormatCache.
          "-V2",
          "-r",
          String(nativeRate),
          "-c",
          String(nativeChannels),
          "-b",
          "16",
          "-e",
          "signed",
          "-t",
          "raw",
          "-q", // quiet (no progress)
          "-", // output to stdout
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      recorder = spawnedRecorder;
      const recorderSpawnedAt = performance.now();
      spawnedAt = recorderSpawnedAt;
      captureLifecycle("spawn", { capture_id: captureId, take_id: takeID, recorder_pid: spawnedRecorder.pid ?? null, recorder: native ? "voicebar" : "sox", stop_file: STOP_FILE, cancel_file: CANCEL_FILE,
      });
      void spawnedRecorder.exited.then(code => {
        captureLifecycle("exit", { capture_id: captureId, take_id: takeID, recorder_pid: spawnedRecorder.pid ?? null, exit_code: code, signal_code: spawnedRecorder.signalCode ?? null,
        });
      }, () => {});
      if (captureState) {
        captureState.recorderExited = spawnedRecorder.exited.then(() => {});
        void captureState.recorderExited.catch(() => {});
        registerBarRecorderExit(captureState.recorderExited);
      }
      registerBarRecorderExit(spawnedRecorder.exited.then(() => {}));
      // Capture settlement and bounded kill attempts are not physical exit evidence.
      holdVoiceAdmission(spawnedRecorder.exited);

      if (!spawnedRecorder.stdout) {
        finish(new Error("rec: stdout not available"));
        return;
      }

      if (voiceAsk || (pushToEnd && pttSpeechDetectionAvailable)) {
        pttLastSpeechAtMs = activeNow();
        const remaining = voiceAsk
          ? Math.max(Math.min(timeoutMs, MIN_ASK_LISTEN_MS), timeoutMs - (Date.now() - (captureState?.noAnswerStartedAtMs ?? Date.now())))
          : pttSilenceTimeoutMs;
        noAnswerDeadlineAtMs = activeNow() + remaining;
        timer = setTimeout(onTimeout, remaining);
      }
      if (!resolved) activeCaptureId = captureId;
      if (pauseGate && !resolved) activeRecordingPause = { captureId, set: (paused, recorderSamples) => {
        if (resolved) return { outcome: "noop", reason: "not recording" };
        // Stop already asked for the push-to-end tail; a late Pause must not drop it.
        if (pushToEndStopRequestedAtMs !== null) return { outcome: "noop", reason: "stopping" };
        const now = Date.now();
        // Without a recorder timestamp the click includes every byte already read,
        // even a frame whose remaining channels arrive in the next pipe write.
        const clickedAt = native && recorderSamples !== undefined
          ? recorderSamples * BYTES_PER_SAMPLE
          : pauseGate.readPosition(Math.ceil(readBufferLen / nativeFrameBytes) * nativeFrameBytes);
        if (paused) {
          if (!pauseGate.pause(now, clickedAt)) return { outcome: "noop", reason: "already paused" };
          captureState?.pause?.discard();
          clearTimeout(timer);
          timer = undefined;
          console.error("[voicelayer] Recording paused — keeping a 200 ms tail, then no audio joins the take");
        } else {
          if (!pauseGate.resume(now, clickedAt)) return { outcome: "noop", reason: "not paused" };
          for (const part of pauseGate.reclaim()) {
            chunkQueue.push(part);
            capturedPcmBytesSoFar += part.byteLength;
          }
          if (voiceAsk || pttSpeechDetectionAvailable) {
            const remaining = voiceAsk && !hasSpeech
              ? noAnswerDeadlineAtMs - activeNow()
              : pttSilenceTimeoutMs - (activeNow() - pttLastSpeechAtMs);
            timer = setTimeout(onTimeout, Math.max(0, remaining));
          }
          console.error("[voicelayer] Recording resumed — same take");
        }
        appendControlLayerEvent(paused ? "capture.paused" : "capture.resumed", { capture_id: captureId });
        return { outcome: "accept" };
      } };
      if (captureState?.archiveSource === "voicebar") userVoicePresent();
      invokeCaptureObserver("capture_start", captureState?.onCaptureStart);
      if (resolved) return;

      // Capture stderr for diagnostics — rec errors (permissions, no device) go here
      if (spawnedRecorder.stderr) {
        const stderrReader = (
          spawnedRecorder.stderr as ReadableStream<Uint8Array>
        ).getReader();
        (async () => {
          const watcher = createRecorderStderrWatcher("rec");
          // c8-M3: reporting only. The recorder's arguments and the PCM path are unchanged. Per line this
          // only counts in memory: no log, no file I/O, so a burst never delays the next recorder's drain.
          const overrunDecoder = new TextDecoder();
          let overrunCount = 0;
          const overruns = createRecorderOverrunCounter(() => {
            overrunCount++;
            if (captureState) captureState.captureOverruns = noteCaptureOverrun(captureState.captureOverruns);
          });
          try {
            while (true) {
              const { value, done } = await stderrReader.read();
              if (done) break;
              if (value) {
                watcher.push(value);
                overruns.push(overrunDecoder.decode(value, { stream: true }));
              }
            }
          } catch {}
          overruns.finish();
          if (overrunCount > 0) {
            console.error(`[voicelayer] rec: CoreAudio buffer overrun ${overrunCount} time(s) during this take — audio was dropped`);
          }
          if (captureState) {
            captureState.captureOverrunsFinal = true;
            const final = captureState.onCaptureOverrunsFinal;
            // Batched at the take's end, after this reader is done: one write per take at most.
            if (final && overrunCount > 0) setImmediate(final);
          }
          const text = watcher.finish();
          if (text) {
            console.error(`[voicelayer] rec stderr: ${text}`);
          }
        })();
      }

      // Broadcast recording state to Voice Bar
      setRecordingState("recording");
      broadcast({
        type: "state",
        state: "recording",
        mode: pushToEnd ? "ptt" : "vad",
        silence_mode: silenceMode,
        // AIDEV-NOTE: Tells Voice Bar who owns this capture. Without it, a remote MCP capture is
        // indistinguishable from a dropped-ack F5 press and gets claimed by late-record-start
        // recovery, auto-pasting the remote caller's answer into the frontmost app.
        ...(captureState?.archiveSource
          ? { bar_owned: captureState.archiveSource === "voicebar" }
          : {}),
        capture_id: captureId,
      });

      console.error(
        pushToEnd
          ? "[voicelayer] Push-to-end: recording... touch ~/.local/state/voicelayer/stop-{TOKEN} to end"
          : "[voicelayer] Listening... speak now (Silero VAD active)",
      );

      const reader = (
        spawnedRecorder.stdout as ReadableStream<Uint8Array>
      ).getReader();

      // R66 Fix 1: Decouple pipe reading from VAD processing.
      // ONNX inference (5-50ms) in processVADChunk blocks reader.read(),
      // causing Bun to recycle pipe buffers before JS consumes them → rms=0.
      // Split into: pipeReader (tight loop, no ONNX awaits) + chunkProcessor (VAD).
      let inputDeviceChecked = false;

      // pipeReader: reads sox stdout as fast as possible, extracts 16kHz chunks
      const pipeReader = async () => {
        while (!resolved || lateParts) {
          const { value, done } = await reader.read();
          if (done) nativeEnded = true;
          // Our own teardown sets `resolved` first; EOF before that is the recorder dying.
          if (done && !resolved) {
            if (native?.endReason() === "stopped") {
              // wholeVADChunk pads only Silero's copy of the final short chunk.
              if (captureState?.pttSilenceTimeout) queueFinalPcm();
              readerDone = true;
              nativeReadToEndAtMs = Date.now();
              // All the sound is here. He waits for the text now, so this no longer goes in steps of 50 ms.
              pollStopEvery(5);
              pollStop();
            }
            else noteMicLoss("recorder-ended");
          }
          if (done || (resolved && !lateParts)) break;
          if (!value || value.length === 0) continue;
          lastSoundAtMs = Date.now();
          if (firstPCMAt === null) {
            firstPCMAt = performance.now();
            captureLifecycle("first-pcm", { capture_id: captureId, take_id: takeID,
              recorder_pid: spawnedRecorder.pid ?? null, first_pcm_ms: firstPCMAt - recorderSpawnedAt });
          }
          // Signal only: the observer schedules its child outside this hot loop.
          if (!inputDeviceChecked && captureState) {
            inputDeviceChecked = true;
            deviceSnapshots?.firstPCM();
          }

          // Defensive copy: Bun may recycle the underlying ArrayBuffer (R65)
          const safeCopy = new Uint8Array(value);
          readBuffer.push(safeCopy);
          readBufferLen += safeCopy.length;

          // Extract native-rate chunks and resample to 16kHz — NO async here
          while (readBufferLen >= nativeChunkBytes) {
            const flat = new Uint8Array(readBufferLen);
            let off = 0;
            for (const buf of readBuffer) {
              flat.set(buf, off);
              off += buf.length;
            }
            const nativeChunk = flat.slice(0, nativeChunkBytes);
            const remainder = flat.slice(nativeChunkBytes);
            readBuffer = remainder.length > 0 ? [remainder] : [];
            readBufferLen = remainder.length;

            const monoChunk = needsDownmix
              ? downmixPCM16ToMono(nativeChunk, nativeChannels)
              : nativeChunk;
            const chunk = needsResample
              ? resamplePCM16(monoChunk, nativeRate, SAMPLE_RATE)
              : monoChunk;
            // Paused: the mic still runs, but this audio never joins the take (STT, archive or recovery WAV).
            const kept = pauseGate ? pauseGate.admit(chunk, nativeChunkBytes) : chunk;
            if (!kept) continue;
            if (lateParts) { lateParts.push(kept); continue; }
            chunkQueue.push(kept);
            capturedPcmBytesSoFar += kept.byteLength;
          }
        }
        if (lateParts) archiveLateSound(flattenChunks([...lateParts, ...drainPendingCapturedPcm()]), silenceMode, captureState?.inputDevice);
        readerDone = true;
      };

      // chunkProcessor: runs VAD on queued chunks (can take its time)
      const chunkProcessor = async () => {
        while (!resolved) {
          if (chunkQueue.length === 0) {
            if (readerDone) {
              // Recorder EOF: every byte is queued and processed; end rather than wait for a stop.
              if (micLossReason) finish(undefined, "recorder-eof");
              break;
            }
            await Bun.sleep(1);
            continue;
          }
          const chunk = chunkQueue.shift()!;

          pcmChunks.push(chunk);
          processedPcmBytes += chunk.byteLength;
          captureState?.windows?.keep(pcmChunks, processedPcmBytes);
          totalChunksProcessed++;
          recoveryWriter.appendCapturedChunk(chunk, pcmChunks);
          if (totalChunksProcessed === 1) invokeCaptureObserver("first_audio", captureState?.onFirstAudio);

          // Broadcast audio level every ~100ms (3 chunks × 32ms)
          if (totalChunksProcessed % 3 === 0) {
            const rmsRaw = calculateRMS(chunk);
            const rmsNormalized = Math.min(1.0, rmsRaw / 8000);
            broadcast({
              type: "audio_level",
              rms: Math.round(rmsNormalized * 100) / 100,
            });
          }

          if (pushToEnd) {
            if (pttSpeechDetectionAvailable) {
              pttVadPending = true;
              try {
                const detected = isSpeech(await processVADChunk(wholeVADChunk(chunk)));
                if (resolved) continue;
                if (!pauseGate?.isPaused()) captureState?.pause?.observe(detected, pcmChunks, processedPcmBytes);
                if (detected) {
                  pttLastSpeechAtMs = activeNow();
                  if (!resolved) userVoicePresent();
                  if (voiceAsk && !hasSpeech && !resolved) {
                    hasSpeech = true;
                    clearTimeout(timer);
                    timer = setTimeout(onTimeout, pttSilenceTimeoutMs);
                    invokeCaptureObserver("speech_start", captureState?.onSpeechStart);
                  }
                  if (captureState) captureState.pttLastSpeechEndSample = processedPcmBytes / BYTES_PER_SAMPLE;
                }
              } catch {
                pttSpeechDetectionAvailable = false;
                captureState?.pause?.discard();
                clearTimeout(timer);
                console.error("[voicelayer] PTT speech detection failed; silence timeout disabled");
              } finally { pttVadPending = false; }
              if (resolved) continue;
            }
            if (chunkedSession) {
              chunkedSession.pushChunk(chunk, true);
              pttChunksSent++;
            }
            if (hasStopSignal()) {
              beginPushToEndStopDrain();
              clearStopSignal();
            }
            if (finishIfPushToEndStopDrainComplete()) {
              return;
            }
          } else {
            // VAD: ONNX inference happens here, decoupled from pipe reader
            pttVadPending = true;
            let speechProb: number;
            try { speechProb = await processVADChunk(chunk); }
            finally { pttVadPending = false; }
            // A continuation resuming after a capture with loss evidence finished must not touch the
            // session (rebuilt from the final PCM) or decide anything.
            if (resolved) continue;
            const speechDetected = isSpeech(speechProb);
            chunkedSession?.pushChunk(chunk, speechDetected);

            // Log first 3 chunks for diagnostics
            if (totalChunksProcessed <= 3) {
              const rms = calculateRMS(chunk);
              console.error(
                `[voicelayer] VAD chunk #${totalChunksProcessed}: prob=${speechProb.toFixed(4)} rms=${rms.toFixed(0)}`,
              );
            }

            const hadSpeech = hasSpeech;
            const silenceObservation = silencePolicy.observe({
              speechDetected,
              holdEngaged: synchronizeRecordingHold(),
            });
            hasSpeech = silenceObservation.hasSpeech;

            if (speechDetected) {
              pttLastSpeechAtMs = activeNow();
              classificationGraceEndsAtMs = undefined;
              if (captureState) captureState.pttLastSpeechEndSample = processedPcmBytes / BYTES_PER_SAMPLE;
              userVoicePresent();
              if (!hadSpeech) {
                firstSpeechChunkIndex = pcmChunks.length - 1;
                if (voiceAskVad && !resolved) {
                  clearTimeout(timer);
                  timer = recordingHeld ? setTimeout(onTimeout, pttSilenceTimeoutMs) : undefined;
                  invokeCaptureObserver("speech_start", captureState?.onSpeechStart);
                }
                broadcast({ type: "speech", detected: true });
              }
            }

            if (hasStopSignal()) {
              traceConsumedStop();
              clearStopSignal();
              console.error(
                "[voicelayer] Stop signal received — ending recording",
              );
              finish(undefined, "stop-signal");
              return;
            }

            if (
              silenceObservation.shouldClose &&
              silenceObservation.reason === "post-speech-silence"
            ) {
              console.error(
                `[voicelayer] Silence detected (${silenceMode} mode) — ending recording`,
              );
              finish();
              return;
            }

            if (
              silenceObservation.shouldClose &&
              silenceObservation.reason === "pre-speech-silence"
            ) {
              console.error(
                `[voicelayer] No speech detected within ${PRE_SPEECH_TIMEOUT_SECONDS}s — ending recording`,
              );
              finish();
              return;
            }
          }
        }
      };

      // Run reader and processor concurrently
      processingSettled = Promise.all([
        pipeReader().catch((err) =>
          finish(err instanceof Error ? err : new Error(String(err))),
        ),
        chunkProcessor().catch((err) =>
          finish(err instanceof Error ? err : new Error(String(err))),
        ),
      ]).then(() => {});
    } catch (err) {
      finish(err instanceof Error ? err : new Error(String(err)));
    }
  });
  });
}

/**
 * Wait for user voice input via mic recording + STT transcription.
 * Returns the transcribed text, or null on timeout / no speech.
 *
 * THREAD-SAFETY: Callers must ensure only one recording is active at a time.
 * Use session booking (isVoiceBooked) before calling this function.
 *
 * @param timeoutMs - Max wait time in milliseconds
 * @param silenceMode - VAD silence mode: quick (0.5s), standard (1.5s), thoughtful (2.5s)
 * @param pushToEnd - If true, use push-to-end mode (no VAD, stop on signal only)
 */
export async function waitForInput(
  timeoutMs: number,
  silenceMode: SilenceMode = "standard",
  pushToEnd: boolean = false,
  options: WaitForInputOptions = {},
): Promise<string | null> {
  const timings = new TakeStageTimings();
  let windows: RecordingWindows | undefined;
  // The microphone can belong to a newer take by the time delivery is acknowledged.
  const timingTakeID = ownsBarCapture() ? recordingJobsSnapshot().mic_take_id : null;
  let pause: PausePolish | undefined;
  const archives = new Set<string>();
  const onArchiveCreated = options.onArchiveCreated;
  let pausedSpans: RecordingPauseSpan[] | undefined;
  options = { ...options, onArchiveCreated: path => {
    archives.add(path);
    stampPausedSpans(path, pausedSpans);
    onArchiveCreated?.(path);
  } };
  return withTakeStageTimings(timings, async () => {
  try {
  return await withScopedCaptureAdmission(async () => {
  throwIfWaitForInputAborted(options.signal);
  const currentRecordingState = getEffectiveRecordingState();
  if (currentRecordingState !== "idle" && !ownsBarCapture()) {
    throw new Error(
      `Recording already in progress (state: ${currentRecordingState})`,
    );
  }
  appendControlLayerEvent("capture.started", {
    silence_mode: silenceMode,
    push_to_end: pushToEnd,
    timeout_ms: timeoutMs,
    archive_source: options.archiveSource ?? null,
  });
  if (polishSurfaceForWaitOptions(options)) {
    warmPolishEndpointAtRecordingStart();
  }

  // Record audio to buffer
  let pcmData: Uint8Array | null;
  const captureState: RecordingCaptureState = {
    onStopSeen: () => timings.stopSeen(),
    archiveSource: options.archiveSource,
    recorder: options.recorder,
    noAnswerStartedAtMs: Date.now(),
    onCaptureStart: options.onCaptureStart,
    onSpeechStart: options.onSpeechStart,
    onRecordingHoldChange: options.onRecordingHoldChange,
  };
  // c8-M3: a take with a hole is never presented as complete. The count is final at the recorder's
  // stderr EOF: stamp at archive creation if it is already final, otherwise once at EOF.
  const overrunArchives = new Set<string>();
  const writeCaptureOverruns = (archivePath: string) => {
    const overruns = captureState.captureOverruns;
    if (!overruns?.count) return false;
    updateArchivedRecordingMetadata(join(archivePath, "audio.wav"), (metadata) => {
      metadata.capture_overruns = { count: overruns.count };
      metadata.capture_overrun_note = captureOverrunNote(overruns);
    });
    return true;
  };
  const stampCaptureOverruns = (archivePath: string) => {
    overrunArchives.add(archivePath);
    if (captureState.captureOverrunsFinal) writeCaptureOverruns(archivePath);
  };
  captureState.onCaptureOverrunsFinal = () => {
    for (const path of overrunArchives) {
      if (writeCaptureOverruns(path)) broadcast({ type: "archive_metadata_updated", recording_path: join(path, "audio.wav") });
    }
  };
  const chunkedSession = isChunkedSTTEnabled()
    ? new ChunkedRecordingSession(SAMPLE_RATE, silenceMode)
    : undefined;
  if (!chunkedSession) windows = captureState.windows = RecordingWindows.start(createWavBuffer, () =>
    !options.signal?.aborted && !hasStopSignal() && !hasCancelSignal());
  if (pushToEnd && options.archiveSource === "voicebar" && !chunkedSession && process.env.VOICELAYER_STT_POLISH_IN_PAUSE !== "0") {
    pause = captureState.pause = new PausePolish(pauseDecoder(createWavBuffer), rawText => {
      const env = processingEnv();
      return { rawText, cleanedText: preparePolishText(rawText, env), env };
    }, () => {
      const env = processingEnv();
      return !options.signal?.aborted && !recordingJobCancelled() && !recordingJobsSnapshot().processing_count &&
        !hasActiveVoiceOperation() && !hasStopSignal() && !hasCancelSignal() && pauseReady() &&
        getSTTPolishMode(env) === "on" && getSTTPolishEndpoint(env) === DEFAULT_POLISH_ENDPOINT &&
        (!env.QA_VOICE_STT_POLISH_MODEL?.trim() || env.QA_VOICE_STT_POLISH_MODEL.trim() === DEFAULT_POLISH_MODEL);
    });
  }
  let recognizerWake: RecognizerWake | undefined;
  captureState.onFirstAudio = () => { recognizerWake = wakeRecognizerAtRecordingStart(); };
  try {
    try {
      pcmData = await recordToBuffer(
        timeoutMs,
        silenceMode,
        pushToEnd,
        chunkedSession,
        options.signal,
        options.archiveSource !== undefined,
        captureState,
      );
    } finally { recognizerWake?.captureEnded(); pausedSpans = captureState.pausedSpans; }
    timings.captureEnded();
    captureState.inputDevice = await captureState.inputDeviceSnapshot;
  } catch (err) {
    timings.captureEnded();
    captureState.inputDevice = await captureState.inputDeviceSnapshot;
    if (
      err instanceof RecordingFailureWithCapturedPcm &&
      options.archiveSource !== undefined
    ) {
      const retainedWavData = createWavBuffer(err.pcmData);
      const durationMs = pcmDurationMs(err.pcmData);
      try {
        const capture = {
          inputDevice: captureState.inputDevice,
          options,
          audioBytes: retainedWavData,
          silenceMode,
          pushToEnd,
          durationMs,
          transcribedDurationMs: durationMs,
        };
        const archivePath =
          options.archiveSource === "voice_ask"
            ? archiveVoiceAskCapture(capture)
            : archiveVoiceBarUntranscribedRecording({
                ...capture,
                source: "voicebar",
                backend: "not-transcribed",
                reason: "captured",
              });
        if (options.archiveSource === "voicebar") {
          try {
            retainLastCaptureForRecovery(retainedWavData, "dictation");
            linkRetainedCaptureToArchive(join(archivePath, "audio.wav"));
          } catch (recoveryErr) {
            console.error(
              `[voicelayer] Failed to retain captured recording for retry: ${archiveDiagnosticReason(recoveryErr)}`,
            );
          }
        }
        stampCaptureOverruns(archivePath);
        invokeArchiveCreatedObserver(archivePath, options.onArchiveCreated);
        if (ownsBarCapture()) await finishBarCapture(captureState.recorderExited ?? Promise.resolve(), archivePath, async () => {});
      } catch (archiveErr) {
        const detail =
          archiveErr instanceof Error ? archiveErr.message : String(archiveErr);
        appendControlLayerEvent("capture.archive_failed", {
          archive_source: options.archiveSource,
          duration_ms: durationMs,
          error: archiveDiagnosticReason(archiveErr),
          recording_error: archiveDiagnosticReason(err.originalError),
        });
        const message = `${options.archiveSource} archive failed after capture abort: ${detail}`;
        if (options.archiveSource === "voice_ask") throw new Error(message);
        console.error(`[voicelayer] ${options.archiveSource} archive failed after capture abort: ${archiveDiagnosticReason(archiveErr)}`);
      }
    }
    appendControlLayerEvent("capture.recording_failed", {
      error: err instanceof Error ? err.message : String(err),
      recording_state: getEffectiveRecordingState(),
      silence_mode: silenceMode,
      push_to_end: pushToEnd,
      archive_source: options.archiveSource ?? null,
    });
    if (ownsBarCapture() && !(err instanceof RecordingFailureWithCapturedPcm)) {
      const failedArchive = archiveVoiceBarUntranscribedRecording({
        inputDevice: captureState.inputDevice,
        audioBytes: createWavBuffer(new Uint8Array()), source: "voicebar", silenceMode, pushToEnd,
        durationMs: 0, backend: "not-transcribed", reason: "recording-failed",
      });
      markArchivedRecordingNotTranscribed(join(failedArchive, "audio.wav"), "recording-failed");
      invokeArchiveCreatedObserver(failedArchive, options.onArchiveCreated);
      // An open microphone in VoiceBar would only delay the news: `runBarCapture` tells it and waits.
      if (!(err instanceof VoiceBarRecorderStuckError)) {
        await finishBarCapture(captureState.recorderExited ?? Promise.resolve(), failedArchive, async () => {});
      }
    }
    if (options.signal?.aborted || ownsBarCapture()) throw err;
    // H4 fix: broadcast error + idle so Voice Bar doesn't get stuck
    broadcast({
      type: "error",
      message: `Recording failed: ${err instanceof Error ? err.message : String(err)}`,
      recoverable: true,
    });
    if (
      !isRecordingConflictError(err) &&
      getEffectiveRecordingState() === "idle"
    ) {
      broadcast({ type: "state", state: "idle", source: "recording" });
    }
    throw err;
  }
  // MICDROP2/3 retain the whole capture; silence expiry may bound only decoder input below.
  const micDisconnect = captureState.micDisconnect ?? null;
  const unconfirmedDeviceLoss = captureState.unconfirmedDeviceLoss ?? null;
  if (unconfirmedDeviceLoss) {
    // A report the audio did not confirm (a wrong device, or nothing after it): journal only.
    appendControlLayerEvent("capture.mic_loss_unconfirmed", {
      reason: unconfirmedDeviceLoss.reason,
      event_offset_ms: unconfirmedDeviceLoss.eventOffsetMs,
      push_to_end: pushToEnd,
      archive_source: options.archiveSource ?? null,
    });
  }
  const micNote = micDisconnect ? micDisconnectNote(micDisconnect) : null;
  if (micDisconnect && micNote) {
    appendControlLayerEvent("capture.mic_disconnected", {
      reason: micDisconnect.reason,
      at_ms: micDisconnect.atMs,
      last_signal_ms_estimate: micDisconnect.lastSignalMs,
      push_to_end: pushToEnd,
      archive_source: options.archiveSource ?? null,
    });
    // A device that never carried signal has no moment it was lost: no "0:00".
    broadcast(micDisconnect.atMs === null
      ? { type: "error", message: micNote, recoverable: true, show_during_bar_recording: true }
      : { type: "mic_disconnected", at_ms: micDisconnect.atMs, reason: micDisconnect.reason, message: micNote });
  }
  const stampMicDisconnect = (archivePath: string) => {
    stampCaptureOverruns(archivePath);
    if (!micDisconnect) return;
    updateArchivedRecordingMetadata(join(archivePath, "audio.wav"), (metadata) => {
      metadata.mic_disconnected_at_ms = micDisconnect.atMs;
      metadata.mic_disconnect_reason = micDisconnect.reason;
      metadata.mic_disconnect_note = micNote;
    });
  };
  if (!pcmData) {
    throwIfWaitForInputAborted(options.signal);
    clearCancelSignal();
    broadcast({ type: "state", state: "idle", source: "recording" });
    const emptyArchive = ownsBarCapture() ? archiveVoiceBarUntranscribedRecording({
      inputDevice: captureState.inputDevice,
      audioBytes: createWavBuffer(new Uint8Array()), source: "voicebar", silenceMode, pushToEnd,
      durationMs: 0, backend: "not-transcribed", reason: recordingJobCancelled() ? "cancelled" : "captured",
    }) : null;
    if (emptyArchive) {
      stampCaptureOverruns(emptyArchive);
      invokeArchiveCreatedObserver(emptyArchive, options.onArchiveCreated);
    }
    return finishBarCapture(captureState.recorderExited ?? Promise.resolve(), emptyArchive, async () => null);
  }

  const postCaptureProcessingStartedAtMs =
    options.archiveSource === "voicebar"
      ? readReceiptMonotonicNow(options.monotonicNow)
      : undefined;

  const retainedWavData = createWavBuffer(pcmData);
  const isPhysicalStop = pushToEnd && options.archiveSource === "voicebar" &&
    captureState.physicalPressStop === true && !hasCancelSignal();
  const pressInput = physicalStopInput(pcmData, isPhysicalStop, SAMPLE_RATE, captureState.clickWindowMs);
  if (captureState.physicalPressStop) {
    console.error(`[voicelayer] Physical stop input: ${pressInput.reason}; candidates=${pressInput.candidateFrames.length}`);
    appendControlLayerEvent("capture.physical_stop_input", {
      reason: pressInput.reason, candidates: pressInput.candidateFrames.length,
      removed_frames: (pcmData.byteLength - pressInput.pcmData.byteLength) / 2,
    });
  }
  // Physical-stop fallback must really keep everything. The legacy silence
  // trimmer could otherwise cut seconds before this feature's bounded window.
  // D3b bounds only silence-expired STT input by Silero speech + 3s; the archive stays complete.
  // MICDROP3 R1 (Sol): any loss evidence (EOF, or a CoreAudio report confirmed or not) decodes the
  // complete kept capture: no trimmer, so the backend WAV, the rebuilt session and recovery are whole.
  const hasMicLossEvidence = micDisconnect !== null || unconfirmedDeviceLoss !== null;
  const pttNoSpeech = captureState.pttSilenceTimeout === true && !captureState.pttUncheckedAudio &&
    captureState.pttLastSpeechEndSample === undefined;
  const pttDecodeEndBytes = captureState.pttLastSpeechEndSample === undefined ? 0 : Math.min(
    pcmData.byteLength, (captureState.pttLastSpeechEndSample + 3 * SAMPLE_RATE) * BYTES_PER_SAMPLE,
  );
  const pttDecodePcm = captureState.pttUncheckedAudio ? pcmData : pcmData.subarray(0, pttDecodeEndBytes);
  const sttTrim = captureState.pttSilenceTimeout ? {
    pcmData: pttDecodePcm, trimmed: pttDecodePcm.byteLength < pcmData.byteLength,
    rawDurationMs: pcmDurationMs(pcmData),
    transcribedDurationMs: pcmDurationMs(pttDecodePcm),
  } : hasMicLossEvidence || captureState.endedWhilePaused ? {
    // Recording pause: a take stopped while paused ends at the click, so a quiet tail before it may be
    // quiet speech; STT gets every gated byte, exactly as archived (Etan's law: never trim his words).
    pcmData, trimmed: false,
    rawDurationMs: pcmDurationMs(pcmData),
    transcribedDurationMs: pcmDurationMs(pcmData),
  } : isPhysicalStop ? {
    pcmData: pressInput.pcmData, trimmed: pressInput.reason === "cut",
    rawDurationMs: pcmDurationMs(pcmData),
    transcribedDurationMs: pcmDurationMs(pressInput.pcmData),
  } : trimTrailingSilenceForSTT(pcmData, pushToEnd);
  let voiceAskArchivePath: string | null = null;
  let voiceBarArchivePath: string | null = null;
  // P0: archive completed dictation before any callback, speech gate, or STT.
  // The single retained WAV is overwritten by the next capture; it cannot be
  // the only copy while a decoder is hung or after a failed/cancelled decode.
  if (options.archiveSource === "voicebar") {
    try {
      voiceBarArchivePath = archiveVoiceBarUntranscribedRecording({
        inputDevice: captureState.inputDevice,
        audioBytes: retainedWavData,
        source: "voicebar",
        silenceMode,
        pushToEnd,
        durationMs: sttTrim.rawDurationMs,
        transcribedDurationMs: sttTrim.transcribedDurationMs,
        backend: "not-transcribed",
        reason: "captured",
      });
      // recordToBuffer's incremental writer already retained this capture.
      // Link as soon as the row exists: callbacks, gates, aborts or a stalled
      // decoder must not leave recovery unable to finalize the same row.
      linkRetainedCaptureToArchive(join(voiceBarArchivePath, "audio.wav"));
      stampMicDisconnect(voiceBarArchivePath);
      invokeArchiveCreatedObserver(voiceBarArchivePath, options.onArchiveCreated);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const message = `voicebar archive failed: ${detail}`;
      appendControlLayerEvent("capture.archive_failed", {
        archive_source: "voicebar",
        duration_ms: sttTrim.rawDurationMs,
        error: archiveDiagnosticReason(err),
      });
      console.error(`[voicelayer] voicebar archive failed: ${archiveDiagnosticReason(err)}`);
      broadcast({ type: "error", message, recoverable: true });
      if (ownsRecordingJob()) throw err;
    }
  }
  if (options.archiveSource === "voice_ask") {
    try {
      voiceAskArchivePath = archiveVoiceAskCapture({
        inputDevice: captureState.inputDevice,
        options,
        audioBytes: retainedWavData,
        silenceMode,
        pushToEnd,
        durationMs: sttTrim.rawDurationMs,
        transcribedDurationMs: sttTrim.transcribedDurationMs,
      });
      stampMicDisconnect(voiceAskArchivePath);
      invokeArchiveCreatedObserver(
        voiceAskArchivePath,
        options.onArchiveCreated,
      );
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.error(
        `[voicelayer] Failed to archive voice_ask capture: ${archiveDiagnosticReason(err)}`,
      );
      const archiveError = `voice_ask archive failed: ${detail}`;
      appendControlLayerEvent("capture.archive_failed", {
        archive_source: "voice_ask",
        duration_ms: sttTrim.rawDurationMs,
        error: archiveDiagnosticReason(err),
      });
      setRecordingState("idle");
      broadcast({
        type: "error",
        message: archiveError,
        recoverable: true,
      });
      broadcast({ type: "state", state: "idle", source: "recording" });
      throw new Error(archiveError);
    }
  }
  try {
    options.onCaptureEnd?.(sttTrim.transcribedDurationMs);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    appendControlLayerEvent("capture.completion_callback_failed", {
      archive_source: options.archiveSource ?? null,
      duration_ms: sttTrim.rawDurationMs,
      error: detail,
    });
    setRecordingState("idle");
    broadcast({
      type: "error",
      message: `Capture completion failed: ${detail}`,
      recoverable: true,
    });
    broadcast({ type: "state", state: "idle", source: "recording" });
    throw err;
  }
  throwIfWaitForInputAborted(options.signal);
  if (captureState.noAnswerExpired) {
    clearCancelSignal();
    invokeCaptureObserver("no_answer", () => options.onNoAnswer?.(captureState.noAnswerExpired === "unclassified"));
    if (captureState.noAnswerExpired === "silence") invokeCaptureObserver("no_speech", options.onNoSpeech);
    broadcast({ type: "state", state: "idle", source: "recording" });
    return null; // Already archived above; never send a silent take to STT.
  }

  // Check if recording was cancelled (X button) — keep a recovery WAV but don't transcribe.
  if (consumeCancelSignalForRecording()) {
    retainLastCaptureForRecovery(
      retainedWavData,
      polishSurfaceForWaitOptions(options),
    );
    if (voiceBarArchivePath) {
      const audioPath = join(voiceBarArchivePath, "audio.wav");
      updateArchivedRecordingMetadata(audioPath, (metadata) => {
        metadata.transcription_status = "cancelled";
      });
      linkRetainedCaptureToArchive(audioPath);
    }
    console.error(
      "[voicelayer] Recording cancelled — retained audio for recovery",
    );
    appendControlLayerEvent("capture.cancelled", {
      duration_ms: pcmDurationMs(pcmData),
      silence_mode: silenceMode,
      push_to_end: pushToEnd,
      archive_source: options.archiveSource ?? null,
      retained_recording: true,
    });
    broadcast({ type: "state", state: "idle" });
    return finishBarCapture(captureState.recorderExited ?? Promise.resolve(), voiceBarArchivePath, async () => null);
  }

  if (sttTrim.trimmed) {
    console.error(
      `[voicelayer] ${captureState.pttSilenceTimeout ? "Silero speech window" : isPhysicalStop ? "Physical-stop cutoff" : "Trimmed trailing silence"} before STT: raw=${sttTrim.rawDurationMs}ms, transcribed=${sttTrim.transcribedDurationMs}ms`,
    );
    appendControlLayerEvent("capture.stt_trim", {
      raw_duration_ms: sttTrim.rawDurationMs,
      transcribed_duration_ms: sttTrim.transcribedDurationMs,
      trimmed_ms: sttTrim.rawDurationMs - sttTrim.transcribedDurationMs,
      silence_mode: silenceMode,
      push_to_end: pushToEnd,
      archive_source: options.archiveSource ?? null,
    });
  }

  const noSpeechGate = measureTakeStage("gates", () => evaluateNoSpeechGate(sttTrim.pcmData));
  const vadNoSpeech = !pushToEnd && captureState.vadSpeechDetected === false;
  const transcriptionAllowed = captureState.pttSilenceTimeout ? !pttNoSpeech : noSpeechGate.allowed && !vadNoSpeech;
  console.error(
    `[voicelayer] Recording gate: duration=${noSpeechGate.durationMs}ms, ` +
      `rms=${noSpeechGate.rms.toFixed(0)}, ` +
      `dbfs=${Number.isFinite(noSpeechGate.dbfs) ? noSpeechGate.dbfs.toFixed(1) : "-inf"}, ` +
      `vad_speech=${captureState.vadSpeechDetected ?? "unknown"}, ` +
      `allowed=${transcriptionAllowed}` +
      (sttTrim.trimmed ? `, raw_duration=${sttTrim.rawDurationMs}ms` : ""),
  );
  if (!transcriptionAllowed) {
    const noSpeechReason = pttNoSpeech ? "no-speech" : vadNoSpeech ? "vad-no-speech" : noSpeechGate.reason;
    // A device that was live and then lost is not a TCC failure: never respawn the daemon for it.
    // A never-live one keeps main's broken-mic classification (sox may exit on a TCC denial).
    const captureFailure = pttNoSpeech || vadNoSpeech || micDisconnect?.atMs != null
      ? null
      : classifyCaptureFailure(noSpeechGate);
    console.error(
      `[voicelayer] Dropping recording before STT: ${noSpeechReason} ` +
        `(duration=${noSpeechGate.durationMs}ms, rms=${noSpeechGate.rms.toFixed(0)}, ` +
        `dbfs=${Number.isFinite(noSpeechGate.dbfs) ? noSpeechGate.dbfs.toFixed(1) : "-inf"})`,
    );
    clearCancelSignal();
    if (voiceBarArchivePath) {
      markArchivedRecordingNotTranscribed(
        join(voiceBarArchivePath, "audio.wav"),
        pttNoSpeech ? "no-speech" : noSpeechArchiveReason(
          noSpeechReason === "vad-no-speech" ||
            noSpeechReason === "too-short" ||
            noSpeechReason === "too-quiet"
            ? noSpeechReason
            : "no-speech",
          noSpeechGate.dbfs,
        ),
        { dbfs: noSpeechGate.dbfs },
      );
    }
    invokeCaptureObserver("no_speech", options.onNoSpeech);
    appendControlLayerEvent("capture.no_speech", {
      reason: noSpeechReason ?? null,
      duration_ms: noSpeechGate.durationMs,
      raw_duration_ms: sttTrim.rawDurationMs,
      transcribed_duration_ms: sttTrim.transcribedDurationMs,
      rms: noSpeechGate.rms,
      dbfs: Number.isFinite(noSpeechGate.dbfs) ? noSpeechGate.dbfs : null,
      trimmed: sttTrim.trimmed,
      silence_mode: silenceMode,
      push_to_end: pushToEnd,
      archive_source: options.archiveSource ?? null,
      vad_speech_detected: captureState.vadSpeechDetected ?? null,
      capture_failure: captureFailure?.type ?? null,
    });
    if (captureFailure) {
      broadcast({
        type: "error",
        message: captureFailure.message,
        recoverable: true,
        show_during_bar_recording: true,
        capture_failure: captureFailure.type,
      });
      return finishBarCapture(captureState.recorderExited ?? Promise.resolve(), voiceBarArchivePath, async () => null);
    }
    broadcast({ type: "state", state: "idle", source: "recording" });
    return finishBarCapture(captureState.recorderExited ?? Promise.resolve(), voiceBarArchivePath, async () => null);
  }

  if (pushToEnd && !captureState.pttSilenceTimeout) {
    try {
      const pushToEndSpeechGate = await measureTakeStageAsync("gates", () => evaluatePushToEndSpeechGate(
        sttTrim.pcmData,
      ));
      throwIfWaitForInputAborted(options.signal);
      console.error(
        `[voicelayer] push-to-end speech gate: detected=${pushToEndSpeechGate.detected} ` +
          `(speech-chunks=${pushToEndSpeechGate.speechChunks}, scanned-chunks=${pushToEndSpeechGate.totalChunks}, ` +
          `take-chunks=${Math.ceil(sttTrim.pcmData.byteLength / VAD_CHUNK_BYTES)}; scan stops at first speech confirmation)`,
      );
      if (!pushToEndSpeechGate.detected) {
        clearCancelSignal();
        if (voiceBarArchivePath) {
          markArchivedRecordingNotTranscribed(
            join(voiceBarArchivePath, "audio.wav"),
            noSpeechArchiveReason("no-speech", noSpeechGate.dbfs),
            { dbfs: noSpeechGate.dbfs },
          );
        }
        invokeCaptureObserver("no_speech", options.onNoSpeech);
        broadcast({ type: "state", state: "idle", source: "recording" });
        return finishBarCapture(captureState.recorderExited ?? Promise.resolve(), voiceBarArchivePath, async () => null);
      }
    } catch (err) {
      if (options.signal?.aborted) throw err;
      console.error(
        `[voicelayer] push-to-end speech gate skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return finishBarCapture(captureState.recorderExited ?? Promise.resolve(), voiceBarArchivePath, async takeSignal => {
  throwIfWaitForInputAborted(options.signal);
  const decodeSignal = takeSignal && options.signal ? AbortSignal.any([takeSignal, options.signal]) : takeSignal ?? options.signal;
  const discardCancelledTranscript = () => {
    if (voiceBarArchivePath) {
      updateArchivedRecordingMetadata(join(voiceBarArchivePath, "audio.wav"), metadata => {
        metadata.transcription_status = "cancelled";
      });
    }
    setRecordingState("idle");
    broadcast({ type: "state", state: "idle", source: "recording" });
    return null;
  };
  // Broadcast transcribing state to Voice Bar
  invokeCaptureObserver(
    "phase_change",
    options.onPhaseChange
      ? () => options.onPhaseChange?.("transcribing")
      : undefined,
  );
  setRecordingState("transcribing");
  // stt_audio_ms lets VoiceBar size its wait to the voice_ask return deadline
  // (4x decoded audio) even if it missed this take's recording-start event.
  broadcast({ type: "state", state: "transcribing", stt_audio_ms: sttTrim.transcribedDurationMs });
  broadcast({
    type: "transcription_status",
    status: "warming",
    message: "Loading speech model",
  });

  // Save as WAV to temp file
  let decoderCopy: string | undefined;
  try {
    const sttWavData = sttTrim.trimmed
      ? createWavBuffer(sttTrim.pcmData)
      : retainedWavData;
    // MICDROP2: after loss evidence the session may lack chunks VAD never reached; rebuild it whole (Sol R1 #2).
    if (chunkedSession && (sttTrim.trimmed || hasMicLossEvidence || captureState.pttUncheckedAudio)) {
      chunkedSession.replaceWithPCM(sttTrim.pcmData, true);
    }
    const takeSignal = recordingJobSignal();
    const decodeSignal = takeSignal && options.signal
      ? AbortSignal.any([takeSignal, options.signal]) : takeSignal ?? options.signal;
    const useChunkedTranscription = !!chunkedSession;
    retainLastCaptureForRecovery(
      retainedWavData,
      polishSurfaceForWaitOptions(options),
    );
    if (voiceBarArchivePath) {
      linkRetainedCaptureToArchive(join(voiceBarArchivePath, "audio.wav"));
    }
    const wavPath = writeDecoderCopy(sttWavData);
    decoderCopy = wavPath;

    // Transcribe with selected backend
    const backend = await measureTakeStageAsync("decode", () => getBackend());
    throwIfWaitForInputAborted(decodeSignal);
    broadcast({
      type: "transcription_status",
      status: "transcribing",
      message: "Transcribing",
    });
    console.error(
      `[voicelayer] Transcribing with ${backend.name}${useChunkedTranscription ? " (chunked)" : ""}...`,
    );
    let finalized: FinalizedTranscriptionResult;
    let sttBackendLabel = backend.name;
    const chunkBackendLabels = new Set<string>();
    let gateRemoval: STTAttemptEvidence["gateRemoval"];
    const noteGateRemoval = (evidence: STTAttemptEvidence | undefined) => {
      if (evidence?.gateRemoval) gateRemoval = { gate: evidence.gateRemoval.gate,
        removedSpans: (gateRemoval?.removedSpans ?? 0) + evidence.gateRemoval.removedSpans,
        rawCharacters: (gateRemoval?.rawCharacters ?? 0) + evidence.gateRemoval.rawCharacters };
    };

    if (useChunkedTranscription) {
      chunkedSession.finalize();
      const segments = chunkedSession.consumeSegments();
      const rawText = await transcribeChunkSequenceRaw(
        segments,
        async (chunk, prompt) => {
          throwIfWaitForInputAborted(options.signal);
          const chunkPath = writeDecoderCopy(createWavBuffer(chunk));
          try {
            throwIfWaitForInputAborted(decodeSignal);
            const result = await measureTakeStageAsync("decode", () => backend.transcribe(chunkPath, {
              signal: decodeSignal,
              promptOverride: prompt,
            }));
            chunkBackendLabels.add(result.backend);
            noteGateRemoval(result.attemptEvidence);
            throwIfWaitForInputAborted(decodeSignal);
            return result.text;
          } finally {
            try {
              if (existsSync(chunkPath)) unlinkSync(chunkPath);
            } catch {}
          }
        },
      );
      throwIfWaitForInputAborted(options.signal);
      finalized = await finalizeTranscriptionResultForSurface(
        rawText,
        polishSurfaceForWaitOptions(options),
      );
      if (chunkBackendLabels.size === 1) {
        sttBackendLabel = [...chunkBackendLabels][0]!;
      } else if (chunkBackendLabels.size > 1) {
        sttBackendLabel = `mixed(${[...chunkBackendLabels].join("|")})`;
      }
    } else {
      const result = await measureTakeStageAsync("decode", () =>
        backend.transcribe(wavPath, { signal: decodeSignal, windows: windows?.counts.sent ? windows.counts : undefined }));
      sttBackendLabel = result.backend;
      noteGateRemoval(result.attemptEvidence);
      throwIfWaitForInputAborted(decodeSignal);
      // Built BEFORE the finalize call, and abortable: the pause map is a
      // whole-file VAD pass, and a cancelled voice_ask must settle now rather
      // than after it (Macroscope round 1, HIGH).
      const finalizeEnv = processingEnv();
      const boundaryContext = shouldBuildBoundaryContext(result.text, finalizeEnv)
        ? await measureTakeStageAsync("dictionary_rules", () => buildBoundaryContext(
            wavPath,
            result.segments,
            result.segmentsAudioSha256,
            finalizeEnv,
            decodeSignal,
          ))
        : undefined;
      throwIfWaitForInputAborted(decodeSignal);
      finalized = await finalizeTranscriptionResultForSurface(
        result.text,
        polishSurfaceForWaitOptions(options),
        finalizeEnv,
        boundaryContext,
        pause,
      );
      if (result.text.trim() && !finalized.text) {
        console.error(
          `[voicelayer] Suppressed non-meaningful transcription: raw_chars=${result.text.length}`,
        );
      }
    }
    throwIfWaitForInputAborted(options.signal);
    // Whitespace is no words: identity mode hands the raw decode back untouched.
    const text = finalized.text.trim() ? finalized.text : "";
    const finalTranscriptReadyAtMs =
      options.archiveSource === "voicebar" && text
        ? readReceiptMonotonicNow(options.monotonicNow)
        : undefined;
    const dictationReceipt = buildDictationReceipt({
      audioDurationMs: sttTrim.rawDurationMs,
      processingStartedAtMs: postCaptureProcessingStartedAtMs,
      finalTranscriptReadyAtMs,
    });
    console.error(`[voicelayer] Transcription: chars=${text.length} bytes=${Buffer.byteLength(text, "utf8")}`);

    // MICDROP2/3: after any loss evidence, recovery keeps the whole recording, not a trimmed decode copy.
    retainLastCaptureForRecovery(
      hasMicLossEvidence ? retainedWavData : sttWavData,
      polishSurfaceForWaitOptions(options),
    );
    if (voiceBarArchivePath) {
      linkRetainedCaptureToArchive(join(voiceBarArchivePath, "audio.wav"));
    }

    if (consumeCancelSignalForRecording()) return discardCancelledTranscript();

    throwIfWaitForInputAborted(options.signal);
    const gateArchive = voiceBarArchivePath ?? voiceAskArchivePath;
    if (!text) recordArchivedGateRemoval(gateArchive ? join(gateArchive, "audio.wav") : null, gateRemoval);
    let archivedRecordingPath: string | null = null;
    if (text) {
      try {
        if (voiceBarArchivePath) {
          updateArchivedTranscript(join(voiceBarArchivePath, "audio.wav"), text, {
            backend: sttBackendLabel,
            languageMode: getLanguageModeFromEnv(),
            transcribedDurationMs: sttTrim.transcribedDurationMs,
            processingDurationMs: dictationReceipt?.processing_duration_ms,
            polishStatus: finalized.polishStatus,
          });
          archivedRecordingPath = voiceBarArchivePath;
        } else {
          archivedRecordingPath = voiceAskArchivePath
            ? finalizeVoiceAskArchive(voiceAskArchivePath, {
                transcript: text,
                backend: sttBackendLabel,
                transcribedDurationMs: sttTrim.transcribedDurationMs,
                polishStatus: finalized.polishStatus,
              })
            : archiveWaitForInputRecording({
                options,
                audioBytes: retainedWavData,
                transcript: text,
                silenceMode,
                pushToEnd,
                durationMs: sttTrim.rawDurationMs,
                transcribedDurationMs: sttTrim.transcribedDurationMs,
                backend: sttBackendLabel,
                polishStatus: finalized.polishStatus,
              });
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        console.error(`[voicelayer] Failed to archive recording: ${archiveDiagnosticReason(err)}`);
        if (options.archiveSource === "voice_ask") {
          throw new Error(`voice_ask archive failed: ${detail}`);
        }
        if (voiceBarArchivePath) {
          broadcast({
            type: "error",
            message: `voicebar archive finalization failed: ${detail}`,
            recoverable: true,
          });
        }
      }
      if (archivedRecordingPath) {
        stampPausedSpans(archivedRecordingPath, pausedSpans);
        linkRetainedCaptureToArchive(join(archivedRecordingPath, "audio.wav"));
        recordArchivedGateRemoval(join(archivedRecordingPath, "audio.wav"), gateRemoval);
      }
    } else if (voiceBarArchivePath) {
      markArchivedRecordingNotTranscribed(
        join(voiceBarArchivePath, "audio.wav"),
        "empty-transcript",
        {},
      );
    }

    throwIfWaitForInputAborted(options.signal);
    // Broadcast transcription result + idle state to Voice Bar
    if (text) {
      await measureTakeStageAsync("delivery", () => deliverInputTranscription({
        type: "transcription",
        text,
        ...transcriptionPolishMetadata(finalized),
        ...(archivedRecordingPath
          ? {
              recording_path: join(archivedRecordingPath, "audio.wav"),
              recording_created_at: archivedRecordingCreatedAt(join(archivedRecordingPath, "audio.wav")),
              recording_is_latest: archivedRecordingIsLatest(join(archivedRecordingPath, "audio.wav")),
            }
          : {}),
        ...(options.archiveSource === "voicebar" &&
        archivedRecordingPath &&
        dictationReceipt
          ? { dictation_receipt: dictationReceipt }
          : {}),
      }, outcome => {
        if (archivedRecordingPath) {
          updateArchivedRecordingMetadata(join(archivedRecordingPath, "audio.wav"), metadata => {
            metadata.delivery_status = outcome;
            metadata.delivery_note = outcome === "not_inserted" ? "Not pasted: target changed" : "Paste unverified. Text kept in History.";
          });
          broadcast({ type: "archive_metadata_updated", recording_path: join(archivedRecordingPath, "audio.wav") });
        }
      }));
    }
    setRecordingState("idle");
    broadcast({ type: "state", state: "idle", source: "recording" });

    // F1: the spoken-length measure walks the whole capture, so it runs after the transcript
    // has been delivered and pasted, never in front of it.
    if (text && voiceBarArchivePath && archivedRecordingPath === voiceBarArchivePath) {
      const spokenAudioPath = join(voiceBarArchivePath, "audio.wav");
      setImmediate(() => {
        try {
          recordArchivedSpokenDuration(spokenAudioPath, pcmData);
          // History may have cached this entry between delivery and now; the write is durable, so say so.
          broadcast({ type: "archive_metadata_updated", recording_path: spokenAudioPath });
        } catch (err) {
          console.error(`[voicelayer] Failed to record spoken length: ${archiveDiagnosticReason(err)}`);
        }
      });
    }

    return text || null;
  } catch (err) {
    if (takeSignal?.aborted) return discardCancelledTranscript();
    setRecordingState("idle");
    if (options.signal?.aborted) {
      throw err;
    }
    const errorMessage = err instanceof Error ? err.message : String(err);
    if (voiceBarArchivePath) {
      markArchivedRecordingNotTranscribed(
        join(voiceBarArchivePath, "audio.wav"),
        "transcription-failed",
        { detail: errorMessage },
      );
    }
    broadcast({
      type: "error",
      message: errorMessage.startsWith("voice_ask archive failed:")
        ? errorMessage
        : `Transcription failed: ${errorMessage}`,
      recoverable: true,
    });
    broadcast({ type: "state", state: "idle", source: "recording" });
    throw err;
  } finally {
    // Clean up temp file
    try {
      if (decoderCopy) unlinkSync(decoderCopy);
    } catch {}
  }
  });
  });
  } finally {
    windows?.finish();
    pause?.finish();
    const stageTimings = timings.snapshot();
    for (const path of archives) {
      updateArchivedRecordingMetadata(join(path, "audio.wav"), metadata => {
        metadata.stage_timings_ms = stageTimings;
      });
    }
    console.error(timings.logLine([...archives].map(path => basename(path)), timingTakeID, stageTimings));
    appendControlLayerEvent("transcription.stage_timings", { archive_source: options.archiveSource ?? null,
      stage_timings_ms: stageTimings }, { topic: "voice.transcription" });
  }
  });
}

/**
 * Clear input state — no-op in current architecture.
 * Kept for API compatibility with mcp-server.ts.
 */
export function clearInput(): void {
  // No persistent state to clear — recordings are ephemeral
}

export function getRecordingState(): "idle" | "recording" | "transcribing" {
  return getEffectiveRecordingState();
}

export class SoxMicCapture implements MicCapture {
  recordToBuffer(
    timeoutMs: number,
    silenceMode: SilenceMode = "standard",
    pushToEnd = false,
  ): Promise<Uint8Array | null> {
    return recordToBuffer(timeoutMs, silenceMode, pushToEnd);
  }

  waitForInput(
    timeoutMs: number,
    silenceMode: SilenceMode = "standard",
    pushToEnd = false,
    options: MicCaptureOptions = {},
  ): Promise<string | null> {
    return waitForInput(
      timeoutMs,
      silenceMode,
      pushToEnd,
      options.archiveRecording ? { archiveSource: "voicebar" } : {},
    );
  }

  clear(): void {
    clearInput();
  }

  getState(): "idle" | "recording" | "transcribing" {
    return getRecordingState();
  }
}

export function hasRetainedRecording(): boolean {
  return existsSync(retainedRecordingFilePath());
}

function rebuildTranscriptionProvenance(
  previous: Record<string, unknown>,
  input: Parameters<typeof buildRecordingProvenance>[0],
): RecordingProvenance {
  const rebuilt = buildRecordingProvenance(input);
  if (typeof previous.host === "string") {
    rebuilt.host = previous.host;
  }
  if (typeof previous.chip === "string" || previous.chip === null) {
    rebuilt.chip = previous.chip;
  }
  return rebuilt;
}

// AIDEV-NOTE: `transcribed_duration_ms` is the slice of audio STT actually saw,
// which is shorter than `duration_ms`/`raw_duration_ms` (mic-on time) whenever the
// trailing-silence trim fires. Retranscribing recomputes that slice, so the field
// must be rewritten here or the archive keeps reporting the original capture's
// value forever — which is what happened before this was threaded through.
export function updateArchivedTranscript(
  audioPath: string,
  text: string,
  transcription: {
    backend: string;
    languageMode: string;
    transcribedDurationMs?: number;
    processingDurationMs?: number;
    polishStatus?: STTPolishStatus | null;
    provenanceProbe?: RecordingProvenanceProbe;
    legacyWithoutMetadata?: boolean;
  },
): void {
  const archivePath = dirname(audioPath);
  const metadataPath = join(archivePath, "metadata.json");
  // Some legacy History entries never had a metadata file. Never downgrade
  // a paired archive to this path when its metadata disappears during STT.
  if (transcription.legacyWithoutMetadata && !existsSync(metadataPath)) {
    atomicWriteFile(join(archivePath, "voicelayer-transcript.txt"), text);
    return;
  }
  let metadata: Record<string, unknown>;
  try {
    metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
  } catch (error) {
    // Parser diagnostics can include fragments of archived text.
    const message = `Failed to update archived recording metadata: ${archiveDiagnosticReason(error)}`;
    console.error(`[voicelayer] ${message}`);
    throw new Error(message);
  }
  tagTranscription(metadata);
  metadata.backend = transcription.backend;
  metadata.language_mode = transcription.languageMode;
  metadata.transcription_status = "transcribed";
  delete metadata.not_transcribed_reason;
  delete metadata.not_transcribed_detail;
  delete metadata.last_stt_gate_removal;
  if (transcription.transcribedDurationMs !== undefined) {
    metadata.transcribed_duration_ms = transcription.transcribedDurationMs;
  }
  // The processing time belongs to the transcript now stored, including a
  // new re-transcription attempt rather than the original capture's receipt.
  if (transcription.processingDurationMs !== undefined) {
    metadata.processing_duration_ms = transcription.processingDurationMs;
  }
  metadata.voicelayer_transcript_chars = text.length;
  if (metadata.source === "voice_ask") {
    metadata.user_transcript_chars = text.length;
  }
  // Keep the provenance block honest about the backend that produced the
  // transcript now on disk. A pre-provenance recording is left as it is —
  // backfilling this machine's facts onto an old recording would be a lie.
  const provenance = metadata.provenance;
  if (provenance && typeof provenance === "object") {
    metadata.provenance = rebuildTranscriptionProvenance(
      provenance as Record<string, unknown>,
      {
        backend: transcription.backend,
        languageMode: transcription.languageMode,
        polishStatus: transcription.polishStatus,
        probe: transcription.provenanceProbe,
      },
    );
  }
  metadata.audio_sha256 = archivedAudioSha256(audioPath);
  commitTranscriptPair(archivePath, text, metadata);
}

function archivedAudioSha256(audioPath: string): string {
  return createHash("sha256").update(readFileSync(audioPath)).digest("hex");
}

/** Timestamp identity for recents: a re-decode must keep the archive's original time. */
function archivedRecordingCreatedAt(audioPath: string): string | undefined {
  try {
    const metadata = JSON.parse(readFileSync(join(dirname(audioPath), "metadata.json"), "utf8"));
    const value = metadata.created_at;
    return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Same immutable newest-first folder order as Settings History, excluding ask exchanges.
 * Unknown metadata is not evidence that a recovery may overtake an undated legacy row.
 */
function archivedRecordingIsLatest(audioPath: string): boolean {
  try {
    const root = resolvedRecordingsArchiveRoot();
    const target = realpathSync(audioPath);
    const days = readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(entry.name))
      .map(entry => entry.name).sort().reverse();
    for (const day of days) {
      const captures = readdirSync(join(root, day), { withFileTypes: true })
        .filter(entry => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{8}$/.test(entry.name))
        .map(entry => entry.name).sort().reverse();
      for (const id of captures) {
        const candidate = join(root, day, id, "audio.wav");
        if (!existsSync(candidate)) continue;
        const metadata = JSON.parse(readFileSync(join(root, day, id, "metadata.json"), "utf8"));
        if (metadata.source === "voice_ask") continue;
        if (metadata.source !== "voicebar") return false;
        if (!archivedRecordingCreatedAt(candidate)) return false;
        return realpathSync(candidate) === target;
      }
    }
  } catch {
    // Incomplete/unreadable archives leave legacy age unknown.
  }
  return false;
}

/** Recording pause: the take's paused spans, so an eval can tell a pause from lost words. */
function stampPausedSpans(archivePath: string, spans: RecordingPauseSpan[] | undefined): void {
  if (!spans?.length) return;
  updateArchivedRecordingMetadata(join(archivePath, "audio.wav"), (metadata) => {
    metadata.paused_spans = spans;
  });
}

function updateArchivedRecordingMetadata(
  audioPath: string,
  applyUpdates: (metadata: Record<string, unknown>) => void,
  required = false,
): void {
  const metadataPath = join(dirname(audioPath), "metadata.json");
  if (!existsSync(metadataPath)) {
    if (required) throw new Error(`Missing archive metadata: ${metadataPath}`);
    return;
  }

  try {
    const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
    applyUpdates(metadata);
    atomicWriteFile(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`);
  } catch (err) {
    if (required) throw err;
    console.error(
      `[voicelayer] Failed to update archived recording metadata: ${archiveDiagnosticReason(err)}`,
    );
  }
}

/**
 * NOTX1: why a kept recording has no transcript. History shows this instead of a
 * bare "No transcript stored". `updateArchivedTranscript` clears it.
 */
export type ArchivedNotTranscribedReason =
  | "silent-input"
  | "too-short"
  | "too-quiet"
  | "no-speech"
  | "vad-no-speech"
  | "empty-transcript"
  | "recording-failed"
  | "transcription-failed";

/** Phrase-free gate facts survive even when History keeps an older saved transcript. */
function recordArchivedGateRemoval(audioPath: string | null, removal: STTAttemptEvidence["gateRemoval"]): string | undefined {
  if (!audioPath || !removal) return undefined;
  const detail = `Whisper ${removal.gate === "cjk-outro" ? "CJK " : ""}closing-phrase filter removed ${removal.removedSpans} span(s) from ${removal.rawCharacters} decoded characters.`;
  updateArchivedRecordingMetadata(audioPath, metadata => {
    metadata.last_stt_gate_removal = removal;
    if (metadata.transcription_status === "transcribed") {
      // A failed retry cannot relabel the saved transcript as not transcribed.
      delete metadata.not_transcribed_reason;
      delete metadata.not_transcribed_detail;
    }
  });
  broadcast({ type: "archive_metadata_updated", recording_path: audioPath });
  return detail;
}

/** At or below this the device delivered digital silence (a ±1 LSB floor reads ≈ -90 dBFS). */
const SILENT_INPUT_DBFS = -85;

function noSpeechArchiveReason(
  reason: ArchivedNotTranscribedReason,
  dbfs: number,
): ArchivedNotTranscribedReason {
  return !Number.isFinite(dbfs) || dbfs <= SILENT_INPUT_DBFS
    ? "silent-input"
    : reason;
}

function markArchivedRecordingNotTranscribed(
  audioPath: string,
  reason: ArchivedNotTranscribedReason,
  details: {
    detail?: string;
    dbfs?: number;
    keepExisting?: boolean;
    /** The path History knows the row by (Re-transcribe echoes VoiceBar's own string). */
    eventPath?: string;
  } = {},
): void {
  const metadataPath = join(dirname(audioPath), "metadata.json");
  try {
    if (!existsSync(metadataPath)) return;
    const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
    // A transcript already on disk wins over a later failed or empty decode.
    if (metadata.transcription_status === "transcribed") return;
    // Keep an earlier audio diagnosis (it says more than "no words"), never a stale backend failure.
    if (
      details.keepExisting &&
      typeof metadata.not_transcribed_reason === "string" &&
      metadata.not_transcribed_reason !== "transcription-failed"
    ) {
      return;
    }
    metadata.not_transcribed_reason = reason;
    metadata.not_transcribed_detail = details.detail ?? null;
    if (details.dbfs !== undefined) {
      metadata.input_dbfs = Number.isFinite(details.dbfs)
        ? Math.round(details.dbfs * 10) / 10
        : null;
    }
    atomicWriteFile(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`);
  } catch (err) {
    console.error(
      `[voicelayer] Failed to record why a recording was not transcribed: ${archiveDiagnosticReason(err)}`,
    );
    return;
  }
  // History caches rows and re-reads one only on this event; the write above is durable.
  broadcast({
    type: "archive_metadata_updated",
    recording_path: details.eventPath ?? audioPath,
  });
}

function refreshArchivedAudioChecksum(audioPath: string): void {
  updateArchivedRecordingMetadata(audioPath, (metadata) => {
    metadata.audio_sha256 = archivedAudioSha256(audioPath);
  });
}

const VOICE_ASK_ARCHIVE_ID_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{8}$/;

interface VoiceAskArchiveSnapshot {
  archiveId: string;
  archivePath: string;
  audioPath: string;
  metadata: Record<string, unknown>;
  metadataHash: string;
  audioBytes: Buffer;
  audioHash: string;
  transcriptBytes: Buffer | null;
  transcriptHash: string | null;
  archiveIdentity: string;
  audioIdentity: string;
  metadataIdentity: string;
  transcriptIdentity: string | null;
}

function fileIdentity(path: string): string {
  const stat = lstatSync(path);
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs].join(":");
}

function requireRegularFileWithoutSymlink(path: string, label: string): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`voice_ask ${label} must be a regular file: ${path}`);
  }
  if (realpathSync(path) !== path) {
    throw new Error(`voice_ask ${label} must not traverse a symlink: ${path}`);
  }
}

function loadVoiceAskArchiveSnapshot(
  archiveId: string,
): VoiceAskArchiveSnapshot {
  if (!VOICE_ASK_ARCHIVE_ID_PATTERN.test(archiveId)) {
    throw new Error(`Invalid voice_ask archive receipt: ${archiveId}`);
  }

  const archiveRoot = resolvedRecordingsArchiveRoot();
  const archivePath = join(archiveRoot, archiveId.slice(0, 10), archiveId);
  const archiveStat = lstatSync(archivePath);
  if (archiveStat.isSymbolicLink() || !archiveStat.isDirectory()) {
    throw new Error(
      `voice_ask archive receipt does not name a regular archive directory: ${archiveId}`,
    );
  }
  if (realpathSync(archivePath) !== archivePath) {
    throw new Error(
      `voice_ask archive receipt must not traverse a symlink: ${archiveId}`,
    );
  }

  const audioPath = join(archivePath, VOICE_ASK_ARTIFACT_NAMES.user_audio);
  const agentAudioPath = join(
    archivePath,
    VOICE_ASK_ARTIFACT_NAMES.agent_audio,
  );
  const agentTranscriptPath = join(
    archivePath,
    VOICE_ASK_ARTIFACT_NAMES.agent_transcript,
  );
  const transcriptPath = join(
    archivePath,
    VOICE_ASK_ARTIFACT_NAMES.user_transcript,
  );
  const metadataPath = join(archivePath, "metadata.json");
  requireRegularFileWithoutSymlink(audioPath, "audio");
  requireRegularFileWithoutSymlink(agentTranscriptPath, "agent transcript");
  requireRegularFileWithoutSymlink(metadataPath, "metadata");

  let transcriptBytes: Buffer | null = null;
  let transcriptIdentity: string | null = null;
  try {
    lstatSync(transcriptPath);
    requireRegularFileWithoutSymlink(transcriptPath, "transcript");
    transcriptBytes = readFileSync(transcriptPath);
    transcriptIdentity = fileIdentity(transcriptPath);
  } catch (error) {
    const code =
      error instanceof Object && "code" in error
        ? (error as { code?: string }).code
        : undefined;
    if (code !== "ENOENT") throw error;
  }

  const metadataBytes = readFileSync(metadataPath);
  let metadata: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(metadataBytes.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("metadata is not an object");
    }
    metadata = parsed as Record<string, unknown>;
  } catch (error) {
    throw new Error(
      `Invalid voice_ask archive metadata for ${archiveId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (
    metadata.source !== "voice_ask" ||
    metadata.id !== archiveId ||
    (metadata.schema_version !== 2 &&
      metadata.schema_version !== 3 &&
      metadata.schema_version !== 4 && metadata.schema_version !== 5) ||
    (metadata.transcription_status !== "captured" &&
      metadata.transcription_status !== "transcribed")
  ) {
    throw new Error(`Invalid voice_ask archive metadata for ${archiveId}`);
  }
  const textOnly = metadata.schema_version === 5 && metadata.prompt_delivery === "text-only" &&
    metadata.agent_tts_engine === null && metadata.agent_tts_voice === null && metadata.agent_audio_sha256 === null;
  if (!textOnly) requireRegularFileWithoutSymlink(agentAudioPath, "agent audio");
  const artifacts = metadata.artifacts;
  if (
    !artifacts ||
    typeof artifacts !== "object" ||
    Array.isArray(artifacts) ||
    (artifacts as Record<string, unknown>).agent_audio !==
      (textOnly ? null : VOICE_ASK_ARTIFACT_NAMES.agent_audio) ||
    (artifacts as Record<string, unknown>).agent_transcript !==
      VOICE_ASK_ARTIFACT_NAMES.agent_transcript ||
    (artifacts as Record<string, unknown>).user_audio !==
      VOICE_ASK_ARTIFACT_NAMES.user_audio ||
    (artifacts as Record<string, unknown>).user_transcript !==
      VOICE_ASK_ARTIFACT_NAMES.user_transcript
  ) {
    throw new Error(`Invalid voice_ask archive artifact map for ${archiveId}`);
  }

  const audioBytes = readFileSync(audioPath);
  const wavError = wavHeaderValidationError(
    audioPath,
    audioBytes,
    audioBytes.byteLength,
  );
  if (wavError) throw new Error(wavError);
  const audioHash = createHash("sha256").update(audioBytes).digest("hex");
  const agentAudioHash = textOnly ? null : createHash("sha256")
    .update(readFileSync(agentAudioPath)).digest("hex");
  if (
    metadata.audio_sha256 !== audioHash ||
    metadata.user_audio_sha256 !== audioHash ||
    metadata.agent_audio_sha256 !== agentAudioHash
  ) {
    throw new Error(
      `voice_ask archive checksum mismatch for ${archiveId}; refusing retranscription`,
    );
  }

  return {
    archiveId,
    archivePath,
    audioPath,
    metadata,
    metadataHash: createHash("sha256").update(metadataBytes).digest("hex"),
    audioBytes,
    audioHash,
    transcriptBytes,
    transcriptHash: transcriptBytes
      ? createHash("sha256").update(transcriptBytes).digest("hex")
      : null,
    archiveIdentity: fileIdentity(archivePath),
    audioIdentity: fileIdentity(audioPath),
    metadataIdentity: fileIdentity(metadataPath),
    transcriptIdentity,
  };
}

function revalidateVoiceAskArchiveSnapshot(
  original: VoiceAskArchiveSnapshot,
): VoiceAskArchiveSnapshot {
  const current = loadVoiceAskArchiveSnapshot(original.archiveId);
  if (
    current.archivePath !== original.archivePath ||
    current.audioPath !== original.audioPath ||
    current.archiveIdentity !== original.archiveIdentity ||
    current.audioIdentity !== original.audioIdentity ||
    current.metadataIdentity !== original.metadataIdentity ||
    current.audioHash !== original.audioHash ||
    current.metadataHash !== original.metadataHash ||
    current.transcriptIdentity !== original.transcriptIdentity ||
    current.transcriptHash !== original.transcriptHash
  ) {
    throw new Error(
      `voice_ask archive ${original.archiveId} changed during retranscription`,
    );
  }
  return current;
}

function prepareFullVoiceAskWavForSTT(
  snapshot: VoiceAskArchiveSnapshot,
): { path: string; durationMs: number; cleanup: () => void } {
  const completeCopy = Buffer.from(snapshot.audioBytes);
  const fullPcmBytes = completeCopy.byteLength - 44;
  if (completeCopy.readUInt32LE(40) !== fullPcmBytes) {
    completeCopy.writeUInt32LE(36 + fullPcmBytes, 4);
    completeCopy.writeUInt32LE(fullPcmBytes, 40);
  }
  const path = writeDecoderCopy(completeCopy);
  return {
    path,
    durationMs: Math.round(
      (fullPcmBytes / (SAMPLE_RATE * CHANNELS * BYTES_PER_SAMPLE)) * 1000,
    ),
    cleanup: () => {
      try {
        if (existsSync(path)) unlinkSync(path);
      } catch {}
    },
  };
}

function fsyncPathStrict(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function stageCommitFile(
  archivePath: string,
  token: string,
  label: "transcript" | "metadata",
  data: string | Uint8Array,
): string {
  const path = join(archivePath, `.retranscribe-${token}-${label}.new`);
  let fd: number | undefined;
  let completed = false;
  try {
    writeFileSync(path, data, { flag: "wx", mode: 0o600 });
    fd = openSync(path, "r");
    fsyncSync(fd);
    completed = true;
    return path;
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (!completed) {
      try {
        if (existsSync(path)) unlinkSync(path);
      } catch {}
    }
  }
}

function backupCommitFile(source: string, backup: string): void {
  try {
    linkSync(source, backup);
    return;
  } catch {
    // Some archive volumes cannot create hard links. Open exclusively so a
    // collision never makes an unrelated file ours to overwrite or remove.
    const fd = openSync(backup, "wx", 0o600);
    try {
      try {
        writeFileSync(fd, readFileSync(source));
        fsyncSync(fd);
      } finally { closeSync(fd); }
    } catch (error) {
      unlinkSync(backup);
      throw error;
    }
  }
}

function commitTranscriptPair(archivePath: string, transcript: string, metadata: object): void {
  const transcriptPath = join(archivePath, VOICE_ASK_ARTIFACT_NAMES.user_transcript);
  const metadataPath = join(archivePath, "metadata.json");
  const token = `${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
  const oldTranscript = join(archivePath, `.retranscribe-${token}-transcript.old`);
  const oldMetadata = join(archivePath, `.retranscribe-${token}-metadata.old`);
  const cleanup = new Set<string>();
  let textChanged = false;
  let metadataChanged = false;
  try {
    const nextText = stageCommitFile(archivePath, token, "transcript", transcript);
    cleanup.add(nextText);
    const nextMetadata = stageCommitFile(archivePath, token, "metadata", `${JSON.stringify(metadata, null, 2)}\n`);
    cleanup.add(nextMetadata);
    // Finish both backups before replacing either file.
    if (existsSync(transcriptPath)) {
      backupCommitFile(transcriptPath, oldTranscript);
      cleanup.add(oldTranscript);
    }
    backupCommitFile(metadataPath, oldMetadata);
    cleanup.add(oldMetadata);
    fsyncPathStrict(archivePath);
    renameSync(nextText, transcriptPath);
    textChanged = true;
    renameSync(nextMetadata, metadataPath);
    metadataChanged = true;
    fsyncPathStrict(archivePath);
  } catch (error) {
    if (textChanged) {
      const hadText = cleanup.delete(oldTranscript);
      cleanup.delete(oldMetadata);
      try {
        if (hadText) renameSync(oldTranscript, transcriptPath);
        else unlinkSync(transcriptPath);
        if (metadataChanged) renameSync(oldMetadata, metadataPath);
        else unlinkSync(oldMetadata);
        fsyncPathStrict(archivePath);
      } catch (rollbackError) {
        // Leave any unrestored originals available for recovery.
        throw new Error(`Transcript commit failed (${error}) and rollback failed (${rollbackError})`);
      }
    }
    throw error;
  } finally {
    for (const path of cleanup) {
      try { if (existsSync(path)) unlinkSync(path); } catch {}
    }
  }
}

let voiceAskRetranscriptionOwner: symbol | null = null;

type VoiceAskRetryOptions = {
  delivery?: "return-only" | "history";
  expectedAudioPath?: string;
};

// MCP always gets text or an error. Only a cancelled History job can finish silently.
export function retranscribeVoiceAskArchive(archiveId: string, options?: VoiceAskRetryOptions & { delivery?: "return-only" }): Promise<string>;
export function retranscribeVoiceAskArchive(archiveId: string, options?: VoiceAskRetryOptions): Promise<string | null>;
export async function retranscribeVoiceAskArchive(archiveId: string, options: VoiceAskRetryOptions = {}) {
  return withAsyncVoiceAdmission(() => retranscribeVoiceAskArchiveAdmitted(archiveId, options), { kind: "capture" });
}

async function retranscribeVoiceAskArchiveAdmitted(
  archiveId: string,
  options: VoiceAskRetryOptions,
): Promise<string | null> {
  let owner: symbol | null = null;
  let operationReservation: ReturnType<
    typeof reserveArchiveRetranscription
  > = null;
  let working: ReturnType<typeof prepareFullVoiceAskWavForSTT> | null = null;
  try {
    if (voiceAskRetranscriptionOwner) {
      throw new Error("voice_ask archive retranscription is already in progress");
    }
    operationReservation = ownsHistoryJob() ? null : reserveArchiveRetranscription();
    if (!ownsHistoryJob() && !operationReservation) {
      throw new Error(
        "voice_ask archive retranscription refused because another voice operation is in progress",
      );
    }
    if (getEffectiveRecordingState() !== "idle" && !ownsHistoryJob()) {
      throw new Error(
        `voice_ask archive retranscription requires idle voice state (current: ${getEffectiveRecordingState()})`,
      );
    }

    const snapshot = loadVoiceAskArchiveSnapshot(archiveId);
    if (
      options.expectedAudioPath &&
      requireArchivedRecordingAudioPath(options.expectedAudioPath) !==
        snapshot.audioPath
    ) {
      throw new Error(
        `voice_ask archive receipt ${archiveId} does not match the requested audio path`,
      );
    }
    owner = Symbol(archiveId);
    voiceAskRetranscriptionOwner = owner;
    setRecordingState("transcribing");
    broadcast({ type: "state", state: "transcribing" });
    const processingStartedAtMs = performance.now();
    working = prepareFullVoiceAskWavForSTT(snapshot);
    const backend = await getBackend();
    const result = await backend.transcribe(working.path, { signal: recordingJobSignal() });
    if (options.delivery === "history" && recordingJobCancelled()) return null;
    const text = result.text.trim();
    if (!text) {
      if (result.attemptEvidence?.gateRemoval) {
        revalidateVoiceAskArchiveSnapshot(snapshot);
        recordArchivedGateRemoval(snapshot.audioPath, result.attemptEvidence.gateRemoval);
      }
      throw new Error(
        `voice_ask archive ${archiveId} produced an empty retranscription`,
      );
    }
    revalidateVoiceAskArchiveSnapshot(snapshot);
    const languageMode = getLanguageModeFromEnv();
    const metadata: Record<string, unknown> = {
      ...snapshot.metadata,
      backend: result.backend,
      language_mode: languageMode,
      transcription_status: "transcribed",
      processing_duration_ms: Math.round(Math.max(0, performance.now() - processingStartedAtMs)),
      transcribed_duration_ms: working.durationMs,
      voicelayer_transcript_chars: text.length,
      user_transcript_chars: text.length,
      audio_sha256: snapshot.audioHash,
      user_audio_sha256: snapshot.audioHash,
    };
    if (metadata.provenance && typeof metadata.provenance === "object") {
      metadata.provenance = rebuildTranscriptionProvenance(
        metadata.provenance as Record<string, unknown>,
        {
          backend: result.backend,
          languageMode,
        },
      );
    }
    tagTranscription(metadata, snapshot.metadata);
    delete metadata.last_stt_gate_removal;
    delete metadata.not_transcribed_reason;
    delete metadata.not_transcribed_detail;
    commitTranscriptPair(snapshot.archivePath, text, metadata);
    recordArchivedGateRemoval(snapshot.audioPath, result.attemptEvidence?.gateRemoval);
    // MCP's return-only retry must evict the original Ask's cached History row
    // after the pair is durable, without delivering a dictation/paste event.
    if (options.delivery === "return-only") {
      broadcast({
        type: "archive_metadata_updated",
        recording_path: snapshot.audioPath,
      });
    }
    if (options.delivery === "history") {
      await deliverInputTranscription({
        type: "transcription",
        text,
        recording_path: snapshot.audioPath,
        recording_created_at: archivedRecordingCreatedAt(snapshot.audioPath),
        recording_is_latest: archivedRecordingIsLatest(snapshot.audioPath),
      });
    }
    return text;
  } catch (error) {
    if (options.delivery === "history") {
      if (recordingJobCancelled()) return null;
      broadcast({
        type: "error",
        message: error instanceof Error ? error.message : String(error),
        recoverable: true,
      });
    }
    throw error;
  } finally {
    working?.cleanup();
    if (owner && voiceAskRetranscriptionOwner === owner) {
      voiceAskRetranscriptionOwner = null;
      setRecordingState("idle");
      broadcast({ type: "state", state: "idle", source: "recording" });
    }
    operationReservation?.release();
  }
}

function voiceAskReceiptForArchivedAudio(audioPath: string): string | null {
  const metadataPath = join(dirname(audioPath), "metadata.json");
  const hasAskArtifacts =
    existsSync(join(dirname(audioPath), VOICE_ASK_ARTIFACT_NAMES.agent_audio)) ||
    existsSync(
      join(dirname(audioPath), VOICE_ASK_ARTIFACT_NAMES.agent_transcript),
    );
  if (!existsSync(metadataPath)) {
    if (hasAskArtifacts) {
      throw new Error(`Invalid voice_ask archive metadata: ${metadataPath}`);
    }
    return null;
  }
  let metadata: unknown;
  try {
    metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
  } catch (error) {
    if (hasAskArtifacts) {
      throw new Error(
        `Invalid voice_ask archive metadata: ${metadataPath} (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    return null;
  }
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    if (hasAskArtifacts) {
      throw new Error(`Invalid voice_ask archive metadata: ${metadataPath}`);
    }
    return null;
  }
  const record = metadata as Record<string, unknown>;
  if (record.source !== "voice_ask") {
    if (hasAskArtifacts) {
      throw new Error(`Invalid voice_ask archive metadata: ${metadataPath}`);
    }
    return null;
  }
  if (typeof record.id !== "string") {
    throw new Error(`Invalid voice_ask archive metadata: ${metadataPath}`);
  }
  return record.id;
}

export const retranscribeRecordingCapture = async (...args: Parameters<typeof retranscribeRecordingCaptureAdmitted>): ReturnType<typeof retranscribeRecordingCaptureAdmitted> =>
  withAsyncVoiceAdmission(() => retranscribeRecordingCaptureAdmitted(...args), { kind: "capture" });
async function retranscribeRecordingCaptureAdmitted(
  audioPath: string,
): Promise<string | null> {
  const eventAudioPath = audioPath.trim();
  let wavPath: string;
  let voiceAskReceipt: string | null = null;
  try {
    wavPath = requireArchivedRecordingAudioPath(audioPath);
    voiceAskReceipt = voiceAskReceiptForArchivedAudio(wavPath);
    if (!voiceAskReceipt && requireValidRetainedWav(wavPath).repaired) {
      refreshArchivedAudioChecksum(wavPath);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    broadcast({
      type: "error",
      message,
      recoverable: true,
    });
    broadcast({ type: "state", state: "idle", source: "recording" });
    throw err;
  }

  if (voiceAskReceipt) {
    return retranscribeVoiceAskArchive(voiceAskReceipt, {
      delivery: "history",
      expectedAudioPath: wavPath,
    });
  }

  setRecordingState("transcribing");
  broadcast({ type: "state", state: "transcribing" });
  broadcast({
    type: "transcription_status",
    status: "warming",
    message: "Loading speech model",
  });

  const legacyWithoutMetadata = !existsSync(join(dirname(wavPath), "metadata.json"));
  let decoding = true;
  const processingStartedAtMs = performance.now();
  try {
    const backend = await getBackend();
    broadcast({
      type: "transcription_status",
      status: "transcribing",
      message: "Transcribing",
    });
    console.error(
      `[voicelayer] Retranscribing archived recording with ${backend.name}: recording_present=true`,
    );
    decoding = false;
    const { sttWavPath, cleanup, transcribedDurationMs } =
      prepareRetranscribeWavForSTT(
        wavPath,
        pushToEndForArchivedAudio(wavPath),
      );
    try {
      decoding = true;
      const result = await backend.transcribe(sttWavPath, { signal: recordingJobSignal() });
      if (recordingJobCancelled()) return null;
      const finalizeEnv = processingEnv();
      const finalized = await finalizeTranscriptionResultForSurface(
        result.text,
        "dictation",
        finalizeEnv,
        shouldBuildBoundaryContext(result.text, finalizeEnv)
          ? await buildBoundaryContext(
              sttWavPath,
              result.segments,
              result.segmentsAudioSha256,
              finalizeEnv,
            )
          : undefined,
      );
      if (recordingJobCancelled()) return null;
      const text = finalized.text.trim() ? finalized.text : "";
      if (result.text.trim() && !text) {
        console.error(
          `[voicelayer] Suppressed non-meaningful archived retranscription: raw_chars=${result.text.length}`,
        );
      }
      console.error(`[voicelayer] Archived retranscription: chars=${text.length} bytes=${Buffer.byteLength(text, "utf8")}`);

      if (text) {
        decoding = false;
        updateArchivedTranscript(wavPath, text, {
          legacyWithoutMetadata,
          backend: result.backend,
          processingDurationMs: Math.round(Math.max(0, performance.now() - processingStartedAtMs)),
          languageMode: getLanguageModeFromEnv(),
          transcribedDurationMs,
          polishStatus: finalized.polishStatus,
        });
        recordArchivedGateRemoval(wavPath, result.attemptEvidence?.gateRemoval);
        await deliverInputTranscription({
          type: "transcription",
          text,
          recording_path: eventAudioPath,
          recording_created_at: archivedRecordingCreatedAt(wavPath),
          recording_is_latest: archivedRecordingIsLatest(wavPath),
          ...transcriptionPolishMetadata(finalized),
        });
      } else {
        recordArchivedGateRemoval(wavPath, result.attemptEvidence?.gateRemoval);
        // A silent capture re-decoded to nothing: the original reason says more.
        markArchivedRecordingNotTranscribed(wavPath, "empty-transcript", {
          keepExisting: true,
          eventPath: eventAudioPath,
        });
      }
      setRecordingState("idle");
      broadcast({ type: "state", state: "idle", source: "recording" });
      return text || null;
    } finally {
      cleanup();
    }
  } catch (err) {
    // A decoder can reject on cancellation. Only the job owner can distinguish that from a backend abort.
    if (decoding && recordingJobCancelled()) return null;
    setRecordingState("idle");
    const detail = err instanceof Error ? err.message : String(err);
    // Storage failures must leave the previous diagnosis intact.
    if (decoding) markArchivedRecordingNotTranscribed(wavPath, "transcription-failed", {
      detail,
      eventPath: eventAudioPath,
    });
    const retryableError = new Error(
      `Could not retranscribe archived recording ${wavPath}. The audio was kept; retry after the speech backend is available. Backend error: ${detail}`,
    );
    broadcast({
      type: "error",
      message: retryableError.message,
      recoverable: true,
    });
    broadcast({ type: "state", state: "idle", source: "recording" });
    throw retryableError;
  }
}

export const retranscribeLastCapture = async (...args: Parameters<typeof retranscribeLastCaptureAdmitted>): ReturnType<typeof retranscribeLastCaptureAdmitted> =>
  withAsyncVoiceAdmission(() => retranscribeLastCaptureAdmitted(...args), { kind: "capture" });
async function retranscribeLastCaptureAdmitted(): Promise<string | null> {
  const wavPath = retainedRecordingFilePath();
  if (!existsSync(wavPath)) {
    return null;
  }
  let retained: Buffer;
  try {
    retained = requireValidRetainedWav(wavPath).data;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    broadcast({
      type: "error",
      message,
      recoverable: true,
    });
    broadcast({ type: "state", state: "idle", source: "recording" });
    throw err;
  }

  setRecordingState("transcribing");
  broadcast({ type: "state", state: "transcribing" });
  broadcast({
    type: "transcription_status",
    status: "warming",
    message: "Loading speech model",
  });

  const processingStartedAtMs = performance.now();
  try {
    // A new F5 can replace both retained files as soon as we yield to the backend.
    const metadata = readRetainedRecordingMetadata();
    const capture = metadata && metadata.audio_sha256 === createHash("sha256").update(retained).digest("hex")
      ? metadata : null;
    const surface = capture?.polish_surface ?? "dictation";
    const linked = matchingLinkedArchive(capture?.archive_audio_path, capture?.archive_audio_sha256);
    const legacyWithoutMetadata = !!linked &&
      !existsSync(join(dirname(linked.path), "metadata.json"));
    const { sttWavPath, cleanup, transcribedDurationMs } = linked
      ? prepareRetranscribeWavForSTT(linked.path, pushToEndForArchivedAudio(linked.path))
      : prepareRetranscriptionCopy(retained, pcmDurationMs(retained.subarray(44)));
    try {
      const backend = await getBackend();
      broadcast({
        type: "transcription_status",
        status: "transcribing",
        message: "Transcribing",
      });
      console.error(
        `[voicelayer] Retranscribing last capture with ${backend.name}...`,
      );
      const result = await backend.transcribe(sttWavPath, { signal: recordingJobSignal() });
      if (recordingJobCancelled()) return null;
      const finalizeEnv = processingEnv();
      const finalized = await finalizeTranscriptionResultForSurface(
        result.text,
        surface,
        finalizeEnv,
        shouldBuildBoundaryContext(result.text, finalizeEnv)
          ? await buildBoundaryContext(
              sttWavPath,
              result.segments,
              result.segmentsAudioSha256,
              finalizeEnv,
            )
          : undefined,
      );
      if (recordingJobCancelled()) return null;
      const text = finalized.text.trim() ? finalized.text : "";
      if (result.text.trim() && !text) {
        console.error(
          `[voicelayer] Suppressed non-meaningful retranscription: raw_chars=${result.text.length}`,
        );
      }
      console.error(`[voicelayer] Retranscription: chars=${text.length} bytes=${Buffer.byteLength(text, "utf8")}`);
      // Recheck the original link after finalization. F5 may already own the retained files.
      const archivedAudioPath = linked && (text || result.attemptEvidence?.gateRemoval)
        ? matchingLinkedArchive(linked.path, linked.sha256)?.path ?? null
        : null;
      if (!text) recordArchivedGateRemoval(archivedAudioPath, result.attemptEvidence?.gateRemoval);

      if (text) {
        let savedPath: string | undefined;
        if (archivedAudioPath) {
          try {
            updateArchivedTranscript(archivedAudioPath, text, {
              legacyWithoutMetadata,
              backend: result.backend,
              processingDurationMs: Math.round(Math.max(0, performance.now() - processingStartedAtMs)),
              languageMode: getLanguageModeFromEnv(),
              transcribedDurationMs,
              polishStatus: finalized.polishStatus,
            });
            savedPath = archivedAudioPath;
          } catch (error) {
            const detail = `voicebar archive finalization failed: ${archiveDiagnosticReason(error)}`;
            broadcast({
              type: "error",
              message: ownsHistoryJob() ? `Transcript not saved. Right-click VoiceBar to copy. (${detail})` : detail,
              recoverable: true,
            });
          }
        }
        if (savedPath) recordArchivedGateRemoval(savedPath, result.attemptEvidence?.gateRemoval);
        await deliverInputTranscription({
          type: "transcription",
          text,
          ...(savedPath ? {
            recording_path: savedPath,
            recording_created_at: archivedRecordingCreatedAt(savedPath),
            recording_is_latest: archivedRecordingIsLatest(savedPath),
          } : ownsHistoryJob() ? {
            unsaved_recovery: archivedAudioPath
              ? { created_at: archivedRecordingCreatedAt(archivedAudioPath) }
              : {},
          } : {}),
          ...transcriptionPolishMetadata(finalized),
        });
      }
      setRecordingState("idle");
      broadcast({ type: "state", state: "idle", source: "recording" });
      return text || null;
    } finally {
      cleanup();
    }
  } catch (err) {
    if (recordingJobCancelled()) return null;
    setRecordingState("idle");
    const retryableError = retainedRetranscriptionError(wavPath, err);
    broadcast({
      type: "error",
      message: retryableError.message,
      recoverable: true,
    });
    broadcast({ type: "state", state: "idle", source: "recording" });
    throw retryableError;
  }
}
