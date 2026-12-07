import { expect, spyOn, test } from "bun:test";
import { projectSpeakableText } from "../speakable-text";
import { proseSlashMatches } from "../tts/display-tokens";

// Adapted R01 corpus: full clone paths, bounded URLs, complete hex literals,
// unchanged prose numbers, and ordered table cells (no invented/repeated headers).
const corpus: [string, string][] = [
  ["INCIDENT-INVENTORY.md", "incident inventory dot M D"],
  ["Export the audio as MP3 or WAV.", "Export the audio as M P three or wave."],
  ["/Users/dev/app/qwen3_tts/qwen3_tts.py", "slash Users slash dev slash app slash qwen three T T S slash qwen three T T S dot P Y"],
  ["./src/components/TeleprompterView.tsx", "dot slash src slash components slash teleprompter view dot T S X"],
  ["../config/settings.yaml", "dot dot slash config slash settings dot yammel"],
  [".env.local and .gitignore", "dot E N V dot local and dot git ignore"],
  ["mlx-community/Qwen3-TTS-12Hz-0.6B-Base-bf16", "M L X community slash qwen three T T S twelve hertz zero point six B base B F sixteen"],
  ["VOICE-CLONE-PROMPT-CACHE", "voice clone prompt cache"],
  ["PYTORCH_ENABLE_MPS_FALLBACK=1", "pytorch enable M P S fallback equals 1"],
  ["generate_custom_voice(ref_audio, ref_text)", "generate custom voice(ref audio, ref text)"],
  ["parseHTMLAndJSONResponse", "parse H T M L and JSON response"],
  ["Qwen3TTSForConditionalGeneration", "qwen three T T S for conditional generation"],
  ["mlx-audio-io and magic-string", "M L X audio I O and magic string"],
  ["v2.2.43", "version two point two point forty-three"],
  ["^0.5.1-rc.2", "caret zero point five point one release candidate two"],
  ["python>=3.10 and mlx>=0.32.0", "python greater than or equal to three point ten and M L X greater than or equal to zero point thirty-two point zero"],
  ["Fixed in commit d0e50f5 and 910c47c.", "Fixed in commit dee zero ee five zero eff five and nine one zero see four seven see."],
  ["cdcff72e9765342b84a5e4b5d98ca5cb050a5500", "commit see dee see eff eff seven two"],
  ["Address 0x7fff5fbff8c0 sampled token 1995.", "Address zero X seven eff eff eff five eff bee eff eff eight see zero sampled token 1995."],
  ["Encode H264 video with AAC or FLAC in UTF8.", "Encode H two sixty-four video with A A C or flack in U T F eight."],
  ["Compare fp32, bf16, int8, and Q4_K_M weights.", "Compare F P thirty-two, B F sixteen, int eight, and Q four K M weights."],
  ["https://github.com/Blaizzy/mlx-audio/issues/910", "link to github dot com"],
  ["POST http://localhost:8880/v1/audio/speech", "POST localhost port eight eight eight zero slash version one slash audio slash speech"],
  ["uv tool install --force mlx-audio --prerelease=allow", "U V tool install dash dash force M L X audio dash dash prerelease equals allow"],
  ["Check if `repetition_penalty >= 1.5` in _generate_icl.", "Check if repetition_penalty >= 1.5 in generate I C L."],
  ["```python\nmodel = load_model(\"Qwen3\")\n```", "code block"],
  ["| Model | Latency |\n|---|---|\n| Qwen3 | 97ms |", "Model, Latency. qwen three, ninety-seven milliseconds."],
  ["- Install espeak-ng\n- Run KPipeline", "Install espeak N G. Run K pipeline."],
  ["Send a REST API payload via gRPC to AWS S3.", "Send a rest A P I payload via G R P C to A W S S three."],
  ["Compiled for macOS 14 arm64 on M4 Max GPU.", "Compiled for mac O S 14 arm sixty-four on M four Max G P U."],
  ["שגיאה בקובץ INCIDENT-INVENTORY.md בגרסה v2.2.43", "שגיאה בקובץ INCIDENT-INVENTORY.md בגרסה v2.2.43"],
  ["הרץ את הפקודה --join_audio כדי לשמור קובץ MP3", "הרץ את הפקודה --join_audio כדי לשמור קובץ MP3"],
];
for (const [display, speech] of corpus) test(display, () => {
  const result = projectSpeakableText(display);
  expect(result.displayText).toBe(display);
  expect(result.speechText).toBe(speech);
});

