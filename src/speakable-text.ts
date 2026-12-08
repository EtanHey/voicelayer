import { proseSlashMatches } from "./tts/display-tokens";
import { inlineCodeSpanEnds } from "./tts/inline-code-spans";
import type { ProjectionRange } from "./tts/structured-speech";

export type SpeakableEngine = "edge" | "clone";
export interface PronunciationRule { pattern: RegExp; replacement: string; agyDefault?: boolean }
export interface SpeakableText { displayText: string; speechText: string; ranges: ProjectionRange[] }
interface Piece { start: number; end: number; text: string; protected?: boolean; atomic?: boolean; literal?: boolean }
const ones = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const tens = "  twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
function number(raw: string): string {
  const n = Number(raw);
  if (raw.length > 2 || /^0\d/.test(raw)) return [...raw].map(d => ones[+d]).join(" ");
  return n < 20 ? ones[n] : tens[Math.floor(n / 10)] + (n % 10 ? `-${ones[n % 10]}` : "");
}
// Amounts use cardinal hundreds/thousands; fractional digits remain exact.
function cardinal(raw: string): string {
  const n = Number(raw.replace(/,/g, ""));
  if (!Number.isSafeInteger(n) || n >= 1e12) return raw.replace(/,/g, "").split("").map(d => number(d)).join(" ");
  for (const [size, name] of [[1e9, "billion"], [1e6, "million"], [1e3, "thousand"], [100, "hundred"]] as const) {
    if (n >= size) return `${cardinal(String(Math.floor(n / size)))} ${name}${n % size ? " " + cardinal(String(n % size)) : ""}`;
  }
  return number(String(n));
}
function decimal(raw: string): string {
  const [whole, ...parts] = raw.replace(/^-/, "").split(".");
  return (raw.startsWith("-") ? "minus " : "") + cardinal(whole) + parts.map(part => " point " + [...part].map(number).join(" ")).join("");
}
const monthNames = "January February March April May June July August September October November December".split(" ");
const monthAbbreviation = "(?:Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec)";
const month = `(?:${monthNames.join("|")}|${monthAbbreviation}\\.?)`;
const weekday = "(?:[Mm]onday|[Tt]uesday|[Ww]ednesday|[Tt]hursday|[Ff]riday|[Ss]aturday|[Ss]unday)";
const ordinalDay = "(?:1st|2nd|3rd|(?:[4-9]|1[0-9]|20|2[4-9]|30)th|21st|22nd|23rd|31st)";
const day = `(?:${ordinalDay}|0?[1-9]|[12][0-9]|3[01])`;
const clock = "(?:[01]?[0-9]|2[0-3]):[0-5][0-9](?::[0-5][0-9])?";
const rangeGap = "[ \\t]*[–—-][ \\t]*";
const clockToken = `${clock}(?:[ \\t]*[APap]\\.?[Mm]\\b(?:\\.(?=${rangeGap}${clock}))?)?`;
const numeric = "[0-9]+(?:\\.[0-9]+)?";
const numericGap = "(?:[ \\t]*[–—][ \\t]*|[ \\t]+-[ \\t]+)";
const proseStart = "(?<![\\p{L}\\p{M}\\p{N}_:./\\\\])";
const proseEnd = "(?![\\p{L}\\p{M}\\p{N}_:/\\\\]|\\.[\\p{L}\\p{N}])";
const clockPattern = new RegExp(`${proseStart}(${clockToken})(?:(${rangeGap})(${clockToken}))?${proseEnd}`, "gu");
// A capitalized month distinguishes dates from uses such as the modal “may”.
const datePattern = new RegExp(
  `${proseStart}(?:(${day})([ \\t]+)(${month})|(${month})([ \\t]+)(${day})|(${ordinalDay}))${proseEnd}`, "gu",
);
const rangePattern = new RegExp(`${proseStart}(?<![-–—])(?:${weekday}${rangeGap}${weekday}|${month}${rangeGap}${month}|${numeric}${numericGap}${numeric})${proseEnd}(?![-–—])`, "gu");
const ordinals = "first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth fourteenth fifteenth sixteenth seventeenth eighteenth nineteenth twentieth".split(" ");

function ordinal(raw: string): string {
  const n = Number.parseInt(raw, 10);
  if (n <= 20) return ordinals[n - 1];
  if (n === 30) return "thirtieth";
  return `${tens[Math.floor(n / 10)]}-${ordinals[n % 10 - 1]}`;
}

function parseClock(raw: string) {
  const [, time, gap, marker] = /^(\d{1,2}:\d{2}(?::\d{2})?)([ \t]*)([AP]\.?M\.?)?$/i.exec(raw)!;
  const [hour, minute] = time.split(":").map(Number);
  return { time, gap, marker, hour, minute };
}

function spokenClock({ hour, minute }: ReturnType<typeof parseClock>, explicitMeridiem: boolean): string {
  const minutes = minute === 0 ? "" : ` ${minute < 10 ? "oh " : ""}${number(String(minute))}`;
  if (explicitMeridiem) return number(String(hour)) + minutes;
  if (minute === 0 && hour === 0) return "midnight";
  if (minute === 0 && hour === 12) return "noon";
  return `${number(String(hour % 12 || 12))}${minutes} ${hour < 12 ? "AM" : "PM"}`;
}

/** Keep code delimiters through selection conversion when prose would rewrite the contents. */
export function containsSpokenForm(text: string): boolean {
  return [rangePattern, clockPattern, datePattern].some(pattern => text.search(pattern) !== -1);
}

/** Project source-only context onto the text after Markdown and dictionary processing. */
function spokenFormExclusions(pieces: Piece[], source: string): [number, number][] {
  const sourceSpans = [...inlineCodeSpanEnds(source, true)];
  for (const line of source.matchAll(/^[^\r\n]*[\u0590-\u05ff][^\r\n]*/gm)) {
    sourceSpans.push([line.index, line.index + line[0].length]);
  }
  sourceSpans.sort(([a], [b]) => a - b);

  const excluded: [number, number][] = [];
  let offset = 0, first = 0;
  for (const piece of pieces) {
    const end = offset + piece.text.length;
    while (first < sourceSpans.length && sourceSpans[first][1] <= piece.start) first++;
    if (piece.protected) {
      excluded.push([offset, end]);
    } else for (let i = first; i < sourceSpans.length && sourceSpans[i][0] < piece.end; i++) {
      const [left, right] = sourceSpans[i];
      if (right <= piece.start) continue;
      excluded.push(piece.atomic ? [offset, end] : [
        offset + Math.max(left, piece.start) - piece.start,
        offset + Math.min(right, piece.end) - piece.start,
      ]);
    }
    offset = end;
  }
  return excluded;
}

