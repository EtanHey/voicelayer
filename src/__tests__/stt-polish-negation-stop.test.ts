// w82: polish must not end a sentence right after a negation he did not end
// there ("do not delete it" is not "do not. Delete it"). Synthetic text only.
// Everything goes through polishTranscriptionText, so the file also runs
// against older sources.
import { afterAll, describe, expect, test } from "bun:test";
import { polishTranscriptionText } from "../stt-polish";
import { exactWords } from "./setup/exact-words";

let replyTo: (cleaned: string) => string | null = cleaned => cleaned;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: async req => {
    if (req.method === "GET") return Response.json({ status: "ok" });
    const body = await req.json() as { messages: Array<{ content: string }> };
    const cleaned = body.messages.at(-1)!.content.split("VoiceLayer cleaned text to fix:\n")[1];
    const content = replyTo(cleaned);
    return content === null ? new Response("down", { status: 500 }) : Response.json({ choices: [{ message: { content } }] });
  },
});
afterAll(() => server.stop(true));
const env = {
  ...process.env,
  QA_VOICE_STT_POLISH: "on",
  QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
  QA_VOICE_STT_POLISH_TIMEOUT_MS: "8000",
};
const polish = (cleanedText: string, reply: string | typeof replyTo) => {
  replyTo = typeof reply === "string" ? () => reply : reply;
  return polishTranscriptionText({ rawText: cleanedText, cleanedText, surface: "dictation", env });
};

describe("a stop right after a negation, on every path", () => {
  test("accepted reply: his gap and small letter return, the comma stays", async () => {
    const result = await polish("please do not delete it and tell me when it is done",
      "Please do not. Delete it, and tell me when it is done.");
    expect(result.status).toBe("applied");
    expect(result.text).toBe("Please do not delete it, and tell me when it is done.");
  });

  test("second chance with cleaned forms", async () => {
    const result = await polish("please do not delete it and tell me when it is done",
      "Um, please do not. Delete it, and tell me when it is done.");
    expect(result.status).toBe("applied");
    expect(result.text).toBe("please do not delete it, and tell me when it is done.");
  });

  test("salvage keeps the other polish of the same span", async () => {
    const result = await polish(
      "We start today. Please do not delete it and tell me when it is done. The blue lantern stays by the gate.",
      "We start today. Please do not. Delete it, and tell me when it is done. The gold lantern stays by the gate.");
    expect(result.status).toBe("partial");
    expect(result.text).toBe(
      "We start today. Please do not delete it, and tell me when it is done. The blue lantern stays by the gate.");
  });

  test("salvage whose only change was that stop is not polish", async () => {
    const cleaned = "We start today. Please do not delete it today. The blue lantern stays by the gate.";
    const result = await polish(cleaned,
      "We start today. Please do not. Delete it today. The gold lantern stays by the gate.");
    expect(result.status).toBe("rejected");
    expect(result.polished).toBe(false);
    expect(result.text).toBe(cleaned);
  });

  const runOn = "the old printer in the back room is loud and we said do not delete the queue before the backup runs tonight because people still need it";
  test("punctuation floor taking marks from a refused reply", async () => {
    const result = await polish(runOn, runOn.replace("printer", "scanner").replace("loud and", "loud, and")
      .replace("do not delete", "do not. Delete") + ".");
    expect(result.status).toBe("rejected");
    expect(result.text).toBe(runOn.replace("loud and", "loud, and") + ".");
  });

  const questions = "do you think the old printer is loud or not do you want to move it to the other room what is the plan for the day";
  const floored = "Do you think the old printer is loud or not do you want to move it to the other room? What is the plan for the day?";
  test("question floor after a refused reply", async () => {
    const result = await polish(questions, "Nothing like it.");
    expect(result.status).toBe("rejected");
    expect(result.text).toBe(floored);
  });

  test("question floor after a failed request", async () => {
    const result = await polish(questions, () => null);
    expect(result.status).toBe("failed");
    expect(result.text).toBe(floored);
  });

  test("long take in chunks", async () => {
    const sentence = "Please do not delete the queue before the backup runs tonight. ";
    const cleaned = sentence.repeat(70).trim();
    const result = await polish(cleaned, chunk => chunk
      .replaceAll("do not delete", "do not. Delete").replaceAll("queue before", "queue, before"));
    expect(result.status).toBe("applied");
    expect(result.chunkCounts!.total).toBeGreaterThan(1);
    expect(result.text.replace(/\s+/gu, " ")).toBe(cleaned.replaceAll("queue before", "queue, before"));
  });
});