for (const engine of ["edge", "clone"] as const) {
  for (const [display, edge, clone] of [
    ["Completed: [x] done", "Completed: [x] done", "Completed: open bracket x close bracket done"],
    ["Array: [x] index", "Array: [x] index", "Array: open bracket x close bracket index"],
    ["ratio 1: [x]", "ratio 1: [x]", "ratio 1: open bracket x close bracket"],
    ["ratio 1:[x]", "ratio 1:[x]", "ratio 1: open bracket x close bracket"],
    ["Array: [X] index", "Array: [X] index", "Array: open bracket X close bracket index"],
    ["מערך: [x] אינדקס", "מערך: [x] אינדקס", "מערך: open bracket x close bracket אינדקס"],
    ["(value: [x])", "(value: [x])", "(value: open bracket x close bracket )"],
    ["[ [x], y ]", "[ [x], y ]", "open bracket open bracket x close bracket , y close bracket"],
    ["[\n [x], y\n]", "[ [x], y ]", "open bracket open bracket x close bracket , y close bracket"],
    ["[\n - [x] value\n]", "[ [x] value. ]", "open bracket open bracket x close bracket value. close bracket"],
    ["{\n 1. [x] value\n}", "{ one. [x] value. }", "open brace one. open bracket x close bracket value. close brace"],
    ["{key: [x]}", "{key: [x]}", "open brace key: open bracket x close bracket close brace"],
    ["`alpha\n- [x] beta\ngamma`", "alpha [x] beta. gamma", "alpha open bracket x close bracket beta. gamma"],
    ["``alpha\n1. [x] beta\ngamma``", "alpha one. [x] beta. gamma", "alpha one. open bracket x close bracket beta. gamma"],
    ["``alpha`\n- [x] beta\ngamma``", "alpha [x] beta. gamma", "alpha open bracket x close bracket beta. gamma"],
    ["`alpha``\n- [X] beta\ngamma`", "alpha [X] beta. gamma", "alpha open bracket X close bracket beta. gamma"],
    ["```alpha\n[x] beta\ngamma```", "alpha [x] beta gamma", "alpha open bracket x close bracket beta gamma"],
    ["`alpha\r\n  + [x] beta\r\ngamma`", "alpha [x] beta. gamma", "alpha open bracket x close bracket beta. gamma"],
    ["\\\\`alpha\n- [x] beta\ngamma`", "\\\\alpha [x] beta. gamma", "alpha open bracket x close bracket beta. gamma"],
    ["\\``alpha\n- [x] beta\ngamma`", "\\alpha [x] beta. gamma", "alpha open bracket x close bracket beta. gamma"],
    ["Use `[x]` here.", "Use [x] here.", "Use open bracket x close bracket here."],
    ['The token "[x]" stays.', 'The token "[x]" stays.', "The token open bracket x close bracket stays."],
    ['The literal "prefix [x] suffix" stays.', 'The literal "prefix [x] suffix" stays.', "The literal prefix open bracket x close bracket suffix stays."],
    ['The token " [x] " stays.', 'The token " [x] " stays.', "The token open bracket x close bracket stays."],
    ["Use [x] to close", "Use [x] to close", "Use open bracket x close bracket to close"],
    ["Use [ ] inside a sentence", "Use [ ] inside a sentence", "Use an empty list inside a sentence"],
    ['The gardener said "[ ] x" here', 'The gardener said "[ ] x" here', "The gardener said an empty list x here"],
    ["Before [ ] unchecked [x] checked [X] checked after", "Before [ ] unchecked [x] checked [X] checked after", "Before an empty list unchecked open bracket x close bracket checked open bracket X close bracket checked after"],
    ["Done [x]. Next", "Done [x]. Next", "Done open bracket x close bracket . Next"],
    ["Ready [X]!", "Ready [X]!", "Ready open bracket X close bracket !"],
    ["Pending [ ];", "Pending [ ];", "Pending an empty list;"],
    ["Done [x])", "Done [x])", "Done open bracket x close bracket )"],
    ['Task lists: "1. [ ] x" is no longer spoken "one. an empty list x".', 'Task lists: "1. [ ] x" is no longer spoken "one. an empty list x".', "Task lists: 1. an empty list x is no longer spoken one. an empty list x."],
  ]) test(`${engine} preserves literal checkbox content: ${display}`, () => {
    const result = projectSpeakableText(display, [], engine);
    expect(result.displayText).toBe(display);
    expect(result.speechText).toBe(engine === "clone" ? clone : edge);
    for (const marker of display.matchAll(/\[[ xX]\]/g)) {
      const content = marker.index + 1;
      const range = result.ranges.find(range => range.source.start <= content && range.source.end > content);
      expect(range).toBeDefined();
      expect(range?.kind).not.toBe("omission");
    }
    let source = 0, speech = 0;
    for (const range of result.ranges) {
      expect(range.source.start).toBe(source); expect(range.speech.start).toBe(speech);
      expect(range.display).toEqual(range.source);
      if (range.kind === "identity") expect(display.slice(range.source.start, range.source.end))
        .toBe(result.speechText.slice(range.speech.start, range.speech.end));
      source = range.source.end; speech = range.speech.end;
    }
    expect(source).toBe(display.length); expect(speech).toBe(result.speechText.length);
  });
  for (const marker of ["[ ]", "[x]", "[X]"]) for (const punctuation of [".", ",", ";", ":", "!", "?", ")"]) {
    test(`${engine} silences task ${marker} before ${punctuation} and keeps source ranges`, () => {
      const display = `- ${marker}${punctuation} then go`;
      const result = projectSpeakableText(display, [], engine);
      expect(result.displayText).toBe(display);
      expect(result.speechText).toBe(`${punctuation} then go${marker === "[ ]" ? "." : ", done."}`);
      const omitted = result.ranges.filter(range => range.source.start < 2 + marker.length && range.source.end > 2);
      expect(omitted.length).toBeGreaterThan(0);
      expect(omitted.every(range => range.kind === "omission")).toBe(true);
      const punctuationRange = result.ranges.find(range => range.source.start <= 2 + marker.length && range.source.end > 2 + marker.length)!;
      expect(punctuationRange.kind).toBe("identity");
      expect(result.speechText[punctuationRange.speech.start + 2 + marker.length - punctuationRange.source.start]).toBe(punctuation);
      let source = 0, speech = 0;
      for (const range of result.ranges) {
        expect(range.source.start).toBe(source); expect(range.speech.start).toBe(speech);
        expect(range.display).toEqual(range.source);
        source = range.source.end; speech = range.speech.end;
      }
      expect(source).toBe(display.length); expect(speech).toBe(result.speechText.length);
    });
  }
  const checkboxes: [string, string][] = [
    ["1. [ ] Buy milk", "one. Buy milk."],
    ["- [x] Done", "Done, done."],
    ["2. [X] Call Dana", "two. Call Dana, done."],
    ["1. [ ]Buy milk", "one. Buy milk."],
    ["[ ]\n[x]\n[X]", ""],
    ["[x] Done", "Done"],
    ["  [ ] Pending", "Pending"],
    ["  + [X] Done", "Done, done."],
    ["* [ ] Pending", "Pending."],
    ["3) [x] Done", "three. Done, done."],
    ["- [x];", ";."],
  ];
  for (const [display, speech] of checkboxes) test(`${engine} silences task-list checkbox tokens: ${display}`, () => {
    const result = projectSpeakableText(display, [], engine);
    expect(result.displayText).toBe(display);
    expect(result.speechText).toBe(speech);
    for (const marker of display.matchAll(/\[[ xX]\]/g)) {
      const ranges = result.ranges.filter(range => range.source.start < marker.index + marker[0].length && range.source.end > marker.index);
      expect(ranges.length).toBeGreaterThan(0);
      expect(ranges.every(range => range.kind === "omission")).toBe(true);
    }
  });
  for (const display of [
    "`alpha\n- [x] done",
    "``alpha\n- [x] done\ngamma`",
    "\\`alpha\n- [x] done\ngamma`",
    "`alpha\\`\n- [x] done",
    "`[alpha`\n- [x] done",
    "``{alpha``\n- [x] done",
  ]) test(`${engine} leaves real tasks outside code spans silent: ${display}`, () => {
    const result = projectSpeakableText(display, [], engine);
    const marker = display.indexOf("[x]");
    const content = result.ranges.find(range => range.source.start <= marker + 1 && range.source.end > marker + 1);
    expect(content?.kind).toBe("omission");
    expect(result.speechText).not.toContain("[x]");
    expect(result.speechText).not.toContain("open bracket x close bracket");
  });
  test(`${engine} preserves code literals while silencing later real task items`, () => {
    const display = "``alpha\n- [x] beta\ngamma``\n1. [X] done";
    const result = projectSpeakableText(display, [], engine);
    expect(result.speechText).toBe(engine === "clone"
      ? "alpha open bracket x close bracket beta. gamma one. done, done."
      : "alpha [x] beta. gamma one. done, done.");
    for (const [marker, kind] of [["[x]", "identity"], ["[X]", "omission"]]) {
      const content = display.indexOf(marker) + 1;
      const range = result.ranges.find(range => range.source.start <= content && range.source.end > content);
      expect(range?.kind).toBe(kind);
    }
  });
  test(`${engine} silences only the leading task marker on a line`, () => {
    const display = "[ ]\n[x]\t[X]";
    const result = projectSpeakableText(display, [], engine);
    expect(result.speechText).toBe(engine === "clone" ? "open bracket X close bracket" : "[X]");
    const content = display.lastIndexOf("[X]") + 1;
    expect(result.ranges.find(range => range.source.start <= content && range.source.end > content)?.kind)
      .not.toBe("omission");
  });
  for (const [display, clone, edge] of [
    ["`[ ]`", "an empty list", "[ ]"],
    ["const a = []", "const a equals an empty list", "const a equals []"],
    ["const a = [ ];", "const a equals an empty list;", "const a equals [ ];"],
    ["x = [x], y", "x equals open bracket x close bracket , y", "x equals [x], y"],
    ["return [ ];", "return an empty list;", "return [ ];"],
    ["arr[x];", "arr open bracket x close bracket ;", "arr[x];"],
    ["x + [x];", "x + open bracket x close bracket ;", "x + [x];"],
    ["foo[] arr[ ]", "foo an empty list arr an empty list", "foo[] arr[ ]"],
    ["arr[x] arr[X]", "arr open bracket x close bracket arr open bracket X close bracket", "arr[x] arr[X]"],
    ["[x](https://example.com)", "x", "x"],
  ]) test(`${engine} preserves code brackets and link labels: ${display}`, () => {
    expect(projectSpeakableText(display, [], engine).speechText).toBe(engine === "clone" ? clone : edge);
  });
}

