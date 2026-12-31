import { sttTestPaths } from "./setup/stt-env";
/**
 * c8-M2 round 3 (RM-memory-r2 R2-1): the polish byte budget through a real take lifecycle.
 *
 * The over-budget sample arrives while the take is still transcribing (voice busy). The restart must stay owed,
 * happen once the voice path is idle, happen exactly once, and the next take must be polished by the fresh
 * server. A take arriving while the restart runs waits for it (the polish deadline still bounds that wait).
 * Fake polish processes only; no model.
 */
import { useFakePolishProbe } from "./setup/fake-polish-probe";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as polish from "../stt-polish-server";
import { polishTranscriptionText, warmPolishEndpoint } from "../stt-polish";
import { setRecordingState } from "../recording-state";

const P = polish as unknown as Record<string, any>;

function fakeServers(opts: { stopDelayMs?: number } = {}) {
  const spawned: number[] = [];
  let nextPid = 5000;
  let current = 0;
  let readyChecks = 0;
  const options = {
    env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" },
    findBinary: () => "/tmp/mlx_lm.server",
    // Answers only while a server process is up (a stopped server does not answer), after one cold check.
    isEndpointReady: async () => current !== 0 && ++readyChecks >= 1,
    startupTimeoutMs: 2_000,
    sleep: (ms: number) => Bun.sleep(Math.min(ms, 5)),
    appendEvent: () => {}, log: () => {},
    probeCacheCaps: async () => true,
    spawn: () => {
      const pid = ++nextPid;
      spawned.push(pid);
      let exit!: (code: number) => void;
      const exited = new Promise<number>(resolve => { exit = resolve; });
      current = pid;
      return {
        stdout: new Response("54321\n").body, pid, exited,
        kill: () => { setTimeout(() => { if (current === pid) current = 0; exit(0); }, opts.stopDelayMs ?? 0); },
        stderr: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }),
      };
    },
  };
  return { options, spawned, currentPid: () => current };
}

async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return true; await Bun.sleep(10); }
  return check();
}

// Its length has its own tests below. Everywhere else the daemon looks at once, one timer turn after the use.
beforeEach(() => P.setPolishMemorySettleMsForTests?.(0));
const look = () => Bun.sleep(5);

afterEach(() => {
  setRecordingState("idle");
  P.setPolishRssProbeForTests?.(null);
  P.setPolishBudgetPollMsForTests?.(null);
  P.setPolishMemorySettleMsForTests?.(null);
  polish.resetSTTPolishServerManagerForTests();
});

