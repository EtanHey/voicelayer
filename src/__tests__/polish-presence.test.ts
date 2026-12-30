import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, readdirSync } from "fs";
import { updateGateFilePath } from "../paths";
import * as admission from "../update-gate-admission";
import * as storage from "../update-gate-storage";
import { sttTestPaths } from "./setup/stt-env";
import { cloneEngineClient } from "../clone-engine-client";
import { presenceDeps, startPresenceResidency, stopPresenceResidency } from "../presence-daemon";
import { PresenceResidency } from "../presence-residency";
import { resetMemoryPressureResponderForTests, respondToMemoryPressure } from "../memory-pressure";
import { anyModelInUse, lastModelUseMs } from "../model-residency";
import { setRecordingState } from "../recording-state";
import { warmPolishEndpointAtRecordingStart } from "../input";
import * as server from "../stt-polish-server";
import * as journal from "../control-layer-journal";
import { DEFAULT_POLISH_ENDPOINT, polishTranscriptionText, requestPolishWarmupOverHttp, warmPolishEndpoint } from "../stt-polish";

const env = { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on", VOICELAYER_STT_POLISH_TOKEN_COUNTS: "1" };
const spies: Array<{ mockRestore(): void }> = [];
const drain = () => new Promise<void>(resolve => setImmediate(resolve));
afterEach(() => {
  resetMemoryPressureResponderForTests();
  stopPresenceResidency();
  setRecordingState("idle");
  server.resetSTTPolishServerManagerForTests();
  server.setPolishRssProbeForTests(null);
  for (const spy of spies.splice(0).reverse()) spy.mockRestore();
});

// Only process and HTTP boundaries are fakes. Route every manager entry through the private fixture.
function fixture(blockPost = 1) {
  const gate = Promise.withResolvers<void>();
  const posts: string[] = [], order: string[] = [];
  const events: Array<Record<string, unknown>> = [];
  let children = 0, alive = false, failProbe = false;
  let healthChecks = 0, takeDeadline = 0;
  const response = () => Response.json({ choices: [{ message: { content: "Keep both." } }] });
  spies.push(spyOn(journal, "appendControlLayerEvent").mockImplementation((type, data) => {
    if (type === "transcription.polish.dispatch") events.push(data);
  }));
  spies.push(spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (_: unknown, init?: RequestInit) => {
    if (init?.method === "GET") { healthChecks++; return Response.json({ data: [] }); }
    const kind = JSON.parse(String(init?.body)).max_tokens === 1 ? "synthetic" : "take";
    posts.push(kind);
    if (kind === "take") order.push("take");
    if (posts.length === blockPost) {
      await gate.promise;
      if (failProbe) return Response.json({}, { status: 503 });
    }
    return response();
  }, { preconnect: globalThis.fetch.preconnect })));
  server.setPolishRssProbeForTests(async () => 2470);
  const options: server.EnsureSTTPolishServerOptions = {
    env, findBinary: () => "fixture", isEndpointReady: async () => alive,
    probeCacheCaps: async () => true, appendEvent: () => {}, log: () => {},
    spawn: () => {
      children++;
      alive = true;
      const exit = Promise.withResolvers<number>();
      return { stdout: new Response("54321\n").body, pid: 12345678, exited: exit.promise, kill: () => { alive = false; exit.resolve(0); } };
    },
  };
  const use = server.withSTTPolishServer;
  spies.push(spyOn(server, "withSTTPolishServer").mockImplementation((work, params) => {
    if (params?.polishDeadline !== undefined) takeDeadline = params.polishDeadline;
    return use(work, { ...options, ...params });
  }));
  return {
    options, posts, events, order, gate, children: () => children, alive: () => alive,
    healthChecks: () => healthChecks, takeDeadline: () => takeDeadline,
    fail: () => { failProbe = true; },
    take: () => polishTranscriptionText({ rawText: "keep both", cleanedText: "keep both", env }),
    record: () => warmPolishEndpointAtRecordingStart({ env, appendEvent: (_, data) => order.push(String(data.status)) }),
  };
}