test("ranges partition original and spoken UTF-16, including repeated words and emoji", () => {
  for (const display of [...corpus.map(([text]) => text), "🙂 MP3 MP3 שלום", "", " \r\n ", "שלוםMP3 עולם_חדש"]) {
    for (const engine of ["edge", "clone"] as const) {
    const result = projectSpeakableText(display, [], engine);
    let source = 0, speech = 0;
    for (const range of result.ranges) {
      expect(range.source.start).toBe(source);
      expect(range.speech.start).toBe(speech);
      expect(range.display).toEqual(range.source);
      if (range.kind === "identity") expect(display.slice(range.display.start, range.display.end))
        .toBe(result.speechText.slice(range.speech.start, range.speech.end));
      source = range.source.end; speech = range.speech.end;
    }
    expect(source).toBe(display.length); expect(speech).toBe(result.speechText.length);
    }
  }
  expect(projectSpeakableText("שלוםMP3 עולם_חדש").speechText).toBe("שלוםMP3 עולם_חדש");
});

test("Hebrew lines retain digits without English number words", () => {
  const text = "Hello, don't cut 3.14 or -5. שָׁלוֹם 123!";
  expect(projectSpeakableText(text).speechText).toBe(text);
});

for (const text of ["Is that OK with you?", "The meeting is at 3 PM tomorrow.", "US AM PM ID TV UK CEO ABC XYZ", "Meet on 2026.10.15 please.", "2026-10-15, 15.10.2026, 10/15/2026 and 1/2", "At 3:50PM or 10:30 AM or 10AM."]) test(`prose passthrough: ${text}`, () => {
  for (const engine of ["edge", "clone"] as const) expect(projectSpeakableText(text, [], engine).speechText).toBe(text);
});
test("only explicit versions expand; Edge leaves initialisms for its frontend", () => {
  expect(projectSpeakableText("version 2.2.43, release 3.10, >=3.10 and v2.2.43").speechText).toBe("version two point two point forty-three, release three point ten, greater than or equal to three point ten and version two point two point forty-three");
  expect(projectSpeakableText("MP3 S3 API XYZ OK", [], "edge").speechText).toBe("MP3 S3 API XYZ OK");
  expect(projectSpeakableText("MP3 S3 API XYZ OK", [], "clone").speechText).toBe("M P three S three A P I XYZ OK");
});

