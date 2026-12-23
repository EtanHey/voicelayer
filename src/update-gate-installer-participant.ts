import { describeResidentParticipants, formatDrainStatus, type PendingParticipant } from "./update-gate-drain-status";
import { createConnection } from "node:net";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { readInstallerGateState } from "./update-gate-storage";
import { existsSync } from "node:fs";
import { polishChildExited } from "./polish-child-marker";
import { resolve } from "node:path";
import { getMcpSocketPath, updateGateFilePath } from "./paths";
import { readSpeechSecret } from "./speech-control";
import { acknowledgeVoiceDrain, type ParticipantProof } from "./update-gate-admission";
import { sameLease, updateGateAckSchema, type UpdateGateLease } from "./update-gate";

const pendingSchema = z.object({ participant: z.enum(["native", "daemon"]), pid: z.number().int().positive().safe().optional(),
  incarnation: z.uuid().optional(), version: z.string().max(60).optional(), reply: z.string().max(200) });
const unknownSchema = z.object({ kind: z.literal("UNKNOWN"), reason: z.string().max(200).optional(),
  version: z.string().max(60).optional(), pending: z.array(pendingSchema).max(2).optional() });
const identitySchema = z.strictObject({ pid: z.number().int().positive().safe(), incarnation: z.uuid() });
const receiptSchema = z.strictObject({ kind: z.literal("ACKNOWLEDGED"), native: updateGateAckSchema,
  daemon: updateGateAckSchema, identities: z.strictObject({ native: identitySchema, daemon: identitySchema }) });
type Receipt = z.infer<typeof receiptSchema>;
type Identities = Receipt["identities"];
type ProcessProof = { identities: Identities; native: string; daemon: string };
export class UnsafeSuccessorError extends Error {}
export type InstallerExitObservation = boolean | "UNKNOWN" | "UNSAFE";
export type InstallerEvidence = { phase: string; ready: boolean; pending?: PendingParticipant[]; participants?: PendingParticipant[]; native?: Receipt["native"]; daemon?: Receipt["daemon"] };
export interface InstallerParticipant {
  refresh(lease: UpdateGateLease): Promise<InstallerEvidence>;
  verify: ParticipantProof;
  /** Process-table reads bracket a locked operation; verify itself is memory-only. */
  withProcessProof?<T>(read: () => T): T;
  withAcquisitionProof?<T>(read: () => T): Promise<T>;
  /** COMPLETE is durable on return; never re-read a gate the next updater may own. */
  withCompletionProof?<T>(read: () => T): Promise<T>;
  quit(lease: UpdateGateLease): Promise<void>;
  /** New receipt cache, fenced against BOTH retired participant incarnations. */
  successor?(): InstallerParticipant;
}
export interface InstallerParticipantDependencies {
  request(action: "drain" | "quit", lease: UpdateGateLease): Promise<unknown>;
  processIdentity(pid: number): string | null;
  processParent(pid: number): number | null;
  participantsExited(proof: ProcessProof): InstallerExitObservation;
  describe?(): PendingParticipant[];
  now(): number;
  sleep(ms?: number): Promise<void>;
}

/** Production installer transport is pinned; isolated tests keep their private sockets. */
export function assertInstallerSocketPath(env: NodeJS.ProcessEnv = process.env, path = getMcpSocketPath(env)): void {
  if (env.VOICELAYER_TEST_ISOLATED !== "1" && resolve(path) !== "/tmp/voicelayer-mcp.sock")
    throw Error("UNKNOWN: noncanonical MCP socket path; nothing was changed");
}
// The M4 review measured ~4 ms per post-sample; leave room before the 1 s expiry.
const POST_SAMPLE_RESERVE_MS = 50;
export const installerGateContended = () => existsSync(updateGateFilePath() + ".lock");
/** Retry only a failed non-blocking mkdir acquisition, never an RPC or a gate fault. */
export async function retryInstallerContention<T>(read: () => T, retry: (result: T) => boolean,
  sleep = (attempt: number) => Bun.sleep(Math.min(25 * 2 ** attempt, 250))): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      const result = read();
      if (!retry(result) || !installerGateContended() || attempt === 7) return result;
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "UPDATE_GATE_LOCKED" || attempt === 7) throw error;
    }
    console.error("[update-gate] Waiting for update-gate lock (bounded retry)");
    await sleep(attempt);
  }
}

