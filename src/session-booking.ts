/**
 * Session-level voice booking — lockfile-based mutex for mic/speaker access.
 *
 * A booking belongs to this process's token. An idle legacy client must not
 * prevent a separate daemon from starting dictation.
 *
 * Lockfile: /tmp/voicelayer-session-{TOKEN}.lock
 * Stop signal: ~/.local/state/voicelayer/stop-{TOKEN} (touch to end current recording)
 */

import { closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, writeFileSync, unlinkSync } from "fs";
import { LOCK_FILE, STOP_FILE, CANCEL_FILE, safeWriteFileSync } from "./paths";

/** Maximum age for a lock before it's considered orphaned (5 minutes). */
export const ORPHAN_TIMEOUT_MS = 5 * 60 * 1000;
let voiceMaintenanceActive = false;
let releaseMaintenanceForCapture: (() => void) | null = null;

export const EXTERNAL_VOICE_SESSION_REASON = "Another app is using the voice session";

/** Capture has priority over a Settings unload, including its temporary booking. */
export function yieldVoiceMaintenanceToCapture(): void {
  releaseMaintenanceForCapture?.();
}

export interface SessionLock {
  pid: number;
  sessionId: string;
  startedAt: string;
}

/**
 * Check if a process is alive.
 * ESRCH = no such process (dead). EPERM = exists but can't signal (alive, not ours).
 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    // ESRCH means process doesn't exist — it's dead
    const code =
      err instanceof Object && "code" in err
        ? (err as { code: string }).code
        : undefined;
    if (code === "ESRCH") return false;
    // EPERM means process exists but we can't signal it — it's alive
    return true;
  }
}

/**
 * Read the current lock file. Returns null if no lock or file is invalid.
 */
