import { isPlaybackSpeed } from "./playback/session";
import type { StructuredChunkDisplay } from "./tts/structured-display";
/**
 * Socket protocol types for VoiceLayer <-> Voice Bar communication.
 *
 * Transport: Unix domain socket at /tmp/voicelayer.sock (Voice Bar is server, MCP is client).
 * Framing: Newline-delimited JSON (NDJSON) -- one JSON object per line, \n terminated.
 *
 * Both the Bun socket client and SwiftUI Voice Bar server must agree on these types.
 */

import { validTTSSetting } from "./tts-settings";
import { PROCESSING_KEYS } from "./processing-settings";
import type { WhisperPerformanceEffort } from "./whisper-performance";
import type { WhisperModelResidency, WhisperModelStatus } from "./model-status";
import type { DictationReceiptMetadata } from "./dictation-receipt";
import { parseRecorderSource, type RecorderSource } from "./voicebar-recorder";
import type { STTDictionaryDisplayEntry } from "./stt-vocabulary-store";
import { DEVICE_LOSS_REASONS, type DeviceLossReason, type MicLossReason } from "./mic-disconnect";
import {
  PLAYBACK_AMPLITUDE_MAX_EVENT_SAMPLES,
  type PlaybackAmplitudeEnvelope,
} from "./playback-amplitude";

// --- Events: VoiceLayer → Voice Bar ---

export type UpdateGateDrainEvent = { type: "update_gate_drain"; action: "drain" | "quit"; id: string; pid: number; incarnation: string;
  lease: import("./update-gate").UpdateGateLease; mac: string };

export type VoiceLayerState =
  | "idle"
  | "speaking"
  | "recording"
  | "transcribing";

export interface RecordingJobIdentity {
  take_id?: string;
  job_kind?: "live" | "history";
}
export interface RecordingJobsSnapshot {
  recording_jobs?: { take_id: string; kind: "live" | "history"; phase: "capturing" | "draining" | "queued" | "processing" | "delivering" | "failed" }[];
  capture_error?: string | null;
  processing_count?: number;
  mic_take_id?: string | null;
}

export interface StateEvent extends RecordingJobIdentity, RecordingJobsSnapshot {
  /** Owned Ask prompt has physically exited; F5 is about to take the microphone. */
  ask_cancelled_for_dictation?: boolean;
  type: "state";
  /** Word-seek identity; stable across this utterance's chunks and seeks. */
  utteranceId?: string;
  state: VoiceLayerState;
  /** Present when state is "speaking" — the text being spoken. */
  text?: string;
  display?: StructuredChunkDisplay;
  /** Original request identity, stable across preparation, chunks and seeks. */
  request_id?: string;
  text_hash?: string;
  /** Present when state is "speaking" — the voice being used. */
  voice?: string;
  /** Identity of the exact retained audio, echoed only by readback seeks. */
  readback_id?: string;
  /** Global utterance position at player start (including normal chunk handoffs). */
  playback_offset_ms?: number;
  /** This Mac's uptime at read-global audio position zero, at the current rate. */
  playback_clock_origin_uptime_ms?: number;
  /** The playing job and its control generation, so pause/resume and their events bind to this exact player (P16). */
  playback_id?: string;
  generation?: number;
  /** Ask's real player temporarily owns the surface; the paused read stays parked. */
  preserves_paused_read?: boolean;
  /** Capture admission released: restore only the named paused presentation, without audio. */
  restores_paused_read?: boolean;
  /** Previous Read lends the surface to this player; its correlated return is already paused. */
  previous_read_return?: { from_playback_id: string; offset_ms: number; pause_owner: "user" };
  /** The read whose presentation is temporarily lent to Previous Read. */
  previous_read_hold?: { playback_id: string; generation: number; utterance_id?: string };
  /** Synthesized duration available for seeking; grows during long reads. */
  duration_ms?: number;
  /** This player's whole audio (chunk or utterance), measured from long_read.chunk_start_ms (0 without one). */
  chunk_duration_ms?: number;
  /** Lane B: audio ms per wall ms for this player (absent = 1×). The client clock runs at this speed. */
  playback_rate?: number;
  /** Lane B: the NarrationSource that produced this narration ("voicelayer-engines" today, "narrationlayer" later). */
  narration_source?: string;
  /** Lane B: why this edge moves the clock (a seek, a resume, a replay, or a resync of a lost edge). A client clock
   * never moves backwards for an edge without one. */
  reanchor?: "seek" | "resume" | "replay" | "resync";
  /** Present when state is "transcribing" after a capture: decoded audio length the STT deadline scales with. */
  stt_audio_ms?: number;
  /** Retained span a readback-scope seek can reach once this read ends (≤ duration_ms when stopped early). */
  readback_duration_ms?: number;
  /** Chunk-local playback clock; additive global position for future seek clients. */
  long_read?: {
    id: string;
    chunk_index: number;
    chunk_count: number;
    chunk_start_ms: number;
    /** Activates existing Stop/Escape UI before first audio; no audio clock yet. */
    preparing?: boolean;
    /** P14b: bounded current-chunk layout; never replaces text or measured subtitle rows. */
    display?: StructuredChunkDisplay;
    /** TELE1, Preparing only: the whole display document, sent once, and each chunk's first token index in it. */
    text?: string;
    chunk_word_starts?: number[];
    /** Present once every chunk is synthesized: duration_ms is the read's final total. */
    estimated_total_ms?: number;
  };
  /** Fixed-window RMS truth for the audio file that just started playing. */
  playback_amplitude?: PlaybackAmplitudeEnvelope;
  /** Atomic first-player timing; late measured subtitles replace startup estimates. */
  initial_timing?: SubtitleEvent;
  /** Present when state is "recording" — the recording mode. */
  mode?: "vad" | "ptt";
  /** Present when state is "recording" with VAD — the silence mode. */
  silence_mode?: "quick" | "standard" | "thoughtful";
  /**
   * Source of idle events — lets Voice Bar distinguish playback-end from recording-end.
   * AIDEV-NOTE: Without this, a queued voice_speak audio finishing during a bar-initiated
   * recording resets barInitiatedRecording before the transcription arrives, killing paste.
   */
  source?: "playback" | "recording";
  /** Immediate follow-up after playback completion (voice_ask converse flow). */
  next_state?: "recording";
  /**
   * Present when state is "recording" — true when the capture was started from the Voice Bar
   * (F5/dictation), false when it belongs to a remote MCP caller.
   * AIDEV-NOTE: Voice Bar cannot otherwise distinguish a remote-initiated capture from a
   * dropped-ack F5 press, so its late-record-start recovery claims the remote capture and
   * auto-pastes the answer into the frontmost app instead of returning it to the blocked caller.
   * The 10s recovery window makes that a race, which is why the symptom was intermittent.
   * Sent as a derived boolean, not the raw source token, to keep the UI layer presentation-only
   * (see BoundaryContractTests). Live repro 2026-07-26 12:55:30 (466 chars pasted into Preview).
   */
  bar_owned?: boolean;
  /** MICDROP2: this capture's generation; `input_device_lost` must name it. Recording state only. */
  capture_id?: number;
}

