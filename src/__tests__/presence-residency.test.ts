import { afterEach, expect, test } from "bun:test";
import { rmSync } from "fs";
import { join } from "path";
import { CloneEngineClient, cloneEngineClient, fileCloneParkMarker, type CloneActivity, type CloneEngineHttp, type CloneLoadResult, type CloneUnloadResult } from "../clone-engine-client";
import { presenceDeps } from "../presence-daemon";
import { DEFAULT_AWAY_SECONDS, beginModelUse, anyModelInUse, modelAwaySeconds, setModelAwaySeconds } from "../model-residency";
import { PresenceResidency, type PresenceDeps } from "../presence-residency";

const T = 1800;

/** A fake HID clock: `hid` seconds since the last keyboard/mouse event, `now` wall ms. */
function harness(overrides: Partial<PresenceDeps> = {}) {
  const state = { hid: 0, now: 10_000_000, lastVoice: -Infinity, busy: false, resident: true, parks: 0, warms: 0, parkResult: true, warmResult: true };
  const events: string[] = [];
  const deps: PresenceDeps = {
    hidIdleSeconds: () => state.hid,
    awaySeconds: () => T,
    now: () => state.now,
    lastVoiceActivityMs: () => state.lastVoice,
    busy: () => state.busy,
    anyResident: () => state.resident,
    park: async () => { state.parks++; state.resident = !state.parkResult; return state.parkResult; },
    warm: async () => { state.warms++; state.resident = true; return state.warmResult; },
    log: event => { events.push(event); },
    ...overrides,
  };
  const advance = (seconds: number) => { state.hid += seconds; state.now += seconds * 1000; };
  return { state, events, deps, presence: new PresenceResidency(deps), advance };
}

test("away threshold: unloads everything once keyboard, mouse and voice are idle for the threshold", async () => {
  const { state, presence, advance } = harness();
  advance(T);
  expect(await presence.tick()).toBe("parked");
  expect(state.parks).toBe(1);
  expect(presence.isParked).toBe(true);
  // Already parked: no further unload work while he stays away.
  advance(60);
  expect(await presence.tick()).toBe("parked");
  expect(state.parks).toBe(1);
});

test("below the threshold nothing unloads", async () => {
  const { state, presence, advance } = harness();
  advance(T - 1);
  expect(await presence.tick()).toBe("present");
  expect(state.parks).toBe(0);
  expect(presence.isParked).toBe(false);
});

test("voice use with no keyboard counts as present (pacing the room, answering an Ask)", async () => {
  const { state, presence, advance } = harness();
  advance(T + 600);
  state.lastVoice = state.now - 60_000; // an Ask a minute ago
  expect(await presence.tick()).toBe("voice-active");
  expect(state.parks).toBe(0);
});

test("first keyboard/mouse input after parking warms recognizer and clone without any request", async () => {
  const { state, presence, advance } = harness();
  advance(T);
  await presence.tick();
  expect(state.warms).toBe(0);
  state.hid = 0.4; // the input edge
  expect(await presence.tick()).toBe("warming");
  await presence.settled();
  expect(state.warms).toBe(1);
  expect(presence.isParked).toBe(false);
  // Present again: no second warm-up on later input.
  advance(5);
  expect(await presence.tick()).toBe("present");
  expect(state.warms).toBe(1);
});

test("a return warm-up refused mid-reply stays owed and is retried once nothing is busy", async () => {
  // Live M1 run, 2.4.18: a reply spoken the instant he returned made the recognizer step refuse (voice-busy);
  // nothing retried it, so Parakeet stayed unloaded while he was present and the next dictation paid the load.
  const { state, events, presence, advance } = harness();
  advance(T);
  expect(await presence.tick()).toBe("parked");
  state.hid = 0;
  state.warmResult = false; // the recognizer step was refused
  expect(await presence.tick()).toBe("warming");
  expect(presence.isWarmOwed).toBe(true);
  expect(presence.nextDelayMs()).toBe(3_000);
  state.busy = true; // the reply is still speaking: no retry under it
  advance(3);
  expect(await presence.tick()).toBe("present");
  expect(state.warms).toBe(1);
  state.busy = false;
  state.warmResult = true;
  advance(3);
  expect(await presence.tick()).toBe("warming");
  expect(state.warms).toBe(2);
  expect(events).toContain("presence_warm_retry");
  expect(presence.isWarmOwed).toBe(false);
  advance(3);
  expect(await presence.tick()).toBe("present");
  expect(state.warms).toBe(2);
});

