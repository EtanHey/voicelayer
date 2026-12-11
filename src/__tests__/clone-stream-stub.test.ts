import { afterEach, describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import {
  STUB_RUNAWAY_EXCESS_SAMPLES,
  expectedSamplesForWords,
  startCloneStreamStub,
  type StubEvent,
  type StubHandle,
  type StubOptions,
} from "../../scripts/clone-stream-stub";
import {
  STREAM_FRAME_SAMPLES,
  splitNdjson,
  validateStream,
  validateTimedStream,
  type EndFrame,
  type TimedLine,
} from "../streaming/contract";
import { testTmp } from "./setup/test-tmp";

// Every stub listens on port 0 (a free port), never the fixed default.
const stubs: StubHandle[] = [];
function stub(options: StubOptions = {}): StubHandle {
  const handle = startCloneStreamStub({ port: 0, pace: 0.01, ...options });
  stubs.push(handle);
  return handle;
}
afterEach(async () => {
  await Promise.all(stubs.splice(0).map((s) => s.stop()));
});

function words(n: number): string {
  return Array.from({ length: n }, (_, i) => `w${i}`).join(" ");
}

function post(s: StubHandle, body: Record<string, unknown>, headers: Record<string, string> = {}, signal?: AbortSignal) {
  return fetch(`${s.url}/synthesize`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal,
  });
}

function streamBody(text: string, extra: Record<string, unknown> = {}) {
  return { text, reference_wav: "unused.wav", reference_text: "unused", stream: true, request_id: randomUUID(), ...extra };
}

async function lines(response: Response): Promise<string[]> {
  return splitNdjson(await response.text());
}

/** Read a stream, stamping each line with the time its chunk arrived. */
async function timedLines(response: Response): Promise<TimedLine[]> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const events: TimedLine[] = [];
  let buffered = "";
  for (;;) {
    const { done, value } = await reader.read();
    const atMs = performance.now();
    if (done) {
      // A truncated final frame (no newline) is still handed to the validator; a normal trailing newline adds nothing.
      buffered += decoder.decode();
      if (buffered !== "") events.push({ line: buffered, atMs });
      break;
    }
    buffered += decoder.decode(value, { stream: true });
    let newline = buffered.indexOf("\n");
    while (newline !== -1) {
      events.push({ line: buffered.slice(0, newline), atMs });
      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf("\n");
    }
  }
  return events;
}

function lastEnd(result: ReturnType<typeof validateStream>): EndFrame {
  const end = result.frames[result.frames.length - 1];
  if (end?.type !== "end") throw new Error("no end frame");
  return end;
}

