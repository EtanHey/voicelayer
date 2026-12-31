import { afterAll, beforeAll, describe, test, expect } from "bun:test";
import { finalizeTranscriptionResultForSurface } from "../input";
import { NDJSONByteFramer } from "../ndjson-byte-framer";
import { applyRules } from "../rules-engine";
import { sttTestPaths } from "./setup/stt-env";
import { testSocket } from "./setup/test-tmp";
for (const text of [
"The file is missing its final new line.",
"Keep a new line here.",
"Keep an extra new line here.",
"Check his final new line.",
"Check her final new line.",
"Check each final new line.",
"The end new line",
"The problem is the parser's new line handling.",
"The output is the same new line every time.",
"It comes with the default new line behavior.",
"The diff is the Windows new line, not Unix.",
"The culprit is the CRLF new line, honestly.",
'The error is the "new line" token.',
// Ambiguous list cues retain words rather than override noun protections.
"The first thing is the parser, new line, the second is storage.",
"We start with the parser, new line, then storage.",
"We got the parser, new line, then storage.",
]) test(text, () => expect(applyRules(text)).toContain("new line"));
for (const text of [
"Alpha, new line, beta.",
]) test(text, () => expect(applyRules(text)).toContain("\n"));

const cleanupPairs = [
  {
    rule: "app verb",
    keep: "Please make a small text edit before lunch.",
    change: "Please open text edit before lunch.",
    expected: "Please open TextEdit before lunch.",
  },
  {
    rule: "app noun",
    keep: "The last text edit fixed the title.",
    change: "The text edit window shows the title.",
    expected: "The TextEdit window shows the title.",
  },
  {
    rule: "quoted hesitation",
    keep: 'We marked "uh" in the margin.',
    change: "We marked uh the margin.",
    expected: "We marked the margin.",
  },
  {
    rule: "acronym",
    keep: "We reached the ER before dawn.",
    change: "We reached the station, er, before dawn.",
    expected: "We reached the station, before dawn.",
  },
  {
    rule: "name",
    keep: "We ordered Um Bongo at lunch.",
    change: "We ordered um juice at lunch.",
    expected: "We ordered juice at lunch.",
  },
  {
    rule: "layout noun beside a command",
    keep: "Keep its final new line intact.",
    change: "Keep its final new line intact. Alpha, new line, beta.",
    expected: "Keep its final new line intact. Alpha\nBeta.",
  },
] as const;

describe("cleanup pairs at delivery", () => {
  const path = testSocket("nl.sock");
  let server: ReturnType<typeof Bun.listen>;
  const requests: unknown[] = [];
  beforeAll(() => {
    server = Bun.listen<NDJSONByteFramer>({
      unix: path,
      socket: {
        open(socket) { socket.data = new NDJSONByteFramer(); },
        data(socket, bytes) {
          for (const line of socket.data.append(bytes).lines) {
            const request = JSON.parse(line);
            requests.push(request);
            socket.write(JSON.stringify({ text: request.cleaned_text }) + "\n");
          }
        },
      },
    });
  });
  afterAll(() => server.stop(true));

  for (const { rule, keep, change, expected } of cleanupPairs) {
    for (const surface of ["dictation", "voice_ask"] as const) {
      for (const mode of ["off", "on"] as const) {
        test(`${rule} / ${surface} / polish ${mode}`, async () => {
          const env = { ...sttTestPaths(), QA_VOICE_STT_POLISH: mode, QA_VOICE_STT_POLISH_SOCKET: path };
          for (const [raw, text] of [[keep, keep], [change, expected]] as const) {
            const before = requests.length;
            const result = await finalizeTranscriptionResultForSurface(raw, surface, env);
            expect(result.text).toBe(text);
            expect(result.polishStatus).toBe(mode === "on" ? "applied" : "skipped");
            expect(requests.length - before).toBe(mode === "on" ? 1 : 0);
            if (mode === "on") expect(requests[before]).toMatchObject({ surface, raw_text: raw, cleaned_text: text });
          }
        });
      }
    }
  }
});
