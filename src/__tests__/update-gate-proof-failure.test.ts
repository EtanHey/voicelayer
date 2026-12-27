import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { initializeVoiceGate, initializeSupervisedVoiceGate, updateVoiceGate } from "../update-gate-admission";
import { applyUpdateGateCommand, readInstallerGateState, readUpdateGateFile, withUpdateGateLock } from "../update-gate-storage";
import { createVoiceDrainControl } from "../update-gate-native-participant";
const savedGate = process.env.VOICELAYER_UPDATE_GATE_PATH, savedProof = process.env.VOICELAYER_TEST_INSTALL_PROOF;
const savedTarget = process.env.VOICELAYER_UPDATE_TARGET_SHA;
afterEach(() => {
  process.env.VOICELAYER_UPDATE_GATE_PATH = savedGate; process.env.VOICELAYER_TEST_INSTALL_PROOF = savedProof;
  // Assigning undefined would store the text "undefined" for every later file.
  if (savedTarget === undefined) delete process.env.VOICELAYER_UPDATE_TARGET_SHA; else process.env.VOICELAYER_UPDATE_TARGET_SHA = savedTarget;
});
const lease = { generation: 1, operationId: "10000000-0000-4000-8000-000000000001",
  ownerId: "20000000-0000-4000-8000-000000000001", targetSha: "a".repeat(40) };
async function fixture(request = true) {
  const gate = join(mkdtempSync(join(process.env.VOICELAYER_TEST_RUN_ROOT!, "proof-")), "gate");
  process.env.VOICELAYER_UPDATE_GATE_PATH = gate;
  await initializeVoiceGate();
  if (request) expect(updateVoiceGate({ kind: "REQUEST", lease }).kind).toBe("APPLIED");
  return gate;
}
function cancellable(gate: string) {
  expect(existsSync(gate + ".lock")).toBe(false);
  expect(existsSync(gate + ".voice-diag.json")).toBe(false);
  expect(updateVoiceGate({ kind: "CANCEL", lease }).kind).toBe("APPLIED");
  expect(readUpdateGateFile().kind).toBe("OPEN");
}
test("R1 native readiness exception returns UNKNOWN without stranding drain", async () => {
  const gate = await fixture();
  const control = createVoiceDrainControl({ async request() { throw Error("must not send"); } }, () => { throw Error("expected evidence unavailable"); });
  expect(await control(lease, "drain")).toMatchObject({ kind: "UNKNOWN", pending: [
    { participant: "native", reply: "no reply: native not requested until daemon drain proof" },
    { participant: "daemon", pid: process.pid, reply: expect.stringContaining("UNKNOWN") }] });
  cancellable(gate);
});
test("R1 compatibility proof exception refuses PREPARE without stranding drain", async () => {
  const gate = await fixture(), ack = { lease, activeOperations: 0, openArchives: 0 };
  expect(applyUpdateGateCommand({ kind: "PREPARE", lease, native: ack, daemon: ack }, process.env,
    () => { throw Error("expected evidence unavailable"); })).toEqual({ kind: "REFUSED", reason: "UNKNOWN" });
  cancellable(gate);
});

