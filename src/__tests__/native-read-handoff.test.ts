import { expect, test } from "bun:test";
import { checkHandoff } from "../../scripts/native-read-handoff";

const frames = "frames 52801 52802";
function trace(scheduled = 1025.3, audible = 1132.7, drain = 1172.2) {
  return ["rendered 1 1000", `scheduled 2 ${scheduled}`,
    `audible 2 1700000000000 ${audible} 1000 -1 -1`, `drained 1 ${drain}`, frames];
}

test("by default only hosted runners accept the -39.5 ms callback reversal with adjacent frames", () => {
  expect(checkHandoff(trace(), true)).toContain("signals came out of order, frames were right");
  expect(() => checkHandoff(trace(), false)).toThrow("got -39.500 ms");
});

test("missing, duplicate, overlapping, swapped and separated frames fail on every runner", () => {
  for (const hosted of [true, false]) {
    for (const markers of [[], ["frames 1"], [frames, frames], [frames, "frames duplicate-or-unexpected"],
      ["frames 42 42"], ["frames 43 42"], ["frames 42 44"], ["frames invalid"]]) {
      const lines = trace(1025, 1173).slice(0, -1);
      expect(() => checkHandoff([...lines, ...markers], hosted)).toThrow(/marker|adjacent/);
    }
  }
  expect(() => checkHandoff([...trace().slice(0, -1), "frames 42 42"], true)).toThrow("adjacent");
});

test("callback reversal cannot excuse late submission, drain or missing signals", () => {
  expect(() => checkHandoff(trace(1081), true)).toThrow("80 ms submission budget");
  expect(() => checkHandoff(trace(999), true)).toThrow("submission budget");
  expect(() => checkHandoff(trace(1050, 1010, 1049), true)).toThrow("preceding device drain");
  for (let i = 0; i < 4; i++) {
    expect(() => checkHandoff(trace().filter((_, index) => index !== i), true)).toThrow();
  }
});

test("the timing limits remain inclusive", () => {
  for (const hosted of [true, false]) {
    const scheduled = hosted ? 1080 : 1050;
    const latest = hosted ? 1350 : 1250;
    expect(checkHandoff(trace(scheduled, latest, 1200), hosted)).toContain("Native read handoff");
    expect(checkHandoff(trace(scheduled, 1190, 1200), hosted)).not.toContain("out of order");
    expect(() => checkHandoff(trace(scheduled, latest + 1, 1200), hosted)).toThrow("callback gap");
    expect(() => checkHandoff(trace(scheduled + 1, latest, 1200), hosted)).toThrow("submission budget");
  }
});

test("slow local runners allow reversed callbacks only with adjacent frames and normal local budgets", () => {
  expect(checkHandoff(trace(), false, true)).toContain("signals came out of order");
  expect(() => checkHandoff(trace(1051), false, true)).toThrow("50 ms submission budget");
  expect(() => checkHandoff(trace(1025, 1251, 1200), false, true)).toThrow("callback gap");
  expect(() => checkHandoff([...trace().slice(0, -1), "frames 42 44"], false, true)).toThrow("adjacent");
});