function boot(f: ReturnType<typeof fixture>, away = false, readPressure: () => Promise<number | null> = async () => 1) {
  let idle = away ? 500 : 0, recognizers = 0, starts = 0, clock = Date.now();
  // These cases are about polish. The real park also asks the shared clone client, which believes an engine
  // is resident when an earlier suite left a snapshot behind, and would then send it POST /unload.
  spies.push(spyOn(cloneEngineClient, "modelResident").mockReturnValue(false));
  const controller = new PresenceResidency({
    ...presenceDeps, hidIdleSeconds: () => idle, awaySeconds: () => 100, lastVoiceActivityMs: () => -Infinity, now: () => clock,
    readPressure, cloneActivityUnknown: () => false, log: () => {},
    warm: async () => { recognizers++; return true; },
    warmPolish: async (pressure) => { starts++; return server.warmSTTPolishForPresence({ ...f.options, pressure }); },
  });
  const started = startPresenceResidency(null, controller);
  expect(started.warmAtBoot).toBe(!away);
  return { controller, counts: () => [starts, recognizers], setIdle: (n: number) => { idle = n; }, advance: (ms: number) => { clock += ms; } };
}

test("a return two minutes after a warning while already parked still primes once at six minutes", async () => {
  const f = fixture(0);
  const b = boot(f, true);
  expect((await respondToMemoryPressure("warning")).polish).toBe("not-running");
  b.advance(120_000);
  b.setIdle(0);
  await b.controller.tick();
  await b.controller.settled();
  expect(b.counts()).toEqual([0, 1]);
  expect(b.controller.isWarmOwed).toBe(true);
  b.advance(240_000);
  await b.controller.tick();
  await b.controller.settled();
  await b.controller.tick();
  expect(b.counts()).toEqual([1, 1]);
  expect(f.children()).toBe(1);
});

test("without a normal message recovery checks pressure only when due and backs off for 60 seconds", async () => {
  const f = fixture(0);
  const levels = [1, 2, 4, 1];
  const b = boot(f, false, async () => levels.shift()!);
  await b.controller.settled();
  await respondToMemoryPressure("warning");
  for (const ms of [359_999, 1, 59_999, 1, 59_999]) {
    b.advance(ms);
    await b.controller.tick();
    await b.controller.settled();
    expect(f.children()).toBe(1);
  }
  b.advance(1);
  await b.controller.tick();
  await b.controller.settled();
  expect(f.children()).toBe(2);
  expect(levels).toEqual([]);
  await b.controller.tick();
  expect(b.counts()).toEqual([2, 0]);
});

test("a warning during the boot read invalidates it, then an unreadable level permits the deferred start", async () => {
  const f = fixture(0);
  const pending = Promise.withResolvers<number>();
  let reads = 0;
  const b = boot(f, false, async () => ++reads === 1 ? pending.promise : null);
  await respondToMemoryPressure("warning");
  pending.resolve(1);
  await b.controller.settled();
  b.advance(359_999);
  await b.controller.tick();
  expect(reads).toBe(1);
  expect(f.children()).toBe(0);
  b.advance(1);
  await b.controller.tick();
  await b.controller.settled();
  await b.controller.tick();
  await b.controller.settled();
  expect(reads).toBe(2);
  expect(f.children()).toBe(1);
});

test("a return starts the recognizer immediately and parking invalidates the pending pressure read", async () => {
  const f = fixture(0);
  const pending = Promise.withResolvers<number>();
  const b = boot(f, true, () => pending.promise);
  b.setIdle(0);
  await b.controller.tick();
  expect(b.counts()).toEqual([0, 1]);
  b.setIdle(500);
  await b.controller.tick();
  pending.resolve(1);
  await b.controller.settled();
  expect(f.children()).toBe(0);
});

