import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import * as input from "../input";
import { handleSocketCommand } from "../socket-handlers";
import { parseCommand, type VocabListResponse } from "../socket-protocol";
import { cleanupTranscriptionText } from "../stt-cleanup";
import * as tts from "../tts";
import {
  addAlias,
  addPromptTerm,
  BUILTIN_STT_DICTIONARY_ENTRIES,
  listVocabulary,
} from "../stt-vocabulary-store";

describe("socket vocabulary commands", () => {
  let tempDir = "";
  let vocabPath = "";
  let originalPath: string | undefined;
  let queueDepthSpy: ReturnType<typeof spyOn>;
  let recordingStateSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "voicelayer-socket-vocab-"));
    vocabPath = join(tempDir, "stt-vocabulary.json");
    originalPath = process.env.QA_VOICE_STT_VOCABULARY_PATH;
    process.env.QA_VOICE_STT_VOCABULARY_PATH = vocabPath;
    queueDepthSpy = spyOn(tts, "getPlaybackQueueDepth").mockReturnValue(0);
    recordingStateSpy = spyOn(input, "getRecordingState").mockReturnValue(
      "idle",
    );
  });

  afterEach(() => {
    queueDepthSpy.mockRestore();
    recordingStateSpy.mockRestore();
    if (originalPath === undefined) {
      delete process.env.QA_VOICE_STT_VOCABULARY_PATH;
    } else {
      process.env.QA_VOICE_STT_VOCABULARY_PATH = originalPath;
    }
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("adds an alias through the socket handler and returns the existing ack shape", () => {
    const response = handleSocketCommand({
      cmd: "vocab_add",
      id: "vocab-add-1",
      from: "domekin",
      to: "Domica",
    });

    expect(response).toEqual({
      type: "ack",
      command: "vocab_add",
      outcome: "accept",
      id: "vocab-add-1",
    });
    expect(listVocabulary({ path: vocabPath }).entries).toEqual([
      { canonical: "Domica", variants: ["domekin"] },
    ]);
  });

  it("rejects unsafe aliases with a reject ack instead of throwing", () => {
    const response = handleSocketCommand({
      cmd: "vocab_add",
      id: "vocab-add-unsafe",
      from: "codecs",
      to: "Codex",
    });

    expect(response).toEqual({
      type: "ack",
      command: "vocab_add",
      outcome: "reject",
      id: "vocab-add-unsafe",
      reason: "unsafe alias source",
    });
  });

  it("rejects a redundant spelling with a reason instead of acknowledging a silent drop", () => {
    addAlias({ from: "Cant Aloupe", to: "Cantaloupe AI" }, { path: vocabPath });
    expect(handleSocketCommand({
      cmd: "vocab_add", id: "vocab-add-same", from: "cantaloupe   ai", to: "Cantaloupe AI",
    })).toEqual({
      type: "ack", command: "vocab_add", outcome: "reject", id: "vocab-add-same",
      reason: "Already the same as the term",
    });
    expect(listVocabulary({ path: vocabPath }).entries).toEqual([
      { canonical: "Cantaloupe AI", variants: ["Cant Aloupe"] },
    ]);
  });

  it("rejects a spelling already owned by another term without moving it", () => {
    addAlias({ from: "domekin", to: "Domica" }, { path: vocabPath });
    expect(handleSocketCommand({
      cmd: "vocab_add", id: "vocab-cross-entry", from: "dome-kin", to: "Domica Labs",
    })).toMatchObject({ outcome: "reject", reason: "dome-kin is already a variant of Domica" });
    expect(listVocabulary({ path: vocabPath }).entries).toEqual([
      { canonical: "Domica", variants: ["domekin"] },
    ]);
  });

  it("names the alias target when it is already a variant", () => {
    addAlias({ from: "alfa", to: "Alpha" }, { path: vocabPath });
    expect(handleSocketCommand({ cmd: "vocab_add", from: "alfuh", to: "alfa" }))
      .toMatchObject({ outcome: "reject", reason: "alfa is already a variant of Alpha" });
  });

  it("rejects aliases that collide with an existing canonical and explains why", () => {
    addPromptTerm("VoiceLayer", { path: vocabPath });

    const response = handleSocketCommand({
      cmd: "vocab_add",
      id: "vocab-add-collision",
      from: "voice layer",
      to: "VoiceBar",
    });

    expect(response).toEqual({
      type: "ack",
      command: "vocab_add",
      outcome: "reject",
      id: "vocab-add-collision",
      reason: "voice layer is already a canonical term: VoiceLayer",
    });
    expect(listVocabulary({ path: vocabPath }).entries).toEqual([
      { canonical: "VoiceLayer", variants: [] },
    ]);
  });

  it("lists the current vocabulary snapshot", () => {
    addPromptTerm("Domica", { path: vocabPath });
    addAlias({ from: "domekin", to: "Domica" }, { path: vocabPath });

    const response = handleSocketCommand({
      cmd: "vocab_list",
      id: "vocab-list-1",
    });

    const { display_entries, ...legacyResponse } = response as VocabListResponse;
    expect(legacyResponse).toEqual({
      type: "vocab_list",
      id: "vocab-list-1",
      updated_at: expect.any(String),
      entries: [{ canonical: "Domica", variants: ["domekin"] }],
    });
    expect(display_entries).toContainEqual({
      row_id: "personal:Domica",
      source: "personal",
      canonical: "Domica",
      variants: ["domekin"],
    });
  });

  it("carries every bundled entry as an included row (QA 2.2.25 C11)", () => {
    addPromptTerm("Domica", { path: vocabPath });

    const listed = handleSocketCommand({ cmd: "vocab_list" }) as VocabListResponse;
    const bundled = listed.display_entries.filter((row) => row.source === "bundled");

    expect(bundled.map(({ canonical, variants }) => ({ canonical, variants }))).toEqual(
      BUILTIN_STT_DICTIONARY_ENTRIES.map(({ canonical, variants }) => ({
        canonical,
        variants: [...variants],
      })),
    );
    expect(listed.display_entries.filter((row) => row.source === "personal")).toHaveLength(1);
  });

  it("keeps same-name bundled and personal rows distinct across personal removal", () => {
    addAlias({ from: "my full stack", to: "Full Stack" }, { path: vocabPath });

    const listed = handleSocketCommand({
      cmd: "vocab_list",
      id: "vocab-list-provenance",
    }) as VocabListResponse;
    const sameNameRows = listed.display_entries.filter(
      (entry) => entry.canonical === "Full Stack",
    );

    expect(listed.entries).toEqual([
      { canonical: "Full Stack", variants: ["my full stack"] },
    ]);
    expect(sameNameRows).toEqual([
      {
        row_id: "bundled:Full Stack",
        source: "bundled",
        canonical: "Full Stack",
        variants: ["פול סטאק"],
      },
      {
        row_id: "personal:Full Stack",
        source: "personal",
        canonical: "Full Stack",
        variants: ["my full stack"],
      },
    ]);

    expect(
      handleSocketCommand({
        cmd: "vocab_remove_term",
        id: "remove-personal-full-stack",
        term: "Full Stack",
      }),
    ).toMatchObject({ outcome: "accept" });

    const afterRemoval = handleSocketCommand({
      cmd: "vocab_list",
    }) as VocabListResponse;
    expect(afterRemoval.entries).toEqual([]);
    expect(
      afterRemoval.display_entries.filter(
        (entry) => entry.canonical === "Full Stack",
      ),
    ).toEqual([sameNameRows[0]]);
    expect(
      cleanupTranscriptionText("פול סטאק", {
        QA_VOICE_STT_VOCABULARY_PATH: vocabPath,
        QA_VOICE_STT_COMMANDS_DIR: process.env.QA_VOICE_STT_COMMANDS_DIR,
      }),
    ).toBe("Full Stack");

    const beforeBundledNoop = readFileSync(vocabPath, "utf8");
    expect(
      handleSocketCommand({
        cmd: "vocab_remove_term",
        id: "remove-bundled-only-full-stack",
        term: "Full Stack",
      }),
    ).toEqual({
      type: "ack",
      command: "vocab_remove_term",
      outcome: "noop",
      id: "remove-bundled-only-full-stack",
      reason: "not found",
    });
    expect(readFileSync(vocabPath, "utf8")).toBe(beforeBundledNoop);
  });

  it("removes an alias and returns noop when it is already absent", () => {
    addAlias({ from: "domekin", to: "Domica" }, { path: vocabPath });

    expect(
      handleSocketCommand({
        cmd: "vocab_remove",
        id: "vocab-remove-1",
        from: "domekin",
      }),
    ).toEqual({
      type: "ack",
      command: "vocab_remove",
      outcome: "accept",
      id: "vocab-remove-1",
    });
    expect(
      handleSocketCommand({
        cmd: "vocab_remove",
        id: "vocab-remove-2",
        from: "domekin",
      }),
    ).toEqual({
      type: "ack",
      command: "vocab_remove",
      outcome: "noop",
      id: "vocab-remove-2",
      reason: "not found",
    });
  });

  function rename(to: string, remove: string[] = [], add = "") {
    const command = parseCommand(JSON.stringify({
      cmd: "vocab_rename_term", id: "edit", from: "Acme", to, remove, add,
    }));
    if (!command) throw new Error("rename failed to parse");
    return handleSocketCommand(command);
  }

  it("accepts the app payload and rejects malformed removal lists", () => {
    const payload = '{"cmd":"vocab_rename_term","from":"Acme","to":"Acme Labs","remove":["akmee"],"add":"ack labs"}';
    expect(parseCommand(payload)).toEqual(JSON.parse(payload));
    expect(parseCommand(payload.replace('["akmee"]', '[null]'))).toBeNull();
    expect(parseCommand(payload.replace('["akmee"]', '"akmee"'))).toBeNull();
  });

  it("retains a spaced variant of the new canonical but refuses an identical one", () => {
    addAlias({ from: "ack me", to: "Acme" });
    expect(rename("ack me")).toMatchObject({ outcome: "reject" });
    expect(rename("AckMe")).toMatchObject({ outcome: "accept" });
    expect(listVocabulary().entries).toEqual([{ canonical: "AckMe", variants: ["ack me"] }]);
  });

  it("keeps a term without variants when the requested name belongs to another term", () => {
    addPromptTerm("Acme");
    addAlias({ from: "alfa", to: "Alpha" });
    expect(rename("alfa")).toMatchObject({ outcome: "reject" });
    const reload = handleSocketCommand({ cmd: "vocab_list" }) as VocabListResponse;
    expect(reload.entries).toEqual([
      { canonical: "Acme", variants: [] }, { canonical: "Alpha", variants: ["alfa"] },
    ]);
  });

  it("leaves the entire file intact on stale rename or variant refusal", () => {
    addAlias({ from: "ack me", to: "Acme" });
    addAlias({ from: "akmee", to: "Acme" });
    addAlias({ from: "alfa", to: "Alpha" });
    const before = readFileSync(vocabPath, "utf8");
    for (const [to, add] of [["Al-fa", ""], ["Acme Labs", "alfa"], ["Alpha", "codecs"]]) {
      expect(rename(to, ["akmee"], add)).toMatchObject({ outcome: "reject", id: "edit" });
      expect(readFileSync(vocabPath, "utf8")).toBe(before);
      expect(listVocabulary().entries[0].variants).toEqual(["ack me", "akmee"]);
    }
  });

  it("renames with all current variants and prompt policy, then refuses stale replay", () => {
    addAlias({ from: "ack me", to: "Acme" }, { promptPolicy: { prompt: "exclude" } });
    addAlias({ from: "akmee", to: "Acme" });
    expect(rename("Acme Labs")).toEqual({
      type: "ack", command: "vocab_rename_term", outcome: "accept", id: "edit",
    });
    expect(rename("Other")).toMatchObject({ outcome: "reject" });
    expect(listVocabulary().entries).toEqual([
      { canonical: "Acme Labs", variants: ["ack me", "akmee"], prompt: "exclude" },
    ]);
  });

  it("merges into the stored spelling with removals and a new variant in one save", () => {
    addAlias({ from: "ack me", to: "Acme" });
    addAlias({ from: "akmee", to: "Acme" });
    addAlias({ from: "ak labs", to: "Acme Labs" });
    expect(rename("acme   labs", ["akmee"], "ack labs")).toMatchObject({ outcome: "accept" });
    const reload = handleSocketCommand({ cmd: "vocab_list" }) as VocabListResponse;
    expect(reload.entries).toEqual([
      { canonical: "Acme Labs", variants: ["ak labs", "ack me", "ack labs"] },
    ]);
  });

  it("adds a prompt term through the socket handler", () => {
    const response = handleSocketCommand({
      cmd: "vocab_add_term",
      id: "term-add-1",
      term: "VoiceLayer",
    });

    expect(response).toEqual({
      type: "ack",
      command: "vocab_add_term",
      outcome: "accept",
      id: "term-add-1",
    });
    expect(listVocabulary({ path: vocabPath }).entries).toEqual([
      { canonical: "VoiceLayer", variants: [] },
    ]);
  });

  it("rejects invalid prompt terms with a reject ack instead of throwing", () => {
    const response = handleSocketCommand({
      cmd: "vocab_add_term",
      id: "term-add-bad",
      term: "   ",
    });

    expect(response).toMatchObject({
      type: "ack",
      command: "vocab_add_term",
      outcome: "reject",
      id: "term-add-bad",
    });
  });

  it("rejects prompt terms that collide with an existing variant and explains why", () => {
    addAlias({ from: "voicelair", to: "VoiceLayer" }, { path: vocabPath });

    const response = handleSocketCommand({
      cmd: "vocab_add_term",
      id: "term-add-collision",
      term: "Voice Lair",
    });

    expect(response).toEqual({
      type: "ack",
      command: "vocab_add_term",
      outcome: "reject",
      id: "term-add-collision",
      reason: "Voice Lair is already a variant of VoiceLayer",
    });
    expect(listVocabulary({ path: vocabPath }).entries).toEqual([
      { canonical: "VoiceLayer", variants: ["voicelair"] },
    ]);
  });

  it("removes a prompt term and returns noop when it is already absent", () => {
    addPromptTerm("VoiceLayer", { path: vocabPath });

    expect(
      handleSocketCommand({
        cmd: "vocab_remove_term",
        id: "term-remove-1",
        term: "voicelayer",
      }),
    ).toEqual({
      type: "ack",
      command: "vocab_remove_term",
      outcome: "accept",
      id: "term-remove-1",
    });
    expect(listVocabulary({ path: vocabPath }).entries).toEqual([]);
    expect(
      handleSocketCommand({
        cmd: "vocab_remove_term",
        id: "term-remove-2",
        term: "voicelayer",
      }),
    ).toEqual({
      type: "ack",
      command: "vocab_remove_term",
      outcome: "noop",
      id: "term-remove-2",
      reason: "not found",
    });
  });
});
