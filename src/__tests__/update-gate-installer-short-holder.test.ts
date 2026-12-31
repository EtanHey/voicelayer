// Regression probe adapted from the PR #631 other-vendor fix verifier.
// Run from the worktree root so bunfig's isolation preload applies.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { createInstallerParticipant, type InstallerParticipantDependencies } from "../update-gate-installer-participant";
import { acknowledgeVoiceDrain, updateVoiceGate } from "../update-gate-admission";

const originalGate = process.env.VOICELAYER_UPDATE_GATE_PATH;
afterEach(() => { process.env.VOICELAYER_UPDATE_GATE_PATH = originalGate; });
const NATIVE = "birth /Applications/VoiceBar.app/Contents/MacOS/VoiceBar", DAEMON = "birth /opt/homebrew/bin/bun";
const PS_MS = 3; // Verifier measured on M1: one `ps -p` spawn costs 3.3-5.2 ms.

function fixture() {
  const root = mkdtempSync(join(process.env.VOICELAYER_TEST_RUN_ROOT!, "fv-")), gate = join(root, "g");
  process.env.VOICELAYER_UPDATE_GATE_PATH = gate;
  mkdirSync(gate + ".admissions");
  writeFileSync(gate, JSON.stringify({ version: 1, kind: "OPEN", generation: 0, released: null }));
  const lease = { generation: 1, operationId: crypto.randomUUID(), ownerId: crypto.randomUUID(), targetSha: "a".repeat(40) };
  const identities = { native: { pid: 101, incarnation: crypto.randomUUID() }, daemon: { pid: 102, incarnation: crypto.randomUUID() } };
  const ack = { lease, activeOperations: 0, openArchives: 0 };
  const s = { exited: false, calls: [] as string[], hooks: {} as Record<string, () => void> };
  const deps: InstallerParticipantDependencies = {
    request: async (action: string) => { s.calls.push(action); if (action === "quit") { s.hooks.onQuit?.(); return { kind: "UNKNOWN" }; } return { kind: "ACKNOWLEDGED", native: ack, daemon: ack, identities }; },
    processIdentity: (pid: number) => { s.hooks.onIdentity?.(); Bun.sleepSync(PS_MS); return s.exited ? null : pid === 101 ? NATIVE : DAEMON; },
    processParent: () => { Bun.sleepSync(PS_MS); s.hooks.onParent?.(); return 101; },
    participantsExited: () => false,
    now: () => performance.now(),
    sleep: (ms = 100) => Bun.sleep(ms),
  };
  expect(updateVoiceGate({ kind: "REQUEST", lease }).kind).toBe("APPLIED");
  const participant = createInstallerParticipant(deps);
  const commit = async () => {
    const proof = await participant.refresh(lease);
    expect(participant.withProcessProof!(() => updateVoiceGate({ kind: "PREPARE", lease, native: proof.native, daemon: proof.daemon }, participant.verify)).kind).toBe("APPLIED");
    await participant.refresh(lease);
    expect(participant.withProcessProof!(() => updateVoiceGate({ kind: "COMMIT", lease }, participant.verify)).kind).toBe("APPLIED");
    await participant.refresh(lease); // the controller's post-commit drain refresh
  };
  return { gate, lease, s, deps, participant, commit };
}