test("pressure recovery waits for normal and a quiet interval, then a take joins the one background prime", async () => {
  const f = fixture(2);
  const launchFlags: string[] = [];
  const spawn = f.options.spawn!;
  f.options.spawn = (args, pipes) => {
    launchFlags.push(pipes.env.VOICELAYER_POLISH_PRESSURE_RECOVERY);
    return spawn(args, pipes);
  };
  const logs: string[] = [];
  f.options.log = line => { if (line.includes("polish_pressure_recovery_ms")) logs.push(line); };
  const b = boot(f);
  await b.controller.settled();
  const before = lastModelUseMs();
  expect((await respondToMemoryPressure("warning")).polish).toBe("released");
  b.advance(360_000);
  await b.controller.tick();
  await drain();
  expect(f.children()).toBe(2);
  expect(b.counts()).toEqual([2, 0]);
  expect(lastModelUseMs()).toBe(before);
  f.record();
  const take = f.take();
  await drain();
  expect(f.posts).toEqual(["synthetic", "synthetic"]);
  f.gate.resolve();
  expect((await take).status).toBe("applied");
  await b.controller.settled();
  await b.controller.tick();
  expect(f.posts).toEqual(["synthetic", "synthetic", "take"]);
  expect(f.order).toEqual(["warmed", "take"]);
  expect(logs).toEqual(['{"polish_pressure_recovery_ms":360000}']);
  expect(launchFlags).toEqual(["0", "1"]);
  expect(f.events).toEqual([{ joined_launch: true }]);
  expect(f.children()).toBe(2);
  expect(b.counts()).toEqual([2, 0]);
});

test("a second warning with nothing left to release moves the deadline, including across an away return", async () => {
  const f = fixture(0);
  const b = boot(f);
  await b.controller.settled();
  await respondToMemoryPressure("warning");
  b.advance(290_000);
  await respondToMemoryPressure("warning");
  b.advance(70_000);
  b.setIdle(500);
  await b.controller.tick();
  await b.controller.settled();
  expect(f.children()).toBe(1);
  b.setIdle(0);
  await b.controller.tick();
  await b.controller.settled();
  expect(b.counts()).toEqual([1, 1]);
  b.advance(289_999);
  await b.controller.tick();
  expect(f.children()).toBe(1);
  b.advance(1);
  await b.controller.tick();
  await b.controller.settled();
  expect(f.children()).toBe(2);
});

test("recovery stays parked while away even after the deadline", async () => {
  const f = fixture(0);
  const b = boot(f);
  await b.controller.settled();
  await respondToMemoryPressure("warning");
  b.advance(360_000);
  b.setIdle(500);
  await b.controller.tick();
  await b.controller.settled();
  expect(f.children()).toBe(1);
  b.setIdle(0);
  await b.controller.tick();
  await b.controller.settled();
  expect(f.children()).toBe(2);
});

test("an update closing admission during recovery binary discovery prevents spawn", async () => {
  const f = fixture(0);
  const b = boot(f);
  await b.controller.settled();
  await respondToMemoryPressure("warning");
  b.advance(360_000);
  const caps = Promise.withResolvers<boolean>();
  f.options.probeCacheCaps = () => caps.promise;
  await b.controller.tick();
  await drain();
  expect(b.counts()).toEqual([2, 0]);
  spies.push(spyOn(storage, "readInstallerGateState").mockReturnValue({ kind: "UNKNOWN" }));
  caps.resolve(true);
  await b.controller.settled();
  expect(f.children()).toBe(1);
});

test("critical cancels recovery even when the user is present", async () => {
  const f = fixture(0);
  const b = boot(f);
  await b.controller.settled();
  const warning = respondToMemoryPressure("warning");
  const critical = respondToMemoryPressure("critical");
  await Promise.all([warning, critical]); // the late release must not re-arm recovery
  b.advance(720_000);
  await b.controller.tick();
  await b.controller.settled();
  expect(b.counts()).toEqual([1, 0]);
});

test("present boot primes once as maintenance, an overlapping take joins, warmed is recorded before dispatch", async () => {
  const f = fixture();
  const before = lastModelUseMs();
  const b = boot(f);
  await drain();
  expect(b.counts()).toEqual([1, 0]);
  expect(f.posts).toEqual(["synthetic"]);
  expect(lastModelUseMs()).toBe(before);
  f.record();
  const take = f.take();
  await drain();
  expect(f.children()).toBe(1);
  f.gate.resolve();
  expect((await take).status).toBe("applied");
  expect(f.order).toEqual(["warmed", "take"]);
  expect(f.posts).toEqual(["synthetic", "take"]);
  expect(f.events).toEqual([{ joined_launch: true }]);
  expect(f.children()).toBe(1);
});

