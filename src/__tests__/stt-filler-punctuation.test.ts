// When cleanup removes an "um", the marks that belong to the words around it stay right (w130).
// The last column is what today's rule delivered when that was wrong; without it, the row holds what must not change.
import { describe, expect, it } from "bun:test";
import { cleanupTranscriptionText } from "../stt-cleanup";
import { applyRules, SPOKEN_COMMAND_PHRASES } from "../rules-engine";
import { sttTestPaths } from "./setup/stt-env";

export type Case = [said: string, cleaned: string, before?: string];

export const TABLE: Record<string, Case[]> = {
  "a sentence that began with a filler still begins there": [
    ["The kettle is boiling. Um, the cups are upstairs.", "The kettle is boiling. The cups are upstairs.", "The kettle is boiling, the cups are upstairs."],
    ["We planted beans. Uh, nobody watered them.", "We planted beans. Nobody watered them.", "We planted beans, nobody watered them."],
    ["We planted beans. er, Nobody watered them.", "We planted beans. Nobody watered them.", "We planted beans, Nobody watered them."],
    ["Did the parcel arrive? Um, the porch is empty.", "Did the parcel arrive? The porch is empty.", "Did the parcel arrive?, the porch is empty."],
    ["What a storm! Uh, the roof held.", "What a storm! The roof held.", "What a storm!, the roof held."],
    ["The kettle is boiling. Um, uh, the cups are upstairs.", "The kettle is boiling. The cups are upstairs.", "The kettle is boiling., the cups are upstairs."],
    ["The kettle is boiling. Um. The cups are upstairs.", "The kettle is boiling. The cups are upstairs.", "The kettle is boiling.. The cups are upstairs."],
    ["The kettle is boiling um. Uh, the cups are upstairs.", "The kettle is boiling. The cups are upstairs.", "The kettle is boiling, the cups are upstairs."],
    ["The kettle is boiling. Um.", "The kettle is boiling.", "The kettle is boiling.."],
    ["Um, the kettle is boiling. Um, the cups are upstairs. Uh, bring two.", "The kettle is boiling. The cups are upstairs. Bring two.", "The kettle is boiling, the cups are upstairs, bring two."],
    ["The dose is 2.75. Um, write it down.", "The dose is 2.75. Write it down.", "The dose is 2.75, write it down."],
    ["The shop shuts at 5 p.m. Um, bring a coat.", "The shop shuts at 5 p.m. Bring a coat.", "The shop shuts at 5 p.m., bring a coat."],
    ['She said "wait here." Um, then she ran.', 'She said "wait here." then she ran.', 'She said "wait here.", then she ran.'],
    // After a closing quote the next word keeps its letter case: it may be a name.
    ['The log says "all done." Um, npm still fails.', 'The log says "all done." npm still fails.', 'The log says "all done.", npm still fails.'],
    ['The log says "all done." Um, config.ts is wrong.', 'The log says "all done." config.ts is wrong.', 'The log says "all done.", config.ts is wrong.'],
    ['The log says "all done." Um, node_modules is gone.', 'The log says "all done." node_modules is gone.', 'The log says "all done.", node_modules is gone.'],
    ["We met Dr. um, Peretz.", "We met Dr. Peretz.", "We met Dr., Peretz."],
    ["The kettle is boiling\num, the cups are upstairs", "The kettle is boiling\nThe cups are upstairs", "The kettle is boiling, the cups are upstairs"],
    ["The kettle is boiling.\nUm, the cups are upstairs.", "The kettle is boiling.\nThe cups are upstairs.", "The kettle is boiling, the cups are upstairs."],
    ["The kettle is boiling.\n Um.\n The cups are upstairs.", "The kettle is boiling.\nThe cups are upstairs.", "The kettle is boiling..\nThe cups are upstairs."],
    ["The kettle is boiling.\n\n Um.\n The cups are upstairs.", "The kettle is boiling.\n\nThe cups are upstairs.", "The kettle is boiling..\nThe cups are upstairs."],
    ["The kettle is boiling. um the cups are upstairs.", "The kettle is boiling. The cups are upstairs."],
    ["The kettle is boiling. Um the cups are upstairs.", "The kettle is boiling. The cups are upstairs."],
  ],
  "no comma is left over where the words around the filler take none": [
    ["Put the, um, blue folder away.", "Put the blue folder away.", "Put the, blue folder away."],
    ["Put the, um blue folder away.", "Put the blue folder away.", "Put the, blue folder away."],
    ["Put the um, blue folder away.", "Put the blue folder away.", "Put the, blue folder away."],
    ["Put the, um, uh, blue folder away.", "Put the blue folder away.", "Put the, blue folder away."],
    ["Put the, er, blue folder away.", "Put the blue folder away.", "Put the, blue folder away."],
    ["She opened a, uh, tiny bakery.", "She opened a tiny bakery.", "She opened a, tiny bakery."],
    ["Call the, um, Haifa office.", "Call the Haifa office.", "Call the, Haifa office."],
    ["I lost my, um, train ticket.", "I lost my train ticket.", "I lost my, train ticket."],
    ["The soup was, uh, cold by then.", "The soup was cold by then.", "The soup was, cold by then."],
    ["It's, um, colder than yesterday.", "It's colder than yesterday.", "It's, colder than yesterday."],
    ["We need to, um, replace the pump.", "We need to replace the pump.", "We need to, replace the pump."],
    ["Bring a bag of, uh, clean sand.", "Bring a bag of clean sand.", "Bring a bag of, clean sand."],
    ["You should, um, rest first.", "You should rest first.", "You should, rest first."],
    ["I, uh, forgot the tickets.", "I forgot the tickets.", "I, forgot the tickets."],
    ["The violin is new, um", "The violin is new", "The violin is new,"],
  ],
  "a comma that belongs to the words stays": [
    ["We closed the shop, um, and walked home.", "We closed the shop, and walked home."],
    ["We closed the shop, um, because it snowed.", "We closed the shop, because it snowed."],
    ["We closed the shop um, because it snowed.", "We closed the shop, because it snowed."],
    ["Buy rice, um, lentils, uh, and salt.", "Buy rice, lentils, and salt."],
    ["So, um, the violin is new.", "So, the violin is new."],
    ["Well, uh, I agree.", "Well, I agree."],
    ["If you can, um, call the plumber.", "If you can, call the plumber."],
    ["That is what it is, um, nobody minds.", "That is what it is, nobody minds."],
    ["Yes it is, um, Noa said so.", "Yes it is, Noa said so."],
    ["I know where the keys are, uh, thanks.", "I know where the keys are, thanks."],
    ["We sell nails, screws, etc. um, whatever you need.", "We sell nails, screws, etc., whatever you need."],
    ["Take vitamin A, um, twice a day.", "Take vitamin A, twice a day."],
    ["Choose plan A, um, or plan B.", "Choose plan A, or plan B."],
    ["We closed the shop, um.", "We closed the shop."],
    ["Is the shop closed, um?", "Is the shop closed?"],
  ],
  "a filler cannot extend a casing command into the next instruction": [
    ["Use camel case created at, um, do not change the type.", "Use createdAt, do not change the type.", "Use createdAtDoNotChangeTheType."],
    ["Use snake case sent to, uh keep both fields.", "Use sent_to, keep both fields.", "Use sent_to_keep_both_fields."],
    ["Use Pascal Case valid from um, leave it alone.", "Use ValidFrom, leave it alone.", "Use ValidFromLeaveItAlone."],
    ["Use kebab case paid for, um, er, save a copy.", "Use paid-for, save a copy.", "Use paid-for-save-a-copy."],
    ["Use all caps section a, um, keep this line.", "Use SECTION A, keep this line.", "Use SECTION A KEEP THIS LINE."],
    ["Use camel case created at; um, keep the, uh, old value.", "Use createdAt; keep the old value."],
    ["Use camel case created at. Um, keep the, uh, old value.", "Use createdAt. Keep the old value."],
    ["Use camel case created at, um; keep it.", "Use createdAt; keep it."],
    ["Use camel case created at, um. Keep it.", "Use createdAt. Keep it."],
  ],
  "a restart keeps its mark": [
    ["Take the, um, the early train.", "Take the, the early train."],
    ["Take the, um, a later train.", "Take the, a later train."],
    ["Take the, um, this train.", "Take the, this train."],
    ["I was, uh, I am ready.", "I was, I am ready."],
    ["It is, um, was my turn.", "It is, was my turn."],
    ["I was going to, um, never mind.", "I was going to, never mind."],
    ["We, um, they left early.", "We, they left early."],
  ],
  "a cut-off word and its marks stay raw": [
    ["Open the cu… um the curtain.", "Open the cu… the curtain."],
    ["Open the cu… um, the curtain.", "Open the cu…, the curtain."],
    ["Open the cu... um, the curtain.", "Open the cu..., the curtain."],
    ["Open the, um… the curtain.", "Open the, um… the curtain."],
    ["Open the, uh, um… the curtain.", "Open the, um… the curtain."],
    ["Um—wait for me.", "Um—wait for me."],
    ["A warning: um, the curtain is torn.", "A warning: the curtain is torn.", "A warning:, the curtain is torn."],
  ],
  "a word that only looks like a filler stays": [
    ["Drive to the, ER, and park.", "Drive to the, ER, and park."],
    ["Drive to the, um, ER quickly.", "Drive to the ER quickly.", "Drive to the, ER quickly."],
    ['She wrote "um, no" on the card.', 'She wrote "um, no" on the card.'],
    ["The plan is good. Uh-huh, it is.", "The plan is good. Uh-huh, it is."],
  ],
  "Hebrew, where cleanup removes only a filler between spaces": [
    ["התה מוכן. אה הכוסות למעלה.", "התה מוכן. הכוסות למעלה."],
    ["התה מוכן? אמ הכוסות למעלה.", "התה מוכן? הכוסות למעלה."],
    ["סגרנו את, אה הדלת.", "סגרנו את הדלת.", "סגרנו את, הדלת."],
    ["הכיסא של, אמ נועה נשבר.", "הכיסא של נועה נשבר.", "הכיסא של, נועה נשבר."],
    ["סגרנו את החנות, אה והלכנו הביתה.", "סגרנו את החנות, והלכנו הביתה."],
    ["גם את, אה בואי איתנו.", "גם את, בואי איתנו."],
    // Not removed today either, and that does not change here.
    ["התה מוכן. אה, הכוסות למעלה.", "התה מוכן. אה, הכוסות למעלה."],
    ["התה מוכן. Um, הכוסות למעלה.", "התה מוכן. הכוסות למעלה.", "התה מוכן, הכוסות למעלה."],
  ],
  "a spoken list with a filler after its heads stays the list it was": [
    ["Number one. Um, we fix the door. Number two. Um, we paint it.", "1. We fix the door.\n2. We paint it."],
    ["One. Um, buy apples. Two. Um, buy pears. Three. Uh, buy figs.", "1. Buy apples.\n2. Buy pears.\n3. Buy figs."],
    ["Here is the plan. Step one. Um, open the door. Step two. Um, close it.", "Here is the plan.\n1. Open the door.\n2. Close it."],
    ["1. Um, fix the door. 2. Um, paint it.", "1. Fix the door.\n2. Paint it."],
    // Two or three fillers, with a comma anywhere among them.
    ["Step one. Um uh, open the box. Step two, close the box.", "1. Open the box.\n2. Close the box."],
    ["Step one. Um, uh open the box. Step two, close the box.", "1. Open the box.\n2. Close the box."],
    ["Step one. Um, uh um open the box. Step two. Uh um er, close the box.", "1. Open the box.\n2. Close the box."],
    ["Step one.\n Um, open the box. Step two,\n um, close it.", "1. Open the box.\n2. Close it."],
    // The comma beside the filler is what starts the first item.
    ["My goals are, um, first, find the key. Second, open the door.", "My goals are\n1. Find the key.\n2. Open the door."],
    ["I need to, um, first, find the key. Second, open the door.", "I need to\n1. Find the key.\n2. Open the door."],
    ["My goals are, um, first\n um, find the key. Second, open the door.", "My goals are\n1. Find the key.\n2. Open the door."],
    ["My goals are, uh um, first. Um, find the key. Second. Um, open the door.", "My goals are\n1. Find the key.\n2. Open the door."],
    ["Put the, um, blue box away. My goals are, um, first, find the key. Second, open the, uh, door.",
      "Put the blue box away. My goals are\n1. Find the key.\n2. Open the door.", "Put the, blue box away. My goals are\n1. Find the key.\n2. Open the, door."],
    // A third number that main leaves outside the list may join it; none may fall out.
    ["First. Um, buy milk. Second, buy bread. Third. Um, uh, buy tea.", "1. Buy milk.\n2. Buy bread.\n3. Buy tea.", "1. Buy milk.\n2. Buy bread. Third., buy tea."],
    ['One, he said "go." Um, two, read the log.', '1. He said "go."\n2. Read the log.'],
    // No list on either side: a lone head, heads out of order, no comma after the filler, marks no list could follow.
    ["One. Um, uh, buy apples. Two. Um, uh, buy pears.", "One. Buy apples. Two. Buy pears.", "One., buy apples. Two., buy pears."],
    ["My goal is, um, first, to rest.", "My goal is first, to rest.", "My goal is, first, to rest."],
    ["Step one. Um, we go home.", "Step one. We go home.", "Step one, we go home."],
    ["First. Um, we go home. Third. Um, we sleep.", "First. We go home. Third. We sleep.", "First, we go home. Third, we sleep."],
    ["One. Um buy apples. Two. Um buy pears.", "One. Buy apples. Two. Buy pears."],
  ],
  "a file or folder name after a removed filler keeps its spelling": [
    ["The build failed. Um, config.ts is missing.", "The build failed. config.ts is missing.", "The build failed, config.ts is missing."],
    ["The build failed. Um, node_modules is missing.", "The build failed. node_modules is missing.", "The build failed, node_modules is missing."],
    ["The build failed. Uh um, src/main is missing.", "The build failed. src/main is missing.", "The build failed, src/main is missing."],
    ["The build failed. Um, my-repo is missing.", "The build failed. My-repo is missing.", "The build failed, my-repo is missing."],
    ["The build failed. Um, h2 is missing.", "The build failed. h2 is missing.", "The build failed, h2 is missing."],
    ["The build failed. Um, useThing is missing.", "The build failed. useThing is missing.", "The build failed, useThing is missing."],
    ["The build failed.\nUm, config.ts is missing.", "The build failed.\nconfig.ts is missing.", "The build failed, config.ts is missing."],
    ["Step one. Um, config.ts goes away. Step two, we build.", "1. config.ts goes away.\n2. We build.", "1. Config.ts goes away.\n2. We build."],
    // Only the name itself: neither its first letters nor a plain word with a hyphen.
    ["We paused. apple-pie season is here. I need, um, a ticket.", "We paused. Apple-pie season is here. I need, a ticket."],
    ["The hall is full. Um, well-known people came.", "The hall is full. Well-known people came.", "The hall is full, well-known people came."],
    ["The build failed. Um, config is missing.", "The build failed. Config is missing.", "The build failed, config is missing."],
  ],
};

