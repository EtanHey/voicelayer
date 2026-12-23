import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { getStateDir, safeWriteFileSync } from "./paths";

/**
 * The polish server this daemon spawned, while it may still be alive. Written
 * at spawn and removed once its exit is observed. A daemon that quits without
 * confirming the exit leaves it behind, and the installer then refuses to go
 * on as if every participant had exited (w45 B1). Only our own child is ever
 * named here, never an adopted or foreign owner of 8080.
 */
export function polishChildMarkerPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getStateDir(env), "polish-server-child.json");
}

/** `ps lstart` (24 characters): survives the exec into Python.app, unlike `comm`. */
export function sampleProcessStart(pid: number): string | null {
  try {
    const result = Bun.spawnSync(["/bin/ps", "-p", String(pid), "-o", "lstart="], {
      env: process.env, stdout: "pipe", stderr: "pipe", timeout: 1000,
    });
    const start = result.stdout.toString().trim();
    return result.exitCode === 0 && start ? start.slice(0, 24) : null;
  } catch { return null; }
}

export function recordPolishChild(pid: number, start: string | null): void {
  try {
    if (!start) return;
    const path = polishChildMarkerPath();
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    safeWriteFileSync(path, JSON.stringify({ pid, start }) + "\n");
  } catch { /* best effort: a missing marker only loses the installer's extra check */ }
}

/** Remove the marker only if it still names this child. */
export function clearPolishChild(pid: number): void {
  try {
    const path = polishChildMarkerPath();
    if (JSON.parse(readFileSync(path, "utf8"))?.pid === pid) rmSync(path, { force: true });
  } catch { /* absent or unreadable: nothing of ours to clear */ }
}

/**
 * Installer side. True when no marked child is alive; false while the marked
 * child (same pid and start time) still runs; UNKNOWN when it cannot be read.
 * `identity` returns `ps lstart= comm=` or null for a dead pid.
 */
export function polishChildExited(identity: (pid: number) => string | null): boolean | "UNKNOWN" {
  let marker: { pid?: unknown; start?: unknown };
  try { marker = JSON.parse(readFileSync(polishChildMarkerPath(), "utf8")); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? true : "UNKNOWN"; }
  if (typeof marker.pid !== "number" || !Number.isSafeInteger(marker.pid) || marker.pid <= 0 ||
      typeof marker.start !== "string") return "UNKNOWN";
  let current: string | null;
  try { current = identity(marker.pid); } catch { return "UNKNOWN"; }
  // Dead, or the pid now belongs to a process born at another time.
  return current === null || current.slice(0, 24) !== marker.start;
}
