// Word oracle for polish tests: every word exactly, with its case and its
// attached marks after NFKC. Only a sentence-start capital on a whole plain
// lower-case token of three letters or more is ignored ("The" = "the"), the
// same rule polish follows; "MW" != "mW", "Mm" != "mm", "Foo_bar" != "foo_bar".
// A line-start list marker is tagged with its place ("#3"), so moving one onto
// another item changes the result even though the digits are conserved.
const WORD = /[\p{L}\p{N}_][\p{L}\p{M}\p{N}_]*(?:['’][\p{L}\p{M}\p{N}_]+)*/gu;

export function exactWords(text: string): string {
  const normalized = text.normalize("NFKC");
  const out: string[] = [];
  for (const match of normalized.matchAll(WORD)) {
    const before = normalized.slice(0, match.index);
    const after = normalized.slice(match.index + match[0].length);
    let word = match[0].replace(/’/gu, "'");
    if (/^\d{1,2}$/u.test(word) && /(?:^|\n)\s*$/u.test(before) && /^\.\s+\S/u.test(after)) {
      word = `#${word}`;
    } else if (/(?:^|[.!?:]["'”’)\]]*\s+|\n\s*)$/u.test(before) &&
        /^\p{Lu}[\p{Ll}\p{M}]*(?:'[\p{Ll}\p{M}]+)*$/u.test(word) && (word.match(/\p{L}/gu)?.length ?? 0) >= 3) {
      word = word[0].toLowerCase() + word.slice(1);
    }
    out.push(word);
  }
  return out.join(" ");
}

// An independent statement of the case rule for what the new polish paths
// deliver: aligned whole tokens (compared case-blind) keep their case, except
// that a word with no capital after its first letter, no digit and no
// underscore may change the case of its first letter only.
export function caseRuleHolds(cleaned: string, result: string): boolean {
  const token = /[\p{L}\p{M}\p{N}_]+(?:['’.-][\p{L}\p{M}\p{N}_]+)*/gu;
  const a = cleaned.match(token) ?? [], b = result.match(token) ?? [];
  const key = (w: string) => w.toLowerCase().replace(/’/gu, "'");
  const table = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) {
    table[i][j] = key(a[i]) === key(b[j]) ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
  }
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (key(a[i]) !== key(b[j])) {
      if (table[i + 1][j] >= table[i][j + 1]) i++; else j++;
      continue;
    }
    const source = a[i].replace(/’/gu, "'"), word = b[j].replace(/’/gu, "'");
    const strict = /[\p{N}_]/u.test(source) || /\p{Lu}/u.test(source.slice(1));
    if (strict ? word !== source : word.slice(1) !== source.slice(1)) return false;
    i++; j++;
  }
  return true;
}
