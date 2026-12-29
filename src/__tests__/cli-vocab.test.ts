import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { runVocabularyCli } from "../cli/vocab";
import { listVocabulary } from "../stt-vocabulary-store";

describe("voicelayer vocab CLI", () => {
  let tempDir = "";
  let vocabPath = "";
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "voicelayer-cli-vocab-"));
    vocabPath = join(tempDir, "stt-vocabulary.json");
    env = {
      ...process.env,
      QA_VOICE_STT_VOCABULARY_PATH: vocabPath,
    };
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("explains which alias target is already a variant", async () => {
    const errors: string[] = [];
    const io = { env, stdout() {}, stderr: (line: string) => errors.push(line) };
    expect(await runVocabularyCli(["add", "--wrong", "alfa", "--right", "Alpha"], io)).toBe(0);
    expect(await runVocabularyCli(["add", "--wrong", "alfuh", "--right", "alfa"], io)).toBe(1);
    expect(errors.join("")).toContain("Variant not added: alfa is already a variant of Alpha");
  });

  it("adds, lists, and removes canonical entries with variants", async () => {
    const addOut: string[] = [];
    const addCode = await runVocabularyCli(
      [
        "add",
        "--term",
        "Domica",
        "--variant",
        "domekin",
        "--variant",
        "domika",
      ],
      { env, stdout: (line) => addOut.push(line), stderr: () => {} },
    );

    expect(addCode).toBe(0);
    expect(addOut.join("")).toContain("Added term: Domica");
    expect(listVocabulary({ path: vocabPath }).entries).toEqual([
      { canonical: "Domica", variants: ["domekin", "domika"] },
    ]);

    const variantCode = await runVocabularyCli(
      ["add-variant", "--term", "Domica", "--variant", "domi car"],
      { env, stdout: () => {}, stderr: () => {} },
    );
    expect(variantCode).toBe(0);

    const listOut: string[] = [];
    const listCode = await runVocabularyCli(["list"], {
      env,
      stdout: (line) => listOut.push(line),
      stderr: () => {},
    });

    expect(listCode).toBe(0);
    expect(listOut.join("")).toContain("Domica");
    expect(listOut.join("")).toContain("  variants: domekin, domika, domi car");

    const removeOut: string[] = [];
    const removeCode = await runVocabularyCli(
      ["remove", "--term", "Domica"],
      {
        env,
        stdout: (line) => removeOut.push(line),
        stderr: () => {},
      },
    );

    expect(removeCode).toBe(0);
    expect(removeOut.join("")).toContain("Removed term: Domica");
    expect(listVocabulary({ path: vocabPath }).entries).toEqual([]);
  });

  it("keeps --wrong and --right as a back-compat add path", async () => {
    const stdout: string[] = [];
    const code = await runVocabularyCli(
      ["add", "--wrong", "domekin", "--right", "Domica"],
      { env, stdout: (line) => stdout.push(line), stderr: () => {} },
    );

    expect(code).toBe(0);
    expect(stdout.join("")).toContain("Added variant: domekin -> Domica");
    expect(listVocabulary({ path: vocabPath }).entries).toEqual([
      { canonical: "Domica", variants: ["domekin"] },
    ]);
  });

  it("reports rejected variants across every add path instead of claiming success", async () => {
    await runVocabularyCli(
      ["add", "--term", "Domica", "--variant", "domekin"],
      { env, stdout: () => {}, stderr: () => {} },
    );
    const commands: Array<[string[], string]> = [
      [["add-variant", "--term", "Domica Labs", "--variant", "dome-kin"], "Already a misheard spelling of Domica"],
      [["add", "--wrong", "dome-kin", "--right", "Domica Labs"], "Already a misheard spelling of Domica"],
      [["add", "--term", "Domica Labs", "--variant", "dome-kin"], "Already a misheard spelling of Domica"],
      [["add-variant", "--term", "Cantaloupe AI", "--variant", "cantaloupe   ai"], "Already the same as the term"],
    ];
    for (const [command, reason] of commands) {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await runVocabularyCli(command, {
        env, stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line),
      });
      expect(code).toBe(1);
      expect(stdout.join("")).not.toContain("Added");
      expect(stderr.join("")).toContain(reason);
    }
    expect(listVocabulary({ path: vocabPath }).entries.find((entry) => entry.canonical === "Domica")?.variants)
      .toEqual(["domekin"]);
  });

  it("names accepted additions when a later bulk variant is rejected", async () => {
    const stderr: string[] = [];
    const code = await runVocabularyCli(
      ["add", "--term", "NewTerm", "--variant", "spoken one", "--variant", "newterm"],
      { env, stdout: () => {}, stderr: (line) => stderr.push(line) },
    );
    expect(code).toBe(1);
    expect(stderr.join("")).toContain("Term NewTerm and accepted variants spoken one were saved before this rejection; check current vocabulary state");
    expect(listVocabulary({ path: vocabPath }).entries).toEqual([
      { canonical: "NewTerm", variants: ["spoken one"] },
    ]);
  });

  it("returns a usage error when required flags are missing", async () => {
    const stderr: string[] = [];
    const code = await runVocabularyCli(["add-variant", "--term", "Domica"], {
      env,
      stdout: () => {},
      stderr: (line) => stderr.push(line),
    });

    expect(code).toBe(1);
    expect(stderr.join("")).toContain("--variant is required");
  });
});
