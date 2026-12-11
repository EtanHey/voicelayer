#!/usr/bin/env bun
/**
 * Clone synthesis streaming stub (contract v1, docs/streaming-contract.md).
 *
 * A local HTTP server that speaks the streaming grammar the clone daemon will
 * serve, so a client can be built and tested before the daemon streams. It is
 * stream-only: a POST without `stream: true` gets 501. The audio is a
 * generated low sine with silence gaps — no voice, nothing recorded, nothing
 * read from disk — paced in real time (or faster with --pace).
 *
 *   bun scripts/clone-stream-stub.ts --port 18880 [--token-file PATH | --token VALUE] [--pace 1]
 *
 * Binds 127.0.0.1 only. The token is never printed.
 * Scenarios are chosen per request with the X-Stub-Scenario header; see
 * STUB_SCENARIOS below and the --help text.
 */

import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  STREAM_CHANNELS,
  STREAM_CONTENT_TYPE,
  STREAM_FORMAT,
  STREAM_FRAME_SAMPLES,
  STREAM_PRIORITIES,
  STREAM_SAMPLE_RATE,
  isUuidV4,
  samplesToMs,
  type CancelAckState,
  type CancelReason,
  type EndFrame,
  type RequestState,
  type StreamPriority,
} from "../src/streaming/contract";

export const STUB_DEFAULT_PORT = 18880;
export const STUB_HOSTNAME = "127.0.0.1";
/** Generated speech rate: samples are proportional to words at this rate. */
export const STUB_WORDS_PER_SECOND = 2.5;
export const STUB_TOMBSTONE_MS = 30_000;
/** Bound on the DELETE reply; past it the reply is {"state":"stopping"}. */
export const STUB_CANCEL_ACK_BOUND_MS = 1_000;
/** Runaway cut: expected length plus this much audio. */
export const STUB_RUNAWAY_EXCESS_SAMPLES = 2 * STREAM_SAMPLE_RATE;
/** After this many consecutive interactive dispatches (worker pickups) while a batch waits, the batch runs (contract §4). */
export const STUB_BATCH_STARVATION_LIMIT = 3;

export const STUB_SCENARIOS = {
  ok: "normal stream, end ok",
  "runaway": "audio runs past expected length + 2 s; the crossing frame is not sent; end runaway_cut/duration_cap",
  error: "two frames, then end error",
  "slow-first-frame": "generating is announced, then the first audio frame arrives after 4 s (past the 3 s warm budget: the warm timeout case)",
  loading: "state loading for about 3.8 s (a parked engine loading), then generating for 1.2 s with one generating heartbeat, then audio",
  "engine-stopped": "two frames, then end cancelled/engine_stopped",
  "engine-gone": "two frames, then the connection closes with no end frame (invalid by design: client error path)",
  unavailable: "503 {\"reason\":\"engine_unavailable\"}",
  "slow-cancel": "a DELETE while running takes 1.5 s to stop generating, so the reply is {\"state\":\"stopping\"} at 1 s; no frame follows it",
} as const;
export type StubScenario = keyof typeof STUB_SCENARIOS;

const FIRST_FRAME_MS = 150;
/** Simulated model load for the loading scenario (the M4's measured ~3.8 s). */
const LOAD_MS = 3_800;
/** After the load, the loading scenario spends this long generating before its first audio, with one explicit generating heartbeat midway. */
const LOADING_GENERATING_MS = 1_200;
/** State heartbeat in any state until the first audio frame; the contract requires at least every 5 s. */
const STATE_HEARTBEAT_MS = 2_000;
const SLOW_FIRST_FRAME_MS = 4_000;
const SLOW_CANCEL_STOP_MS = 1_500;
const FAILING_SCENARIO_FRAMES = 2;
/** Undelivered audio frames held per request before generation waits for the reader. */
const DEFAULT_OUTBOUND_FRAMES = 4;