describe("polish baseline while the generation thread is still loading", () => {
  const env = { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" };
  const take = (settings = {}) => polishTranscriptionText({ rawText: "keep both", cleanedText: "keep both",
    env: { ...env, ...settings } });
  const generated = () => Response.json({ choices: [{ message: { content: "Keep both." } }] });

  it.each([false, true])("a take starting its own launch skips the probe (prefix %p) and leaves no deadline", async prefix => {
    const { options } = fakeServers();
    const original = polish.withSTTPolishServer;
    const manager = spyOn(polish, "withSTTPolishServer").mockImplementation((work, params) => original(work, { ...options, ...params }));
    const network = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => generated(),
      { preconnect: globalThis.fetch.preconnect }));
    polish.setPolishRssProbeForTests(async () => 2680);
    try {
      expect(await take({ VOICELAYER_STT_POLISH_WARM_PREFIX: prefix ? undefined : "0" })).toMatchObject({ status: "applied", text: "Keep both." });
      const methods = () => network.mock.calls.map(([, init]) => init?.method);
      expect(methods()).toEqual(["GET", "POST"]);
      await polish.stopSTTPolishServerAndWait();
      network.mockClear();
      await polish.ensureSTTPolishServer(options);
      expect(methods()).toEqual(["POST"]);
    } finally { network.mockRestore(); manager.mockRestore(); }
  });

  it.each(["take", "warmup"])("a successful %s restores measurement without stderr after a failed probe", async kind => {
    const network = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(generated());
    let footprint = 71;
    polish.setPolishRssProbeForTests(async () => footprint);
    try {
      setRecordingState("transcribing");
      await polish.ensureSTTPolishServer(fakeServers().options);
      expect(await polish.checkPolishMemoryAfterRequest()).toMatchObject({ reason: "unmeasured" });
      footprint = 2680;
      if (kind === "take") expect((await take()).status).toBe("applied");
      else expect((await warmPolishEndpoint(env)).status).toBe("warmed");
      await look();
      expect(polish.lastPolishPromptCache()).toBeNull();
      footprint += 769;
      expect(await polish.checkPolishMemoryAfterRequest()).toMatchObject({ action: "owed", baseline_rss_mb: 2680 });
    } finally { network.mockRestore(); }
  });

  it("logs only one reason per failed launch probe and ignores failed or aborted generations", async () => {
    const logs: string[] = [];
    const network = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 503, statusText: "sensitive fixture" }))
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(Response.json({ error: "failure" }))
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockRejectedValueOnce(new DOMException("aborted", "AbortError"));
    polish.setPolishRssProbeForTests(async () => 71);
    try {
      await polish.ensureSTTPolishServer({ ...fakeServers().options, log: line => logs.push(line) });
      expect((await take()).status).toBe("failed");
      expect((await warmPolishEndpoint(env)).status).toBe("failed");
      expect(await polish.checkPolishMemoryAfterRequest()).toMatchObject({ reason: "unmeasured" });
      expect(logs.filter(line => line.includes("polish_baseline_probe_failed"))).toEqual([
        '[voicelayer] {"event":"polish_baseline_probe_failed","reason":"endpoint-error"}',
      ]);
      expect(logs.join(" ")).not.toContain("sensitive fixture");
    } finally { network.mockRestore(); }
  });

  it.each(["timeout", "replacement"])("ignores a late completion after %s even with the same PID", async reason => {
    const held = Promise.withResolvers<Response>();
    const network = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockReturnValueOnce(held.promise)
      .mockResolvedValueOnce(Response.json({}, { status: 503 }));
    polish.setPolishRssProbeForTests(async () => 71);
    try {
      const first = await polish.ensureSTTPolishServer(fakeServers().options);
      const result = take({ QA_VOICE_STT_POLISH_TIMEOUT_MS: reason === "timeout" ? "100" : "2000" });
      expect(await until(() => network.mock.calls.length === 3, 500)).toBe(true);
      if (reason === "replacement") {
        await polish.stopSTTPolishServerAndWait();
        expect(await polish.ensureSTTPolishServer(fakeServers().options)).toEqual(first);
      } else expect((await result).failureKind).toBe("timeout");
      held.resolve(generated());
      await result;
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(await polish.checkPolishMemoryAfterRequest()).toMatchObject({ reason: "unmeasured" });
    } finally { held.resolve(generated()); network.mockRestore(); }
  });

  it("ignores a stable pre-load plateau on launch and relaunch, retaining the exact idle budget", async () => {
    const servers = fakeServers();
    const options = { ...servers.options, env };
    const loaded = new Set<number>();
    let footprint = 2434;
    polish.setPolishBudgetPollMsForTests(20);
    polish.setPolishRssProbeForTests(async pid => loaded.has(pid) ? footprint : 71);
    const probe = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => {
      loaded.add(servers.currentPid());
      return Response.json({ choices: [{ message: { content: "." } }] });
    }, { preconnect: globalThis.fetch.preconnect }));
    try {
      setRecordingState("transcribing");
      const take = () => polish.withSTTPolishServer(async () => {
        // A real polish cannot finish until the generation thread has loaded the weights.
        loaded.add(servers.currentPid());
        footprint = 2680;
      }, options);
      await take();
      await look();
      expect(polish.polishBudgetState()).toBe("ok");
      expect(await polish.checkPolishMemoryAfterRequest()).toMatchObject({ baseline_rss_mb: 2434 });
      footprint = 2434 + 768;
      expect(await polish.checkPolishMemoryAfterRequest()).toMatchObject({ reason: "within-budget" });
      footprint++;
      await polish.withSTTPolishServer(async () => {}, options);
      await look();
      expect(polish.polishBudgetState()).toBe("owed");
      expect(servers.spawned).toHaveLength(1);
      footprint = 2434;
      setRecordingState("idle");
      expect(await until(() => polish.polishBudgetState() === "ok", 2_000)).toBe(true);
      await take();
      await look();
      expect(polish.polishBudgetState()).toBe("ok");
      expect(servers.spawned).toHaveLength(2);
      expect(probe).toHaveBeenCalledTimes(2);
    } finally { probe.mockRestore(); }
  });

  it("does not seed the post-use minimum from an unconfirmed child, but still enforces logged bytes", async () => {
    const { options } = fakeServers();
    let stderr!: ReadableStreamDefaultController<Uint8Array>;
    const spawn = () => ({ ...options.spawn(), stderr: new ReadableStream<Uint8Array>({ start(c) { stderr = c; } }) });
    const probe = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}, { status: 503 }));
    let footprint = 71;
    polish.setPolishRssProbeForTests(async () => footprint);
    try {
      setRecordingState("transcribing");
      await polish.withSTTPolishServer(async () => "failed", { ...options, spawn, env });
      expect(await polish.checkPolishMemoryAfterRequest()).toEqual({ action: "none", reason: "unmeasured" });
      footprint = 2680;
      stderr.enqueue(new TextEncoder().encode("Prompt Cache: 1 sequences, 0.81 GB\n"));
      expect(await until(() => polish.lastPolishPromptCache()?.gb === 0.81, 500)).toBe(true);
      expect(await polish.checkPolishMemoryAfterRequest()).toMatchObject({ action: "owed", baseline_rss_mb: 2680 });
    } finally { probe.mockRestore(); }
  });

  it("charges an oversized first polish against the single confirmed launch sample", async () => {
    const { options } = fakeServers();
    const probe = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ choices: [{ message: { content: "." } }] }));
    let reads = 0, used = false;
    polish.setPolishRssProbeForTests(async () => used ? 3209 : ++reads === 1 ? 2440 : 2600);
    try {
      setRecordingState("transcribing");
      await polish.withSTTPolishServer(async () => { used = true; }, { ...options, env, sleep: async () => {} });
      await look();
      expect(reads).toBe(1);
      expect(polish.polishBudgetState()).toBe("owed");
      expect(await polish.checkPolishMemoryAfterRequest()).toMatchObject({ baseline_rss_mb: 2440 });
    } finally { probe.mockRestore(); }
  });

  it("falls back to the post-use minimum if the confirmed launch sample is unavailable", async () => {
    const probe = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ choices: [{ message: { content: "." } }] }));
    let reads = 0;
    polish.setPolishRssProbeForTests(async () => [null, 2680, 2500, 3269][reads++] ?? null);
    try {
      setRecordingState("transcribing");
      await polish.ensureSTTPolishServer(fakeServers().options);
      expect(reads).toBe(1);
      expect(await polish.checkPolishMemoryAfterRequest()).toMatchObject({ baseline_rss_mb: 2680 });
      expect(await polish.checkPolishMemoryAfterRequest()).toMatchObject({ baseline_rss_mb: 2500 });
      expect(await polish.checkPolishMemoryAfterRequest()).toMatchObject({ action: "owed", baseline_rss_mb: 2500 });
    } finally { probe.mockRestore(); }
  });

  it.each([undefined, "", "unknown", "1", "0", " FaLsE ", " NO ", " oFf "])(
    "uses only explicit negative values to disable the probe (%p)", async value => {
      const probe = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ choices: [{ message: { content: "." } }] }));
      let reads = 0;
      polish.setPolishRssProbeForTests(async () => { reads++; return 2434; });
      try {
        await polish.ensureSTTPolishServer({ ...fakeServers().options,
          env: { ...env, VOICELAYER_STT_POLISH_LOADED_BASELINE: value } });
        const enabled = [undefined, "", "unknown", "1"].includes(value);
        expect(probe).toHaveBeenCalledTimes(enabled ? 1 : 0);
        expect(reads).toBe(enabled ? 1 : 2);
        expect(await polish.checkPolishMemoryAfterRequest()).toMatchObject({ baseline_rss_mb: 2434 });
      } finally { probe.mockRestore(); }
    },
  );

  it.each([false, true])("uses the launch model, prefix=%p and a distinct baseline token row", async prefix => {
    const probe = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
      choices: [{ message: { content: "." } }], usage: { prompt_tokens: 33, prompt_tokens_details: { cached_tokens: 0 } },
    }));
    const log = spyOn(console, "error").mockImplementation(() => {});
    polish.setPolishRssProbeForTests(async () => 2434);
    try {
      await polish.ensureSTTPolishServer({ ...fakeServers().options, env: {
        ...env, QA_VOICE_STT_POLISH_MODEL: "fixture-model", VOICELAYER_STT_POLISH_TOKEN_COUNTS: "1",
        VOICELAYER_STT_POLISH_WARM_PREFIX: prefix ? "on" : "off",
      } });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(probe).toHaveBeenCalledTimes(1);
      const body = JSON.parse(String(probe.mock.calls[0][1]?.body));
      expect(body).toMatchObject({ model: "fixture-model", max_tokens: 1 });
      expect(body.messages[1].content).toBe(prefix
        ? "Raw Whisper text:\nWarm up.\n\nVoiceLayer cleaned text to fix:\nWarm up." : "Warm up.");
      const rows = log.mock.calls.map(([line]) => String(line)).filter(line => line.includes("polish_token_counts"));
      expect(rows).toHaveLength(1);
      expect(JSON.parse(rows[0].slice("[voicelayer] ".length))).toMatchObject({
        kind: "baseline", warm_prefix: prefix, prompt_tokens: 33, cached_tokens: 0,
      });
    } finally { probe.mockRestore(); log.mockRestore(); }
  });

  it("bounds the probe at 10 seconds and admits work without a settling sleep", async () => {
    let now = 0, reads = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    const timer = spyOn(globalThis, "setTimeout");
    const probe = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => {
      now += 9_700;
      return Response.json({ choices: [{ message: { content: "." } }] });
    }, { preconnect: globalThis.fetch.preconnect }));
    polish.setPolishRssProbeForTests(async () => ++reads * 100 + 2400);
    try {
      await polish.ensureSTTPolishServer({
        ...fakeServers().options, sleep: async ms => { now += ms; },
        env: { ...env, VOICELAYER_STT_POLISH_WARM_PREFIX: "1", VOICELAYER_STT_POLISH_WARMUP_TIMEOUT_MS: "30000" },
      });
      expect(timer.mock.calls.map(call => call[1])).toContain(10_000);
      expect(reads).toBe(1);
      expect(now).toBe(9_700);
    } finally { probe.mockRestore(); timer.mockRestore(); clock.mockRestore(); }
  });

  it("aborts the launch fetch at 10 seconds and admits work without a baseline sample", async () => {
    const logs: string[] = [];
    let reads = 0;
    polish.setPolishRssProbeForTests(async () => { reads++; return 2434; });
    const started = Promise.withResolvers<AbortSignal | null | undefined>();
    const timer = spyOn(globalThis, "setTimeout");
    const probe = spyOn(globalThis, "fetch").mockImplementation(Object.assign((_url: unknown, init?: RequestInit) => {
      const signal = init?.signal;
      started.resolve(signal);
      return new Promise<Response>((_, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }, { preconnect: globalThis.fetch.preconnect }));
    try {
      const launch = polish.ensureSTTPolishServer({
        ...fakeServers().options,
        env: { ...env, VOICELAYER_STT_POLISH_WARM_PREFIX: "1", VOICELAYER_STT_POLISH_WARMUP_TIMEOUT_MS: "30000" },
        log: line => logs.push(line),
      });
      const signal = await started.promise;
      const expire = timer.mock.calls.find(([, ms]) => ms === 10_000)?.[0];
      if (typeof expire !== "function") throw new Error("Missing launch probe deadline");
      expect(signal?.aborted).toBe(false);
      expire();
      expect(signal?.aborted).toBe(true);
      expect(await launch).toMatchObject({ status: "ready" });
      expect(logs.filter(line => line.includes("polish_baseline_probe_failed"))).toEqual([
        '[voicelayer] {"event":"polish_baseline_probe_failed","reason":"timeout"}',
      ]);
      expect(reads).toBe(0);
    } finally { probe.mockRestore(); timer.mockRestore(); }
  });

  it("aborts the in-flight probe on stop and never publishes ready", async () => {
    const statuses: string[] = [];
    const unsubscribe = polish.onSTTPolishServerStatus(s => statuses.push(s.status));
    let signal: AbortSignal | undefined;
    const probe = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (_url: unknown, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return new Promise<Response>((_, reject) => signal?.addEventListener("abort", () => reject(signal?.reason)));
    }, { preconnect: globalThis.fetch.preconnect }));
    try {
      const options = fakeServers().options;
      await polish.ensureSTTPolishServer({ ...options, env: { ...env, QA_VOICE_STT_POLISH: "off" } });
      expect(probe).not.toHaveBeenCalled();
      const launch = polish.ensureSTTPolishServer(options);
      expect(await until(() => !!signal, 500)).toBe(true);
      await polish.stopSTTPolishServerAndWait();
      expect(signal?.aborted).toBe(true);
      expect(await launch).toEqual({ status: "disabled" });
      expect(statuses).not.toContain("ready");
    } finally { unsubscribe(); probe.mockRestore(); }
  });

  it("returns the complete text at the take deadline while the launch probe is held", async () => {
    const held = Promise.withResolvers<Response>();
    const probe = spyOn(globalThis, "fetch").mockReturnValue(held.promise);
    polish.setPolishRssProbeForTests(async () => 2434);
    const launch = polish.ensureSTTPolishServer(fakeServers().options);
    let calls = 0;
    try {
      expect(await until(() => probe.mock.calls.length === 1, 500)).toBe(true);
      const input = "Move it to Tuesday, no, Wednesday, after lu…";
      const result = await polishTranscriptionText({ rawText: input, cleanedText: input, env: {
        ...env, QA_VOICE_STT_POLISH_TIMEOUT_MS: "50",
      } });
      expect(result).toMatchObject({ text: input, polished: false, failureKind: "timeout" });
      expect(result.latencyMs).toBeGreaterThanOrEqual(40);
      expect(result.latencyMs).toBeLessThan(500);
    } finally {
      held.resolve(Response.json({ choices: [{ message: { content: "." } }] }));
      await launch;
      await new Promise<void>(resolve => setImmediate(resolve));
      calls = probe.mock.calls.length;
      probe.mockRestore();
    }
    expect(calls).toBe(1); // Expired work must not send the take even after the launch succeeds.
  });

  it.each([false, true])("admits a queued take without a launch probe (prefix %p)", async prefix => {
    const { options, currentPid } = fakeServers();
    const ready = Promise.withResolvers<boolean>();
    const settings = { ...env, VOICELAYER_STT_POLISH_WARM_PREFIX: prefix ? undefined : "0" };
    const probe = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (_url: unknown, init?: RequestInit) => {
      if (init?.method === "GET") return Response.json({ data: [] });
      footprint = 2680;
      return Response.json({ choices: [{ message: { content: "Keep both." } }] });
    }, { preconnect: globalThis.fetch.preconnect }));
    let footprint = 71;
    const reads: number[] = [];
    polish.setPolishRssProbeForTests(async () => { reads.push(footprint); return footprint; });
    const launch = polish.ensureSTTPolishServer({ ...options, env: settings,
      isEndpointReady: async () => currentPid() !== 0 && ready.promise });
    try {
      setRecordingState("transcribing");
      expect(await until(() => currentPid() !== 0, 500)).toBe(true);
      const take = polishTranscriptionText({ rawText: "keep both", cleanedText: "keep both", env: settings });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(probe).not.toHaveBeenCalled();
      expect(reads).toEqual([]);
      ready.resolve(true);
      expect(await take).toMatchObject({ text: "Keep both.", status: "applied" });
      expect(probe.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "POST"]);
      await look();
      expect(reads).toEqual([2680]);
      expect(await polish.checkPolishMemoryAfterRequest()).toMatchObject({ reason: "within-budget", baseline_rss_mb: 2680 });
      footprint += 769;
      expect(await polish.checkPolishMemoryAfterRequest()).toMatchObject({ action: "owed" });
    } finally {
      ready.resolve(true);
      await launch;
      probe.mockRestore();
    }
  });

  it("sends the waiting take as the first generation even with prefix warming explicitly on", async () => {
    const { options, currentPid } = fakeServers();
    const listening = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<boolean>();
    const settings = { ...env, VOICELAYER_STT_POLISH_WARM_PREFIX: "1" };
    const posts: string[] = [];
    const network = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (_url: unknown, init?: RequestInit) => {
      if (init?.method === "GET") return Response.json({ data: [] });
      posts.push(JSON.parse(String(init?.body)).messages[1].content);
      return generated();
    }, { preconnect: globalThis.fetch.preconnect }));
    polish.setPolishRssProbeForTests(async () => 2680);
    const launch = polish.ensureSTTPolishServer({ ...options, env: settings, isEndpointReady: async () => {
      if (!currentPid()) return false;
      listening.resolve();
      return ready.promise;
    } });
    try {
      await listening.promise;
      const result = take(settings);
      await new Promise<void>(resolve => setImmediate(resolve));
      ready.resolve(true);
      expect(await result).toMatchObject({ status: "applied", text: "Keep both." });
      expect(posts).toEqual(["Raw Whisper text:\nkeep both\n\nVoiceLayer cleaned text to fix:\nkeep both"]);
    } finally {
      ready.resolve(true);
      await launch;
      network.mockRestore();
    }
  });

  it("dispatches a short take during recording-start warm-up and polishes it after prefill", async () => {
    const warming = Promise.withResolvers<void>();
    const dispatched = Promise.withResolvers<void>();
    const prefill = Promise.withResolvers<void>();
    const network = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (_url: unknown, init?: RequestInit) => {
      if (init?.method === "GET") return Response.json({ data: [] });
      const body = JSON.parse(String(init?.body));
      if (body.max_tokens === 1) warming.resolve();
      else dispatched.resolve();
      await prefill.promise;
      return generated();
    }, { preconnect: globalThis.fetch.preconnect }));
    polish.setPolishRssProbeForTests(async () => 2434);
    try {
      // Start with a resident server so the gate holds only the recording-start request.
      network.mockResolvedValueOnce(generated());
      await polish.ensureSTTPolishServer(fakeServers().options);
      network.mockClear();
      setRecordingState("recording");
      const warm = warmPolishEndpoint(env);
      await warming.promise;
      setRecordingState("transcribing");
      const result = take();
      await dispatched.promise;
      prefill.resolve();
      expect((await warm).status).toBe("warmed");
      expect(await result).toMatchObject({ text: "Keep both.", status: "applied" });
      expect(network.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "POST", "GET", "POST"]);
    } finally {
      prefill.resolve();
      network.mockRestore();
    }
  });

  it("serves a take released during the probe if the probe finishes within the take's deadline", async () => {
    const held = Promise.withResolvers<Response>();
    const probe = spyOn(globalThis, "fetch")
      .mockReturnValueOnce(held.promise)
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValue(Response.json({ choices: [{ message: { content: "Keep both." } }] }));
    polish.setPolishRssProbeForTests(async () => 2434);
    const launch = polish.ensureSTTPolishServer(fakeServers().options);
    try {
      expect(await until(() => probe.mock.calls.length === 1, 500)).toBe(true);
      const take = polishTranscriptionText({ rawText: "keep both", cleanedText: "keep both", env: {
        ...env, QA_VOICE_STT_POLISH_TIMEOUT_MS: "1000",
      } });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(probe).toHaveBeenCalledTimes(1);
      held.resolve(Response.json({ choices: [{ message: { content: "." } }] }));
      expect(await take).toMatchObject({ text: "Keep both.", status: "applied" });
      expect(probe.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "GET", "POST"]);
    } finally {
      held.resolve(Response.json({}));
      await launch;
      probe.mockRestore();
    }
  });
});

