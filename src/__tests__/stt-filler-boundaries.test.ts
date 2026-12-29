import { describe, expect, it } from "bun:test";
import { applyRules } from "../rules-engine";
import { captureSTTDictionary, cleanupTranscriptionText, type STTDictionary } from "../stt-cleanup";
import { sttTestPaths } from "./setup/stt-env";

const settings = { ...sttTestPaths(), QA_VOICE_STT_VOCABULARY_DISABLED: "1", VOICELAYER_STT_AGGRESSIVE_FILLERS: "0" };
const commands: STTDictionary = {
  snapshot: null,
  aliases: { "slash review": "/review", "/ review": "/review" },
  commands: new Set(["/review"]),
};
const builtins = captureSTTDictionary(settings);
const dictionary = { ...commands, aliases: { ...builtins.aliases, ...commands.aliases } };

describe("filler punctuation comes after the last cleanup rule", () => {
  for (const [said, expected] of [
    ["Use camel case created at, um, do not change the type.", "Use createdAt, do not change the type."],
    ["First, choose option a, um, second, close the door.", "1. Choose option a\n2. Close the door."],
    ["First. Um, get the map. Second, take the bus. How many stops? Three. Um, uh, just three stops.", "1. Get the map.\n2. Take the bus.\nHow many stops? Three. Just 3 stops."],
    ["Type a, um double quote, hello, double quote, here.", "Type a \"hello\" here."],
    ["Run /review, um, then read the logs.", "Run /review, then read the logs."],
    ["Type a, um slash, b.", "Type a/b."],
    ["Check logs/a, um, /review /srv/blue now.", "Check logs/a, /review /srv/blue now."],
    ["Compare logs/a, um, /srv/blue and logs/b.", "Compare logs/a, /srv/blue and logs/b."],
    ["The file in ~/docs is, um, called ReadMe.md.", "The file in ~/docs is, called ReadMe.md."],
    ["Compare logs/a um /srv/blue and logs/b.", "Compare logs/a/srv/blue and logs/b."],
    ["Open um.txt and read it.", "Open .txt and read it."],
    ["It failed. Um, build+test.ts is missing.", "It failed. build+test.ts is missing."],
    ["Set a, um equals, b.", "Set a = b."],
    ["Type a, um open paren, b, close paren, now.", "Type a (b) now."],
    ["Run tool logs/a, um, --dry-run now.", "Run tool logs/a, --dry-run now."],
    ["In ~/docs the files are, um, named Main.ts and ReadMe.md.", "In ~/docs the files are, named Main.ts and ReadMe.md."],
    ["First, choose option a, um, second, take the bus. How many stops? Three. Um, uh, we leave soon.", "1. Choose option a\n2. Take the bus.\nHow many stops? Three. We leave soon."],
    ["Type a, er, double quote, hello, double quote, here.", "Type a \"hello\" here."],
    ["Type a, er, slash, b.", "Type a/b."],
    ["It failed. Um, libstdc++.so is missing.", "It failed. libstdc++.so is missing."],
    ["Run slash um review now.", "Run / review now."],
    ["Open dot um env today.", "Open dot env today."],
    ["Check logs/a, um, slash review /srv/blue now.", "Check logs/a, /review /srv/blue now."],
    ["First. Um, get the map. Second, take the bus. How many stops? Three. Um, uh, actually make that four.", "1. Get the map.\n2. Take the bus.\nHow many stops? Three. Actually make that four."],
    ["Type a, um, double quote, hello, double quote, here.", "Type a \"hello\" here."],
    ["I need the, um, blue box today.", "I need the blue box today."],
    ["Put the, um, blue box beside the, green box.", "Put the blue box beside the, green box."],
    ["Put the, green box beside the, um, green box.", "Put the, green box beside the green box."],
    ["I need the, um, /srv/blue folder.", "I need the, /srv/blue folder."],
    ["Use the, um, --dry-run option.", "Use the, --dry-run option."],
    ["Read the, um, itemCount field.", "Read the, itemCount field."],
    ["Check the, um, foo@2_1.ts file.", "Check the, foo@2_1.ts file."],
    ["Read the, um, ItemCount field.", "Read the, ItemCount field."],
    ["Read the, um, 42 rows.", "Read the, 42 rows."],
    ["It failed. Um, bun is missing.", "It failed. bun is missing."],
    ['Read "bring the, um, blue box." aloud.', 'Read "bring the, blue box." aloud.'],
    ["Read (bring the, um, blue box) aloud.", "Read (bring the, blue box) aloud."],
    ["It failed. Um, useThing is missing.", "It failed. useThing is missing."],
    ["Try the, um, box. Um, we're here.", "Try the box. We're here."],
    ["Look at, um, sign language.", "Look at, sign language."],
  ] as const) it(said, () => {
    expect(cleanupTranscriptionText(said, settings, dictionary)).toBe(expected);
  });

  it("falls back for the whole take if one byte changes in the last rule", () => {
    const input = "Put the, um, blue box beside ReadMe.md.";
    const reference = "Put the, blue box beside ReadMe.md.";
    const seen: string[] = [];
    const result = applyRules(input, {}, undefined, text => {
      seen.push(text);
      return text.includes("the, ") ? text : text.replace("ReadMe", "Readme");
    });
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBe(reference);
    expect(seen[1]).not.toBe(reference);
    expect(result).toBe(reference);
  });

  it("does not treat an existing special space as a removed filler", () => {
    for (const space of ["\u2008", "\u2009", "\u200A"]) {
      const text = "Leave the," + space + "green box. Put the, um, blue box away.";
      expect(applyRules(text)).toBe(applyRules(text.replace("um,", "")));
    }
  });
});

