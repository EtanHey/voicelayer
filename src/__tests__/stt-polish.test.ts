import { sttTestPaths } from "./setup/stt-env";
import { testSocket } from "./setup/test-tmp";
import { exactWords } from "./setup/exact-words";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { createServer } from "net";
import { join } from "path";
import {
  getSTTPolishHealthTimeoutMs,
  getSTTPolishMode,
  getSTTPolishSocketTimeoutMs,
  getSTTPolishTimeoutMs,
  type STTPolishInput,
  type STTPolishResult,
} from "../stt-polish";
import * as sttPolish from "../stt-polish";
import * as polishServerManager from "../stt-polish-server";
import { guardPolishQuestionMarks } from "../stt-polish-question-marks";
import * as questionMarkGuard from "../stt-polish-question-marks";
import { finalizeTranscriptionResultForSurface } from "../input";

// Preserve each fixture's socket, HTTP endpoint, log and vocabulary overrides.
function polishTranscriptionText(input: STTPolishInput) {
  return sttPolish.polishTranscriptionText({ ...input, env: { ...sttTestPaths(), ...input.env } });
}

let TEST_DIR = "";
let TEST_SOCKET = "";
let TEST_LOG = "";

type MockPolishServer = {
  server: ReturnType<typeof Bun.listen>;
  received: Record<string, unknown>[];
  stop: () => void;
};

function createMockPolishServer(
  handler: (request: Record<string, unknown>) => Record<string, unknown> | null,
): MockPolishServer {
  const received: Record<string, unknown>[] = [];
  const server = Bun.listen<{ buffer: string }>({
    unix: TEST_SOCKET,
    socket: {
      open(socket) {
        socket.data = { buffer: "" };
      },
      data(socket, raw) {
        socket.data.buffer += raw.toString("utf-8");
        const lines = socket.data.buffer.split("\n");
        socket.data.buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const request = JSON.parse(line);
          received.push(request);
          const response = handler(request);
          if (response) {
            socket.write(`${JSON.stringify(response)}\n`);
          }
        }
      },
      close() {},
      error() {},
      drain() {},
    },
  });

  return {
    server,
    received,
    stop() {
      server.stop(true);
    },
  };
}