/** Retry mkdir's acquisition result before resampling identities. Never retry a gate fault.
 * Default: at most 99 sleeps (198 ms). COMPLETE opts into the remaining receipt
 * lifetime and obtains a new receipt after a timeout. */
export async function retryInstallerAcquisition<T>(read: () => T, deadline = performance.now() + 250,
  clock = { now: () => performance.now(), sleep: (ms: number) => Bun.sleep(ms) }, maxAttempts = 100): Promise<T> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (clock.now() >= deadline) throw Error("UNKNOWN: update-gate lock acquisition timed out");
    try { return read(); }
    catch (error) {
      if (!(error instanceof Error) || error.message !== "UPDATE_GATE_LOCKED") throw error;
      if (attempt === maxAttempts - 1 || clock.now() + 2 >= deadline)
        throw Error("UNKNOWN: update-gate lock acquisition timed out");
    }
    await clock.sleep(2); // Failed acquisition owns no lock.
    if (clock.now() >= deadline) throw Error("UNKNOWN: update-gate lock acquisition timed out");
  }
  throw Error("UNKNOWN: update-gate lock acquisition exhausted");
}

/** No retries: a written quit may already have executed when the socket closes. */
export function requestInstallerControl(action: "drain" | "quit", lease: UpdateGateLease,
  options: { socketPath?: string; token?: string } = {}): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let issued = false, settled = false, buffer = "";
    const id = randomUUID();
    const path = options.socketPath ?? getMcpSocketPath();
    assertInstallerSocketPath(process.env, path);
    const socket = createConnection(path);
    const finish = (error?: string, value?: unknown, replyLost = false) => {
      if (settled) return;
      settled = true; clearTimeout(timer); socket.destroy();
      if (error) reject(Object.assign(Error(`UNKNOWN: ${error}`), { issued, replyLost })); else resolve(value);
    };
    const timer = setTimeout(() => finish("participant reply timed out", undefined, true), 2000);
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      try {
        const token = options.token ?? readSpeechSecret();
        socket.write(JSON.stringify({ jsonrpc: "2.0", id, method: "voicelayer/speech",
          params: { cmd: `update_gate_${action}`, lease, token } }) + "\n");
        issued = true;
      } catch { finish("participant request unavailable"); }
    });
    socket.on("data", data => {
      buffer += data;
      if (buffer.length > 64 * 1024) { finish("oversized participant reply"); return; }
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
        try {
          const reply = JSON.parse(line);
          if (reply.id !== id) continue;
          if (reply.jsonrpc !== "2.0") finish("invalid participant RPC reply");
          else if (action === "drain" && Number.isSafeInteger(reply.error?.code)) {
            finish(undefined, { kind: "UNKNOWN", reason: reply.error.code === -32601
              ? "version mismatch: drain protocol unsupported" : `drain RPC refused (code ${reply.error.code})` });
          } else if (reply.error || !("result" in reply)) finish("invalid participant RPC reply");
          else finish(undefined, reply.result);
        } catch { finish("malformed participant RPC reply"); }
      }
    });
    socket.on("error", () => finish("participant disconnected", undefined, true));
    socket.on("close", () => finish("participant closed before reply", undefined, true));
  });
}