export interface SpeechEvent {
  type: "speech";
  /** true = voice activity detected, false = silence detected. */
  detected: boolean;
}

export interface TranscriptionEvent extends RecordingJobIdentity {
  delivery_id?: string;
  type: "transcription";
  text: string;
  /** true = partial/streaming result, false = final result. */
  partial?: boolean;
  /** Archived VoiceBar recording audio used to produce this transcript. */
  recording_path?: string;
  /** Original archive creation time (ISO-8601), preserved across re-transcription. */
  recording_created_at?: string;
  /** True only for the newest published dictation archive, checked at delivery. */
  recording_is_latest?: boolean;
  /** Durations for a newly completed, archived VoiceBar dictation. */
  dictation_receipt?: DictationReceiptMetadata;
  /** Whether the optional LLM polish layer produced the final candidate. */
  polished?: boolean;
  /** Outcome of the polish attempt; rejected means the safety gate kept cleaned text. */
  polish_status?: "partial" | "skipped" | "unavailable" | "shadowed" | "applied" | "rejected" | "failed";
  /** Why the cleaned fallback was used when polished is false. */
  polish_reason?: string;
}

/**
 * An archived recording's metadata changed after its transcript was delivered (F1: the spoken length is measured
 * after paste). VoiceBar drops its cached History copy of that entry; it is not a transcript and pastes nothing.
 */
export interface ArchiveMetadataUpdatedEvent {
  type: "archive_metadata_updated";
  recording_path: string;
}

export interface TranscriptionStatusEvent {
  type: "transcription_status";
  status: "warming" | "transcribing";
  message: string;
}

export interface PolishDegradedEvent {
  type: "polish_degraded";
  reason: "missing-binary" | "launch-timeout" | "launch-failed";
  hint: string;
}

export interface PolishReadyEvent {
  type: "polish_ready";
}

export interface AudioLevelEvent {
  type: "audio_level";
  /** RMS audio level 0.0–1.0. */
  rms: number;
}

export interface ErrorEvent {
  type: "error";
  /** Playback failures remain actionable while a returned read shares the UI with Ask processing. */
  source?: "seek" | "playback";
  message: string;
  /** true = transient error (will recover), false = needs user action. */
  recoverable: boolean;
  /** true = surface this error even during a bar-initiated recording. */
  show_during_bar_recording?: boolean;
  /** Machine-readable capture failure signal for VoiceBar daemon supervision. */
  capture_failure?: "broken-mic";
}

/** MICDROP2/3: the input device was lost mid-recording, observed at `at_ms`; every byte is still decoded. */
export interface MicDisconnectedEvent {
  type: "mic_disconnected";
  at_ms: number;
  reason: MicLossReason;
  /** "Mic disconnected at m:ss": the same note History shows. */
  message: string;
}

/** Word boundary from edge-tts WordBoundary event. */
export interface WordBoundary {
  /** Offset from start of audio in milliseconds. */
  offset_ms: number;
  /** Duration of the word in milliseconds. */
  duration_ms: number;
  /** The word text. */
  text: string;
}

/** Upsert words at wordOffset; times are absolute milliseconds in this utterance.
 * Only synthesized chunks are published. Later alignment replaces the same indices. */
export interface SpeechWordsEvent {
  type: "speech_words";
  utteranceId: string;
  wordOffset: number;
  words: { text: string; startMs: number; endMs: number }[];
  approximate: boolean;
}

/** Display-token identity is assigned before visual wrapping. Unknown timing
 * stays explicitly null; neither row order nor array compaction is identity. */
export interface AlignedWordBoundary {
  word_index: number;
  text: string;
  /** Chunk-local playback milliseconds, already adjusted for the player rate. */
  offset_ms: number | null;
  duration_ms: number | null;
  /** Startup/interpolated timing or an Edge seek anchor (may be zero-length), not measured. */
  estimated?: true;
}

/** Legacy Edge events are unchanged. Nullable updates may arrive during playback.
 * New events leave words empty so old apps safely render the chunk untimed.
 * New apps prefer aligned_words, matching exact display text and word_index.
 * The caller owns request/chunk/audio/rate freshness before publishing. */
export type SubtitleEvent = { type: "subtitle";
  /** Compact startup estimate's end offset when full rows would crowd the state frame. */
  estimated_duration_ms?: number;
  /** Leading silence before a compact startup estimate, in chunk-local audio ms. */
  estimated_start_ms?: number;
} & (
  | { words: WordBoundary[]; aligned_words?: never }
  | { words: []; aligned_words: AlignedWordBoundary[]; /** Chunk-local audio length: interpolation never passes it. */ duration_ms?: number }
);

export type PlaybackPriority =
  | "critical"
  | "high"
  | "normal"
  | "low"
  | "background";

export interface QueueItemSnapshot {
  text: string;
  voice: string;
  priority: PlaybackPriority;
  is_current: boolean;
  /** Progress of the current item from 0.0 to 1.0. Queued items stay at 0. */
  progress: number;
}

export interface QueueEvent {
  type: "queue";
  /** Total queued + currently playing items. */
  depth: number;
  /** Ordered queue snapshot: current item first, then pending items. */
  items: QueueItemSnapshot[];
}

export type PlaybackOutcomeStatus =
  | "completed"
  | "interrupted"
  | "skipped"
  | "failed";

export type PlaybackOutcomeReason =
  | "stopped"
  | "barge-in"
  | "expired"
  | "collapsed"
  | "refused"
  | "resume-refused"
  | "player-error"
  | "replaced";

export interface PlaybackOutcomeEvent {
  type: "playback_outcome";
  playback_id: string;
  status: PlaybackOutcomeStatus;
  reason?: PlaybackOutcomeReason;
  stopped_at_ms: number;
  duration_ms?: number;
  progress: number;
  /** Zero-based word active at the stopped position, when available. */
  word_index?: number;
  word_count?: number;
}

/** A long read's synthesized total grew mid-chunk; `final` once every chunk exists. */
export interface PlaybackDurationEvent {
  type: "playback_duration";
  long_read_id: string;
  duration_ms: number;
  final: boolean;
}

/** A parked utterance's frozen cursor; `resumed` is sent only when a player actually starts. */
export interface PlaybackStateEvent {
  type: "playback_state";
  state: "paused" | "resumed";
  playback_id: string;
  generation: number;
  /** Global utterance position (chunk start + chunk-local offset). */
  offset_ms: number;
  chunk_offset_ms: number;
  pause_owner?: "user" | "f5" | "ask";
  duration_ms?: number;
  /** This player's whole audio, from long_read.chunk_start_ms (0 without one). */
  chunk_duration_ms?: number;
  word_index?: number;
  word_count?: number;
  long_read?: StateEvent["long_read"];
}