test("away boot loads nothing, return starts polish alongside the recognizer, only refused polish retries", async () => {
  const f = fixture();
  const b = boot(f, true);
  await drain();
  expect(b.counts()).toEqual([0, 0]);
  setRecordingState("recording");
  b.setIdle(0);
  expect(await b.controller.tick()).toBe("warming");
  await b.controller.settled();
  expect(b.counts()).toEqual([1, 1]);
  expect(f.children()).toBe(0);
  expect(b.controller.isWarmOwed).toBe(true);
  setRecordingState("idle");
  await b.controller.tick();
  await drain();
  expect(f.posts).toEqual(["synthetic"]);
  f.gate.resolve();
  await b.controller.settled();
  expect(b.counts()).toEqual([2, 1]);
  expect(b.controller.isWarmOwed).toBe(false);
});

test("a failed launch waits for demand or a new return", async () => {
  const f = fixture();
  f.options.spawn = () => { throw new Error("provider refused to launch"); };
  const b = boot(f);
  await b.controller.settled();
  await b.controller.tick();
  expect(b.counts()).toEqual([1, 0]);
  expect(b.controller.isWarmOwed).toBe(false);
});

test.each(["off", "park", "park before spawn"])("%s cancels the presence launch", async action => {
  const f = fixture();
  const caps = Promise.withResolvers<boolean>();
  if (action === "park before spawn") f.options.probeCacheCaps = () => caps.promise;
  const b = boot(f);
  await drain();
  expect(b.counts()).toEqual([1, 0]);
  expect(f.alive()).toBe(action !== "park before spawn");
  if (action === "off") await server.stopSTTPolishServerAndWait();
  else {
    b.setIdle(500);
    expect(await b.controller.tick()).toBe("parked");
  }
  caps.resolve(true);
  f.gate.resolve();
  await b.controller.settled();
  expect(f.alive()).toBe(false);
  expect(server.sttPolishServerResident()).toBe(false);
  expect(f.children()).toBe(action === "park before spawn" ? 0 : 1);
});

test.each([
  { QA_VOICE_STT_POLISH: "off" }, { QA_VOICE_STT_POLISH_ENDPOINT: "http://fixture.invalid" },
  { VOICELAYER_STT_POLISH_WARMUP: "0" }, { VOICELAYER_MODEL_UNLOAD_WHEN_IDLE: "1" },
  { VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS: "60" },
])("presence honors %p before launching", async overrides => {
  const f = fixture();
  f.options.env = { ...env, ...overrides };
  let checks = 0;
  f.options.isEndpointReady = async () => { checks++; return true; };
  expect(await server.warmSTTPolishForPresence(f.options)).toBe(true);
  expect(checks).toBe(0);
  expect(f.children()).toBe(0);
});

test.each(["record first", "take first"])("a joined probe satisfies the recording before the POST (%s)", async order => {
  const f = fixture();
  const launch = server.ensureSTTPolishServer(f.options);
  await drain();
  expect(f.posts).toEqual(["synthetic"]);
  if (order === "record first") f.record();
  const take = f.take();
  if (order === "take first") f.record();
  await drain();
  f.gate.resolve();
  await Promise.all([launch, take]);
  await drain();
  expect(f.order).toEqual(["warmed", "take"]);
  expect(f.posts).toEqual(["synthetic", "take"]);
  expect(f.events).toEqual([{ joined_launch: true }]);
});

