// w43: polish is never dropped whole. A rejected reply keeps the spans the
// guards accept; only the failing span falls back to its own text. Synthetic
// text only.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { polishTranscriptionText, salvageRejectedPolish, type STTPolishResult } from "../stt-polish";
import { polishLongTake } from "../stt-polish-chunks";
import { salvageCuts, salvageSpans } from "../stt-polish-salvage";
import { exactWords } from "./setup/exact-words";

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
// Exact words: case (but a sentence-start capital), marks and list-marker places.
const words = exactWords;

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
    // The rules stage capitalizes a sentence start, so the cleaned text does too.
    const cleaned = "The thing that keeps breaking is the socket so I want it to reconnect quietly";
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
  // Review round 1, finding 1: milli is not mega.
  test("a removed filler never capitalizes a unit (mW stays mW)", async () => {
    const result = await polish("mW is the unit we use here", "Um, mW is the unit we use here.");
    expect(result.text).toBe("mW is the unit we use here.");
    expect(words(result.text)).toBe(words("mW is the unit we use here"));
  });
  test("a removed filler never capitalizes a unit (mA stays mA)", async () => {
    const result = await polish("mA flows through the wire", "Er, mA flows through the wire.");
    expect(result.text).toBe("mA flows through the wire.");
  });
  test("a salvaged span keeps mW too", async () => {
    const result = await polish("mW is the unit we use here so keep it. Send the blue case.", "Um, mW is the unit we use here, so keep it. Send the gold case.");
    expect(result.status).toBe("partial");
    expect(result.text).toBe("mW is the unit we use here, so keep it. Send the blue case.");
  });
  test("a span whose only change was the filler is not polish (the review's input)", async () => {
    const cleaned = "mW is the unit we use here. Send the blue case.";
    const result = await polish(cleaned, "Um, mW is the unit we use here. Send the gold case.");
    expect(result.status).toBe("rejected");
    expect(result.text).toBe(cleaned);
  });
  test("a lower-case word the cleaned text starts a sentence with keeps its case", async () => {
    const result = await polish("npm is the tool we use", "Um, npm is the tool we use.");
    expect(result.text).toBe("npm is the tool we use.");
  });
  test("a plain word still takes the sentence capital", async () => {
    const result = await polish("The cat sat on the mat", "Um, the cat sat on the mat.");
    expect(result.text).toBe("The cat sat on the mat.");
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
  // Review round 1, finding 2: the right digit in the wrong place is invented.
  test("a supplied marker moved onto another item is refused, as on base", async () => {
    const cleaned = "Keep the blue keys in box 3. Move the red keys tomorrow.\n3. Lock the gate now.";
    const result = await polish(cleaned, "Keep the blue keys in box\n3. Move the red keys tomorrow. 3. Lock the gate now.");
    expect(result.status).toBe("rejected");
    expect(result.error).toBe("polish response invented a list item");
    expect(words(result.text)).toBe(words(cleaned));
    expect(result.text).toContain("\n3. Lock");
  });
});

// Review round 1, finding 3: letters are compared with their attached marks.
describe("Hebrew marks", () => {
  const sin = "\u05e9\u05c2", shin = "\u05e9\u05c1";
  test("a sin dot changed to a shin dot is a changed word, in a span too", async () => {
    const cleaned = `הוא ${sin}ר היום כאן. Keep the blue case.`;
    const result = await polish(cleaned, `הוא ${shin}ר היום כאן. Keep the gold case.`);
    expect(result.status).toBe("rejected");
    expect(result.text).toContain(`${sin}ר`);
    expect(result.text).not.toContain(shin);
  });
  test("a reply that only drops a mark is a changed word", async () => {
    const cleaned = `הוא ${sin}ר היום כאן`;
    const result = await polish(cleaned, "הוא שר היום כאן.");
    expect(result.status).toBe("rejected");
    expect(result.text).toContain(`${sin}ר`);
  });
  test("a reply that only adds a mark is a changed word", async () => {
    const result = await polish("הוא שר היום כאן", `הוא ${sin}ר היום כאן.`);
    expect(result.status).toBe("rejected");
  });
  test("the precomposed and decomposed spellings are the same word", async () => {
    const result = await polish(`הוא \ufb2bר היום כאן`, `הוא ${sin}ר היום כאן.`);
    expect(result.status).toBe("applied");
  });
  test("text without marks is polished as before", async () => {
    const result = await polish("הוא שר היום כאן", "הוא שר היום כאן.");
    expect(result.status).toBe("applied");
    expect(result.text).toBe("הוא שר היום כאן.");
  });
});