/** Lane B (2.4): the playing player's authoritative position, about 4 times a second (QA 11:47 clock rows). */
export interface PlaybackPositionEvent {
  type: "playback_position";
  playback_id: string;
  generation: number;
  utterance_id: string;
  /** Read-global audio position (chunk start + chunk-local). */
  offset_ms: number;
  /** Native reads retain their audible clock through position heartbeats. */
  playback_clock_origin_uptime_ms?: number;
  chunk_start_ms: number;
  chunk_duration_ms?: number;
  /** The whole read's known total. */
  duration_ms?: number;
  playback_rate?: number;
  word_index: number;
}

/** Lane B (2.4): the one PlaybackSession on screen, from the daemon's engine (formal/playback-session).
 * Additive: an older VoiceBar ignores it. Positions are read-global word indices. */
export interface PlaybackSessionEvent {
  type: "playback_session";
  session_id: string | null;
  /** Named `phase`, not `state`: existing listeners treat any `state` field as the pill state. */
  phase: "idle" | "queued" | "preparing" | "playing" | "paused" | "seeking" | "parked" | "ended";
  word_index: number;
  word_count: number;
  pause_owner?: "user" | "f5" | "ask";
  ask: "none" | "waiting" | "prompt" | "capturewait" | "capture" | "closing";
  /** The read a voice_ask parked; it is restored to this word when the ask ends. */
  parked_by_ask: string | null;
  previous_available: boolean;
  speed: number;
}

export type CommandModePhase =
  | "listening"
  | "capturing"
  | "applying"
  | "fallback"
  | "done"
  | "error";

export interface CommandModeEvent {
  type: "command_mode";
  phase: CommandModePhase;
  operation: "replace_selection" | "insert_below";
  prompt?: string;
  replacement_text?: string;
}

export interface ClipMarkerEvent {
  type: "clip_marker";
  marker_id: string;
  label: string;
  source: "tts" | "command";
  status: "marked" | "consumed";
}

export type IntentOutcome = "accept" | "noop" | "reject" | "loading";

export type AckCommand =
  | "speech_seek"
  | "clone_engine"
  | "seek"
  | "pause"
  | "resume"
  | "speak_text"
  | "read_next"
  | "stop"
  | "cancel"
  | "replay"
  | "previous_read"
  | "set_playback_speed"
  | "resync_playback"
  | "retranscribe_last"
  | "retranscribe_recording"
  | "toggle"
  | "record"
  | "command"
  | "mark_clip"
  | "vocab_add"
  | "vocab_remove"
  | "vocab_add_term"
  | "vocab_remove_term"
  | "set_recording_hold"
  | "set_recording_pause"
  | "archive_kept_takes"
  | "set_whisper_effort"
  | "set_whisper_residency"
  | "set_processing_setting"
  | "set_recognizer"
  | "delete_recognizer"
  | "download_recognizer"
  | "set_recognizer_residency"
  | "set_model_unload_when_idle"
  | "memory_pressure"
  | "cancel_recognizer_download"
  | "set_tts_setting"
  | "preview_tts_profile";

export interface AckEvent {
  type: "ack";
  command: AckCommand;
  outcome: IntentOutcome;
  id?: string;
  reason?: string;
  offset_ms?: number;
  clamped?: boolean;
  /** A stale Pause/Resume reject: the player that is actually current (T1, S2-F9) — identity is the
   * (playback_id, generation) pair — its logical read (utterance_id) and where its audio sits in that read. */
  playback_id?: string;
  generation?: number;
  utterance_id?: string;
  chunk_start_ms?: number;
  chunk_duration_ms?: number;
  duration_ms?: number;
  model_status?: WhisperModelStatus;
  residency?: WhisperModelResidency;
  tts_controls?: import("./tts-controls-status").TTSControlsStatus;
  polish_controls?: import("./polish-controls-status").PolishControlsStatus;
  recognizer_status?: import("./recognizer-state").RecognizerStatus;
}

export interface RecognizerStatusEvent { type: "recognizer_status"; id?: string; recognizer_status: import("./recognizer-state").RecognizerStatus; }

export interface ModelStatusEvent {
  type: "model_status";
  model_status: WhisperModelStatus;
}

export interface HistoryPlaybackGateEvent {
  type: "history_playback_gate";
  id: string;
  busy: boolean;
}

/** QUEUE1: the user's Option+F5 read queue. Counts only; queued text is never published. */
export interface ReadQueueEvent {
  type: "read_queue";
  count: number;
  /** The read Next acts on; null when no read has been queued in this chain. */
  current_request_id: string | null;
}

/** App-owned engine status; readiness is authenticated HTTP, not warm model/audio proof. */
export interface CloneEngineEvent {
  type: "clone_engine";
  state: "running" | "starting" | "restarting" | "stopped" | "failed";
  since: string;
  reason: string | null;
  pid: number | null;
  start_with_voicebar: boolean;
}
export type CloneEngineCommand = SocketCommandBase & {cmd: "clone_engine"} & (
  | {action: "start" | "restart" | "stop"; value?: never}
  | {action: "set_autostart"; value: boolean}
);

export type SocketEvent = RecordingJobIdentity & (
  | CloneEngineEvent
  | { type: "dictation_delivery_status"; delivery_id: string; outcome: "unverified"; recording_path?: string }
  | UpdateGateDrainEvent
  | HistoryPlaybackGateEvent
  | ReadQueueEvent
  | { type: "read_processing"; utterance_id: string; active: boolean }
  | StateEvent
  | SpeechEvent
  | SpeechWordsEvent
  | TranscriptionEvent
  | ArchiveMetadataUpdatedEvent
  | TranscriptionStatusEvent
  | PolishDegradedEvent
  | PolishReadyEvent
  | AudioLevelEvent
  | ErrorEvent
  | MicDisconnectedEvent
  | SubtitleEvent
  | QueueEvent
  | PlaybackOutcomeEvent
  | PlaybackStateEvent
  | PlaybackSessionEvent
  | PlaybackPositionEvent
  | PlaybackDurationEvent
  | CommandModeEvent
  | ClipMarkerEvent
  | AckEvent
  | ModelStatusEvent
  | RecognizerStatusEvent);

// --- Commands: Voice Bar → VoiceLayer ---

interface SocketCommandBase {
  id?: string;
}

export const SPEAK_TEXT_MAX_CHARS = 200_000;
export type SelectionCapturePath = "ax" | "copy";
export interface SpeakTextCommand extends SocketCommandBase {
  cmd: "speak_text";
  text: string;
  /** SHA-256 of whitespace-normalized original input, before markdown projection. */
  text_hash?: string;
  profile?: "auto" | "short" | "long";
  format?: "plain" | "markdown";
  source?: string;
  capture_path?: SelectionCapturePath;
  /** QUEUE1: append behind the user's live Option+F5 read instead of replacing it. */
  queue?: boolean;
}

