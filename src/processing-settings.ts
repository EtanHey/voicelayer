import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { STATE_DIR, getStateDir, safeWriteFileSync } from "./paths";

/**
 * Settings → Models → Processing toggles, persisted for the daemon (P1).
 *
 * AIDEV-NOTE: precedence is env (when DEFINED, even empty) > this file >
 * built-in default. The pipeline's parsers stay pure and env-shaped;
 * `processingEnv()` overlays the file under the environment, so every read
 * site must pass `processingEnv()` instead of `process.env` (a source-scan
 * test enforces it). Only keys the user set are written, so an untouched
 * toggle follows future default changes. Keys no longer in PROCESSING_KEYS
 * (the removed `smart_boundaries`) are ignored on read and dropped on write.
 */
export type ProcessingKey =
  | "model_polish"
  | "outro_gate"
  | "smart_chunks"
  | "pause_paragraphs"
  | "coherent_paragraphs";

export const PROCESSING_KEYS: readonly ProcessingKey[] = [
  "model_polish",
  "outro_gate",
  "smart_chunks",
  "pause_paragraphs",
  "coherent_paragraphs",
];

export const PROCESSING_ENV_VARS: Record<ProcessingKey, string> = {
  model_polish: "QA_VOICE_STT_POLISH",
  outro_gate: "VOICELAYER_STT_OUTRO_GATE",
  smart_chunks: "VOICELAYER_STT_SMART_CHUNKS",
  pause_paragraphs: "VOICELAYER_STT_PAUSE_PARAGRAPHS",
  coherent_paragraphs: "VOICELAYER_STT_COHERENT_PARAGRAPHS",
};

type Env = Record<string, string | undefined>;
export type ProcessingSettings = Partial<Record<ProcessingKey, boolean>>;

export function processingSettingsPath(env: Env = process.env): string {
  return env.VOICELAYER_PROCESSING_SETTINGS_PATH?.trim() ||
    join(env.VOICELAYER_TEST_ISOLATED === "1" ? getStateDir(env) : STATE_DIR, "processing-settings.json");
}

function preserveUnreadableSettings(path: string): void {
  if (!lstatSync(path).isFile()) throw new Error("Processing settings must be a regular file");
  // Reserve exclusively: rename alone would replace an earlier backup.
  const base = `${path}.corrupt-${Date.now()}`;
  let backup = base;
  try {
    writeFileSync(backup, "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    backup = `${base}-${crypto.randomUUID()}`;
    writeFileSync(backup, "", { flag: "wx", mode: 0o600 });
  }
  try {
    renameSync(path, backup);
  } catch (error) {
    rmSync(backup, { force: true });
    throw error;
  }
}

function readFile(env: Env, forUpdate = false): Record<string, unknown> {
  const path = processingSettingsPath(env); // Resolve outside catch: isolation failures are fatal.
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (error) {
    if (forUpdate && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(content);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid processing settings");
    return parsed as Record<string, unknown>;
  } catch {
    // Reads stay side-effect free. An edit must preserve the old bytes first.
    if (forUpdate) preserveUnreadableSettings(path);
    return {};
  }
}

/** The toggles the user set. A value of the wrong type is ignored (that key keeps its default). */
export function readProcessingSettings(env: Env = process.env): ProcessingSettings {
  const raw = readFile(env);
  const settings: ProcessingSettings = {};
  for (const key of PROCESSING_KEYS) {
    const value = raw[key];
    if (key === "model_polish") {
      if (value === "on" || value === "off") settings[key] = value === "on";
    } else if (typeof value === "boolean") {
      settings[key] = value;
    }
  }
  return settings;
}

export function setProcessingSetting(
  key: ProcessingKey,
  value: boolean,
  env: Env = process.env,
): void {
  const raw = readFile(env, true);
  const next: Record<string, unknown> = { version: 1 };
  for (const known of PROCESSING_KEYS) {
    if (known in raw) next[known] = raw[known];
  }
  next[key] = key === "model_polish" ? (value ? "on" : "off") : value;
  next.updated_at = new Date().toISOString();
  // Temp file + rename: a crash mid-write must never leave partial JSON, which
  // would read as {} and silently reset every toggle to its default.
  const path = processingSettingsPath(env);
  const tmp = `${path}.${process.pid}.tmp`;
  safeWriteFileSync(tmp, JSON.stringify(next, null, 2) + "\n");
  try {
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/** `base`, with each file setting filled in as the env string its parser reads, where `base` leaves it unset. */
export function processingEnv(base: Env = process.env): Env {
  const settings = readProcessingSettings(base);
  const overlay: Env = {};
  for (const key of PROCESSING_KEYS) {
    const value = settings[key];
    if (value === undefined || base[PROCESSING_ENV_VARS[key]] !== undefined) continue;
    overlay[PROCESSING_ENV_VARS[key]] = key === "model_polish"
      ? (value ? "on" : "off")
      : (value ? "1" : "0");
  }
  return { ...base, ...overlay };
}
