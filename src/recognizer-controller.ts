import { getRecordingState } from "./input";
import { residencyBusy } from "./model-residency-busy";
import { parakeetServer } from "./parakeet-server";
import { migrateLegacyParakeetRuntime } from "./parakeet-runtime";
import { ensureServer, unloadOwnedServer, whisperServerLaunchRecord, probeWhisperServerListeners, onWhisperModelStateChange } from "./whisper-server";
import { resetBackendCache } from "./stt";
import { whisperLifecycleGate } from "./whisper-lifecycle-gate";
import { mkdirSync } from "fs";
import { join } from "path";
import { randomUUID } from "crypto";
import { getStateDir, safeWriteFileSync } from "./paths";
import { assertRecognizerNotDownloading, beginRecognizerTransition, beginRecognizerMaintenance, finishRecognizerTransition, configureRecognizerBusyProbe, noteRecognizerEffective,
  noteRecognizerEngine, persistRecognizer, readRecognizerStatus, recheckRecognizerBusy, recognizerRecovery, setRecognizerRecovery,
  assertRecognizerCleanupConfirmed, confirmRecognizerCleanup, markRecognizerCleanupUnconfirmed, assertRecognizerOwnerOpen, recognizerOwnerClosed, type Recognizer, type RecognizerStatus } from "./recognizer-state";
configureRecognizerBusyProbe(() => getRecordingState() === "recording" ? "capture-active" : residencyBusy() ? "voice-busy" : whisperLifecycleGate.isInUse || whisperLifecycleGate.isUnloading ? "transition-active" : null);
onWhisperModelStateChange((event) => {
  const record = whisperServerLaunchRecord();
  if (event?.reason === "unexpected-exit") {
    noteRecognizerEngine("whisper", { phase: "error", available: false, error: "whisper-unexpected-exit" });
    return;
  }
  noteRecognizerEngine("whisper", { phase: record ? "ready" : "sleeping", ...(record ? { available: true, error: null } : {}) });
});
export interface RecognizerTransitionDeps {
  assetsPresent?(engine: Recognizer): boolean;
  stopP(): Promise<unknown>; stopW(): Promise<unknown>; startP(): Promise<unknown>; startW(): Promise<unknown>; reset(): void;
}
const defaults: RecognizerTransitionDeps = {
  stopP: () => parakeetServer.unload(),
  stopW: async () => {
    if (!whisperServerLaunchRecord()) {
      const port = Number.parseInt(process.env.QA_VOICE_WHISPER_SERVER_PORT ?? "", 10) || 8178;
      const listeners = probeWhisperServerListeners(port);
      if (listeners?.length === 0) return;
      throw new Error("cleanup-unconfirmed");
    }
    const result = await unloadOwnedServer(residencyBusy); if (result.outcome !== "accept") throw new Error("cleanup-unconfirmed");
  },
  startP: () => parakeetServer.start(), startW: () => ensureServer(), reset: resetBackendCache,
};

/** Start after the daemon accepts commands. Maintenance makes inference wait
 * for this same load; capture admission never waits for the boot task. */
export async function warmSelectedRecognizer(deps: RecognizerTransitionDeps = defaults) {
  const status = readRecognizerStatus();
  if (!(deps.assetsPresent?.(status.desired) ?? status.engines[status.desired].assets_present)) return;
  const result = status.effective && status.effective !== status.desired
    ? await selectRecognizerOwned(status.desired, deps, "warm")
    : await setRecognizerResidency(status.desired, "load", deps);
  console.error("[voicelayer] " + JSON.stringify({ event: "recognizer_boot_warmup", engine: status.desired, outcome: result.outcome, reason: result.reason ?? null }));
  return result;
}

