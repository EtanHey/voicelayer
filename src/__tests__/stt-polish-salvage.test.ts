// w43: polish is never dropped whole. A rejected reply keeps the spans the
// guards accept; only the failing span falls back to its own text. Synthetic
// text only.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { cleanupTranscriptionText } from "../stt-cleanup";
import { polishTranscriptionText, salvageRejectedPolish, type STTPolishResult } from "../stt-polish";
import { polishLongTake } from "../stt-polish-chunks";
import { salvageCuts, salvageSpans } from "../stt-polish-salvage";
import { caseRuleHolds, exactWords } from "./setup/exact-words";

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

describe("short refused polish", () => {
  for (const [cleaned, reply, expected] of [
    ["not (5)", "Not. 5.", "Not (5)."],
    ["use C++", "Use C.", "Use C++."],
    ["keep  5%", "Keep 5!", "Keep  5%!"],
    ["use C++", "Use C", "Use C++"],
    ["Use C++", "Use C.", "Use C++."],
    ["not (5)", "not. 5", "not (5)"],
    ["use C++", "use C", "use C++"],
    ["לא (5)", "לא. 5", "לא (5)"],
    ["Keep 5% fu…", "Keep 5 fu….", "Keep 5% fu…"],
    ["`use` C++", "`Use` C.", "`use` C++"],
    ["iPhone 5%", "Iphone 5", "iPhone 5%"],
    ["Keep 5%,", "Keep 5.", "Keep 5%,"],
    ["Keep 5%!", "Keep 5.", "Keep 5%!"],
    ["Keep 5% /quill", "Keep 5 /quill.", "Keep 5% /quill"],
    ["keep 5%", "Keep 5 more.", "keep 5%"],
    ["keep 5% more", "Keep 5.", "keep 5% more"],
    ["keep 5% more", "Keep more 5.", "keep 5% more"],
    ["keep 5% שׁ", "Keep 5 ש.", "keep 5% שׁ"],
  ]) {
    test(`${cleaned} with ${reply}`, async () => {
      const result = await polish(cleaned, reply);
      expect(posts).toBe(1);
      expect(result.text).toBe(expected);
      expect(result.status).toBe(expected === cleaned ? "rejected" : "applied");
    });
  }
});

const head = "So we start the review today and then we ship it.";
const headPolished = "So we start the review today, and then we ship it.";
const tail = "After that we write the notes and send them out.";
const tailPolished = "After that, we write the notes and send them out.";

describe("literal case in polish", () => {
  test("keeps the unquoted workflow path from cleanup through acceptance", async () => {
    const raw = "Read .github/workflows/publish.yml today.";
    const cleaned = cleanupTranscriptionText(raw, env);
    expect(cleaned).toBe(raw);
    const reply = "Read .GitHub/workflows/publish.yml today.";
    const result = await polish(cleaned, reply);
    expect(posts).toBe(1);
    expect(result.polishedText).toBe(reply);
    expect([result.status, result.text]).toEqual(["rejected", raw]);
  });

  for (const [literal, edit] of [
    ["github/docs", "GitHub/docs"],
    ["src/github", "src/GitHub"],
    ["src\\github", "src\\GitHub"],
    [".github", ".GitHub"],
    ["@github", "@GitHub"],
    ["github@example.org", "GitHub@example.org"],
    ["dev@github.example", "dev@GitHub.example"],
    ["github+work@example.org", "GitHub+work@example.org"],
    ["github.md", "GitHub.md"],
    ["notes.txt", "Notes.TXT"],
    ["docs/api", "Docs/API"],
  ]) {
    test(`keeps ${literal} and the good comma in one request`, async () => {
      const result = await polish(`First read ${literal} today.`, `First, read ${edit} today.`);
      expect(posts).toBe(1);
      expect([result.status, result.text]).toEqual(["applied", `First, read ${literal} today.`]);
    });
  }

  test("only capitalizes the prose occurrence, even beside an existing GitHub", async () => {
    const result = await polish("Open GitHub and compare .github/config with github.",
      "Open GitHub and compare .GitHub/config with GitHub.");
    expect(posts).toBe(1);
    expect([result.status, result.text]).toEqual(["applied", "Open GitHub and compare .github/config with GitHub."]);
  });

  test("salvage preserves a path's initial letter and keeps the good sentence", async () => {
    const result = await polish(`Read src/docs today. Keep both words. ${tail}`,
      `Read src/Docs today. Keep words. ${tailPolished}`);
    expect([result.status, result.text]).toEqual(["partial", `Read src/docs today. Keep both words. ${tailPolished}`]);
  });
});

