/** Daemon wiring for presence residency (src/presence-residency.ts): real models, real HID clock. */
import { cloneEngineClient, fileCloneParkMarker } from "./clone-engine-client";
import { anyModelInUse, lastModelUseMs, modelAwaySeconds } from "./model-residency";
import { residencyBusy } from "./model-residency-busy";
import { parakeetServer } from "./parakeet-server";
import { cloneParkMarkerPath, PresenceResidency, readHidIdleSeconds, readHidIdleSecondsAsync, type PresenceDeps } from "./presence-residency";
import { runRecognizerBootWarmup } from "./recognizer-boot-warmup";
import { setRecognizerResidency, warmSelectedRecognizer } from "./recognizer-controller";
import { releaseSTTPolishServerForMemoryPressure, sttPolishServerResident } from "./stt-polish-server";
import { whisperServerLaunchRecord } from "./whisper-server";

let lastBusyAt = -Infinity;
const log = (event: string, fields: Record<string, unknown> = {}) =>
  console.error("[voicelayer] " + JSON.stringify({ event, ...fields, at: new Date().toISOString() }));

function busy(): boolean {
  const value = residencyBusy() || anyModelInUse();
  if (value) lastBusyAt = Date.now();
  return value;
}

async function park(): Promise<boolean> {
  const steps: Record<string, string> = {};
  let complete = true;
  const record = (name: string, ok: boolean, detail: string) => { steps[name] = detail; if (!ok) complete = false; };
  if (parakeetServer.pid !== null) {
    const result = await setRecognizerResidency("parakeet", "unload");
    record("parakeet", result.outcome === "accept", result.outcome + (result.reason ? `:${result.reason}` : ""));
  }
  if (whisperServerLaunchRecord()) {
    const result = await setRecognizerResidency("whisper", "unload");
    record("whisper", result.outcome === "accept", result.outcome + (result.reason ? `:${result.reason}` : ""));
  }
  if (sttPolishServerResident()) {
    const result = await releaseSTTPolishServerForMemoryPressure();
    record("polish", result.released, result.released ? "released" : result.reason);
  }
  if (cloneEngineClient.resident()) {
    // Recheck: a read or Ask may have started while the recognizer unloaded.
    if (busy()) record("clone", false, "voice-busy");
    else { const result = await cloneEngineClient.park(); record("clone", result === "stopped", result); }
  }
  log("presence_parked", { complete, steps });
  return complete;
}

async function warm(): Promise<void> {
  const [clone] = await Promise.all([
    cloneEngineClient.unpark(),
    runRecognizerBootWarmup(warmSelectedRecognizer, { maxWaitMs: 30_000 }),
  ]);
  log("presence_warm_started", { clone });
}

// The loop refreshes this with an async `ioreg` before each tick, so the daemon's event loop never waits on it.
// Between reads, idle time grows with the clock until an input resets it (the next read sees that).
let hidReading: { seconds: number; at: number } | null = null;
function cachedHidIdleSeconds(): number | null {
  if (!hidReading) {
    const seconds = readHidIdleSeconds(); // boot only: one synchronous read before the warm-up decision
    if (seconds === null) return null;
    hidReading = { seconds, at: Date.now() };
  }
  return hidReading.seconds + (Date.now() - hidReading.at) / 1000;
}
async function refreshHidIdle(): Promise<void> {
  const seconds = await readHidIdleSecondsAsync();
  hidReading = seconds === null ? null : { seconds, at: Date.now() };
}

export const presenceDeps: PresenceDeps = {
  hidIdleSeconds: cachedHidIdleSeconds,
  awaySeconds: () => modelAwaySeconds(),
  now: () => Date.now(),
  lastVoiceActivityMs: () => Math.max(lastModelUseMs(), lastBusyAt),
  busy,
  anyResident: () => parakeetServer.pid !== null || whisperServerLaunchRecord() !== null ||
    sttPolishServerResident() || cloneEngineClient.resident(),
  park, warm, log,
};

let timer: ReturnType<typeof setTimeout> | null = null;
let loopGeneration = 0;

let defaultController: PresenceResidency | null = null;
/** Start presence residency. `warmAtBoot` is false when the daemon booted away (the caller skips its boot warm-up). */
export function startPresenceResidency(voicebarPid: number | null, controller = (defaultController ??= new PresenceResidency(presenceDeps))): { warmAtBoot: boolean; controller: PresenceResidency } {
  stopPresenceResidency(); // one loop per daemon
  const generation = loopGeneration;
  cloneEngineClient.enable(fileCloneParkMarker(cloneParkMarkerPath(), voicebarPid));
  const away = controller.bootAway();
  const loop = (delay: number) => {
    if (generation !== loopGeneration) return;
    timer = setTimeout(async () => {
      try {
        if (controller === defaultController) await refreshHidIdle();
        await controller.tick();
        // He is here but the clone engine is still parked: a daemon-only restart while parked, or a `start`
        // that could not reach VoiceBar during the return warm-up. Retry once VoiceBar has reported the engine.
        if (!controller.isParked && cloneEngineClient.parkedByPresence && cloneEngineClient.state !== null) {
          log("presence_clone_unpark_retry", { result: await cloneEngineClient.unpark() });
        }
      } catch (error) { log("presence_tick_failed", { reason: error instanceof Error ? error.message : "unknown" }); }
      loop(controller.nextDelayMs());
    }, delay);
    timer.unref?.();
  };
  // Boot while away: the clone shell VoiceBar just launched is parked on the first tick.
  loop(away ? 1_000 : controller.nextDelayMs());
  return { warmAtBoot: !away, controller };
}

export function stopPresenceResidency(): void {
  loopGeneration++;
  if (timer) clearTimeout(timer);
  timer = null;
}