describe("a filler run leaves the strongest surrounding boundary", () => {
  for (const [said, expected] of [
    ["Wait! um, uh; give it time.", "Wait! Give it time."],
    ["Ready, um? uh, we can go.", "Ready? We can go."],
    ["Stay here, um; uh, we will return.", "Stay here; we will return."],
    ["A note: um, uh, bring pens.", "A note: bring pens."],
    ["Stay here. Um, uh. we will return.", "Stay here. We will return."],
    ["Stay here.\n\n Um, uh.\n we will return.", "Stay here.\n\nWe will return."],
    ["Keep the key, um, uh,", "Keep the key"],
    ["At 5 p.m. um, we left.", "At 5 p.m., we left."],
    ["At 5 p.m., um, we left.", "At 5 p.m., we left."],
    ["At 5 p.m. um. we left.", "At 5 p.m. We left."],
    ["At 5 p.m. Um, we left.", "At 5 p.m. We left."],
    ["Try the wor… um, a different key.", "Try the wor…, a different key."],
    ["Try the wor..., um, a different key.", "Try the wor..., a different key."],
    ["Wait here.\n\n\nUm, go ahead.", "Wait here.\n\n\nGo ahead."],
    ["It failed. Um, code+build is missing.", "It failed. code+build is missing."],
    ["It failed. Um, repo@head is missing.", "It failed. repo@head is missing."],
    ["It failed. Um, cache~old is missing.", "It failed. cache~old is missing."],
    ["It failed. Um, well-known names remain.", "It failed. Well-known names remain."],
  ] as const) it(said, () => {
    expect(cleanupTranscriptionText(said, settings, commands)).toBe(expected);
  });
});

describe("closing punctuation after a sentence opener", () => {
  for (const [said, expected] of [
    ["It failed. well... maybe", "It failed. Well... Maybe"],
    ["It failed. so?!", "It failed. So?!"],
    ["(It failed. okay.)", "(It failed. Okay.)"],
    ['She said "It failed. again."', 'She said "It failed. Again."'],
    ["She said “It failed. again.”", "She said “It failed. Again.”"],
    ["It failed. Um, well... maybe", "It failed. Well... Maybe"],
    ["It failed. Um, ReadMe.md...", "It failed. ReadMe.md..."],
    ["It failed. Um, foo@2_1.ts?!", "It failed. foo@2_1.ts?!"],
    ["(It failed. Um, config.ts.)", "(It failed. config.ts.)"],
    ['She said "It failed. src/main."', 'She said "It failed. src/main."'],
  ] as const) it(said, () => {
    expect(cleanupTranscriptionText(said, settings, commands)).toBe(expected);
  });
});