export interface StubOptions {
  /** 0 picks a free port. Default 18880. */
  port?: number;
  /** Bearer token; null or undefined means no auth. */
  token?: string | null;
  /** Multiplier on every pacing delay; 1 is real time, 0.02 is 50× faster. */
  pace?: number;
  /** Max undelivered audio frames queued per request (bounded queue); a positive integer, default 4. */
  outboundFrames?: number;
  tombstoneMs?: number;
  /** State heartbeat interval before pacing, in ms (default 2000; the contract requires at most 5000). */
  heartbeatMs?: number;
}

/** Server-side record of what each stream wrote and when cancels were acked (tests). */
export type StubEvent =
  | { kind: "write"; requestId: string; index: number; type: string }
  | { kind: "ack"; requestId: string; state: CancelAckState; linesWritten: number; discarded: number }
  /** Generation ended (its end line, if any, is queued); `undelivered` says lines were still waiting for the reader. */
  | { kind: "finished"; requestId: string; undelivered: boolean };

export interface StubHandle {
  url: string;
  port: number;
  events: StubEvent[];
  /** Ends live streams with cancelled/engine_stopped, then closes the server. */
  stop(): Promise<void>;
}

type JobState = "queued" | "running" | "done";

interface StopRequest {
  reason: CancelReason;
}

type LineKind = "start" | "state" | "audio" | "end";

class Outbound {
  private queue: { line: string; samples: number; kind: LineKind }[] = [];
  private wake: (() => void) | null = null;
  private spaceWaiters: (() => void)[] = [];
  private closed = false;
  fenced = false;
  written = 0;

  readonly stream: ReadableStream<Uint8Array>;

  constructor(
    private readonly capacity: number,
    private readonly onWrite: (index: number, line: string) => void,
    onDisconnect: () => void,
  ) {
    const encoder = new TextEncoder();
    this.stream = new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          while (this.queue.length === 0 && !this.closed) {
            await new Promise<void>((resolve) => { this.wake = resolve; });
          }
          const next = this.queue.shift();
          if (next) {
            // The moment a line is handed to the server is its write point.
            controller.enqueue(encoder.encode(`${next.line}\n`));
            this.onWrite(this.written, next.line);
            this.written += 1;
            this.releaseSpace();
          } else {
            controller.close();
          }
        },
        cancel: () => {
          this.closed = true;
          this.fenced = true;
          this.queue = [];
          this.notify();
          this.releaseSpace();
          onDisconnect();
        },
      },
      { highWaterMark: 0 },
    );
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }

  private releaseSpace(): void {
    const waiters = this.spaceWaiters;
    this.spaceWaiters = [];
    for (const waiter of waiters) waiter();
  }

  private audioQueued(): number {
    return this.queue.filter((entry) => entry.samples > 0).length;
  }

  /** Start, state and end lines bypass the bound. After a fence no state line is accepted. */
  pushControl(line: string, kind: Exclude<LineKind, "audio">): void {
    if (this.closed || (this.fenced && kind === "state")) return;
    this.queue.push({ line, samples: 0, kind });
    this.notify();
  }

  /**
   * Waits while the bounded queue is full. False once fenced or closed, or once `stopped()`
   * (a preempted or stopping request must not hold the worker for a reader that stopped
   * reading): the frame is dropped and never counted. Frames already queued stay deliverable.
   */
  async pushAudio(line: string, samples: number, stopped: () => boolean = () => false): Promise<boolean> {
    while (!this.fenced && !this.closed && !stopped() && this.audioQueued() >= this.capacity) {
      await new Promise<void>((resolve) => this.spaceWaiters.push(resolve));
    }
    if (this.fenced || this.closed || stopped()) return false;
    this.queue.push({ line, samples, kind: "audio" });
    this.notify();
    return true;
  }

  /** Wakes a pushAudio wait so it can re-check its stop condition. */
  interrupt(): void {
    this.releaseSpace();
  }

  /** True while any line is still waiting to be handed to the server. */
  undelivered(): boolean {
    return this.queue.length > 0;
  }

  /** Replaces a still-undelivered end line; false if there is none. */
  replaceEnd(line: string): boolean {
    const entry = this.queue.find((candidate) => candidate.kind === "end");
    if (!entry) return false;
    entry.line = line;
    return true;
  }

  /** Cancel fence: no audio or state is accepted after this; undelivered audio and state lines are dropped. */
  fence(): { frames: number; samples: number } {
    this.fenced = true;
    const dropped = this.queue.filter((entry) => entry.kind === "audio");
    this.queue = this.queue.filter((entry) => entry.kind !== "audio" && entry.kind !== "state");
    this.releaseSpace();
    return { frames: dropped.length, samples: dropped.reduce((sum, entry) => sum + entry.samples, 0) };
  }

  close(): void {
    this.closed = true;
    this.notify();
    this.releaseSpace();
  }
}

