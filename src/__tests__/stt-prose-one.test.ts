/**
 * "One" that stands for a thing stays a word in cleanup: "the next one", "a better one", "the big blue one".
 * Before this, cleanup wrote 1 there in every take, and the model had to repair it (it did so in 6 of 8 sentences).
 * A number stays a number: "phase one", "the last one minute", "one or two". Invented sentences only.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { finalizeTranscriptionText } from "../input";
import { polishTranscriptionText } from "../stt-polish";

const clean = (raw: string) => finalizeTranscriptionText(raw, process.env);

describe("one stays a word when it stands for a thing", () => {
  const kept = [
    // A describing word, with a determiner at most three words before "one".
    "The first lamp broke, but the next one stayed bright all night.",
    "We tried the keys and only the last one opened the shed.",
    "If you see a better one on the way home, please buy it.",
    "She fixed the chairs and left the broken one outside.",
    "I liked the green chair more than the blue one by the door.",
    "Bring the big blue one with you.",
    "My old one still works.",
    "That first one is mine.",
    "This new one is louder.",
    "Their second one failed as well.",
    "Our best one is in the shed.",
    "The last one times out after lunch.",
    "The next one and the last one are ready.",
    // Exactly one other word after "the", "a" or "an".
    "The kitchen one leaks.",
    "I would take a wooden one if you have it.",
    "Use the default one for now.",
    "Send me an unknown one to look at.",
    "I gave the driver one for Friday.",
    "The driver took the wooden one.",
    // What follows may also be a verb.
    "Did the last one pass?",
    "Does the new one build on Linux?",
    "Did the new one build, or not?",
    "The new one set the pace.",
    "The last one oh no it fell.",
  ];
  for (const raw of kept) it(raw, () => expect(clean(raw)).toBe(raw));
});

describe("one stays a number where it counts or labels", () => {
  const numbers: Array<[raw: string, cleaned: string]> = [
    // Quantities after a describing word.
    ["Wait for the last one minute of the song.", "Wait for the last 1 minute of the song."],
    ["The next one hundred boxes go to the barn.", "The next 100 boxes go to the barn."],
    ["We lost the first one thousand photos.", "We lost the first 1000 photos."],
    ["Only the top one percent of them passed.", "Only the top 1 percent of them passed."],
    ["The next one or two days are busy.", "The next 1 or 2 days are busy."],
    ["The first one to three weeks are free.", "The first 1 to 3 weeks are free."],
    ["The last one and a half hours were loud.", "The last 1 and a half hours were loud."],
    ["We need a quick one page summary.", "We need a quick 1 page summary."],
    ["It waits for the driver's one press of the bell.", "It waits for the driver's 1 press of the bell."],
    ["The next one out of ten wins a lamp.", "The next 1 out of 10 wins a lamp."],
    // Labels.
    ["The phase one plan is ready.", "The phase 1 plan is ready."],
    ["The day one list is short.", "The day 1 list is short."],
    ["Read the chapter one notes.", "Read the chapter 1 notes."],
    ["The player one button is red.", "The player 1 button is red."],
    ["The type one lamp is gone.", "The type 1 lamp is gone."],
    ["Please open step one again.", "Please open step 1 again."],
    // Both ends of a range are written the same way.
    ["Show me the January one to January three totals.", "Show me the January 1 to January 3 totals."],
    ["Show me the July one through July four totals.", "Show me the July 1 through July 4 totals."],
    ["Show me the January one to February three totals.", "Show me the January 1 to February 3 totals."],
    ["Compare the job one and job two totals.", "Compare the job 1 and job 2 totals."],
    // Never after "this" or "that" plus any other word.
    ["This is one dollar.", "This is 1 dollar."],
    ["This costs one dollar.", "This costs 1 dollar."],
    ["I think that makes one so far.", "I think that makes 1 so far."],
    // The describing word belongs to another part of the sentence.
    ["It is the last, one lamp is enough.", "It is the last, 1 lamp is enough."],
    ["We were first. One lamp broke.", "We were first. 1 lamp broke."],
    // Something counted, given to or left by whoever stands before it.
    ["I gave the driver one lamp.", "I gave the driver 1 lamp."],
    ["Hand the baker one key and go.", "Hand the baker 1 key and go."],
    ["Give a visitor one last chance.", "Give a visitor 1 last chance."],
    ["The man left one lamp on.", "The man left 1 lamp on."],
    ["This left one lamp on.", "This left 1 lamp on."],
    ["I said that only one lamp broke.", "I said that only 1 lamp broke."],
    // A time of day, a letter with its number, one on one.
    ["Take the next one pm slot.", "Take the next 1 pm slot."],
    ["We watched the F one race.", "We watched the F 1 race."],
    ["The first one on one meeting is today.", "The first 1 on 1 meeting is today."],
    // One of what follows, after a describing word (found in review).
    ["We need a new one user plan.", "We need a new 1 user plan."],
    ["The first one user test is over.", "The first 1 user test is over."],
    ["I bought a cheap one core machine.", "I bought a cheap 1 core machine."],
    ["A single one pass scan is enough.", "A single 1 pass scan is enough."],
    ["The new one process design is ready.", "The new 1 process design is ready."],
    ["This is a new one agent setup.", "This is a new 1 agent setup."],
    ["The big one repo idea came back.", "The big 1 repo idea came back."],
    ["It is a simple one to many mapping.", "It is a simple 1 to many mapping."],
    ["Take the first one a m slot.", "Take the first 1 a m slot."],
    ["The last one oh one build failed.", "The last 1 oh 1 build failed."],
    ["The top one result is wrong.", "The top 1 result is wrong."],
    ["The value one is wrong.", "The value 1 is wrong."],
    ["The shard one is slow.", "The shard 1 is slow."],
    // Unchanged on purpose: "of" after a label already kept the word.
    ["Day one of the trip was quiet.", "Day one of the trip was quiet."],
  ];
  for (const [raw, cleaned] of numbers) it(raw, () => expect(clean(raw)).toBe(cleaned));
});

describe("the polish guard follows the same rule", () => {
  let server: ReturnType<typeof Bun.serve> | undefined;
  afterEach(() => { server?.stop(true); server = undefined; });
  const polish = async (cleanedText: string, reply: string) => {
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => request.method === "GET" ? Response.json({ data: [] }) : Response.json({ choices: [{ message: { content: reply } }] }) });
    const env = { ...process.env, QA_VOICE_STT_POLISH: "on", QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions` };
    const { status, text } = await polishTranscriptionText({ rawText: cleanedText, cleanedText, surface: "dictation", env });
    return { status, text };
  };
  const cleaned = clean("the first lamp broke but the next one stayed bright and the big blue one is fine");

  it("a reply that writes 1 for his one ends as one, and the rest of the polish stays", async () => {
    expect(cleaned).toBe("The first lamp broke but the next one stayed bright and the big blue one is fine.");
    expect(await polish(cleaned, "The first lamp broke, but the next 1 stayed bright, and the big blue 1 is fine."))
      .toEqual({ status: "applied", text: "The first lamp broke, but the next one stayed bright, and the big blue one is fine." });
  });

  it("a reply that keeps one is accepted", async () => {
    expect(await polish(cleaned, "The first lamp broke, but the next one stayed bright, and the big blue one is fine."))
      .toEqual({ status: "applied", text: "The first lamp broke, but the next one stayed bright, and the big blue one is fine." });
  });

  // Cleanup and the reply split words differently, and a reply may drop the comma "one" was judged by.
  for (const [said, reply] of [
    ["The staging one, um, broke again.", "The staging one broke again."],
    ["The wooden one. Fell over.", "The wooden one fell over."],
    ["We kept the wooden one, painted it and left.", "We kept the wooden one (painted it) and left."],
    ["The next one is fine but the second-best one stayed open.", "The next one is fine, but the second-best one stayed open."],
    ["The next one is fine but the \"new\" one stayed open.", "The next one is fine, but the \"new\" one stayed open."],
  ] as const) it(`accepts "one" at the same place: ${reply}`, async () => {
    expect(await polish(clean(said), reply)).toEqual({ status: "applied", text: reply });
  });

  for (const [said, reply] of [
    ["The staging one, um, broke again.", "The staging two broke again."],
    ["The staging one, um, broke again.", "The staging broke again."],
    ["The staging one, um, broke again.", "The staging broke one again."],
    ["The staging one, um, had one lamp.", "The staging one had two lamps."],
    ["The next one is fine but the second-best one stayed open.", "The next one is fine, but the second-best 2 stayed open."],
    ["The next one has six lamps.", "The next one has one lamps."],
    ["The next one has six lamps.", "The next one has lamps."],
    ["The next one has 11 lamps.", "The next one has 1 lamps."],
  ] as const) it(`refuses another number, a missing one or a moved one: ${reply}`, async () => {
    const { status, text } = await polish(clean(said), reply);
    expect({ status, text }).toEqual({ status: "rejected", text: clean(said) });
  });

  it("a reply that changes one into another number does not get through", async () => {
    const { text } = await polish(cleaned, "The first lamp broke, but the next 2 stayed bright, and the big blue one is fine.");
    expect(text).toContain("the next one stayed");
    expect(text).not.toContain("2");
  });

  it("when another number goes missing in the reply, one stays one and the other sentences keep their polish", async () => {
    const take = clean("The first lamp broke but the next one stayed bright. We saw six boats and the crew was tired. The baker slept and the shop was dark.");
    const { status, text } = await polish(take, "The first lamp broke, but the next 1 stayed bright. We saw boats and the crew was tired. The baker slept, and the shop was dark.");
    expect(status).toBe("partial");
    expect(text).toContain("the next one stayed bright. We saw 6 boats");
    expect(text).toContain("The baker slept, and the shop was dark.");
  });
});