test("sticky replacement preserves a nonzero match offset on Bun 1.3.9", () => {
  // Bun 1.3.9 String.replace ignores sticky lastIndex; RegExp @@replace honors it.
  const input = "Read API.";
  const sticky = /API/y;
  sticky.lastIndex = 5;
  expect(sticky[Symbol.replace](input, "custom")).toBe("Read custom.");
  for (const engine of ["edge", "clone"] as const) {
    expect(projectSpeakableText(input, [{pattern: /API/g, replacement: "custom"}], engine).speechText)
      .toBe("Read custom.");
  }
});

test("a dictionary rule for a whole slash compound wins over the prose slash split", () => {
  const rules = [{pattern: /read\/write/g, replacement: "custom"}];
  for (const engine of ["edge", "clone"] as const) {
    expect(projectSpeakableText("read/write", rules, engine).speechText).toBe("custom");
    expect(projectSpeakableText("Use read/write mode, not client/server.", rules, engine).speechText)
      .toBe("Use custom mode, not client slash server.");
  }
});

test("a rule on one half of a prose slash compound keeps every word, in order", () => {
  const read = {pattern: /\bread\b/gi, replacement: "reed"}, write = {pattern: /\bwrite\b/gi, replacement: "right"};
  const cases: [typeof read[], string][] = [
    [[read], "Use reed slash write mode, not client slash server."],
    [[write], "Use read slash right mode, not client slash server."],
    [[read, write], "Use reed slash right mode, not client slash server."],
  ];
  for (const engine of ["edge", "clone"] as const) for (const [rules, spoken] of cases) {
    expect(projectSpeakableText("Use read/write mode, not client/server.", rules, engine).speechText).toBe(spoken);
  }
});

