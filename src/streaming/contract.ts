/**
 * Clone synthesis streaming contract v1: frame types and the grammar validator.
 *
 * The spec is docs/streaming-contract.md. Both the stub server
 * (scripts/clone-stream-stub.ts) and the real clone daemon's streaming mode
 * are checked by validateStream(), so a client built against the stub sees
 * the same grammar the daemon will serve.
 */

export const STREAM_SAMPLE_RATE = 24_000;
export const STREAM_CHANNELS = 1;
export const STREAM_FORMAT = "s16le";
/** About 320 ms of audio per frame; the last frame may be shorter. */
export const STREAM_FRAME_SAMPLES = 7_680;
export const STREAM_CONTENT_TYPE = "application/x-ndjson";

export const STREAM_PRIORITIES = ["interactive", "prefetch", "batch"] as const;
export type StreamPriority = (typeof STREAM_PRIORITIES)[number];

export const END_STATUSES = ["ok", "runaway_cut", "cancelled", "error"] as const;
export type EndStatus = (typeof END_STATUSES)[number];

export const RUNAWAY_REASONS = ["token_cap", "duration_cap", "deadline", "repetition"] as const;
export type RunawayReason = (typeof RUNAWAY_REASONS)[number];

export const CANCEL_REASONS = ["client", "preempted", "superseded", "engine_stopped"] as const;
export type CancelReason = (typeof CANCEL_REASONS)[number];

/** Request states, in the only order they may move: queued -> loading? -> generating. */
export const REQUEST_STATES = ["queued", "loading", "generating"] as const;
export type RequestState = (typeof REQUEST_STATES)[number];

/** §5 client deadlines, in milliseconds of receive time. */
export const START_DEADLINE_MS = 2_000;
export const FRAME_GAP_MS = 5_000;
export const WARM_FIRST_AUDIO_MS = 3_000;
export const LOADING_FIRST_AUDIO_MS = 10_000;

/** States a DELETE /synthesize/{request_id} reply can carry. */
export type CancelAckState = "queued" | "running" | "done" | "unknown" | "stopping";

export interface StreamStages {
  queue_ms?: number;
  load_ms?: number;
  first_frame_ms?: number;
  [stage: string]: number | undefined;
}

export interface StartFrame {
  type: "start";
  request_id: string;
  sample_rate: typeof STREAM_SAMPLE_RATE;
  channels: typeof STREAM_CHANNELS;
  format: typeof STREAM_FORMAT;
  state: RequestState;
  queue_position: number;
}

/**
 * Sent on every state change after start, and repeated at least every 5 s in
 * any state (generating included) until the first audio frame. A repeat of the
 * current state is a heartbeat. Never after the first audio frame; states never
 * move backward.
 */
export interface StateFrame {
  type: "state";
  request_id: string;
  state: RequestState;
  queue_position?: number;
}

export interface AudioFrame {
  type: "audio";
  seq: number;
  sample_offset: number;
  samples: number;
  /** Base64 of PCM s16le, 24 kHz mono: exactly 2 × samples bytes. */
  pcm: string;
}

export interface EndFrame {
  type: "end";
  status: EndStatus;
  total_samples: number;
  duration_ms: number;
  reason?: string;
  cut_at_sample?: number;
  stages?: StreamStages;
}

export type StreamFrame = StartFrame | StateFrame | AudioFrame | EndFrame;

/** Fields a streaming POST /synthesize body adds to today's body. */
export interface StreamRequestFields {
  stream: true;
  request_id: string;
  priority?: StreamPriority;
}

export interface ValidateStreamOptions {
  /**
   * Index of the first stream line written after the DELETE reply was sent
   * (server side), or received after it arrived once everything already in
   * flight was drained (client side). No audio frame may sit at or after it,
   * and an end frame there must be cancelled/client.
   */
  ackIndex?: number;
  /** The request_id the start frame must carry (compared case-insensitively). */
  requestId?: string;
  /** The client disconnected first, so a missing end frame is allowed. */
  clientDisconnected?: boolean;
}