describe("the marks around a removed filler", () => {
  for (const [said, wanted] of [
    ["It costs two hundred um fifty shekels.", "It costs 250 shekels."],
    ["We sold twenty um five boxes.", "We sold 25 boxes."],
    ["Pay thirty um thousand now.", "Pay 30000 now."],
    ["Wait three point um five seconds.", "Wait 3.5 seconds."],
    ["One hundred uh and twenty people came.", "120 people came."],
    ["One hundred and uh twenty people came.", "120 people came."],
    ["Wait three um point five uh six seconds.", "Wait 3.56 seconds."],
    ["In nineteen um eighty four we moved.", "In 1984 we moved."],
    ["Nineteen um eighty four", "1984"],
    ["It was nineteen um eighty four then.", "It was 19 84 then."],
    ["Call five five um five one two now.", "Call 5 5 5 1 2 now."],
    ["Merge PR four seven um one three six now.", "Merge PR 47136 now."],
  ] as const) it(`keeps the number in ${said}`, () => {
    expect(applyRules(said.replace(/ (?:um|uh) /g, " "))).toBe(wanted);
    expect(applyRules(said)).toBe(wanted);
  });
  it("keeps the number separate from the next dictionary word", () => {
    const config = { aliases: { "25 boxes": "Packed", "6 boxes": "Crates", "5 5": "Pair" } };
    expect(applyRules("Pack twenty um five uh boxes.", config)).toBe("Pack 25 boxes.");
    expect(applyRules("Pack six um boxes.", config)).toBe("Pack 6 boxes.");
    expect(applyRules("Pack six boxes.", config)).toBe("Pack Crates.");
    expect(applyRules("Call five um five now.", config)).toBe("Call 5 5 now.");
  });

  const aliases = { "i phone": "iPhone", "את הדלת": "Door", "6 boxes": "SixBoxes", "red garden gate": "Gate" };
  for (const [said, wanted] of [
    ["I, um, phone the office.", "I phone the office."],
    ["I um phone the office.", "I phone the office."],
    ["I, um, uh, phone the office.", "I phone the office."],
    ["Um, i phone today.", "iPhone today."],
    ["Buy i phone um today.", "Buy iPhone today."],
    ["Buy i phone today.", "Buy iPhone today."],
    ["Um, the office.", "The office."],
    ["I um phone about i phone today.", "I phone about iPhone today."],
    ["סגרנו את, אה הדלת.", "סגרנו את הדלת."],
    ["Bring six um boxes today.", "Bring 6 boxes today."],
    ["The next um one stays.", "The next one stays."],
    ["Use the um dash today.", "Use the dash today."],
    ["Use dot um map today.", "Use dot map today."],
    ["The red um garden uh gate.", "The red garden gate."],
    ["Alpha new, um, line beta", "Alpha new, line beta"],
    ["Alpha new um line beta", "Alpha new line beta"],
    ["Alpha new line beta", "Alpha\nBeta"],
    ["Try camel um case today.", "Try camel case today."],
  ] as const) it(`keeps phrase boundaries in ${said}`, () => {
    expect(applyRules(said, { aliases })).toBe(wanted);
  });
  it("keeps the gap when removing optional fillers too", () => {
    expect(applyRules("I actually phone today.", { aliases, aggressiveFillerRemoval: true })).toBe("I phone today.");
  });

  for (const [name, cases] of Object.entries(TABLE)) describe(name, () => {
    for (const [said, cleaned] of cases) it(JSON.stringify(said), () => {
      expect(cleanupTranscriptionText(said, { ...sttTestPaths(), VOICELAYER_STT_AGGRESSIVE_FILLERS: "0" })).toBe(cleaned);
    });
  });

  it("cleans a sentence the same alone and after another one", () => {
    const clean = (text: string) => cleanupTranscriptionText(text, sttTestPaths());
    for (const second of ["Um, the cups are upstairs.", "Uh, um, bring two.", "Er, did it rain?", "Um. The cups are upstairs."]) {
      expect(clean(`The kettle is boiling. ${second}`)).toBe(`The kettle is boiling. ${clean(second)}`);
    }
  });

  // Random speech with a fixed seed. The old removal is main's from before w130; the stages after it are today's.
  describe("filler boundaries in commands, lists and prose", () => {
    const old = (text: string) => {
      let left = text.replace(/,\s*[Ee]r\s*,/gu, ",");
      const opening = /^\s*(?:um|uh|er)\b(?:,|\.(?=\s|$|(?:um|uh|er)\b))?(?![.…\p{Pd}])\s*/iu;
      while (opening.test(left)) left = left.replace(opening, "");
      return applyRules(left.replace(/\b(?:um|uh|er)\b(?!…|\.{2,}|\p{Pd})/giu, " ").replace(/  +/gu, " ").trim(), { disabledStages: new Set(["fillers"]) });
    };
    it("a filler cannot turn sign language into code or remove a later noun", () => {
      const said = "Look at, um, sign language. We need more space.";
      expect(old(said)).toBe("Look at, sign language. We need more space.");
      expect(applyRules(said)).toBe(old(said));
    });

    for (const phrase of SPOKEN_COMMAND_PHRASES) {
      const words = phrase.split(" ");
      for (let split = 1; split < words.length; split++) {
        const left = words.slice(0, split).join(" "), right = words.slice(split).join(" ");
        it(`a filler cannot create the command ${phrase} at word ${split}`, () => {
          for (const gap of [", um, ", " um, ", ", uh ", ", um, er, "]) {
            const said = `Look ${left}${gap}${right} today. We need more space.`;
            const symbols = (text: string) => text.replace(/[a-z0-9 ]/gi, "");
            expect(symbols(applyRules(said)), said).toBe(symbols(old(said)));
          }
        });
      }
    }

    const rows = (text: string) => (text.match(/^\d+\. \S.*$/gmu) ?? []).map(row => row.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim());
    let seed = 0;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const pick = <T,>(from: readonly T[]) => from[next(from.length)]!;
    const fillers = (marks: string[]) => Array.from({ length: 1 + next(3) }, () => pick(["um", "uh", "er"]) + pick(marks)).join(" ");

    // These generators put a single optional mark on each word and a space
    // after every filler. Rank those marks independently of the rules engine.
    const withoutFillers = (said: string) => said.replace(
      /(^|[.,:\n]? )(?:(?:um|uh|er)[,.?]? )+/gu,
      (run, prefix) => {
        // Leading commas and periods have no preceding word to attach to.
        if (!prefix) return run.includes("?") ? "? " : "";
        if (run.includes("\n")) return "\n";
        const mark = run.match(/[.?]/u)?.[0] ?? run.match(/:/u)?.[0] ?? run.match(/,/u)?.[0];
        return mark ? mark + " " : "\u200A";
      },
    );

    function* listExamples(marks: string[]) {
      seed = 11;
      for (let i = 0; i < 4000; i++) {
        const [one, two] = pick([["Step one", "step two"], ["first", "Second"], ["number one", "number two"], ["One", "two"], ["1", "2"]]);
        const run = () => next(3) ? `${fillers(marks)} ` : "", end = () => pick([",", ",", ".", ":", ""]);
        yield `${pick(["", "My goals are, ", "I need to ", "Here is the plan. "])}${run()}${one}${end()} ${run()}find the key${pick([".", ","])} ${run()}${two}${end()} ${run()}open the door.`;
      }
    }

    it("keeps every list with the same items at the strongest boundary (seed 11)", () => {
      let lists = 0;
      for (const said of listExamples(["", ",", ",", ".", "?"])) {
        const before = rows(applyRules(withoutFillers(said)));
        if (before.length >= 2) lists++;
        expect({ said, items: rows(applyRules(said)) }).toEqual({ said, items: before });
      }
      expect(lists).toBeGreaterThan(900);
    });

    it("keeps two unfilled counts as prose when the first ends in a stop", () => {
      expect(rows(applyRules("Here is the plan. One. Find the key, two, open the door."))).toEqual([]);
    });

    it("makes no list out of prose", () => {
      expect(rows(applyRules("I was, um, one, uh. My brother was, um, two, when we moved."))).toEqual([]);
      expect(applyRules("How many tickets? One,\num. Make that two. Two, please, for tonight.")).toBe("How many tickets? One,\nMake that two. Two, please, for tonight.");
      expect(rows(applyRules("How many tickets? One, um. Make that two, actually. Two, please, for tonight."))).toEqual([]);
      seed = 23;
      const frames = ["I was~ one~ My brother was~ two~ when we moved.", "It leaves at~ one~ The next goes at~ two~ on Sundays.", "The score was~ one~ Then it was~ two~ at half time.",
        "It costs~ one~ The big box costs~ two~ with the lid.", "We run version~ one~ They run version~ two~ on the server.", "How many tickets?~ One~ Make that~ two~ actually."];
      for (let i = 0; i < 4000; i++) {
        const said = pick(frames).replace(/~/gu, () => pick(["", ",", ",", ",\n"]) + (next(4) ? ` ${fillers(["", ",", ",", "."])}` : ""));
        const before = rows(applyRules(withoutFillers(said)));
        expect({ said, items: rows(applyRules(said)) }).toEqual({ said, items: before });
      }
    });
  });

  it("never adds, drops or moves a word", () => {
    const words = (text: string) => (text.toLowerCase().match(/[\p{L}\p{N}…'’]+/gu) ?? []).filter(word => !/^(?:um|uh|er)$/.test(word));
    const parts = ["the", "door", "is", "to", "I", "a", "and", "if", "cold", "Noa", "cu…", "um", "uh", "Um", "er"], marks = ["", "", "", ",", ".", "?", ",", "\n"];
    let seed = 7;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let i = 0; i < 3000; i++) {
      const said = Array.from({ length: 3 + next(9) }, () => parts[next(parts.length)]! + marks[next(marks.length)]!).join(" ");
      expect({ said, words: words(applyRules(said)) }).toEqual({ said, words: words(said) });
    }
  });

  it("stays fast on a long take full of fillers", () => {
    const said = "The kettle, um, is boiling. Um, the, uh, cups are upstairs. ".repeat(600);
    const started = performance.now();
    const cleaned = applyRules(said);
    expect(performance.now() - started).toBeLessThan(1500);
    expect(cleaned).not.toMatch(/\b(?:um|uh)\b/i);
  });
});