/** QUEUE1: skip to the next queued read; `request_id` names the read the button was shown for. */
export interface ReadNextCommand extends SocketCommandBase {
  cmd: "read_next";
  request_id: string;
}

export interface StopCommand extends SocketCommandBase {
  scope?: "capture" | "speech";
  take_id?: string;
  cmd: "stop";
  /** Opt-in for a physical stop press; never interpreted as a capture clock. */
  physical_press?: boolean;
  /** VoiceBar's teleprompter clock at the stop edge. */
  playback_elapsed_ms?: number;
  /** QUEUE1: an F5 stop over a playing read keeps queued Option+F5 reads for Next. */
  retain_read_queue?: boolean;
}

/** MICDROP2: VoiceBar's CoreAudio listener saw capture `capture_id`'s input device go away. */
export interface InputDeviceLostCommand extends SocketCommandBase {
  cmd: "input_device_lost";
  reason: DeviceLossReason;
  /** The `capture_id` of the `recording` state event VoiceBar bound the device to. */
  capture_id: number;
  /** The CoreAudio AudioDeviceID VoiceBar watched (diagnostic). */
  device_id: number;
}

export interface CancelCommand extends SocketCommandBase {
  take_id?: string;
  cmd: "cancel";
  /** VoiceBar's teleprompter clock at the cancel edge. */
  playback_elapsed_ms?: number;
  /** QUEUE1b: Hide ends the user read chain, including reads F5 left waiting for Next. */
  discard_read_queue?: boolean;
}

export interface ReplayCommand extends SocketCommandBase {
  cmd: "replay";
}

/** Lane B: replay the previous finished narration from its first word; the read on screen waits, paused at its word. */
export interface PreviousReadCommand extends SocketCommandBase {
  cmd: "previous_read";
}

/** Lane B (S-01): VoiceBar heard a read it is not showing; the daemon re-sends that read's edge and word table. */
export interface ResyncPlaybackCommand extends SocketCommandBase {
  cmd: "resync_playback";
}

/** Lane B: the listening speed for every player (0.75, 1, 1.25, 1.5, 2). A playing read continues from its word. */
export interface SetPlaybackSpeedCommand extends SocketCommandBase {
  cmd: "set_playback_speed";
  speed: number;
}

export interface RetranscribeLastCommand extends SocketCommandBase {
  cmd: "retranscribe_last";
}

export interface RetranscribeRecordingCommand extends SocketCommandBase {
  cmd: "retranscribe_recording";
  audio_path: string;
}

export interface ToggleCommand extends SocketCommandBase {
  cmd: "toggle";
  scope: "all" | "tts" | "mic";
  enabled: boolean;
}

export interface RecordCommand extends SocketCommandBase {
  playback_elapsed_ms?: number;
  take_id?: string;
  cmd: "record";
  /** Recording timeout in seconds (default: 30, max: 3600). */
  timeout_seconds?: number;
  /** Silence detection mode (default: "standard"). */
  silence_mode?: "quick" | "standard" | "thoughtful";
  /** Push-to-talk mode — no VAD, stop via signal (default: false). */
  press_to_talk?: boolean;
  // VoiceBar's own recorder already holds this take's sound (press-to-talk only). Without it sox records.
  recorder?: RecorderSource;
}

export interface HealthCommand extends SocketCommandBase {
  cmd: "health";
}

export interface CommandModeCommand extends SocketCommandBase {
  cmd: "command";
  operation: "replace_selection" | "insert_below";
  text: string;
  prompt?: string;
}

export interface MarkClipCommand extends SocketCommandBase {
  cmd: "mark_clip";
  label: string;
  source?: "tts" | "command";
}

export interface VocabAddCommand extends SocketCommandBase {
  cmd: "vocab_add";
  from: string;
  to: string;
}

export interface VocabListCommand extends SocketCommandBase {
  cmd: "vocab_list";
}

export interface VocabRemoveCommand extends SocketCommandBase {
  cmd: "vocab_remove";
  from: string;
}

export interface VocabAddTermCommand extends SocketCommandBase {
  cmd: "vocab_add_term";
  term: string;
}

export interface VocabRemoveTermCommand extends SocketCommandBase {
  cmd: "vocab_remove_term";
  term: string;
}

export interface SetWhisperEffortCommand extends SocketCommandBase {
  cmd: "set_whisper_effort";
  effort: WhisperPerformanceEffort;
}

/** Fixed sample through the existing daemon speak path. */
export interface PreviewTTSProfileCommand extends SocketCommandBase {
  cmd: "preview_tts_profile";
  profile: "short" | "long";
}

/** Settings → Speech. Dot keys select a SHORT/LONG field; short_limit_chars is global. */
export type SetTTSSettingCommand = SocketCommandBase & {cmd: "set_tts_setting"} & (
  | {key: import("./tts-settings").TTSSettingKey; value: string | number}
  | {profile: "short" | "long"; engine: "edge" | "clone"; voice: string; rate?: string}
);

/** Settings → Models → Processing toggle (P1). Persisted by the daemon; env still wins. */
export interface SetProcessingSettingCommand extends SocketCommandBase {
  cmd: "set_processing_setting";
  key: import("./processing-settings").ProcessingKey;
  value: boolean;
}

export interface SetWhisperResidencyCommand extends SocketCommandBase {
  cmd: "set_whisper_residency";
  action: "load" | "unload";
}

export interface SetRecognizerCommand extends SocketCommandBase { cmd: "set_recognizer"; recognizer: import("./recognizer-state").Recognizer; }
export interface SetRecognizerResidencyCommand extends SocketCommandBase { cmd: "set_recognizer_residency"; engine: import("./recognizer-state").Recognizer; action: "load" | "unload"; }
export interface DownloadRecognizerCommand extends SocketCommandBase { cmd: "download_recognizer" | "cancel_recognizer_download"; engine: import("./recognizer-state").Recognizer; }
export interface DeleteRecognizerCommand extends SocketCommandBase { cmd: "delete_recognizer"; engine: import("./recognizer-state").Recognizer; }
export interface GetRecognizerStatusCommand extends SocketCommandBase { cmd: "get_recognizer_status"; }
export interface SetModelUnloadWhenIdleCommand extends SocketCommandBase { cmd: "set_model_unload_when_idle"; value: boolean; }
// VoiceBar wrote a dictation no take came for into the state directory (`kept-takes`).
export interface ArchiveKeptTakesCommand extends SocketCommandBase { cmd: "archive_kept_takes" }
export interface MemoryPressureCommand extends SocketCommandBase { cmd: "memory_pressure"; level: "warning" | "critical"; }

export interface SetRecordingHoldCommand extends SocketCommandBase {
  cmd: "set_recording_hold";
  engaged: boolean;
}