interface Job {
  id: string;
  priority: StreamPriority;
  scenario: StubScenario;
  expectedSamples: number;
  state: JobState;
  arrival: number;
  admittedAt: number;
  /** A batch request running on its anti-starvation turn is not preempted. */
  protected: boolean;
  out: Outbound;
  stop: StopRequest | null;
  /** Samples queued or delivered so far; a cancel fence subtracts what it dropped. */
  offset: number;
  /** Pending sleeps to re-check when the stop request changes. */
  wakers: Set<() => void>;
  generationStopped: Promise<void>;
  markStopped: () => void;
  ended: boolean;
  /** The last request state sent to the client (start or a state frame). */
  announced: RequestState;
  /** Set before the first audio frame is queued: no state frame may follow it. */
  audioStarted: boolean;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/** Expected samples for `words` at the stub's speaking rate (at least one frame's worth of audio). */
export function expectedSamplesForWords(words: number): number {
  return Math.max(1, Math.ceil((words / STUB_WORDS_PER_SECOND) * STREAM_SAMPLE_RATE));
}

/** A low 110 Hz tone gated into 400 ms bursts with 160 ms gaps; 10 ms ramps avoid clicks. */
export function stubSignal(offset: number, samples: number): Int16Array {
  const out = new Int16Array(samples);
  const burst = 0.4;
  const period = 0.56;
  const ramp = 0.01;
  for (let i = 0; i < samples; i += 1) {
    const t = (offset + i) / STREAM_SAMPLE_RATE;
    const phase = t % period;
    if (phase >= burst) continue;
    const envelope = Math.min(1, phase / ramp, (burst - phase) / ramp);
    out[i] = Math.round(Math.sin(2 * Math.PI * 110 * t) * 0.15 * 32767 * envelope);
  }
  return out;
}

function pcmBase64(offset: number, samples: number): string {
  const pcm = stubSignal(offset, samples);
  // Int16Array is little-endian on every host Bun runs on (arm64, x86-64).
  return Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString("base64");
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers });
}