describe("the memory look waits until the server's memory has settled", () => {
  useFakePolishProbe();
  beforeEach(() => P.setPolishMemorySettleMsForTests?.(null));
  const MiB = { start: 3000 };
  // The server stays up: a restart that is owed cannot run while a take is transcribing.
  async function ready(read: () => number) {
    const samples: number[] = [];
    polish.setPolishRssProbeForTests(async () => {
      const rss = read();
      samples.push(rss);
      return rss;
    });
    const servers = fakeServers();
    await polish.ensureSTTPolishServer(servers.options);
    setRecordingState("transcribing");
    samples.length = 0; // Exclude the startup baseline.
    async function nextLook() {
      expect(await until(() => samples.length > 0, 1_000)).toBe(true);
      return samples.shift();
    }
    return { options: servers.options, nextLook };
  }

  it("does not count memory macOS is still taking back when the reply arrives", async () => {
    let back = Infinity;
    // The M4 run's highest take: 1,066 MiB over the start with the reply, 591 a tenth of a second later.
    const { options, nextLook } = await ready(() => MiB.start + (back === Infinity ? 0 : performance.now() < back ? 1066 : 591));
    await polish.withSTTPolishServer(async () => { back = performance.now() + 100; }, options);
    expect(await nextLook()).toBe(MiB.start + 591);
    expect(polish.polishBudgetState()).toBe("ok");
  });

  it("still restarts a server that keeps 60 MiB from every take, at the first take past the budget", async () => {
    P.setPolishMemorySettleMsForTests?.(5);
    let kept = 0;
    const { options, nextLook } = await ready(() => MiB.start + kept);
    let takes = 0;
    while (polish.polishBudgetState() === "ok" && takes < 20) {
      await polish.withSTTPolishServer(async () => { takes++; kept += 60; }, options);
      expect(await nextLook()).toBe(MiB.start + kept);
    }
    expect({ takes, state: polish.polishBudgetState() }).toEqual({ takes: 13, state: "owed" }); // 13 x 60 = 780
  });

  it("never looks while a request runs, and looks after the last one", async () => {
    P.setPolishMemorySettleMsForTests?.(30);
    const looks: boolean[] = [];
    let running = false;
    const { options, nextLook } = await ready(() => { looks.push(running); return MiB.start + (running ? 2000 : 0); });
    looks.length = 0;
    await polish.withSTTPolishServer(async () => {}, options);
    await polish.withSTTPolishServer(async () => { running = true; await Bun.sleep(100); running = false; }, options);
    expect(looks).toEqual([]);
    expect(await nextLook()).toBe(MiB.start);
    expect(looks).toEqual([false]);
    expect(polish.polishBudgetState()).toBe("ok");
  });
});

