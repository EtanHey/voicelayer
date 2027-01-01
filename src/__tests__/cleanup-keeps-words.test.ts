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
  two: ['the word "two"', "the two-tone cover", 'the words "one" and "two"', "the word 'seven'",
    'he said "two" twice', "the word two", "the words seven", "the word “three”"],
  first: ["the first draft", "our first sketch"],
  second: ["a second draft", "that second sketch"],
  "new line": ["its final new line", "an extra new line", "a trailing new line"],
  "new paragraph": ["the new paragraph", "an unwanted new paragraph"],
  comma: ["the comma", "that comma is wrong", "a stray comma", "a comma separated list",
    "a missing comma", "the last comma", "an extra comma", "a comma after", "another comma"],
  period: ["in that period", "the period", "a stray period", "that period was quiet",
    "a period of time", "the trial period", "a longer period", "the grace period is over",
    "this period was brief", "each period has ended", "a quiet period for us", "the reporting period matters",
    "the final period", "a very short period", "every period", "during this long period"],
  dash: ["our dash", "a dash", "a stray dash", "a missing dash", "the em dash", "a single dash"],
  colon: ["this colon", "the colon", "a stray colon", "a double colon"],
  quote: ["that quote", "the final quote"],
  uh: ['the syllable "uh"', "the UH logo", "the fragment uh…"],
  er: ['the syllable "er"', "the ER sign", "the fragment er…"],
  um: ['the syllable "um"', "the Um Vale label", "the fragment um…"],
  "text edit": ["a small text edit", "that text edit"],
  quill: ["the quill", "a blue quill"],
  lantern: ["that lantern", "a brass lantern"],
  symbol: ["a stray slash here", "an extra semicolon", "the semicolon is wrong", "the missing hyphen",
    "a leading underscore", "the trailing dot is blue", "a missing backslash there", "the final asterisk"],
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
  ["I want to do that period Then we stop.", "I want to do that. Then we stop."],
  ["I like that comma but not now.", "I like that, but not now."],
  ["Pick the number two now.", "Pick the number 2 now."],
  ["Check a missing um comma here.", "Check a missing comma here."],
  ["Check the um period again.", "Check the period again."],
  ["The, um, missing comma stays.", "The missing comma stays."],
  ["The, um, period ends.", "The period ends."],
  ["a dash b.", "A - b."],
  ["a hyphen b.", "A - b."],
  ["Use dash dash help.", "Use - - help."],
  ["Add the final dash dash help flag.", "Add the final - - help flag."],
  ["My test period Then stop.", "My test. Then stop."],
  ["I ran the test period It passed.", "I ran the test. It passed."],
  ["We had a long period Then stopped.", "We had a long. Then stopped."],
  ["Use the same slash lantern again.", "Use the same /lantern again."],
  ["The first slash quill failed.", "The first /quill failed."],
  ["The last slash lantern.", "The last /lantern."],
  ['The word "twenty one" arrived.', 'The word "21" arrived.'],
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

for (const raw of [
  "Remove a stray slash.", "The last slash is wrong.", "The missing backslash here matters.",
  "It was my first time period I liked it.", "Trial period Ends today.", "Keep the period Then stop.",
  "The, comma, is wrong.", "The missing, dash, is wrong.", "We saw a, period, of rain.",
  "It took a period I remember.", "I saw a comma I missed.", "The missing dot moves.",
  "We waited for a period of time.", "The trial period ends today.", "Put a comma after it.",
  "Period of service matters.", "Reporting period ends today.", "That very long period was quiet.",
]) {
  test("literal / " + raw, () => expect(applyRules(raw)).toBe(raw));
}

test("slash commands before dictionary lookup", () => {
  expect(applyRules("Use the same slash lantern again.")).toBe("Use the same / lantern again.");
  expect(applyRules("The first slash quill failed.")).toBe("The first / quill failed.");
  expect(applyRules("the last slash lantern")).toBe("The last / lantern");
  expect(applyRules("the last slash lantern", { aliases })).toBe("The last /lantern");
  expect(applyRules("Use the same backslash folder again.")).toBe("Use the same \\ folder again.");
});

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