function tokenMatches(header: string | null, token: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const presented = Buffer.from(header.slice("Bearer ".length).trim());
  const expected = Buffer.from(token);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

export function startCloneStreamStub(options: StubOptions = {}): StubHandle {
  const pace = options.pace ?? 1;
  if (!(pace > 0) || !Number.isFinite(pace)) throw new Error("pace must be a positive number");
  const capacity = options.outboundFrames ?? DEFAULT_OUTBOUND_FRAMES;
  // Capacity 0 would park the first audio frame forever: reading cannot free a slot that never existed.
  if (!Number.isSafeInteger(capacity) || capacity < 1) throw new Error("outboundFrames must be a positive integer");
  const heartbeatMs = options.heartbeatMs ?? STATE_HEARTBEAT_MS;
  if (!(heartbeatMs > 0) || !Number.isFinite(heartbeatMs)) throw new Error("heartbeatMs must be a positive number");
  const tombstoneMs = options.tombstoneMs ?? STUB_TOMBSTONE_MS;
  const token = options.token ?? null;
  const events: StubEvent[] = [];

  const queue: Job[] = [];
  const jobs = new Map<string, { job: Job | null; expiresAt: number | null }>();
  const tombstones = new Map<string, number>();
  let running: Job | null = null;
  let arrivals = 0;
  let interactiveStreak = 0;
  let stopping = false;

  /** Paced sleep that ends early once `interrupts(job)` holds (by default: any stop request). */
  const sleep = (ms: number, job?: Job, interrupts: (job: Job) => boolean = (j) => j.stop !== null) => new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      job?.wakers.delete(check);
      resolve();
    };
    const check = () => { if (job && interrupts(job)) done(); };
    const timer = setTimeout(done, ms * pace);
    if (job) {
      job.wakers.add(check);
      check();
    }
  });

  function pruneExpired(now: number): void {
    for (const [id, expiresAt] of tombstones) if (expiresAt <= now) tombstones.delete(id);
    for (const [id, entry] of jobs) if (entry.expiresAt !== null && entry.expiresAt <= now) jobs.delete(id);
  }

  function classRank(priority: StreamPriority): number {
    return STREAM_PRIORITIES.indexOf(priority);
  }

  /** The scheduler's choice from `pending` with the given streak; pure. */
  function choose(pending: readonly Job[], streak: number): { next: Job; protectedTurn: boolean; streak: number } {
    const batchWaiting = pending.filter((job) => job.priority === "batch").sort((a, b) => a.arrival - b.arrival);
    let next = [...pending].sort((a, b) => classRank(a.priority) - classRank(b.priority) || a.arrival - b.arrival)[0];
    let protectedTurn = false;
    if (batchWaiting.length > 0 && streak >= STUB_BATCH_STARVATION_LIMIT) {
      next = batchWaiting[0];
      protectedTurn = true;
    }
    const nextStreak = next.priority === "interactive" && batchWaiting.length > 0 ? streak + 1 : 0;
    return { next, protectedTurn, streak: nextStreak };
  }

  /** The order the queue will run in, protected batch turns included, without changing any state. */
  function dispatchOrder(): Job[] {
    const pending = [...queue];
    const order: Job[] = [];
    let streak = interactiveStreak;
    while (pending.length > 0) {
      const choice = choose(pending, streak);
      order.push(choice.next);
      pending.splice(pending.indexOf(choice.next), 1);
      streak = choice.streak;
    }
    return order;
  }

  function pickNext(): Job | null {
    if (queue.length === 0) return null;
    const choice = choose(queue, interactiveStreak);
    if (choice.protectedTurn) choice.next.protected = true;
    interactiveStreak = choice.streak;
    queue.splice(queue.indexOf(choice.next), 1);
    return choice.next;
  }

  function schedule(): void {
    if (running || stopping) return;
    const next = pickNext();
    if (!next) return;
    running = next;
    void runJob(next).finally(() => {
      running = null;
      schedule();
    });
  }

  function finish(job: Job, end: Omit<EndFrame, "type"> | null): void {
    if (job.ended) return;
    job.ended = true;
    job.state = "done";
    if (end) job.out.pushControl(JSON.stringify({ type: "end", ...end }), "end");
    events.push({ kind: "finished", requestId: job.id, undelivered: job.out.undelivered() });
    job.out.close();
    job.markStopped();
    const entry = jobs.get(job.id);
    if (entry) entry.expiresAt = Date.now() + tombstoneMs;
  }

  function endFields(status: EndFrame["status"], total: number, extra: Partial<EndFrame> = {}): Omit<EndFrame, "type"> {
    return { status, total_samples: total, duration_ms: samplesToMs(total), ...extra };
  }

  /**
   * Ask a request to stop. A preemption waiting out a model load can still be
   * replaced by a cancel (client or engine_stopped), which takes effect at once.
   */
  function requestStop(job: Job, reason: CancelReason): void {
    if (job.ended) return;
    if (job.stop && !(job.stop.reason === "preempted" && reason !== "preempted")) return;
    job.stop = { reason };
    for (const wake of [...job.wakers]) wake();
    job.out.interrupt();
  }

  function queuePosition(job: Job): number {
    return dispatchOrder().indexOf(job) + (running ? 1 : 0);
  }

  /** Move a request forward to `state` (never back), telling the client. */
  function announce(job: Job, state: RequestState): void {
    const order: readonly RequestState[] = ["queued", "loading", "generating"];
    if (job.ended || job.out.fenced || order.indexOf(state) <= order.indexOf(job.announced)) return;
    job.announced = state;
    job.out.pushControl(JSON.stringify({ type: "state", request_id: job.id, state }), "state");
  }

  // Waiting requests stay visibly alive: a state heartbeat in any state until the first audio frame
  // (a repeat of the current state; lead ruling 2026-12-11 21:20).
  const heartbeat = setInterval(() => {
    for (const entry of jobs.values()) {
      const job = entry.job;
      // A DELETE fence ends heartbeats; a deferred preemption (still loading) keeps them.
      if (!job || job.ended || job.audioStarted || job.out.fenced) continue;
      const frame: Record<string, unknown> = { type: "state", request_id: job.id, state: job.announced };
      if (job.announced === "queued" && job.state === "queued") frame.queue_position = queuePosition(job);
      job.out.pushControl(JSON.stringify(frame), "state");
    }
  }, heartbeatMs * pace);

  async function runJob(job: Job): Promise<void> {
    job.state = "running";
    const startedAt = performance.now();
    const queueMs = startedAt - job.admittedAt;
    let seq = 0;
    let firstFrameMs: number | undefined;
    let loadMs = 0;
    const stages = () => ({ queue_ms: Math.round(queueMs), load_ms: Math.round(loadMs), ...(firstFrameMs !== undefined ? { first_frame_ms: Math.round(firstFrameMs) } : {}) });

    const stopped = async (): Promise<boolean> => {
      if (!job.stop) return false;
      if (job.stop.reason === "client" && job.scenario === "slow-cancel") {
        await new Promise((resolve) => setTimeout(resolve, SLOW_CANCEL_STOP_MS));
      }
      finish(job, endFields("cancelled", job.offset, { reason: job.stop.reason, stages: stages() }));
      return true;
    };

    if (job.stop) { await stopped(); return; }
    if (job.scenario === "loading") {
      announce(job, "loading");
      const loadStarted = performance.now();
      // §4: a model load is not interruptible for priority. A preemption waits for the load to
      // finish; a cancel (DELETE, disconnect, engine stop) still ends the request at once.
      await sleep(LOAD_MS, job, (j) => j.stop !== null && j.stop.reason !== "preempted");
      loadMs = performance.now() - loadStarted;
      if (await stopped()) return;
    }
    announce(job, "generating");
    if (job.scenario === "loading") {
      // Generating can outlast the 5 s gap after a load, so the contract repeats it as a heartbeat.
      await sleep(LOADING_GENERATING_MS / 2, job);
      if (!job.ended && !job.stop) job.out.pushControl(JSON.stringify({ type: "state", request_id: job.id, state: "generating" }), "state");
      await sleep(LOADING_GENERATING_MS / 2, job);
    } else {
      await sleep(job.scenario === "slow-first-frame" ? SLOW_FIRST_FRAME_MS : FIRST_FRAME_MS, job);
    }
    const runawayBound = job.expectedSamples + STUB_RUNAWAY_EXCESS_SAMPLES;

    for (;;) {
      if (await stopped()) return;
      if ((job.scenario === "error" || job.scenario === "engine-stopped" || job.scenario === "engine-gone")
          && seq === FAILING_SCENARIO_FRAMES) {
        if (job.scenario === "error") finish(job, endFields("error", job.offset, { reason: "stub synthesis error", stages: stages() }));
        else if (job.scenario === "engine-stopped") finish(job, endFields("cancelled", job.offset, { reason: "engine_stopped", stages: stages() }));
        else finish(job, null);
        return;
      }
      let samples: number;
      if (job.scenario === "runaway") {
        samples = STREAM_FRAME_SAMPLES;
        if (job.offset + samples > runawayBound) {
          // The frame that crossed the bound is never sent.
          finish(job, endFields("runaway_cut", job.offset, { reason: "duration_cap", cut_at_sample: job.offset, stages: stages() }));
          return;
        }
      } else {
        samples = Math.min(STREAM_FRAME_SAMPLES, job.expectedSamples - job.offset);
        if (samples <= 0) {
          finish(job, endFields("ok", job.offset, { stages: stages() }));
          return;
        }
      }
      const line = JSON.stringify({ type: "audio", seq, sample_offset: job.offset, samples, pcm: pcmBase64(job.offset, samples) });
      if (job.stop) continue;
      job.audioStarted = true;
      const accepted = await job.out.pushAudio(line, samples, () => job.stop !== null);
      if (!accepted) {
        // Fenced by a cancel, stopped while waiting for queue space, or the reader went away;
        // the loop ends the request. The dropped frame was never counted.
        if (!job.stop) requestStop(job, "client");
        continue;
      }
      if (firstFrameMs === undefined) firstFrameMs = performance.now() - startedAt;
      job.offset += samples;
      seq += 1;
      // Pace: the next frame becomes due one frame of audio later.
      await sleep(samplesToMs(samples), job);
    }
  }

  function admit(id: string, priority: StreamPriority, scenario: StubScenario, words: number): Response {
    const job: Job = (() => {
      const generation = deferred();
      const partial = {
        id, priority, scenario,
        expectedSamples: expectedSamplesForWords(words),
        state: "queued" as JobState,
        arrival: arrivals++,
        admittedAt: performance.now(),
        protected: false,
        stop: null,
        offset: 0,
        wakers: new Set<() => void>(),
        generationStopped: generation.promise,
        markStopped: generation.resolve,
        ended: false,
        announced: "queued" as RequestState,
        audioStarted: false,
      };
      const out = new Outbound(
        capacity,
        (index, line) => events.push({ kind: "write", requestId: id, index, type: String((JSON.parse(line) as { type: unknown }).type) }),
        () => onDisconnect(id),
      );
      return { ...partial, out };
    })();
    jobs.set(id, { job, expiresAt: null });

    let ahead = 0;
    const preempts = running !== null && priority === "interactive" && running.priority !== "interactive" && !running.protected;
    if (running && !preempts) ahead += 1;
    queue.push(job);
    ahead += dispatchOrder().indexOf(job);
    // Runs at once when nothing is running and nothing is ahead; otherwise it waits queued.
    if (running === null && ahead === 0) job.announced = scenario === "loading" ? "loading" : "generating";
    job.out.pushControl(JSON.stringify({
      type: "start", request_id: id, sample_rate: STREAM_SAMPLE_RATE, channels: STREAM_CHANNELS,
      format: STREAM_FORMAT, state: job.announced, queue_position: ahead,
    }), "start");
    if (preempts && running) requestStop(running, "preempted");
    schedule();
    return new Response(job.out.stream, { status: 200, headers: { "content-type": STREAM_CONTENT_TYPE, "cache-control": "no-store" } });
  }

  function onDisconnect(id: string): void {
    const job = jobs.get(id)?.job;
    if (!job || job.ended) return;
    // Disconnect = cancel.
    const index = queue.indexOf(job);
    if (index !== -1) {
      queue.splice(index, 1);
      finish(job, null);
      return;
    }
    requestStop(job, "client");
  }

  function tombstoneStream(id: string): Response {
    const lines = [
      { type: "start", request_id: id, sample_rate: STREAM_SAMPLE_RATE, channels: STREAM_CHANNELS, format: STREAM_FORMAT, state: "queued", queue_position: 0 },
      { type: "end", status: "cancelled", total_samples: 0, duration_ms: 0, reason: "client" },
    ];
    const body = lines.map((line) => JSON.stringify(line)).join("\n") + "\n";
    return new Response(body, { status: 200, headers: { "content-type": STREAM_CONTENT_TYPE } });
  }

  async function handlePost(request: Request): Promise<Response> {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json(400, { reason: "body is not JSON" });
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) return json(400, { reason: "body must be a JSON object" });
    const fields = body as Record<string, unknown>;
    if (fields.stream === undefined || fields.stream === false) {
      return json(501, { reason: "this stub is stream-only; send stream:true (non-stream synthesis is the real daemon's)" });
    }
    if (fields.stream !== true) return json(400, { reason: "stream must be a boolean" });
    if (typeof fields.text !== "string" || fields.text.trim() === "") return json(400, { reason: "text must be a non-empty string" });
    if (!isUuidV4(fields.request_id)) return json(400, { reason: "request_id must be a UUIDv4" });
    const priority = fields.priority ?? "interactive";
    if (!(STREAM_PRIORITIES as readonly unknown[]).includes(priority)) {
      return json(400, { reason: `priority must be one of ${STREAM_PRIORITIES.join("|")}` });
    }
    const scenarioHeader = request.headers.get("x-stub-scenario")?.trim() || "ok";
    if (!Object.hasOwn(STUB_SCENARIOS, scenarioHeader)) {
      return json(400, { reason: `unknown X-Stub-Scenario; one of ${Object.keys(STUB_SCENARIOS).join("|")}` });
    }
    const scenario = scenarioHeader as StubScenario;
    if (scenario === "unavailable" || stopping) return json(503, { reason: "engine_unavailable" });

    const id = fields.request_id.toLowerCase();
    pruneExpired(Date.now());
    if (jobs.has(id)) return json(409, { reason: "request_id is live or recently used; retry with a new id" });
    if (tombstones.has(id)) {
      tombstones.delete(id);
      // The id is spent: a further POST with it is a 409.
      jobs.set(id, { job: null, expiresAt: Date.now() + tombstoneMs });
      return tombstoneStream(id);
    }
    return admit(id, priority as StreamPriority, scenario, countWords(fields.text));
  }

  async function handleDelete(id: string): Promise<Response> {
    pruneExpired(Date.now());
    const entry = jobs.get(id);
    if (!entry) {
      tombstones.set(id, Date.now() + tombstoneMs);
      return json(200, { state: "unknown" });
    }
    const job = entry.job;
    if (!job) return json(200, { state: "done" });
    if (job.ended) {
      // Generation is over, but the reader may not have drained the response: the fence still applies.
      if (!job.out.undelivered()) return json(200, { state: "done" });
      const dropped = job.out.fence();
      job.offset -= dropped.samples;
      job.out.replaceEnd(JSON.stringify({ type: "end", ...endFields("cancelled", job.offset, { reason: "client" }) }));
      events.push({ kind: "ack", requestId: id, state: "done", linesWritten: job.out.written, discarded: dropped.frames });
      return json(200, { state: "done" });
    }

    const state: CancelAckState = job.state === "queued" ? "queued" : "running";
    const dropped = job.out.fence();
    job.offset -= dropped.samples;
    const discarded = dropped.frames;
    const index = queue.indexOf(job);
    if (index !== -1) {
      queue.splice(index, 1);
      finish(job, endFields("cancelled", 0, { reason: "client" }));
    } else {
      requestStop(job, "client");
    }
    const outcome = await Promise.race([
      job.generationStopped.then(() => state),
      new Promise<CancelAckState>((resolve) => setTimeout(() => resolve("stopping"), STUB_CANCEL_ACK_BOUND_MS)),
    ]);
    events.push({ kind: "ack", requestId: id, state: outcome, linesWritten: job.out.written, discarded });
    return json(200, { state: outcome });
  }

  async function handlePatch(request: Request, id: string): Promise<Response> {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json(400, { reason: "body is not JSON" });
    }
    if (typeof body !== "object" || body === null || (body as Record<string, unknown>).priority !== "interactive"
        || Object.keys(body).length !== 1) {
      return json(400, { reason: "only {\"priority\":\"interactive\"} is supported (no lowering)" });
    }
    pruneExpired(Date.now());
    const entry = jobs.get(id);
    if (!entry) return json(404, { state: "unknown" });
    // A spent tombstone id (entry with no job) is done, as DELETE and POST already say.
    const job = entry.job;
    if (!job || job.ended) return json(409, { state: "done" });
    if (job.priority !== "interactive") {
      job.priority = "interactive";
      // Promoted requests join the interactive class at its tail: no jumping equals.
      if (job.state === "queued") job.arrival = arrivals++;
      if (job.state === "queued" && running && running.priority !== "interactive" && !running.protected) {
        // A promoted request counts as an interactive arrival.
        requestStop(running, "preempted");
      }
    }
    return json(200, { state: job.state, priority: "interactive" });
  }

  const server = Bun.serve({
    hostname: STUB_HOSTNAME,
    port: options.port ?? STUB_DEFAULT_PORT,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/health" && request.method === "GET") return json(200, { ok: true, stub: true, stream_only: true });
      if (token !== null && !tokenMatches(request.headers.get("authorization"), token)) {
        return json(401, { reason: "Bearer token required." }, { "www-authenticate": "Bearer" });
      }
      if (url.pathname === "/synthesize") {
        if (request.method === "POST") return handlePost(request);
        return json(405, { reason: "POST only" });
      }
      const match = /^\/synthesize\/([^/]+)$/.exec(url.pathname);
      if (match) {
        const id = decodeURIComponent(match[1]).toLowerCase();
        if (request.method === "DELETE") return handleDelete(id);
        if (request.method === "PATCH") return handlePatch(request, id);
        return json(405, { reason: "DELETE or PATCH only" });
      }
      return json(404, { reason: "not found" });
    },
  });

  const port = server.port;
  if (port === undefined) throw new Error("stub server has no port");
  return {
    url: `http://${STUB_HOSTNAME}:${port}`,
    port,
    events,
    async stop() {
      stopping = true;
      clearInterval(heartbeat);
      for (const job of [...queue]) finish(job, endFields("cancelled", 0, { reason: "engine_stopped" }));
      queue.length = 0;
      if (running) requestStop(running, "engine_stopped");
      await new Promise((resolve) => setTimeout(resolve, 20));
      server.stop(true);
    },
  };
}

