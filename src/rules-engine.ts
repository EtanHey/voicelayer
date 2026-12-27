import { hasDirectQuestionOpener } from "./stt-interrogative";
import { dictionarySurfacePattern, dictionaryOccurrencePattern, dictionaryReplacement, isWholeDictionarySurface } from "./stt-dictionary-matching";

/**
 * Dev-aware post-processing rule engine for dictation output.
 *
 * Seven stages in priority order (total target: <5ms):
 * 1. Filler removal
 * 2. Spoken punctuation
 * 3. Case formatting commands
 * 4. Number formatting
 * 5. Tech vocabulary
 * 6. Auto-capitalization
 * 7. Custom aliases
 *
 * AIDEV-NOTE: This is rules-only, no LLM. Zero hallucination risk.
 * LLM cleanup is deferred to Phase B6. Rules process in <1ms typically.
 */

export interface RulesConfig {
  aliases?: Record<string, string>;
  /** Only sources loaded from the user's vocabulary store may match an attached English possessive. */
  possessiveAliasSources?: ReadonlySet<string>;
  hebrewLatinAliasSources?: ReadonlySet<string>;
  shouldApplyAlias?: (source: string, text: string) => boolean;
  disabledStages?: Set<string>;
  aggressiveFillerRemoval?: boolean;
}

/**
 * Apply all post-processing rules to raw transcription text.
 * Returns cleaned, dev-formatted text ready for paste.
 */
export function applyRules(text: string, config?: RulesConfig, normalizeTerms?: (text: string) => string): string {
  const result = applyRulesKeepingFillerGaps(text, config);
  return (normalizeTerms ? normalizeTerms(result) : result).replaceAll(FILLER_GAP, " ");
}

function applyRulesKeepingFillerGaps(text: string, config?: RulesConfig): string {
  const names = new Set<string>();
  // Stage 1: Filler removal (highest priority — clean noise first)
  if (config?.disabledStages?.has("fillers")) return applyRulesAfterFillers(text, names, config);
  const { out, compare } = removeFillers(text, config?.aggressiveFillerRemoval ?? false, names);
  const plain = applyRulesAfterFillers(out, names, config);
  if (!compare) return plain;
  // Taking a filler and its marks away ("My goals are, um, first, …") can break a list or make one.
  // The old removal decides: where it gives no list there is none, and where it gives one no item is lost.
  const old = applyRulesAfterFillers(compare.old, names, config);
  const items = (value: string) => value.match(/^\d+\. \S/gmu)?.length ?? 0;
  const listed = items(old) > 1, fits = (value: string) => listed ? items(value) >= items(old) : items(value) < 2;
  if (fits(plain)) return plain;
  const other = listed ? applyRulesAfterFillers(compare.kept, names, config)
    : applyRulesAfterFillers(out, names, { ...config, disabledStages: new Set([...(config?.disabledStages ?? []), "enumerators"]) });
  return fits(other) ? other : old;
}

// `afterFillers`: the names a removed filler and its comma stood before ("It failed. Um, config.ts is gone.").
function applyRulesAfterFillers(text: string, afterFillers: Set<string>, config?: RulesConfig): string {
  let result = text;

  const disabled = config?.disabledStages;
  const appliedAliasTerms = new Set<string>();

  // Whisper's comma-wrapped commands are unwrapped FIRST, before any other
  // substitution. preserveCodeTokens rewrites "open paren" to "(" and would
  // otherwise hide the command from the unwrap, shipping "foo, (, bar" with
  // whisper's commas still in it (Macroscope, PR #32).
  if (!disabled?.has("punctuation")) {
    result = dropWhisperCommaBeforeNewline(result);
    result = unwrapCommaWrappedCommands(result);
    result = dropWhisperDelimiterAfterNewline(result);
  }

  // Stage 7: Custom aliases (before tech vocab to allow user overrides)
  if (!disabled?.has("aliases") && config?.aliases) {
    result = applyAliases(
      result,
      config.aliases,
      config.hebrewLatinAliasSources,
      config.shouldApplyAlias,
      config.possessiveAliasSources,
      { onApplied: (term) => appliedAliasTerms.add(term) },
    );
  }

  // Canonical dictionary spelling is final, including number words.
  const canonicalTerms = [...appliedAliasTerms].sort((a, b) => b.length - a.length);
  const protectedOutputs: string[] = [];
  for (const term of canonicalTerms) {
    result = result.split(term).join(`\uE000${String.fromCharCode(0xE100 + protectedOutputs.length)}\uE001`);
    protectedOutputs.push(applyPreNumberFormatting(term, disabled));
  }
  // Decide noun/command intent before code and punctuation commands can produce
  // decoder-looking marks. Aliases have already had their normal first pass.
  const layoutNouns: string[] = [];
  if (!disabled?.has("punctuation")) result = result.replace(/\b(?:new paragraph|new line)\b/giu,
    (phrase: string, start: number) => {
      if (!isLayoutNoun(result, start, start + phrase.length, true)) return phrase;
      const marker = `\uE200${String.fromCodePoint(0xE300 + layoutNouns.length)}\uE201`;
      layoutNouns.push(phrase);
      return marker;
    });
  result = applyPreNumberFormatting(result, disabled);
  if (!disabled?.has("numbers")) {
    result = applyNumberFormatting(result);
    result = joinSpokenIdentifierDigits(result);
  }
  for (let i = 0; i < protectedOutputs.length; i++) {
    result = result.split(`\uE000${String.fromCharCode(0xE100 + i)}\uE001`).join(protectedOutputs[i]);
  }
  if (!disabled?.has("numbers") && !disabled?.has("aliases") && config?.aliases) {
    const normalizedAliases: Record<string, string> = {};
    const originalSources = new Map<string, string>();
    const normalizeVariant = (source: string, years = true) => applyNumberFormatting(source, { years }).replace(
      /\b(\d+)[ \t]+point[ \t]+(\d+)\b/gi, "$1.$2");
    // A source like "twenty twenty six" normalizes to a year when it stands alone, but the same words mid-sentence
    // without a year cue stay split ("20 26"); keep both forms so the alias matches either way.
    const variants = (source: string) => [...new Set([normalizeVariant(source), normalizeVariant(source, false)])];
    for (const [from, to] of Object.entries(config.aliases)) {
      for (const normalized of variants(from)) {
        normalizedAliases[normalized] = to;
        originalSources.set(normalized, from);
      }
    }
    const normalizeSources = (sources?: ReadonlySet<string>) => new Set(
      [...(sources ?? [])].flatMap(variants));
    result = applyAliases(result, normalizedAliases,
      normalizeSources(config.hebrewLatinAliasSources),
      config.shouldApplyAlias ? (source, text) => config.shouldApplyAlias!(originalSources.get(source) ?? source, text) : undefined,
      normalizeSources(config.possessiveAliasSources), { protectedTerms: canonicalTerms.map(term => applyPreNumberFormatting(term, disabled)) });
  }

  // Stage 2: Spoken punctuation
  if (!disabled?.has("punctuation")) {
    result = applyPunctuation(result);
    result = normalizePunctuationClusters(result);
  }
  layoutNouns.forEach((phrase, index) => {
    result = result.split(`\uE200${String.fromCodePoint(0xE300 + index)}\uE201`).join(phrase);
  });

  // Percent normalization (depends on number formatting and punctuation stages)
  if (!disabled?.has("numbers") && !disabled?.has("punctuation")) {
    result = normalizePercentPhrases(result);
  }

  // Stage 4b: turn spoken enumerator heads into a deterministic list before
  // capitalization sees the inserted `N. ` sentence boundaries.
  if (!disabled?.has("enumerators")) {
    result = applySpokenEnumeratorsWithDetail(result).text;
  }

  // Stage 6: Auto-capitalization (last — after all text transformations)
  if (!disabled?.has("capitalization")) {
    result = autoCapitalize(result, afterFillers);
  }

  // Final cleanup: collapse multiple spaces, drop the horizontal whitespace
  // hugging a line break (whisper's raw segments arrive as "...thing.\n And
  // then..."), trim.
  result = result.replace(/  +/g, " ");
  result = result.replace(/[^\S\n]*\n[^\S\n]*/g, "\n");
  result = result.trim();

  return result;
}

function applyPreNumberFormatting(text: string, disabled?: Set<string>): string {
  let result = text;
  // Stage 5: Tech vocabulary
  if (!disabled?.has("techVocab")) result = applyTechVocab(result);
  if (!disabled?.has("codeTokens")) result = preserveCodeTokens(result);
  // Stage 3: Case formatting commands precede punctuation and numbers.
  if (!disabled?.has("caseFormatting")) result = applyCaseFormatting(result);
  return result;
}

const CODE_TOKEN_PATTERNS: [RegExp, string][] = [
  [/\bon click\b/gi, "onClick"],
  [/\bon change\b/gi, "onChange"],
  [/\bon submit\b/gi, "onSubmit"],
  [/\bopen paren\b/gi, "("],
  [/\bclose paren\b/gi, ")"],
];

export function preserveCodeTokens(text: string): string {
  let result = text.replace(/\bdot[ \t]+([A-Za-z_][\w$]*)\b/g, (match, token: string, start: number) => {
    // An article alone is also common before a file name ("the dot env file").
    const next = token.toLowerCase();
    const noun = NOUN_FOLLOWERS_AFTER.has(next) || /^(?:and|or|that|which|has|had|will|can|product)$/.test(next);
    if (noun && NOUN_DETERMINERS_BEFORE.has(wordBefore(text, start))) return match;
    return "." + token;
  });
  for (const [pattern, replacement] of CODE_TOKEN_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  result = result.replace(/\(\s+/g, "(");
  result = result.replace(/\)\s+\./g, ").");
  result = result.replace(/\s+\)/g, ")");
  return result.trim();
}

// --- Stage 1: Filler removal ---

// A hair space is whitespace for prose context ("the um dash"), but cannot
// complete a literal phrase. Keep it through both alias passes and final casing.
const FILLER_GAP = "\u200A";

// These expressions can carry meaning and are ordinary English. They remain
// available only for callers that explicitly opt into the legacy aggressive
// behavior; deleting them unconditionally changes what the speaker asserted.
const AGGRESSIVE_FILLER_PATTERNS: RegExp[] = [
  /\b(?:basically|essentially|actually|literally)\b/gi,
  /\bkind of\b/gi,
  /\bsort of\b/gi,
  /\blike\b(?=\s+(?:really|very|so|just|totally|super))/gi,
  /^like\b\s*/gi,
  /\s+like$/gi,
];

// English and Hebrew acoustic fillers. Discourse markers like "כאילו" stay in prose, and the Hebrew ones go only
// between spaces, so words that start like them (אמש "last night", אהבה "love") are never cut.
// One or more fillers in a row, with the marks between and after them.
const FILLER = String.raw`\b(?!(?:UM|UH|ER)\b)(?:[Uu][Mm]|[Uu][Hh]|[Ee][Rr])\b(?!…|\.{2,}|\p{Pd})`;
const FILLER_RUN = new RegExp(
  String.raw`${FILLER}(?:[,.!?]?[^\S\n]*${FILLER})*(?:[^\S\n]*,|[.!?](?=\s|$))?|(?<=^|\s)(?:אמ|אה)(?=\s|$)`, "gu");

// Words that take no comma after them, so one that stood beside a removed filler was the filler's.
const DETERMINERS = new Set("the a an my your our their its every של".split(" "));
// These take one only where a clause ends on them ("if you can, call me", "that is what it is, nobody minds").
const LINKS = [
  "is are was were am it's that's there's i'm we're they're you're he's she's",
  "of to from into at with for",
  "can could will would should must",
  "i we they he she",
].map(group => new Set(group.split(" ")));
const CLAUSE_ENDS_ON_LINK = /(?:^|[^\p{L}])(?:if|when|what|where|who|how|why|which|whatever|wherever|than|as)(?=[^\p{L}])/iu;
// A word that opens a clause or a new try keeps the comma before it.
const OPENS_CLAUSE = new Set((
  "and but or so because which who that then if when while where what how why nor yet though although unless until since " +
  "i you he she it we they there here nobody everyone someone nothing everything yes yeah no okay ok well thanks please maybe " +
  "never actually sorry anyway let let's um uh er " +
  "i'm it's that's there's he's she's we're you're they're"
).split(" "));