describe("list boundaries have the same meaning with and without a filler", () => {
  for (const [said, without, expected] of [
    [
      "First. Um, get the map. Second, take the bus. How many stops? Three. Um, uh, we leave soon.",
      "First. get the map. Second, take the bus. How many stops? Three. we leave soon.",
      "1. Get the map.\n2. Take the bus.\nHow many stops? Three. We leave soon.",
    ],
    [
      "Step one.\n Um, open the box. Step two,\n um, close it.",
      "Step one.\nopen the box. Step two,\nclose it.",
      "1. Open the box.\n2. Close it.",
    ],
    [
      "How many tickets? One,\num. Make that two. Two, please, for tonight.",
      "How many tickets? One,\nMake that two. Two, please, for tonight.",
      "How many tickets? One,\nMake that two. Two, please, for tonight.",
    ],
    [
      'One, he said "go." Um, two, read the log.',
      'One, he said "go." two, read the log.',
      '1. He said "go."\n2. Read the log.',
    ],
    [
      "One. Um, uh, buy apples. Two. Um, uh, buy pears.",
      "One. buy apples. Two. buy pears.",
      "One. Buy apples. Two. Buy pears.",
    ],
  ] as const) it(said, () => {
    expect(cleanupTranscriptionText(said, settings, commands)).toBe(expected);
    expect(cleanupTranscriptionText(without, settings, commands)).toBe(expected);
  });
});

// Compare every token and separator in place. Presentation may only delete a
// comma. Even another punctuation mark or a change of case is a failure.
function expectSameContent(said: string, reference: string, result: string) {
  const before = reference.split(/(\s+)/u), after = result.split(/(\s+)/u);
  expect(after.length, said).toBe(before.length);
  let dropped = 0;
  for (const [index, original] of before.entries()) {
    if (original === after[index]) continue;
    expect(after[index] + ",", said).toBe(original);
    expect(after[index + 1], said).toBe(" ");
    dropped++;
  }
  expect(dropped, said).toBeLessThanOrEqual(1);
}

it("preserves reference words and symbols at every generated gap (seed 468)", () => {
  expect(process.env.VOICELAYER_TEST_ISOLATED).toBe("1");
  let seed = 468;
  const pick = (choices: string[]) => choices[(seed = seed * 48271 % 2147483647) % choices.length]!;
  // Strongest mark for each invented run. The hair space keeps a split
  // phrase from becoming a command when neither side supplies a mark.
  const gaps = [
    [", um, ", ", "], [", er, ", ", "], [" um ", "\u200A"],
    [", uh ", ", "], [" um, ", ", "], [", אה ", ", "], [", um, uh, ", ", "],
    ["; um, ", "; "], [", um. ", ". "], ["\nUm, ", "\n"],
  ] as const;
  const clean = (text: string) => cleanupTranscriptionText(text, settings, commands);
  let count = 0;
  for (let round = 0; round < 2; round++) {
    const file = pick(["libstdc++.so", "build+test.ts", "foo@2_1.ts", "ReadMe.md"]);
    const path = pick(["/srv/blue", "/bin/yellow", "/tools/green"]);
    const name = pick(["camel case", "snake case", "kebab case", "Pascal case"]);
    for (const frame of [
      "Check logs/a /review " + path + " now.",
      "Run tool logs/a --dry-run " + path + " now.",
      "Run slash review on " + file + " now.",
      "In ~/docs the files are named " + file + " and Main.ts.",
      "It failed. " + file + " is missing.",
      "Type a double quote, hello, double quote, here.",
      "Type a open paren, b, close paren, now.",
      "Set a equals, b. Type a slash, b.",
      "Use " + name + " created at do not change the type.",
      "First, choose option a second, take the bus. How many stops? Three. we can leave quite soon.",
      "First. get the map. Second, take the bus. How many stops? Three. we leave soon.",
      "סגרנו את הדלת של הבית. החדר מוכן.",
      "Put the green box on the shelf. we can leave.",
    ]) {
      for (const match of frame.matchAll(/ /g)) {
        const left = frame.slice(0, match.index), right = frame.slice(match.index + 1);
        for (const [gap, reference] of gaps) {
          const said = left + gap + right;
          // Account for punctuation already on the left in these frames.
          // A newline leaves punctuation on the previous line alone.
          const without = reference === "\n" ? left + "\n"
            : /[.!?]$/u.test(left) ? left + " "
            : left.endsWith(",") ? left.slice(0, -1) + (reference === "\u200A" ? ", " : reference)
            : left + reference;
          const expected = clean(without + right);
          expectSameContent(said, expected, clean(said));
          count++;
        }
      }
    }
  }
  expect(count).toBeGreaterThan(900);
  expect(count).toBe(2020);
}, 5000);