test.each(["skipped", "failed", "small", "different model", "replaced", "intervening", "already resident"])(
  "a %s probe cannot stand in for recording warm-up", async reason => {
    const f = fixture();
    if (reason === "failed") f.fail();
    if (reason === "small") f.options.env = { ...env, VOICELAYER_STT_POLISH_WARM_PREFIX: "0" };
    const caps = Promise.withResolvers<boolean>();
    if (reason === "skipped") {
      f.options.env = { ...env, VOICELAYER_STT_POLISH_LOADED_BASELINE: "0" };
      f.options.probeCacheCaps = () => caps.promise;
      f.options.sleep = async () => {};
    }
    const launch = server.ensureSTTPolishServer(f.options);
    await drain();
    if (reason === "already resident") { f.gate.resolve(); await launch; }
    const warm = warmPolishEndpoint(reason === "different model" ? { ...env, QA_VOICE_STT_POLISH_MODEL: "different" } : env);
    await drain();
    if (reason === "intervening") await requestPolishWarmupOverHttp(DEFAULT_POLISH_ENDPOINT, env, 1000);
    if (reason === "replaced") {
      await server.stopSTTPolishServerAndWait();
      await server.ensureSTTPolishServer(f.options); // same PID, different process
    }
    caps.resolve(true);
    f.gate.resolve();
    await launch;
    expect((await warm).status).toBe("warmed");
    expect(f.posts).toHaveLength(reason === "skipped" ? 1 : ["intervening", "replaced"].includes(reason) ? 3 : 2);
  },
);

test("a take shares launch preparation even if it arrives before spawn", async () => {
  const f = fixture();
  const health = Promise.withResolvers<boolean>();
  let checks = 0;
  f.options.probeCacheCaps = () => { checks++; return health.promise; };
  const b = boot(f);
  await drain();
  const take = f.take();
  await drain();
  health.resolve(false);
  f.gate.resolve();
  await b.controller.settled();
  expect((await take).status).toBe("applied");
  expect(checks).toBe(1);
  expect(f.children()).toBe(1);
  expect(f.posts).toEqual(["take"]);
});

test.each(["joined", "unjoined", "late", "expired", "released", "critical", "shutdown"])(
  "warning during presence discovery protects only a waiting take (%s)", async scenario => {
    const f = fixture(0);
    const discovering = Promise.withResolvers<void>();
    const caps = Promise.withResolvers<boolean>();
    let discoveries = 0;
    f.options.env = { ...env, VOICELAYER_STT_POLISH_COPY_AHEAD: "0" };
    f.options.probeCacheCaps = () => { discoveries++; discovering.resolve(); return caps.promise; };
    const b = boot(f);
    await discovering.promise;
    // Presence holds no model use. A take holding one with the same single
    // discovery still blocked has joined the manager before the warning.
    expect(anyModelInUse()).toBe(false);
    setRecordingState("transcribing");
    let take = scenario === "unjoined" || scenario === "late" ? undefined : f.take();
    await drain();
    expect(anyModelInUse()).toBe(!!take);
    expect(f.takeDeadline() > performance.now()).toBe(!!take);
    expect(discoveries).toBe(1);
    expect(f.children()).toBe(0);
    expect(f.posts).toEqual([]);

    if (scenario === "released") setRecordingState("idle");
    const warning = await respondToMemoryPressure("warning");
    expect(warning.polish).toBe(scenario === "released" ? "released" : "voice-busy");
    if (scenario === "late") {
      take = f.take();
      await drain();
      expect(anyModelInUse()).toBe(true);
      expect(f.takeDeadline()).toBeGreaterThan(performance.now());
    }
    if (scenario === "critical") await respondToMemoryPressure("critical");
    if (scenario === "shutdown") await server.stopSTTPolishServerForShutdown();
    if (scenario === "expired") spies.push(spyOn(performance, "now").mockReturnValue(f.takeDeadline()));
    caps.resolve(true);
    await b.controller.settled();
    const result = await take;
    expect(discoveries).toBe(1);
    expect(anyModelInUse()).toBe(false);
    if (scenario === "joined") {
      expect(result).toMatchObject({ status: "applied", text: "Keep both.", retried: false });
      expect(performance.now()).toBeLessThan(f.takeDeadline());
      expect(f.children()).toBe(1);
      expect(f.healthChecks()).toBe(1);
      expect(f.posts).toEqual(["take"]);
    } else {
      expect(f.children()).toBe(0);
      expect(f.healthChecks()).toBe(0);
      expect(f.posts).toEqual([]);
      expect(server.sttPolishServerResident()).toBe(false);
    }
  },
);