/** Whether the comma beside a removed filler was the filler's own. When it is not clear, the comma stays. */
function commaWasTheFillers(before: string, after: string): boolean {
  if (/^\s*(?:$|[.,;:!?)\]}])/u.test(after)) return true;
  const spelled = /(?<![\p{L}\p{N}_'’])[\p{L}'’]+$/u.exec(before)?.[0];
  const next = /^\s*([\p{L}\p{N}'’]*)/u.exec(after)![1]!;
  if (!spelled) return false;
  const word = spelled.toLowerCase().replace(/’/gu, "'"), follows = next.toLowerCase().replace(/’/gu, "'");
  if (word === follows || OPENS_CLAUSE.has(follows)) return false;
  // "Plan A" is a name; "A" opening a sentence is the article.
  if (DETERMINERS.has(word)) return !DETERMINERS.has(follows) && !/^(?:this|these|those|his|her|some|any)$/u.test(follows) && !(spelled === "A" && !/(?:^|[.!?…\n])\s*A$/u.test(before));
  if (word === "את") return next.startsWith("ה");
  const group = LINKS.find(words => words.has(word));
  if (!group || group.has(follows) || !/^[\p{Ll}\p{N}]/u.test(next)) return false;
  return !CLAUSE_ENDS_ON_LINK.test(before.slice(Math.max(...[..."\n,.;:!?…"].map(mark => before.lastIndexOf(mark))) + 1));
}

/** Without its trailing spaces; a line break stays. */
function trimSpacesRight(text: string): string {
  let end = text.length;
  while (end > 0 && /[^\S\n]/u.test(text[end - 1]!)) end--;
  return text.slice(0, end);
}

// How fillers were removed until w130: each alone, with every mark around it left standing. Only asked about its lists.
function oldFillerRemoval(text: string): string {
  return text.replace(/,\s*[Ee]r\s*,/gu, ",").replace(new RegExp(FILLER, "gu"), FILLER_GAP)
    .replace(/(?:^|\s)(?:אמ|אה)(?=\s|$)/gu, FILLER_GAP).replace(/  +/gu, " ");
}

/**
 * Takes out every filler after the opening one. A mark that belongs to the words around it stays: a sentence end
 * before the filler, a full stop after it, a comma the words need. The filler's own comma or full stop goes with it.
 * keepCommas: the commas right after or before a list head stay.
 * `names` collects the names ("config.ts") that follow a removed filler and its comma.
 */
function withoutFillerRuns(text: string, keepCommas: boolean, names?: Set<string>): string {
  let out = "", from = 0;
  for (const run of text.matchAll(FILLER_RUN)) {
    out += text.slice(from, run.index);
    from = run.index + run[0].length;
    let left = trimSpacesRight(out);
    const comma = left.endsWith(",");
    if (comma) left = trimSpacesRight(left.slice(0, -1));
    const end = /[.!?]/u.exec(run[0])?.[0] ?? "", place = placeBefore(left.slice(-60), /^\p{Lu}/u.test(run[0]));
    let mark = place === "sentence" ? "" : end;
    const commas = comma || run[0].includes(","), after = text.slice(from, from + 60);
    if (place === "word" && !end && commas &&
        (!commaWasTheFillers(left.slice(-300), after) || joinsSpokenCommand(left, text.slice(from)))) mark = ",";
    const name = commas && names && nameAt(text.slice(from).trimStart());
    if (name) names.add(name);
    const closesHead = keepCommas && commas && LIST_HEAD_BEFORE_FILLER.test(left.slice(-60));
    if (closesHead) left = left.replace(/[.,:]?\s*$/u, "");
    if (closesHead || (keepCommas && commas && !/[.?!;:\n]$/u.test(left) && LIST_HEAD_AFTER_FILLER.test(after.trimStart()))) mark = ",";
    // A filler alone on its line takes the line with it.
    if (left.endsWith("\n")) from += /^[^\S\n]*\n?/u.exec(after)![0].length;
    out = left + mark + (place === "word" && !mark ? FILLER_GAP : " ");
  }
  return out + text.slice(from);
}

// The whole word the text begins with, if it is shaped like a file or code name: a capital, digit, . _ or / inside.
function nameAt(text: string): string | undefined {
  const word = /^[a-z][\w$]*(?:[./-]+[\w$]+)*/u.exec(text)?.[0];
  return word && /.[A-Z\d._/]/u.test(word) ? word : undefined;
}

const TITLES = /(?:^|[^\p{L}])(?:dr|mr|mrs|ms|prof|st)\.$/iu;

/** What a removed filler stood after: a sentence end (or line start), another mark, or a word. */
function placeBefore(left: string, capital: boolean): "sentence" | "mark" | "word" {
  if (/^$|\n$/u.test(left)) return "sentence";
  // After a cut-off word everything stays as it was.
  if (/(?:…|\.\.)$/u.test(left)) return "word";
  if (/[.!?]$/u.test(left)) {
    // "etc. um, whatever" goes on; "etc. Um, whatever" is a new sentence.
    const goesOn = !capital && !TITLES.test(left) && left.endsWith(".") && preservesPeriodBeforeComma(/\S+$/u.exec(left)![0].slice(0, -1));
    return goesOn ? "word" : "sentence";
  }
  // A quote can end the sentence too. The next word keeps its letter case: it may be a name ("npm", "config.ts").
  if (capital && /[.!?]["'”’)\]]+$/u.test(left)) return "sentence";
  return /(?:[:;([{]|\p{Pd})$/u.test(left) ? "mark" : "word";
}

// `compare`, where a filler went: the text with the commas beside list heads kept, and with the old removal.
function removeFillers(text: string, aggressive: boolean, names: Set<string>): { out: string; compare?: { kept: string; old: string } } {
  let result = text;
  const protectedTokens: string[] = [];
  if (!aggressive) {
    // Protect only paired quotes within one sentence; elisions open no span.
    const quoted = new Set<number>();
    const spans = /"[^".!?\n]*"|“[^”.!?\n]*”|‘[^’.!?\n]*’|'(?!\d|cause\b)[^'.!?\n]*'/giu;
    for (const match of result.matchAll(spans)) {
      if (match[0][0] === "'" && /\p{L}/u.test(result[match.index! - 1] ?? "")) continue;
      for (let i = match.index!; i < match.index! + match[0].length; i++) quoted.add(i);
    }
    result = result.replace(/(?<![\p{L}\p{N}-])(?:um|uh|er)(?![\p{L}\p{N}-])/giu, (word, start: number) => {
      const tail = text.slice(start + word.length);
      const before = text.slice(0, start);
      const repeated = /(?:um|uh|er)\s+$/iu.test(before) || /^\s+(?:um|uh|er)\b/iu.test(tail);
      const nextWord = /^\s+(\p{Lu}\p{L}*)/u.exec(tail)?.[1];
      const midSentence = /[\p{L},]\s*$/u.test(before) && !/\n\s*$/u.test(before);
      const name = /^(?:Um|Uh|Er)$/.test(word) && !!nextWord && nextWord !== "I" &&
        midSentence;
      const keep = /^(?:UM|UH|ER)$/.test(word) || quoted.has(start) || name || /^\.?\d/u.test(tail) ||
        (word === "Er" && !/^\s*,/u.test(tail) && !repeated);
      if (!keep) return word;
      protectedTokens.push(word);
      return "\uE000" + (protectedTokens.length - 1) + "\uE001";
    });
  }
  // Reported 2026-11-12: leading filler removal left orphaned punctuation.
  // Remove only that filler's comma or full stop; retain words, cut-off marks, and uppercase abbreviations.
  const isAcronym = (match: string) => /\b(?:UM|UH|ER)\b/.test(match);
  // Only at the very start; withoutFillerRuns does the rest of the take.
  // One token at a time, so a protected word ("ER") ends the run without keeping an earlier filler's comma;
  // a comma or full stop goes only when whitespace or the end follows it, never a decimal point or ".com".
  // A comma always belongs to the filler (also unspaced: "Um,uh, hello"); a full stop only before whitespace,
  // the end, or another filler.
  const opening = /^\s*(um|uh|er)\b(?:,|\.(?=\s|$|(?:um|uh|er)\b))?(?![.…\p{Pd}])\s*/iu;
  for (let match = opening.exec(result); match && !isAcronym(match[1]!); match = opening.exec(result)) {
    result = result.slice(match[0].length);
  }
  const finish = (value: string) => {
    if (aggressive) for (const pattern of AGGRESSIVE_FILLER_PATTERNS) value = value.replace(pattern, FILLER_GAP);
    return value.replace(/\uE000(\d+)\uE001/g, (_, index) => protectedTokens[Number(index)]!)
      .replace(/  +/g, " ").replace(/[\t ]?\u200A[ \t\u200A]*/gu, FILLER_GAP).trim();
  };
  const out = withoutFillerRuns(result, false, names);
  if (out === result) return { out: finish(out) };
  return { out: finish(out), compare: { kept: finish(withoutFillerRuns(result, true)), old: finish(oldFillerRemoval(result)) } };
}

// --- Stage 2: Spoken punctuation ---

// Reported 2026-09-05: unconditional symbol substitutions consumed ordinary prose.
// Separate unambiguous commands from ambiguous words; require contextual evidence before replacing the latter.
// Preserve noun mentions of mark names and never discard genuine spoken words.

/** Default symbol commands. Keep patterns literal for wrapped commands and filler splits. */
const ALWAYS_PUNCTUATION_MAP: [RegExp, string][] = [
  [/\bperiod\b/gi, "."],
  [/\bcomma\b/gi, ","],
  [/\bopen paren\b/gi, "("],
  [/\bclose paren\b/gi, ")"],
  [/\bopen bracket\b/gi, "["],
  [/\bclose bracket\b/gi, "]"],
  [/\bopen brace\b/gi, "{"],
  [/\bclose brace\b/gi, "}"],
  [/\bsemicolon\b/gi, ";"],
  [/\bhyphen\b/gi, "-"],
  [/\bunderscore\b/gi, "_"],
  [/\btriple equals\b/gi, "==="],
  [/\bdouble equals\b/gi, "=="],
  [/\bnot equals\b/gi, "!="],
  [/\basterisk\b/gi, "*"],
  [/\bbackslash\b/gi, "\\"],
  [/\bdouble pipe\b/gi, "||"],
  [/\bdouble ampersand\b/gi, "&&"],
  [/\bampersand\b/gi, "&"],
  [/\bat sign\b/gi, "@"],
  [/\bdollar sign\b/gi, "$"],
  [/\bcaret\b/gi, "^"],
  [/\btilde\b/gi, "~"],
  [/\bbacktick\b/gi, "`"],
  [/\bsingle quote\b/gi, "'"],
  [/\bdouble quote\b/gi, '"'],
  [/\bellipsis\b/gi, "..."],
];

/**
 * Ordinary English words that double as symbol commands. Each fires only when
 * the surrounding words show the speaker did not mean the noun.
 *
 * The tab command is deliberately excluded: the 2026-09-06 corpus review found
 * 33 unwanted tab substitutions among 41 dictations containing that ordinary word.
 */
const AMBIGUOUS_PUNCTUATION_MAP: [RegExp, string][] = [
  [/\bfull stop\b/gi, "."],
  [/\bquestionmark\b/gi, "?"],
  [/\bquestion mark\b/gi, "?"],
  [/\bexclamation mark\b/gi, "!"],
  [/\bexclamation point\b/gi, "!"],
  [/\bcolon\b/gi, ":"],
  [/\bdash\b/gi, "-"],
  [/\barrow\b/gi, "=>"],
  [/\bequals\b/gi, "="],
  [/\bplus\b/gi, "+"],
  [/\bminus\b/gi, "-"],
  [/\bslash\b/gi, "/"],
  [/\bpipe\b/gi, "|"],
  [/\bhash\b/gi, "#"],
  [/\bpercent\b/gi, "%"],
  [/\bnew line\b/gi, "\n"],
  [/\bnew paragraph\b/gi, "\n\n"],
];

// A determiner or adjective immediately before an ambiguous word means the
// speaker said a noun: "a new line", "the dash", "some space", "that hash".
const NOUN_DETERMINERS_BEFORE = new Set([
  "a", "an", "the", "some", "this", "that", "my", "your", "our", "their",
  "no", "any", "every", "big", "little", "new", "next", "last",
]);

// A preposition or auxiliary verb immediately after means the same thing the
// other way round: "space to think", "the pipe was leaking", "hash is not".
const NOUN_FOLLOWERS_AFTER = new Set([
  "to", "for", "in", "on", "of", "between", "with", "was", "is", "are",
  "were", "at", "from", "into", "over", "under", "about",
]);

// "plus"/"minus" are arithmetic operators, but in speech they are far more
// often conjunctions in ordinary prose (reported shadow rows 6461 and 6685).
// They fire only between
// operands — a number or a code identifier on both sides.
const ARITHMETIC_ONLY = new Set(["plus", "minus"]);

// Binary operators: with an operand on both sides there is no noun reading left
// to protect, so the operand test outranks the determiner one. "a plus b" is
// `a + b`, not the article "a" shielding the noun "plus". "hash", "percent" and
// the newline commands are absent on purpose — they are not infix operators.
const BINARY_OPERATOR_COMMANDS = new Set([
  "colon", "dash", "arrow", "equals", "plus", "minus", "slash", "pipe",
]);

// Reported 2026-09-06: recognizer-inserted commas around spoken commands broke punctuation and line breaks.
// Substitute comma-isolated commands before number folding and drop only their recognizer delimiters.
// Isolation supplies stronger evidence than the noun guard; all other commands retain the normal context policy.
// The spoken comma command still produces exactly one comma.

/** The literal phrase each spoken-command pattern matches ("\bnew line\b" -> "new line"). */
function spokenPhraseOf(pattern: RegExp): string {
  const phrase = pattern.source.replace(/^\\b/, "").replace(/\\b$/, "");
  // Guard, not a parser: the phrase goes straight into an alternation, so a
  // pattern that is anything other than plain words must fail loudly here
  // rather than become a wildcard.
  if (!/^[a-z]+(?: [a-z]+)*$/.test(phrase)) {
    throw new Error(`Spoken-command pattern is not a literal phrase: ${pattern}`);
  }
  return phrase;
}

const COMMAND_REPLACEMENTS: Map<string, string> = new Map(
  [...ALWAYS_PUNCTUATION_MAP, ...AMBIGUOUS_PUNCTUATION_MAP]
    .map(([pattern, replacement]): [string, string] => [
      spokenPhraseOf(pattern),
      replacement,
    ])
    // Arithmetic connectives in prose need operands on both sides before substitution.
    // Comma isolation alone is insufficient evidence for an arithmetic command.
    .filter(([phrase]) => !ARITHMETIC_ONLY.has(phrase)),
);

const AMBIGUOUS_COMMAND_PHRASES: Set<string> = new Set(
  AMBIGUOUS_PUNCTUATION_MAP.map(([pattern]) => spokenPhraseOf(pattern)),
);

// Longest first so "new paragraph" is not matched as "new" would be, and
// "question mark" wins over any shorter overlap.
export const SPOKEN_COMMAND_PHRASES: readonly string[] = [...COMMAND_REPLACEMENTS.keys()]
  .sort((a, b) => b.length - a.length);
const COMMAND_ALTERNATION = SPOKEN_COMMAND_PHRASES.join("|");

// A comma in "at, um, sign" separates words. Removing it would issue a command.
const COMMAND_SPLITS = SPOKEN_COMMAND_PHRASES.flatMap(phrase => {
  const words = phrase.split(" ");
  return words.slice(1).map((_, i) => [
    new RegExp(String.raw`\b${words.slice(0, i + 1).join(" +")}$`, "i"),
    new RegExp(String.raw`^${words.slice(i + 1).join(" +")}\b`, "i"),
  ] as const);
});

function joinsSpokenCommand(left: string, right: string): boolean {
  const next = right.trimStart();
  return COMMAND_SPLITS.some(([before, after]) => before.test(left) && after.test(next));
}

// AIDEV-NOTE: this matches a RUN of adjacent commands, not a single one,
// because neighbours SHARE a delimiter. Taking them one at a time consumes the
// comma after "colon", which leaves "dash" with no leading delimiter and so
// un-unwrapped: "a, colon, dash, b" shipped as "A: -, b", whisper's comma still
// in it (CodeRabbit, PR #32). Consuming the whole run emits every command.
const COMMA_WRAPPED_COMMAND_PATTERN = new RegExp(
  `[,.]\\s*(?:${COMMAND_ALTERNATION})(?:\\s*[,.]\\s*(?:${COMMAND_ALTERNATION}))*\\s*[,.]`,
  "gi",
);

/** Pulls the individual command phrases back out of a matched run. */
const SINGLE_COMMAND_PATTERN = new RegExp(`(?:${COMMAND_ALTERNATION})`, "gi");

const COMMAND_TRAILING_PATTERN = new RegExp(
  `(?:^|[^\\p{L}\\p{N}])(?:${COMMAND_ALTERNATION})\\s*$`,
  "iu",
);

/** True when `text` ends with a spoken command, so a comma after it is that command's delimiter. */
function endsWithSpokenCommand(text: string): boolean {
  return COMMAND_TRAILING_PATTERN.test(text);
}

// Decision 2026-09-06: discard recognizer punctuation immediately before a spoken layout command.
// This pass handles a leading delimiter without the trailing delimiter handled by the unwrap pass.
// Run before substitution, while a genuinely spoken comma is still a word and cannot be deleted here.
// Consult the noun guard after removing the candidate delimiter so prose keeps both punctuation and words.
function dropWhisperCommaBeforeNewline(text: string): string {
  return text.replace(
    /,(\s*)(new paragraph|new line)\b/gi,
    (match: string, gap: string, phrase: string, offset: number) => {
      const start = offset + 1 + gap.length;
      if (isSpokenAsNoun(text, start, start + phrase.length)) return match;
      const head = text.slice(0, offset);
      // This comma is the RIGHT delimiter of the command before it — in
      // "week. Colon, new line" it is what lets the unwrap see ". Colon," and
      // drop whisper's stray period. Taking it here leaves "week.:".
      if (endsWithSpokenCommand(head)) {
        return match;
      }
      const tail = text.slice(offset + match.length);
      // Same follower test as runIsSpokenAsNoun: "a break, new line is what
      // you need" keeps its comma AND its words.
      if (NOUN_FOLLOWERS_AFTER.has(wordAfterDelimiters(tail, 0))) {
        return match;
      }
      return ` ${gap}${phrase}`;
    },
  );
}

/**
 * The next real word after a run, looking past whisper's delimiters.
 *
 * AIDEV-NOTE: wordAfter stops dead on the comma, so an appositive read as
 * "The phrase, new line, is ordinary prose" never saw its noun-follower "is"
 * and the phrase was treated as a command (CodeRabbit, PR #32). Only the
 * delimiters a run is allowed to be wrapped in are skipped.
 */
function wordAfterDelimiters(text: string, index: number): string {
  const match = /^[\s,.]*([\p{L}\p{N}][\p{L}\p{N}'’]*)/u.exec(text.slice(index));
  return match ? match[1].toLowerCase() : "";
}

/**
 * A comma-isolated run is still prose when the word AFTER the whole run is a
 * preposition or auxiliary: "The phrase, new line, is ordinary prose".
 *
 * Consulted only for runs containing an ambiguous command — ALWAYS entries fire
 * unconditionally everywhere else, and gating them here would contradict the
 * #17/#20 policy rather than preserve it.
 *
 * AIDEV-NOTE: ordinary ambiguous commands deliberately use only the follower
 * test, never NOUN_DETERMINERS_BEFORE. At a run boundary whisper's comma sits
 * between the determiner and the command, so "a" in "a, colon, dash, b" is the
 * left OPERAND, not an article shielding a noun — reading it as a determiner is
 * the exact bug #17's operand check exists to prevent, and it re-broke that
 * case here once. Mark-name runs are the narrow exception: their case-aware
 * preceding-article evidence is checked by markNounArticleBefore; no other
 * determiner qualifies.
 */
function runIsSpokenAsNoun(
  text: string,
  phrases: string[],
  start: number,
  end: number,
): boolean {
  const markPhraseCount = phrases.filter((phrase) =>
    MARK_PHRASE_COMMANDS.has(phrase)
  ).length;
  if (markPhraseCount > 0) {
    return markNounArticleBefore(text, start, end);
  }
  if (!phrases.some((phrase) => AMBIGUOUS_COMMAND_PHRASES.has(phrase))) {
    return false;
  }
  return NOUN_FOLLOWERS_AFTER.has(wordAfterDelimiters(text, end));
}

// AIDEV-NOTE: these placeholders are how a DICTATED line break is told apart
// from one whisper put in its own raw text, and they do two jobs.
//
// 1. Provenance. Only a break Etan asked for may swallow the delimiter that
//    follows it. Keying that off a bare "\n" also caught raw input newlines, so
//    applyRules("foo\n, bar") dropped the comma (Macroscope, PR #32). A raw
//    newline now keeps main's behaviour exactly; every rule below tests the
//    placeholder, never "\n".
// 2. Surviving the pipeline. The unwrap runs before applyNumberFormatting,
//    which folds with split(/\s+/).join(" ") and would flatten a real newline.
//    These are non-whitespace, so the fold leaves them alone.
//
// That same fold also eats newlines whisper puts in its raw text — a real latent
// bug on main, but fixing it re-flows 80 of Etan's existing dictations, so it is
// the lead's call and not this lane's.
const NEWLINE_PLACEHOLDER = "\uE000";
const PARAGRAPH_PLACEHOLDER = "\uE001";

function placeholderFor(replacement: string): string {
  if (replacement === "\n") return NEWLINE_PLACEHOLDER;
  if (replacement === "\n\n") return PARAGRAPH_PLACEHOLDER;
  return replacement;
}

function restoreNewlinePlaceholders(text: string): string {
  return text
    .replaceAll(PARAGRAPH_PLACEHOLDER, "\n\n")
    .replaceAll(NEWLINE_PLACEHOLDER, "\n");
}

// Companion to the leading-delimiter pass: remove recognizer delimiters after spoken layout commands.
// Run before substitution so a genuinely spoken comma cannot be confused with an inserted delimiter.
// A restored newline alone does not establish delimiter provenance (PR #32).
function dropWhisperDelimiterAfterNewline(text: string): string {
  return text.replace(
    /\b(new paragraph|new line)((?:\s*[,.])+)/gi,
    (match: string, phrase: string, delimiters: string, offset: number) => {
      const end = offset + phrase.length;
      if (
        isSpokenAsNoun(text, offset, end) ||
        isMetaMention(text, offset, end) ||
        NOUN_FOLLOWERS_AFTER.has(wordAfterDelimiters(text, offset + match.length))
      ) {
        return match;
      }
      return phrase;
    },
  );
}

function unwrapCommaWrappedCommands(text: string): string {
  return text.replace(
    COMMA_WRAPPED_COMMAND_PATTERN,
    (match: string, offset: number) => {
      // AIDEV-NOTE: each phrase is tested at its OWN position, not at the run's
      // leading delimiter. isMetaMention measures the separator between list
      // items from `start`, and a run's start IS that delimiter — so the
      // separator came back empty and "The words colon, comma, and period"
      // lost the word "comma" again (Macroscope round 2, PR #32).
      const found = [...match.matchAll(SINGLE_COMMAND_PATTERN)];
      // Wrapping punctuation does not turn a layout noun into a command.
      if (found.some(phrase => /^(?:new line|new paragraph)$/iu.test(phrase[0]) &&
          isLayoutNoun(text, offset + phrase.index!, offset + phrase.index! + phrase[0].length, true))) return match;
      const phrases = found.map((phrase) => phrase[0].toLowerCase());
      const end = offset + match.length;
      const anyMetaMention = found.some((phrase) =>
        isMetaMention(
          text,
          offset + (phrase.index ?? 0),
          offset + (phrase.index ?? 0) + phrase[0].length,
        ),
      );
      if (anyMetaMention) {
        return match;
      }
      if (runIsSpokenAsNoun(text, phrases, offset, end)) {
        if (phrases.every((phrase) => MARK_PHRASE_COMMANDS.has(phrase))) {
          // This is ordinary prose that Whisper isolated with delimiters, not
          // a command run. Keep it byte-for-byte for the later noun guard.
          return match;
        }
        if (phrases.some((phrase) => MARK_PHRASE_COMMANDS.has(phrase))) {
          // Preserve noun mark words while still executing neighbouring
          // commands in a mixed run. Removing Whisper's wrapper delimiters
          // lets the later ambiguous pass see the mark's noun evidence.
          const guardedReplacements = phrases.map((phrase) =>
            MARK_PHRASE_COMMANDS.has(phrase)
              ? phrase
              : placeholderFor(COMMAND_REPLACEMENTS.get(phrase) ?? phrase)
          );
          return ` ${guardedReplacements.join(" ")} `;
        }
        return match;
      }
      const replacements = phrases
        .map((phrase) => COMMAND_REPLACEMENTS.get(phrase))
        .filter((replacement): replacement is string => replacement !== undefined)
        .map(placeholderFor);
      return replacements.length === 0 ? match : ` ${replacements.join(" ")} `;
    },
  );
}

function wordBefore(text: string, index: number): string {
  const match = /([\p{L}\p{N}][\p{L}\p{N}'’]*)\s*$/u.exec(text.slice(0, index));
  return match ? match[1].toLowerCase() : "";
}

function wordAfter(text: string, index: number): string {
  const match = /^\s*([\p{L}\p{N}][\p{L}\p{N}'’]*)/u.exec(text.slice(index));
  return match ? match[1].toLowerCase() : "";
}

function isOperandToken(token: string): boolean {
  if (!token) return false;
  if (/^\d+$/.test(token)) return true;
  // camelCase / single-letter identifiers ("i", "makeCounter") read as code.
  return /^[a-z]$/.test(token) || /^[a-z][\w$]*[A-Z][\w$]*$/.test(token);
}

// A command mentioned as a noun or in a list of punctuation names is ordinary speech.
// Recognizer commas do not turn that mention into a command; mention cues outrank substitution (PR #32).

/**
 * Noun cues count only when a determiner introduces them — "the word", "The
 * words". Bare "words" is ordinary English: "the space between words period"
 * really does end with a dictated period, and gating on the noun alone ate it.
 */
const MENTION_NOUN_CUES = new Set([
  "word", "words", "phrase", "phrases", "term", "terms",
]);
const MENTION_CUE_DETERMINERS = new Set([
  "the", "a", "an", "this", "that", "these", "those", "my", "your", "our",
  "its", "their", "two", "three",
  // Number formatting has already folded these by the time the maps run.
  "2", "3",
]);
/** Verbs that introduce a quoted token on their own — no determiner to look for. */
const MENTION_VERB_CUES = new Set([
  "say", "said", "says", "called", "named", "typed", "literally", "spelled",
]);

/** Only list punctuation separates two enumerated items — ", " or ", and ". */
// The comma is required: " and " alone joins two dictated commands in ordinary
// speech — "update colon and new line details" issues both, it does not name
// them — and treating that as a list suppressed both (Macroscope, PR #32).
const LIST_SEPARATOR_ONLY = /^\s*,\s*(?:and|or)?\s*$/i;

/** The nearest word before `index`, looking past whisper's delimiters. */
function wordBeforeDelimiters(text: string, index: number): string {
  const match = /([\p{L}\p{N}][\p{L}\p{N}'\u2019]*)[\s,.]*$/u.exec(
    text.slice(0, index),
  );
  return match ? match[1].toLowerCase() : "";
}

/** A neighbouring list item is itself a command word — "colon, comma, and period". */
function hasAdjacentCommandInList(
  text: string,
  start: number,
  end: number,
): boolean {
  const before = text.slice(0, start);
  const previous = [...before.matchAll(SINGLE_COMMAND_PATTERN)].pop();
  if (
    previous?.index !== undefined &&
    LIST_SEPARATOR_ONLY.test(before.slice(previous.index + previous[0].length))
  ) {
    return true;
  }
  const after = text.slice(end);
  const [next] = after.matchAll(SINGLE_COMMAND_PATTERN);
  return next?.index !== undefined && LIST_SEPARATOR_ONLY.test(after.slice(0, next.index));
}

/** True when the speaker is naming a command rather than issuing one. */
function isMetaMention(text: string, start: number, end: number): boolean {
  const before = wordBeforeDelimiters(text, start);
  if (MENTION_VERB_CUES.has(before)) return true;
  if (MENTION_NOUN_CUES.has(before)) {
    // The determiner is REQUIRED. A bare sentence-initial "Words period" is an
    // ordinary sentence ending in a dictated period, and an earlier version
    // bypassed the check whenever lastIndexOf returned 0 (Macroscope, PR #32).
    const cueStart = text.slice(0, start).toLowerCase().lastIndexOf(before);
    if (
      cueStart > 0 &&
      MENTION_CUE_DETERMINERS.has(wordBeforeDelimiters(text, cueStart))
    ) {
      return true;
    }
  }
  const after = wordAfterDelimiters(text, end);
  const inList =
    before === "and" || before === "or" || after === "and" || after === "or";
  return inList && hasAdjacentCommandInList(text, start, end);
}

/** Mark-name commands that can also be the object of ordinary prose. */
const MARK_PHRASE_COMMANDS = new Set([
  "full stop", "questionmark", "question mark", "exclamation mark",
  "exclamation point",
]);

// Mark-name commands often sit at a sentence boundary, where the word before
// or after belongs to the sentence itself: "digest this question mark" and
// "good faith question mark is ..." are real corpus commands. The broader
// determiner/follower sets therefore overfit this subset when either cue acts
// alone. Only an immediately preceding article is sufficient noun evidence.
// In the full shadow snapshot this rescues only the five noun uses and changes
// zero command uses.
const MARK_NOUN_ARTICLES = new Set(["a", "an", "the"]);

// What may follow a mark whose "A" is an option label: the end of the text, or
// a closing delimiter, already converted by this stage or still spoken.
const MARK_LABEL_CLOSER =
  /^\s*(?:$|["'`\u201D\u2019)\]}]|(?:double quote|single quote|close (?:paren|parenthesis|bracket|brace|quote)|end quote|unquote)\b)/i;

/**
 * A mark name is a noun only when an ARTICLE introduces it.
 *
 * AIDEV-NOTE: this used to fall back to
 * `NOUN_DETERMINERS_BEFORE.has(before) && NOUN_FOLLOWERS_AFTER.has(after)`.
 * That cannot work: "that question mark was wrong" (noun) and "should we use
 * this question mark is that right" (command) are the same shape, so the
 * fallback only chose which one to break, and it broke the command — the one
 * observed in shadow rows 5025 and 6543–6547. The noun reading it protected has
 * not appeared in the full shadow corpus. Article-only follows the lead's
 * ruling on PR #42.
 *
 * `raw` is the word as spoken, not lowercased: `wordBefore` lowercases, which
 * made the identifier "A" in "option A question mark" indistinguishable from
 * the article and killed that command (Codex, PR #42). A capitalised article
 * is only an article at a sentence start; mid-sentence it is an option label.
 */
function markNounArticleBefore(
  text: string,
  start: number,
  end: number,
): boolean {
  const match = /([\p{L}\p{N}][\p{L}\p{N}'\u2019]*)\s*[,.]?\s*$/u.exec(
    text.slice(0, start),
  );
  if (!match) return false;
  const raw = match[1];
  if (!MARK_NOUN_ARTICLES.has(raw.toLowerCase())) return false;
  if (raw === raw.toLowerCase()) return true;
  const head = text.slice(0, start - match[0].length);
  return (
    head.trim() === "" ||
    /\n\s*$/.test(head) ||
    /[.!?]["'\u2019)\]]?\s*$/.test(head) ||
    // Whisper capitalises after an opening quote or paren the same way it
    // does after a newline. "double quote The question mark" is a noun;
    // "option A question mark" still has a letter, not a delimiter, in head.
    // A lone capital "A" there is ambiguous, and what follows the mark
    // decides: a closing delimiter or the end means the option label
    // ("single quote A question mark" is 'A?); real words mean the article
    // ("double quote A question mark is wrong double quote" stays a noun).
    (/["'`\u201C(\[{]\s*$/.test(head) &&
      (raw !== "A" || !MARK_LABEL_CLOSER.test(text.slice(end))))
  );
}

/**
 * True when an ambiguous spoken command is being used as an ordinary noun and
 * must be left verbatim.
 */
function isLayoutNoun(text: string, start: number, end: number, decoderPunctuation = false): boolean {
  if (/^new line$/iu.test(text.slice(start, end))) {
    const prefix = text.slice(0, start);
    if (/^[\s.]*$/u.test(text.slice(end))) return true;
    if (/\b(?:a|an|its|his|her|each)(?:\s+(?:final|extra|trailing|leading|blank|empty|additional|unwanted|unexpected|missing|duplicate|accidental)){0,2}\s*$/iu.test(prefix)) return true;
  }
  const quote = /(["'“‘])[ \t]*$/u.exec(text.slice(0, start))?.[1];
  if (quote && text.slice(end).trimStart().startsWith(({ '"': '"', "'": "'", "“": "”", "‘": "’" } as Record<string, string>)[quote])) return true;
  const clause = text.slice(0, start).replace(/\.{2,}|…/gu, " ")
    .split(/[.!?;\n\uE000\uE001\uE200\uE201]/u).at(-1)!;
  const words = clause.replace(/[\s,]+$/u, "")
    .toLowerCase().match(/[\p{L}\p{N}'’]+/gu)?.slice(-4) ?? [];
  const before = words.at(-1) ?? "";
  if (/(?:['’]s|s['’])$/u.test(before)) return true;
  if (/^(?:trailing|leading|empty|blank|extra|additional|unwanted|unexpected|missing|duplicate|accidental)$/u.test(before)) return true;
  if (/^(?:add|insert|remove|delete|strip|trim|replace|contains?|shows?|has|have|had|is|was|it's|it’s|there's|there’s)$/u.test(before)) return true;
  // A determiner names the layout noun directly, or describes it after a
  // copula/possession cue. "call the doctor new line" ends a command clause.
  for (let i = 0; i < words.length; i++) {
    const description = words.slice(i + 1);
    if (/^(?:a|an|the|this|that|my|your|our|their|some|any|every|no)$/u.test(words[i]) &&
        (description.length === 0 || /^(?:is|was|are|were|be|been|has|have|had|it's|it’s|there's|there’s|got|with|without|reports|shows|contains)$/u.test(words[i - 1] ?? "")) &&
        (description.length <= 1 || (description.length === 2 && /^(?:very|quite|really|rather|slightly)$/u.test(description[0]))) &&
        description.every(word => !/^(?:to|from|and|or|but|then|in|on|at|with|for|of|into|over|under|before|after)$/u.test(word))) return true;
  }
  // An actual mark here came from the decoder, not a spoken punctuation command.
  return decoderPunctuation && !COMMAND_REPLACEMENTS.has(before) &&
    !/[,\.]\s*$/u.test(text.slice(0, start)) && /^[ \t]*[.!?](?=\s|$)/u.test(text.slice(end));
}

function isSpokenAsNoun(text: string, start: number, end: number): boolean {
  const before = wordBefore(text, start);
  const after = wordAfter(text, end);
  const command = text.slice(start, end).trim().toLowerCase();

  if (/^(?:new line|newline|new paragraph|line break)$/u.test(command) &&
      isLayoutNoun(text, start, end)) return true;

  if (MARK_PHRASE_COMMANDS.has(command)) {
    return markNounArticleBefore(text, start, end);
  }

  // Operand context first: "a plus b" and "a equals b" are code, and the "a"
  // is the left operand, not a determiner shielding a noun.
  if (BINARY_OPERATOR_COMMANDS.has(command)) {
    if (isOperandToken(before) && isOperandToken(after)) return false;
    // Arithmetic needs that operand evidence; without it the word is prose.
    if (ARITHMETIC_ONLY.has(command)) return true;
  }

  if (NOUN_DETERMINERS_BEFORE.has(before)) return true;
  if (NOUN_FOLLOWERS_AFTER.has(after)) return true;
  return false;
}

function isCodeShaped(text: string): boolean {
  if (/[{}()[\]<>=+*\/\\|@#$%^~_`]/.test(text)) return true;
  return /\b[a-z][\w$]*[A-Z][\w$]*\b/.test(text);
}

const SPACE_PRODUCT_NAMES = new Set([
  "iPhone", "iPad", "iPadOS", "iOS", "macOS", "tvOS", "watchOS", "visionOS", "iCloud", "iMessage", "iMac", "eBay",
]);

// "Space" deletes a word. Require an immediate code operand and a following
// token, with no sentence stop, layout command or removed filler in between.
function replaceCodeSpaces(sentence: string): string {
  return sentence.replace(/\bspace\b/gi, (match, start: number) => {
    const end = start + match.length;
    const left = /(?:^|\s)(\S+)[ \t]+$/u.exec(sentence.slice(0, start))?.[1];
    if (!left || /[.,;:!?]$/u.test(left)) return match;
    if (!isCodeShaped(left) || SPACE_PRODUCT_NAMES.has(left)) return match;
    // Signs around a number can be currency or units, as in "$5" and "20%".
    if (/\p{N}/u.test(left) && !/\p{L}/u.test(left)) return match;
    if (!/^[ \t]+[\p{L}\p{N}_$@#([{§=+*\/\\|<>%&-]/u.test(sentence.slice(end))) return match;
    return isSpokenAsNoun(sentence, start, end) || isMetaMention(sentence, start, end) ? match : " ";
  });
}

export const TERMINAL_PERIOD_ABBREVIATIONS = new Set([
  "dr",
  "e.g",
  "co",
  "corp",
  "etc",
  "i.e",
  "inc",
  "jr",
  "ltd",
  "m.d",
  "mr",
  "mrs",
  "ms",
  "ph.d",
  "prof",
  "sr",
  "st",
  "vs",
]);

function preservesPeriodBeforeTerminalPunctuation(token: string): boolean {
  if (token.endsWith("..")) {
    return true;
  }

  const normalized = normalizeTerminalPunctuationToken(token);

  if (TERMINAL_PERIOD_ABBREVIATIONS.has(normalized)) {
    return true;
  }

  return (
    /^(?:[a-z]\.)+[a-z]$/i.test(normalized) ||
    /\d+\.\d+/.test(normalized)
  );
}

function preservesPeriodBeforeComma(token: string): boolean {
  if (token.endsWith("..")) {
    return true;
  }

  const normalized = normalizeTerminalPunctuationToken(token);

  return (
    TERMINAL_PERIOD_ABBREVIATIONS.has(normalized) ||
    /^(?:[a-z]\.)+[a-z]$/i.test(normalized)
  );
}

function normalizeTerminalPunctuationToken(token: string): string {
  return token
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}.]+$/gu, "")
    .toLowerCase();
}

/**
 * Substitute a spoken command only where it is not being used as a noun.
 * The patterns passed here must be capture-group free so the replacer's second
 * argument is the match offset.
 */
function replaceUnlessSpokenAsNoun(
  text: string,
  pattern: RegExp,
  replacement: string,
): string {
  return text.replace(pattern, (match: string, offset: number) => {
    const end = offset + match.length;
    if (isSpokenAsNoun(text, offset, end) || isMetaMention(text, offset, end)) {
      return match;
    }
    return ` ${replacement}`;
  });
}

// Keep stops inside file names and decimals. Spoken layout commands still
// have placeholders here, and a closing quote can follow a sentence stop.
const CODE_SENTENCE_BREAK = /([.!?…]["'”’»)\]]*(?=\s|$)|[\n\uE000\uE001])/u;

function followsCodeOperator(text: string, offset: number): boolean {
  const head = text.slice(0, offset).trimEnd();
  if (!/[?:=+*\/<>]$/u.test(head)) return false;
  const sentence = head.split(CODE_SENTENCE_BREAK).at(-1) ?? "";
  if (isCodeShaped(sentence)) return true;
  // Both strings in a ternary attach to their operator.
  return head.endsWith("?") ? /^\s*["'][^"']*["']\s*:\s*["']/u.test(text.slice(offset))
    : /\?\s*["'][^"']*["']\s*:$/u.test(head);
}

// In "look at sign language" the noun belongs to the following phrase.
// Keep these compounds and phrasal verbs even when a handle is also plausible.
const SIGN_CONTINUATION = /^(?:[^\S\r\n]+|-)(?:language|in|up|off|out|on|painting|making)\b/i;

function applyPunctuation(text: string): string {
  let result = text;

  for (const [pattern, replacement] of ALWAYS_PUNCTUATION_MAP) {
    result = result.replace(pattern, (match: string, offset: number) =>
      (replacement === "@" && SIGN_CONTINUATION.test(result.slice(offset + match.length))) ||
      isMetaMention(result, offset, offset + match.length)
        ? match
        : ` ${replacement}`,
    );
  }

  for (const [pattern, replacement] of AMBIGUOUS_PUNCTUATION_MAP) {
    result = replaceUnlessSpokenAsNoun(result, pattern, placeholderFor(replacement));
  }

  if (/\bspace\b/i.test(result)) {
    result = result.split(CODE_SENTENCE_BREAK).map(replaceCodeSpaces).join("");
  }
  const closingQuotes = new Set([
    ...quoteBoundaryPositions(result, '"').closing,
    ...quoteBoundaryPositions(result, "'").closing,
  ]);
  // A quote attaches left only when it closes a quoted span. Treating every
  // quote as closing also glues the preceding word to an opening quote.
  result = result.replace(
    /\s+([.,;:?%)}\]`'"]|!(?!=))/g,
    (match: string, punctuation: string, offset: number) => {
      const nextChar = result[offset + match.length] ?? "";
      if (
        (punctuation === '"' || punctuation === "'") &&
        !closingQuotes.has(offset + match.length - 1) &&
        !followsCodeOperator(result, offset)
      ) return match;
      if (punctuation === "." && /[A-Za-z_]/u.test(nextChar)) {
        return match;
      }
      return punctuation;
    },
  );
  // Whisper can auto-append the same terminal punctuation after spoken commands
  // such as "question mark?", which would otherwise become "??".
  result = result.replace(/([!?])\.{1,2}(?=\s|$)/g, "$1");
  result = result.replace(
    /(\S+)\.([!?])(?=\s|$)/g,
    (match, token, punctuation) =>
      preservesPeriodBeforeTerminalPunctuation(token)
        ? match
        : `${token}${punctuation}`,
  );
  result = result.replace(/(\S+)\.,(?=\s|$)/g, (match, token) =>
    preservesPeriodBeforeComma(token) ? match : `${token},`,
  );
  result = result.replace(/([!?])\1+/g, "$1");
  result = result.replace(/,{2,}/g, ",");
  result = result.replace(/,\s*([!?])(?=\s*$)/g, "$1");
  result = result.replace(/\bsecond\s*-\s*s\b/gi, "second-S");
  // Brackets have an unambiguous direction. Straight quotes and possessive
  // apostrophes do not: never consume the boundary after a closing/orphan mark.
  result = result.replace(/([({\[\x60])\s+/g, "$1");
  const openingQuotes = new Set([
    ...quoteBoundaryPositions(result, '"').opening,
    ...quoteBoundaryPositions(result, "'").opening,
  ]);
  result = result.replace(/["']\s+/gu, (match, offset) =>
    openingQuotes.has(offset) ? match[0]! : match,
  );
  result = result.replace(
    /([\p{L}\p{N}])"(?=\p{L}[^"]*[.!?]")/gu,
    (match, prefix: string, offset: number) => {
      const quoteIndex = offset + prefix.length;
      return hasCodeStringPrefixBeforeQuote(result, quoteIndex)
        ? match
        : `${prefix} "`;
    },
  );
  result = spaceAfterClosingProseQuotes(result);
  return restoreNewlinePlaceholders(result);
}

function normalizePunctuationClusters(text: string): string {
  return text
    .replace(/,\s*\.{1,}(?=\s|$)/g, ".")
    .replace(/,\s*([!?])(?=\s|$)/g, "$1");
}

function hasCodeStringPrefixBeforeQuote(text: string, quoteIndex: number): boolean {
  const beforeQuote = text.slice(0, quoteIndex);
  return /(?:^|[^\p{L}\p{N}_])(?:[rRuUbBfF]|[rR][fFbB]|[fFbB][rR])$/u.test(
    beforeQuote,
  );
}

function quoteBoundaryPositions(text: string, quote: string): {
  opening: Set<number>; closing: Set<number>;
} {
  const opening = new Set<number>(), closing = new Set<number>();
  let active = false;
  for (let index = 0; index < text.length; index++) {
    if (text[index] !== quote) continue;
    let escapes = 0;
    for (let before = index - 1; before >= 0 && text[before] === "\\"; before--) escapes++;
    if (escapes % 2) continue;
    const before = text[index - 1] ?? "", after = text[index + 1] ?? "";
    if (quote === "'" && /[\p{L}\p{N}\p{M}]/u.test(before) && /[\p{L}\p{N}\p{M}]/u.test(after)) continue;
    if (active) {
      closing.add(index);
      active = false;
    } else if (!before || /[\s([{?:=+*\/<>]/u.test(before) || hasCodeStringPrefixBeforeQuote(text, index)) {
      opening.add(index);
      active = true;
    }
  }
  return { opening, closing };
}

function spaceAfterClosingProseQuotes(text: string): string {
  return text.replace(/(?<=[.!?])"(?=\p{L})/gu, (match, offset) => {
    const beforeClosingQuote = text.slice(0, offset);
    const quoteCountBefore = beforeClosingQuote.match(/"/g)?.length ?? 0;
    if (quoteCountBefore % 2 !== 1) {
      return match;
    }

    const openingQuoteIndex = beforeClosingQuote.lastIndexOf('"');
    const charBeforeOpeningQuote =
      openingQuoteIndex > 0 ? text[openingQuoteIndex - 1] : "";
    if (charBeforeOpeningQuote && !/\s/u.test(charBeforeOpeningQuote)) {
      return match;
    }

    return `${match} `;
  });
}

function normalizePercentPhrases(text: string): string {
  return text
    .replace(/\ba\s+(100%)(?=\s+sure\b|[.!?,;:]|$)/gi, "$1")
    .replace(/\b(\d{1,3})\s+sure(?=\s*[.!?,;]|\s*$)/gi, "$1% sure");
}

// --- Stage 3: Case formatting commands ---

const CASE_COMMANDS: [RegExp, (words: string[]) => string][] = [
  [
    /\bcamel case\s+([\w\s]+?)(?=\.|,|;|$|\bcamel|\bsnake|\bpascal|\bkebab|\ball caps)/gi,
    (words) =>
      words
        .map((w, i) =>
          i === 0
            ? w.toLowerCase()
            : w[0].toUpperCase() + w.slice(1).toLowerCase(),
        )
        .join(""),
  ],
  [
    /\bsnake case\s+([\w\s]+?)(?=\.|,|;|$|\bcamel|\bsnake|\bpascal|\bkebab|\ball caps)/gi,
    (words) => words.map((w) => w.toLowerCase()).join("_"),
  ],
  [
    /\bpascal case\s+([\w\s]+?)(?=\.|,|;|$|\bcamel|\bsnake|\bpascal|\bkebab|\ball caps)/gi,
    (words) =>
      words.map((w) => w[0].toUpperCase() + w.slice(1).toLowerCase()).join(""),
  ],
  [
    /\bkebab case\s+([\w\s]+?)(?=\.|,|;|$|\bcamel|\bsnake|\bpascal|\bkebab|\ball caps)/gi,
    (words) => words.map((w) => w.toLowerCase()).join("-"),
  ],
  [
    /\ball caps\s+([\w\s]+?)(?=\.|,|;|$|\bcamel|\bsnake|\bpascal|\bkebab|\ball caps)/gi,
    (words) => words.map((w) => w.toUpperCase()).join(" "),
  ],
];

function applyCaseFormatting(text: string): string {
  let result = text;
  for (const [pattern, formatter] of CASE_COMMANDS) {
    result = result.replace(pattern, (_match, captured: string) => {
      const words = captured.trim().split(/\s+/).filter(Boolean);
      if (words.length === 0) return "";
      return formatter(words);
    });
  }
  return result;
}

// --- Stage 4: Number formatting ---

const WORD_TO_NUMBER: Record<string, number> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
};

const MULTIPLIERS: Record<string, number> = {
  hundred: 100,
  thousand: 1000,
  million: 1_000_000,
};

function isTensThenUnit(before: string, after: string): boolean {
  const tens = WORD_TO_NUMBER[before];
  const unit = WORD_TO_NUMBER[after];
  return tens >= 20 && tens % 10 === 0 && unit >= 1 && unit <= 9;
}

function parseNumberWords(words: string[]): number | null {
  if (words.length === 0) return null;
  let total = 0;
  let current = 0;

  for (const word of words) {
    const lower = word.toLowerCase();
    if (lower in WORD_TO_NUMBER) {
      current += WORD_TO_NUMBER[lower];
    } else if (lower in MULTIPLIERS) {
      if (current === 0) current = 1;
      current *= MULTIPLIERS[lower];
      if (MULTIPLIERS[lower] >= 1000) {
        total += current;
        current = 0;
      }
    } else {
      return null; // non-number word
    }
  }

  return total + current;
}

// AIDEV-NOTE: Number formatting is per-LINE on purpose. Whisper puts newlines
// in its own raw text (segment breaks) and the spoken "new line" command adds
// more; tokenising the whole transcript on /\s+/ and re-joining on " " folded
// every one of them away, which also let two unrelated lines merge into one
// number ("one thousand\ntwo hundred" -> "1200"). Splitting on the newlines
// first keeps them, and the horizontal-whitespace tokeniser below still merges
// number words across spaces and tabs within a line.
function applyNumberFormatting(text: string, options: { years?: boolean } = {}): string {
  return text
    .split(/(\n)/)
    .map((part) => (part === "\n" ? part : formatNumbersInLine(part, options)))
    .join("");
}

const NUMBER_WORDS = new Set([
  ...Object.keys(WORD_TO_NUMBER),
  ...Object.keys(MULTIPLIERS),
]);

/**
 * Describing words: "the next one", "a better one", "the big blue one". None of them is also a verb: in "the man left one
 * lamp" and "this left one lamp" the lamp is counted.
 */
const DESCRIBES_ONE = new Set((
  "next last previous final same different similar other main original actual current latest recent " +
  "first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth " +
  "better best worse worst good bad great nice perfect right wrong correct real fake special favorite favourite " +
  "new newer newest old older oldest big bigger biggest small smaller smallest large larger largest little tiny huge " +
  "long longer longest short shorter shortest tall high higher highest low lower lowest early earlier earliest late later latter " +
  "full whole single extra easy easier hard harder simple simpler fast faster fastest slower cheap cheaper expensive " +
  "broken dirty heavy dark bright flat thin thick hot loud quiet middle top bottom upper " +
  "red green blue yellow orange purple pink brown black white gray grey gold golden silver"
).split(" "));

/** "The phase one plan": after these, "one" is a number. */
const NUMBERED_BY_ONE = new Set((
  "phase part stage day week month year quarter half round group type model player unit question answer lane worker ticket " +
  "task issue bug point rule case test example exhibit figure table slide scene act episode season series volume book verse " +
  "track take run batch wave sprint milestone iteration attempt pass draft revision release build gen generation class grade " +
  "room floor door gate building house apartment street highway terminal platform channel lap leg game match set heat " +
  "team squad seat slot tab pane window screen monitor display camera mic speaker device server node core thread process " +
  "agent bot field cell box list index key block chunk layer mode state status priority severity category zone area region " +
  "district appendix note plan plus minus count total score rank size formula square " +
  "digit value bit argument parameter shard replica partition pr"
).split(" "));

const MONTHS = new Set("january february march april may june july august september october november december".split(" "));

/** After "one", these make it a quantity or a time. Singular only: "the last one times out" is a verb. */
const COUNTED_BY_ONE = new Set((
  "millisecond second sec minute min hour hr day night week weekend month quarter year decade century time thing am pm a.m p.m o'clock " +
  "dollar cent euro pound shekel buck k x bit byte kilobyte megabyte gigabyte terabyte kb mb gb tb gig pixel px point degree " +
  "inch foot mile yard meter metre centimeter centimetre millimeter millimetre kilometer kilometre km cm mm gram kilogram kilo kg " +
  "liter litre ounce token word character letter digit line dozen half third fourth fifth million billion trillion " +
  "page paragraph sentence step click tap press key button call shot file folder commit room bedroom person man woman way side hand star " +
  "lane row column seat horse copy liner user core repo result"
).split(" "));

/** What can follow "the kitchen one" but not a counted thing: "I gave the driver one lamp". Also any verb in -s ("leaks"). */
const FOLLOWS_PRONOUN = new Set((
  "is are was were has have had will would isn't aren't wasn't doesn't didn't won't can't couldn't wouldn't shouldn't " +
  "that which who where when while if unless until because since so but and or nor than then as " +
  "to for from with without on in at by into during about against between through out up down off here there now again too instead please already " +
  "i you we he she they it my your his her our their the a an this these those not never always"
).split(" "));

/** "The next one", "a big blue one", "the kitchen one": a determiner and what describes the thing stand before "one". */
function isDescribedOne(before: string[], after: string[]): boolean {
  const [near = "", middle = "", far = ""] = before, [next = "", second = "", third = ""] = after;
  // A single letter is a label too: "the F one race".
  if (near.length < 2 || NUMBER_WORDS.has(near) || NUMBERED_BY_ONE.has(near) || MONTHS.has(near)) return false;
  // "The last one and a half hours", "the first one on one meeting".
  if (next === "and" && /^(?:half|quarter|third)$/u.test(second === "a" ? third : second)) return false;
  // "The last one oh one build", "a simple one to many mapping", "the first one a m slot".
  if (/^(?:on|for|at|versus|vs|oh)$/u.test(next) && NUMBER_WORDS.has(second)) return false;
  if ((next === "to" && second === "many") || (/^[ap]$/u.test(next) && second === "m")) return false;
  const determiner = /^(?:the|an?|this|that|my|your|his|her|our|their)$/u;
  // "A single one pass scan" counts the passes; "did the last one pass?" and "the new one set it" do not.
  const counted = COUNTED_BY_ONE.has(next) || (NUMBERED_BY_ONE.has(next) && !/^(?:set|run|plus|minus)$/u.test(next) &&
    second !== "" && !FOLLOWS_PRONOUN.has(second));
  if (DESCRIBES_ONE.has(near) && !counted &&
      (determiner.test(middle) || (DESCRIBES_ONE.has(middle) && determiner.test(far)))) return true;
  // Not after "this" or "that" ("this is one"), nor after a possessive ("the team's one weakness").
  return /^(?:the|an?)$/u.test(middle) && !/(?:['’]s|s['’])$/u.test(near) &&
    (!next || FOLLOWS_PRONOUN.has(next.replace(/’/gu, "'")) || (/[^suia]s$/u.test(next) && !/^(?:lens|series|species|news|means)$/u.test(next)));
}

/** Only clear pronoun uses override the existing numeric rendering. */
export function isProseOne(words: string[], index: number): boolean {
  const bare = (value?: string) => value?.toLowerCase().replace(/[,.!?;:]+$/u, "") ?? "";
  if (bare(words[index]) !== "one") return false;
  const before = /[,.!?;:]$/u.test(words[index - 1] ?? "") ? "" : bare(words[index - 1]);
  const after = bare(words[index + 1]);
  const numeric = (value: string) => NUMBER_WORDS.has(value) || /^\d+(?:\.\d+)?$/u.test(value);
  // Preserve OLD's article-one exception too; its legacy "The one%" is outside
  // this pronoun fix. Demonstratives before a percent quantity remain numeric.
  if (after === "percent" || after === "%" || (after === "per" && bare(words[index + 2]) === "cent")) return before === "the";
  if (NUMBER_WORDS.has(after) || isTensThenUnit(before, "one")) return false;
  if (/^(?:number|step|version|tier|level|line|row|column|page|chapter|section|item|option|port|code|route)$/u.test(before)) return false;
  if (/^(?:or|and|to|through|in|plus|minus|by|times)$/u.test(after) && numeric(bare(words[index + 2]))) return false;
  // Both ends of "job one to job three" are written the same way.
  if (/^(?:or|and|to|through)$/u.test(after) && before && bare(words[index + 2]) === before && numeric(bare(words[index + 3]))) return false;
  if (after === "out" && bare(words[index + 2]) === "of" && numeric(bare(words[index + 3]))) return false;
  if (/^(?:the|this|that|which|each|every|any|no|another|other|either|neither|same)$/u.test(before) ||
      /^(?:of|more|another)$/u.test(after)) return true;
  if (/^(?:can|could|should|would|must|may|might|cannot|does|did|knows)$/u.test(after)) return true;
  // The words before "one", nearest first, up to the last comma or full stop.
  const nearby: string[] = [];
  for (let i = index - 1; i >= Math.max(0, index - 3) && !/[,.!?;:…]$/u.test(words[i]!); i--) nearby.push(bare(words[i]));
  // And the words after it, up to and with the first one that ends in a mark.
  const follows: string[] = [];
  for (let i = index; i < Math.min(words.length, index + 4); i++) {
    if (i > index) follows.push(bare(words[i]));
    if (/[,.!?;:…]$/u.test(words[i]!)) break;
  }
  if (isDescribedOne(nearby, follows)) return true;
  return /^(?:need|want|pick|choose|take|get|use|try|keep|select)$/u.test(before) &&
    /^(?:|now|instead|please|too|as|that|which|with|for)$/u.test(after);
}

// Two-pair years need contextual evidence, even in lists. Quantity/plural
// followers veto each candidate before evidence propagates to list siblings.
function formatSpokenYears(source: string): string {
  // Read year cues at the same offsets, retaining every gap outside a folded year.
  const text = source.replaceAll(FILLER_GAP, " ");
  const tens = "(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)";
  const unit = "(?:one|two|three|four|five|six|seven|eight|nine)";
  const teen = "(?:ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen)";
  const year = new RegExp(`\\b(nineteen|twenty)[ \\t]+(${tens}(?:(?:[ \\t]+|-)${unit})?|${teen}|oh[ \\t]+${unit})\\b`, "gi");
  const temporal = /\b(?:in|since|of|late|early|during|by|before|after|from|until|to|through|for|year|years|the|mid|between|around|january|february|march|april|may|june|july|august|september|october|november|december)[ \t]+$/i;
  // A complete hyphenated cardinal ("twenty-six") is a numeric neighbour too, as the number formatter reads it.
  const numeric = (word: string) => NUMBER_WORDS.has(word.toLowerCase()) || /^(?:oh|point|\d+)$/i.test(word) ||
    new RegExp(`^${tens}-${unit}$`, "i").test(word);
  const nonPlural = new Set("was is has as its his this thus plus versus yes us always perhaps unless whereas across besides".split(" "));
  // Singular/irregular units need an explicit guard; regular plurals are caught
  // by their final s. Prefer a missed year modifier over an invented quantity.
  const quantity = /^(?:%|per|percent|percentage|minute|second|hour|day|week|month|year|time|person|people|item|thing|point|dollar|shekel|euro|pound|buck|k|grand|foot|feet|inch|child|children|man|men|woman|women|mile|meter|metre|kilometer|kilometre|gram|kilogram|liter|litre|degree|cent|yen)$/i;
  const candidates = Array.from(text.matchAll(year), match => {
    const start = match.index!;
    const end = start + match[0].length;
    const before = text.slice(0, start);
    const after = text.slice(end);
    const previous = /([^ \t]+)[ \t]+$/.exec(before)?.[1] ?? "";
    const next = /^(?:[ \t]+|(?=%))(%|[a-z]+(?:-[a-z]+)*|\d+)/i.exec(after)?.[1]?.toLowerCase() ?? "";
    const valid = !numeric(previous) && !numeric(next) && !/[\w`-]$/.test(before) &&
      !/^(?:[\w-]|\.{2,}|…)/u.test(after) && !quantity.test(next) &&
      !(next.endsWith("s") && !nonPlural.has(next));
    const standalone = !before.trim() && /^[,.!?;:]?$/.test(after.trim());
    const sentenceStart = /(?:^|[.!?])[ \t]*$/.test(before) &&
      /^(?:[,\.]|[ \t]+(?:was|is|will|had)\b)/i.test(after);
    const words = match[2].toLowerCase().split(/[ \t-]+/);
    const suffix = words[0] === "oh" ? WORD_TO_NUMBER[words[1]] : parseNumberWords(words)!;
    return { start, end, valid, qualifies: valid && (standalone || temporal.test(before) || sentenceStart),
      value: String(WORD_TO_NUMBER[match[1].toLowerCase()] * 100 + suffix) };
  });
  // Qualify whole connected lists, not just the siblings following a cue.
  // Invalid siblings break the chain and can never borrow year evidence.
  const listGap = /^[ \t]*(?:,[ \t]*(?:(?:not|and|or|with|to|through|versus)[ \t]+)?|(?:not|and|or|with|to|through|versus)[ \t]+)$/i;
  for (let first = 0; first < candidates.length;) {
    let end = first + 1;
    while (end < candidates.length && candidates[end - 1].valid && candidates[end].valid &&
      listGap.test(text.slice(candidates[end - 1].end, candidates[end].start))) end++;
    const qualifies = candidates.slice(first, end).some(candidate => candidate.qualifies);
    for (let i = first; i < end; i++) candidates[i].qualifies = qualifies && candidates[i].valid;
    first = end;
  }
  let cursor = 0;
  let result = "";
  for (const candidate of candidates) {
    result += source.slice(cursor, candidate.start) + (candidate.qualifies ? candidate.value : source.slice(candidate.start, candidate.end));
    cursor = candidate.end;
  }
  return result + source.slice(cursor);
}

/** Code spans stay untouched but keep their place: each is masked as one opaque word, so text after a span is
 * never read as a new standalone line. */
function formatSpokenYearsAroundCode(text: string): string {
  const spans: string[] = [];
  const masked = text.replace(/`[^`]*`/g, span => `\uE010${String.fromCharCode(0xE200 + spans.push(span) - 1)}\uE011`);
  if (spans.length > 0x0DFF) return text;
  return formatSpokenYears(masked).replace(/\uE010([\uE200-\uEFFF])\uE011/g, (_, i: string) => spans[i.charCodeAt(0) - 0xE200]);
}

const NUMBER_SPACE = /[ \t\u200A]+/u;

function formatNumbersInLine(text: string, options: { years?: boolean } = {}): string {
  if (options.years !== false) text = formatSpokenYearsAroundCode(text);
  const cardinal = [...NUMBER_WORDS].join("|");
  const digit = "zero|one|two|three|four|five|six|seven|eight|nine";
  const gap = NUMBER_SPACE.source;
  const decimal = new RegExp(`\\b((?:${cardinal})(?:${gap}(?:${cardinal}))*)${gap}point${gap}((?:${digit})(?:${gap}(?:${digit}))*)\\b`, "gi");
  text = text.split(/(`[^`]*`)/g).map(part => part.startsWith("`") ? part : part.replace(decimal, (match, left: string, right: string) => {
    const integer = parseNumberWords(left.toLowerCase().split(NUMBER_SPACE));
    return integer === null ? match : `${integer}.${right.toLowerCase().split(NUMBER_SPACE).map(word => WORD_TO_NUMBER[word]).join("")}`;
  })).join("");
  // Horizontal whitespace only — a \n never reaches here.
  // Record the gap on the expanded token stream, so "the next um one"
  // still has its prose context while "six um boxes" cannot match "6 boxes".
  const spaces = text.includes(FILLER_GAP) ? text.match(/[^\S\n]+/g) : null;
  const gaps = spaces ? new Set<number>() : null;
  let expanded = 0;
  const words = text.split(/[^\S\n]+/).flatMap((token, index, tokens) => {
    if (spaces?.[index - 1]?.includes(FILLER_GAP)) gaps?.add(expanded);
    // A decoder commonly attaches sentence punctuation to the final number.
    // Make it a boundary token so it cannot block a cardinal or merge sentences.
    const trailing = !/(?:\.{2,}|…)$/u.test(token) ? /^(.+?)([,.;:!?])$/u.exec(token) : null;
    const base = trailing?.[1] ?? token;
    const numericBase = NUMBER_WORDS.has(base.toLowerCase()) || /^(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)-(?:one|two|three|four|five|six|seven|eight|nine)$/i.test(base) || base.toLowerCase() === "k";
    const splitPunctuation = trailing && numericBase &&
      (/[ -]/u.test(base) || base.toLowerCase() === "k" ||
        (index > 0 && isTensThenUnit(tokens[index - 1].toLowerCase(), base.toLowerCase())) ||
        /\b(?:hundred|thousand)\b/iu.test(text));
    const word = splitPunctuation ? base : token;
    const punctuation = splitPunctuation ? [trailing![2]] : [];
    // Split only complete tens-unit cardinals, never hyphenated prose/code.
    const match = /^(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)-(one|two|three|four|five|six|seven|eight|nine)$/i.exec(word);
    const parts = [...(match ? [match[1], match[2]] : [word]), ...punctuation];
    expanded += parts.length;
    return parts;
  });
  const result: string[] = [];
  let numBuffer: string[] = [];

  const flushBuffer = () => {
    if (numBuffer.length > 0) {
      const num = parseNumberWords(numBuffer);
      if (num !== null) {
        // Keep the existing ungrouped exact-thousands format (1200/32000).
        // Group five-or-more-digit cardinals with a thousands remainder.
        result.push(num >= 10000 && num < 1000000 && num % 1000 !== 0 && numBuffer.some(w => w.toLowerCase() === "thousand")
          ? String(num).replace(/\B(?=(\d{3})+(?!\d))/g, ",") : String(num));
      } else {
        result.push(...numBuffer);
      }
      numBuffer = [];
    }
  };

  // A filler separates output tokens, never the parts of one number.
  const beginToken = (index: number) => {
    if (gaps?.has(index)) result.push(FILLER_GAP);
  };
  for (let index = 0; index < words.length; index++) {
    const word = words[index];
    const lower = word.toLowerCase();
    const lastNumberWord = numBuffer.at(-1)?.toLowerCase();
    if (lower === "and" && lastNumberWord && lastNumberWord in MULTIPLIERS) {
      // Consume a conjunction only for a smaller, complete cardinal remainder.
      // "thirty thousand and sixty thousand" remains two quantities.
      let end = index + 1;
      while (end < words.length && NUMBER_WORDS.has(words[end].toLowerCase()) && !isProseOne(words, end)) end++;
      const tail = words.slice(index + 1, end).map(w => w.toLowerCase());
      const remainder = parseNumberWords(tail);
      const scale = MULTIPLIERS[lastNumberWord];
      const hasSeparateValues = tail.some((value, i) => i > 0 &&
        tail[i - 1] in WORD_TO_NUMBER && value in WORD_TO_NUMBER &&
        !isTensThenUnit(tail[i - 1], value));
      if (!hasSeparateValues && remainder !== null && remainder > 0 && remainder < scale) continue;
    }
    if (/^[,.;:!?]+$/u.test(word)) {
      flushBuffer();
      if (result.length > 0) result[result.length - 1] += word;
      else result.push(word);
    } else if (lower === "k" && numBuffer.length > 0) {
      flushBuffer();
      result[result.length - 1] += word;
    } else if (NUMBER_WORDS.has(lower) && !isProseOne(words, index)) {
      const previous = numBuffer.at(-1)?.toLowerCase();
      if (previous && previous in WORD_TO_NUMBER && lower in WORD_TO_NUMBER) {
        // Only a tens word followed by a nonzero unit forms one cardinal.
        // Adjacent values in a list, repetition, or retraction are separate
        // speech: "two three" must stay "2 3", never their sum "5".
        if (!isTensThenUnit(previous, lower)) flushBuffer();
      }
      if (!numBuffer.length) beginToken(index);
      numBuffer.push(word);
    } else {
      flushBuffer();
      beginToken(index);
      result.push(word);
    }
  }
  flushBuffer();

  const joined = result.join(" ");
  return gaps ? joined.replace(/ \u200A /gu, FILLER_GAP) : joined;
}

// --- Stage 4a: an identifier read digit by digit ---
//
// "PR number four seven one three six" reaches here as "PR number 4 7 1 3 6":
// the number stage deliberately keeps adjacent single values apart ("two
// three" is a list or a retraction, never 5). After a PR head, a run of three
// or more single digits is one identifier, so it is joined. The only head is
// PR: across the private archive that is the only identifier he reads digit
// by digit, bare "number N" counts items, and versions are dotted. Separate
// things stay separate: a comma between digits, a run that ends in a
// multi-digit token, a time, a decimal or a percent never joins.
//
// Parakeet also puts its "?" after the head ("for PR number? 4 7 1 3 6"). When
// the identifier ends the sentence and the head is not a complete noun phrase
// ("the PR number?" may be a question answered by the number), the mark moves
// to the end of the sentence. No mark is added and no word changes.
const DIGIT_WORD = "(?:zero|one|two|three|four|five|six|seven|eight|nine)";
// The number stage leaves a period-final digit word as a word ("4 9 eight."),
// so the last token of a run may still be spelled out.
const IDENTIFIER_DIGIT_RUN = new RegExp(
  "\\b(PR(?:[ \\t\\u200A]+number)?)(\\?)?([ \\t\\u200A]+)(#[ \\t\\u200A]*)?" +
    `(\\d(?:[ \\t\\u200A]+\\d)+(?!\\d)(?:[ \\t\\u200A]+${DIGIT_WORD}\\b)?|\\d+)` +
    `(?![\\d:%]|[.,]\\d|[ \\t\\u200A]+\\d|[ \\t\\u200A]+${DIGIT_WORD}\\b|[ \\t\\u200A]*(?:%|percent\\b))(\\.(?=\\s|$))?`,
  "giu",
);

// After one of these the head is a complete noun phrase, so a number after its
// "?" may be an answer ("What's the PR number? 2 8 4.") and the mark stays.
const COMPLETE_NOUN_PHRASE_BEFORE_HEAD = new Set([
  "a", "an", "the", "this", "that", "these", "those", "my", "your", "our",
  "his", "her", "its", "their", "which", "what", "whose", "what's", "whats",
]);

function joinSpokenIdentifierDigits(text: string): string {
  if (!/\bPR\b/iu.test(text)) return text;
  return text.replace(
    IDENTIFIER_DIGIT_RUN,
    (match: string, head: string, mark: string | undefined, gap: string,
      hash: string | undefined, run: string, period: string | undefined,
      offset: number, whole: string) => {
      const tokens = run.split(NUMBER_SPACE);
      // Two spoken digits may be two values; only a longer run is one identifier.
      if (tokens.length === 2) return match;
      const identifier = tokens.map((token) => /^\d+$/u.test(token)
        ? token : String(WORD_TO_NUMBER[token.toLowerCase()])).join("");
      const number = `${hash ?? ""}${identifier}`;
      if (!mark) return tokens.length > 1 ? `${head}${gap}${number}${period ?? ""}` : match;
      const before = whole.slice(0, offset);
      const previous = /([\p{L}'’]+)[ \t]*$/u.exec(before)?.[1]
        ?.toLowerCase().replace("’", "'");
      const sentenceStart = /(?:^|[.!?\n])[ \t]*$/u.test(before);
      const endsSentence = period !== undefined || /^\s*$/u.test(whole.slice(offset + match.length));
      // Etan's ruling: punctuation requires an interrogative signal from this sentence.
      // Preserve existing marks when only identifier digits are being joined.
      const sentence = before.slice(Math.max(
        before.lastIndexOf("."), before.lastIndexOf("!"), before.lastIndexOf("?"), before.lastIndexOf("\n")) + 1);
      if (!sentenceStart && previous && !COMPLETE_NOUN_PHRASE_BEFORE_HEAD.has(previous) && endsSentence
        && hasDirectQuestionOpener(sentence)) {
        return `${head}${gap}${number}?`;
      }
      return `${head}${mark}${gap}${number}${period ?? ""}`;
    },
  );
}

// --- Stage 5: Tech vocabulary ---

const TECH_VOCAB: [RegExp, string][] = [
  // "a text edit" is ordinary prose. Normalize the app name only with an
  // explicit app context, preserving every surrounding word and delimiter.
  [/\b((?:open|launch|in|into|from|switch[ \t]+to|paste[ \t]+into|quit)[ \t]+(?:the[ \t]+)?)text[ \t]+edit\b/gi, "$1TextEdit"],
  [/\btext[ \t]+edit(?=[ \t]+(?:app|window|document|doc)\b)/gi, "TextEdit"],
  [/\bPR\s*(\d+)(['’]s)\b/gi, "PR $1$2"],
  [/\bvision pro\b/gi, "Vision Pro"],
  [/\bsecond\s+dash\s+s\b/gi, "second-S"],
  [/\btype script\b/gi, "TypeScript"],
  [/\bjava script\b/gi, "JavaScript"],
  [/\bnode js\b/gi, "Node.js"],
  [/\bnext js\b/gi, "Next.js"],
  [/\breact js\b/gi, "React"],
  [/\bvue js\b/gi, "Vue.js"],
  [/\buse effect\b/gi, "useEffect"],
  [/\buse state\b/gi, "useState"],
  [/\buse ref\b/gi, "useRef"],
  [/\buse memo\b/gi, "useMemo"],
  [/\buse callback\b/gi, "useCallback"],
  [/\buse context\b/gi, "useContext"],
  [/\buse reducer\b/gi, "useReducer"],
  [/\bGit Hub\b/gi, "GitHub"],
  [/\bvs code\b/gi, "VS Code"],
  [/\bAPI\b/g, "API"], // preserve case
  [/\bjson\b/gi, "JSON"],
  [/\bhtml\b/gi, "HTML"],
  [/\bcss\b/gi, "CSS"],
  [/\bsql\b/gi, "SQL"],
  [/\bhttp\b/gi, "HTTP"],
  [/\bhttps\b/gi, "HTTPS"],
  [/\burl\b/gi, "URL"],
  [/\brest api\b/gi, "REST API"],
  [/\bgraph ql\b/gi, "GraphQL"],
  [/\bweb socket\b/gi, "WebSocket"],
  [/\bweb pack\b/gi, "Webpack"],
  [/\btail wind\b/gi, "Tailwind"],
  [/\bpost gres\b/gi, "Postgres"],
  [/\bmongo db\b/gi, "MongoDB"],
  [/\bredis\b/gi, "Redis"],
  [/\bdocker\b/gi, "Docker"],
  [/\bkubernetes\b/gi, "Kubernetes"],
];

function applyTechVocab(text: string): string {
  let result = text;
  for (const [pattern, replacement] of TECH_VOCAB) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

// --- Stage 6: Auto-capitalization ---

function autoCapitalize(text: string, afterFillers: Set<string>): string {
  if (!text) return text;

  let result = capitalizeLeadingToken(text);
  const keepsSpelling = (source: string, at: number) => afterFillers.size > 0 && afterFillers.has(nameAt(source.slice(at)) ?? "");

  // Capitalize after sentence-ending punctuation followed by space
  result = result.replace(/([.!?]\s+)([a-z][\w$]*)/g, (match, prefix, word, start, source) => {
    if (keepsSpelling(source, start + prefix.length)) return match;
    return `${prefix}${capitalizeWordUnlessCodeIdentifier(word)}`;
  });

  // Capitalize after newline
  result = result.replace(/(\n\s*)([a-z][\w$]*)/g, (match, prefix, word, start, source) => {
    if (keepsSpelling(source, start + prefix.length)) return match;
    return `${prefix}${capitalizeWordUnlessCodeIdentifier(word)}`;
  });

  result = result.replace(
    /\bi\b/g,
    (match: string, offset: number, source: string) => {
      if (isLikelyCodeIdentifierI(source, offset)) {
        return match;
      }
      return "I";
    },
  );
  result = result.replace(
    /\bi(['’](?:m|d|ll|ve))\b/gi,
    (_m, suffix: string) => {
      return `I${suffix}`;
    },
  );

  return result;
}

function capitalizeLeadingToken(text: string): string {
  return text.replace(/^(\s*)([a-z][\w$]*)/, (_m, prefix, word) => {
    return `${prefix}${capitalizeWordUnlessCodeIdentifier(word)}`;
  });
}

function capitalizeWordUnlessCodeIdentifier(word: string): string {
  if (isLowerCamelCodeIdentifier(word)) {
    return word;
  }
  return word[0].toUpperCase() + word.slice(1);
}

function isLowerCamelCodeIdentifier(word: string): boolean {
  return /^[a-z][\w$]*[A-Z][\w$]*$/.test(word);
}

function isLikelyCodeIdentifierI(source: string, offset: number): boolean {
  const before = source.slice(Math.max(0, offset - 12), offset);
  const after = source.slice(offset + 1, offset + 8);

  if (/[\[({.=+\-*/%]\s*$/.test(before)) return true;
  if (/^\s*[\])}.=+\-*/%]/.test(after)) return true;
  if (/\b(?:let|const|var|for)\s+$/.test(before)) return true;

  return false;
}

// --- Stage 7: Custom aliases ---

type AliasPrefixMode = "plain" | "attached-prefix" | "separate-prefix";
type AliasPattern = [string, RegExp, string, AliasPrefixMode];

const ALIAS_PATTERN_CACHE = new WeakMap<
  Record<string, string>,
  { prefixKey: string; patterns: AliasPattern[] }
>();

// One ordinary Hebrew proclitic, optionally preceded by the conjunction ו.
const HEBREW_PROCLITIC = "(?:ו[בהכלמש]?|[בהכלמש])";

function aliasWordCount(value: string): number {
  return value.trim().split(/\s+/u).length;
}

function applyAliases(
  text: string,
  aliases: Record<string, string>,
  hebrewLatinAliasSources: ReadonlySet<string> = new Set(),
  shouldApplyAlias?: (source: string, text: string) => boolean,
  possessiveAliasSources: ReadonlySet<string> = new Set(),
  options: { protectedTerms?: string[]; onApplied?: (term: string) => void } = {},
): string {
  let result = text;
  const prefixKey = JSON.stringify([[...hebrewLatinAliasSources].sort(), [...possessiveAliasSources].sort()]);
  let cached = ALIAS_PATTERN_CACHE.get(aliases);
  if (!cached || cached.prefixKey !== prefixKey) {
    // A shorter spelling can be a prefix of a fuller mishearing. Rewrite the
    // fuller spoken form first so it cannot leave a duplicate trailing word.
    const patterns: AliasPattern[] = Object.entries(aliases)
      .sort(([left], [right]) => right.length - left.length)
      .map(([from, to]) => {
        // Use Unicode-aware word boundaries — \b doesn't work with Hebrew/Arabic
        const escaped = escapeRegex(from);
        const isHebrewToLatin = hebrewLatinAliasSources.has(from) &&
          /\p{Script=Hebrew}/u.test(from) &&
          /\p{Script=Latin}/u.test(to);
        const sourceWords = aliasWordCount(from);
        const targetWords = aliasWordCount(to);
        const prefixMode = isHebrewToLatin && sourceWords === targetWords
          ? "attached-prefix"
          : isHebrewToLatin && sourceWords === targetWords + 1
            ? "separate-prefix"
            : "plain";
        const source = prefixMode === "attached-prefix"
          ? `(${HEBREW_PROCLITIC})?${escaped}`
          : prefixMode === "separate-prefix"
            ? `(${HEBREW_PROCLITIC})${escaped}`
            : escaped;
        return [
          from.toLowerCase(),
          prefixMode === "plain"
            ? dictionarySurfacePattern(from, to, { clitics: possessiveAliasSources.has(from.toLowerCase()) })
            : dictionaryOccurrencePattern(source),
          to,
          prefixMode,
        ];
      });
    cached = { prefixKey, patterns };
    ALIAS_PATTERN_CACHE.set(aliases, cached);
  }

  const lowerResult = result.toLowerCase();
  // Once a spoken span has been rewritten, later (shorter) aliases must not
  // rewrite words in its replacement. Offsets refer to the current result.
  const rewrittenSpans: Array<[number, number]> = [];
  for (const term of options.protectedTerms ?? []) {
    const pattern = dictionarySurfacePattern(term, term, { clitics: true });
    for (const match of result.matchAll(pattern)) {
      const start = match.index;
      // Shield emitted terms even behind an attached Hebrew prefix (ל-Term).
      rewrittenSpans.push([start, start + match[0].length]);
    }
  }
  for (const [fromLower, pattern, to, prefixMode] of cached.patterns) {
    if (!lowerResult.includes(fromLower)) continue;
    // Gate on what the speaker said as well as the rewritten text: an
    // earlier alias (גאו → Go) can rewrite away the cue a later one needs.
    if (
      shouldApplyAlias &&
      !shouldApplyAlias(fromLower, text) &&
      !shouldApplyAlias(fromLower, result)
    ) continue;
    pattern.lastIndex = 0;
    const matches = [...result.matchAll(pattern)];
    for (let index = matches.length - 1; index >= 0; index--) {
      const match = matches[index];
      const start = match.index;
      const end = start + match[0].length;
      if (!isWholeDictionarySurface(result, start, end, fromLower, to)) continue;
      if (rewrittenSpans.some(([left, right]) => start < right && end > left)) continue;
      const prefix = match[1];
      const replacement = !prefix || prefixMode === "plain"
        ? dictionaryReplacement(match[0], fromLower, to)
        : prefixMode === "separate-prefix"
          ? `${prefix} ${to}`
          : `${prefix}-${to}`;
      result = result.slice(0, start) + replacement + result.slice(end);
      const shift = replacement.length - (end - start);
      for (const span of rewrittenSpans) {
        if (span[0] >= end) {
          span[0] += shift;
          span[1] += shift;
        }
      }
      rewrittenSpans.push([start, start + replacement.length]);
      options.onApplied?.(to);
    }
  }
  return result;
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// --- Stage 4b: spoken enumerators ---

const SPOKEN_ENUMERATOR_VALUES: Record<string, number> = {
  one: 1,
  first: 1,
  firstly: 1,
  two: 2,
  second: 2,
  secondly: 2,
  three: 3,
  third: 3,
  thirdly: 3,
  four: 4,
  fourth: 4,
  fourthly: 4,
  five: 5,
  fifth: 5,
  six: 6,
  sixth: 6,
  seven: 7,
  seventh: 7,
  eight: 8,
  eighth: 8,
  nine: 9,
  ninth: 9,
  ten: 10,
  tenth: 10,
};

const CONTENT_ENUMERATOR_HEADS = new Set([
  "first of all",
  "second of all",
  "third of all",
  "first off",
]);

const SPOKEN_ENUMERATOR_HEAD = [
  "(^|([.?!,;:\\n])([ \\t]*))",
  // A spoken lead-in ("So number one, ...") stays in the item's words.
  "(?:(so,?)[ \\t]+)?",
  "(?:(and|or)[ \\t]+)?",
  "(?:(number|step)[ \\t]+)?",
  "(first of all|second of all|third of all|first off|then lastly|then next|firstly|secondly|thirdly|fourthly|finally|lastly|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|next|then|one|two|three|four|five|six|seven|eight|nine|ten|\\d{1,2})",
].join("");
const SPOKEN_ENUMERATOR_HEAD_PATTERN = new RegExp(`${SPOKEN_ENUMERATOR_HEAD}[ \\t]*(,|:)`, "gi");
// For the filler stage: a head that ends where a filler stood ("Number one."), and one that begins there.
const LIST_HEAD_BEFORE_FILLER = new RegExp(`${SPOKEN_ENUMERATOR_HEAD}[ \\t]*[.,:]?\\s*$`, "i");
const LIST_HEAD_AFTER_FILLER = new RegExp(`^${SPOKEN_ENUMERATOR_HEAD}\\s*(?:[,:.]|(?:um|uh|er)\\b)`, "i");

interface SpokenEnumeratorHead {
  start: number;
  end: number;
  boundary: string;
  conjunction?: string;
  qualifier?: string;
  leadIn?: string;
  head: string;
  originalHead: string;
  delimiter: string;
  value?: number;
  keepHead: boolean;
}

function spokenEnumeratorValue(head: string): number | undefined {
  if (/^\d{1,2}$/.test(head)) {
    const value = Number(head);
    return value >= 1 && value <= 10 ? value : undefined;
  }
  return SPOKEN_ENUMERATOR_VALUES[head];
}

function findSpokenEnumeratorHeads(text: string): SpokenEnumeratorHead[] {
  SPOKEN_ENUMERATOR_HEAD_PATTERN.lastIndex = 0;
  return [...text.matchAll(SPOKEN_ENUMERATOR_HEAD_PATTERN)]
    .filter((match) => {
      const start = match.index ?? 0;
      const headIsNumeric = /^\d{1,2}$/u.test(match[7]);
      const followsDigitPeriod =
        match[2] === "." && /\d/u.test(text[start - 1] ?? "");
      const precedesDigit = /\d/u.test(
        text[start + match[0].length] ?? "",
      );
      return !headIsNumeric || (!followsDigitPeriod && !precedesDigit);
    })
    .map((match) => {
      const originalHead = match[7];
      const head = originalHead.toLowerCase();
      return {
        start: match.index ?? 0,
        end: (match.index ?? 0) + match[0].length,
        boundary: match[2] ?? "",
        leadIn: match[4],
        conjunction: match[5],
        qualifier: match[6],
        head,
        originalHead,
        delimiter: match[8],
        value: spokenEnumeratorValue(head),
        keepHead: CONTENT_ENUMERATOR_HEADS.has(head),
      };
    });
}

function boundaryBelongsToPreviousClause(boundary: string): boolean {
  return boundary === "." || boundary === "?" || boundary === "!" || boundary === ":";
}

function spokenClauseWordCount(text: string): number {
  return text.match(/[\p{L}\p{N}][\p{L}\p{N}'’]*/gu)?.length ?? 0;
}

function splitSpokenEnumeratorTail(text: string): {
  clause: string;
  tail?: string;
} {
  for (const match of text.matchAll(/[.!?]/g)) {
    const end = (match.index ?? 0) + 1;
    if (!/^\s+\S/u.test(text.slice(end))) continue;

    const token = /([\p{L}\p{N}.]+)$/u.exec(text.slice(0, match.index))?.[1]
      ?.toLowerCase()
      .replace(/^\.+|\.+$/g, "");
    if (token && TERMINAL_PERIOD_ABBREVIATIONS.has(token)) continue;

    return {
      clause: text.slice(0, end).trim(),
      tail: text.slice(end).trim(),
    };
  }
  return { clause: text.trim() };
}

export function applySpokenEnumeratorsWithDetail(text: string): {
  text: string;
  removedWords: string[];
} {
  if (!text || isCodeShaped(text)) return { text, removedWords: [] };

  // List heads use ordinary horizontal spacing. Their offsets are unchanged.
  const heads = findSpokenEnumeratorHeads(text.replaceAll(FILLER_GAP, " "));
  if (heads.length < 2 || heads[0].value !== 1) {
    return { text, removedWords: [] };
  }

  const valuedHeads = heads.filter((head) => head.value !== undefined);
  if (valuedHeads.length < 2) {
    return { text, removedWords: [] };
  }
  if (
    heads.some(
      (head, index) =>
        (head.value !== undefined && head.value !== index + 1) ||
        (head.value === undefined && /^\d{1,2}$/u.test(head.head)),
    )
  ) {
    return { text, removedWords: [] };
  }

  const clauses = heads.map((head, index) => {
    const next = heads[index + 1];
    let clause = text.slice(head.end, next?.start ?? text.length).trim();
    if (next && boundaryBelongsToPreviousClause(next.boundary)) {
      clause += next.boundary;
    }
    clause = clause.replace(/[,;]\s*$/u, "").trim();
    return clause;
  });
  const tailSplit = splitSpokenEnumeratorTail(clauses.at(-1) ?? "");
  clauses[clauses.length - 1] = tailSplit.clause;
  if (clauses.some((clause) => spokenClauseWordCount(clause) < 2)) {
    return { text, removedWords: [] };
  }

  let intro =
    heads[0].boundary === "\n"
      ? text.slice(0, heads[0].start)
      : text.slice(0, heads[0].start).trim();
  if (boundaryBelongsToPreviousClause(heads[0].boundary)) {
    intro += heads[0].boundary;
  }

  // Only the numeral phrase ("number one", "first", "step two") becomes the
  // item number. A spoken "So", "and" or "or" before it is his word and stays
  // at the front of that item.
  const removedWords: string[] = [];
  const items = heads.map((head, index) => {
    if (head.qualifier) removedWords.push(head.qualifier);
    if (!head.keepHead) removedWords.push(...head.head.split(" "));

    const keptLeadIn = head.leadIn ? `${head.leadIn} ` : "";
    const keptConjunction = head.conjunction ? `${head.conjunction} ` : "";
    const keptHead = head.keepHead
      ? `${head.originalHead}${head.delimiter} `
      : "";
    return `${index + 1}. ${keptLeadIn}${keptConjunction}${keptHead}${clauses[index]}`;
  });

  return {
    text: [intro, ...items, tailSplit.tail]
      .filter((part): part is string => Boolean(part))
      .join("\n"),
    removedWords,
  };
}

export function canonicalizeMarkedFillerFragments(text: string): string {
  return text.replace(/\b(um|uh|er)\b—/giu, "$1…");
}
