/**
 * Models resident only while Etan is there (2.4.18 P1).
 *
 * Presence = the system HID idle time (keyboard and mouse, IOHIDSystem `HIDIdleTime`, readable by any
 * user process without Input Monitoring) combined with voice use (a take, an Ask, a read, a model
 * request), so pacing the room and talking to voice_ask with no keyboard counts as present.
 *
 *  - Away (HID idle and voice idle both >= the away threshold, nothing in flight): the recognizer
 *    (Parakeet or whisper) and the polish server leave memory, and the clone TTS engine drops its model
 *    (`POST /unload`). The engine process and its 8880 listener stay up: other clients (SpokenLayer
 *    read-aloud) call it directly, and a request there loads the model on demand. Voice use includes
 *    any client's synthesis on 8880, so someone listening to a read-aloud is present.
 *  - Return (the first keyboard or mouse input after parking, or voice use after it): recognizer, polish and
 *    optionally the clone warm up in the background. A request that arrives first loads what it needs on demand.
 *  - Boot while away (a login with no input, e.g. a headless Mac): no boot warm-up, and the clone
 *    engine's model is dropped as soon as VoiceBar reports the engine. Models load on the first request or input.
 *  - Never mid-take, mid-Ask, mid-read, or while a model request holds a model: every step rechecks
 *    `busy` and each unload path keeps its own guard.
 *
 * The daemon reads HID idle itself (not VoiceBar) so the decision, the busy guards and the owners of
 * every model sit in one process: no new socket event, nothing to resynchronise after a daemon restart.
 */
import { join } from "path";
import { getStateDir } from "./paths";

export interface PolishPressureGuard {
  /** Only the final spawn check may claim a take that joined before a warning. */
  allowed(waitingTake?: boolean): boolean;
  recoveryMs?: number;
}

export interface PresenceDeps {
  /** Kernel pressure level at a due background start. 1 = normal, null = unavailable. */
  readPressure?(): Promise<number | null>;
  /** Seconds since the last keyboard or mouse event; null when unreadable (then nothing unloads). */
  hidIdleSeconds(): number | null;
  awaySeconds(): number;
  /** Wall-clock milliseconds. */
  now(): number;
  /** Wall-clock ms of the last voice or model use; -Infinity when none. */
  lastVoiceActivityMs(): number;
  /** A take, Ask, read, synthesis or model request is in flight. */
  busy(): boolean;
  /** Something this daemon can unload is in memory. */
  anyResident(): boolean;
  /** Unload everything it can; each step rechecks busy. True when nothing unloadable is left. */
  park(): Promise<boolean>;
  /** Background warm-up of recognizer and clone. False when a step was refused or could not reach its
   * owner (a reply was speaking, VoiceBar not connected yet): the warm-up stays owed and is retried.
   * `retry` reruns only the steps still owed; a return (no `retry`) warms every step again.
   * Consult pressure only when a clone load could overlap the recognizer. */
  warm(retry?: boolean, underPressure?: () => Promise<boolean>): Promise<boolean>;
  /** Independent of recognizer admission. Retry a refusal on the next tick. */
  warmPolish?(pressure?: PolishPressureGuard): Promise<boolean>;
  /** A live clone engine of ours could not report its activity on the last read: a client may be
   * synthesizing on 8880 right now, so the park waits for a fresh sample. */
  cloneActivityUnknown?(): boolean;
  log(event: string, fields?: Record<string, unknown>): void;
}

export type PresenceTick = "unknown" | "present" | "voice-active" | "busy" | "parked" | "park-incomplete" | "warming" | "pending" | "backoff" | "deferred";

/** After an incomplete park (a guard refused), wait this long before trying again. */
export const PARK_RETRY_MS = 60_000;
// Clear the entire five-minute persistence window, including its boundary.
const PRESSURE_QUIET_MS = 6 * 60_000;