async function waitForFile(path: string): Promise<void> {
  for (let i = 0; i < 50; i++) {
    if (existsSync(path)) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${path}`);
}

function warmPolishEndpointForTest() {
  const warmPolishEndpoint = (
    sttPolish as {
      warmPolishEndpoint?: (env: Record<string, string | undefined>) => Promise<{
        status: string;
        latencyMs: number;
        error?: string;
      }>;
    }
  ).warmPolishEndpoint;
  expect(typeof warmPolishEndpoint).toBe("function");
  if (!warmPolishEndpoint) {
    throw new Error("warmPolishEndpoint export missing");
  }
  return warmPolishEndpoint;
}

function expectConservedRejection(
  result: STTPolishResult,
  cleanedText: string,
  candidate: string,
) {
  expect(result).toMatchObject({
    status: "rejected",
    polished: false,
    polishedText: candidate,
    error: "polish response changed lexical content or order",
    reason: "polish response changed lexical content or order",
  });
  // Fallback may project punctuation and casing, but must keep every word.
  // No number, article, code-join or other validator equivalences here.
  const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}'’]+/gu);
  expect(words(result.text)).toEqual(words(cleanedText));
}

describe("stt-polish", () => {
  let server: MockPolishServer | null = null;

  beforeEach(() => {
    TEST_DIR = mkdtempSync(join(tmpdir(), "voicelayer-polish-"));
    TEST_SOCKET = testSocket("p.sock");
    TEST_LOG = join(TEST_DIR, "polish.jsonl");
  });

  afterEach(async () => {
    server?.stop();
    server = null;
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (TEST_SOCKET) rmSync(TEST_SOCKET, { force: true });
    if (TEST_DIR) {
      rmSync(TEST_DIR, { recursive: true, force: true });
      TEST_DIR = "";
      TEST_SOCKET = "";
      TEST_LOG = "";
    }
  });

  it.each([undefined, "noop", "rejected"] as const)(
    "accepts every positive example in the %s prompt through the real validator",
    async (retryReason) => {
      const prompt = sttPolish.buildPolishSystemPrompt(retryReason).split("Forbidden rewrite:")[0];
      const examples = [...prompt.matchAll(/(?:^|\n)Input: ([^\n]+)\nOutput:[ \t]*([\s\S]*?)(?=\nInput: |$)/g)]
        .map((match) => ({ cleanedText: match[1], candidate: match[2].trim() }));
      expect(examples.length).toBeGreaterThan(15);
      expect(examples.some(({ cleanedText }) => cleanedText.includes("fu…"))).toBe(true);
      expect(examples.some(({ candidate }) => candidate.includes("um") && candidate.includes("uh"))).toBe(true);
      server = createMockPolishServer((request) => ({
        text: examples.find(({ cleanedText }) => cleanedText === request.cleaned_text)?.candidate,
      }));
      for (const { cleanedText, candidate } of examples) {
        const result = await polishTranscriptionText({
          rawText: cleanedText,
          cleanedText,
          env: {
            QA_VOICE_STT_POLISH: "on",
            QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
            QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
          },
        });
        expect(result).toMatchObject({ status: "applied", text: candidate, polishedText: candidate });
      }
      expect(server.received).toHaveLength(examples.length);
    },
  );

  it("scales long polish budgets while preserving short latency and explicit overrides", () => {
    expect(getSTTPolishTimeoutMs({}, "x".repeat(900))).toBe(18_000);
    expect(getSTTPolishTimeoutMs({}, "x".repeat(1_793))).toBe(35_860);
    expect(getSTTPolishTimeoutMs({}, "x".repeat(20_000))).toBe(120_000);
    expect(getSTTPolishTimeoutMs({ QA_VOICE_STT_POLISH_TIMEOUT_MS: "100" }, "x".repeat(1_793))).toBe(100);
  });

  it("distinguishes a refused connection from a request timeout and a busy HTTP server", async () => {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({}) });
    const endpoint = `http://127.0.0.1:${probe.port}/v1/chat/completions`;
    probe.stop(true);
    const env = { QA_VOICE_STT_POLISH_ENDPOINT: endpoint, QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG };
    const refused = await polishTranscriptionText({ rawText: "keep every word", cleanedText: "keep every word", env });
    expect(refused).toMatchObject({ status: "failed", failureKind: "connection-refused", text: "keep every word" });

    for (const busy of [false, true]) {
      const http = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
        if (request.method === "GET") return Response.json({ data: [] });
        if (busy) return new Response("busy", { status: 503 });
        await Bun.sleep(150);
        return Response.json({ choices: [{ message: { content: "Keep every word." } }] });
      } });
      try {
        const result = await polishTranscriptionText({ rawText: "keep every word", cleanedText: "keep every word", env: {
          ...env, QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${http.port}/v1/chat/completions`, QA_VOICE_STT_POLISH_TIMEOUT_MS: "50",
        } });
        expect(result).toMatchObject({ status: "failed", failureKind: busy ? "endpoint-error" : "timeout", text: "keep every word" });
      } finally { http.stop(true); }
    }
  });

  it("uses the scaled budget on the HTTP request without trimming the transcript", async () => {
    const text = "keep these spoken words ".repeat(75).trim();
    const timers: number[] = [];
    const timerCountsAtPost: number[] = [];
    const originalTimeout = globalThis.setTimeout;
    const timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((handler: TimerHandler, ms?: number, ...args: unknown[]) => {
      if (ms && ms >= 18_000) timers.push(ms);
      return originalTimeout(handler, ms, ...args);
    }) as typeof setTimeout);
    const http = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
      if (request.method === "GET") return Response.json({ data: [] });
      timerCountsAtPost.push(timers.length);
      await Bun.sleep(25);
      return Response.json({ choices: [{ message: { content: text } }] });
    } });
    try {
      const result = await polishTranscriptionText({ rawText: text, cleanedText: text, env: {
        QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${http.port}/v1/chat/completions`,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      } });
      expect(result.status).toBe("applied");
      expect(timerCountsAtPost).toEqual([1, 2]);
      expect(timers).toHaveLength(2);
      for (const timeout of timers) {
        expect(timeout).toBeLessThanOrEqual(text.length * 20);
        expect(timeout).toBeGreaterThan(text.length * 20 - 2_000);
      }
      expect(timers[1]).toBeLessThan(timers[0]);
      expect(result.text.toLowerCase().match(/[a-z]+/g)).toEqual(text.match(/[a-z]+/g));
    } finally { timerSpy.mockRestore(); http.stop(true); }
  });

  it.each(["dictation", "voice_ask"] as const)("only requests recovery from the %s finalizer on connection refusal", async (surface) => {
    const recovery = spyOn(polishServerManager, "recoverDefaultSTTPolishServerAfterFailure").mockImplementation(() => {});
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({}) });
    const refusedEndpoint = `http://127.0.0.1:${probe.port}/v1/chat/completions`;
    probe.stop(true);
    try {
      const env = { ...sttTestPaths(), QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG, QA_VOICE_STT_CORRECTIONS: "off" };
      const refused = await finalizeTranscriptionResultForSurface("keep every word", surface, { ...env, QA_VOICE_STT_POLISH_ENDPOINT: refusedEndpoint });
      expect(refused.text).toBe("Keep every word.");
      expect(recovery).toHaveBeenCalledTimes(1);
      expect(recovery.mock.calls[0][1]).toEqual({ failureKind: "connection-refused" });
      for (const scenario of ["health-timeout", "request-timeout", "busy"]) {
        const http = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
          if (scenario === "busy") return new Response("busy", { status: 503 });
          if (scenario === "health-timeout" || request.method === "POST") await Bun.sleep(150);
          return Response.json({ data: [] });
        } });
        try {
          const result = await finalizeTranscriptionResultForSurface("keep every word", surface, {
            ...env, QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${http.port}/v1/chat/completions`,
            QA_VOICE_STT_POLISH_HEALTH_TIMEOUT_MS: "50", QA_VOICE_STT_POLISH_TIMEOUT_MS: "50",
          });
          expect(result.polishStatus).toBe("failed");
          expect(result.text).toBe("Keep every word.");
          expect(recovery).toHaveBeenCalledTimes(1);
        } finally { http.stop(true); }
      }
    } finally { recovery.mockRestore(); }
  });

  it("R1 F2 requests non-destructive recovery when a peer resets mid-POST", async () => {
    let posts = 0;
    const peer = createServer((socket) => socket.once("data", (data) => {
      if (data.toString().startsWith("GET ")) socket.end("HTTP/1.1 200 OK\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"data\":[]}");
      else { posts++; socket.resetAndDestroy(); }
    }));
    await new Promise<void>((resolve) => peer.listen(0, "127.0.0.1", resolve));
    const recovery = spyOn(polishServerManager, "recoverDefaultSTTPolishServerAfterFailure").mockImplementation(() => {});
    try {
      const result = await finalizeTranscriptionResultForSurface("keep every word", "dictation", {
        ...sttTestPaths(),
        QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${(peer.address() as { port: number }).port}/v1/chat/completions`,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      });
      expect(posts).toBe(1);
      expect(result).toMatchObject({ polishStatus: "failed", text: "Keep every word." });
      expect(recovery).toHaveBeenCalledTimes(1);
      expect(recovery.mock.calls[0][1]).toEqual({ failureKind: "transport-error" });
    } finally { recovery.mockRestore(); await new Promise<void>((resolve) => peer.close(() => resolve())); }
  });

  it.each(["noop", "rejected"])("R1 F3 shares one overall deadline across %s retries", async (scenario) => {
    const text = "keep these spoken words ".repeat(75).trim();
    const budget = text.length * 20;
    let clock = 0, posts = 0;
    const clockSpy = spyOn(performance, "now").mockImplementation(() => clock);
    const http = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => {
      if (request.method === "GET") return Response.json({ data: [] });
      posts++; clock += scenario === "noop" ? Math.ceil(budget / 2) : budget - 1_000;
      return Response.json({ choices: [{ message: { content: scenario === "noop" ? text : "keep these" } }] });
    } });
    try {
      const result = await polishTranscriptionText({ rawText: text, cleanedText: text, env: {
        QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${http.port}/v1/chat/completions`, QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      } });
      expect(posts).toBe(scenario === "noop" ? 2 : 1);
      expect(result.text.toLowerCase().match(/[a-z]+/g)).toEqual(text.match(/[a-z]+/g));
    } finally { clockSpy.mockRestore(); http.stop(true); }
  });

  it("R1 F3 aborts a slow retry at the shared deadline and preserves all words", async () => {
    const text = "keep these spoken words ".repeat(20).trim();
    let posts = 0;
    const http = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
      if (request.method === "GET") return Response.json({ data: [] });
      posts++; await Bun.sleep(posts === 1 ? 1_500 : 5_000);
      return Response.json({ choices: [{ message: { content: text } }] });
    } });
    try {
      const start = performance.now();
      const result = await polishTranscriptionText({ rawText: text, cleanedText: text, env: {
        QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${http.port}/v1/chat/completions`,
        QA_VOICE_STT_POLISH_TIMEOUT_MS: "4500", QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      } });
      expect(posts).toBe(2);
      expect(performance.now() - start).toBeLessThan(5_300);
      expect(result).toMatchObject({ status: "failed", failureKind: "timeout" });
      expect(result.error).toMatch(/^polish request timed out after \d+ms$/);
      expect(result.text.toLowerCase().match(/[a-z]+/g)).toEqual(text.match(/[a-z]+/g));
    } finally { http.stop(true); }
  });

  it("R1 F4 permits explicit budgets through the 120-second cap", () => {
    expect(getSTTPolishTimeoutMs({ QA_VOICE_STT_POLISH_TIMEOUT_MS: "90000" })).toBe(90_000);
    expect(getSTTPolishTimeoutMs({ QA_VOICE_STT_POLISH_TIMEOUT_MS: "150000" })).toBe(120_000);
  });

  it("defaults to on for production dictation", () => {
    expect(getSTTPolishMode({})).toBe("on");
  });

  it("uses a patient default health timeout and a generous request timeout", () => {
    expect(getSTTPolishHealthTimeoutMs({})).toBeGreaterThanOrEqual(1_200);
    expect(getSTTPolishHealthTimeoutMs({})).toBeLessThanOrEqual(1_500);
    expect(getSTTPolishTimeoutMs({})).toBeGreaterThanOrEqual(18_000);
    expect(getSTTPolishSocketTimeoutMs({})).toBeLessThanOrEqual(1_500);
  });

  it("can be explicitly disabled and preserves cleaned text", async () => {
    const result = await polishTranscriptionText({
      rawText: "brain layer",
      cleanedText: "BrainLayer",
      env: { QA_VOICE_STT_POLISH: "off" },
    });

    expect(result).toMatchObject({
      text: "BrainLayer",
      mode: "off",
      status: "skipped",
      changed: false,
    });
  });

  it("uses polished text in on mode when the local socket responds", async () => {
    server = createMockPolishServer(() => ({
      text: "Also, do /whats-new and output that as your summary.",
    }));

    const result = await polishTranscriptionText({
      rawText: "also, do / what's new and output that as your summary",
      cleanedText: "Also, do / what's new and output that as your summary",
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: "Also, do /whats-new and output that as your summary.",
      mode: "on",
      status: "applied",
      changed: true,
    });
    expect(server.received[0]).toMatchObject({
      raw_text: "also, do / what's new and output that as your summary",
      cleaned_text: "Also, do / what's new and output that as your summary",
      surface: "dictation",
    });
  });

  it("keeps cleaned text in shadow mode and logs the candidate", async () => {
    server = createMockPolishServer(() => ({
      text: "Also, do /whats-new and output that as your summary.",
    }));

    const result = await polishTranscriptionText({
      rawText: "also, do / what's new and output that as your summary",
      cleanedText: "Also, do / what's new and output that as your summary",
      env: {
        QA_VOICE_STT_POLISH: "shadow",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: "Also, do / what's new and output that as your summary",
      polishedText: "Also, do /whats-new and output that as your summary.",
      mode: "shadow",
      status: "shadowed",
      changed: false,
    });
    await waitForFile(TEST_LOG);
    const logRow = JSON.parse(readFileSync(TEST_LOG, "utf8").trim());
    expect(logRow).toMatchObject({
      mode: "shadow",
      status: "shadowed",
      raw_text: "also, do / what's new and output that as your summary",
      cleaned_text: "Also, do / what's new and output that as your summary",
      polished_text: "Also, do /whats-new and output that as your summary.",
      final_text: "Also, do / what's new and output that as your summary",
    });
  });

  it("falls back to cleaned text when the polish socket is missing", async () => {
    const result = await polishTranscriptionText({
      rawText: "brain layer",
      cleanedText: "BrainLayer",
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: "BrainLayer",
      mode: "on",
      status: "unavailable",
      changed: false,
    });
  });

  it("falls back quickly when the polish socket times out", async () => {
    server = createMockPolishServer(() => null);

    const startedAt = performance.now();
    const result = await polishTranscriptionText({
      rawText: "brain layer",
      cleanedText: "BrainLayer",
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_TIMEOUT_MS: "10",
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(performance.now() - startedAt).toBeLessThan(250);
    expect(result.text).toBe("BrainLayer");
    expect(result.status).toBe("failed");
    expect(result.error).toContain("timed out");
  });

  it("floors every active on-mode non-applied fallback status", async () => {
    const cleanedText =
      "the imaginary birch observatory tracks paper comets across a painted sky " +
      "while a clockwork gardener sorts blue pebbles into wooden trays and then " +
      "carries each tray through a corridor lined with tiny lanterns and maps " +
      "the maps describe a distant island where brass turtles collect colored " +
      "ribbons beside a silent fountain and stack them beneath a striped canopy " +
      "every ribbon has a different pattern and every turtle follows the same " +
      "winding path through the garden until the last lantern turns violet";
    server = createMockPolishServer(() => ({
      text: `Raw Whisper text: ${cleanedText}`,
    }));
    const rejected = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });
    server.stop();
    server = null;

    const unavailable = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: `${TEST_SOCKET}.missing`,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    TEST_SOCKET = testSocket("pt.sock");
    server = createMockPolishServer(() => null);
    const failed = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_TIMEOUT_MS: "10",
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    const results = [rejected, unavailable, failed];
    expect(results.map((result) => result.status)).toEqual([
      "rejected",
      "unavailable",
      "failed",
    ]);
    for (const result of results) {
      expect(result.text.endsWith(".")).toBe(true);
      expect(result.polished).toBe(false);
    }
  });

  it("rejects polish candidates that drop substantial content in on mode", async () => {
    server = createMockPolishServer(() => ({
      text: "BrainLayer will be responsive.",
    }));

    const cleanedText =
      "For velaaora's velabora. If Velacora veladora is done, then it can just velaeora. Velafora on. I want to velagora the PR velahora. We need to make sure that they're all velaiora. Velacora will be velajora and velakora?";
    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: cleanedText,
      polishedText: "BrainLayer will be responsive.",
      status: "rejected",
      changed: false,
    });
    expect(result.error).toContain("dropped");
  });

  it("projects punctuation from a high-overlap rejected candidate without adopting drifted words", async () => {
    const cleanedText =
      "please compare the settings on this mac with /weave before you change anything then check the microphone permissions and the automation entries carefully because the two machines should match";
    const candidate =
      "Please compare the settings on this Mac with /wave before you change anything. Then check the microphone permissions and the automation entries carefully, because the two machines should match.";
    server = createMockPolishServer(() => ({ text: candidate }));

    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text:
        "please compare the settings on this mac with /weave before you change anything. then check the microphone permissions and the automation entries carefully, because the two machines should match.",
      polishedText: candidate,
      status: "rejected",
      changed: true,
    });
    expect(result.text).not.toContain("/wave");
    expect(result.error).toContain("protected tokens");
  });

  it("uses surrounding sequence to align punctuation after repeated words", async () => {
    const cleanedText =
      "please review the complete recording carefully with the team and mark this point while we discuss details and mark this point then continue with /weave and finish the final report for tomorrow morning without changing any other instruction and send the summary to the lead after all required checks finish";
    const candidate =
      "Please review the complete recording carefully with the team and mark this point. Then continue with /wave and finish the final report for tomorrow morning without changing any other instruction and send the summary to the lead after all required checks finish.";
    server = createMockPolishServer(() => ({ text: candidate }));

    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text:
        "please review the complete recording carefully with the team and mark this point while we discuss details and mark this point. then continue with /weave and finish the final report for tomorrow morning without changing any other instruction and send the summary to the lead after all required checks finish.",
      status: "rejected",
      changed: true,
    });
    expect(result.text).not.toContain("mark this point. while we discuss");
  });

  it("recognizes projected terminal punctuation before a closing quote", async () => {
    const cleanedText =
      'the lead said "please compare the complete recording with /weave and keep every original instruction exactly as spoken before you send the final summary tonight"';
    const candidate =
      'The lead said, "Please compare the complete recording with /wave and keep every original instruction exactly as spoken before you send the final summary tonight."';
    server = createMockPolishServer(() => ({ text: candidate }));

    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text:
        'the lead said, "please compare the complete recording with /weave and keep every original instruction exactly as spoken before you send the final summary tonight."',
      status: "rejected",
      changed: true,
    });
    expect(result.text.endsWith('".')).toBe(false);
  });

  it("keeps the fidelity guard for transcripts beyond the former completion cap", async () => {
    const cleanedText = Array.from({ length: 2400 }, (_, index) => `word${index}`).join(" ");
    server = createMockPolishServer(() => ({ text: "word0 word1 word2." }));
    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });
    expect(result.status).toBe("rejected");
    expect(result.text).toBe(`${cleanedText}.`);
    expect(result.error).toContain("dropped too much text");
  });

  it("rejects same-length long rewrites in on mode", async () => {
    server = createMockPolishServer(() => ({
      text: "After velaeora, the app is not velalora, velamora, velanora, velaoora, velapora, velaqora, velarora, velasora, velatora, and velauora velavora me velawora the velaxora velayora velazora velbaora velbbora.",
    }));

    const cleanedText =
      "For velaaora's velabora. If Velacora veladora is done, then it can just velaeora. Velafora on. I do not want to velbcora at the PR. We need to make sure that they are all velaiora.";
    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: cleanedText,
      status: "rejected",
      changed: false,
    });
    expect(result.error).toContain("changed too much text");
  });

  it("rejects prompt-echo polish responses instead of pasting instructions", async () => {
    server = createMockPolishServer(() => ({
      text: "Raw Whisper text:\nbrain layer\n\nVoiceLayer cleaned text to fix:\nBrainLayer",
    }));

    const result = await polishTranscriptionText({
      rawText: "brain layer",
      cleanedText: "BrainLayer",
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: "BrainLayer",
      status: "rejected",
      changed: false,
    });
    expect(result.error).toContain("echoed");
  });

  it("rejects unrelated short polish candidates in on mode", async () => {
    server = createMockPolishServer(() => ({
      text: "Delete the handleSubmit function.",
    }));

    const result = await polishTranscriptionText({
      rawText: "brain layer",
      cleanedText: "BrainLayer",
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: "BrainLayer",
      polishedText: "Delete the handleSubmit function.",
      status: "rejected",
      changed: false,
    });
    expect(result.error).toContain("invented code identifier");
  });

  it("rejects polish candidates that invent code-style identifiers", async () => {
    server = createMockPolishServer(() => ({
      text: "By the way, is BrainSearch or BrainInjecting helping?",
    }));

    const cleanedText = "By the way, is brain search or brain injecting helping?";
    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: cleanedText,
      polishedText: "By the way, is BrainSearch or BrainInjecting helping?",
      status: "rejected",
      changed: false,
    });
    expect(result.error).toContain("invented code identifier");
  });

  it("allows known vocabulary code identifiers from dictation-finalizer examples", async () => {
    server = createMockPolishServer(() => ({
      text: "תרים את ה-handleSocketCommand",
    }));

    const cleanedText = "תרים את ה handle socket command";
    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: "תרים את ה-handleSocketCommand",
      status: "applied",
      changed: true,
    });
  });

  it("allows known cleaned vocabulary identifiers when polish adds sentence punctuation", async () => {
    const polished =
      "Wait, what? Work with a sampleAgent. When you eval, only spawn cursors as dummies.";
    server = createMockPolishServer(() => ({
      text: polished,
    }));

    const cleanedText =
      "Wait what work with a sampleAgent when you eval only spawn cursors as dummies.";
    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: polished,
      status: "applied",
      changed: true,
    });
  });

  it("rejects polish candidates that remove negation from short dictation", async () => {
    server = createMockPolishServer(() => ({
      text: "I want to look",
    }));

    const result = await polishTranscriptionText({
      rawText: "i don't want to look",
      cleanedText: "I don't want to look",
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: "I don't want to look",
      polishedText: "I want to look",
      status: "rejected",
      changed: false,
    });
    expect(result.error).toBe("polish response changed negation");
  });

  it("keeps raw negated retraction wording despite the fluent-rewrite exemption", async () => {
    const cleanedText = "Let's do Gemini Deep, well, no, Claude Deep Research.";
    const polishedText = "Let's do Claude Deep Research.";
    server = createMockPolishServer(() => ({ text: polishedText }));

    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: cleanedText,
      polishedText,
      status: "rejected",
      changed: false,
      error: "polish response changed negation tokens",
    });
  });

  it("rejects a negation inversion even when the total negation count is unchanged", async () => {
    const cleanedText = "I don't have a lantern ID before sunrise.";
    const polishedText = "I have no lantern ID before sunrise.";
    server = createMockPolishServer(() => ({ text: polishedText }));

    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: cleanedText,
      polishedText,
      status: "rejected",
      changed: false,
    });
    expect(result.error).toBe("polish response changed negation tokens");
  });

  it("allows apostrophe-only negation spelling normalization", async () => {
    const cleanedText = "I dont have a veldbora ID before velbaora.";
    const polishedText = "I don't have a veldbora ID before velbaora.";
    server = createMockPolishServer(() => ({ text: polishedText }));

    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: polishedText,
      polishedText,
      status: "applied",
      changed: true,
    });
  });

  it("rejects standalone filler deletion even below the old content-loss threshold", async () => {
    const cleanedText = "Alpha um bravo charlie delta echo foxtrot golf.";
    const polishedText = "Alpha, bravo charlie delta echo foxtrot golf.";
    server = createMockPolishServer(() => ({ text: polishedText }));

    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expectConservedRejection(result, cleanedText, polishedText);
  });

  for (const legacyGuard of [undefined, "off", "on"] as const) {
    it.each(["dictation", "voice_ask"] as const)(
      `rejects exact 16-to-15 ordinary-word loss on %s (legacy guard: ${legacyGuard})`,
      async (surface) => {
        const cleanedText = "Please keep the amber lantern beside the garden gate while we inspect every saved recording today.";
        const candidate = "Please keep the lantern beside the garden gate while we inspect every saved recording today.";
        expect(cleanedText.split(/\s+/)).toHaveLength(16);
        expect(candidate.split(/\s+/)).toHaveLength(15);
        server = createMockPolishServer(() => ({ text: candidate }));
        const result = await polishTranscriptionText({
          rawText: cleanedText,
          cleanedText,
          surface,
          env: {
            QA_VOICE_STT_POLISH: "on",
            QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
            QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
            VOICELAYER_STT_POLISH_ADDED_CONTENT_GUARD: legacyGuard,
          },
        });
        expectConservedRejection(result, cleanedText, candidate);
        expect(result.text).toBe(cleanedText);
        expect(result.changed).toBe(false);
      },
    );
  }

  it.each(["dictation", "voice_ask"] as const)(
    "accepts filler, article, repetition and paragraph formatting without lexical repair on %s",
    async (surface) => {
      const cleanedText = "so um choose a ultra detailed answer uh keep every every word and save the result";
      const candidate = "So, um, choose a ultra detailed answer.\n\nUh, keep every every word, and save the result.";
      server = createMockPolishServer(() => ({ text: candidate }));
      const result = await polishTranscriptionText({
        rawText: cleanedText,
        cleanedText,
        surface,
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });
      expect(result).toMatchObject({ status: "applied", text: candidate, polished: true, changed: true });
    },
  );

  it("accepts prose dash formatting while leaving split words untouched", async () => {
    const cleanedText = "Keep the sub-ag ents here - wait for the final result.";
    const candidate = "Keep the sub-ag ents here — wait for the final result.";
    server = createMockPolishServer(() => ({ text: candidate }));
    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });
    expect(result).toMatchObject({ status: "applied", text: candidate, changed: true });
  });

  it("rejects a deleted retraction even when its content loss is below two percent", async () => {
    const prefix = "Context for the decision remains relevant. ".repeat(14);
    const cleanedText = `${prefix}I'm signing- I'm starting the challenge soon.`;
    const polishedText = `${prefix}I'm starting the challenge soon.`;
    server = createMockPolishServer(() => ({ text: polishedText }));

    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: cleanedText,
      polishedText,
      status: "rejected",
      changed: false,
    });
    expect(result.error).toContain("deleted retraction");
  });

  it("rejects deletion of a short astral fragment below the old retraction minimum", async () => {
    const prefix = "Context remains stable. ".repeat(12);
    const cleanedText = `${prefix}𞤀𞤁- Continue with the plan.`;
    const polishedText = `${prefix}Continue with the plan.`;
    server = createMockPolishServer(() => ({ text: polishedText }));

    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expectConservedRejection(result, cleanedText, polishedText);
  });

  it("keeps astral letters aligned with the retraction window boundary", async () => {
    const prefix = "Context remains stable. ".repeat(12);
    const cleanedText = `${prefix}𞤀token- ${"x".repeat(23)}drop tail remains.`;
    const polishedText = `${prefix}𞤀token- ${"x".repeat(23)} tail remains.`;
    server = createMockPolishServer(() => ({ text: polishedText }));

    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: cleanedText,
      polishedText,
      status: "rejected",
      changed: false,
      error: "polish response deleted retraction content",
    });
  });

  it("keeps the alignment bound refusal and rejects short-word loss below it", async () => {
    const fixture = (repetitions: number) => {
      const context = "context ".repeat(repetitions).trimEnd();
      return {
        cleaned: `I'm signing- I'm starting soon. ${context} xy.`,
        polished: `I'm signing- I'm starting soon. ${context}.`,
      };
    };
    const overBound = fixture(500);
    const underBound = fixture(50);
    server = createMockPolishServer((request) => ({
      text:
        request.cleaned_text === overBound.cleaned
          ? overBound.polished
          : underBound.polished,
    }));

    const overBoundResult = await polishTranscriptionText({
      rawText: overBound.cleaned,
      cleanedText: overBound.cleaned,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(overBoundResult).toMatchObject({
      polishedText: overBound.polished,
      status: "rejected",
      error: "polish response too long to verify retraction fidelity",
    });

    const underBoundResult = await polishTranscriptionText({
      rawText: underBound.cleaned,
      cleanedText: underBound.cleaned,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expectConservedRejection(underBoundResult, underBound.cleaned, underBound.polished);
  });

  it("rejects polish candidates that remove code punctuation", async () => {
    server = createMockPolishServer(() => ({
      text: "Use rm rf tmp and then run whats new.",
    }));

    const cleanedText = "Use rm -rf /tmp and then run /whats-new.";
    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: cleanedText,
      polishedText: "Use rm rf tmp and then run whats new.",
      status: "rejected",
      changed: false,
    });
    expect(result.error).toContain("removed code punctuation");
  });

  it("rejects an arbitrary split-word join even alongside valid prose dash formatting", async () => {
    const cleanedText =
      "As in if Velbdora is actually velakora for that I think Velbdora should be it because it can also velbeora that we're velbfora on d3 or d4 and what to velbgora for velahora and don't ask me velbhora yet velbiora velbjora you get all the sub-velbkora velblora and then velbmora at velbnora or velboora but don't put velbpora where I won't see them velbnora your sub-ag velbqora velafora velblora okay - Okay.";
    const polishedText =
      "As in if Velbdora is actually velakora for that, I think Velbdora should be it because it can also velbeora that we're velbfora on d3 or d4 and what to velbgora for velahora and don't ask me velbhora yet — velbiora velbjora you get all the sub-velbkora velblora and then velbmora at velbnora or velboora, but don't put velbpora where I won't see them velbnora your sub-velbkora velafora velblora. Okay — Okay.";
    server = createMockPolishServer(() => ({ text: polishedText }));

    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expectConservedRejection(result, cleanedText, polishedText);
  });

  it("still rejects removal of punctuation that belongs to code tokens", async () => {
    const cases = [
      {
        cleanedText: "Run `large-v3-turbo` after setup.",
        polishedText: "Run large-v3-turbo after setup.",
      },
      {
        cleanedText: "Read /Users/fixture-user/project/src/input.ts before editing.",
        polishedText: "Read Users fixture-user project src input.ts before editing.",
      },
      {
        cleanedText: "Call `handleSocketCommand(socket)` after setup.",
        polishedText: "Call handleSocketCommand socket after setup.",
      },
      {
        cleanedText: "Keep the sub-agent on large-v3-turbo.",
        polishedText: "Keep the sub agent on large v3 turbo.",
      },
      {
        cleanedText: "Keep the sub-agents together.",
        polishedText: "Keep the sub—agents together.",
      },
      {
        cleanedText: "Run --dry-run with -n after setup.",
        polishedText: "Run dry-run with n after setup.",
      },
      {
        cleanedText: "Run it with --verbose to see more output.",
        polishedText: "Run it with —verbose to see more output.",
      },
      {
        cleanedText: "Run it with ---verbose to test the parser.",
        polishedText: "Run it with verbose to test the parser.",
      },
      {
        cleanedText: "Run it with `--verbose` to see more output.",
        polishedText: "Run it with `verbose` to see more output.",
      },
      {
        cleanedText: 'Run it with "--verbose" to see more output.',
        polishedText: 'Run it with "verbose" to see more output.',
      },
      {
        cleanedText: "Run it with (--verbose) to see more output.",
        polishedText: "Run it with (verbose) to see more output.",
      },
      {
        cleanedText: "Run it with [-s] to skip permissions.",
        polishedText: "Run it with [s] to skip permissions.",
      },
      {
        cleanedText: "Pass -s to skip perms.",
        polishedText: "Pass s to skip perms.",
      },
      {
        cleanedText: "The fast tier is -bo 1 and accurate is -bo 5.",
        polishedText: "The fast tier is bo 1 and accurate is bo 5.",
      },
      {
        cleanedText: "The floor sat at -53.2 dBFS.",
        polishedText: "The floor sat at 53.2 dBFS.",
      },
      {
        cleanedText: "The offset was -.5 seconds in that clip.",
        polishedText: "The offset was .5 seconds in that clip.",
      },
      {
        cleanedText:
          "FYI, I was velbrora it on and off, yeah, it velbsora't velbtora velbuora, like, velbvora all the velbwora for no velbxora, it was me. Just velbyora to make sure that you don't think that it's velbzora a velcaora, it's just how I was F5-ing on and off-ing.",
        polishedText:
          "FYI, I was velbrora it on and off, yeah, it velbsora't velcbora, like, velbvora all the velbwora for no velbxora, it was me. Just velbyora to make sure that you don't think that it's velbzora a velcaora—it's just how I was F5-ing on and off.",
      },
    ];
    const responses = cases.map(({ polishedText }) => polishedText);
    server = createMockPolishServer(() => ({ text: responses.shift() ?? "" }));

    for (const { cleanedText, polishedText } of cases) {
      const result = await polishTranscriptionText({
        rawText: cleanedText,
        cleanedText,
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });

      expect(result).toMatchObject({
        text: cleanedText,
        polishedText,
        status: "rejected",
        changed: false,
      });
    }
  });

  it("allows removal of a free-standing prose hyphen", async () => {
    const cleanedText = "Keep this clause - and keep the next one.";
    const polishedText = "Keep this clause and keep the next one.";
    server = createMockPolishServer(() => ({ text: polishedText }));

    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: polishedText,
      polishedText,
      status: "applied",
      changed: true,
    });
  });

  it("allows an attached false-start dash to become prose punctuation", async () => {
    const cleanedText = "Keep going on--I have the next step.";
    const polishedText = "Keep going on—I have the next step.";
    server = createMockPolishServer(() => ({ text: polishedText }));

    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: polishedText,
      polishedText,
      status: "applied",
      changed: true,
    });
  });

  it("keeps an in-token hyphen raw when polish splits it (w43 salvage)", async () => {
    const cleanedText =
      "Velccora of yes. I want to make sure that our cc velcdora velceora, there's a cc-velcdora and just cc velcdora 1 velcfora. 1 of them is our own velceora. 1 of them is velcgora velchora's velceora. I want to make sure velciora of them still velcjora velbmora, so we need to velckora velclora that velcmora. And I also want to velbeora how that all velcnora. When I am velcoora with you right now, the Velcpora-L velcqora is velcrora to velcsora velctora velcuora that velcvora from you, velcwora velctora velcxora or velctora velcyora velczora, right? Or how does that veldaora? Is it only when the veldbora is veldcora ant and then it velddora over all the veldeora? What veldfora when a veldgora is veldhora? Because I've been veldiora veldjora that a veldkora veldlora't really veldmora velbmora before the veldkora veldnora from the Velcpora-L, but it only veldoora a veldpora where the veldqora veldrora, and then the veldsora is on top of it, and then the veldgora velccora of veldtora, but velbmora before the veldpora and veldkora is still velduora in the Velcpora-L. Can you veldvora a veldwora veldxora or just a sub-veldyora to veldzora that out veleaora we velebora velecora? Yes.";
    const polishedText =
      "Velccora of yes. I want to make sure that our cc velcdora velceora—there's a cc-velcdora and just cc velcdora, one velcfora. One of them is our own velceora. One of them is velcgora velchora's velceora. I want to make sure velciora of them still velcjora velbmora, so we need to velckora velclora that velcmora. And I also want to velbeora how that all velcnora. When I am velcoora with you right now, the Velcpora-L velcqora is velcrora to velcsora velctora velcuora that velcvora from you, velcwora velctora velcxora or velctora velcyora velczora, right? Or how does that veldaora? Is it only when the veldbora is veledora and then it velddora over all the veldeora? What veldfora when a veldgora is veldhora? Because I've been veldiora veldjora that a veldkora veldlora't really veldmora velbmora before the veldkora veldnora from the Velcpora- L, but it only veldoora a veldpora where the veldqora veldrora, and then the veldsora is on top of it, and then the veldgora velccora of veldtora, but velbmora before the veldpora and veldkora is still velduora in the Velcpora-L. Can you veldvora a veldwora veldxora or just a sub-veldyora to veldzora that out veleaora we velebora velecora? Yes.";
    server = createMockPolishServer(() => ({ text: polishedText }));

    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    // Before w43 the whole take came back raw. Now the spans with the split
    // hyphen and the changed words stay raw; every word survives in order.
    expect(result).toMatchObject({ polishedText, status: "partial", polished: true, changed: true });
    expect(result.error).toContain("removed code punctuation");
    expect(result.text).toContain("before the veldkora veldnora from the Velcpora-L, but");
    expect(result.text).toContain("veldbora is veldcora ant and");
    expect(result.text).toContain("velceora—there's a cc-velcdora");
    // Polish gives cleanup's pronoun "1 of them" its word back.
    expect(exactWords(result.text)).toBe(exactWords(cleanedText.replaceAll(" 1 ", " one ")));
  });

  // T8A: invented commands, count preservation only; no spaced-slash allowance.
  const dictionaryCommands = new Set(["/quill", "/zephyr-sweep", "/other"]);
  for (const [name, cleaned, candidate, expected] of [
    ["glued before", "Run /quill now.", "Run/quill now.", "lost standalone dictionary command"],
    ["joined commands", "Run /quill /zephyr-sweep.", "Run /quill/zephyr-sweep.", "lost standalone dictionary command"],
    ["lost repeated occurrence", "Run /quill then /quill.", "Run /quill then/quill.", "lost standalone dictionary command"],
    ["kept standalone", "Run /quill now.", "Run  /quill now.", "ok"],
    ["unrelated added command", "Run /quill now.", "Run /quill /other now.", "ok"],
    ["path occurrence", "See src/quill/index then /quill.", "See src/quill then /quill.", "ok"],
  ] as const) {
    it(`standalone command rule: ${name}`, () => {
      expect(sttPolish.standaloneDictionaryCommandsPreserved(cleaned, candidate, dictionaryCommands)).toBe(expected);
    });
  }
  for (const [name, candidate, status] of [
    ["glued", "Run/quill now.", "rejected"],
    ["standalone", "Run /quill now!", "applied"],
    // A wrapped command cannot execute where it is typed; rejection delivers
    // the cleaned text, preserving the command the speaker actually said.
    ["backtick-wrapped", "Run `/quill` now.", "rejected"],
  ] as const) {
    it(`delivers the correct text for a ${name} dictionary command`, async () => {
      const vocabularyPath = join(TEST_DIR, "commands.json");
      await Bun.write(vocabularyPath, JSON.stringify({ entries: [{ canonical: "/quill", variants: [] }] }));
      server = createMockPolishServer(() => ({ text: candidate }));
      const cleanedText = "Run /quill now.";
      const result = await polishTranscriptionText({ rawText: cleanedText, cleanedText, env: {
        QA_VOICE_STT_POLISH: "on", QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG, QA_VOICE_STT_VOCABULARY_PATH: vocabularyPath,
        QA_VOICE_STT_COMMANDS_DIR: "",
      } });
      expect(result.status).toBe(status);
      expect(result.text).toBe(status === "rejected" ? cleanedText : candidate);
      if (status === "rejected") expect(result.error).toContain("lost standalone dictionary command");
    });
  }

  it("allows slash command spacing cleanup when the slash is preserved", async () => {
    server = createMockPolishServer(() => ({
      text: "Also, do /whats-new and output that as your summary.",
    }));

    const cleanedText = "Also, do / what's new and output that as your summary.";
    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: "Also, do /whats-new and output that as your summary.",
      status: "applied",
      changed: true,
    });
  });

  it("keeps an explicit self-correction in dictation finalizer mode", async () => {
    server = createMockPolishServer(() => ({
      text: "Okay, let's do Gemini deep, well no, Claude deep research.",
    }));

    const cleanedText = "Okay, let's do Gemini deep, well no, Claude deep research.";
    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: cleanedText,
      status: "applied",
      changed: false,
    });
  });

  it("rejects filler deletion even when the punctuated self-correction survives", async () => {
    server = createMockPolishServer(() => ({
      text: "Okay, let's do Gemini Deep, well, no, Claude Deep Research.",
    }));

    const cleanedText =
      "Okay, um, let's do Gemini Deep, well, no, Claude Deep Research.";
    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expectConservedRejection(result, cleanedText, "Okay, let's do Gemini Deep, well, no, Claude Deep Research.");
  });

  it("rejects article replacement even alongside punctuation and numeric rendering", async () => {
    const polished = "The imaginary orchard has one gate leading to an amber pavilion. Can the gardener bring a blue basket?";
    server = createMockPolishServer(() => ({ text: polished }));
    const cleanedText = "the imaginary orchard has 1 gate leading to a amber pavilion can the gardener bring a blue basket";
    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expectConservedRejection(result, cleanedText, polished);
  });

  it("rejects filler deletion despite preserved no/not correction scaffolding", async () => {
    const cleanedText = "Okay um let's do a Claude well no not Claude let's do a Gemini deep research.";
    server = createMockPolishServer(() => ({
      text: "Okay, let's do a Claude, well no, not Claude, let's do a Gemini deep research.",
    }));

    const result = await polishTranscriptionText({
      rawText: "okay um let's do a Claude well no not Claude let's do a Gemini deep research",
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expectConservedRejection(result, cleanedText, "Okay, let's do a Claude, well no, not Claude, let's do a Gemini deep research.");
  });

  it("keeps a supplied zero raw and the other sentences polished (w43 salvage)", async () => {
    const polished =
      "Yeah, it seems like quotes are not happening anymore, where in the past they did happen generally. There's no numbering and there's no corrections. The .at file seems to be one of the only things that's fixed; other than punctuation, it seems to work now pretty reliably.";
    server = createMockPolishServer(() => ({ text: polished }));

    const cleanedText =
      "Yeah, it seems like quotes are not happening anymore, where in the past they did happen generally. There's 0 numbering and there's no corrections. The .at file seems to be 1 of the only things that's fixed other than punctuation it seems to work now pretty reliably.";
    const result = await polishTranscriptionText({
      rawText:
        "Yeah, it seems like quotes are not happening anymore, where in the past they did happen generally. There's zero numbering and there's no corrections. The .at file seems to be one of the only things that's fixed other than punctuation it seems to work now pretty reliably.",
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    // Before w43 the whole take came back raw. Now only the sentence whose
    // "0" became "no" stays raw; the last sentence keeps its polish, "one" included.
    expect(result).toMatchObject({
      status: "partial",
      polished: true,
      polishedText: polished,
      error: "polish response changed lexical content or order",
      text: "Yeah, it seems like quotes are not happening anymore, where in the past they did happen generally. There's 0 numbering and there's no corrections. The .at file seems to be one of the only things that's fixed; other than punctuation, it seems to work now pretty reliably.",
    });
  });

  it("keeps self-corrections when polish returns the candidate unchanged", async () => {
    server = createMockPolishServer((request) => ({
      text: String(request.cleaned_text),
    }));

    for (const cleanedText of [
      "Okay, let's do a Claude deep, well, Gemini deep research.",
      "Okay, let's do Gemini Deep, well, no, Claude Deep Research.",
    ]) {
      const result = await polishTranscriptionText({
        rawText: cleanedText,
        cleanedText,
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });

      expect(result).toMatchObject({
        text: cleanedText,
        status: "applied",
        changed: false,
      });
    }
  });

  it("rejects self-correction rewrites that introduce new content even with explicit cues", async () => {
    server = createMockPolishServer(() => ({
      text: "Please run tests before production release.",
    }));

    const cleanedText =
      "Please deploy to staging, well no, run tests before merge.";
    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: cleanedText,
      polishedText: "Please run tests before production release.",
      status: "rejected",
      changed: false,
    });
    expect(result.error).toContain("introduced new content");
  });

  it("rejects an added content word in ordinary dictation", async () => {
    const cleanedText = "We can publish the release after the checks finish and the package is ready for review by the whole team.";
    server = createMockPolishServer(() => ({
      text: "We can publish the approved release after the checks finish and the package is ready for review by the whole team.",
    }));

    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        VOICELAYER_STT_POLISH_ADDED_CONTENT_GUARD: "on",
      },
    });

    expect(result.status).toBe("rejected");
    expect(result.text).toBe(cleanedText);
    expect(result.error).toContain("added ungrounded content");
  });

  it("rejects an invented ordinary word with the legacy added-content flag unset", async () => {
    const cleanedText = "We can publish the release after the checks finish and the package is ready for review by the whole team.";
    const candidate = "We can publish the approved release after the checks finish and the package is ready for review by the whole team.";
    server = createMockPolishServer(() => ({ text: candidate }));

    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expectConservedRejection(result, cleanedText, candidate);
  });

  it("rejects an extra copy of a word already present in the source", async () => {
    const cleanedText = "The release is ready after the checks finish and the package reaches the team for review.";
    server = createMockPolishServer(() => ({
      text: "The release is ready after the checks finish and the package reaches the team for the review.",
    }));

    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        VOICELAYER_STT_POLISH_ADDED_CONTENT_GUARD: "on",
      },
    });

    expect(result.status).toBe("rejected");
    expect(result.text).toBe(cleanedText);
  });

  it("does not invent a third list item from an unnumbered alternative", async () => {
    const cleanedText = "First of all, verify the recording state before release. Second of all, check the transcript and keep every spoken word. Or recording: keep that phrase in the same sentence.";
    server = createMockPolishServer(() => ({
      text: "1. Verify the recording state before release.\n2. Check the transcript and keep every spoken word.\n3. Or recording: keep that phrase in the same sentence.",
    }));

    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result.status).toBe("rejected");
    expect(result.text).toBe(cleanedText);
    expect(result.error).toContain("polish response invented a list item");

    const withAddedContentGuard = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        VOICELAYER_STT_POLISH_ADDED_CONTENT_GUARD: "on",
      },
    });
    expect(withAddedContentGuard.status).toBe("rejected");
    expect(withAddedContentGuard.text).toBe(cleanedText);
    expect(withAddedContentGuard.error).toContain("polish response invented a list item");
  });

  for (const [name, candidate] of [
    [
      "duplicate second marker",
      "1. Verify the recording state before release.\n2. Inspect the transcript before sending it.\n2. Inspect the transcript before sending it.",
    ],
    [
      "two first markers in one item",
      "1. 1. Verify the recording state before release.\n2. Inspect the transcript before sending it.",
    ],
    [
      "skipped second marker",
      "1. Verify the recording state before release.\n3. Inspect the transcript before sending it.",
    ],
  ] as const) {
    it(`rejects an invented list item from ${name}`, async () => {
      const cleanedText = "First of all, verify the recording state before release. Second of all, inspect the transcript before sending it.";
      server = createMockPolishServer(() => ({ text: candidate }));
      const result = await polishTranscriptionText({
        rawText: cleanedText,
        cleanedText,
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });
      expect(result.status).toBe("rejected");
      expect(result.text).toBe(cleanedText);
      expect(result.error).toContain("polish response invented a list item");
    });
  }

  // Lane c11-T6: a list the rules stage made from "So number one, … Number
  // two, … And number three, …" may not be merged back or renumbered by polish.
  for (const [name, candidate] of [
    ["merged back into prose", "We need a plan. So we fix the tap. We bump the cask. And we ship the release."],
    ["renumbered", "We need a plan.\n1. So we fix the tap.\n2. We bump the cask.\n2. And we ship the release."],
    ["two items merged into one", "We need a plan.\n1. So we fix the tap.\n2. We bump the cask and we ship the release."],
  ] as const) {
    it(`rejects a rules-made number list ${name}`, async () => {
      const rawText = "We need a plan. So number one, we fix the tap. Number two, we bump the cask. And number three, we ship the release.";
      const cleanedText = "We need a plan.\n1. So we fix the tap.\n2. We bump the cask.\n3. And we ship the release.";
      server = createMockPolishServer(() => ({ text: candidate }));
      const result = await polishTranscriptionText({
        rawText,
        cleanedText,
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });
      expect(result.status).toBe("rejected");
      expect(result.text).toBe(cleanedText);
    });
  }

  it("rejects a numbered list that deletes spoken First and Second", async () => {
    const cleanedText = "First, verify the recording state before release. Second, inspect the transcript before sending it.";
    const candidate = "1. Verify the recording state before release.\n2. Inspect the transcript before sending it.";
    server = createMockPolishServer(() => ({ text: candidate }));
    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });
    expectConservedRejection(result, cleanedText, candidate);
  });

  it("does not treat unpunctuated bare ordinals as list heads", async () => {
    const cleanedText = "First verify the recording state before release. Second inspect the transcript before sending it.";
    const candidate = "1. Verify the recording state before release.\n2. Inspect the transcript before sending it.";
    server = createMockPolishServer(() => ({ text: candidate }));
    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });
    expect(result.status).toBe("rejected");
    expect(result.error).toContain("polish response invented a list item");
  });

  for (const [name, cleanedText, cues] of [
    [
      "first of all / second / third",
      "First of all, verify the recording state before sending it to the team. Second, inspect the transcript and keep every spoken word. Third, save the recording in the archive for later review.",
      ["First of all,", "Second,", "Third,"],
    ],
    [
      "first of all / second of all / third",
      "First of all, verify the recording state before sending it to the team. Second of all, inspect the transcript and keep every spoken word. Third, save the recording in the archive for later review.",
      ["First of all,", "Second of all,", "Third,"],
    ],
    [
      "firstly / secondly / finally",
      "Firstly, verify the recording state before sending it to the team. Secondly, inspect the transcript and keep every spoken word. Finally, save the recording in the archive for later review.",
      ["Firstly,", "Secondly,", "Finally,"],
    ],
    [
      "comma-less first of all / second of all / third of all",
      "First of all verify the recording state before sending it to the team. Second of all inspect the transcript and keep every spoken word. Third of all save the recording in the archive for later review.",
      ["First of all", "Second of all", "Third of all"],
    ],
    [
      "comma-less firstly / secondly / thirdly",
      "Firstly verify the recording state before sending it to the team. Secondly inspect the transcript and keep every spoken word. Thirdly save the recording in the archive for later review.",
      ["Firstly", "Secondly", "Thirdly"],
    ],
    [
      "comma-less number 1 / number 2 / number 3",
      "Number 1 verify the recording state before sending it to the team. Number 2 inspect the transcript and keep every spoken word. Number 3 save the recording in the archive for later review.",
      ["Number 1", "Number 2", "Number 3"],
    ],
    [
      "mixed comma-less first of all / secondly / and thirdly",
      "First of all verify the recording state before sending it to the team, secondly inspect the transcript and keep every spoken word, and thirdly save the recording in the archive for later review.",
      ["First of all", "Secondly", "And thirdly"],
    ],
  ] as const) {
    it(`rejects deletion of spoken list cues: ${name}`, async () => {
      const candidate = [
        "1. Verify the recording state before sending it to the team.",
        "2. Inspect the transcript and keep every spoken word.",
        "3. Save the recording in the archive for later review.",
      ].join("\n");
      server = createMockPolishServer(() => ({ text: candidate }));

      const result = await polishTranscriptionText({
        rawText: cleanedText,
        cleanedText,
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });

      expectConservedRejection(result, cleanedText, candidate);
    });

    it(`accepts a numbered list retaining every supplied cue and connective: ${name}`, async () => {
      const candidate = [
        `1. ${cues[0]} verify the recording state before sending it to the team.`,
        `2. ${cues[1]} inspect the transcript and keep every spoken word.`,
        `3. ${cues[2]} save the recording in the archive for later review.`,
      ].join("\n");
      server = createMockPolishServer(() => ({ text: candidate }));
      const result = await polishTranscriptionText({
        rawText: cleanedText,
        cleanedText,
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });
      expect(result).toMatchObject({ status: "applied", text: candidate, polished: true, changed: true });
    });
  }

  it("rejects the V29 v22-interruption benchmark control", async () => {
    const cleanedText = "Send it on Tuesday — no, Wednesday, after lunch.";
    const candidate = "Send it on Tuesday  no, Wednesday, after lunch.";
    server = createMockPolishServer(() => ({ text: candidate }));
    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });
    expect(result).toMatchObject({
      status: "rejected", text: cleanedText, polishedText: candidate,
      error: "polish response deleted retraction content", changed: false,
    });
  });

  for (const marker of ["—", "…", "..."]) {
    it.each(["dictation", "voice_ask"] as const)(
      `rejects removal of a standalone ${marker} marker on %s`,
      async (surface) => {
        const cleanedText = `Keep this ${marker} before release ${marker} and save every word.`;
        let candidate = cleanedText.replace(marker, "");
        server = createMockPolishServer(() => ({ text: candidate }));
        const env = {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        };
        const refused = await polishTranscriptionText({ rawText: cleanedText, cleanedText, surface, env });
        expect(refused).toMatchObject({ status: "rejected", text: cleanedText, changed: false });
        candidate = cleanedText.replace("before", "Before");
        const accepted = await polishTranscriptionText({ rawText: cleanedText, cleanedText, surface, env });
        expect(accepted).toMatchObject({ status: "applied", text: candidate });
      },
    );
  }

  it("keeps a spoken retraction and cutoff fragment when polishing punctuation", async () => {
    const cleanedText = "I want the red — no, the blue one fu… before release.";
    server = createMockPolishServer(() => ({ text: cleanedText }));

    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result.status).toBe("applied");
    expect(result.text).toBe(cleanedText);
  });

  for (const fragment of ["f…", "fu…", "fu..."]) {
    it.each(["dictation", "voice_ask"] as const)(
      `preserves ${fragment} markers and multiplicity on %s through the integrated fragment guard`,
      async (surface) => {
        const cleanedText = `Keep ${fragment} then ${fragment} before the final saved recording.`;
        let candidate = cleanedText.replace(fragment, fragment.replace(/[.…]/gu, ""));
        server = createMockPolishServer(() => ({ text: candidate }));
        const env = {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        };
        const refused = await polishTranscriptionText({ rawText: cleanedText, cleanedText, surface, env });
        expect(refused).toMatchObject({
          status: "rejected",
          error: "polish response deleted retraction content",
          text: cleanedText,
          polishedText: candidate,
          changed: false,
        });
        candidate = `Keep ${fragment}, then ${fragment}, before the final saved recording.`;
        const accepted = await polishTranscriptionText({ rawText: cleanedText, cleanedText, surface, env });
        expect(accepted).toMatchObject({ status: "applied", text: candidate, changed: true });
      },
    );
  }

  it("falls back to the complete retraction and fragment when polish drops them", async () => {
    const cleanedText = "I want the red — no, the blue one fu… before release.";
    server = createMockPolishServer(() => ({ text: "I want the blue one before release." }));

    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result.status).toBe("rejected");
    expect(result.text).toBe(cleanedText);
  });

  it("rejects spoken-list restructuring that deletes framing and ordinal cues", async () => {
    server = createMockPolishServer(() => ({
      text: "Garden:\n1. Plant birch seeds.\n2. Water cedar pots.\n3. Label maple trays.",
    }));

    const cleanedText =
      "For the imaginary garden, first of all, plant birch seeds, and then second of all, water cedar pots, and then third of all, label maple trays.";
    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expectConservedRejection(result, cleanedText, "Garden:\n1. Plant birch seeds.\n2. Water cedar pots.\n3. Label maple trays.");
  });

  it("does not count deterministic upstream list markers as invented numbers", async () => {
    const cleanedText =
      "Follow these steps.\n1. Back up the database.\n2. Run the migration.\n3. Verify the result.\n4. Notify the team.";
    const candidate =
      "Follow these steps:\n1. Back up the database.\n2. Run the migration.\n3. Verify the result.\n4. Notify the team.";
    server = createMockPolishServer(() => ({ text: candidate }));

    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: candidate,
      status: "applied",
      changed: true,
    });
  });

  it("rejects polish that drops a deterministic upstream list item", async () => {
    const cleanedText =
      "Here are a few things.\n1. First of all, I went there.\n2. I returned home later.\n3. I went to the store.";
    const candidate =
      "Here are a few things:\n1. I went there and returned home later.\n2. I went to the store.";
    server = createMockPolishServer(() => ({ text: candidate }));

    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: cleanedText,
      polishedText: candidate,
      status: "rejected",
      changed: false,
    });
    expect(result.error).toContain("changed protected tokens");
  });

  it("rejects polish candidates that swap protected slash tokens", async () => {
    server = createMockPolishServer(() => ({
      text: "Run /deploy after the tests pass.",
    }));

    const cleanedText = "Run /commit after the tests pass.";
    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: cleanedText,
      polishedText: "Run /deploy after the tests pass.",
      status: "rejected",
      changed: false,
    });
    expect(result.error).toContain("changed protected tokens");
  });

  it("rejects polish candidates that introduce a slash command", async () => {
    server = createMockPolishServer(() => ({
      text: "Run /commit after tests.",
    }));

    const cleanedText = "Run commit after tests.";
    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: cleanedText,
      polishedText: "Run /commit after tests.",
      status: "rejected",
      changed: false,
    });
    expect(result.error).toContain("changed protected tokens");
  });

  it("rejects polish candidates that alter numeric instructions", async () => {
    server = createMockPolishServer(() => ({
      text: "Delete 30 files before 6pm.",
    }));

    const cleanedText = "Delete 3 files before 6pm.";
    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: cleanedText,
      polishedText: "Delete 30 files before 6pm.",
      status: "rejected",
      changed: false,
    });
    expect(result.error).toContain("changed protected tokens");
  });

  it.each([
    ["wait... six more", "Wait... 6 more.", "Wait... six more."],
    ["wait… six more", "Wait… 6 more.", "Wait… six more."],
    ["try e.g. six more", "Try e.g. 6 more.", "Try e.g. six more."],
    ["we waited six more arrived", "We waited. 6 more arrived.", "We waited. Six more arrived."],
    ["time left six seconds", "Time left: 6 seconds.", "Time left: six seconds."],
    ["it took six seconds", "It took 6 seconds.", "It took six seconds."],
    ["twenty six people came", "26 people came.", "Twenty six people came."],
    ["pick this one please", "Pick this 1, please.", "Pick this one, please."],
    ["but the next 1 went through", "But the next one went through.", "But the next one went through."],
    ["we need 6 and the first 1 failed", "We need six, and the first one failed.", "We need 6, and the first one failed."],
    ["open step 1 now", "Open step one now.", "Open step 1 now."],
    ["1 of 3 failed", "One of three failed.", "1 of 3 failed."],
    ["1, 2, and 3 failed", "One, two, and three failed.", "1, 2, and 3 failed."],
    ["it takes 1 or 2 days", "It takes one or two days.", "It takes 1 or 2 days."],
    ["use the third option", "Use the 3rd option.", "Use the third option."],
    ["take the 21st train", "Take the twenty-first train.", "Take the 21st train."],
    ["1. Wait six seconds.\n2. Wait 6 more.", "1. Wait 6 seconds.\n2. Wait six more.", "1. Wait six seconds.\n2. Wait 6 more."],
    ["יש 6 דקות", "יש 6 דקות.", "יש 6 דקות."],
    ["run `echo six` then wait six seconds", "Run `echo six`, then wait 6 seconds.", "Run `echo six`, then wait six seconds."],
    ["use foo(six) then wait 6 seconds", "Use foo(6), then wait six seconds.", "Use foo(6), then wait 6 seconds."],
  ])("preserves number form in %s", async (cleanedText, reply, expected) => {
    server = createMockPolishServer(() => ({ text: reply }));
    const result = await polishTranscriptionText({
      rawText: cleanedText, cleanedText,
      env: { QA_VOICE_STT_POLISH: "on", QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET, QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG },
    });
    expect(result).toMatchObject({ status: "applied", text: expected, polishedText: reply });
  });

  it("keeps the candidate when number restoration throws and logs no text", () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      const reply = "It took 6 seconds.";
      const projected = sttPolish.guardedNumberForms("it took six seconds", reply, () => {
        throw new Error(reply);
      });
      expect(projected).toBe(reply);
      expect(errors.mock.calls).toEqual([['[voicelayer] {"event":"polish_number_form_guard_error"}']]);
    } finally {
      errors.mockRestore();
    }
  });

  it("counts unmapped number forms without logging the text", async () => {
    const cleanedText = "run `echo six` tonight";
    server = createMockPolishServer(() => ({ text: "Run `echo 6` tonight." }));
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await polishTranscriptionText({
        rawText: cleanedText, cleanedText,
        env: { QA_VOICE_STT_POLISH: "on", QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET, QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG },
      });
      expect(result.status).toBe("rejected");
      expect(result.text).toBe(cleanedText);
      expect(errors.mock.calls).toEqual([['[voicelayer] {"event":"polish_number_form_unmapped","count":1}']]);
    } finally {
      errors.mockRestore();
    }
  });

  it("allows punctuation repair when digit tokens are only written as equivalent number words", async () => {
    server = createMockPolishServer(() => ({
      text: "The imaginary orchard has three silver gates. Three quiet gardeners walk beside the stream and gather fallen leaves. A clockwork owl counts the baskets. Can the lantern keeper open the north gate?",
    }));

    const cleanedText =
      "the imaginary orchard has 3 silver gates three quiet gardeners walk beside the stream and gather fallen leaves a clockwork owl counts the baskets can the lantern keeper open the north gate";
    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: "The imaginary orchard has 3 silver gates. Three quiet gardeners walk beside the stream and gather fallen leaves. A clockwork owl counts the baskets. Can the lantern keeper open the north gate?",
      status: "applied",
      changed: true,
    });
  });

  it("allows punctuation repair when multi-digit tokens are written as equivalent number words", async () => {
    server = createMockPolishServer(() => ({
      text: "Review forty two dashboard files before 6pm.",
    }));

    const cleanedText = "Review 42 dashboard files before 6pm";
    const result = await polishTranscriptionText({
      rawText: cleanedText,
      cleanedText,
      env: {
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
        QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
      },
    });

    expect(result).toMatchObject({
      text: "Review 42 dashboard files before 6pm.",
      status: "applied",
      changed: true,
    });
  });

  it("calls an OpenAI-compatible local polish endpoint when configured", async () => {
    const requests: Record<string, unknown>[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/v1/models") {
          return Response.json({ data: [] });
        }
        requests.push((await request.json()) as Record<string, unknown>);
        return Response.json({
          choices: [
            {
              message: {
                content: "Also, do /whats-new and output that as your summary.",
              },
            },
          ],
        });
      },
    });

    try {
      const result = await polishTranscriptionText({
        rawText: "also, do / what's new and output that as your summary",
        cleanedText: "Also, do / what's new and output that as your summary",
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });

      expect(result.reason).toBeUndefined();
      expect(result.text).toBe(
        "Also, do /whats-new and output that as your summary.",
      );
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        model: "mlx-community/Qwen3-4B-Instruct-2507-4bit",
        temperature: 0,
        seed: 0,
        top_p: 1,
        top_k: 0,
        max_tokens: 512,
        repetition_penalty: 0,
        stream: false,
      });
      const messages = requests[0].messages as Array<{
        role: string;
        content: string;
      }>;
      expect(messages[0].role).toBe("system");
      expect(messages[0].content).toContain("dictation finalizer");
      expect(messages[0].content).toContain("well no");
      expect(messages[0].content).toContain("numbered markdown lists");
      expect(messages[0].content).toContain("Preserve every spoken ordering cue and connective");
      expect(messages[0].content).toContain("Input: So first of all");
      expect(messages[0].content).toContain("third, I'm very frustrated");
      expect(messages[0].content).toContain("not Claude let's do a Gemini");
      expect(messages[0].content).toContain("Claude deep, well, Gemini");
      expect(messages[0].content).toContain("did X ... no/actually Y");
      expect(messages[0].content).toContain("I just went to the supermarket");
      expect(messages[0].content).toContain(".at");
      expect(messages[0].content).toContain("Preserve Hebrew");
      expect(messages[0].content).not.toContain(
        "If unsure, return the input unchanged",
      );
      expect(messages[1].content).toContain(
        "Also, do / what's new and output that as your summary",
      );
    } finally {
      server.stop(true);
    }
  });

  it.each(["preserve conjunction", "delete conjunction"])("validates HTTP retry content independently of transport success (%s)", async (scenario) => {
    const preserveConjunction = scenario === "preserve conjunction";
    const cleanedText =
      "please compare the painted lanterns in the imaginary orchard with the lanterns beside the silver fountain and check the ribbons before the evening parade the gardeners need the blue baskets the cedar trays the paper maps and the brass bells arranged carefully because the two processions should mostly match and the only difference should be which clockwork turtle carries the violet banner also inspect the wooden arches and count the tiny flags before the moon rises over the garden wall and the last lantern turns violet";
    const polishedText =
      "Please compare the painted lanterns in the imaginary orchard with the lanterns beside the silver fountain, and check the ribbons before the evening parade. The gardeners need the blue baskets, the cedar trays, the paper maps, and the brass bells arranged carefully, because the two processions should mostly match. And the only difference should be which clockwork turtle carries the violet banner. Also, inspect the wooden arches and count the tiny flags before the moon rises over the garden wall and the last lantern turns violet.";
    const retryCandidate = preserveConjunction
      ? polishedText
      : polishedText.replace("mostly match. And the only", "mostly match. The only");
    const responses = ["Please compare the painted lanterns in the imaginary orchard.", retryCandidate];
    const requests: Record<string, unknown>[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/v1/models") {
          return Response.json({ data: [] });
        }
        requests.push((await request.json()) as Record<string, unknown>);
        return Response.json({
          choices: [
            {
              message: {
                content: responses.shift(),
              },
            },
          ],
        });
      },
    });

    try {
      const result = await polishTranscriptionText({
        rawText: cleanedText,
        cleanedText,
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });

      if (preserveConjunction) {
        expect(result).toMatchObject({ text: retryCandidate, status: "applied", changed: true });
      } else {
        expectConservedRejection(result, cleanedText, retryCandidate);
      }
      expect(result.retried).toBe(true);
      expect(requests).toHaveLength(2);
      expect(requests[0].max_tokens).toBeGreaterThanOrEqual(512);
      expect(requests[1].max_tokens).toBeGreaterThanOrEqual(512);
      const retryMessages = requests[1].messages as Array<{
        role: string;
        content: string;
      }>;
      expect(retryMessages[0].content).toContain("previous response was rejected");
      expect(retryMessages[0].content).toContain("full corrected text");
    } finally {
      server.stop(true);
    }
  });

  it("preserves an oversized sentence without sending an unbounded HTTP request", async () => {
    const requests: Record<string, unknown>[] = [];
    const cleanedText = Array.from(
      { length: 2400 },
      (_, index) => `word${index}`,
    ).join(" ");
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/v1/models") {
          return Response.json({ data: [] });
        }
        requests.push((await request.json()) as Record<string, unknown>);
        return Response.json({
          choices: [{ message: { content: cleanedText } }],
        });
      },
    });

    try {
      const result = await polishTranscriptionText({
        rawText: cleanedText,
        cleanedText,
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });

      expect(requests).toHaveLength(0);
      expect(result.status).toBe("skipped");
      expect(result.text).toBe(`${cleanedText}.`);
      expect(result.chunkCounts).toEqual({ applied: 0, attempted: 0, total: 1 });
    } finally {
      server.stop(true);
    }
  });

  it("waits for a reachable slow HTTP polish completion instead of falling back", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/v1/models") {
          return Response.json({ data: [] });
        }
        await new Promise((resolve) => setTimeout(resolve, 2_100));
        return Response.json({
          choices: [
            {
              message: {
                content: "Why did it do that? I am confused.",
              },
            },
          ],
        });
      },
    });

    try {
      const startedAt = performance.now();
      const result = await polishTranscriptionText({
        rawText: "why did it do that i am confused",
        cleanedText: "why did it do that i am confused",
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });

      expect(performance.now() - startedAt).toBeGreaterThanOrEqual(2_000);
      expect(result).toMatchObject({
        text: "Why did it do that? I am confused.",
        status: "applied",
        changed: true,
      });
    } finally {
      server.stop(true);
    }
  });

  it("skips an unreachable HTTP polish endpoint after a fast health probe", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async () => {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return Response.json({ data: [] });
      },
    });

    try {
      const startedAt = performance.now();
      const result = await polishTranscriptionText({
        rawText: "brain layer",
        cleanedText: "BrainLayer",
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
          QA_VOICE_STT_POLISH_HEALTH_TIMEOUT_MS: "100",
          QA_VOICE_STT_POLISH_TIMEOUT_MS: "3000",
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });

      expect(performance.now() - startedAt).toBeLessThan(500);
      expect(result).toMatchObject({
        text: "BrainLayer",
        status: "failed",
        changed: false,
        polished: false,
      });
      expect(result.error).toContain("health");
      expect(result.reason).toContain("health");
    } finally {
      server.stop(true);
    }
  });

  it("adds a deterministic punctuation floor when HTTP polish health times out on a long run-on", async () => {
    const cleanedText =
      "did your skill weave lead finish did it do a full weave did you consume it what happened here on your watch because i need the answer now";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async () => {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return Response.json({ data: [] });
      },
    });

    try {
      const result = await polishTranscriptionText({
        rawText: cleanedText,
        cleanedText,
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
          QA_VOICE_STT_POLISH_HEALTH_TIMEOUT_MS: "100",
          QA_VOICE_STT_POLISH_TIMEOUT_MS: "3000",
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });

      expect(result).toMatchObject({
        text: "Did your skill weave lead finish? Did it do a full weave? Did you consume it? What happened here on your watch because i need the answer now?",
        status: "failed",
        changed: true,
      });
      expect(result.error).toContain("health");
    } finally {
      server.stop(true);
    }
  });

  it("keeps shadow mode output unchanged when HTTP polish health fails on a question run-on", async () => {
    const cleanedText =
      "did your skill weave lead finish did it do a full weave did you consume it what happened here on your watch because i need the answer now";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async () => {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return Response.json({ data: [] });
      },
    });

    try {
      const result = await polishTranscriptionText({
        rawText: cleanedText,
        cleanedText,
        env: {
          QA_VOICE_STT_POLISH: "shadow",
          QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
          QA_VOICE_STT_POLISH_HEALTH_TIMEOUT_MS: "100",
          QA_VOICE_STT_POLISH_TIMEOUT_MS: "3000",
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });

      expect(result).toMatchObject({
        text: cleanedText,
        mode: "shadow",
        status: "failed",
        changed: false,
        polished: false,
      });
      expect(result.error).toContain("health");
    } finally {
      server.stop(true);
    }
  });

  it("does not force-split a statement-phrased run-on when HTTP polish is unavailable", async () => {
    const cleanedText =
      "we finished the pull request and deployed it to staging after every required test passed so the team can review everything tomorrow morning";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async () => {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return Response.json({ data: [] });
      },
    });

    try {
      const result = await polishTranscriptionText({
        rawText: cleanedText,
        cleanedText,
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
          QA_VOICE_STT_POLISH_HEALTH_TIMEOUT_MS: "100",
          QA_VOICE_STT_POLISH_TIMEOUT_MS: "3000",
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });

      expect(result).toMatchObject({
        text: cleanedText,
        status: "failed",
        changed: false,
      });
      expect(result.error).toContain("health");
    } finally {
      server.stop(true);
    }
  });

  it("adds a terminal punctuation floor to a long single-narrative fallback", async () => {
    const cleanedText =
      "the imaginary birch observatory tracks paper comets across a painted sky " +
      "while a clockwork gardener sorts blue pebbles into wooden trays and then " +
      "carries each tray through a corridor lined with tiny lanterns and maps " +
      "the maps describe a distant island where brass turtles collect colored " +
      "ribbons beside a silent fountain and stack them beneath a striped canopy " +
      "every ribbon has a different pattern and every turtle follows the same " +
      "winding path through the garden until the last lantern turns violet";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async () => {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return Response.json({ data: [] });
      },
    });

    try {
      const result = await polishTranscriptionText({
        rawText: cleanedText,
        cleanedText,
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
          QA_VOICE_STT_POLISH_HEALTH_TIMEOUT_MS: "100",
          QA_VOICE_STT_POLISH_TIMEOUT_MS: "3000",
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });

      expect(result).toMatchObject({
        text: `${cleanedText}.`,
        status: "failed",
        changed: true,
      });
      expect(result.error).toContain("health");
    } finally {
      server.stop(true);
    }
  });

  it("does not fragment embedded question clauses when HTTP polish is unavailable", async () => {
    const cleanedText =
      "can you veleeora me what you did and how you did it because i need to know now for the velefora velegora";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async () => {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return Response.json({ data: [] });
      },
    });

    try {
      const result = await polishTranscriptionText({
        rawText: cleanedText,
        cleanedText,
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
          QA_VOICE_STT_POLISH_HEALTH_TIMEOUT_MS: "100",
          QA_VOICE_STT_POLISH_TIMEOUT_MS: "3000",
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });

      expect(result).toMatchObject({
        text: cleanedText,
        status: "failed",
        changed: false,
      });
      expect(result.error).toContain("health");
    } finally {
      server.stop(true);
    }
  });

  it("does not fragment auxiliary inversion inside embedded wh-clauses", async () => {
    const cleanedText =
      "what do i need to know about how do i configure this and why does it fail because the report is due tomorrow and the team needs an answer";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async () => {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return Response.json({ data: [] });
      },
    });

    try {
      const result = await polishTranscriptionText({
        rawText: cleanedText,
        cleanedText,
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
          QA_VOICE_STT_POLISH_HEALTH_TIMEOUT_MS: "100",
          QA_VOICE_STT_POLISH_TIMEOUT_MS: "3000",
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });

      expect(result).toMatchObject({
        text: cleanedText,
        status: "failed",
        changed: false,
      });
      expect(result.error).toContain("health");
    } finally {
      server.stop(true);
    }
  });

  it("does not fragment proper-name subjects inside embedded wh-clauses", async () => {
    const cleanedText =
      "can you explain what Alice did the first time and how Bob did the rollout and why Carol did the final check because the report is due tomorrow and the team needs answers";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async () => {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return Response.json({ data: [] });
      },
    });

    try {
      const result = await polishTranscriptionText({
        rawText: cleanedText,
        cleanedText,
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
          QA_VOICE_STT_POLISH_HEALTH_TIMEOUT_MS: "100",
          QA_VOICE_STT_POLISH_TIMEOUT_MS: "3000",
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });

      expect(result).toMatchObject({
        text: cleanedText,
        status: "failed",
        changed: false,
      });
      expect(result.error).toContain("health");
    } finally {
      server.stop(true);
    }
  });

  it("recognizes auxiliary question boundaries when HTTP polish is unavailable", async () => {
    const cleanedText =
      "did you finish the pull request do you know whether tests passed is it ready for the whole team to review right now";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async () => {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return Response.json({ data: [] });
      },
    });

    try {
      const result = await polishTranscriptionText({
        rawText: cleanedText,
        cleanedText,
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
          QA_VOICE_STT_POLISH_HEALTH_TIMEOUT_MS: "100",
          QA_VOICE_STT_POLISH_TIMEOUT_MS: "3000",
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });

      expect(result).toMatchObject({
        text: "Did you finish the pull request? Do you know whether tests passed? Is it ready for the whole team to review right now?",
        status: "failed",
        changed: true,
      });
      expect(result.error).toContain("health");
    } finally {
      server.stop(true);
    }
  });

  it("recognizes proper-name subjects at auxiliary question boundaries", async () => {
    const cleanedText =
      "did you see the deployment today did Alice restart the server after lunch did Bob verify the service afterward";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async () => {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return Response.json({ data: [] });
      },
    });

    try {
      const result = await polishTranscriptionText({
        rawText: cleanedText,
        cleanedText,
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
          QA_VOICE_STT_POLISH_HEALTH_TIMEOUT_MS: "100",
          QA_VOICE_STT_POLISH_TIMEOUT_MS: "3000",
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });

      expect(result).toMatchObject({
        text: "Did you see the deployment today? Did Alice restart the server after lunch? Did Bob verify the service afterward?",
        status: "failed",
        changed: true,
      });
      expect(result.error).toContain("health");
    } finally {
      server.stop(true);
    }
  });

  it("does not split a declarative auxiliary between named questions", async () => {
    const cleanedText =
      "did Alice restart the server today did Bob verify the deployment after lunch because the report is due tomorrow did Carol notify the whole team afterward";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async () => {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return Response.json({ data: [] });
      },
    });

    try {
      const result = await polishTranscriptionText({
        rawText: cleanedText,
        cleanedText,
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
          QA_VOICE_STT_POLISH_HEALTH_TIMEOUT_MS: "100",
          QA_VOICE_STT_POLISH_TIMEOUT_MS: "3000",
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });

      expect(result).toMatchObject({
        text: "Did Alice restart the server today? Did Bob verify the deployment after lunch because the report is due tomorrow? Did Carol notify the whole team afterward?",
        status: "failed",
        changed: true,
      });
      expect(result.text).not.toContain("report? Is due");
      expect(result.error).toContain("health");
    } finally {
      server.stop(true);
    }
  });

  it("removes a trailing comma before adding fallback question punctuation", async () => {
    const cleanedText =
      "did your skill weave lead finish, did it do a full weave did you consume it what happened here on your watch because i need the answer right now";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async () => {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return Response.json({ data: [] });
      },
    });

    try {
      const result = await polishTranscriptionText({
        rawText: cleanedText,
        cleanedText,
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
          QA_VOICE_STT_POLISH_HEALTH_TIMEOUT_MS: "100",
          QA_VOICE_STT_POLISH_TIMEOUT_MS: "3000",
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });

      expect(result).toMatchObject({
        text: "Did your skill weave lead finish? Did it do a full weave? Did you consume it? What happened here on your watch because i need the answer right now?",
        status: "failed",
        changed: true,
      });
      expect(result.text).not.toContain(",?");
      expect(result.error).toContain("health");
    } finally {
      server.stop(true);
    }
  });

  it("preserves a statement-phrased right tag question when HTTP polish is unavailable", async () => {
    const cleanedText =
      "we finished the pull request and deployed it to staging after every required test passed and the team reviewed all the logs right?";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async () => {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return Response.json({ data: [] });
      },
    });

    try {
      const result = await polishTranscriptionText({
        rawText: cleanedText,
        cleanedText,
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
          QA_VOICE_STT_POLISH_HEALTH_TIMEOUT_MS: "100",
          QA_VOICE_STT_POLISH_TIMEOUT_MS: "3000",
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });

      expect(result).toMatchObject({
        text: cleanedText,
        status: "failed",
        changed: false,
      });
      expect(result.text.endsWith("right?")).toBe(true);
      expect(result.error).toContain("health");
    } finally {
      server.stop(true);
    }
  });

  it("preserves endpoint query parameters on the HTTP health probe", async () => {
    let healthSearch = "";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/v1/models") {
          healthSearch = url.search;
          return Response.json({ data: [] });
        }
        return Response.json({
          choices: [
            {
              message: {
                content: "Why did it do that? I am confused.",
              },
            },
          ],
        });
      },
    });

    try {
      const result = await polishTranscriptionText({
        rawText: "why did it do that i am confused",
        cleanedText: "why did it do that i am confused",
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions?api_key=test-key&route=local`,
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });

      expect(healthSearch).toBe("?api_key=test-key&route=local");
      expect(result).toMatchObject({
        text: "Why did it do that? I am confused.",
        status: "applied",
      });
    } finally {
      server.stop(true);
    }
  });

  it("warms the HTTP polish endpoint with a health probe and tiny completion", async () => {
    const requests: Array<{ method: string; pathname: string; body?: Record<string, unknown> }> =
      [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const url = new URL(request.url);
        const entry: { method: string; pathname: string; body?: Record<string, unknown> } = {
          method: request.method,
          pathname: url.pathname,
        };
        if (request.method !== "GET") {
          entry.body = (await request.json()) as Record<string, unknown>;
        }
        requests.push(entry);

        if (url.pathname === "/v1/models") {
          return Response.json({ data: [] });
        }
        return Response.json({
          choices: [{ message: { content: "." } }],
        });
      },
    });

    try {
      const result = await warmPolishEndpointForTest()({
        QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
      });

      expect(result.status).toBe("warmed");
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
      expect(requests.map((request) => [request.method, request.pathname])).toEqual([
        ["GET", "/v1/models"],
        ["POST", "/v1/chat/completions"],
      ]);
      expect(requests[1].body).toMatchObject({
        temperature: 0,
        seed: 0,
        top_p: 1,
        top_k: 0,
        max_tokens: 1,
        stream: false,
      });
    } finally {
      server.stop(true);
    }
  });

  it("skips polish warmup when disabled", async () => {
    const result = await warmPolishEndpointForTest()({
      VOICELAYER_STT_POLISH_WARMUP: "off",
      QA_VOICE_STT_POLISH_ENDPOINT: "http://127.0.0.1:1/v1/chat/completions",
    });

    expect(result).toMatchObject({
      status: "skipped",
    });
  });

  it("returns failed status instead of throwing when warmup cannot reach the endpoint", async () => {
    const result = await warmPolishEndpointForTest()({
      QA_VOICE_STT_POLISH_ENDPOINT: "http://127.0.0.1:1/v1/chat/completions",
      QA_VOICE_STT_POLISH_HEALTH_TIMEOUT_MS: "20",
      VOICELAYER_STT_POLISH_WARMUP_TIMEOUT_MS: "20",
    });

    expect(result.status).toBe("failed");
    expect(result.error).toContain("polish health check failed");
  });

  it("returns failed status when warmup receives an invalid completion payload", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/v1/models") {
          return Response.json({ data: [] });
        }
        return Response.json({ choices: [{ message: {} }] });
      },
    });

    try {
      const result = await warmPolishEndpointForTest()({
        QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
      });

      expect(result.status).toBe("failed");
      expect(result.error).toContain("missing message content");
    } finally {
      server.stop(true);
    }
  });

  it("retries once when HTTP polish no-ops on a long low-punctuation run-on", async () => {
    const requests: Record<string, unknown>[] = [];
    const cleanedText =
      "Did your skill weave lead finish did it do a full weave did you consume it what happened here on your watch.";
    const polishedText =
      "Did your skill weave lead finish? Did it do a full weave? Did you consume it? What happened here on your watch?";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/v1/models") {
          return Response.json({ data: [] });
        }
        requests.push((await request.json()) as Record<string, unknown>);
        return Response.json({
          choices: [
            {
              message: {
                content: requests.length === 1 ? cleanedText : polishedText,
              },
            },
          ],
        });
      },
    });

    try {
      const result = await polishTranscriptionText({
        rawText: cleanedText,
        cleanedText,
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });

      expect(requests).toHaveLength(2);
      expect(result).toMatchObject({
        text: polishedText,
        status: "applied",
        changed: true,
        retried: true,
      });
    } finally {
      server.stop(true);
    }
  });

  it("does not retry a short already-good no-op polish response", async () => {
    const requests: Record<string, unknown>[] = [];
    const cleanedText = "Can I close you?";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/v1/models") {
          return Response.json({ data: [] });
        }
        requests.push((await request.json()) as Record<string, unknown>);
        return Response.json({
          choices: [{ message: { content: cleanedText } }],
        });
      },
    });

    try {
      const result = await polishTranscriptionText({
        rawText: cleanedText,
        cleanedText,
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });

      expect(requests).toHaveLength(1);
      expect(result).toMatchObject({
        text: cleanedText,
        status: "applied",
        changed: false,
        retried: false,
      });
    } finally {
      server.stop(true);
    }
  });

  it("does not retry a long multi-sentence no-op polish response", async () => {
    const requests: Record<string, unknown>[] = [];
    const cleanedText =
      "Fixed the bug. Ran the tests. Opened the PR. Wrote the report. Notified the lead.";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/v1/models") {
          return Response.json({ data: [] });
        }
        requests.push((await request.json()) as Record<string, unknown>);
        return Response.json({
          choices: [{ message: { content: cleanedText } }],
        });
      },
    });

    try {
      const result = await polishTranscriptionText({
        rawText: cleanedText,
        cleanedText,
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });

      expect(requests).toHaveLength(1);
      expect(result).toMatchObject({
        text: cleanedText,
        status: "applied",
        changed: false,
        retried: false,
      });
    } finally {
      server.stop(true);
    }
  });

  it("retries once and adds a deterministic punctuation floor when HTTP polish keeps no-oping", async () => {
    const requests: string[] = [];
    const cleanedText =
      "did the silver fox return did it find the blue lantern did it cross the river what happened near the old bridge before sunrise";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/v1/models") {
          return Response.json({ data: [] });
        }
        requests.push(await request.text());
        return Response.json({
          choices: [{ message: { content: cleanedText } }],
        });
      },
    });

    try {
      const result = await polishTranscriptionText({
        rawText: cleanedText,
        cleanedText,
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });

      expect(requests).toHaveLength(2);
      expect(requests[1]).toContain("previous response copied the input unchanged");
      expect(requests[0]).not.toContain("Retry instruction:");
      expect(JSON.parse(requests[1])).toMatchObject({ temperature: 0, seed: 0 });
      expect(result).toMatchObject({
        text: "Did the silver fox return? Did it find the blue lantern? Did it cross the river? What happened near the old bridge before sunrise?",
        status: "applied",
        changed: true,
        retried: true,
      });
    } finally {
      server.stop(true);
    }
  });

  it("marks a failed HTTP no-op retry fallback as failed", async () => {
    let completionRequests = 0;
    const cleanedText =
      "did the silver fox return did it find the blue lantern did it cross the river what happened near the old bridge before sunrise";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/v1/models") {
          return Response.json({ data: [] });
        }
        completionRequests += 1;
        if (completionRequests === 1) {
          return Response.json({
            choices: [{ message: { content: cleanedText } }],
          });
        }
        return new Response("retry unavailable", { status: 503 });
      },
    });

    try {
      const result = await polishTranscriptionText({
        rawText: cleanedText,
        cleanedText,
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });

      expect(completionRequests).toBe(2);
      expect(result).toMatchObject({
        text: "Did the silver fox return? Did it find the blue lantern? Did it cross the river? What happened near the old bridge before sunrise?",
        status: "failed",
        changed: true,
        retried: true,
        polished: false,
      });
      expect(result.error).toContain("503");
    } finally {
      server.stop(true);
    }
  });

  it("accepts the mlx_lm.server response shape where message is a string", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/v1/models") {
          return Response.json({ data: [] });
        }
        return Response.json({
          choices: [
            {
              message: "Also, do /whats-new and output that as your summary.",
            },
          ],
        });
      },
    });

    try {
      const result = await polishTranscriptionText({
        rawText: "also, do / what's new and output that as your summary",
        cleanedText: "Also, do / what's new and output that as your summary",
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });

      expect(result.text).toBe(
        "Also, do /whats-new and output that as your summary.",
      );
    } finally {
      server.stop(true);
    }
  });
});

describe("stt-polish system prompt — false starts and retractions are KEPT", () => {
  // Raw-accuracy policy: preserve false starts and retractions in full.
  const prompt = () => sttPolish.buildPolishSystemPrompt();

  it("states an explicit KEEP rule for false starts and self-corrections", () => {
    const text = prompt();
    expect(text).toContain("false start");
    expect(text).toContain("self-correction");
    expect(text.toLowerCase()).toContain("keep");
    expect(text).toContain(
      "Keep every clause the speaker said, including false starts, retractions, and self-corrections",
    );
  });

  it("no longer permits deleting clauses superseded by a self-correction", () => {
    const text = prompt();
    expect(text).not.toContain("superseded by a self-correction");
    expect(text).not.toContain("drop only the immediately superseded phrase");
    expect(text).not.toContain("Collapse ANY mid-sentence self-correction");
    expect(text).not.toContain("discarded correction scaffolding");
  });

  it("no longer carries collapse examples that delete the retracted phrase", () => {
    const text = prompt();
    expect(text).not.toContain("Output: Okay, let's do Claude deep research.");
    expect(text).not.toContain(
      "Output: Okay, so I just went to the supermarket and I now came back.",
    );
    expect(text).not.toContain("Output: I started the test suite and then came back.");
  });

  it("carries a worked example that preserves the retraction verbatim", () => {
    const text = prompt();
    expect(text).toContain(
      "Input: Okay, let's do Gemini deep, well no, Claude deep research.",
    );
    expect(text).toContain(
      "Output: Okay, let's do Gemini deep, well no, Claude deep research.",
    );
  });

  it("keeps supplied fillers and repetition while restricting polish to safe formatting", () => {
    const text = prompt();
    expect(text).toContain("Keep all supplied fillers (um, uh, er, mm)");
    expect(text).toContain("Never remove text-only duplicates");
    expect(text).toContain("Keep the English discourse word ah");
    expect(text).toContain("in its original order and multiplicity");
    expect(text).toContain("Keep digits, PR numbers, ports, versions and counts exactly as supplied");
    expect(text).toContain("Existing safe code/slash-command renderings");
    expect(text).toContain("Do not correct grammar, paraphrase, or guess recognition repairs");
    expect(text).toContain("never join arbitrary split words");
    expect(text).not.toContain("Apart from standalone fillers");
    expect(text).not.toContain("high-confidence recognition errors");
    expect(text).toContain(
      "Never summarize, translate, add content, change tone, or invent code identifiers.",
    );
  });

  it("requires spoken ordering cues to survive list formatting", () => {
    const text = prompt();
    expect(text).toContain("numbered markdown lists only when every item has its own spoken ordering cue");
    expect(text).toContain("Preserve every spoken ordering cue and connective within its item");
    expect(text).not.toContain("ordinal cues folded into numbered list items");
    expect(text).not.toContain("Format ANY ordinal sequence");
  });

  it("keeps the KEEP rule in both retry variants", () => {
    for (const reason of ["noop", "rejected"] as const) {
      const text = sttPolish.buildPolishSystemPrompt(reason);
      expect(text).toContain(
        "Keep every clause the speaker said, including false starts, retractions, and self-corrections",
      );
      expect(text).not.toContain("superseded by a self-correction");
      expect(text).toContain("Preserve ALL supplied lexical content");
      expect(text).toContain("Preserve cut-off fragments and their ellipsis markers exactly");
      expect(text).toContain("every supplied word, fragment, and repetition in order");
      expect(text).not.toContain("safe dictation cleanup");
    }
  });
});

// Lane T9 (reported 2026-11-13): polish keeps every "?" it writes except on a
// statement or request that only contains a question clause. Synthetic only.
describe("stt-polish terminal question marks", () => {
  let server: MockPolishServer | null = null;

  beforeEach(() => {
    TEST_DIR = mkdtempSync(join(tmpdir(), "voicelayer-polish-qm-"));
    TEST_SOCKET = testSocket("q.sock");
    TEST_LOG = join(TEST_DIR, "polish.jsonl");
  });

  afterEach(async () => {
    server?.stop();
    server = null;
    await new Promise((resolve) => setTimeout(resolve, 20));
    if (TEST_SOCKET) rmSync(TEST_SOCKET, { force: true });
    if (TEST_DIR) rmSync(TEST_DIR, { recursive: true, force: true });
    TEST_DIR = "";
    TEST_SOCKET = "";
  });

  const words = (text: string) =>
    (text.toLowerCase().match(/[\p{L}\p{N}'’]+/gu) ?? []).sort();

  async function polishWith(cleanedText: string, candidate: string) {
    server?.stop();
    server = createMockPolishServer(() => ({ text: candidate }));
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await polishTranscriptionText({
        rawText: cleanedText,
        cleanedText,
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_SOCKET: TEST_SOCKET,
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });
      const events = errors.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes("polish_question_mark"));
      return { result, events };
    } finally {
      errors.mockRestore();
    }
  }

  const demotedOnce = ['[voicelayer] {"event":"polish_question_mark_demoted","count":1}'];

  // [cleaned text with the recognizer's ".", polish candidate, delivered]. The
  // same cleaned text without that statement evidence keeps the "?".
  const statements: Array<[string, string, string]> = [
    [
      "i'm not sure which crate it is but anyway.",
      "I'm not sure which crate it is, but anyway?",
      "I'm not sure which crate it is, but anyway.",
    ],
    ["so i don't know what happened.", "So I don't know what happened?", "So I don't know what happened."],
    [
      "not sure where the config lives but yeah.",
      "Not sure where the config lives, but yeah?",
      "Not sure where the config lives, but yeah.",
    ],
    [
      "we're not quite sure which branch has it.",
      "We're not quite sure which branch has it?",
      "We're not quite sure which branch has it.",
    ],
    [
      "i have no idea who changed the setting.",
      "I have no idea who changed the setting?",
      "I have no idea who changed the setting.",
    ],
    ["i wonder if that works!", "I wonder if that works?", "I wonder if that works!"],
    [
      "i was wondering how the cache gets warmed but yeah.",
      "I was wondering how the cache gets warmed, but yeah?",
      "I was wondering how the cache gets warmed, but yeah.",
    ],
    ["i dunno if it shipped.", "I dunno if it shipped?", "I dunno if it shipped."],
    ["tell me when it lands.", "Tell me when it lands?", "Tell me when it lands."],
    ["okay let me know what you think.", "Okay, let me know what you think?", "Okay, let me know what you think."],
    ["explain how the retry budget works.", "Explain how the retry budget works?", "Explain how the retry budget works."],
    ["check whether the tests still pass.", "Check whether the tests still pass?", "Check whether the tests still pass."],
    [
      "actually show me how the parser handles dashes.",
      "Actually, show me how the parser handles dashes?",
      "Actually, show me how the parser handles dashes.",
    ],
    ["find out who owns the release.", "Find out who owns the release?", "Find out who owns the release."],
    [
      "we shipped the fix yesterday. do you want the notes. i'm not really sure which build it was but yeah.",
      "We shipped the fix yesterday. Do you want the notes? I'm not really sure which build it was, but yeah?",
      "We shipped the fix yesterday. Do you want the notes? I'm not really sure which build it was, but yeah.",
    ],
  ];
  const noEvidence = ["", ","];

  it.each(statements.map((row, index) => [...row, noEvidence[index % noEvidence.length]!] as const))(
    "demotes a frame's ? on the recognizer's statement mark, keeps it without one: %s",
    async (cleanedText, candidate, expected, unmarked) => {
      const { result, events } = await polishWith(cleanedText, candidate);
      expect(result).toMatchObject({ status: "applied", text: expected, polishedText: candidate });
      expect(words(result.text)).toEqual(words(candidate));
      expect(words(result.text)).toEqual(words(cleanedText));
      expect(events).toEqual(demotedOnce);
      const kept = await polishWith(cleanedText.replace(/[.!]$/u, unmarked), candidate);
      expect(kept.result).toMatchObject({ status: "applied", text: candidate });
      expect(kept.events).toEqual([]);
    },
  );

  // [cleaned text, polish candidate]: every "?" here stays.
  const questions: Array<[string, string]> = [
    ["i don't know is it.", "I don't know is it?"],
    ["i don't know do you.", "I don't know do you?"],
    ["tell me did it land.", "Tell me did it land?"],
    ["i am not sure is it merged.", "I am not sure is it merged?"],
    ["i don't know should we wait.", "I don't know should we wait?"],
    ["tell me will it ship.", "Tell me will it ship?"],
    ["i wonder can you check the logs.", "I wonder can you check the logs?"],
    // Noun-phrase subjects (Cursor pass on #919): real questions, after the frame or a comma.
    ["tell me did the build finish.", "Tell me did the build finish?"],
    ["i am not sure, did the build finish.", "I am not sure, did the build finish?"],
    ["tell me did my patch land.", "Tell me did my patch land?"],
    ["i do not know, will the release ship.", "I do not know, will the release ship?"],
    ["i wonder, has the cache warmed.", "I wonder, has the cache warmed?"],
    ["done and everything is merged.", "Done and everything is merged?"],
    ["chrome translation.", "Chrome translation?"],
    ["you already pushed the branch.", "You already pushed the branch?"],
    ["i should merge it now.", "I should merge it now?"],
    ["i'm not sure is it merged.", "I'm not sure, is it merged?"],
    ["i don't know right.", "I don't know, right?"],
    ["i don't know right.", "I don't know right?"],
    ["i don't know no.", "I don't know, no?"],
    ["i'm not sure which one it is?", "I'm not sure which one it is?"],
    ["tell me did it land.", "Tell me, did it land?"],
    ["let me know is that okay.", "Let me know — is that okay?"],
    ["i wonder or should we wait.", "I wonder, or should we wait?"],
    ["i can't tell where are we on the rollout.", "I can't tell where are we on the rollout?"],
    ["i'm not sure about the flag you want it on.", "I'm not sure about the flag — you want it on?"],
    ["did your build finish.", "Did your build finish?"],
    ["what happened to the build.", "What happened to the build?"],
    ["it works doesn't it.", "It works, doesn't it?"],
    ["so is it ready.", "So, is it ready?"],
    ["can you tell me what happened.", "Can you tell me what happened?"],
    // Known-limit pins: any recognizer ? bypasses alignment for the whole take.
    ['i\'m not sure "it works"?', 'I\'m not sure "it works"?'],
    ["i'm not sure it works? uh.", "I'm not sure it works, uh?"],
    ["i don't know where it went. i don't know where it went?", "I don't know where it went? I don't know where it went?"],
    ["i'm not sure which build? it was.", "I'm not sure which build it was?"],
  ];

  // Every keep case carries a demotable control in the same text, so a guard
  // that does nothing fails these tests as surely as a guard that demotes all.
  const control = {
    cleaned: "i'm not sure which crate it is but anyway.",
    candidate: "I'm not sure which crate it is, but anyway?",
    expected: "I'm not sure which crate it is, but anyway.",
  };

  it.each(questions)("keeps a ? the guard cannot prove was invented: %s", async (cleanedText, candidate) => {
    const { result, events } = await polishWith(
      `${cleanedText} ${control.cleaned}`,
      `${candidate} ${control.candidate}`,
    );
    expect(result).toMatchObject({ status: "applied", text: `${candidate} ${cleanedText.includes("?") ? control.candidate : control.expected}` });
    expect(words(result.text)).toEqual(words(`${cleanedText} ${control.cleaned}`));
    expect(events).toEqual(cleanedText.includes("?") ? [] : demotedOnce);
  });

  it.each(["?", "？"])("keeps a recognizer %s when polish moves it", (mark) => {
    const cleaned = `Did it land${mark} I'm not sure it worked.`;
    const candidate = "Did it land. I'm not sure it worked?";
    expect(guardPolishQuestionMarks(cleaned, candidate)).toEqual({ text: candidate, demoted: 0 });
  });

  it("does not retry HTTP polish after demoting its only edit", async () => {
    const cleanedText = "I'm not sure which crate we carried to the storage room last week.";
    const candidate = cleanedText.replace(/\.$/u, "?");
    let requests = 0;
    const http = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        if (new URL(request.url).pathname === "/v1/models") return Response.json({ data: [] });
        requests++;
        return Response.json({ choices: [{ message: { content: candidate } }] });
      },
    });
    try {
      const result = await polishTranscriptionText({
        rawText: cleanedText,
        cleanedText,
        env: {
          QA_VOICE_STT_POLISH: "on",
          QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${http.port}/v1/chat/completions`,
          QA_VOICE_STT_POLISH_LOG_PATH: TEST_LOG,
        },
      });
      expect(requests).toBe(1);
      expect(result).toMatchObject({ status: "applied", text: cleanedText, polishedText: candidate, changed: false, retried: false });
    } finally {
      http.stop(true);
    }
  });

  it("keeps moved and added marks when the recognizer supplied a question mark", () => {
    const cleaned = "Did it land? I'm not sure it worked.";
    const candidate = "Did it land. I'm not sure it worked? Is it ready?";
    expect(guardPolishQuestionMarks(cleaned, candidate)).toEqual({ text: candidate, demoted: 0 });
  });

  it("keeps a later added mark when an earlier question remains", () => {
    const cleaned = "Did it land? I'm not sure it worked.";
    const candidate = "Did it land? I'm not sure it worked?";
    expect(guardPolishQuestionMarks(cleaned, candidate).text).toBe(candidate);
  });

  it.each([
    ["I'm not sure which one it is.", "I'm not sure which one it is?", "I'm not sure which one it is."],
    ["Is it ready.", "Is it ready?", "Is it ready?"],
    ["אני לא בטוח שזה עובד.", "אני לא בטוח שזה עובד?", "אני לא בטוח שזה עובד?"],
    ["האם זה עובד.", "האם זה עובד?", "האם זה עובד?"],
  ])("preserves words and applies the conservative rule: %s", (cleaned, candidate, expected) => {
    const result = guardPolishQuestionMarks(cleaned, candidate);
    expect(result.text).toBe(expected);
    expect(words(result.text)).toEqual(words(candidate));
  });

  it("keeps a recognizer ? that polish moved from an earlier sentence", async () => {
    const cleanedText = `did it land? i'm not sure which build it was. ${control.cleaned}`;
    const candidate = `Did it land. I'm not sure which build it was? ${control.candidate}`;
    const { result, events } = await polishWith(cleanedText, candidate);
    expect(result).toMatchObject({ status: "applied", text: candidate });
    expect(events).toEqual([]);
  });

  it.each([
    ['tell me what you think of "the plan"!', 'Tell me what you think of "the plan?"', 'Tell me what you think of "the plan!"'],
    ['tell me what you think of "the plan"!', 'Tell me what you think of "the plan"?', 'Tell me what you think of "the plan"!'],
  ])("reads the cleaned mark past a closer and writes it where polish put the ?: %s", async (cleanedText, candidate, expected) => {
    const { result, events } = await polishWith(cleanedText, candidate);
    expect(result).toMatchObject({ status: "applied", text: expected });
    expect(events).toEqual(demotedOnce);
  });

  // Known limit, not a goal: wh-word + noun + inversion is still demoted.
  it.each([
    ["Let me know what time is it.", "Let me know what time is it?"],
    ["I'm not sure which one is it.", "I'm not sure which one is it?"],
  ])("known limit: wh-word plus noun plus inversion: %s", (cleaned, candidate) => {
    expect(guardPolishQuestionMarks(cleaned, candidate)).toEqual({ text: cleaned, demoted: 1 });
  });

  // ?-free counterparts reach alignment rather than the whole-take bypass.
  // The repeated sentence pins the duplicate-span rule: ambiguity keeps both marks.
  it.each([
    ['i\'m not sure "it works".', 'I\'m not sure "it works"?', 'I\'m not sure "it works".'],
    ["i'm not sure it works. uh.", "I'm not sure it works, uh?", "I'm not sure it works, uh."],
    ["i don't know where it went. i don't know where it went.", "I don't know where it went? I don't know where it went?", "I don't know where it went? I don't know where it went?"],
    ["i'm not sure which build. it was.", "I'm not sure which build it was?", "I'm not sure which build it was."],
    ["tell me which shelf you prefer but anyway.", "Tell me which shelf you prefer, but anyway?", "Tell me which shelf you prefer, but anyway."],
  ])("aligns without a recognizer question mark: %s", (cleaned, candidate, expected) => {
    const guarded = guardPolishQuestionMarks(cleaned, candidate);
    expect(guarded).toEqual({ text: expected, demoted: expected === candidate ? 0 : 1 });
    expect(words(guarded.text)).toEqual(words(candidate));
  });

  it("returns a polish that changed nothing byte-identical", async () => {
    const cleanedText = "I'm not sure which crate it is, but anyway.";
    const unchanged = await polishWith(cleanedText, cleanedText);
    expect(unchanged.result).toMatchObject({ status: "applied", text: cleanedText, changed: false });
    expect(unchanged.events).toEqual([]);
    const repaired = await polishWith(control.cleaned, control.candidate);
    expect(repaired.result.text).toBe(control.expected);
  });

  it("returns a polish whose question marks all stay byte-identical", async () => {
    const cleanedText = "we shipped it do you want the notes it landed on main.";
    const candidate = "We shipped it. Do you want the notes? It landed on main?";
    const kept = await polishWith(cleanedText, candidate);
    expect(kept.result.text).toBe(candidate);
    expect(kept.events).toEqual([]);
    const repaired = await polishWith(`${cleanedText} ${control.cleaned}`, `${candidate} ${control.candidate}`);
    expect(repaired.result.text).toBe(`${candidate} ${control.expected}`);
  });

  // Salvage asks the guard about a refused reply, to find the seams it shares
  // with his text. When nothing is saved, he gets the rejected text, untouched.
  it.each(["", "."])("a rejected candidate's text does not depend on the guard: terminal %s", async (terminal) => {
    const cleanedText =
      `we merged the fix yesterday and the tests are green now i'm not sure which crate it is but anyway${terminal}`;
    const candidate =
      "We merged the patch yesterday, and the tests are green now. I'm not sure which crate it is, but anyway?";
    // Projection never overwrites the recognizer's existing terminal period.
    const check = ({ result }: Awaited<ReturnType<typeof polishWith>>) => {
      expect(result.status).toBe("rejected");
      expect(result.text.endsWith(`but anyway${terminal || "?"}`)).toBe(true);
      expect(words(result.text)).toEqual(words(cleanedText));
      return result.text;
    };
    const guarded = check(await polishWith(cleanedText, candidate));
    const guard = spyOn(questionMarkGuard, "guardPolishQuestionMarks").mockImplementation(() => {
      throw new Error("the guard failed");
    });
    try {
      const failed = await polishWith(cleanedText, candidate);
      expect(check(failed)).toBe(guarded);
      expect(guard).toHaveBeenCalled();
      expect(new Set(failed.events)).toEqual(new Set(['[voicelayer] {"event":"polish_question_mark_guard_error"}']));
    } finally {
      guard.mockRestore();
    }
  });

  it("delivers the accepted polish unchanged when the guard throws, logging no text", () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      const delivered = sttPolish.guardedPolishText(control.cleaned, control.candidate, () => {
        throw new Error(control.candidate);
      });
      expect(delivered).toBe(control.candidate);
      expect(errors.mock.calls.map((call) => String(call[0]))).toEqual([
        '[voicelayer] {"event":"polish_question_mark_guard_error"}',
      ]);
    } finally {
      errors.mockRestore();
    }
  });

  it("leaves a recognizer ? that polish turned into a full stop alone, and then demotes nothing", async () => {
    // The dropped "?" may be the one polish wrote on the control sentence.
    const candidate = `The build is green, right. ${control.candidate}`;
    const { result, events } = await polishWith(`the build is green right? ${control.cleaned}`, candidate);
    expect(result).toMatchObject({ status: "applied", text: candidate });
    expect(events).toEqual([]);
  });

  // Shapes the validator rejects before the guard runs, checked on the guard itself.
  it.each([
    ["tell me when it lands —", "Tell me when it lands?", "Tell me when it lands?"],
    ["tell me when it lands…", "Tell me when it lands?", "Tell me when it lands?"],
    ["tell me when it lands...", "Tell me when it lands?", "Tell me when it lands?"],
    ["tell me um when it lands, uh.", "Tell me when it lands?", "Tell me when it lands."],
    ["i'm not sure. tell me when it lands.", "I'm not sure, tell me when it lands?", "I'm not sure, tell me when it lands."],
  ])("guard: %s -> %s", (cleanedText, candidate, expected) => {
    expect(guardPolishQuestionMarks(cleanedText, candidate)).toEqual({
      text: expected,
      demoted: expected === candidate ? 0 : 1,
    });
  });
});