export interface StreamValidation {
  ok: boolean;
  errors: string[];
  frames: StreamFrame[];
  /** Sum of audio samples delivered. */
  deliveredSamples: number;
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function isRequestState(value: unknown): value is RequestState {
  return (REQUEST_STATES as readonly unknown[]).includes(value);
}

export function isUuidV4(value: unknown): value is string {
  return typeof value === "string" && UUID_V4.test(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** A diagnostic spelling of any parsed JSON value; never throws (a `{"toString":null}` object included). */
function describe(value: unknown): string {
  if (typeof value === "number" || typeof value === "boolean" || value === null || value === undefined) return String(value);
  try {
    return JSON.stringify(value) ?? typeof value;
  } catch {
    return typeof value;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Bytes the base64 string decodes to, or null if it is not strict base64. */
export function base64DecodedLength(pcm: string): number | null {
  if (!BASE64.test(pcm)) return null;
  const padding = pcm.endsWith("==") ? 2 : pcm.endsWith("=") ? 1 : 0;
  return (pcm.length / 4) * 3 - padding;
}

/** Milliseconds of audio in `samples` at the contract sample rate. */
export function samplesToMs(samples: number): number {
  return (samples * 1000) / STREAM_SAMPLE_RATE;
}

/**
 * Check one response body, split into NDJSON lines, against the v1 grammar.
 * Blank trailing lines (a final newline) are ignored.
 */
export function validateStream(
  rawLines: readonly string[],
  options: ValidateStreamOptions = {},
): StreamValidation {
  const errors: string[] = [];
  const frames: StreamFrame[] = [];
  const lines = [...rawLines];
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();

  let startSeen = 0;
  let startId: string | null = null;
  let state: RequestState | null = null;
  let audioSeen = false;
  let endIndex = -1;
  let nextSeq = 0;
  /** Where the next frame must start, from what earlier frames claimed (for gap/overlap reports). */
  let nextOffset = 0;
  /** Samples the audio frames actually carried: what end.total_samples must equal. */
  let sampleSum = 0;
  const { ackIndex } = options;
  if (ackIndex !== undefined && !isNonNegativeInt(ackIndex)) {
    errors.push(`ackIndex must be a non-negative integer, got ${describe(ackIndex)}`);
  }

  lines.forEach((line, index) => {
    const at = `line ${index}`;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      errors.push(`${at}: not JSON`);
      return;
    }
    if (!isRecord(parsed)) {
      errors.push(`${at}: not a JSON object`);
      return;
    }
    if (endIndex !== -1) {
      errors.push(`${at}: frame after end (end was line ${endIndex})`);
    }
    switch (parsed.type) {
      case "start": {
        startSeen += 1;
        if (index !== 0) errors.push(`${at}: start is not the first frame`);
        if (startSeen > 1) errors.push(`${at}: second start frame`);
        if (typeof parsed.request_id !== "string" || parsed.request_id === "") {
          errors.push(`${at}: start.request_id missing`);
        } else {
          startId = parsed.request_id;
          if (!isUuidV4(parsed.request_id)) {
            errors.push(`${at}: start.request_id must be a UUIDv4`);
          } else if (parsed.request_id !== parsed.request_id.toLowerCase()) {
            errors.push(`${at}: start.request_id must be the lowercase canonical form`);
          }
          if (options.requestId !== undefined && parsed.request_id.toLowerCase() !== options.requestId.toLowerCase()) {
            errors.push(`${at}: start.request_id ${parsed.request_id} != ${options.requestId}`);
          }
        }
        if (!isRequestState(parsed.state)) {
          errors.push(`${at}: start.state must be one of ${REQUEST_STATES.join("|")}`);
        } else {
          state = parsed.state;
        }
        if (parsed.sample_rate !== STREAM_SAMPLE_RATE) errors.push(`${at}: start.sample_rate must be ${STREAM_SAMPLE_RATE}`);
        if (parsed.channels !== STREAM_CHANNELS) errors.push(`${at}: start.channels must be ${STREAM_CHANNELS}`);
        if (parsed.format !== STREAM_FORMAT) errors.push(`${at}: start.format must be ${STREAM_FORMAT}`);
        if (!isNonNegativeInt(parsed.queue_position)) errors.push(`${at}: start.queue_position must be a non-negative integer`);
        frames.push(parsed as unknown as StartFrame);
        return;
      }
      case "state": {
        if (startSeen === 0) errors.push(`${at}: state before start`);
        if (audioSeen) errors.push(`${at}: state frame after the first audio frame`);
        if (ackIndex !== undefined && index >= ackIndex) {
          errors.push(`${at}: state frame after the cancel ack (ack index ${ackIndex})`);
        }
        if (typeof parsed.request_id !== "string" || (startId !== null && parsed.request_id.toLowerCase() !== startId.toLowerCase())) {
          errors.push(`${at}: state.request_id does not match start`);
        }
        if (parsed.queue_position !== undefined && !isNonNegativeInt(parsed.queue_position)) {
          errors.push(`${at}: state.queue_position must be a non-negative integer`);
        }
        if (!isRequestState(parsed.state)) {
          errors.push(`${at}: state.state must be one of ${REQUEST_STATES.join("|")}`);
        } else {
          if (state !== null) {
            const from = REQUEST_STATES.indexOf(state);
            const to = REQUEST_STATES.indexOf(parsed.state);
            // A repeat of the current state is a heartbeat, in any state (lead ruling 2026-12-11 21:20).
            if (to < from) errors.push(`${at}: state moved backwards (${state} -> ${parsed.state})`);
          }
          state = parsed.state;
        }
        frames.push(parsed as unknown as StateFrame);
        return;
      }
      case "audio": {
        if (startSeen === 0) errors.push(`${at}: audio before start`);
        if (!audioSeen && state !== null && state !== "generating") {
          errors.push(`${at}: first audio while the request is still ${state} (generating was never announced)`);
        }
        audioSeen = true;
        if (ackIndex !== undefined && index >= ackIndex) {
          errors.push(`${at}: audio after the cancel ack (ack index ${ackIndex})`);
        }
        if (!isNonNegativeInt(parsed.seq)) {
          errors.push(`${at}: seq must be a non-negative integer, got ${describe(parsed.seq)}`);
        } else if (parsed.seq !== nextSeq) {
          errors.push(`${at}: seq ${parsed.seq}, expected ${nextSeq}`);
        }
        if (!isNonNegativeInt(parsed.samples) || parsed.samples === 0) {
          errors.push(`${at}: samples must be a positive integer`);
        }
        if (!isNonNegativeInt(parsed.sample_offset)) {
          errors.push(`${at}: sample_offset must be a non-negative integer, got ${describe(parsed.sample_offset)}`);
        } else if (parsed.sample_offset !== nextOffset) {
          errors.push(`${at}: sample_offset ${parsed.sample_offset}, expected ${nextOffset} (gap or overlap)`);
        }
        if (typeof parsed.pcm !== "string") {
          errors.push(`${at}: pcm missing`);
        } else {
          const bytes = base64DecodedLength(parsed.pcm);
          if (bytes === null) errors.push(`${at}: pcm is not valid base64`);
          else if (isNonNegativeInt(parsed.samples) && bytes !== parsed.samples * 2) {
            errors.push(`${at}: pcm decodes to ${bytes} bytes, expected ${parsed.samples * 2}`);
          }
        }
        // Continue from what the frame claims, so one bad frame reports once.
        nextSeq = (isNonNegativeInt(parsed.seq) ? parsed.seq : nextSeq) + 1;
        const samples = isNonNegativeInt(parsed.samples) ? parsed.samples : 0;
        nextOffset = (isNonNegativeInt(parsed.sample_offset) ? parsed.sample_offset : nextOffset) + samples;
        sampleSum += samples;
        frames.push(parsed as unknown as AudioFrame);
        return;
      }
      case "end": {
        if (startSeen === 0) errors.push(`${at}: end before start`);
        if (endIndex !== -1) errors.push(`${at}: second end frame`);
        else endIndex = index;
        checkEnd(parsed, at, sampleSum, errors);
        if (ackIndex !== undefined && index >= ackIndex
            && (parsed.status !== "cancelled" || parsed.reason !== "client")) {
          errors.push(`${at}: end after the cancel ack must be cancelled/client`);
        }
        frames.push(parsed as unknown as EndFrame);
        return;
      }
      default:
        errors.push(`${at}: unknown frame type ${JSON.stringify(parsed.type)}`);
    }
  });

  if (lines.length === 0) errors.push("empty stream: no start frame");
  else if (startSeen === 0) errors.push("no start frame");
  if (endIndex === -1 && !options.clientDisconnected) errors.push("no end frame");
  if (endIndex !== -1 && endIndex !== lines.length - 1) errors.push(`end is line ${endIndex}, not the last line`);

  return { ok: errors.length === 0, errors, frames, deliveredSamples: sampleSum };
}

function checkEnd(end: Record<string, unknown>, at: string, delivered: number, errors: string[]): void {
  const status = end.status;
  if (!(END_STATUSES as readonly unknown[]).includes(status)) {
    errors.push(`${at}: end.status ${JSON.stringify(status)} is not one of ${END_STATUSES.join("|")}`);
  }
  if (!isNonNegativeInt(end.total_samples)) {
    errors.push(`${at}: end.total_samples must be a non-negative integer`);
  } else if (end.total_samples !== delivered) {
    errors.push(`${at}: end.total_samples ${end.total_samples} != delivered samples ${delivered}`);
  }
  if (typeof end.duration_ms !== "number" || !Number.isFinite(end.duration_ms)) {
    errors.push(`${at}: end.duration_ms must be a number`);
  } else if (isNonNegativeInt(end.total_samples)
             && Math.abs(end.duration_ms - samplesToMs(end.total_samples)) > 1) {
    errors.push(`${at}: end.duration_ms ${end.duration_ms} does not match total_samples`);
  }
  const reason = end.reason;
  if (status === "ok" && reason !== undefined) errors.push(`${at}: end ok carries a reason`);
  if (status === "runaway_cut" && !(RUNAWAY_REASONS as readonly unknown[]).includes(reason)) {
    errors.push(`${at}: runaway_cut reason ${JSON.stringify(reason)} is not one of ${RUNAWAY_REASONS.join("|")}`);
  }
  if (status === "cancelled" && !(CANCEL_REASONS as readonly unknown[]).includes(reason)) {
    errors.push(`${at}: cancelled reason ${JSON.stringify(reason)} is not one of ${CANCEL_REASONS.join("|")}`);
  }
  if (status === "error" && (typeof reason !== "string" || reason.trim() === "")) {
    errors.push(`${at}: error end needs a reason`);
  }
  if (status === "runaway_cut") {
    if (end.cut_at_sample !== end.total_samples || end.cut_at_sample !== delivered) {
      errors.push(`${at}: runaway_cut needs cut_at_sample == total_samples == delivered samples `
        + `(${describe(end.cut_at_sample)}, ${describe(end.total_samples)}, ${delivered})`);
    }
  } else if (end.cut_at_sample !== undefined) {
    errors.push(`${at}: cut_at_sample on a ${typeof status === "string" ? status : describe(status)} end`);
  }
  if (end.stages !== undefined) {
    if (!isRecord(end.stages)) {
      errors.push(`${at}: end.stages must be an object`);
    } else {
      for (const [name, value] of Object.entries(end.stages)) {
        if (typeof value !== "number" || !Number.isFinite(value)) {
          errors.push(`${at}: end.stages.${name} must be a finite number, got ${describe(value)}`);
        }
      }
    }
  }
}

/** One received line with its receive time (any monotonic millisecond clock). */
export interface TimedLine {
  line: string;
  atMs: number;
}

export interface ValidateTimedStreamOptions extends ValidateStreamOptions {
  /** When the client sent the POST, on the same clock as atMs. */
  requestStartMs: number;
  /**
   * When observation stopped, if the stream has no end frame (the client gave
   * up or disconnected): the silence from the last frame to here counts as a gap,
   * and toward the first-audio deadline. Ignored when the stream has an end.
   */
  observedUntilMs?: number;
  /**
   * Multiplies every deadline. 1 = the contract's real-time deadlines; a stub
   * run with --pace p is checked with timeScale p.
   */
  timeScale?: number;
}

export interface TimedStreamValidation extends StreamValidation {
  /** Receive time of start, relative to requestStartMs. */
  startAfterMs: number | null;
  /** Longest silence between consecutive frames. */
  maxGapMs: number;
  /** First audio (or end, with no audio), relative to the frame that started the first-audio clock. */
  firstAudioAfterMs: number | null;
  /** Which clock applied: loading (10 s), generating (3 s), or none (no audio clock started). */
  firstAudioClock: "loading" | "generating" | null;
}

/**
 * Grammar plus the §5 client deadlines, checked against receive timestamps:
 * start within 2 s of the request; a frame at least every 5 s; first audio
 * within 10 s of the frame announcing loading, else within 3 s of the frame
 * announcing generating. Time spent queued has no first-audio deadline. An
 * end before any audio is on time only inside the first-audio deadline; a
 * later one is a breach unless it is cancelled/client (the client's own choice).
 */
export function validateTimedStream(
  events: readonly TimedLine[],
  options: ValidateTimedStreamOptions,
): TimedStreamValidation {
  const grammar = validateStream(events.map((event) => event.line), options);
  const errors = [...grammar.errors];
  const scale = options.timeScale ?? 1;
  if (!(scale > 0) || !Number.isFinite(scale)) errors.push(`timeScale must be a positive number, got ${describe(scale)}`);
  // A NaN compares false against every deadline, so non-finite times are errors up front.
  if (!Number.isFinite(options.requestStartMs)) errors.push(`requestStartMs must be a finite number, got ${describe(options.requestStartMs)}`);
  if (options.observedUntilMs !== undefined && !Number.isFinite(options.observedUntilMs)) {
    errors.push(`observedUntilMs must be a finite number, got ${describe(options.observedUntilMs)}`);
  }
  events.forEach((event, i) => {
    if (!Number.isFinite(event.atMs)) errors.push(`line ${i}: receive time is not a finite number`);
  });
  const startDeadline = START_DEADLINE_MS * scale;
  const gapLimit = FRAME_GAP_MS * scale;
  const warmLimit = WARM_FIRST_AUDIO_MS * scale;
  const loadLimit = LOADING_FIRST_AUDIO_MS * scale;
  const fmt = (ms: number) => `${Math.round(ms)} ms`;

  for (let i = 1; i < events.length; i += 1) {
    if (events[i].atMs < events[i - 1].atMs) errors.push(`line ${i}: receive time goes backwards`);
  }

  let startAfterMs: number | null = null;
  if (events.length > 0) {
    startAfterMs = events[0].atMs - options.requestStartMs;
    if (startAfterMs < 0) errors.push(`start arrived before the request (${fmt(-startAfterMs)} early)`);
    if (startAfterMs > startDeadline) {
      errors.push(`start arrived ${fmt(startAfterMs)} after the request (limit ${fmt(startDeadline)})`);
    }
  }

  let maxGapMs = 0;
  for (let i = 1; i < events.length; i += 1) {
    const gap = events[i].atMs - events[i - 1].atMs;
    maxGapMs = Math.max(maxGapMs, gap);
    if (gap > gapLimit) errors.push(`line ${i}: ${fmt(gap)} since the previous frame (limit ${fmt(gapLimit)})`);
  }
  const hasEnd = grammar.frames.some((frame) => frame.type === "end");
  if (!hasEnd && options.observedUntilMs !== undefined && events.length > 0) {
    const gap = options.observedUntilMs - events[events.length - 1].atMs;
    if (gap < 0) errors.push("observedUntilMs is before the last frame");
    maxGapMs = Math.max(maxGapMs, gap);
    if (gap > gapLimit) errors.push(`no frame for ${fmt(gap)} before observation stopped (limit ${fmt(gapLimit)})`);
  }

  let loadingAt: number | null = null;
  let generatingAt: number | null = null;
  let conclusiveAt: number | null = null;
  // Frames are recorded only for parseable lines, so pair them by re-parsing in order.
  for (const event of events) {
    let frame: { type?: unknown; state?: unknown; status?: unknown; reason?: unknown };
    try {
      frame = JSON.parse(event.line) as typeof frame;
    } catch {
      continue;
    }
    if (frame === null || typeof frame !== "object") continue;
    if (frame.type === "start" || frame.type === "state") {
      if (frame.state === "loading" && loadingAt === null) loadingAt = event.atMs;
      if (frame.state === "generating" && generatingAt === null) generatingAt = event.atMs;
    } else if (conclusiveAt === null && frame.type === "audio") {
      conclusiveAt = event.atMs;
    } else if (conclusiveAt === null && frame.type === "end") {
      // A client cancel is the client's choice, not a missed deadline.
      if (frame.status === "cancelled" && frame.reason === "client") break;
      conclusiveAt = event.atMs;
    }
  }
  let firstAudioClock: TimedStreamValidation["firstAudioClock"] = null;
  let firstAudioAfterMs: number | null = null;
  const clockStart: number | null = loadingAt ?? generatingAt;
  if (clockStart !== null) {
    firstAudioClock = loadingAt !== null ? "loading" : "generating";
    const limit = firstAudioClock === "loading" ? loadLimit : warmLimit;
    // observedUntilMs only stands in for a missing end: a stream that ended (a
    // client cancel included) is judged by its own frames, like trailing silence above.
    const until = conclusiveAt ?? (hasEnd ? null : options.observedUntilMs ?? null);
    if (until !== null) {
      firstAudioAfterMs = until - clockStart;
      if (firstAudioAfterMs > limit) {
        errors.push(`first audio ${fmt(firstAudioAfterMs)} after ${firstAudioClock} was announced (limit ${fmt(limit)})`);
      }
    }
  }

  return { ...grammar, ok: errors.length === 0, errors, startAfterMs, maxGapMs, firstAudioAfterMs, firstAudioClock };
}

/** Split an NDJSON body into lines (drops one trailing newline). */
export function splitNdjson(body: string): string[] {
  const lines = body.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}