/** Index in the event log of a request's first audio write (when it started delivering). */
function firstAudio(events: StubEvent[], id: string): number {
  return events.findIndex((e) => e.kind === "write" && e.requestId === id && e.type === "audio");
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("clone stream stub: every scenario passes the validator", () => {
  it("ok: samples are proportional to words at 2.5 words/s", async () => {
    const s = stub();
    const body = streamBody(words(25));
    const response = await post(s, body);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/x-ndjson");
    const result = validateStream(await lines(response), { requestId: body.request_id });
    expect(result.errors).toEqual([]);
    expect(lastEnd(result).status).toBe("ok");
    expect(result.deliveredSamples).toBe(240_000);
    const audio = result.frames.filter((f) => f.type === "audio");
    expect(audio.slice(0, -1).every((f) => f.samples === STREAM_FRAME_SAMPLES)).toBe(true);
  });

  it("runaway: cut at expected + 2 s, crossing frame not sent", async () => {
    const s = stub();
    const body = streamBody(words(5));
    const result = validateStream(await lines(await post(s, body, { "x-stub-scenario": "runaway" })));
    expect(result.errors).toEqual([]);
    const end = lastEnd(result);
    expect(end.status).toBe("runaway_cut");
    expect(end.reason).toBe("duration_cap");
    const bound = expectedSamplesForWords(5) + STUB_RUNAWAY_EXCESS_SAMPLES;
    expect(end.cut_at_sample).toBe(end.total_samples);
    expect(end.total_samples).toBeLessThanOrEqual(bound);
    expect(end.total_samples + STREAM_FRAME_SAMPLES).toBeGreaterThan(bound);
  });

  it.each([
    ["error", "error", "stub synthesis error"],
    ["engine-stopped", "cancelled", "engine_stopped"],
  ])("%s: two frames then end %s", async (scenario, status, reason) => {
    const s = stub();
    const result = validateStream(await lines(await post(s, streamBody(words(30)), { "x-stub-scenario": scenario })));
    expect(result.errors).toEqual([]);
    expect(lastEnd(result)).toMatchObject({ status, reason, total_samples: 2 * STREAM_FRAME_SAMPLES });
  });

  it("slow-first-frame: first audio after 4 s (paced), still valid", async () => {
    const s = stub({ pace: 0.05 });
    const began = performance.now();
    const response = await post(s, streamBody(words(3)), { "x-stub-scenario": "slow-first-frame" });
    const result = validateStream(await lines(response));
    expect(result.errors).toEqual([]);
    expect(performance.now() - began).toBeGreaterThanOrEqual(4000 * 0.05);
    expect((lastEnd(result).stages?.first_frame_ms ?? 0)).toBeGreaterThanOrEqual(4000 * 0.05 - 5);
  });

  it("engine-gone: the connection closes with no end, which the validator rejects", async () => {
    const s = stub();
    const result = validateStream(await lines(await post(s, streamBody(words(30)), { "x-stub-scenario": "engine-gone" })));
    expect(result.errors).toEqual(["no end frame"]);
  });

  it("unavailable: 503 engine_unavailable", async () => {
    const s = stub();
    const response = await post(s, streamBody("hi"), { "x-stub-scenario": "unavailable" });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ reason: "engine_unavailable" });
  });
});

describe("clone stream stub: requests", () => {
  it("is stream-only (501), validates the body (400) and the scenario header", async () => {
    const s = stub();
    expect((await post(s, { text: "hi", reference_wav: "a", reference_text: "b" })).status).toBe(501);
    expect((await post(s, { ...streamBody("hi"), stream: false })).status).toBe(501);
    expect((await post(s, streamBody("hi", { request_id: "not-a-uuid" }))).status).toBe(400);
    expect((await post(s, streamBody("   "))).status).toBe(400);
    expect((await post(s, streamBody("hi", { priority: "urgent" }))).status).toBe(400);
    expect((await post(s, streamBody("hi"), { "x-stub-scenario": "nope" })).status).toBe(400);
  });

  it("requires the bearer token when one is configured", async () => {
    const s = stub({ token: "stub-secret-123" });
    expect((await post(s, streamBody("hi"))).status).toBe(401);
    expect((await post(s, streamBody("hi"), { authorization: "Bearer wrong" })).status).toBe(401);
    const ok = await post(s, streamBody("hi"), { authorization: "Bearer stub-secret-123" });
    expect(ok.status).toBe(200);
    expect(validateStream(await lines(ok)).ok).toBe(true);
  });

  it("409 for a live id and for a finished one", async () => {
    const s = stub();
    const body = streamBody(words(40));
    const first = await post(s, body);
    expect((await post(s, body)).status).toBe(409);
    expect(validateStream(await lines(first)).ok).toBe(true);
    expect((await post(s, body)).status).toBe(409);
  });

  it("DELETE before POST leaves a tombstone: the POST gets start then end cancelled/client, no audio", async () => {
    const s = stub();
    const body = streamBody(words(10));
    const del = await fetch(`${s.url}/synthesize/${body.request_id}`, { method: "DELETE" });
    expect(await del.json()).toEqual({ state: "unknown" });
    const result = validateStream(await lines(await post(s, body)), { requestId: body.request_id });
    expect(result.errors).toEqual([]);
    expect(result.frames.map((f) => f.type)).toEqual(["start", "end"]);
    expect(lastEnd(result)).toMatchObject({ status: "cancelled", reason: "client", total_samples: 0 });
    expect((await post(s, body)).status).toBe(409);
  });

  it("DELETE of a queued request ends it cancelled/client with no audio", async () => {
    const s = stub();
    const running = post(s, streamBody(words(100)));
    await sleep(20);
    const queued = streamBody(words(10));
    const queuedResponse = post(s, queued);
    await sleep(20);
    const del = await fetch(`${s.url}/synthesize/${queued.request_id}`, { method: "DELETE" });
    expect(await del.json()).toEqual({ state: "queued" });
    const result = validateStream(await lines(await queuedResponse));
    expect(result.errors).toEqual([]);
    // Queued heartbeats may sit between start and end; there is never audio.
    expect(result.frames.filter((f) => f.type !== "state").map((f) => f.type)).toEqual(["start", "end"]);
    expect(result.frames[0]).toMatchObject({ state: "queued", queue_position: 1 });
    await (await running).text();
  });

  it("disconnect = cancel: the worker is freed for the next request", async () => {
    const s = stub({ pace: 0.05 });
    const abort = new AbortController();
    const first = streamBody(words(200));
    const firstResponse = await post(s, first, {}, abort.signal);
    const reader = firstResponse.body!.getReader();
    await reader.read();
    abort.abort();
    const next = streamBody(words(3));
    const result = validateStream(await lines(await post(s, next)));
    expect(result.errors).toEqual([]);
    expect(lastEnd(result).status).toBe("ok");
  });
});