/** Pause/resume the live push-to-talk take; `capture_id` (from the `recording` state event) guards a stale click. */
export interface SetRecordingPauseCommand extends SocketCommandBase {
  cmd: "set_recording_pause";
  paused: boolean;
  capture_id?: number;
  // Samples VoiceBar's own recorder had captured at the click, over all channels.
  recorder_samples?: number;
}

export interface SeekCommand extends SocketCommandBase {
  cmd: "seek";
  offset_ms: number;
  scope?: "current" | "readback";
  readback_id?: string;
}

export interface SpeechSeekCommand extends SocketCommandBase {
  cmd: "speech_seek";
  utteranceId: string;
  wordIndex: number;
}

/** Pause/Resume are idempotent; an identity, when sent, must match the parked item. */
export interface PlaybackControlCommand extends SocketCommandBase {
  cmd: "pause" | "resume";
  playback_id?: string;
  generation?: number;
  /** Pause only: VoiceBar's teleprompter clock, so the frozen word matches what was shown. */
  playback_elapsed_ms?: number;
}

export type SocketCommand =
  | SpeechSeekCommand
  | CloneEngineCommand
  | SeekCommand
  | PlaybackControlCommand
  | SpeakTextCommand
  | ReadNextCommand
  | { cmd: "history_playback_ready"; id: string }
  | { cmd: "dictation_delivered"; id?: string; take_id: string; delivery_id: string; outcome?: "unverified" | "not_inserted" }
  | StopCommand
  | CancelCommand
  | ReplayCommand
  | PreviousReadCommand
  | SetPlaybackSpeedCommand
  | ResyncPlaybackCommand
  | RetranscribeLastCommand
  | RetranscribeRecordingCommand
  | ToggleCommand
  | RecordCommand
  | HealthCommand
  | CommandModeCommand
  | MarkClipCommand
  | VocabAddCommand
  | VocabListCommand
  | VocabRemoveCommand
  | VocabAddTermCommand
  | VocabRemoveTermCommand
  | SetRecordingHoldCommand
  | SetRecordingPauseCommand
  | InputDeviceLostCommand
  | SetWhisperEffortCommand
  | PreviewTTSProfileCommand
  | SetTTSSettingCommand
  | SetProcessingSettingCommand
  | SetWhisperResidencyCommand
  | SetRecognizerCommand
  | DeleteRecognizerCommand
  | DownloadRecognizerCommand
  | SetRecognizerResidencyCommand
  | SetModelUnloadWhenIdleCommand
  | MemoryPressureCommand
  | ArchiveKeptTakesCommand
  | GetRecognizerStatusCommand;

export interface HealthResponse extends RecordingJobsSnapshot {
  type: "health";
  uptime_seconds: number;
  queue_depth: number;
  recording_state: "idle" | "recording" | "transcribing";
  model_status: WhisperModelStatus;
  remote_stt_configured: boolean;
  tts_controls: import("./tts-controls-status").TTSControlsStatus;
  polish_controls: import("./polish-controls-status").PolishControlsStatus;
}

export interface VocabListResponse {
  type: "vocab_list";
  id?: string;
  updated_at: string | null;
  entries: Array<{ canonical: string; variants: string[] }>;
  /** Additive source-aware projection for newer clients; `entries` stays personal-only. */
  display_entries: STTDictionaryDisplayEntry[];
}

export type SocketResponse = HealthResponse | AckEvent | VocabListResponse | RecognizerStatusEvent;

// --- Serialization ---

/**
 * Keep a single VoiceBar-bound NDJSON frame below the historical 8 KiB
 * transport boundary. The newline is included in this byte budget.
 */
export const VOICEBAR_SOCKET_EVENT_MAX_BYTES = 8_191;

// VoiceBar's NDJSON framer accepts 4 MiB. Reserve a bounded larger frame for
// structured reads: the complete preparing document must precede timed chunks.
export const VOICEBAR_STRUCTURED_READ_MAX_BYTES = 1024 * 1024;

function serializedByteLength(payload: string): number {
  return new TextEncoder().encode(payload).byteLength;
}

function serializeJsonEvent(event: SocketEvent): string {
  return JSON.stringify(event) + "\n";
}

