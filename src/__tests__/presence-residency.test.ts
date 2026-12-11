import { afterEach, expect, test } from "bun:test";
import { rmSync } from "fs";
import { join } from "path";
import { CloneEngineClient, fileCloneParkMarker } from "../clone-engine-client";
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

// --- clone engine (VoiceBar child) ---

function cloneHarness() {
  const sent: string[] = [];
  let reply: "accept" | "reject" | null = "accept";
  const client = new CloneEngineClient(command => {
    sent.push(command.action);
    if (reply) queueMicrotask(() => client.receive({ type: "ack", command: "clone_engine", id: command.id, outcome: reply }));
    return true;
  }, 50);
  const snapshot = (state: string, reason: string | null = null) =>
    client.receive({ type: "clone_engine", state, since: "2026-12-11T00:00:00Z", reason, pid: state === "stopped" ? null : 42, start_with_voicebar: true });
  return { client, sent, snapshot, setReply: (value: typeof reply) => { reply = value; } };
}

test("clone park sends VoiceBar's stop (no respawn) and a request after it starts the engine and waits", async () => {
  const { client, sent, snapshot } = cloneHarness();
  client.enable();
  snapshot("running");
  expect(client.resident()).toBe(true);
  expect(await client.park()).toBe("stopped");
  expect(sent).toEqual(["stop"]);
  snapshot("stopped", "user_stop");
  expect(client.parkedByPresence).toBe(true);

  let ready = false;
  const waiting = client.readyForRequest().then(() => { ready = true; });
  await Bun.sleep(5);
  expect(sent).toEqual(["stop", "start"]);
  snapshot("stopped", "user_stop"); // stale snapshot before VoiceBar launches
  snapshot("starting");
  await Bun.sleep(5);
  expect(ready).toBe(false);
  snapshot("running");
  await waiting;
  expect(ready).toBe(true);
});

test("a warm engine adds no await: readyForRequest is null unless a park or a load is pending", () => {
  // The 2.4.18 M4 push caught this: an unconditional await before fetch broke the same-tick cancellation contract.
  const client = new CloneEngineClient(() => true, 50, () => {});
  expect(client.readyForRequest()).toBeNull(); // not enabled
  client.enable(null);
  expect(client.readyForRequest()).toBeNull(); // no snapshot yet
  client.receive({ type: "clone_engine", state: "running" });
  expect(client.readyForRequest()).toBeNull(); // warm
  client.receive({ type: "clone_engine", state: "starting" });
  expect(client.readyForRequest()).not.toBeNull(); // loading: wait
});

test("a request during the return warm-up waits for the loading engine instead of failing over", async () => {
  const { client, snapshot } = cloneHarness();
  client.enable();
  snapshot("starting");
  let ready = false;
  const waiting = client.readyForRequest().then(() => { ready = true; });
  await Bun.sleep(5);
  expect(ready).toBe(false);
  snapshot("running");
  await waiting;
  expect(ready).toBe(true);
});

test("an engine the user stopped, or one VoiceBar adopted, is never started or stopped by presence", async () => {
  const { client, sent, snapshot } = cloneHarness();
  client.enable();
  snapshot("stopped", "user_stop");
  await client.readyForRequest();
  expect(sent).toEqual([]);
  snapshot("running", "adopted_existing");
  expect(client.resident()).toBe(false);
  expect(await client.park()).toBe("not-resident");
  expect(sent).toEqual([]);
});

test("a rejected stop leaves the engine unparked; a lost snapshot does not stall later requests", async () => {
  const { client, snapshot, setReply } = cloneHarness();
  client.enable();
  snapshot("running");
  setReply("reject");
  expect(await client.park()).toBe("reject");
  expect(client.parkedByPresence).toBe(false);
  snapshot("starting");
  const started = performance.now();
  await client.readyForRequest(undefined, 20);
  expect(performance.now() - started).toBeLessThan(1000);
});

test("a daemon-only restart remembers the engine it parked for the same VoiceBar", async () => {
  const path = join(process.env.VOICELAYER_STATE_DIR!, "clone-parked-test.json");
  try {
    const first = cloneHarness();
    first.client.enable(fileCloneParkMarker(path, 4242));
    first.snapshot("running");
    expect(await first.client.park()).toBe("stopped");
    const restarted = cloneHarness();
    restarted.client.enable(fileCloneParkMarker(path, 4242));
    expect(restarted.client.parkedByPresence).toBe(true);
    const newVoiceBar = cloneHarness();
    newVoiceBar.client.enable(fileCloneParkMarker(path, 5151));
    expect(newVoiceBar.client.parkedByPresence).toBe(false);
  } finally { rmSync(path, { force: true }); }
});

test("a process that never enabled presence keeps the legacy clone path (no waiting)", async () => {
  const { client, sent, snapshot } = cloneHarness();
  snapshot("starting");
  const started = performance.now();
  await client.readyForRequest(undefined, 5_000);
  expect(performance.now() - started).toBeLessThan(100);
  expect(sent).toEqual([]);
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
