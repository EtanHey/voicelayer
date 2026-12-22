import { expect, it } from "bun:test";
import { polishTranscriptionText, warmPolishEndpoint } from "../stt-polish";

it("opt-in warm-up sends the actual first polish body with a one-token budget", async () => {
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
      QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
      QA_VOICE_STT_POLISH_MODEL: "fixture-model",
      QA_VOICE_STT_POLISH: "on",
    };
    await warmPolishEndpoint(env);
    expect(bodies[0].messages[1].content).toBe("Warm up.");
    const fixed = { ...env, VOICELAYER_STT_POLISH_WARM_PREFIX: "1" };
    expect((await warmPolishEndpoint(fixed)).status).toBe("warmed");
    await polishTranscriptionText({ rawText: "Warm up.", cleanedText: "Warm up.", env });
    expect(bodies).toHaveLength(3);
    expect(bodies[2].max_tokens).toBeGreaterThan(1);
    expect(bodies[2].messages[0]).not.toEqual(bodies[0].messages[0]);
    expect(bodies[1]).toEqual({ ...bodies[2], max_tokens: 1 });
  } finally { server.stop(true); }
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
      QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
      QA_VOICE_STT_POLISH: "on",
    };
    const [ordinary, prefix] = await Promise.all([
      warmPolishEndpoint(env),
      warmPolishEndpoint({ ...env, VOICELAYER_STT_POLISH_WARM_PREFIX: "1" }),
    ]);
    expect(ordinary).toMatchObject({ status: "failed", error: "polish warmup timed out after 1500ms" });
    expect(prefix.status).toBe("warmed");
  } finally { server.stop(true); }
});
