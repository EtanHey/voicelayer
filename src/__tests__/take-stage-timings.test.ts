import { expect, it } from "bun:test";
import { TakeStageTimings, measureTakeStage, measureTakeStageAsync, withTakeStageTimings } from "../take-stage-timings";

it("measures only the first stop through capture end and keeps the original take ID", () => {
  let now = 10;
  const a = new TakeStageTimings(() => now);
  const b = new TakeStageTimings(() => now);
  const id = "00000000-0000-4000-8000-000000000001";
  a.stopSeen();
  now = 15;
  a.stopSeen();
  b.captureEnded();
  now = 37;
  a.captureEnded();
  now = 100;
  expect(a.snapshot().stop_seen_to_capture_end).toBe(27);
  expect(b.snapshot().stop_seen_to_capture_end).toBeUndefined();
  expect(a.logLine([], id)).toContain("take_id=" + id + " stage_timings_ms=");
  expect(b.logLine([], "invalid")).not.toContain("invalid");
});

it("splits nested gates out of decode and accumulates chunks without double counting", async () => {
  let now = 100;
  const take = new TakeStageTimings(() => now);
  await withTakeStageTimings(take, async () => {
    take.captureEnded();
    now += 5;
    measureTakeStage("gates", () => { now += 2; });
    await measureTakeStageAsync("decode", async () => {
      now += 10;
      await measureTakeStageAsync("gates", async () => { now += 4; });
      now += 10;
    });
    await measureTakeStageAsync("decode", async () => { now += 3; });
    measureTakeStage("dictionary_rules", () => { now += 1; });
    await measureTakeStageAsync("polish", async () => { now += 8; });
    await measureTakeStageAsync("delivery", async () => { now += 2; });
  });
  expect(take.snapshot()).toEqual({ capture_end_to_decode: 5, decode: 23,
    dictionary_rules: 1, polish: 8, gates: 6, delivery: 2, total: 45 });
});

it("retains elapsed time when an asynchronous stage throws", async () => {
  let now = 0;
  const take = new TakeStageTimings(() => now);
  take.captureEnded();
  await expect(withTakeStageTimings(take, () => measureTakeStageAsync("decode", async () => {
    now = 25;
    throw new Error("fake failure");
  }))).rejects.toThrow("fake failure");
  expect(take.snapshot().decode).toBe(25);
});