test("a whole-compound rule reserves its slash only when it applies in rule order", () => {
  // Rule shapes from pronunciation.ts: whole word, case-insensitive.
  const read = {pattern: /\bread\b/gi, replacement: "reed"};
  const compound = {pattern: /\bread\/write\b/gi, replacement: "custom"};
  for (const engine of ["edge", "clone"] as const) {
    expect(projectSpeakableText("Use read/write mode.", [read, compound], engine).speechText).toBe("Use reed slash write mode.");
    expect(projectSpeakableText("Use read/write mode.", [compound, read], engine).speechText).toBe("Use custom mode.");
    expect(projectSpeakableText("Use read/write mode.", [compound, {pattern: /\bcustom\b/gi, replacement: "chosen"}], engine).speechText)
      .toBe("Use chosen mode.");
    // Emphasis merges the sentence into one span; a part rule there still leaves the slash spoken.
    expect(projectSpeakableText("*Use read/write now*", [read, compound], engine).speechText).toBe("Use reed slash write now");
    expect(projectSpeakableText("*Use read/write now*", [compound, read], engine).speechText).toBe("Use custom now");
  }
});

test("dictionary rules win, including phrases and chained replacements", () => {
  const rules = [{pattern: /\bMP3 audio\b/gi, replacement: "custom voice"},
    {pattern: /\bcustom\b/gi, replacement: "Chosen"}, {pattern: /\bAPI\b/g, replacement: "ay pee eye"}];
  expect(projectSpeakableText("MP3 audio and API", rules).speechText).toBe("Chosen voice and ay pee eye");
  const fileRules = [{pattern: /\bTypeScript\b/gi, replacement: "Type Script"}];
  expect(projectSpeakableText("/app/src/TypeScript.ts TypeScript.md", fileRules).speechText).toBe("slash app slash src slash Type Script dot T S Type Script dot M D");
  expect(projectSpeakableText("TypeScript.ts", [{pattern: /\bTypeScript\.ts\b/g, replacement: "custom file"}]).speechText).toBe("custom file");
  expect(projectSpeakableText("https://github.com/API", [{pattern: /\bgithub\b/gi, replacement: "git hub"}, {pattern: /\bAPI\b/g, replacement: "custom"}]).speechText).toBe("git hub dot com slash custom");
});