const identityProbes = {
  sample: (pid: number) => Bun.spawnSync(["/bin/ps", "-p", String(pid), "-o", "lstart=", "-o", "comm="], { env: process.env, stdout: "pipe", stderr: "pipe", timeout: 1000 }),
  exists: (pid: number) => {
    try { process.kill(pid, 0); return true; } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
      throw error;
    }
  },
};
/** Birth plus executable name fence PID reuse. Missing identity never proves exit. */
export function installerProcessIdentity(pid: number, probes: {
  sample(pid: number): { exitCode: number; stdout: { toString(): string } };
  exists(pid: number): boolean;
} = identityProbes): string | null {
  const result = probes.sample(pid), identity = result.stdout.toString().trim();
  if (result.exitCode === 0 && identity) return identity;
  if (result.exitCode === 1 && !identity && !probes.exists(pid)) return null;
  throw Error("UNKNOWN: participant process identity unavailable");
}
function processParent(pid: number): number | null {
  const result = Bun.spawnSync(["/bin/ps", "-p", String(pid), "-o", "ppid="], { env: process.env, stdout: "pipe", stderr: "pipe", timeout: 1000 });
  const value = result.stdout.toString().trim();
  if (result.exitCode === 0 && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value);
  return null;
}
function readProcessTable(): string {
  const result = Bun.spawnSync(["/bin/ps", "-axo", "pid=,comm="], { env: process.env, stdout: "pipe", stderr: "pipe", timeout: 1000 });
  if (result.exitCode !== 0) throw Error("UNKNOWN: process table unavailable");
  return result.stdout.toString();
}
export function observeInstallerExit(proof: ProcessProof, probes = { identity: installerProcessIdentity, table: readProcessTable },
  polishChild: () => boolean | "UNKNOWN" = () => polishChildExited(installerProcessIdentity)): InstallerExitObservation {
  const observe = (pid: number, pinned: string): InstallerExitObservation => {
    let current: string | null;
    try { current = probes.identity(pid); } catch { return "UNKNOWN"; }
    if (current === null) return true;
    if (current === pinned) return false;
    // Darwin can retain lstart while comm becomes <defunct> or (basename)
    // during teardown/unreaped exit. A different birth or executable is unsafe.
    const zombie = /^(.{24})\s+(?:<defunct>|\(([^()]+)\))$/.exec(current);
    if (zombie && pinned.slice(0, 24) === zombie[1] &&
      (!zombie[2] || pinned.replace(/^.{24}\s+/, "").split("/").at(-1) === zombie[2])) return false;
    return "UNSAFE";
  };
  const native = observe(proof.identities.native.pid, proof.native);
  const daemon = observe(proof.identities.daemon.pid, proof.daemon);
  if (native === "UNSAFE" || daemon === "UNSAFE") return "UNSAFE";
  try {
    // Check competitors even while one pinned process is still exiting.
    const rows = probes.table().split("\n").map(line => line.trim()).filter(Boolean);
    if (!rows.length) return "UNKNOWN";
    for (const row of rows) {
      const parsed = /^([1-9]\d*)\s+(.+)$/.exec(row);
      if (!parsed || !Number.isSafeInteger(Number(parsed[1]))) return "UNKNOWN";
      if (Number(parsed[1]) !== proof.identities.native.pid && /(?:^|\/)VoiceBar$/.test(parsed[2]!)) return "UNSAFE";
      // A pinned PID reappearing between identity and table samples needs a
      // fresh identity sample; table absence alone never resolves uncertainty.
      if (Number(parsed[1]) === proof.identities.native.pid && native === true) return "UNKNOWN";
      if (Number(parsed[1]) === proof.identities.daemon.pid && daemon === true) return "UNKNOWN";
    }
    if (native === "UNKNOWN" || daemon === "UNKNOWN") return "UNKNOWN";
    if (native !== true || daemon !== true) return false;
    // The daemon's own polish child must be gone too: a quit that could not confirm it leaves its marker.
    return polishChild();
  } catch { return "UNKNOWN"; }
}

