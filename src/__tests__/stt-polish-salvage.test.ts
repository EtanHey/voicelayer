// w43: polish is never dropped whole. A rejected reply keeps the spans the
// guards accept; only the failing span falls back to its own text. Synthetic
// text only.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { polishTranscriptionText, salvageRejectedPolish, type STTPolishResult } from "../stt-polish";
import { polishLongTake } from "../stt-polish-chunks";
import { salvageCuts } from "../stt-polish-salvage";

let replies: string[] = [];
let posts = 0;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: req => {
    if (req.method === "GET") return Response.json({ status: "ok" });
    const content = replies[Math.min(posts, replies.length - 1)];
    posts++;
    return Response.json({ choices: [{ message: { content } }] });
  },
});
afterAll(() => server.stop(true));
beforeEach(() => { posts = 0; });
const env = {
  ...process.env,
  QA_VOICE_STT_POLISH: "on",
  QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
  QA_VOICE_STT_POLISH_TIMEOUT_MS: "5000",
};
const polish = (cleanedText: string, ...reply: string[]) => {
  replies = reply;
  return polishTranscriptionText({ rawText: cleanedText, cleanedText, surface: "dictation", env });
};
const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(" ") ?? "";

const head = "So we start the review today and then we ship it.";
const headPolished = "So we start the review today, and then we ship it.";
const tail = "After that we write the notes and send them out.";
const tailPolished = "After that, we write the notes and send them out.";

// One sentence per reason the M4 log records (plus the word-loss guards).
// The middle sentence carries the defect; the others carry a real polish.
const reasons = [
  ["changed lexical content or order", "The blue lantern stays by the gate.", "The gold lantern stays by the gate."],
  ["changed negation", "We do not ship on Friday.", "We do ship on Friday."],
  ["changed protected tokens", "Open src/input.ts before the build.", "Open src/inputs.ts before the build."],
  ["removed code punctuation", "Rename the foo_bar helper later.", "Rename the foo bar helper later."],
  ["invented code identifier", "Call the fetch method next.", "Call fetchUserData next."],
  ["dropped a cut word", "Keep the fu… fragment here.", "Keep the fragment here."],
  ["deleted a repeat", "We need the result. We need the result.", "We need the result."],
  ["added content", "The release can wait.", "The release can wait because the team approved it."],
  ["deleted a retraction", "Pick the red one sorry pick the blue one.", "Pick the blue one."],
] as const;

describe("rejected polish keeps its accepted sentences", () => {
  for (const [label, bad, reply] of reasons) {
    test(`${label}: only the failing sentence stays raw`, async () => {
      const cleaned = `${head} ${bad} ${tail}`;
      const result = await polish(cleaned, `${headPolished} ${reply} ${tailPolished}`);
      expect(result.status).toBe("partial");
      expect(result.polished).toBe(true);
      expect(result.text).toBe(`${headPolished} ${bad} ${tailPolished}`);
      expect(result.reason).toStartWith("Polish salvage: polished=2, unchanged=0, raw=1;");
      expect(words(result.text)).toBe(words(cleaned));
    });
    test(`${label}: a single-sentence take still comes back raw`, async () => {
      const result = await polish(bad, reply);
      expect(result.status).toBe("rejected");
      expect(words(result.text)).toBe(words(bad));
    });
  }

  test("an unchanged accepted span is not polish: the take stays rejected", async () => {
    const result = await polish(`${head} The blue lantern stays.`, `${head} The gold lantern stays.`);
    expect(result.status).toBe("rejected");
    expect(result.text).toBe(`${head} The blue lantern stays.`);
  });

  // Retries fire only for run-on takes (<= 4% internal punctuation), which
  // have few seams. This one has a single comma seam.
  const runOnHead = "so we start the review today and then we ship it after lunch,";
  const runOnTail = "then we read src/input.ts and send the notes out to the whole team before friday so everyone can review the plan and comment on it during the next weekly sync meeting with the whole design group and then we all go home early for the long weekend";
  const runOnHeadPolished = "So we start the review today, and then we ship it after lunch,";
  const runOnTailBad = "then we read src/inputs.ts and send the notes out to the whole team before Friday so everyone can review the plan and comment on it during the next weekly sync meeting with the whole design group and then we all go home early for the long weekend.";
  test("a retryable rejection still retries first; a good retry is fully applied", async () => {
    const good = `${runOnHeadPolished} then we read src/input.ts and send the notes out to the whole team before Friday so everyone can review the plan and comment on it during the next weekly sync meeting with the whole design group and then we all go home early for the long weekend.`;
    const result = await polish(`${runOnHead} ${runOnTail}`, `${runOnHeadPolished} ${runOnTailBad}`, good);
    expect(posts).toBe(2);
    expect(result.status).toBe("applied");
    expect(result.text).toBe(good);
  });

  test("a retry that is rejected again is salvaged, with no third request", async () => {
    const reply = `${runOnHeadPolished} ${runOnTailBad}`;
    const result = await polish(`${runOnHead} ${runOnTail}`, reply, reply);
    expect(posts).toBe(2);
    expect(result.status).toBe("partial");
    expect(result.retried).toBe(true);
    expect(words(result.text)).toBe(words(`${runOnHead} ${runOnTail}`));
    expect(result.text).toStartWith(runOnHeadPolished);
    expect(result.text).toContain("src/input.ts");
  });

  test("shadow mode never salvages", async () => {
    replies = [`${headPolished} The gold lantern stays. ${tailPolished}`];
    const cleaned = `${head} The blue lantern stays. ${tail}`;
    const result = await polishTranscriptionText({ rawText: cleaned, cleanedText: cleaned, env: { ...env, QA_VOICE_STT_POLISH: "shadow" } });
    expect(result.status).toBe("shadowed");
    expect(result.text).toBe(cleaned);
  });
});