function spokenFormEdits(input: string, sourceExclusions: [number, number][]) {
  const urls = input.matchAll(/(?:[a-z][\w+.-]*:\/\/|www\.)[^\s<>\])`]+/gi);
  const exclusions = Array.from(urls, m => [m.index, m.index + m[0].length] as const);
  const excluded = [...sourceExclusions, ...exclusions].sort(([a], [b]) => a - b);
  const matches = (pattern: RegExp) => {
    let next = 0;
    return Array.from(input.matchAll(pattern)).filter(m => {
      while (next < excluded.length && excluded[next][1] <= m.index) next++;
      return next === excluded.length || excluded[next][0] >= m.index + m[0].length;
    });
  };
  const rangeEdit = (text: string, start: number) => {
    const dash = start + text.search(/[–—-]/u);
    return { start: dash, end: dash + 1, text: " to " };
  };
  const edits = matches(rangePattern).map(m => rangeEdit(m[0], m.index));
  for (const m of matches(clockPattern)) {
    const [, first, gap, second] = m;
    const left = parseClock(first);
    const right = second ? parseClock(second) : undefined;
    const explicitMeridiem = Boolean(left.marker || right?.marker);
    const clocks = right ? [left, right] : [left];
    if (explicitMeridiem && clocks.some(({ hour }) => hour < 1 || hour > 12)) continue;
    // Without a written AM/PM, only a clock that is plainly 24-hour (a leading zero, hour 0,
    // or hour 12 and up) gets one. “10:30” could be morning or evening, so it stays as written.
    const plainly24Hour = ({ time, hour }: ReturnType<typeof parseClock>) => time.startsWith("0") || hour >= 12;
    if (!explicitMeridiem && !clocks.some(plainly24Hour)) continue;

    // An explicit AM/PM on either end governs the range. Leave it where it was written,
    // with its own timing span if it is a separate display token.
    const append = (clock: ReturnType<typeof parseClock>, start: number) => {
      if (!explicitMeridiem && !plainly24Hour(clock)) return;
      const end = start + clock.time.length;
      edits.push({ start, end, text: spokenClock(clock, explicitMeridiem) });
      if (clock.marker) {
        const start = end + clock.gap.length;
        const label = clock.marker.replace(/\./g, "").toUpperCase();
        edits.push({ start, end: start + clock.marker.length, text: clock.gap ? label : " " + label });
      }
    };
    append(left, m.index);
    if (right) {
      edits.push(rangeEdit(gap, m.index + first.length));
      append(right, m.index + first.length + gap.length);
    }
  }
  for (const m of matches(datePattern)) {
    if (m[7]) {
      edits.push({ start: m.index, end: m.index + m[0].length, text: ordinal(m[7]) });
      continue;
    }
    const dayFirst = m[1] !== undefined;
    const [first, gap, second] = dayFirst ? m.slice(1, 4) : m.slice(4, 7);
    const dayText = ordinal(dayFirst ? first : second);
    const monthText = dayFirst ? second : first;
    const expandedMonth = monthNames.find(name => name.slice(0, 3) === monthText.slice(0, 3))!;
    const secondStart = m.index + first.length + gap.length;
    // The month may carry both an abbreviation dot and the sentence's full stop.
    // Preserve the full stop before a sentence boundary, and consume a medial abbreviation dot.
    const end = m.index + m[0].length;
    const period = dayFirst && monthText.endsWith(".") && /^(?:["'”’)\]]*(?:\s*$|\s+[A-Z]))/.test(input.slice(end)) ? "." : "";
    edits.push(
      { start: m.index, end: m.index + first.length, text: dayFirst ? `the ${dayText} of` : expandedMonth },
      { start: secondStart, end, text: dayFirst ? expandedMonth + period : dayText },
    );
  }
  return edits.sort((a, b) => a.start - b.start);
}

const rateUnits: Record<string, string> = { h: "hour", hr: "hour", hour: "hour", unit: "unit", item: "item", kg: "kilogram", km: "kilometer", min: "minute", s: "second", day: "day", month: "month", year: "year" };
const currencies: Record<string, [string, string]> = { $: ["dollar", "dollars"], "€": ["euro", "euros"], "£": ["pound", "pounds"], "¥": ["yen", "yen"], "₪": ["shekel", "shekels"] };
const currencySymbols: Record<string, string> = { USD: "$", EUR: "€", GBP: "£", JPY: "¥", ILS: "₪" };
const lexicon: Record<string, string> = {
  JSON: "JSON", YAML: "yammel", YML: "yammel", TOML: "tommel", REST: "rest", GUI: "gooey",
  RAM: "ram", ROM: "rom", DOM: "dom", CORS: "cors", CUDA: "cooda", ONNX: "onyx",
  README: "read me", CHANGELOG: "change log", WAV: "wave", FLAC: "flack", INT: "int",
  MP3: "M P three", MP4: "M P four", H264: "H two sixty-four", BASE64: "base sixty-four",
  ARM64: "arm sixty-four", UTF8: "U T F eight", UTF16: "U T F sixteen",
  GRPC: "G R P C", MACOS: "mac O S", MPS: "M P S", ICL: "I C L", BF: "B F", FP: "F P",
};
const initialisms = new Set("API CLI SDK URL URI HTML CSS JSX TSX SQL SSH SSL TLS HTTP HTTPS TCP UDP DNS CDN AWS GCP CPU GPU NPU ANE SSD LLM ASR TTS STT VAD IPA WER CER MLX GGUF GGML RVQ MTP BPE AST EOF EOS BOS OOM PR CI CD IO OS UI UV AAC PCM RGB RGBA JWT CSRF XSS NPM ENV PY NG".split(" "));
const proseShortForms = new Set("OK US AM PM ID TV".split(" "));
const ordinary = new Set("AND FOR THE NOT ALL NEW MAX MIN SET GET PUT RUN LOG MAP KEY APP WEB NET DOC RED TOP END OUT LOW RAW TAG ROW COL PIN PAD FIX ADD DEL SUB REF BASE FAST VOICE CLONE PROMPT CACHE AUDIO ENABLE FALLBACK PYTORCH INCIDENT INVENTORY TOKENS POST".split(" "));
const extensions: Record<string, string> = {
  md: "M D", markdown: "markdown", ts: "T S", tsx: "T S X", js: "J S", jsx: "J S X",
  json: "JSON", jsonl: "JSON L", yaml: "yammel", yml: "yammel", toml: "tommel",
  py: "P Y", rs: "R S", sh: "shell", cpp: "C plus plus", wav: "wave", mp3: "M P three",
  mp4: "M P four", env: "E N V", gitignore: "git ignore", txt: "text", csv: "C S V",
  mjs: "M J S", cjs: "C J S", ipynb: "I python notebook", go: "go", rb: "ruby", php: "P H P", java: "java", kt: "kotlin",
  c: "C", h: "H", hpp: "H plus plus", cs: "C sharp", bash: "bash", zsh: "Z shell", sql: "S Q L",
  scss: "S C S S", svg: "S V G", png: "P N G", jpg: "J peg", jpeg: "J peg", gif: "gif", webp: "web P",
  flac: "flack", m4a: "M four A", gguf: "G G U F", onnx: "onyx", safetensors: "safe tensors",
  pt: "P T", pth: "P T H", npz: "N P Z", dockerignore: "docker ignore", tsv: "T S V", pdf: "P D F",
  zip: "zip", wasm: "wasm", dylib: "dylib", so: "S O", dll: "D L L", exe: "E X E",
  html: "H T M L", css: "C S S", swift: "swift", lock: "lock", gz: "G Z", tar: "tar",
};
function identifier(raw: string, compound = false, engine: SpeakableEngine = "clone"): string {
  if (/[\u0590-\u05ff]/.test(raw)) return raw;
  const upper = raw.toUpperCase();
  if (proseShortForms.has(raw)) return raw;
  if (lexicon[upper]) return engine === "edge" && /\b[A-Z]\b/.test(lexicon[upper]) ? raw : lexicon[upper];
  if (initialisms.has(upper)) return engine === "clone" ? upper.split("").join(" ") : raw;
  if (/^\d+(?:[./-]\d+)+$/.test(raw)) return raw;
  const mixed = raw.match(/^([A-Za-z]+)?(\d+(?:\.\d+)?)([A-Za-z]*)$/);
  if (mixed && (mixed[1] || mixed[3])) {
    const [, head, digits, tail] = mixed;
    if (engine === "edge" && head?.length === 1 && !tail) return raw;
    const unit: Record<string, string> = { Hz: "hertz", ms: "milliseconds", B: "B" };
    return [head ? identifier(head, true, engine) : "", digits.split(".").map(number).join(" point "),
      tail ? unit[tail] ?? identifier(tail, true, engine) : ""].filter(Boolean).join(" ");
  }
  const separated = raw.split(/[_-]+/).filter(Boolean);
  if (separated.length > 1) return separated.map(p => identifier(p, true, engine)).join(" ");
  if (/^\d+(?:\.\d+)?$/.test(raw)) return compound ? raw.split(".").map(number).join(" point ") : raw;
  const parts = raw.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[_\s-]+/).filter(Boolean);
  if (parts.length > 1) return parts.map(p => identifier(p, true, engine)).join(" ");
  if (/^[A-Z]$/.test(raw)) return raw;
  if (/^[A-Z]{2,}$/.test(raw)) {
    if (!compound) return raw;
    if (engine === "clone" && !ordinary.has(raw) && !/[AEIOUY]/.test(raw)) return raw.split("").join(" ");
    return raw.toLowerCase();
  }
  return compound ? raw.toLowerCase() : raw;
}
function filename(raw: string, engine: SpeakableEngine): string {
  const base = raw.split(/[\\/]/).filter(Boolean).at(-1) ?? raw;
  if (!base.startsWith(".") && !extensions[base.split(".").at(-1)?.toLowerCase() ?? ""]) return identifier(base, false, engine);
  return base.split(".").map((part, i) => i ? `dot ${extensions[part.toLowerCase()] ?? identifier(part, false, engine)}` : identifier(part, false, engine)).filter(Boolean).join(" ");
}
function clonePath(raw: string, rules: readonly PronunciationRule[] = []): string {
  return (raw.startsWith("/") ? "slash " : "") + raw.split(/[\\/]/).filter(Boolean).map(part => {
    if (part === "." || part === "..") return part === "." ? "dot" : "dot dot";
    const wholeOverride = rules.some(rule => {
      const match = new RegExp(rule.pattern.source, rule.pattern.flags.replace(/[gy]/g, "")).exec(part);
      return match?.index === 0 && match[0].length === part.length;
    });
    return (!rules.length || wholeOverride ? [part] : part.split(/[_-]+/))
      .map(word => projectSpeakableText(word, rules, "clone", false).speechText).join(" ");
  }).join(" slash ");
}

/** Scan balanced JSON once. Parse only to validate; never round-trip numeric values. */
function jsonEdits(input: string): {start: number; end: number; text: string}[] {
  const edits: {start: number; end: number; text: string}[] = [];
  let start = -1, quoted = false, escaped = false;
  const stack: string[] = [];
  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (start < 0) {
      if ((char !== "{" && char !== "[") || /[\p{L}\p{N}_]/u.test(input[i - 1] ?? "")) continue;
      start = i; stack.push(char); continue;
    }
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') { quoted = true; continue; }
    if (char === "{" || char === "[") stack.push(char);
    if (char !== "}" && char !== "]") continue;
    const open = stack.pop();
    if (open !== (char === "}" ? "{" : "[")) { stack.length = 0; start = -1; continue; }
    if (stack.length) continue;
    const end = i + 1, raw = input.slice(start, end);
    try {
      JSON.parse(raw);
      // Keep keys, values and their original positions; only edit syntax/escapes.
      const tokens = /"(?:[^"\\]|\\[\s\S])*"|\[\s*\]|\{\s*\}|[{}\[\]:,]/g;
      for (const token of raw.matchAll(tokens)) {
        const at = start + token.index, text = token[0];
        const gap = /[{\["“”\p{L}\p{N}_]/u.test(input[at + text.length] ?? "") ? " " : "";
        if (text.startsWith('"')) {
          if (text === '""') edits.push({start: at, end: at + text.length, text: "empty string"});
          else {
            edits.push({start: at, end: at + 1, text: ""});
            // Decode just the escape. Literal words between escapes keep their
            // own source spans instead of sharing the whole quoted value.
            for (const escape of text.matchAll(/\\(?:u[0-9a-fA-F]{4}|["\\/bfnrt])/g)) {
              const decoded = (JSON.parse('"' + escape[0] + '"') as string)
                .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,
                  char => ` control ${number(String(char.charCodeAt(0)))} `);
              edits.push({start: at + escape.index, end: at + escape.index + escape[0].length, text: decoded});
            }
            edits.push({start: at + text.length - 1, end: at + text.length, text: ""});
          }
        } else edits.push({start: at, end: at + text.length, text:
          text.startsWith("[") && text.length > 1 ? " an empty list" + gap :
          text.startsWith("{") && text.length > 1 ? " an empty object" + gap :
          text === "[" ? "list: " : text === ":" ? ": " : text === "," ? ", " :
          text !== "{" ? gap : ""});
      }
    } catch { /* Unknown/partial code stays lexical; the clone symbol pass handles it. */ }
    start = -1;
  }
  return edits;
}
function url(raw: string, rules: readonly PronunciationRule[] = [], engine: SpeakableEngine = "clone"): string {
  const word = (text: string) => rules.length ? projectSpeakableText(text, rules, engine, false).speechText : identifier(text, false, engine);
  try {
    const parsed = new URL(raw.startsWith("www.") ? `https://${raw}` : raw);
    const host = parsed.hostname.replace(/^www\./, "").split(".").map(word).join(" dot ");
    const path = parsed.pathname.split("/").filter(Boolean);
    if (parsed.search || parsed.hash || (path.length > 2 && parsed.hostname !== "localhost")) return `link to ${host}`;
    return host + (parsed.port ? ` port ${[...parsed.port].map(number).join(" ")}` : "") +
      path.map(p => ` slash ${/^v\d+$/.test(p) ? `version ${number(p.slice(1))}` : word(p)}`).join("");
  } catch { return raw; }
}