test("a warm-up that throws is not retried in a loop (the next request loads on demand)", async () => {
  const { state, presence, advance } = harness({ warm: async () => { state.warms++; throw new Error("load failed"); } });
  advance(T);
  await presence.tick();
  state.hid = 0;
  expect(await presence.tick()).toBe("warming");
  advance(3);
  expect(await presence.tick()).toBe("present");
  expect(state.warms).toBe(1);
});

test("a daemon-only restart while the clone was parked owes a warm-up when he is present", async () => {
  const { state, presence } = harness();
  expect(presence.bootAway()).toBe(false);
  presence.oweWarm();
  expect(await presence.tick()).toBe("warming");
  expect(state.warms).toBe(1);
  expect(await presence.tick()).toBe("present");
});

test("boot while away: no boot warm-up; the first input warms instead", async () => {
  const { state, presence } = harness();
  state.hid = 6 * 3600; // a headless login: hours since the last input
  state.resident = false;
  expect(presence.bootAway()).toBe(true);
  expect(state.warms).toBe(0);
  expect(await presence.tick()).toBe("parked");
  state.hid = 1;
  expect(await presence.tick()).toBe("warming");
  await presence.settled();
  expect(state.warms).toBe(1);
});

test("boot while present keeps today's boot warm-up", () => {
  const { state, presence } = harness();
  state.hid = 30;
  expect(presence.bootAway()).toBe(false);
  expect(presence.isParked).toBe(false);
});

test("boot while away parks the clone shell VoiceBar launched before the daemon connected", async () => {
  const { state, presence } = harness();
  state.hid = 6 * 3600; state.resident = false;
  presence.bootAway();
  expect(await presence.tick()).toBe("parked"); // no clone snapshot yet
  state.resident = true; // VoiceBar reports the engine it launched
  expect(await presence.tick()).toBe("parked");
  expect(state.parks).toBe(1);
});

test("busy guard: never unloads mid-take, mid-Ask, mid-read or while a model request runs", async () => {
  const { state, presence, advance } = harness();
  advance(T + 10);
  state.busy = true;
  expect(await presence.tick()).toBe("busy");
  expect(state.parks).toBe(0);
  state.busy = false;
  expect(await presence.tick()).toBe("parked");
  expect(state.parks).toBe(1);
});

test("a refused park retries after a back-off and still owes a warm-up on return", async () => {
  const { state, presence, advance } = harness();
  state.parkResult = false;
  advance(T);
  expect(await presence.tick()).toBe("park-incomplete");
  advance(10);
  expect(await presence.tick()).toBe("backoff");
  advance(60);
  state.parkResult = true;
  expect(await presence.tick()).toBe("parked");
  expect(state.parks).toBe(2);
  state.hid = 0;
  expect(await presence.tick()).toBe("warming");
});

test("unreadable HID idle never unloads", async () => {
  const { state, presence } = harness({ hidIdleSeconds: () => null });
  expect(presence.bootAway()).toBe(false);
  expect(await presence.tick()).toBe("unknown");
  expect(state.parks).toBe(0);
});

test("poll cadence: fast while parked, otherwise just before the threshold", async () => {
  const { presence, advance } = harness();
  expect(presence.nextDelayMs()).toBe(60_000);
  advance(T - 10);
  expect(presence.nextDelayMs()).toBe(10_000);
  advance(10);
  await presence.tick();
  expect(presence.nextDelayMs()).toBe(3_000);
});

// --- clone engine (VoiceBar child on 8880) ---

function cloneHarness(now = () => 1_000_000) {
  const calls: string[] = [];
  const reply: { unload: CloneUnloadResult; load: CloneLoadResult; activity: CloneActivity | null } =
    { unload: "unloaded", load: "loaded", activity: { activeWork: 0, idleS: null, modelLoaded: true } };
  const http: CloneEngineHttp = {
    unload: async minIdleS => { calls.push(`unload:${minIdleS}`); return reply.unload; },
    load: async () => { calls.push("load"); return reply.load; },
    activity: async () => { calls.push("activity"); return reply.activity; },
  };
  const client = new CloneEngineClient(http, () => {}, now);
  const snapshot = (state: string, reason: string | null = null) =>
    client.receive({ type: "clone_engine", state, since: "2026-12-11T00:00:00Z", reason, pid: state === "stopped" ? null : 42, start_with_voicebar: true });
  return { client, calls, reply, snapshot };
}

