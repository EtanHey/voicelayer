import { sttTestPaths } from "./setup/stt-env";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { TEST_TMP } from "./setup/test-tmp";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
import syntheticSeed from "./fixtures/personal-vocabulary-seed.json";
import { tmpdir } from "os";
import { join } from "path";
import {
  cleanupTranscriptionText,
  getSTTVocabularyPrompt,
} from "../stt-cleanup";
import {
  addAlias,
  setPromptPolicy,
  type STTDictionaryEntry,
} from "../stt-vocabulary-store";

describe("stt-cleanup", () => {
  // Personal examples use an isolated synthetic user store, never bundled aliases.
  let personalRoot: string;
  let previousVocabularyPath: string | undefined;
  beforeAll(() => {
    previousVocabularyPath = process.env.QA_VOICE_STT_VOCABULARY_PATH;
    personalRoot = mkdtempSync(join(TEST_TMP, "personal-cleanup-"));
    process.env.QA_VOICE_STT_VOCABULARY_PATH = join(personalRoot, "vocab.json");
    writeFileSync(`${process.env.QA_VOICE_STT_VOCABULARY_PATH}.seed.json`, JSON.stringify(syntheticSeed));
  });
  afterAll(() => {
    rmSync(personalRoot, { recursive: true, force: true });
    if (previousVocabularyPath === undefined) {
      delete process.env.QA_VOICE_STT_VOCABULARY_PATH;
    } else {
      process.env.QA_VOICE_STT_VOCABULARY_PATH = previousVocabularyPath;
    }
  });

  it("preserves unbracketed short speech and rejects structured non-speech labels", () => {
    expect(cleanupTranscriptionText("thank you")).not.toBe("");
    expect(cleanupTranscriptionText("Thank you.")).not.toBe("");
    expect(cleanupTranscriptionText("thanks for watching")).not.toBe("");
    expect(cleanupTranscriptionText("[BLANK_AUDIO]")).toBe("");
    expect(cleanupTranscriptionText("[Music playing]")).toBe("");
    expect(cleanupTranscriptionText("subtitle by rev dot com")).not.toBe("");
    expect(cleanupTranscriptionText("sad music")).not.toBe("");
    expect(cleanupTranscriptionText("Oh, my God.")).not.toBe("");
    expect(cleanupTranscriptionText("- Oh, my God.")).not.toBe("");
    expect(cleanupTranscriptionText("-")).toBe("");
    expect(cleanupTranscriptionText("(Music)")).toBe("");
    expect(cleanupTranscriptionText("[music]")).toBe("");
    expect(cleanupTranscriptionText("[music>")).not.toBe("");
    expect(
      cleanupTranscriptionText("thanks for watching this failing test"),
    ).not.toBe("");
    expect(cleanupTranscriptionText("...")).toBe("");
  });

  it("preserves intentional short syntax dictation", () => {
    expect(cleanupTranscriptionText("/ foo")).toBe("/ foo");
    expect(cleanupTranscriptionText("@name")).toBe("@name");
    expect(cleanupTranscriptionText("?")).toBe("?");
    expect(cleanupTranscriptionText("- word")).toBe("- word");
    expect(cleanupTranscriptionText("yes")).not.toBe("");
  });

  it("preserves exact canonical casing for product and agent aliases", () => {
    const cleaned = cleanupTranscriptionText(
      "fixtureVariant33 opened fixtureVariant8 in whisper flow",
    );

    expect(cleaned).toContain("vTerm3");
    expect(cleaned).toContain("vTerm6");
    expect(cleaned).toContain("Wispr Flow");
    expect(cleaned).not.toContain("VTerm3");
  });

  it("normalizes vTerm10 layer aliases without splitting the entity names", () => {
    const cleaned = cleanupTranscriptionText(
      "send a new fixtureVariant6 to compare fixtureVariant7, fixtureVariant8, and fixtureVariant9",
    );

    expect(cleaned).toBe(
      "Send a new vTerm4 to compare vTerm5, vTerm6, and vTerm7",
    );
  });

  it("normalizes synthetic spoken-form alias combinations", () => {
    const cleaned = cleanupTranscriptionText(
      "fixture whisperflow fixtureVariant27 fixtureVariant29 fixtureVariant35 seamux cee mux karabiner example",
    );

    expect(cleaned).toContain("Wispr Flow");
    expect(cleaned).toContain("vTerm3");
    expect(cleaned).toContain("vTerm8");
    expect(cleaned).toContain("cmux");
    expect(cleaned).toContain("Karabiner");
    expect(cleaned).not.toContain("Whisperflow");
    expect(cleaned).not.toContain("fixtureVariant29");
    expect(cleaned).not.toContain("Seamux");
  });

  it("normalizes aliases in synthetic command fixtures", () => {
    const cases: Array<[input: string, expected: string]> = [
      ["fixture uses fixtureVariant3 now", "Fixture uses vTerm2 now"],
      ["fixture uses fixtureVariant4 now", "Fixture uses vTerm2 now"],
      ["fixture uses fixtureVariant2 now", "Fixture uses vTerm2 now"],
      ["fixture uses fixtureVariant1 now", "Fixture uses vTerm1 now"],
      ["fixture uses tailscale now", "Fixture uses Tailscale now"],
      ["fixture uses olama now", "Fixture uses Ollama now"],
      ["fixture uses comfy ui now", "Fixture uses ComfyUI now"],
      ["fixture uses notebook lm now", "Fixture uses NotebookLM now"],
      ["fixture uses notebook l m now", "Fixture uses NotebookLM now"],
      ["fixture uses notebook-lm now", "Fixture uses NotebookLM now"],
      ["fixture uses chroma db now", "Fixture uses ChromaDB now"],
      ["fixture uses carpathy now", "Fixture uses Karpathy now"],
      ["fixture uses fts5 now", "Fixture uses FTS5 now"],
      ["fixture uses fts 5 now", "Fixture uses FTS5 now"],
      ["fixture uses rrf now", "Fixture uses RRF now"],
      ["fixture uses esculite now", "Fixture uses SQLite now"],
      ["fixture uses sq lite now", "Fixture uses SQLite now"],
      ["fixture uses quen 3 now", "Fixture uses Qwen3 now"],
      ["fixture uses qwen 3 now", "Fixture uses Qwen3 now"],
      ["fixture uses quen 3 tts now", "Fixture uses Qwen3 TTS now"],
      ["fixture uses qwen 3 tts now", "Fixture uses Qwen3 TTS now"],
      ["fixture uses gwen engine now", "Fixture uses Qwen engine now"],
      ["fixture uses claw.md now", "Fixture uses CLAUDE.md now"],
      ["fixture uses claw dot md now", "Fixture uses CLAUDE.md now"],
      ["fixture uses clawed desktop now", "Fixture uses Claude Desktop now"],
      ["fixture uses claw desktop now", "Fixture uses Claude Desktop now"],
      ["fixture uses fixtureVariant5 now", "Fixture uses vTerm3 now"],
      ["fixture uses cmuxs now", "Fixture uses cmux now"],
      [
        "fixture uses if they eyes bg large now",
        "Fixture uses Ivrit AI's BG Large now",
      ],
    ];

    for (const [input, expected] of cases) {
      expect(cleanupTranscriptionText(input), input).toBe(expected);
    }
  });

  it("cleans vTerm9 spoken forms used in agent routing", () => {
    expect(
      cleanupTranscriptionText("ask fixtureVariant13 to watch the pr loop"),
    ).toBe("Ask vTerm9 to watch the pr loop");
    expect(cleanupTranscriptionText("tell fixtureVariant15 to review the pr")).toBe(
      "Tell vTerm9 to review the pr",
    );
  });

  it("normalizes vTerm10 spawn flags glued onto an agent token", () => {
    // Whisper renders dictated "-s -c" as an upper-cased, space-less suffix
    // ("-S-C") glued to the camelCase agent identifier. Synthetic fixtures
    // exercise both the glued suffix and canonicalization before splitting.
    expect(cleanupTranscriptionText("vTerm6-S")).toBe(
      "vTerm6 -s",
    );
    expect(cleanupTranscriptionText("vTerm6-S-C")).toBe(
      "vTerm6 -s -c",
    );
    // A synthetic sentence preserves surrounding prose while splitting flags.
    expect(
      cleanupTranscriptionText("Fixture ready. sampleproject vTerm3-S-C"),
    ).toBe("Fixture ready. Sampleproject vTerm3 -s -c");
    // A glued identifier is a literal, not the stored whole alias. Flag
    // spacing still normalizes without substituting the agent name.
    expect(cleanupTranscriptionText("fixtureVariant8-S-C")).toBe(
      "fixtureVariant8 -s -c",
    );
  });

  it("normalizes loosely-spaced vTerm10 spawn flags after an agent token", () => {
    expect(cleanupTranscriptionText("vTerm6 - S - C")).toBe(
      "vTerm6 -s -c",
    );
    expect(cleanupTranscriptionText("vTerm3 dash s dash c")).toBe(
      "vTerm3 -s -c",
    );
    expect(cleanupTranscriptionText("vTerm11 -w")).toBe(
      "vTerm11 -w",
    );
  });

  it("does not touch dash-letter flags or letters in ordinary prose", () => {
    expect(cleanupTranscriptionText("remember to pass the -s flag")).toBe(
      "Remember to pass the -s flag",
    );
    expect(cleanupTranscriptionText("we can do plan A or plan C")).toBe(
      "We can do plan A or plan C",
    );
    expect(cleanupTranscriptionText("the build is -S today")).not.toContain(
      "-s",
    );
  });

  it("preserves mixed Hebrew and lower-case dev dictation", () => {
    expect(cleanupTranscriptionText("use effect לא עובד")).toBe(
      "useEffect לא עובד",
    );
    expect(cleanupTranscriptionText("on click handler שבור")).toBe(
      "onClick handler שבור",
    );
    expect(cleanupTranscriptionText("bun test נכשל")).toBe("bun test נכשל");
  });

  it("cleans high-confidence Hebrew dev loanwords without romanizing normal prose", () => {
    expect(cleanupTranscriptionText("תעשה פוש לברנץ ותפתח פול ריקווסט")).toBe(
      "תעשה push ל-branch ותפתח Pull Request",
    );
    expect(cleanupTranscriptionText("צריך פונקציה חדשה עם טסטים")).toBe(
      "צריך פונקציה חדשה עם טסטים",
    );
  });

  it("cleans path-token spacing in a synthetic path fixture", () => {
    expect(
      cleanupTranscriptionText(
        "Fixture directory is under -, is it ~ /.sample - cache / index, ready.",
      ),
    ).toBe("Fixture directory is under ~/.sample-cache/index, ready.");
    expect(cleanupTranscriptionText("keep the and/or wording")).toBe(
      "Keep the and/or wording",
    );
  });

  it("preserves leading-dot filename tokens as separate tokens", () => {
    expect(
      cleanupTranscriptionText("Fixture loads the .at file. Thank you."),
    ).toBe("Fixture loads the .at file. Thank you.");
    expect(cleanupTranscriptionText("Use the .env file next.")).toBe(
      "Use the .env file next.",
    );
  });

  it("seeds Hebrew script preserved terms for tax and location dictation", () => {
    expect(cleanupTranscriptionText("fixtureVariant64")).toBe("vTerm19");
    expect(cleanupTranscriptionText("fixtureVariant66")).toBe("vTerm20");
    expect(cleanupTranscriptionText("fixtureVariant69")).toBe("vTerm21");
    expect(cleanupTranscriptionText("fixtureVariant65 fixtureVariant68")).toBe(
      "vTerm19 בvTerm20",
    );
  });

  it("keeps Hebrew discourse markers while removing acoustic fillers", () => {
    expect(cleanupTranscriptionText("אני רוצה כאילו שזה יישאר בעברית")).toBe(
      "אני רוצה כאילו שזה יישאר בעברית",
    );
    expect(cleanupTranscriptionText("אמ אני חושב אה שזה עובד")).toBe(
      "אני חושב שזה עובד",
    );
  });

  it("does not corrupt Hebrew words that start with אמ/אה (regression: אמש 'last night')", () => {
    // The filler regex must not match the prefix of legitimate words like
    // אמש (last night) or אהבה (love). Previously the lookahead
    // `(?=\s|ש|$)` allowed `אמ` in `אמש` to match, leaving a stray `ש`.
    expect(cleanupTranscriptionText("ראיתי אותו אמש")).toBe("ראיתי אותו אמש");
    expect(cleanupTranscriptionText("לפני אמש פגשתי")).toBe("לפני אמש פגשתי");
    expect(cleanupTranscriptionText("אהבה לכל")).toBe("אהבה לכל");
  });

  describe("personal contact aliases from the vocabulary store", () => {
    const entries: STTDictionaryEntry[] = [
      { canonical: "Vela", variants: ["vella"], prompt: "exclude" },
      { canonical: "Noria", variants: ["noriya"], prompt: "exclude" },
      {
        canonical: "Zerina",
        variants: ["zerena", "zarina", "zee rina", "zerinah"],
        prompt: "reserve",
        prompt_after: "CLAUDE.md",
        prompt_order: 0,
        prompt_user: false,
      },
      {
        canonical: "TalVyn",
        variants: ["sending", "talvin", "talvine", "tal vyn"],
        prompt: "reserve",
        prompt_after: "CLAUDE.md",
        prompt_order: 1,
        prompt_user: false,
      },
    ];
    // One case per migrated alias shape, including the case-only self alias.
    const cases = entries.flatMap(({ canonical, variants }) =>
      variants.map((variant) => [variant, canonical] as const),
    );
    cases.push(["talvyn", "TalVyn"]);
    let directory: string;
    let env: { QA_VOICE_STT_VOCABULARY_PATH: string; QA_VOICE_STT_COMMANDS_DIR: string };
    beforeAll(() => {
      directory = mkdtempSync(join(tmpdir(), "voicelayer-contact-aliases-"));
      env = {
        QA_VOICE_STT_VOCABULARY_PATH: join(directory, "vocabulary.json"),
        QA_VOICE_STT_COMMANDS_DIR: "",
      };
      for (const entry of entries) {
        const { canonical, variants } = entry;
        for (const variant of variants) {
          addAlias({ from: variant, to: canonical }, { path: env.QA_VOICE_STT_VOCABULARY_PATH });
        }
        setPromptPolicy(canonical, entry, { path: env.QA_VOICE_STT_VOCABULARY_PATH });
      }
    });
    afterAll(() => rmSync(directory, { recursive: true, force: true }));

    for (const [variant, canonical] of cases) {
      it(`corrects stored variant ${variant} without losing surrounding words`, () => {
        const storedAlias = entries.some((entry) => entry.variants.includes(variant));
        const contexts = [
          [`${variant} called today`, `${canonical} called today`],
          [`please call ${variant} today`, `Please call ${canonical} today`],
          [`please call ${variant}`, `Please call ${canonical}`],
          [`please call ${variant}.`, `Please call ${canonical}.`],
          [`please call ${variant}, then wait`, `Please call ${canonical}, then wait`],
          [`${variant}'s message`, `${storedAlias ? canonical : variant[0].toUpperCase() + variant.slice(1)}'s message`],
          [`please check ${variant}’s message`, `Please check ${storedAlias ? canonical : variant}’s message`],
          [`שלום ${variant} עכשיו`, `שלום ${canonical} עכשיו`],
          [`please call ${variant.toUpperCase()}`, `Please call ${canonical}`],
        ];
        for (const [input, expected] of contexts) {
          expect(cleanupTranscriptionText(input, env), input).toBe(expected);
        }
        expect(cleanupTranscriptionText(`please call ${variant}`, {
          QA_VOICE_STT_VOCABULARY_PATH: "",
          QA_VOICE_STT_COMMANDS_DIR: "",
        })).toBe(`Please call ${variant}`);
        expect(cleanupTranscriptionText(`שלום${variant}`, env)).toBe(`שלום${variant}`);
        expect(cleanupTranscriptionText(`${variant}שלום`, env)).toBe(
          `${variant[0].toUpperCase()}${variant.slice(1)}שלום`,
        );
      });
    }

    it("keeps synthetic contacts distinct when variants occur together", () => {
      expect(cleanupTranscriptionText(cases.map(([variant]) => variant).join(" "), env))
        .toBe(cases.map(([, canonical]) => canonical).join(" "));
    });

    it("keeps cleanup-only contacts excluded and reserved contacts in their prompt slots", () => {
      const prompt = getSTTVocabularyPrompt(env).split(", ");
      const bundled = getSTTVocabularyPrompt({
        QA_VOICE_STT_VOCABULARY_PATH: "",
        QA_VOICE_STT_COMMANDS_DIR: "",
      }).split(", ");
      for (const { canonical, prompt: policy } of entries) {
        if (policy === "exclude") expect(prompt).not.toContain(canonical);
        else expect(prompt).toContain(canonical);
        expect(bundled).not.toContain(canonical);
      }
      const anchor = prompt.indexOf("CLAUDE.md");
      expect(prompt.slice(anchor + 1, anchor + 3)).toEqual(["Zerina", "TalVyn"]);
    });
  });

  it("biases STT toward project and domain vocabulary", () => {
    const prompt = getSTTVocabularyPrompt();

    expect(prompt).toContain("cmux");
    expect(prompt).toContain("vTerm2");
    expect(prompt).toContain("VoiceLayer");
    expect(prompt).toContain("vTerm14");
    expect(prompt).toContain("T3 Code");
    expect(prompt).toContain("vTerm15");
    expect(prompt).toContain("vTerm16");
    expect(prompt).toContain("Apple Container");
    expect(prompt).toContain("Docker");
    expect(prompt).toContain("Telegram");
    expect(prompt).toContain("WhatsApp");
    expect(prompt).toContain("vTerm17");
    expect(prompt).toContain("vTerm18");
    expect(prompt).toContain("vTerm19");
    expect(prompt).toContain("vTerm20");
    expect(prompt).toContain("vTerm21");
    expect(prompt).not.toContain("kilos");
    expect(prompt).not.toContain("fixtureVariant58");
    expect(prompt).not.toContain("fixtureVariant58");
  });

  it("caps the STT vocabulary prompt at the whisper initial-prompt budget", () => {
    // Constitution DNV#12: never exceed ~224 whisper tokens (~900 chars) in the
    // vocabulary/initial prompt. whisper silently truncates an oversized prompt
    // AND an over-stuffed prompt degrades decode quality.
    const commandsDir = mkdtempSync(
      join(tmpdir(), "voicelayer-stt-prompt-cap-"),
    );
    try {
      // Mock 60+ installed slash-commands plus a fat user vocabulary snapshot to
      // force the assembled term list far past the budget.
      for (let i = 0; i < 60; i += 1) {
        symlinkSync(
          "/dev/null",
          join(commandsDir, `installed-command-number-${i}.md`),
        );
      }
      const snapshotPath = join(commandsDir, "snapshot.json");
      // A realistic curated user vocabulary (a handful of terms) plus the full
      // builtin set plus 60 installed slash-commands still vastly exceeds the
      // budget without the cap (~4400 chars in the real environment).
      const userPromptTerms = ["Domica", "SongScript", "Mehayom", "TechGym"];
      Bun.write(
        snapshotPath,
        JSON.stringify({ prompt_terms: userPromptTerms, aliases: [] }),
      );

      const env = {
        QA_VOICE_STT_VOCABULARY_PATH: snapshotPath,
        QA_VOICE_STT_COMMANDS_DIR: commandsDir,
      } as const;

      const prompt = getSTTVocabularyPrompt(env);

      expect(prompt.length).toBeLessThanOrEqual(900);

      // ~224 token budget: estimate via the conservative whitespace/char heuristic.
      const estimatedTokens = Math.ceil(prompt.length / 4);
      expect(estimatedTokens).toBeLessThanOrEqual(224);

      // High-value proper nouns whisper mishears MUST survive the cap.
      expect(prompt).toContain("VoiceLayer");
      expect(prompt).toContain("Tailscale");

      // Slash-command "/..." entries must NOT consume the scarce decode budget.
      expect(prompt).not.toContain("/installed-command-number");
      for (const term of prompt.split(", ")) {
        expect(term.startsWith("/")).toBe(false);
      }
    } finally {
      rmSync(commandsDir, { recursive: true, force: true });
    }
  });

  it("prioritizes user prompt_terms when capping the vocabulary prompt", () => {
    const commandsDir = mkdtempSync(
      join(tmpdir(), "voicelayer-stt-prompt-cap-priority-"),
    );
    try {
      const snapshotPath = join(commandsDir, "snapshot.json");
      Bun.write(
        snapshotPath,
        JSON.stringify({
          prompt_terms: ["Domica", "SongScript"],
          aliases: [],
        }),
      );

      const env = {
        QA_VOICE_STT_VOCABULARY_PATH: snapshotPath,
        QA_VOICE_STT_COMMANDS_DIR: commandsDir,
      } as const;

      const prompt = getSTTVocabularyPrompt(env);
      expect(prompt.length).toBeLessThanOrEqual(900);
      // User-curated terms have highest priority — always retained.
      expect(prompt).toContain("Domica");
      expect(prompt).toContain("SongScript");
    } finally {
      rmSync(commandsDir, { recursive: true, force: true });
    }
  });

  it("never throws on empty or oversized vocabulary inputs", () => {
    expect(() =>
      getSTTVocabularyPrompt({
        QA_VOICE_STT_VOCABULARY_PATH: "",
        QA_VOICE_STT_COMMANDS_DIR: "",
      }),
    ).not.toThrow();

    const commandsDir = mkdtempSync(
      join(tmpdir(), "voicelayer-stt-prompt-cap-empty-"),
    );
    try {
      const snapshotPath = join(commandsDir, "snapshot.json");
      Bun.write(
        snapshotPath,
        JSON.stringify({
          prompt_terms: Array.from(
            { length: 500 },
            (_unused, i) => `HugeTerm${i}`,
          ),
          aliases: [],
        }),
      );
      const env = {
        QA_VOICE_STT_VOCABULARY_PATH: snapshotPath,
        QA_VOICE_STT_COMMANDS_DIR: commandsDir,
      } as const;
      expect(() => getSTTVocabularyPrompt(env)).not.toThrow();
      expect(getSTTVocabularyPrompt(env).length).toBeLessThanOrEqual(900);
    } finally {
      rmSync(commandsDir, { recursive: true, force: true });
    }
  });

  it("loads prompt terms from the VoiceBar vocabulary snapshot", async () => {
    const snapshotPath = `${TEST_TMP}/voicelayer-stt-vocabulary-prompt-test.json`;
    await Bun.write(
      snapshotPath,
      JSON.stringify({
        entries: [
          { canonical: "Domica", variants: [] },
          { canonical: "SongScript", variants: [] },
        ],
      }),
    );

    const prompt = getSTTVocabularyPrompt({
      QA_VOICE_STT_VOCABULARY_PATH: snapshotPath,
    });

    expect(prompt).toContain("Domica");
    expect(prompt).toContain("SongScript");
    expect(prompt).toContain("cmux");
  });

  it("keeps cleanup-only phrase aliases out of the STT vocabulary prompt", () => {
    const prompt = getSTTVocabularyPrompt({
      QA_VOICE_STT_VOCABULARY_PATH: "",
    });

    expect(prompt).not.toContain("still expect VoiceLayer to keep");
    expect(prompt).not.toContain("real tail of the sentence");
    expect(prompt).toContain("VoiceLayer");
  });

  it("allows callers to disable the VoiceBar vocabulary snapshot", async () => {
    const snapshotPath = `${TEST_TMP}/voicelayer-stt-vocabulary-disabled-test.json`;
    await Bun.write(
      snapshotPath,
      JSON.stringify({
        entries: [{ canonical: "Domica", variants: ["domekin"] }],
      }),
    );

    expect(
      getSTTVocabularyPrompt({
        QA_VOICE_STT_VOCABULARY_PATH: "",
      }),
    ).not.toContain("Domica");
    expect(
      cleanupTranscriptionText("use domekin", {
        QA_VOICE_STT_COMMANDS_DIR: process.env.QA_VOICE_STT_COMMANDS_DIR,
        QA_VOICE_STT_VOCABULARY_PATH: "",
      }),
    ).toBe("Use domekin");
    expect(
      getSTTVocabularyPrompt({
        QA_VOICE_STT_VOCABULARY_PATH: snapshotPath,
      }),
    ).toContain("Domica");
  });

  it("applies aliases from the VoiceBar vocabulary snapshot", async () => {
    const snapshotPath = `${TEST_TMP}/voicelayer-stt-vocabulary-alias-test.json`;
    await Bun.write(
      snapshotPath,
      JSON.stringify({
        entries: [
          { canonical: "Domica", variants: ["domekin"] },
          { canonical: "SongScript", variants: ["song strip"] },
        ],
      }),
    );

    expect(
      cleanupTranscriptionText("use domekin and song strip", {
        QA_VOICE_STT_COMMANDS_DIR: process.env.QA_VOICE_STT_COMMANDS_DIR,
        QA_VOICE_STT_VOCABULARY_PATH: snapshotPath,
      }),
    ).toBe("Use Domica and SongScript");
  });

  it("renders known Hebrew phonetic tech terms in Latin without changing word count", () => {
    const cases: Array<[string, string]> = [
      ["פול סטאק", "Full Stack"],
      ["פרונט-אנד", "Front-end"],
      ["לפרונט-אנד", "ל-Front-end"],
      ["בקאנד", "Back-end"],
      ["בבק'אנד", "ב-Back-end"],
      [
        "הייתי Full Stack ועשיתי גם פרונט וגם בק",
        "הייתי Full Stack ועשיתי גם Front וגם Back",
      ],
      ["גאו", "Go"],
      ["בגאו", "ב-Go"],
      ["מגאו", "מ-Go"],
      ["ובגאו", "וב-Go"],
      // The context cue is rewritten (גאו → Go) before בק is gated; the
      // gate must still see the cue the speaker said.
      ["כתבתי גאו וגם בק", "כתבתי Go וגם Back"],
      ["פיגמה", "Figma"],
      ["ובפיגמה", "וב-Figma"],
      ["ריאקט נייטיב", "React Native"],
      ["לסו ולט", "ל Svelte"],
      ["עברנו מ-Svelte לבבל ואז ל-Next.js", "עברנו מ-Svelte ל-Bubble ואז ל-Next.js"],
      ["קוברנטיס", "Kubernetes"],
      ["ולפרונט-אנד", "ול-Front-end"],
    ];
    const countWords = (text: string): number => text.trim().split(/\s+/u).length;

    for (const [input, expected] of cases) {
      const cleaned = cleanupTranscriptionText(input);
      expect(cleaned, input).toBe(expected);
      expect(countWords(cleaned), input).toBe(countWords(input));
    }
  });

  it("limits Hebrew-to-Latin aliases to whole known terms", () => {
    expect(
      cleanupTranscriptionText(
        "שלום הייתי מפתח פול סטאק עם פיגמה וכל הטקסט מסביב נשאר",
      ),
    ).toBe("שלום הייתי מפתח Full Stack עם Figma וכל הטקסט מסביב נשאר");
    expect(cleanupTranscriptionText("סופרונט-אנד ומגאומטריה")).toBe(
      "סופרונט-אנד ומגאומטריה",
    );
    expect(cleanupTranscriptionText("הפון ואורפסטא")).toBe("הפון ואורפסטא");
    expect(cleanupTranscriptionText("נסענו לבבל העתיקה דרך הפרונט")).toBe(
      "נסענו לבבל העתיקה דרך הפרונט",
    );
    expect(
      cleanupTranscriptionText(
        "I use Full Stack, Front-end, Go, Figma, React Native, Svelte, Bubble, and Kubernetes",
      ),
    ).toBe(
      "I use Full Stack, Front-end, Go, Figma, React Native, Svelte, Bubble, and Kubernetes",
    );
  });

  it("keeps Hebrew-to-Latin cleanup aliases out of the decoder prompt", () => {
    const prompt = getSTTVocabularyPrompt({
      QA_VOICE_STT_VOCABULARY_PATH: "",
      QA_VOICE_STT_COMMANDS_DIR: "",
    });

    for (const term of [
      "Full Stack",
      "Front-end",
      "Back-end",
      "Figma",
      "React Native",
      "Svelte",
      "Bubble",
      "Kubernetes",
    ]) {
      expect(prompt, term).not.toContain(term);
    }
  });

  it("loads an alias added after a missing snapshot on the next transcription", () => {
    const tempDir = mkdtempSync(
      join(tmpdir(), "voicelayer-stt-vocabulary-live-"),
    );
    const snapshotPath = join(tempDir, "stt-vocabulary.json");
    const env = {
      QA_VOICE_STT_VOCABULARY_PATH: snapshotPath,
      QA_VOICE_STT_COMMANDS_DIR: "",
    } as const;

    try {
      expect(cleanupTranscriptionText("use domekin", env)).toBe("Use domekin");

      addAlias({ from: "domekin", to: "Domica" }, { path: snapshotPath });

      expect(cleanupTranscriptionText("use domekin", env)).toBe("Use Domica");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("derives spoken slash-command aliases from vocabulary prompt terms", async () => {
    const snapshotPath =
      `${TEST_TMP}/voicelayer-stt-vocabulary-slash-command-test.json`;
    await Bun.write(
      snapshotPath,
      JSON.stringify({
        entries: [
          { canonical: "/whats-new", variants: [] },
          { canonical: "/large-plan", variants: [] },
        ],
      }),
    );

    const env = {
      QA_VOICE_STT_VOCABULARY_PATH: snapshotPath,
      QA_VOICE_STT_COMMANDS_DIR: "",
    } as const;

    expect(
      cleanupTranscriptionText(
        "also, do / what's new and output that as your summary",
        env,
      ),
    ).toBe("Also, do /whats-new and output that as your summary");
    expect(cleanupTranscriptionText("do slash large plan next", env)).toBe(
      "Do /large-plan next",
    );
  });

  it("loads slash-command aliases from installed Claude commands when the snapshot is stale", async () => {
    const commandsDir = mkdtempSync(join(tmpdir(), "voicelayer-stt-commands-"));
    const commandTargetDir = mkdtempSync(
      join(tmpdir(), "voicelayer-stt-command-target-"),
    );
    await Bun.$`mkdir -p ${commandsDir}/frontend`.env(process.env);
    await Bun.$`mkdir -p ${commandsDir}/.git/hooks`.env(process.env);
    await Bun.$`mkdir -p ${commandsDir}/design/references`.env(process.env);
    await Bun.$`mkdir -p ${commandsDir}/large-plan`.env(process.env);
    await Bun.$`mkdir -p ${commandTargetDir}`.env(process.env);
    await Bun.write(join(commandsDir, "whats-new.md"), "# /whats-new");
    await Bun.write(join(commandsDir, "README.md"), "# support doc");
    await Bun.write(
      join(commandsDir, "frontend", "component.md"),
      "# /component",
    );
    await Bun.write(
      join(commandsDir, "large-plan", "SKILL.md"),
      "# /large-plan",
    );
    await Bun.write(join(commandTargetDir, "SKILL.md"), "# /skill-creator");
    await Bun.write(
      join(commandsDir, ".git", "hooks", "pre-commit.md"),
      "# internal",
    );
    await Bun.write(
      join(commandsDir, "design", "references", "icon-design.md"),
      "# support doc",
    );
    await Bun.write(join(commandsDir, "LICENSE"), "not a slash command");
    symlinkSync(commandTargetDir, join(commandsDir, "skill-creator"));

    try {
      const env = {
        QA_VOICE_STT_VOCABULARY_PATH: "",
        QA_VOICE_STT_COMMANDS_DIR: commandsDir,
      } as const;

      expect(cleanupTranscriptionText("also, do / what's new", env)).toBe(
        "Also, do /whats-new",
      );
      expect(cleanupTranscriptionText("run slash component", env)).toBe(
        "Run /component",
      );
      expect(cleanupTranscriptionText("run slash large plan", env)).toBe(
        "Run /large-plan",
      );
      expect(cleanupTranscriptionText("run slash skill creator", env)).toBe(
        "Run /skill-creator",
      );
      expect(cleanupTranscriptionText("run slash frontend", env)).toBe(
        "Run / frontend",
      );
      expect(getSTTVocabularyPrompt(env)).not.toContain("/pre-commit");
      expect(getSTTVocabularyPrompt(env)).not.toContain("/LICENSE");
      expect(getSTTVocabularyPrompt(env)).not.toContain("/README");
      expect(getSTTVocabularyPrompt(env)).not.toContain("/icon-design");
    } finally {
      rmSync(commandsDir, { recursive: true, force: true });
      rmSync(commandTargetDir, { recursive: true, force: true });
    }
  });

  it("cleans context-specific substitutions from long VoiceBar validation reads", () => {
    expect(
      cleanupTranscriptionText(
        "and then still accept VoiceLayer to keep the beginning",
      ),
    ).toBe("And then still expect VoiceLayer to keep the beginning");
    expect(
      cleanupTranscriptionText("keeps the real tale of the sentence"),
    ).toBe("Keeps the real tail of the sentence");
    expect(cleanupTranscriptionText("real tale of the sentence")).toBe(
      "Real tail of the sentence",
    );
  });

  it("preserves immediate repeated function words without acoustic disproof", () => {
    expect(cleanupTranscriptionText("see the the bars")).toBe("See the the bars");
    expect(cleanupTranscriptionText("I I think this should paste")).toBe(
      "I I think this should paste",
    );
    expect(cleanupTranscriptionText("send to to the current input")).toBe(
      "Send to to the current input",
    );
  });

  it("preserves valid repeated words, Hebrew, and identifiers", () => {
    expect(cleanupTranscriptionText("what it is is still valid")).toBe(
      "What it is is still valid",
    );
    expect(cleanupTranscriptionText("the fact that that worked matters")).toBe(
      "The fact that that worked matters",
    );
    expect(cleanupTranscriptionText("he had had enough context")).toBe(
      "He had had enough context",
    );
    expect(cleanupTranscriptionText("אני אני רוצה שזה יישאר")).toBe(
      "אני אני רוצה שזה יישאר",
    );
    expect(cleanupTranscriptionText("useEffect useEffect stays visible")).toBe(
      "useEffect useEffect stays visible",
    );
  });

  it("cleans punctuation artifacts from archived VoiceBar prose", () => {
    expect(
      cleanupTranscriptionText(
        'the last slide about the syllabus shouldn\'t be"What were we through today?"or it should be"What would we talk about today?"We\'re still missing the next visual',
      ),
    ).toBe(
      'The last slide about the syllabus shouldn\'t be "What were we through today?" or it should be "What would we talk about today?" We\'re still missing the next visual',
    );
    expect(
      cleanupTranscriptionText(
        "yeah, the language should be fixed a little bit. um, yeah.",
      ),
    ).toBe("Yeah, the language should be fixed a little bit, yeah.");
  });

  it("cleans latest STT eval phrase artifacts for PR possessives and presentation terms", () => {
    expect(
      cleanupTranscriptionText(
        "Should I mention PR222's cleanup fix, vision pro spacing, and the second - s possessive issue?",
      ),
    ).toBe(
      "Should I mention PR 222's cleanup fix, Vision Pro spacing, and the second-S possessive issue?",
    );
    expect(
      cleanupTranscriptionText(
        "Should I mention PR222's cleanup fix, vision pro spacing, and the second dash s possessive issue?",
      ),
    ).toBe(
      "Should I mention PR 222's cleanup fix, Vision Pro spacing, and the second-S possessive issue?",
    );
  });

  it("ignores unsafe broad aliases from the VoiceBar vocabulary snapshot", async () => {
    const snapshotPath =
      `${TEST_TMP}/voicelayer-stt-vocabulary-unsafe-alias-test.json`;
    await Bun.write(
      snapshotPath,
      JSON.stringify({
        entries: [{ canonical: "Codex", variants: ["codecs"] }],
      }),
    );

    expect(
      cleanupTranscriptionText("audio codecs need testing", {
        QA_VOICE_STT_COMMANDS_DIR: process.env.QA_VOICE_STT_COMMANDS_DIR,
        QA_VOICE_STT_VOCABULARY_PATH: snapshotPath,
      }),
    ).toBe("Audio codecs need testing");
  });

  it("cleans spoken project and domain aliases to canonical spelling", () => {
    const cleaned = cleanupTranscriptionText(
      "c mux fixtureVariant20 voice layer vTerm14 t three code fixtureVariant42 fixtureVariant56 apple container docker telegram whats app",
    );

    expect(cleaned).toBe(
      "cmux vTerm2 VoiceLayer vTerm14 T3 Code vTerm15 project vTerm16 Apple Container Docker Telegram WhatsApp",
    );
    expect(cleaned).not.toContain("kilos");
    expect(cleaned).not.toContain("fixtureVariant58");
    expect(cleaned).not.toContain("fixtureVariant58");
  });

  it("does not rewrite ordinary kilos weight units as vTerm15", () => {
    expect(cleanupTranscriptionText("ship 10 kilos of flour")).toBe(
      "Ship 10 kilos of flour",
    );
  });

  it("differentiates the vTerm15 repo from the kilos measurement unit by context", () => {
    // Repo/code context → vTerm15 (the repo). "kilos" alone stays a measurement,
    // but "kilos <repo-noun>" is unambiguously the repo.
    expect(cleanupTranscriptionText("check the fixtureVariant44")).toBe(
      "Check the vTerm15 repo",
    );
    expect(cleanupTranscriptionText("the fixtureVariant46 needs work")).toBe(
      "The vTerm15 adapter needs work",
    );
    expect(cleanupTranscriptionText("open the fixtureVariant47")).toBe(
      "Open the vTerm15 dashboard",
    );
    expect(cleanupTranscriptionText("rebase the fixtureVariant49")).toBe(
      "Rebase the vTerm15 branch",
    );
    // Bare phonetic mishears (non-words) → vTerm15.
    expect(cleanupTranscriptionText("deploy fixtureVariant52 now")).toBe(
      "Deploy vTerm15 now",
    );
    // Measurement context is preserved (NOT rewritten to vTerm15).
    expect(cleanupTranscriptionText("ship 10 kilos of flour")).toBe(
      "Ship 10 kilos of flour",
    );
    expect(cleanupTranscriptionText("it weighs five kilos")).toBe(
      "It weighs 5 kilos",
    );
  });

  it("keeps conversational one as a word while preserving numeric agent counts", () => {
    expect(
      cleanupTranscriptionText(
        "1 more thing. The other 1. I want 1 vTerm3 and I want 1 fixtureVariant22.",
      ),
    ).toBe(
      "One more thing. The other one. I want 1 vTerm3 and I want 1 vTerm11.",
    );
  });

  it("cleans Codex session-mining dictation without rewriting ordinary codecs", () => {
    expect(
      cleanupTranscriptionText(
        "if it's session of codecs i need to orchard them so we can do measure simple",
      ),
    ).toBe(
      "If it's session of Codex I need to orchard them so we can do measure simple",
    );

    expect(cleanupTranscriptionText("audio codecs need testing")).toBe(
      "Audio codecs need testing",
    );
  });

  it("cleans vTerm2 coordination terms from long dictation", () => {
    expect(
      cleanupTranscriptionText(
        "go back to fixtureVariant26 and ask whether pending cues are working",
      ),
    ).toBe("Go back to vTerm3 and ask whether pending queues are working");

    expect(
      cleanupTranscriptionText(
        "go back to fixtureVariant28 and ask the fixtureVariant12",
      ),
    ).toBe("Go back to vTerm3 and ask the vTerm8");

    expect(
      cleanupTranscriptionText(
        "fixtureVariant30 whether pending cues are working in fixtureVariant20",
      ),
    ).toBe("Ask vTerm3 whether pending queues are working in vTerm2");

    expect(
      cleanupTranscriptionText(
        "then fixtureVariant31 whether pending cues are working",
      ),
    ).toBe("Then tell vTerm3 whether pending queues are working");

    expect(cleanupTranscriptionText("ask Gemini or Claude")).toBe(
      "Ask Gemini or Claude",
    );

    expect(cleanupTranscriptionText("please fixtureVariant30 about this")).toBe(
      "Please ask vTerm3 about this",
    );
  });

  it("does not rewrite ordinary audio/UI cues as queues", () => {
    expect(
      cleanupTranscriptionText("there are three pending cues for playback"),
    ).toBe("There are 3 pending cues for playback");

    expect(cleanupTranscriptionText("pending cues for the recorder")).toBe(
      "Pending cues for the recorder",
    );

    expect(
      cleanupTranscriptionText("check if pending cues are processed"),
    ).toBe("Check if pending cues are processed");
  });

  it("preserves sentence-start capitalization for converted aliases", () => {
    expect(cleanupTranscriptionText("pending cues are working")).toBe(
      "Pending queues are working",
    );

    expect(
      cleanupTranscriptionText("pending cues are working in fixtureVariant20"),
    ).toBe("Pending queues are working in vTerm2");
  });

  it("formats certainty percentages in migration planning dictation", () => {
    expect(cleanupTranscriptionText("i'm not a hundred percent sure")).toBe(
      "I'm not 100% sure",
    );
    expect(cleanupTranscriptionText("i'm not 100 sure")).toBe(
      "I'm not 100% sure",
    );
    expect(
      cleanupTranscriptionText("there are two sure ways to fix this"),
    ).toBe("There are 2 sure ways to fix this");
  });

  it("removes article from 'a hundred percent' with trailing punctuation", () => {
    expect(cleanupTranscriptionText("i am a hundred percent.")).toBe(
      "I am 100%.",
    );
    expect(cleanupTranscriptionText("not a hundred percent!")).toBe(
      "Not 100%!",
    );
    expect(cleanupTranscriptionText("are you a hundred percent?")).toBe(
      "Are you 100%?",
    );
  });

  it("preserves article in ordinary percent adjective phrases", () => {
    expect(cleanupTranscriptionText("a hundred percent reliable fix")).toBe(
      "A 100% reliable fix",
    );
    expect(cleanupTranscriptionText("it's a hundred percent improvement")).toBe(
      "It's a 100% improvement",
    );
    expect(cleanupTranscriptionText("we need a hundred percent uptime")).toBe(
      "We need a 100% uptime",
    );
  });

  it("preserves spoken discourse phrases that may carry user intent", () => {
    expect(cleanupTranscriptionText("you know this should stay")).toBe(
      "You know this should stay",
    );
    expect(cleanupTranscriptionText("I mean this should stay too")).toBe(
      "I mean this should stay too",
    );
  });

  it("does not leave punctuation clusters after filler removal", () => {
    expect(
      cleanupTranscriptionText(
        "let's see if we get any of those artifacts here, basically.",
        { ...sttTestPaths(), VOICELAYER_STT_AGGRESSIVE_FILLERS: "0" },
      ),
    ).toBe("Let's see if we get any of those artifacts here, basically.");

    expect(cleanupTranscriptionText("then it does,..")).toBe("Then it does.");
  });
});

describe("conservative English hesitations", () => {
  for (const [input, expected] of [
    ["We went to the, ER, and waited.", "We went to the, ER, and waited."],
    ["Um I think so.", "I think so."],
    ["Uh I don't know.", "I don't know."],
    ["It works. Um I think so.", "It works. I think so."],
    ["Um So what now?", "So what now?"],
    ["We drank Um Bongo.", "We drank Um Bongo."],
    ["We shipped it. Uh The parser broke.", "We shipped it. The parser broke."],
    ["and then Um I said", "And then I said"],
    ["the '90s were um great and uh fun", "The '90s were great and fun"],
    ["'cause um I said so and uh left", "'cause I said so and left"],
    ["He said \"hello um and uh we left", "He said \"hello and we left"],
    ["so, er, yeah", "So, yeah"],
    ["Take it to the ER, er, now.", "Take it to the ER, now."],
    ["I er wanted", "I wanted"],
    ["er I mean", "I mean"],
    ["um um we go.", "We go."],
    ['He said “um, er” and left.', 'He said “um, er” and left.'],
    ["Uh… we go.", "Uh… we go."],
    ["er— we go.", "Er— we go."],
    ["Uh. We go.", "We go."],
    ["Er ist hier.", "Er ist hier."],
    ['He said "er" and left.', 'He said "er" and left.'],
    // At the start of a transcript a name and a filler look alike; main's removal stands there (mid-sentence names stay).
    ["Um Bongo tastes good.", "Bongo tastes good."],
    ["Um Okay let's go.", "Okay let's go."],
    ["Uh Let me check.", "Let me check."],
    ["Um Can you check?", "Can you check?"],
    ["הוא אמר er ואז הלך.", "הוא אמר ואז הלך."],
    ["Um, so the parser works.", "So the parser works."],
    ["I think, er, we should.", "I think, we should."],
  ]) it(input!, () => expect(cleanupTranscriptionText(input!, { ...sttTestPaths(), VOICELAYER_STT_AGGRESSIVE_FILLERS: "0" })).toBe(expected!));
});
