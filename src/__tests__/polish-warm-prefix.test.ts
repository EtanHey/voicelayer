import { sttTestPaths } from "./setup/stt-env";
import { expect, it, spyOn } from "bun:test";
import { polishTranscriptionText, warmPolishEndpoint } from "../stt-polish";

it("default warm-up sends the actual first polish body with a one-token budget", async () => {
  const bodies: { messages: { role: string; content: string }[]; max_tokens: number }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (request.method === "GET") return Response.json({ data: [] });
      bodies.push(await request.json());
      return Response.json({ choices: [{ message: { content: "Warm up." } }] });
    },
  });
  try {
    const env = {
      ...sttTestPaths(),
      QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
      QA_VOICE_STT_POLISH_MODEL: "fixture-model",
      QA_VOICE_STT_POLISH: "on",
    };
    await warmPolishEndpoint({ ...env, VOICELAYER_STT_POLISH_WARM_PREFIX: "0" });
    expect(bodies[0].messages[1].content).toBe("Warm up.");
    expect((await warmPolishEndpoint(env)).status).toBe("warmed");
    await polishTranscriptionText({ rawText: "Warm up.", cleanedText: "Warm up.", env });
    expect(bodies).toHaveLength(3);
    expect(bodies[2].max_tokens).toBeGreaterThan(1);
    expect(bodies[2].messages[0]).not.toEqual(bodies[0].messages[0]);
    expect(JSON.stringify(bodies[1])).toBe(JSON.stringify({ ...bodies[2], max_tokens: 1 }));
  } finally { server.stop(true); }
});

it("skips recording-start requests when polish or warming is disabled", async () => {
  const network = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected request"));
  try {
    expect((await warmPolishEndpoint({ QA_VOICE_STT_POLISH: "off" })).status).toBe("skipped");
    expect((await warmPolishEndpoint({
      QA_VOICE_STT_POLISH: "on", VOICELAYER_STT_POLISH_WARMUP: "0",
    })).status).toBe("skipped");
    expect(network).not.toHaveBeenCalled();
  } finally { network.mockRestore(); }
});

it.each([
  [undefined, undefined, true, 15000],
  ["", "bad", true, 15000],
  ["unknown", "8000", true, 8000],
  ["0", undefined, false, 1500],
  [" FaLsE ", "8000", false, 5000],
  ["NO", "bad", false, 1500],
  [" off ", "2400", false, 2400],
  ["1", undefined, true, 15000],
  ["1", "8000", true, 8000],
  ["1", "30000", true, 30000],
  ["1", "30001", true, 30000],
  [" TrUe ", "0", true, 15000],
  ["YES", "50", true, 50],
  ["on", "bad", true, 15000],
] as const)("warm prefix %p with timeout %p uses prefix=%p and %i ms", async (value, override, prefix, ms) => {
  let user: string | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (request.method === "GET") return Response.json({ data: [] });
      user = (await request.json()).messages[1].content;
      return Response.json({ choices: [{ message: { content: "." } }] });
    },
  });
  const timer = spyOn(globalThis, "setTimeout");
  try {
    const result = await warmPolishEndpoint({
      QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
      QA_VOICE_STT_POLISH: "on",
      VOICELAYER_STT_POLISH_WARM_PREFIX: value,
      VOICELAYER_STT_POLISH_WARMUP_TIMEOUT_MS: override,
    });
    expect(result.status).toBe("warmed");
    expect(user).toBe(prefix ? "Raw Whisper text:\nWarm up.\n\nVoiceLayer cleaned text to fix:\nWarm up." : "Warm up.");
    expect(timer.mock.calls.map(call => call[1])).toContain(ms);
  } finally {
    timer.mockRestore();
    server.stop(true);
  }
});

it("a timed-out prefix warm-up leaves the next polish free to finish", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (request.method === "GET") return Response.json({ data: [] });
      if ((await request.json()).max_tokens === 1) await held;
      return Response.json({ choices: [{ message: { content: "Keep both." } }] });
    },
  });
  try {
    const env = {
      ...sttTestPaths(),
      QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
      QA_VOICE_STT_POLISH: "on", VOICELAYER_STT_POLISH_WARM_PREFIX: "1",
      VOICELAYER_STT_POLISH_WARMUP_TIMEOUT_MS: "100",
    };
    expect(await warmPolishEndpoint(env)).toMatchObject({ status: "failed", error: "polish warmup timed out after 100ms" });
    const result = await polishTranscriptionText({ rawText: "keep both", cleanedText: "keep both", env });
    expect(result).toMatchObject({ status: "applied", text: "Keep both." });
  } finally { release(); server.stop(true); }
});

it("keeps a cold prefix in flight beyond the ordinary 1.5 s warm-up deadline", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (request.method === "GET") return Response.json({ data: [] });
      await Bun.sleep(1800);
      return Response.json({ choices: [{ message: { content: "." } }] });
    },
  });
  try {
    const env = {
      ...sttTestPaths(),
      QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
      QA_VOICE_STT_POLISH: "on",
    };
    const [ordinary, prefix] = await Promise.all([
      warmPolishEndpoint({ ...env, VOICELAYER_STT_POLISH_WARM_PREFIX: "0" }),
      warmPolishEndpoint(env),
    ]);
    expect(ordinary).toMatchObject({ status: "failed", error: "polish warmup timed out after 1500ms" });
    expect(prefix.status).toBe("warmed");
  } finally { server.stop(true); }
});
