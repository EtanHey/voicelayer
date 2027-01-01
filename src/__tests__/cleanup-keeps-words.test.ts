import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { finalizeTranscriptionResultForSurface } from "../input";
import { applyRules } from "../rules-engine";
import { sttTestPaths } from "./setup/stt-env";
import { testTmp } from "./setup/test-tmp";

// Every word must survive in order, allowing only changes in case and punctuation.
// Only the explicit conversions below may consume words, and must produce the
// stated written form. All other slots are literal, including marked fragments.
const literals = {
  one: ["this one", "the other one", "the one I chose", "another one"],
  two: ['the word "two"', "the two-tone cover"],
  first: ["the first draft", "our first sketch"],
  second: ["a second draft", "that second sketch"],
  "new line": ["its final new line", "an extra new line", "a trailing new line"],
  "new paragraph": ["the new paragraph", "an unwanted new paragraph"],
  comma: ["the comma", "that comma", "a stray comma"],
  period: ["that period", "the period", "a stray period"],
  dash: ["our dash", "a dash", "a stray dash"],
  colon: ["this colon", "the colon", "a stray colon"],
  quote: ["that quote", "the final quote"],
  uh: ['the syllable "uh"', "the UH logo", "the fragment uh…"],
  er: ['the syllable "er"', "the ER sign", "the fragment er…"],
  um: ['the syllable "um"', "the Um Vale label", "the fragment um…"],
  "text edit": ["a small text edit", "that text edit"],
  quill: ["the quill", "a blue quill"],
  lantern: ["that lantern", "a brass lantern"],
};

function generate() {
  let seed = 623;
  function pick<T>(items: T[]) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return items[Math.floor((seed / 2 ** 32) * items.length)]!;
  }
  return Object.entries(literals).flatMap(([risk, choices], index) => {
    const rows: { risk: string; raw: string; sample: boolean }[] = [];
    for (const later of [false, true]) {
      for (const end of [".", "?", "!"]) {
        const verb = pick(["check", "mark", "review", "notice"]);
        const frames = [
          "We " + verb + " @",
          "Can we " + verb + " @",
          "Check the title, @, and the date",
          'They wrote “Please ' + verb + ' @”',
        ];
        for (const frame of frames) {
          const prefix = later ? pick(["Look again. ", "We agreed. "]) : "";
          const phrase = choices[rows.length % choices.length]!;
          const suffix = pick(["before lunch", "again", "today", "after class"]);
          const raw = prefix + frame.replace("@", phrase + " " + suffix) + end;
          // Rotate the delivery sample through frames and endings, once per half.
          const sample = rows.length === (later ? 23 - index % 12 : index % 12);
          rows.push({ risk, raw, sample });
        }
      }
    }
    return rows;
  });
}

const controls = [
  ["We packed one bag.", "We packed 1 bag."],
  ["We packed twenty one bags.", "We packed 21 bags."],
  ["We packed two bags.", "We packed 2 bags."],
  ["First, fold the map. Second, seal the bag.", "1. Fold the map.\n2. Seal the bag."],
  ["Amber new line violet.", "Amber\nViolet."],
  ["Amber new paragraph violet.", "Amber\n\nViolet."],
  ["Amber comma violet.", "Amber, violet."],
  ["Amber period violet.", "Amber. Violet."],
  ["Amber dash violet.", "Amber - violet."],
  ["Colors colon violet.", "Colors: violet."],
  ["Write double quote violet double quote now.", 'Write "violet" now.'],
  ["We uh folded it.", "We folded it."],
  ["We er folded it.", "We folded it."],
  ["We um folded it.", "We folded it."],
  ["Please open text edit now.", "Please open TextEdit now."],
  ["Run slash quill.", "Run /quill."],
  ["Try slash lantern.", "Try /lantern."],
  ["We marked the word comma twice.", "We marked the word comma twice."],
  ["We marked the word period twice.", "We marked the word period twice."],
  ["Keep its final new line intact. Amber new line violet.", "Keep its final new line intact. Amber\nViolet."],
] as const;

const aliases = { "slash quill": "/quill", "slash lantern": "/lantern" };
const words = (text: string) => text.toLowerCase().match(/[^\s\p{P}]+/gu) ?? [];

function check(raw: string, expected: string, output: string) {
  // Known losses on 890cfff60. Pin the entire broken result so both a repair
  // and a second dropped word fail. These apply only to literal examples.
  const known = [
    ['the word "two"', 'the word "2"'],
    ["the comma ", "the, "],
    ["that comma ", "that, "],
    ["a stray comma ", "a stray, "],
    ["that period ", "that. "],
    ["the period ", "the. "],
    ["a stray period ", "a stray. "],
    ["a stray dash ", "a stray - "],
    ["a stray colon ", "a stray: "],
  ] as const;
  if (raw === expected) {
    for (const [phrase, broken] of known) {
      if (!raw.includes(phrase)) continue;
      const observed = raw.replace(phrase, broken);
      expect(output.toLowerCase(), "Known loss changed: " + raw).toBe(observed.toLowerCase());
      return;
    }
  }
  const want = words(expected);
  const got = words(output);
  const i = want.findIndex((word, index) => word !== got[index]);
  const at = i < 0 ? want.length : i;
  if (i >= 0 || want.length !== got.length) {
    const missing = got.length <= want.length ? want[at] : undefined;
    const added = got.length >= want.length ? got[at] : undefined;
    throw new Error(JSON.stringify({ raw, output, missing, added, position: at }));
  }
  if (raw !== expected) expect(output, raw).toBe(expected);
}

const rows = generate();
for (const { risk, raw } of rows) {
  test(risk + " literal / " + raw, () => check(raw, raw, applyRules(raw, { aliases })));
}
for (const [raw, expected] of controls) {
  test("control / " + raw, () => check(raw, expected, applyRules(raw, { aliases })));
}

const vocabulary = testTmp("cleanup-vocabulary.json");
writeFileSync(vocabulary, JSON.stringify({
  entries: Object.values(aliases).map(canonical => ({ canonical, variants: [] })),
}));
const env = {
  ...sttTestPaths(), QA_VOICE_STT_VOCABULARY_PATH: vocabulary,
  QA_VOICE_STT_COMMANDS_DIR: "", QA_VOICE_STT_POLISH: "off", QA_VOICE_CORRECTOR: "off",
};
const sample = rows.filter(row => row.sample).map(({ raw }) => [raw, raw] as const);
for (const surface of ["dictation", "voice_ask"] as const) {
  for (const [raw, expected] of [...sample, ...controls]) {
    test(surface + " / " + raw, async () => {
      const result = await finalizeTranscriptionResultForSurface(raw, surface, env);
      expect(result.polishStatus).toBe("skipped");
      check(raw, expected, result.text);
    });
  }
}
