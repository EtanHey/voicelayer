import { assertTestIsolation, requireIsolatedOverride } from "./test-isolation";
/**
 * Centralized path constants for VoiceLayer temp files.
 *
 * The state directory holds private media and stop/cancel signals.
 * Sockets and the session lock use the ephemeral root.
 *
 * AIDEV-NOTE: Architecture inversion (Phase 0): SOCKET_PATH is now a fixed
 * well-known path. VoiceBar listens on it as a persistent server. MCP servers
 * connect as clients. No more discovery file.
 *
 * Per-session random token is still used for STOP_FILE and LOCK_FILE to
 * prevent cross-process spoofing of stop signals.
 *
 * All modules import paths from here to prevent drift.
 */

import { closeSync, constants, existsSync, fchmodSync, fstatSync, ftruncateSync,
  lstatSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "fs";
import { randomBytes } from "crypto";
import { homedir } from "os";
import { join, resolve } from "path";

const VOICE_DISABLED_OVERRIDE_ENV = "QA_VOICE_DISABLE_FLAG_PATH";
// AIDEV-NOTE: R-014 (test isolation on a live host). `bun test` used to write
// its stop/cancel signals, ring-buffer MP3s and session locks straight into the
// paths a resident VoiceBar is reading — three of Etan's live dictations were
// cancelled on 2026-09-06 seconds after a suite run. These two roots redirect
// EVERY path this module produces, so the test preload can point the whole
// process tree at a per-run tree under the worktree. Read once at module load
// because most exports below are module-level consts.
const TMP_ROOT_OVERRIDE_ENV = "VOICELAYER_TMP_ROOT";
const STATE_DIR_OVERRIDE_ENV = "VOICELAYER_STATE_DIR";
// AIDEV-NOTE: R-013 requires dev/agent instances to isolate their sockets from
// live dictation; canonical VOICELAYER_* names win over legacy QA_VOICE_* aliases.
const SOCKET_OVERRIDE_ENVS = [
  "VOICELAYER_SOCKET_PATH",
  "QA_VOICE_SOCKET_PATH",
] as const;
const MCP_SOCKET_OVERRIDE_ENVS = [
  "VOICELAYER_MCP_SOCKET_PATH",
  "QA_VOICE_MCP_SOCKET_PATH",
] as const;
const MCP_HEARTBEAT_OVERRIDE_ENV = "QA_VOICE_MCP_HEARTBEAT_PATH";
const MCP_PID_OVERRIDE_ENV = "QA_VOICE_MCP_PID_PATH";
const RETAINED_RECORDING_OVERRIDE_ENV = "QA_VOICE_RETAINED_RECORDING_PATH";
const RECORDING_STATE_OVERRIDE_ENV = "QA_VOICE_RECORDING_STATE_PATH";
const RECORDING_HOLD_OVERRIDE_ENV = "QA_VOICE_RECORDING_HOLD_PATH";
export const DISABLE_VOICELAYER = "DISABLE_VOICELAYER";

/** Default ephemeral root. `VOICELAYER_TMP_ROOT` replaces it wholesale. */
export const DEFAULT_TMP_ROOT = "/tmp";

/** Default state root. `VOICELAYER_STATE_DIR` replaces it wholesale. */
export function defaultStateDir(): string {
  assertTestIsolation();
  return join(homedir(), ".local", "state", "voicelayer");
}

export function getTmpRoot(env: NodeJS.ProcessEnv = process.env): string {
  requireIsolatedOverride(env, TMP_ROOT_OVERRIDE_ENV);
  const value = env[TMP_ROOT_OVERRIDE_ENV]?.trim();
  return value ? value : DEFAULT_TMP_ROOT;
}

export function getStateDir(env: NodeJS.ProcessEnv = process.env): string {
  requireIsolatedOverride(env, STATE_DIR_OVERRIDE_ENV);
  const value = env[STATE_DIR_OVERRIDE_ENV]?.trim();
  return value ? value : defaultStateDir();
}

/** Re-creatable assets belong beside models, outside backed-up user state. */
export function getCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  requireIsolatedOverride(env, "XDG_CACHE_HOME");
  return join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "voicelayer");
}

