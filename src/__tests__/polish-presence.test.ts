import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, readdirSync } from "fs";
import { updateGateFilePath } from "../paths";
import * as admission from "../update-gate-admission";
import * as storage from "../update-gate-storage";
import { sttTestPaths } from "./setup/stt-env";
import { cloneEngineClient } from "../clone-engine-client";
import { presenceDeps, startPresenceResidency, stopPresenceResidency } from "../presence-daemon";
import { PresenceResidency } from "../presence-residency";
import { lastModelUseMs } from "../model-residency";
import { setRecordingState } from "../recording-state";
import { warmPolishEndpointAtRecordingStart } from "../input";
import * as server from "../stt-polish-server";
import * as journal from "../control-layer-journal";
import { DEFAULT_POLISH_ENDPOINT, polishTranscriptionText, requestPolishWarmupOverHttp, warmPolishEndpoint } from "../stt-polish";

const env = { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on", VOICELAYER_STT_POLISH_TOKEN_COUNTS: "1" };
const spies: Array<{ mockRestore(): void }> = [];
const drain = () => new Promise<void>(resolve => setImmediate(resolve));
afterEach(() => {
  stopPresenceResidency();
  setRecordingState("idle");
  server.resetSTTPolishServerManagerForTests();
  server.setPolishRssProbeForTests(null);
  for (const spy of spies.splice(0).reverse()) spy.mockRestore();
});

// Only process and HTTP boundaries are fakes. Route every manager entry through the private fixture.
function fixture() {
  const gate = Promise.withResolvers<void>();
  const posts: string[] = [], order: string[] = [];
  const events: Array<Record<string, unknown>> = [];
  let children = 0, alive = false, failProbe = false;
  const response = () => Response.json({ choices: [{ message: { content: "Keep both." } }] });
  spies.push(spyOn(journal, "appendControlLayerEvent").mockImplementation((type, data) => {
    if (type === "transcription.polish.dispatch") events.push(data);
  }));
  spies.push(spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (_: unknown, init?: RequestInit) => {
    if (init?.method === "GET") return Response.json({ data: [] });
    const kind = JSON.parse(String(init?.body)).max_tokens === 1 ? "synthetic" : "take";
    posts.push(kind);
    if (kind === "take") order.push("take");
    if (posts.length === 1) {
      await gate.promise;
      if (failProbe) return Response.json({}, { status: 503 });
    }
    return response();
  }, { preconnect: globalThis.fetch.preconnect })));
  server.setPolishRssProbeForTests(async () => 2470);
  const options: server.EnsureSTTPolishServerOptions = {
    env, findBinary: () => "fixture", isEndpointReady: async () => alive,
    findPortOwnerPids: () => alive ? [12345678] : [],
    probeCacheCaps: async () => true, appendEvent: () => {}, log: () => {},
    spawn: () => {
      children++;
      alive = true;
      const exit = Promise.withResolvers<number>();
      return { pid: 12345678, exited: exit.promise, kill: () => { alive = false; exit.resolve(0); } };
    },
  };
  const use = server.withSTTPolishServer;
  spies.push(spyOn(server, "withSTTPolishServer").mockImplementation((work, params) => use(work, { ...options, ...params })));
  return {
    options, posts, events, order, gate, children: () => children, alive: () => alive,
    fail: () => { failProbe = true; },
    take: () => polishTranscriptionText({ rawText: "keep both", cleanedText: "keep both", env }),
    record: () => warmPolishEndpointAtRecordingStart({ env, appendEvent: (_, data) => order.push(String(data.status)) }),
  };
}

function boot(f: ReturnType<typeof fixture>, away = false) {
  let idle = away ? 500 : 0, recognizers = 0, starts = 0, clock = Date.now();
  // These cases are about polish. The real park also asks the shared clone client, which believes an engine
  // is resident when an earlier suite left a snapshot behind, and would then send it POST /unload.
  spies.push(spyOn(cloneEngineClient, "modelResident").mockReturnValue(false));
  const controller = new PresenceResidency({
    ...presenceDeps, hidIdleSeconds: () => idle, awaySeconds: () => 100, lastVoiceActivityMs: () => -Infinity, now: () => clock,
    cloneActivityUnknown: () => false, log: () => {},
    warm: async () => { recognizers++; return true; },
    warmPolish: async retry => { starts++; return server.warmSTTPolishForPresence({ ...f.options, presenceRetry: retry }); },
  });
  const started = startPresenceResidency(null, controller);
  expect(started.warmAtBoot).toBe(!away);
  return { controller, counts: () => [starts, recognizers], setIdle: (n: number) => { idle = n; }, advance: (ms: number) => { clock += ms; } };
}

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