describe("c8-M2 r3 polish budget: over budget during a take, restart after it, next take polished", () => {
  useFakePolishProbe();

  it("keeps the restart owed while busy, restarts exactly once when idle, and the next take uses the new server", async () => {
    polish.resetSTTPolishServerManagerForTests();
    P.setPolishBudgetPollMsForTests?.(20);
    const servers = fakeServers();
    let footprint = 2400;
    P.setPolishRssProbeForTests?.(async () => footprint);
    await polish.ensureSTTPolishServer(servers.options);
    expect(servers.spawned).toHaveLength(1);
    // Warm use while idle: the baseline.
    await polish.withSTTPolishServer(async () => "warm", servers.options);
    await Bun.sleep(30);

    // A take is transcribing; its polish leaves the server far over budget.
    setRecordingState("transcribing");
    footprint = 2400 + 1811;
    await polish.withSTTPolishServer(async () => "polished take 1", servers.options);
    await Bun.sleep(150);
    expect(servers.spawned).toHaveLength(1); // never restarted under a busy take

    // The take ends: the owed restart runs once, and the server comes back.
    setRecordingState("idle");
    footprint = 2400;
    expect(await until(() => servers.spawned.length === 2, 2_000)).toBe(true);
    await Bun.sleep(150);
    expect(servers.spawned).toHaveLength(2); // exactly once

    // The next take is polished by the fresh server.
    let usedPid = 0;
    const text = await polish.withSTTPolishServer(async () => { usedPid = servers.currentPid(); return "polished take 2"; }, servers.options);
    expect(text).toBe("polished take 2");
    expect(usedPid).toBe(servers.spawned[1]!);
  });

  it("a take that arrives while the restart runs waits for the new server instead of using the dying one", async () => {
    polish.resetSTTPolishServerManagerForTests();
    P.setPolishBudgetPollMsForTests?.(20);
    const servers = fakeServers({ stopDelayMs: 300 });
    let footprint = 2400;
    P.setPolishRssProbeForTests?.(async () => footprint);
    await polish.ensureSTTPolishServer(servers.options);
    await polish.withSTTPolishServer(async () => "warm", servers.options);
    await Bun.sleep(30);
    footprint = 2400 + 1811;
    await polish.withSTTPolishServer(async () => "big take", servers.options); // idle: restart starts now
    await Bun.sleep(40); // the old server is still stopping (300 ms)
    footprint = 2400;
    let usedPid = -1;
    await polish.withSTTPolishServer(async () => { usedPid = servers.currentPid(); return "next take"; }, servers.options);
    expect(servers.spawned).toHaveLength(2);
    expect(usedPid).toBe(servers.spawned[1]!);
  });
});