test.each([false, true])("a cancelled History job withdraws its warning exception (another take waiting: %s)", async other => {
  const jobs = await import("../recording-jobs");
  const { finalizeTranscriptionResultForSurface } = await import("../input");
  const socket = await import("../socket-client");
  spies.push(spyOn(socket, "broadcast").mockImplementation(() => {}));
  const recover = spyOn(server, "recoverDefaultSTTPolishServerAfterFailure").mockImplementation(() => {});
  spies.push(recover);
  const f = fixture(0);
  const entered = Promise.withResolvers<void>(), caps = Promise.withResolvers<boolean>();
  f.options.env = { ...env, VOICELAYER_STT_POLISH_COPY_AHEAD: "0" };
  f.options.probeCacheCaps = () => { entered.resolve(); return caps.promise; };
  const b = boot(f);
  await entered.promise;
  const live = other ? f.take() : undefined;
  await drain();
  const earlier = f.takeDeadline();
  const id = crypto.randomUUID();
  const job = jobs.runHistoryTranscription(id, async () => {
    await finalizeTranscriptionResultForSurface("cancel this one", "dictation",
      { ...env, QA_VOICE_STT_POLISH_TIMEOUT_MS: "30000" });
    return null;
  });
  await drain();
  expect(anyModelInUse()).toBe(true);
  expect(f.takeDeadline()).toBeGreaterThan(earlier);
  expect(jobs.cancelRecordingJob(id)).toBe("job");
  expect(jobs.recordingJobCancellationState(id)).toBe(true);
  expect((await respondToMemoryPressure("warning")).polish).toBe("voice-busy");
  expect(f.takeDeadline()).toBeGreaterThan(performance.now());
  caps.resolve(true);
  await Promise.all([job, b.controller.settled()]);
  const result = await live;
  expect([f.children(), f.posts]).toEqual(other ? [1, ["take"]] : [0, []]);
  if (other) expect(result).toMatchObject({ status: "applied", text: "Keep both." });
  expect(recover).not.toHaveBeenCalled();
  expect(anyModelInUse()).toBe(false);
});

test.each(["critical", "stopped", "disconnected"])(
  "the finalizer recovers only a disconnected polish server (%s)", async scenario => {
    const { finalizeTranscriptionResultForSurface } = await import("../input");
    const f = fixture(0);
    const entered = Promise.withResolvers<void>(), caps = Promise.withResolvers<boolean>();
    const settings = { ...env, VOICELAYER_STT_POLISH_COPY_AHEAD: "0" };
    f.options.env = settings;
    let discoveries = 0;
    f.options.probeCacheCaps = () => { discoveries++; entered.resolve(); return caps.promise; };
    const recover = server.recoverDefaultSTTPolishServerAfterFailure;
    const recovery = spyOn(server, "recoverDefaultSTTPolishServerAfterFailure")
      .mockImplementation((e, options) => recover(e, { ...f.options, ...options }));
    spies.push(recovery);
    // Only the disconnect loses a bound endpoint, after readiness and before the take.
    const spawn = f.options.spawn!;
    let disconnect: (() => void) | undefined;
    f.options.spawn = (...args) => {
      const child = spawn(...args);
      disconnect = () => child.kill?.();
      return child;
    };
    const off = server.onSTTPolishServerStatus(status => {
      if (scenario === "disconnected" && status.status === "ready" && f.children() === 1) disconnect?.();
    });
    try {
      const b = boot(f);
      await entered.promise;
      setRecordingState("transcribing");
      const take = finalizeTranscriptionResultForSurface("keep both", "dictation", settings);
      await drain();
      expect(f.takeDeadline()).toBeGreaterThan(performance.now());
      expect(anyModelInUse()).toBe(true);
      if (scenario === "critical") expect((await respondToMemoryPressure("critical")).polish).toBe("voice-busy");
      if (scenario === "stopped") await server.stopSTTPolishServerAndWait();
      caps.resolve(true);
      const [result] = await Promise.all([take, b.controller.settled()]);
      await drain();
      expect(result.text).toBe("Keep both.");
      expect(result.polished).toBe(false);
      if (scenario === "disconnected") {
        expect(recovery).toHaveBeenCalledTimes(1);
        expect(recovery.mock.calls[0]![1]).toEqual({ failureKind: "connection-refused" });
        expect([discoveries, f.children(), f.posts]).toEqual([2, 2, ["synthetic"]]);
      } else {
        expect([discoveries, f.children(), f.posts]).toEqual([1, 0, []]);
        expect(recovery).not.toHaveBeenCalled();
      }
    } finally { caps.resolve(true); off(); }
  },
);