describe("seams", () => {
  test("cuts only at an identical mark plus one space between aligned words", () => {
    const cleaned = "Alpha bravo. Charlie delta, echo foxtrot… golf hotel\nindia juliet";
    const cuts = salvageCuts(cleaned, "Alpha bravo. Charlie delta, echo foxtrot… golf hotel\nindia juliet");
    expect(cuts.map(cut => cleaned.slice(cut.cleaned, cut.cleaned + 7))).toEqual(["Alpha b", "Charlie", "echo fo", ""]);
  });
  test("a moved mark is not a seam", () => {
    expect(salvageCuts("Alpha bravo. Charlie delta", "Alpha bravo, charlie delta.")).toEqual([]);
  });
  test("no seam inside inline code", () => {
    expect(salvageCuts("Run `a, b` now", "Run `a, b` now")).toEqual([]);
  });
  test("a changed word beside a seam still allows the cut: no aligned pair crosses it", () => {
    expect(salvageCuts("Alpha bravo. Charlie delta", "Alpha bravo. Charles delta"))
      .toEqual([{ cleaned: 0, candidate: 0 }, { cleaned: 13, candidate: 13 }, { cleaned: 26, candidate: 26 }]);
  });
  test("a deleted sentence gets its own span", () => {
    const cleaned = "Alpha bravo. Charlie delta. Charlie delta. Echo golf.";
    const cuts = salvageCuts(cleaned, "Alpha bravo. Charlie delta. Echo golf.");
    expect(cuts.map(cut => cleaned.slice(cut.cleaned, cut.cleaned + 4))).toEqual(["Alph", "Char", "Char", "Echo", ""]);
  });
  test("a crossing cut is refused", () => {
    // Two aligned words before the cleaned seam, three before the reply's.
    expect(salvageCuts("Alpha bravo. Charlie delta echo", "Alpha bravo charlie. Delta echo")).toEqual([]);
  });
  test("a list marker's dot is not a seam", () => {
    expect(salvageCuts("Things.\n1. First item here.\n2. Second item", "Things:\n1. First item here.\n2. Second item")).toEqual([]);
  });
});

// The cleaned forms win, as with number forms: polish sees the raw text and
// puts back an um/uh/er the rules stage removed, or respells a word by joining
// or splitting it. Before w43 either dropped the whole take's polish.
describe("cleaned forms win", () => {
  test("an um the cleanup removed and polish put back is removed again", async () => {
    const cleaned = "the thing that keeps breaking is the socket so I want it to reconnect quietly";
    const result = await polish(cleaned, "Um, the thing that keeps breaking is the socket, so I want it to reconnect quietly.");
    expect(result.status).toBe("applied");
    expect(result.text).toBe("The thing that keeps breaking is the socket, so I want it to reconnect quietly.");
  });
  test("a mid-sentence uh is removed with its comma", async () => {
    const result = await polish("open the file and set the timeout", "Open the file and, uh, set the timeout.");
    expect(result.status).toBe("applied");
    expect(result.text).toBe("Open the file and, set the timeout.");
  });
  test("a joined spelling keeps the cleaned form and the rest of the polish", async () => {
    const result = await polish("we can not send the e-mail every day", "We cannot send the email every day.");
    expect(result.status).toBe("applied");
    expect(result.text).toBe("We can not send the e-mail every day.");
  });
  test("an identifier polish only joined keeps the spoken words", async () => {
    const result = await polish("ask the paint brush tool next", "Ask the paintBrushTool next.");
    expect(result.status).toBe("applied");
    expect(result.text).toBe("Ask the paint brush tool next.");
  });
  test("an acronym the speaker never said is still refused", async () => {
    const cleaned = "Call the desk now.";
    const result = await polish(cleaned, "Call the ER desk now.");
    expect(result.status).toBe("rejected");
    expect(result.text).toBe(cleaned);
  });
  test("a word the cleanup keeps is not treated as a filler", async () => {
    const cleaned = "It was quick.";
    const result = await polish(cleaned, "It was, like, quick.");
    expect(result.status).toBe("rejected");
    expect(result.text).toBe(cleaned);
  });
});

