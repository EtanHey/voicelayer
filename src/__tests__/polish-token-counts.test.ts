import { sttTestPaths } from "./setup/stt-env";
import { expect, it, spyOn } from "bun:test";
import { polishTranscriptionText, warmPolishEndpoint } from "../stt-polish";

const input = "keep the amethyst lighthouse beside the old harbor until the last ferry leaves";
const formatted = "Keep the amethyst lighthouse beside the old harbor until the last ferry leaves.";
const counts = (prompt: number, cached: number) => ({
  prompt_tokens: prompt, prompt_tokens_details: { cached_tokens: cached },
});

async function exercise(
  replies: [string, unknown][],
  { prefix = false, logThrows = false, expectedText = formatted } = {},
) {
  const bodies: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (request.method === "GET") return Response.json({ data: [] });
      bodies.push(await request.text());
      const [content, usage] = replies[(bodies.length - 1) % replies.length];
      return Response.json({ choices: [{ message: { content } }], usage });
    },
  });
  const log = spyOn(console, "error").mockImplementation(() => {
    if (logThrows) throw new Error("stderr unavailable");
  });
  try {
    for (const enabled of [undefined, "1"]) {
      const env = {
        ...sttTestPaths(),
        QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
        QA_VOICE_STT_POLISH: "on",
        VOICELAYER_STT_POLISH_WARM_PREFIX: prefix ? "1" : "0",
        VOICELAYER_STT_POLISH_TOKEN_COUNTS: enabled,
      };
      expect((await warmPolishEndpoint(env)).status).toBe("warmed");
      const result = await polishTranscriptionText({ rawText: input, cleanedText: input, env });
      expect(result).toMatchObject({ status: "applied", text: expectedText });
      await new Promise<void>(resolve => setImmediate(resolve));
      if (!enabled) expect(log.mock.calls).toHaveLength(0);
    }
    expect(bodies).toHaveLength(2 * replies.length);
    expect(bodies.slice(replies.length)).toEqual(bodies.slice(0, replies.length));
    expect(JSON.stringify(log.mock.calls)).not.toContain("amethyst");
    return log.mock.calls.map(([line]) => JSON.parse(line.replace(/^\[voicelayer\] /, "")));
  } finally {
    log.mockRestore();
    server.stop(true);
  }
}

it("logs only response counts and attempt metadata for warm-up, polish and one no-op retry", async () => {
  const rows = await exercise([
    [".", counts(1401, 0)], [input, counts(1415, 1383)],
    [input, counts(1450, 1373)],
  ], { prefix: true, expectedText: input });
  const common = { event: "polish_token_counts", warm_prefix: true };
  expect(rows).toEqual([
    { ...common, kind: "warmup", attempt: 1, retry: null, prompt_tokens: 1401, cached_tokens: 0 },
    { ...common, kind: "polish", attempt: 1, retry: null, prompt_tokens: 1415, cached_tokens: 1383 },
    { ...common, kind: "polish", attempt: 2, retry: "noop", prompt_tokens: 1450, cached_tokens: 1373 },
  ]);
});

it("delivers the punctuation added by the first retry", async () => {
  const rows = await exercise([[".", null], [input, null], [formatted, null]]);
  expect(rows.map(row => row.retry)).toEqual([null, null, "noop"]);
});

it("keeps the result and logs null counts for absent or malformed usage including a rejection retry", async () => {
  const rows = await exercise([
    [".", undefined], ["Keep the amethyst.", { ...counts(12, 4), prompt_tokens: input }],
    [formatted, counts(10, 11)],
  ]);
  const common = { event: "polish_token_counts", warm_prefix: false, prompt_tokens: null, cached_tokens: null };
  expect(rows).toEqual([
    { ...common, kind: "warmup", attempt: 1, retry: null },
    { ...common, kind: "polish", attempt: 1, retry: null },
    { ...common, kind: "polish", attempt: 2, retry: "rejected" },
  ]);
});

it("a failing log sink cannot turn a successful response into a failure", async () => {
  expect(await exercise([[".", null], [formatted, counts(12, 5)]], { logThrows: true })).toHaveLength(2);
});
