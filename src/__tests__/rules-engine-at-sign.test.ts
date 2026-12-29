import { describe, expect, it } from "bun:test";
import { finalizeTranscriptionText } from "../input";
import { applyRules } from "../rules-engine";
import { sttTestPaths } from "./setup/stt-env";

describe("at sign in dictation", () => {
  for (const phrase of [
    "Look at sign language.",
    "Look at sign-language classes.",
    "Meet at sign in.",
    "Meet at sign-in.",
    "Pay at sign up.",
    "Pay at sign-up.",
    "Check at sign off.",
    "Check at sign-off.",
    "Return it at sign out.",
    "Return it at sign-out.",
    "Start at sign on.",
    "Start at sign-on.",
    "Look at Sign Painting.",
    "Look at sign-making tools.",
  ]) {
    it(`keeps ${phrase}`, () => {
      expect(applyRules(phrase)).toBe(phrase);
    });
  }

  it("keeps the ambiguous words even before a domain suffix", () => {
    expect(applyRules("john at sign up dot com")).toBe("John at sign up .com");
  });

  it("preserves prose through dictation cleanup and terminal punctuation", () => {
    const env = { ...sttTestPaths(), QA_VOICE_CORRECTOR: "off" };
    expect(finalizeTranscriptionText("Look at sign language.", env)).toBe("Look at sign language.");
  });

  for (const [spoken, expected] of [
    ["john at sign example dot com", "John @ example .com"],
    ["at sign john", "@ john"],
    ["type an at sign", "Type an @"],
    ["the at sign", "The @"],
    ["End with at sign.", "End with @."],
    ["Write, at sign, up", "Write @ up"],
    ["Write. At sign. In", "Write @ In"],
    ["at sign inside", "@ inside"],
    ["Look at sign language then type at sign", "Look at sign language then type @"],
  ]) {
    it(`handles ${spoken}`, () => {
      expect(applyRules(spoken)).toBe(expected);
    });
  }
});
