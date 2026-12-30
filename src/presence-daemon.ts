/** Daemon wiring for presence residency (src/presence-residency.ts): real models, real HID clock. */
import { execFile } from "node:child_process";
import { cloneEngineClient, fileCloneParkMarker } from "./clone-engine-client";
import { anyModelInUse, asPresenceMaintenance, cloneKeepWarm, lastModelUseMs, modelAwaySeconds } from "./model-residency";
import { residencyBusy } from "./model-residency-busy";
import { parakeetServer } from "./parakeet-server";
import { cloneParkMarkerPath, PresenceResidency, readHidIdleSeconds, readHidIdleSecondsAsync, type PresenceDeps } from "./presence-residency";
import { runRecognizerBootWarmup } from "./recognizer-boot-warmup";
import { setRecognizerResidency, warmSelectedRecognizer } from "./recognizer-controller";
import { setPreviewPresence } from "./preview-pressure";
import { releaseSTTPolishServerForMemoryPressure, sttPolishServerResident, warmSTTPolishForPresence } from "./stt-polish-server";
import { whisperServerLaunchRecord } from "./whisper-server";

let lastBusyAt = -Infinity;
const log = (event: string, fields: Record<string, unknown> = {}) =>
  console.error("[voicelayer] " + JSON.stringify({ event, ...fields, at: new Date().toISOString() }));

function busy(): boolean {
  const voiceBusy = residencyBusy();
  // Model use tracks its own activity. Presence maintenance can hold the
  // model busy without recording user activity.
  if (voiceBusy) lastBusyAt = Date.now();
  return voiceBusy || anyModelInUse();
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
  if (cloneEngineClient.modelResident()) {
    // Recheck: a read or Ask may have started while the recognizer unloaded. The engine itself refuses
    // while any client's synthesis is in flight or newer than the away threshold (a read-aloud on 8880).
    // It drops only the model: the process and its 8880 listener stay up for every other client.
    if (busy()) record("clone", false, "voice-busy");
    else {
      const result = await cloneEngineClient.park(modelAwaySeconds());
      record("clone", result === "unloaded" || result === "not-loaded", result);
    }
  }
  log("presence_parked", { complete, steps });
  return complete;
}

/** Which warm-up steps are still owed. A return owes both; a retry reruns only what is still owed, so an
 * unreachable clone never restarts a recognizer that already loaded or failed while loading. */
const warmPending = { clone: true, recognizer: true };

async function warm(retry = false, underPressure?: () => Promise<boolean>): Promise<boolean> {
  const generation = loopGeneration;
  if (!retry) { warmPending.clone = true; warmPending.recognizer = true; }
  // Maintenance, not voice use: a retry loop must never keep him "present" by itself.
  return asPresenceMaintenance(async () => {
    // Admission refusals never reach warmSelectedRecognizer, so the step counts as done only when it ran and was not refused.
    // A provider that started loading and failed is terminal, not a refusal: retrying every 3 s would start another
    // process each time. The next request, or an explicit Load, tries again.
    let recognizer: string = warmPending.recognizer ? "not-run" : "done";
    let loadFailed = false;
    const recognizing = warmPending.recognizer ? runRecognizerBootWarmup(async () => {
      const result = await warmSelectedRecognizer();
      recognizer = result ? result.outcome + (result.reason ? `:${result.reason}` : "") : "no-assets";
      loadFailed = !!result && result.outcome === "reject" && "load_failed" in result && result.load_failed === true;
      return result;
    }, { maxWaitMs: 30_000 }) : undefined;
    const warmClone = async () => {
      if (!warmPending.clone) return "done";
      let keepWarm = cloneKeepWarm();
      if (keepWarm && recognizing && underPressure) {
        // The 30 s bound is for admission. Under pressure wait for the admitted
        // load (including failure cleanup), or for admission to finish without one.
        if (await underPressure()) await recognizing;
        if (generation !== loopGeneration) return "cancelled";
        keepWarm = cloneKeepWarm(); // The user may have opted out during the wait.
      }
      return cloneEngineClient.unpark(keepWarm);
    };
    const [clone] = await Promise.all([warmClone(), recognizing]);
    if (generation !== loopGeneration) return false;
    // A load the engine answered with an error, or one that timed out (its worker keeps loading; a retry would only queue
    // another load behind it), is not retried: the next request loads on demand. Only an unreachable engine stays owed.
    warmPending.clone = clone === "unreachable";
    warmPending.recognizer = !(recognizer === "done" || recognizer === "no-assets" || loadFailed || !/^(reject|not-run)/.test(recognizer));
    const complete = !warmPending.clone && !warmPending.recognizer;
    log("presence_warm_started", { clone, recognizer, complete, retry, ...(loadFailed ? { recognizer_load_failed: true } : {}) });
    return complete;
  });
}