test("presence park drops only the model: 8880 keeps its process, return loads it again", async () => {
  // 2026-12-11 M4 outage: the old park sent VoiceBar's clone_engine stop, nothing listened on 8880 and
  // SpokenLayer read-aloud lost Etan's voice. The park is now the engine's own /unload; no socket command.
  const { client, calls, snapshot } = cloneHarness();
  client.enable();
  snapshot("running");
  expect(await client.park(T)).toBe("unloaded");
  expect(calls).toEqual([`unload:${T}`]);
  expect(client.parkedByPresence).toBe(true);
  expect(client.resident()).toBe(true); // the process is still VoiceBar's running child
  expect(await client.unpark()).toBe("loaded");
  expect(calls).toEqual([`unload:${T}`, "load"]);
  expect(client.parkedByPresence).toBe(false);
  expect(await client.unpark()).toBe("not-parked");
});

test("an engine still working for any client (in flight, or within the away window) refuses and stays loaded", async () => {
  const { client, reply, snapshot } = cloneHarness();
  client.enable();
  snapshot("running");
  for (const refusal of ["busy", "recent", "unreachable", "error"] as const) {
    reply.unload = refusal;
    expect(await client.park(T)).toBe(refusal);
    expect(client.parkedByPresence).toBe(false);
  }
});

test("return: an unreachable engine stays owed; a load the engine answered with an error is not retried", async () => {
  const { client, reply, snapshot } = cloneHarness();
  client.enable();
  snapshot("running");
  await client.park(T);
  reply.load = "unreachable";
  expect(await client.unpark()).toBe("unreachable");
  expect(client.parkedByPresence).toBe(true);
  reply.load = "error";
  expect(await client.unpark()).toBe("error");
  expect(client.parkedByPresence).toBe(false);
});

test("an engine the user stopped, or one VoiceBar adopted, is never unloaded by presence", async () => {
  const { client, calls, snapshot } = cloneHarness();
  client.enable();
  snapshot("stopped", "user_stop");
  expect(await client.park(T)).toBe("not-resident");
  snapshot("running", "adopted_existing");
  expect(await client.park(T)).toBe("not-resident");
  expect(calls).toEqual([]);
});

test("a client synthesizing on 8880 (a read-aloud) is voice activity, read from the engine's /health", async () => {
  let now = 5_000_000;
  const { client, calls, reply, snapshot } = cloneHarness(() => now);
  await client.refreshActivity();
  expect(calls).toEqual([]); // a process that never enabled presence never polls
  client.enable();
  snapshot("stopped", "user_stop");
  await client.refreshActivity();
  expect(calls).toEqual([]); // nothing listening
  snapshot("running");
  await client.refreshActivity();
  expect(client.lastActivityMs).toBe(-Infinity); // never worked
  reply.activity = { activeWork: 0, idleS: 12.5, modelLoaded: true };
  await client.refreshActivity();
  expect(client.lastActivityMs).toBe(now - 12_500);
  now += 60_000;
  reply.activity = { activeWork: 1, idleS: 0, modelLoaded: true };
  await client.refreshActivity();
  expect(client.lastActivityMs).toBe(now);
  reply.activity = null; // unreachable or an older engine: keep what we knew
  await client.refreshActivity();
  expect(client.lastActivityMs).toBe(now);
});

test("a daemon-only restart remembers the model it dropped for the same VoiceBar", async () => {
  const path = join(process.env.VOICELAYER_STATE_DIR!, "clone-parked-test.json");
  try {
    const first = cloneHarness();
    first.client.enable(fileCloneParkMarker(path, 4242));
    first.snapshot("running");
    expect(await first.client.park(T)).toBe("unloaded");
    const restarted = cloneHarness();
    restarted.client.enable(fileCloneParkMarker(path, 4242));
    expect(restarted.client.parkedByPresence).toBe(true);
    const newVoiceBar = cloneHarness();
    newVoiceBar.client.enable(fileCloneParkMarker(path, 5151));
    expect(newVoiceBar.client.parkedByPresence).toBe(false);
  } finally { rmSync(path, { force: true }); }
});

