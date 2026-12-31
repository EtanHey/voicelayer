import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { updateGateFilePath } from "./paths";
import { readUpdateGate, transitionUpdateGate, type UpdateGateLease, type UpdateGateState, type UpdateGateTransition } from "./update-gate";
import { withUpdateGateLock, persistUpdateGateState, resolveUpdateGatePath } from "./update-gate-storage";
import { admissionOwnerProbe, reconcileDeadAdmissions } from "./update-gate-owner";
const ownerStartTime = admissionOwnerProbe.startTime(process.pid);
export class UpdateBusyError extends Error {
  constructor() { super("UPDATE_BUSY: update gate closed; retry when the update finishes"); }
}
const incarnation = randomUUID();
type Admission = { refs: number; release: () => void };
const context = new AsyncLocalStorage<Admission>();
/** Visibility only: no media-sync latency on the capture admission path. */
function persistVisible(path: string, destination: string, value: unknown): void {
  const staged = join(path + ".lock", "admission.json");
  const fd = openSync(staged, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value) + "\n");
    renameSync(staged, destination);
  } finally {
    try { closeSync(fd); } finally {
      try { unlinkSync(staged); } catch { /* renamed or retained for recovery */ }
    }
  }
}
function diskState(path: string) {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && !stat.isSymbolicLink() ? readUpdateGate(JSON.parse(readFileSync(path, "utf8"))) : { kind: "UNKNOWN" as const };
  } catch { return { kind: "UNKNOWN" as const }; }
}
/** Closed voice admission and updater snapshots require identical readable evidence. */
function readLedger(path: string): string[] {
  const ledger = lstatSync(path + ".admissions");
  if (!ledger.isDirectory() || ledger.isSymbolicLink()) throw Error("UPDATE_GATE_UNSAFE_LEDGER");
  return readdirSync(path + ".admissions");
}
function snapshot(path: string) {
  try {
    const state = diskState(path);
    if (state.kind === "UNKNOWN" || degraded.has(path) || hasDiagnostic(path)) return null;
    return { state, active: reconcileDeadAdmissions(path, readLedger(path)) };
  } catch { return null; }
}
const degraded = new Set<string>();
const lastDiagnostic = new Map<string, number>();
function hasDiagnostic(path: string): boolean {
  try { lstatSync(path + ".voice-diag.json"); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
}
function logDiagnostic(path: string): void {
  const now = Date.now();
  if (!lastDiagnostic.has(path) || now - lastDiagnostic.get(path)! >= 60_000) {
    lastDiagnostic.set(path, now);
    try { console.error("[update-gate] UNKNOWN gate fault; updates REFUSED; voice fail-open policy active; recovery required"); } catch { /* diagnostics never throw */ }
  }
}
/** First-seen evidence is exclusive and sticky until verified recovery. Never print raw errors. */
function diagnose(path: string): boolean {
  degraded.add(path);
  logDiagnostic(path);
  try {
    writeFileSync(path + ".voice-diag.json", JSON.stringify({ kind: "UNKNOWN", pid: process.pid, at: new Date().toISOString() }) + "\n", { flag: "wx", mode: 0o600 });
  } catch {
    // Even a disk-full write can leave an exclusive empty file. A directory is
    // also refusal evidence if file creation itself failed. Never replace bytes.
    try { mkdirSync(path + ".voice-diag.json", { mode: 0o700 }); } catch { /* original evidence wins */ }
  }
  try { const marker = lstatSync(path + ".voice-diag.json"); return marker.isFile() || marker.isDirectory(); }
  catch { return false; }
}
/** Catch INSIDE the primitive: a body fault must never orphan G1's lock. */
function safeGateLock<T>(body: (path: string) => T, fallback: T, env: NodeJS.ProcessEnv, retryContention = false, diagnoseContention = true): T {
  let path: string | undefined;
  try {
    path = resolveUpdateGatePath(env);
    return withUpdateGateLock(p => {
      try { return body(p); } catch {
        if (!diagnose(p)) throw Error("UPDATE_GATE_FAULT_UNSAVED"); // Retain our lock as fault evidence.
        return fallback;
      }
    }, env);
  } catch (error) {
    if (error instanceof Error && error.message === "UPDATE_GATE_LOCKED") {
      if (retryContention) throw error;
      if (!diagnoseContention) return fallback; // A live holder is not a fault.
    }
    if (path) diagnose(path);
    else {
      // Remember the logical path without writing through a failed isolation
      // check. A later successful check must not silently authorize updates.
      let key = "unresolved";
      try { key = resolve(updateGateFilePath(env)); degraded.add(key); } catch { /* no usable path */ }
      logDiagnostic(key);
    }
    return fallback;
  }
}
const unregistered = (): Admission => ({ refs: 0, release() {} });
function initializeUnderLock(path: string) {
  if (degraded.has(path) || hasDiagnostic(path)) {
    diagnose(path); return { kind: "UNKNOWN" as const };
  }
  try { lstatSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    persistUpdateGateState(path, { version: 1, kind: "OPEN", generation: 0, released: null }, true);
  }
  const state = diskState(path);
  if (state.kind !== "UNKNOWN" && state.kind !== "OPEN") {
    readLedger(path); // Missing or unreadable closed evidence is never repaired here.
    return state;
  }
  try { lstatSync(path + ".admissions"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    mkdirSync(path + ".admissions", { mode: 0o700 });
  }
  const ledger = lstatSync(path + ".admissions");
  if (!ledger.isDirectory() || ledger.isSymbolicLink()) throw Error("UPDATE_GATE_UNSAFE_LEDGER");
  if (state.kind === "UNKNOWN") {
    diagnose(path);
  }
  return state;
}
/** Voice availability bootstrap only. Updater commands never initialize or repair evidence. */
export function initializeVoiceGate(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  try {
    const path = resolveUpdateGatePath(env);
    if (degraded.has(path) || hasDiagnostic(path)) { diagnose(path); return Promise.resolve(); }
  } catch {
    return Promise.resolve(safeGateLock(() => { throw Error("UPDATE_GATE_PATH_FAULT"); }, undefined, env));
  }
  const attempt = () => safeGateLock(path => { initializeUnderLock(path); }, undefined, env, true);
  try { attempt(); return Promise.resolve(); }
  catch { return retryGate(attempt, () => safeGateLock(path => { initializeUnderLock(path); }, undefined, env), 1500); }
}
/** Exclusive legacy bootstrap: prove this invocation created the missing gate.
 * A concurrent voice initializer wins without its state being adopted or deleted. */
export function initializeSupervisedVoiceGate(env: NodeJS.ProcessEnv = process.env): boolean {
  return safeGateLock(path => {
    for (const suffix of ["", ".admissions", ".bootstrap", ".controller", ".voice-diag.json"]) {
      try { lstatSync(path + suffix); return false; }
      catch (error) { if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") return false; }
    }
    const state = initializeUnderLock(path);
    return state.kind === "OPEN" && state.generation === 0 && state.released === null;
  }, false, env, false, false);
}
function acquire(retryContention = false): Admission {
  const env = { ...process.env };
  // This MUST precede lock acquisition: known faults never delay another capture.
  try {
    const path = resolveUpdateGatePath(env);
    if (degraded.has(path) || hasDiagnostic(path)) { diagnose(path); return unregistered(); }
  } catch {
    return safeGateLock(() => { throw Error("UPDATE_GATE_PATH_FAULT"); }, unregistered(), env);
  }
  const body = (path: string): Admission | null => {
    const state = initializeUnderLock(path);
    if (state.kind === "UNKNOWN") return unregistered();
    if (state.kind !== "OPEN" && state.kind !== "DRAINING") return null;
    flushFinished(path);
    const token = randomUUID(), file = join(path + ".admissions", token);
    const owner = { token, pid: process.pid, incarnation, generation: state.kind === "OPEN" ? state.generation : state.lease.generation, ...(ownerStartTime ? { startTime: ownerStartTime } : {}) };
    persistVisible(path, file, owner);
    const record = JSON.stringify(owner) + "\n";
    return { refs: 0, release: () => releaseWhenUnlocked(path, file, record, env) };
  };
  const deadline = performance.now() + 2;
  let result: Admission | null;
  for (;;) {
    try { result = safeGateLock(body, unregistered(), env, true); break; }
    catch (error) {
      if (retryContention) throw error;
      if (performance.now() < deadline) continue; // <=2ms spin, never sleep on the event loop.
      result = safeGateLock(body, unregistered(), env); break;
    }
  }
  if (!result) throw new UpdateBusyError();
  return result;
}
// Only the last reference can enqueue a registration. Never infer completion
// from age or PID: another capture in this process can still be recording.
const finished = new Map<string, Map<string, string>>();
// Allow prolonged transient contention, then leave cleanup to the next operation.
const MAX_RELEASE_RETRIES = 150;
function flushFinished(path: string): void {
  const entries = finished.get(path);
  if (!entries) return;
  const ledger = lstatSync(path + ".admissions");
  if (!ledger.isDirectory() || ledger.isSymbolicLink()) throw Error("UPDATE_GATE_UNSAFE_LEDGER");
  for (const [file, record] of entries) {
    try {
      const stat = lstatSync(file);
      if (stat.isFile() && readFileSync(file, "utf8") === record) unlinkSync(file);
      else console.error("[update-gate] registration ownership UNKNOWN; retained for recovery");
    } catch { diagnose(path); }
    entries.delete(file);
  }
  finished.delete(path);
}

function releaseWhenUnlocked(path: string, file: string, record: string, env: NodeJS.ProcessEnv): void {
  const entries = finished.get(path) ?? new Map<string, string>();
  finished.set(path, entries);
  entries.set(file, record);
  function attempt(retries: number): void {
    if (!entries.has(file)) return; // Another admission or release already drained it.
    try {
      withUpdateGateLock(current => {
        if (current !== path) return;
        try { flushFinished(path); } catch { diagnose(path); }
      }, env);
    } catch (error) {
      if (error instanceof Error && error.message === "UPDATE_GATE_LOCKED" && retries < MAX_RELEASE_RETRIES) {
        setTimeout(() => attempt(retries + 1), Math.min(10 * 2 ** retries, 1000));
        return;
      }
      console.error("[update-gate] Voice work finished but its registration was retained. Cleanup will retry on the next voice operation.");
    }
  }
  attempt(0);
}
function retain(admission: Admission): () => void {
  admission.refs++;
  return () => { if (--admission.refs === 0) admission.release(); };
}
function runAdmitted<T>(admission: Admission, work: () => T): T {
  const release = retain(admission);
  return context.run(admission, () => {
    let result: T;
    try { result = work(); } catch (error) { release(); throw error; }
    if (result && typeof (result as { then?: unknown }).then === "function") {
      return Promise.resolve(result).finally(release) as T;
    }
    release(); return result;
  });
}
/** Synchronous media boundaries cannot wait: faults admit unregistered immediately. */
export function withVoiceAdmission<T>(work: () => T): T {
  const inherited = context.getStore();
  return runAdmitted(inherited && inherited.refs > 0 ? inherited : acquire(), work);
}
/** `scoped`: a capture start whose client named the take (VoiceBar). Only its own take id may stop it. */
export type VoiceAdmissionOptions = { maxWaitMs?: number; kind?: "capture" | "speech"; scoped?: boolean; takeID?: string };
type PendingAdmission = { cancelled: boolean; kind: "capture" | "speech"; scoped: boolean; takeID?: string };
const pendingAdmissions = new Set<PendingAdmission>();
export class VoiceAdmissionCancelledError extends Error {
  static readonly reason = "Voice admission cancelled before start";
  constructor() { super(VoiceAdmissionCancelledError.reason); }
}
/** Controls invalidate only their own kind of work before its media body starts.
 *  BARE-STOP: an id-less stop passes `spareScoped`, leaving client-named capture starts alone. */
export function cancelPendingVoiceAdmissions(kind: "capture" | "speech", options: { spareScoped?: boolean; takeID?: string } = {}): boolean {
  let cancelled = false;
  for (const pending of pendingAdmissions) {
    if (pending.kind !== kind || pending.cancelled || (options.spareScoped && pending.scoped)) continue;
    if (options.takeID !== undefined && pending.takeID !== options.takeID) continue;
    pending.cancelled = true; cancelled = true;
  }
  return cancelled;
}
function checkPending(pending?: PendingAdmission): void {
  if (pending?.cancelled) throw new VoiceAdmissionCancelledError();
}
async function retryGate<T>(attempt: () => T, fallback: () => T, maxWaitMs: number, pending?: PendingAdmission): Promise<T> {
  const deadline = performance.now() + maxWaitMs;
  let delay = 1;
  for (;;) {
    checkPending(pending);
    const remaining = deadline - performance.now();
    if (remaining <= 0) return fallback();
    await Bun.sleep(Math.min(delay, remaining));
    checkPending(pending);
    try { return attempt(); } catch (error) {
      if (!(error instanceof Error) || error.message !== "UPDATE_GATE_LOCKED") throw error;
      delay = Math.min(delay * 2, 32);
    }
  }
}
/** Healthy ACKs remain synchronous; a cancelled deferred body never starts or retries. */
export function withDeferredVoiceAdmission<T>(work: () => T, options: VoiceAdmissionOptions = {}): T | Promise<Awaited<T>> {
  const inherited = context.getStore();
  let admission: Admission;
  try { admission = inherited && inherited.refs > 0 ? inherited : acquire(true); }
  catch (error) {
    if (!(error instanceof Error) || error.message !== "UPDATE_GATE_LOCKED") throw error;
    // Only the record command carries takeID. After acceptance, opening controls own the mic admission.
    const pending: PendingAdmission = {
      cancelled: false, kind: options.kind ?? "speech", takeID: options.takeID,
      scoped: options.takeID !== undefined || options.scoped === true,
    };
    pendingAdmissions.add(pending);
    return retryGate(() => acquire(true), () => acquire(), options.maxWaitMs ?? 1500, pending).then(value => {
      pendingAdmissions.delete(pending);
      if (pending.cancelled) { value.release(); throw new VoiceAdmissionCancelledError(); }
      return runAdmitted(value, work);
    }).finally(() => pendingAdmissions.delete(pending)) as Promise<Awaited<T>>;
  }
  return runAdmitted(admission, work);
}
export function withAsyncVoiceAdmission<T>(work: () => T, options?: VoiceAdmissionOptions): Promise<Awaited<T>> {
  try { return Promise.resolve(withDeferredVoiceAdmission(work, options)) as Promise<Awaited<T>>; }
  catch (error) { return Promise.reject(error); }
}
/** All capture starts have a <=20ms contention budget, before any microphone opens. */
export function withCaptureVoiceAdmission<T>(work: () => T, options: { scoped?: boolean } = {}): Promise<Awaited<T>> {
  return withAsyncVoiceAdmission(work, { maxWaitMs: 20, kind: "capture", scoped: options.scoped === true });
}
export function withFreshAsyncVoiceAdmission<T>(work: () => T, options?: VoiceAdmissionOptions): Promise<Awaited<T>> {
  return context.exit(() => withAsyncVoiceAdmission(work, options));
}
export function withFreshDeferredVoiceAdmission<T>(work: () => T, options?: VoiceAdmissionOptions): T | Promise<Awaited<T>> {
  return context.exit(() => withDeferredVoiceAdmission(work, options));
}
/** A nonblocking return must keep ownership through player exit and durable archive writes. */
export function holdVoiceAdmission(work: Promise<unknown>): void {
  const admission = context.getStore();
  if (!admission || admission.refs === 0) throw new UpdateBusyError();
  const release = retain(admission);
  void work.then(release).catch(() => console.error("[update-gate] unconfirmed completion; admission retained for recovery"));
}
/** Queued reads retain THEIR admission, rather than borrowing the previous read's async context. */
export function captureVoiceAdmission() {
  const admission = context.getStore();
  if (!admission || admission.refs === 0) throw new UpdateBusyError();
  const release = retain(admission);
  let released = false;
  return { run: <T>(work: () => T): T => context.run(admission, work), release: () => {
    if (!released) { released = true; release(); }
  } };
}
export function withFreshVoiceAdmission<T>(work: () => T): T {
  return context.exit(() => withVoiceAdmission(work));
}
export type ParticipantProof = (state: UpdateGateState) => boolean;
/** Trusted updater API, never a raw-client assertion. Proof executes synchronously under G1's lock. */
export function updateVoiceGate(command: unknown, verify?: ParticipantProof, env: NodeJS.ProcessEnv = process.env,
  options: { throwOnContention?: boolean } = {}): UpdateGateTransition {
  return safeGateLock<UpdateGateTransition>(path => {
    const current = snapshot(path);
    if (!current) return { kind: "REFUSED", reason: "UNKNOWN" };
    const result = transitionUpdateGate(current.state, command);
    if (result.kind === "APPLIED" && (result.state.kind === "PREPARED" || result.state.kind === "COMMITTED" ||
      (current.state.kind === "COMMITTED" && result.state.kind === "OPEN")) &&
      (current.active.length !== 0 || verify?.(current.state) !== true)) return { kind: "REFUSED", reason: "UNKNOWN" };
    if (result.kind === "APPLIED") persistUpdateGateState(path, result.state);
    return result;
  }, { kind: "REFUSED", reason: "UNKNOWN" }, env, options.throwOnContention === true, false);
}
/** G3/updater supplies live identity, handoff, archive-durability and competing-owner evidence.
 * Installers may request the acquisition error so EEXIST is never confused with a fault. */
export function acknowledgeVoiceDrain(lease: UpdateGateLease, verify: ParticipantProof,
  options: { throwOnContention?: boolean } = {}) {
  return safeGateLock(path => {
    const current = snapshot(path);
    if (!current || current.state.kind === "OPEN" || current.active.length ||
      transitionUpdateGate(current.state, { kind: "REQUEST", lease }).kind !== "UNCHANGED" || verify(current.state) !== true) return null;
    return { lease, activeOperations: 0 as const, openArchives: 0 as const };
  }, null, process.env, options.throwOnContention === true, false);
}