describe("clone stream stub: priority and preemption", () => {
  it("an interactive arrival preempts a running prefetch at the next frame", async () => {
    const s = stub();
    const prefetch = streamBody(words(200), { priority: "prefetch" });
    const prefetchResponse = post(s, prefetch);
    await sleep(40);
    const interactive = streamBody(words(5));
    const interactiveResponse = await post(s, interactive);
    const pre = validateStream(await lines(await prefetchResponse));
    expect(pre.errors).toEqual([]);
    expect(lastEnd(pre)).toMatchObject({ status: "cancelled", reason: "preempted" });
    expect(pre.deliveredSamples).toBeGreaterThan(0);
    const int = validateStream(await lines(interactiveResponse));
    expect(int.errors).toEqual([]);
    expect((int.frames[0] as { queue_position: number }).queue_position).toBe(0);
    expect(lastEnd(int).status).toBe("ok");
  });

  it("interactive behind interactive waits its turn (no preemption among equals)", async () => {
    const s = stub();
    const first = post(s, streamBody(words(40)));
    await sleep(20);
    const second = await post(s, streamBody(words(5)));
    const a = validateStream(await lines(await first));
    const b = validateStream(await lines(second));
    expect(lastEnd(a).status).toBe("ok");
    expect((b.frames[0] as { queue_position: number }).queue_position).toBe(1);
    expect(lastEnd(b).status).toBe("ok");
  });

  it("PATCH promotes a queued prefetch past the queue, without a restart", async () => {
    const s = stub();
    const head = post(s, streamBody(words(60)));
    await sleep(20);
    const p1 = streamBody(words(3), { priority: "prefetch" });
    const p2 = streamBody(words(3), { priority: "prefetch" });
    const r1 = post(s, p1);
    await sleep(5);
    const r2 = post(s, p2);
    await sleep(20);
    const lower = await fetch(`${s.url}/synthesize/${p2.request_id}`, { method: "PATCH", body: JSON.stringify({ priority: "batch" }) });
    expect(lower.status).toBe(400);
    const promote = await fetch(`${s.url}/synthesize/${p2.request_id}`, { method: "PATCH", body: JSON.stringify({ priority: "interactive" }) });
    expect(await promote.json()).toEqual({ state: "queued", priority: "interactive" });
    for (const r of [head, r1, r2]) expect(validateStream(await lines(await r)).ok).toBe(true);
    expect(firstAudio(s.events, p2.request_id)).toBeLessThan(firstAudio(s.events, p1.request_id));
    const unknown = await fetch(`${s.url}/synthesize/${randomUUID()}`, { method: "PATCH", body: JSON.stringify({ priority: "interactive" }) });
    expect(unknown.status).toBe(404);
  });

  it("PATCH on a running prefetch keeps it running and protects it from preemption", async () => {
    const s = stub();
    const prefetch = streamBody(words(30), { priority: "prefetch" });
    const prefetchResponse = post(s, prefetch);
    await sleep(30);
    const promote = await fetch(`${s.url}/synthesize/${prefetch.request_id}`, { method: "PATCH", body: JSON.stringify({ priority: "interactive" }) });
    expect(await promote.json()).toEqual({ state: "running", priority: "interactive" });
    const interactive = post(s, streamBody(words(3)));
    const pre = validateStream(await lines(await prefetchResponse));
    expect(lastEnd(pre).status).toBe("ok");
    expect(pre.deliveredSamples).toBe(expectedSamplesForWords(30));
    expect(validateStream(await lines(await interactive)).ok).toBe(true);
  });

  it("a waiting batch runs after 3 consecutive interactive admissions", async () => {
    const s = stub();
    const head = post(s, streamBody(words(60)));
    await sleep(20);
    const batch = streamBody(words(2), { priority: "batch" });
    const interactives = Array.from({ length: 4 }, () => streamBody(words(2)));
    const responses = [post(s, batch)];
    await sleep(5);
    for (const body of interactives) {
      responses.push(post(s, body));
      await sleep(5);
    }
    for (const r of [head, ...responses]) expect(validateStream(await lines(await r)).ok).toBe(true);
    const order = [batch, ...interactives]
      .map((b) => ({ id: b.request_id, at: firstAudio(s.events, b.request_id) }))
      .sort((x, y) => x.at - y.at)
      .map((x) => x.id);
    expect(order).toEqual([interactives[0], interactives[1], interactives[2], batch, interactives[3]].map((b) => b.request_id));
  });
});