test("bounded URLs, Windows basenames, Base64, and markdown link labels", () => {
  expect(projectSpeakableText("[API](https://example.com/a) https://example.com/a?q=secret").speechText)
    .toBe("A P I link to example dot com");
  expect(projectSpeakableText("C:\\app\\foo_bar.ts Base64").speechText).toBe("C: slash app slash foo bar dot T S base sixty-four");
});

test("table syntax is distinct from code operators and preserves empty cells", () => {
  expect(projectSpeakableText("`a || b` and `a | b`").speechText).toBe("a or b and a pipe b");
  expect(projectSpeakableText("Name | Value\n--- | ---\nMP3 |\n| S3").speechText).toBe("Name, Value. M P three. S three.");
  expect(projectSpeakableText("| A | B | C |\n|---|---|---|\n| MP3 | | S3 |").speechText).toBe("A, B, C. M P three, , S three.");
});

test("does not verbalize filename prose, split Hebrew-adjacent digits, or corrupt link punctuation", () => {
  expect(projectSpeakableText("e.g. this is _important_ and HTTP/2").speechText).toBe("e.g. this is important and H T T P two");
  expect(projectSpeakableText("שָׁלוֹםMP3 גרסה2.2.43").speechText).toBe("שָׁלוֹםMP3 גרסה2.2.43");
});

test("range partitions survive combined edits and ordered YAML replacements", () => {
  let seed = 7;
  const random = (n: number) => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed % n; };
  const tokens = ["MP3", "API", "🙂", "שלוםMP3", "$3.50USD", "10:30AM", "2026-10-15", "1/2", "\r\n", "--flag_name", "`", "|", "- ", "TypeScript.ts", "v2.2.43", "/a/TypeScript.ts", "https://github.com/API"];
  for (let sample = 0; sample < 100; sample++) {
    const source = Array.from({length: 10}, () => tokens[random(tokens.length)]).join(" ");
    for (const engine of ["edge", "clone"] as const) {
    const result = projectSpeakableText(source, [{pattern: /\bAPI\b/g, replacement: "custom API"}, {pattern: /\bcustom\b/g, replacement: "chosen"}, {pattern: /\bTypeScript\b/g, replacement: "Type Script"}], engine);
    let original = 0, spoken = 0;
    for (const span of result.ranges) {
      expect(span.source.start).toBe(original); expect(span.speech.start).toBe(spoken);
      expect(span.source.end).toBeGreaterThanOrEqual(original); expect(span.speech.end).toBeGreaterThanOrEqual(spoken);
      original = span.source.end; spoken = span.speech.end;
    }
    expect(original).toBe(source.length); expect(spoken).toBe(result.speechText.length);
    }
  }
});

test("filename near-misses beside Hebrew stay below 50 ms in-process", () => {
  // The bounded 24-A case fails first on the old regex before larger cases run.
  for (const length of [24, 40, 1994]) for (const engine of ["edge", "clone"] as const) {
    const input = "file." + "A".repeat(length) + "א";
    const start = performance.now();
    const result = projectSpeakableText(input, [], engine);
    expect(performance.now() - start).toBeLessThan(50);
    expect(result.speechText).toBe(input);
  }
});

const spanSource = (await Bun.file(new URL("../tts/inline-code-spans.ts", import.meta.url)).text())
  .replace("export function inlineCodeSpanEnds", "function inlineCodeSpanEnds");
const projectionSource = (await Bun.file(new URL("../speakable-text.ts", import.meta.url)).text())
  .replace('import { inlineCodeSpanEnds } from "./tts/inline-code-spans";', spanSource);