export class PresenceResidency {
  private parked = false;
  private inflight: Promise<unknown> | null = null;
  private nextParkAt = -Infinity;
  private warmOwed = false;
  private polishOwed = false;
  private polishWork: Promise<void> | null = null;
  private pressureRetryAt = -Infinity;
  private pressureAt = -Infinity;
  private pressureGeneration = 0;
  private criticalGeneration = 0;
  private parkGeneration = 0;
  private recovering = false;
  /** When the current park finished; voice use after it is a return even with no keyboard. */
  private parkedAt = -Infinity;
  /** A park is being held back for unknown clone activity (logged once per streak). */
  private parkDeferred = false;

  /** Only a confirmed warning release creates work. Repeated warnings postpone
   * it even when the server is already gone. Critical cancels late releases too. */
  notePressure(level: "warning" | "critical"): (() => void) | undefined {
    this.pressureAt = this.deps.now();
    this.pressureGeneration++;
    if (level === "critical") {
      this.criticalGeneration++;
      this.polishOwed = this.recovering = false;
      return;
    }
    const critical = this.criticalGeneration;
    return () => {
      if (critical !== this.criticalGeneration) return;
      this.polishOwed = this.recovering = true;
    };
  }

  polishAllowed(): boolean {
    return this.deps.now() >= Math.max(this.pressureRetryAt, this.pressureAt + PRESSURE_QUIET_MS);
  }
  constructor(private readonly deps: PresenceDeps) {}

  /** True while models are parked for absence and a return warm-up is owed. */
  get isParked(): boolean { return this.parked; }
  /** True while he is present but the last warm-up came back incomplete. */
  get isWarmOwed(): boolean { return this.warmOwed || this.polishOwed; }
  /** A daemon-only restart while the clone engine was parked, and he is here: warm on the next tick. */
  oweWarm(): void { if (!this.parked) this.warmOwed = true; }

  /** Settles when the current park or warm-up finishes (tests, shutdown). */
  settled(): Promise<void> { return Promise.allSettled([this.inflight, this.polishWork]).then(() => {}); }

  /** Called once at daemon start, before any boot warm-up. True = away at boot: skip the warm-up. */
  bootAway(): boolean {
    const hid = this.deps.hidIdleSeconds();
    const threshold = this.deps.awaySeconds();
    const away = hid !== null && hid >= threshold;
    this.deps.log("presence_boot", { hid_idle_s: hid === null ? null : Math.round(hid), away_after_s: threshold, warmup: !away });
    if (away) { this.parked = true; this.parkedAt = this.deps.now(); }
    else this.startPolish();
    return away;
  }