describe("clone stream stub: cancel fence", () => {
  it("the DELETE ack fences delivery even with a slow reader: no audio frame after the ack", async () => {
    const s = stub({ pace: 0.002, outboundFrames: 2 });
    const body = streamBody(words(400));
    const response = await post(s, body);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const first = await reader.read();
    text += decoder.decode(first.value, { stream: true });
    // Stop reading so the socket and the bounded queue fill up.
    await sleep(400);
    const began = performance.now();
    const del = await fetch(`${s.url}/synthesize/${body.request_id}`, { method: "DELETE" });
    const ackMs = performance.now() - began;
    expect(await del.json()).toEqual({ state: "running" });
    expect(ackMs).toBeLessThan(1000);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    const ack = s.events.find((e) => e.kind === "ack" && e.requestId === body.request_id);
    if (ack?.kind !== "ack") throw new Error("no ack event");
    // The bounded queue was full and the fence dropped what was still undelivered.
    expect(ack.discarded).toBe(2);
    const writes = s.events.filter((e) => e.kind === "write" && e.requestId === body.request_id);
    const afterAck = s.events.slice(s.events.indexOf(ack)).filter((e) => e.kind === "write" && e.requestId === body.request_id);
    expect(afterAck.map((e) => (e.kind === "write" ? e.type : ""))).toEqual(["end"]);
    const result = validateStream(splitNdjson(text), { ackIndex: ack.linesWritten });
    expect(result.errors).toEqual([]);
    expect(result.frames.length).toBe(writes.length);
    expect(lastEnd(result)).toMatchObject({ status: "cancelled", reason: "client" });
    // Generation stopped well short of the whole request.
    expect(result.deliveredSamples).toBeLessThan(expectedSamplesForWords(400) / 2);
  });

  it("slow-cancel: the reply is 'stopping' at the 1 s bound, and still no audio follows it", async () => {
    const s = stub({ pace: 0.05 });
    const body = streamBody(words(200));
    const response = post(s, body, { "x-stub-scenario": "slow-cancel" });
    await sleep(100);
    const began = performance.now();
    const del = await fetch(`${s.url}/synthesize/${body.request_id}`, { method: "DELETE" });
    expect(await del.json()).toEqual({ state: "stopping" });
    const ackMs = performance.now() - began;
    expect(ackMs).toBeGreaterThanOrEqual(950);
    expect(ackMs).toBeLessThan(1400);
    const ack = s.events.find((e) => e.kind === "ack" && e.requestId === body.request_id);
    if (ack?.kind !== "ack") throw new Error("no ack event");
    const result = validateStream(await lines(await response), { ackIndex: ack.linesWritten });
    expect(result.errors).toEqual([]);
    expect(lastEnd(result)).toMatchObject({ status: "cancelled", reason: "client" });
  });

  it("DELETE after the end replies done", async () => {
    const s = stub();
    const body = streamBody(words(2));
    expect(validateStream(await lines(await post(s, body))).ok).toBe(true);
    const del = await fetch(`${s.url}/synthesize/${body.request_id}`, { method: "DELETE" });
    expect(await del.json()).toEqual({ state: "done" });
  });
});

