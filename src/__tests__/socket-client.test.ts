import { finishSyntheticCapture } from "./setup/recording-jobs-fixture";
import { testSocket } from "./setup/test-tmp";
/**
 * Tests for socket-client.ts — MCP server as client connecting to VoiceBar server.
 *
 * TDD RED phase: these tests define the expected behavior of the inverted
 * architecture where VoiceBar is the server and MCP instances connect as clients.
 *
 * Each test spins up a mock VoiceBar server (Bun.listen on a temp Unix socket)
 * and tests the client's behavior.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, spyOn } from "bun:test";
import { existsSync, mkdirSync, rmdirSync, unlinkSync } from "fs";
import { updateGateFilePath } from "../paths";
import type { SocketEvent, SocketCommand } from "../socket-protocol";

// Use a unique test socket path to avoid conflicts with real VoiceBar
const TEST_SOCKET = testSocket("c.sock");

// --- Mock VoiceBar server helper ---

type MockServer = {
  server: ReturnType<typeof Bun.listen>;
  received: string[];
  clients: Set<any>;
  sendToAll: (data: string) => void;
  stop: () => void;
};

function createMockVoiceBarServer(socketPath: string, acknowledgeRelease = true): MockServer {
  const received: string[] = [];
  const clients = new Set<any>();

  const server = Bun.listen<{ buffer: string }>({
    unix: socketPath,
    socket: {
      open(socket) {
        socket.data = { buffer: "" };
        clients.add(socket);
      },
      data(socket, raw) {
        socket.data.buffer += raw.toString("utf-8");
        const lines = socket.data.buffer.split("\n");
        socket.data.buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (line.trim()) {
            received.push(line);
            const event = JSON.parse(line);
            if (acknowledgeRelease && event.type === "history_playback_gate" && event.busy === false) {
              socket.write(JSON.stringify({ cmd: "history_playback_ready", id: event.id }) + "\n");
            }
          }
        }
      },
      close(socket) {
        clients.delete(socket);
      },
      error(socket) {
        clients.delete(socket);
      },
      drain() {},
    },
  });

  return {
    server,
    received,
    clients,
    sendToAll(data: string) {
      for (const client of clients) {
        client.write(data);
      }
    },
    stop() {
      server.stop(true);
      try {
        unlinkSync(socketPath);
      } catch {}
    },
  };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3000,
  intervalMs = 50,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await Bun.sleep(intervalMs);
  }
  return predicate();
}

function parseReceived(mockServer: MockServer): Record<string, unknown>[] {
  return mockServer.received.map((line) => JSON.parse(line));
}

// --- Tests ---

describe("socket-client", () => {
  let mockServer: MockServer | null = null;

  beforeEach(async () => {
    // Clean up any stale socket
    const client = await import("../socket-client");
    client.disconnectFromBar();
    client.resetHistoryPlaybackGatesForTests();
    try {
      unlinkSync(TEST_SOCKET);
    } catch {}
  });

  afterEach(async () => {
    // Import and disconnect client
    try {
      const { disconnectFromBar } = await import("../socket-client");
      disconnectFromBar();
    } catch {}
    // Stop mock server
    mockServer?.stop();
    mockServer = null;
    try {
      unlinkSync(TEST_SOCKET);
    } catch {}
  });

  it("schedules the transcription keepalive ping every 30 seconds", async () => {
    mockServer = createMockVoiceBarServer(TEST_SOCKET);
    const client = await import("../socket-client");
    const intervals = spyOn(globalThis, "setInterval");
    try {
      client.connectToBar(TEST_SOCKET);
      expect(await waitFor(client.isConnected)).toBe(true);
      const ping = intervals.mock.calls.find(([, delay]) => delay === 30_000);
      expect(ping).toBeDefined();
      ping![0]();
      expect(await waitFor(() => parseReceived(mockServer!).some(event => event.type === "ping"))).toBe(true);
    } finally {
      intervals.mockRestore();
    }
  });

  it("PRIV11 PRIV1 logs speak_text metadata without selected text or extra user fields", async () => {
    mockServer = createMockVoiceBarServer(TEST_SOCKET);
    const client = await import("../socket-client");
    const received: SocketCommand[] = [];
    const text = process.env.PRIV11_TEXT ?? "PRIVATE_SELECTION_שלום_🔐";
    const command = { cmd: "speak_text", id: "priv1-command", text,
      source: "PRIVATE_SOURCE", transcript: "PRIVATE_TRANSCRIPT", selection: "PRIVATE_FIELD" };
    client.onCommand(c => { received.push(c); });
    client.connectToBar(TEST_SOCKET);
    expect(await waitFor(client.isConnected)).toBe(true);
    const originalError = console.error;
    const log = spyOn(console, "error").mockImplementation((...args) => {
      if (process.env.PRIV11_CHILD) originalError(...args);
    });
    try {
      const line = JSON.stringify(command);
      mockServer.sendToAll(line + "\n");
      expect(await waitFor(() => received.length === 1)).toBe(true);
      expect(received[0]).toMatchObject({ cmd: "speak_text", text, id: command.id });
      const output = log.mock.calls.flat().join("\n");
      expect(output).toContain("speak_text");
      expect(output).toContain(command.id);
      expect(output).toContain(`bytes=${Buffer.byteLength(line, "utf8")}`);
      for (const secret of [text, "PRIVATE_SOURCE", "PRIVATE_TRANSCRIPT", "PRIVATE_FIELD"]) {
        expect(output).not.toContain(secret);
      }
    } finally { log.mockRestore(); client.onCommand(() => {}); }
  });

  it("PRIV1 invalid commands never log raw JSON or malformed input", async () => {
    mockServer = createMockVoiceBarServer(TEST_SOCKET);
    const client = await import("../socket-client");
    client.connectToBar(TEST_SOCKET);
    expect(await waitFor(client.isConnected)).toBe(true);
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const lines = ['{"cmd":"speak_text","text":"PRIVATE_REJECTED","profile":"invalid"}',
        '{"text":"PRIVATE_MALFORMED"'];
      mockServer.sendToAll(lines.join("\n") + "\n");
      expect(await waitFor(() => log.mock.calls.length === 2)).toBe(true);
      const output = log.mock.calls.flat().join("\n");
      for (const line of lines) expect(output).toContain(`bytes=${Buffer.byteLength(line, "utf8")}`);
      expect(output).not.toContain("PRIVATE_");
    } finally { log.mockRestore(); }
  });

  it("PRIV1 handler failures do not echo payload-bearing errors", async () => {
    mockServer = createMockVoiceBarServer(TEST_SOCKET);
    const client = await import("../socket-client");
    client.onCommand(async c => { throw new Error(JSON.stringify(c)); });
    client.connectToBar(TEST_SOCKET);
    expect(await waitFor(client.isConnected)).toBe(true);
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      mockServer.sendToAll(JSON.stringify({ cmd: "speak_text", text: "PRIVATE_FAILURE" }) + "\n");
      expect(await waitFor(() => log.mock.calls.some(c => String(c[0]).includes("Command handler failed")))).toBe(true);
      expect(log.mock.calls.flat().join("\n")).not.toContain("PRIVATE_FAILURE");
    } finally { log.mockRestore(); client.onCommand(() => {}); }
  });

  it("voice_ask waits for History stop acknowledgement before prompt or capture", async () => {
    mockServer = createMockVoiceBarServer(TEST_SOCKET);
    const client = await import("../socket-client");
    const tts = await import("../tts");
    const input = await import("../input");
    const booking = await import("../session-booking");
    const handlers = await import("../handlers");
    client.connectToBar(TEST_SOCKET);
    expect(await waitFor(client.isConnected)).toBe(true);
    const speech = {
      audioArtifact: { bytes: new Uint8Array([0]), format: "mp3" as const },
      displayText: "Synthetic prompt", engine: "edge-tts", voice: "synthetic",
    };
    const speak = spyOn(tts, "speak").mockResolvedValue(speech);
    const capture = spyOn(input, "waitForInput").mockImplementation(() => finishSyntheticCapture(async () => null));
    const booked = spyOn(booking, "isVoiceBooked").mockReturnValue({ booked: true, ownedByUs: true });
    const flow = handlers.handleConverse({ message: "Synthetic prompt", timeout_seconds: 5 });
    try {
      await Bun.sleep(50);
      const gate = parseReceived(mockServer).find(e => e.type === "history_playback_gate" && e.busy === true);
      expect(gate).toBeDefined();
      expect(speak).not.toHaveBeenCalled();
      expect(capture).not.toHaveBeenCalled();
      mockServer.sendToAll(JSON.stringify({ cmd: "history_playback_ready", id: "stale" }) + "\n");
      await Bun.sleep(20);
      expect(speak).not.toHaveBeenCalled();
      mockServer.sendToAll(JSON.stringify({ cmd: "history_playback_ready", id: gate!.id }) + "\n");
      await flow;
      expect(speak).toHaveBeenCalledTimes(1);
      expect(capture).toHaveBeenCalledTimes(1);
      expect(await waitFor(() => parseReceived(mockServer!).some(e => e.type === "history_playback_gate" && e.busy === false))).toBe(true);
    } finally {
      // A RED baseline has no gate; a failed new implementation must not leave a timer hanging.
      const gate = parseReceived(mockServer).find(e => e.type === "history_playback_gate" && e.busy === true);
      if (gate) mockServer.sendToAll(JSON.stringify({ cmd: "history_playback_ready", id: gate.id }) + "\n");
      await flow;
      speak.mockRestore(); capture.mockRestore(); booked.mockRestore();
    }
  });

  it("FX-2 prompt deadline releases its real History gate without waiting for late synthesis", async () => {
    mockServer = createMockVoiceBarServer(TEST_SOCKET);
    const client = await import("../socket-client"), tts = await import("../tts");
    const input = await import("../input"), booking = await import("../session-booking");
    const { handleVoiceAsk } = await import("../handlers");
    client.connectToBar(TEST_SOCKET);
    expect(await waitFor(client.isConnected)).toBe(true);
    const speech = Promise.withResolvers<any>();
    const speak = spyOn(tts, "speak").mockImplementation(() => speech.promise);
    const capture = spyOn(input, "waitForInput").mockImplementation(() => finishSyntheticCapture(async () => null));
    const booked = spyOn(booking, "isVoiceBooked").mockReturnValue({ booked: true, ownedByUs: true });
    const nativeTimer = globalThis.setTimeout;
    let expire!: () => void;
    const timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((fn, ms, ...args) => {
      const timer = nativeTimer(fn, ms, ...args);
      if (ms === 180_000) expire = () => { clearTimeout(timer); fn(...args); };
      return timer;
    }) as typeof setTimeout);
    const request = handleVoiceAsk({ message: "Synthetic deadline question" });
    try {
      expect(await waitFor(() => parseReceived(mockServer!).some(e => e.type === "history_playback_gate" && e.busy === true))).toBe(true);
      const gate = parseReceived(mockServer).find(e => e.type === "history_playback_gate" && e.busy === true)!;
      mockServer.sendToAll(JSON.stringify({ cmd: "history_playback_ready", id: gate.id }) + "\n");
      expect(await waitFor(() => speak.mock.calls.length === 1)).toBe(true);
      expire(); expect((await request).isError).toBe(true);
      expect(await waitFor(() => parseReceived(mockServer!).some(e => e.type === "history_playback_gate" && e.id === gate.id && e.busy === false), 300)).toBe(true);
      expect(capture).not.toHaveBeenCalled();
    } finally {
      speech.resolve({ displayText: "Synthetic deadline question", engine: "edge-tts", voice: "synthetic",
        audioArtifact: { bytes: new Uint8Array([0]), format: "mp3" } });
      await request; await Bun.sleep(20);
      timerSpy.mockRestore(); speak.mockRestore(); capture.mockRestore(); booked.mockRestore();
    }
  });

  for (const connected of [true, false]) {
    it(connected ? "Ask captures within one second without a History receipt" : "Ask captures immediately with a disconnected existing socket", async () => {
      mockServer = createMockVoiceBarServer(TEST_SOCKET);
      const client = await import("../socket-client");
      const tts = await import("../tts");
      const input = await import("../input");
      const booking = await import("../session-booking");
      const handlers = await import("../handlers");
      client.connectToBar(TEST_SOCKET);
      expect(await waitFor(client.isConnected)).toBe(true);
      if (!connected) client.disconnectFromBar();
      expect(existsSync(TEST_SOCKET)).toBe(true);
      const speak = spyOn(tts, "speak").mockResolvedValue({
        audioArtifact: { bytes: new Uint8Array([0]), format: "mp3" as const },
        displayText: "Synthetic prompt", engine: "edge-tts", voice: "synthetic",
      });
      const capture = spyOn(input, "waitForInput").mockImplementation(() => finishSyntheticCapture(async () => null));
      const booked = spyOn(booking, "isVoiceBooked").mockReturnValue({ booked: true, ownedByUs: true });
      const priorGateIds = new Set(parseReceived(mockServer).filter(e => e.type === "history_playback_gate").map(e => e.id));
      const started = performance.now();
      try {
        await handlers.handleConverse({ message: "Synthetic prompt", timeout_seconds: 10 });
        expect(capture).toHaveBeenCalledTimes(1);
        expect(speak).toHaveBeenCalledTimes(1);
        expect(performance.now() - started).toBeLessThan(connected ? 1200 : 200);
        if (!connected) {
          client.connectToBar(TEST_SOCKET);
          expect(await waitFor(client.isConnected)).toBe(true);
          expect(parseReceived(mockServer).filter(e => e.type === "history_playback_gate").every(e => priorGateIds.has(e.id))).toBe(true);
        }
      } finally {
        speak.mockRestore(); capture.mockRestore(); booked.mockRestore();
      }
    }, 10000);
  }

  it("a disconnect before the stop receipt still allows Ask work", async () => {
    mockServer = createMockVoiceBarServer(TEST_SOCKET);
    const client = await import("../socket-client");
    client.connectToBar(TEST_SOCKET);
    expect(await waitFor(client.isConnected)).toBe(true);
    let worked = false;
    const flow = client.withHistoryPlaybackSuspended(async () => { worked = true; });
    const outcome = flow.catch(error => error);
    expect(await waitFor(() => parseReceived(mockServer!).some(e => e.type === "history_playback_gate" && e.busy === true))).toBe(true);
    client.disconnectFromBar();
    expect(await outcome).toBeUndefined();
    expect(worked).toBe(true);
  });

  it("keeps Ask ownership through reconnect and releases it when work settles", async () => {
    mockServer = createMockVoiceBarServer(TEST_SOCKET);
    const client = await import("../socket-client");
    client.connectToBar(TEST_SOCKET);
    expect(await waitFor(client.isConnected)).toBe(true);
    let finish!: () => void;
    let worked = 0;
    const flow = client.withHistoryPlaybackSuspended(() => { worked++; return new Promise<void>(resolve => { finish = resolve; }); });
    expect(await waitFor(() => parseReceived(mockServer!).some(e => e.type === "history_playback_gate" && e.busy === true))).toBe(true);
    const gate = parseReceived(mockServer).find(e => e.type === "history_playback_gate" && e.busy === true)!;
    mockServer.sendToAll(JSON.stringify({ cmd: "history_playback_ready", id: gate.id }) + "\n");
    expect(await waitFor(() => worked === 1)).toBe(true);
    client.disconnectFromBar();
    client.connectToBar(TEST_SOCKET);
    expect(await waitFor(() => parseReceived(mockServer!).filter(e => e.id === gate.id && e.busy === true).length === 2)).toBe(true);
    expect(worked).toBe(1);
    finish(); await flow;
    expect(await waitFor(() => parseReceived(mockServer!).some(e => e.id === gate.id && e.busy === false))).toBe(true);
  });

  it("retries unacknowledged settled gates only once as releases across reconnects", async () => {
    mockServer = createMockVoiceBarServer(TEST_SOCKET, false);
    const client = await import("../socket-client");
    client.connectToBar(TEST_SOCKET);
    expect(await waitFor(client.isConnected)).toBe(true);
    for (let i = 0; i < 3; i++) await client.withHistoryPlaybackSuspended(async () => {});
    expect(await waitFor(() => parseReceived(mockServer!).filter(e => e.busy === false).length === 3)).toBe(true);
    for (const expectedReleases of [3, 0, 0]) {
      client.disconnectFromBar();
      mockServer.received.length = 0;
      client.connectToBar(TEST_SOCKET);
      expect(await waitFor(client.isConnected)).toBe(true);
      await Bun.sleep(20);
      const gates = parseReceived(mockServer).filter(e => e.type === "history_playback_gate");
      expect(gates.every(e => e.busy === false)).toBe(true);
      expect(gates.length).toBe(expectedReleases);
    }
  }, 10000);

  it("routes native drain replies separately and notifies remote disconnect", async () => {
    mockServer = createMockVoiceBarServer(TEST_SOCKET);
    const client = await import("../socket-client");
    const replies: unknown[] = [];
    let disconnected = false;
    client.connectToBar(TEST_SOCKET, { onDrainReply: value => replies.push(value), onDisconnected: () => { disconnected = true; } });
    expect(await waitFor(() => client.isConnected())).toBe(true);
    const reply = { cmd: "update_gate_drain_ack", id: "synthetic" };
    mockServer.sendToAll(JSON.stringify(reply) + "\n");
    expect(await waitFor(() => replies.length === 1)).toBe(true);
    expect(replies).toEqual([reply]);
    mockServer.stop();
    expect(await waitFor(() => disconnected)).toBe(true);
  });

  it("connectToBar connects to a listening Unix socket", async () => {
    mockServer = createMockVoiceBarServer(TEST_SOCKET);

    const { connectToBar, isConnected } = await import("../socket-client");
    connectToBar(TEST_SOCKET);

    // Wait for connection
    await Bun.sleep(200);
    expect(isConnected()).toBe(true);
    expect(mockServer.clients.size).toBe(1);
  });

  it("broadcast sends NDJSON event to the server", async () => {
    mockServer = createMockVoiceBarServer(TEST_SOCKET);

    const { connectToBar, broadcast } = await import("../socket-client");
    connectToBar(TEST_SOCKET);
    await Bun.sleep(200);

    // A previous state can already be in the stream when speaking arrives.
    broadcast({ type: "state", state: "idle" });
    const event: SocketEvent = {
      type: "state",
      state: "speaking",
      text: "hello",
    };
    broadcast(event);

    let speaking: Record<string, unknown> | undefined;
    await waitFor(() => {
      speaking = parseReceived(mockServer!).find(
        (message) => message.type === "state" && message.state === "speaking",
      );
      return speaking !== undefined;
    });
    expect(speaking).toMatchObject(event);
  });

  it("delivers a formerly over-8KB speaking event as one bounded NDJSON frame", async () => {
    mockServer = createMockVoiceBarServer(TEST_SOCKET);

    const { connectToBar, broadcast } = await import("../socket-client");
    const { VOICEBAR_SOCKET_EVENT_MAX_BYTES } = await import(
      "../socket-protocol"
    );
    connectToBar(TEST_SOCKET);
    await Bun.sleep(200);

    broadcast({
      type: "state",
      state: "speaking",
      text: "שלום".repeat(500),
      voice: "en-US-JennyNeural",
      playback_amplitude: {
        source: "decoded-rms",
        sample_interval_ms: 60,
        samples: Array.from({ length: 1_000 }, (_, index) =>
          index % 2 === 0 ? 0.9999 : 0.1234,
        ),
      },
    });

    expect(
      await waitFor(() =>
        parseReceived(mockServer!).some(
          (message) => message.state === "speaking",
        ),
      ),
    ).toBe(true);
    const line = mockServer.received.find(
      (message) => JSON.parse(message).state === "speaking",
    )!;
    const parsed = JSON.parse(line);
    expect(Buffer.byteLength(`${line}\n`, "utf8")).toBeLessThan(
      VOICEBAR_SOCKET_EVENT_MAX_BYTES + 1,
    );
    expect(parsed.playback_amplitude.samples).toHaveLength(1_000);
    expect(parsed.text.length).toBeGreaterThan(0);
  });

  it("sends a client_hello that is not command-eligible by default", async () => {
    mockServer = createMockVoiceBarServer(TEST_SOCKET);

    const { connectToBar } = await import("../socket-client");
    connectToBar(TEST_SOCKET);

    expect(
      await waitFor(() =>
        parseReceived(mockServer!).some(
          (message) => message.type === "client_hello",
        ),
      ),
    ).toBe(true);
    const hello = parseReceived(mockServer).find(
      (message) => message.type === "client_hello",
    )!;
    expect(hello.role).toBe("mcp-server");
    expect(hello.accepts_commands).toBe(false);
    expect(hello.voicebar_socket_path).toBe(TEST_SOCKET);
  });

  it("passive MCP reconnects never publish the command daemon's recording snapshot", async () => {
    mockServer = createMockVoiceBarServer(TEST_SOCKET);
    const { connectToBar } = await import("../socket-client");
    connectToBar(TEST_SOCKET, { role: "mcp-server", acceptsCommands: false });
    expect(await waitFor(() => parseReceived(mockServer!).some(message => message.type === "client_hello"))).toBe(true);
    await Bun.sleep(30);
    expect(parseReceived(mockServer).filter(message => message.recording_jobs !== undefined)).toEqual([]);
  });

  it("can declare the persistent daemon as the command owner", async () => {
    mockServer = createMockVoiceBarServer(TEST_SOCKET);

    const { connectToBar } = await import("../socket-client");
    connectToBar(TEST_SOCKET, { role: "mcp-daemon", acceptsCommands: true });

    expect(
      await waitFor(() =>
        parseReceived(mockServer!).some(
          (message) => message.type === "client_hello",
        ),
      ),
    ).toBe(true);
    const hello = parseReceived(mockServer).find(
      (message) => message.type === "client_hello",
    )!;
    expect(hello.role).toBe("mcp-daemon");
    expect(hello.accepts_commands).toBe(true);
    // VoiceBar opens the microphone at the key press only for a daemon that says it can read that sound.
    expect(hello.press_recorder).toBe(1);
  });

  it("notifies the daemon after each VoiceBar connection so persistent status can replay", async () => {
    mockServer = createMockVoiceBarServer(TEST_SOCKET);

    const { connectToBar } = await import("../socket-client");
    let connections = 0;
    connectToBar(TEST_SOCKET, {
      role: "mcp-daemon",
      onConnected: () => {
        connections++;
      },
    });

    expect(await waitFor(() => connections === 1)).toBe(true);
  });

  it("onCommand receives parsed commands from the server", async () => {
    mockServer = createMockVoiceBarServer(TEST_SOCKET);

    const { connectToBar, onCommand } = await import("../socket-client");
    const commands: SocketCommand[] = [];
    onCommand((cmd) => commands.push(cmd));

    connectToBar(TEST_SOCKET);
    await Bun.sleep(200);

    // Server sends a command to the client
    mockServer.sendToAll('{"cmd":"stop"}\n');
    await Bun.sleep(100);

    expect(commands.length).toBe(1);
    expect(commands[0].cmd).toBe("stop");
  });

  it("delayed admission sends the cancelled record ack before the snapshot that releases the pill", async () => {
    mockServer = createMockVoiceBarServer(TEST_SOCKET);
    const client = await import("../socket-client");
    const { handleSocketCommand } = await import("../socket-handlers");
    const input = await import("../input");
    const capture = spyOn(input, "waitForInput").mockImplementation(() => finishSyntheticCapture(async () => null));
    client.onCommand(command => {
      if (command.cmd !== "record") return;
      const lock = updateGateFilePath() + ".lock";
      mkdirSync(lock);
      try {
        const start = handleSocketCommand(command);
        handleSocketCommand({ cmd: "stop", scope: "capture", take_id: command.take_id });
        return start;
      } finally { rmdirSync(lock); }
    });
    try {
      client.connectToBar(TEST_SOCKET, { role: "mcp-daemon", acceptsCommands: true });
      expect(await waitFor(() => parseReceived(mockServer!).some(e => e.recording_jobs !== undefined))).toBe(true);
      mockServer.received.length = 0;
      mockServer.sendToAll('{"cmd":"record","id":"pending-start","take_id":"A","press_to_talk":true}\n');
      const replies = () => parseReceived(mockServer!).filter(e => e.id === "pending-start" || e.recording_jobs !== undefined);
      await waitFor(() => replies().length >= 2);
      expect(replies()).toMatchObject([
        { type: "ack", command: "record", id: "pending-start", outcome: "noop", reason: "Voice admission cancelled before start" },
        { type: "state", state: "idle", source: "recording", mic_take_id: null, recording_jobs: [] },
      ]);
      expect(capture).not.toHaveBeenCalled();
    } finally { client.onCommand(() => {}); capture.mockRestore(); }
  });

  it("acknowledges a load as loading before its handler completes", async () => {
    mockServer = createMockVoiceBarServer(TEST_SOCKET);
    const { connectToBar, onCommand } = await import("../socket-client");
    let finish!: (value: { type: "ack"; command: "set_whisper_residency"; id: string; outcome: "accept" }) => void;
    onCommand(() => new Promise((resolve) => { finish = resolve; }));
    connectToBar(TEST_SOCKET);
    expect(await waitFor(() => mockServer!.clients.size === 1)).toBe(true);
    mockServer.sendToAll('{"cmd":"set_whisper_residency","action":"load","id":"load-1"}\n');
    expect(await waitFor(() => parseReceived(mockServer!).some((event) =>
      event.type === "ack" && event.outcome === "loading"))).toBe(true);
    expect(parseReceived(mockServer).filter((event) => event.type === "ack")).toEqual([{
      type: "ack", command: "set_whisper_residency", id: "load-1", outcome: "loading",
    }]);
    finish({ type: "ack", command: "set_whisper_residency", id: "load-1", outcome: "accept" });
    expect(await waitFor(() => parseReceived(mockServer!).some((event) =>
      event.type === "ack" && event.outcome === "accept"))).toBe(true);
  });

  it("acknowledges an effort change as loading while the model reloads", async () => {
    mockServer = createMockVoiceBarServer(TEST_SOCKET);
    const { connectToBar, onCommand } = await import("../socket-client");
    let finish!: (value: { type: "ack"; command: "set_whisper_effort"; id: string; outcome: "accept" }) => void;
    onCommand(() => new Promise((resolve) => { finish = resolve; }));
    connectToBar(TEST_SOCKET);
    expect(await waitFor(() => mockServer!.clients.size === 1)).toBe(true);
    mockServer.sendToAll('{"cmd":"set_whisper_effort","effort":"fast","id":"effort-1"}\n');
    expect(await waitFor(() => parseReceived(mockServer!).some((event) =>
      event.type === "ack" && event.outcome === "loading"))).toBe(true);
    finish({ type: "ack", command: "set_whisper_effort", id: "effort-1", outcome: "accept" });
    expect(await waitFor(() => parseReceived(mockServer!).some((event) =>
      event.type === "ack" && event.outcome === "accept"))).toBe(true);
  });

  it("auto-reconnects when connection drops", async () => {
    mockServer = createMockVoiceBarServer(TEST_SOCKET);

    const { connectToBar, isConnected } = await import("../socket-client");
    connectToBar(TEST_SOCKET);
    await Bun.sleep(200);
    expect(isConnected()).toBe(true);

    // Kill the server
    mockServer.stop();
    await Bun.sleep(300);
    expect(isConnected()).toBe(false);

    // Restart the server — client should auto-reconnect
    mockServer = createMockVoiceBarServer(TEST_SOCKET);
    // Wait for reconnect (first backoff is 1s, plus scheduler load in full suite)
    expect(await waitFor(() => isConnected())).toBe(true);
    expect(isConnected()).toBe(true);
  });

  it("restores command and broadcast flow after reconnect", async () => {
    mockServer = createMockVoiceBarServer(TEST_SOCKET);

    const { connectToBar, onCommand, broadcast, isConnected } =
      await import("../socket-client");
    const commands: SocketCommand[] = [];
    onCommand((cmd) => commands.push(cmd));

    connectToBar(TEST_SOCKET);
    await Bun.sleep(200);
    expect(isConnected()).toBe(true);

    mockServer.stop();
    await Bun.sleep(300);
    expect(isConnected()).toBe(false);

    mockServer = createMockVoiceBarServer(TEST_SOCKET);
    expect(await waitFor(() => isConnected())).toBe(true);
    expect(isConnected()).toBe(true);

    broadcast({ type: "state", state: "idle" });
    mockServer.sendToAll('{"cmd":"health"}\n');

    expect(
      await waitFor(() =>
        mockServer!.received.includes('{"type":"state","state":"idle"}'),
      ),
    ).toBe(true);
    expect(await waitFor(() => commands.at(-1)?.cmd === "health")).toBe(true);
    expect(commands.at(-1)).toEqual({ cmd: "health" });
  });

  it("broadcast is no-op when disconnected", async () => {
    const { broadcast } = await import("../socket-client");
    // No server running, not connected — should not throw
    expect(() => {
      broadcast({ type: "state", state: "idle" });
    }).not.toThrow();
  });

  it("disconnectFromBar stops reconnection attempts", async () => {
    mockServer = createMockVoiceBarServer(TEST_SOCKET);

    const { connectToBar, disconnectFromBar, isConnected } =
      await import("../socket-client");
    connectToBar(TEST_SOCKET);
    await Bun.sleep(200);
    expect(isConnected()).toBe(true);

    // Disconnect intentionally
    disconnectFromBar();
    await Bun.sleep(100);
    expect(isConnected()).toBe(false);

    // Kill and restart server — should NOT auto-reconnect
    mockServer.stop();
    mockServer = createMockVoiceBarServer(TEST_SOCKET);
    await Bun.sleep(2000);
    // Should still be disconnected
    expect(isConnected()).toBe(false);
    expect(mockServer.clients.size).toBe(0);
  });

  it("handles NDJSON framing across TCP chunks", async () => {
    mockServer = createMockVoiceBarServer(TEST_SOCKET);

    const { connectToBar, onCommand } = await import("../socket-client");
    const commands: SocketCommand[] = [];
    onCommand((cmd) => commands.push(cmd));

    connectToBar(TEST_SOCKET);
    await Bun.sleep(200);

    // Send a partial chunk, then the rest
    mockServer.sendToAll('{"cmd":"sto');
    await Bun.sleep(50);
    mockServer.sendToAll('p"}\n{"cmd":"replay"}\n');
    await Bun.sleep(100);

    expect(commands.length).toBe(2);
    expect(commands[0].cmd).toBe("stop");
    expect(commands[1].cmd).toBe("replay");
  });
});

describe("socket-client clone engine control (2.4.18 presence)", () => {
  let mockServer: MockServer | null = null;
  const teardown = async () => {
    const client = await import("../socket-client");
    client.disconnectFromBar();
    client.resetCloneEngineSnapshotForTests();
    mockServer?.stop();
    mockServer = null;
  };
  afterEach(teardown);
  // An earlier suite's presence controller may still listen; it must not receive this fixture's engine.
  beforeAll(async () => { (await import("../socket-client")).resetCloneEngineSnapshotForTests(); });

  it("delivers VoiceBar's clone_engine snapshots (replayed to a late listener) and never sends a clone command", async () => {
    mockServer = createMockVoiceBarServer(TEST_SOCKET);
    const client = await import("../socket-client");
    const seen: Record<string, unknown>[] = [];
    const commands: SocketCommand[] = [];
    client.onCommand(command => { commands.push(command); });
    client.connectToBar(TEST_SOCKET);
    await Bun.sleep(200);
    mockServer.sendToAll(JSON.stringify({ type: "clone_engine", state: "running", since: "s", reason: null, pid: 9, start_with_voicebar: true }) + "\n");
    await Bun.sleep(100);
    client.onCloneEngineMessage(message => seen.push(message));
    expect(seen.map(message => message.state)).toEqual(["running"]);
    mockServer.sendToAll(JSON.stringify({ type: "clone_engine", state: "restarting", since: "s", reason: null, pid: 9, start_with_voicebar: true }) + "\n");
    await Bun.sleep(100);
    expect(seen.map(message => message.state)).toEqual(["running", "restarting"]);
    expect(commands).toEqual([]);
    // Presence never starts or stops VoiceBar's clone process: other clients use its 8880 listener.
    expect(mockServer.received.map(line => JSON.parse(line)).filter(line => line.cmd === "clone_engine")).toEqual([]);
  });

  // Main's CI failed when polish-presence ran after this suite and got its snapshot replayed.
  it("its teardown leaves no engine snapshot for the suites that follow", async () => {
    mockServer = createMockVoiceBarServer(TEST_SOCKET);
    const client = await import("../socket-client");
    const seen: Record<string, unknown>[] = [], replayed: Record<string, unknown>[] = [];
    client.onCloneEngineMessage(message => seen.push(message));
    client.connectToBar(TEST_SOCKET);
    await Bun.sleep(200);
    mockServer.sendToAll(JSON.stringify({ type: "clone_engine", state: "running", since: "s", reason: null, pid: 9, start_with_voicebar: true }) + "\n");
    await Bun.sleep(100);
    expect(seen.map(message => message.state)).toEqual(["running"]);
    await teardown();
    client.onCloneEngineMessage(message => replayed.push(message));
    expect(replayed).toEqual([]);
  });
});
