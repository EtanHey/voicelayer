import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync, renameSync, rmSync } from "fs";
import { join } from "path";
import { getStateDir, safeWriteFileSync } from "./paths";

type Env = Record<string, string | undefined>;
const DEFAULT_SECONDS = 600;
/** Lead decision D1 (2.4.18): models leave memory after 30 minutes with no keyboard, mouse or voice use. */
export const DEFAULT_AWAY_SECONDS = 1800;
const validSeconds = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 2_147_483;
const settingsPath = (env: Env) => env.VOICELAYER_MODEL_SETTINGS_PATH?.trim() || join(getStateDir(env), "model-residency.json");

/** away_unload_seconds stays undefined unless saved, so an unset threshold follows the default (never frozen into the file). */
function savedResidency(env: Env): { idle_unload_seconds: number; unload_when_idle?: boolean; clone_keep_warm?: boolean; away_unload_seconds?: number } {
  const path = settingsPath(env);
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (raw && typeof raw === "object") return {
      idle_unload_seconds: "idle_unload_seconds" in raw && validSeconds(raw.idle_unload_seconds) ? raw.idle_unload_seconds : DEFAULT_SECONDS,
      unload_when_idle: "unload_when_idle" in raw && typeof raw.unload_when_idle === "boolean" ? raw.unload_when_idle : undefined,
      clone_keep_warm: "clone_keep_warm" in raw && typeof raw.clone_keep_warm === "boolean" ? raw.clone_keep_warm : undefined,
      away_unload_seconds: "away_unload_seconds" in raw && validSeconds(raw.away_unload_seconds) ? raw.away_unload_seconds : undefined,
    };
  } catch {}
  return { idle_unload_seconds: DEFAULT_SECONDS };
}

/** Defined overrides lock the row, including empty/invalid values. The existing
 * timeout override retains its opt-in idle eviction behavior. */
export function modelIdlePolicy(env: Env = process.env) {
  const envVar = env.VOICELAYER_MODEL_UNLOAD_WHEN_IDLE !== undefined ? "VOICELAYER_MODEL_UNLOAD_WHEN_IDLE"
    : env.VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS !== undefined ? "VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS" : null;
  return {
    unload_when_idle: envVar === "VOICELAYER_MODEL_UNLOAD_WHEN_IDLE"
      ? /^(1|true|on|yes)$/i.test(env[envVar]?.trim() ?? "")
      : envVar !== null || savedResidency(env).unload_when_idle === true,
    unload_when_idle_locked: envVar !== null,
    unload_when_idle_env_var: envVar,
  };
}

/** Absent and explicitly off differ for clone only. A timeout write must not manufacture an opt-out. */
export function cloneKeepWarm(env: Env = process.env): boolean {
  const policy = modelIdlePolicy(env);
  if (policy.unload_when_idle_locked) return !policy.unload_when_idle;
  const saved = savedResidency(env);
  return saved.clone_keep_warm ?? (saved.unload_when_idle === false);
}

function saveResidency(value: ReturnType<typeof savedResidency>, env: Env): void {
  const path = settingsPath(env), tmp = `${path}.${process.pid}.tmp`;
  safeWriteFileSync(tmp, JSON.stringify({ version: 1, ...value }) + "\n");
  try { renameSync(tmp, path); } finally { rmSync(tmp, { force: true }); }
}

export function setModelUnloadWhenIdle(value: boolean, env: Env = process.env): void {
  const policy = modelIdlePolicy(env);
  if (policy.unload_when_idle_locked) throw new Error(`set by ${policy.unload_when_idle_env_var}`);
  saveResidency({ ...savedResidency(env), unload_when_idle: value }, env);
}

export function modelIdleSeconds(env: Env = process.env): number {
  if (env.VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS !== undefined) {
    const raw = env.VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS;
    const value = /^\s*[0-9]+(\.[0-9]+)?\s*$/.test(raw) ? Number(raw) : NaN;
    return validSeconds(value) ? value : DEFAULT_SECONDS;
  }
  return savedResidency(env).idle_unload_seconds;
}

export function setModelIdleSeconds(seconds: number, env: Env = process.env): void {
  if (!validSeconds(seconds)) throw new Error("Model idle timeout must be positive and at most 2147483 seconds");
  saveResidency({ ...savedResidency(env), idle_unload_seconds: seconds }, env);
}

