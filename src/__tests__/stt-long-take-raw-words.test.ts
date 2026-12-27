/**
 * A take over 3,600 characters is polished in chunks. Each chunk must show the model his decoded words, as a short take does:
 * cleanup writes "the shiny one" as "the shiny 1", and the model puts "one" back far more often when it sees what he said (not always; this fake one is strict).
 * Real finalizer and HTTP path against a fake model on loopback. Invented sentences only.
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { finalizeTranscriptionResultForSurface } from "../input";
import type { STTPolishInput, STTPolishResult } from "../stt-polish";
import { polishLongTake } from "../stt-polish-chunks";

interface Body { messages: Array<{ content: string }> }
/** The model makes this change only when the raw text it is shown holds `heard`. */
type Edit = readonly [from: string, to: string, heard: string];
let edits: readonly Edit[] = [];
let asked: Array<{ raw: string; cleaned: string }> = [];
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    if (request.method === "GET") return Response.json({ data: [] });
    const content = (await request.json() as Body).messages[1]!.content;
    const [before, cleaned = ""] = content.split("\n\nVoiceLayer cleaned text to fix:\n");
    const raw = before!.split("Raw Whisper text:\n")[1]!;
    asked.push({ raw, cleaned });
    const reply = edits.reduce((text, [from, to, heard]) => raw.includes(heard) ? text.replaceAll(from, to) : text, cleaned);
    return Response.json({ choices: [{ message: { content: reply } }] });
  },
});
afterAll(() => server.stop(true));
beforeEach(() => { edits = []; asked = []; });

const dictionary = join(mkdtempSync(join(process.env.VOICELAYER_STATE_DIR!, "w138-")), "vocabulary.json");
writeFileSync(dictionary, JSON.stringify({ entries: [{ canonical: "LampKit", variants: ["lamp kit"] }, { canonical: "Quillan", variants: ["quill on"] }] }));
const env = {
  ...process.env,
  QA_VOICE_STT_POLISH: "on",
  QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
  QA_VOICE_STT_VOCABULARY_PATH: dictionary,
};

const who = ["The driver", "My neighbor", "The baker", "Our teacher", "The plumber", "A visitor", "The gardener"];
const did = ["opened the heavy gate before breakfast", "painted a chair behind the old barn", "closed the shop early because of the rain", "moved the ladder to the other wall", "washed the van and left it outside"];
const filler = (from: number, count: number) => Array.from({ length: count }, (_, k) => `${who[(from + k) % 7]} ${did[(from + k) % 5]}.`);
/** About 4,900 characters, three chunks; `said` stands near the start, in the middle and at the end. */
const take = (said: string) => [...filler(0, 8), said, ...filler(8, 38), said, ...filler(46, 42), said].join(" ");
const squash = (text: string) => text.replace(/\s+/gu, " ").trim();
const count = (text: string, part: string) => text.split(part).length - 1;

