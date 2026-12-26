// Polish is never dropped whole (Etan's rule, 2026-12-23). When a reply is
// rejected, keep the spans the same guards accept and give the raw text only
// to the span that fails. No model call, no new setting.

import { inlineCodeSpans } from "./stt-coherent-paragraphs";

/** Same bound as the rejected-reply punctuation projection. */
const MAX_SALVAGE_ALIGNMENT_CELLS = 1_000_000;
const WORD = /[\p{L}\p{M}\p{N}_]+(?:['’][\p{L}\p{M}\p{N}_]+)*/gu;
// A seam is one identical mark plus one space on both sides. Newlines, ellipses
// and quotes never become seams, so layout, lists and cutoffs stay whole.
const SEAM = /^[.!?,;:] $/u;

interface Word { key: string; start: number; end: number }
export interface SalvageCut { cleaned: number; candidate: number }
/**
 * polished: the guards accepted a change; same: accepted unchanged; raw: fell
 * back; late: not checked before the time limit, so his cleaned text.
 */
export interface SalvagePiece { text: string; kind: "polished" | "same" | "raw" | "late" }

function words(text: string): Word[] {
  return [...text.matchAll(WORD)].map(match => ({
    key: match[0].normalize("NFKC").toLowerCase().replace(/’/gu, "'"),
    start: match.index,
    end: match.index + match[0].length,
  }));
}

interface Seam { offset: number; mark: string }

/** "1. " at a line start belongs to its item, never a seam. */
function listMarker(text: string, word: Word, mark: string): boolean {
  return mark === ". " && /^\d+$/u.test(word.key) &&
    // Same whitespace as the guard's marker grammar (a non-breaking space too).
    /^\s*$/u.test(text.slice(text.lastIndexOf("\n", word.start - 1) + 1, word.start));
}

/**
 * Offsets where both texts can be cut: the same seam on both sides, and no
 * aligned word pair crosses the cut (the same number of aligned words lies
 * before it in each text). Unaligned words between two cuts form their own
 * span, so a deleted repeat or an invented sentence costs no neighbour.
 * Starts with {0,0} and ends with both lengths; [] when no inner cut exists.
 */
export function salvageCuts(cleaned: string, candidate: string): SalvageCut[] {
  const a = words(cleaned), b = words(candidate);
  if (a.length < 2 || b.length < 2 || (a.length + 1) * (b.length + 1) > MAX_SALVAGE_ALIGNMENT_CELLS) return [];
  // Word keys once, as integers, never per cell.
  const ids = new Map<string, number>();
  const id = (word: Word) => {
    let value = ids.get(word.key);
    if (value === undefined) ids.set(word.key, value = ids.size);
    return value;
  };
  const ka = Int32Array.from(a, id), kb = Int32Array.from(b, id);
  const lcs = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i][j] = ka[i] === kb[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  // alignedBefore[x]: aligned words before word x. Alignments are monotone, so
  // equal counts on both sides mean the same aligned pairs lie before the cut.
  const alignedA = new Uint32Array(a.length + 1), alignedB = new Uint32Array(b.length + 1);
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (ka[i] === kb[j]) { alignedA[i + 1] = 1; alignedB[j + 1] = 1; i++; j++; }
    else if (lcs[i + 1][j] >= lcs[i][j + 1]) i++;
    else j++;
  }
  for (let x = 1; x <= a.length; x++) alignedA[x] += alignedA[x - 1];
  for (let x = 1; x <= b.length; x++) alignedB[x] += alignedB[x - 1];
  const groups = new Map<number, { a: Seam[]; b: Seam[] }>();
  const collect = (list: Word[], text: string, aligned: Uint32Array, side: "a" | "b") => {
    // Runs of equal length pair up; an unclosed run is code to the end.
    const code = inlineCodeSpans(text, true) ?? [];
    for (let x = 1; x < list.length; x++) {
      const mark = text.slice(list[x - 1].end, list[x].start);
      if (!SEAM.test(mark) || code.some(span => list[x].start > span.start && list[x].start < span.end) || listMarker(text, list[x - 1], mark)) continue;
      const group = groups.get(aligned[x]) ?? { a: [], b: [] };
      group[side].push({ offset: list[x].start, mark });
      groups.set(aligned[x], group);
    }
  };
  collect(a, cleaned, alignedA, "a");
  collect(b, candidate, alignedB, "b");
  const cuts: SalvageCut[] = [{ cleaned: 0, candidate: 0 }];
  for (const k of [...groups.keys()].sort((x, y) => x - y)) {
    const { a: left, b: right } = groups.get(k)!;
    if (!left.length || !right.length) continue;
    // One side with one seam pairs with every seam on the other (still
    // monotone). Otherwise only the outer pair bounds the unaligned region.
    const pairs = left.length === 1 || right.length === 1
      ? left.flatMap(x => right.map(y => [x, y] as const))
      : [[left[0], right[0]], [left.at(-1)!, right.at(-1)!]] as const;
    for (const [x, y] of pairs) {
      if (x.mark === y.mark) cuts.push({ cleaned: x.offset, candidate: y.offset });
    }
  }
  if (cuts.length === 1) return [];
  cuts.push({ cleaned: cleaned.length, candidate: candidate.length });
  return cuts;
}

/**
 * Bisect between seams: a span that `accept` passes keeps its polish, a failing
 * span is split again, and a span with no inner seam left gets `fallback`
 * (`last` marks the span that ends the text).
 * `expired` is checked before each span: once it holds, every span not yet
 * checked keeps his cleaned text. Returns null when there is no seam or no
 * accepted span changed anything.
 */
export function salvageSpans(
  cleaned: string,
  candidate: string,
  accept: (cleaned: string, candidate: string) => string | null,
  fallback: (cleaned: string, candidate: string, last: boolean) => string,
  expired: () => boolean = () => false,
): SalvagePiece[] | null {
  const cuts = salvageCuts(cleaned, candidate);
  if (!cuts.length) return null;
  const pieces: SalvagePiece[] = [];
  const settle = (lo: number, hi: number, known: boolean) => {
    const c = cleaned.slice(cuts[lo].cleaned, cuts[hi].cleaned);
    const p = candidate.slice(cuts[lo].candidate, cuts[hi].candidate);
    // Keep the seam's space outside the guarded span.
    const space = /\s*$/u.exec(c)![0];
    // Words only the reply has get no span of their own: nothing he said is there.
    if (!c.trim()) {
      pieces.push({ text: c, kind: "raw" });
      return;
    }
    if (!known && expired()) {
      pieces.push({ text: c, kind: "late" });
      return;
    }
    const accepted = known ? null : accept(c.trimEnd(), p.trimEnd());
    if (accepted !== null) {
      pieces.push({ text: accepted + space, kind: accepted === c.trimEnd() ? "same" : "polished" });
      return;
    }
    if (hi - lo === 1) {
      pieces.push({ text: fallback(c.trimEnd(), p.trimEnd(), hi === cuts.length - 1) + space, kind: "raw" });
      return;
    }
    const mid = (lo + hi) >> 1;
    settle(lo, mid, false);
    settle(mid, hi, false);
  };
  // The whole reply already failed; start one level down.
  settle(0, cuts.length - 1, true);
  return pieces.some(piece => piece.kind === "polished") ? pieces : null;
}
