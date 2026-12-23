// Word oracle for polish tests: every word exactly, with its case and its
// attached marks after NFKC. Only a sentence-start capital on an otherwise
// lower-case word is ignored ("The" = "the", but "MW" != "mW"). A line-start
// list marker is tagged with its place ("#3"), so moving one onto another item
// changes the result even though the digits are conserved.
const WORD = /[\p{L}\p{N}_][\p{L}\p{M}\p{N}_]*(?:['’][\p{L}\p{M}\p{N}_]+)*/gu;

export function exactWords(text: string): string {
  const normalized = text.normalize("NFKC");
  const out: string[] = [];
  for (const match of normalized.matchAll(WORD)) {
    const before = normalized.slice(0, match.index);
    const after = normalized.slice(match.index + match[0].length);
    let word = match[0].replace(/’/gu, "'");
    if (/^\d{1,2}$/u.test(word) && /(?:^|\n)[ \t]*$/u.test(before) && /^\.(?:\s|$)/u.test(after)) {
      word = `#${word}`;
    } else if (/(?:^|[.!?:]["'”’)\]]*\s+|\n\s*)$/u.test(before) && /^\p{Lu}[\p{Ll}\p{M}]*(?:'[\p{Ll}\p{M}]+)*$/u.test(word)) {
      word = word[0].toLowerCase() + word.slice(1);
    }
    out.push(word);
  }
  return out.join(" ");
}