const HELP = `clone-stream-stub: local stand-in for the clone daemon's streaming /synthesize (contract v1)

Usage: bun scripts/clone-stream-stub.ts [--port N] [--token-file PATH | --token VALUE] [--pace X]
  --port N          listen port on 127.0.0.1 (default ${STUB_DEFAULT_PORT}; 0 picks a free one)
  --token-file PATH require "Authorization: Bearer <contents of PATH>" (never printed)
  --token VALUE     same, from the flag (visible in the process list; prefer --token-file)
  --pace X          delay multiplier (1 = real time, default)

Stream-only: POST /synthesize needs stream:true (otherwise 501). Endpoints: POST /synthesize,
DELETE /synthesize/{request_id}, PATCH /synthesize/{request_id} {"priority":"interactive"}, GET /health.
Always on: DELETE fence and ack, pre-admission tombstones (30 s), 409 on a live or used id,
one simulated worker with interactive > prefetch > batch and preemption at the next frame,
start.state plus state frames (heartbeats every 2 s in any state until the first audio), request_id echoed lowercase.

X-Stub-Scenario header:
${Object.entries(STUB_SCENARIOS).map(([name, text]) => `  ${name.padEnd(17)} ${text}`).join("\n")}
`;

function parseArgs(argv: string[]): StubOptions & { help?: boolean } {
  const options: StubOptions & { help?: boolean } = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${flag} needs a value`);
      return next;
    };
    switch (flag) {
      case "--help": case "-h": options.help = true; break;
      case "--port": {
        const port = Number(value());
        if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("--port must be 0-65535");
        options.port = port;
        break;
      }
      case "--token": options.token = value(); break;
      case "--token-file": {
        const token = readFileSync(value(), "utf8").trim();
        if (!token) throw new Error("--token-file is empty");
        options.token = token;
        break;
      }
      case "--pace": options.pace = Number(value()); break;
      default: throw new Error(`unknown argument ${flag}`);
    }
  }
  return options;
}

if (import.meta.main) {
  let options: ReturnType<typeof parseArgs>;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`clone-stream-stub: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
  if (options.help) {
    console.log(HELP);
    process.exit(0);
  }
  const stub = startCloneStreamStub(options);
  console.log(`clone-stream-stub listening on ${stub.url} (auth: ${options.token ? "bearer token required" : "none"}; pace ${options.pace ?? 1}; stream-only)`);
  const shutdown = () => { void stub.stop().then(() => process.exit(0)); };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
