import { expect, spyOn, test } from "bun:test";
import { sttTestPaths } from "./setup/stt-env";
import {
  bindPolishLaunch, DEFAULT_POLISH_ENDPOINT, polishHttpOptions, polishTranscriptionText, warmPolishEndpoint,
} from "../stt-polish";
import {
  ensureSTTPolishServer, resetSTTPolishServerManagerForTests, setPolishRssProbeForTests,
} from "../stt-polish-server";

test.each(["on", "off"])("launch requests share one credential with copy-ahead %s", async choice => {
  resetSTTPolishServerManagerForTests();
  setPolishRssProbeForTests(async () => 42);
  const env = { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on", VOICELAYER_STT_POLISH_COPY_AHEAD: choice };
  const calls: string[] = [];
  const logs: string[] = [];
  let credential = "";
  let ready = true;
  let refusedBytes = 0;
  const listener = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const auth = request.headers.get("Authorization");
      if (new URL(request.url).pathname.startsWith("/custom/")) {
        calls.push(auth === null ? "custom" : "wrong");
      } else {
        if (!credential) return new Response(null, { status: 503 });
        if (auth !== "Bearer " + credential) return new Response(null, { status: 403 });
        if (!ready) {
          refusedBytes += (await request.arrayBuffer()).byteLength;
          return new Response(null, { status: 403 });
        }
        calls.push(request.method === "GET" ? new URL(request.url).pathname : (await request.json()).max_tokens === 1 ? "warm" : "take");
      }
      return Response.json({ choices: [{ message: { content: "Keep every word." } }] });
    },
  });
  const original = globalThis.fetch;
  const network = spyOn(globalThis, "fetch").mockImplementation(Object.assign(
    (url: Parameters<typeof fetch>[0], init?: RequestInit) =>
      original(new URL(new URL(String(url)).pathname, listener.url), init),
    { preconnect: original.preconnect },
  ));
  try {
    const launch = await ensureSTTPolishServer({
      env, findBinary: () => "/fixture/mlx_lm.server", probeCacheCaps: async () => true,
      spawn(args, opts) {
        credential = opts.env.VOICELAYER_POLISH_CREDENTIAL;
        expect(credential?.length).toBe(64);
        expect(args.join(" ").includes(credential)).toBe(false);
        return { pid: 456, stdout: new Response(String(listener.port) + "\n").body, exited: new Promise(() => {}) };
      },
      log: line => logs.push(line), appendEvent: (_, data) => logs.push(JSON.stringify(data)), startupTimeoutMs: 1500,
    });
    expect(launch.status).toBe("ready");
    const text = "keep every word";
    const take = () => polishTranscriptionText({ rawText: text, cleanedText: text, env });
    expect((await take()).text).toBe("Keep every word.");
    expect(logs.every(line => !line.includes(credential))).toBe(true);
    ready = false;
    expect(await take()).toMatchObject({ text, polished: false });
    expect(refusedBytes).toBe(0);
    expect(calls).toHaveLength(4);
    const custom = { ...env, QA_VOICE_STT_POLISH_ENDPOINT: new URL("/custom/chat/completions", listener.url).href };
    expect((await warmPolishEndpoint(custom)).status).toBe("warmed");
    expect(calls.slice(4)).toEqual(["custom", "custom"]);
    ready = true;
    // Even a configured URL pointing at the registered port is a custom request.
    const direct = { ...env, QA_VOICE_STT_POLISH_ENDPOINT: new URL("/v1/chat/completions", listener.url).href };
    expect((await warmPolishEndpoint(direct)).status).toBe("warmed");
    expect(calls.slice(6)).toEqual(["/v1/models", "warm"]);
    expect(polishHttpOptions(DEFAULT_POLISH_ENDPOINT).redirect).toBe("error");
    await listener.stop(true);
    expect(await take()).toMatchObject({ text, polished: false, status: "failed", failureKind: "connection-refused" });
    expect(calls.slice(0, 4)).toEqual(["/health", "warm", "/health", "take"]);
  } finally {
    network.mockRestore();
    resetSTTPolishServerManagerForTests();
    setPolishRssProbeForTests(null);
    listener.stop(true);
  }
  expect(new Headers(polishHttpOptions(DEFAULT_POLISH_ENDPOINT).headers).has("authorization")).toBe(false);
});

test("late exit preserves the current launch registration", async () => {
  const endpoint = "http://127.0.0.1:12345/v1/chat/completions";
  const exit = Promise.withResolvers<number>();
  bindPolishLaunch(endpoint, crypto.randomUUID(), exit.promise);
  const release = bindPolishLaunch(endpoint, crypto.randomUUID());
  try {
    exit.resolve(0);
    await exit.promise;
    expect(new Headers(polishHttpOptions(endpoint).headers).has("authorization")).toBe(true);
  } finally { release(); }
});
