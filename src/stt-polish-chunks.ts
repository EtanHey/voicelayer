import { applyCoherentParagraphFallback, hasParagraphCodeBlock, sentenceBoundaries } from "./stt-coherent-paragraphs";
import { restoreSentencePunctuation } from "./stt-punctuation";
import { polishMeaningChanged, type STTPolishInput, type STTPolishResult } from "./stt-polish";

export const POLISH_CHUNK_CHARS = 1800;
export const POLISH_CHUNK_MAX_CHARS = 3600;
const terminal = (text: string) => /[.!?]["'”’»)\]]*$/u.test(text.trimEnd()) &&
  !/(?:\.{2,}|…)["'”’»)\]]*$/u.test(text.trimEnd());

/** Sentence ends are read BEFORE polish. An oversized sentence stays unpolished. */
export function planLongTakeChunks(text: string): Array<{ text: string; start: number; end: number; eligible: boolean }> {
  const ends = [...sentenceBoundaries(text).map(b => b.end), text.length];
  const result: Array<{ text: string; start: number; end: number; eligible: boolean }> = [];
  let start = 0;
  while (start < text.length) {
    const within = ends.filter(end => end > start && end <= start + POLISH_CHUNK_MAX_CHARS);
    const end = within.find(end => end >= start + POLISH_CHUNK_CHARS) ?? within.at(-1) ?? ends.find(end => end > start)!;
    const part = text.slice(start, end);
    result.push({ text: part, start, end, eligible: end - start <= POLISH_CHUNK_MAX_CHARS && !hasParagraphCodeBlock(part) });
    start = end;
  }
  return result;
}

/** Also protects a future pause-owned seam: a pause is not invented punctuation. */
export function preservesChunkSeam(source: string, proposed: string, startsContinuation: boolean, internalEnd: boolean): boolean {
  if (internalEnd && !terminal(source) && terminal(proposed)) return false;
  const first = (text: string) => text.match(/\p{L}/u)?.[0] ?? "";
  if (startsContinuation && /\p{Ll}/u.test(first(source)) && /\p{Lu}/u.test(first(proposed))) return false;
  return true;
}

/** Cleanups one chunk may spend on proving where it ends in the decoded words; they hold the daemon's only thread. */
const CUT_CLEANUPS_PER_CHUNK = 6;
const WINDOW_CHARS = 4_000;

/**
 * Candidate sentence ends, found window by window: one pass over a whole take costs the square of its length. An end missed at
 * a window's edge costs a try, never a wrong cut, because every cut must still be proven.
 */
function sentenceEnds(text: string): number[] {
  const ends: number[] = [];
  for (let from = 0; from < text.length;) {
    const found = sentenceBoundaries(text.slice(from, from + WINDOW_CHARS)).map(boundary => from + boundary.end);
    ends.push(...found);
    from = from + WINDOW_CHARS >= text.length ? text.length : found.at(-1) ?? from + WINDOW_CHARS;
  }
  return ends;
}

/**
 * The decoded words behind each chunk, asked for in order; null where that is not certain (that chunk is asked as before). Cleanup changes words the model has
 * to judge ("the next one" is cleaned to "the next 1"), so it must see both, as in a short take. Certain means: both ends are
 * sentence ends in the decoded words, everything up to each end cleans to exactly the cleaned text up to there, and the words
 * between them clean to exactly this chunk. Never an alignment or a guess: the sentence count only says which cut to try first.
 */
function decodedWords({ rawText: raw, cleanedText: cleaned, clean }: STTPolishInput): (start: number, end: number) => string | null {
  if (!clean) return () => null;
  const ends = sentenceEnds(cleaned), rawEnds = sentenceEnds(raw);
  /** Where the next chunk starts in `raw`, and how many sentence ends `raw` is ahead there. */
  let at: number | null = 0, ahead = 0;
  return (start, end) => {
    const from = at, before = ends.filter(other => other < end).length, expected = before + ahead;
    let left = CUT_CLEANUPS_PER_CHUNK;
    const cleansTo = (text: string, wanted: string) => {
      left--;
      try { return clean(text).trim() === wanted.trim(); } catch { return false; }
    };
    const cuts = end === cleaned.length ? [{ cut: raw.length, i: rawEnds.length }]
      : rawEnds.map((cut, i) => ({ cut, i })).filter(({ cut }) => cut > (from ?? 0))
        .sort((a, b) => Math.abs(a.i - expected) - Math.abs(b.i - expected));
    at = null;
    for (const { cut, i } of cuts) {
      if (left < 2) break;
      if (!cleansTo(raw.slice(0, cut), cleaned.slice(0, end))) continue;
      const own = from !== null && cleansTo(raw.slice(from, cut), cleaned.slice(start, end));
      if (own || at === null) { at = cut; ahead = i - before; }
      if (own) return raw.slice(from!, cut).trim();
    }
    return null;
  };
}

/** One deadline, contiguous source slices, and a deterministic unattempted remainder. */
export async function polishLongTake(input: STTPolishInput, budgetMs: number,
  run: (input: STTPolishInput, deadline: number) => Promise<STTPolishResult>): Promise<STTPolishResult> {
  const started = performance.now(), deadline = started + budgetMs;
  const parts = planLongTakeChunks(input.cleanedText), output: string[] = [];
  let applied = 0, attempted = 0, partial = 0;
  let failure: STTPolishResult | undefined;
  const said = decodedWords(input);
  for (const part of parts) {
    const [, prefix, body, suffix] = /^(\s*)([\s\S]*?)(\s*)$/u.exec(part.text)!;
    let text = body;
    const open = performance.now() < deadline && failure?.status !== "failed";
    // Also asked for a chunk that is not sent: the next chunk starts where this one ends.
    const rawText = open ? said(part.start, part.end) ?? body : body;
    if (part.eligible && open) {
      let result = await run({ ...input, rawText, cleanedText: body }, deadline);
      attempted++;
      // A salvaged chunk keeps its guarded spans; it counts toward a partial take.
      const usable = (status: string) => status === "applied" || status === "partial";
      // A chunk that came back after the shared deadline is not trusted: keep its source slice.
      if (usable(result.status) && performance.now() >= deadline) {
        result = { ...result, status: "rejected", text: body, polished: false, changed: false, reason: "chunk returned after the shared deadline" };
      }
      if (usable(result.status) && !preservesChunkSeam(body, result.text,
        part.start > 0 && !terminal(input.cleanedText.slice(0, part.start)), part.end < input.cleanedText.length)) {
        result = { ...result, status: "rejected", text: body, polished: false, changed: false, reason: "chunk seam changed" };
      }
      if (usable(result.status)) { text = result.text; applied++; if (result.status === "partial") partial++; }
      else failure ??= result;
      if (result.status === "failed") failure = result;
    }
    output.push(prefix + applyCoherentParagraphFallback(text) + suffix);
  }
  // Only the END of the whole take receives a terminal floor, never an internal seam.
  const joined = output.join("");
  const floored = restoreSentencePunctuation(joined);
  // A final unclosed backtick makes even an appended period part of the code.
  const text = joined.includes("`") && polishMeaningChanged(joined, floored) ? joined : floored;
  const complete = applied === parts.length && !partial;
  return {
    inputText: input.cleanedText, text, polishedText: applied ? text : null,
    mode: "on", status: complete ? "applied" : applied ? "partial" : failure?.status ?? "skipped",
    surface: input.surface ?? "dictation", changed: text !== input.cleanedText,
    polished: applied > 0, retried: false, latencyMs: performance.now() - started,
    chunkCounts: { applied, attempted, total: parts.length },
    reason: `Long-take chunks: applied=${applied}/${parts.length}, attempted=${attempted}${partial ? `, salvaged=${partial}` : ""}; ${failure?.status ?? (performance.now() >= deadline ? "shared budget expired" : "deterministic spans")}`,
    ...(failure?.failureKind ? { failureKind: failure.failureKind } : {}),
  };
}
