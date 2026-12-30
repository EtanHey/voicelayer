import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { PausePolish } from "../pause-polish";
import { pauseRequest, polishTranscriptionText } from "../stt-polish";
import { ParakeetServer } from "../parakeet-server";

const raw = "Please open the green door.";
const previous = process.env.VOICELAYER_STT_POLISH_IN_PAUSE;
const close: (() => void)[] = [];
afterEach(() => {
  for (const stop of close.splice(0)) stop();
  if (previous === undefined) delete process.env.VOICELAYER_STT_POLISH_IN_PAUSE;
  else process.env.VOICELAYER_STT_POLISH_IN_PAUSE = previous;
});

function suite({ bad = false, failed = false, hold = false } = {}) {
  const posts: string[] = [];
  const sent = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (req.method === "GET") return new Response("ok");
      const early = req.headers.has("X-VoiceLayer-Pause");
      req.signal.addEventListener("abort", () => cancelled.resolve());
      posts.push(await req.text());
      if (early) {
        sent.resolve();
        if (hold) await resume.promise;
        if (failed) return new Response("failed", { status: 500 });
      }
      return Response.json({ choices: [{ message: { content: early && bad ? "Absolutely wrong." : raw } }] });
    },
  });
  close.push(() => { resume.resolve(); server.stop(true); });
  const env = { ...process.env, QA_VOICE_STT_POLISH: "on", QA_VOICE_STT_POLISH_ENDPOINT: server.url + "v1/chat/completions" };
  const input = { rawText: raw, cleanedText: raw, env };
  let owner: object | null = {};
  const create = (decode = async () => raw) => new PausePolish(decode, () => input, () => true, () => owner);
  return { posts, sent, resume, cancelled, create, input, replace: (value: object | null) => { owner = value; } };
}

const spoken = Buffer.alloc(32000), quiet = Buffer.alloc(10560);
function start(p: PausePolish) {
  p.observe(true, [spoken], spoken.length);
  p.observe(false, [spoken, quiet], spoken.length + quiet.length);
  return p.settled;
}

test("disconnect yields after one running step and leaves the original cache alone", () => {
  const result = Bun.spawnSync(["python3", "-B", join(import.meta.dir, "pause_disconnect.py")], { env: process.env });
  console.log(result.stdout.toString());
  expect(result.exitCode, result.stderr.toString()).toBe(0);
});

test("preview never loads a worker, runs on an existing protocol child and yields to foreground", async () => {
  const server = new ParakeetServer({ command: [process.execPath, "-e", `
    for await (const line of console) {
      const {id, op} = JSON.parse(line);
      console.log(JSON.stringify({id,ok:true,pid:process.pid,ready:true,protocol:1,complete:true,text:op}));
    }`], isBusy: () => false });
  const seen: string[] = [];
  const run = () => server.wake("synthetic", () => true, undefined, text => seen.push(text));
  try {
    expect(await run()).toBe("yielded");
    await server.start();
    await server.foreground(run);
    await run();
    expect(seen).toEqual(["preview"]);
  } finally { await server.shutdown(); }
});

for (const hold of [true, false]) test("same request used once, held=" + hold, async () => {
  const s = suite({ hold }), pause = s.create();
  await start(pause);
  await s.sent.promise;
  if (!hold) await pause.completed();
  pause.release();
  const result = polishTranscriptionText({ ...s.input, pause });
  s.resume.resolve();
  expect((await result).text).toBe(raw);
  expect(s.posts.length).toBe(1);
  await polishTranscriptionText({ ...s.input, pause });
  expect(s.posts.length).toBe(2);
  expect(s.posts[0]).toBe(s.posts[1]);
  expect(pause.finish().used).toBe(1);
});

for (const change of ["character", "cleaned dictionary", "model", "server", "failed", "speech", "cancel", "timeout"]) {
  test("reject unrelated reply on " + change, async () => {
    const s = suite({ bad: true, failed: change === "failed" }), pause = s.create();
    await start(pause);
    await pause.completed();
    const final = { ...s.input, env: { ...s.input.env, QA_VOICE_STT_POLISH_MODEL: s.input.env.QA_VOICE_STT_POLISH_MODEL }, pause };
    if (change === "character") final.rawText += "x";
    if (change === "cleaned dictionary") final.cleanedText = raw.replace("green", "Green");
    if (change === "model") final.env = { ...final.env, QA_VOICE_STT_POLISH_MODEL: "another" };
    if (change === "server") s.replace({});
    if (change === "speech") pause.observe(true, [spoken], 32000);
    if (change === "cancel" || change === "timeout") { pause.discard(); final.pause = s.create(); }
    pause.release();
    expect((await polishTranscriptionText(final)).text).toBe(raw);
    expect(s.posts.length).toBe(2);
    expect(pause.finish().used).toBe(0);
  });
}

test("speech closes the in-flight HTTP request immediately", async () => {
  const s = suite({ hold: true }), pause = s.create();
  await start(pause);
  await s.sent.promise;
  pause.observe(true, [spoken], 32000);
  await s.cancelled.promise;
  expect(pause.finish().used).toBe(0);
});

test("endpoint, changed body and unloading reject a cached reply", async () => {
  for (const change of ["endpoint", "body", "unload"]) {
    const s = suite(), pause = s.create();
    await start(pause);
    await pause.completed();
    pause.release();
    const req = pauseRequest(s.input)!;
    if (change === "unload") s.replace(null);
    expect(await pause.take(req.endpoint + (change === "endpoint" ? "/new" : ""),
      req.body + (change === "body" ? " " : ""), new AbortController().signal)).toBeNull();
  }
});

test("release during recognition, no loaded child, switch off, short speech and long takes never post", async () => {
  const s = suite(), entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<string>();
  const pause = s.create(async () => { entered.resolve(); return resume.promise; });
  const pending = start(pause);
  await entered.promise;
  pause.release();
  resume.resolve(raw);
  await pending;
  const short = s.create();
  short.observe(true, [spoken.subarray(1)], 31999);
  short.observe(false, [quiet], 42559);
  await short.settled;
  const long = s.create();
  long.observe(true, [spoken], 32000);
  long.observe(false, [quiet], 41 * 32000);
  await long.settled;
  s.replace(null);
  await start(s.create());
  s.replace({});
  process.env.VOICELAYER_STT_POLISH_IN_PAUSE = "0";
  await start(s.create());
  expect(s.posts).toEqual([]);
});

test("a pause at 30 seconds starts a guess but one block later does not", async () => {
  const s = suite();
  for (const extra of [0, 1024]) {
    const pause = s.create();
    const speech = Buffer.alloc(30 * 32000 + extra - quiet.length);
    pause.observe(true, [speech], speech.length);
    pause.observe(false, [speech, quiet], speech.length + quiet.length);
    await pause.settled;
    await pause.completed();
    expect(pause.finish().starts).toBe(extra ? 0 : 1);
  }
});

test("330ms, once per pause, four starts per take", async () => {
  const s = suite(), pause = s.create();
  for (let i = 0; i < 6; i++) {
    pause.observe(true, [spoken], 32000);
    pause.observe(false, [spoken, quiet.subarray(2)], 42558);
    await pause.settled;
    expect(s.posts.length).toBe(Math.min(4, i));
    pause.observe(false, [spoken, quiet.subarray(2), quiet.subarray(0, 2)], 42560);
    await pause.settled;
    await pause.completed();
    pause.observe(false, [quiet], 53120);
    await pause.settled;
  }
  expect(s.posts.length).toBe(4);
  expect(pause.finish().starts).toBe(4);
});
