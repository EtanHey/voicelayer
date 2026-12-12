import { afterEach, expect, spyOn, test } from "bun:test";
import * as cloneClient from "../clone-engine-client";
import { presenceDeps, startPresenceResidency, stopPresenceResidency } from "../presence-daemon";
import * as residency from "../presence-residency";
import { PresenceResidency } from "../presence-residency";
import * as bootWarmup from "../recognizer-boot-warmup";
import * as recognizer from "../recognizer-controller";

const spies: Array<{ mockRestore(): void }> = [];
afterEach(() => { stopPresenceResidency(); for (const spy of spies.splice(0).reverse()) spy.mockRestore(); });

test("daemon boot while away (headless login, hours without input) skips the boot warm-up", () => {
  const warmups: string[] = [];
  const controller = new PresenceResidency({ ...presenceDeps, hidIdleSeconds: () => 6 * 3600, awaySeconds: () => 1800,
    warm: async () => { warmups.push("warm"); }, park: async () => true, anyResident: () => false, log: () => {} });
  const started = startPresenceResidency(null, controller);
  expect(started.warmAtBoot).toBe(false);
  expect(controller.isParked).toBe(true);
  expect(warmups).toEqual([]);
});

test("daemon boot while present keeps today's boot warm-up", () => {
  const controller = new PresenceResidency({ ...presenceDeps, hidIdleSeconds: () => 12, awaySeconds: () => 1800,
    park: async () => true, anyResident: () => false, log: () => {} });
  expect(startPresenceResidency(null, controller).warmAtBoot).toBe(true);
  expect(controller.isParked).toBe(false);
});

test("the real HID reader returns seconds or null, never throws", async () => {
  const { readHidIdleSeconds } = await import("../presence-residency");
  const value = readHidIdleSeconds();
  expect(value === null || (Number.isFinite(value) && value >= 0)).toBe(true);
  const { readHidIdleSecondsAsync } = await import("../presence-residency");
  const later = await readHidIdleSecondsAsync();
  expect(later === null || (Number.isFinite(later) && later >= 0)).toBe(true);
});

// --- CodeRabbit on #1070: the default loop over the real presence wiring, with ioreg replaced ---