describe("a long take shows the model his own words in every chunk", () => {
  it("a filler cannot remove space from either field in the last request", async () => {
    const first = "Look at, um, sign language.";
    const last = "We need more space.";
    const raw = first + " " + "The gardener watered the flowers before breakfast. ".repeat(82) + last;
    const result = await finalizeTranscriptionResultForSurface(raw, "dictation", env);
    expect(asked.length).toBeGreaterThan(1);
    expect(asked[0]!.raw).toContain(first);
    expect([asked.at(-1)!.raw, asked.at(-1)!.cleaned, result.text].map(text => text.endsWith(last)))
      .toEqual([true, true, true]);
  }, 20_000);

  const cases: Array<{ name: string; said: string; cleaned: string; reply: Edit; delivered: string }> = [
    { name: "\"one\" that cleanup wrote as 1", said: "The first lamp broke, but the shiny one stayed bright all night.",
      cleaned: "the shiny 1 stayed", reply: ["the shiny 1 stayed", "the shiny one stayed", "the shiny one stayed"], delivered: "the shiny one stayed" },
    { name: "a filler cleanup removed", said: "The red lamp stays on, um, until the crew has gone home.",
      cleaned: "stays on, until the", reply: ["stays on, until", "stays on until", "stays on, um, until"], delivered: "stays on until the" },
    { name: "a spelling the dictionary joined", said: "We keep the plans in lamp kit so that nobody has to look for them.",
      cleaned: "in LampKit so", reply: ["LampKit so", "LampKit, so", "lamp kit"], delivered: "in LampKit, so" },
    { name: "a dictionary term he said another way", said: "Yesterday we asked quill on to read the plan and to hand it back.",
      cleaned: "asked Quillan to", reply: ["plan and", "plan, and", "quill on"], delivered: "to read the plan, and" },
  ];
  for (const { name, said, cleaned, reply, delivered } of cases) {
    it(name, async () => {
      edits = [reply];
      const raw = take(said);
      const result = await finalizeTranscriptionResultForSurface(raw, "dictation", env);
      expect(asked.length).toBeGreaterThanOrEqual(3);
      expect(count(asked.map(a => a.cleaned).join(" "), cleaned)).toBe(3);
      expect(count(squash(result.text), delivered)).toBe(3);
      // Every decoded word was shown exactly once, in order.
      expect(asked.map(a => a.raw).join(" ")).toBe(raw);
      expect(result.polishStatus).toBe("applied");
    });
  }

  // The chunker alone, with a cleanup that can be told to answer differently for one exact text.
  const raw = take("The first lamp broke, but the shiny one stayed bright all night.");
  const tidy = (text: string) => text.replaceAll("shiny one", "shiny 1");
  async function requests(clean?: (text: string) => string) {
    const sent: Array<{ raw: string; cleaned: string; cleanups: number }> = [];
    let cleanups = 0;
    const counted = clean && ((text: string) => { cleanups++; return clean(text); });
    const result = await polishLongTake({ rawText: raw, cleanedText: tidy(raw), clean: counted }, 5_000, async (input: STTPolishInput) => {
      sent.push({ raw: input.rawText, cleaned: input.cleanedText, cleanups });
      cleanups = 0;
      return { inputText: input.cleanedText, text: input.cleanedText, polishedText: input.cleanedText, mode: "on", status: "applied",
        surface: "dictation", changed: false, polished: true, retried: false, latencyMs: 1 } as STTPolishResult;
    });
    expect(squash(result.text)).toBe(tidy(raw));
    return sent;
  }

  it("a chunk whose words are not certain gets exactly today's request, and later chunks get his words again", async () => {
    const sure = await requests(tidy);
    expect(sure.length).toBeGreaterThanOrEqual(3);
    expect(sure.map(s => s.raw).join(" ")).toBe(raw);
    // The second chunk's words clean to something else on their own.
    const second = await requests(text => tidy(text) + (text.trim() === sure[1]!.raw ? " extra" : ""));
    expect(second.map(s => s.raw)).toEqual(sure.map((s, i) => i === 1 ? s.cleaned : s.raw));
    // Where the first chunk ends is not certain, so where the second starts is not either.
    const first = await requests(text => tidy(text) + (text.trim() === sure[0]!.raw ? " extra" : ""));
    expect(first.map(s => s.raw)).toEqual(sure.map((s, i) => i < 2 ? s.cleaned : s.raw));
    // No cleanup to prove it with, or one that throws: today's requests.
    for (const clean of [undefined, () => { throw new Error("cleanup"); }]) {
      expect((await requests(clean)).map(s => s.raw)).toEqual(sure.map(s => s.cleaned));
    }
  });

  it("spends at most six cleanups on a chunk, also when nothing can be proven", async () => {
    for (const clean of [tidy, (text: string) => tidy(text) + " extra"]) {
      for (const { cleanups } of await requests(clean)) expect(cleanups).toBeLessThanOrEqual(6);
    }
  });
});