test("voice use after parking (a read-aloud with no keyboard) is a return: warm, then park again once quiet", async () => {
  const { state, events, presence, advance } = harness();
  advance(T);
  expect(await presence.tick()).toBe("parked");
  advance(60);
  state.lastVoice = state.now; // a synthesis on 8880 while the keyboard stays idle
  expect(await presence.tick()).toBe("warming");
  await presence.settled();
  expect(presence.isParked).toBe(false);
  expect(events).toContain("presence_voice_return");
  expect(state.warms).toBe(1);
  advance(60);
  expect(await presence.tick()).toBe("voice-active"); // still listening: nothing unloads
  advance(T);
  expect(await presence.tick()).toBe("parked");
  expect(state.parks).toBe(2);
});

test("the daemon's voice clock includes the clone engine's last work for any client", () => {
  const recent = Date.now() + 60_000;
  (cloneEngineClient as unknown as { activityAt: number }).activityAt = recent;
  try { expect(presenceDeps.lastVoiceActivityMs()).toBeGreaterThanOrEqual(recent); }
  finally { (cloneEngineClient as unknown as { activityAt: number }).activityAt = -Infinity; }
});

// --- review r1 (#1070) ---

test("R1: a warm-up refused during a voice-only return is retried once the busy guard clears, keyboard still idle", async () => {
  const { state, events, presence, advance } = harness();
  advance(T);
  expect(await presence.tick()).toBe("parked");
  advance(60);
  state.lastVoice = state.now; // an Ask starts with the keyboard idle
  state.busy = true;
  state.warmResult = false; // the recognizer refuses while that Ask is busy
  expect(await presence.tick()).toBe("warming");
  await presence.settled();
  expect(presence.isWarmOwed).toBe(true);
  expect(await presence.tick()).toBe("voice-active"); // still busy: no retry yet
  expect(state.warms).toBe(1);
  state.busy = false; // the Ask finished; voice is still recent and HID still idle
  state.warmResult = true;
  advance(3);
  expect(await presence.tick()).toBe("warming");
  await presence.settled();
  expect(state.warms).toBe(2);
  expect(presence.isWarmOwed).toBe(false);
  expect(events.filter(event => event === "presence_warm_retry")).toHaveLength(1);
});

/** The real CloneEngineClient composed with the real controller, over a fake engine (review r1 R3). */
function composed() {
  let now = 10_000_000;
  let hid = 0;
  const engine = { loaded: true, activeWork: 0, lastWorkAt: -Infinity, unloads: 0, loads: 0, healthDown: false };
  const events: string[] = [];
  const http: CloneEngineHttp = {
    unload: async () => { engine.unloads++; engine.loaded = false; return "unloaded"; },
    load: async () => { engine.loads++; engine.loaded = true; return "loaded"; },
    activity: async () => engine.healthDown ? null : ({ activeWork: engine.activeWork, modelLoaded: engine.loaded,
      idleS: Number.isFinite(engine.lastWorkAt) ? (now - engine.lastWorkAt) / 1000 : null }),
  };
  const client = new CloneEngineClient(http, () => {}, () => now);
  client.enable();
  client.receive({ type: "clone_engine", state: "running", since: "s", reason: null, pid: 42, start_with_voicebar: true });
  const presence = new PresenceResidency({
    hidIdleSeconds: () => hid, awaySeconds: () => T, now: () => now,
    lastVoiceActivityMs: () => client.lastActivityMs, busy: () => false,
    anyResident: () => client.modelResident(),
    cloneActivityUnknown: () => client.activityUnknown(),
    park: async () => { const result = await client.park(T); return result === "unloaded" || result === "not-loaded"; },
    warm: async () => (await client.unpark()) !== "unreachable",
    log: event => { events.push(event); },
  });
  const tick = async () => { await client.refreshActivity(); const result = await presence.tick(); await presence.settled(); return result; };
  const advance = (seconds: number) => { hid += seconds; now += seconds * 1000; };
  return { engine, events, client, presence, tick, advance, setHid: (value: number) => { hid = value; }, now: () => now };
}

