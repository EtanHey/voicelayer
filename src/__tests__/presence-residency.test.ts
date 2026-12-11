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
    { unload: "unloaded", load: "loaded", activity: { activeWork: 0, idleS: null } };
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
  reply.activity = { activeWork: 0, idleS: 12.5 };
  await client.refreshActivity();
  expect(client.lastActivityMs).toBe(now - 12_500);
  now += 60_000;
  reply.activity = { activeWork: 1, idleS: 0 };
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
