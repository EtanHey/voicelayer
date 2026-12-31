import { expect, spyOn, test } from "bun:test";
import { polishTranscriptionText } from "../stt-polish";

async function polish(source: string, reply: string) {
  const request = spyOn(globalThis, "fetch").mockImplementation(async (_, init) =>
    init?.method === "GET" ? Response.json({ data: [] })
      : Response.json({ choices: [{ message: { content: reply } }] }));
  try {
    return await polishTranscriptionText({
      rawText: source, cleanedText: source, surface: "dictation", dictionaryCommands: new Set<string>(),
      env: { ...process.env, QA_VOICE_STT_POLISH: "on", QA_VOICE_STT_POLISH_ENDPOINT: "https://invented.invalid/v1/chat/completions" },
    });
  } finally {
    request.mockRestore();
  }
}

for (const path of ["src\\BrainLayer", "BrainLayer\\lib", "src\\old-BrainLayer.txt"]) {
  test(`a later C++ cannot split a path component in ${path}`, async () => {
    const source = `Use ${path} for C++.`;
    const reply = source.replace("BrainLayer", "brain layer");
    expect(await polish(source, reply)).toMatchObject({ status: "rejected", text: source });
  });
}

test("a literal path leaves a separate prose join available before C++", async () => {
  const source = "Use src\\BrainLayer and handle socket command for C++.";
  const reply = "Use src\\BrainLayer and handleSocketCommand for C++.";
  expect(await polish(source, reply)).toMatchObject({ status: "applied", text: reply });
});

test("salvage keeps the filename before a tilde and a safe comma after a lost word", async () => {
  const source = "Read cache~old.txt today. Keep both words. After that we check the log.";
  const reply = "Read Cache~old.txt today. Keep words. After that, we check the log.";
  expect(await polish(source, reply)).toMatchObject({
    status: "partial", text: "Read cache~old.txt today. Keep both words. After that, we check the log.",
  });
});

test("a tilde protects an extensionless filename but leaves prose free to change case", async () => {
  const source = "Compare cache~backup with github.";
  const reply = "Compare Cache~Backup with GitHub.";
  expect(await polish(source, reply)).toMatchObject({ status: "applied", text: "Compare cache~backup with GitHub." });
});

for (const prefix of ["Use", "Use C++ and"]) {
  test(`an underscore cannot hide a move to the second C after “${prefix}”`, async () => {
    const source = `${prefix} brain layer for C++ C.`;
    const reply = `${prefix} brain_layer for C C++.`;
    expect(await polish(source, reply)).toMatchObject({ status: "rejected", text: source });
  });
}

test("case and apostrophe polish keep the sign on the same C", async () => {
  const source = "it's ready for C++ C.";
  const reply = "It’s ready for C++ C.";
  expect(await polish(source, reply)).toMatchObject({ status: "applied", text: reply });
});

for (const ending of ["reached 50%.", "uses C++."]) {
  test(`polish keeps the pronoun one before a sign in “The first one ${ending}”`, async () => {
    const source = `The first 1 ${ending}`;
    const reply = `The first one ${ending}`;
    expect(await polish(source, reply)).toMatchObject({ status: "applied", text: reply, polishedText: reply });
  });
}