/** Seconds without keyboard, mouse or voice use before every voice model leaves memory.
 * Same precedence as the idle timeout: a defined env value wins (invalid falls back to the default). */
export function modelAwaySeconds(env: Env = process.env): number {
  if (env.VOICELAYER_MODEL_AWAY_UNLOAD_SECONDS !== undefined) {
    const raw = env.VOICELAYER_MODEL_AWAY_UNLOAD_SECONDS;
    const value = /^\s*[0-9]+(\.[0-9]+)?\s*$/.test(raw) ? Number(raw) : NaN;
    return validSeconds(value) ? value : DEFAULT_AWAY_SECONDS;
  }
  return savedResidency(env).away_unload_seconds ?? DEFAULT_AWAY_SECONDS;
}

export function setModelAwaySeconds(seconds: number, env: Env = process.env): void {
  if (!validSeconds(seconds)) throw new Error("Away threshold must be positive and at most 2147483 seconds");
  saveResidency({ ...savedResidency(env), away_unload_seconds: seconds }, env);
}

let modelUsers = 0;
let lastModelUseAt = -Infinity;
/** Any model request in flight in this process (recognizer, polish, clone synthesis). */
export function anyModelInUse(): boolean { return modelUsers > 0; }
/** Wall-clock ms of the last model request start or finish; -Infinity before the first. */
export function lastModelUseMs(): number { return lastModelUseAt; }
const maintenance = new AsyncLocalStorage<true>();
/** Run presence maintenance (a warm-up and its retries): model uses inside still count as in use, so nothing
 * unloads a model mid-load, but they never advance the away clock. A retry is not someone using voice. */
export function asPresenceMaintenance<T>(work: () => Promise<T>): Promise<T> { return maintenance.run(true, work); }

/** Count one model request for the away clock; the returned function ends it (idempotent). */
export function beginModelUse(now: () => number = Date.now): () => void {
  const human = maintenance.getStore() !== true;
  modelUsers++; if (human) lastModelUseAt = Math.max(lastModelUseAt, now());
  let ended = false;
  return () => {
    if (ended) return;
    ended = true; modelUsers--; if (human) lastModelUseAt = Math.max(lastModelUseAt, now());
  };
}

export class ModelResidency {
  private users = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private unloading: Promise<void> | null = null;
  private generation = 0;

  constructor(private readonly unload: () => Promise<void | boolean>, private readonly seconds: () => number = modelIdleSeconds, private readonly isBusy: () => boolean = () => false, private readonly idleEnabled: () => boolean = () => true) {}

  get inUse(): boolean { return this.users > 0; }
  refresh(): void { this.reset(); if (!this.users) this.arm(); }

  reset(): void { clearTimeout(this.timer); this.generation++; }

  async use<T>(work: () => Promise<T>): Promise<T> {
    this.reset();
    this.users++;
    const endUse = beginModelUse();
    try {
      if (this.unloading) await this.unloading;
      return await work();
    } finally {
      endUse();
      if (--this.users === 0) this.arm();
    }
  }

  private waitUntilIdle(generation: number): void {
    this.timer = setTimeout(() => {
      if (this.users || generation !== this.generation || !this.idleEnabled()) return;
      if (this.isBusy()) this.waitUntilIdle(generation);
      else this.arm();
    }, Math.min(1000, this.seconds() * 1000));
    this.timer.unref();
  }

  private arm(): void {
    if (!this.idleEnabled()) return;
    const generation = this.generation;
    this.timer = setTimeout(() => {
      if (this.users || generation !== this.generation || !this.idleEnabled()) return;
      if (this.isBusy()) { this.waitUntilIdle(generation); return; }
      this.unloading = Promise.resolve().then(this.unload).then((result) => {
        if (result === false && !this.users && generation === this.generation) this.arm();
      }).catch((error: unknown) => {
        console.error("[voicelayer] Model idle unload failed:", error);
        if (!this.users && generation === this.generation) this.arm();
      }).finally(() => { this.unloading = null; });
    }, this.seconds() * 1000);
    this.timer.unref();
  }
}