// The loop refreshes this with an async `ioreg` before each tick, so the daemon's event loop never waits on it.
// Between reads, idle time grows with the clock until an input resets it (the next read sees that).
// null = never read: boot takes one bounded synchronous read for the warm-up decision. After that a failed read
// is "unreadable" until the next async refresh, never a synchronous retry that a stuck ioreg could hold.
let hidReading: { seconds: number; at: number } | "unreadable" | null = null;
function cachedHidIdleSeconds(): number | null {
  if (hidReading === null) {
    const seconds = readHidIdleSeconds();
    hidReading = seconds === null ? "unreadable" : { seconds, at: Date.now() };
  }
  if (hidReading === "unreadable") return null;
  return hidReading.seconds + (Date.now() - hidReading.at) / 1000;
}
async function refreshHidIdle(): Promise<void> {
  const seconds = await readHidIdleSecondsAsync();
  hidReading = seconds === null ? "unreadable" : { seconds, at: Date.now() };
}

/** One bounded pressure read shared by due background starts. Missing or malformed readings fail open. */
function readPressure(): Promise<number | null> {
  return new Promise(resolve => {
    execFile("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"],
      { timeout: 250, killSignal: "SIGKILL", encoding: "utf8", env: process.env },
      (error, stdout) => resolve(!error && /^\d+$/.test(stdout.trim()) ? Number(stdout) : null));
  });
}

export const presenceDeps: PresenceDeps = {
  readPressure,
  hidIdleSeconds: cachedHidIdleSeconds,
  awaySeconds: () => modelAwaySeconds(),
  now: () => Date.now(),
  // A client synthesizing on 8880 directly (SpokenLayer read-aloud) is someone listening, too.
  lastVoiceActivityMs: () => Math.max(lastModelUseMs(), lastBusyAt, cloneEngineClient.lastActivityMs),
  busy,
  anyResident: () => parakeetServer.pid !== null || whisperServerLaunchRecord() !== null ||
    sttPolishServerResident() || cloneEngineClient.modelResident(),
  cloneActivityUnknown: () => cloneEngineClient.activityUnknown(),
  park, warm, warmPolish: (pressure) => warmSTTPolishForPresence({ pressure }), log,
};

let timer: ReturnType<typeof setTimeout> | null = null;
let loopGeneration = 0;

let defaultController: PresenceResidency | null = null;
let activeController: PresenceResidency | null = null;
export function notePresencePressure(level: "warning" | "critical") {
  return activeController?.notePressure(level);
}
/** Start presence residency. `warmAtBoot` is false when the daemon booted away (the caller skips its boot warm-up). */
export function startPresenceResidency(voicebarPid: number | null, controller = (defaultController ??= new PresenceResidency(presenceDeps))): { warmAtBoot: boolean; controller: PresenceResidency } {
  stopPresenceResidency(); // one loop per daemon
  activeController = controller;
  setPreviewPresence(controller);
  const generation = loopGeneration;
  cloneEngineClient.enable(fileCloneParkMarker(cloneParkMarkerPath(), voicebarPid));
  const away = controller.bootAway();
  // A daemon-only restart while the clone engine was parked, and he is here: warm it on the first tick.
  if (!away && cloneEngineClient.parkedByPresence) controller.oweWarm();
  const loop = (delay: number) => {
    if (generation !== loopGeneration) return;
    timer = setTimeout(async () => {
      try {
        if (controller === defaultController) { await refreshHidIdle(); await cloneEngineClient.refreshActivity(); }
        // Stopped while those reads were awaited (daemon shutdown): no tick, so no late clone /load or park.
        if (generation !== loopGeneration) return;
        await controller.tick();
      } catch (error) { log("presence_tick_failed", { reason: error instanceof Error ? error.message : "unknown" }); }
      loop(controller.nextDelayMs());
    }, delay);
    timer.unref?.();
  };
  // Boot while away: the model in the clone engine VoiceBar just launched is dropped on the first tick.
  loop(away ? 1_000 : controller.nextDelayMs());
  return { warmAtBoot: !away, controller };
}

export function stopPresenceResidency(): void {
  activeController = null;
  setPreviewPresence(null);
  loopGeneration++;
  if (timer) clearTimeout(timer);
  timer = null;
}
