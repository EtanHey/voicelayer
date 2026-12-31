import { afterEach, expect, spyOn, test } from "bun:test";
import * as timers from "node:timers/promises";
import { CloneEngineClient, cloneEngineClient, type CloneLoadResult } from "../clone-engine-client";
import * as models from "../model-residency";
import { presenceDeps, stopPresenceResidency } from "../presence-daemon";
import { PresenceResidency } from "../presence-residency";
import * as assets from "../recognizer-assets";
import * as recognizer from "../recognizer-controller";
import * as state from "../recognizer-state";
import * as admission from "../update-gate-admission";

const spies: Array<{ mockRestore(): void }> = [];
afterEach(() => { for (const spy of spies.splice(0).reverse()) spy.mockRestore(); });

// Keep the real return, boot admission, selected recognizer and clone unpark paths.
// Count starts inside the provider and the clone transport, not at warm-up request time.
function parkedReturn(readPressure: () => Promise<number | null> = async () => 1) {
  const trace: string[] = [];
  const recognized = Promise.withResolvers<void>();
  const cloned = Promise.withResolvers<CloneLoadResult>();
  const model = new models.ModelResidency(async () => {}, () => 600, () => false, () => false);
  const start = () => model.use(async () => {
    trace.push("recognizer start");
    await recognized.promise;
    trace.push("recognizer ready");
  });
  const stop = async () => { trace.push("recognizer cleanup"); };
  const selected = recognizer.warmSelectedRecognizer;
  spies.push(spyOn(assets, "readRecognizerAssets").mockReturnValue({ assets_present: true, disk_bytes: 1 }));
  const previous = state.readRecognizerStatus();
  state.noteRecognizerEffective(null);
  spies.push({ mockRestore() {
    const { phase, available, error } = previous.engines[previous.desired];
    state.noteRecognizerEngine(previous.desired, { phase, available, error });
    state.noteRecognizerEffective(previous.effective, previous.fallback_reason);
  } });
  const warm = spyOn(recognizer, "warmSelectedRecognizer").mockImplementation(() =>
    selected({ startP: start, startW: start, stopP: stop, stopW: stop, reset() {} }));
  const client = new CloneEngineClient({
    unload: async () => "unloaded", activity: async () => null,
    load: async () => { trace.push("clone load"); return cloned.promise; },
  });
  client.enable({ load: () => true, save() {} });
  client.receive({ state: "running" });
  const unpark = spyOn(cloneEngineClient, "unpark").mockImplementation(keepWarm => client.unpark(keepWarm));
  const keepWarm = spyOn(models, "cloneKeepWarm").mockReturnValue(true);
  spies.push(warm, unpark, keepWarm);
  let idle = 600, now = 1_000_000, reads = 0, polish = 0;
  const controller = new PresenceResidency({
    ...presenceDeps, hidIdleSeconds: () => idle, awaySeconds: () => 300, now: () => now,
    lastVoiceActivityMs: () => -Infinity, busy: () => false, anyResident: () => false, log() {},
    readPressure: () => { reads++; return readPressure(); },
    warmPolish: async () => { polish++; return true; },
  });
  expect(controller.bootAway()).toBe(true);
  idle = 0;
  return { controller, trace, recognized, cloned, warm, unpark, keepWarm, client,
    counts: () => [reads, polish], advance: (ms: number) => { now += ms; } };
}

// Drain already runnable starts while both synthetic loads are held.
const drain = () => new Promise<void>(resolve => setImmediate(resolve));

test.each(["warning", "critical", "sample"] as const)("return under %s pressure finishes recognizer work before clone load", async pressure => {
  const r = parkedReturn(async () => 2);
  if (pressure !== "sample") r.controller.notePressure(pressure);
  const clock = models.lastModelUseMs();
  const returning = r.controller.tick();
  try {
    await drain();
    expect(r.trace).toEqual(["recognizer start"]);
    expect(r.unpark).not.toHaveBeenCalled();
    expect(r.counts()).toEqual([pressure === "sample" ? 1 : 0, 0]);
    expect(models.anyModelInUse()).toBe(true);
    expect(await r.controller.tick()).toBe("pending");
    expect(await admission.withCaptureVoiceAdmission(() => "capture admitted")).toBe("capture admitted");
    const decode = state.beginRecognizerRequestAfterMaintenance().then(() => state.finishRecognizerRequest());
    r.recognized.resolve();
    await decode;
    await drain();
    expect(r.trace).toEqual(["recognizer start", "recognizer ready", "clone load"]);
    expect(models.anyModelInUse()).toBe(false);
    expect(models.lastModelUseMs()).toBe(clock);
  } finally {
    r.recognized.resolve();
    r.cloned.resolve("loaded");
    await returning;
  }
  expect(r.controller.isWarmOwed).toBe(true); // deferred polish only
  r.advance(pressure === "sample" ? 59_999 : 359_999);
  expect(await r.controller.tick()).toBe("present");
});

test.each(["normal", "unreadable", "failed"] as const)("%s pressure read allows concurrent return loads", async reading => {
  const r = parkedReturn(async () => {
    if (reading === "failed") throw Error("unreadable");
    return reading === "normal" ? 1 : null;
  });
  const returning = r.controller.tick();
  try {
    await drain();
    expect(r.trace.toSorted()).toEqual(["clone load", "recognizer start"]);
    expect(r.counts()).toEqual([1, 1]);
  } finally {
    r.recognized.resolve();
    r.cloned.resolve("loaded");
    await returning;
  }
  expect(r.controller.isWarmOwed).toBe(false);
});