test("R3: a complete clone park is not repeated every poll; a reloaded engine is parked again", async () => {
  const { engine, events, tick, advance } = composed();
  advance(T);
  for (let i = 0; i < 4; i++) { expect(await tick()).toBe("parked"); advance(3); }
  expect(engine.unloads).toBe(1);
  expect(events.filter(event => event === "presence_away")).toHaveLength(1);
  // VoiceBar relaunched the engine (a crash) and it loaded eagerly: noticed on the next /health, parked again.
  engine.loaded = true;
  expect(await tick()).toBe("parked");
  expect(engine.unloads).toBe(2);
});

test("R3: another client loading the parked model is a voice return, then a park once it goes quiet", async () => {
  const { engine, events, tick, advance, now } = composed();
  advance(T);
  expect(await tick()).toBe("parked");
  advance(60);
  engine.loaded = true; engine.lastWorkAt = now(); // SpokenLayer synthesized on 8880 (loaded on demand)
  expect(await tick()).toBe("warming");
  expect(events).toContain("presence_voice_return");
  advance(T);
  expect(await tick()).toBe("parked");
  expect(engine.unloads).toBe(2);
});

test("R2: an engine that started lazily while away is never unloaded, and the first input loads it", async () => {
  const { engine, tick, advance, setHid, presence } = composed();
  engine.loaded = false; // the engine itself started lazy: the login had no input
  advance(T);
  for (let i = 0; i < 3; i++) { expect(await tick()).toBe("parked"); advance(3); }
  expect(engine.unloads).toBe(0);
  expect(presence.isParked).toBe(true);
  setHid(0); // first keyboard input
  expect(await tick()).toBe("warming");
  expect(engine.loads).toBe(1);
  expect(engine.loaded).toBe(true);
});

test("a lazily started engine is loaded on return though presence never parked it; no snapshot stays owed", async () => {
  const path = join(process.env.VOICELAYER_STATE_DIR!, "clone-parked-owed.json");
  try {
    const first = cloneHarness();
    first.client.enable(fileCloneParkMarker(path, 7));
    first.snapshot("running");
    await first.client.park(T);
    const restarted = cloneHarness(); // a daemon-only restart before VoiceBar has re-sent its snapshot
    restarted.client.enable(fileCloneParkMarker(path, 7));
    expect(await restarted.client.unpark()).toBe("unreachable");
    expect(restarted.calls).toEqual([]);
    expect(restarted.client.parkedByPresence).toBe(true);
  } finally { rmSync(path, { force: true }); }
  const lazy = cloneHarness();
  lazy.client.enable();
  lazy.snapshot("running");
  lazy.reply.activity = { activeWork: 0, idleS: null, modelLoaded: false };
  await lazy.client.refreshActivity();
  expect(lazy.client.modelResident()).toBe(false);
  expect(await lazy.client.unpark()).toBe("loaded");
  expect(lazy.client.modelResident()).toBe(true);
  expect(lazy.calls).toEqual(["activity", "load"]);
});

// --- CodeRabbit on #1070 ---

test("voice use while the park itself ran is a return on the next tick, not swallowed", async () => {
  // A read-aloud on 8880 finishes while the recognizer unloads (the clone answers "recent"): the return boundary
  // is the park's start, so that synthesis still warms everything on the next tick.
  const { state, events, deps, advance } = harness();
  const presence = new PresenceResidency({ ...deps, park: async () => {
    state.parks++; state.now += 2_000; state.lastVoice = state.now - 1_000; state.resident = true; return false;
  } });
  advance(T);
  expect(await presence.tick()).toBe("park-incomplete");
  advance(3);
  expect(await presence.tick()).toBe("warming");
  expect(events).toContain("presence_voice_return");
  await presence.settled();
  expect(state.warms).toBe(1);
  expect(presence.isParked).toBe(false);
});

test("voice use after a park is a return even while keyboard/mouse idle is unreadable", async () => {
  let hid: number | null = 0;
  const { state, events, deps, advance } = harness();
  const presence = new PresenceResidency({ ...deps, hidIdleSeconds: () => (hid === null ? null : state.hid) });
  advance(T);
  expect(await presence.tick()).toBe("parked");
  hid = null; // ioreg stops answering
  advance(60);
  expect(await presence.tick()).toBe("unknown"); // nothing proves he is here yet; nothing unloads either
  state.lastVoice = state.now; // an Ask, keyboard untouched
  expect(await presence.tick()).toBe("warming");
  await presence.settled();
  expect(state.warms).toBe(1);
  expect(events).toContain("presence_voice_return");
  expect(state.parks).toBe(1);
});