describe("clone stream stub CLI", () => {
  it("listens on the requested port with a token file and never prints the token", async () => {
    const tokenFile = testTmp(`stub-token-${process.pid}`);
    const token = `tok-${randomUUID()}`;
    writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
    const child = Bun.spawn(["bun", "scripts/clone-stream-stub.ts", "--port", "0", "--pace", "0.01", "--token-file", tokenFile], {
      cwd: `${import.meta.dir}/../..`,
      env: process.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const reader = child.stdout.getReader();
      let banner = "";
      // The deadline also bounds a pending read: a child that keeps stdout open without a banner
      // must not hang the test before the finally block can kill and reap it.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const startupTimeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("stub printed no banner within 10 s")), 10_000);
      });
      try {
        while (!banner.includes("\n")) {
          const { done, value } = await Promise.race([reader.read(), startupTimeout]);
          if (done) break;
          banner += new TextDecoder().decode(value);
        }
      } catch (error) {
        await reader.cancel().catch(() => {});
        throw error;
      } finally {
        clearTimeout(timer);
      }
      expect(banner).toContain("listening on http://127.0.0.1:");
      expect(banner).toContain("bearer token required");
      expect(banner).not.toContain(token);
      const url = /http:\/\/127\.0\.0\.1:\d+/.exec(banner)![0];
      const denied = await fetch(`${url}/synthesize`, { method: "POST", body: JSON.stringify(streamBody("hi")) });
      expect(denied.status).toBe(401);
      const ok = await fetch(`${url}/synthesize`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify(streamBody("one two three")),
      });
      expect(validateStream(await lines(ok)).ok).toBe(true);
    } finally {
      child.kill();
      await child.exited;
    }
    expect(await new Response(child.stderr).text()).not.toContain(token);
  });
});