describe("forms of the stop and of the negation", () => {
  const cases: Array<[string, string, string, string]> = [
    ["question mark", "why not delete it now", "Why not? Delete it now.", "Why not delete it now."],
    ["semicolon", "please do not delete it now", "Please do not; delete it now.", "Please do not delete it now."],
    ["line break", "please do not delete it now", "Please do not\n\nDelete it now.", "Please do not delete it now."],
    ["bullet", "please do not delete it now", "Please do not.\n- Delete it now.", "Please do not delete it now."],
    ["no space after the stop", "please do not delete it now", "Please do not.Delete it now.", "Please do not delete it now."],
    ["full-width stop", "please do not delete it now", "Please do not。Delete it now.", "Please do not delete it now."],
    ["his comma", "no, we should ship it today", "No. We should ship it today.", "No, we should ship it today."],
    ["contraction, curly to straight", "I can’t open the door today", "I can't. Open the door today.", "I can't open the door today."],
    ["contraction without apostrophe", "we dont ship on friday", "We dont. Ship on Friday.", "We dont ship on Friday."],
    ["Hebrew", "אני לא רוצה את זה היום", "אני לא. רוצה את זה היום.", "אני לא רוצה את זה היום."],
    ["twice", "do not go do not go there", "Do not. Go, do not. Go there.", "Do not go, do not go there."],
    ["quote closed at the stop", "he said do not delete it now", 'He said "do not." Delete it now.', 'He said "do not" delete it now.'],
    ["quote opened after the stop", "he said do not delete it now", 'He said do not. "Delete it now."', 'He said do not "delete it now."'],
    ["bold", "please do not delete it now", "Please **do not.** Delete it now.", "Please **do not** delete it now."],
    ["italic with underscores", "please do not delete it now", "Please do _not_. Delete it now.", "Please do _not_ delete it now."],
    ["italic with stars", "please do not delete it now", "Please do *not*. Delete it now.", "Please do *not* delete it now."],
    ["dotted name next", "do not .gitignore the file today", "Do not. .gitignore the file today.", "Do not .gitignore the file today."],
    ["a capital that is not the stop's", "of course not I would never do that", "Of course not. I would never do that.", "Of course not I would never do that."],
  ];
  for (const [label, cleaned, reply, wanted] of cases) {
    test(label, async () => {
      const result = await polish(cleaned, reply);
      expect(result.status).toBe("applied");
      expect(result.text).toBe(wanted);
    });
  }

  test("a list he spoke keeps its lines, without the stop before it", async () => {
    const cleaned = "we do not first of all delete the file second of all move the folder";
    const items = "\n1. First of all, delete the file.\n2. Second of all, move the folder.";
    expect((await polish(cleaned, `We do not.${items}`)).text).toBe(`We do not${items}`);
    expect((await polish(cleaned, `We do not:${items}`)).text).toBe(`We do not:${items}`);
  });
});

describe("what stays", () => {
  const cases: Array<[string, string, string]> = [
    ["his own stop, with the new capital", "I said no. delete it now", "I said no. Delete it now."],
    ["his own line that is only a no", "is it ready\nno\nship it now", "Is it ready?\nNo.\nShip it now."],
    ["a take that is only a no", "no", "No."],
    ["a negation that ends the take", "I would rather not", "I would rather not."],
    ["a comma after a negation", "no we should ship it today", "No, we should ship it today."],
    ["a stop after another word", "we do not know ship it anyway", "We do not know. Ship it anyway."],
    ["his cutoff", "do not… delete it now", "Do not… Delete it now."],
    ["a dot that belongs to the next word", "do not .env the file today", "Do not .env the file today."],
  ];
  for (const [label, cleaned, reply] of cases) {
    test(label, async () => {
      const result = await polish(cleaned, reply);
      expect(result.status).toBe("applied");
      expect(result.text).toBe(reply);
    });
  }
});

test("300 generated takes: no new stop after a negation, every other stop and every word stays", async () => {
  const vocab = "alpha bravo delta echo hotel lima mike not never don't can't without no לא".split(" ");
  const negation = /^(?:not|never|don't|can't|without|no|לא)$/u;
  let seed = 8282;
  const rand = (n: number) => { // mulberry32
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) % n;
  };
  let guarded = 0;
  for (let take = 0; take < 300; take++) {
    const list = Array.from({ length: 4 + rand(14) }, () => vocab[rand(vocab.length)]);
    const his = list.map(() => rand(6) === 0), added = list.map(() => rand(3) === 0);
    const upper = (word: string) => word[0].toUpperCase() + word.slice(1);
    const render = (stop: (i: number) => boolean) => list.map((word, i) =>
      (i > 0 && stop(i - 1) ? upper(word) : word) + (i === list.length - 1 || stop(i) ? "." : "")).join(" ");
    const cleaned = render(i => his[i]);
    const wanted = render(i => his[i] || (added[i] && !negation.test(list[i])));
    guarded += added.filter((stop, i) => stop && !his[i] && i < list.length - 1 && negation.test(list[i])).length;
    const result = await polish(cleaned, render(i => his[i] || added[i]));
    expect(result.status).toBe("applied");
    expect(result.text).toBe(wanted);
    expect(exactWords(result.text).toLowerCase()).toBe(exactWords(cleaned).toLowerCase());
  }
  expect(guarded).toBeGreaterThan(200);
});