/** A replacement owns its whole source span. Never interpolate inside an edit. */
function rewrite(pieces: Piece[], pattern: RegExp, replace: (match: RegExpExecArray) => string | undefined, protect = false, skipProtected = false, skipLiteral = true): void {
  const input = pieces.map(p => p.text).join("");
  const edits = Array.from(input.matchAll(pattern)).flatMap(m => {
    const text = replace(m);
    return text === undefined ? [] : [{start: m.index, end: m.index + m[0].length, text}];
  });
  applyEdits(pieces, input, edits, protect, skipProtected, skipLiteral);
}
function applyEdits(pieces: Piece[], input: string, edits: {start: number; end: number; text: string}[], protect: boolean, skipProtected = false, skipLiteral = true): void {
  for (const edit of edits.reverse()) {
    if (!protect && input.slice(edit.start, edit.end) === edit.text) continue;
    if (!protect) {
      const before = input.slice(edit.start, edit.end);
      let prefix = 0, suffix = 0;
      while (prefix < before.length && prefix < edit.text.length && before[prefix] === edit.text[prefix]) prefix++;
      while (suffix < before.length - prefix && suffix < edit.text.length - prefix && before[before.length - 1 - suffix] === edit.text[edit.text.length - 1 - suffix]) suffix++;
      edit.start += prefix; edit.end -= suffix;
      edit.text = edit.text.slice(prefix, edit.text.length - suffix);
    }
    // An insertion at a piece boundary owns no display characters, even when
    // the preceding URL, filename or literal code is an atomic replacement.
    if (edit.start === edit.end) {
      let at = 0, inserted = false;
      for (const [index, piece] of pieces.entries()) {
        const end = at + piece.text.length;
        if (edit.start === at && index === 0 || edit.start === end) {
          const after = edit.start === end;
          const source = after ? piece.end : piece.start;
          pieces.splice(index + Number(after), 0, {start: source, end: source, text: edit.text, protected: protect, atomic: true});
          inserted = true; break;
        }
        at = end;
      }
      if (inserted) continue;
    }
    let cursor = 0, first = -1, last = -1, firstOffset = 0, lastOffset = 0;
    for (let i = 0; i < pieces.length; i++) {
      const end = cursor + pieces[i].text.length;
      if (first < 0 && (end > edit.start || (edit.start === input.length && i === pieces.length - 1))) {
        first = i; firstOffset = edit.start - cursor;
      }
      if (first >= 0 && end >= edit.end) { last = i; lastOffset = edit.end - cursor; break; }
      cursor = end;
    }
    if (first < 0 || last < 0 || pieces.slice(first, last + 1).some(p => skipProtected && p.protected || skipLiteral && p.literal)) continue;
    const a = pieces[first], b = pieces[last];
    const aIdentity = !a.atomic;
    const bIdentity = !b.atomic;
    const start = aIdentity ? a.start + firstOffset : a.start;
    const end = bIdentity ? b.start + lastOffset : b.end;
    const prefix = a.text.slice(0, firstOffset), suffix = b.text.slice(lastOffset);
    const replacement: Piece[] = [];
    if (aIdentity && prefix) replacement.push({start: a.start, end: start, text: prefix});
    replacement.push({start, end, text: (aIdentity ? "" : prefix) + edit.text + (bIdentity ? "" : suffix), protected: protect, atomic: true});
    if (bIdentity && suffix) replacement.push({start: end, end: b.end, text: suffix});
    pieces.splice(first, last - first + 1, ...replacement);
  }
}

