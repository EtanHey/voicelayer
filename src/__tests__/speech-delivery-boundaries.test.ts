import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AskDeliverySession, AskDeliveryStore } from "../ask-delivery";
import { handleMcpRequest, type ToolExecutor } from "../mcp-handler";
import { claimVoiceCall, recordNoAnswer, STILL_AWAY } from "../voice-away-policy";
import { markdownToSpeech } from "../tts/markdown-to-speech";
import { projectStructuredSpeech } from "../tts/structured-speech";
import { resetHealthCache, synthesizeWithRetry } from "../tts-health";
import { TEST_TMP } from "./setup/test-tmp";

function scratch() {
  if (process.env.VOICELAYER_TEST_ISOLATED !== "1") throw new Error("Requires test preload");
  return mkdtempSync(join(TEST_TMP, "speech-delivery-"));
}

type Payload = { content: { text: string }[] };
for (const task of [false, true]) {
  test(`speech delivery: one follow-up after acknowledged quiet ${task ? "task" : "blocking"} Ask`, async () => {
    const root = scratch();
    const prior = process.env.VOICELAYER_STATE_DIR;
    process.env.VOICELAYER_STATE_DIR = root;
    const store = new AskDeliveryStore(() => {});
    const finalized = Promise.withResolvers<void>();
    const delivery = new AskDeliverySession(() => store, line => {
      if (JSON.parse(line).event === "ask_delivery.finalized") finalized.resolve();
    }, { tasks: true });
    const connection = { delivery, disconnectSignal: new AbortController().signal, sendNotification() {} };
    const meta = {
      "voicelayer/caller": "a".repeat(64),
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": task ? { extensions: { "io.modelcontextprotocol/tasks": {} } } : {},
    };
    const spoken: string[] = [];
    const text = (value: string) => ({ content: [{ type: "text", text: value }] });
    // Keep delivery, signal composition and policy real. Substitute the silent turn and speaker.
    const executor: ToolExecutor = {
      async executeTool(name, args, context) {
        if (!claimVoiceCall(context)) return text(STILL_AWAY);
        if (name === "voice_ask") {
          context.askDelivery?.archive("2026-01-01T00-00-00-000Z-abcdef01");
          recordNoAnswer(context);
          return text("No answer");
        }
        spoken.push(String(args.message));
        return text("announced");
      },
    };
    let id = 0;
    const rpc = async (method: string, params: Record<string, unknown>) => {
      const reply = await handleMcpRequest({ jsonrpc: "2.0", id: ++id, method,
        params: { ...params, _meta: meta } }, executor, connection);
      expect(reply?.error).toBeUndefined();
      return reply!.result!;
    };
    const call = (name: string, args: Record<string, unknown>) => rpc("tools/call", { name, arguments: args });
    try {
      // askTask starts a separate cancellation controller. The next calls reuse the transport.
      const ask = await call("voice_ask", { message: "Synthetic question?" });
      await finalized.promise;
      let payload = ask as Payload;
      if (task) {
        expect(ask.resultType).toBe("task");
        const poll = await rpc("tasks/get", { taskId: ask.taskId });
        expect(poll.status).toBe("completed");
        payload = poll.result as Payload;
      }
      expect(payload.content[0].text).toBe("No answer");
      const { delivery_id, lease_id } = JSON.parse(payload.content[1].text);
      const ack = await call("voice_ask_results", { delivery_ack: { delivery_id, lease_id } }) as Payload;
      expect(JSON.parse(ack.content[0].text).status).toBe("acknowledged");
      expect(await call("voice_speak", { message: "first" })).toMatchObject(text("announced"));
      expect(await call("voice_speak", { message: "second" })).toMatchObject(text(STILL_AWAY));
      expect(spoken).toEqual(["first"]);
    } finally {
      delivery.disconnect();
      store.close();
      if (prior === undefined) delete process.env.VOICELAYER_STATE_DIR;
      else process.env.VOICELAYER_STATE_DIR = prior;
      rmSync(root, { recursive: true, force: true });
    }
  }, 2000);
}

for (const [source, expected] of [
  ["- [News](/social)", "News."],
  ["- [X] Read news", "Read news, done."],
  ["- [X](/social)", "X."],
]) {
  test(`speech delivery: Markdown list ${source}`, () => {
    expect(projectStructuredSpeech(source)).toMatchObject({ displayText: source, speechText: expected });
    expect(markdownToSpeech(source)).toBe(expected);
  });
}

for (const stall of [false, true]) {
  test(`speech delivery: Edge diagnostic after two timeouts, stalled import=${stall}`, async () => {
    const root = scratch();
    const previousPath = process.env.PATH;
    const python = join(root, "python3");
    writeFileSync(python, "fixture", { mode: 0o700 });
    process.env.PATH = root;
    resetHealthCache({ home: root, bins: [root], frameworks: root, timeout: 100 });
    const originalSpawn = Bun.spawn, originalSync = Bun.spawnSync;
    let probes = 0, synths = 0, kills = 0, synchronous = 0;
    const diagnosticDeadlines: number[] = [];
    // Fire only the synthesis watchdogs, after their fake children have been registered.
    const originalTimer = globalThis.setTimeout;
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms: number) => {
      if (ms === 30_000) queueMicrotask(fn);
      // The import stream closes immediately and TERM settles the child before escalation.
      if (ms === 30_000 || ms === 100 || ms === 250) return 0;
      return originalTimer(fn, ms);
    }) as unknown as typeof setTimeout);
    Bun.spawnSync = (() => { synchronous++; throw new Error("Unexpected sync probe"); }) as unknown as typeof Bun.spawnSync;
    Bun.spawn = ((argv: string[], options: { timeout?: number }) => {
      if (argv[0] !== python) throw new Error("Unexpected Python");
      if (argv[1] === "-c") {
        probes++;
        const blocked = stall && synths === 2;
        // Model the runtime's timeout kill without ever starting or hanging a process.
        if (synths === 2) diagnosticDeadlines.push(options.timeout ?? 0);
        return { exited: Promise.resolve(blocked ? 137 : 0),
          stdout: new Blob([blocked ? "" : "7.3.1"]).stream() };
      }
      synths++;
      const child = Promise.withResolvers<number>();
      return { exited: child.promise, kill() { kills++; child.resolve(143); } };
    }) as unknown as typeof Bun.spawn;
    try {
      const result = await synthesizeWithRetry("Synthetic", "fixture", "+0%", join(root, "out.mp3"), "fake.py");
      expect(result).toMatchObject({ success: false, attempts: 2 });
      expect(result.error).toContain("timed out");
      expect([synths, kills, synchronous]).toEqual([2, 2, 0]);
      expect(probes).toBeGreaterThanOrEqual(2);
      expect(diagnosticDeadlines).toEqual([100]);
    } finally {
      Bun.spawn = originalSpawn;
      Bun.spawnSync = originalSync;
      timer.mockRestore();
      resetHealthCache();
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      rmSync(root, { recursive: true, force: true });
    }
  }, 2000);
}