  async tick(): Promise<PresenceTick> {
    if (this.inflight) return "pending";
    const deferring = this.parkDeferred;
    this.parkDeferred = false; // any other outcome ends the streak
    const hid = this.deps.hidIdleSeconds();
    const threshold = this.deps.awaySeconds();
    const now = this.deps.now();
    const voiceIdle = (now - this.deps.lastVoiceActivityMs()) / 1000;
    if (hid === null) {
      // Unreadable keyboard/mouse never unloads anything, but voice use after a park still proves he is here,
      // and recent voice still proves it for a warm-up that a busy reply refused.
      if (this.voiceReturned()) return this.voiceReturn(null);
      if (this.parked || !this.retryDue() || voiceIdle >= threshold || this.deps.busy()) return "unknown";
      if (!this.recovering || this.warmOwed) this.deps.log("presence_warm_retry", { hid_idle_s: null, by: "voice" });
      return this.warm(true);
    }

    if (hid < threshold) {
      if (!this.parked) {
        if (!this.retryDue() || this.deps.busy()) return "present";
        if (!this.recovering || this.warmOwed) this.deps.log("presence_warm_retry", { hid_idle_s: Math.round(hid) });
        return this.warm(true);
      }
      // The first keyboard/mouse input after parking: warm before he reaches for it.
      this.parked = false;
      this.nextParkAt = -Infinity;
      this.deps.log("presence_return", { hid_idle_s: Math.round(hid) });
      return this.warm();
    }
    if (this.voiceReturned()) return this.voiceReturn(hid);
    if (voiceIdle < threshold) {
      // Present by voice alone (an Ask, a read-aloud on 8880), the keyboard still idle: a warm-up a busy
      // reply refused is retried here too once the busy guard clears, not only after keyboard input.
      if (this.parked || !this.retryDue() || this.deps.busy()) return "voice-active";
      if (!this.recovering || this.warmOwed) this.deps.log("presence_warm_retry", { hid_idle_s: Math.round(hid), by: "voice" });
      return this.warm(true);
    }
    if (this.deps.busy()) return "busy";
    // A pressure read may still be in flight before the manager owns a launch.
    if (!this.parked) this.parkGeneration++;
    if (!this.deps.anyResident()) {
      if (!this.parked) { this.deps.log("presence_away", { hid_idle_s: Math.round(hid), resident: false }); this.parkedAt = now; }
      this.parked = true;
      return "parked";
    }
    if (now < this.nextParkAt) return "backoff";
    if (this.deps.cloneActivityUnknown?.()) {
      // A read-aloud may have started on 8880 since the last good /health read: unknown is not idle.
      if (!deferring) this.deps.log("presence_park_deferred", { hid_idle_s: Math.round(hid), reason: "clone-activity-unknown" });
      this.parkDeferred = true;
      return "deferred";
    }
    this.deps.log("presence_away", { hid_idle_s: Math.round(hid), resident: true });
    let complete = false;
    await this.run(this.deps.park().then(done => { complete = done; }, error => {
      this.deps.log("presence_park_failed", { reason: error instanceof Error ? error.message : "unknown" });
    }), "parked");
    // Even a partial park owes a warm-up on return (something was unloaded, or will be on retry).
    // The return boundary is the park's start: voice use while it ran (a read-aloud finishing on 8880)
    // is a return on the next tick, not swallowed by a boundary taken after the awaited park.
    this.parked = true;
    this.parkedAt = now;
    this.warmOwed = false;
    if (!complete) this.nextParkAt = this.deps.now() + PARK_RETRY_MS;
    return complete ? "parked" : "park-incomplete";
  }

  /** Voice use after the park (an Ask, a read-aloud on 8880) with no keyboard: he is here. */
  private voiceReturned(): boolean { return this.parked && this.deps.lastVoiceActivityMs() > this.parkedAt; }

  private voiceReturn(hid: number | null): Promise<"warming"> {
    this.parked = false;
    this.nextParkAt = -Infinity;
    this.deps.log("presence_voice_return", { hid_idle_s: hid === null ? null : Math.round(hid) });
    return this.warm();
  }

  private async underPressure(): Promise<boolean> {
    if (!this.polishAllowed()) return true;
    const level = await this.deps.readPressure?.().catch(() => null);
    // A warning or critical event during the read supersedes a normal sample.
    return !this.polishAllowed() || (level != null && level !== 1);
  }

  // A slow launch must not hold up other steps or a park. The manager cancels
  // it on park. A late settlement cannot change what a later return owes.
  private startPolish(underPressure = () => this.underPressure()): void {
    if (!this.deps.warmPolish) return;
    if (!this.polishAllowed()) {
      this.polishOwed = true;
      return;
    }
    const generation = this.pressureGeneration;
    const critical = this.criticalGeneration;
    const park = this.parkGeneration;
    const pressure = {
      // A warning closes background admission. Parking and critical pressure
      // invalidate even a launch that is now serving a take.
      allowed: (waitingTake = false) => {
        if (park !== this.parkGeneration || critical !== this.criticalGeneration) return false;
        if (generation !== this.pressureGeneration) return waitingTake;
        return this.polishAllowed();
      },
      recoveryMs: this.recovering ? this.deps.now() - this.pressureAt : undefined,
    };
    // Keep the debt until the read completes. A warning during this await
    // invalidates the sample even if there is no child to release yet.
    this.polishOwed = true;
    const warmPolish = this.deps.warmPolish;
    const start = async () => {
      const pressured = await underPressure();
      if (!pressure.allowed() || this.polishWork !== work) return true;
      if (pressured) {
        this.pressureRetryAt = this.deps.now() + 60_000;
        return false;
      }
      this.polishOwed = false;
      return warmPolish(pressure);
    };
    const work: Promise<void> = start().then(done => {
      if (this.polishWork !== work || !pressure.allowed()) return;
      if (done === true) this.recovering = false;
      this.polishOwed = !done;
    }, () => this.deps.log("presence_polish_failed")).finally(() => {
      if (this.polishWork === work) this.polishWork = null;
    });
    this.polishWork = work;
  }