// Review round 1, time bound: salvage is synchronous and runs before delivery.
describe("salvage time limit", () => {
  const tail2 = "Then we close the laptop and walk home.";
  const tail2Polished = "Then we close the laptop, and walk home.";
  const bad = "The blue lantern stays by the gate.";
  const cleaned = `${head} ${tail} ${bad} ${tail2}`;
  const reply = `${headPolished} ${tailPolished} The gold lantern stays by the gate. ${tail2Polished}`;
  const rejected = (cleanedText: string, polishedText: string): STTPolishResult => ({
    inputText: cleanedText, text: cleanedText, polishedText, mode: "on", status: "rejected",
    surface: "dictation", changed: false, retried: false, latencyMs: 0, polished: false, reason: "x", error: "x",
  });
  test("past the limit, spans not yet checked keep his cleaned text", () => {
    let t = 0;
    const result = salvageRejectedPolish(cleaned, rejected(cleaned, reply), env, { limitMs: 100, now: () => (t += 50) - 50 });
    expect(result.status).toBe("partial");
    expect(result.text).toBe(`${headPolished} ${tailPolished} ${bad} ${tail2}`);
    expect(result.reason).toStartWith("Polish salvage: polished=1, unchanged=0, raw=0, late=1;");
  });
  test("with no time at all the take stays rejected", () => {
    const result = salvageRejectedPolish(cleaned, rejected(cleaned, reply), env, { limitMs: 0 });
    expect(result.status).toBe("rejected");
    expect(result.text).toBe(cleaned);
  });
  test("a long take of failing spans stops near the limit on the real clock", () => {
    // 140 sentences fits the alignment cap; unbounded this took 134 ms on the M1.
    const sentences = Array.from({ length: 140 }, (_, i) => `Sentence ${i} keeps the blue lantern here.`);
    const big = sentences.join(" ");
    const bigReply = sentences.map((s, i) => i % 2 ? s.replace("blue", "gold") : s.replace("keeps the", "keeps, the")).join(" ");
    const startedAt = performance.now();
    const result = salvageRejectedPolish(big, rejected(big, bigReply), env);
    const elapsed = performance.now() - startedAt;
    expect(words(result.text)).toBe(words(big));
    // The limit, one span check in flight and the whole-take check; generous for a busy host.
    expect(elapsed).toBeLessThan(600);
  });
  test("a slow span check cannot hold delivery: 300 spans of 5 ms stop near 100 ms", () => {
    const list = Array.from({ length: 300 }, (_, i) => `Item ${i} here.`); // 900 words, under the alignment cap
    const startedAt = performance.now();
    const pieces = salvageSpans(list.join(" "), list.map(s => s.replace("Item", "item")).join(" "), (_c, p) => {
      const until = performance.now() + 5;
      while (performance.now() < until) { /* a slow guard */ }
      // Accept one item at a time, so the whole bisection runs (~600 checks).
      return p.includes(". ") ? null : p;
    }, c => c, () => performance.now() - startedAt >= 100);
    const elapsed = performance.now() - startedAt;
    expect(pieces?.some(piece => piece.kind === "late")).toBe(true);
    expect(elapsed).toBeLessThan(400); // unbounded: about 3 s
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

  // Units, Hebrew marks and list markers (review round 1). Good sentences get a
  // comma or a put-back "Um," (cleaned forms remove it again, and must not
  // capitalize "mW"); bad ones change a word, a mark or a marker's place.
  const units = ["mW", "kWh", "mA", "GHz"];
  const hebrew = ["\u05e9\u05c2\u05e8", "\u05e9\u05c1\u05b8\u05dc\u05d5\u05b9\u05dd", "\u05d1\u05bc\u05b0\u05e1\u05b5\u05d3\u05b6\u05e8"];
  const markedWord = () => {
    const pick = rand(10);
    return pick < 2 ? units[rand(units.length)] : pick < 4 ? hebrew[rand(hebrew.length)] : vocab[rand(vocab.length)];
  };
  const markedSentence = () => {
    const list = Array.from({ length: 4 + rand(6) }, markedWord);
    if (rand(4) === 0) list[0] = units[rand(units.length)];
    if (/^\p{Ll}+$/u.test(list[0])) list[0] = list[0][0].toUpperCase() + list[0].slice(1);
    return list.join(" ") + ".";
  };
  const markedMutate = (s: string): string => {
    if (rand(2) === 0) {
      const swapped = s.replace("\u05c2", "\u05c1").replace(/\u05bc/u, "");
      if (swapped !== s) return swapped;
    }
    return mutate(s);
  };
  const putBackUm = (s: string) => `Um, ${/^\p{Lu}\p{Ll}*$/u.test(s.split(" ")[0]) ? s[0].toLowerCase() + s.slice(1) : s}`;
  test("300 takes with units, marks and list markers: every word exact", () => {
    let partial = 0, umUnits = 0;
    for (let take = 0; take < 300; take++) {
      const cleaned = Array.from({ length: 3 + rand(5) }, markedSentence);
      const markers = cleaned.map((_, i) => i > 0 && rand(4) === 0 ? 1 + rand(9) : 0);
      const bad = new Set(Array.from({ length: 1 + rand(2) }, () => rand(cleaned.length)));
      const reply = cleaned.map((s, i) => {
        if (!bad.has(i)) {
          if (rand(3) > 0) return comma(s);
          if (units.includes(s.split(" ")[0])) umUnits++;
          return putBackUm(s);
        }
        return markedMutate(s);
      });
      const join = (list: string[], moveMarker: boolean) => list.map((s, i) => {
        if (!markers[i]) return i ? ` ${s}` : s;
        if (!moveMarker || !bad.has(i)) return `\n${markers[i]}. ${s}`;
        return ` ${markers[i]}. ${s}`;
      }).join("");
      const cleanedText = join(cleaned, false);
      let replyText = join(reply, true);
      // A bad item's marker moves into the sentence before it, as in the review.
      for (const i of bad) {
        if (!markers[i]) continue;
        const prior = reply[i - 1];
        const cut = prior.lastIndexOf(" ");
        if (cut > 0) replyText = replyText.replace(prior, `${prior.slice(0, cut)}\n${markers[i]}.${prior.slice(cut)}`);
      }
      const result = salvageRejectedPolish(cleanedText, {
        inputText: cleanedText, text: cleanedText, polishedText: replyText, mode: "on", status: "rejected",
        surface: "dictation", changed: false, retried: false, latencyMs: 0, polished: false, reason: "x", error: "x",
      }, env);
      expect(words(result.text)).toBe(words(cleanedText));
      if (result.status === "partial") partial++;
    }
    expect(umUnits).toBeGreaterThan(10);
    expect(partial).toBeGreaterThan(150);
  });
});
