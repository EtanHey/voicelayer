import { appendControlLayerEvent } from "./control-layer-journal";
import { edgeVoiceForText } from "./tts-language";
import { VoiceAdmissionCancelledError, cancelPendingVoiceAdmissions, withAsyncVoiceAdmission, withVoiceAdmission, withFreshVoiceAdmission, holdVoiceAdmission, UpdateBusyError } from "./update-gate-admission";
import { settleSpeechArchivesForUpdate, beginSpeechArchive, unlinkSpeechAudio, type LiveSpeechArchive, type SynthesisDiagnostics } from "./speech-archive-live";
import { displayTokens } from "./tts/display-tokens";
import { structuredReadDisplay, type StructuredChunkDisplay } from "./tts/structured-display";
import type { StructuredSpeech } from "./tts/structured-speech";
import { randomUUID } from "node:crypto";
import { normalizedSpeechHash } from "./speech-identity";
import type { SpeakArchiveContext } from "./speak-archive";
/**
 * TTS module — multi-engine voice synthesis with context-aware routing.
 *
 * Engine priority for cloned voices:
 *   Tier 0: XTTS-v2 fine-tuned (captures cadence + timbre — best quality)
 *   Tier 1a: F5-TTS MLX zero-shot (timbre only, no daemon needed)
 *   Tier 1b: Qwen3-TTS daemon zero-shot (timbre only, HTTP-based)
 *   Tier 2: edge-tts (preset voices — fast, free)
 *
 * Context-aware optimizations:
 *   - Short text (< 50 chars) in announce mode → edge-tts (speed over quality)
 *   - Fine-tuned model available → XTTS-v2 (quality over speed)
 *   - No cloned engine available → edge-tts fallback with configured voice
 *
 * Plays via afplay (macOS) or mpv/ffplay/mpg123 (Linux).
 * Ring buffer: last 20 synthesized audio files are cached for replay.
 */

import {
  existsSync,
  readFileSync,
  writeFileSync,
  copyFileSync,
  lstatSync,
  statSync,
  unlinkSync,
} from "fs";
import { resolveBinary } from "./resolve-binary";
import { throwIfAbortedSafe } from "./abort";
import { platform } from "os";
import {
  ttsFilePath,
  TTS_HISTORY_FILE,
  ttsHistoryFilePath,
  requireMediaDirectory,
  readHistoryText,
  writeOwnerFile,
  TTS_DISABLED_FILE,
  isDefaultVoiceBarSocketPath,
} from "./paths";
import { CloneSynthesisSession, hasClonedProfile, synthesizeCloned, loadProfile, withCloneSynthesisSession } from "./tts/qwen3";
import { isF5TTSAvailable, synthesizeF5TTS } from "./tts/f5tts";
import { isXTTSAvailable, synthesizeXTTS } from "./tts/xtts";
import { broadcast, setCommandTelemetrySnapshot, type CommandTelemetrySnapshot } from "./socket-client";
import type {
  AlignedWordBoundary,
  PlaybackOutcomeEvent,
  PlaybackOutcomeReason,
  PlaybackOutcomeStatus,
  PlaybackPriority,
  PlaybackStateEvent,
  PlaybackPositionEvent,
  QueueItemSnapshot,
  WordBoundary,
  StateEvent,
} from "./socket-protocol";
import type {
  PlaybackController,
  PlaybackMetadata as SoundLayerPlaybackMetadata,
  TextToSpeechBackend,
  TextToSpeechOptions,
  TextToSpeechResult,
} from "./soundlayer";
import { pronunciationRules } from "./pronunciation";
import { projectSpeakableText } from "./speakable-text";
import type { ProjectionRange } from "./tts/structured-speech";
import { synthesizeWithRetry, type EdgeProsody } from "./tts-health";
import { sanitizeTtsText } from "./sanitize";
import { RetainedReadback } from "./tts/retained-readback";
import { prepareSeekSlice, prepareSeekPosition, disposeSeekSlice } from "./tts/seek-audio";
import { PlaybackLifecycle, type PlaybackScope, type QueuedPlaybackHandle } from "./tts/playback-lifecycle";
import {
  NATIVE_READ_CLIP_FAILED, NATIVE_READ_ROUTE_CHANGED, NativeReadPlayer, nativeReadPlayerPath,
  type NativeReadClip, type NativeReadStart,
} from "./tts/native-read-player";
import { needsTempoInputDecode, playWithTempoInput, type TempoInputPlayback } from "./tts/tempo-input";
export type { PlaybackScope, QueuedPlaybackHandle } from "./tts/playback-lifecycle";
import { longReadDocument, runLongRead, type LongReadSeek, type SeekResult } from "./tts/long-read";
import { PreparedReadStart, type PreparedChunk } from "./tts/selection-read-preparation";
import { SPEAK_TEXT_MAX_CHARS } from "./socket-protocol";
import { assembleLongReadHistory, runAudioCommand } from "./tts/long-read-audio";
import { STARTUP_CHUNK_MAX_CHARS, CLONE_CHUNK_POLICY, createCloneChunkBudget, partitionCloneWords, planProsody, type ProsodyPlan } from "./tts/prosody";
import { createProsodyRead, decodeAudioToPCM, encodePCMToMp3, isStructuredPlan, sliceProjection } from "./tts/prosody-read";
import { hasActiveVoiceOperation } from "./voice-operation-reservation";
import { getEffectiveRecordingState } from "./recording-state";
import { initialPlaybackTiming, type PlaybackSpeechExtent } from "./tts/playback-timing";
import { SpeechWordTimeline } from "./tts/speech-words";
import { isPlaybackSpeed, resolvePauseCursorMs } from "./playback/session";
import { narrationSource, setNarrationSource } from "./narration/source";
import { createNarrationSource } from "./narration/adapter";
import { planUtterances, synthesizeBounded } from "./narration/utterances";
import { NARRATION_MP3_BITRATE, splitClonePieces } from "./narration/engines";
import type { NarrationAudio } from "./narration/source";
import { ledgerAskBegin, ledgerAskCouldNotPark, ledgerAskRestore, ledgerRecorderExit, ledgerEnded, ledgerPaused, ledgerPlayerExited, ledgerPlayerStarted,
  ledgerPreviousHold, ledgerPreviousReturn, ledgerReplayFromStart, ledgerResumed, ledgerSeek, ledgerPausedSeek, ledgerStopAll, ledgerStopped, ledgerWord, currentPlaybackSpeed,
  setLedgerPlaybackSpeed, setPreviousReadProbe } from "./playback/ledger";
import { startCloneTiming } from "./tts/clone-timing";
import { combineHistoryTimings, clipAlignedWordsToText, clipWordBoundariesToText, replayDisplayText } from "./tts/history-timings";
import {
  startPlaybackAmplitudeEnvelopeExtraction,
  type PlaybackAmplitudeEnvelope,
  type PlaybackAmplitudeExtraction,
} from "./playback-amplitude";

import { resolveSpeakProfile, TTS_DEFAULTS } from "./tts-settings";
import { recordFirstAudio } from "./tts-controls-status";
export { resolveSpeakProfile } from "./tts-settings";
const defaultVoice = () => process.env.QA_VOICE_TTS_VOICE || TTS_DEFAULTS.voice;
const defaultRate = () => process.env.QA_VOICE_TTS_RATE || TTS_DEFAULTS.rate;
const RING_BUFFER_SIZE = 20;
export const TTS_HISTORY_DISPLAY_MAX_BYTES = 256 * 1024;
export const SPEAKER_OUTPUT_REFUSED_MESSAGE =
  "user is recording — speaker output refused";

export function assertSpeakerClear(): void {
  if (getEffectiveRecordingState() === "idle") return;
  throw new Error(SPEAKER_OUTPUT_REFUSED_MESSAGE);
}

export function isSpeakerOutputRefusedError(error: unknown): boolean {
  return (
    error instanceof Error && error.message === SPEAKER_OUTPUT_REFUSED_MESSAGE
  );
}

function broadcastPlaybackIdleIfSpeakerClear(nextState?: "recording", intent: "completion" | "stop" | "audio-completion" = "completion"): void {
  if (getEffectiveRecordingState() !== "idle") return;
  // Ask owns the idle edge until it validates the handoff or reports an error.
  if (isCaptureAdmissionReserved()) return;
  // Explicit global Stop acknowledges logical cancellation; it is not reap proof.
  if (intent !== "stop" && (intent === "audio-completion"
    ? playbackQueueManager.getAudioDepth() : getPlaybackQueueDepth()) > 0) return;
  // A parked item is not idle; only Stop/replacement settles it first.
  if (playbackQueueManager.isPaused()) return;
  if (activeLongRead && !activeLongRead.controller.signal.aborted && !nextState && intent !== "audio-completion") return;
  endHeardQueueRun();
  broadcast({
    type: "state",
    state: "idle",
    source: "playback",
    ...(nextState ? { next_state: nextState } : {}),
  });
}

// --- Voice Profiles ---

interface VoiceProfile {
  engine: string; // "edge-tts" | "kokoro" | future engines
  voice: string; // edge-tts voice name (e.g., "en-US-JennyNeural")
}

const VOICES_FILE = `${process.env.HOME}/.voicelayer/voices.json`;

let voiceProfilesCache: Record<string, VoiceProfile> | null = null;

function loadVoiceProfiles(): Record<string, VoiceProfile> {
  if (voiceProfilesCache) return voiceProfilesCache;
  try {
    if (!existsSync(VOICES_FILE)) return {};
    const raw: unknown = JSON.parse(readFileSync(VOICES_FILE, "utf-8"));
    if (!raw || typeof raw !== "object") return {};
    voiceProfilesCache = raw as Record<string, VoiceProfile>;
    return voiceProfilesCache;
  } catch {
    return {};
  }
}

/**
 * Resolve a voice name for TTS synthesis.
 *
 * Three-tier resolution:
 *   1. Cloned voice profile (profile.yaml in ~/.voicelayer/voices/{name}/) → engine: "cloned"
 *   2. Preset voice profile (voices.json) or raw edge-tts name → engine: "edge-tts"
 *   3. Unknown → default edge-tts with warning
 *
 * Returns { voice, engine, warning?, fallbackVoice? }.
 */
/**
 * Raised when a MANDATED cloned voice cannot be produced — the profile is not
 * registered (missing) or every cloned synthesis tier failed. The render/
 * narration path treats this as BLOCKED rather than silently speaking in a
 * preset/system voice.
 */
export class VoiceProfileUnavailableError extends Error {
  constructor(
    public readonly voice: string,
    public readonly reason: "missing-profile" | "synthesis-failed",
  ) {
    super(
      reason === "missing-profile"
        ? `Voice "${voice}" is not a registered clone profile (~/.voicelayer/voices/${voice}/profile.yaml missing). Refusing to fall back to a preset/system voice.`
        : `Cloned voice "${voice}" failed every synthesis tier. Refusing to fall back to a preset/system voice.`,
    );
    this.name = "VoiceProfileUnavailableError";
  }
}

/** True when the caller mandates a cloned voice (option or global env switch). */
export function requireClonedVoiceEnabled(
  options?: { requireClonedVoice?: boolean },
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (options?.requireClonedVoice) return true;
  const raw = env.QA_VOICE_TTS_REQUIRE_CLONE?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

/**
 * Fail-closed assertion that a voice name resolves to a registered clone
 * profile. Throws VoiceProfileUnavailableError("missing-profile") otherwise.
 * The profile predicate is injectable for testing.
 */
export function assertRegisteredClone(
  name: string,
  hasProfile: (n: string) => boolean = hasClonedProfile,
): void {
  if (!hasProfile(name)) {
    throw new VoiceProfileUnavailableError(name, "missing-profile");
  }
}

export function resolveVoice(name?: string, engine?: "edge" | "clone"): {
  voice: string;
  engine: "cloned" | "edge-tts";
  warning?: string;
  fallbackVoice?: string;
} {
  const requestedName = name || defaultVoice();

  // Tier 1: Check for cloned voice profile (profile.yaml)
  const clonedProfile = engine === "edge" ? null : loadProfile(requestedName);
  if (clonedProfile) {
    return {
      voice: clonedProfile.profile_id || clonedProfile.name || requestedName,
      engine: "cloned",
      fallbackVoice: clonedProfile.fallback || defaultVoice(),
    };
  }

  if (engine === "clone") throw new VoiceProfileUnavailableError(requestedName, "missing-profile");

  // Tier 2: Check preset profiles (voices.json)
  const profiles = loadVoiceProfiles();
  const profile = profiles[requestedName.toLowerCase()];
  if (profile) {
    if (profile.engine !== "edge-tts") {
      return {
        voice: defaultVoice(),
        engine: "edge-tts",
        warning: `Voice profile "${requestedName}" uses engine "${profile.engine}" which is not yet supported. Using default.`,
      };
    }
    return { voice: profile.voice, engine: "edge-tts" };
  }

  // Tier 2b: Raw edge-tts voice name (e.g., "en-US-AndrewNeural")
  if (/^[a-z]{2}-[A-Z]{2}-/i.test(requestedName)) {
    return { voice: requestedName, engine: "edge-tts" };
  }

  // Unknown name — fallback with warning
  return {
    voice: defaultVoice(),
    engine: "edge-tts",
    warning: `Unknown voice "${requestedName}". Using default (${defaultVoice()}). Add it to ~/.voicelayer/voices.json or use a raw edge-tts voice name.`,
  };
}

let ttsCounter = 0;

/**
 * AIDEV-NOTE: Playback is SILENT whenever this process is not the resident stack.
 *
 * On 2026-09-08 Etan heard the Swift replay fixtures out of his speakers twice in
 * one afternoon — *"finished speech replay must... and the other audio shit is
 * back, wtf?"* — because every harness that spawns a real daemon inherits the
 * real TTS path, which ends in `afplay` at full volume.
 *
 * The discriminator is structural, not a flag somebody has to remember: a harness
 * ALWAYS overrides the socket path (the bun preload redirects it;
 * `corpus-replay-verify.ts:79-82` refuses to run against the live sockets at all).
 * So "socket overridden" means "not the machine's real stack" and playback is
 * muted. A harness cannot make itself audible without pointing at the live
 * socket, which is independently refused — which is what makes this impossible to
 * regress by forgetting an env var in a brief.
 *
 * `afplay -v 0` still spawns a real `afplay` child with the same name and parent,
 * so the Swift assertions that count `afplay` children are unaffected. Muting is
 * an audibility change only; nothing about what is verified changes.
 */
/**
 * T9 (reported 2026-11-09: speech sounded hollow at changed playback speeds). afplay's -r/-q 1 is
 * Apple's spectral time-pitch, whose phasiness is what sounds hollow on speech. A scaled speed on the resident stack
 * plays through SoX's WSOLA `tempo -s` (speech, pitch-preserving, streamed). w11: SoX reads Core Audio's decode of the
 * chunk, never the MP3 itself (src/tts/tempo-input.ts), so the stream starts after a ~30 ms decode.
 *
 * Codex round 1: with SoX's default speech profile a 20 ms burst ending at EOF vanished at 2× for some file lengths
 * (4.013 s), and no pad recovered it. Root cause (offline sweeps, file to file): not end truncation (a tone running to
 * EOF survives within 0.7 ms at every rate) but WSOLA's resolution. At 2× the default profile works in ~44 ms segments
 * with a ~20 ms search, so it skips input spans longer than a short isolated transient, anywhere in the file: 20 ms
 * bursts were lost at 20/60 interior positions and 18/60 padded end positions. Explicit 20 ms segments, a 5 ms search
 * and an 8 ms overlap keep every 20 ms burst at every supported rate (0/1440 across 0.75×-2×, interior and at EOF,
 * over 240 file lengths around 2 s and 4 s), with onsets within 8 ms of source time / rate and output exactly D/rate
 * (so no pad is needed and the clock, seek, pause and watchdog arithmetic are unchanged). Receipt:
 * `src/__tests__/tempo-wsola.test.ts`. `VOICELAYER_TEMPO_PLAYER=afplay` restores afplay; a missing `play` falls back.
 */
export const TEMPO_WSOLA_PARAMS = ["20", "5", "8"] as const;

let tempoPlayerCache: string | null | undefined;
export function pitchPreservingTempoPlayer(): string | null {
  if (process.env.VOICELAYER_TEMPO_PLAYER === "afplay") return null;
  if (tempoPlayerCache === undefined) {
    tempoPlayerCache = resolveBinary("play", ["/opt/homebrew/bin/play", "/usr/local/bin/play"]);
  }
  return tempoPlayerCache;
}

export function buildPlaybackArgv(
  player: string,
  audioFile: string,
  isResidentStack: boolean = isDefaultVoiceBarSocketPath(),
  rate = 1,
  /** T9: the SoX `play` binary for a scaled resident speed; resolved lazily when omitted, null forces afplay. */
  tempoPlayer?: string | null,
  /**
   * w11: maps the file to the one SoX reads on the scaled branch; called only when that branch is taken. SoX ignores
   * the MP3 gapless tag (late start, cut tail), so `startFilePlayer` passes Core Audio's decode (tempo-input.ts).
   */
  tempoInput: (audioFile: string) => string = (file) => file,
): string[] {
  // Lane B: 1× is a real speed step. The Linux players get their own pitch-preserving tempo so the scaled player
  // clock matches the audio.
  const scaled = rate !== 1 && Number.isFinite(rate) && rate > 0;
  // T9: only the resident stack is audible; a muted harness keeps afplay -v 0 (the silence guarantee below).
  if (scaled && player === "afplay" && isResidentStack) {
    const sox = tempoPlayer === undefined ? pitchPreservingTempoPlayer() : tempoPlayer;
    if (sox) return [sox, "-q", tempoInput(audioFile), "tempo", "-s", String(rate), ...TEMPO_WSOLA_PARAMS];
  }
  const speed = !scaled ? [] : player === "afplay" ? ["-r", String(rate), "-q", "1"]
    : player === "mpv" ? [`--speed=${rate}`] : player === "ffplay" ? ["-af", `atempo=${rate}`] : [];
  if (player !== "afplay") return [player, ...speed, audioFile];
  if (isResidentStack) return [player, ...speed, audioFile];
  return [player, "-v", "0", ...speed, audioFile];
}

type FilePlayer = Pick<ReturnType<typeof Bun.spawn>, "pid" | "exited" | "kill">;

/**
 * The per-file player. w11: a scaled resident speed plays SoX on Core Audio's decode of a compressed file
 * (`playWithTempoInput`), prepared off the event loop; `started` is set for that player only, and it spawns SoX only
 * if `owns()` still holds after the decode. Everything else spawns at once, as before.
 */
export function startFilePlayer(file: string, rate: number, owns: () => boolean | Promise<boolean>, options: {
  player?: string;
  isResidentStack?: boolean;
  tempoPlayer?: string | null;
  spawn?: (argv: string[]) => FilePlayer;
  decoder?: string | null;
  decodeTimeoutMs?: number;
} = {}): { proc: FilePlayer | TempoInputPlayback; started?: Promise<boolean> } {
  const player = options.player ?? getAudioPlayer();
  const spawn = options.spawn ?? ((argv: string[]) => Bun.spawn(argv, { stdout: "ignore", stderr: "ignore" }));
  let tempo = false;
  const argv = buildPlaybackArgv(player, file, options.isResidentStack, rate, options.tempoPlayer, input => { tempo = true; return input; });
  if (!tempo || !needsTempoInputDecode(file)) return { proc: spawn(argv) };
  const playback = playWithTempoInput(file,
    input => buildPlaybackArgv(player, file, options.isResidentStack, rate, options.tempoPlayer, () => input),
    { owns, spawn, decoder: options.decoder, timeoutMs: options.decodeTimeoutMs });
  return { proc: playback, started: playback.started };
}

/** Get platform-appropriate audio player command for MP3 files. */
function getAudioPlayer(): string {
  if (platform() === "darwin") return "afplay";
  // Linux: aplay only supports WAV — need mpv, ffplay, or mpg123 for MP3
  for (const player of ["mpv", "ffplay", "mpg123"]) {
    const check = Bun.spawnSync(["which", player]);
    if (check.exitCode === 0) return player;
  }
  return "mpg123"; // fallback — will give clear error if missing
}

/** Per-mode default rates. Announce is snappy, brief is slow for digestion. */
export const MODE_RATES: Record<string, string> = {
  announce: "+10%",
  brief: "-10%",
  consult: "+5%",
  converse: "+0%",
};

/**
 * Auto-adjust rate for long text. Subtracts percentage points for longer content.
 * Returns the adjusted rate string (e.g., "-10%" → "-20%" for 800-char text).
 */
function adjustRateForLength(baseRate: string, textLength: number): string {
  if (textLength < 300) return baseRate;

  const base = parseInt(baseRate, 10) || 0;
  let adjustment = 0;
  if (textLength >= 1000) adjustment = -15;
  else if (textLength >= 600) adjustment = -10;
  else adjustment = -5;

  const final = base + adjustment;
  return `${final >= 0 ? "+" : ""}${final}%`;
}

function splitIntoSentences(text: string): string[] {
  try {
    const segmenter = new Intl.Segmenter(undefined, {
      granularity: "sentence",
    });
    const segments = Array.from(
      segmenter.segment(text),
      ({ segment }) => segment,
    );
    if (segments.length > 0) return segments;
  } catch {
    // Fall through to regex segmentation on runtimes without Intl.Segmenter.
  }

  return (
    text.match(/[^.!?…。！？]+[.!?…。！？]+(?:\s+|$)|[^.!?…。！？]+$/gu) ?? [
      text,
    ]
  );
}

function splitLongSegment(segment: string, maxLen: number): string[] {
  const trimmed = segment.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxLen) return [trimmed];

  const parts: string[] = [];
  let current = "";

  for (const token of trimmed.match(/\S+/gu) ?? [trimmed]) {
    if (token.length > maxLen) {
      if (current) {
        parts.push(current);
        current = "";
      }
      for (let i = 0; i < token.length; i += maxLen) {
        parts.push(token.slice(i, i + maxLen));
      }
      continue;
    }

    const candidate = current ? `${current} ${token}` : token;
    if (candidate.length <= maxLen) {
      current = candidate;
      continue;
    }

    parts.push(current);
    current = token;
  }

  if (current) parts.push(current);
  return parts;
}

/**
 * Split text into chunks that edge-tts can handle.
 * edge-tts fails with exit code 2 on very long text (roughly >500 chars).
 * Prefer sentence boundaries, then fall back to word boundaries, then hard cuts.
 */
export const TTS_CHUNK_MAX_CHARS = 400;
export function chunkTextForTTS(text: string, maxLen = TTS_CHUNK_MAX_CHARS): string[] {
  if (text.length <= maxLen) return [text];

  const chunks: string[] = [];
  let current = "";

  for (const sentence of splitIntoSentences(text)) {
    for (const piece of splitLongSegment(sentence, maxLen)) {
      const candidate = current ? `${current} ${piece}` : piece;
      if (candidate.length <= maxLen) {
        current = candidate;
        continue;
      }

      if (current) chunks.push(current);
      current = piece;
    }
  }

  if (current) chunks.push(current);
  return chunks.length > 0 ? chunks : [text];
}

function clonePlaybackSpeed(rate: string): number {
  const speed = 1 + Number.parseFloat(rate) / 100;
  return Number.isFinite(speed) ? Math.max(0.01, speed) : 1;
}

