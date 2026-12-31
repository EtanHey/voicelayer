import { expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import { join } from "node:path";
import { finalizeTranscriptionResultForSurface as finish } from "../input";
import { cleanupTranscriptionText } from "../stt-cleanup";

const dictionary = join(process.env.VOICELAYER_TEST_RUN_ROOT!, "quill.json");
const env = {
  ...process.env,
  QA_VOICE_STT_VOCABULARY_PATH: dictionary,
  QA_VOICE_STT_VOCABULARY_DISABLED: "",
  QA_VOICE_STT_POLISH_ENDPOINT: "https://invented.invalid/v1/chat/completions",
  QA_VOICE_STT_POLISH: "on",
  QA_VOICE_CORRECTOR: "off",
  QA_VOICE_STT_POLISH_TIMEOUT_MS: "18000",
};
function write(present: boolean) {
  fs.writeFileSync(dictionary, JSON.stringify({ entries: present ? [{ canonical: "/quill", variants: [] }] : [] }));
}

// The product imports readFileSync by name, which a spy on fs does not see. Each load parses the file's text once.
function countLoads() {
  const parse = spyOn(JSON, "parse");
  return {
    count: () => parse.mock.calls.filter(([text]) => typeof text === "string" && text.startsWith('{"entries":')).length,
    restore: () => parse.mockRestore(),
  };
}

const short = "Run /quill now.";
const office = "I, um, phone the office.";
const space = "We need more space.";
function writePhone() {
  fs.writeFileSync(dictionary, JSON.stringify({ entries: [{ canonical: "iPhone", variants: ["i phone"] }] }));
}

test("final canonical casing respects the removed filler", () => {
  fs.writeFileSync(dictionary, JSON.stringify({ entries: [{ canonical: "Garden Gate", variants: ["garden gait"] }] }));
  expect(cleanupTranscriptionText("Open garden um gate then garden gate.", env)).toBe("Open garden gate then Garden Gate.");
});

test("a filler cannot turn a verb into a dictionary name or consume a later noun with polish off", async () => {
  const raw = `${office} ${space}`;
  writePhone();
  const cleaned = cleanupTranscriptionText(raw, env);
  const out = await finish(raw, "dictation", { ...env, QA_VOICE_STT_POLISH: "off" });
  write(false);
  expect(out.text).toBe(cleaned);
  expect(out.text).toBe(cleanupTranscriptionText(raw, env));
  expect(out.text).toBe("I phone the office. We need more space.");
});

for (const kind of ["chunks", "retry"]) {
  test(`${kind} keeps raw and cleaned words across a dictionary edit during the first request`, async () => {
    const middle = kind === "chunks" ? "The gardener watered the flowers before breakfast. ".repeat(82)
      : "The gardener watered the flowers before breakfast and walked past the old wall to see whether the trees had enough room to grow and said ";
    const raw = `${office} ${middle}${space}`;
    writePhone();
    const posts: string[][] = [];
    const fetch = spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (!String(url).startsWith("https://invented.invalid/")) throw Error("unexpected endpoint");
      if (init?.method === "GET") return Response.json({ data: [] });
      const prompt = JSON.parse(String(init?.body)).messages[1].content;
      const [said, cleaned] = prompt.split("\n\nVoiceLayer cleaned text to fix:\n");
      posts.push([said, cleaned]);
      if (posts.length === 1) write(false);
      return Response.json({ choices: [{ message: { content: cleaned } }] });
    });
    try {
      const out = await finish(raw, "dictation", env);
      expect(posts).toHaveLength(kind === "chunks" ? 3 : 2);
      expect(posts.at(-1)![0]).toEndWith(space);
      expect(posts.at(-1)![1]).toEndWith(space);
      expect(posts[0]![0]).toContain(office);
      expect(posts[0]![1]).toStartWith("I phone the office.");
      if (kind === "retry") expect(posts[1]).toEqual(posts[0]);
      expect(out.polishStatus).toBe("applied");
      expect(out.text).toStartWith("I phone the office.");
      expect(out.text).toEndWith(space);
      const next = await finish(`${office} ${space}`, "dictation", { ...env, QA_VOICE_STT_POLISH: "off" });
      expect(next.text).toBe("I phone the office. We need more space.");
    } finally {
      fetch.mockRestore();
    }
  });
}

test("rules classification and cleanup share personal variants", async () => {
  fs.writeFileSync(dictionary, JSON.stringify({ entries: [{ canonical: "VelaService", variants: ["vella service"] }] }));
  const loads = countLoads();
  try {
    const result = await finish("Use vella service.", null, { ...env, QA_VOICE_CORRECTOR: "rules" });
    expect(result.text).toBe("Use VelaService.");
    expect(loads.count()).toBe(1);
  } finally {
    loads.restore();
  }
});

const cases = {
  short,
  chunks: "The gardener watered the flowers before breakfast. ".repeat(82) + short,
  retry: "Run /quill now and tell me what you see when the report is ready.",
  repair: "Run /quill now and check the iPhone before sending.",
  salvage: short + " The blue lantern stays by the gate. After that we write the notes and send them out.",
};

for (const [kind, raw] of Object.entries(cases)) {
  for (const present of [true, false]) {
    test(`${kind} keeps the cleanup dictionary across ${present ? "removal" : "addition"}`, async () => {
      write(present);
      let posts = 0;
      const loads = countLoads();
      const fetch = spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
        if (init?.method === "GET") return Response.json({ data: [] });
        const prompt = JSON.parse(String(init?.body)).messages[1].content;
        const cleaned = prompt.split("\n\nVoiceLayer cleaned text to fix:\n")[1];
        if (++posts === 1) write(!present);
        const content = kind === "retry" && posts === 1 ? cleaned : cleaned
          .replace("Run /quill", "Run/quill")
          .replace("iPhone", "iphone")
          .replace("blue lantern", "gold lantern")
          .replace("After that we", "After that, we");
        return Response.json({ choices: [{ message: { content } }] });
      });
      try {
        const result = await finish(raw, "dictation", env);
        if (kind === "chunks") expect(posts).toBeGreaterThan(1);
        else expect(posts).toBe(kind === "retry" ? 2 : 1);
        expect(result.text).toContain(present ? "Run /quill" : "Run/quill");
        if (kind === "repair") expect(result.text).toContain("iPhone");
        if (kind === "salvage") {
          expect(result.polishStatus).toBe("partial");
          expect(result.text).toContain("blue lantern");
          expect(result.text).toContain("After that, we");
        }
        expect(loads.count()).toBe(1);
        const next = await finish(short, "dictation", env);
        expect(next.text).toBe(present ? "Run/quill now." : short);
        expect(loads.count()).toBe(2);
      } finally {
        fetch.mockRestore();
        loads.restore();
      }
    });
  }
}