describe("c8-M2 r4 polish budget edge paths (RM-memory-r3)", () => {
  useFakePolishProbe();

  it("R3-1 a first use with no warm-up that is already oversized makes a restart owed (baseline = model-only footprint)", async () => {
    polish.resetSTTPolishServerManagerForTests();
    P.setPolishBudgetPollMsForTests?.(20);
    const servers = fakeServers();
    let footprint = 2434; // the settled model, measured after ready and before any request
    P.setPolishRssProbeForTests?.(async () => footprint);
    await polish.ensureSTTPolishServer(servers.options);
    footprint = 2434 + 1811; // the very first polish is a long take
    await polish.withSTTPolishServer(async () => "first, large", servers.options);
    expect(await until(() => servers.spawned.length === 2, 2_000)).toBe(true);
  });

  it("R4-1 with the probe disabled, readings that never agree still give a baseline for an oversized first use", async () => {
    polish.resetSTTPolishServerManagerForTests();
    P.setPolishBudgetPollMsForTests?.(20);
    const servers = fakeServers();
    let reads = 0;
    let used = false;
    P.setPolishRssProbeForTests?.(async () => (used ? 4245 : reads++ % 2 === 0 ? 2400 : 2440));
    const options = { ...servers.options, sleep: async () => {},
      env: { ...servers.options.env, VOICELAYER_STT_POLISH_LOADED_BASELINE: "off" } };
    await polish.ensureSTTPolishServer(options);
    expect(reads).toBeGreaterThanOrEqual(40);
    used = true;
    await polish.withSTTPolishServer(async () => "first, large", options);
    expect(await until(() => servers.spawned.length === 2, 2_000)).toBe(true);
  });

  it("R3-2 an owed restart superseded by polish Off (or shutdown) is abandoned, never relaunched", async () => {
    polish.resetSTTPolishServerManagerForTests();
    P.setPolishBudgetPollMsForTests?.(20);
    let enabled = true;
    P.setPolishEnabledProbeForTests?.(() => enabled);
    const servers = fakeServers({ stopDelayMs: 200 });
    let footprint = 2434;
    P.setPolishRssProbeForTests?.(async () => footprint);
    await polish.ensureSTTPolishServer(servers.options);
    await polish.withSTTPolishServer(async () => "warm", servers.options);
    await Bun.sleep(30);
    footprint = 2434 + 1811;
    await polish.withSTTPolishServer(async () => "big", servers.options); // idle: the restart starts stopping
    await Bun.sleep(40);
    // He turns polish Off while the budget stop is in flight: Settings saves Off and stops the server too.
    enabled = false;
    void polish.stopSTTPolishServerAndWait().catch(() => {});
    await Bun.sleep(600);
    expect(servers.spawned).toHaveLength(1);
    expect(servers.currentPid()).toBe(0);
    P.setPolishEnabledProbeForTests?.(null);
  });

  it("R3-3 a failed unload settles the restart: a waiting take proceeds, and a later use gets a fresh server", async () => {
    polish.resetSTTPolishServerManagerForTests();
    P.setPolishBudgetPollMsForTests?.(20);
    let stuck = true;
    const exits: Array<() => void> = [];
    const servers = fakeServers();
    const spawn = servers.options.spawn;
    servers.options.spawn = () => {
      const child = spawn();
      let exit!: () => void;
      // Exiting also stops the fake listener (a dead server no longer owns the port).
      const exited = new Promise<number>(resolve => { exit = () => { child.kill(); resolve(0); }; });
      exits.push(exit);
      return { ...child, exited, kill: () => { if (!stuck) exit(); } }; // ignores TERM and KILL while stuck
    };
    let footprint = 2434;
    P.setPolishRssProbeForTests?.(async () => footprint);
    await polish.ensureSTTPolishServer(servers.options);
    await polish.withSTTPolishServer(async () => "warm", servers.options);
    await Bun.sleep(30);
    footprint = 2434 + 1811;
    await polish.withSTTPolishServer(async () => "big", servers.options); // restart starts; the unload will fail
    await Bun.sleep(20);
    const waiter = polish.withSTTPolishServer(async () => "waiting take", { ...servers.options, loadOnDemand: false });
    const result = await Promise.race([waiter, Bun.sleep(8_000).then(() => "HUNG")]);
    expect(result).toBe("waiting take");
    // The wedged server finally exits; the next use gets a fresh one.
    stuck = false; for (const exit of exits) exit();
    footprint = 2434;
    await Bun.sleep(50);
    await polish.withSTTPolishServer(async () => "next", servers.options);
    expect(servers.spawned.length).toBeGreaterThanOrEqual(2);
  }, 20_000);
});