export function chunkTextForLongRead(text: string, engine: "edge" | "clone" = "edge", playbackSpeed = 1, prebuffer = false): string[] {
  if (engine === "clone" && !prebuffer) {
    const [first, ...later] = chunkTextForLongRead(text);
    const chunks = [first], budget = createCloneChunkBudget(TTS_CHUNK_MAX_CHARS, playbackSpeed);
    budget.append(first.length);
    for (const chunk of later) {
      let remaining = chunk;
      while (remaining) {
        const limit = budget.chars();
        const firstWordEnd = remaining.search(/\s/u);
        const end = remaining.length <= limit ? remaining.length
          : [...remaining.slice(0, limit + 1).matchAll(/\s+/gu)].map(match => match.index).filter(end => end > 0).at(-1)
            ?? Math.min(firstWordEnd > 0 ? firstWordEnd : remaining.length, TTS_CHUNK_MAX_CHARS);
        const next = remaining.slice(0, end).trimEnd();
        chunks.push(next); budget.append(next.length);
        remaining = remaining.slice(end).trimStart();
      }
    }
    return chunks;
  }
  if (engine === "clone") {
    const words = [...text.matchAll(/\S+/gu)].map(match => ({ start: match.index, end: match.index + match[0].length }));
    return words.length ? partitionCloneWords(text, words).map(({ start, end }) => text.slice(start, end)) : [text];
  }
  if (text.length <= STARTUP_CHUNK_MAX_CHARS || !text.trim()) return [text];
  const prefix = (remaining: string, budget: number): number => {
    const minimum = 40;
    const cap = TTS_CHUNK_MAX_CHARS;
    const unsafeEnd = (end: number) => {
      const ending = remaining.slice(0, end).replace(/["'”’)\]]+$/u, "");
      return /(?:\b(?:dr|mr|mrs|ms|prof|sr|jr|vs|etc)|\b\d+)\.$/iu.test(ending) ||
        /(?:^|[\s"'“‘(])(?:[A-Za-z]\.)+$/u.test(ending) || /\b(?:e\.g|i\.e)\.$/iu.test(ending);
    };
    const sentences = [...remaining.matchAll(/[.!?…]["'”’)]*(?=\s|$)/gu)]
      .map(match => match.index + match[0].length)
      .filter(end => !unsafeEnd(end));
    const sentence = sentences.find(end => end >= minimum) ?? remaining.length;
    if (sentence <= budget) return budget === 200
      ? sentences.filter(end => end >= minimum && end <= budget).at(-1) ?? sentence
      : sentence;
    // Prefer a real clause over a bare word break. Short prefixes need enough speech
    // to cover preparation of the next request, including names and list markers.
    const clauseLimit = Math.min(budget, sentence);
    for (const punctuation of [/[;:](?=\s|$)/gu, /[,،，](?=\s|$)/gu]) {
      // The lookahead must see the real next character, not an artificial slice end.
      const boundary = [...remaining.slice(0, clauseLimit + 1).matchAll(punctuation)]
        .map(match => match.index + match[0].length).find(end => end >= minimum && end <= clauseLimit);
      if (boundary !== undefined) return boundary;
    }
    if (budget !== STARTUP_CHUNK_MAX_CHARS && sentence <= cap) return sentence;
    if (budget === STARTUP_CHUNK_MAX_CHARS) {
      const end = [...remaining.slice(0, budget + 1).matchAll(/\s+/gu)]
        .map(match => match.index).filter(end => end > 0 && !unsafeEnd(end)).at(-1);
      // One oversized word remains atomic; never invent spaces or repeat fragments.
      const firstWordEnd = remaining.search(/\s/u);
      return end ?? (firstWordEnd > 0 ? firstWordEnd : remaining.length);
    }
    // Pathological unpunctuated prose still has a bounded engine request.
    const words = [...remaining.slice(0, cap + 1).matchAll(/\s+/gu)]
      .map(match => match.index).filter(end => end >= minimum && end <= cap && !unsafeEnd(end));
    return words.at(-1) ?? cap;
  };
  const chunks: string[] = [];
  let remaining = text.trim();
  for (const budget of [STARTUP_CHUNK_MAX_CHARS, 200]) {
    if (!remaining) break;
    const end = prefix(remaining, budget);
    chunks.push(remaining.slice(0, end).trimEnd());
    remaining = remaining.slice(end).trimStart();
  }
  if (remaining) chunks.push(...chunkTextForTTS(remaining));
  return chunks;
}

function inferBoundaryEndMs(wordBoundaries: WordBoundary[]): number {
  return wordBoundaries.reduce(
    (max, word) => Math.max(max, word.offset_ms + word.duration_ms),
    0,
  );
}

function probeAudioDurationMs(audioFile: string, timeoutMs?: number): number | null {
  try {
    const ffprobe = resolveBinary("ffprobe");
    if (!ffprobe) return null;
    const probe = Bun.spawnSync([
      ffprobe,
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      audioFile,
    ], { timeout: timeoutMs });
    if (probe.exitCode !== 0) return null;

    const durationSeconds = Number(
      Buffer.from(probe.stdout).toString("utf8").trim(),
    );
    if (!Number.isFinite(durationSeconds)) return null;
    return Math.round(durationSeconds * 1000);
  } catch {
    return null;
  }
}

function concatenateMp3Files(inputFiles: string[], outputFile: string): void {
  const buffers = inputFiles.map((file) => readFileSync(file));
  writeFileSync(outputFile, Buffer.concat(buffers));
}

interface SynthesizedChunk {
  audioFile: string;
  wordBoundaries: WordBoundary[];
  durationMs: number;
}

class EdgeSynthesisUnavailableError extends Error {}

async function synthesizeEdgeChunk(
  text: string,
  voice: string,
  rate: string,
  audioFile: string,
  scriptPath: string,
  signal?: AbortSignal,
  maxRetries = 1,
  prosody?: EdgeProsody,
): Promise<SynthesizedChunk> {
  const result = await synthesizeWithRetry(
    text,
    voice,
    rate,
    audioFile,
    scriptPath,
    maxRetries,
    signal,
    prosody,
  );

  if (!result.success) {
    throw new EdgeSynthesisUnavailableError(result.error || "edge-tts synthesis failed after retries");
  }

  const durationMs = Math.max(
    probeAudioDurationMs(audioFile) ?? 0,
    inferBoundaryEndMs(result.wordBoundaries || []),
  );

  return {
    audioFile,
    wordBoundaries: result.wordBoundaries || [],
    durationMs,
  };
}

const EDGE_WORDS_SCRIPT = new URL("../scripts/edge-tts-words.py", import.meta.url).pathname;

// Lane B: every synthesis goes through the one NarrationSource; today's engines are its default adapter.
setNarrationSource(createNarrationSource({
  edge: (text, voice, rate, outFile, signal, retries, prosody) =>
    synthesizeEdgeChunk(text, voice, rate, outFile, EDGE_WORDS_SCRIPT, signal, retries, prosody),
  clone: (text, voice, signal) => synthesizeCloned(text, voice, signal),
  // T28: long cloned requests are split under the clone's reference-length wall and joined here.
  assemble: (parts, outFile, signal) => assembleNarration(parts, outFile, signal, NARRATION_MP3_BITRATE.clone),
  dispose: file => { try { unlinkSync(file); } catch {} },
}));

/** An edge voice through the narration source, in the chunk shape the readers use. */
async function narrateEdge(text: string, voice: string, rate: string, outFile: string, signal?: AbortSignal,
  retries = 1, prosody?: EdgeProsody): Promise<SynthesizedChunk> {
  const audio = await narrationSource().synthesize({ text, engine: "edge", voice, rate, outFile, signal, retries, prosody });
  if (!audio) throw new EdgeSynthesisUnavailableError("the narration source has no edge voice");
  return { audioFile: audio.audioFile, wordBoundaries: audio.wordBoundaries, durationMs: audio.durationMs };
}

/** Utterance audio and silences joined in order, resampled to one 24 kHz mono stream. */
export async function assembleNarration(parts: Array<{ file: string } | { silenceMs: number }>, outFile: string,
  signal: AbortSignal | undefined, mp3Bitrate: string): Promise<void> {
  const argv = ["ffmpeg", "-nostdin", "-y"];
  const chains: string[] = [];
  parts.forEach((part, index) => {
    if ("file" in part) argv.push("-i", part.file);
    else argv.push("-f", "lavfi", "-t", (part.silenceMs / 1000).toFixed(3), "-i", "anullsrc=r=24000:cl=mono");
    chains.push(`[${index}:a]aresample=24000,aformat=sample_fmts=fltp:channel_layouts=mono[a${index}]`);
  });
  const inputs = parts.map((_, index) => `[a${index}]`).join("");
  argv.push("-filter_complex", `${chains.join(";")};${inputs}concat=n=${parts.length}:v=0:a=1[out]`,
    "-map", "[out]", "-ac", "1", "-ar", "24000", "-b:a", mp3Bitrate, outFile);
  await runAudioCommand(argv, signal);
  if (!existsSync(outFile) || statSync(outFile).size === 0) throw new Error("assembled narration is empty");
}

/**
 * Lane B: voice_ask narration as bounded utterances with pauses, through the one NarrationSource (lead,
 * 2026-11-08, from w4's renders: the calmer arm every time). If assembly fails the ask is spoken as one
 * whole request: the prompt is never lost to a pause policy.
 */
async function narrateBounded(engine: "edge" | "clone", text: string, voice: string, rate: string, outFile: string,
  signal?: AbortSignal): Promise<NarrationAudio | null> {
  try {
    return await synthesizeBounded({ text, engine, voice, rate, outFile, signal }, {
      source: narrationSource(),
      assemble: (parts, out, abort) => assembleNarration(parts, out, abort, NARRATION_MP3_BITRATE[engine]),
      probeMs: file => probeAudioDurationMs(file) ?? 0,
      dispose: file => { try { unlinkSync(file); } catch {} try { unlinkSync(file.replace(".mp3", ".meta.ndjson")); } catch {} },
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    console.error(`[voicelayer] Bounded ask narration failed (${error instanceof Error ? error.message : String(error)}); speaking it as one request`);
    return narrationSource().synthesize({ text, engine, voice, rate, outFile, signal });
  }
}

/** A cloned voice through the narration source; null when the clone is unavailable (callers fall back). */
async function narrateClone(text: string, voice: string, rate: string, outFile: string, signal?: AbortSignal): Promise<boolean> {
  return (await narrationSource().synthesize({ text, engine: "clone", voice, rate, outFile, signal })) !== null;
}

export function mergeWordBoundaryChunks(
  chunks: SynthesizedChunk[],
): WordBoundary[] {
  const merged: WordBoundary[] = [];
  let chunkOffsetMs = 0;

  for (const chunk of chunks) {
    for (const word of chunk.wordBoundaries) {
      merged.push({
        ...word,
        offset_ms: word.offset_ms + chunkOffsetMs,
      });
    }
    chunkOffsetMs += Math.max(
      chunk.durationMs,
      inferBoundaryEndMs(chunk.wordBoundaries),
    );
  }

  return merged;
}

/**
 * Re-label engine word timings with the text shown in VoiceBar.
 *
 * Pronunciation substitutions can expand one display token into several spoken
 * tokens (for example, "Etan" -> "Eh tahn"). In that case the original token
 * owns the complete timing span of its spoken replacement.
 */
export function alignWordBoundariesToDisplayText(
  displayText: string,
  spokenText: string,
  wordBoundaries: WordBoundary[],
  ranges?: ProjectionRange[],
  force = false,
): WordBoundary[] {
  if ((!force && displayText === spokenText) || !wordBoundaries.length) return wordBoundaries;
  const projection = ranges ? {speechText: spokenText, ranges} : projectSpeakableText(displayText, pronunciationRules(), "edge");
  const tokens = displayTokens(displayText);
  const unknown = (): WordBoundary[] => tokens.length === 1 ? [{
    text: displayText, offset_ms: wordBoundaries[0].offset_ms,
    duration_ms: wordBoundaries.at(-1)!.offset_ms + wordBoundaries.at(-1)!.duration_ms - wordBoundaries[0].offset_ms,
  }] : [];
  if (projection.speechText !== spokenText) return unknown();
  // Engine punctuation tokenization may differ. Match the full letter/number
  // stream before accepting any timings; a partial or stale stream is untimed.
  const canonical = (text: string) => text.replace(/[^\p{L}\p{M}\p{N}]/gu, "").toLowerCase();
  const positions: number[] = [];
  let normalized = "";
  for (let i = 0; i < spokenText.length;) {
    const char = String.fromCodePoint(spokenText.codePointAt(i)!);
    const value = canonical(char);
    for (let j = 0; j < value.length; j++) positions.push(i);
    normalized += value; i += char.length;
  }
  const timing: ({start: number; end: number} | undefined)[] = tokens.map(() => undefined);
  let cursor = 0;
  for (const boundary of wordBoundaries) {
    const value = canonical(boundary.text);
    if (!value) continue;
    if (normalized.slice(cursor, cursor + value.length) !== value) return unknown();
    const start = positions[cursor], final = positions[cursor + value.length - 1];
    const end = final + (spokenText.codePointAt(final)! > 0xffff ? 2 : 1);
    cursor += value.length;
    for (const range of projection.ranges) {
      const left = Math.max(start, range.speech.start), right = Math.min(end, range.speech.end);
      if (left >= right || range.display.start === range.display.end) continue;
      const sourceStart = range.kind === "identity" ? range.display.start + left - range.speech.start : range.display.start;
      const sourceEnd = range.kind === "identity" ? range.display.start + right - range.speech.start : range.display.end;
      for (let i = 0; i < tokens.length; i++) {
        if (tokens[i].index >= sourceEnd || tokens[i].index + tokens[i][0].length <= sourceStart) continue;
        const previous = timing[i];
        timing[i] = {start: Math.min(previous?.start ?? Infinity, boundary.offset_ms),
          end: Math.max(previous?.end ?? 0, boundary.offset_ms + boundary.duration_ms)};
      }
    }
  }
  if (cursor !== normalized.length) return unknown();
  // Keep the existing wire's original whitespace-token identity. Omitted markdown
  // tokens have zero duration at the next measured onset, never fabricated speech.
  return tokens.map((token, i) => {
    const measured = timing[i];
    const offset = measured?.start ?? timing.slice(i + 1).find(Boolean)?.start ??
      timing.slice(0, i).reverse().find(Boolean)?.end ?? 0;
    return {text: token[0], offset_ms: offset, duration_ms: measured ? measured.end - measured.start : 0};
  });
}

/** Edge timings one per display token. Raw engine words (display === spoken) still need the token map. */
export function displayTokenBoundaries(displayText: string, wordBoundaries: WordBoundary[]): WordBoundary[] {
  const tokens = displayTokens(displayText).map(match => match[0]);
  if (wordBoundaries.length === tokens.length && wordBoundaries.every((word, i) => word.text === tokens[i])) return wordBoundaries;
  const whole = { start: 0, end: displayText.length };
  return alignWordBoundariesToDisplayText(displayText, displayText, wordBoundaries,
    [{ kind: "identity", source: whole, display: whole, speech: whole }], true);
}

// --- Ring Buffer ---

export interface TTSHistoryEntry {
  id: number; // 0-19 circular
  file: string;
  text: string; // original message
  display?: StructuredChunkDisplay;
  voice: string; // which voice was used
  timestamp: number; // Date.now()
  /** Long-read chunks whose audio was never synthesized (stopped first); their text is still in `text`. */
  audioMissingChunks?: number[];
  /** WORDTIME1: the Edge timings the read used, replayed as-is. */
  wordBoundaries?: WordBoundary[];
  /** WORDTIME1: clone/long-read timings indexed against `text`, on this file's timeline. */
  alignedWords?: AlignedWordBoundary[];
  prosodyIdentity?: string;
}

/** Identifies one history entry; the ring reuses ids, so the timestamp pins the write. */
export type TTSHistoryRef = Pick<TTSHistoryEntry, "id" | "timestamp">;

let ringIndex = 0;

function boundedHistoryDisplay(text: string, display?: StructuredChunkDisplay): StructuredChunkDisplay | undefined {
  return display?.text === text && Buffer.byteLength(JSON.stringify(display), "utf8") <= TTS_HISTORY_DISPLAY_MAX_BYTES
    ? display : undefined;
}

/** Load ring buffer from disk. Returns empty array if file missing/corrupt. */
export function loadHistory(): TTSHistoryEntry[] {
  try {
    requireMediaDirectory();
    const raw: unknown = JSON.parse(readHistoryText(TTS_HISTORY_FILE));
    if (!Array.isArray(raw)) return [];
    return (raw as TTSHistoryEntry[]).filter(entry =>
      entry.file === ttsHistoryFilePath(entry.id) &&
      !lstatSync(entry.file, { throwIfNoEntry: false })?.isSymbolicLink()
    ).map(entry => ({
      ...entry, display: boundedHistoryDisplay(entry.text, entry.display),
    }));
  } catch {
    return [];
  }
}

/** Save ring buffer to disk. */
function saveHistory(entries: TTSHistoryEntry[]): void {
  requireMediaDirectory();
  writeOwnerFile(TTS_HISTORY_FILE, JSON.stringify(entries));
}

/** Add an entry to the ring buffer. Overwrites oldest when full. */
export function addToHistory(text: string, audioFile: string, voice: string, audioMissingChunks: number[] = [],
  presentation: Pick<TTSHistoryEntry, "wordBoundaries" | "alignedWords" | "display" | "prosodyIdentity"> = {}): TTSHistoryRef | undefined {
  const entries = loadHistory();
  const id = ringIndex % RING_BUFFER_SIZE;
  const historyFile = ttsHistoryFilePath(id);

  // Copy audio file to persistent ring buffer slot
  try {
    requireMediaDirectory();
    if (lstatSync(TTS_HISTORY_FILE, { throwIfNoEntry: false })?.isSymbolicLink()) return undefined;
    writeOwnerFile(historyFile, readFileSync(audioFile));
  } catch {
    return undefined; // If copy fails, skip history entry
  }

  const entry: TTSHistoryEntry = {
    id,
    file: historyFile,
    text,
    voice,
    timestamp: Date.now(),
    ...(audioMissingChunks.length ? { audioMissingChunks } : {}),
    ...(presentation.wordBoundaries?.length ? { wordBoundaries: presentation.wordBoundaries } : {}),
    ...(presentation.alignedWords?.length ? { alignedWords: presentation.alignedWords } : {}),
    display: boundedHistoryDisplay(text, presentation.display),
    ...(presentation.prosodyIdentity ? { prosodyIdentity: presentation.prosodyIdentity } : {}),
  };

  // Find existing entry with same id and replace, or push new
  const existingIdx = entries.findIndex((e) => e.id === id);
  if (existingIdx >= 0) {
    entries[existingIdx] = entry;
  } else {
    entries.push(entry);
  }

  saveHistory(entries);
  ringIndex++;
  return { id, timestamp: entry.timestamp };
}

/** Clone alignment lands after playback starts; attach it to the entry it measured, never a newer one. */
export function updateHistoryAlignedWords(ref: TTSHistoryRef, alignedWords: AlignedWordBoundary[]): void {
  const entries = loadHistory();
  const entry = entries.find(e => e.id === ref.id && e.timestamp === ref.timestamp);
  if (!entry || !alignedWords.some(word => word.offset_ms !== null)) return;
  entry.alignedWords = alignedWords;
  saveHistory(entries);
}

function captureAudioArtifact(
  audioFile: string,
  enabled: boolean | undefined,
): TextToSpeechResult["audioArtifact"] {
  if (!enabled) return undefined;
  return { bytes: readFileSync(audioFile), format: "mp3" };
}

/** Get a history entry by recency index (0 = most recent). */
export function getHistoryEntry(index: number = 0): TTSHistoryEntry | null {
  const entries = loadHistory();
  if (entries.length === 0) return null;

  // Sort by timestamp descending (most recent first)
  const sorted = [...entries].sort((a, b) => b.timestamp - a.timestamp);
  if (index < 0 || index >= sorted.length) return null;
  return sorted[index];
}

export function historyReplayMetadata(entry: TTSHistoryEntry): PlaybackMetadata {
  const display = boundedHistoryDisplay(entry.text, entry.display);
  const text = display ? entry.text : replayDisplayText(entry.text);
  return {
    text,
    voice: entry.voice,
    // T1: an explicit replay is that exact entry; Back must never resolve it to newer same-text audio.
    historyRef: { id: entry.id, timestamp: entry.timestamp },
    ...(display ? { display } : {}),
    ...(entry.alignedWords?.length ? { alignedWords: clipAlignedWordsToText(entry.alignedWords, text) } : {}),
    ...(entry.wordBoundaries?.length ? { wordBoundaries: text === entry.text ? entry.wordBoundaries
      : clipWordBoundariesToText(displayTokenBoundaries(entry.text, entry.wordBoundaries), text) } : {}),
  };
}

/** Check if TTS is disabled via flag file. */
export function isTTSDisabled(): boolean {
  return existsSync(TTS_DISABLED_FILE);
}

/** Convert a WAV file to MP3 via ffmpeg. Returns the MP3 path, or null on failure. */
function convertWavToMp3(wavPath: string): string | null {
  const mp3Path = ttsFilePath(process.pid, ttsCounter++);
  const ffmpeg = resolveBinary("ffmpeg");
  if (!ffmpeg) return null;
  const result = Bun.spawnSync([
    ffmpeg,
    "-y",
    "-i",
    wavPath,
    "-codec:a",
    "libmp3lame",
    "-q:a",
    "2",
    mp3Path,
  ]);
  try {
    unlinkSync(wavPath);
  } catch {}
  return result.exitCode === 0 ? mp3Path : null;
}

/**
 * Broadcast speaking state, play audio, add to history, and clean up.
 * Shared by all cloned voice engine tiers.
 */
type SpeechOptions = TextToSpeechOptions & { speechArchive?: LiveSpeechArchive; generatedEngine?: string };

async function playClonedAudio(
  ttsFile: string,
  text: string,
  voiceLabel: string,
  speakingText: string,
  resolvedVoice: string,
  projection: ReturnType<typeof projectSpeakableText>,
  options?: SpeechOptions,
  signal?: AbortSignal,
): Promise<
  Pick<
    TextToSpeechResult,
    "audioArtifact" | "playbackId" | "playbackOutcome"
  >
> {
  options?.speechArchive?.synthesisConfiguredRate(options?.rate ?? "+0%");
  const percentage = parseInt(options?.rate ?? "+0%", 10);
  if (Number.isFinite(percentage) && percentage !== 0) {
    const adjusted = ttsFile.replace(/\.mp3$/, ".rate.mp3");
    const factor = Math.max(0.01, 1 + percentage / 100);
    const filters: string[] = [];
    let remaining = factor;
    while (remaining < 0.5) { filters.push("atempo=0.5"); remaining /= 0.5; }
    while (remaining > 2) { filters.push("atempo=2"); remaining /= 2; }
    filters.push(`atempo=${remaining}`);
    const ffmpeg = resolveBinary("ffmpeg");
    if (!ffmpeg) throw new Error("ffmpeg unavailable for clone rate conversion");
    const conversion = Bun.spawnSync([ffmpeg, "-y", "-i", ttsFile, "-af", filters.join(","), adjusted], {stdout: "ignore", stderr: "pipe"});
    if (conversion.exitCode !== 0) {
      for (const path of [adjusted, ttsFile]) { try { unlinkSpeechAudio(path); } catch {} }
      throw new Error("Clone rate conversion failed");
    }
    try { unlinkSpeechAudio(ttsFile); } catch {}
    ttsFile = adjusted;
  }
  let proc: QueuedPlaybackHandle;
  let audioArtifact: TextToSpeechResult["audioArtifact"];
  try {
    throwIfAbortedSafe(signal);
    assertSpeakerClear();
    audioArtifact = captureAudioArtifact(
      ttsFile,
      options?.captureAudioArtifact,
    );
    const durationMs = probeAudioDurationMs(ttsFile) ?? undefined;
    options?.speechArchive?.generated(ttsFile, projection.speechText, resolvedVoice, options?.profile ?? "short", options?.generatedEngine ?? "qwen3-tts", 0, durationMs ?? null);
    const historyRef = addToHistory(text, ttsFile, voiceLabel);
    proc = playAudioNonBlocking(ttsFile, {
      speechArchive: options?.speechArchive,
      text: speakingText,
      voice: resolvedVoice,
      ...(historyRef ? { historyRef } : {}),
      priority: playbackPriorityForMode(options?.mode),
      durationMs,
      cloneProjection: projection,
      onAlignedWords: words => { if (historyRef) updateHistoryAlignedWords(historyRef, words); },
      nextState: options?.mode === "converse" ? "recording" : undefined,
      onStarted: options?.onPlaybackStart,
      onQueued: options?.onPlaybackQueued,
      onCompleted: options?.onPlaybackComplete,
    });
  } catch (err) {
    try {
      unlinkSpeechAudio(ttsFile);
    } catch {}
    throw err;
  }
  void proc.playerExited.then(() => {
    try {
      unlinkSpeechAudio(ttsFile);
    } catch {}
  }, () => {});
  const playbackOutcome = options?.waitForPlayback
    ? await proc.exited
    : undefined;
  return {
    audioArtifact,
    playbackId: proc.id,
    ...(playbackOutcome ? { playbackOutcome } : {}),
  };
}

/**
 * Playback queue — serializes audio playback to prevent overlapping afplay
 * processes when multiple voice_speak calls arrive concurrently.
 *
 * Phase 8 queue semantics:
 * 1. Speaking/subtitle broadcasts happen INSIDE the queue when playback starts.
 * 2. Queue depth is broadcast to VoiceBar for visible state.
 * 3. Critical items preempt only the current owner; unrelated pending speech survives.
 * 4. Low/background chatter collapses so bursts do not create an audio backlog.
 */
interface ReadyCloneTiming {
  input: Omit<Parameters<typeof startCloneTiming>[0], "requestId" | "timeBudgetMs">;
  store(words: AlignedWordBoundary[]): void;
}

/** Metadata for deferred broadcasting — fires when playback actually starts. */
export interface PlaybackMetadata extends SoundLayerPlaybackMetadata {
  wordTimeline?: SpeechWordTimeline;
  speechArchive?: LiveSpeechArchive;
  text: string;
  display?: StateEvent["display"];
  voice: string;
  longRead?: StateEvent["long_read"];
  speechIdentity?: Pick<StateEvent, "request_id" | "text_hash">;
  playbackOffsetMs?: number;
  utteranceDurationMs?: number;
  getUtteranceDurationMs?(): number;
  localOffsetMs?: number;
  seekSliceFile?: string;
  isSeek?: boolean;
  retainedReplay?: boolean;
  readbackID?: string;
  /** T1: the History entry this playback's audio was saved as (its exact retained audio for Back). */
  historyRef?: TTSHistoryRef;
  /** T1: a "previous read" replay of an occurrence already in the heard queue; it adds no occurrence. */
  heardQueueReplay?: boolean;
  previousReadHold?: StateEvent["previous_read_hold"];
  wordBoundaries?: WordBoundary[];
  /** Timings already measured for this file (replay, or a re-played chunk); broadcast at start. */
  preparedAmplitude?: PlaybackAmplitudeExtraction;
  /** Decoded amplitude and speech extent shared by replacement players for this chunk. */
  amplitudeCache?: { envelope?: PlaybackAmplitudeEnvelope; speech?: PlaybackSpeechExtent };
  alignedWords?: AlignedWordBoundary[];
  cloneProjection?: ReturnType<typeof projectSpeakableText>;
  prosodyIdentity?: string;
  /** Clone alignment for this playback was published. */
  onAlignedWords?(words: AlignedWordBoundary[]): void;
  priority?: PlaybackPriority;
  /** CLICK2: admit this job already parked at its offset, with no player (Pause landed before it existed). */
  startPaused?: boolean;
  startPauseOwner?: PlaybackPauseOwner;
  /** Transfer a pause made between chunk players into the next queue job. */
  readAdmission?: { id: string; generation: number; phase: "paused" | "resuming"; owner?: PlaybackPauseOwner };
  onAdvanceRead?(identity: { id: string; generation: number }): void;
  readPlayer?: NativeReadPlayer;
  readySuccessorAudio?(): string | undefined;
  readySuccessorTiming?(): ReadyCloneTiming | undefined;
  durationMs?: number;
  collapseKey?: string;
  clipMarker?: {
    id: string;
    label: string;
    source?: "tts" | "command";
  };
}

export interface CaptureAdmission {
  admit(handle: QueuedPlaybackHandle, onParkedChange?: (parked: boolean) => void): boolean;
  release(): void;
}

interface PlaybackJob {
  wordTimeline: SpeechWordTimeline;
  onParkedChange?: (parked: boolean) => void;
  id: string;
  lifecycle: PlaybackLifecycle;
  alignments: Set<Promise<void>>;
  audioFile: string;
  sliceFile?: string;
  skipAmplitudeDecode?: boolean;
  metadata?: PlaybackMetadata;
  playbackAmplitude?: PlaybackAmplitudeEnvelope;
  /** The full-file envelope from the first decode; Resume re-sends it from the resume offset. */
  decodedAmplitude?: PlaybackAmplitudeEnvelope;
  priority: PlaybackPriority;
  enqueuedAt: number;
  expiresAt: number;
  resolveExited: (outcome: PlaybackOutcomeEvent) => void;
  completed: boolean;
  exited: Promise<PlaybackOutcomeEvent>;
  /** Announce `resumed` when the next player for this job actually starts. */
  resuming?: boolean;
  /** Lane B: why the next player re-anchors the client clock (a backward move needs one of these). */
  reanchor?: "seek" | "resume" | "replay";
  /** Lane B: the last speaking edge and word table sent for this job, re-sent by resync_playback. */
  lastSpeakingEdge?: Record<string, unknown>;
  lastSpeechWords?: Record<string, unknown>;
  resumeOwner?: PlaybackPauseOwner;
  pausedWordIndex?: number;
}

/** One parked utterance: no player, no lease, no TTL; its cursor is frozen until Resume or Stop. */
export type PlaybackPauseOwner = "user" | "f5" | "ask";

/** One content-free diagnostic per emitted transition, even when VoiceBar is disconnected. */
function publishPlaybackState(event: PlaybackStateEvent, owner: PlaybackPauseOwner): void {
  const payload = {
    state: event.state, playback_id: event.playback_id, generation: event.generation,
    chunk_index: event.long_read?.chunk_index ?? 0, offset_ms: event.offset_ms, owner,
  };
  appendControlLayerEvent("playback_state", payload, { topic: "voice.playback" });
  console.error(`[voicelayer] ${JSON.stringify({
    event: "playback_state", timestamp: new Date().toISOString(),
    component: "voicelayer", pid: process.pid, ...payload,
  })}`);
  broadcast(event);
}

let f5CaptureActive = false;

interface ParkedPlayback {
  owner: PlaybackPauseOwner;
  job: PlaybackJob;
  offsetMs: number;
  controller: AbortController;
  ready: boolean;
  failed: boolean;
  resumeRequested: boolean;
  /** A long read's silent cursor; its retained chunk is selected only when Play is requested. */
  wordSeek?: { offsetMs: number; word: number; resume(): SeekResult };
}
type ControlScope = { id?: string; generation?: number };

interface ActivePlayback {
  job: PlaybackJob;
  proc: Pick<ReturnType<typeof Bun.spawn>, "pid" | "exited" | "kill">;
  /** `Date.now() - startedAt` scaled by `rate` is the chunk-local audio position. */
  startedAt?: number;
  /** Read-global clock origin, in the Mac's uptime domain used by VoiceBar. */
  nativeClockOriginMs?: number;
  /** Frozen while a replacement file is prepared after the output device changes. */
  routeChangeOffsetMs?: number;
  /** Lane B: the playback speed this player was spawned with (1 = 1×). */
  rate: number;
  watchdog?: ReturnType<typeof setTimeout>;
  watchdogTimedOut?: boolean;
  /** T17: wall time this player's audio needs at its rate, and when it was spawned (overrun diagnostics). */
  audioWallMs?: number;
  spawnedAt?: number;
  timing?: ReturnType<typeof startCloneTiming>;
  successorTimingAttempted?: boolean;
  transferred?: boolean;
}

/** Lane B: the daemon's own player clock (chunk-local ms). */
function playerClockMs(active: ActivePlayback): number {
  if (active.routeChangeOffsetMs !== undefined) return active.routeChangeOffsetMs;
  return active.startedAt === undefined ? active.job.metadata?.localOffsetMs ?? 0
    : (Date.now() - active.startedAt) * active.rate;
}

/** Lane B: one session per logical read (all its chunks and seeks), else per job. */
function sessionIdOf(job: PlaybackJob): string {
  return job.metadata?.longRead?.id ?? job.id;
}

/** The chunk-local word whose start the cursor has reached, from this job's own timings (never a re-synthesised clip). */
function wordAtLocalOffset(job: PlaybackJob, cursorMs: number, lookBackOneWord = false): { word_index: number; offset_ms: number } {
  const metadata = job.metadata!;
  // Without timings or a duration every estimate sits at 0 ms; the start is word 0, never the last word.
  if (cursorMs <= 0) return { word_index: 0, offset_ms: 0 };
  const tokens = displayTokens(metadata.text);
  const timeline = combineHistoryTimings([{ text: metadata.text, durationMs: metadata.durationMs ?? 0,
    aligned: metadata.alignedWords, words: metadata.wordBoundaries }]);
  const words = timeline?.some(word => (word.duration_ms ?? 0) > 0) ? timeline
    : tokens.map((token, i) => ({ text: token[0], word_index: i, offset_ms: i * (metadata.durationMs ?? 0) / tokens.length }));
  const index = words.findLastIndex(boundary => boundary.offset_ms !== null && boundary.offset_ms <= cursorMs);
  const word = lookBackOneWord
    ? words.findLast((boundary, i) => i < index && boundary.offset_ms !== null)
    : words[index];
  return { word_index: word?.word_index ?? 0, offset_ms: Math.round(word?.offset_ms ?? 0) };
}

/** Read-global word index for a chunk-local one. */
function globalWord(job: PlaybackJob, localWord: number): number {
  const chunk = job.metadata?.longRead?.chunk_index ?? 0;
  return (job.metadata?.wordTimeline ? job.wordTimeline.wordOffsetOf(chunk) ?? 0 : 0) + localWord;
}

function sessionWordCount(job: PlaybackJob): number {
  return Math.max(job.metadata?.wordTimeline ? job.wordTimeline.wordCount() : 0, displayTokens(job.metadata?.text ?? "").length);
}

const PRIORITY_ORDER: Record<PlaybackPriority, number> = {
  critical: 0,
  high: 1,
  normal: 2,
  low: 3,
  background: 4,
};

const LOW_PRIORITY_TTL_MS = 10_000;
/** Lane B: how often the playing player's authoritative position is sent. */
const POSITION_HEARTBEAT_MS = 250;
const NORMAL_PRIORITY_TTL_MS = 30_000;
// Allow player startup/teardown without mistaking synthesis or decoder time for playback.
// T17 (M4, 2026-11-18): under host starvation (clone synthesis 30x and waveform decode 50x slower than normal,
// mem_pressure=warning) a healthy afplay outlived its 4266 ms of audio by more than a fixed 5 s and was SIGKILLed,
// ending the read. Its startup and the daemon noticing its exit both stretch with load, so the bound is generous:
// twice the remaining audio plus 30 s. A truly stuck player is still killed; a slow one never is.
const PLAYER_WATCHDOG_MARGIN_MS = 30_000;
const PLAYER_WATCHDOG_AUDIO_FACTOR = 2;
// The old 5 s bound survives only as a diagnostic: a player exiting later than this past its audio is logged.
const PLAYER_OVERRUN_WARN_MS = 5_000;
// A player told to stop has no audio left to play; one ignoring SIGTERM this long is escalated to SIGKILL.
const PLAYER_TERM_ESCALATION_MS = 5_000;
// An expired deadline waits this long before the kill, so an exit the loop has not processed yet wins.
const PLAYER_WATCHDOG_CONFIRM_MS = 250;
let playbackIdCounter = 0;

function nextPlaybackId(): string {
  playbackIdCounter += 1;
  return `playback-${process.pid}-${Date.now()}-${playbackIdCounter}`;
}

function playbackPriorityForMode(mode?: string): PlaybackPriority {
  switch (mode) {
    case "converse":
      return "critical";
    case "consult":
      return "high";
    case "brief":
      return "low";
    case "think":
      return "background";
    default:
      return "normal";
  }
}

function ttlForPriority(priority: PlaybackPriority): number {
  switch (priority) {
    case "critical":
    case "high":
      return 120_000;
    case "normal":
      return NORMAL_PRIORITY_TTL_MS;
    case "low":
      return LOW_PRIORITY_TTL_MS;
    case "background":
      return 5_000;
  }
}

function buildPlaybackOutcome(
  job: PlaybackJob,
  status: PlaybackOutcomeStatus,
  reason?: PlaybackOutcomeReason,
  elapsedMs = 0,
): PlaybackOutcomeEvent {
  const durationMs = job.metadata?.durationMs;
  const stoppedAtMs =
    status === "completed" && durationMs !== undefined
      ? durationMs
      : Math.max(0, elapsedMs);
  const progress =
    status === "completed"
      ? 1
      : durationMs && durationMs > 0
        ? Math.max(0, Math.min(1, stoppedAtMs / durationMs))
        : 0;
  const boundaries = job.metadata?.wordBoundaries ?? [];
  const words =
    boundaries.length > 0
      ? boundaries.map((boundary) => boundary.text)
      : (job.metadata?.text.trim().split(/\s+/).filter(Boolean) ?? []);
  let wordIndex: number | undefined;
  if (words.length > 0 && progress > 0) {
    if (boundaries.length > 0) {
      const lastStarted = boundaries.findLastIndex(
        (boundary) => boundary.offset_ms <= stoppedAtMs,
      );
      if (lastStarted >= 0) wordIndex = lastStarted;
    } else {
      wordIndex = Math.min(words.length - 1, Math.floor(progress * words.length));
    }
  }

  return {
    type: "playback_outcome",
    playback_id: job.id,
    status,
    ...(reason ? { reason } : {}),
    stopped_at_ms: stoppedAtMs,
    ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
    progress,
    ...(wordIndex !== undefined ? { word_index: wordIndex } : {}),
    ...(words.length > 0 ? { word_count: words.length } : {}),
  };
}

/** VoiceBar indexes an envelope from the speaking edge; drop the samples already heard, never add any. */
function envelopeFromOffset(envelope: PlaybackAmplitudeEnvelope | undefined, offsetMs: number): PlaybackAmplitudeEnvelope | undefined {
  if (envelope?.source !== "decoded-rms") return envelope;
  const samples = envelope.samples.slice(Math.round(offsetMs / envelope.sample_interval_ms));
  return samples.length > 0 ? { ...envelope, samples }
    : { source: "unavailable", sample_interval_ms: envelope.sample_interval_ms, samples: [] };
}

function completeJob(job: PlaybackJob, outcome: PlaybackOutcomeEvent) {
  if (job.completed) return;
  job.completed = true;
  job.lifecycle.complete();
  void job.lifecycle.playerExited.then(() => { disposeSeekSlice(job.sliceFile); job.sliceFile = undefined; }, () => {});
  // Publish the next chunk's owner before any completion observer can start F5.
  if (outcome.status === "completed" || (outcome.status === "skipped" && outcome.reason === "player-error")) {
    job.metadata?.onAdvanceRead?.({ id: job.id, generation: job.lifecycle.generation });
  }
  broadcast(outcome);
  try {
    job.metadata?.speechArchive?.playerEnded();
  } catch { console.error("[speech] player-end archive write failed"); }
  try {
    job.metadata?.onCompleted?.(outcome);
  } catch (error) {
    console.error(
      `[voicelayer] Playback outcome observer failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  job.resolveExited(outcome);
}

const retainedReadback = new RetainedReadback();
process.once("exit", () => retainedReadback.dispose());

class PlaybackQueueManager {
  private captureAdmission?: Set<string>;
  private jobs = new Map<string, PlaybackJob>();
  private pending: PlaybackJob[] = [];
  private preparing: { job: PlaybackJob; cancel: () => void } | null = null;
  private current: ActivePlayback | null = null;
  /** Rendered to the shared output. Only its next chunk may advance before device drain. */
  private handoff?: ActivePlayback;
  private terminating = new Map<number, ActivePlayback>();
  private restartAfterTermination: PlaybackJob | null = null;
  private replayPreparingJob: PlaybackJob | null = null;
  private drainWaiters = new Set<() => void>();
  private conversions = new Set<Promise<void>>();
  private alignments = new Set<Promise<void>>();
  private seekPreparation?: { job: PlaybackJob; controller: AbortController; settled?: Promise<void> };
  private parked?: ParkedPlayback;
  /** Lane B: a read voice_ask parked. It holds no player, never freezes the queue (the prompt must play),
   * is never replaced by new speech, and is restored by the ask's end. */
  private askHeld?: { parked: ParkedPlayback; from: "paused" | "playing" };
  /** Lane B: the read "previous read" holds aside while the previous narration replays. Its own slot, so an ask
   * during the replay parks the replay (what the user sees) and the held read stays held (statechart gap 4). */
  private previousHeld?: ParkedPlayback;
  private interrupting = new Set<string>();

  /** Capture-end r2: the read an ask restored at its recorder's exit plays while the answer transcribes. */
  private processingReadID?: string;
  private processingReadSettled?: () => void;
  settleRead(id: string, completed: boolean, settle: () => void): void {
    // A queued successor has no processing permission; admit it after Ask releases the speaker.
    if (completed && this.isProcessingRead(id)) this.processingReadSettled = settle;
    else settle();
  }
  isProcessingRead(id?: string): boolean {
    return id !== undefined && id === this.processingReadID && this.captureAdmission !== undefined && getEffectiveRecordingState() !== "recording";
  }
  releaseReadSuccessor(): void {
    const settled = this.processingReadSettled; this.processingReadSettled = undefined;
    try { settled?.(); } catch (error) {
      console.error(`[voicelayer] Read queue settle failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  hasProcessingRead(): boolean { return this.isProcessingRead(this.processingReadID); }
  assertReadSpeakerClear(id?: string): void {
    if (this.isProcessingRead(id) && getEffectiveRecordingState() === "transcribing") return;
    assertSpeakerClear();
  }
  /** The ask's recorder exited while it still owns capture admission (its answer is transcribing): the read
   * it held may take the speaker back. False when nothing may play yet; the ask's end restores it then. */
  beginReadProcessing(id: string): boolean {
    if (!this.captureAdmission || getEffectiveRecordingState() !== "transcribing") return false;
    if (this.processingReadID === id) return true;
    this.processingReadID = id;
    broadcast({ type: "read_processing", utterance_id: id, active: true });
    return true;
  }
  endReadProcessing(): void {
    const processing = this.processingReadID;
    if (!processing) return;
    this.processingReadID = undefined;
    broadcast({ type: "read_processing", utterance_id: processing, active: false });
  }
  private progressTimer: ReturnType<typeof setInterval> | null = null;

  hasCaptureAdmission(): boolean { return this.captureAdmission !== undefined; }

  reserveCaptureAdmission(): CaptureAdmission | undefined {
    if (this.captureAdmission || this.depth() > 0 || this.conversions.size > 0) return;
    const owned = new Set<string>();
    this.captureAdmission = owned;
    let released = false;
    return {
      admit: (handle, onParkedChange) => {
        if (released || !this.jobs.has(handle.id) || this.jobs.get(handle.id)!.completed) return false;
        // The handler owns this handoff on every completion path, even after release.
        const job = this.jobs.get(handle.id)!;
        if (job.metadata) job.metadata.nextState = undefined;
        job.onParkedChange = onParkedChange;
        owned.add(handle.id); this.processNext(); return true;
      },
      release: () => {
        if (released) return;
        released = true;
        if (this.captureAdmission === owned) this.captureAdmission = undefined;
        // The read the ask held is restored by the ask (AskReadHoldHandle.restore), never by this release.
        const processing = this.processingReadID;
        this.endReadProcessing();
        this.processNext();
        if (processing) broadcastPlaybackIdleIfSpeakerClear();
        // Lane B: a previous-read return the ask deferred happens once the ask has released the voice.
        flushPreviousReturn();
      },
    };
  }

  enqueue(
    audioFile: string,
    metadata?: PlaybackMetadata,
  ): QueuedPlaybackHandle {
    const priority = metadata?.priority ?? "normal";
    let resolveExited!: (outcome: PlaybackOutcomeEvent) => void;
    const exited = new Promise<PlaybackOutcomeEvent>((resolve) => {
      resolveExited = resolve;
    });

    const id = metadata?.readAdmission?.id ?? nextPlaybackId();
    const job: PlaybackJob = {
      id,
      wordTimeline: metadata?.wordTimeline ?? new SpeechWordTimeline(id),
      lifecycle: new PlaybackLifecycle(),
      alignments: new Set(),
      audioFile,
      sliceFile: metadata?.seekSliceFile,
      skipAmplitudeDecode: metadata?.isSeek,
      ...(metadata?.isSeek ? { reanchor: "seek" as const } : {}),
      metadata: metadata ? { ...metadata, amplitudeCache: metadata.amplitudeCache ?? {} } : undefined,
      priority,
      enqueuedAt: Date.now(),
      expiresAt: Date.now() + ttlForPriority(priority),
      resolveExited,
      completed: false,
      exited,
    };
    if (metadata?.readAdmission) {
      // park() advances the paused generation once; a deferred resume already advanced it.
      job.lifecycle.generation = metadata.readAdmission.generation - (metadata.startPaused ? 1 : 0);
      job.resuming = metadata.readAdmission.phase === "resuming";
      job.resumeOwner = metadata.readAdmission.owner;
    }
    this.jobs.set(job.id, job);
    // Capture/Stop fences include alignment children, never preparation or cleanup.
    const playerExited = job.lifecycle.playerExited.finally(async () => { await Promise.all(job.alignments); });
    const forgetJob = () => { if (this.jobs.get(job.id) === job) this.jobs.delete(job.id); };
    void playerExited.then(forgetJob, forgetJob);
    const handle: QueuedPlaybackHandle = { id: job.id, exited,
      get generation() { return job.lifecycle.generation; },
      playerExited,
      waitForPlayerExit: async () => { try { await job.lifecycle.waitForPlayerExit(); } finally { await Promise.all(job.alignments); } } };
    try { metadata?.onQueued?.(handle); }
    catch (error) { console.error(`[voicelayer] Playback queue observer failed: ${String(error)}`); }
    if (job.completed) return handle;
    this.replaceParked();
    if (job.metadata?.startPaused) {
      job.metadata.startPaused = undefined;
      this.park(job, job.metadata.localOffsetMs ?? 0, job.metadata.startPauseOwner);
      return handle;
    }

    if (priority === "critical" && (!this.captureAdmission || this.captureAdmission.has(job.id))) {
      this.bargeIn(job);
      return handle;
    }

    this.evictExpired();
    this.collapseBurstyLowPriority(job);
    this.insert(job);
    // Select the current owner before publishing: the first read is not waiting.
    this.processNext();
    this.emitQueueSnapshot();
    return handle;
  }

  cancel(scope: PlaybackScope, elapsedMs?: number, reason: PlaybackOutcomeReason = "stopped"): boolean {
    const job = this.jobs.get(scope.id);
    if (!job || job.completed || !job.lifecycle.matches(scope)) return false;
    if (this.seekPreparation?.job === job) this.cancelSeekPreparation();
    const parked = this.parked?.job === job ? this.parked : this.askHeld?.parked.job === job ? this.askHeld.parked
      : this.previousHeld?.job === job ? this.previousHeld : undefined;
    if (parked) {
      if (this.parked === parked) this.parked = undefined;
      else if (this.previousHeld === parked) this.previousHeld = undefined;
      else this.askHeld = undefined;
      parked.controller.abort();
    }
    const active = this.current?.job === job ? this.current
      : [...this.terminating.values()].find(candidate => candidate.job === job);
    if (this.current?.job === job) { this.current = null; this.stopProgressTimer(); this.terminate(active!); }
    if (this.preparing?.job === job) {
      const preparation = this.preparing; this.preparing = null; preparation.cancel();
    }
    if (this.restartAfterTermination === job) this.restartAfterTermination = null;
    if (this.replayPreparingJob === job) this.replayPreparingJob = null;
    this.pending = this.pending.filter(candidate => candidate !== job);
    completeJob(job, buildPlaybackOutcome(job, active || parked ? "interrupted" : "skipped", reason, parked?.offsetMs ??
      this.normalizedPlaybackElapsed(elapsedMs) ?? (active ? playerClockMs(active) : 0)));
    if (!this.interrupting.has(job.id)) ledgerStopped(sessionIdOf(job));
    this.emitQueueSnapshot(); this.resolveIfIdle(); this.processNext();
    return true;
  }

  cancelUtterance(id: string, elapsedMs?: number, reason: PlaybackOutcomeReason = "stopped"): boolean {
    let cancelled = this.handoff?.job.metadata?.longRead?.id === id && this.stopHandoff();
    for (const job of this.jobs.values()) {
      if (job.metadata?.longRead?.id === id) {
        const localMs = elapsedMs === undefined ? undefined : Math.max(0, elapsedMs - job.metadata.longRead.chunk_start_ms);
        cancelled = this.cancel({ id: job.id }, localMs, reason) || cancelled;
      }
    }
    return cancelled;
  }

  async awaitDrained(): Promise<void> {
    while (this.depth() > 0 || this.conversions.size > 0 || this.alignments.size > 0) {
      if (this.depth() > 0) await new Promise<void>((resolve) => { this.drainWaiters.add(resolve); });
      await Promise.all([...this.conversions, ...this.alignments]);
    }
  }

  audioExited(id: string): Promise<void> {
    return this.jobs.get(id)?.lifecycle.playerExited ?? Promise.resolve();
  }

  stop(playbackElapsedMs?: number, cancelled = false): boolean {
    if (cancelled) {
      const jobs = [this.current?.job, this.preparing?.job, this.restartAfterTermination, this.parked?.job, this.askHeld?.parked.job, ...this.pending];
      for (const job of jobs) job?.metadata?.speechArchive?.finish("cancelled", "USER_CANCEL");
    }
    const seekJob = this.seekPreparation?.job;
    if (seekJob && (this.current?.job === seekJob || this.preparing?.job === seekJob ||
      this.restartAfterTermination === seekJob || this.pending.includes(seekJob))) this.cancelSeekPreparation();
    const active = this.current;
    if (playbackElapsedMs !== undefined) {
      playbackElapsedMs = Math.max(0, playbackElapsedMs - (active?.job.metadata?.longRead?.chunk_start_ms ?? 0));
    }
    const preparing = this.preparing;
    const restarting = this.restartAfterTermination;
    const parked = this.parked;
    // Stop during an ask ends the ask and the read it held: Stop means stop (paused-ask stack W1 "stopped").
    const borrowed = isReadHeldForAsk() ? this.askHeld?.parked : undefined;
    if (borrowed) this.askHeld = undefined;
    borrowed?.controller.abort();
    if (borrowed) completeJob(borrowed.job, buildPlaybackOutcome(borrowed.job, "interrupted", "stopped", borrowed.offsetMs));
    this.parked = undefined;
    parked?.controller.abort();
    const stoppedHandoff = this.stopHandoff();
    const hadActivity =
      stoppedHandoff ||
      borrowed !== undefined || parked !== undefined ||
      this.pending.length > 0 ||
      preparing !== null ||
      active !== null ||
      restarting !== null;
    this.current = null;
    this.preparing = null;
    this.restartAfterTermination = null;
    this.replayPreparingJob = null;
    preparing?.cancel();

    if (parked) completeJob(parked.job, buildPlaybackOutcome(parked.job, "interrupted", "stopped", parked.offsetMs));
    for (const job of this.pending.splice(0)) {
      completeJob(job, buildPlaybackOutcome(job, "skipped", "stopped"));
    }
    if (preparing) {
      completeJob(
        preparing.job,
        buildPlaybackOutcome(preparing.job, "skipped", "stopped"),
      );
    }

    if (active) {
      const outcome = buildPlaybackOutcome(
        active.job,
        "interrupted",
        "stopped",
        this.normalizedPlaybackElapsed(playbackElapsedMs) ??
          playerClockMs(active),
      );
      this.terminate(active);
      completeJob(active.job, outcome);
    }
    if (restarting) {
      const terminatingActive = Array.from(this.terminating.values()).find(
        (candidate) => candidate.job === restarting,
      );
      completeJob(
        restarting,
        buildPlaybackOutcome(
          restarting,
          "interrupted",
          "stopped",
          this.normalizedPlaybackElapsed(playbackElapsedMs) ??
            (terminatingActive
              ? playerClockMs(terminatingActive)
              : 0),
        ),
      );
    }

    if (hadActivity) ledgerStopAll();
    if (hadActivity) {
      this.stopProgressTimer();
      broadcastPlaybackIdleIfSpeakerClear(undefined, "stop");
      this.emitQueueSnapshot();
      this.resolveIfIdle();
    }

    return hadActivity;
  }

  /** CLICK2 telemetry: the owning job's phase and generation only; never text or metadata. */
  telemetrySnapshot(): { phase: "preparing" | "playing" | "paused"; generation: number } | undefined {
    if (this.parked) return { phase: "paused", generation: this.parked.job.lifecycle.generation };
    if (this.current) return { phase: "playing", generation: this.current.job.lifecycle.generation };
    const job = this.preparing?.job ?? this.restartAfterTermination ?? this.pending[0];
    return job ? { phase: "preparing", generation: job.lifecycle.generation } : undefined;
  }

  isPaused(utteranceId?: string): boolean {
    // A read an ask holds is a paused read for every caller (presentation, Stop acks, preemption).
    const parked = this.parked ?? (isReadHeldForAsk() ? this.askHeld?.parked : undefined);
    return parked !== undefined && (utteranceId === undefined || parked.job.metadata?.longRead?.id === utteranceId);
  }

  replaceParked(): void {
    if (this.parked && !this.captureAdmission?.has(this.parked.job.id)) this.cancel({ id: this.parked.job.id }, undefined, "replaced");
  }

  private isStale(job: PlaybackJob, scope: ControlScope): boolean {
    return (scope.id !== undefined && scope.id !== job.id) ||
      (scope.generation !== undefined && scope.generation !== job.lifecycle.generation);
  }

  private ownsPausablePrompt(job: PlaybackJob): boolean {
    return this.captureAdmission?.has(job.id) === true && job.onParkedChange !== undefined;
  }

  /** Quiesce the owned player (never SIGSTOP) and keep the job, cursor and audio for Resume. */
  pause(scope: ControlScope, elapsedMs?: number, owner: PlaybackPauseOwner = "user"): SeekResult {
    const globalOffset = (job: PlaybackJob) => this.parked?.wordSeek?.offsetMs ??
      (job.metadata?.longRead?.chunk_start_ms ?? 0) + (job.metadata?.localOffsetMs ?? 0);
    const preparingScope = f5CaptureActive && this.parked?.owner === "f5" && owner === "user" &&
      scope.id !== undefined && scope.id === this.parked.job.metadata?.longRead?.id &&
      this.parked.job.metadata.longRead.chunk_index === 0;
    if (this.parked && (!this.isStale(this.parked.job, scope) || preparingScope) && owner === "user" && this.parked.owner === "f5") {
      this.parked.owner = "user";
      this.broadcastPlaybackState(this.parked.job, "paused");
      return { outcome: "accept", reason: "manual pause", offset_ms: globalOffset(this.parked.job) };
    }
    if (this.parked) {
      return this.isStale(this.parked.job, scope) ? staleControl(staleIdentity(this.parked.job))
        : { outcome: "noop", reason: "already paused", offset_ms: globalOffset(this.parked.job) };
    }
    const active = this.current;
    const job = active?.job ?? this.restartAfterTermination ?? this.preparing?.job ??
      this.pending.find(candidate => candidate.id === scope.id);
    if (!job || job.completed) return { outcome: "noop", reason: "nothing playing" };
    if (this.isStale(job, scope)) return staleControl(staleIdentity(job));
    if (getEffectiveRecordingState() !== "idle" && !this.isProcessingRead(job.wordTimeline.utteranceId)) return { outcome: "reject", reason: "busy" };
    // An ask parks a critical-priority read like any read (statechart gap 1); only a user pause refuses it.
    if (!job.metadata || (((job.priority === "critical" && owner !== "ask") || this.captureAdmission) && !this.ownsPausablePrompt(job) && !this.isProcessingRead(job.wordTimeline.utteranceId))) return { outcome: "reject", reason: "unsupported" };
    const chunkStart = job.metadata.longRead?.chunk_start_ms ?? 0;
    // Lane B: a client clock behind the player (VoiceBar's 0 while "preparing", or a chunk-local value)
    // never rewinds the read; the daemon's own player clock wins then (Etan, QA 2026-11-08: pause → 0:00).
    const elapsed = !active ? job.metadata.localOffsetMs ?? 0
      : resolvePauseCursorMs({ clientMs: elapsedMs !== undefined ? elapsedMs - chunkStart : undefined,
          daemonMs: playerClockMs(active), durationMs: job.metadata.durationMs }).cursorMs;
    const cursor = Math.min(Math.max(0, Math.round(elapsed)), job.metadata.durationMs ?? Infinity);
    // Rewind to the containing word, retaining its tail and every following word.
    const word = wordAtLocalOffset(job, cursor);
    job.pausedWordIndex = word.word_index;
    // A chunk boundary is not the end of its read. Keep the containing word's
    // tail when the UI clock reaches that boundary before the player exits.
    const longRead = job.metadata.longRead;
    const isLastChunk = !longRead || longRead.chunk_index === longRead.chunk_count - 1;
    const offset = cursor === job.metadata.durationMs && isLastChunk ? cursor : word.offset_ms;
    this.cancelSeekPreparation();
    if (active) { this.current = null; this.terminate(active); }
    if (this.preparing?.job === job) { const preparing = this.preparing; this.preparing = null; preparing.cancel(); }
    if (this.restartAfterTermination === job) this.restartAfterTermination = null;
    if (this.replayPreparingJob === job) this.replayPreparingJob = null;
    this.pending = this.pending.filter(candidate => candidate !== job);
    this.stopProgressTimer();
    this.park(job, offset, owner);
    return { outcome: "accept", offset_ms: chunkStart + offset };
  }

  /** Hold `job` at `offset` with no player: Pause's own park, and a start-paused admission's. */
  private park(job: PlaybackJob, offset: number, owner: PlaybackPauseOwner = "user"): void {
    const metadata = job.metadata!;
    job.pausedWordIndex ??= 0;
    job.lifecycle.generation++;
    disposeSeekSlice(job.sliceFile);
    job.sliceFile = undefined;
    // Paused before any decode (during preparation): Resume decodes afresh instead of starting flat.
    job.skipAmplitudeDecode = offset > 0 || job.decodedAmplitude !== undefined;
    metadata.localOffsetMs = offset;
    metadata.playbackOffsetMs = (metadata.longRead?.chunk_start_ms ?? 0) + offset;
    const parked: ParkedPlayback = { owner, job, offsetMs: offset, controller: new AbortController(),
      ready: offset === 0, failed: false, resumeRequested: false };
    if (owner === "ask") {
      // Lane B: an ask's park holds the read aside; the prompt's queue keeps moving.
      this.askHeld = { parked, from: askHold?.from ?? this.askHeld?.from ?? "playing" };
      if (!parked.ready) this.prepareParked(parked);
      // The paused edge names the word the ask parked; VoiceBar keeps that read aside for the ask's prompt.
      this.broadcastPlaybackState(job, "paused");
      this.emitQueueSnapshot();
      return;
    }
    this.parked = parked;
    ledgerPaused(sessionIdOf(job), globalWord(job, job.pausedWordIndex ?? 0), owner, metadata.playbackOffsetMs ?? offset);
    job.onParkedChange?.(true);
    if (offset < (metadata.durationMs ?? Infinity)) metadata.speechArchive?.move("paused");
    else metadata.speechArchive?.playerEnded();
    if (!parked.ready) this.prepareParked(parked);
    this.broadcastPlaybackState(job, "paused");
    this.emitQueueSnapshot();
  }

  capturePauseIdentity(): string | undefined {
    const job = this.parked?.job;
    return job ? job.metadata?.longRead?.id ?? job.id : undefined;
  }

  autoResumeCapture(identity?: string): void {
    if (identity && this.parked?.owner === "f5" && this.capturePauseIdentity() === identity) {
      const result = this.resume({});
      if (result.outcome === "reject") cancelRefusedCaptureRead(identity);
    }
    this.processNext();
  }

  async quiesceForCapture(): Promise<void> {
    // A logical pause is not proof that the old player has exited.
    const players = [...this.terminating.values()];
    if (this.handoff) players.push(this.handoff);
    await Promise.all(players.map(active => active.proc.exited));
  }

  resume(scope: ControlScope): SeekResult {
    const parked = this.parked;
    if (!parked) return this.askHeld && isReadHeldForAsk() ? { outcome: "reject", reason: "busy" }
      : { outcome: "noop", reason: "not paused" };
    if (this.isStale(parked.job, scope)) return staleControl(staleIdentity(parked.job));
    if (f5CaptureActive || (getEffectiveRecordingState() !== "idle" && !this.isProcessingRead(parked.job.wordTimeline.utteranceId)) || (this.captureAdmission && !this.ownsPausablePrompt(parked.job) && !this.isProcessingRead(parked.job.wordTimeline.utteranceId))) return { outcome: "reject", reason: "busy" };
    const offset_ms = parked.wordSeek?.offsetMs ?? (parked.job.metadata?.longRead?.chunk_start_ms ?? 0) + parked.offsetMs;
    if (parked.resumeRequested) return { outcome: "noop", reason: "resuming", offset_ms };
    parked.resumeRequested = true;
    if (parked.wordSeek) {
      const result = parked.wordSeek.resume();
      if (result.outcome !== "accept") parked.resumeRequested = false;
      return result;
    }
    if (parked.ready) this.releaseParked(parked);
    else if (parked.failed) { parked.failed = false; this.prepareParked(parked); }
    return { outcome: "accept", offset_ms };
  }

  /** Cut the resume slice while paused so Resume is a plain player start. */
  private prepareParked(parked: ParkedPlayback): void {
    const { job } = parked;
    const conversion = (async () => {
      try {
        const slice = await prepareSeekSlice(job.audioFile, parked.offsetMs, parked.controller.signal);
        if (!this.holds(parked) || job.completed) { disposeSeekSlice(slice); return; }
        job.sliceFile = slice;
        parked.ready = true;
        if (parked.resumeRequested && !parked.wordSeek) this.releaseParked(parked);
      } catch (error) {
        if (!this.holds(parked)) return;
        parked.failed = true;
        broadcast({ type: "error", source: "seek", message: error instanceof Error ? error.message : String(error), recoverable: true });
        if (parked.resumeRequested) { parked.resumeRequested = false; this.broadcastPlaybackState(job, "paused"); }
      }
    })();
    job.lifecycle.track(conversion);
    this.conversions.add(conversion);
    void conversion.then(() => {
      this.conversions.delete(conversion); this.emitQueueSnapshot(); this.resolveIfIdle(); this.processNext();
    });
  }

  private releaseParked(parked: ParkedPlayback): boolean {
    if (this.parked !== parked) return false;
    try {
      // A capture that began while the slice was cut keeps the item parked.
      this.assertReadSpeakerClear(parked.job.wordTimeline.utteranceId);
      if (f5CaptureActive || (getEffectiveRecordingState() !== "idle" && !this.isProcessingRead(parked.job.wordTimeline.utteranceId)) || (this.captureAdmission && !this.ownsPausablePrompt(parked.job) && !this.isProcessingRead(parked.job.wordTimeline.utteranceId))) throw new Error("Resume refused: voice is busy");
    } catch (error) {
      parked.resumeRequested = false;
      if (parked.owner === "f5") cancelRefusedCaptureRead(parked.job.metadata?.longRead?.id ?? parked.job.id);
      else {
        broadcast({ type: "error", source: "playback", message: error instanceof Error ? error.message : String(error), recoverable: true });
        this.broadcastPlaybackState(parked.job, "paused");
      }
      return false;
    }
    this.parked = undefined;
    const { job } = parked;
    ledgerResumed(sessionIdOf(job));
    job.onParkedChange?.(false);
    job.lifecycle.generation++;
    job.resuming = true;
    job.reanchor = "resume";
    job.resumeOwner = parked.owner;
    job.enqueuedAt = Date.now();
    job.expiresAt = Date.now() + ttlForPriority(job.priority);
    this.pending.unshift(job);
    this.processNext();
    this.emitQueueSnapshot();
    return true;
  }

  private broadcastPlaybackState(job: PlaybackJob, state: PlaybackStateEvent["state"]): void {
    const sought = this.parked?.job === job ? this.parked.wordSeek : undefined;
    const location = sought ? job.wordTimeline.positionOf(sought.word) : undefined;
    const local = location?.localOffsetMs ?? job.metadata?.localOffsetMs ?? 0;
    const { word_index, word_count } = buildPlaybackOutcome(job, "interrupted", undefined, local);
    const duration = job.metadata?.getUtteranceDurationMs?.() ?? job.metadata?.utteranceDurationMs ?? job.metadata?.durationMs;
    publishPlaybackState({ type: "playback_state", state, playback_id: job.id, generation: job.lifecycle.generation,
      offset_ms: sought?.offsetMs ?? (job.metadata?.longRead?.chunk_start_ms ?? 0) + local, chunk_offset_ms: local,
      ...(state === "paused" ? { pause_owner: this.parked?.owner ?? "user" } : {}),
      ...(duration !== undefined ? { duration_ms: duration } : {}),
      // T1: where this player's audio ends, from its long_read.chunk_start_ms (as on its speaking edge).
      ...(job.metadata?.durationMs && job.metadata.durationMs > 0 ? { chunk_duration_ms: job.metadata.durationMs } : {}),
      ...(word_count !== undefined ? { word_index: sought?.word ?? job.pausedWordIndex ?? word_index ?? 0, word_count } : {}),
      ...(job.metadata?.longRead ? { long_read: { ...job.metadata.longRead,
        ...(location ? { chunk_index: location.chunkIndex, chunk_start_ms: location.chunkStartMs } : {}) } } : {}) },
      state === "paused" ? this.parked?.owner ?? "user" : job.resumeOwner ?? "user");
  }

  restart(): boolean {
    this.cancelSeekPreparation();
    const parked = this.parked;
    if (parked) {
      // CLICK2: Replay while paused plays the parked item from its start through the P16 release path.
      // The job (and its blocking handle) is kept; a capture keeps it parked and untouched.
      if (getEffectiveRecordingState() !== "idle" || this.captureAdmission) return false;
      const { job } = parked;
      ledgerReplayFromStart(sessionIdOf(job));
      parked.controller.abort();
      disposeSeekSlice(job.sliceFile);
      job.sliceFile = undefined;
      job.skipAmplitudeDecode = job.decodedAmplitude !== undefined;
      job.metadata!.localOffsetMs = 0;
      job.metadata!.playbackOffsetMs = job.metadata!.longRead?.chunk_start_ms ?? 0;
      const restarted: ParkedPlayback = { owner: parked.owner, job, offsetMs: 0, controller: new AbortController(),
        ready: true, failed: false, resumeRequested: true };
      this.parked = restarted;
      return this.releaseParked(restarted);
    }
    if ((this.current?.job ?? this.restartAfterTermination ?? this.preparing?.job)?.metadata?.localOffsetMs !== undefined) {
      return this.seek(0).outcome === "accept";
    }
    if (this.restartAfterTermination) return true;
    // The replacement has already reset to the beginning once it reaches
    // preparation. Collapse another rapid Replay into that same job so a
    // blocking voice_ask cannot resolve while a duplicate replay stays queued.
    if (this.preparing) {
      return this.preparing.job === this.replayPreparingJob;
    }
    const active = this.current;
    if (!active) return false;

    active.job.lifecycle.generation++;
    this.current = null;
    this.pending = this.pending.filter((job) => {
      const isDuplicateReplay =
        job.audioFile === active.job.audioFile &&
        (job.metadata?.text ?? null) ===
          (active.job.metadata?.text ?? null) &&
        (job.metadata?.voice ?? null) ===
          (active.job.metadata?.voice ?? null);
      if (!isDuplicateReplay) return true;
      completeJob(job, buildPlaybackOutcome(job, "skipped", "collapsed"));
      return false;
    });

    active.job.reanchor = "replay";
    this.restartAfterTermination = active.job;
    this.stopProgressTimer();
    this.terminate(active);
    this.emitQueueSnapshot();
    return true;
  }

  /**
   * w11 r2: whether a scaled player whose input just decoded may start SoX. A seek accepted while the decode ran
   * wins: the start waits for that seek to settle. A committed seek terminates this unstarted handle and the restart
   * plays the slice; a seek that failed or was dropped lets the decoded original start at its own position.
   */
  private async tempoStartEligible(owner: ActivePlayback | undefined): Promise<boolean> {
    for (;;) {
      if (!owner || this.current !== owner) return false;
      const pending = this.seekPreparation;
      if (pending?.job !== owner.job || !pending.settled) return true;
      await pending.settled;
    }
  }

  private cancelSeekPreparation(): void {
    this.seekPreparation?.controller.abort();
    this.seekPreparation = undefined;
  }

  seek(offsetMs: number): SeekResult {
    const job = this.current?.job ?? this.restartAfterTermination ?? this.preparing?.job;
    if (!job || job.completed) return { outcome: "noop", reason: "nothing playing" };
    const duration = job.metadata?.durationMs;
    if (!duration || !job.metadata) return { outcome: "noop", reason: "duration unavailable" };
    const offset = Math.min(offsetMs, duration);
    this.cancelSeekPreparation();
    if (offset === 0 || offset === duration) {
      this.commitSeek(job, offset);
    } else {
      const preparation: NonNullable<typeof this.seekPreparation> = { job, controller: new AbortController() };
      this.seekPreparation = preparation;
      const conversion = (async () => {
        try {
          const slice = await prepareSeekSlice(job.audioFile, offset, preparation.controller.signal);
          if (this.seekPreparation !== preparation || job.completed) { disposeSeekSlice(slice); return; }
          this.seekPreparation = undefined;
          this.commitSeek(job, offset, slice);
        } catch (error) {
          if (this.seekPreparation === preparation) {
            this.seekPreparation = undefined;
            const active = this.current;
            if (active?.job === job && active.routeChangeOffsetMs !== undefined) {
              console.warn("[tts] Could not prepare the route-change resume point; replaying the interrupted chunk.");
              this.commitSeek(job, 0);
            } else {
              broadcast({ type: "error", source: "seek", message: error instanceof Error ? error.message : String(error), recoverable: true });
            }
          }
        }
      })();
      preparation.settled = conversion;
      job.lifecycle.track(conversion);
      this.conversions.add(conversion);
      void conversion.then(() => {
        this.conversions.delete(conversion); this.emitQueueSnapshot(); this.resolveIfIdle(); this.processNext();
      });
    }
    return { outcome: "accept", offset_ms: offset, clamped: offsetMs > duration };
  }

  seekPausedWord(utteranceId: string, wordIndex: number, commandId?: string,
    longRead?: LongReadSeek): SeekResult {
    const parked = this.parked;
    if (!parked || parked.job.wordTimeline.utteranceId !== utteranceId) return { outcome: "reject", reason: "stale utterance" };
    if (f5CaptureActive || this.captureAdmission) return { outcome: "reject", reason: "busy" };
    const { job } = parked;
    return job.wordTimeline.seek(wordIndex, offset => {
      if (longRead) {
        longRead.cancelPendingSeek?.();
        parked.wordSeek = { offsetMs: offset, word: wordIndex, resume: () => longRead.seek(offset, true) };
        parked.resumeRequested = false;
        parked.owner = "user";
        job.lifecycle.generation++;
        ledgerPausedSeek(sessionIdOf(job), wordIndex, offset);
        this.broadcastPlaybackState(job, "paused");
      } else {
        parked.controller.abort();
        job.pausedWordIndex = wordIndex;
        ledgerPausedSeek(sessionIdOf(job), wordIndex, offset);
        this.park(job, offset, "user");
      }
      return { outcome: "accept", offset_ms: offset };
    }, commandId);
  }

  failPausedWordSeek(id: string): void {
    const parked = this.parked;
    if (!parked?.wordSeek || sessionIdOf(parked.job) !== id) return;
    parked.resumeRequested = false;
    this.broadcastPlaybackState(parked.job, "paused");
  }

  commitPausedWordSeek(id: string, requestedOffsetMs: number, offsetMs: number, word: number): void {
    const parked = this.parked;
    if (!parked?.resumeRequested || parked.wordSeek?.offsetMs !== requestedOffsetMs || sessionIdOf(parked.job) !== id) return;
    if (offsetMs !== requestedOffsetMs) {
      parked.wordSeek.offsetMs = offsetMs;
      parked.wordSeek.word = word;
      ledgerPausedSeek(id, word, offsetMs);
    }
    ledgerResumed(sessionIdOf(parked.job));
    this.broadcastPlaybackState(parked.job, "resumed");
  }

  seekWord(utteranceId: string, wordIndex: number, commandId?: string): SeekResult {
    const job = this.current?.job ?? this.restartAfterTermination ?? this.preparing?.job;
    if (!job || job.completed || job.wordTimeline.utteranceId !== utteranceId) return { outcome: "reject", reason: "stale utterance" };
    return job.wordTimeline.seek(wordIndex, offset => this.seek(offset), commandId);
  }

  private commitSeek(job: PlaybackJob, offset: number, slice?: string): void {
    if (job.completed || (this.current?.job !== job && this.preparing?.job !== job && this.restartAfterTermination !== job)) {
      disposeSeekSlice(slice); return;
    }
    // Lane B (statechart gap 3): the engine sees the live seek (and a speed change, which rides it) as Seek/SeekDone.
    if (job.metadata) ledgerSeek(sessionIdOf(job), globalWord(job, wordAtLocalOffset(job, offset).word_index));
    disposeSeekSlice(job.sliceFile);
    job.lifecycle.generation++;
    job.reanchor = "seek";
    job.sliceFile = slice;
    job.skipAmplitudeDecode = true;
    job.metadata!.localOffsetMs = offset;
    job.metadata!.playbackOffsetMs = (job.metadata!.longRead?.chunk_start_ms ?? 0) + offset;
    if (this.current?.job === job) {
      const active = this.current; this.current = null;
      this.restartAfterTermination = job; this.stopProgressTimer(); this.terminate(active);
    } else if (this.preparing?.job === job) {
      const preparing = this.preparing; this.preparing = null; preparing.cancel();
      this.pending.unshift(job); this.processNext();
    }
  }

  interrupt(id: string): void {
    // Long-read cursor replacement settles this chunk without aborting synthesis.
    if (this.handoff?.job.id === id) this.stopHandoff();
    this.interrupting.add(id);
    try { this.cancel({ id }); } finally { this.interrupting.delete(id); }
  }

  private holds(parked: ParkedPlayback): boolean {
    return this.parked === parked || this.askHeld?.parked === parked || this.previousHeld === parked;
  }

  /**
   * Lane B: voice_ask preempts the read on screen; it is parked at its exact word and held aside. Statechart gap 1: a
   * read is parked in every case the old guards refused. Its chunk queued behind other speech is parked where it
   * waits; a critical-priority read is parked like any read. Only a capture admission already reserved (another ask
   * still owns the voice) refuses, and the daemon refuses that ask before it touches the read.
   */
  holdForAsk(options: { anySpeech?: boolean; utteranceId?: string } = {}): { held: boolean; from?: "paused" | "playing"; sessionId?: string; word?: number } {
    if (this.askHeld) return { held: true, from: this.askHeld.from, sessionId: sessionIdOf(this.askHeld.parked.job) };
    // An ask parks only reads; short agent speech keeps its contract: the ask waits for it (FX-2).
    // "Previous read" (and an ask during its replay) holds whatever narration is on screen.
    const holdable = (job: PlaybackJob) => !job.completed && (options.anySpeech ? job.metadata !== undefined && (job.priority !== "critical" ||
      job.metadata.longRead !== undefined) : job.metadata?.longRead !== undefined) &&
      (options.utteranceId === undefined || job.wordTimeline.utteranceId === options.utteranceId);
    if (this.parked && holdable(this.parked.job)) {
      const parked = this.parked;
      this.parked = undefined;
      parked.job.onParkedChange?.(false);
      this.askHeld = { parked, from: "paused" };
      this.emitQueueSnapshot(); this.resolveIfIdle(); this.processNext();
      return { held: true, from: "paused", sessionId: sessionIdOf(parked.job), word: parked.wordSeek?.word ?? globalWord(parked.job, parked.job.pausedWordIndex ?? 0) };
    }
    if (this.captureAdmission) return { held: false };
    // Paused-ask stack (D1/D2): a resumed decode or a seek's slice can sit in the queue as a pending job of the read;
    // so can its chunk queued behind short agent speech that is playing now.
    const owner = [this.current?.job, this.restartAfterTermination ?? undefined, this.preparing?.job].find(job => job !== undefined);
    const job = owner && holdable(owner) ? owner : this.pending.find(holdable);
    if (!job) return { held: false };
    this.askHeld = undefined;
    if (job !== owner) {
      // Waiting behind another job: it holds no player, so it is parked where it waits, at the word it will start on.
      this.pending = this.pending.filter(candidate => candidate !== job);
      job.pausedWordIndex = job.metadata ? wordAtLocalOffset(job, job.metadata.localOffsetMs ?? 0).word_index : 0;
      this.park(job, job.metadata?.localOffsetMs ?? 0, "ask");
    } else {
      const result = this.pause({ id: job.id }, undefined, "ask");
      if (result.outcome !== "accept" || !this.askHeld) return { held: false };
    }
    // park()/pause() set askHeld; read it back without the narrowing from the reset above.
    const held = this.askHeld as { parked: ParkedPlayback; from: "paused" | "playing" } | undefined;
    if (!held) return { held: false };
    held.from = "playing";
    this.resolveIfIdle(); this.processNext();
    return { held: true, from: "playing", sessionId: sessionIdOf(job), word: globalWord(job, job.pausedWordIndex ?? 0) };
  }

  /** The read job an ask would park (playing, preparing, or queued behind other speech), if any. */
  onScreenRead(anySpeech = false): { id: string; sessionId: string } | undefined {
    const job = [this.current?.job, this.restartAfterTermination ?? undefined, this.preparing?.job, ...this.pending]
      .find(candidate => candidate && !candidate.completed && (anySpeech ? candidate.metadata !== undefined : candidate.metadata?.longRead !== undefined));
    return job ? { id: job.id, sessionId: sessionIdOf(job) } : undefined;
  }

  /** Lane B: "previous read" holds the narration on screen aside at its word, in its own slot. */
  holdForPrevious(): { held: boolean; word?: number } {
    if (this.previousHeld) return { held: false };
    const result = this.holdForAsk({ anySpeech: true });
    if (!result.held || !this.askHeld) return { held: false };
    this.previousHeld = this.askHeld.parked;
    this.askHeld = undefined;
    return { held: true, word: result.word };
  }

  isHeldForPrevious(): boolean { return this.previousHeld !== undefined; }

  previousHeldIdentity(): StateEvent["previous_read_hold"] {
    const job = this.previousHeld?.job;
    return job ? { playback_id: job.id, generation: job.lifecycle.generation, utterance_id: job.wordTimeline.utteranceId } : undefined;
  }

  /** The replay is over: the held read comes back paused at its word. */
  releasePreviousHold(fromPlaybackId?: string): SeekResult {
    const parked = this.previousHeld;
    if (!parked) return { outcome: "noop", reason: "nothing held" };
    this.previousHeld = undefined;
    return this.restoreHeld(parked, "paused", fromPlaybackId);
  }

  /** The held read was superseded by a new read: it ends without coming back. */
  dropPreviousHold(): void {
    const parked = this.previousHeld;
    if (parked) this.cancel({ id: parked.job.id }, undefined, "replaced");
  }

  /** Lane B: a speed change restarts the playing player at the word it is on, at the new rate. */
  applySpeed(rate: number): SeekResult {
    const active = this.current;
    if (!active || active.job.completed || !active.job.metadata) return { outcome: "accept", reason: "applies to the next player" };
    if (active.rate === rate) return { outcome: "noop", reason: "already at that speed" };
    const word = wordAtLocalOffset(active.job, playerClockMs(active));
    return this.seek(word.offset_ms);
  }

  onScreenText(): string | undefined {
    return (this.current?.job ?? this.preparing?.job ?? this.parked?.job)?.metadata?.text;
  }

  /** T1: the session of the narration on screen (the same job `onScreenText` reads). */
  onScreenSessionId(): string | undefined {
    const job = this.current?.job ?? this.preparing?.job ?? this.parked?.job;
    return job ? sessionIdOf(job) : undefined;
  }

  isHeldForAsk(id?: string): boolean {
    return this.askHeld !== undefined && (id === undefined || sessionIdOf(this.askHeld.parked.job) === id);
  }

  heldReadFrom(): "paused" | "playing" | undefined { return this.askHeld?.from; }
  heldUtteranceId(): string | undefined { return this.askHeld?.parked.job.wordTimeline.utteranceId; }
  heldJobIdentity(): { id: string; generation: () => number } | undefined {
    const job = this.askHeld?.parked.job;
    return job ? { id: job.id, generation: () => job.lifecycle.generation } : undefined;
  }

  /** Lane B: the ask ended. Put the read back where it was: playing from its word, or paused at it. */
  releaseAskHold(target: "paused" | "playing"): SeekResult {
    const held = this.askHeld;
    if (!held) return { outcome: "noop", reason: "nothing held" };
    this.askHeld = undefined;
    return this.restoreHeld(held.parked, target);
  }

  private restoreHeld(parked: ParkedPlayback, target: "paused" | "playing", fromPlaybackId?: string): SeekResult {
    if (parked.job.completed) return { outcome: "noop", reason: "held read ended" };
    if (this.parked) this.replaceParked();
    parked.owner = target === "playing" ? "ask" : "user";
    this.parked = parked;
    parked.job.onParkedChange?.(true);
    if (target === "playing") {
      const result = this.resume({});
      if (result.outcome === "accept") return result;
      parked.owner = "user";
    }
    this.endReadProcessing();
    if (fromPlaybackId && parked.job.metadata) {
      const job = parked.job, metadata = job.metadata!;
      const offset = (metadata.longRead?.chunk_start_ms ?? 0) + parked.offsetMs;
      broadcast({ ...this.presentation(job, metadata.durationMs, currentPlaybackSpeed(), metadata.readbackID),
        playback_offset_ms: offset, reanchor: "resync",
        previous_read_return: { from_playback_id: fromPlaybackId, offset_ms: offset, pause_owner: "user" } });
      job.wordTimeline.update(metadata.wordTimeline ? metadata.longRead?.chunk_index ?? 0 : 0, metadata.text,
        metadata.durationMs ?? 0, displayTokenBoundaries(metadata.text, metadata.wordBoundaries ?? []), metadata.alignedWords);
      for (const words of job.wordTimeline.snapshot()) broadcast(words);
    }
    this.broadcastPlaybackState(parked.job, "paused");
    this.emitQueueSnapshot();
    return { outcome: "accept", reason: "paused", offset_ms: (parked.job.metadata?.longRead?.chunk_start_ms ?? 0) + parked.offsetMs };
  }

  private refuseQueuedPlayback(job: PlaybackJob, error: unknown): void {
    if (this.replayPreparingJob === job) {
      this.replayPreparingJob = null;
    }
    broadcast({
      type: "error", source: "playback",
      message: error instanceof Error ? error.message : String(error),
      recoverable: true,
    });
    if (this.depth() === 0) {
      broadcastPlaybackIdleIfSpeakerClear();
    }
    this.emitQueueSnapshot();
    completeJob(job, buildPlaybackOutcome(job, "failed", "refused"));
    this.resolveIfIdle();
  }

  private processNext() {
    if (f5CaptureActive || this.current || this.preparing || this.terminating.size > 0) return;
    // Paused freezes promotion for the whole queue; held items keep their ordinary TTL.
    if (this.parked) {
      if (this.depth() === 0) { this.emitQueueSnapshot(); this.resolveIfIdle(); }
      return;
    }

    while (this.pending.length > 0) {
      const index = this.captureAdmission ? this.pending.findIndex(job => this.captureAdmission!.has(job.id) || this.isProcessingRead(job.wordTimeline.utteranceId)) : 0;
      if (index < 0) return;
      const handoff = this.handoff;
      if (handoff && !this.canContinueHandoff(handoff, this.pending[index])) return;
      if (this.orphanedWorkCount() > 0) return;
      const [next] = this.pending.splice(index, 1);
      if (next.expiresAt <= Date.now()) {
        completeJob(next, buildPlaybackOutcome(next, "skipped", "expired"));
        continue;
      }

      try {
        this.assertReadSpeakerClear(next.wordTimeline.utteranceId);
      } catch (err) {
        this.refuseQueuedPlayback(next, err);
        continue;
      }

      if (next.metadata?.localOffsetMs !== undefined && next.metadata.localOffsetMs >= (next.metadata.durationMs ?? Infinity)) {
        const outcome = this.ownsPausablePrompt(next)
          ? buildPlaybackOutcome(next, "failed", "player-error")
          : buildPlaybackOutcome(next, "completed");
        completeJob(next, outcome);
        if (this.depth() === 0) broadcastPlaybackIdleIfSpeakerClear(outcome.status === "completed" ? next.metadata.nextState : undefined);
        continue;
      }
      if (next.skipAmplitudeDecode) {
        this.preparing = { job: next, cancel: () => {} };
        this.startPreparedPlayback(next, undefined); return;
      }
      if (handoff) {
        // Playback can advance as soon as the audio is ready. A late envelope is optional.
        this.preparing = { job: next, cancel: () => {} };
        this.startPreparedPlayback(next, next.metadata?.amplitudeCache?.envelope);
        return;
      }
      if (!next.metadata) {
        this.preparing = { job: next, cancel: () => {} };
        this.emitQueueSnapshot();
        this.startPreparedPlayback(next, undefined);
        return;
      }
      const extraction = next.metadata?.preparedAmplitude ?? startPlaybackAmplitudeEnvelopeExtraction(next.audioFile);
      // Transfer this decode once; a cancelled preparation cannot serve Resume.
      next.metadata.preparedAmplitude = undefined;
      next.lifecycle.track(extraction.result);
      const preparation = { job: next, cancel: extraction.cancel };
      this.preparing = preparation;
      this.emitQueueSnapshot();
      void extraction.result.then(
        (playbackAmplitude) => {
          if (this.preparing === preparation) this.startPreparedPlayback(next, playbackAmplitude);
          else { this.emitQueueSnapshot(); this.resolveIfIdle(); this.processNext(); }
        },
      );
      return;
    }

    if (this.depth() === 0) {
      this.emitQueueSnapshot();
      this.resolveIfIdle();
    }
  }

  private startPreparedPlayback(
    next: PlaybackJob,
    playbackAmplitude: PlaybackAmplitudeEnvelope | undefined,
  ) {
    if (this.preparing?.job !== next) return;
    if (this.handoff && !next.metadata?.readPlayer?.supportsRate(currentPlaybackSpeed())) {
      const preparation = this.preparing;
      const start = () => { if (this.preparing === preparation) this.startPreparedPlayback(next, playbackAmplitude); };
      void this.handoff.proc.exited.then(start, start);
      return;
    }
    this.preparing = null;
    if (this.replayPreparingJob === next) {
      this.replayPreparingJob = null;
    }
    if (next.completed) {
      this.processNext();
      return;
    }
    // TTL bounds pending queue staleness. Once a still-valid job becomes the
    // owned preparation, decoder time must not silently consume that promise;
    // timeout/failure starts playback with the explicit unavailable envelope.

    try {
      this.assertReadSpeakerClear(next.wordTimeline.utteranceId);
    } catch (err) {
      this.refuseQueuedPlayback(next, err);
      this.processNext();
      return;
    }
    if (next.metadata?.clipMarker) {
      broadcast({
        type: "clip_marker",
        marker_id: next.metadata.clipMarker.id,
        label: next.metadata.clipMarker.label,
        source: next.metadata.clipMarker.source ?? "tts",
        status: "marked",
      });
    }
    const expectedDurationMs = next.metadata?.durationMs;
    const durationMs = expectedDurationMs && Number.isFinite(expectedDurationMs) && expectedDurationMs > 0
      ? expectedDurationMs : probeAudioDurationMs(next.audioFile, 1_000);
    try {
      this.assertReadSpeakerClear(next.wordTimeline.utteranceId);
    } catch (err) {
      this.refuseQueuedPlayback(next, err);
      this.processNext();
      return;
    }
    if (playbackAmplitude) {
      next.decodedAmplitude = playbackAmplitude;
      if (next.metadata?.amplitudeCache) next.metadata.amplitudeCache.envelope = playbackAmplitude;
    }
    // Every replacement player starts its envelope at its own local offset, including Seek/Replay.
    next.playbackAmplitude = envelopeFromOffset(
      playbackAmplitude ?? next.metadata?.amplitudeCache?.envelope ?? next.decodedAmplitude,
      next.metadata?.localOffsetMs ?? 0,
    );
    const rate = currentPlaybackSpeed();
    let proc: ActivePlayback["proc"];
    let clip: NativeReadClip | undefined;
    let tempoStarted: Promise<boolean> | undefined;
    let owner: ActivePlayback | undefined;
    try {
      const file = next.sliceFile ?? next.audioFile;
      const readPlayer = next.metadata?.readPlayer;
      if (readPlayer?.supportsRate(rate)) {
        const successor = next.metadata?.readySuccessorAudio?.();
        if (successor) readPlayer.prepare(successor, rate);
        clip = readPlayer.start(file, rate);
      }
      if (clip) proc = clip;
      else {
        // w11: a scaled SoX player decodes its input first; it starts only if this job still owns playback.
        const player = startFilePlayer(file, rate, () => this.tempoStartEligible(owner));
        proc = player.proc;
        tempoStarted = player.started;
      }
    } catch {
      if (this.depth() === 0) {
        broadcastPlaybackIdleIfSpeakerClear();
      }
      this.emitQueueSnapshot();
      completeJob(
        next,
        buildPlaybackOutcome(next, "failed", "player-error"),
      );
      this.resolveIfIdle();
      this.processNext();
      return;
    }

    next.lifecycle.track(proc.exited);
    const active: ActivePlayback = { job: next, proc, rate };
    this.current = active;
    owner = active;
    {
      // Lane B: the session ledger learns of every player first, before any completion observer runs.
      const sessionId = sessionIdOf(next);
      const isPrompt = this.captureAdmission?.has(next.id) === true;
      const local = next.metadata ? wordAtLocalOffset(next, next.metadata.localOffsetMs ?? 0).word_index : 0;
      ledgerPlayerStarted(sessionId, next.metadata?.longRead ? "read" : "speak", globalWord(next, local), sessionWordCount(next), isPrompt,
        (next.metadata?.longRead?.chunk_start_ms ?? 0) + (next.metadata?.localOffsetMs ?? 0));
      const exited = () => { if (!active.transferred) ledgerPlayerExited(sessionId, isPrompt); };
      void proc.exited.then(exited, exited);
      if (clip && !isPrompt) {
        void clip.rendered.then(async rendered => {
          if (!rendered || !(await clip.audible) || this.current !== active || this.handoff ||
              this.pending.length || next.resuming || this.seekPreparation || !next.metadata?.readySuccessorAudio?.()) return;
          active.transferred = true;
          this.handoff = active;
          ledgerPlayerExited(sessionId);
          this.finish(next, proc, "completed");
          if (this.handoff === active) {
            this.armWatchdog(active, PLAYER_WATCHDOG_MARGIN_MS, "did not drain after rendering its last frame");
          }
          void proc.exited.then(() => this.finishHandoff(active), () => this.finishHandoff(active));
        });
      }
    }
    this.armPlayerWatchdog(active, durationMs);
    if (clip) {
      this.emitQueueSnapshot();
      void clip.audible.then(started => { if (started && this.current === active) this.announcePlayback(active, durationMs, started); });
    } else if (tempoStarted) {
      // The clock starts when SoX does, after its input is decoded.
      this.emitQueueSnapshot();
      void tempoStarted.then(started => { if (started && this.current === active) this.announcePlayback(active, durationMs); });
    } else this.announcePlayback(active, durationMs);
    proc.exited
      .then((exitCode) => {
        if (clip && exitCode === NATIVE_READ_ROUTE_CHANGED && this.current === active && next.metadata) {
          next.metadata.readPlayer?.useRouteFallback();
          const duration = next.metadata.durationMs ?? Infinity;
          const clockOffset = Math.min(duration, Math.max(0, playerClockMs(active)));
          active.routeChangeOffsetMs = clockOffset;
          clearTimeout(active.watchdog);
          if (this.seekPreparation?.job === next) return;
          // The wall clock kept advancing between audio stopping and the helper being reaped.
          const offset = Math.max(0, wordAtLocalOffset(next, clockOffset, true).offset_ms);
          active.routeChangeOffsetMs = offset;
          console.warn(`[tts] Native read route recovery: clock_offset_ms=${Math.round(clockOffset)} resume_offset_ms=${offset}`);
          if (this.seek(offset).outcome === "accept") return;
        }
        const status = exitCode === 0 ? "completed"
          : clip && exitCode === NATIVE_READ_CLIP_FAILED && next.metadata?.longRead ? "skipped" : "failed";
        this.finish(next, proc, status);
      })
      .catch(() => {
        this.finish(next, proc, "failed");
      });
  }

  private announcePlayback(active: ActivePlayback, durationMs: number | null, native?: NativeReadStart): void {
    const { job: next, rate } = active;
    const localOffset = next.metadata?.localOffsetMs ?? 0;
    const startedAt = native?.epochMs ?? Date.now();
    active.startedAt = startedAt - localOffset / rate;
    if (native && next.metadata) {
      const chunkStart = next.metadata.longRead?.chunk_start_ms ?? 0;
      active.nativeClockOriginMs = native.uptimeMs - (chunkStart + localOffset) / rate;
      // Keep seek geometry in the original file's coordinates. A whole buffer
      // provides a decoded estimate, including padding and tempo, for this chunk.
      if (!localOffset && next.metadata.amplitudeCache) {
        next.metadata.amplitudeCache.speech = native.speech && {
          durationMs: native.durationMs * rate,
          startMs: native.speech.startMs * rate,
          endMs: native.speech.endMs * rate,
        };
      }
    }
    // A history Replay carries no metadata duration. The probed file length becomes the job's own,
    // so current seeks, the retained readback and the advertised scrubber all share one truth.
    if (next.metadata && !(next.metadata.durationMs! > 0) && durationMs && durationMs > 0) next.metadata.durationMs = durationMs;
    const readbackID = next.metadata?.retainedReplay ? next.metadata.readbackID
      : next.metadata ? retainedReadback.remember(next.audioFile, next.metadata, next.id) : undefined;
    if (next.metadata) {
      next.metadata.readbackID = readbackID;
      const edge = this.presentation(next, durationMs ?? undefined, rate, readbackID);
      edge.playback_clock_origin_uptime_ms = active.nativeClockOriginMs;
      next.reanchor = undefined;
      next.lastSpeakingEdge = edge as unknown as Record<string, unknown>;
      noteHeardNarration(next);
      broadcast(edge);
      const words = next.wordTimeline.update(next.metadata.wordTimeline ? next.metadata.longRead?.chunk_index ?? 0 : 0, next.metadata.text, durationMs ?? 0,
        displayTokenBoundaries(next.metadata.text, next.metadata.wordBoundaries ?? []), next.metadata.alignedWords);
      next.lastSpeechWords = words as unknown as Record<string, unknown>;
      broadcast(words);
      if (next.metadata.wordBoundaries?.length) {
        broadcast({ type: "subtitle", words: next.metadata.wordBoundaries });
      }
      if (next.metadata.alignedWords?.length) {
        broadcast({ type: "subtitle", words: [], aligned_words: next.metadata.alignedWords,
          ...(durationMs ? { duration_ms: durationMs } : {}) });
      }
    }
    if (next.resuming) { next.resuming = false; this.broadcastPlaybackState(next, "resumed"); }
    try { next.metadata?.speechArchive?.playerStarted(); }
    catch { console.error("[speech] player-start archive write failed"); }
    next.metadata?.onStarted?.(startedAt);
    // Live lookahead already measured this chunk. A retained replay still
    // refreshes alignment against the retained full file after showing its snapshot.
    if (this.current === active && next.metadata?.cloneProjection && durationMs &&
        (!next.metadata.alignedWords?.length || next.metadata.retainedReplay)) {
      this.startOwnedCloneTiming(active, { ...next.metadata.cloneProjection,
        audioPath: next.audioFile, durationMs, requestId: next.id,
        chunkId: [next.metadata.prosodyIdentity, next.metadata.longRead?.chunk_index ?? 0].filter(value => value !== undefined).join(":"),
      }, aligned_words => {
        // A seek restarts this job, and an idle word click replays the retained snapshot;
        // both re-broadcast what was measured here at their start.
        next.metadata!.alignedWords = aligned_words;
        broadcast(next.wordTimeline.update(next.metadata!.wordTimeline ? next.metadata!.longRead?.chunk_index ?? 0 : 0, next.metadata!.text, durationMs,
          displayTokenBoundaries(next.metadata!.text, next.metadata!.wordBoundaries ?? []), aligned_words));
        if (readbackID) retainedReadback.rememberAlignedWords(readbackID, next.metadata!.longRead?.chunk_index ?? 0, aligned_words);
        broadcast({ type: "subtitle", words: [], aligned_words, duration_ms: durationMs });
        next.metadata!.onAlignedWords?.(aligned_words);
      });
    }
    this.prepareSuccessorTiming(active);
    this.startProgressTimer();
    this.emitQueueSnapshot();
  }

  private startOwnedCloneTiming(
    active: ActivePlayback,
    input: Parameters<typeof startCloneTiming>[0],
    publish: (words: AlignedWordBoundary[]) => void,
  ): void {
    const { job } = active;
    const generation = job.lifecycle.generation;
    const requestedAt = Date.now();
    const isCurrent = () => this.current === active && !job.completed && job.lifecycle.generation === generation;
    const timing = startCloneTiming(input, isCurrent, words => {
      if (!isCurrent()) return;
      publish(words);
      if (job.metadata?.longRead) {
        const sinceStartMs = Math.round((playerClockMs(active) - (job.metadata.localOffsetMs ?? 0)) / active.rate);
        console.error(`[tts] clone_timing chunk=${input.chunkId} lookahead=${input.timeBudgetMs !== undefined} ` +
          `elapsed_ms=${Date.now() - requestedAt} since_player_start_ms=${sinceStartMs}`);
      }
    });
    active.timing = timing;
    const { childReaped } = timing;
    job.alignments.add(childReaped); this.alignments.add(childReaped);
    const forgetAlignment = () => {
      job.alignments.delete(childReaped); this.alignments.delete(childReaped);
      this.resolveIfIdle(); broadcastPlaybackIdleIfSpeakerClear();
    };
    void childReaped.then(forgetAlignment, forgetAlignment);
    const timingSettled = () => {
      if (active.timing !== timing) return;
      active.timing = undefined;
      this.prepareSuccessorTiming(active);
    };
    void timing.cleanupDone.then(timingSettled, timingSettled);
  }

  private prepareSuccessorTiming(active: ActivePlayback): void {
    if (this.current !== active || active.job.completed || active.nativeClockOriginMs === undefined ||
        active.timing || active.successorTimingAttempted) return;
    const successor = active.job.metadata?.readySuccessorTiming?.();
    if (!successor) return;
    const timeBudgetMs = ((active.job.metadata?.durationMs ?? 0) - playerClockMs(active)) / active.rate;
    if (timeBudgetMs <= 0) return;
    active.successorTimingAttempted = true;
    // The predecessor owns admission and reaping. A seam never awaits lookahead.
    // Completions only cache the successor's rows, so they cannot replace the playing subtitle.
    this.startOwnedCloneTiming(active, { ...successor.input, requestId: active.job.id, timeBudgetMs }, successor.store);
  }

  /** Shared geometry for a real player start and an explicitly paused held-read return. */
  private presentation(next: PlaybackJob, durationMs: number | undefined, rate: number, readbackID?: string): StateEvent {
    const metadata = next.metadata!;
    const utteranceMs = metadata.getUtteranceDurationMs?.() ?? metadata.utteranceDurationMs ?? metadata.durationMs;
    const chunkStart = metadata.longRead?.chunk_start_ms ?? 0;
    const wireStart = Math.round(chunkStart);
    return {
        type: "state",
        state: "speaking",
        ...(this.captureAdmission?.has(next.id) && isReadHeldForAsk() ? { preserves_paused_read: true } : {}),
        ...(metadata.previousReadHold ? { previous_read_hold: metadata.previousReadHold } : {}),
        utteranceId: next.wordTimeline.utteranceId,
        text: metadata.text,
        ...(metadata.display ? { display: metadata.display } : {}),
        voice: metadata.voice,
        readback_id: readbackID,
        ...(readbackID ? { readback_duration_ms: retainedReadback.seekableMs(readbackID) } : {}),
        ...metadata.speechIdentity,
        playback_id: next.id,
        generation: next.lifecycle.generation,
      // VoiceBar reads the start as an Int. Round the edge and heartbeat from
      // the same sample-accurate source so an ordinary seam cannot reset the clock.
      ...(metadata.longRead ? { long_read: { ...metadata.longRead, chunk_start_ms: wireStart } } : {}),
      ...(metadata.playbackOffsetMs !== undefined ? { playback_offset_ms: Math.round(metadata.playbackOffsetMs) } : {}),
        ...(utteranceMs !== undefined ? { duration_ms: utteranceMs } : {}),
        // T1: where this player's audio ends, from chunk_start_ms; the client clock never runs past it.
      ...(durationMs && durationMs > 0 ? { chunk_duration_ms: Math.round(chunkStart + durationMs) - wireStart } : {}),
        // Lane B: the client clock runs at this speed (audio ms per wall ms).
        ...(rate !== 1 ? { playback_rate: rate } : {}),
        narration_source: narrationSource().id,
        // Lane B (QA 11:47 k03-21/k07-29/k04-63): a client clock may move backwards only on a real re-anchor.
        ...(next.reanchor ? { reanchor: next.reanchor } : {}),
        playback_amplitude: next.playbackAmplitude,
        initial_timing: initialPlaybackTiming(metadata.text, durationMs ?? undefined, metadata.wordBoundaries, metadata.alignedWords,
          metadata.amplitudeCache?.speech),
    };
  }

  private finish(job: PlaybackJob, proc: ActivePlayback["proc"], status: "completed" | "skipped" | "failed") {
    if (this.current?.proc !== proc || this.current.job !== job) return;
    this.current.timing?.cancel();
    clearTimeout(this.current.watchdog);
    const { audioWallMs, spawnedAt } = this.current;
    const overrunMs = audioWallMs !== undefined && spawnedAt !== undefined ? Date.now() - spawnedAt - audioWallMs : 0;
    if (overrunMs > PLAYER_OVERRUN_WARN_MS) {
      console.warn(`[voicelayer] Playback overrun: ${job.id} generation ${job.lifecycle.generation} exited ${Math.round(overrunMs)}ms after its ${Math.round(audioWallMs!)}ms of audio (host load?)`);
    }
    if (this.seekPreparation?.job === job) this.cancelSeekPreparation();
    const elapsedMs = playerClockMs(this.current);
    this.stopProgressTimer();
    this.current = null;
    const longRead = job.metadata?.longRead;
    const finalChunk = !longRead || longRead.chunk_index === longRead.chunk_count - 1;
    if (status === "failed" || (status === "skipped" && finalChunk)) ledgerStopped(sessionIdOf(job));
    else if (status === "completed" && finalChunk) ledgerEnded(sessionIdOf(job));
    if (this.depth() === 0) {
      broadcastPlaybackIdleIfSpeakerClear(
        status === "completed" ? job.metadata?.nextState : undefined,
      );
    }
    this.emitQueueSnapshot();
    this.resolveIfIdle();
    this.processNext();
    completeJob(
      job,
      buildPlaybackOutcome(job, status, status === "completed" ? undefined : "player-error", elapsedMs),
    );
  }

  private canContinueHandoff(active: ActivePlayback, candidate: PlaybackJob): boolean {
    const previous = active.job.metadata;
    const following = candidate.metadata;
    return !active.watchdogTimedOut && active.rate === currentPlaybackSpeed() &&
      previous?.longRead !== undefined && following?.longRead !== undefined &&
      !following.isSeek &&
      following.readPlayer === previous.readPlayer && following.longRead.id === previous.longRead.id &&
      following.longRead.chunk_index === previous.longRead.chunk_index + 1;
  }

  private finishHandoff(active: ActivePlayback): void {
    if (this.handoff !== active) return;
    clearTimeout(active.watchdog);
    this.handoff = undefined;
    this.emitQueueSnapshot();
    this.resolveIfIdle();
    this.processNext();
  }

  private stopHandoff(): boolean {
    const active = this.handoff;
    if (!active || this.current?.proc.pid === active.proc.pid) return false;
    this.handoff = undefined;
    this.terminate(active);
    return true;
  }

  private bargeIn(job: PlaybackJob) {
    const owner = this.current?.job ?? this.preparing?.job ?? this.restartAfterTermination;
    // Insert first so cancelling preparation cannot promote unrelated pending speech.
    this.insert(job);
    if (owner) this.cancel({ id: owner.id }, undefined, "barge-in");
    this.stopProgressTimer();
    this.emitQueueSnapshot();
    this.processNext();
  }

  private collapseBurstyLowPriority(job: PlaybackJob) {
    if (job.priority !== "low" && job.priority !== "background") return;

    this.pending = this.pending.filter((queued) => {
      const sameCollapseKey =
        (queued.metadata?.collapseKey ?? null) ===
        (job.metadata?.collapseKey ?? null);
      const isCollapsible =
        sameCollapseKey &&
        (queued.priority === job.priority || queued.priority === "background");
      if (isCollapsible) {
        completeJob(
          queued,
          buildPlaybackOutcome(queued, "skipped", "collapsed"),
        );
        return false;
      }
      return true;
    });
  }

  private insert(job: PlaybackJob) {
    const index = this.pending.findIndex((queued) => {
      return PRIORITY_ORDER[job.priority] < PRIORITY_ORDER[queued.priority];
    });
    if (index === -1) {
      this.pending.push(job);
    } else {
      this.pending.splice(index, 0, job);
    }
  }

  private emitQueueSnapshot() {
    const items: QueueItemSnapshot[] = [];
    const parked = this.parked;
    if (parked) {
      const duration = parked.job.metadata?.durationMs ?? 0;
      items.push({ text: parked.job.metadata?.text ?? "", voice: parked.job.metadata?.voice ?? "", priority: parked.job.priority,
        is_current: true, progress: duration > 0 ? Math.min(1, parked.offsetMs / duration) : 0 });
    }

    for (const active of this.terminating.values()) {
      if (active.job === parked?.job || (active.job.resuming && this.pending.includes(active.job))) continue;
      items.push({
        text: active.job.metadata?.text ?? "",
        voice: active.job.metadata?.voice ?? "",
        priority: active.job.priority,
        is_current: true,
        progress: this.playbackProgress(active),
      });
    }

    if (this.current) {
      items.push({
        text: this.current.job.metadata?.text ?? "",
        voice: this.current.job.metadata?.voice ?? "",
        priority: this.current.job.priority,
        is_current: true,
        progress: this.playbackProgress(this.current),
      });
    }

    if (this.preparing) {
      items.push({
        text: this.preparing.job.metadata?.text ?? "",
        voice: this.preparing.job.metadata?.voice ?? "",
        priority: this.preparing.job.priority,
        is_current: true,
        progress: 0,
      });
    }

    for (const job of this.pending) {
      items.push({
        text: job.metadata?.text ?? "",
        voice: job.metadata?.voice ?? "",
        priority: job.priority,
        // Resume owns the current slot even while its old player is exiting.
        is_current: job.resuming === true,
        progress: 0,
      });
    }

    broadcast({ type: "queue", depth: this.depth() - (this.handoff ? 1 : 0) + (parked ? 1 : 0), items });
  }

  private evictExpired() {
    const now = Date.now();
    this.pending = this.pending.filter((job) => {
      if (job.expiresAt <= now) {
        completeJob(job, buildPlaybackOutcome(job, "skipped", "expired"));
        return false;
      }
      return true;
    });
  }

  private resolveIfIdle() {
    if (this.depth() !== 0) return;
    for (const resolve of this.drainWaiters) {
      resolve();
    }
    this.drainWaiters.clear();
  }

  private depth() {
    return (
      this.pending.length +
      (this.preparing ? 1 : 0) +
      (this.current ? 1 : 0) +
      (this.handoff ? 1 : 0) +
      this.terminating.size + this.orphanedWorkCount()
    );
  }

  private orphanedWorkCount(): number {
    const admitted = new Set([...this.pending, this.current?.job, this.preparing?.job, this.handoff?.job,
      ...[...this.terminating.values()].map(active => active.job)]);
    return [...this.jobs.values()].filter(job => job.completed && job.lifecycle.hasWork && !admitted.has(job)).length;
  }

  getAudioDepth() { return this.depth(); }

  getDepthForHealth() {
    return this.depth() || this.alignments.size;
  }

  private startProgressTimer() {
    this.stopProgressTimer();
    let lastPosition = 0;
    this.progressTimer = setInterval(() => {
      if (!this.current) return;
      this.prepareSuccessorTiming(this.current);
      // Lane B: the authoritative position, about 4 times a second, whatever edges the client saw.
      if (Date.now() - lastPosition >= POSITION_HEARTBEAT_MS) { lastPosition = Date.now(); this.broadcastPosition(this.current); }
      if ((this.current.job.metadata?.durationMs ?? 0) <= 0) return;
      this.emitQueueSnapshot();
    }, 100);
  }

  /**
   * Lane B (QA 11:47: "Reading" frozen at 0:09 for 10-18 s, then Pause jumped to 0:43): the client clock was
   * clamped to the bounds of a chunk whose speaking edge it last applied. The daemon's player is the truth, so it
   * says where the audio is (read-global), which player holds it and that player's bounds, several times a second.
   */
  private broadcastPosition(active: ActivePlayback): void {
    const job = active.job;
    const metadata = job.metadata;
    if (!metadata || job.completed) return;
    const chunkStart = metadata.longRead?.chunk_start_ms ?? 0;
    const chunkDuration = metadata.durationMs && metadata.durationMs > 0 ? metadata.durationMs : undefined;
    const local = Math.max(0, Math.min(playerClockMs(active), chunkDuration ?? Infinity));
    const total = metadata.getUtteranceDurationMs?.() ?? metadata.utteranceDurationMs ?? metadata.durationMs;
    const wireStart = Math.round(chunkStart);
    const word = globalWord(job, wordAtLocalOffset(job, local).word_index);
    ledgerWord(sessionIdOf(job), word);
    broadcast({ type: "playback_position", playback_id: job.id, generation: job.lifecycle.generation,
      utterance_id: job.wordTimeline.utteranceId, offset_ms: Math.round(chunkStart + local), chunk_start_ms: wireStart,
      playback_clock_origin_uptime_ms: active.nativeClockOriginMs,
      ...(chunkDuration !== undefined ? { chunk_duration_ms: Math.round(chunkStart + chunkDuration) - wireStart } : {}),
      ...(total !== undefined ? { duration_ms: total } : {}),
      ...(active.rate !== 1 ? { playback_rate: active.rate } : {}), word_index: word });
  }

  /** Lane B (S-01): re-send what is playing now (its speaking edge at the live position, and its word table). */
  resyncCurrent(): SeekResult {
    const active = this.current;
    const job = active?.job;
    if (!active || !job || job.completed || !job.lastSpeakingEdge) return { outcome: "noop", reason: "nothing playing" };
    const chunkStart = job.metadata?.longRead?.chunk_start_ms ?? 0;
    const offset = Math.round(chunkStart + Math.max(0, Math.min(playerClockMs(active), job.metadata?.durationMs ?? Infinity)));
    broadcast({ ...job.lastSpeakingEdge, generation: job.lifecycle.generation, playback_offset_ms: offset,
      reanchor: "resync" } as unknown as StateEvent);
    if (job.lastSpeechWords) broadcast(job.lastSpeechWords as unknown as Parameters<typeof broadcast>[0]);
    // A client that still shows this read paused learns it plays.
    this.broadcastPlaybackState(job, "resumed");
    this.broadcastPosition(active);
    return { outcome: "accept", offset_ms: offset };
  }

  private stopProgressTimer() {
    if (!this.progressTimer) return;
    clearInterval(this.progressTimer);
    this.progressTimer = null;
  }

  private playbackProgress(active: ActivePlayback): number {
    const durationMs = active.job.metadata?.durationMs ?? 0;
    if (durationMs <= 0) return 0;
    const elapsedMs = playerClockMs(active);
    return Math.max(0, Math.min(1, elapsedMs / durationMs));
  }

  /** Each player is armed once at its own spawn, for its own offset and rate: a seek, Replay, Resume or speed change
   * spawns a new player with a fresh budget, and terminating one re-arms it for SIGTERM escalation. */
  private armPlayerWatchdog(active: ActivePlayback, durationMs: number | null): void {
    if (!durationMs || !Number.isFinite(durationMs) || durationMs <= 0) return;
    // Wall time to the end is the remaining audio divided by the speed (0.75× takes longer).
    const remainingMs = Math.max(0, durationMs - (active.job.metadata?.localOffsetMs ?? 0)) / active.rate;
    active.audioWallMs = remainingMs;
    active.spawnedAt = Date.now();
    const budgetMs = remainingMs * PLAYER_WATCHDOG_AUDIO_FACTOR + PLAYER_WATCHDOG_MARGIN_MS;
    this.armWatchdog(active, budgetMs, `outlived its ${Math.round(remainingMs)}ms of audio by ${Math.round(budgetMs - remainingMs)}ms`);
  }

  private armWatchdog(active: ActivePlayback, budgetMs: number, reason: string): void {
    clearTimeout(active.watchdog);
    active.watchdog = undefined;
    // Node/Bun overflow very long timers to 1 ms; never turn that into an early kill.
    if (!Number.isFinite(budgetMs) || budgetMs > 2_147_483_647) return;
    const owns = () => !active.watchdogTimedOut && (this.current === active || this.handoff === active || this.terminating.get(active.proc.pid) === active);
    active.watchdog = setTimeout(() => {
      if (!owns()) return;
      // A player that exited while the daemon was busy has an exit event still queued behind this timer.
      // Give the loop one more turn to deliver it (finish/finishTermination clear this timer) before killing.
      active.watchdog = setTimeout(() => this.watchdogExpired(active, reason, owns), PLAYER_WATCHDOG_CONFIRM_MS);
    }, budgetMs);
  }

  private watchdogExpired(active: ActivePlayback, reason: string, owns: () => boolean): void {
    if (!owns()) return;
    const generation = active.job.lifecycle.generation;
    active.watchdogTimedOut = true;
    if (this.current === active) {
      if (this.seekPreparation?.job === active.job) this.cancelSeekPreparation();
      this.current = null;
      this.stopProgressTimer();
      this.terminate(active, "SIGKILL");
      completeJob(active.job, buildPlaybackOutcome(active.job, "failed", "player-error", playerClockMs(active)));
    } else {
      // A cancelled/replayed player can ignore SIGTERM. Keep its reap fence held.
      try { active.proc.kill("SIGKILL"); } catch {}
    }
    // A seek decoder can outlive the player; only the terminal work barrier
    // proves quiet. A continuing Replay retains its normal completion edge.
    if (active.job.completed) void active.job.lifecycle.playerExited.then(
      () => broadcastPlaybackIdleIfSpeakerClear(), () => {},
    );
    const message = `Playback watchdog: ${active.job.id} generation ${generation} ${reason}; forcing SIGKILL`;
    console.warn(`[voicelayer] ${message}`);
    broadcast({ type: "error", source: "playback", message, recoverable: true });
    this.emitQueueSnapshot();
    this.resolveIfIdle();
    this.processNext();
  }

  private terminate(active: ActivePlayback, signal: "SIGTERM" | "SIGKILL" = "SIGTERM"): void {
    active.timing?.cancel();
    const pid = active.proc.pid;
    this.terminating.set(pid, active);
    // A stopped player has no audio left: its old playing budget no longer applies, only SIGTERM escalation.
    if (signal === "SIGTERM" && !active.watchdogTimedOut) {
      this.armWatchdog(active, PLAYER_TERM_ESCALATION_MS, `ignored SIGTERM for ${PLAYER_TERM_ESCALATION_MS}ms`);
    }
    try {
      active.proc.kill(signal);
    } catch {}
    void active.proc.exited.then(
      () => this.finishTermination(pid, active),
      () => this.finishTermination(pid, active),
    );
  }

  private finishTermination(pid: number, active: ActivePlayback): void {
    if (this.terminating.get(pid) !== active) return;
    clearTimeout(active.watchdog);
    this.terminating.delete(pid);
    if (this.restartAfterTermination === active.job && !active.job.completed) {
      this.restartAfterTermination = null;
      this.replayPreparingJob = active.job;
      active.job.enqueuedAt = Date.now();
      active.job.expiresAt = Date.now() + ttlForPriority(active.job.priority);
      this.pending.unshift(active.job);
    }
    this.emitQueueSnapshot();
    this.resolveIfIdle();
    this.processNext();
  }

  private normalizedPlaybackElapsed(value?: number): number | undefined {
    if (value === undefined || !Number.isFinite(value)) return undefined;
    return Math.max(0, Math.round(value));
  }
}

const playbackQueueManager = new PlaybackQueueManager();
// Standard speech has no queue job until synthesis finishes. Keep its operation
// identity alive across every preparation await so global Stop can invalidate it.
const speechPreparations = new Set<AbortController>();
const preparationArchives = new Map<AbortController, LiveSpeechArchive>();
const speechPreparationSettlements = new Set<Promise<void>>();

/** Only an owned global Stop creates this reason; generic AbortErrors remain failures. */
export class SpeechPreparationStoppedError extends Error {
  constructor() { super("Stopped by the user before playback."); this.name = "SpeechPreparationStoppedError"; }
}

export function hasPendingSpeechPreparation(): boolean {
  return speechPreparations.size > 0;
}

/** Claim a quiet queue synchronously; a race refuses Ask instead of overlapping capture. */
export function reserveCaptureAdmission(): CaptureAdmission | undefined {
  if (getPlaybackQueueDepth() > 0) return;
  return playbackQueueManager.reserveCaptureAdmission();
}

export function releaseAskReadSuccessor(): void { playbackQueueManager.releaseReadSuccessor(); }

export function isAskReadProcessing(): boolean { return playbackQueueManager.hasProcessingRead(); }

export function isCaptureAdmissionReserved(): boolean {
  return playbackQueueManager.hasCaptureAdmission();
}

/** Play an audio file, queued after any currently playing audio. */
export const playAudioNonBlocking = (...args: Parameters<typeof playAudioNonBlockingAdmitted>): ReturnType<typeof playAudioNonBlockingAdmitted> =>
  withVoiceAdmission(() => playAudioNonBlockingAdmitted(...args));
function playAudioNonBlockingAdmitted(
  audioFile: string,
  metadata?: PlaybackMetadata,
): QueuedPlaybackHandle {
  // A start-paused admission holds no player, exactly like a P16 park; Play re-checks the speaker.
  if (!metadata?.startPaused) playbackQueueManager.assertReadSpeakerClear(metadata?.wordTimeline?.utteranceId);
  const handle = playbackQueueManager.enqueue(audioFile, metadata);
  holdVoiceAdmission(handle.playerExited.finally(() => settleSpeechArchivesForUpdate(metadata?.speechArchive)));
  return handle;
}

const PLAYBACK_WAIT_TIMEOUT_MS = 35_000;

/**
 * Wait for all queued playback to finish. Resolves immediately if queue is empty.
 *
 * AIDEV-NOTE: Name kept as `awaitCurrentPlayback` for backward compat (handlers.ts
 * imports it). Semantically it now awaits the full queue, not just the current proc.
 * P0-2 fix — voice_ask uses this to ensure all pending audio finishes before
 * starting recording. Previously only awaited currentPlayback.proc.exited, which
 * returned immediately if the queue hadn't started processing.
 * Rejects after 35 seconds without releasing pending playback/cleanup ownership.
 */
export async function awaitCurrentPlayback(options: { forCaptureAdmission?: boolean } = {}): Promise<void> {
  // Snapshot generation ownership before yielding, including already-aborted cleanup.
  const generations = [...cancelledLongReadTeardowns, ...(options.forCaptureAdmission ? [] : speechPreparationSettlements)];
  // A read an ask or "previous read" holds, or a paused read a capture borrows the speaker from, never ends by itself.
  if (activeLongRead && !holdsLongRead(activeLongRead) && !(options.forCaptureAdmission && isPlaybackPaused())) generations.push(activeLongRead.done);
  // Capture the queue now; later unrelated speech must not join this acknowledgement.
  const queueDrained = options.forCaptureAdmission ? undefined : playbackQueueManager.awaitDrained();
  const settled = async () => {
    if (options.forCaptureAdmission) {
      await Promise.all(generations);
      await playbackQueueManager.awaitDrained();
    } else {
      // Each captured short-speech settlement includes its own eventual player.
      await Promise.all([...generations, queueDrained]);
    }
  };
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      settled(),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          const message = `Playback wait timed out after ${PLAYBACK_WAIT_TIMEOUT_MS}ms`;
          console.warn(`[voicelayer] ${message}; refusing to advance while playback or cleanup remains pending`);
          reject(new Error(message));
        }, PLAYBACK_WAIT_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

export function getPlaybackQueueDepth(): number {
  // A parked chunk holds no player or lease, so its read does not count as playing.
  return (playbackQueueManager.getDepthForHealth() + cancelledLongReadTeardowns.size) ||
    (activeLongRead && !activeLongRead.controller.signal.aborted && !playbackQueueManager.isPaused(activeLongRead.id) &&
      !holdsLongRead(activeLongRead) && activeLongRead.pendingChunk?.phase !== "paused" ? 1 : 0);
}

/** CLICK2: the live read Pause parked before its first chunk existed (no queue job yet). */
function preparationParkedRead(): OwnedLongRead | undefined {
  const read = activeLongRead;
  return read?.pendingChunk?.phase === "paused" && !read.controller.signal.aborted ? read : undefined;
}

export function isPlaybackPaused(): boolean {
  return playbackQueueManager.isPaused() || preparationParkedRead() !== undefined;
}

/** CLICK2 telemetry: actual phase and owning generation. Never text, selections or queue items. */
export function playbackTelemetrySnapshot(): CommandTelemetrySnapshot {
  const queued = playbackQueueManager.telemetrySnapshot();
  if (queued) return queued;
  const read = activeLongRead;
  if (!read || read.controller.signal.aborted) return { phase: "none", generation: null };
  return { phase: read.pendingChunk?.phase === "paused" ? "paused" : "preparing",
    generation: read.pendingChunk?.phase === "paused" && read.pendingChunk.info.chunk_index > 0 ? read.pendingChunk.identity.generation : null };
}
setCommandTelemetrySnapshot(playbackTelemetrySnapshot);
setPreviousReadProbe(() => hasPreviousRead());

/** T1 (QA 2026-11-08 S2-F9): a stale Pause/Resume names the player that IS current (the playback_id +
 * generation pair; generation restarts at 1 for every new player), the logical read it belongs to (utterance_id,
 * stable across that read's chunks and seeks), and where that player's audio sits in the read. A client whose
 * identity fell behind retries only for its own read, and lets the daemon choose the cursor. */
type StaleIdentity = Pick<SeekResult, "playback_id" | "generation" | "utterance_id" | "chunk_start_ms" | "chunk_duration_ms" | "duration_ms">;
function staleControl(identity: StaleIdentity): SeekResult {
  return { outcome: "reject", reason: "stale", ...identity };
}
function staleIdentity(job: PlaybackJob): StaleIdentity {
  const metadata = job.metadata;
  const duration = metadata?.getUtteranceDurationMs?.() ?? metadata?.utteranceDurationMs ?? metadata?.durationMs;
  return { playback_id: job.id, generation: job.lifecycle.generation, utterance_id: job.wordTimeline.utteranceId,
    chunk_start_ms: metadata?.longRead?.chunk_start_ms ?? 0,
    ...(metadata?.durationMs && metadata.durationMs > 0 ? { chunk_duration_ms: metadata.durationMs } : {}),
    ...(duration !== undefined ? { duration_ms: duration } : {}) };
}

/** Idempotent; the scope, when given, must name the current item. `elapsedMs` is the global client clock. */
export function pausePlayback(scope: { id?: string; generation?: number } = {}, playbackElapsedMs?: number, owner: PlaybackPauseOwner = "user"): SeekResult {
  const result = playbackQueueManager.pause(scope, playbackElapsedMs, owner);
  const read = activeLongRead;
  const admission = read?.pendingChunk;
  if (result.outcome !== "noop" || result.reason !== "nothing playing" || !read || !admission ||
      read.controller.signal.aborted) return result;
  if ((scope.id !== undefined && scope.id !== admission.identity.id) ||
      (scope.generation !== undefined && scope.generation !== admission.identity.generation)) return staleControl({ playback_id: admission.identity.id, generation: admission.identity.generation,
        utterance_id: read.wordTimeline.utteranceId, chunk_start_ms: admission.info.chunk_start_ms });
  const publish = (parked: PendingReadChunk & { phase: "paused" }) => publishPlaybackState({ type: "playback_state", state: "paused",
    playback_id: parked.identity.id, generation: parked.identity.generation, pause_owner: parked.owner,
    offset_ms: parked.info.chunk_start_ms + (parked.offsetMs ?? 0), chunk_offset_ms: parked.offsetMs ?? 0, word_index: 0,
    long_read: { ...parked.info, preparing: true } }, parked.owner);
  if (isCaptureAdmissionReserved() && owner !== "f5" && !playbackQueueManager.isProcessingRead(read.id)) return { outcome: "reject", reason: "unsupported" };
  if (admission.phase === "paused") {
    if (owner === "user" && admission.owner === "f5") {
      admission.owner = "user"; publish(admission);
      return { outcome: "accept", reason: "manual pause", offset_ms: admission.info.chunk_start_ms + (admission.offsetMs ?? 0) };
    }
    return { outcome: "noop", reason: "already paused", offset_ms: admission.info.chunk_start_ms + (admission.offsetMs ?? 0) };
  }
  const parked: PendingReadChunk & { phase: "paused" } = { ...admission, phase: "paused", owner,
    identity: { id: admission.identity.id, generation: admission.identity.generation + (admission.info.chunk_index > 0 ? 1 : 0) } };
  read.pendingChunk = parked;
  read.archive?.move("paused"); publish(parked);
  return { outcome: "accept", reason: "parked", offset_ms: admission.info.chunk_start_ms + (admission.offsetMs ?? 0) };
}

/** F5 owns only this read until capture settlement. A stale settlement never touches a replacement. */
export function pauseForF5Capture(playbackElapsedMs?: number): { ready: Promise<void>; settle(): void } {
  if (f5CaptureActive) throw new Error("busy");
  const result = pausePlayback({}, playbackElapsedMs, "f5");
  if (result.outcome === "reject") throw new Error(result.reason);
  const read = activeLongRead;
  const identity = playbackQueueManager.capturePauseIdentity() ??
    (read?.pendingChunk?.phase === "paused" ? read.id : undefined);
  f5CaptureActive = true;
  let settled = false;
  return { ready: playbackQueueManager.quiesceForCapture(), settle() {
    if (settled) return;
    settled = true;
    f5CaptureActive = false;
    if (identity && activeLongRead?.id === identity && activeLongRead.pendingChunk?.phase === "paused" && activeLongRead.pendingChunk.owner === "f5") {
      if (resumePlayback().outcome === "reject") cancelRefusedCaptureRead(identity);
    } else playbackQueueManager.autoResumeCapture(identity);
  } };
}
export function hasF5Capture(): boolean { return f5CaptureActive; }

/** Lane B: the read a voice_ask parked. `from` is what the ask's end restores: playing from its word, or paused at it.
 * A Stop during the ask ends the ask and this read (stopPlayback; model StopAll). */
interface AskReadHold { from: "paused" | "playing"; longReadId?: string; restored: boolean }
let askHold: AskReadHold | undefined;

function holdsLongRead(read: OwnedLongRead | undefined): boolean {
  if (!read) return false;
  return (askHold !== undefined && askHold.longReadId === read.id) ||
    (previousHold !== undefined && !previousHold.restored && previousHold.longReadId === read.id);
}

/** Lane B: the read "previous read" set aside while the previous narration replays. */
interface PreviousHold { longReadId?: string; replayId?: string; restored: boolean; returnPending?: boolean;
  /** T1: the heard-queue occurrence held aside; it stays "on screen" for Back while the replay plays. */
  heldKey?: string }
let previousHold: PreviousHold | undefined;

function normalizedReadText(text: string): string { return text.replace(/\s+/g, " ").trim(); }

/** The text on screen: the live read, else the playing or parked queue job. */
function onScreenText(): string | undefined {
  return activeLongRead && !activeLongRead.controller.signal.aborted ? activeLongRead.displayText
    : playbackQueueManager.onScreenText();
}

/**
 * T1 (reported 2026-11-09: Back visited unheard history outside the active queue).
 * Back walks the CURRENT queue only: the narrations whose player started in this queue run,
 * as OCCURRENCES in the order they were heard (Codex round 1: A, B, A, C goes back from C to the second A). An
 * occurrence is keyed by its playback session (a short narration's job, or a long read's id), so a read's chunk,
 * resume, seek and return-from-hold edges are one occurrence while a repeat of the same text is another. Each keeps
 * the exact History entry it played (`historyRef`; a long read binds its entry when it is saved), so Back never
 * resolves to a newer, unheard entry that merely has the same text. A run ends at the playback idle edge; the next
 * narration to start begins a new one. This is the model's PreviousRead guard (`st[1] = "ended"`: the read before
 * the one on screen, in the same queue); the run epoch is daemon bookkeeping the two-read model does not need.
 */
interface HeardOccurrence { key: string; text: string; ref?: TTSHistoryRef }
const heardQueue: { items: HeardOccurrence[]; ended: boolean } = { items: [], ended: false };

function noteHeardNarration(job: PlaybackJob): void {
  if (job.metadata?.heardQueueReplay) return;
  const raw = heardTextOf(job);
  const text = raw === undefined ? "" : normalizedReadText(raw);
  if (!text) return;
  if (heardQueue.ended) { heardQueue.items = []; heardQueue.ended = false; }
  const key = sessionIdOf(job);
  if (heardQueue.items.some(item => item.key === key)) return;
  // A path that passed no reference saved its entry before playing: bind the newest same-text entry NOW, so a later
  // entry with the same text can never stand in for it. A long read binds its own entry when it is saved.
  const ref = job.metadata?.historyRef ?? (job.metadata?.longRead ? undefined : newestHistoryRef(text));
  heardQueue.items.push({ key, text, ...(ref ? { ref } : {}) });
  if (heardQueue.items.length > RING_BUFFER_SIZE) heardQueue.items.shift();
}

function newestHistoryRef(text: string): TTSHistoryRef | undefined {
  const newest = loadHistory().map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => normalizedReadText(entry.text) === text)
    .sort((a, b) => b.entry.timestamp - a.entry.timestamp || b.index - a.index)[0]?.entry;
  return newest ? { id: newest.id, timestamp: newest.timestamp } : undefined;
}

/** A long read's retained audio exists only once it is saved; bind it to that read's occurrence. */
function bindHeardAudio(key: string, ref: TTSHistoryRef): void {
  const item = heardQueue.items.find(candidate => candidate.key === key);
  if (item && !item.ref) item.ref = ref;
}

/** The playback idle edge: the queue is over. Its list stays readable until the next narration starts. */
function endHeardQueueRun(): void {
  if (previousHold && !previousHold.restored) return;
  heardQueue.ended = true;
}

/** What a starting player puts on screen: the whole read for a chunk of the live read, else the job's text. */
function heardTextOf(job: PlaybackJob): string | undefined {
  const longRead = job.metadata?.longRead;
  if (longRead && activeLongRead?.id === longRead.id && activeLongRead.displayText) return activeLongRead.displayText;
  return job.metadata?.text;
}

/** The occurrence on screen: the read a replay holds aside, else the live read, else the queue's job. */
function currentHeardKey(): string | undefined {
  if (previousHold && !previousHold.restored) return previousHold.heldKey;
  if (activeLongRead && !activeLongRead.controller.signal.aborted) return activeLongRead.id;
  return playbackQueueManager.onScreenSessionId();
}

export function resetHeardQueueForTests(): void { heardQueue.items = []; heardQueue.ended = false; }

/** An occurrence's retained audio: exactly its own History entry (slot and timestamp), never another same-text one.
 * An occurrence with no entry (a read stopped before it was saved, or a slot since overwritten) has nothing to replay. */
function heardHistoryEntry(item: HeardOccurrence, entries: TTSHistoryEntry[]): TTSHistoryEntry | undefined {
  if (!item.ref) return undefined;
  const entry = entries.find(candidate => candidate.id === item.ref!.id && candidate.timestamp === item.ref!.timestamp);
  // The reference is the identity (a cloned voice saves its display text, which can differ from the spoken text).
  return entry && existsSync(entry.file) ? entry : undefined;
}

/** The occurrence heard in this queue just before the one on screen, with its retained audio. */
function previousHistoryEntry(): TTSHistoryEntry | undefined {
  const items = heardQueue.items;
  const current = currentHeardKey();
  const at = current === undefined ? -1 : items.findIndex(item => item.key === current);
  // Nothing on screen (or not yet heard): every heard occurrence is before it.
  const candidates = (at >= 0 ? items.slice(0, at) : items.filter(item => item.key !== current)).reverse();
  if (!candidates.length) return undefined;
  // Most recent first, like getHistoryEntry; equal timestamps keep the later write first.
  const entries = loadHistory().map((entry, index) => ({ entry, index }))
    .sort((a, b) => b.entry.timestamp - a.entry.timestamp || b.index - a.index).map(({ entry }) => entry);
  for (const item of candidates) {
    const entry = heardHistoryEntry(item, entries);
    if (entry) return entry;
  }
  return undefined;
}

export function hasPreviousRead(): boolean { return previousHistoryEntry() !== undefined; }

/**
 * Lane B (2.4): "previous read". Replays the previous finished narration from its first word,
 * with its retained audio and word timings (no re-synthesis). The read on screen is held aside
 * at its exact word and comes back PAUSED there when the replay ends or is stopped (model
 * PreviousRead / PrevReturn). With nothing on screen it replays the last narration heard in the last queue.
 * T1: only narrations heard in the current queue qualify (see `heardQueue`), never an archive-only entry.
 */
export function playPreviousRead(): SeekResult {
  if (f5CaptureActive || getEffectiveRecordingState() !== "idle" || isCaptureAdmissionReserved()) return { outcome: "reject", reason: "busy" };
  if (isReadHeldForAsk()) return { outcome: "reject", reason: "busy" };
  if (previousHold && !previousHold.restored) return { outcome: "noop", reason: "previous read in progress" };
  const entry = previousHistoryEntry();
  if (!entry) return { outcome: "noop", reason: "no previous read" };
  const live = onScreenText() !== undefined;
  const read = activeLongRead && !activeLongRead.controller.signal.aborted ? activeLongRead : undefined;
  const hold: PreviousHold = { ...(read ? { longReadId: read.id } : {}), restored: false, heldKey: currentHeardKey() };
  if (live) {
    previousHold = hold;
    const held = playbackQueueManager.holdForPrevious();
    if (!held.held) {
      // A read between chunks has no player to hold for a few hundred ms; ask the user to retry.
      previousHold = undefined;
      return { outcome: "reject", reason: "busy" };
    }
    ledgerPreviousHold(held.word);
  }
  const metadata: PlaybackMetadata = { ...historyReplayMetadata(entry), heardQueueReplay: true,
    previousReadHold: playbackQueueManager.previousHeldIdentity() };
  try {
    const handle = playAudioNonBlocking(entry.file, { ...metadata, onCompleted: (outcome) => {
      try { metadata.onCompleted?.(outcome); } finally { if (live) restorePreviousHold(hold); }
    } });
    hold.replayId = handle.id;
  } catch (error) {
    if (live) restorePreviousHold(hold);
    return { outcome: "reject", reason: error instanceof Error ? error.message : String(error) };
  }
  return { outcome: "accept", offset_ms: 0 };
}

function restorePreviousHold(hold: PreviousHold): void {
  if (hold.restored || previousHold !== hold) return;
  // The replay ended (or was stopped) during an ask: the held read comes back once the ask has released the voice
  // (model PrevReturn needs ask = "none"); the ask's end calls this again.
  if (askInProgress()) { hold.returnPending = true; return; }
  hold.restored = true;
  previousHold = undefined;
  // A new read took the screen meanwhile: the held read was superseded, so it ends.
  const superseded = hold.longReadId !== undefined && activeLongRead !== undefined && activeLongRead.id !== hold.longReadId;
  if (superseded || !playbackQueueManager.isHeldForPrevious()) {
    playbackQueueManager.dropPreviousHold();
    ledgerPreviousReturn(true);
    return;
  }
  playbackQueueManager.releasePreviousHold(hold.replayId);
  ledgerPreviousReturn(false);
}

/** An ask holds the voice: its read hold is live, or its capture admission is still reserved (answer transcribing). */
function askInProgress(): boolean { return isReadHeldForAsk() || isCaptureAdmissionReserved(); }

/** The ask is over: a previous-read return it deferred happens now. */
function flushPreviousReturn(): void {
  if (previousHold?.returnPending && !askInProgress()) restorePreviousHold(previousHold);
}

/** Lane B: the listening speed (1× is a real step). A playing player continues from its word at the new rate. */
/** Lane B (S-01): VoiceBar heard a read it is not showing; re-send the playing read's edge and word table. */
export function resyncPlayback(): SeekResult { return playbackQueueManager.resyncCurrent(); }

export function setPlaybackSpeed(speed: number): SeekResult {
  if (!isPlaybackSpeed(speed)) return { outcome: "reject", reason: "unsupported speed" };
  const previous = currentPlaybackSpeed();
  setLedgerPlaybackSpeed(speed);
  if (previous === speed) return { outcome: "noop", reason: "already at that speed" };
  const result = playbackQueueManager.applySpeed(speed);
  return result.outcome === "reject" ? result : { outcome: "accept", reason: result.reason };
}

export function isReadHeldForAsk(): boolean { return askHold !== undefined && !askHold.restored; }

export interface AskReadHoldHandle {
  /** True when a read was parked; false when nothing was on screen. */
  held: boolean;
  /** Set when the ask may not run at all: another ask still owns capture admission. Nothing was touched. */
  refused?: "capture-owned";
  /**
   * Idempotent. Puts the read back where the ask found it: playing from its word, or paused at it.
   * `recorderExited`: the ask's recorder has exited and its answer is transcribing (capture-end r2, Etan:
   * "resume the read when the voice_ask answer capture ENDS"). A read the ask found playing takes the speaker
   * back now; a read the user had paused waits for the ask's end, which is when it is shown paused again.
   */
  restore(options?: { recorderExited?: boolean }): SeekResult;
}

/** The read's next chunk has no queue job yet (synthesizing, or waiting on a predecessor's teardown): the ask parks
 * that admission directly. It holds no player, so nothing can refuse the park (statechart gap 1). */
function parkPendingAdmissionForAsk(read: OwnedLongRead, admission: PendingReadChunk): void {
  if (admission.phase === "paused") { read.pendingChunk = { ...admission, owner: "ask" }; return; }
  const parked: PendingReadChunk & { phase: "paused" } = { ...admission, phase: "paused", owner: "ask",
    identity: { id: admission.identity.id, generation: admission.identity.generation + (admission.info.chunk_index > 0 ? 1 : 0) } };
  read.pendingChunk = parked;
  read.archive?.move("paused");
  publishPlaybackState({ type: "playback_state", state: "paused", playback_id: parked.identity.id, generation: parked.identity.generation,
    pause_owner: "ask", offset_ms: parked.info.chunk_start_ms + (parked.offsetMs ?? 0), chunk_offset_ms: parked.offsetMs ?? 0,
    word_index: 0, long_read: { ...parked.info, preparing: true } }, "ask");
}

/**
 * Lane B (2.4): voice_ask PARKS the read on screen at its exact word instead of cancelling it
 * (formal/playback-session AskPreempt / AskRestore). A user-paused read stays paused; a playing
 * read resumes from the same word once the ask's recorder has exited (capture-end r2). Call restore()
 * at recorder exit and on every ask end: answer, failed capture, cancel, timeout. A Stop ends both.
 *
 * Statechart gap 1: an ask never cancels a read. Every case the queue used to refuse parks now; a second ask while
 * another still owns capture is refused before anything is touched. A read that still cannot be parked (not reachable
 * from voice_ask) is ended in the player AND the engine, with the violation logged: never a silent mismatch.
 * Gap 4: during a "previous read" replay the ask parks the REPLAY at its word; the read held aside stays held.
 */
export function holdReadForAsk(): AskReadHoldHandle {
  const none: AskReadHoldHandle = { held: false, restore: () => ({ outcome: "noop", reason: "nothing held" }) };
  if (askHold && !askHold.restored) return none;
  if (isCaptureAdmissionReserved()) return { ...none, refused: "capture-owned" };
  const replaying = previousHold !== undefined && !previousHold.restored;
  // During a replay the read on screen is the replay; the long read is the one held aside.
  const read = !replaying && activeLongRead && !activeLongRead.controller.signal.aborted ? activeLongRead : undefined;
  // Paused-ask stack (D6): a seek in flight is committed to its target, so the ask parks the word asked for.
  if (read?.seek) {
    read.seek.cancelPendingSeek?.();
    const pending = read.seek.pendingPosition?.();
    if (pending && !read.pendingChunk) read.pendingChunk = { ...pending, phase: "preparing",
      identity: { id: nextPlaybackId(), generation: read.generation } };
  }
  const hold: AskReadHold = { from: "playing", ...(read ? { longReadId: read.id } : {}), restored: false };
  // A user pause made before the ask is kept as a pause.
  if (playbackQueueManager.isPaused() || read?.pendingChunk?.phase === "paused") hold.from = "paused";
  askHold = hold;
  const queued = playbackQueueManager.holdForAsk(replaying ? { anySpeech: true } : read ? { utteranceId: read.id } : {});
  let parked = queued.held && queued.sessionId !== undefined ? { id: queued.sessionId, word: queued.word ?? 0 } : undefined;
  if (!queued.held && read?.pendingChunk) {
    const admission = read.pendingChunk;
    parkPendingAdmissionForAsk(read, admission);
    parked = { id: read.id, word: read.wordTimeline.wordOffsetOf(admission.info.chunk_index) ?? 0 };
  } else if (!queued.held) {
    askHold = undefined;
    // A read on screen that still could not be parked (not reachable from voice_ask: the recorder check before this
    // call is synchronous) ends in the player AND the engine, with the violation logged.
    const job = read ? undefined : playbackQueueManager.onScreenRead(replaying);
    if (read) {
      ledgerAskCouldNotPark(read.id);
      read.archive?.finish("stopped", "REPLACED");
      cancelLongRead(undefined, read);
    } else if (job) {
      ledgerAskCouldNotPark(job.sessionId);
      playbackQueueManager.cancel({ id: job.id }, undefined, "replaced");
    }
    ledgerAskBegin();
    return { held: false, restore: (options) => {
      if (options?.recorderExited) { ledgerRecorderExit(); return { outcome: "noop", reason: "nothing held" }; }
      ledgerAskRestore(); flushPreviousReturn(); return { outcome: "noop", reason: "nothing held" };
    } };
  }
  ledgerAskBegin(parked);
  return { held: true, restore: (options) => restoreReadAfterAsk(hold, options?.recorderExited === true) };
}

function restoreReadAfterAsk(hold: AskReadHold, recorderExited: boolean): SeekResult {
  if (hold.restored || askHold !== hold) return { outcome: "noop", reason: "already restored" };
  const target = hold.from === "paused" || playbackQueueManager.heldReadFrom() === "paused" ? "paused" : "playing";
  const read = hold.longReadId ? longReads.get(hold.longReadId) : undefined;
  const utteranceId = playbackQueueManager.heldUtteranceId() ?? read?.id;
  if (recorderExited) {
    ledgerRecorderExit();
    // The read the user paused stays parked through the transcription; the ask's end shows it paused again.
    if (target === "paused") return { outcome: "noop", reason: "restores at the ask's end" };
    // Only while this ask still owns capture: the answer is transcribing and nothing else may take the speaker.
    if (!utteranceId || !playbackQueueManager.beginReadProcessing(utteranceId)) return { outcome: "noop", reason: "restores at the ask's end" };
  }
  hold.restored = true;
  askHold = undefined;
  ledgerAskRestore();
  try { return restoreHeldRead(read, target); } finally { flushPreviousReturn(); }
}

function restoreHeldRead(read: OwnedLongRead | undefined, target: "paused" | "playing"): SeekResult {
  if (playbackQueueManager.isHeldForAsk()) {
    const job = playbackQueueManager.heldJobIdentity();
    const result = playbackQueueManager.releaseAskHold(target);
    if (job && result.reason === "paused") broadcastRestoresPausedRead(job.id, job.generation());
    return result;
  }
  const admission = read?.pendingChunk;
  if (!read || read.controller.signal.aborted || admission?.phase !== "paused") {
    playbackQueueManager.endReadProcessing();
    return { outcome: "noop", reason: "held read ended" };
  }
  read.pendingChunk = { ...admission, owner: "user" };
  if (target === "playing") {
    const result = resumePlayback();
    if (result.outcome === "accept") return result;
  }
  playbackQueueManager.endReadProcessing();
  const offset = admission.info.chunk_start_ms + (admission.offsetMs ?? 0);
  publishPlaybackState({ type: "playback_state", state: "paused", playback_id: admission.identity.id,
    generation: admission.identity.generation, pause_owner: "user", offset_ms: offset,
    chunk_offset_ms: admission.offsetMs ?? 0, word_index: 0, long_read: { ...admission.info, preparing: true } }, "user");
  broadcastRestoresPausedRead(admission.identity.id, admission.identity.generation);
  return { outcome: "accept", reason: "paused", offset_ms: offset };
}

/** Paused-ask stack: the ask is over; VoiceBar shows the read it kept aside paused again (no audio). */
function broadcastRestoresPausedRead(playbackId: string, generation: number): void {
  broadcast({ type: "state", state: "idle", source: "playback", restores_paused_read: true,
    playback_id: playbackId, generation });
}

/** Idempotent; never resumes a stopped/replaced item and never while a capture owns the voice. */
export function resumePlayback(scope: { id?: string; generation?: number } = {}): SeekResult {
  const read = playbackQueueManager.isPaused() ? undefined : preparationParkedRead();
  if (!playbackQueueManager.isPaused() && !read) return { outcome: "noop", reason: "not paused" };
  if (!read) return playbackQueueManager.resume(scope);
  if (f5CaptureActive || ((getEffectiveRecordingState() !== "idle" || isCaptureAdmissionReserved()) &&
      !playbackQueueManager.isProcessingRead(read.id))) return { outcome: "reject", reason: "busy" };
  const admission = read.pendingChunk;
  if (!admission || admission.phase !== "paused") return { outcome: "noop", reason: "not paused" };
  if ((scope.id !== undefined && scope.id !== admission.identity.id) ||
      (scope.generation !== undefined && scope.generation !== admission.identity.generation)) return staleControl({ playback_id: admission.identity.id, generation: admission.identity.generation,
        utterance_id: read.wordTimeline.utteranceId, chunk_start_ms: admission.info.chunk_start_ms });
  read.pendingChunk = { ...admission, phase: "resuming",
    identity: { id: admission.info.chunk_index === 0 ? nextPlaybackId() : admission.identity.id,
      generation: admission.identity.generation + 1 } };
  return { outcome: "accept", offset_ms: admission.info.chunk_start_ms + (admission.offsetMs ?? 0) };
}

/** Current seeks never resurrect a stopped generation; readback is explicit and idle-only. */
export function seekPlayback(offsetMs: number, scope: "current" | "readback" = "current", readbackID?: string): SeekResult {
  if (!Number.isFinite(offsetMs) || offsetMs < 0) return { outcome: "reject", reason: "invalid offset" };
  if (getEffectiveRecordingState() !== "idle") return { outcome: "reject", reason: "busy" };
  // The offset scrubber stays disabled while paused; word clicks use seekPausedWord.
  if (isPlaybackPaused()) return { outcome: "reject", reason: "paused" };
  if (scope === "readback") {
    if (getPlaybackQueueDepth() > 0 || activeLongRead || hasPendingSpeechPreparation() || hasActiveVoiceOperation()) return { outcome: "reject", reason: "busy" };
    try { return withFreshVoiceAdmission(() => replayReadback(offsetMs, readbackID)); }
    catch (error) { if (error instanceof UpdateBusyError) return { outcome: "reject", reason: error.message }; throw error; }
  }
  if (activeLongRead) {
    if (activeLongRead.controller.signal.aborted) return { outcome: "noop", reason: "nothing playing" };
    if (!activeLongRead.seek) return { outcome: "noop", reason: "not ready" };
    return activeLongRead.seek.seek(offsetMs);
  }
  return playbackQueueManager.seek(offsetMs);
}

/** A word click never falls back to another utterance or resurrects retained audio. */
export function seekSpeechWord(utteranceId: string, wordIndex: number, commandId?: string): SeekResult {
  if (!Number.isSafeInteger(wordIndex) || wordIndex < 0) return { outcome: "reject", reason: "invalid word index" };
  if (getEffectiveRecordingState() !== "idle") return { outcome: "reject", reason: "busy" };
  if (isPlaybackPaused()) {
    return playbackQueueManager.seekPausedWord(utteranceId, wordIndex, commandId,
      activeLongRead?.wordTimeline.utteranceId === utteranceId ? activeLongRead.seek : undefined);
  }
  if (activeLongRead) {
    if (activeLongRead.controller.signal.aborted || activeLongRead.wordTimeline.utteranceId !== utteranceId)
      return { outcome: "reject", reason: "stale utterance" };
    const seek = activeLongRead.seek;
    if (!seek) return { outcome: "noop", reason: "not ready" };
    return activeLongRead.wordTimeline.seek(wordIndex, offset => seek.seek(offset, true), commandId);
  }
  return playbackQueueManager.seekWord(utteranceId, wordIndex, commandId);
}

/** Resume the exact displayed utterance, without synthesis or a recency-index guess. */
function replayReadback(offsetMs: number, readbackID?: string): SeekResult {
  const retained = retainedReadback.acquire(readbackID);
  if (!retained) return { outcome: "reject", reason: "Replay prefix audio unavailable" };
  const chunks = retained.chunks;
  const duration = chunks.reduce((sum, c) => sum + c.metadata.durationMs!, 0);
  if (offsetMs >= duration) { retained.release(); return { outcome: "reject", reason: "Replay position unavailable" }; }
  const controller = new AbortController(), id = `readback-${process.pid}-${++longReadCounter}`;
  // This explicit user invocation owns a fresh presentation across all replayed chunks.
  // The retained audio, History ref and text hash still identify the original read.
  const requestId = randomUUID();
  let generation = 1;
  const handle: OwnedLongRead = { id, get generation() { return generation; }, controller,
    wordTimeline: new SpeechWordTimeline(id),
    done: Promise.resolve(), playerExited: Promise.resolve(), started: Promise.resolve({}), completion: Promise.resolve({}) };
  activeLongRead = handle; longReads.set(id, handle);
  const exits: Promise<void>[] = [];
  handle.done = runLongRead(chunks.map(c => c.metadata.text), id, controller.signal, {
    initialOffsetMs: offsetMs,
    registerSeek: control => {
      const advance = (result: SeekResult) => { if (result.outcome === "accept") generation++; return result; };
      handle.seek = { ...control, seek: (offset, preserveWord) => advance(control.seek(offset, preserveWord)), restart: () => advance(control.restart()) };
    },
    synthesize: async (text, index) => {
      const metadata = chunks[index].metadata;
      if (!controller.signal.aborted) broadcast(handle.wordTimeline.update(index, text, metadata.durationMs!,
        displayTokenBoundaries(text, metadata.wordBoundaries ?? []), metadata.alignedWords));
      return { audioFile: chunks[index].file, durationMs: metadata.durationMs!, wordBoundaries: metadata.wordBoundaries ?? [] };
    },
    canReplay: chunk => existsSync(chunk.audioFile),
    prepareSeek: (chunk, offset, signal) => prepareSeekPosition(chunk.audioFile, offset, signal, false),
    disposeSeek: disposeSeekSlice,
    seekFailed: error => {
      playbackQueueManager.failPausedWordSeek(id);
      broadcast({ type: "error", source: "seek", message: String(error), recoverable: true });
    },
    seekCommitted: (offset, requestedOffset) => {
      const word = handle.wordTimeline.wordAt(offset) ?? 0;
      playbackQueueManager.commitPausedWordSeek(id, requestedOffset, offset, word);
      ledgerSeek(id, word);
    },
    play: (chunk, _text, info, position) => {
      let resolveStarted!: (value: boolean) => void;
      const started = new Promise<boolean>(resolve => { resolveStarted = resolve; });
      const metadata = chunks[info.chunk_index].metadata;
      const playback = playAudioNonBlocking(chunk.audioFile, { ...metadata, wordTimeline: handle.wordTimeline, retainedReplay: true, readbackID,
        speechIdentity: { ...metadata.speechIdentity, request_id: requestId },
        // Ordinary short speech remains short; long speech keeps its global cursor.
        longRead: metadata.longRead ? { ...info, estimated_total_ms: duration,
          ...(metadata.longRead.display ? { display: metadata.longRead.display } : {}) } : undefined,
        utteranceDurationMs: duration, getUtteranceDurationMs: () => duration,
        playbackOffsetMs: info.chunk_start_ms + position.offsetMs, localOffsetMs: position.offsetMs,
        isSeek: true, seekSliceFile: position.sliceFile,
        onStarted: () => resolveStarted(true), onCompleted: () => resolveStarted(false) });
      exits.push(playback.playerExited);
      const audioExited = playbackQueueManager.audioExited(playback.id);
      return { started, exited: playback.exited.then(async outcome => { await audioExited; return outcome; }),
        interrupt: () => playbackQueueManager.interrupt(playback.id) };
    },
    saveHistory: async () => {}, // Replay does not rewrite original/played-range history.
    dispose: () => {},
  }).catch(error => {
    if (!controller.signal.aborted) broadcast({ type: "error", source: "seek", message: String(error), recoverable: true });
  }).finally(async () => {
    await Promise.all(exits);
    retained.release(); longReads.delete(id);
    if (activeLongRead === handle) { activeLongRead = undefined; broadcastPlaybackIdleIfSpeakerClear(); }
  });
  handle.playerExited = handle.done;
  holdVoiceAdmission(handle.playerExited);
  return { outcome: "accept", offset_ms: offsetMs, clamped: false };
}

/** Stop current playback if any. */
export function stopPlayback(playbackElapsedMs?: number, cancelled = false): boolean {
  cancelPendingVoiceAdmissions("speech");
  // Stop during an ask ends the ask and the read it held (paused-ask stack W1 "stopped": Stop means stop). Only a
  // "previous read" replay's held read survives its Stop (an ask during the replay parked the replay, not it), and
  // comes back paused at its word once any ask is over (PrevReturn).
  const heldRead = previousHold !== undefined && !previousHold.restored && activeLongRead !== undefined &&
    previousHold.longReadId === activeLongRead.id;
  if (cancelled) {
    for (const controller of speechPreparations) preparationArchives.get(controller)?.finish("cancelled", "USER_CANCEL");
    if (!heldRead) activeLongRead?.archive?.finish("cancelled", "USER_CANCEL");
  }
  const hadPreparation = hasPendingSpeechPreparation();
  for (const controller of speechPreparations) controller.abort(new SpeechPreparationStoppedError());
  const hadLongRead = heldRead ? false : cancelLongRead(playbackElapsedMs);
  const stopped = playbackQueueManager.stop(playbackElapsedMs, cancelled);
  if ((hadPreparation || hadLongRead) && !stopped) broadcastPlaybackIdleIfSpeakerClear(undefined, "stop");
  return hadPreparation || hadLongRead || stopped;
}

/** Internal cancellation is utterance-scoped; foreign, terminal and stale intents are no-ops. */
export function cancelPlayback(scope: PlaybackScope, playbackElapsedMs?: number): boolean {
  const read = longReads.get(scope.id);
  if (read) {
    if (scope.generation !== undefined && scope.generation !== read.generation) return false;
    return cancelLongRead(playbackElapsedMs, read);
  }
  const pending = activeLongRead?.pendingChunk;
  if (pending?.identity.id === scope.id) {
    if (scope.generation !== undefined && scope.generation !== pending.identity.generation) return false;
    return cancelLongRead(playbackElapsedMs);
  }
  return playbackQueueManager.cancel(scope, playbackElapsedMs);
}

export interface LongReadProfile { requestedClone?: boolean; kind?: "short" | "long"; engine: "edge" | "clone"; voice: string; rate: string; fallbackVoice?: string }
export interface LongReadHandle {
  id: string; done: Promise<void>;
  readonly generation: number;
  playerExited: Promise<void>;
  started: Promise<{ error?: string }>;
  completion: Promise<{ error?: string; stopped?: boolean }>;
}
type PendingReadChunk = {
  info: NonNullable<StateEvent["long_read"]>;
  offsetMs?: number;
  identity: { id: string; generation: number };
} & ({ phase: "preparing" } | { phase: "paused"; owner: PlaybackPauseOwner } | { phase: "resuming"; owner: PlaybackPauseOwner });
type OwnedLongRead = LongReadHandle & { archive?: LiveSpeechArchive; controller: AbortController; seek?: LongReadSeek;
  /** The next chunk owns a pause even while synthesis has not produced a queue job. */
  pendingChunk?: PendingReadChunk;
  wordTimeline: SpeechWordTimeline;
  /** QPRE1: the read's request identity, and every chunk synthesized (only playing out from here). */
  requestId?: string; synthesized?: Promise<void>;
  /** Lane B: the text on screen, so "previous read" can tell it from the history entry before it. */
  displayText?: string };
let activeLongRead: OwnedLongRead | undefined;
// Retention registry is separate from the audible owner; P12 can detach a parked read.
const longReads = new Map<string, OwnedLongRead>();
const cancelledLongReadTeardowns = new Set<Promise<void>>();
let longReadCounter = 0;

let hasQueuedSelectionRead: (() => boolean) | undefined;
let longReadSettledListener: ((requestId: string, outcome: "completed" | "stopped" | "failed") => void) | undefined;
/** QUEUE1: told when a long read ends; only `completed` (every chunk played to its end) is a natural end. */
export function setLongReadSettledListener(listener: typeof longReadSettledListener, queued?: () => boolean): void {
  longReadSettledListener = listener;
  hasQueuedSelectionRead = queued;
}

let externalSpeechListener: (() => void) | undefined;
/** QUEUE1b: told when agent speech or Ask preempts, so the user's read chain ends even with no read live. */
export function setExternalSpeechPreemptionListener(listener: typeof externalSpeechListener): void {
  externalSpeechListener = listener;
}

/** Preempt only a long read; ordinary short speech retains its existing queue policy.
 * `successor` replaces a user read; agent speech is external. `ask` (voice_ask, which owns capture admission) never
 * cancels a read and never touches the narration queue (statechart gaps 1 and 2): holdReadForAsk parked or explicitly
 * ended the read on screen already. `converse` is other converse speech (the Voice SDK turn), which keeps its earlier
 * policy: a paused read waits, a playing one is replaced. */
export function preemptLongRead(by: "external" | "successor" | "ask" | "converse" = "external"): boolean {
  // Lane B: neither the ask prompt nor agent speech cancels the read an ask holds, nor the reads waiting after it.
  if (by !== "successor" && isReadHeldForAsk()) return false;
  if (by === "ask") return false;
  if (by === "converse" && isPlaybackPaused()) return false;
  if (by !== "successor") externalSpeechListener?.();
  // Other accepted speech replaces a parked item so held speech cannot strand a waiter.
  playbackQueueManager.replaceParked();
  activeLongRead?.archive?.finish("stopped", "REPLACED");
  if (!cancelLongRead()) return false;
  if (playbackQueueManager.getDepthForHealth() === 0) broadcastPlaybackIdleIfSpeakerClear();
  return true;
}

/** A refused automatic resume is terminal for this read, never for another queued read. */
function cancelRefusedCaptureRead(identity: string): void {
  const read = longReads.get(identity);
  if (read) cancelLongRead(undefined, read, "resume-refused");
  else playbackQueueManager.cancel({ id: identity }, undefined, "resume-refused");
}

function cancelLongRead(playbackElapsedMs?: number, read = activeLongRead, reason: PlaybackOutcomeReason = "stopped"): boolean {
  if (!read) return false;
  const done = read.done;
  if (!cancelledLongReadTeardowns.has(done)) {
    cancelledLongReadTeardowns.add(done);
    void done.then(() => cancelledLongReadTeardowns.delete(done));
  }
  if (read.controller.signal.aborted) return false;
  read.controller.abort();
  const cancelled = playbackQueueManager.cancelUtterance(read.id, playbackElapsedMs, reason);
  // Preparation has no chunk job to publish its terminal outcome yet.
  if (!cancelled && reason === "resume-refused") broadcast({ type: "playback_outcome", playback_id: read.id,
    status: "interrupted", reason, stopped_at_ms: 0, progress: 0 });
  return true;
}

/** Shared saved-profile and legacy environment precedence with voice_speak. */
export function resolveLongReadProfile(kind: "auto" | "short" | "long", text: string): LongReadProfile {
  const profile = resolveSpeakProfile(kind, text);
  let resolved: ReturnType<typeof resolveVoice>;
  try {
    resolved = resolveVoice(profile.voice, profile.engineSource === "default" ? undefined : profile.engine);
  } catch (error) {
    if (!(error instanceof VoiceProfileUnavailableError) || requireClonedVoiceEnabled()) throw error;
    console.error(`[voicelayer] Cloned voice "${profile.voice}" is missing — falling back to edge-tts (${TTS_DEFAULTS.voice})`);
    return { kind: profile.kind, requestedClone: profile.engine === "clone", engine: "edge", voice: TTS_DEFAULTS.voice, rate: defaultRate() };
  }
  if (requireClonedVoiceEnabled() && resolved.engine !== "cloned") {
    throw new VoiceProfileUnavailableError(profile.voice, "missing-profile");
  }
  if (resolved.warning) console.error(`[voicelayer] ${resolved.warning}`);
  return { kind: profile.kind, requestedClone: profile.engine === "clone" || resolved.engine === "cloned",
    engine: resolved.engine === "cloned" ? "clone" : "edge", voice: resolved.voice,
    rate: profile.rate, fallbackVoice: resolved.fallbackVoice };
}

type SpeechIdentity = Pick<StateEvent, "request_id" | "text_hash"> & { archiveContext?: SpeakArchiveContext; structuredDisplay?: StructuredSpeech };

/** One long-read chunk: pronunciation projection, engine fallback and rate adjustment. Owns the audio
 * file until it resolves; no broadcast, history, playback queue or active-read state. */
interface ChunkSynthesisPolicy { requireClone: boolean; edgeFallbackRate: string }
const chunkSynthesisPolicy = (): ChunkSynthesisPolicy => ({ requireClone: requireClonedVoiceEnabled(), edgeFallbackRate: defaultRate() });

async function synthesizeLongReadChunk(displayChunk: string, profile: LongReadProfile, signal: AbortSignal,
  { requireClone, edgeFallbackRate }: ChunkSynthesisPolicy, edgeRetries = 1, rules = pronunciationRules(),
  projected?: ReturnType<typeof projectSpeakableText>, renderIdentity?: string, probeDuration = true): Promise<PreparedChunk> {
  const audioFile = ttsFilePath(process.pid, ttsCounter++).replace(".mp3", renderIdentity ? `.${renderIdentity}.mp3` : ".mp3");
  const projection = projected ?? projectSpeakableText(displayChunk, rules, profile.engine);
  const spoken = projection.speechText;
  try {
    const synthesizeEdge = async (voice: string, rate: string, fallbackReason: string | null = null): Promise<PreparedChunk> => {
      const edge = projected ?? (profile.engine === "edge" ? projection : projectSpeakableText(displayChunk, rules, "edge"));
      const chunk = await narrateEdge(edge.speechText, voice, rate, audioFile, signal, edgeRetries);
      chunk.wordBoundaries = alignWordBoundariesToDisplayText(displayChunk, edge.speechText, chunk.wordBoundaries, edge.ranges);
      return { chunk, voice, engine: "edge-tts", spokenText: edge.speechText,
        synthesis: { rate, attempts: fallbackReason === "clone_synthesis_failed" ? ["qwen3-tts", "edge-tts"] : ["edge-tts"], unavailable: fallbackReason === "clone_profile_missing" ? ["clone-profile"] : [], fallbackReason } };
    };
    if (profile.engine === "edge") {
      return await synthesizeEdge(profile.voice, profile.rate, profile.requestedClone ? "clone_profile_missing" : null);
    }
    const cloned = await narrateClone(spoken, profile.voice, profile.rate, audioFile, signal);
    throwIfAbortedSafe(signal);
    if (!cloned) {
      if (requireClone) throw new VoiceProfileUnavailableError(profile.voice, "synthesis-failed");
      const voice = resolveVoice(profile.fallbackVoice || loadProfile(profile.voice)?.fallback || defaultVoice(), "edge").voice;
      console.error(`[voicelayer] Cloned voice "${profile.voice}" unavailable — falling back to edge-tts (${voice})`);
      return await synthesizeEdge(voice, edgeFallbackRate, "clone_synthesis_failed");
    }
    const speed = clonePlaybackSpeed(profile.rate);
    if (Number.isFinite(speed) && speed !== 1) {
      const filters: string[] = [];
      let remaining = speed;
      while (remaining < 0.5) { filters.push("atempo=0.5"); remaining /= 0.5; }
      while (remaining > 2) { filters.push("atempo=2"); remaining /= 2; }
      filters.push(`atempo=${remaining}`);
      const adjusted = audioFile.replace(".mp3", ".rate.mp3");
      try {
        await runAudioCommand(["ffmpeg", "-nostdin", "-y", "-i", audioFile, "-af", filters.join(","), adjusted], signal);
        copyFileSync(adjusted, audioFile);
      } finally { try { unlinkSync(adjusted); } catch {} }
    }
    throwIfAbortedSafe(signal);
    const durationMs = probeDuration ? probeAudioDurationMs(audioFile) : 0;
    if (probeDuration && (!durationMs || durationMs <= 0)) throw new Error("Cloned audio has no readable duration");
    return { chunk: { audioFile, durationMs: durationMs ?? 0, wordBoundaries: [] }, voice: profile.voice, engine: "qwen3-tts", projection, spokenText: spoken,
      synthesis: { rate: profile.rate, attempts: ["qwen3-tts"], unavailable: [], fallbackReason: null } };
  } catch (error) {
    disposeLongReadChunkFiles(audioFile);
    throw error;
  }
}

function disposeLongReadChunkFiles(audioFile: string): void {
  try { unlinkSpeechAudio(audioFile); } catch {}
  try { unlinkSync(audioFile.replace(".mp3", ".meta.ndjson")); } catch {}
}

/** QPRE1: what chunk 0 of a read would synthesize; a prepared start transfers only on an exact match. */
function preparedStartIdentity(displayChunk: string, profile: LongReadProfile, policy: ChunkSynthesisPolicy, rules = pronunciationRules()): string {
  const { requestedClone, kind, engine, voice, rate, fallbackVoice } = profile;
  return JSON.stringify([displayChunk, requestedClone, kind, engine, voice, rate, fallbackVoice ?? null,
    policy.requireClone, policy.edgeFallbackRate, projectSpeakableText(displayChunk, rules, engine).speechText]);
}

function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise<never>((_, reject) => {
    const abort = () => reject(new Error("Selection read preparation cancelled"));
    if (signal.aborted) abort(); else signal.addEventListener("abort", abort, { once: true });
  });
}

/** QPRE1: prepare a queued read's FIRST chunk in the background. It starts only once the playing owner's
 * synthesis is complete (no contention with it, whatever the engine), and never touches playback,
 * broadcasts, history or the active read. Rejects when the owner is gone or the signal aborts. */
export const prepareSelectionReadStart = async (...args: Parameters<typeof prepareSelectionReadStartAdmitted>): ReturnType<typeof prepareSelectionReadStartAdmitted> =>
  withAsyncVoiceAdmission(() => prepareSelectionReadStartAdmitted(...args));
async function prepareSelectionReadStartAdmitted(
  text: string, kind: "auto" | "short" | "long", ownerRequestId: string, signal: AbortSignal,
  archiveContext?: SpeakArchiveContext, structuredDisplay?: StructuredSpeech,
): Promise<PreparedReadStart> {
  const owner = [...longReads.values()].find((read) => read.requestId === ownerRequestId);
  if (!owner?.synthesized) throw new Error("No playing read owns this queue");
  const aborted = untilAborted(signal);
  aborted.catch(() => {});
  const synthesized = await Promise.race([
    owner.synthesized.then(() => true), owner.done.then(() => false, () => false), aborted]);
  if (!synthesized) throw new Error("The owning read ended before its synthesis completed");
  throwIfAbortedSafe(signal);
  if (isTTSDisabled()) throw new Error("TTS is disabled");
  if (!text.trim() || text.length > SPEAK_TEXT_MAX_CHARS) throw new Error("Speech text must contain 1–200,000 characters");
  const displayText = sanitizeTtsText(structuredReadText(text, structuredDisplay));
  const profile = resolveLongReadProfile(kind, text);
  const prebuffer = profile.engine === "clone" && archiveContext?.metadata.request_source === "selection";
  const prosody = structuredReadPlan(displayText, profile, structuredDisplay, prebuffer);
  const displayChunk = prosody?.plan.chunks[0]?.text ?? chunkTextForLongRead(displayText, profile.engine, clonePlaybackSpeed(profile.rate), prebuffer)[0];
  if (!displayChunk?.trim()) throw new Error("Speech text is empty after sanitizing");
  const policy = chunkSynthesisPolicy();
  // No retry: the edge retry log quotes the text, and a failed prefetch just synthesizes at the start.
  const rules = pronunciationRules();
  const identity = preparedStartIdentity(displayChunk, profile, policy, rules) + (prosody?.plan.renderIdentity ?? "");
  const archive = archiveContext ? beginSpeechArchive(text, archiveContext) : undefined;
  let start: PreparedReadStart | undefined;
  const cloneSession = profile.engine === "clone" ? new CloneSynthesisSession() : undefined;
  const prepare = async () => {
    const synthesisStarted = performance.now();
    let prepared: PreparedChunk;
    if (prosody) {
      const read = createStructuredProsodyRead(prosody.plan, profile, signal, policy, undefined, { lookahead: 0, edgeRetries: 0 });
      try {
        const chunk = await read.chunk(0);
        prepared = { chunk: { audioFile: chunk.audioFile, durationMs: chunk.durationMs, wordBoundaries: chunk.words },
          spokenText: chunk.spokenText, ...read.provenance(0) };
      } finally { await read.close(); }
    } else prepared = await synthesizeLongReadChunk(displayChunk, profile, signal, policy, 0, rules);
    prepared.chunk.preparedSynthesisMs = performance.now() - synthesisStarted;
    archive?.synthesisDiagnostics(prepared.synthesis);
    archive?.generated(prepared.chunk.audioFile, prepared.spokenText ?? displayChunk, prepared.voice, profile.kind ?? "long", prepared.engine, 0, prepared.chunk.durationMs);
    if (signal.aborted) { disposeLongReadChunkFiles(prepared.chunk.audioFile); throwIfAbortedSafe(signal); }
    return start = new PreparedReadStart(identity, prepared,
      (chunk) => disposeLongReadChunkFiles(chunk.audioFile), cloneSession);
  };
  try {
    return await (cloneSession ? cloneSession.run(prepare) : prepare());
  } finally {
    if (!start) cloneSession?.close();
    // Transfer the lease without waiting for archive retries. Teardown still holds admission
    // until durability is confirmed; uncertainty also disposes any untransferred audio.
    holdVoiceAdmission(settleSpeechArchivesForUpdate(archive).catch(error => {
      start?.dispose();
      throw error;
    }));
  }
}

/** Spec emphasis for headings and labels: slower, lower, a little louder, as top-level edge prosody. */
const EDGE_EMPHASIS: EdgeProsody = { pitch: "-8Hz", volume: "+10%" };
function emphasisRate(rate: string): string {
  const percent = Number.parseInt(rate, 10);
  const value = (Number.isFinite(percent) ? percent : 0) - 10;
  return `${value >= 0 ? "+" : ""}${value}%`;
}

/** Restore source context only for the exact flattened selection handoff.
 * Different caller text must never be replaced by unrelated optional layout. */
function structuredReadText(text: string, structure?: StructuredSpeech): string {
  return structure && text === structure.speechText.replace(/\n/g, " ") ? structure.speechText : text;
}

function structuredReadPlan(displayText: string, profile: LongReadProfile, structure: StructuredSpeech | undefined, prebuffer: boolean) {
  if (!resolveBinary("ffmpeg")) return undefined;
  const projection = projectSpeakableText(displayText, pronunciationRules(), profile.engine);
  const plan = planProsody({ readText: displayText, projection, structure, engine: profile.engine, listNumbers: profile.engine === "clone" ? "inline" : "separate",
    playbackSpeed: clonePlaybackSpeed(profile.rate), prebuffer,
    ...(profile.engine === "clone" ? { concurrency: 1 } : {}) });
  return isStructuredPlan(plan) ? { plan, projection } : undefined;
}

async function synthesizeProsodySegment(plan: ProsodyPlan, segment: ProsodyPlan["segments"][number], profile: LongReadProfile,
  signal: AbortSignal, policy: ChunkSynthesisPolicy, edgeRetries = 1): Promise<PreparedChunk> {
  if (profile.engine === "clone") {
    const span = { start: 0, end: segment.text.length };
    return synthesizeLongReadChunk(segment.text, profile, signal, policy, edgeRetries, [],
      { displayText: segment.text, speechText: segment.text, ranges: [{ kind: "identity", source: span, display: span, speech: span }] },
      plan.renderIdentity, segment === plan.segments[0]);
  }
  const scriptPath = new URL("../scripts/edge-tts-words.py", import.meta.url).pathname;
  const audioFile = ttsFilePath(process.pid, ttsCounter++).replace(".mp3", `.${plan.renderIdentity}.mp3`);
  try {
    const chunk = await narrateEdge(segment.text, profile.voice, segment.emphasis ? emphasisRate(profile.rate) : profile.rate,
      audioFile, signal, edgeRetries, segment.emphasis ? EDGE_EMPHASIS : undefined);
    return { chunk, voice: profile.voice, engine: "edge-tts", spokenText: segment.text,
      synthesis: { rate: segment.emphasis ? emphasisRate(profile.rate) : profile.rate, attempts: ["edge-tts"], unavailable: [], fallbackReason: null } };
  } catch (error) { disposeLongReadChunkFiles(audioFile); throw error; }
}

function createStructuredProsodyRead(plan: ProsodyPlan, profile: LongReadProfile, signal: AbortSignal, policy: ChunkSynthesisPolicy,
  prepared?: PreparedReadStart, { lookahead, edgeRetries = 1, prebuffer = false }:
    { lookahead?: number; edgeRetries?: number; prebuffer?: boolean } = {}) {
  const provenance = new Map<ProsodyPlan["segments"][number], Pick<PreparedChunk, "voice" | "engine" | "synthesis">>();
  const cached = prepared?.take(preparedStartIdentity(plan.chunks[0].text, profile, policy) + plan.renderIdentity);
  const read = createProsodyRead(plan, {
    synthesize: async (segment, signal) => {
      const result = await synthesizeProsodySegment(plan, segment, profile, signal, policy, edgeRetries);
      provenance.set(segment, { voice: result.voice, engine: result.engine, synthesis: result.synthesis });
      return { audioFile: result.chunk.audioFile, words: result.chunk.wordBoundaries, durationMs: result.chunk.durationMs };
    },
    decode: decodeAudioToPCM,
    encode: async (pcm, signal) => {
      const audioFile = ttsFilePath(process.pid, ttsCounter++).replace(".mp3", `.${plan.renderIdentity}.mp3`);
      try { await encodePCMToMp3(pcm, audioFile, signal); return audioFile; }
      catch (error) { disposeLongReadChunkFiles(audioFile); throw error; }
    },
    unlink: disposeLongReadChunkFiles,
  }, signal, profile.engine === "clone" ? 1 : undefined, { lookahead, overlapDecode: profile.engine === "clone",
    playbackLookahead: profile.engine === "clone" && !prebuffer ? CLONE_CHUNK_POLICY.lookahead : undefined,
    prebuffer,
    prepared: cached ? { audioFile: cached.chunk.audioFile, durationMs: cached.chunk.durationMs,
      words: cached.chunk.wordBoundaries, preparedSynthesisMs: cached.chunk.preparedSynthesisMs, spokenText: cached.spokenText
        ?? plan.segments.slice(0, plan.chunks[0].end).map(segment => segment.text).join(" ") } : undefined });
  return { ...read, provenance(index: number) {
    if (index === 0 && cached) return { voice: cached.voice, engine: cached.engine, synthesis: cached.synthesis };
    const sources = plan.segments.slice(plan.chunks[index].first, plan.chunks[index].end).map(segment =>
      provenance.get(segment) ?? { voice: profile.voice, engine: profile.engine === "clone" ? "qwen3-tts" : "edge-tts", synthesis: undefined });
    const diagnostics = sources.map(source => source.synthesis);
    const rates = new Set(diagnostics.map(item => item?.rate ?? null));
    const synthesis: SynthesisDiagnostics = {
      rate: rates.size === 1 ? diagnostics[0]?.rate ?? null : null,
      attempts: [...new Set(diagnostics.flatMap(item => item?.attempts ?? []))],
      unavailable: [...new Set(diagnostics.flatMap(item => item?.unavailable ?? []))],
      fallbackReason: diagnostics.find(item => item?.fallbackReason)?.fallbackReason ?? null,
    };
    return { synthesis, voice: [...new Set(sources.map(source => source.voice))].join(","),
      engine: [...new Set(sources.map(source => source.engine))].join("+") };
  } };
}

export function speakText(text: string, kind: "auto" | "short" | "long" = "auto", identity: SpeechIdentity = {}, prepared?: PreparedReadStart): LongReadHandle {
  const receivedAt = Date.now();
  let profile: LongReadProfile;
  try { profile = resolveLongReadProfile(kind, text); } catch (error) { prepared?.dispose(); throw error; }
  return speakLongRead(text, profile, receivedAt, identity, prepared);
}

/** Long reads bypass XTTS/F5 truncation and call the Qwen3 clone tier directly. */
export const speakLongRead = (...args: Parameters<typeof speakLongReadAdmitted>): ReturnType<typeof speakLongReadAdmitted> =>
  withVoiceAdmission(() => speakLongReadAdmitted(...args));
function speakLongReadAdmitted(text: string, profile: LongReadProfile, receivedAt = Date.now(), identity: SpeechIdentity = {}, prepared?: PreparedReadStart): LongReadHandle {
  const speechIdentity = { request_id: identity.request_id ?? randomUUID(), text_hash: identity.text_hash ?? normalizedSpeechHash(text) };
  const chars = text.length;
  const requestedClone = profile.requestedClone ?? (profile.engine === "clone");
  let displayText: string;
  try {
    assertSpeakerClear();
    if (!text.trim() || text.length > SPEAK_TEXT_MAX_CHARS) throw new Error("Speech text must contain 1–200,000 characters");
    if (isTTSDisabled()) throw new Error("TTS is disabled");
    displayText = sanitizeTtsText(structuredReadText(text, identity.structuredDisplay));
    if (!displayText.trim()) throw new Error("Speech text is empty after sanitizing");
  } catch (error) { prepared?.dispose(); throw error; }
  const archive = beginSpeechArchive(text, identity.archiveContext);
  /** QPRE1: a prepared chunk 0 is held until the chunk-0 synthesize callback takes it, or disposed at settle. */
  let preparedStart = prepared;
  preemptLongRead("successor");
  const predecessors = [...cancelledLongReadTeardowns];
  const controller = new AbortController();
  const id = `long-read-${process.pid}-${++longReadCounter}`;
  const prebuffer = profile.engine === "clone" && identity.archiveContext?.metadata.request_source === "selection";
  const prosody = structuredReadPlan(displayText, profile, identity.structuredDisplay, prebuffer);
  const prosodyPlan = prosody?.plan;
  const texts = prosodyPlan ? prosodyPlan.chunks.map((chunk) => chunk.text)
    : chunkTextForLongRead(displayText, profile.engine, clonePlaybackSpeed(profile.rate), prebuffer);
  const cloneUtterances = prebuffer ? prosodyPlan?.segments.map(segment => segment.text) ?? texts : undefined;
  const readPlayerPath = texts.length > 1 ? nativeReadPlayerPath() : undefined;
  const readPlayer = readPlayerPath ? new NativeReadPlayer(readPlayerPath, !isDefaultVoiceBarSocketPath(),
    pitchPreservingTempoPlayer() ? resolveBinary("sox", ["/opt/homebrew/bin/sox", "/usr/local/bin/sox"]) : null,
    TEMPO_WSOLA_PARAMS) : undefined;
  // Optional source layout decorates the exact startup/body chunks without changing speech.
  const displays = identity.structuredDisplay?.speechText === displayText
    ? structuredReadDisplay(identity.structuredDisplay, texts, TTS_CHUNK_MAX_CHARS) : [];
  const display = identity.structuredDisplay?.speechText === displayText
    ? structuredReadDisplay(identity.structuredDisplay, [displayText], TTS_CHUNK_MAX_CHARS)[0] : undefined;
  let resolveStarted!: (result: { error?: string }) => void;
  const started = new Promise<{ error?: string }>((resolve) => { resolveStarted = resolve; });
  let failure: string | undefined;
  let audioStarted = false;
  let playedToEnd = false;
  let generation = 1;
  const playerExits: Promise<void>[] = [];
  const handleStarted = () => resolveStarted({});
  let resolveSynthesized!: () => void;
  const synthesized = new Promise<void>((resolve) => { resolveSynthesized = resolve; });
  const handle: OwnedLongRead = { id, get generation() { return generation; }, archive, controller, started, done: Promise.resolve(), playerExited: Promise.resolve(), completion: Promise.resolve({} as { error?: string }),
    wordTimeline: new SpeechWordTimeline(id),
    requestId: speechIdentity.request_id, synthesized, displayText: display?.text ?? displayText,
    pendingChunk: { phase: "preparing", identity: { id, generation },
      info: { id, chunk_index: 0, chunk_count: texts.length, chunk_start_ms: 0 } } };
  activeLongRead = handle;
  longReads.set(id, handle);
  const signal = controller.signal;
  const policy = chunkSynthesisPolicy();
  let prosodyRead: ReturnType<typeof createStructuredProsodyRead> | undefined;
  const prosodyChunk = async (displayChunk: string, index: number): Promise<PreparedChunk> => {
    const result = await prosodyRead!.chunk(index);
    const local = sliceProjection(prosody!.projection, prosody!.plan.chunks[index].read);
    const source = prosodyRead!.provenance(index);
    const needsAlignment = profile.engine === "clone" && source.engine !== "edge-tts";
    return { chunk: { audioFile: result.audioFile, durationMs: result.durationMs, preparedSynthesisMs: result.preparedSynthesisMs,
      wordBoundaries: needsAlignment ? [] : alignWordBoundariesToDisplayText(displayChunk, local.speechText, result.words, local.ranges) },
      ...source, spokenText: result.spokenText,
      ...(needsAlignment ? { projection: local } : {}) };
  };
  const chunkVoices = new Map<string, string>();
  const chunkEngines = new Map<string, string>();
  const chunkAmplitudes = new Map<string, PlaybackAmplitudeExtraction>();
  const chunkAmplitudeCaches = new Map<string, NonNullable<PlaybackMetadata["amplitudeCache"]>>();
  const cloneProjections = new Map<string, ReturnType<typeof projectSpeakableText>>();
  const chunkAlignedWords = new Map<string, AlignedWordBoundary[]>();
  // Swift routes Escape only in active modes. Actual playback resets this clock/text.
  broadcast({ type: "state", state: "speaking", utteranceId: id, text: "Preparing speech…", voice: profile.voice, ...speechIdentity,
    long_read: { id, chunk_index: 0, chunk_count: texts.length, chunk_start_ms: 0, preparing: true,
      ...longReadDocument(displayText, texts),
      ...(display ? { display } : {}) } });
  const run = async () => {
    if (signal.aborted) return;
    // A recording may have begun while the predecessor was settling.
    playbackQueueManager.assertReadSpeakerClear(id);
    prosodyRead = prosodyPlan ? createStructuredProsodyRead(prosodyPlan, profile, signal, policy, preparedStart, { prebuffer }) : undefined;
    // PROSODY: in-flight utterance requests are reaped, and never-delivered files removed, however the read ends.
    try { await runLongRead(texts, id, signal, {
      archiveContext: identity.archiveContext,
      cloneBuffer: cloneUtterances ? {
        speed: clonePlaybackSpeed(profile.rate),
        elapsedMs: Math.max(0, Date.now() - receivedAt),
        // The clone planner renders one utterance per playback chunk.
        chars: cloneUtterances.map(text => text.length),
        requests: cloneUtterances.map(text => splitClonePieces(text).length),
      } : undefined,
      registerSeek: (control) => {
        const advance = (result: SeekResult) => { if (result.outcome === "accept") generation++; return result; };
        handle.seek = { ...control, seek: (offset, preserveWord) => advance(control.seek(offset, preserveWord)), restart: () => advance(control.restart()) };
      },
      canReplay: (chunk) => existsSync(chunk.audioFile),
      prepareSeek: (chunk, offset, seekSignal, preserveWord) => offset < chunk.durationMs
        ? prepareSeekPosition(chunk.audioFile, offset, seekSignal, preserveWord && !!readPlayer) : Promise.resolve({ offsetMs: offset }),
      disposeSeek: disposeSeekSlice,
      seekFailed: error => {
        playbackQueueManager.failPausedWordSeek(id);
        broadcast({ type: "error", source: "seek", message: error instanceof Error ? error.message : String(error), recoverable: true });
      },
      seekCommitted: (offset, requestedOffset) => {
        const word = handle.wordTimeline.wordAt(offset) ?? 0;
        playbackQueueManager.commitPausedWordSeek(id, requestedOffset, offset, word);
        ledgerSeek(id, word);
      },
      onDuration: (totalMs, final) => {
        if (final) resolveSynthesized();
        broadcast({ type: "playback_duration", long_read_id: id, duration_ms: totalMs, final });
      },
      synthesize: async (displayChunk, index, signal) => {
        const synthesisStarted = Date.now();
        // QPRE1: chunk 0 takes the prepared audio exactly once, revalidated; otherwise normal synthesis.
        const lease = index === 0 ? preparedStart : undefined;
        if (lease && !prosodyRead) preparedStart = undefined;
        const result = prosodyRead ? await prosodyChunk(displayChunk, index)
          : lease?.take(preparedStartIdentity(displayChunk, profile, policy))
          ?? await synthesizeLongReadChunk(displayChunk, profile, signal, policy);
        const { audioFile } = result.chunk;
        readPlayer?.prepare(audioFile, currentPlaybackSpeed());
        archive.synthesisDiagnostics(result.synthesis);
        archive.generated(audioFile, result.spokenText ?? result.projection?.speechText ?? displayChunk,
          result.voice, profile.kind ?? "long", result.engine, index, result.chunk.durationMs);
        chunkVoices.set(audioFile, result.voice);
        chunkEngines.set(audioFile, result.engine);
        if (result.projection) cloneProjections.set(audioFile, result.projection);
        if (!signal.aborted && activeLongRead === handle) broadcast(handle.wordTimeline.update(index, displayChunk, result.chunk.durationMs,
          displayTokenBoundaries(displayChunk, result.chunk.wordBoundaries)));
        const amplitudeCache: NonNullable<PlaybackMetadata["amplitudeCache"]> = {};
        chunkAmplitudeCaches.set(audioFile, amplitudeCache);
        const synthesizedAt = Date.now();
        if (index > 0) {
          const decode = startPlaybackAmplitudeEnvelopeExtraction(audioFile);
          signal.addEventListener("abort", decode.cancel, { once: true });
          chunkAmplitudes.set(audioFile, decode);
          void decode.result.then(envelope => {
            amplitudeCache.envelope = envelope;
            signal.removeEventListener("abort", decode.cancel);
            console.error(`[tts] chunk=${index} chars=${displayChunk.length} engine=${result.engine} synthesis_ms=${synthesizedAt - synthesisStarted} waveform_ms=${Date.now() - synthesizedAt}`);
          });
        } else console.error(`[tts] chunk=0 chars=${displayChunk.length} engine=${result.engine} synthesis_ms=${synthesizedAt - synthesisStarted}`);
        return result.chunk;
      },
      play: (chunk, text, info, position) => {
        throwIfAbortedSafe(signal);
        prosodyRead?.chunkAdmitted(info.chunk_index);
        const admission = handle.pendingChunk?.info.chunk_index === info.chunk_index ? handle.pendingChunk : undefined;
        const startPaused = admission?.phase === "paused";
        const startPauseOwner = admission?.phase === "paused" ? admission.owner : undefined;
        handle.pendingChunk = undefined;
        let started = false;
        let resolveStarted!: (value: boolean) => void;
        const start = new Promise<boolean>((resolve) => { resolveStarted = resolve; });
        // PROSODY: if the tail was not needed during prebuffering, measure it on player start.
        const firstAudio = prosodyRead && info.chunk_index === 0 ? prosodyRead : undefined;
        let playback: ReturnType<typeof playAudioNonBlocking>;
        try { playback = playAudioNonBlocking(chunk.audioFile, {
          speechArchive: archive,
          wordTimeline: handle.wordTimeline,
          ...(startPaused ? { startPaused: true, startPauseOwner } : {}),
          ...(admission && admission.phase !== "preparing" && (info.chunk_index > 0 || admission.phase === "resuming" || isReadHeldForAsk()) ? { readAdmission: {
            ...admission.identity, phase: admission.phase, owner: admission.owner } } : {}),
          text, voice: chunkVoices.get(chunk.audioFile) ?? profile.voice, durationMs: chunk.durationMs,
          longRead: { ...info, ...(displays[info.chunk_index] ? { display: displays[info.chunk_index] } : {}) }, speechIdentity,
          wordBoundaries: chunk.wordBoundaries, priority: "normal",
          preparedAmplitude: chunkAmplitudes.get(chunk.audioFile),
          readPlayer,
          readySuccessorAudio: () => position.readySuccessor()?.audioFile,
          readySuccessorTiming: () => {
            const successor = position.readySuccessor();
            if (!successor || chunkAlignedWords.has(successor.audioFile)) return;
            const projection = cloneProjections.get(successor.audioFile);
            if (!projection) return;
            return {
              input: {
                ...projection, audioPath: successor.audioFile, durationMs: successor.durationMs,
                chunkId: [prosodyPlan?.renderIdentity, info.chunk_index + 1].filter(value => value !== undefined).join(":"),
              },
              store: words => { chunkAlignedWords.set(successor.audioFile, words); },
            };
          },
          amplitudeCache: chunkAmplitudeCaches.get(chunk.audioFile),
          cloneProjection: cloneProjections.get(chunk.audioFile),
          prosodyIdentity: prosodyPlan?.renderIdentity,
          alignedWords: chunkAlignedWords.get(chunk.audioFile),
          onAlignedWords: words => chunkAlignedWords.set(chunk.audioFile, words),
          playbackOffsetMs: info.chunk_start_ms + position.offsetMs,
          getUtteranceDurationMs: position.getDurationMs,
          ...(position.isSeek ? { localOffsetMs: position.offsetMs, isSeek: true, seekSliceFile: position.sliceFile } : {}),
          onStarted: (startedAt) => {
            if (!audioStarted) {
              const ms = Math.max(0, startedAt - receivedAt);
              const kind = profile.kind ?? "long";
              const engine = chunkEngines.get(chunk.audioFile) ?? "edge-tts";
              const voice = chunkVoices.get(chunk.audioFile) ?? profile.voice;
              recordFirstAudio(kind, ms, {engine, origin: "speak", fallback: requestedClone && engine === "edge-tts"});
              console.error(`[tts] first_audio_ms=${ms} profile=${kind} engine=${engine} voice=${voice} chars=${chars}`);
            }
            started = true; resolveStarted(true); audioStarted = true; handleStarted();
            firstAudio?.firstAudioStarted(chunk.audioFile);
          },
          onAdvanceRead: identity => {
            if (!signal.aborted && info.chunk_index + 1 < info.chunk_count) {
              handle.pendingChunk = { phase: "preparing", identity,
                info: { id, chunk_index: info.chunk_index + 1, chunk_count: info.chunk_count,
                  chunk_start_ms: info.chunk_start_ms + chunk.durationMs } };
            }
          },
          onCompleted: (outcome) => {
            if (!started) { resolveStarted(false); firstAudio?.firstAudioUnavailable(); }
            if (outcome.status === "failed") failure = `Speech playback failed: ${outcome.reason ?? "player-error"}`;
            // QUEUE1: only a chunk that played to its end counts toward a natural completion.
            playedToEnd = outcome.status === "completed";
          },
        }); } catch (error) { firstAudio?.firstAudioUnavailable(); throw error; }
        playerExits.push(playback.playerExited); void playback.playerExited.catch(() => {});
        const audioExited = playbackQueueManager.audioExited(playback.id);
        return { started: start, exited: playback.exited.then(async outcome => {
          // The shared device can accept the adjacent clip while the previous fence drains.
          // Interrupted playback still waits for physical release before applying a seek.
          if (!readPlayer || outcome.status !== "completed") await audioExited;
          return outcome;
        }),
          interrupt: () => playbackQueueManager.interrupt(playback.id) };
      },
      playbackFinished: () => {
        if (activeLongRead === handle && !signal.aborted && playedToEnd && !hasQueuedSelectionRead?.())
          broadcastPlaybackIdleIfSpeakerClear(undefined, "audio-completion");
      },
      saveHistory: async (audio, { text, missingChunks }) => {
        const combined = ttsFilePath(process.pid, ttsCounter++);
        try {
          if (missingChunks.length) console.error(`[voicelayer] Long-read history audio lacks chunks ${missingChunks.join(",")} of ${texts.length} (stopped before synthesis); text is complete`);
          await assembleLongReadHistory(audio, combined);
          const alignedWords = combineHistoryTimings(audio.map(({ chunk, text }) => ({ text, durationMs: chunk.durationMs,
            aligned: chunkAlignedWords.get(chunk.audioFile), words: displayTokenBoundaries(text, chunk.wordBoundaries) })));
          const historyRef = addToHistory(display?.text ?? text, combined,
            chunkVoices.get(audio[0]?.chunk.audioFile) ?? profile.voice, missingChunks, { alignedWords, display, prosodyIdentity: prosodyPlan?.renderIdentity });
          // T1: the read's occurrence in the heard queue now has its exact retained audio.
          if (historyRef) bindHeardAudio(id, historyRef);
        } catch (error) {
          console.error(`[voicelayer] Long-read history could not be saved: ${error instanceof Error ? error.message : String(error)}`);
        } finally { try { unlinkSync(combined); } catch {} }
      },
      dispose: async (chunk, index) => {
        // PROSODY: chunk 0's tail decode reads this file; it settles before the file goes.
        if (index === 0) await prosodyRead?.settleTail();
        const decode = chunkAmplitudes.get(chunk.audioFile);
        decode?.cancel(); await decode?.result;
        chunkAmplitudes.delete(chunk.audioFile); chunkAmplitudeCaches.delete(chunk.audioFile); cloneProjections.delete(chunk.audioFile);
        chunkAlignedWords.delete(chunk.audioFile); chunkEngines.delete(chunk.audioFile); chunkVoices.delete(chunk.audioFile);
        try { unlinkSpeechAudio(chunk.audioFile); } catch {}
      },
    }, profile.engine === "clone" ? CLONE_CHUNK_POLICY.lookahead : 1); }
    finally { await Promise.all([prosodyRead?.close(), readPlayer?.close()]); }
  };
  const runWithCloneSession = async () => {
    if (profile.engine !== "clone") return run();
    const session = preparedStart?.takeCloneSession() ?? new CloneSynthesisSession();
    try { await session.run(run); } finally { session.close(); }
  };
  // Preserve stopped audio: finish its history/cleanup before a replacement starts.
  handle.done = (predecessors.length ? Promise.all(predecessors).then(runWithCloneSession) : runWithCloneSession()).catch((error) => {
    if (signal.aborted) return;
    failure = error instanceof Error ? error.message : String(error);
    if (activeLongRead === handle) {
      controller.abort();
      playbackQueueManager.cancelUtterance(id);
      broadcast({ type: "error", source: "playback", message: error instanceof Error ? error.message : String(error), recoverable: true });
    }
  }).finally(() => {
    longReads.delete(id);
    // A prepared start the read never reached (stopped first) is released here, exactly once.
    preparedStart?.dispose(); preparedStart = undefined;
    if (!audioStarted) resolveStarted({ error: failure ?? "Speech stopped before playback" });
    const owned = activeLongRead === handle;
    if (owned) activeLongRead = undefined;
    // QUEUE1: a natural end may start the next queued read before the idle edge, so the pill never blinks idle.
    // A player interruption can end the runner without aborting the read.
    if (!signal.aborted && !playedToEnd) failure ??= "Speech playback incomplete";
    const outcome = signal.aborted ? "stopped" : failure ? "failed" : "completed";
    try { archive.finish(failure ? "failed" : signal.aborted && !audioStarted ? "cancelled" : outcome, failure ? "SPEECH_FAILED" : signal.aborted ? "USER_STOP" : "PLAYBACK_COMPLETED"); }
    catch { console.error("[speech] terminal archive write failed"); }
    finally {
      try { playbackQueueManager.settleRead(id, outcome === "completed", () => longReadSettledListener?.(speechIdentity.request_id, outcome)); } catch (error) {
        console.error(`[voicelayer] Read queue settle failed: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        if (owned && !activeLongRead && playbackQueueManager.getDepthForHealth() === 0) broadcastPlaybackIdleIfSpeakerClear();
      }
    }
  });
  handle.playerExited = handle.done.then(async () => { await Promise.all(playerExits); }); holdVoiceAdmission(handle.playerExited.finally(() => settleSpeechArchivesForUpdate(archive)));
  handle.completion = handle.done.then(() => failure ? { error: failure } : signal.aborted ? { stopped: true } : {});
  void handle.playerExited.catch(() => {});
  return { id, get generation() { return handle.generation; }, done: handle.done, playerExited: handle.playerExited, started, completion: handle.completion };
}

/** Restart the active audio job without resolving its blocking playback handle. */
export function restartPlayback(): boolean {
  // CLICK2: a read paused before its first chunk is already at zero; Replay means play it.
  const preparing = preparationParkedRead();
  if (preparing?.pendingChunk?.info.chunk_index === 0) {
    const admission = preparing.pendingChunk;
    preparing.pendingChunk = { ...admission, phase: "resuming",
      owner: admission.phase === "preparing" ? "user" : admission.owner,
      identity: { id: nextPlaybackId(), generation: admission.identity.generation + 1 } };
    return true;
  }
  // A paused long read restarts through its runner at global zero, never only its parked chunk.
  if (activeLongRead && (!playbackQueueManager.isPaused() || playbackQueueManager.isPaused(activeLongRead.id))) {
    // Keep the utterance, synthesis, played ranges and physical exit fences owned by
    // the long-read runner. Restarting only its queued chunk loses global zero.
    const result = activeLongRead.seek?.restart();
    if (result?.outcome === "accept") activeLongRead.pendingChunk = undefined;
    if (result?.outcome === "accept") return true;
    broadcast({ type: "error", source: "seek", message: result?.reason ?? "Replay prefix audio unavailable", recoverable: true });
    return false;
  }
  return playbackQueueManager.restart();
}

export class QueuedPlaybackController implements PlaybackController {
  play(audioFile: string, metadata?: PlaybackMetadata): QueuedPlaybackHandle {
    return playAudioNonBlocking(audioFile, metadata);
  }

  waitForIdle(): Promise<void> {
    return awaitCurrentPlayback();
  }

  stop(): boolean {
    return stopPlayback();
  }

  getQueueDepth(): number {
    return getPlaybackQueueDepth();
  }
}

/**
 * Speak text aloud via three-tier TTS:
 *   1. Cloned voice → Qwen3-TTS daemon (localhost:8880)
 *   2. Preset/default → edge-tts (Python CLI)
 *   3. Text-only (on failure)
 *
 * NON-BLOCKING: Returns as soon as synthesis is done. Audio plays in background.
 * The audio file is saved to the ring buffer for replay.
 *
 * @param text - Text to speak
 * @param options.rate - Rate override (e.g., "-10%", "+5%"). If omitted, uses profile settings, then mode/env defaults.
 * @param options.mode - Voice mode name for auto-rate selection (announce/brief/consult/converse).
 * @param options.voice - Voice name (profile name or raw edge-tts voice). If omitted, uses default.
 * @param options.waitForPlayback - If true, wait for audio playback to finish (used in converse mode before recording).
 */
export const speak = async (...args: Parameters<typeof speakAdmitted>): ReturnType<typeof speakAdmitted> =>
  withAsyncVoiceAdmission(() => speakAdmitted(...args)).catch(error => {
    if (error instanceof VoiceAdmissionCancelledError) throw new SpeechPreparationStoppedError();
    throw error;
  });
async function speakAdmitted(
  text: string,
  options?: TextToSpeechOptions,
): Promise<TextToSpeechResult> {
  if (!text?.trim()) return {};
  const controller = new AbortController();
  const archive = beginSpeechArchive(text, options?.archiveContext);
  speechPreparations.add(controller);
  preparationArchives.set(controller, archive);
  let settle!: () => void;
  const settlement = new Promise<void>(resolve => { settle = resolve; });
  speechPreparationSettlements.add(settlement);
  holdVoiceAdmission(settlement.then(() => settleSpeechArchivesForUpdate(archive)));
  let playback: QueuedPlaybackHandle | undefined;
  const onQueued = options?.onPlaybackQueued;
  const onCompleted = options?.onPlaybackComplete;
  const cancelOwned = () => {
    controller.abort(options?.signal?.reason);
    if (playback) cancelPlayback({ id: playback.id });
  };
  options?.signal?.addEventListener("abort", cancelOwned, { once: true });
  if (options?.signal?.aborted) cancelOwned();
  try {
    throwIfAbortedSafe(controller.signal);
    const result = await prepareSpeech(text, { ...options, speechArchive: archive,
      onPlaybackQueued: handle => {
        playback = handle;
        if (controller.signal.aborted) cancelPlayback({ id: handle.id });
        onQueued?.(handle);
      },
      onPlaybackComplete: outcome => {
        try { archive.finish(outcome.status === "completed" ? "completed" : outcome.status === "failed" ? "failed" : "stopped",
          outcome.status === "completed" ? "PLAYBACK_COMPLETED" : outcome.status === "failed" ? "PLAYER_FAILED" : "USER_STOP"); }
        catch { console.error("[speech] terminal archive write failed"); }
        finally { onCompleted?.(outcome); }
      } }, controller.signal);
    if (!result.engine && !result.playbackId) archive.finish("failed", result.textOnly ? "SYNTH_FAILED" : "REJECTED");
    return result;
  } catch (error) {
    // Stop before audio is cancellation, consistently with long-read preparation.
    const stoppedPreparing = controller.signal.aborted || error instanceof SpeechPreparationStoppedError;
    archive.finish(stoppedPreparing ? "cancelled" : "failed",
      stoppedPreparing ? "USER_STOP_PREPARING" : isSpeakerOutputRefusedError(error) ? "REJECTED" : "SYNTH_FAILED");
    throw error;
  } finally {
    speechPreparations.delete(controller);
    preparationArchives.delete(controller);
    const finish = () => {
      options?.signal?.removeEventListener("abort", cancelOwned);
      speechPreparationSettlements.delete(settlement); settle();
    };
    // Preparation may enqueue after a waiter's queue snapshot has drained. Keep
    // this operation's barrier through its player, without adopting newer speech.
    if (playback) void playback.playerExited.then(finish, finish);
    else finish();
  }
}

async function prepareSpeech(
  text: string,
  options: SpeechOptions | undefined,
  signal: AbortSignal,
): Promise<TextToSpeechResult> {
  const receivedAt = Date.now();
  const chars = text?.length ?? 0;
  if (!text?.trim()) return {};
  assertSpeakerClear();
  preemptLongRead(options?.mode === "converse" ? (isCaptureAdmissionReserved() ? "ask" : "converse") : "external");
  if (cancelledLongReadTeardowns.size) {
    await Promise.all([...cancelledLongReadTeardowns]);
    throwIfAbortedSafe(signal);
    assertSpeakerClear();
  }

  // SSML injection defense — strip tags before any TTS engine
  text = sanitizeTtsText(text);

  // VoiceBar must show the caller's text, while engines receive the phonetic
  // form. Keep these values separate for the remainder of the pipeline.
  const displayText = text;

  // Check if TTS is disabled
  if (isTTSDisabled()) {
    console.error("[voicelayer] TTS disabled via flag file — skipping speech");
    return {};
  }

  // Resolve voice — determines engine (cloned vs edge-tts)
  const profile = resolveSpeakProfile(options?.profile ?? "short", text);
  const selectedVoice = options?.voice ?? profile.voice;
  const requireClone = requireClonedVoiceEnabled(options);
  let resolved: ReturnType<typeof resolveVoice>;
  try {
    resolved = resolveVoice(selectedVoice, options?.voice !== undefined || profile.engineSource === "default" ? undefined : profile.engine);
  } catch (error) {
    if (!(error instanceof VoiceProfileUnavailableError) || requireClone) throw error;
    const warning = `Cloned voice "${selectedVoice}" is missing — falling back to edge-tts (${TTS_DEFAULTS.voice})`;
    console.error(`[voicelayer] ${warning}`);
    options?.speechArchive?.synthesisFallback("clone_profile_missing");
    options?.speechArchive?.synthesisUnavailable("clone-profile");
    resolved = {voice: TTS_DEFAULTS.voice, engine: "edge-tts", warning};
  }
  // Keep engine-specific text and ranges together, including clone→Edge fallback.
  const rules = pronunciationRules();
  const projection = projectSpeakableText(displayText, rules, resolved.engine === "cloned" ? "clone" : "edge");
  const spokenText = projection.speechText;
  const edgeProjection = resolved.engine === "edge-tts" ? projection : projectSpeakableText(displayText, rules, "edge");
  const requestedClone = profile.engine === "clone" || resolved.engine === "cloned";
  const cloneRate = options?.rate ??
    (profile.engine === "clone" || profile.rateSource === "environment" ? profile.rate : undefined);
  const cloneOptions = () => ({...options, rate: cloneRate, generatedEngine: audioEngine});
  let audioEngine = "edge-tts";
  let audioVoice = resolved.voice;
  const onPlaybackStart = options?.onPlaybackStart;
  let firstAudio = false;
  options = {
    ...options,
    profile: profile.kind,
    rate: options?.rate ?? (resolved.engine === "edge-tts" && profile.rateSource === "settings" && profile.engine !== "clone" ? profile.rate : undefined),
    onPlaybackStart: (startedAt) => {
      if (!firstAudio) {
        firstAudio = true;
        const ms = Math.max(0, startedAt - receivedAt);
        recordFirstAudio(profile.kind, ms, {engine: audioEngine,
          origin: options?.measurementOrigin ?? "speak", fallback: requestedClone && audioEngine === "edge-tts"});
        console.error(`[tts] first_audio_ms=${ms} profile=${profile.kind} engine=${audioEngine} voice=${audioVoice} chars=${chars}`);
      }
      onPlaybackStart?.(startedAt);
    },
  };

  // Fail-closed gate: when a cloned voice is MANDATED, an unregistered profile
  // must BLOCK rather than silently downgrade to a preset/system voice.
  // resolved.engine === "cloned" iff resolveVoice's Tier 1 hasClonedProfile()
  // matched, so this is the inline equivalent of assertRegisteredClone() (the
  // standalone export callers can use to pre-validate a reference before speak).
  if (requireClone && resolved.engine !== "cloned") {
    throw new VoiceProfileUnavailableError(
      selectedVoice,
      "missing-profile",
    );
  }

  const speakingText = displayText;

  // Context-aware shortcut: short announcements use edge-tts for speed.
  // Skipped when a clone is mandated — a required clone must not be downgraded.
  if (
    resolved.engine === "cloned" &&
    !requireClone &&
    (options?.voice !== undefined || profile.engineSource !== "settings") &&
    options?.mode === "announce" &&
    spokenText.length < 50
  ) {
    audioVoice = resolved.fallbackVoice || defaultVoice();
    return speakWithEdgeTTS(
      edgeProjection.speechText,
      resolved.fallbackVoice || defaultVoice(),
      options,
      resolved.warning,
      displayText,
      edgeProjection.ranges,
      signal,
    );
  }

  // Cloned voice → multi-engine synthesis cascade
  if (resolved.engine === "cloned") {
    const profile = loadProfile(resolved.voice);
    const profileAssetVoice = profile?.directory_name || resolved.voice;

    // Tier 0: XTTS-v2 fine-tuned (best quality -- captures cadence + timbre)
    if (isXTTSAvailable(profileAssetVoice) && profile?.reference_clip) {
      options?.speechArchive?.synthesisAttempt("xtts-v2");
      const wavPath = await synthesizeXTTS(
        spokenText,
        profileAssetVoice,
        profile.reference_clip,
        signal,
      );
      if (signal.aborted && wavPath) { try { unlinkSync(wavPath); } catch {} }
      throwIfAbortedSafe(signal);
      const mp3Path = wavPath ? convertWavToMp3(wavPath) : null;
      if (mp3Path) {
        audioEngine = "xtts-v2";
        const playback = await playClonedAudio(
          mp3Path,
          displayText,
          `xtts:${resolved.voice}`,
          speakingText,
          resolved.voice,
          projection,
          cloneOptions(),
          signal,
        );
        return {
          warning: resolved.warning,
          displayText,
          engine: "xtts-v2",
          voice: resolved.voice,
          ...playback,
        };
      }
      options?.speechArchive?.synthesisFallback("clone_synthesis_failed");
      console.error(
        `[voicelayer] XTTS inference failed for "${resolved.voice}" -- trying F5-TTS`,
      );
    } else {
      options?.speechArchive?.synthesisUnavailable("xtts-v2");
    }

    // Tier 1a: F5-TTS MLX (local zero-shot, no daemon needed)
    if (
      profile?.engine === "f5-tts-mlx" &&
      isF5TTSAvailable() &&
      profile.reference_clip &&
      profile.reference_text
    ) {
      options?.speechArchive?.synthesisAttempt("f5-tts-mlx");
      const wavPath = await synthesizeF5TTS(
        spokenText,
        profile.reference_clip,
        profile.reference_text,
        { signal },
      );
      if (signal.aborted && wavPath) { try { unlinkSync(wavPath); } catch {} }
      throwIfAbortedSafe(signal);
      const mp3Path = wavPath ? convertWavToMp3(wavPath) : null;
      if (mp3Path) {
        audioEngine = "f5-tts-mlx";
        const playback = await playClonedAudio(
          mp3Path,
          displayText,
          `f5tts:${resolved.voice}`,
          speakingText,
          resolved.voice,
          projection,
          cloneOptions(),
          signal,
        );
        return {
          warning: resolved.warning,
          displayText,
          engine: "f5-tts-mlx",
          voice: resolved.voice,
          ...playback,
        };
      }
      options?.speechArchive?.synthesisFallback("clone_synthesis_failed");
      console.error(
        `[voicelayer] F5-TTS synthesis failed for "${resolved.voice}" -- trying Qwen3 daemon`,
      );
    } else {
      options?.speechArchive?.synthesisUnavailable("f5-tts-mlx");
    }

    // Tier 1b: Qwen3-TTS daemon (HTTP-based zero-shot)
    options?.speechArchive?.synthesisAttempt("qwen3-tts");
    const ttsFile = ttsFilePath(process.pid, ttsCounter++);
    // A cloned voice keeps its own pace today; the profile rate is passed for the source to own later.
    const playback = await withCloneSynthesisSession(async () => {
      const cloned = options?.mode === "converse"
        ? (await narrateBounded("clone", spokenText, resolved.voice, options?.rate ?? "+0%", ttsFile, signal)) !== null
        : await narrateClone(spokenText, resolved.voice, options?.rate ?? "+0%", ttsFile, signal);
      throwIfAbortedSafe(signal);
      if (!cloned) return undefined;
      audioEngine = "qwen3-tts";
      return playClonedAudio(
        ttsFile,
        displayText,
        `cloned:${resolved.voice}`,
        speakingText,
        resolved.voice,
        projection,
        cloneOptions(),
        signal,
      );
    });
    if (playback) {
      return {
        warning: resolved.warning,
        displayText,
        engine: "qwen3-tts",
        voice: resolved.voice,
        ...playback,
      };
    }

    options?.speechArchive?.synthesisFallback("clone_synthesis_failed");

    // All cloned engines failed. Fail-closed when the clone is mandated;
    // otherwise keep the resilient edge-tts fallback.
    if (requireClone) {
      throw new VoiceProfileUnavailableError(
        resolved.voice,
        "synthesis-failed",
      );
    }
    console.error(
      `[voicelayer] Cloned voice "${resolved.voice}" unavailable — falling back to edge-tts (${resolved.fallbackVoice})`,
    );
    audioVoice = resolved.fallbackVoice || defaultVoice();
    return speakWithEdgeTTS(
      edgeProjection.speechText,
      resolved.fallbackVoice || defaultVoice(),
      options,
      undefined,
      displayText,
      edgeProjection.ranges,
      signal,
    );
  }

  // Tier 2: Preset/default → edge-tts
  if (!requestedClone && options?.mode === "converse") {
    resolved.voice = edgeVoiceForText(displayText, resolved.voice);
    audioVoice = resolved.voice;
  }
  return speakWithEdgeTTS(
    edgeProjection.speechText,
    resolved.voice,
    options,
    resolved.warning,
    displayText,
    edgeProjection.ranges,
    signal,
  );
}

/**
 * Synthesize and play via edge-tts (Python CLI).
 * Extracted from speak() to allow fallback from cloned voice failure.
 */
async function speakWithEdgeTTS(
  spokenText: string,
  voice: string,
  options?: SpeechOptions,
  warning?: string,
  displayText: string = spokenText,
  ranges?: ProjectionRange[],
  signal?: AbortSignal,
): Promise<TextToSpeechResult> {
  // Profile file rates enter as explicit options; otherwise preserve mode > env > default.
  let rate =
    options?.rate ??
    (options?.mode ? MODE_RATES[options.mode] : undefined) ??
    defaultRate();

  // Auto-slow for long text
  rate = adjustRateForLength(rate, spokenText.length);
  options?.speechArchive?.synthesisConfiguredRate(rate);
  options?.speechArchive?.synthesisAttempt("edge-tts");

  const ttsFile = ttsFilePath(process.pid, ttsCounter++);
  const scriptPath = new URL("../scripts/edge-tts-words.py", import.meta.url)
    .pathname;
  const tempChunkFiles: string[] = [];
  let wordBoundaries: WordBoundary[] = [];

  // Lane B: an Ask prompt is planned as bounded utterances with pauses (one assembled file).
  const bounded = options?.mode === "converse" && planUtterances(spokenText).length > 1;
  const textChunks = bounded ? [spokenText] : chunkTextForTTS(spokenText);
  try {
    if (textChunks.length === 1) {
      const synthesized = bounded ? await (async () => {
        const audio = await narrateBounded("edge", spokenText, voice, rate, ttsFile, signal);
        if (!audio) throw new EdgeSynthesisUnavailableError("the narration source has no edge voice");
        return audio;
      })() : await narrateEdge(textChunks[0], voice, rate, ttsFile, signal);
      throwIfAbortedSafe(signal);
      wordBoundaries = synthesized.wordBoundaries;
    } else {
      const synthesizedChunks: SynthesizedChunk[] = [];

      for (const [index, chunk] of textChunks.entries()) {
        const chunkFile = ttsFile.replace(".mp3", `.chunk${index}.mp3`);
        tempChunkFiles.push(chunkFile);
        synthesizedChunks.push(
          await narrateEdge(chunk, voice, rate, chunkFile, signal),
        );
        throwIfAbortedSafe(signal);
        options?.speechArchive?.generated(chunkFile, chunk, voice, options?.profile ?? "short", "edge-tts", index, synthesizedChunks.at(-1)?.durationMs ?? null);
      }

      concatenateMp3Files(
        synthesizedChunks.map((chunk) => chunk.audioFile),
        ttsFile,
      );
      wordBoundaries = mergeWordBoundaryChunks(synthesizedChunks);
    }
  } catch (error) {
    const textOnlyAllowed = error instanceof EdgeSynthesisUnavailableError && options?.textOnlyOnSynthesisFailure &&
      !options.textOnlyOnSynthesisFailure.aborted && !signal?.aborted;
    if (!signal?.aborted && !textOnlyAllowed) broadcast({
      type: "error", source: "playback",
      message: "TTS synthesis failed (edge-tts)",
      recoverable: true,
    });
    broadcastPlaybackIdleIfSpeakerClear();
    for (const file of tempChunkFiles) {
      try {
        unlinkSpeechAudio(file);
      } catch {}
      try {
        unlinkSync(file.replace(".mp3", ".meta.ndjson"));
      } catch {}
    }
    try {
      unlinkSpeechAudio(ttsFile);
    } catch {}
    if (textOnlyAllowed) {
      console.error("[voicelayer] Ask synthesis unavailable; continuing with a text-only prompt");
      return { textOnly: true, displayText, warning: "Speech unavailable; question shown as text." };
    }
    throw error;
  }

  for (const file of tempChunkFiles) {
    try {
      unlinkSpeechAudio(file);
    } catch {}
  }

  wordBoundaries = alignWordBoundariesToDisplayText(
    displayText,
    spokenText,
    wordBoundaries,
    ranges,
  );

  // Pass metadata to queue — broadcasting happens when audio actually starts
  let proc: QueuedPlaybackHandle;
  let audioArtifact: TextToSpeechResult["audioArtifact"];
  try {
    throwIfAbortedSafe(signal);
    assertSpeakerClear();
    audioArtifact = captureAudioArtifact(
      ttsFile,
      options?.captureAudioArtifact,
    );
    const durationMs = Math.max(probeAudioDurationMs(ttsFile) ?? 0, inferBoundaryEndMs(wordBoundaries)) || undefined;
    if (textChunks.length === 1) options?.speechArchive?.generated(ttsFile, textChunks[0], voice, options?.profile ?? "short", "edge-tts", 0, durationMs ?? null);
    else options?.speechArchive?.keepAudio(ttsFile, durationMs ?? null);
    const historyRef = addToHistory(displayText, ttsFile, voice, [], { wordBoundaries });
    proc = playAudioNonBlocking(ttsFile, {
      speechArchive: options?.speechArchive,
      text: displayText,
      voice,
      ...(historyRef ? { historyRef } : {}),
      wordBoundaries: wordBoundaries.length > 0 ? wordBoundaries : undefined,
      priority: playbackPriorityForMode(options?.mode),
      durationMs,
      nextState: options?.mode === "converse" ? "recording" : undefined,
      onStarted: options?.onPlaybackStart,
      onQueued: options?.onPlaybackQueued,
      onCompleted: options?.onPlaybackComplete,
    });
  } catch (err) {
    try {
      unlinkSpeechAudio(ttsFile);
    } catch {}
    throw err;
  }
  void proc.playerExited.then(() => {
    try {
      unlinkSpeechAudio(ttsFile);
    } catch {}
  }, () => {});

  const playbackOutcome = options?.waitForPlayback
    ? await proc.exited
    : undefined;

  return {
    warning,
    displayText,
    engine: "edge-tts",
    voice,
    audioArtifact,
    playbackId: proc.id,
    ...(playbackOutcome ? { playbackOutcome } : {}),
  };
}

export class VoiceLayerTextToSpeechBackend implements TextToSpeechBackend {
  speak(
    text: string,
    options?: TextToSpeechOptions,
  ): Promise<TextToSpeechResult> {
    return speak(text, options);
  }
}