function fitSpeakingTextToSocketFrame(
  event: StateEvent,
  maxBytes = VOICEBAR_SOCKET_EVENT_MAX_BYTES,
  truncationMarker = "",
): string | null {
  const withoutText: StateEvent = { ...event };
  delete withoutText.text;
  if (truncationMarker) withoutText.text = truncationMarker;
  const basePayload = serializeJsonEvent(withoutText);
  if (serializedByteLength(basePayload) > maxBytes) {
    return null;
  }

  if (typeof event.text !== "string" || event.text.length === 0) {
    return basePayload;
  }

  // Search Unicode scalar boundaries so truncation never leaves a broken
  // surrogate pair. JSON-escaping and UTF-8 bytes are measured exactly for
  // each candidate; the TTS audio itself is never truncated here.
  const scalars = Array.from(event.text);
  let low = 0;
  let high = scalars.length;
  let best = basePayload;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = serializeJsonEvent({
      ...event,
      text: scalars.slice(0, middle).join("") + truncationMarker,
    });
    if (serializedByteLength(candidate) <= maxBytes) {
      best = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best;
}

function normalizeSpeakingEnvelope(event: StateEvent): StateEvent {
  const envelope = event.playback_amplitude;
  if (
    envelope?.source !== "decoded-rms" ||
    envelope.samples.length <= PLAYBACK_AMPLITUDE_MAX_EVENT_SAMPLES
  ) {
    return event;
  }

  return {
    ...event,
    playback_amplitude: {
      source: "unavailable",
      sample_interval_ms: envelope.sample_interval_ms,
      samples: [],
    },
  };
}

/** Serialize an event to NDJSON (JSON + newline). */
export function serializeEvent(event: SocketEvent): string {
  let normalizedEvent =
    event.type === "subtitle" && "aligned_words" in event
      ? { ...event, words: [] as [] }
      : event.type === "state" && event.state === "speaking"
      ? normalizeSpeakingEnvelope(event)
      : event;
  let payload = serializeJsonEvent(normalizedEvent);
  let speakingTextMaxBytes = VOICEBAR_SOCKET_EVENT_MAX_BYTES;
  let truncationMarker = "";
  if (serializedByteLength(payload) <= VOICEBAR_SOCKET_EVENT_MAX_BYTES) {
    return payload;
  }

  // Preserve complete geometry on preparing, chunk and pause/resume events.
  if (((normalizedEvent.type === "state" && normalizedEvent.state === "speaking") ||
      normalizedEvent.type === "playback_state") && (normalizedEvent.long_read?.display ||
        (normalizedEvent.type === "state" && normalizedEvent.display)) &&
      serializedByteLength(payload) <= VOICEBAR_STRUCTURED_READ_MAX_BYTES) {
    return payload;
  }

  if (((normalizedEvent.type === "state" && normalizedEvent.state === "speaking") ||
      normalizedEvent.type === "playback_state") && (normalizedEvent.long_read?.display ||
        (normalizedEvent.type === "state" && normalizedEvent.display))) {
    const long_read = normalizedEvent.long_read ? { ...normalizedEvent.long_read, display: undefined } : undefined;
    const plainEvent = normalizedEvent.type === "state"
      ? { ...normalizedEvent, display: undefined, long_read }
      : { ...normalizedEvent, long_read };
    const plainPayload = serializeJsonEvent(plainEvent);
    if (serializedByteLength(plainPayload) <= VOICEBAR_STRUCTURED_READ_MAX_BYTES) return plainPayload;
    normalizedEvent = { ...plainEvent, long_read: long_read
      ? { ...long_read, text: undefined, chunk_word_starts: undefined } : undefined };
    payload = serializeJsonEvent(normalizedEvent);
    if (serializedByteLength(payload) <= VOICEBAR_STRUCTURED_READ_MAX_BYTES) return payload;
    speakingTextMaxBytes = VOICEBAR_STRUCTURED_READ_MAX_BYTES;
    truncationMarker = "… [display truncated]";
  }

  if (normalizedEvent.type === "state" && normalizedEvent.state === "speaking") {
    const textBoundedPayload = fitSpeakingTextToSocketFrame(normalizedEvent, speakingTextMaxBytes, truncationMarker);
    if (textBoundedPayload) return textBoundedPayload;

    // An envelope not produced by our bounded RMS extractor may still exceed
    // the frame even without teleprompter text. Fail truthful and flat instead
    // of emitting a truncated or unparsable waveform.
    if (normalizedEvent.playback_amplitude) {
      const unavailableEvent: StateEvent = {
        ...normalizedEvent,
        playback_amplitude: {
          source: "unavailable",
          sample_interval_ms:
            normalizedEvent.playback_amplitude.sample_interval_ms,
          samples: [],
        },
      };
      const unavailablePayload = fitSpeakingTextToSocketFrame(unavailableEvent, speakingTextMaxBytes, truncationMarker);
      if (unavailablePayload) return unavailablePayload;
    }

    return serializeJsonEvent({ type: "state", state: "speaking" });
  }

  return payload;
}

/** Parse a single JSON line into a SocketCommand. Returns null if invalid. */
export function parseCommand(line: string): SocketCommand | null {
  try {
    const parsed = JSON.parse(line);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.cmd !== "string"
    ) {
      return null;
    }
    const id = parseCommandId(parsed);
    const playbackElapsedMs =
      typeof parsed.playback_elapsed_ms === "number" &&
      Number.isFinite(parsed.playback_elapsed_ms) &&
      parsed.playback_elapsed_ms >= 0
        ? Math.round(parsed.playback_elapsed_ms)
        : undefined;
    switch (parsed.cmd) {
      case "clone_engine":
        if (parsed.action === "set_autostart" && typeof parsed.value === "boolean") {
          return withCommandId<CloneEngineCommand>({cmd: "clone_engine", action: "set_autostart", value: parsed.value}, id);
        }
        if (["start", "restart", "stop"].includes(parsed.action) && parsed.value === undefined) {
          return withCommandId<CloneEngineCommand>({cmd: "clone_engine", action: parsed.action}, id);
        }
        return null;
      case "speech_seek":
        if (typeof parsed.utteranceId !== "string" || !parsed.utteranceId.trim() || parsed.utteranceId.length > 256 ||
            !Number.isSafeInteger(parsed.wordIndex) || parsed.wordIndex < 0) return null;
        return withCommandId<SpeechSeekCommand>({ cmd: "speech_seek", utteranceId: parsed.utteranceId, wordIndex: parsed.wordIndex }, id);
      case "seek":
        if (typeof parsed.offset_ms !== "number" || !Number.isFinite(parsed.offset_ms) || parsed.offset_ms < 0 ||
            (parsed.scope !== undefined && parsed.scope !== "current" && parsed.scope !== "readback")) return null;
        if (parsed.scope === "readback" && (typeof parsed.readback_id !== "string" || !parsed.readback_id || parsed.readback_id.length > 256)) return null;
        return withCommandId<SeekCommand>({ cmd: "seek", offset_ms: parsed.offset_ms,
          ...(parsed.scope !== undefined ? { scope: parsed.scope as SeekCommand["scope"] } : {}),
          ...(parsed.scope === "readback" ? { readback_id: parsed.readback_id as string } : {}) }, id);
      case "pause":
      case "resume": {
        const { playback_id, generation, playback_elapsed_ms } = parsed;
        if (playback_id !== undefined && (typeof playback_id !== "string" || !playback_id)) return null;
        if (generation !== undefined && (!Number.isSafeInteger(generation) || generation < 1)) return null;
        if (playback_elapsed_ms !== undefined && playbackElapsedMs === undefined) return null;
        return withCommandId<PlaybackControlCommand>({ cmd: parsed.cmd,
          ...(playback_id !== undefined ? { playback_id } : {}),
          ...(generation !== undefined ? { generation } : {}),
          ...(playbackElapsedMs !== undefined ? { playback_elapsed_ms: playbackElapsedMs } : {}) }, id);
      }
      case "speak_text": {
        if (typeof parsed.text !== "string" || !parsed.text.trim() || parsed.text.length > SPEAK_TEXT_MAX_CHARS) return null;
        if (parsed.profile !== undefined && !["auto", "short", "long"].includes(parsed.profile)) return null;
        if (parsed.format !== undefined && !["plain", "markdown"].includes(parsed.format)) return null;
        if (parsed.source !== undefined && (typeof parsed.source !== "string" || parsed.source.length > 256)) return null;
        if (parsed.text_hash !== undefined && (typeof parsed.text_hash !== "string" || !/^[a-f0-9]{64}$/.test(parsed.text_hash))) return null;
        if (parsed.queue !== undefined && typeof parsed.queue !== "boolean") return null;
        const capturePath = parsed.capture_path === "ax" || parsed.capture_path === "copy" ? parsed.capture_path : undefined;
        if (parsed.capture_path !== undefined && capturePath === undefined) console.error("[socket-protocol] Ignoring unknown speak_text capture_path");
        return withCommandId<SpeakTextCommand>({
          cmd: "speak_text", text: parsed.text,
          ...(parsed.text_hash !== undefined ? { text_hash: parsed.text_hash } : {}),
          ...(parsed.profile !== undefined ? { profile: parsed.profile } : {}),
          ...(parsed.format !== undefined ? { format: parsed.format } : {}),
          ...(parsed.source !== undefined ? { source: parsed.source } : {}),
          ...(capturePath !== undefined ? { capture_path: capturePath } : {}),
          ...(parsed.queue !== undefined ? { queue: parsed.queue } : {}),
        }, id);
      }
      case "read_next":
        // Next is always scoped to the read it was shown for; an unscoped Next is not a command.
        if (typeof parsed.request_id !== "string" || !parsed.request_id || parsed.request_id.length > 256) return null;
        return withCommandId<ReadNextCommand>({ cmd: "read_next", request_id: parsed.request_id }, id);
      case "dictation_delivered":
        if (typeof parsed.take_id !== "string" || !parsed.take_id || parsed.take_id.length > 256 ||
            typeof parsed.delivery_id !== "string" || !parsed.delivery_id || parsed.delivery_id.length > 256) return null;
        if (parsed.outcome !== undefined && parsed.outcome !== "unverified" && parsed.outcome !== "not_inserted") return null;
        return { cmd: "dictation_delivered", take_id: parsed.take_id, delivery_id: parsed.delivery_id,
          ...(parsed.outcome !== undefined ? { outcome: parsed.outcome } : {}) };
      case "history_playback_ready":
        return id ? { cmd: "history_playback_ready", id } : null;
      case "stop":
        if (parsed.scope !== undefined && parsed.scope !== "capture" && parsed.scope !== "speech") return null;
        if (parsed.take_id !== undefined && (typeof parsed.take_id !== "string" || !parsed.take_id || parsed.take_id.length > 256)) return null;
        if (parsed.physical_press !== undefined && typeof parsed.physical_press !== "boolean") return null;
        if (parsed.retain_read_queue !== undefined && typeof parsed.retain_read_queue !== "boolean") return null;
        return withCommandId<StopCommand>(
          {
            cmd: "stop",
            ...(parsed.scope !== undefined ? { scope: parsed.scope } : {}),
            ...(parsed.take_id !== undefined ? { take_id: parsed.take_id } : {}),
            ...(parsed.physical_press !== undefined ? { physical_press: parsed.physical_press } : {}),
            ...(parsed.retain_read_queue !== undefined ? { retain_read_queue: parsed.retain_read_queue } : {}),
            ...(playbackElapsedMs !== undefined
              ? { playback_elapsed_ms: playbackElapsedMs }
              : {}),
          },
          id,
        );
      case "cancel":
        if (parsed.take_id !== undefined && (typeof parsed.take_id !== "string" || !parsed.take_id || parsed.take_id.length > 256)) return null;
        if (parsed.discard_read_queue !== undefined && typeof parsed.discard_read_queue !== "boolean") return null;
        return withCommandId<CancelCommand>(
          {
            cmd: "cancel",
            ...(parsed.take_id !== undefined ? { take_id: parsed.take_id } : {}),
            ...(parsed.discard_read_queue !== undefined ? { discard_read_queue: parsed.discard_read_queue } : {}),
            ...(playbackElapsedMs !== undefined
              ? { playback_elapsed_ms: playbackElapsedMs }
              : {}),
          },
          id,
        );
      case "replay":
        return withCommandId<ReplayCommand>({ cmd: "replay" }, id);
      case "previous_read":
        return withCommandId<PreviousReadCommand>({ cmd: "previous_read" }, id);
      case "resync_playback":
        return withCommandId<ResyncPlaybackCommand>({ cmd: "resync_playback" }, id);
      case "set_playback_speed":
        if (!isPlaybackSpeed(parsed.speed)) return null;
        return withCommandId<SetPlaybackSpeedCommand>({ cmd: "set_playback_speed", speed: parsed.speed }, id);
      case "retranscribe_last":
        return withCommandId<RetranscribeLastCommand>(
          { cmd: "retranscribe_last" },
          id,
        );
      case "retranscribe_recording": {
        if (
          typeof parsed.audio_path !== "string" ||
          parsed.audio_path.trim().length === 0
        ) {
          return null;
        }
        return withCommandId<RetranscribeRecordingCommand>(
          {
            cmd: "retranscribe_recording",
            audio_path: parsed.audio_path.trim(),
          },
          id,
        );
      }
      case "health":
        return withCommandId<HealthCommand>({ cmd: "health" }, id);
      case "command": {
        if (
          typeof parsed.text !== "string" ||
          parsed.text.trim().length === 0
        ) {
          return null;
        }
        const operation =
          parsed.operation === "insert_below"
            ? "insert_below"
            : "replace_selection";
        return withCommandId<CommandModeCommand>(
          {
            cmd: "command",
            operation,
            text: parsed.text,
            prompt:
              typeof parsed.prompt === "string" ? parsed.prompt : undefined,
          },
          id,
        );
      }
      case "mark_clip": {
        if (
          typeof parsed.label !== "string" ||
          parsed.label.trim().length === 0
        ) {
          return null;
        }
        return withCommandId<MarkClipCommand>(
          {
            cmd: "mark_clip",
            label: parsed.label,
            source: parsed.source === "tts" ? "tts" : "command",
          },
          id,
        );
      }
      case "vocab_add": {
        const from = parseRequiredString(parsed.from);
        const to = parseRequiredString(parsed.to);
        if (!from || !to) return null;
        return withCommandId<VocabAddCommand>(
          {
            cmd: "vocab_add",
            from,
            to,
          },
          id,
        );
      }
      case "vocab_list":
        return withCommandId<VocabListCommand>({ cmd: "vocab_list" }, id);
      case "vocab_remove": {
        const from = parseRequiredString(parsed.from);
        if (!from) return null;
        return withCommandId<VocabRemoveCommand>(
          {
            cmd: "vocab_remove",
            from,
          },
          id,
        );
      }
      case "vocab_add_term": {
        const term = parseRequiredString(parsed.term);
        if (!term) return null;
        return withCommandId<VocabAddTermCommand>(
          {
            cmd: "vocab_add_term",
            term,
          },
          id,
        );
      }
      case "vocab_remove_term": {
        const term = parseRequiredString(parsed.term);
        if (!term) return null;
        return withCommandId<VocabRemoveTermCommand>(
          {
            cmd: "vocab_remove_term",
            term,
          },
          id,
        );
      }
      case "set_whisper_effort": {
        if (
          parsed.effort !== "fast" &&
          parsed.effort !== "balanced" &&
          parsed.effort !== "accurate"
        ) {
          return null;
        }
        return withCommandId<SetWhisperEffortCommand>(
          {
            cmd: "set_whisper_effort",
            effort: parsed.effort,
          },
          id,
        );
      }
      case "preview_tts_profile": {
        if (parsed.profile !== "short" && parsed.profile !== "long") return null;
        return withCommandId<PreviewTTSProfileCommand>({cmd: "preview_tts_profile", profile: parsed.profile}, id);
      }
      case "set_tts_setting": {
        if (parsed.profile !== undefined) {
          if (parsed.key !== undefined || parsed.value !== undefined ||
              (parsed.profile !== "short" && parsed.profile !== "long") ||
              !validTTSSetting(`${parsed.profile}.engine`, parsed.engine) ||
              !validTTSSetting(`${parsed.profile}.voice`, parsed.voice) ||
              (parsed.rate !== undefined && !validTTSSetting(`${parsed.profile}.rate`, parsed.rate))) return null;
          return withCommandId<SetTTSSettingCommand>({cmd: "set_tts_setting", profile: parsed.profile,
            engine: parsed.engine as "edge" | "clone", voice: parsed.voice as string,
            ...(parsed.rate !== undefined ? {rate: parsed.rate as string} : {})}, id);
        }
        if (!validTTSSetting(parsed.key, parsed.value)) return null;
        return withCommandId<SetTTSSettingCommand>({cmd: "set_tts_setting", key: parsed.key, value: parsed.value as string | number}, id);
      }
      case "set_processing_setting": {
        if (
          typeof parsed.value !== "boolean" ||
          !(PROCESSING_KEYS as readonly unknown[]).includes(parsed.key)
        ) {
          return null;
        }
        return withCommandId<SetProcessingSettingCommand>(
          {
            cmd: "set_processing_setting",
            key: parsed.key as SetProcessingSettingCommand["key"],
            value: parsed.value,
          },
          id,
        );
      }
      case "set_whisper_residency": {
        if (parsed.action !== "load" && parsed.action !== "unload") return null;
        return withCommandId<SetWhisperResidencyCommand>(
          { cmd: "set_whisper_residency", action: parsed.action }, id,
        );
      }
      case "set_recognizer": {
        if (parsed.recognizer !== "parakeet" && parsed.recognizer !== "whisper") return null;
        return withCommandId<SetRecognizerCommand>({ cmd: "set_recognizer", recognizer: parsed.recognizer }, id);
      }
      case "set_model_unload_when_idle": {
        if (typeof parsed.value !== "boolean") return null;
        return withCommandId<SetModelUnloadWhenIdleCommand>({ cmd: "set_model_unload_when_idle", value: parsed.value }, id);
      }
      case "archive_kept_takes": return withCommandId<ArchiveKeptTakesCommand>({ cmd: "archive_kept_takes" }, id);
      case "memory_pressure": {
        if (parsed.level !== "warning" && parsed.level !== "critical") return null;
        return withCommandId<MemoryPressureCommand>({ cmd: "memory_pressure", level: parsed.level }, id);
      }
      case "set_recognizer_residency": {
        if (parsed.engine !== "parakeet" && parsed.engine !== "whisper" || parsed.action !== "load" && parsed.action !== "unload") return null;
        return withCommandId<SetRecognizerResidencyCommand>({ cmd: "set_recognizer_residency", engine: parsed.engine, action: parsed.action }, id);
      }
      case "download_recognizer":
      case "cancel_recognizer_download": {
        if (parsed.engine !== "parakeet" && parsed.engine !== "whisper") return null;
        return withCommandId<DownloadRecognizerCommand>({ cmd: parsed.cmd, engine: parsed.engine }, id);
      }
      case "delete_recognizer": {
        if (parsed.engine !== "parakeet" && parsed.engine !== "whisper") return null;
        return withCommandId<DeleteRecognizerCommand>({ cmd: "delete_recognizer", engine: parsed.engine }, id);
      }
      case "get_recognizer_status": return withCommandId<GetRecognizerStatusCommand>({ cmd: "get_recognizer_status" }, id);
      case "set_recording_hold": {
        if (typeof parsed.engaged !== "boolean") {
          return null;
        }
        return withCommandId<SetRecordingHoldCommand>(
          {
            cmd: "set_recording_hold",
            engaged: parsed.engaged,
          },
          id,
        );
      }
      case "set_recording_pause":
        if (typeof parsed.paused !== "boolean" ||
            (parsed.capture_id !== undefined && (!Number.isSafeInteger(parsed.capture_id) || parsed.capture_id < 1))) return null;
        return withCommandId<SetRecordingPauseCommand>({ cmd: "set_recording_pause", paused: parsed.paused,
          ...(parsed.capture_id !== undefined ? { capture_id: parsed.capture_id } : {}),
          ...(Number.isSafeInteger(parsed.recorder_samples) && parsed.recorder_samples >= 0 ? { recorder_samples: parsed.recorder_samples } : {}) }, id);
      case "input_device_lost":
        if (!(DEVICE_LOSS_REASONS as readonly unknown[]).includes(parsed.reason) ||
            !Number.isSafeInteger(parsed.capture_id) || parsed.capture_id < 1 ||
            !Number.isSafeInteger(parsed.device_id) || parsed.device_id < 1) return null;
        return withCommandId<InputDeviceLostCommand>({ cmd: "input_device_lost", reason: parsed.reason,
          capture_id: parsed.capture_id, device_id: parsed.device_id }, id);
      case "toggle": {
        if (typeof parsed.enabled !== "boolean") return null;
        const scope = parsed.scope;
        if (scope !== "all" && scope !== "tts" && scope !== "mic") {
          return withCommandId(
            {
              cmd: "toggle",
              scope: "all",
              enabled: parsed.enabled,
            } satisfies ToggleCommand,
            id,
          );
        }
        return withCommandId(
          {
            cmd: "toggle",
            scope,
            enabled: parsed.enabled,
          } satisfies ToggleCommand,
          id,
        );
      }
      case "record": {
        if (parsed.take_id !== undefined && (typeof parsed.take_id !== "string" || !parsed.take_id || parsed.take_id.length > 256)) return null;
        const command: RecordCommand = withCommandId(
          {
            cmd: "record",
            ...(parsed.take_id !== undefined ? { take_id: parsed.take_id } : {}),
          },
          id,
        );
        if (typeof parsed.timeout_seconds === "number") {
          command.timeout_seconds = Math.max(
            5,
            Math.min(3600, parsed.timeout_seconds),
          );
        }
        if (
          parsed.silence_mode === "quick" ||
          parsed.silence_mode === "standard" ||
          parsed.silence_mode === "thoughtful"
        ) {
          command.silence_mode = parsed.silence_mode;
        }
        if (parsed.playback_elapsed_ms !== undefined && playbackElapsedMs === undefined) return null;
        if (playbackElapsedMs !== undefined) command.playback_elapsed_ms = playbackElapsedMs;
        if (parsed.press_to_talk === true) {
          command.press_to_talk = true;
          // Unusable details never cost him the take: sox records it.
          const recorder = parseRecorderSource(parsed.recorder);
          if (recorder) command.recorder = recorder;
        }
        return command;
      }
      default:
        return null;
    }
  } catch {
    return null;
  }
}

function parseRequiredString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function parseCommandId(parsed: Record<string, unknown>): string | undefined {
  if (typeof parsed.id !== "string") return undefined;
  const id = parsed.id.trim();
  return id.length > 0 ? id : undefined;
}

function withCommandId<T extends object>(
  command: T,
  id?: string,
): T & { id?: string } {
  if (!id) return command;
  return {
    ...command,
    id,
  };
}
