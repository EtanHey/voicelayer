// 2.4.18 presence governs: while Etan is present, no request-idle timer unloads Whisper or the polish
// server. The saved idle_unload_seconds is shortened to stand in for "no requests for more than 600 s";
// only an explicit opt-in (saved unload_when_idle, or its env) arms the old timer.
import { useFakePolishProbe } from "./setup/fake-polish-probe";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { getStateDir } from "../paths";
import { __resetWhisperServerStateForTests, __setWhisperServerTestHooksForTests, ensureServer } from "../whisper-server";
import { resetSTTPolishServerManagerForTests, withSTTPolishServer } from "../stt-polish-server";

useFakePolishProbe();

const KEYS = ["VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS", "VOICELAYER_MODEL_UNLOAD_WHEN_IDLE", "VOICELAYER_MODEL_SETTINGS_PATH"] as const;
const saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]]));
const dir = join(getStateDir(), "presence-governs");
const settings = join(dir, "model-residency.json");

afterEach(() => {
  __resetWhisperServerStateForTests(null); __setWhisperServerTestHooksForTests({});
  resetSTTPolishServerManagerForTests();
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  rmSync(dir, { recursive: true, force: true });
});

function writeSettings(optedIn: boolean): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(settings, JSON.stringify({ version: 1, idle_unload_seconds: 0.03, ...(optedIn ? { unload_when_idle: true } : {}) }));
  delete process.env.VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS;
  delete process.env.VOICELAYER_MODEL_UNLOAD_WHEN_IDLE;
  process.env.VOICELAYER_MODEL_SETTINGS_PATH = settings;
}

async function whisperStopsAfterQuietSpell(port: number): Promise<number> {
  let alive = false, stops = 0;
  const exit = Promise.withResolvers<number>();
  __setWhisperServerTestHooksForTests({
    findServerBinary: () => "/fixture/whisper-server", findModel: () => "/fixture/model.bin",
    isServerHealthy: async () => alive, isPidAlive: () => alive, processStartTimeMs: () => Date.now() - 1000,
    findPortListenerPids: () => alive ? [55130] : [], postUnloadListeners: () => [], findExternalWhisperServerPids: () => [],
    reserveVoiceMaintenance: () => () => {}, startupTimeoutMs: 300, sleep: (ms: number) => Bun.sleep(Math.min(ms, 20)),
    spawn: () => { alive = true; return { pid: 55130, exited: exit.promise, exitCode: null,
      kill: () => { stops++; alive = false; exit.resolve(137); } }; },
  });
  await ensureServer(port);
  await Bun.sleep(250);
  return stops;
}

async function polishStopsAfterQuietSpell(): Promise<number> {
  let alive = false, stops = 0;
  const exit = Promise.withResolvers<number>();
  await withSTTPolishServer(async () => {}, {
    env: { QA_VOICE_STT_POLISH: "on", VOICELAYER_MODEL_SETTINGS_PATH: settings },
    findBinary: () => "/fixture/mlx_lm.server", isEndpointReady: async () => alive, isProcessAlive: () => alive,
    spawn: () => { alive = true; return { stdout: new Response("54321\n").body, pid: 457, exited: exit.promise,
      kill: () => { stops++; alive = false; exit.resolve(0); } }; },
    appendEvent: () => {}, log: () => {}, sleep: async () => {},
  });
  await Bun.sleep(250);
  return stops;
}

test("present: Whisper stays resident through a quiet spell with no idle opt-in", async () => {
  writeSettings(false);
  expect(await whisperStopsAfterQuietSpell(18911)).toBe(0);
});

test("opt-in: a saved unload_when_idle still lets Whisper's idle timer unload it", async () => {
  writeSettings(true);
  expect(await whisperStopsAfterQuietSpell(18912)).toBe(1);
});

test("present: the polish server stays resident through a quiet spell with no idle opt-in", async () => {
  writeSettings(false);
  expect(await polishStopsAfterQuietSpell()).toBe(0);
});

test("opt-in: a saved unload_when_idle still lets the polish idle timer stop it", async () => {
  writeSettings(true);
  expect(await polishStopsAfterQuietSpell()).toBe(1);
});
