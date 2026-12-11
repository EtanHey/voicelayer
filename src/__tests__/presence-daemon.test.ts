import { afterEach, expect, test } from "bun:test";
import { presenceDeps, startPresenceResidency, stopPresenceResidency } from "../presence-daemon";
import { PresenceResidency } from "../presence-residency";

afterEach(() => stopPresenceResidency());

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