// A quoted continuation stays at the same quote depth and stops at a blank line.
function listBody(text: string, prefix: string): string {
  const depth = (line: string) => line.match(/^[ \t]*(?:>[ \t]*)*/)?.[0].match(/>/g)?.length ?? 0;
  const quoteDepth = depth(prefix);
  let end = 0;
  for (const match of text.matchAll(/([^\r\n]*)(?:\r?\n|$)/g)) {
    const line = match[1];
    if (match.index > 0 && (depth(line) !== quoteDepth || !line.replace(/^[ \t]*(?:>[ \t]*)*/, "").trim() ||
      !/^(?:[ \t]+|[ \t]*(?:>[ \t]*)+)/.test(line) ||
      /^[ \t]*(?:>[ \t]*)*(?:[-+*]|\d+[.)])[ \t]+/.test(line))) break;
    end = match.index + line.length;
    if (!match[0]) break;
  }
  return text.slice(0, end);
}

/** Pure projection; clone is the default. Runtime callers choose the actual engine. */
export function projectSpeakableText(displayText: string, rules: readonly PronunciationRule[] = [], engine: SpeakableEngine = "clone", normalizeSpokenForms = true): SpeakableText {
  const pieces: Piece[] = displayText ? [{start: 0, end: displayText.length, text: displayText}] : [];
  const edit = (pattern: RegExp, replacement: string | ((m: RegExpExecArray) => string | undefined), protect = false, skip = false, skipLiteral = true) =>
    rewrite(pieces, pattern, typeof replacement === "string" ? () => replacement : replacement, protect, skip, skipLiteral);
  // Resolve AGY against source context before markdown removal or global rules.
  if (rules.some(rule => rule.agyDefault)) {
    const spans = [...inlineCodeSpanEnds(displayText, true)];
    const defaults = rules.filter(rule => !rule.agyDefault);
    edit(/(?<![\p{L}\p{M}\p{N}_])(?:AGY|Agy|agy)(?![\p{L}\p{M}\p{N}_])/gu, m => {
      let personal = m[0];
      for (const rule of defaults) personal = personal.replace(rule.pattern, rule.replacement);
      if (personal !== m[0]) return personal;
      const before = displayText.slice(0, m.index);
      const command = m[0] === "agy" || spans.some(([a, b]) => a <= m.index && m.index < b)
        || /[\/\\]$/.test(before)
        // Uppercase AGY is prose unless a shell prompt precedes it or a flag follows it at line start.
        || /(?:^|[\n;|&])[ \t]*[$%][ \t]+$/.test(before)
        || /(?:^|[\n;|&])[ \t]*$/.test(before) && /^[ \t]+--?\w/.test(displayText.slice(m.index + m[0].length));
      return command ? "aggy" : "antigravity";
    }, true);
  }
  // Structural syntax first. No generated table headers or guessed capture structure.
  if (/[`~]{3}/.test(displayText)) edit(/^\s{0,3}(`{3,}|~{3,})[^\r\n]*\r?\n[\s\S]*?^\s{0,3}\1\s*$/gm, m => {
    let at = 0;
    const names = pieces.flatMap(piece => {
      const start = at; at += piece.text.length;
      return start >= m.index && at <= m.index + m[0].length && piece.protected
        && /^(?:AGY|Agy|agy)$/.test(displayText.slice(piece.start, piece.end)) ? [piece.text] : [];
    });
    return ["code block", ...names].join(" ");
  }, true);
  {
    const input = pieces.map(p => p.text).join("");
    const code = [...inlineCodeSpanEnds(input, true)];
    let span = 0;
    const links = [...input.matchAll(/!?\[([^\]\n]+)\]\((?:[^()\n]|\([^()\n]*\))*\)/g)].filter(m => {
      while (span < code.length && code[span][1] <= m.index) span++;
      return !(code[span]?.[0] <= m.index && m.index < code[span]?.[1]);
    });
    const omissions = links.flatMap(m => {
      const start = m.index + m[0].indexOf("[") + 1, end = start + m[1].length;
      const edits = [{start: m.index, end: start, text: ""}, {start: end, end: m.index + m[0].length, text: ""}];
      // File citations use filename speech, as on main; numeric/code labels stay literal.
      const file = m[1].match(/^(`+)([^`]+)\1$/);
      if (file && /^(?:[\w./\\-]+)?\.[A-Za-z]\w*(?::\d+)?$/.test(file[2])) {
        edits.push({start, end: start + file[1].length, text: ""}, {start: end - file[1].length, end, text: ""});
      }
      return edits;
    }).sort((a, b) => a.start - b.start);
    applyEdits(pieces, input, omissions, false, true);
  }
  const inlineSpans = () => {
    const spans = new Map<number, number>();
    let segment = "", offset = 0;
    const flush = () => { for (const [start, end] of inlineCodeSpanEnds(segment, true)) spans.set(offset + start, offset + end); offset += segment.length; segment = ""; };
    for (const piece of pieces) {
      if ((piece.protected && piece.text === "code block") || piece.literal) {
        flush();
        if (piece.literal && piece.text) spans.set(offset, offset + piece.text.length);
        offset += piece.text.length;
      }
      else segment += piece.text;
    }
    flush();
    return spans;
  };
  // Protect code that the prose amount/rate/decimal/filename passes would
  // rewrite. Remove delimiters here, before any engine text is produced.
  {
    const input = pieces.map(p => p.text).join("");
    const literals = [...inlineSpans()].flatMap(([start, end]) => {
      const raw = input.slice(start, end), ticks = raw.match(/^`+/)![0].length;
      const paired = raw.length >= ticks * 2 && raw.match(/`+$/)?.[0].length === ticks;
      const content = raw.slice(ticks, paired ? -ticks : undefined);
      return !paired || /[$€£¥₪][ \t]*-?\d|\b[vV^~]?\d+(?:\.\d+|\/[A-Za-z])|(?:[\w-]+|\.[A-Za-z]+)\.[A-Za-z]|-\d+\b/.test(content)
        ? [{start, end, text: content.replace(/`/g, "")}] : [];
    });
    applyEdits(pieces, input, literals, true, true);
    for (const piece of pieces) if (piece.protected && piece.text !== "code block") piece.literal = true;
  }
  const tableRows = (): Set<number> => {
    const lines = pieces.map(p => p.text).join("").split("\n");
    const rows = new Set<number>();
    let offset = 0, previous = 0, active = false;
    for (let i = 0; i < lines.length; i++) {
      const separator = /^[ \t]*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?[ \t]*$/.test(lines[i]);
      if (separator && i && lines[i-1].includes("|")) { rows.add(previous); active = true; }
      else if (active && lines[i].includes("|")) rows.add(offset);
      else active = false;
      previous = offset; offset += lines[i].length + 1;
    }
    return rows;
  };
  let rows = tableRows();
  edit(/[^\r\n]+$/gm, m => rows.has(m.index) && !/^[ \t]*:?-{3,}/.test(m[0]) && !/[.!?]$/.test(m[0].replace(/\|[ \t]*$/, "").trimEnd()) ? m[0] + "." : m[0]);
  rows = tableRows();
  const tableInput = pieces.map(p => p.text).join("");
  edit(/[ \t]*\|[ \t]*/g, m => {
    const lineStart = tableInput.lastIndexOf("\n", m.index - 1) + 1;
    if (!rows.has(lineStart)) return m[0];
    const atStart = !tableInput.slice(lineStart, m.index).trim();
    const after = tableInput.slice(m.index + m[0].length).split(/\r?\n/, 1)[0];
    return atStart || /^\.?$/.test(after) ? "" : ", ";
  });
  edit(/^[ \t]*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?[ \t]*(?:\r?\n|$)/gm, "");
  const checkboxInput = pieces.map(p => p.text).join("");
  const codeSpanEnds = inlineSpans();
  const checkboxEdits: {start: number; end: number; text: string}[] = [];
  let checkboxCursor = 0, bracketDepth = 0;
  for (const m of checkboxInput.matchAll(/\[[ xX]\](?!\()/g)) {
    for (; checkboxCursor < m.index; checkboxCursor++) {
      const codeEnd = codeSpanEnds.get(checkboxCursor);
      if (codeEnd !== undefined) { checkboxCursor = codeEnd - 1; continue; }
      const char = m.input[checkboxCursor];
      if (char === "[" || char === "{") bracketDepth++;
      else if (char === "]" || char === "}") bracketDepth = Math.max(0, bracketDepth - 1);
    }
    // A stripped literal can start exactly at the checkbox match.
    if (checkboxCursor > m.index || codeSpanEnds.has(m.index) || bracketDepth) continue;
    const prefix = m.input.slice(m.input.lastIndexOf("\n", m.index - 1) + 1, m.index);
    const list = /^[ \t]*(?:>[ \t]*)*(?:[-+*]|\d+[.)])[ \t]+$/.test(prefix);
    if (!list && !(/^[ \t]*$/.test(prefix) && /^(?:$|[\s"'”’.,;:!?)])/.test(m.input.slice(m.index + m[0].length)))) continue;
    checkboxEdits.push({start: m.index, end: m.index + m[0].length, text: ""});
    if (list && m[0] !== "[ ]") {
      const tail = m.input.slice(m.index + m[0].length);
      // A wrapped item's indented continuation belongs before its completion.
      const body = listBody(tail, prefix).trimEnd();
      if (/[\p{L}\p{N}\p{S}]/u.test(body)) {
        const end = m.index + m[0].length + body.length;
        const punctuation = body.match(/[.!?,;:]+$/)?.[0].length ?? 0;
        if (punctuation) checkboxEdits.push({start: end - punctuation, end, text: ""});
        // Empty display span: timing consumes "done" without highlighting a source word.
        checkboxEdits.push({start: end, end, text: ", done."});
      }
    }
  }
  checkboxEdits.sort((a, b) => a.start - b.start || a.end - b.end);
  for (const change of checkboxEdits.reverse()) applyEdits(pieces, pieces.map(p => p.text).join(""), [change], change.start === change.end, true);
  edit(/^([ \t]*(?:>[ \t]*)*(?:[-+*]|\d+[.)])[ \t]+)([^\r\n]+(?:\r?\n(?![ \t]*(?:>[ \t]*)*(?:[-+*][ \t]|\d+[.)][ \t]))(?:[ \t]+|[ \t]*(?:>[ \t]*)+)[^\r\n]+)*)/gm, m => {
    const body = listBody(m[2], m[1]);
    return m[1] + body + (/[.!?]$/.test(body.trimEnd()) ? "" : ".") + m[2].slice(body.length);
  });
  // Structured selections preserve source-line boundaries, so prose numbers
  // cannot be mistaken for markers after selection conversion.
  edit(/^[ \t]*(?:>[ \t]*)*(\d+)[.)](?=[ \t]+)/gmu, m => {
    const line = m.input.slice(m.input.lastIndexOf("\n", m.index - 1) + 1).split(/\r?\n/, 1)[0];
    // Let the voice frontend pronounce digits in Hebrew rather than injecting English.
    return `${/[\u0590-\u05ff]/.test(line) || m[1].length > 2 ? m[1] : number(m[1])}.`;
  }, true);
  edit(/^[ \t]*(?:>[ \t]*)*(?:#{1,6}[ \t]+|[-+*][ \t]+)|^[ \t]*(?:>[ \t]*)+/gm, "");
  edit(/!?\[([^\]\n]+)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, m => m[1]);
  if (engine === "clone") {
    const input = pieces.map(p => p.text).join("");
    applyEdits(pieces, input, jsonEdits(input), false);
  }
  // Edge treats bare compounds as paths and drops their first word.
  // Speak the separator explicitly, preserving independent source anchors.
  // Main leaves compounds after non-ASCII boundaries lexical; preserve that speech.
  // Existing YAML rules run in their existing order and remain atomic/protected.
  const applyRules = (target: Piece[]) => {
    for (const rule of rules) rewrite(target, new RegExp(rule.pattern.source, rule.pattern.flags.includes("g") ? rule.pattern.flags : rule.pattern.flags + "g"),
      m => {
        const pattern = new RegExp(rule.pattern.source, rule.pattern.flags.replace(/[gy]/g, "") + "y");
        pattern.lastIndex = m.index;
        const replaced = pattern[Symbol.replace](m.input, rule.replacement);
        return replaced.slice(m.index, replaced.length - (m.input.length - m.index - m[0].length));
      }, true);
  };
  // Source offsets of prose slashes spoken as "slash": these compounds are words, not paths.
  const hebrewLine = (m: RegExpExecArray) => /[\u0590-\u05ff]/.test(m.input.slice(m.input.lastIndexOf("\n", m.index - 1) + 1).split(/\r?\n/, 1)[0]);
  if (/[\u0590-\u05ff]/.test(displayText)) edit(/[^\s`]+/g, m => hebrewLine(m) ? m[0] : undefined, true, true);
  const spokenSlashes = new Set<number>();
  {
    const input = pieces.map(p => p.text).join("");
    // Identity pieces map one-to-one back to the source; replaced text has no single offset.
    const sourceAt = (at: number) => {
      let cursor = 0;
      for (const p of pieces) {
        if (at < cursor + p.text.length) return p.atomic ? undefined : p.start + at - cursor;
        cursor += p.text.length;
      }
      return undefined;
    };
    const slashes = proseSlashMatches(input).filter(m => m.index === 0 || !/[^\x00-\x7f]/.test(input[m.index - 1])).map(m => ({
      start: m.index + m[0].indexOf("/"), end: m.index + m[0].indexOf("/") + 1, text: " slash "
    }));
    // A dictionary rule that actually consumes the slash, in rule order, owns the compound.
    // Dry-run the rules on a copy: a rule pre-empted by an earlier one owns nothing. Inline
    // strips stay out of the trial, since they merge whole emphasised spans into one piece.
    let owned = (_at: number) => false;
    if (rules.length && slashes.length) {
      const trial = pieces.map(p => ({...p}));
      applyRules(trial);
      owned = at => {
        const source = sourceAt(at);
        return source !== undefined && trial.some(t => t.protected && t.start <= source && source < t.end);
      };
    }
    const spoken = slashes.filter(slash => !owned(slash.start));
    for (const slash of spoken) { const source = sourceAt(slash.start); if (source !== undefined) spokenSlashes.add(source); }
    applyEdits(pieces, input, spoken, false, true);
  }
  edit(/`+|\*\*|\*([^*\n]+)\*|~~/g, m => m[1] ?? "");
  edit(/(?<![A-Za-z0-9\u0080-\uffff_])_([^_\n]+)_(?![A-Za-z0-9\u0080-\uffff_])/gu, m => m[1]);
  applyRules(pieces);
  // Personal rules own their source spans. Preserve source code and Hebrew
  // context even when Markdown processing removed some of their characters.
  if (normalizeSpokenForms) {
    const prose = pieces.map(p => p.text).join("");
    if (containsSpokenForm(prose)) {
      applyEdits(pieces, prose, spokenFormEdits(prose, spokenFormExclusions(pieces, displayText)), true, true);
    }
  }
  edit(/[A-Za-z0-9\u0590-\u05ff_.-]+/gu, m => {
    // Clone path projection owns the whole path and preserves Hebrew components.
    if (engine === "clone" && /[\\/]/.test((m.input[m.index - 1] ?? "") + (m.input[m.index + m[0].length] ?? ""))) return undefined;
    return /[\u0590-\u05ff]/.test(m[0]) ? m[0] : undefined;
  }, true);
  // Speak amounts before paths can mistake a rate for a basename. Keep the
  // entire amount/rate atomic so downstream identifiers cannot alter it.
  edit(/-?[$€£¥₪][ \t]*-?\d+(?:,\d{3})*(?:\.\d+)?(?:[ \t]?(?:USD|EUR|GBP|ILS|JPY))?(?:[A-Za-z]+)?(?:[./][\p{L}\p{N}_./-]+)?(?![\p{L}\p{N}_])/gu, m => {
    const trailing = m[0].match(/[.,!?;:]+$/)?.[0] ?? "";
    const parsed = m[0].slice(0, m[0].length - trailing.length).match(/^(-?)([$€£¥₪])[ \t]*(-?\d+(?:,\d{3})*(?:\.\d+)?)(?:[ \t]?(USD|EUR|GBP|ILS|JPY))?(?:\/(h|hr|hour|unit|item|kg|km|min|s|day|month|year))?$/);
    if (!parsed || hebrewLine(m)) return m[0];
    const [, sign, symbol, digits, code, unit] = parsed;
    if (code && currencySymbols[code] !== symbol || sign && digits.startsWith("-")) return m[0];
    const before = m.input[m.index - 1] ?? "";
    const negative = sign && (!before || /[\s(]/.test(before));
    const amount = (negative ? "-" : "") + digits;
    const singular = !digits.includes(".") && Math.abs(Number(digits.replace(/,/g, ""))) === 1;
    const spoken = `${decimal(amount)} ${currencies[symbol][singular ? 0 : 1]}${unit ? " per " + rateUnits[unit] : ""}`;
    const prefix = sign && !negative ? "-" : /[\p{L}\p{N}]/u.test(before) ? " " : "";
    const after = m.input[m.index + m[0].length] ?? "";
    return prefix + spoken + trailing + (/[\p{L}\p{N}]/u.test(after) ? " " : "");
  }, true, true);
  edit(/(?<![\p{L}\p{N}_./])(-?\d+(?:,\d{3})*(?:\.\d+)?)\/(h|hr|hour|unit|item|kg|km|min|s|day|month|year)(?![\p{L}\p{N}_/]|\.[\p{L}\p{N}])/gu,
    m => hebrewLine(m) ? m[0] : `${decimal(m[1])} per ${rateUnits[m[2]]}`, true, true);
  // Keep fractions and times out of path/identifier rules.
  edit(/(?<![\w./])\d+(?:\/\d+)+(?![\w./])/g, m => m[0], true);
  edit(/(?<![\w:])(?:\d{1,2}:\d{2}(?::\d{2})?(?:[ \t]?[AP]M)?|\d{1,2}[AP]M)(?![\w:])/gi, m => m[0], true);
  if (engine === "clone") {
    // Replace only the unit: the original number keeps its own click/timing span.
    const input = pieces.map(p => p.text).join("");
    const units = Array.from(input.matchAll(/(?<![\p{L}\p{N}_.,])(\d+(?:,\d{3})*(?:\.\d+)?)([ \t]+)mm(?![\p{L}\p{N}_])/gu));
    applyEdits(pieces, input, units.map(m => ({start: m.index + m[1].length + m[2].length,
      end: m.index + m[0].length, text: Number(m[1].replace(/,/g, "")) === 1 ? "millimeter" : "millimeters"})), false, true);
  }
  // YAML may add spaces inside a path/file/URL. Revisit those composites in
  // source coordinates so basename/suffix rules still wrap the protected override.
  const composites = engine === "clone"
    ? /(?<![A-Za-z0-9\u0080-\uffff_])(?:(?:https?:\/\/|www\.)[^\s<>\])`]+|(?:[A-Za-z]:[\\/]|\.{0,2}[\\/]|[\p{L}\p{M}\p{N}_.-]+[\\/])[\p{L}\p{M}\p{N}_./\\-]+|[\w-]+\.[a-zA-Z]+)(?![\p{L}\p{M}\p{N}_])/gu
    : /(?<![A-Za-z0-9\u0080-\uffff_])(?:(?:https?:\/\/|www\.)[^\s<>\])`]+|(?:[A-Za-z]:\\|\.{0,2}\/|[\w.-]+\/)[\w./\\-]+|[\w-]+\.[a-zA-Z]+)\b/gu;
  if (rules.length) for (const match of Array.from(displayText.matchAll(composites)).reverse()) {
    // Only clone directories extend the source span through a trailing separator.
    if (engine === "clone" && !/^(?:https?:|www\.)/.test(match[0])) {
      match[0] += displayText.slice(match.index + match[0].length).match(/^[\\/]+/)?.[0] ?? "";
    }
    const start = match.index, end = start + match[0].length;
    if (/^\d+(?:\/\d+)+$/.test(match[0])) continue;
    // Only revisit dictionary-edited composites, not protected numeric rates.
    if (!rules.some(rule => new RegExp(rule.pattern.source, rule.pattern.flags.replace(/[gy]/g, "")).test(match[0]))) continue;
    // A spoken prose compound keeps both halves; the edge basename rule would drop the first.
    if (match[0].split("").some((c, i) => c === "/" && spokenSlashes.has(start + i))) continue;
    if (!pieces.some(p => p.protected && p.start >= start && p.end <= end)) continue;
    if (rules.some(rule => { const m = new RegExp(rule.pattern.source, rule.pattern.flags.replace(/[gy]/g, "")).exec(match[0]); return m?.index === 0 && m[0].length === match[0].length; })) continue;
    let offset = 0, left = -1, right = -1;
    for (const p of pieces) {
      if (p.start <= start && start < p.end && (!p.atomic || p.start === start)) left = offset + (p.atomic ? 0 : start - p.start);
      if (p.start < end && end <= p.end && (!p.atomic || p.end === end)) right = offset + (p.atomic ? p.text.length : end - p.start);
      offset += p.text.length;
    }
    if (left < 0 || right < left) continue; // A phrase/link owns a larger span.
    if (/^(?:https?:|www\.)/.test(match[0])) {
      const trailing = match[0].match(/[.,!?;:]+$/)?.[0] ?? "";
      const text = url(match[0].slice(0, match[0].length - trailing.length), rules, engine) + trailing;
      applyEdits(pieces, pieces.map(p => p.text).join(""), [{start: left, end: right, text}], true);
      continue;
    }
    if (engine === "clone" && /[\\/]/.test(match[0])) {
      applyEdits(pieces, pieces.map(p => p.text).join(""), [{start: left, end: right, text: clonePath(match[0], rules)}], true);
      continue;
    }
    const base = match[0].split(/[\\/]/).filter(Boolean).at(-1)!;
    const dot = base.lastIndexOf("."), extension = dot >= 0 ? extensions[base.slice(dot + 1).toLowerCase()] : undefined;
    if (!extension && base === match[0]) continue;
    const stem = extension ? base.slice(0, dot) : base;
    const suffix = base.slice(dot + 1);
    const spokenExtension = extension && rules.some(rule => new RegExp(rule.pattern.source, rule.pattern.flags.replace(/[gy]/g, "")).test(suffix))
      ? projectSpeakableText(suffix, rules, engine, false).speechText : extension;
    const spoken = projectSpeakableText(stem, rules, engine, false).speechText + (spokenExtension ? ` dot ${spokenExtension}` : "");
    applyEdits(pieces, pieces.map(p => p.text).join(""), [{start: left, end: right, text: spoken}], true);
  }
  {
    const input = pieces.map(p => p.text).join("");
    let offset = 0;
    const insertions = pieces.flatMap(piece => {
      const start = offset; offset += piece.text.length;
      return piece.start === piece.end && piece.protected ? [start] : [];
    });
    const urls = Array.from(input.matchAll(/(?:https?:\/\/|www\.)[^\s<>\])`]+/g)).map(m => {
      // A generated completion is a boundary, while commas in a source URL
      // remain part of that URL's single display/timing replacement.
      const end = Math.min(m.index + m[0].length, insertions.find(at => at > m.index) ?? input.length);
      const raw = input.slice(m.index, end), trailing = raw.match(/[.,!?;:]+$/)?.[0] ?? "";
      return {start: m.index, end, text: url(raw.slice(0, raw.length - trailing.length), [], engine) + trailing};
    });
    applyEdits(pieces, input, urls, true, true);
  }
  edit(/\bHTTP\/(\d+)\b/gi, m => `H T T P ${number(m[1])}`, true, true);
  const paths = engine === "clone"
    ? /(?<![A-Za-z0-9\u0080-\uffff_])(?:[A-Za-z]:[\\/]|\.{0,2}[\\/]|[\p{L}\p{M}\p{N}_.-]+[\\/])[\p{L}\p{M}\p{N}_./\\-]+/gu
    : /(?<![A-Za-z0-9\u0080-\uffff_])(?:[A-Za-z]:\\|\.{0,2}\/|[\w.-]+\/)[\w./\\-]+/gu;
  edit(paths, m => {
    const raw = m[0].replace(/[.,;:!?]+$/, "");
    const spoken = engine === "clone" || /^\d+\//.test(raw) ? clonePath(raw) : filename(raw, engine);
    return spoken + (m[0].match(/[.,;:!?]+$/)?.[0] ?? "");
  }, true, true);
  // Extension components require dots so letter runs have only one partition.
  edit(/(?<![A-Za-z0-9\u0080-\uffff_.])(?:v|V|\^|~)?\d+(?:\.\d+)+(?:-(?:rc|alpha|beta)(?:\.\d+)?)?(?![A-Za-z0-9\u0080-\uffff_])/gu, m => {
    if (hebrewLine(m)) return m[0];
    const before = m.input.slice(Math.max(0, m.index - 40), m.index);
    if (/[$€£¥₪]\s*$/.test(before) || (!/^[vV^~]/.test(m[0]) && !/(?:\b(?:version|release|semver)\s+|[<>]=?\s*)$/i.test(before))) return undefined;
    let raw = m[0], prefix = "";
    if (/^[vV^~]/.test(raw)) { prefix = /^[vV]/.test(raw) ? "version " : raw[0] === "^" ? "caret " : "tilde "; raw = raw.slice(1); }
    const [core, suffix] = raw.split("-");
    return prefix + core.split(".").map(number).join(" point ") + (suffix ? " " + suffix.replace(/^rc/, "release candidate").split(".").map(p => /^\d+$/.test(p) ? number(p) : p).join(" ") : "");
  }, true, true);
  edit(/(?<![\p{L}\p{N}_./])(?:-?\d+(?:,\d{3})*\.\d+|-\d+(?:,\d{3})*)(?![\p{L}\p{N}_/]|\.[\p{L}\p{N}])/gu, m => {
    if (hebrewLine(m)) return m[0];
    const before = m.input[m.index - 1] ?? "";
    if (m[0].startsWith("-") && before && !/[\s(]/.test(before)) return m[0];
    // A comma joining decimals is prose; a malformed grouped integer is not.
    if (before === "," && /(?:^|[^\p{L}\p{N}_.])\d+(?:,\d+)*,$/u.test(m.input.slice(0, m.index))) return m[0];
    return (before === "," && /\d+\.\d+,$/.test(m.input.slice(0, m.index)) ? " " : "") + decimal(m[0]);
  }, true, true);
  edit(/\b0x[0-9a-f]+\b|\b(?=[0-9a-f]{7,40}\b)(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/gi, m => {
    const hex = /^0x/i.test(m[0]);
    const chars = hex ? m[0].slice(2) : m[0].slice(0, 7);
    const letters: Record<string, string> = {a: "ay", b: "bee", c: "see", d: "dee", e: "ee", f: "eff"};
    return (hex ? "zero X " : m[0].length === 40 ? "commit " : "") + [...chars.toLowerCase()].map(c => letters[c] ?? number(c)).join(" ");
  }, true, true);
  edit(/(?<![A-Za-z0-9\u0080-\uffff_])(?:[\w-]+\.[a-zA-Z][\w]*(?:\.[a-zA-Z][\w]*)*\.?|\.[a-zA-Z]+(?:\.[a-zA-Z]+)*)(?![A-Za-z0-9\u0080-\uffff_])/gu, m => {
    const raw = m[0].replace(/\.$/, "");
    return filename(raw, engine) + (m[0].endsWith(".") ? "." : "");
  }, true, true);
  edit(/(?<![A-Za-z0-9\u0080-\uffff_])--?[A-Za-z][\w-]*/gu, m => (m[0].startsWith("--") ? "dash dash " : "dash ") + identifier(m[0].replace(/^-+/, ""), false, engine), true, true);
  edit(/[A-Za-z0-9\u0590-\u05ff_]+(?:[.-][A-Za-z0-9\u0590-\u05ff_]+)*/gu, m => identifier(m[0], false, engine), true, true);
  edit(/>=|<=|!==|!=|===|==|=>|->|&&|\|\||\||=/g, m => " " + ({">=": "greater than or equal to", "<=": "less than or equal to", "!==": "not equal", "!=": "not equal", "===": "triple equals", "==": "equals", "=>": "arrow", "->": "arrow", "&&": "and", "||": "or", "|": "pipe", "=": "equals"}[m[0]]) + " ", false, true);
  if (engine === "clone") {
    // Even partial code or dictionary output must not send these symbols to Qwen.
    edit(/\[\s*\]|\{\s*\}/g, m => m[0][0] === "[" ? " an empty list " : " an empty object ");
    edit(/[{}\[\]]/g, m => " " + ({"{": "open brace", "}": "close brace", "[": "open bracket", "]": "close bracket"}[m[0]]) + " ");
    edit(/["“”]/g, m => /[\p{L}\p{N}]/u.test(m.input[m.index - 1] ?? "") && /[\p{L}\p{N}]/u.test(m.input[m.index + 1] ?? "") ? " " : "");
  }
  edit(/\s+/g, " ", false, false, false);
  edit(/^ | $/g, "", false, false, false);
  let speech = 0;
  const ranges: ProjectionRange[] = pieces.map(p => {
    const start = speech; speech += p.text.length;
    return { source: {start: p.start, end: p.end}, display: {start: p.start, end: p.end}, speech: {start, end: speech},
      kind: p.start === p.end ? "insertion" : !p.text ? "omission" : displayText.slice(p.start, p.end) === p.text ? "identity" : "replacement" };
  });
  return {displayText, speechText: pieces.map(p => p.text).join(""), ranges};
}