describe("whole reply case", () => {
  for (const [source, edit, expected] of [
    ["git", "Git", "Git"],
    ["github", "GitHub", "GitHub"],
    ["api", "API", "API"],
    ["mW", "MW", "mW"],
    ["foo_bar", "Foo_bar", "foo_bar"],
    ["x1", "X1", "x1"],
    ["iPhone", "iphone", "iPhone"],
    ["API", "Api", "API"],
    ["API", "aPi", "API"],
    ["api and API", "API and API", "API and API"],
    ["API and api", "api and api", "API and api"],
    ["api and API", "api and api", "api and API"],
    ["github and x1 and API_v2", "GitHub and X1 and api_V2", "GitHub and x1 and API_v2"],
  ] as const) {
    test(`${source} to ${edit} in one request`, async () => {
      const cleaned = `Check ${source} before sending.`;
      const reply = `Check ${edit}, before sending.`;
      const result = await polish(cleaned, reply);
      expect(posts).toBe(1);
      expect(result.polishedText).toBe(reply);
      expect([result.status, result.text]).toEqual(["applied", `Check ${expected}, before sending.`]);
    });
  }
  test("restores case with only a final period to keep", async () => {
    const result = await polish("mW is the unit we use here", "MW is the unit we use here.");
    expect([result.status, result.text]).toEqual(["applied", "mW is the unit we use here."]);
  });
  for (const [cleaned, reply] of [
    ["Use mW here.", "Use MW here."],
    ["Use v2 here.", "Use V2 here."],
    ["Use foo_bar here.", "Use Foo_bar here."],
  ]) {
    test(`${reply} stays rejected alone but keeps other punctuation`, async () => {
      const result = await polish(cleaned, reply);
      expect([result.status, result.text]).toEqual(["rejected", cleaned]);
      const withComma = await polish(`${cleaned} ${tail}`, `${reply} ${tailPolished}`);
      expect([withComma.status, withComma.text]).toEqual(["applied", `${cleaned} ${tailPolished}`]);
    });
  }
  test("changed code or signs cannot be rescued as a case edit", async () => {
    for (const [cleaned, reply] of [
      ["Check `API` today.", "Check `api`, today."],
      ["Check x1 < y today.", "Check X1 > y, today."],
    ]) {
      const result = await polish(cleaned, reply);
      expect([result.status, result.text]).toEqual(["rejected", cleaned]);
    }
  });
  test("a case repair cannot make a missing word acceptable", async () => {
    const cleaned = "Check the API version today.";
    const result = await polish(cleaned, "Check the aPi, today.");
    expect([result.status, result.text]).toEqual(["rejected", cleaned]);
  });
  test("restores case on the second reply without a third request", async () => {
    const cleaned = "Please check the API before we send the full report to the team tomorrow";
    const reply = "Please check the api, before we send the full report to the team tomorrow.";
    const result = await polish(cleaned, cleaned, reply);
    expect(posts).toBe(2);
    expect([result.retried, result.status, result.text]).toEqual([true, "applied", reply.replace("api", "API")]);
  });
  test("a run-on can capitalize a plain word without retrying", async () => {
    const cleaned = "Please check the api before we send the full report to the team tomorrow";
    const reply = "Please check the API, before we send the full report to the team tomorrow.";
    const result = await polish(cleaned, reply);
    expect(posts).toBe(1);
    expect(result.text).toBe(reply);
  });
  test("a run-on with damaged case keeps the period without another request", async () => {
    const cleaned = "Please check the API before we send the full report to the team tomorrow";
    const result = await polish(cleaned, cleaned.replace("API", "api") + ".");
    expect(posts).toBe(1);
    expect([result.status, result.text]).toEqual(["applied", cleaned + "."]);
  });
  test("a long take permits new capitals but keeps existing ones", async () => {
    const long = "Keep " + "every word ".repeat(165) + "here.";
    const first = "Check the api. " + long;
    const last = "Check the mW today. " + long;
    const edited = first.replace("api", "API");
    const result = await polish(first + " " + last, edited, last.replace("mW", "MW,"));
    expect(posts).toBe(2);
    expect(result.text).toBe(edited + " " + last.replace("mW", "mW,"));
    expect(result.chunkCounts?.applied).toBe(2);
  });
  test("repairing a filler still cannot add inner capitals", async () => {
    const cleaned = "Check the api today.";
    const result = await polish(cleaned, "Um, check the API today.");
    expect([result.status, result.text]).toEqual(["rejected", cleaned]);
  });
  test("a salvaged span still cannot add inner capitals", async () => {
    const result = await polish("Check the api today. Keep both words. " + tail,
      "Check the API today. Keep words. " + tailPolished);
    expect(result.text).toBe("Check the api today. Keep both words. " + tailPolished);
  });
});