/** Dedicated update admission gate; never reuse session-booking locks. */
export function updateGateFilePath(env: NodeJS.ProcessEnv = process.env): string {
  requireIsolatedOverride(env, "VOICELAYER_UPDATE_GATE_PATH");
  return env.VOICELAYER_UPDATE_GATE_PATH?.trim() || join(getStateDir(env), "update-gate.json");
}

export function bootstrapDiagnosticPath(env: NodeJS.ProcessEnv = process.env): string {
  requireIsolatedOverride(env, "VOICELAYER_BOOTSTRAP_DIAG_PATH");
  return env.VOICELAYER_BOOTSTRAP_DIAG_PATH || join(homedir(), "Library/Logs/voicelayer/voicebar-err.log");
}

/** Persistent recording archive; test runs must supply their own archive root. */
export function getRecordingsArchiveRoot(env: NodeJS.ProcessEnv = process.env): string {
  requireIsolatedOverride(env, "QA_VOICE_RECORDINGS_DIR");
  return env.QA_VOICE_RECORDINGS_DIR || join(homedir(), ".local", "share", "voicelayer", "recordings");
}

/** True when nothing has redirected the ephemeral root away from /tmp. */
export function isDefaultTmpRoot(env: NodeJS.ProcessEnv = process.env): boolean {
  return !env[TMP_ROOT_OVERRIDE_ENV]?.trim();
}

/** True when nothing has redirected the state root away from ~/.local/state. */
export function isDefaultStateDir(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return !env[STATE_DIR_OVERRIDE_ENV]?.trim();
}

/** Ephemeral root for sockets, TTS generation and flag files. */
export const TMP_ROOT: string = getTmpRoot();

/**
 * User-owned state directory for security-sensitive files.
 * ~/.local/state/voicelayer/ — only writable by the current user,
 * unlike /tmp which is world-writable.
 */
export const STATE_DIR: string = getStateDir();

// Ensure both roots exist on module load. /tmp already does; an overridden root
// generally does not, and every export below assumes its parent is present.
if (!isDefaultTmpRoot()) {
  mkdirSync(TMP_ROOT, { recursive: true, mode: 0o700 });
}
mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });

const MEDIA_DIR = join(STATE_DIR, "media");

function ensureOwnedDirectory(path: string, forbidden: number): void {
  let info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    info = lstatSync(path);
  }
  if (!info.isDirectory() || info.uid !== process.getuid?.()) throw new Error("Private media directory unavailable");
  if ((info.mode & forbidden) || (info.mode & 0o700) !== 0o700) {
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      if (fstatSync(fd).uid !== process.getuid?.()) throw new Error("Expected an owner-managed folder");
      fchmodSync(fd, 0o700);
    } finally { closeSync(fd); }
  }
}

// Capture and recovery can run even when the decoder workspace is unavailable.
try { requireMediaDirectory(); }
catch { console.error("[voicelayer] Could not prepare private media directory"); }

export function requireMediaDirectory(): void {
  assertTestIsolation();
  ensureOwnedDirectory(STATE_DIR, 0o022);
  ensureOwnedDirectory(MEDIA_DIR, 0o077);
}

export function sweepDecoderCopies(): void {
  const cutoff = Date.now() - 3 * 86_400_000;
  let failed = false;
  try {
    requireMediaDirectory();
    const reserved = [retainedRecordingFilePath(), thinkingFilePath()].map(file => resolve(file).toLowerCase());
    for (const name of readdirSync(MEDIA_DIR)) {
      if (!name.startsWith("voicelayer-recording-") || !name.endsWith(".wav")) continue;
      try {
        const path = join(MEDIA_DIR, name);
        if (reserved.includes(resolve(path).toLowerCase())) continue;
        const info = lstatSync(path);
        if (info.isFile() && info.uid === process.getuid?.() && info.mtimeMs < cutoff) unlinkSync(path);
      } catch { failed = true; }
    }
  } catch { failed = true; }
  if (failed) console.error("[voicelayer] Cleanup of old decoder copies was incomplete");
}

