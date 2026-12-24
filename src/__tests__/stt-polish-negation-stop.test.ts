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

  test("a list he spoke keeps its lines, tied to the negation by a colon", async () => {
    const cleaned = "we do not first of all delete the file second of all move the folder";
    const items = "\n1. First of all, delete the file.\n2. Second of all, move the folder.";
    expect((await polish(cleaned, `We do not.${items}`)).text).toBe(`We do not:${items}`);
    expect((await polish(cleaned, `We do not:${items}`)).text).toBe(`We do not:${items}`);
    expect((await polish(cleaned, `We do not${items}`)).text).toBe(`We do not:${items}`);
    expect((await polish(cleaned.replace("not first", "not, first"), `We do not.${items}`)).text).toBe(`We do not,${items}`);
    expect((await polish("do not firstly delete secondly move", "Do not.\n1. Firstly, delete.\n2. Secondly, move.")).text)
      .toBe("Do not:\n1. Firstly, delete.\n2. Secondly, move.");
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

describe("the gap is rebuilt from his (review round 1)", () => {
  const cases: Array<[string, string, string, string]> = [
    ["a decimal inside new brackets", "not .5", "Not (.5)", "Not (.5)"],
    ["a decimal inside new brackets after a stop", "not .5 today", "Not. (.5) today.", "Not (.5) today."],
    ["a decimal the reply moved", "we do not .5 people", "We do not.5 people", "We do not .5 people"],
    ["a number the reply glued to a stop", "we do not 5 people", "We do not.5 people", "We do not 5 people"],
    ["braces", "not now", "Not. {Now}.", "Not {now}."],
    ["emphasis opening a new line", "not now", "Not.\n*Now*.", "Not *now*."],
    ["bold opening a new line", "not now", "Not.\n**Now**.", "Not **now**."],
    ["his comma before a new quote", "not, now", "Not. “Now.”", "Not, “now.”"],
    ["his comma after a new quote", "we do not, want it", "We do “not.” Want it.", "We do “not”, want it."],
    ["quotes closing and opening", "not now", "“Not.” “Now.”", "“Not” “now.”"],
    ["quotes the reply dropped", 'we do "not" want it', "We do not. Want it.", "We do not want it."],
    ["a number in brackets on a new line is no list", "we do not 5 today", "We do not\n(5) today.", "We do not (5) today."],
    ["a minus sign on its own line", "not 5", "Not\n− 5", "Not 5"],
    ["a quote-block mark before a number", "not 5", "Not\n>\u00a05", "Not 5"],
    ["emphasis around a number", "not 5 people", "Not. **5** people.", "Not **5** people."],
    ["emphasis from a number on", "not 5 people", "Not. *5 people*.", "Not *5 people*."],
    ["a quote and emphasis around a number", "not 5 people", "Not. “*5*” people.", "Not “*5*” people."],
    ["emphasis on the negation before a number", "not 5 people", "**Not**. 5 people.", "**Not** 5 people."],
    ["a sign before one number, another between two", "not 5 or 6 7", "Not. −5 or 6−7.", "Not 5 or 6−7."],
    ["his own sign", "not −5 today", "Not. (−5) today.", "Not (−5) today."],
    ["line separator", "not now", "Not\u2028Now.", "Not now."],
    ["paragraph separator", "not now", "Not\u2029Now.", "Not now."],
    ["next line", "not now", "Not\u0085Now.", "Not now."],
    ["full-width full stop", "not now", "Not． Now.", "Not now."],
    ["Arabic question mark", "not now", "Not؟ Now.", "Not now."],
  ];
  for (const [label, cleaned, reply, wanted] of cases) {
    test(label, async () => {
      const result = await polish(cleaned, reply);
      expect(result.status).toBe("applied");
      expect(result.text).toBe(wanted);
    });
  }

  test("generated gaps: words, digits, pairs and his marks hold, no new sentence end", async () => {
    const pairs = ["()", "[]", "{}", "<>", "“”", "„“", "«»", "‹›", "「」", "（）", '""', "``", "**", "__", "~~", "||", "$$", "＂＂"].map(pair => [...pair]);
    const stops = [". ", ".", "! ", "? ", "; ", ": ", "。", "． ", "\n", "\n\n", ".\n- ", ".\n* ", "\u2028", ".\u0085"];
    const digits = (text: string) => (text.match(/\.?\d+/gu) ?? []).join(" ");
    const plain = (text: string) => (text.toLowerCase().match(/[a-z]+/gu) ?? []).join(" ");
    let applied = 0;
    for (const [open, close] of pairs) for (const his of [" ", ", ", "… "]) for (const next of ["want", "5", ".5"]) for (const stop of stops) {
      // Math signs used as a pair ("<5>", "~~5~~", "||5||"): the rule drops a sign before
      // a number and never edits past the gap, so the far one would stay alone.
      if (next !== "want" && /\p{Sm}/u.test(open)) continue;
      const cleaned = `we do not${his}${next} today`;
      const mark = his === "… " ? "…" : "", word = next === "want" ? "Want" : next;
      const replies = [
        `We do ${open}not${mark}${stop.replace(/[\n\u0085].*$/su, "").trimEnd() || "."}${close} ${word} today.`,
        `We do ${open}not${close}${mark}${stop}${word} today.`,
        `We do not${mark}${stop}${open}${word}${close} today.`,
        `We ${open}do not${mark}${stop}${word}${close} today.`,
      ];
      for (const reply of replies) {
        // restoreSourceEllipsisMarkers eats a point glued to a cutoff before this rule runs.
        if (/…\.+\d/u.test(reply)) continue;
        const result = await polish(cleaned, reply);
        const at = JSON.stringify([cleaned, reply, result.text]);
        if (result.status === "applied") applied++;
        expect(plain(result.text), at).toBe(plain(cleaned));
        expect(digits(result.text), at).toBe(digits(cleaned));
        // The gap holds his mark, spaces and pair marks: nothing that ends a sentence.
        const gap = /not([^a-z\d]*?)(?:want|\.?5)/iu.exec(result.text)![1];
        expect(gap.replaceAll(open, "").replaceAll(close, "").trim(), at).toBe(his.trim());
        expect(gap, at).not.toMatch(/[\n\u0085\u2028]/u);
        const of = (mark: string) => result.text.split(mark).length - 1;
        if (open === close) expect(of(open) % 2, at).toBe(0);
        else expect(of(open), at).toBe(of(close));
      }
    }
    expect(applied).toBeGreaterThan(5_000);
  }, 60_000);
});

test("generated signs: no math sign lands on a number", async () => {
  let applied = 0;
  for (const sign of ["−", "+", "±", "<", "=", "~"]) for (const his of [" ", ", "]) for (const next of ["5", ".5"])
    for (const stop of [". ", ".", "! ", "\n", "\n\n", ".\n", "\u2028", "。", "． "]) for (const space of ["", " ", "\u00a0"])
      for (const [open, close] of [["", ""], ["(", ")"], ["“", "”"]]) for (const tail of ["", " and 3 = 3"]) {
        const cleaned = `we do not${his}${next} today${tail}`;
        for (const gap of [`${stop}${open}${sign}${space}`, `${sign}${stop}${open}`, `${stop}${sign}${space}${open}`]) {
          const reply = `We do not${gap}${next}${close} today${tail}.`;
          const result = await polish(cleaned, reply);
          if (result.status !== "applied") continue;
          applied++;
          expect(result.text, JSON.stringify([cleaned, reply])).toBe(`We do not${his}${open}${next}${close} today${tail}.`);
        }
      }
  expect(applied).toBeGreaterThan(2_000);
}, 60_000);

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