// A long take's later chunk starts mid-list ("3."): its own markers are not
// invented. Shape from w12's synthetic polish log (4 rejections there).
describe("list markers the cleaned text already has", () => {
  test("a chunk starting at item 3 is polished, not rejected as an invented item", async () => {
    const cleaned = "Don't overwrite the app if it's running ask first.\n3. After installing, open the app once so the permissions prompt shows up.\n4.";
    const reply = "Don't overwrite the app if it's running, ask first.  \n3. After installing, open the app once so the permissions prompt shows up.  \n4.";
    const result = await polish(cleaned, reply);
    expect(result.status).toBe("applied");
    expect(result.text).toBe(reply);
  });
  test("a numbered item the speaker never gave is still refused", async () => {
    const cleaned = "Here is what to do. Write the notes and send them today.";
    const result = await polish(cleaned, "Here is what to do:\n1. Write the notes and send them today.");
    expect(result.status).toBe("rejected");
    expect(result.error).toBe("polish response invented a list item");
    expect(result.text).toBe(cleaned);
  });
});

describe("long takes", () => {
  test("a salvaged chunk keeps its polished spans and the take is partial", async () => {
    const sentence = "The chunk keeps every word it was given today. ";
    const cleanedText = sentence.repeat(80).trim();
    const result = await polishLongTake({ rawText: cleanedText, cleanedText, env }, 5_000, async input => ({
      inputText: input.cleanedText, text: input.cleanedText.replace("today.", "today!"), polishedText: input.cleanedText,
      mode: "on", status: "partial", surface: "dictation", changed: true, retried: false, latencyMs: 1, polished: true,
    }));
    expect(result.status).toBe("partial");
    expect(result.chunkCounts?.applied).toBe(result.chunkCounts?.total);
    expect(result.reason).toContain("salvaged=");
    expect(result.text).toContain("today!");
  });
});

// Seeded synthetic takes: whatever the reply does, every supplied word
// survives in order, and every applied change passed the same guards.
describe("word conservation property", () => {
  const vocab = ("alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa " +
    "quebec romeo sierra tango uniform victor whiskey xray yankee zulu amber cedar maple willow river stone").split(" ");
  let seed = 4343;
  const rand = (n: number) => { // mulberry32
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) % n;
  };
  const sentence = () => {
    const n = 4 + rand(8);
    const list = Array.from({ length: n }, () => vocab[rand(vocab.length)]);
    list[0] = list[0][0].toUpperCase() + list[0].slice(1);
    return list.join(" ") + ".";
  };
  const mutate = (s: string): string => {
    const list = s.slice(0, -1).split(" ");
    const at = 1 + rand(list.length - 1);
    switch (rand(4)) {
      case 0: list.splice(at, 1); break;
      case 1: list[at] = "zeppelin"; break;
      case 2: list.splice(at, 0, "suddenly"); break;
      // A case-only swap is a real (accepted) polish, not a defect.
      default: if (list[at - 1].toLowerCase() === list[at].toLowerCase()) list[at] = "zeppelin";
        else [list[at - 1], list[at]] = [list[at], list[at - 1]];
    }
    return list.join(" ") + ".";
  };
  const comma = (s: string) => s.replace(/^(\S+ \S+) /u, "$1, ");
  test("300 takes: salvage never loses, adds or moves a word", () => {
    let partial = 0, eligible = 0;
    for (let take = 0; take < 300; take++) {
      const cleaned = Array.from({ length: 2 + rand(6) }, sentence);
      const bad = new Set(Array.from({ length: 1 + rand(2) }, () => rand(cleaned.length)));
      const reply = cleaned.map((s, i) => bad.has(i) ? mutate(s) : comma(s));
      const cleanedText = cleaned.join(" ");
      if (bad.size < cleaned.length) eligible++;
      const rejected: STTPolishResult = {
        inputText: cleanedText, text: cleanedText, polishedText: reply.join(" "), mode: "on", status: "rejected",
        surface: "dictation", changed: false, retried: false, latencyMs: 0, polished: false, reason: "x", error: "x",
      };
      const result = salvageRejectedPolish(cleanedText, rejected, env);
      expect(words(result.text)).toBe(words(cleanedText));
      if (result.status === "partial") {
        partial++;
        for (const i of bad) expect(result.text).toContain(cleaned[i]);
      }
    }
    // Every take with at least one clean sentence keeps that sentence's polish.
    expect(eligible).toBeGreaterThan(200);
    expect(partial).toBe(eligible);
  });
});