describe("polish preserves signs, case and literal code", () => {
  test("an invented sign beyond a repaired negation loses only its own sentence", async () => {
    const result = await polish(`not 5 or 6 7. ${tail}`, `Not. −5 or 6−7. ${tailPolished}`);
    expect(result.status).toBe("partial");
    expect(result.text).toBe(`not 5 or 6 7. ${tailPolished}`);
  });

  test("a repaired negation and unit keep the comma without another request", async () => {
    const result = await polish("not 5 mW today so wait", "Not. −5 MW today, so wait.");
    expect(result.status).toBe("applied");
    expect(result.text).toBe("Not 5 mW today, so wait.");
    expect(posts).toBe(1);
  });

  for (const [cleaned, reply] of [
    ["Use C++ today.", "Use C today."],
    ["Use C# today.", "Use C today."],
    ["Use .NET today.", "Use NET today."],
    ["Stay at -5 today.", "Stay at 5 today."],
    ["Keep 50% today.", "Keep 50 today."],
    ["Use C++ and C today.", "Use C and C++ today."],
    ["Use C and C today.", "Use C++ and C today."],
    ["Check `a != b` first.", "Check `a == b` first."],
    ["Check `a  b` first.", "Check `a b` first."],
    ["Check ``a ` b`` first.", "Check ``A ` b`` first."],
    ["Wait for x < y before sending.", "Wait for x > y before sending."],
    ["Compare x < y and z.", "Compare x y < and z."],
    ["Check a!=b today.", "Check a==b today."],
  ]) {
    test(`rejects ${reply} alone`, async () => {
      expect((await polish(cleaned, reply)).text).toBe(cleaned);
    });
    test(`keeps the good comma beside ${cleaned}`, async () => {
      const result = await polish(`${cleaned} ${tail}`, `${reply} ${tailPolished}`);
      expect(result.text).toBe(`${cleaned} ${tailPolished}`);
      expect(result.status).toBe("partial");
    });
    test(`accepts unchanged signs beside the comma in ${cleaned}`, async () => {
      const result = await polish(`${cleaned} ${tail}`, `${cleaned} ${tailPolished}`);
      expect(result.text).toBe(`${cleaned} ${tailPolished}`);
      expect(result.status).toBe("applied");
    });
  }
  for (const [cleaned, reply] of [
    ["Use C++ today. Keep both words.", "Use C today. Keep words."],
    ["Check `a != b` first. Keep both words.", "Check `a == b` first. Keep words."],
    ["Wait for x < y before sending. Keep both words.", "Wait for x > y before sending. Keep words."],
    ["Use C++ today.", "Um, use C today."],
  ]) {
    test(`a second chance cannot deliver ${reply}`, async () => {
      expect((await polish(cleaned, reply)).text).toBe(cleaned);
    });
  }
  test("checks the cleaned comparison and permits filler cleanup, capitals and number restoration", async () => {
    replies = ["Um, check x != y, then wait 6 seconds."];
    const result = await polishTranscriptionText({
      rawText: "um check x not equals y then wait six seconds",
      cleanedText: "Check x != y then wait six seconds", env,
    });
    expect(result.text).toBe("Check x != y, then wait six seconds.");
  });
  test("the fallback cannot project a comma into code", async () => {
    const cleaned = "Keep `a b` in the file and leave the original version on the desk until the team has time to check it.";
    const result = await polish(cleaned, cleaned.replace("a b", "a, b").replace("original", "other"));
    expect(result.text).toBe(cleaned);
  });
  test("a projected comma outside code survives a bad one inside", async () => {
    const cleaned = "Keep `a b` in the file and leave the original version on the desk until the team has time to check it.";
    const good = cleaned.replace("file and", "file, and");
    const result = await polish(cleaned, good.replace("a b", "a, b").replace("original", "other"));
    expect(result.text).toBe(good);
  });
  test("a long take keeps an unclosed literal intact through the terminal floor", async () => {
    const first = "Keep " + "every word ".repeat(330) + "here.";
    const last = "Read `x < y";
    const cleaned = first + " " + last;
    const result = await polish(cleaned, last);
    expect(result.text).toBe(cleaned);
  });
  test("a long take keeps the good comma and the original sign", async () => {
    const long = "Keep " + "every word ".repeat(165) + "here.";
    const first = "Use C++ today. " + tail + " " + long;
    const cleaned = first + " " + long;
    const result = await polish(cleaned, first.replace("C++", "C").replace(tail, tailPolished), long);
    expect(result.text).toBe(cleaned.replace(tail, tailPolished));
    expect(result.chunkCounts?.attempted).toBe(2);
  });
});

