import { expect, spyOn, test } from "bun:test";
import { polishTranscriptionText } from "../stt-polish";

// Exercise delivery with invented replies, including the second check after
// filler removal and the final check after a rejected span is put back.
async function polish(cleanedText: string, reply: string) {
  const fetch = spyOn(globalThis, "fetch").mockImplementation(async (_, init) =>
    init?.method === "GET" ? Response.json({ data: [] })
      : Response.json({ choices: [{ message: { content: reply } }] }));
  try {
    return await polishTranscriptionText({
      rawText: cleanedText, cleanedText, surface: "dictation", dictionaryCommands: new Set(["/quill"]),
      env: { ...process.env, QA_VOICE_STT_POLISH: "on", QA_VOICE_STT_POLISH_ENDPOINT: "https://invented.invalid/v1/chat/completions" },
    });
  } finally {
    fetch.mockRestore();
  }
}

const list = "1. Close the door.\n2. Keep box 3. Move the crate.";
const good = "After that we leave.";
const comma = "After that, we leave.";
const bad = "The blue lantern stays.";
const wrong = "The gold lantern stays.";

for (const [source, damaged] of [
  ["אל תמחק את הקובץ.", "אל. תמחק את הקובץ."],
  [list, list.replace("box 3", "box\n3")],
  ["Not (5).", "Um, not 5."],
  ["Not (5).", "Not (5."],
  ["Run /quill then open folder/quill now.", "Run/quill then open folder /quill now."],
  ["Run /quill then open quill now.", "Run quill then open /quill now."],
  ["Run / quill then open quill now.", "Run quill then open / quill now."],
  ["Run /quill then open / quill now.", "Run / quill then open /quill now."],
  ["Run / quill now.", "Run /quill now."],
]) {
  test(`whole reply protects ${source} from ${damaged}`, async () => {
    expect((await polish(source, damaged)).text).toBe(source);
  });
  test(`salvage keeps the good comma beside ${damaged}`, async () => {
    const cleaned = `${source} ${bad} ${good}`;
    const result = await polish(cleaned, `${damaged} ${wrong} ${comma}`);
    expect(result.text).toBe(`${source} ${bad} ${comma}`);
    expect(result.status).toBe("partial");
  });
}

for (const first of [true, false]) {
  test(`a statement ${first ? "before" : "after"} a rejection keeps its polish and its stop`, async () => {
    const join = (statement: string, other: string) => first ? statement + " " + other : other + " " + statement;
    const result = await polish(join("I'm not sure if it works.", bad), join("I’m not sure if it works?", wrong));
    expect(result.text).toBe(join("I’m not sure if it works.", bad));
    expect(result.status).toBe("partial");
  });
}

test("only the stitched sentence has the original statement frame", async () => {
  const result = await polish(`I'm not sure, if it works. ${good}`, `I'm not certain, if it works? ${comma}`);
  expect(result.text).toBe(`I'm not sure, if it works. ${comma}`);
  expect(result.status).toBe("partial");
});

test("an existing list still checks a new digit before a spoken Third", async () => {
  const source = "1. Lock the gate.\n2. Close the door. Third, call home.";
  const result = await polish(source, source.replace(" Third", "\n3. Third"));
  expect(result.text).toBe(source);
  expect(result.error).toContain("changed protected tokens");
});

for (const [sourceForm, replyForm] of [["set up", "setup"], ["setup", "set up"]]) {
  test(`repairing ${replyForm} inside item 1 keeps the polish in item 2`, async () => {
    const source = `1. Please ${sourceForm} the room.\n2. ${good}`;
    const result = await polish(source, source.replace(sourceForm, replyForm).replace(good, comma));
    expect(result.text).toBe(source.replace(good, comma));
    expect(result.status).toBe("applied");
  });
}

for (const prefix of ["", "ו", "ש"]) {
  for (const [word, rest] of [
    ["אל", "תמחק"], ["לא", "למחוק"], ["אין", "צורך"], ["בלי", "מחיקה"],
    ["אסור", "למחוק"], ["לעולם", "לא למחוק"], ["לעולם לא", "למחוק"],
  ]) {
    test(`keep ${prefix}${word} with ${rest}`, async () => {
      const start = prefix + word;
      const result = await polish(`${start} ${rest} היום`, `${start}. ${rest} היום.`);
      expect(result.text).toBe(`${start} ${rest} היום.`);
      expect(result.status).toBe("applied");
    });
  }
}

for (const [source, reply] of [
  ["לא. תמחק את הקובץ.", "לא. תמחק את הקובץ!"],
  ["נשאר לעולם זה הסוף.", "נשאר לעולם. זה הסוף."],
  [list, list.replace("door.", "door!")],
  ["האם זה עובד.", "האם זה עובד?"],
  ["אני לא בטוח שזה עובד.", "אני לא בטוח שזה עובד?"],
  ['Not "5" today.', "Not “5” today."],
  ["Not “5” today.", 'Not "5" today.'],
  ["Not (5) today.", "Um, not (5), today."],
  ["Run /quill then open folder/quill now.", "Run /quill, then open folder/quill now."],
  ["Run / quill then open quill now.", "Run / quill, then open quill now."],
]) {
  test(`accepts the harmless neighbour ${reply}`, async () => {
    const result = await polish(source, reply);
    expect(result.text).toBe(reply.replace("Um, not", "Not"));
    expect(result.status).toBe("applied");
  });
}