export async function unloadParakeetForMemoryPressure() {
  let acquired = false;
  try {
    beginRecognizerMaintenance(); acquired = true;
    const unloaded = await parakeetServer.unloadForMemoryPressure();
    return { outcome: unloaded ? "accept" as const : "noop" as const, recognizer_status: readRecognizerStatus() };
  } catch (error) {
    const reason = error instanceof Error ? error.message : "residency-failed";
    console.error("[voicelayer] " + JSON.stringify({ event: "parakeet_pressure_unload_skipped", reason }));
    return { outcome: "reject" as const, reason, recognizer_status: readRecognizerStatus() };
  } finally { if (acquired) finishRecognizerTransition(); }
}
/** Caller holds recognizer maintenance/transition ownership until cleanup completes. */
export async function stopRecognizer(engine: Recognizer, deps: RecognizerTransitionDeps = defaults): Promise<void> {
  try {
    await (engine === "parakeet" ? deps.stopP() : deps.stopW());
    confirmRecognizerCleanup(engine);
    noteRecognizerEngine(engine, { phase: "sleeping", error: null });
  } catch { markRecognizerCleanupUnconfirmed(engine); throw new Error("cleanup-unconfirmed"); }
}
const activeSelections = new Set<Promise<unknown>>();
export async function joinRecognizerSelections(): Promise<void> { await Promise.allSettled([...activeSelections]); }
export function selectRecognizer(value: Recognizer, deps: RecognizerTransitionDeps = defaults): ReturnType<typeof selectRecognizerOwned> {
  const selected = selectRecognizerOwned(value, deps);
  activeSelections.add(selected);
  void selected.then(() => activeSelections.delete(selected), () => activeSelections.delete(selected));
  return selected;
}
async function selectRecognizerOwned(value: Recognizer, deps: RecognizerTransitionDeps, source: "settings" | "warm" = "settings"): Promise<{ outcome: "accept" | "reject"; reason?: string; recognizer_status: RecognizerStatus }> {
  if (value !== "parakeet" && value !== "whisper") return { outcome: "reject", reason: "invalid-recognizer", recognizer_status: readRecognizerStatus() };
  const previous = readRecognizerStatus();
  try {
    assertRecognizerNotDownloading(value);
    const other = value === "parakeet" ? "whisper" : "parakeet";
    // A replayed/duplicate selection must not evict a ready engine and pay a
    // second cold load. A sleeping/error engine still takes the ordinary path.
    if (previous.switch_allowed && previous.desired === value && previous.effective === value &&
        previous.engines[value].phase === "ready" && previous.engines[value].available === true &&
        (deps.assetsPresent?.(value) ?? previous.engines[value].assets_present) && previous.engines[other].phase === "sleeping") {
      return { outcome: "accept", recognizer_status: previous };
    }
    if (source === "warm") {
      assertRecognizerCleanupConfirmed();
      beginRecognizerMaintenance();
    } else beginRecognizerTransition();
  }
  catch (error) { return { outcome: "reject", reason: error instanceof Error ? error.message : "voice-busy", recognizer_status: readRecognizerStatus() }; }
  let outcome: "accept" | "reject" = "accept", reason: string | undefined;
  let resetBackend = false;
  const stop = (engine: Recognizer) => stopRecognizer(engine, deps);
  const start = (engine: Recognizer) => {
    assertRecognizerOwnerOpen();
    assertRecognizerNotDownloading(engine);
    return engine === "parakeet" ? deps.startP() : deps.startW();
  };
  try {
    if (value === "parakeet" && deps === defaults && parakeetServer.pid === null) migrateLegacyParakeetRuntime();
    if (!(deps.assetsPresent?.(value) ?? readRecognizerStatus().engines[value].assets_present)) throw new Error("assets-not-present");
    // Never mutate preference or load a successor until both prior owners have
    // accepted cleanup. A foreign/adopted Whisper is not ours to signal.
    await stop("parakeet");
    recheckRecognizerBusy();
    await stop("whisper");
    recheckRecognizerBusy();
    if (source === "settings") {
      try { persistRecognizer(value); resetBackend = true; } catch { throw new Error("settings-write-failed"); }
      console.error("[voicelayer] " + JSON.stringify({ event: "recognizer_selection_persisted",
        requested: value, previous_desired: previous.desired, cause: "explicit-selection" }));
    }
    // The cached Parakeet recovery backend captures this failed Whisper attempt.
    // A warm return clears it without writing a preference.
    if (recognizerRecovery()?.engine === "parakeet") resetBackend = true;
    setRecognizerRecovery(null); noteRecognizerEffective(null);
    noteRecognizerEngine(value, { phase: "loading", error: null });
    try {
      await start(value);
      assertRecognizerOwnerOpen();
      noteRecognizerEngine(value, { phase: "ready", available: true, error: null }); noteRecognizerEffective(value);
    } catch (startupError) {
      // A failed W selection must not strand the next daemon on broken W.
      // Keep P's explicit-selection/recovery contract unchanged.
      if (value === "whisper" && previous.desired === "parakeet") {
        try {
          persistRecognizer(previous.desired);
          console.error("[voicelayer] " + JSON.stringify({ event: "recognizer_selection_rolled_back",
            requested: value, restored_desired: previous.desired, cause: "whisper-startup-failed" }));
        } catch {
          outcome = "reject"; reason = "settings-write-failed";
          console.error("[voicelayer] " + JSON.stringify({ event: "recognizer_selection_rollback_write_failed",
            requested: value, restore_engine: previous.desired, cause: reason }));
        }
      }
      if (recognizerOwnerClosed()) { await stop(value); throw new Error("owner-shutdown"); }
      const failureReason = value + "-startup-failed";
      const attempt = startupError instanceof Error ? { name: startupError.name, message: startupError.message,
        ...("attempt" in startupError ? { attempt: startupError.attempt } : {}) } : { name: "unknown" };
      let evidencePath: string | undefined;
      try {
        const directory = join(getStateDir(), "recognizer-switch-errors"); mkdirSync(directory, { recursive: true, mode: 0o700 });
        evidencePath = join(directory, randomUUID() + ".json");
        safeWriteFileSync(evidencePath, JSON.stringify({ requested: value, previousDesired: previous.desired,
          previousEffective: previous.effective, reason: failureReason, attempt }) + "\n");
      } catch { evidencePath = undefined; console.error("[voicelayer] Could not save recognizer load failure; provider error remains in state"); }
      // A failed launch can still own a process. Confirm its cleanup before
      // restoring the previous choice, symmetrically for either engine.
      await stop(value);
      assertRecognizerOwnerOpen();
      noteRecognizerEngine(value, { phase: "error", available: false, error: failureReason });
      noteRecognizerEffective(null, failureReason);
      const restore = previous.effective ?? previous.desired;
      if (restore !== value) {
        // Maintenance still excludes decodes. A take waiting on this load needs the restored engine.
        if (source === "settings") recheckRecognizerBusy();
        noteRecognizerEngine(restore, { phase: "loading", error: null });
        try {
          await start(restore);
          assertRecognizerOwnerOpen();
          setRecognizerRecovery({ engine: restore, failed: value, attempt, evidencePath });
          noteRecognizerEngine(restore, { phase: "ready", available: true, error: null }); noteRecognizerEffective(restore, failureReason);
          if (reason === "settings-write-failed") console.error("[voicelayer] " + JSON.stringify({
            event: "recognizer_recovered_after_rollback_write_failure", effective: restore, persistence_error: reason }));
        } catch {
          await stop(restore);
          assertRecognizerOwnerOpen();
          noteRecognizerEngine(restore, { phase: "error", available: false, error: restore + "-startup-failed" });
          noteRecognizerEffective(null, failureReason);
        }
      }
      if (reason === "settings-write-failed") noteRecognizerEngine(value, { error: reason });
    }
  } catch (error) {
    reason = error instanceof Error ? error.message : "cleanup-unconfirmed"; outcome = "reject";
    noteRecognizerEngine(value, { phase: "error", error: reason });
  } finally { try { if (resetBackend) deps.reset(); } finally { finishRecognizerTransition(); } }
  return { outcome, ...(reason ? { reason } : {}), recognizer_status: readRecognizerStatus() };
}

