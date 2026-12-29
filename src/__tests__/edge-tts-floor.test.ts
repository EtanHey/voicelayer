import { expect, test } from "bun:test";
import { acceptsEdgeVersion } from "../edge-python";

for (const [version, rejected] of [["7.2.7", true], ["7.3.1", false], ["7.4.0", false], ["7.3.1.post1", false], ["7.4", false], ["8.0.0rc1", false], ["7.3.1rc1", true], ["7.3.1.dev1", true], ["7.3", true], ["", true]] as const) {
  test(`edge-tts ${version || "unknown"} is ${rejected ? "rejected" : "accepted"}`, () => {
    expect(acceptsEdgeVersion(version)).toBe(!rejected);
  });
}
