import { displayTokens } from "./display-tokens";
import { createCloneReadBuffer, type CloneReadBufferOptions } from "./clone-read-buffer";
import type { SpeakArchiveContext } from "../speak-archive";
import type { PlaybackOutcomeEvent, StateEvent, WordBoundary } from "../socket-protocol";
import type { PreparedSeek } from "./seek-audio";

export interface LongReadChunk {
  audioFile: string;
  durationMs: number;
  wordBoundaries: WordBoundary[];
  /** Original callback duration when this audio was supplied by queue preparation. */
  preparedSynthesisMs?: number;
}
export interface PlayedChunk {
  chunk: LongReadChunk;
  text: string;
  playedMs: number;
  startMs?: number;
}
export interface SeekResult {
  outcome: "accept" | "noop" | "reject";
  reason?: string;
  offset_ms?: number;
  clamped?: boolean;
  /** A stale Pause/Resume: the player that is actually current, its logical read and where its audio sits. */
  playback_id?: string;
  generation?: number;
  utterance_id?: string;
  chunk_start_ms?: number;
  chunk_duration_ms?: number;
  duration_ms?: number;
}
export interface LongReadSeek {
  seek(offsetMs: number, preserveWord?: boolean): SeekResult; restart(): SeekResult;
  cancelPendingSeek?(): void;
  pendingPosition?(): { info: NonNullable<StateEvent["long_read"]>; offsetMs: number } | undefined;
}

export interface LongReadDependencies {
  /** Private ingress identity; generation/artifact persistence is a later unit. */
  archiveContext?: SpeakArchiveContext;
  initialOffsetMs?: number;
  registerSeek?(control: LongReadSeek): void;
  canReplay?(chunk: LongReadChunk): boolean;
  prepareSeek?(chunk: LongReadChunk, offsetMs: number, signal: AbortSignal, preserveWord: boolean): Promise<PreparedSeek>;
  disposeSeek?(file?: string): void;
  seekFailed?(error: unknown): void;
  /** Lane B: a seek (or replay) was committed at this read-global offset; the playing chunk is replaced now. */
  seekCommitted?(offsetMs: number, requestedOffsetMs: number): void;
  /** Every synthesized chunk grows the seekable total; `final` once all chunks exist. */
  onDuration?(totalMs: number, final: boolean): void;
  /** Selection clone reads may build a larger reserve before starting playback. */
  cloneBuffer?: CloneReadBufferOptions;
  synthesize(text: string, index: number, signal: AbortSignal): Promise<LongReadChunk>;
  play(chunk: LongReadChunk, text: string, info: NonNullable<StateEvent["long_read"]>, position: { offsetMs: number; durationMs: number; getDurationMs(): number; readySuccessor(): LongReadChunk | undefined; isSeek?: boolean; sliceFile?: string }): {
    interrupt?(): void;
    started: Promise<boolean>;
    exited: Promise<Pick<PlaybackOutcomeEvent, "status" | "reason" | "stopped_at_ms">>;
  };
  /** Audible completion precedes History persistence and artifact cleanup. */
  playbackFinished?(): void;
  /** Whole utterance once: every synthesized chunk in order, plus the canonical text. */
  saveHistory(audio: PlayedChunk[], info: { text: string; missingChunks: number[] }): Promise<void>;
  dispose(chunk: LongReadChunk, index: number): void | Promise<void>;
}

/** TELE1: the teleprompter shows one document; chunk boundaries stay audio-only. `chunk_word_starts`
 * indexes each chunk's first whitespace token in `text`. Synthesis chunks drop the line breaks between
 * sentences, so the display text keeps them whenever its tokens are exactly the chunks' tokens. */
export function longReadDocument(displayText: string, texts: string[]): { text: string; chunk_word_starts: number[] } {
  const tokens = (text: string) => displayTokens(text).map(m => m[0]);
  const chunkTokens = texts.map(tokens), all = chunkTokens.flat(), display = tokens(displayText);
  let next = 0;
  const chunk_word_starts = chunkTokens.map((chunk) => { const at = next; next += chunk.length; return at; });
  const same = display.length === all.length && display.every((token, i) => token === all[i]);
  // Keep the chunk-local code context when the original document cannot tile it.
  // U+2029 is whitespace in both clients and resets backtick/link context without
  // adding a display token. A space would let a stray backtick pair across chunks.
  const joined = texts.join(" ");
  const joinedTokens = tokens(joined);
  const joinedTiles = joinedTokens.length === all.length && joinedTokens.every((token, i) => token === all[i]);
  return { text: same ? displayText : joinedTiles ? joined : texts.join("\u2029"), chunk_word_starts };
}

type Synthesis = { chunk: LongReadChunk } | { error: unknown };