/** Symmetric explicit residency; loading never changes the desired recognizer. */
export async function setRecognizerResidency(engine: Recognizer, action: "load" | "unload", deps: RecognizerTransitionDeps = defaults) {
  const current = readRecognizerStatus();
  if (action === "load" && current.desired === engine && current.effective !== null && current.effective !== engine) return selectRecognizer(engine, deps);
  let acquired = false, loading = false, outcome: "accept" | "reject" = "accept", reason: string | undefined;
  try {
    assertRecognizerNotDownloading(engine);
    beginRecognizerMaintenance(); acquired = true;
    if (action === "load" && engine === "parakeet" && deps === defaults && parakeetServer.pid === null) migrateLegacyParakeetRuntime();
    const status = readRecognizerStatus();
    if (action === "load") {
      if (status.desired !== engine || status.effective !== null && status.effective !== engine) throw new Error("select-recognizer-first");
      if (!(deps.assetsPresent?.(engine) ?? status.engines[engine].assets_present)) throw new Error("assets-not-present");
      loading = true; noteRecognizerEngine(engine, { phase: "loading", error: null });
      await (engine === "parakeet" ? deps.startP() : deps.startW());
      assertRecognizerOwnerOpen(); noteRecognizerEngine(engine, { phase: "ready", available: true, error: null }); noteRecognizerEffective(engine);
    } else {
      await stopRecognizer(engine, deps);
    }
  } catch (error) {
    outcome = "reject"; reason = error instanceof Error ? error.message : "residency-failed";
    if (loading) {
      try { await (engine === "parakeet" ? deps.stopP() : deps.stopW()); confirmRecognizerCleanup(engine); }
      catch { markRecognizerCleanupUnconfirmed(engine); reason = "cleanup-unconfirmed"; }
      noteRecognizerEngine(engine, { phase: "error", available: false, error: reason });
    }
  }
  finally { if (acquired) finishRecognizerTransition(); }
  // load_failed: the provider started loading and failed (terminal until a request or explicit Load), unlike a
  // refusal before any provider work (busy, downloading, assets missing), which a caller may retry.
  return { outcome, ...(reason ? { reason } : {}), ...(loading && outcome === "reject" ? { load_failed: true as const } : {}),
    recognizer_status: readRecognizerStatus() };
}