test("R1 throwing installer proof leaves no lock and Cancel restores OPEN", async () => {
  const gate = await fixture(false), root = join(gate, ".."), bin = join(root, "bin"), log = join(root, "calls");
  mkdirSync(bin); writeFileSync(log, "");
  writeFileSync(join(bin, "brew"), '#!/bin/bash\necho forbidden >> "$CALL_LOG"\n', { mode: 0o755 });
  const proof = join(root, "proof.json"); writeFileSync(proof, JSON.stringify({ phase: "idle", ready: true }));
  process.env.VOICELAYER_TEST_INSTALL_PROOF = proof;
  const runner = join(root, "throw-proof.ts");
  writeFileSync(runner, `import { runGatedInstall } from ${JSON.stringify(join(process.cwd(), "src/update-gate-installer.ts"))};
    let calls = 0;
    const pending = runGatedInstall(["brew", "install"], {
      async refresh(lease) { const ack = { lease, activeOperations: 0, openArchives: 0 }; return { phase: "idle", ready: true, native: ack, daemon: ack }; },
      verify() { calls++; throw Error("expected evidence unavailable"); },
      async quit() { throw Error("must not quit"); },
    });
    setTimeout(() => process.kill(process.pid, "SIGINT"), 350);
    process.exitCode = await pending;
    console.error("PROOF_CALLS=" + calls);`);
  const child = Bun.spawn([process.execPath, runner], { env: { ...process.env, CALL_LOG: log, PATH: `${bin}:${process.env.PATH}`,
    VOICELAYER_INSTALL_OPERATION: "", VOICELAYER_SUPERVISED_BOOTSTRAP: "", VOICELAYER_UPDATE_TARGET_SHA: "a".repeat(40) },
    stdout: "pipe", stderr: "pipe", timeout: 5000 });
  expect(await child.exited).toBe(130);
  expect(await new Response(child.stderr).text()).toMatch(/PROOF_CALLS=[1-9]/);
  expect(existsSync(gate + ".lock")).toBe(false);
  expect(existsSync(gate + ".voice-diag.json")).toBe(false);
  expect(readUpdateGateFile().kind).toBe("OPEN");
  expect(readFileSync(log, "utf8")).toBe("");
});

test("R1 supervised initialization refuses adoption of another initializer's OPEN gate", async () => {
  const gate = await fixture(false), before = readFileSync(gate, "utf8");
  expect(initializeSupervisedVoiceGate()).toBe(false);
  expect(readFileSync(gate, "utf8")).toBe(before);
  expect(existsSync(gate + ".lock")).toBe(false);
  expect(existsSync(gate + ".voice-diag.json")).toBe(false);
  process.env.VOICELAYER_UPDATE_GATE_PATH = join(gate, "..", "missing");
  expect(initializeSupervisedVoiceGate()).toBe(true);
  expect(readUpdateGateFile().kind).toBe("OPEN");
});

test("R1 installer records durable COMMIT before a participant post-check can throw", async () => {
  const gate = await fixture(false), root = join(gate, "..");
  const proof = join(root, "proof.json"); writeFileSync(proof, JSON.stringify({ phase: "idle", ready: true }));
  process.env.VOICELAYER_TEST_INSTALL_PROOF = proof;
  process.env.VOICELAYER_UPDATE_TARGET_SHA = "a".repeat(40);
  const { runGatedInstall } = await import("../update-gate-installer");
  let quit = false;
  await expect(runGatedInstall(["must-not-spawn-after-fault"], {
    async refresh(lease) {
      const ack = { lease, activeOperations: 0 as const, openArchives: 0 as const };
      return { phase: "idle", ready: true, native: ack, daemon: ack };
    },
    verify: () => true,
    async withAcquisitionProof(read) {
      const result = read();
      if (readUpdateGateFile().kind === "COMMITTED") throw Error("postcommit sample failed");
      return result;
    },
    async quit() { quit = true; },
  })).rejects.toThrow("postcommit sample failed");
  expect(quit).toBe(false);
  expect(readUpdateGateFile().kind).toBe("COMMITTED");
  expect(existsSync(gate + ".lock")).toBe(false);
  const receipts = readdirSync(root).filter(name => name.startsWith("gate.recovery-"));
  expect(receipts).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(root, receipts[0]!), "utf8")).reason).toBe("installer failed: Error: postcommit sample failed");
});
test("the target SHA is left as this file found it", () => {
  expect(process.env.VOICELAYER_UPDATE_TARGET_SHA).toBe(savedTarget);
});

test("R1 persisted installer read distinguishes a held gate from a fault without orphaning G1", async () => {
  const gate = await fixture(false);
  withUpdateGateLock(() => expect(() => readInstallerGateState()).toThrow("UPDATE_GATE_LOCKED"));
  expect(readInstallerGateState().kind).toBe("OPEN");
  writeFileSync(gate + ".voice-diag.json", "expected fault");
  expect(readInstallerGateState().kind).toBe("UNKNOWN");
  expect(existsSync(gate + ".lock")).toBe(false);
});