/** The default loop with both HID readers stubbed: boot reads away, every async refresh waits on `release`. */
function stubbedLoop() {
  const asyncReads: Array<(value: number | null) => void> = [];
  const sync = spyOn(residency, "readHidIdleSeconds").mockImplementation(() => 7_200);
  const read = spyOn(residency, "readHidIdleSecondsAsync").mockImplementation(() => new Promise(resolve => asyncReads.push(resolve)));
  const ticks = spyOn(PresenceResidency.prototype, "tick");
  spies.push(sync, read, ticks);
  const reads = async (count: number) => {
    const deadline = Date.now() + 5_000;
    while (asyncReads.length < count) {
      if (Date.now() > deadline) throw new Error("the loop never refreshed HID");
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  const drain = () => new Promise(resolve => setTimeout(resolve, 0)); // every queued microtask runs first
  return { asyncReads, sync, ticks, reads, drain };
}

test("after boot a failed async HID read is unreadable until the next refresh, never a synchronous ioreg", async () => {
  const { asyncReads, sync, ticks, reads, drain } = stubbedLoop();
  expect(startPresenceResidency(null).warmAtBoot).toBe(false);
  expect(sync).toHaveBeenCalledTimes(1); // the one boot read
  await reads(1);
  asyncReads[0](null); // ioreg timed out or failed
  await drain();
  expect(ticks).toHaveBeenCalledTimes(1);
  expect(await ticks.mock.results[0].value).toBe("unknown");
  expect(presenceDeps.hidIdleSeconds()).toBeNull();
  expect(sync).toHaveBeenCalledTimes(1); // a stuck ioreg can never hold the daemon's event loop
});

test("the boot HID read is bounded", () => {
  expect(residency.HID_SYNC_READ_TIMEOUT_MS).toBeGreaterThan(0);
  expect(residency.HID_SYNC_READ_TIMEOUT_MS).toBeLessThanOrEqual(5_000);
});

test("a loop stopped while its refresh was awaited never ticks (no late clone /load at shutdown)", async () => {
  const { asyncReads, ticks, reads, drain } = stubbedLoop();
  startPresenceResidency(null);
  await reads(1);
  stopPresenceResidency(); // daemon shutdown while ioreg was running
  asyncReads[0](0); // input just now: a tick would be a return and send the clone /load
  await drain();
  expect(ticks).not.toHaveBeenCalled();
});

test("a recognizer that failed inside its provider is not retried as owed; a refusal before provider work is", async () => {
  spies.push(spyOn(cloneClient.cloneEngineClient, "unpark").mockResolvedValue("not-parked"));
  spies.push(spyOn(bootWarmup, "runRecognizerBootWarmup").mockImplementation(async warm => { await warm(); }));
  const warm = spyOn(recognizer, "warmSelectedRecognizer");
  spies.push(warm);
  warm.mockResolvedValue({ outcome: "reject", reason: "parakeet exited during startup", load_failed: true, recognizer_status: {} } as never);
  expect(await presenceDeps.warm()).toBe(true); // terminal: a retry every 3 s would start another process
  warm.mockResolvedValue({ outcome: "reject", reason: "voice-busy", recognizer_status: {} } as never);
  expect(await presenceDeps.warm()).toBe(false); // refused before loading: stays owed
  warm.mockResolvedValue({ outcome: "accept", recognizer_status: {} } as never);
  expect(await presenceDeps.warm()).toBe(true);
});

// --- 2.4.19 hardening (2.4.18 release review, should-fix finding 4) ---

test("F4: a retry reruns only the provider still owed; a new return warms both again", async () => {
  const unpark = spyOn(cloneClient.cloneEngineClient, "unpark").mockResolvedValue("unreachable");
  spies.push(unpark, spyOn(bootWarmup, "runRecognizerBootWarmup").mockImplementation(async warm => { await warm(); }));
  const warm = spyOn(recognizer, "warmSelectedRecognizer").mockResolvedValue({ outcome: "accept", recognizer_status: {} } as never);
  spies.push(warm);
  expect(await presenceDeps.warm()).toBe(false); // the return: recognizer warmed, clone unreachable (VoiceBar relaunching it)
  expect([warm.mock.calls.length, unpark.mock.calls.length]).toEqual([1, 1]);
  expect(await presenceDeps.warm(true)).toBe(false); // retry: only the clone is owed
  expect([warm.mock.calls.length, unpark.mock.calls.length]).toEqual([1, 2]);
  unpark.mockResolvedValue("loaded");
  expect(await presenceDeps.warm(true)).toBe(true);
  expect([warm.mock.calls.length, unpark.mock.calls.length]).toEqual([1, 3]);
  // A provider that failed while loading is terminal for the cycle: the clone retry never restarts it.
  warm.mockResolvedValue({ outcome: "reject", reason: "parakeet exited during startup", load_failed: true, recognizer_status: {} } as never);
  unpark.mockResolvedValue("unreachable");
  expect(await presenceDeps.warm()).toBe(false); // a new return warms both again
  expect([warm.mock.calls.length, unpark.mock.calls.length]).toEqual([2, 4]);
  expect(await presenceDeps.warm(true)).toBe(false);
  expect([warm.mock.calls.length, unpark.mock.calls.length]).toEqual([2, 5]);
});

test("F4: a presence warm-up is maintenance, not voice use: it never advances the away clock", async () => {
  const { ModelResidency, lastModelUseMs, anyModelInUse } = await import("../model-residency");
  const residency = new ModelResidency(async () => {}, () => 600, () => false, () => false);
  let heldDuringLoad = false;
  spies.push(spyOn(cloneClient.cloneEngineClient, "unpark").mockResolvedValue("not-parked"));
  spies.push(spyOn(bootWarmup, "runRecognizerBootWarmup").mockImplementation(async warm => { await warm(); }));
  // A healthy recognizer still enters ModelResidency.use when start() is called again (the real chain:
  // setRecognizerResidency -> parakeetServer.start / ensureServer -> residency.use).
  spies.push(spyOn(recognizer, "warmSelectedRecognizer").mockImplementation(async () => {
    await residency.use(async () => { await Promise.resolve(); heldDuringLoad = anyModelInUse(); });
    return { outcome: "accept", recognizer_status: {} } as never;
  }));
  const before = lastModelUseMs();
  await new Promise(resolve => setTimeout(resolve, 5));
  expect(await presenceDeps.warm()).toBe(true);
  expect(heldDuringLoad).toBe(true); // still a model user while loading: nothing unloads it mid-load
  expect(lastModelUseMs()).toBe(before);
  await residency.use(async () => {}); // a real request outside the warm-up still counts
  expect(lastModelUseMs()).toBeGreaterThan(before);
});

test("F4: the maintenance scope survives the real boot-warm-up admission path", async () => {
  const { ModelResidency, lastModelUseMs } = await import("../model-residency");
  const residency = new ModelResidency(async () => {}, () => 600, () => false, () => false);
  spies.push(spyOn(cloneClient.cloneEngineClient, "unpark").mockResolvedValue("not-parked"));
  let ran = false;
  spies.push(spyOn(recognizer, "warmSelectedRecognizer").mockImplementation(async () => {
    await residency.use(async () => { ran = true; });
    return { outcome: "accept", recognizer_status: {} } as never;
  }));
  const before = lastModelUseMs();
  await presenceDeps.warm();
  expect(ran).toBe(true); // the real runRecognizerBootWarmup admitted and ran the warm-up
  expect(lastModelUseMs()).toBe(before);
});
