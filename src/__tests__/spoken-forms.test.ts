import { expect, test } from "bun:test";
import { projectStructuredSpeech } from "../tts/structured-speech";
import { projectSpeakableText } from "../speakable-text";
import { alignWordBoundariesToDisplayText, displayTokenBoundaries } from "../tts";

const cases = [
  ["Service resumes Friday 21:00. The window is Tuesday–Wednesday.",
    "Service resumes Friday nine PM. The window is Tuesday to Wednesday."],
  ["The job ran at 04:00, and the report is from 4 Dec.",
    "The job ran at four AM, and the report is from the fourth of December."],
  ["Monday - Friday, March—June, 3–5, 09:00–17:00",
    "Monday to Friday, March to June, 3 to 5, nine AM to five PM"],
  ["00:00, 12:00, 00:05, 12:30, 09:30, 23:59:43",
    "midnight, noon, twelve oh five AM, twelve thirty PM, nine thirty AM, eleven fifty-nine PM"],
  ["4 December, Dec 4, Sep. 21, 31 Oct., 1 Jan. update",
    "the fourth of December, December fourth, September twenty-first, the thirty-first of October, the first of January update"],
  ["Dec by itself; 0 Dec; Dec 32; 24:00; 21:60; 3:2",
    "Dec by itself; 0 Dec; Dec 32; 24:00; 21:60; 3:2"],
  ["I may 3 times try. We may 2 of them.", "I may 3 times try. We may 2 of them."],
  // No written AM/PM and not plainly 24-hour: never invent a meridiem.
  ["at 10:30, 9:30 and 1:05–3:00", "at 10:30, 9:30 and 1:05–3:00"],
  ["10:00–14:00 and 12:00–1:00", "10:00 to two PM and noon to 1:00"],
  ["09:00–17:00", "nine AM to five PM"],
  ["Call 555-1234. ZIP 90210-1234. Open 2024-2025.md.", "Call 555-1234. ZIP 90210-1234. Open 2024-2025 dot M D."],
  ["3-5, 3 - 5, 3–5, 3—5", "3-5, 3 to 5, 3 to 5, 3 to 5"],
  ["הפגישה 21:00, 4 Dec, 3–5.\nMeet at 21:00.", "הפגישה 21:00, 4 Dec, 3–5. Meet at nine PM."],
  ["9:30 AM and 3:50PM; 12:00 a.m. or 12:00 PM", "nine thirty AM and three fifty PM; twelve AM. or twelve PM"],
  ["3:00–5:00 PM and 3:00 PM–5:00", "three to five PM and three PM to five"],
  ["11:55 p.m.–1:05 a.m.", "eleven fifty-five PM to one oh five AM."],
  ["may 5th, 4th Dec, Dec 4th, 1st, 2nd, 3rd, 12th, 21st, 31st",
    "may fifth, the fourth of December, December fourth, first, second, third, twelfth, twenty-first, thirty-first"],
  ["`04:00`, `Tuesday–Wednesday`, `4 Dec`, `3–5`", "04:00, Tuesday–Wednesday, 4 Dec, 3–5"],
] as const;

for (const engine of ["edge", "clone"] as const) {
  test.each(cases)(
    `${engine} speaks %s`, (display, spoken) => {
      const result = projectSpeakableText(display, [], engine);
      expect(result.displayText).toBe(display);
      expect(result.speechText).toBe(spoken);
      expect(projectSpeakableText(display, [], engine)).toEqual(result);
    },
  );

  test(`${engine} distinguishes selection code spans from identical prose`, () => {
    const source = "Run at 04:00. Keep `04:00`, `4 Dec`, and `Tuesday–Wednesday` literal.";
    const selected = projectStructuredSpeech(source);
    expect(projectSpeakableText(selected.speechText, [], engine).speechText)
      .toBe("Run at four AM. Keep 04:00, 4 Dec, and Tuesday–Wednesday literal.");
  });

  test(`${engine} keeps the established pronunciation of hyphenated words`, () => {
    expect(projectSpeakableText("sign-in, e-mail, Qwen3-TTS", [], engine).speechText)
      .toBe(engine === "clone" ? "sign in, e mail, qwen three T T S" : "sign in, e mail, qwen three TTS");
  });

  test(`${engine} keeps default prose expansion out of dictionary-edited filename stems`, () => {
    const result = projectSpeakableText("Monday-Friday.md", [{ pattern: /md/g, replacement: "markdown" }], engine);
    expect(result.speechText).toBe("monday friday dot markdown");
  });

  test(`${engine} applies source pronunciation before the default spoken form`, () => {
    const result = projectSpeakableText("See **4 Dec** and 5 Dec.", [{ pattern: /4 Dec/g, replacement: "archive day" }], engine);
    expect(result.speechText).toBe("See archive day and the fifth of December.");
  });

  test(`${engine} leaves URL path components literal when a dictionary rule edits the host`, () => {
    const input = "https://example.com/04:00";
    expect(projectSpeakableText(input, [{pattern: /example/g, replacement: "sample"}], engine).speechText)
      .toBe("sample dot com slash 04:00");
  });

  test(`${engine} leaves URL and version pronunciation rules in charge`, () => {
    const input = "https://example.com/09:00–17:00 v2.4.14-rc.3";
    const result = projectSpeakableText(input, [], engine);
    expect(result.speechText).not.toContain(" AM");
    expect(result.speechText).not.toContain(" PM");
    expect(result.speechText).toContain("version two point four point fourteen release candidate three");
  });
}

test("edge highlights each display token through the full span of its spoken words", () => {
  const display = "At 04:00, on 4 Dec";
  const { speechText, ranges } = projectSpeakableText(display, [], "edge");
  const engineWords = ["At", "four", "AM", "on", "the", "fourth", "of", "December"]
    .map((text, index) => ({ text, offset_ms: 100 * index, duration_ms: 70 }));
  const aligned = alignWordBoundariesToDisplayText(display, speechText, engineWords, ranges);
  expect(displayTokenBoundaries(display, aligned)).toEqual([
    { text: "At", offset_ms: 0, duration_ms: 70 },
    { text: "04:00,", offset_ms: 100, duration_ms: 170 },
    { text: "on", offset_ms: 300, duration_ms: 70 },
    { text: "4", offset_ms: 400, duration_ms: 270 },
    { text: "Dec", offset_ms: 700, duration_ms: 70 },
  ]);
});

test("an explicit meridiem keeps its separate display token", () => {
  const display = "9:30 AM";
  const { speechText, ranges } = projectSpeakableText(display, [], "edge");
  const engineWords = ["nine", "thirty", "AM"]
    .map((text, index) => ({ text, offset_ms: 100 * index, duration_ms: 70 }));
  expect(alignWordBoundariesToDisplayText(display, speechText, engineWords, ranges)).toEqual([
    { text: "9:30", offset_ms: 0, duration_ms: 170 },
    { text: "AM", offset_ms: 200, duration_ms: 70 },
  ]);
});