function readLock(): SessionLock | null {
  if (!existsSync(LOCK_FILE)) return null;
  try {
    const raw: unknown = JSON.parse(readFileSync(LOCK_FILE, "utf-8"));
    if (
      typeof raw === "object" &&
      raw !== null &&
      "pid" in raw &&
      typeof (raw as Record<string, unknown>).pid === "number" &&
      "sessionId" in raw &&
      typeof (raw as Record<string, unknown>).sessionId === "string" &&
      "startedAt" in raw &&
      typeof (raw as Record<string, unknown>).startedAt === "string"
    ) {
      const r = raw as Record<string, unknown>;
      return {
        pid: r.pid as number,
        sessionId: r.sessionId as string,
        startedAt: r.startedAt as string,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Check and clean stale locks. A lock is stale if:
 *   1. The owning PID is dead, OR
 *   2. The lock is older than ORPHAN_TIMEOUT_MS (handles PID reuse / hung processes)
 *
 * Our own locks (same PID) are never cleaned by timeout.
 */
export function cleanStaleLock(): boolean {
  const lock = readLock();
  if (!lock) return false;

  // Dead PID — always clean immediately
  if (!isProcessAlive(lock.pid)) {
    try {
      unlinkSync(LOCK_FILE);
    } catch {}
    return true;
  }

  // Alive PID but not ours — check age
  if (lock.pid !== process.pid) {
    const lockAge = Date.now() - new Date(lock.startedAt).getTime();
    if (lockAge > ORPHAN_TIMEOUT_MS) {
      try {
        unlinkSync(LOCK_FILE);
      } catch {}
      return true;
    }
  }

  return false;
}

/**
 * Book a voice session. Returns success or error message.
 */
export function bookVoiceSession(sessionId?: string): {
  success: boolean;
  error?: string;
  lock?: SessionLock;
} {
  if (voiceMaintenanceActive) {
    return { success: false, error: "whisper unload in progress" };
  }
  // Clean stale locks first
  cleanStaleLock();

  const existing = readLock();
  if (existing) {
    // Already booked by us?
    if (existing.pid === process.pid) {
      return { success: true, lock: existing };
    }
    return {
      success: false,
      error: `Line is busy — voice booked by session ${existing.sessionId} (PID ${existing.pid}) since ${existing.startedAt}`,
    };
  }

  const lock: SessionLock = {
    pid: process.pid,
    sessionId: sessionId || `mcp-${process.pid}`,
    startedAt: new Date().toISOString(),
  };

  try {
    const receipt = openSync(LOCK_FILE, "wx", 0o600);
    try {
      writeFileSync(receipt, JSON.stringify(lock, null, 2));
    } catch (error) {
      // A short write can leave an unreadable receipt. Only remove the inode
      // we exclusively created, never a replacement or another owner's file.
      const created = fstatSync(receipt);
      const current = lstatSync(LOCK_FILE, { throwIfNoEntry: false });
      if (current?.dev === created.dev && current.ino === created.ino) unlinkSync(LOCK_FILE);
      throw error;
    } finally {
      closeSync(receipt);
    }
    return { success: true, lock };
  } catch (err: unknown) {
    // Another process grabbed the lock between our check and write
    const code =
      err instanceof Object && "code" in err
        ? (err as { code: string }).code
        : undefined;
    if (code === "EEXIST") {
      const winner = readLock();
      return {
        success: false,
        error: `Line is busy — voice booked by session ${winner?.sessionId ?? "unknown"} (race condition)`,
      };
    }
    throw err instanceof Error ? err : new Error(String(err));
  }
}

/**
 * Release the voice session lock. Only releases if we own it.
 */
export function releaseVoiceSession(): void {
  if (voiceMaintenanceActive) return;
  const lock = readLock();
  if (lock && lock.pid === process.pid) {
    try {
      unlinkSync(LOCK_FILE);
    } catch {}
  }
  // Also clean stop signal
  clearStopSignal();
}

/** Reserve maintenance without mistaking our session-long booking for active work. */
export function reserveVoiceMaintenance(isBusy: () => boolean): (() => void) | null {
  if (voiceMaintenanceActive || isBusy()) return null;
  const booking = isVoiceBooked();
  if (booking.booked && !booking.ownedByUs) return null;
  const createdLock = !booking.booked;
  if (createdLock && !bookVoiceSession(`whisper-unload-${process.pid}`).success) return null;
  voiceMaintenanceActive = true;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    voiceMaintenanceActive = false;
    if (releaseMaintenanceForCapture === release) releaseMaintenanceForCapture = null;
    if (createdLock) releaseVoiceSession();
  };
  releaseMaintenanceForCapture = release;
  return release;
}

/**
 * Check if voice is currently booked and by whom.
 */
export function isVoiceBooked(): {
  booked: boolean;
  ownedByUs: boolean;
  owner?: SessionLock;
} {
  cleanStaleLock();
  const lock = readLock();
  if (!lock) return { booked: false, ownedByUs: false };
  return {
    booked: true,
    ownedByUs: lock.pid === process.pid,
    owner: lock,
  };
}

/**
 * Check if a stop signal has been sent (user touched /tmp/voicelayer-stop).
 */
export function hasStopSignal(): boolean {
  return existsSync(STOP_FILE);
}

/**
 * Clear the stop signal file.
 */
export function clearStopSignal(): void {
  if (existsSync(STOP_FILE)) {
    try {
      unlinkSync(STOP_FILE);
    } catch {}
  }
}

/**
 * Check if a cancel signal has been sent (recording should be discarded).
 */
export function hasCancelSignal(): boolean {
  return existsSync(CANCEL_FILE);
}

/**
 * Set the cancel signal (used by cancel command handler).
 */
export function setCancelSignal(): void {
  safeWriteFileSync(CANCEL_FILE, `cancel at ${new Date().toISOString()}`);
}

/**
 * Clear the cancel signal file.
 */
export function clearCancelSignal(): void {
  if (existsSync(CANCEL_FILE)) {
    try {
      unlinkSync(CANCEL_FILE);
    } catch {}
  }
}

/**
 * Release lock + clean up on process exit.
 */
function cleanup() {
  releaseVoiceSession();
}

// Libraries clean up resources; entry points own exit after asynchronous teardown.
process.on("SIGTERM", cleanup);
process.on("SIGINT", cleanup);
process.on("exit", cleanup);