function measureProjection(source = projectionSource) {
  const work = { pieceVisits: 0 };
  const loop = "for (let i = 0; i < pieces.length; i++) {";
  expect(source.split(loop)).toHaveLength(2);
  const instrumented = source.replace(loop, loop + " work.pieceVisits++;")
    .replace('import { proseSlashMatches } from "./tts/display-tokens";', "")
    .replace("export function containsSpokenForm", "function containsSpokenForm")
    .replace("export function projectSpeakableText", "function projectSpeakableText");
  const code = new Bun.Transpiler({ loader: "ts" }).transformSync(instrumented);
  const project: typeof projectSpeakableText = new Function("proseSlashMatches", "work",
    code + "\nreturn projectSpeakableText;")(proseSlashMatches, work);
  return (input: string, engine: "edge" | "clone") => {
    work.pieceVisits = 0;
    const exec = spyOn(RegExp.prototype, "exec");
    const lookup = spyOn(Map.prototype, "get");
    try {
      const result = project(input, [], engine);
      const regexMapOperations = exec.mock.calls.length + lookup.mock.calls.length;
      return { result, pieceVisits: work.pieceVisits, regexMapOperations,
        operations: work.pieceVisits + regexMapOperations };
    } finally {
      exec.mockRestore();
      lookup.mockRestore();
    }
  };
}

function hasSubquadraticGrowth(counts: number[]): boolean {
  return counts.every((count, i) => count > 0 && (i === 0 || count < counts[i - 1] * 3));
}

test("projection gate rejects pre-existing quadratic piece visits on checkbox lines", () => {
  const measure = measureProjection();
  for (const engine of ["edge", "clone"] as const) {
    const measurements = [100, 200, 400].map(repetitions => {
      const input = "[x] done\n".repeat(repetitions);
      const measured = measure(input, engine);
      expect(measured.result).toEqual(projectSpeakableText(input, [], engine));
      expect(measured.pieceVisits).toBeGreaterThan(0);
      return measured;
    });
    expect(hasSubquadraticGrowth(measurements.map(m => m.regexMapOperations))).toBe(true);
    expect(hasSubquadraticGrowth(measurements.map(m => m.pieceVisits))).toBe(false);
    expect(hasSubquadraticGrowth(measurements.map(m => m.operations))).toBe(false);
  }
});

function measureSpanScanner(quadratic = false) {
  const work = { steps: 0 };
  let instrumented = projectionSource;
  for (const loop of [
    "for (let i = runs.length - 1; i >= 0; i--) {",
    "for (let i = 0; i < runs.length; i++) {",
  ]) {
    expect(instrumented.split(loop)).toHaveLength(2);
    instrumented = instrumented.replace(loop, loop + " work.steps++;");
  }
  expect(instrumented.split("at--) backslashes++;")).toHaveLength(2);
  instrumented = instrumented.replace("at--) backslashes++;", "at--) { work.steps++; backslashes++; }");
  if (quadratic) {
    instrumented = instrumented.replace("work.steps++;", "work.steps++; for (const run of runs) { work.steps++; }");
  }
  instrumented = instrumented.replace('import { proseSlashMatches } from "./tts/display-tokens";', "")
    .replace("export function containsSpokenForm", "function containsSpokenForm")
    .replace("export function projectSpeakableText", "function projectSpeakableText");
  const code = new Bun.Transpiler({ loader: "ts" }).transformSync(instrumented);
  const scan: (input: string) => Map<number, number> = new Function("proseSlashMatches", "work",
    code + "\nreturn inlineCodeSpanEnds;")(proseSlashMatches, work);
  return (input: string) => {
    work.steps = 0;
    const ends = scan(input);
    return { ends, steps: work.steps };
  };
}

test("backtick span scanner visits grow linearly, including escaped and unmatched runs", () => {
  const scan = measureSpanScanner();
  const baselines = [
    "``alpha`\n- [x] beta\ngamma`` ".repeat(40),
    "\\\\\\`alpha ``beta``` gamma\n".repeat(40),
    Array.from({ length: 40 }, (_, i) => "`".repeat(i + 1) + " alpha\n").join(""),
  ];
  for (const baseline of baselines) {
    const counts = [1, 2, 4].map(repetitions => scan(baseline.repeat(repetitions)).steps);
    expect(hasSubquadraticGrowth(counts)).toBe(true);
  }
  expect([...scan("`alpha\n- [x] beta\ngamma`").ends]).toEqual([[0, 24]]);
});

test("span work gate rejects an intentionally quadratic scanner with unchanged spans", () => {
  const scan = measureSpanScanner();
  const quadratic = measureSpanScanner(true);
  const counts = [100, 200, 400].map(repetitions => {
    const input = "`alpha\n- [x] beta\ngamma` ".repeat(repetitions);
    const measured = quadratic(input);
    expect(measured.ends).toEqual(scan(input).ends);
    return measured.steps;
  });
  expect(hasSubquadraticGrowth(counts)).toBe(false);
});