test("a lazily started engine that is still starting keeps the return warm-up owed until /health reports it", async () => {
  const { client, calls, reply, snapshot } = cloneHarness();
  client.enable();
  snapshot("starting"); // VoiceBar relaunched the engine while he was away; it starts lazy
  let owed = 0;
  const presence = new PresenceResidency({
    hidIdleSeconds: () => 0, awaySeconds: () => T, now: () => 1_000_000, lastVoiceActivityMs: () => -Infinity,
    busy: () => false, anyResident: () => client.modelResident(), park: async () => true, log: () => {},
    warm: async () => { owed++; return (await client.unpark()) !== "unreachable"; },
  });
  presence.oweWarm();
  expect(await presence.tick()).toBe("warming");
  await presence.settled();
  expect(presence.isWarmOwed).toBe(true); // residency unknown while starting: not cleared
  expect(calls).toEqual([]);
  snapshot("running");
  reply.activity = { activeWork: 0, idleS: null, modelLoaded: false }; // it did start lazy
  await client.refreshActivity();
  expect(await presence.tick()).toBe("warming");
  await presence.settled();
  expect(calls).toEqual(["activity", "load"]);
  expect(presence.isWarmOwed).toBe(false);
  expect(owed).toBe(2);
});

// --- 2.4.19 hardening (2.4.18 release review, should-fix findings 3, 5, 6) ---

test("F3: a failed /health read of our running engine defers the park until a fresh sample", async () => {
  // A direct 8880 client (a read-aloud) starts after a long quiet spell, and this tick's /health read
  // times out. The old activity time says idle, so the park used to unload the recognizer and polish
  // before the engine could answer busy. Unknown activity from a live engine of ours is not idleness.
  const { engine, events, tick, advance, presence } = composed();
  advance(T);
  engine.healthDown = true;
  engine.activeWork = 1;
  expect(await tick()).toBe("deferred");
  advance(3);
  expect(await tick()).toBe("deferred");
  expect(engine.unloads).toBe(0);
  expect(events).not.toContain("presence_away");
  expect(events.filter(event => event === "presence_park_deferred")).toHaveLength(1); // once per streak
  expect(presence.isParked).toBe(false);
  engine.healthDown = false; // the fresh sample shows the read in flight: he is listening
  expect(await tick()).toBe("voice-active");
  engine.activeWork = 0;
  engine.lastWorkAt = Number.NEGATIVE_INFINITY;
  advance(T); // the read finished long ago; a fresh sample says idle
  expect(await tick()).toBe("parked");
  expect(engine.unloads).toBe(1);
});

test("F3: unknown activity is only ours to defer on: adopted, stopped and never-read engines park as before", async () => {
  const { client, reply, snapshot } = cloneHarness();
  client.enable();
  snapshot("running");
  expect(client.activityUnknown()).toBe(false); // nothing read yet: the first tick refreshes before deciding
  reply.activity = null;
  await client.refreshActivity();
  expect(client.activityUnknown()).toBe(true);
  snapshot("running", "adopted_existing"); // not ours to unload, so not ours to defer on
  expect(client.activityUnknown()).toBe(false);
  snapshot("stopped", "user_stop");
  expect(client.activityUnknown()).toBe(false);
  snapshot("failed", "health_unavailable"); // VoiceBar missed one probe; the child is still alive
  expect(client.activityUnknown()).toBe(true);
  snapshot("running");
  reply.activity = { activeWork: 0, idleS: 5_000, modelLoaded: true };
  await client.refreshActivity();
  expect(client.activityUnknown()).toBe(false);
});