test("an unreachable external owner stays owed without replacement, a failed launch ends the debt", async () => {
  const f = fixture();
  f.options.findPortOwnerPids = () => [93210];
  const b = boot(f);
  await b.controller.settled();
  expect(b.controller.isWarmOwed).toBe(true);
  expect(f.children()).toBe(0);
  f.options.findPortOwnerPids = () => [];
  f.options.spawn = () => { throw new Error("provider refused to launch"); };
  await b.controller.tick(); // the owner recheck backs off: not due yet
  expect(b.counts()).toEqual([1, 0]);
  b.advance(3_000);
  await b.controller.tick();
  await b.controller.settled();
  await b.controller.tick();
  expect(b.counts()).toEqual([2, 0]);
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
])("presence honors %p before checking an owner", async overrides => {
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

test("an in-flight initial owner check is shared, even if the take arrives before spawn", async () => {
  const f = fixture();
  const health = Promise.withResolvers<boolean>();
  let checks = 0;
  f.options.isEndpointReady = async () => {
    if (f.alive()) return true;
    checks++;
    return health.promise;
  };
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

test("the daemon wires polish to presence, and another owed step cannot repeat it", async () => {
  let warm = 0;
  const start = spyOn(server, "warmSTTPolishForPresence").mockResolvedValue(true);
  spies.push(start);
  const controller = new PresenceResidency({
    ...presenceDeps, hidIdleSeconds: () => 0, busy: () => false, log: () => {},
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

test("w45 N3: an unready foreign owner on 8080 is rechecked with backoff, then left alone until he returns", async () => {
  const f = fixture();
  f.options.findPortOwnerPids = () => [93210];
  let checks = 0, now = 1_000_000, idle = 0;
  f.options.isEndpointReady = async () => { checks++; return false; };
  const controller = new PresenceResidency({
    ...presenceDeps, hidIdleSeconds: () => idle, awaySeconds: () => 1800, now: () => now,
    lastVoiceActivityMs: () => -Infinity, busy: () => false, anyResident: () => false,
    cloneActivityUnknown: () => false, log: () => {}, warm: async () => true,
    warmPolish: () => server.warmSTTPolishForPresence(f.options),
  });
  controller.bootAway();
  await controller.settled();
  expect(checks).toBe(1);
  const delays: number[] = [];
  for (let i = 0; i < 40; i++) {
    const delay = controller.nextDelayMs();
    delays.push(delay);
    now += delay;
    await controller.tick();
    await controller.settled();
  }
  expect(checks).toBe(1 + 6);
  expect(delays.slice(0, 6)).toEqual([3_000, 6_000, 12_000, 24_000, 48_000, 60_000]);
  expect(controller.isWarmOwed).toBe(false);
  expect(controller.nextDelayMs()).toBe(60_000);
  expect(f.children()).toBe(0);
  // Away and back: a return tries again from the start.
  idle = 5_000;
  await controller.tick();
  idle = 0;
  expect(await controller.tick()).toBe("warming");
  await controller.settled();
  expect(checks).toBe(8);
  expect(controller.nextDelayMs()).toBe(3_000);
});

test.each(["presence alone", "lifted by a take"])("w45b B3: the owner watch presence started (%s)", async mode => {
  const f = fixture();
  let watchChecks = 0, inWatch = false;
  f.options.findPortOwnerPids = () => [70870];
  f.options.isProcessAlive = () => true;
  f.options.isEndpointReady = async () => { if (inWatch) watchChecks++; return false; };
  const timers: Array<() => Promise<void>> = [];
  const original = globalThis.setTimeout;
  spies.push(spyOn(globalThis, "setTimeout").mockImplementation(((callback: (...args: unknown[]) => unknown, ms?: number, ...rest: unknown[]) => {
    if (callback?.name === "check") { timers.push(callback as () => Promise<void>); return original(() => {}, 1e9).unref(); }
    return original(callback, ms, ...rest);
  }) as typeof original));
  const b = boot(f);
  await b.controller.settled();
  for (let i = 0; i < 6; i++) { b.advance(60_000); await b.controller.tick(); await b.controller.settled(); }
  expect(b.controller.isWarmOwed).toBe(false);
  expect(timers).toHaveLength(1); // one watch, first armed at the startup timeout
  if (mode === "lifted by a take") await server.ensureSTTPolishServer(f.options);
  inWatch = true;
  for (let runs = 0; timers.length && runs < 20; runs++) await timers.shift()!();
  if (mode === "presence alone") {
    expect(watchChecks).toBe(6); // the same bound as the retries
    expect(timers).toHaveLength(0);
  } else {
    expect(watchChecks).toBe(20); // a take's watch keeps its own unbounded behaviour
    expect(timers).toHaveLength(1);
  }
});

test("w45 finding 5: once presence's watch on an owner runs out, its later retries this return start no new one", async () => {
  const f = fixture();
  let healthChecks = 0;
  f.options.findPortOwnerPids = () => [70870];
  f.options.isProcessAlive = () => true;
  f.options.isEndpointReady = async () => { healthChecks++; return false; };
  const timers: Array<() => Promise<void>> = [];
  const original = globalThis.setTimeout;
  spies.push(spyOn(globalThis, "setTimeout").mockImplementation(((callback: (...args: unknown[]) => unknown, ms?: number, ...rest: unknown[]) => {
    if (callback?.name === "check") { timers.push(callback as () => Promise<void>); return original(() => {}, 1e9).unref(); }
    return original(callback, ms, ...rest);
  }) as typeof original));
  const b = boot(f);
  await b.controller.settled();
  expect(timers).toHaveLength(1);
  // Fast negative health: the watch spends its six checks before presence's own retries end.
  for (let runs = 0; timers.length && runs < 20; runs++) await timers.shift()!();
  expect(timers).toHaveLength(0);
  const before = healthChecks;
  for (let i = 0; i < 6; i++) { b.advance(60_000); await b.controller.tick(); await b.controller.settled(); }
  expect(healthChecks - before).toBe(6); // the retries still check health
  expect(timers).toHaveLength(0); // but arm no fresh watch
  expect(b.controller.isWarmOwed).toBe(false);
  // A fresh return may watch the owner again.
  await server.warmSTTPolishForPresence(f.options);
  expect(timers).toHaveLength(1);
});