/** Each refresh obtains a fresh authenticated G3 round trip, never persisted ACKs. */
export function createInstallerParticipant(deps: InstallerParticipantDependencies = {
  request: requestInstallerControl, processIdentity: installerProcessIdentity, processParent, participantsExited: observeInstallerExit,
  describe: describeResidentParticipants, now: () => performance.now(), sleep: (ms = 100) => Bun.sleep(ms),
}, retired?: ProcessProof | null): InstallerParticipant {
  let evidence: Receipt | undefined, observedAt = 0, pinned: ProcessProof | undefined;
  const fresh = () => deps.now() - observedAt >= 0 && deps.now() - observedAt <= 1000;
  const processProof = (identities: Identities): ProcessProof => {
    if (retired && (["native", "daemon"] as const).some(role =>
      identities[role].incarnation === retired.identities[role].incarnation))
      throw new UnsafeSuccessorError("UNKNOWN: successor reused retired participant identity");
    const native = deps.processIdentity(identities.native.pid);
    const nativeExecutable = native?.replace(/^.{24}\s+/, ""); // Strip ps lstart, retaining the full comm.
    if (retired !== undefined && native && nativeExecutable !== "/Applications/VoiceBar.app/Contents/MacOS/VoiceBar")
      throw new UnsafeSuccessorError("UNKNOWN: successor is not the installed VoiceBar");
    if (retired && identities.native.pid === retired.identities.native.pid && native === retired.native)
      throw new UnsafeSuccessorError("UNKNOWN: successor reused retired participant identity");
    const daemon = deps.processIdentity(identities.daemon.pid);
    if (retired && identities.daemon.pid === retired.identities.daemon.pid && daemon === retired.daemon)
      throw new UnsafeSuccessorError("UNKNOWN: successor reused retired participant identity");
    if (!native || !daemon || !/(?:^|\/)VoiceBar$/.test(nativeExecutable ?? "") || /\s<defunct>$/.test(daemon) ||
      deps.processParent(identities.daemon.pid) !== identities.native.pid)
      throw Error("UNKNOWN: participant process identity or role unavailable");
    return { identities, native, daemon };
  };
  const verify: ParticipantProof = state => !!evidence && !!pinned && state.kind !== "OPEN" &&
    sameLease(state.lease, evidence.native.lease) && fresh();
  const sampleProcessProof = () => {
    if (!evidence || !pinned) throw Error("UNKNOWN: participant identity unavailable");
    const current = processProof(pinned.identities);
    if (!fresh() || JSON.stringify(current) !== JSON.stringify(pinned))
      throw Error("UNKNOWN: participant identity changed or receipt expired");
  };
  const withProcessProof = <T>(read: () => T): T => {
    if (!evidence || !pinned) return read(); // The in-lock verifier will refuse absent evidence.
    try { sampleProcessProof(); const result = read(); sampleProcessProof(); return result; }
    catch (error) { evidence = undefined; throw error; }
  };
  const retryAcquire = <T>(read: () => T, deadline: number) =>
    retryInstallerAcquisition(read, deadline, deps);
  const withAcquisitionProof = async <T>(read: () => T): Promise<T> => {
    if (!evidence || !pinned) return retryAcquire(read, deps.now() + 250);
    try {
      sampleProcessProof();
      const result = await retryAcquire(read, Math.min(deps.now() + 250, observedAt + 1000 - POST_SAMPLE_RESERVE_MS));
      // Persistence readback has its own bounded contention budget. The write may
      // already have consumed the entire pre-acquisition identity-proof budget.
      const persisted = await retryInstallerContention(() => readInstallerGateState(), () => false, attempt =>
        deps.sleep(Math.min(25 * 2 ** attempt, 250)));
      if (persisted.kind === "UNKNOWN") throw Error("UNKNOWN: acquisition outcome unavailable");
      if (persisted.kind === "COMMITTED") {
        if (evidence && sameLease(persisted.lease, evidence.native.lease)) return result;
        throw Error("UNKNOWN: committed acquisition lease mismatch");
      }
      sampleProcessProof();
      return result;
    } catch (error) { evidence = undefined; throw error; }
  };
  return {
    verify, withProcessProof, withAcquisitionProof,
    async withCompletionProof(read) {
      try {
        sampleProcessProof();
        return await retryInstallerAcquisition(read, observedAt + 1000 - POST_SAMPLE_RESERVE_MS, deps, 500);
      } catch (error) { evidence = undefined; throw error; }
    },
    successor() {
      if (!pinned) throw Error("UNKNOWN: retired participants unavailable");
      return createInstallerParticipant(deps, pinned);
    },
    async refresh(lease) {
      evidence = undefined; // A failed/new request invalidates the preceding receipt.
      const requestedAt = deps.now();
      const waiting = (reply: string, version?: string, reported?: PendingParticipant[]): InstallerEvidence => {
        const descriptions: PendingParticipant[] = reported?.length ? reported : deps.describe?.() ?? (["native", "daemon"] as const).map(participant => ({ participant, reply: "UNKNOWN" }));
        const pending = descriptions.map(p => {
          const previous = pinned?.identities[p.participant], pid = p.pid ?? previous?.pid;
          return { ...p, pid, incarnation: previous?.pid === pid ? previous?.incarnation : p.incarnation,
            version: version ?? p.version, reply: reported?.length ? p.reply : reply };
        });
        return { phase: formatDrainStatus(pending, []), ready: false, pending };
      };
      let reply: unknown;
      try { reply = await deps.request("drain", lease); }
      catch (error) {
        if (!(error && typeof error === "object" && "replyLost" in error && error.replyLost === true)) throw error;
        return waiting("no reply: " + String(error instanceof Error ? error.message : "transport unavailable").replace(/[\r\n]/g, " "));
      }
      const unknown = unknownSchema.safeParse(reply);
      if (unknown.success) return waiting("UNKNOWN" + (unknown.data.reason
        ? `: ${unknown.data.reason.replace(/[\r\n]/g, " ")}` : " (no participant detail)"), unknown.data.version, unknown.data.pending);
      const parsed = receiptSchema.safeParse(reply);
      if (!parsed.success || !sameLease(parsed.data.native.lease, lease) || !sameLease(parsed.data.daemon.lease, lease) ||
        parsed.data.identities.native.pid === parsed.data.identities.daemon.pid)
        throw Error("UNKNOWN: malformed or mismatched participant acknowledgements");
      if (retired === undefined && (deps.now() - requestedAt < 0 || deps.now() - requestedAt > 1000))
        throw Error("UNKNOWN: stale participant round trip");
      const proof = processProof(parsed.data.identities);
      if (deps.now() - requestedAt < 0 || deps.now() - requestedAt > 1000) throw Error("UNKNOWN: stale participant round trip");
      if (pinned && JSON.stringify(proof) !== JSON.stringify(pinned)) throw Error("UNKNOWN: participant identity changed during drain");
      pinned = proof; // Only a fresh, role-checked round trip may pin identities.
      evidence = parsed.data; observedAt = requestedAt;
      return { phase: "idle", ready: true, native: evidence.native, daemon: evidence.daemon,
        participants: (["native", "daemon"] as const).map(participant => ({
          participant, ...parsed.data.identities[participant], reply: "ACKNOWLEDGED",
        })) };
    },
    async quit(lease) {
      // Under G1's lock, recheck lease, diagnostics, ledger and last live identities.
      let authorized: ReturnType<typeof acknowledgeVoiceDrain>;
      try {
        sampleProcessProof();
        authorized = await retryAcquire(() => acknowledgeVoiceDrain(lease,
          state => state.kind === "COMMITTED" && verify(state), { throwOnContention: true }),
          Math.min(deps.now() + 250, observedAt + 1000 - POST_SAMPLE_RESERVE_MS));
        sampleProcessProof();
      } catch (error) { evidence = undefined; throw error; }
      if (!authorized || !pinned) throw Error("UNKNOWN: controlled quit not authorized");
      evidence = undefined;
      const refusal = (reason: string) => Error(`UNKNOWN: ${reason}; gate retained closed for recovery. VoiceBar may be stopped.\n` +
        "On the next VoiceBar launch, a matching successor verifies abandoned COMMITTED recovery automatically.\n" +
        "Retain all gate/controller/recovery evidence if automatic recovery cannot verify the target.");
      let reply: unknown;
      try { reply = await deps.request("quit", lease); }
      catch (error) {
        if (!(error && typeof error === "object" && "issued" in error && error.issued === true && "replyLost" in error && error.replyLost === true))
          throw refusal("controlled quit delivery or reply invalid");
        console.error("[update-gate] Controlled-quit reply lost; verifying participant exit and held lease.");
      }
      if (unknownSchema.safeParse(reply).success) {
        // G3 also returns UNKNOWN when its native waiter disconnects after quit.
        // This response proves no idle state; only the exit observation below can.
        console.error("[update-gate] Controlled-quit acknowledgement unavailable; verifying participant exit and held lease.");
      } else if (reply !== undefined) {
        // Quit receipts may arrive after the native process exits; validate the
        // envelope and pinned identities without requiring that process alive.
        const parsed = receiptSchema.safeParse(reply);
        if (!parsed.success || !sameLease(parsed.data.native.lease, lease) || !sameLease(parsed.data.daemon.lease, lease) ||
          JSON.stringify(parsed.data.identities) !== JSON.stringify(pinned.identities))
          throw refusal("controlled quit refused or mismatched");
      }
      const deadline = deps.now() + 5000;
      for (;;) {
        // Both expensive process samples run outside the mkdir lock. Only the
        // lease/diagnostic/ledger snapshot is taken inside it.
        const before = deps.participantsExited(pinned);
        let held: ReturnType<typeof acknowledgeVoiceDrain>;
        try {
          held = await retryAcquire(() => acknowledgeVoiceDrain(lease,
            state => state.kind === "COMMITTED", { throwOnContention: true }), Math.min(deps.now() + 250, deadline));
        } catch { throw refusal("held lease could not be verified under the lock"); }
        const after = deps.participantsExited(pinned);
        if (!held) throw refusal("held lease unverifiable");
        if (before === "UNSAFE" || after === "UNSAFE") throw refusal("PID reused or competing VoiceBar observed");
        if (before === true && after === true) return;
        if (deps.now() >= deadline) throw refusal("participants did not verifiably exit before the deadline");
        await deps.sleep();
      }
    },
  };
}