// A real second process owns the lock until the installer's first failed
// acquisition reaches its retry sleep. EOF also frees the holder on failure.
for (let attempt = 1; attempt <= 20; attempt++) {
  test(`A: short holder at quit authorization, attempt ${attempt}`, async () => {
    const f = fixture();
    f.deps.now = () => 0; // Process scheduling must not age the receipt.
    await f.commit();
    const lock = f.gate + ".lock";
    const child = Bun.spawn([process.execPath, "-e", `
      const fs = require("node:fs"), lock = ${JSON.stringify(lock)};
      fs.mkdirSync(lock);
      try {
        fs.writeSync(1, "held");
        fs.readSync(0, Buffer.alloc(1), 0, 1, null);
      } finally { fs.rmdirSync(lock); }
    `], { env: process.env, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    let retries = 0;
    try {
      const ready = await child.stdout.getReader().read();
      expect(new TextDecoder().decode(ready.value)).toBe("held");
      f.deps.sleep = async ms => {
        expect(ms).toBe(2);
        expect(f.s.calls).not.toContain("quit");
        expect(existsSync(lock)).toBe(true);
        retries++;
        child.stdin.end();
        expect(await child.exited).toBe(0);
      };
      f.s.hooks.onQuit = () => { f.deps.participantsExited = () => true; };
      await f.participant.quit(f.lease);
      expect(retries).toBe(1);
      expect(f.s.calls.filter(c => c === "quit")).toHaveLength(1);
      expect(existsSync(lock)).toBe(false);
    } finally {
      child.stdin.end();
      await child.exited;
    }
  });
}

test("B: short holder during first exit verification", async () => {
  const f = fixture();
  f.deps.now = () => 0;
  await f.commit();
  const lock = f.gate + ".lock";
  let poll = 0, retries = 0;
  f.s.hooks.onQuit = () => {
    f.deps.participantsExited = () => {
      if (++poll === 1) mkdirSync(lock);
      return poll >= 3;
    };
  };
  f.deps.sleep = async ms => {
    if (ms === undefined) return; // ordinary exit poll
    expect(ms).toBe(2);
    expect(poll).toBe(1);
    retries++;
    rmdirSync(lock);
  };
  await f.participant.quit(f.lease);
  expect(retries).toBe(1);
  expect(poll).toBe(4);
  expect(f.s.calls.filter(c => c === "quit")).toHaveLength(1);
});

// Control: the fix-round's own model (holder persists until the installer's next sleep) passes.
test("control: persistent holder at quit authorization", async () => {
  const f = fixture(); await f.commit();
  mkdirSync(f.gate + ".lock");
  const events: string[] = [];
  f.deps.sleep = async ms => {
    events.push("retry " + ms);
    rmdirSync(f.gate + ".lock");
  };
  f.s.hooks.onQuit = () => {
    events.push("quit");
    f.deps.participantsExited = () => { events.push("exit"); return true; };
  };
  await f.participant.quit(f.lease);
  expect(events).toEqual(["retry 2", "quit", "exit", "exit"]);
}, 20000);


// Check the critical section directly, including the first COMMITTED verification.
test("lock hold time excludes process identity reads", async () => {
  const f = fixture(); await f.commit();
  let reads = 0;
  f.s.hooks.onIdentity = () => { reads++; };
  f.participant.withProcessProof!(() => {
    expect(reads).toBe(2);
    expect(acknowledgeVoiceDrain(f.lease, f.participant.verify)).not.toBeNull();
    expect(reads).toBe(2);
  });
  expect(reads).toBe(4);
});

// A held acquisition may consume only a small part of the original one-second
// receipt lifetime. Exhaustion refuses without issuing quit or refreshing trust.
test("quit authorization contention stays within receipt freshness", async () => {
  const f = fixture(); await f.commit();
  let now = 0, waited = 0, reads = 0;
  const identity = f.deps.processIdentity;
  f.deps.processIdentity = pid => { reads++; return identity(pid); };
  f.deps.now = () => now;
  await f.participant.refresh(f.lease);
  mkdirSync(f.gate + ".lock");
  reads = 0;
  f.deps.sleep = async (ms = 100) => {
    expect(reads).toBe(2); // No identity work between failed acquisition attempts.
    expect(ms).toBe(2); waited += ms; now += ms;
  };
  try {
    await expect(f.participant.quit(f.lease)).rejects.toThrow("UNKNOWN");
    console.log(`quit authorization contention sleep budget: ${waited} ms`);
    expect(waited).toBe(198);
    expect(reads).toBe(2);
    expect(f.s.calls.filter(c => c === "quit")).toHaveLength(0);
    expect(existsSync(f.gate + ".lock")).toBe(true);
    expect(existsSync(f.gate + ".voice-diag.json")).toBe(false);
  } finally { rmdirSync(f.gate + ".lock"); }
});

test("clean exit confirmed by the final poll past the deadline continues installation", async () => {
  const f = fixture(); await f.commit();
  let now = 0;
  f.deps.now = () => now;
  await f.participant.refresh(f.lease);
  f.s.hooks.onQuit = () => {
    f.deps.participantsExited = () => { now += 2501; return true; };
  };
  await f.participant.quit(f.lease);
  expect(f.s.calls.filter(c => c === "quit")).toHaveLength(1);
  expect(JSON.parse(readFileSync(f.gate, "utf8")).kind).toBe("COMMITTED");
});