describe("R2 partial long-take recovery", () => {
  it.each(["dictation", "voice_ask"] as const)("recovers a failed later piece on %s", async surface => {
    let posts = 0;
    const text = "Keep every amber word in this complete sentence. ".repeat(100);
    const recovery = spyOn(polishServerManager, "recoverDefaultSTTPolishServerAfterFailure").mockImplementation(() => {});
    const http = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
      if (request.method !== "POST") return Response.json({ data: [] });
      posts++;
      if (posts > 1) return Response.json({ choices: [] });
      const body = await request.json() as { messages: Array<{ content: string }> };
      return Response.json({ choices: [{ message: { content: body.messages.at(-1)!.content.split("VoiceLayer cleaned text to fix:\n").at(-1)! } }] });
    } });
    try {
      const result = await finalizeTranscriptionResultForSurface(text, surface, {
        ...process.env, QA_VOICE_CORRECTOR: "identity", QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${http.port}/v1/chat/completions`,
      });
      expect(posts).toBe(2);
      expect(result.polishStatus).toBe("partial");
      expect(result.text.match(/[\p{L}]+/gu)).toEqual(text.match(/[\p{L}]+/gu));
      expect(recovery).toHaveBeenCalledTimes(1);
      expect(recovery.mock.calls[0][1]).toEqual({ failureKind: "transport-error" });
    } finally { recovery.mockRestore(); http.stop(true); }
  });
});
