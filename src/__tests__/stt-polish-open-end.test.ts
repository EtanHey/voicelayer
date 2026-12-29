// w84: salvage cuts a refused reply at his own marks, then runs the punctuation
// floor on the span it gives back. A span cut at his comma, semicolon or colon
// is the middle of a sentence, so the floor may not end it ("tonight,. and we").
// Synthetic text only, all through public functions, so it also runs on older sources.
import { afterAll, describe, expect, test } from "bun:test";
import { polishTranscriptionText } from "../stt-polish";
import { polishLongTake } from "../stt-polish-chunks";
import { exactWords } from "./setup/exact-words";

let replyTo: (cleaned: string) => string = cleaned => cleaned;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: async req => {
    if (req.method === "GET") return Response.json({ status: "ok" });
    const body = await req.json() as { messages: Array<{ content: string }> };
    const cleaned = body.messages.at(-1)!.content.split("VoiceLayer cleaned text to fix:\n")[1];
    return Response.json({ choices: [{ message: { content: replyTo(cleaned) } }] });
  },
});
afterAll(() => server.stop(true));
const env = {
  ...process.env,
  QA_VOICE_STT_POLISH: "on",
  QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
  QA_VOICE_STT_POLISH_TIMEOUT_MS: "8000",
};
const input = (cleanedText: string) => ({ rawText: cleanedText, cleanedText, surface: "dictation" as const, env });
const polish = (cleanedText: string, reply: typeof replyTo) => {
  replyTo = reply;
  return polishTranscriptionText(input(cleanedText));
};

// The floor needs 18 words with at most one mark in 25, his closing comma included.
// The middle span is refused (a changed word); the last one carries real polish.
const middle = "the old printer in the back room is loud and people said the blue lantern stays by the gate until the backup on the second server runs late tonight";
const refuse = (text: string) => text.replace("blue lantern", "gold lantern");
const marks = (text: string) => refuse(text).replace("loud and", "loud, and");
const lastPolish = (text: string) => text.replace("the notes tomorrow", "the notes, tomorrow");
const kept = middle.replace("loud and", "loud, and");
// 40 words or more: the floor ends a long run-on even when the reply has no usable mark.
const long = `${middle} because nobody has moved it to the other room since the last visit and the noise carries through the wall all day`;
const questions = "what is the plan for the blue lantern do you think the old printer is loud can we move it to the other room today";

describe("a span in the middle of a sentence gains no end mark", () => {
  for (const mark of [",", ";", ":"]) {
    test(`marks taken from the refused reply, his "${mark}" stays alone`, async () => {
      const his = `We start the review today${mark} ${middle}${mark} and we write the notes tomorrow.`;
      const result = await polish(his, text => lastPolish(marks(text)));
      expect(result.status).toBe("partial");
      expect(result.text).toBe(`We start the review today${mark} ${kept}${mark} and we write the notes, tomorrow.`);
      expect(exactWords(result.text)).toEqual(exactWords(his));
    });

    test(`long run-on floor, his "${mark}" stays alone`, async () => {
      const his = `We start the review today${mark} ${long}${mark} and we write the notes tomorrow.`;
      const result = await polish(his, text => lastPolish(refuse(text)));
      expect(result.status).toBe("partial");
      expect(result.text).toBe(lastPolish(his));
    });

    test(`question floor, his "${mark}" stays alone`, async () => {
      const his = `We start the review today. ${questions}${mark} and we write the notes tomorrow.`;
      const result = await polish(his, text => lastPolish(refuse(text)));
      expect(result.status).toBe("partial");
      expect(result.text).toBe("We start the review today. What is the plan for the blue lantern? Do you think the old printer is loud? " +
        `Can we move it to the other room today${mark} and we write the notes, tomorrow.`);
    });
  }

  test("a refused span that opens the take", async () => {
    const his = `${middle}, and we write the notes tomorrow.`;
    const result = await polish(his, text => lastPolish(marks(text)));
    expect(result.status).toBe("partial");
    expect(result.text).toBe(`${kept}, and we write the notes, tomorrow.`);
  });

  test("inside a long-take chunk", async () => {
    const his = Array.from({ length: 16 }, () => `We start the review today, ${middle}, and we write the notes tomorrow.`).join(" ");
    replyTo = text => text.replaceAll("blue lantern", "gold lantern").replaceAll("loud and", "loud, and")
      .replaceAll("the notes tomorrow", "the notes, tomorrow");
    const result = await polishLongTake(input(his), 8000, polishTranscriptionText);
    expect(result.status).toBe("partial");
    expect(result.chunkCounts!.total).toBeGreaterThan(1);
    expect(result.chunkCounts!.applied).toBe(result.chunkCounts!.total);
    expect(result.text).not.toMatch(/[,;:]\s*[.!?]/u);
    expect(exactWords(result.text)).toEqual(exactWords(his));
  });
});

test("one refused span keeps his comma, his negation and his literal code, and still takes the reply's comma", async () => {
  const span = "the old printer in the back room is loud and people said the blue lantern stays by the gate " +
    "so do not delete the old backup and run `make a clean copy` on the second server late tonight";
  const his = `We start the review today, ${span}, and we write the notes tomorrow.`;
  const result = await polish(his, text => lastPolish(marks(text)).replace("not delete", "not. Delete").replace("`make a", "`make, a"));
  expect(result.status).toBe("partial");
  expect(result.text).toBe(lastPolish(his).replace("loud and", "loud, and"));
});

describe("controls: the same on main", () => {
  test("a refused span that ends the take still gains its mark", async () => {
    const result = await polish(`We write the notes tomorrow, ${middle}`, text => lastPolish(marks(text)));
    expect(result.status).toBe("partial");
    expect(result.text).toBe(`We write the notes, tomorrow, ${kept}.`);
  });

  test("a question floor keeps the mark of a span he ended himself", async () => {
    const result = await polish(`We start the review today. ${questions}. We write the notes tomorrow.`, text => lastPolish(refuse(text)));
    expect(result.status).toBe("partial");
    expect(result.text).toContain("Can we move it to the other room today? We write the notes, tomorrow.");
  });

  for (const [name, cut] of [["dash", " - "], ["long dash", " — "], ["ellipsis", "… "], ["three dots", "... "]] as const) {
    test(`his ${name} is never a cut, so no mark lands on it`, async () => {
      const his = `We start the review today. ${middle}${cut}and we wait. We write the notes tomorrow.`;
      const result = await polish(his, text => lastPolish(marks(text)));
      expect(result.status).toBe("partial");
      // Three dots are too many marks for the floor, so that span stays as he said it.
      expect(result.text).toBe(`We start the review today. ${cut === "... " ? middle : kept}${cut}and we wait. We write the notes, tomorrow.`);
    });
  }
});
