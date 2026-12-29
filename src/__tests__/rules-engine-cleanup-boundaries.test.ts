import { expect, test } from "bun:test";
import { cleanupTranscriptionText } from "../stt-cleanup";
import { sttTestPaths } from "./setup/stt-env";

const settings = { ...sttTestPaths(), QA_VOICE_STT_VOCABULARY_DISABLED: "1", VOICELAYER_STT_AGGRESSIVE_FILLERS: "0" };
const dictionary = { snapshot: null, aliases: {}, commands: new Set<string>() };
const clean = (said: string) => cleanupTranscriptionText(said, settings, dictionary);

// Exercise each sentence with the same ten gaps as the seed 468 oracle.
// The only allowed presentation difference is a single comma before a space.
const gaps = [
  [", um, ", ", "], [", er, ", ", "], [" um ", "\u200A"],
  [", uh ", ", "], [" um, ", ", "], [", אה ", ", "], [", um, uh, ", ", "],
  ["; um, ", "; "], [", um. ", ". "], ["\nUm, ", "\n"],
] as const;

function checkSentence(frame: string, expected: string, ...variants: string[]) {
  test(frame, () => {
    expect(clean(frame)).toBe(expected);
    for (const said of variants) expect(clean(said), said).toBe(expected);
  });
  test("filler boundaries in " + frame, () => {
    for (const match of frame.matchAll(/ /g)) {
      const left = frame.slice(0, match.index), right = frame.slice(match.index + 1);
      for (const [gap, mark] of gaps) {
        // An English "um" inside intact quotation marks is a literal word.
        const quote = /(["'])[^"'!?.\n]*$/u.exec(left)?.[1];
        if (quote && right.includes(quote) && !/[.!?\n]|אה/u.test(gap + right.split(quote)[0])) continue;
        const said = left + gap + right;
        const boundary = mark === "\n" ? left + mark
          : /[.!?]$/u.test(left) ? left + " "
          : left.endsWith(",") ? left.slice(0, -1) + (mark === "\u200A" ? ", " : mark)
          : left + mark;
        const reference = clean(boundary + right);
        const actual = clean(said);
        const allowed = [reference];
        for (const comma of reference.matchAll(/, /g)) {
          allowed.push(reference.slice(0, comma.index) + reference.slice(comma.index + 1));
        }
        expect(allowed, said).toContain(actual);
      }
    }
  });
}

checkSentence(
  "Use camel case user name.\nkeep both words.",
  "Use userName.\nKeep both words.",
  "Use camel case user name. Um,\nkeep both words.",
  "Use camel case user name.\nUm, keep both words.",
);

for (const text of [
  "1. Pack supplies.\n2. Call home.\n\nWe leave tomorrow.",
  "Plan\n1. Pack supplies.\n\n2. Call home.\n\n\nWe leave tomorrow.",
]) checkSentence(text, text);
checkSentence("1. Pack supplies. 2. Call home.", "1. Pack supplies.\n2. Call home.");
checkSentence("Wait!\n\nbring pens.", "Wait!\n\nBring pens.", "Wait! um,\n\nbring pens.");
for (const [command, name] of [
  ["camel case", "userName"], ["snake case", "user_name"], ["kebab case", "user-name"],
  ["pascal case", "UserName"], ["all caps", "USER NAME"],
]) {
  checkSentence("Use " + command + " user name\nkeep both words.", "Use " + name + "\nKeep both words.");
}
checkSentence("Use camel case\nkeep both words.", "Use camel case\nKeep both words.");

for (const [open, close] of [["(", ")"], ["[", "]"], ['"', '"'], ["'", "'"]]) {
  checkSentence(
    "Use " + open + "twenty seven point five" + close + " inches.",
    "Use " + open + "27.5" + close + " inches.",
  );
}
checkSentence("Pack (twenty seven) boxes.", "Pack (27) boxes.");
checkSentence("Pack two [twenty-one].", "Pack 2 [21].");
checkSentence("Count five (hundred and two).", "Count 5 (102).");

const conflicting = "The total is one hundred and two thousand respectively.";
checkSentence(conflicting, conflicting, "The total is, um, one hundred and two thousand respectively.");
const comma = "The total is, one hundred and two thousand respectively.";
checkSentence(comma, comma);
checkSentence(
  "The sum was about one hundred and fifty thousand respectively.",
  "The sum was about one hundred and fifty thousand respectively.",
  "The sum was, um, about one hundred and fifty thousand respectively.",
);
checkSentence(
  "The total is. One hundred and two thousand respectively.",
  "The total is. 100 and 2000 respectively.",
);

checkSentence(
  "First. Get the map. Second, take the bus. How many stops? Three, maybe four stops.",
  "1. Get the map.\n2. Take the bus.\nHow many stops? Three, maybe 4 stops.",
  "First. Get the map. Second, take the bus. How many stops? Three, um, maybe four stops.",
);
checkSentence(
  "One, get the map. Two, take the bus. Which stop? Third, near the park.",
  "1. Get the map.\n2. Take the bus.\nWhich stop? Third, near the park.",
);
checkSentence("First, who comes? Second, when?", "1. Who comes?\n2. When?");
checkSentence("One, who comes? Two, when is it?", "1. Who comes?\n2. When is it?");
checkSentence("One, milk. Two, bread.", "One, milk. Two, bread.");

for (const path of ["src\\github", "src/github"]) {
  const sentence = "It failed. " + path + " is missing.";
  checkSentence(sentence, sentence, "It failed. Um, " + path + " is missing.");
  const nextLine = "Try again.\n" + path + " is missing.";
  checkSentence(nextLine, nextLine, "Try again.\nUm, " + path + " is missing.");
}
checkSentence("It failed. another try.", "It failed. Another try.", "It failed. Um, another try.");

checkSentence(
  "One. Buy one hundred apples. Two. Buy pears.",
  "1. Buy 100 apples. 2. Buy pears.",
  "One. Um, buy one hundred apples. Two. Uh, buy pears.",
);
checkSentence(
  "One. Buy apples. Two. Buy two thousand pears.",
  "1. Buy apples. 2. Buy 2000 pears.",
);
checkSentence(
  "One. Buy one hundred apples. Two. Buy pears. Three. Buy figs.",
  "1. Buy 100 apples.\n2. Buy pears.\n3. Buy figs.",
);
checkSentence("1. Buy one hundred apples. 2. Buy pears.", "1. Buy 100 apples.\n2. Buy pears.");
checkSentence("Step one. Buy one hundred apples. Step two. Buy pears.", "1. Buy 100 apples.\n2. Buy pears.");

checkSentence('She chose "twenty seven."', 'She chose "27."');
checkSentence("Use (twenty seven, maybe more) boxes.", "Use (27, maybe more) boxes.");