describe("clone stream stub: request states and the timed contract", () => {
  // pace 0.1: every contract deadline is checked at timeScale 0.1 (start 200 ms, gap 500 ms, warm 300 ms, loading 1 s).
  const PACE = 0.1;

  it("start says generating when the request runs at once, and the timed validator accepts an ok stream", async () => {
    const s = stub({ pace: PACE });
    const requestStartMs = performance.now();
    const events = await timedLines(await post(s, streamBody(words(5))));
    const result = validateTimedStream(events, { requestStartMs, timeScale: PACE });
    expect(result.errors).toEqual([]);
    expect(result.frames[0]).toMatchObject({ type: "start", state: "generating", queue_position: 0 });
    expect(result.firstAudioClock).toBe("generating");
  });

  it("loading: state loading for ~3.8 s, then generating, then audio, inside the 10 s loading clock", async () => {
    const s = stub({ pace: PACE });
    const requestStartMs = performance.now();
    const events = await timedLines(await post(s, streamBody(words(5)), { "x-stub-scenario": "loading" }));
    const result = validateTimedStream(events, { requestStartMs, timeScale: PACE });
    expect(result.errors).toEqual([]);
    expect(result.frames[0]).toMatchObject({ state: "loading" });
    const states = result.frames.filter((f) => f.type === "state").map((f) => (f as { state: string }).state);
    expect(states.filter((x) => x === "loading").length).toBeGreaterThanOrEqual(1);
    expect(states[states.length - 1]).toBe("generating");
    // Lead ruling 21:20: heartbeats continue in generating until the first audio frame.
    expect(states.filter((x) => x === "generating").length).toBeGreaterThanOrEqual(2);
    expect(result.firstAudioClock).toBe("loading");
    // Past the 3 s warm budget (scaled), inside the 10 s loading budget.
    expect(result.firstAudioAfterMs!).toBeGreaterThan(3_000 * PACE);
    expect((lastEnd(result).stages?.load_ms ?? 0)).toBeGreaterThanOrEqual(3_800 * PACE - 10);
  });

  it("a long queue stays alive with queued heartbeats, then generating; timed-valid with no first-audio clock while queued", async () => {
    const s = stub({ pace: PACE });
    const head = post(s, streamBody(words(30)));
    await sleep(30);
    const requestStartMs = performance.now();
    const events = await timedLines(await post(s, streamBody(words(3))));
    await (await head).text();
    const result = validateTimedStream(events, { requestStartMs, timeScale: PACE });
    expect(result.errors).toEqual([]);
    expect(result.frames[0]).toMatchObject({ state: "queued", queue_position: 1 });
    const heartbeats = result.frames.filter((f) => f.type === "state" && (f as { state: string }).state === "queued");
    // The head runs ~12 s of audio (1.2 s at this pace): several 2 s heartbeats (200 ms here).
    expect(heartbeats.length).toBeGreaterThanOrEqual(3);
    expect(result.maxGapMs).toBeLessThan(5_000 * PACE);
    // Waiting longer than the warm budget while queued is fine.
    expect(events[events.length - 1].atMs - requestStartMs).toBeGreaterThan(3_000 * PACE);
  });

  it("slow-first-frame stays grammar-valid but the timed validator rejects it (warm timeout)", async () => {
    const s = stub({ pace: PACE });
    const requestStartMs = performance.now();
    const events = await timedLines(await post(s, streamBody(words(3)), { "x-stub-scenario": "slow-first-frame" }));
    expect(validateStream(events.map((e) => e.line)).ok).toBe(true);
    const result = validateTimedStream(events, { requestStartMs, timeScale: PACE });
    expect(result.ok).toBe(false);
    expect(result.errors.join("\n")).toContain("after generating was announced");
  });

  it("canonicalizes an uppercase request_id to lowercase, and the validator matches it case-insensitively", async () => {
    const s = stub();
    const upper = randomUUID().toUpperCase();
    const result = validateStream(await lines(await post(s, streamBody(words(2), { request_id: upper }))), { requestId: upper });
    expect(result.errors).toEqual([]);
    expect(result.frames[0]).toMatchObject({ request_id: upper.toLowerCase() });
    expect((await post(s, streamBody("hi", { request_id: upper.toLowerCase() }))).status).toBe(409);
  });
});