  /** A refused step, or a deferred pressure check, is due on this tick. */
  private retryDue(): boolean { return this.warmOwed || this.polishDue(); }
  private polishDue(): boolean { return !this.polishWork && this.polishOwed && this.polishAllowed(); }

  /** A warm-up whose refused step (a reply speaking, VoiceBar not connected) stays owed until it completes. */
  private warm(retry = false): Promise<"warming"> {
    // Share one bounded sample, never the polish launch or its completion.
    let sample: Promise<boolean> | undefined;
    const underPressure = () => sample ??= this.underPressure();
    if (!retry || this.polishDue()) this.startPolish(underPressure);
    if (retry && !this.warmOwed) return Promise.resolve("warming");
    this.warmOwed = true;
    return this.run(this.deps.warm(retry, underPressure).then(done => { this.warmOwed = !done; }, error => {
      this.warmOwed = false; // a failing load is not retried in a loop; the next request loads on demand
      this.deps.log("presence_warm_failed", { reason: error instanceof Error ? error.message : "unknown" });
    }), "warming");
  }

  private run<T extends PresenceTick>(work: Promise<unknown>, result: T): Promise<T> {
    const tracked = work.finally(() => { if (this.inflight === tracked) this.inflight = null; });
    this.inflight = tracked;
    return tracked.then(() => result);
  }

  /** Poll cadence: fast while parked (catch the return edge), otherwise just before the threshold. */
  nextDelayMs(): number {
    if (this.parked || this.warmOwed || this.polishWork) return 3_000;
    const due = Math.max(this.pressureRetryAt, this.pressureAt + PRESSURE_QUIET_MS);
    const polishWait = this.polishOwed ? Math.max(3_000, due - this.deps.now()) : Infinity;
    const hid = this.deps.hidIdleSeconds();
    if (hid === null) return Math.min(60_000, polishWait);
    const voiceIdle = (this.deps.now() - this.deps.lastVoiceActivityMs()) / 1000;
    const remaining = this.deps.awaySeconds() - Math.min(hid, voiceIdle);
    return Math.min(Math.round(Math.min(60, Math.max(3, remaining)) * 1000), polishWait);
  }
}

/** IOHIDSystem HIDIdleTime in seconds via `ioreg` (~20 ms, no permission prompt). Null when unreadable.
 * Synchronous, so the daemon calls it once at boot only; a stuck ioreg is killed after 2 s. */
export function readHidIdleSeconds(): number | null {
  try {
    const result = Bun.spawnSync(["/usr/sbin/ioreg", "-c", "IOHIDSystem", "-d", "4", "-r", "-k", "HIDIdleTime"], {
      stdout: "pipe", stderr: "ignore", env: process.env, timeout: HID_SYNC_READ_TIMEOUT_MS, killSignal: "SIGKILL",
    });
    if (result.exitCode !== 0) return null;
    const match = result.stdout.toString().match(/"HIDIdleTime" = (\d+)/);
    return match ? Number(match[1]) / 1e9 : null;
  } catch { return null; }
}

export const HID_SYNC_READ_TIMEOUT_MS = 2_000;

/** The same read without blocking the daemon's event loop; bounded at 5 s. */
export async function readHidIdleSecondsAsync(): Promise<number | null> {
  try {
    const proc = Bun.spawn(["/usr/sbin/ioreg", "-c", "IOHIDSystem", "-d", "4", "-r", "-k", "HIDIdleTime"], {
      stdout: "pipe", stderr: "ignore", env: process.env,
    });
    const timer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} }, 5_000);
    try {
      const [text, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      if (code !== 0) return null;
      const match = text.match(/"HIDIdleTime" = (\d+)/);
      return match ? Number(match[1]) / 1e9 : null;
    } finally { clearTimeout(timer); }
  } catch { return null; }
}

export function cloneParkMarkerPath(): string { return join(getStateDir(), "clone-engine-parked.json"); }