export function writeOwnerFile(path: string, data: string | Uint8Array, appendHeader?: string): void {
  assertTestIsolation();
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const fd = openSync(path, flags | (appendHeader ? constants.O_APPEND : 0), 0o600);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1) {
      throw new Error("Expected an owner-managed regular file");
    }
    if ((info.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
    if (!appendHeader) ftruncateSync(fd);
    else if (!info.size) writeFileSync(fd, appendHeader);
    writeFileSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

export function readHistoryText(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("Expected a regular history file");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

// Simple path join — avoids importing node:path just for concatenation
function tmpPath(name: string): string {
  assertTestIsolation();
  return `${TMP_ROOT}/${name}`;
}

function readOverride(
  name: string,
  fallback: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  assertTestIsolation();
  const value = env[name]?.trim();
  return value ? value : fallback;
}

function readOverrideAliased(
  names: readonly string[],
  fallback: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  assertTestIsolation();
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return fallback;
}

function firstOverrideValue(
  names: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  assertTestIsolation();
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return null;
}

/**
 * Per-session random token (16 hex chars = 8 random bytes).
 * Generated once at module load time. Used for stop/lock files.
 */
export const SESSION_TOKEN: string = randomBytes(8).toString("hex");

/** Session lock file — prevents mic conflicts between Claude sessions. */
export const LOCK_FILE = tmpPath(`voicelayer-session-${SESSION_TOKEN}.lock`);

/** Stop signal file — touch to end current recording or playback. In STATE_DIR (not /tmp) to prevent symlink attacks. */
export const STOP_FILE = join(STATE_DIR, `stop-${SESSION_TOKEN}`);

/** Cancel signal file — set alongside STOP_FILE to discard recording (skip transcription). */
export const CANCEL_FILE = join(STATE_DIR, `cancel-${SESSION_TOKEN}`);

function heartbeatPathBesidePid(pidPath: string): string {
  return pidPath.endsWith(".pid")
    ? `${pidPath.slice(0, -".pid".length)}.heartbeat`
    : `${pidPath}.heartbeat`;
}

/**
 * Event-loop heartbeat consumed by VoiceBar's owned-daemon watchdog.
 *
 * Isolated MCP sockets/PID files must not share the live heartbeat. A second
 * writer on the production path looks like a frozen owned child, and VoiceBar
 * will SIGKILL the daily-driver daemon.
 */
export function mcpHeartbeatFilePath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  assertTestIsolation();
  const explicit = env[MCP_HEARTBEAT_OVERRIDE_ENV]?.trim();
  if (explicit) return explicit;
  const pidOverride = env[MCP_PID_OVERRIDE_ENV]?.trim();
  if (pidOverride) return heartbeatPathBesidePid(pidOverride);
  const socketOverride = firstOverrideValue(MCP_SOCKET_OVERRIDE_ENVS, env);
  if (socketOverride) return `${socketOverride}.heartbeat`;
  return `${getStateDir(env)}/voicelayer-mcp.heartbeat`;
}

/** Cross-process recording state — lets speaker output gates see VoiceBar captures. */
export function recordingStateFilePath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return readOverride(
    RECORDING_STATE_OVERRIDE_ENV,
    join(getStateDir(env), "recording-state.json"),
    env,
  );
}

/** Cross-process VAD hold flag — suppresses only silence-driven auto-close. */
export function recordingHoldFilePath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return readOverride(
    RECORDING_HOLD_OVERRIDE_ENV,
    join(getStateDir(env), "recording-hold"),
    env,
  );
}

/** TTS audio file prefix — each speak() call generates a unique file. */
export function ttsFilePath(pid: number, counter: number): string {
  return tmpPath(`voicelayer-tts-${pid}-${counter}.mp3`);
}

/** Recording audio file — temporary WAV for STT transcription. */
export function recordingFilePath(pid: number, timestamp: number): string {
  assertTestIsolation();
  return join(MEDIA_DIR, `voicelayer-recording-${pid}-${timestamp}.wav`);
}

/** Retained WAV for "retranscribe last capture". */
export function retainedRecordingFilePath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return readOverride(
    RETAINED_RECORDING_OVERRIDE_ENV,
    `${getTmpRoot(env)}/voicelayer-last-recording.wav`,
    env,
  );
}

/** Dictations that are not in the archive yet, one WAV each. `src/kept-takes.ts` archives and removes them. */
export function keptTakesDirectory(): string {
  return join(getStateDir(), "kept-takes");
}

/** Polish-surface metadata bound to the retained WAV. */
export function retainedRecordingMetadataFilePath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return `${retainedRecordingFilePath(env)}.metadata.json`;
}

/** Ring buffer history file — JSON array of last 20 TTS entries. */
export const TTS_HISTORY_FILE = join(MEDIA_DIR, "voicelayer-history.json");