test("a warning during the pressure read supersedes normal without delaying recognizer admission", async () => {
  const sample = Promise.withResolvers<number>();
  const r = parkedReturn(() => sample.promise);
  const returning = r.controller.tick();
  try {
    await drain();
    expect(r.trace).toEqual(["recognizer start"]);
    r.controller.notePressure("warning");
    sample.resolve(1);
    await drain();
    expect(r.trace).toEqual(["recognizer start"]);
    expect(r.counts()).toEqual([1, 0]);
  } finally {
    sample.resolve(1);
    r.recognized.resolve();
    r.cloned.resolve("loaded");
    await returning;
  }
  expect(r.trace).toEqual(["recognizer start", "recognizer ready", "clone load"]);
});

test("expired admission owes only the recognizer after a clone timeout", async () => {
  const r = parkedReturn();
  r.controller.notePressure("warning");
  const poll = Promise.withResolvers<void>();
  const clock = spyOn(performance, "now").mockReturnValue(0);
  // One wait only. If the expired admission polled again, an already resolved wait would spin forever.
  const sleep = spyOn(timers, "setTimeout").mockImplementationOnce(() => poll.promise)
    .mockRejectedValue(new Error("polled again after the admission expired"));
  const refuse = spyOn(admission, "withFreshAsyncVoiceAdmission").mockRejectedValue(new admission.UpdateBusyError());
  spies.push(clock, sleep, refuse);
  const returning = r.controller.tick();
  try {
    await drain();
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(r.trace).toEqual([]);
  } finally {
    clock.mockReturnValue(30_000);
    poll.resolve();
    r.cloned.resolve("timeout");
    await returning;
    refuse.mockRestore();
  }
  expect(r.warm).not.toHaveBeenCalled();
  expect(r.trace).toEqual(["clone load"]);
  r.recognized.resolve();
  expect(await r.controller.tick()).toBe("warming");
  expect(r.trace).toEqual(["clone load", "recognizer start", "recognizer ready"]);
  expect(r.unpark).toHaveBeenCalledTimes(1);
  expect(await r.controller.tick()).toBe("present");
});

test("a refused recognizer and unreachable clone retry together under pressure", async () => {
  const r = parkedReturn();
  r.controller.notePressure("critical");
  state.beginRecognizerRequest();
  try {
    r.cloned.resolve("unreachable");
    expect(await r.controller.tick()).toBe("warming");
    expect(r.trace).toEqual(["clone load"]);
  } finally { state.finishRecognizerRequest(); }
  const retry = r.controller.tick();
  try {
    await drain();
    expect(r.trace).toEqual(["clone load", "recognizer start"]);
  } finally {
    r.recognized.resolve();
    await retry;
  }
  expect(r.trace).toEqual(["clone load", "recognizer start", "recognizer ready", "clone load"]);
  expect(r.warm).toHaveBeenCalledTimes(2);
});

test("provider failure finishes cleanup before clone load and stays terminal on a clone-only retry", async () => {
  const r = parkedReturn(async () => 4);
  const returning = r.controller.tick();
  await drain();
  r.recognized.reject(Error("synthetic startup timeout"));
  r.cloned.resolve("unreachable");
  await returning;
  expect(r.trace).toEqual(["recognizer start", "recognizer cleanup", "clone load"]);
  expect(await r.controller.tick()).toBe("warming");
  expect(r.warm).toHaveBeenCalledTimes(1);
  expect(r.unpark).toHaveBeenCalledTimes(2);
  expect(r.counts()).toEqual([1, 0]);
});

test("on-demand clone policy clears the parked marker without waiting for the recognizer", async () => {
  const r = parkedReturn();
  r.keepWarm.mockReturnValue(false);
  r.controller.notePressure("warning");
  const returning = r.controller.tick();
  try {
    await drain();
    expect(r.client.parkedByPresence).toBe(false);
    expect(r.trace).toEqual(["recognizer start"]);
  } finally {
    r.recognized.resolve();
    r.cloned.resolve("loaded");
    await returning;
  }
  expect(r.trace).toEqual(["recognizer start", "recognizer ready"]);
});

test("stopping presence during a pressured recognizer load cancels the deferred unpark", async () => {
  const r = parkedReturn();
  r.controller.notePressure("critical");
  const returning = r.controller.tick();
  await drain();
  stopPresenceResidency();
  r.recognized.resolve();
  r.cloned.resolve("loaded");
  await returning;
  expect(r.trace).toEqual(["recognizer start", "recognizer ready"]);
  expect(r.unpark).not.toHaveBeenCalled();
});

test("switching to on-demand during a pressure wait clears the marker without a late clone load", async () => {
  const r = parkedReturn();
  r.controller.notePressure("warning");
  const returning = r.controller.tick();
  await drain();
  r.keepWarm.mockReturnValue(false);
  r.recognized.resolve();
  r.cloned.resolve("loaded");
  await returning;
  expect(r.trace).toEqual(["recognizer start", "recognizer ready"]);
  expect(r.unpark).toHaveBeenCalledWith(false);
  expect(r.client.parkedByPresence).toBe(false);
});