describe("clone stream stub: review findings (CodeRabbit on #1068)", () => {
  /** Resolves with the stream's lines, or rejects after `ms` (the stub held the worker). */
  async function linesWithin(response: Promise<Response>, ms: number): Promise<string[]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no complete stream within ${ms} ms`)), ms); });
    try {
      return await Promise.race([response.then(lines), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function waitFor(check: () => boolean, ms: number, what: string): Promise<void> {
    const deadline = performance.now() + ms;
    while (!check()) {
      if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await sleep(5);
    }
  }

  it("rejects outbound capacities that could never stream", () => {
    for (const outboundFrames of [0, -1, 1.5, Number.NaN]) {
      expect(() => startCloneStreamStub({ port: 0, outboundFrames })).toThrow("outboundFrames must be a positive integer");
    }
  });

  it("a capacity of 1 still streams", async () => {
    const s = stub({ outboundFrames: 1 });
    const result = validateStream(await lines(await post(s, streamBody(words(10)))));
    expect(result.errors).toEqual([]);
  });

  it("a preempted prefetch whose reader stopped reading does not hold the worker from an interactive request", async () => {
    const s = stub({ pace: 0.002, outboundFrames: 2 });
    const prefetch = streamBody(words(400), { priority: "prefetch" });
    const prefetchResponse = await post(s, prefetch);
    const reader = prefetchResponse.body!.getReader();
    await reader.read();
    // Stop reading so the socket and the bounded queue fill: the worker waits for queue space.
    await sleep(400);
    try {
      const interactive = streamBody(words(3));
      const result = validateStream(await linesWithin(post(s, interactive), 3_000));
      expect(result.errors).toEqual([]);
      expect(lastEnd(result).status).toBe("ok");
    } finally {
      await reader.cancel();
    }
  }, 15_000);

  it("queue_position counts the protected batch turn that runs first", async () => {
    const s = stub();
    // Every body is read as it arrives, so no reader holds the worker.
    const read = (r: Promise<Response>) => r.then(lines);
    const head = read(post(s, streamBody(words(60))));
    await sleep(20);
    const batch = streamBody(words(2), { priority: "batch" });
    const responses = [read(post(s, batch))];
    await sleep(5);
    // The third interactive is long, so a fourth arrives while it runs with the streak at 3.
    const interactives = [streamBody(words(2)), streamBody(words(2)), streamBody(words(60)), streamBody(words(2))];
    for (const body of interactives) {
      responses.push(read(post(s, body)));
      await sleep(5);
    }
    await waitFor(() => firstAudio(s.events, interactives[2].request_id) !== -1, 5_000, "the third interactive to run");
    const late = streamBody(words(2));
    const lateResponse = await post(s, late);
    const lateResult = validateStream(await lines(lateResponse));
    expect(lateResult.errors).toEqual([]);
    // Ahead of it: the running interactive, the protected batch turn, and the earlier interactive.
    expect(lateResult.frames[0]).toMatchObject({ type: "start", state: "queued", queue_position: 3 });
    const heartbeat = lateResult.frames.find((f) => f.type === "state" && (f as { queue_position?: number }).queue_position !== undefined);
    if (heartbeat) expect((heartbeat as { queue_position: number }).queue_position).toBeLessThanOrEqual(3);
    for (const r of [head, ...responses]) expect(validateStream(await r).ok).toBe(true);
    expect(firstAudio(s.events, batch.request_id)).toBeLessThan(firstAudio(s.events, interactives[3].request_id));
    expect(firstAudio(s.events, interactives[3].request_id)).toBeLessThan(firstAudio(s.events, late.request_id));
  }, 15_000);

  it("no state heartbeat is written after a DELETE fence, even while generation is still stopping", async () => {
    const s = stub({ pace: 1, heartbeatMs: 50 });
    const body = streamBody(words(200));
    const response = await post(s, body, { "x-stub-scenario": "slow-cancel" });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = decoder.decode((await reader.read()).value, { stream: true });
    // Before the first audio frame (150 ms at pace 1): the slow stop keeps the request live 1.5 s.
    const del = await fetch(`${s.url}/synthesize/${body.request_id}`, { method: "DELETE" });
    expect(await del.json()).toEqual({ state: "stopping" });
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    const ack = s.events.find((e) => e.kind === "ack" && e.requestId === body.request_id);
    if (ack?.kind !== "ack") throw new Error("no ack event");
    const afterAck = s.events.slice(s.events.indexOf(ack)).filter((e) => e.kind === "write" && e.requestId === body.request_id);
    expect(afterAck.map((e) => (e.kind === "write" ? e.type : ""))).toEqual(["end"]);
    const result = validateStream(splitNdjson(text), { ackIndex: ack.linesWritten });
    expect(result.errors).toEqual([]);
    expect(result.deliveredSamples).toBe(0);
    expect(lastEnd(result)).toMatchObject({ status: "cancelled", reason: "client" });
  }, 15_000);

  it("an interactive arrival during a prefetch's model load waits for the load, then preempts", async () => {
    const PACE = 0.1;
    const s = stub({ pace: PACE });
    const prefetch = streamBody(words(30), { priority: "prefetch" });
    const prefetchResponse = post(s, prefetch, { "x-stub-scenario": "loading" });
    await sleep(50);
    const interactive = streamBody(words(3));
    const interactiveResponse = post(s, interactive);
    const pre = validateStream(await lines(await prefetchResponse));
    expect(pre.errors).toEqual([]);
    const end = lastEnd(pre);
    expect(end).toMatchObject({ status: "cancelled", reason: "preempted", total_samples: 0 });
    // The load was not cut short by the preemption.
    expect(end.stages?.load_ms ?? 0).toBeGreaterThanOrEqual(3_800 * PACE - 10);
    const int = validateStream(await lines(await interactiveResponse));
    expect(int.errors).toEqual([]);
    expect(lastEnd(int).status).toBe("ok");
  });

  it("a DELETE after a deferred preemption still cancels the load at once, ending cancelled/client", async () => {
    const s = stub({ pace: 0.1 });
    const prefetch = streamBody(words(30), { priority: "prefetch" });
    const prefetchResponse = post(s, prefetch, { "x-stub-scenario": "loading" });
    await sleep(50);
    const interactiveResponse = post(s, streamBody(words(3)));
    await sleep(30);
    const del = await fetch(`${s.url}/synthesize/${prefetch.request_id}`, { method: "DELETE" });
    expect(await del.json()).toEqual({ state: "running" });
    const ack = s.events.find((e) => e.kind === "ack" && e.requestId === prefetch.request_id);
    if (ack?.kind !== "ack") throw new Error("no ack event");
    const pre = validateStream(await lines(await prefetchResponse), { ackIndex: ack.linesWritten });
    expect(pre.errors).toEqual([]);
    expect(lastEnd(pre)).toMatchObject({ status: "cancelled", reason: "client" });
    expect(validateStream(await lines(await interactiveResponse)).ok).toBe(true);
  });

  it("DELETE after generation finished but before the reader drained it fences the undelivered audio", async () => {
    const s = stub({ pace: 0.002, outboundFrames: 5_000 });
    const body = streamBody(words(1_000));
    const response = await post(s, body);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = decoder.decode((await reader.read()).value, { stream: true });
    // Generation never waits (a huge queue), so it finishes while most frames are still undelivered.
    await waitFor(() => s.events.some((e) => e.kind === "finished" && e.requestId === body.request_id), 12_000, "generation to finish");
    const finished = s.events.find((e) => e.kind === "finished" && e.requestId === body.request_id);
    expect(finished).toMatchObject({ undelivered: true });
    const del = await fetch(`${s.url}/synthesize/${body.request_id}`, { method: "DELETE" });
    expect(await del.json()).toEqual({ state: "done" });
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    const ack = s.events.find((e) => e.kind === "ack" && e.requestId === body.request_id);
    if (ack?.kind !== "ack") throw new Error("no ack event");
    expect(ack.discarded).toBeGreaterThan(0);
    const result = validateStream(splitNdjson(text), { ackIndex: ack.linesWritten });
    expect(result.errors).toEqual([]);
    expect(lastEnd(result)).toMatchObject({ status: "cancelled", reason: "client" });
    expect(result.deliveredSamples).toBeLessThan(expectedSamplesForWords(1_000));
  }, 20_000);

  it("PATCH on a spent tombstone id answers 409 done, like DELETE and POST", async () => {
    const s = stub();
    const body = streamBody(words(5));
    await fetch(`${s.url}/synthesize/${body.request_id}`, { method: "DELETE" });
    expect(validateStream(await lines(await post(s, body))).ok).toBe(true);
    const patch = await fetch(`${s.url}/synthesize/${body.request_id}`, { method: "PATCH", body: JSON.stringify({ priority: "interactive" }) });
    expect(patch.status).toBe(409);
    expect(await patch.json()).toEqual({ state: "done" });
    const del = await fetch(`${s.url}/synthesize/${body.request_id}`, { method: "DELETE" });
    expect(await del.json()).toEqual({ state: "done" });
  });
});
