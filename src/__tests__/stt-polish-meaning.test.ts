import { expect, spyOn, test } from "bun:test";
import { polishTranscriptionText } from "../stt-polish";
import { cleanupTranscriptionText } from "../stt-cleanup";

// Exercise delivery with invented replies, including the second check after
// filler removal and the final check after a rejected span is put back.
async function polish(cleanedText: string, reply: string, rawText = cleanedText) {
  const fetch = spyOn(globalThis, "fetch").mockImplementation(async (_, init) =>
    init?.method === "GET" ? Response.json({ data: [] })
      : Response.json({ choices: [{ message: { content: reply } }] }));
  try {
    return await polishTranscriptionText({
      rawText, cleanedText, surface: "dictation", dictionaryCommands: new Set(["/quill"]),
      env: { ...process.env, QA_VOICE_STT_POLISH: "on", QA_VOICE_STT_POLISH_ENDPOINT: "https://invented.invalid/v1/chat/completions" },
    });
  } finally {
    fetch.mockRestore();
  }
}

for (const [source, reply] of [
  ["Use handle socket command for C++.", "Use handleSocketCommand for C++."],
  ["Use brain layer for C++ C.", "Use BrainLayer for C++ C."],
  ["Use C++ and handle socket command for C++ C C.", "Use C++ and handleSocketCommand for C++ C C."],
]) {
  test(`an approved join keeps signs in place in ${reply}`, async () => {
    expect(await polish(source, reply)).toMatchObject({ status: "applied", text: reply });
  });
}

for (const [change, source, reply] of [
  ["detached sign", "Use handle socket command for C++.", "Use handleSocketCommand for C ++."],
  ["new right attachment", "Use handle socket command for C++ C.", "Use handleSocketCommand for C++C."],
  ["changed sign", "Use handle socket command for C++.", "Use handleSocketCommand for C+."],
  ["removed sign", "Use handle socket command for C++.", "Use handleSocketCommand for C."],
  ["unapproved join", "Use load socket command for C++.", "Use loadsocketcommand for C++."],
  ["unapproved split", "Use hand le socket command for C++.", "Use handleSocketCommand for C++."],
  ["moved sign", "Use handle socket command for C++.", "Use handleSocketCommand for++ C."],
  ["move out of the join", "Use handle++ socket command for C.", "Use handleSocketCommand++ for C."],
  // The join hides the move from the first C to the third if we count raw words.
  ["move between repeats", "Use handle socket command for C++ C C.", "Use handleSocketCommand for C C C++."],
  ["move masked by an underscore", "Use brain layer for C++ C.", "Use BrainLayer for_C C++."],
  ["lost repeat", "Use handle socket command for C++ C C.", "Use handleSocketCommand for C++ C."],
]) {
  test(`signs around identifier joins reject ${change}`, async () => {
    expect(await polish(source, reply)).toMatchObject({ status: "rejected", text: source });
  });
}

for (const [value, wrongValue] of [["C++", "C+"], ["C#", "C"], ["25%", "25"], ["-12", "12"]]) {
  const first = "First of all, check the label on the blue folder.";
  const second = `Secondly, keep the value ${value} on the green card.`;
  const raw = first + " " + second;
  const reply = `1. ${first}\n2. ${second}`;
  test(`spoken list keeps ${value}`, async () => {
    const cleaned = cleanupTranscriptionText(raw);
    expect(cleaned).toBe(raw);
    expect(await polish(cleaned, reply, raw)).toMatchObject({ status: "applied", text: reply });
  });
  test(`spoken list refuses ${value} changed to ${wrongValue}`, async () => {
    const cleaned = cleanupTranscriptionText(raw);
    expect((await polish(cleaned, reply.replace(value, wrongValue), raw)).text).toBe(cleaned);
  });
}

const firstItem = "First of all, mark C++ on the blue folder.";
const secondItem = "Secondly, mark C on the green card beside 12.5 and `x+y`.";
const numbered = `1. ${firstItem}\n2. ${cleanupTranscriptionText(secondItem)}`;
for (const [change, candidate] of [
  ["formatting only", numbered],
  ["change attachment", numbered.replace("C++", "C ++")],
  ["move within item", numbered.replace("C++ on", "C on++")],
  ["move between items", numbered.replace("C++", "C").replace("C on the green", "C++ on the green")],
  ["change value", numbered.replace("12.5", "12.6")],
  ["change decimal punctuation", numbered.replace("12.5", "12,5")],
  ["edit inline code", numbered.replace("x+y", "x + y")],
]) {
  test(`spoken list with numbers and code: ${change}`, async () => {
    const raw = firstItem + " " + secondItem;
    const cleaned = cleanupTranscriptionText(raw);
    expect(cleaned).toContain("`x+y`");
    expect(cleaned).not.toContain("\n");
    const result = await polish(cleaned, candidate, raw);
    expect(result.text).toBe(candidate === numbered ? numbered : cleaned);
  });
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