export function thinkingFilePath(): string {
  requireIsolatedOverride(process.env, "QA_VOICE_THINK_FILE");
  return process.env.QA_VOICE_THINK_FILE || join(MEDIA_DIR, "voicelayer-thinking.md");
}

/** Ring buffer audio file — persistent MP3 for replay. */
export function ttsHistoryFilePath(index: number): string {
  assertTestIsolation();
  return join(MEDIA_DIR, `voicelayer-history-${index}.mp3`);
}

/** TTS disabled flag file — when present, TTS output is suppressed. */
export const TTS_DISABLED_FILE = tmpPath(".claude_tts_disabled");

/** Mic disabled flag file — when present, mic recording is suppressed. */
export const MIC_DISABLED_FILE = tmpPath(".claude_mic_disabled");

/** Combined voice disabled flag — checked by CC PreToolUse hook to block all voice tools. */
export const VOICE_DISABLED_FILE = tmpPath(".claude_voice_disabled");

/** Dedicated daemon disable flag — polled by the MCP daemon to exit cleanly. */
export function getVoiceDisabledFilePath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return readOverride(
    VOICE_DISABLED_OVERRIDE_ENV,
    `${getTmpRoot(env)}/.voicelayer-daemon-disabled`,
    env,
  );
}

export function isVoicelayerDisabled(options?: {
  env?: NodeJS.ProcessEnv;
  flagFilePath?: string;
}): boolean {
  const env = options?.env ?? process.env;
  if (env[DISABLE_VOICELAYER]?.trim() === "1") {
    return true;
  }
  const flagFilePath = options?.flagFilePath ?? getVoiceDisabledFilePath(env);
  return existsSync(flagFilePath);
}

/**
 * Unix domain socket path for VoiceBar IPC.
 * VoiceBar listens here as a persistent server. MCP servers connect as clients.
 * Tests and diagnostics must override this; otherwise they can attach to the
 * production VoiceBar and race record/stop commands.
 */
export function getVoiceBarSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  return readOverrideAliased(
    SOCKET_OVERRIDE_ENVS,
    `${getTmpRoot(env)}/voicelayer.sock`,
    env,
  );
}

export function isDefaultVoiceBarSocketPath(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return firstOverrideValue(SOCKET_OVERRIDE_ENVS, env) === null;
}

export const SOCKET_PATH = getVoiceBarSocketPath();

/**
 * MCP daemon socket path.
 * The daemon listens here for MCP clients (via socat).
 * Separate from SOCKET_PATH so Voice Bar can keep serving on voicelayer.sock.
 */
export function getMcpSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  return readOverrideAliased(
    MCP_SOCKET_OVERRIDE_ENVS,
    `${getTmpRoot(env)}/voicelayer-mcp.sock`,
    env,
  );
}

export function getMcpSocketOverridePath(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  return firstOverrideValue(MCP_SOCKET_OVERRIDE_ENVS, env);
}

export function isDefaultMcpSocketPath(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return firstOverrideValue(MCP_SOCKET_OVERRIDE_ENVS, env) === null;
}

/**
 * A daemon may own VoiceBar commands when both socket sides use the same
 * environment: either both defaults or a fully isolated pair. A one-sided
 * override could bridge an isolated process into the resident stack.
 */
export function shouldAcceptVoiceBarCommands(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return isDefaultVoiceBarSocketPath(env) === isDefaultMcpSocketPath(env);
}

export const MCP_SOCKET_PATH = getMcpSocketPath();

/**
 * Standalone daemon PID file.
 * Separate from MCP_PID_FILE so daemon and MCP can coexist.
 */
export const DAEMON_PID_FILE = tmpPath("voicelayer-daemon.pid");

/**
 * Safe write that refuses to follow symlinks.
 * Prevents symlink attacks on predictable /tmp paths (S1 security fix).
 */
export function safeWriteFileSync(filePath: string, content: string): void {
  assertTestIsolation();
  if (existsSync(filePath)) {
    try {
      const stat = lstatSync(filePath);
      if (stat.isSymbolicLink()) {
        console.error(
          `[voicelayer] Refusing to write: ${filePath} is a symlink`,
        );
        return;
      }
    } catch {}
  }
  writeFileSync(filePath, content, { mode: 0o600 });
}