test("the daemon wires polish to presence, and another owed step cannot repeat it", async () => {
  let warm = 0;
  const start = spyOn(server, "warmSTTPolishForPresence").mockResolvedValue(true);
  spies.push(start);
  const controller = new PresenceResidency({
    ...presenceDeps, readPressure: async () => 1, hidIdleSeconds: () => 0, busy: () => false, log: () => {},
    warm: async () => ++warm === 2,
  });
  startPresenceResidency(null, controller);
  await controller.settled();
  expect(start).toHaveBeenCalledTimes(1);
  controller.oweWarm();
  await controller.tick();
  await controller.tick();
  expect(warm).toBe(2);
  expect(start).toHaveBeenCalledTimes(1);
});

const admissionRows = () => {
  const ledger = updateGateFilePath() + ".admissions";
  return existsSync(ledger) ? readdirSync(ledger) : [];
};

test("w45 N1: the presence launch checks the update gate but holds no admission while it loads", async () => {
  const f = fixture();
  // One gate folder serves the whole test process: other suites may still hold rows in it.
  const before = new Set(admissionRows());
  const admissionsHeld = () => admissionRows().filter(row => !before.has(row)).length;
  const caps = Promise.withResolvers<boolean>();
  f.options.probeCacheCaps = () => caps.promise;
  const b = boot(f);
  await drain();
  expect(b.counts()).toEqual([1, 0]);
  expect(f.alive()).toBe(false); // still loading: binary checks before spawn
  expect(admissionsHeld()).toBe(0); // an update drain is not held up by it
  caps.resolve(true);
  f.gate.resolve();
  await b.controller.settled();
  expect(f.children()).toBe(1);
  expect(admissionsHeld()).toBe(0);
});

test.each(["opens", "stays closed while he leaves"])("w162: a start held by an update gate that %s", async end => {
  const f = fixture();
  let state = "COMMITTED", looks = 0;
  spies.push(spyOn(storage, "readInstallerGateState").mockImplementation((() => { looks++; return { kind: state }; }) as never));
  const b = boot(f);
  await Bun.sleep(250);
  expect(f.children()).toBe(0);
  expect(looks).toBeGreaterThan(1);
  if (end === "opens") {
    state = "OPEN";
    f.gate.resolve();
    await b.controller.settled();
    expect([f.children(), b.controller.isWarmOwed]).toEqual([1, false]);
  } else {
    b.setIdle(500);
    expect(await b.controller.tick()).toBe("parked");
    state = "OPEN";
    await b.controller.settled();
    expect(f.children()).toBe(0);
    looks = 0;
    await Bun.sleep(250);
    expect(looks).toBe(0);
  }
  expect(b.counts()[0]).toBe(1); // no second start, no waiting for a tick
});

test("w45 N4: a park while the start waits for the gate lock launches nothing", async () => {
  const f = fixture();
  const lock = Promise.withResolvers<void>();
  const real = admission.withFreshAsyncVoiceAdmission;
  // The contended lock path: the admission body runs only after a later turn.
  spies.push(spyOn(admission, "withFreshAsyncVoiceAdmission").mockImplementation(
    ((work, options) => lock.promise.then(() => real(work, options))) as typeof real));
  const b = boot(f);
  await drain();
  expect(b.counts()).toEqual([1, 0]);
  expect(server.sttPolishServerResident()).toBe(true);
  b.setIdle(500);
  expect(await b.controller.tick()).toBe("parked");
  lock.resolve();
  f.gate.resolve();
  await b.controller.settled();
  await drain();
  expect(f.children()).toBe(0);
  expect(f.posts).toEqual([]);
  expect(server.sttPolishServerResident()).toBe(false);
});