test("F5: with keyboard/mouse idle unreadable, an owed warm-up is retried on recent voice once busy clears", async () => {
  let readable = true;
  const { state, events, deps, advance } = harness();
  const presence = new PresenceResidency({ ...deps, hidIdleSeconds: () => (readable ? state.hid : null) });
  advance(T);
  expect(await presence.tick()).toBe("parked");
  readable = false; // ioreg stops answering
  advance(60);
  state.lastVoice = state.now; // an Ask, keyboard untouched
  state.busy = true;
  state.warmResult = false; // the recognizer refuses while that Ask is speaking
  expect(await presence.tick()).toBe("warming");
  await presence.settled();
  expect(presence.isWarmOwed).toBe(true);
  expect(await presence.tick()).toBe("unknown"); // still busy: no retry yet
  expect(state.warms).toBe(1);
  state.busy = false; // the Ask ended; voice is recent, HID still unreadable
  state.warmResult = true;
  advance(3);
  expect(await presence.tick()).toBe("warming");
  await presence.settled();
  expect(state.warms).toBe(2);
  expect(presence.isWarmOwed).toBe(false);
  expect(events.filter(event => event === "presence_warm_retry")).toHaveLength(1);
  advance(T); // voice no longer recent and HID still unreadable: nothing more, nothing unloads
  expect(await presence.tick()).toBe("unknown");
  expect(state.warms).toBe(2);
  expect(state.parks).toBe(1);
});

test("F6: a transient VoiceBar health miss on our live child keeps the return warm-up owed", async () => {
  const { client, calls, snapshot } = cloneHarness();
  client.enable();
  snapshot("running");
  expect(await client.park(T)).toBe("unloaded");
  snapshot("failed", "health_unavailable"); // one failed probe; pid still present, another probe scheduled
  expect(await client.unpark()).toBe("unreachable");
  expect(client.parkedByPresence).toBe(true);
  expect(calls).toEqual([`unload:${T}`]);
  snapshot("running"); // the next probe answered
  expect(await client.unpark()).toBe("loaded");
  expect(client.parkedByPresence).toBe(false);
  expect(calls).toEqual([`unload:${T}`, "load"]);
});

test("F6: an explicit stop, a failure with no live child, or adoption still ends the owed warm-up", async () => {
  for (const [state, reason] of [["stopped", "user_stop"], ["running", "adopted_existing"]] as const) {
    const { client, calls, snapshot } = cloneHarness();
    client.enable();
    snapshot("running");
    await client.park(T);
    snapshot(state, reason);
    expect(await client.unpark()).toBe("not-parked");
    expect(client.parkedByPresence).toBe(false);
    expect(calls).toEqual([`unload:${T}`]);
  }
  const { client, calls, snapshot } = cloneHarness();
  client.enable();
  snapshot("running");
  await client.park(T);
  client.receive({ type: "clone_engine", state: "failed", since: "s", reason: "port_occupied", pid: null, start_with_voicebar: true });
  expect(await client.unpark()).toBe("not-parked");
  expect(client.parkedByPresence).toBe(false);
  expect(calls).toEqual([`unload:${T}`]);
});

// --- settings ---

const settings = join(process.env.VOICELAYER_STATE_DIR!, "away-test.json");
afterEach(() => rmSync(settings, { force: true }));

test("away threshold setting: env > file > 30 minutes; invalid values use the default", () => {
  const env = { ...process.env, VOICELAYER_MODEL_SETTINGS_PATH: settings, VOICELAYER_MODEL_AWAY_UNLOAD_SECONDS: undefined };
  expect(DEFAULT_AWAY_SECONDS).toBe(1800);
  expect(modelAwaySeconds(env)).toBe(1800);
  setModelAwaySeconds(2700, env);
  expect(modelAwaySeconds(env)).toBe(2700);
  expect(modelAwaySeconds({ ...env, VOICELAYER_MODEL_AWAY_UNLOAD_SECONDS: "45" })).toBe(45);
  expect(modelAwaySeconds({ ...env, VOICELAYER_MODEL_AWAY_UNLOAD_SECONDS: "soon" })).toBe(1800);
  expect(() => setModelAwaySeconds(0, env)).toThrow();
});

test("model requests count as voice use and hold the busy guard", () => {
  expect(anyModelInUse()).toBe(false);
  const end = beginModelUse();
  expect(anyModelInUse()).toBe(true);
  end(); end();
  expect(anyModelInUse()).toBe(false);
});

test("on-demand return clears a restored park even before VoiceBar reconnects", async () => {
  const { client, calls } = cloneHarness();
  const saved: boolean[] = [];
  client.enable({ load: () => true, save: value => { saved.push(value); } });
  expect(await client.unpark(false)).toBe("not-parked");
  expect(client.parkedByPresence).toBe(false);
  expect(saved).toEqual([false]);
  expect(calls).toEqual([]);
});