/** One playing/preparing chunk plus bounded lookahead, with one synthesis in flight. */
export async function runLongRead(
  texts: string[], id: string, signal: AbortSignal, deps: LongReadDependencies, lookahead: 1 | 2 = 1,
): Promise<void> {
  const owned = new Map<number, LongReadChunk>();
  const ready = new Map<number, Promise<Synthesis>>();
  let heard = false;
  let inFlight: Promise<Synthesis> | undefined;
  let currentIndex = 0;
  let nextIndex = 0;
  let closing = false;
  let synthesisFailed = false;
  let startupBuffer = deps.cloneBuffer && texts.length > 1 ? createCloneReadBuffer(deps.cloneBuffer) : undefined;
  let startupTimer: AbortController | undefined;
  let startupDeadline: Promise<void> | undefined;
  let bufferedChunks = 0;
  let playbackLookahead: number = lookahead;
  let localOffsetMs = deps.initialOffsetMs ?? 0;
  let initialSeek = localOffsetMs > 0;
  let target: { index: number; local: number; sliceFile?: string } | undefined;
  let playback: ReturnType<LongReadDependencies["play"]> | undefined;
  let seeking: AbortController | undefined;
  const conversions = new Set<Promise<void>>();
  let seekFile: string | undefined;
  let isSeek = false;
  let wake!: () => void;
  let changed = new Promise<void>((resolve) => { wake = resolve; });
  const duration = () => [...owned.values()].reduce((total, chunk) => total + chunk.durationMs, 0);
  const chunkStart = (index: number) => [...owned.entries()].reduce((total, [i, chunk]) => total + (i < index ? chunk.durationMs : 0), 0);
  const seek = (offsetMs: number, replay: boolean, preserveWord = false): SeekResult => {
    if (!Number.isFinite(offsetMs) || offsetMs < 0) return { outcome: "reject", reason: "invalid offset" };
    if (closing || signal.aborted) return { outcome: "noop", reason: "nothing playing" };
    if (replay) {
      for (let i = 0; i <= currentIndex; i++) {
        const chunk = owned.get(i);
        if (!chunk || deps.canReplay?.(chunk) === false) return { outcome: "reject", reason: "Replay prefix audio unavailable" };
      }
    }
    if (owned.size === 0) return { outcome: "noop", reason: "not ready" };
    const total = duration(), offset = Math.min(offsetMs, total);
    let index = 0, local = offset;
    while (index < owned.size - 1 && local >= owned.get(index)!.durationMs) {
      local -= owned.get(index)!.durationMs; index++;
    }
    seeking?.abort(); seeking = undefined;
    const apply = ({ offsetMs: landing, sliceFile }: PreparedSeek) => {
      // A committed cursor must survive while a newer conversion is pending.
      // Replacing it early could turn its interrupted player into a read stop.
      deps.disposeSeek?.(target?.sliceFile);
      target = { index, local: landing, sliceFile };
      deps.seekCommitted?.(chunkStart(index) + landing, offset);
      playback?.interrupt?.(); wake();
    };
    // Global zero reuses the retained original; no asynchronous slice can overtake Stop.
    if (replay || !deps.prepareSeek) apply({ offsetMs: local });
    else {
      const preparation = new AbortController(); seeking = preparation;
      const conversion = (async () => {
        try {
          const position = await deps.prepareSeek!(owned.get(index)!, local, AbortSignal.any([signal, preparation.signal]), preserveWord);
          if (seeking !== preparation || closing || signal.aborted) { deps.disposeSeek?.(position.sliceFile); return; }
          seeking = undefined; apply(position);
        } catch (error) {
          if (seeking === preparation) {
            seeking = undefined;
            if (!signal.aborted && !closing) deps.seekFailed?.(error);
          }
        }
      })();
      conversions.add(conversion);
      void conversion.then(() => conversions.delete(conversion));
    }
    return { outcome: "accept", offset_ms: offset, clamped: offsetMs > total };
  };
  deps.registerSeek?.({ seek: (offset, preserveWord) => seek(offset, false, preserveWord), restart: () => seek(0, true),
    cancelPendingSeek: () => { seeking?.abort(); seeking = undefined; },
    pendingPosition: () => target ? { offsetMs: target.local, info: { id, chunk_index: target.index,
      chunk_count: texts.length, chunk_start_ms: chunkStart(target.index) } } : undefined });

  const pump = () => {
    const limit = startupBuffer ? bufferedChunks : currentIndex + playbackLookahead;
    if (closing || signal.aborted || synthesisFailed || inFlight ||
        nextIndex >= texts.length || nextIndex > limit) return;
    const index = nextIndex++;
    const buffer = startupBuffer;
    const synthesisStarted = buffer?.now() ?? 0;
    // Handle rejection immediately, even while the consumer is preparing/playing.
    const synthesis: Promise<Synthesis> = deps.synthesize(texts[index], index, signal).then(
      (chunk) => {
        buffer?.observe(index, chunk.preparedSynthesisMs ?? buffer.now() - synthesisStarted,
          chunk.durationMs, chunk.preparedSynthesisMs !== undefined);
        owned.set(index, chunk);
        if (!signal.aborted) deps.onDuration?.(duration(), owned.size === texts.length);
        return { chunk };
      },
      (error) => ({ error }),
    );
    ready.set(index, synthesis);
    inFlight = synthesis;
    void synthesis.then((result) => {
      inFlight = undefined;
      if ("error" in result) synthesisFailed = true;
      // Refill at synthesis completion, never wait for the player's started signal.
      pump();
    });
  };

  try {
    if (signal.aborted || texts.length === 0) return;
    while (startupBuffer && !signal.aborted) {
      pump();
      const synthesis = ready.get(bufferedChunks)!;
      if (bufferedChunks > 0 && Number.isFinite(startupBuffer.timeLeft()) && !startupDeadline) {
        startupTimer = new AbortController();
        startupDeadline = startupBuffer.waitForDeadline(AbortSignal.any([signal, startupTimer.signal]));
      }
      const result = await (startupDeadline ? Promise.race([synthesis, startupDeadline]) : synthesis);
      if (signal.aborted) return;
      if (result && "error" in result) {
        if (bufferedChunks === 0) throw result.error;
        // Keep the failed result in ready so playback encounters it in order.
        break;
      }
      if (result) bufferedChunks++;
      if (!result || startupBuffer.timeLeft() === 0 || startupBuffer.canStart(bufferedChunks)) break;
    }
    // Continue synthesis while consuming the reserve, including after pause or seek.
    playbackLookahead += Math.max(0, bufferedChunks - 1);
    startupBuffer = undefined;
    startupTimer?.abort();
    while (currentIndex < texts.length && !signal.aborted) {
      if (target) {
        deps.disposeSeek?.(seekFile);
        currentIndex = target.index; localOffsetMs = target.local; seekFile = target.sliceFile; isSeek = true; target = undefined;
        initialSeek = false;
        changed = new Promise<void>((resolve) => { wake = resolve; });
      }
      pump();
      const index = currentIndex;
      const result = await Promise.race([ready.get(index)!, changed.then(() => undefined)]);
      if (signal.aborted) break;
      if (target || !result) continue;
      if ("error" in result) throw result.error;
      if (localOffsetMs >= result.chunk.durationMs) {
        deps.disposeSeek?.(seekFile); seekFile = undefined; isSeek = false;
        currentIndex = index + 1; localOffsetMs -= result.chunk.durationMs; continue;
      }
      if (initialSeek) {
        const position = await deps.prepareSeek?.(result.chunk, localOffsetMs, signal, false);
        seekFile = position?.sliceFile;
        localOffsetMs = position?.offsetMs ?? localOffsetMs;
        if (signal.aborted) break;
        isSeek = true; initialSeek = false;
        if (target) { deps.disposeSeek?.(seekFile); seekFile = undefined; continue; }
      }
      const offsetMs = chunkStart(index);
      playback = deps.play(result.chunk, texts[index], {
        id, chunk_index: index, chunk_count: texts.length, chunk_start_ms: offsetMs,
        ...(owned.size === texts.length ? { estimated_total_ms: duration() } : {}),
      }, { offsetMs: localOffsetMs, durationMs: duration(), getDurationMs: duration,
        readySuccessor: () => signal.aborted || target ? undefined : owned.get(index + 1), isSeek, sliceFile: seekFile });
      seekFile = undefined; // Successful enqueue transfers slice ownership to the player.
      const started = await playback.started;
      const outcome = await playback.exited;
      playback = undefined;
      if (started) {
        const endMs = outcome.status === "completed" ? result.chunk.durationMs
          : Math.max(0, Math.min(result.chunk.durationMs, outcome.stopped_at_ms));
        if (endMs > localOffsetMs) heard = true;
      }
      if (signal.aborted) break;
      if (target) continue;
      if (outcome.status !== "completed" && !(outcome.status === "skipped" && outcome.reason === "player-error")) break;
      currentIndex = index + 1; localOffsetMs = 0; isSeek = false;
    }
    if (currentIndex === texts.length && !signal.aborted) deps.playbackFinished?.();
  } finally {
    closing = true;
    startupTimer?.abort();
    seeking?.abort();
    await Promise.all([...conversions]);
    deps.disposeSeek?.(seekFile);
    deps.disposeSeek?.(target?.sliceFile);
    // Reap the owned synthesis before history/disposal; a late result is never played.
    if (inFlight) await inFlight;
    try {
      // History is the utterance, not the listening path: replays and seeks never
      // repeat it, and skipped or unheard words stay. Only a chunk never synthesized
      // (stopped first) lacks audio, and it is named rather than silently dropped.
      if (heard) {
        const audio: PlayedChunk[] = [], missingChunks: number[] = [];
        texts.forEach((text, index) => {
          const chunk = owned.get(index);
          if (chunk) audio.push({ chunk, text, playedMs: chunk.durationMs }); else missingChunks.push(index);
        });
        await deps.saveHistory(audio, { text: texts.join(" "), missingChunks });
      }
    } finally {
      for (const [index, chunk] of owned) await deps.dispose(chunk, index);
    }
  }
}

