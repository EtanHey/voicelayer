/**
 * Tests for dev-aware post-processing rule engine (rules-engine.ts).
 *
 * Seven stages in priority order:
 * 1. Filler removal
 * 2. Spoken punctuation
 * 3. Case formatting commands
 * 4. Number formatting
 * 5. Tech vocabulary
 * 6. Auto-capitalization
 * 7. Custom aliases
 *
 * Note: auto-capitalization runs last, so first word is always capitalized.
 * Tests reflect this — it's correct behavior for dictation output.
 */
import { describe, it, expect } from "bun:test";
import {
  applyRules,
  preserveCodeTokens,
  type RulesConfig,
} from "../rules-engine";

const wordCount = (text: string): number =>
  text.match(/[\p{L}\p{N}][\p{L}\p{N}'’]*/gu)?.length ?? 0;

describe("rules-engine", () => {
  // Regression guard: Etan 11-06 shapes; rules+polish already preserve these on 2.3.
  describe("raw hesitation conservation", () => {
    it.each([
      ["it reads pub… publishing… published in this booklet", "It reads pub… publishing… published in this booklet"],
      ["it reads pub… published in this booklet", "It reads pub… published in this booklet"],
      ["the… the response is ready", "The… the response is ready"],
      ["we'll… we'll find it", "We'll… we'll find it"],
    ])("keeps every fragment, repetition and ellipsis in %s", (raw, expected) => {
      expect(applyRules(raw)).toBe(expected);
    });
  });

  // --- Stage 1: Filler removal ---
  describe("filler removal", () => {
    it("removes common English fillers", () => {
      expect(applyRules("um I think uh this is working")).toBe(
        "I think this is working",
      );
    });

    it("removes fillers at start and end", () => {
      expect(applyRules("uh hello world um")).toBe("Hello world");
    });

    it("preserves discourse phrases instead of deleting spoken content", () => {
      expect(applyRules("you know the function I mean works")).toBe(
        "You know the function I mean works",
      );
    });

    it("preserves hedges, intensifiers, and ambiguous discourse words by default", () => {
      const cases = [
        "this is basically working",
        "this is essentially working",
        "this is actually working",
        "this is literally working",
        "this is kind of working",
        "this is sort of working",
        "it's like really fast",
        "like this post",
        "what does it look like",
        "ah I see",
      ];

      for (const input of cases) {
        expect(applyRules(input), input).toBe(
          input[0].toUpperCase() + input.slice(1),
        );
      }
    });

    it("preserves the ratified English ah in aggressive mode too", () => {
      expect(
        applyRules("ah I see", { aggressiveFillerRemoval: true }),
      ).toBe("Ah I see");
    });

    it("allows the old aggressive filler behavior as an explicit opt-in", () => {
      const config: RulesConfig = { aggressiveFillerRemoval: true };
      const cases: Array<[string, string]> = [
        ["this is basically working", "This is working"],
        ["this is essentially working", "This is working"],
        ["this is actually working", "This is working"],
        ["this is literally working", "This is working"],
        ["this is kind of working", "This is working"],
        ["this is sort of working", "This is working"],
        ["it's like really fast", "It's really fast"],
        ["like this post", "This post"],
        ["what does it look like", "What does it look"],
      ];

      for (const [input, expected] of cases) {
        expect(applyRules(input, config), input).toBe(expected);
      }
    });

    it("removes um/uh/er while preserving the ratified English ah", () => {
      expect(applyRules("um uh er ah the code")).toBe("Ah the code");
    });
  });

  // --- Stage 2: Spoken punctuation ---
  describe("spoken punctuation", () => {
    it("keeps multi-word mark phrases when spoken as nouns", () => {
      const cases: Array<[string, string]> = [
        ["a full stop at the end", "A full stop at the end"],
        ["the questionmark was wrong", "The questionmark was wrong"],
        [
          "That was supposed to be a question mark.",
          "That was supposed to be a question mark.",
        ],
        [
          "got a question mark at the end",
          "Got a question mark at the end",
        ],
        [
          "the exclamation mark was wrong",
          "The exclamation mark was wrong",
        ],
        [
          "the exclamation point was wrong",
          "The exclamation point was wrong",
        ],
        ["heading\nA question mark", "Heading\nA question mark"],
      ];

      for (const [raw, expected] of cases) {
        const cleaned = applyRules(raw);
        expect(cleaned, raw).toBe(expected);
        expect(wordCount(cleaned), raw).toBe(wordCount(raw));
      }
    });

    it("keeps a capitalised article after an opening quote or paren", () => {
      const cases: Array<[string, string, number]> = [
        [
          "double quote The question mark is wrong double quote",
          '"The question mark is wrong"',
          4,
        ],
        [
          "open paren The question mark close paren",
          "(The question mark)",
          4,
        ],
      ];

      for (const [raw, expected, commandWordCount] of cases) {
        const cleaned = applyRules(raw);
        expect(cleaned, raw).toBe(expected);
        expect(wordCount(cleaned), raw).toBe(
          wordCount(raw) - commandWordCount,
        );
      }
    });

    it("reads a capital A after an opening quote as a label or an article by what follows", () => {
      // After an opening delimiter a capital "A" is ambiguous. What follows
      // "question mark" decides: a closing delimiter or the end of the text
      // means the option label ('A?); real words mean the article, and the
      // noun phrase stays (#121). "The" after a delimiter is always a noun.
      const cases: Array<[string, string, number]> = [
        ["single quote A question mark", "'A?", 4],
        ["double quote A question mark double quote", '"A?"', 6],
        ["open paren A question mark close paren", "(A?)", 6],
        [
          "double quote A question mark is wrong double quote",
          '"A question mark is wrong"',
          4,
        ],
        [
          "double quote The question mark is wrong double quote",
          '"The question mark is wrong"',
          4,
        ],
      ];

      for (const [raw, expected, commandWordCount] of cases) {
        const cleaned = applyRules(raw);
        expect(cleaned, raw).toBe(expected);
        expect(wordCount(cleaned), raw).toBe(
          wordCount(raw) - commandWordCount,
        );
      }
    });

    it("still converts multi-word mark phrases when spoken as commands", () => {
      const cases: Array<[string, string, number]> = [
        ["end full stop", "End.", 2],
        ["okay questionmark", "Okay?", 1],
        ["is it done question mark", "Is it done?", 2],
        ["okay question mark", "Okay?", 2],
        ["wow exclamation mark", "Wow!", 2],
        ["wow exclamation point", "Wow!", 2],
        ["option A question mark", "Option A?", 2],
        [
          "should we use this question mark is that right",
          "Should we use this? Is that right",
          2,
        ],
        [
          "do we ship that question mark is it ready",
          "Do we ship that? Is it ready",
          2,
        ],
        [
          "should we use this question mark, is that right",
          "Should we use this?, is that right",
          2,
        ],
        [
          "do we ship that question mark, at the end",
          "Do we ship that?, at the end",
          2,
        ],
        [
          "can we proceed in good faith question mark is that clear",
          "Can we proceed in good faith? Is that clear",
          2,
        ],
        [
          "quote digest this question mark unquote",
          "Quote digest this? Unquote",
          2,
        ],
      ];

      for (const [raw, expected, commandWordCount] of cases) {
        const cleaned = applyRules(raw);
        expect(cleaned, raw).toBe(expected);
        expect(wordCount(cleaned), raw).toBe(
          wordCount(raw) - commandWordCount,
        );
      }
    });

    it("keeps the v2.2.12 comma-wrapped command shape", () => {
      const raw = "Update, colon, Q3, new line, hey, Sarah, comma";
      const cleaned = applyRules(raw);
      expect(cleaned).toBe("Update: Q3\nHey, Sarah,");
      expect(wordCount(cleaned)).toBe(wordCount(raw) - 4);
    });

    it("unwraps a comma-wrapped mark-name command before noun guards", () => {
      const raw = "good faith, question mark, is that clear";
      const cleaned = applyRules(raw);
      expect(cleaned).toBe("Good faith? Is that clear");
      expect(wordCount(cleaned)).toBe(wordCount(raw) - 2);
    });

    it("keeps a comma-wrapped mark name when the delimiters surround a noun", () => {
      const raw = "got a, question mark, at the end";
      const cleaned = applyRules(raw);
      expect(cleaned).toBe("Got a, question mark, at the end");
      expect(wordCount(cleaned)).toBe(wordCount(raw));
    });

    it("keeps a mark noun while executing its neighboring wrapped command", () => {
      const raw = "I got a, question mark, colon, at the end";
      const cleaned = applyRules(raw);
      expect(cleaned).toBe("I got a question mark: at the end");
      expect(wordCount(cleaned)).toBe(wordCount(raw) - 1);
    });

    it("keeps determiner-shaped mark commands aligned with main", () => {
      const raw = "That question mark, at the end, needs removing";
      const cleaned = applyRules(raw);
      expect(cleaned).toBe("That?, at the end, needs removing");
      expect(wordCount(cleaned)).toBe(wordCount(raw) - 2);
    });

    it("converts period/full stop", () => {
      expect(applyRules("hello world period")).toBe("Hello world.");
    });

    it("converts comma", () => {
      expect(applyRules("first comma second")).toBe("First, second");
    });

    it("converts question mark and exclamation", () => {
      expect(applyRules("what question mark")).toBe("What?");
      expect(applyRules("what questionmark")).toBe("What?");
      expect(applyRules("wow exclamation mark")).toBe("Wow!");
    });

    it("does not duplicate punctuation when STT already appended it", () => {
      expect(applyRules("what question mark?")).toBe("What?");
      expect(applyRules("what, question mark?")).toBe("What?");
      expect(applyRules("wow, exclamation mark!")).toBe("Wow!");
    });

    it("collapses mixed terminal punctuation around dictated question marks", () => {
      expect(applyRules("much better BrainLayer?.")).toBe(
        "Much better BrainLayer?",
      );
      expect(applyRules("much better BrainLayer.?.")).toBe(
        "Much better BrainLayer?",
      );
    });

    it("preserves dictated ellipses before terminal punctuation", () => {
      expect(applyRules("wait ellipsis question mark")).toBe("Wait...?");
      expect(applyRules("wait ellipsis exclamation mark")).toBe("Wait...!");
    });

    it("preserves dictated ellipses after terminal punctuation", () => {
      expect(applyRules("what question mark ellipsis")).toBe("What?...");
      expect(applyRules("wow exclamation mark ellipsis")).toBe("Wow!...");
    });

    it("preserves abbreviation periods before terminal punctuation", () => {
      expect(applyRules("are you from the U.S.?")).toBe(
        "Are you from the U.S.?",
      );
      expect(applyRules("are you from the U.S.?.")).toBe(
        "Are you from the U.S.?",
      );
      expect(applyRules("etc.?")).toBe("Etc.?");
      expect(applyRules("etc.?.")).toBe("Etc.?");
      expect(applyRules("watch out etc.!")).toBe("Watch out etc.!");
      expect(applyRules("watch out etc.!.")).toBe("Watch out etc.!");
    });

    it("preserves abbreviation periods before commas", () => {
      expect(applyRules("Apple Inc., which is huge")).toBe(
        "Apple Inc., which is huge",
      );
      expect(applyRules("Acme Co., yesterday")).toBe("Acme Co., yesterday");
      expect(applyRules("Acme Corp., yesterday")).toBe(
        "Acme Corp., yesterday",
      );
      expect(applyRules("we hired someone with a Ph.D., yeah")).toBe(
        "We hired someone with a Ph.D., yeah",
      );
      expect(applyRules("are you from the U.S., or Canada")).toBe(
        "Are you from the U.S., or Canada",
      );
    });

    it("collapses duplicated commas from STT plus dictated punctuation", () => {
      expect(applyRules("words about,, for fuck's sake")).toBe(
        "Words about, for fuck's sake",
      );
      expect(applyRules("but yeah,, I'm just saying")).toBe(
        "But yeah, I'm just saying",
      );
    });

    it("collapses a decoder's period-comma, but keeps the full stop before a removed filler", () => {
      // Until w130 the filler's comma replaced the full stop here: "a little bit, yeah".
      expect(applyRules("the language should be fixed a little bit. um, yeah")).toBe(
        "The language should be fixed a little bit. Yeah",
      );
      expect(applyRules("the language should be fixed a little bit., yeah")).toBe(
        "The language should be fixed a little bit, yeah",
      );
      expect(applyRules("pi is 3.14. um, yes")).toBe("Pi is 3.14. Yes");
      expect(applyRules("version 3.14., yes")).toBe("Version 3.14, yes");
    });

    it("adds missing spaces around quoted prose", () => {
      expect(
        applyRules(
          'the syllabus shouldn\'t be"What were we through today?"or it should be"What would we talk about today?"We\'re still missing it',
        ),
      ).toBe(
        'The syllabus shouldn\'t be "What were we through today?" or it should be "What would we talk about today?" We\'re still missing it',
      );
      expect(applyRules('the sign says"hello?"then leave')).toBe(
        'The sign says "hello?" then leave',
      );
    });

    it("does not add prose spacing inside quoted code strings", () => {
      expect(
        applyRules(
          "condition question mark double quote yes double quote colon double quote no double quote",
        ),
      ).toBe('Condition?"yes":"no"');
      expect(applyRules('x="y?"z')).toBe('X="y?"z');
      expect(applyRules('x+"y?"z')).toBe('X+"y?"z');
      expect(applyRules('r"hello?"')).toBe('R"hello?"');
      expect(applyRules('path=r"c:?"')).toBe('Path=r"c:?"');
      expect(applyRules('br"hello?"')).toBe('Br"hello?"');
      expect(applyRules('path=rb"c:?"')).toBe('Path=rb"c:?"');
      expect(applyRules('for"What?"')).toBe('For "What?"');
    });

    it("preserves single commas from ordinary STT punctuation", () => {
      expect(applyRules("a very long, feedback")).toBe(
        "A very long, feedback",
      );
    });

    it("normalizes dictated comma before terminal punctuation", () => {
      expect(applyRules("foo comma question mark bar")).toBe("Foo? Bar");
      expect(applyRules("foo comma exclamation mark bar")).toBe("Foo! Bar");
    });

    it("converts open/close paren", () => {
      expect(applyRules("open paren value close paren")).toBe("(value)");
    });

    it("converts colon and semicolon", () => {
      expect(applyRules("key colon value")).toBe("Key: value");
      expect(applyRules("first semicolon second")).toBe("First; second");
    });

    it("converts arrow", () => {
      expect(applyRules("input arrow output")).toBe("Input => output");
    });

    it("converts new line", () => {
      expect(applyRules("line one new line line two")).toContain("\n");
    });

    it("converts backtick", () => {
      expect(applyRules("backtick code backtick")).toBe("`code`");
    });

    it("converts multi-word operators before shorter operator phrases", () => {
      expect(applyRules("if value double equals null")).toBe("If value == null");
      expect(applyRules("if value triple equals undefined")).toBe(
        "If value === undefined",
      );
      expect(applyRules("if value not equals zero")).toBe("If value != 0");
      expect(applyRules("left double pipe right")).toBe("Left || right");
    });
  });

  // --- Stage 3: Case formatting commands ---
  describe("case formatting", () => {
    it("keeps a name and its following instruction separate across filler commas", () => {
      const result = applyRules("Use camel case created at, um, do not change the type.");
      expect(result.split(", ")).toEqual(["Use createdAt", "do not change the type."]);
    });

    it("cleans fillers normally outside an active casing command", () => {
      expect(applyRules("Use camel case field id, meet at, um, noon.")).toBe("Use fieldId, meet at noon.");
      expect(applyRules("Use camel um case created at, um, noon.")).toBe("Use camel case created at noon.");
      expect(applyRules("Use camel case created at, um, noon.", { disabledStages: new Set(["caseFormatting"]) }))
        .toBe("Use camel case created at noon.");
    });

    it("does not add a delimiter inside a name or after the last word", () => {
      expect(applyRules("Use camel case updated um at.")).toBe("Use updatedAt.");
      expect(applyRules("Use camel case updated at, um")).toBe("Use updatedAt");
    });

    it("camel case", () => {
      // Case commands produce their own casing — auto-cap doesn't override
      // because the result starts with lowercase, but auto-cap capitalizes first char
      const result = applyRules("camel case foo bar baz");
      // Auto-cap makes first char uppercase, but camelCase starts lowercase
      // The rule engine runs case formatting before auto-cap
      expect(result).toMatch(/fooBarBaz/i);
    });

    it("snake case", () => {
      const result = applyRules("snake case foo bar baz");
      expect(result.toLowerCase()).toContain("foo_bar_baz");
    });

    it("pascal case", () => {
      expect(applyRules("pascal case foo bar")).toBe("FooBar");
    });

    it("kebab case", () => {
      const result = applyRules("kebab case foo bar");
      expect(result.toLowerCase()).toContain("foo-bar");
    });

    it("upper case / all caps", () => {
      expect(applyRules("all caps hello world")).toBe("HELLO WORLD");
    });
  });

  // --- Stage 4: Number formatting ---
  describe("number formatting", () => {
    it("converts simple numbers", () => {
      // "forty two" → "42", auto-cap doesn't affect numbers
      expect(applyRules("forty two")).toBe("42");
    });

    it("converts larger numbers", () => {
      expect(applyRules("one hundred twenty three")).toBe("123");
    });

    it("converts zero through ten", () => {
      expect(applyRules("zero")).toBe("0");
      expect(applyRules("ten")).toBe("10");
    });

    // Whisper emits its own newlines in raw text (segment breaks), and the
    // spoken "new line" command adds more. Number formatting used to tokenise
    // the whole transcript on /\s+/ and re-join on " ", which folded every one
    // of them away.
    it("keeps newlines that are already in the text", () => {
      expect(applyRules("line one\nline two")).toBe("Line 1\nLine 2");
    });

    it("never merges number words across a newline", () => {
      // Same words on one line still combine into a single number.
      expect(applyRules("one thousand two hundred")).toBe("1200");
      // Split across a line break they are two separate numbers.
      expect(applyRules("one thousand\ntwo hundred")).toBe("1000\n200");
    });

    it("keeps every newline in a multi-line transcript", () => {
      expect(applyRules("first line here\nsecond line here\nthird line")).toBe(
        "First line here\nSecond line here\nThird line",
      );
    });

    it("keeps blank lines between paragraphs", () => {
      expect(applyRules("hello\n\nworld")).toBe("Hello\n\nWorld");
    });

    it("still combines number words separated by a tab", () => {
      expect(applyRules("forty\ttwo")).toBe("42");
    });

    it("drops the space whisper leaves after its own segment break", () => {
      expect(applyRules("first thing.\n and then the next thing.")).toBe(
        "First thing.\nAnd then the next thing.",
      );
    });
  });

  // --- Stage 5: Tech vocabulary ---
  describe("tech vocabulary", () => {
    it("corrects common dev terms", () => {
      expect(applyRules("type script")).toBe("TypeScript");
      expect(applyRules("java script")).toBe("JavaScript");
    });

    it("corrects React hooks", () => {
      // useEffect starts with lowercase, auto-cap may capitalize it
      const result = applyRules("use effect");
      expect(result.toLowerCase()).toBe("useeffect");
    });

    it("corrects framework names", () => {
      expect(applyRules("next js")).toBe("Next.js");
      expect(applyRules("node js")).toBe("Node.js");
    });
  });

  describe("Phase 7 code-token preservation", () => {
    it("preserves common code tokens before punctuation cleanup", () => {
      expect(
        preserveCodeTokens("open paren foo bar close paren dot map"),
      ).toBe("(foo bar).map");
    });

    it("preserves hook and identifier tokens in mixed dictation", () => {
      const result = applyRules("תשתמש ב use effect בשביל on click handler");
      expect(result).toContain("useEffect");
      expect(result).toContain("onClick");
    });

    it("preserves lower-camel code terms at sentence starts", () => {
      expect(applyRules("use effect should rerun")).toBe(
        "useEffect should rerun",
      );
      expect(applyRules("on click handler should call use callback")).toBe(
        "onClick handler should call useCallback",
      );
      expect(applyRules("first sentence. use state keeps the count")).toBe(
        "First sentence. useState keeps the count",
      );
    });
  });

  // --- Stage 6: Auto-capitalization ---
  describe("auto-capitalization", () => {
    it("capitalizes first word", () => {
      expect(applyRules("hello world")).toBe("Hello world");
    });

    it("capitalizes after period", () => {
      expect(applyRules("first sentence. second sentence")).toBe(
        "First sentence. Second sentence",
      );
    });

    it("capitalizes after question mark", () => {
      expect(applyRules("what? something else")).toBe("What? Something else");
    });

    it("capitalizes common I contractions", () => {
      expect(applyRules("i'll check if i've finished")).toBe(
        "I'll check if I've finished",
      );
    });

    it("preserves code index variables while capitalizing prose pronouns", () => {
      expect(applyRules("array open bracket i close bracket equals value")).toBe(
        "Array [i] = value",
      );
      expect(applyRules("let i equals zero")).toBe("Let i = 0");
      expect(applyRules("if i can fix it")).toBe("If I can fix it");
    });
  });

  describe("stage toggles", () => {
    it("does not normalize percent phrases when number formatting is disabled", () => {
      const config: RulesConfig = {
        disabledStages: new Set(["numbers"]),
      };

      expect(applyRules("i'm 100 sure", config)).toBe("I'm 100 sure");
    });
  });

  describe("percent phrase normalization", () => {
    it("normalizes common confidence percentages without corrupting ordinary sure phrases", () => {
      expect(applyRules("i'm 100 sure")).toBe("I'm 100% sure");
      expect(applyRules("i am a hundred percent period")).toBe("I am 100%.");
      expect(applyRules("this is a hundred percent reliable fix")).toBe(
        "This is a 100% reliable fix",
      );
      expect(applyRules("two sure ways")).toBe("2 sure ways");
    });
  });

  // --- Stage 7: Custom aliases ---
  describe("custom aliases", () => {
    it("does not rewrite a longer alias's replacement with a shorter source", () => {
      expect(applyRules("apple pie", {
        aliases: { apple: "Application", "apple pie": "Apple Inc" },
      })).toBe("Apple Inc");
      expect(applyRules("apple pie and apple", {
        aliases: { apple: "Application", "apple pie": "Apple Inc" },
      })).toBe("Apple Inc and Application");
    });
    it("applies custom aliases", () => {
      const config: RulesConfig = {
        aliases: {
          "brain layer": "BrainLayer",
          "voice bar": "VoiceBar",
        },
      };
      expect(
        applyRules("the brain layer is connected to voice bar", config),
      ).toBe("The BrainLayer is connected to VoiceBar");
    });

    it("does not infer Hebrew proclitic rules for generic aliases", () => {
      const config: RulesConfig = {
        aliases: { "ריאקט נייטיב": "React" },
      };

      expect(applyRules("ריאקט נייטיב", config)).toBe("React");
      expect(applyRules("בריאקט נייטיב", config)).toBe("בריאקט נייטיב");
    });
  });

  // --- Performance ---
  describe("performance", () => {
    it("runs in under 5ms for typical input", () => {
      const input =
        "um basically I think the function should uh take the use state hook and like return the value comma you know comma with the type script interface";
      const start = performance.now();
      for (let i = 0; i < 100; i++) {
        applyRules(input);
      }
      const elapsed = performance.now() - start;
      const perCall = elapsed / 100;
      expect(perCall).toBeLessThan(5);
    });
  });
});
