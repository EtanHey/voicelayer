import { expect, spyOn, test } from "bun:test";
import { sttTestPaths } from "./setup/stt-env";
import * as manager from "../stt-polish-server";
import { polishTranscriptionText } from "../stt-polish";

test("managed polish keeps the complete cleaned text until a child is confirmed", async () => {
  manager.resetSTTPolishServerManagerForTests();
  let bytes = 0;
  const listener = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (request.method === "GET") return Response.json({ data: [] });
      bytes += (await request.arrayBuffer()).byteLength;
      return Response.json({ choices: [{ message: { content: "Keep every word." } }] });
    },
  });
  const original = globalThis.fetch;
  const useServer = manager.withSTTPolishServer;
  const entered = spyOn(manager, "withSTTPolishServer").mockImplementation((work, options) =>
    useServer(work, { ...options, findBinary: () => null,
      isProcessAlive: () => true, appendEvent: () => {}, log: () => {} }));
  const network = spyOn(globalThis, "fetch").mockImplementation(Object.assign(
    (url: Parameters<typeof fetch>[0], init?: RequestInit) =>
      original(new URL(new URL(String(url)).pathname, listener.url), init),
    { preconnect: original.preconnect },
  ));
  try {
    const text = "keep every word";
    const result = await polishTranscriptionText({ rawText: text, cleanedText: text,
      env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" } });
    expect(bytes).toBe(0);
    expect(result.text).toBe(text);
    expect(result.polished).toBe(false);
  } finally {
    network.mockRestore();
    entered.mockRestore();
    manager.resetSTTPolishServerManagerForTests();
    listener.stop(true);
  }
});

test("only an orphan from the installed launcher matches the upgrade check", () => {
  const script = "/opt/homebrew/Cellar/voicelayer/2.4.20/libexec/lib/node_modules/voicelayer-mcp/src/polish_copy_ahead.py";
  const args = "/bin/mlx_lm.server --model mlx-community/Qwen3-4B-Instruct-2507-4bit --host 127.0.0.1 --port 8080";
  const prefix = `${process.getuid!()} 1 /bin/python3`;
  const row = `${prefix} -B ${script} ${args}`;
  expect(manager.isLegacyPolishOrphan(row)).toBe(true);
  expect(manager.isLegacyPolishOrphan(row + " --prompt-cache-size 1 --prompt-cache-bytes 805306368")).toBe(true);
  for (const other of [`${prefix} ${args}`, row.replace(" 1 ", " 21 "), row.replace(/^\d+/, "999999"),
    row.replace(script, "/fixture/voicelayer/src/polish_copy_ahead.py"), row.replace("8080", "18080"),
    row + " --port 0", row.replace("127.0.0.1", "localhost")]) {
    expect(manager.isLegacyPolishOrphan(other)).toBe(false);
  }
});

test.each(["8080\n", "8880\n", "54321", "65536\n", "12345\n54321\n"])("requires one private listener report (%p)", async report => {
  manager.resetSTTPolishServerManagerForTests();
  let probes = 0;
  const exit = Promise.withResolvers<number>();
  try {
    const outcome = await manager.ensureSTTPolishServer({
      env: sttTestPaths(), findBinary: () => "/fixture/server",
      isEndpointReady: async () => { probes++; return true; },
      spawn: () => ({ pid: 456, stdout: new Response(report).body, exited: exit.promise, kill: () => exit.resolve(0) }),
      log: () => {}, appendEvent: () => {},
    });
    expect(outcome.status).toBe("timeout");
    expect(probes).toBe(0);
  } finally { manager.resetSTTPolishServerManagerForTests(); }
});