// One sentence per reason the M4 log records (plus the word-loss guards).
// The middle sentence carries the defect; the others carry a real polish.
const reasons = [
  ["changed paired marks after negation", "We need not 5 people today.", "We need not. <5> people today."],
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
      if (label === "changed paired marks after negation") expect(result.error).toBe("polish response changed paired marks after negation");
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
  // The rules stage capitalizes a sentence start, so the cleaned text does too.
  const runOnHead = "So we start the review today and then we ship it after lunch,";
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

  test("an empty second reply rescues the first comma without a third request", async () => {
    const result = await polish(`${runOnHead} ${runOnTail}`, `${runOnHeadPolished} ${runOnTailBad}`, "");
    expect(posts).toBe(2);
    expect(result.text).toBe(`${runOnHeadPolished} ${runOnTail}.`);
    expect(result.status).toBe("partial");
    expect(result.retried).toBe(true);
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
    expect(salvageCuts("Run ``a, b`` now", "Run ``a, b`` now")).toEqual([]);
    expect(salvageCuts("Run ``a ` b, c`` now", "Run ``a ` b, c`` now")).toEqual([]);
    expect(salvageCuts("Run `a, b now", "Run `a, b now")).toEqual([]);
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
  test("a fullwidth MW cannot replace mW during salvage, but independent punctuation survives", async () => {
    const result = await polish(
      `Use mW for this reading. Send the blue case. ${tail}`,
      `Use ＭＷ for this reading. Send the gold case. ${tailPolished}`,
    );
    expect(result.status).toBe("partial");
    expect(result.text).toBe(`Use mW for this reading. Send the blue case. ${tailPolished}`);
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

// Review round 2 (w58): every input with its exact answer. "base" is what
// ff19dd10c's polishTranscriptionText returned for the same input (recorded by
// running both); where the new paths must not deliver anything base refused,
// the answer equals base's text.
describe("review round 2 inputs", () => {
  const rows: Array<{ name: string; cleaned: string; reply: string; status: string; text: string; base: [string, string] }> = [
    { name: "filler before foo_bar: no capital", cleaned: "Use this foo_bar for the next task", reply: "Use this. Um, foo_bar for the next task.",
      status: "applied", text: "Use this. foo_bar for the next task.", base: ["rejected", "Use this foo_bar for the next task"] },
    { name: "filler before mm: no capital (millimetres stay millimetres)", cleaned: "Use this mm for the next task", reply: "Use this. Um, mm for the next task.",
      status: "applied", text: "Use this. mm for the next task.", base: ["rejected", "Use this mm for the next task"] },
    { name: "MW for mW in a salvaged span", cleaned: "mW is the unit we use here. Send the blue case.", reply: "MW is the unit we use here. Send the gold case.",
      status: "rejected", text: "mW is the unit we use here. Send the blue case.", base: ["rejected", "mW is the unit we use here. Send the blue case."] },
    { name: "Um, MW for mW in a salvaged span", cleaned: "mW is the unit we use here. Send the blue case.", reply: "Um, MW is the unit we use here. Send the gold case.",
      status: "rejected", text: "mW is the unit we use here. Send the blue case.", base: ["rejected", "mW is the unit we use here. Send the blue case."] },
    { name: "Um, mw at a sentence start takes the cleaned spelling", cleaned: "mW is the unit we use here", reply: "Um, mw is the unit we use here.",
      status: "applied", text: "mW is the unit we use here.", base: ["rejected", "mW is the unit we use here"] },
    { name: "NBSP before a moved marker is an invented item", cleaned: "Keep the blue keys in box 3. Move the red keys tomorrow.", reply: "Keep the blue keys in box\n\u00a03. Move the red keys tomorrow.",
      status: "rejected", text: "Keep the blue keys in box 3. Move the red keys tomorrow.", base: ["rejected", "Keep the blue keys in box 3. Move the red keys tomorrow."] },
    { name: "a selector inserted in a Hebrew word", cleaned: "הוא שר היום כאן", reply: "הוא ש\ufe0fר היום כאן.",
      status: "rejected", text: "הוא שר היום כאן", base: ["rejected", "הוא שר היום כאן"] },
    { name: "a selector inserted in an English word", cleaned: "Keep the notebook here", reply: "Keep the note\ufe0fbook here.",
      status: "rejected", text: "Keep the notebook here", base: ["rejected", "Keep the notebook here"] },
    { name: "a selector the reply turns into a space, as on base", cleaned: "Keep the note\ufe0fbook here", reply: "Keep the note book here.",
      status: "applied", text: "Keep the note book here.", base: ["applied", "Keep the note book here."] },
    ...["MW-now", "MW_now"].map(word => ({ name: `a unit joined to the next word (${word})`, cleaned: "Use mW now for the test", reply: `Um, use ${word} for the test.`,
      status: "rejected", text: "Use mW now for the test", base: ["rejected", "Use mW now for the test"] as [string, string] })),
    { name: "a unit split from its word", cleaned: "Use mW-now for the test", reply: "Um, use MW now for the test.",
      status: "rejected", text: "Use mW-now for the test", base: ["rejected", "Use mW-now for the test"] },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      const result = await polish(row.cleaned, row.reply);
      expect([result.status, result.text]).toEqual([row.status, row.text]);
      // Never a word base would not have delivered, except the polish itself.
      if (row.base[0] === "rejected") expect(words(result.text)).toBe(words(row.base[1]));
      // Where the new path delivers nothing, the answer is base's own text.
      if (result.status === row.base[0]) expect(result.text).toBe(row.base[1]);
    });
  }
  test("the exact-word oracle tells mm from Mm, foo_bar from Foo_bar, and tags an NBSP marker", () => {
    expect(words("Use this. mm here.")).not.toBe(words("Use this. Mm here."));
    expect(words("Use this. foo_bar here.")).not.toBe(words("Use this. Foo_bar here."));
    expect(words("Use this. the end.")).toBe(words("Use this. The end."));
    expect(words("Keep it.\n\u00a03. Lock the gate.")).toContain("#3");
    expect(caseRuleHolds("so mW here", "So mW here")).toBe(true);
    expect(caseRuleHolds("so mW here", "so MW here")).toBe(false);
    expect(caseRuleHolds("so mm here", "so MM here")).toBe(false);
    expect(caseRuleHolds("use foo_bar", "use Foo_bar")).toBe(false);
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
  const units = ["mW", "kWh", "mA", "GHz", "mm", "foo_bar"];
  const hebrew = ["\u05e9\u05c2\u05e8", "\u05e9\u05c1\u05b8\u05dc\u05d5\u05b9\u05dd", "\u05d1\u05bc\u05b0\u05e1\u05b5\u05d3\u05b6\u05e8"];
  const markedWord = () => {
    const pick = rand(10);
    // A non-breaking space before a number, as in "box\u00a03".
    return pick < 2 ? units[rand(units.length)] : pick < 4 ? hebrew[rand(hebrew.length)]
      : pick === 4 ? `box\u00a0${1 + rand(9)}` : vocab[rand(vocab.length)];
  };
  const markedSentence = () => {
    const list = Array.from({ length: 4 + rand(6) }, markedWord);
    if (rand(4) === 0) list[0] = units[rand(units.length)];
    if (/^\p{Ll}+$/u.test(list[0])) list[0] = list[0][0].toUpperCase() + list[0].slice(1);
    return list.join(" ") + ".";
  };
  const markedMutate = (s: string): string => {
    // A case-sensitive word comes back upper-cased: mW → MW, mm → MM, foo_bar → FOO_BAR.
    const unit = s.split(" ").find(w => units.includes(w.replace(/\.$/u, "")));
    if (unit && rand(3) === 0) return s.replace(unit, unit.toUpperCase());
    if (rand(2) === 0) {
      const swapped = s.replace("\u05c2", "\u05c1").replace(/\u05bc/u, "");
      if (swapped !== s) return swapped;
    }
    return mutate(s);
  };
  const putBackUm = (s: string) => `Um, ${/^\p{Lu}\p{Ll}*$/u.test(s.split(" ")[0]) ? s[0].toLowerCase() + s.slice(1) : s}`;
  test("300 takes with units, marks and list markers: every word exact, the case rule holds", () => {
    let partial = 0, umUnits = 0, nbspMarkers = 0;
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
        // Some moved markers hide behind a non-breaking space (review round 2).
        if (rand(2) === 0) { nbspMarkers++; return ` ${markers[i]}. ${s}`.replace(" ", "\n\u00a0"); }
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
      // Whatever the new paths deliver passes the case rule, or is his cleaned text.
      expect(result.text === cleanedText || caseRuleHolds(cleanedText, result.text)).toBe(true);
      if (result.status === "partial") partial++;
    }
    expect(umUnits).toBeGreaterThan(10);
    expect(nbspMarkers).toBeGreaterThan(5);
    expect(partial).toBeGreaterThan(120);
  });
});
