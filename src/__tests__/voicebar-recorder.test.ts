// w99: VoiceBar's own recorder starts at the key press and the daemon reads the take from it.
// Real socket handler, capture and archive code. VoiceBar's side is a socket fixture; nothing opens a microphone.
import { afterEach, expect, it, spyOn } from "bun:test";
import { describeMicTouching as describe } from "./setup/live-host-guard";
import { testSocket } from "./setup/test-tmp";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import * as stt from "../stt";
import * as socketClient from "../socket-client";
import * as trace from "../capture-lifecycle";
import { MIC_DISABLED_FILE } from "../paths";
import { handleSocketCommand } from "../socket-handlers";
import { parseCommand } from "../socket-protocol";
import { setRecordingState } from "../recording-state";
import { recordingJobsSnapshot } from "../recording-jobs";
import { clearStopSignal, clearCancelSignal } from "../session-booking";
import type { SocketEvent } from "../socket-protocol";

const RATE = 16_000;
/** Every sample says where it is, so a missing, moved or doubled stretch shows up as a different file. */
function sound(from: number, samples: number): Buffer {
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) data.writeInt16LE(((from + i) % 30_000) + 1, i * 2);
  return data;
}
function frame(type: "A" | "R" | "E", body: Buffer | object): Buffer {
  const data = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  const head = Buffer.alloc(5);
  head.write(type, 0, "latin1");
  head.writeUInt32LE(data.length, 1);
  return Buffer.concat([head, data]);
}

/** VoiceBar's end of the socket, driven step by step by each test. */
class FakeVoiceBar {
  readonly token = randomUUID();
  readonly messages: string[] = [];
  connection: Socket | null = null;
  onMessage: (command: string) => void = () => {};
  private readonly server: Server;
  constructor(readonly path: string, heldSamples = 0, private readonly answers = true) {
    this.server = createServer((socket) => {
      let text = "";
      socket.on("error", () => {});
      socket.on("data", (data) => {
        text += data.toString("utf8");
        for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n")) {
          const message = JSON.parse(text.slice(0, end));
          text = text.slice(end + 1);
          if (message.token !== undefined) {
            if (!this.answers) return;
            if (message.token !== this.token) { socket.destroy(); return; }
            this.connection = socket;
            socket.write(JSON.stringify({ v: 1, rate: RATE, channels: 1, transport: "built-in", held_bytes: heldSamples * 2 }) + "\n");
          } else { this.messages.push(message.cmd); this.onMessage(message.cmd); }
        }
      });
    });
    this.server.listen(path);
    servers.push(this);
  }
  get source() { return { path: this.path, token: this.token }; }
  play(from: number, samples: number) { this.connection!.write(frame("A", sound(from, samples))); }
  end(reason: string) { this.connection!.write(frame("E", { reason })); }
  close() { this.connection?.destroy(); this.server.close(); }
}

async function until(predicate: () => boolean, label: string, limitMs = 8_000) {
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) { if (predicate()) return; await Bun.sleep(5); }
  throw new Error(`did not reach: ${label}`);
}
function archived(since: number): { pcm: Buffer; metadata: any }[] {
  const found: { pcm: Buffer; metadata: any }[] = [];
  const walk = (dir: string) => {
    let entries: string[] = [];
    try { entries = readdirSync(dir); } catch { return; }
    for (const name of entries) {
      const path = join(dir, name);
      const stat = statSync(path);
      if (stat.isDirectory()) walk(path);
      else if (name === "audio.wav" && stat.mtimeMs >= since) found.push({
        pcm: readFileSync(path).subarray(44), metadata: JSON.parse(readFileSync(join(dir, "metadata.json"), "utf8")) });
    }
  };
  walk(process.env.QA_VOICE_RECORDINGS_DIR!);
  return found;
}

const servers: FakeVoiceBar[] = [];
const spies: Array<{ mockRestore(): void }> = [];
let socketNumber = 0;
const nextSocket = () => testSocket(`r${++socketNumber}.sock`);
afterEach(async () => {
  for (const server of servers.splice(0)) server.close();
  await until(() => recordingJobsSnapshot().recording_jobs.length === 0, "jobs settled", 12_000).catch(() => {});
  for (const spy of spies.splice(0).reverse()) spy.mockRestore();
  rmSync(MIC_DISABLED_FILE, { force: true });
  clearStopSignal(); clearCancelSignal();
  expect(recordingJobsSnapshot().recording_jobs).toEqual([]);
  setRecordingState("idle");
});

function harness() {
  const events: SocketEvent[] = [];
  const lifecycle: { event: string; fields: Record<string, unknown> }[] = [];
  const write = trace.captureLifecycle;
  spies.push(spyOn(trace, "captureLifecycle").mockImplementation((event, fields) => { lifecycle.push({ event, fields }); write(event, fields); }));
  spies.push(spyOn(socketClient, "broadcast").mockImplementation(event => { events.push(event); }));
  spies.push(spyOn(stt, "getBackend").mockResolvedValue({ name: "synthetic", isAvailable: async () => true,
    transcribe: async () => ({ text: "", backend: "synthetic", durationMs: 0 }) }));
  return { events, lifecycle, since: Date.now() - 1, take: randomUUID(),
    recorders: () => lifecycle.filter(row => row.event === "spawn").map(row => row.fields.recorder) };
}
/** Through the wire format, as VoiceBar sends it. */
async function send(command: Record<string, unknown>) {
  const parsed = parseCommand(JSON.stringify({ id: randomUUID(), ...command }));
  expect(parsed).not.toBeNull();
  return await handleSocketCommand(parsed!) as { outcome?: string } | undefined;
}
const record = (take: string, bar: FakeVoiceBar) => send({ cmd: "record", take_id: take, press_to_talk: true, recorder: bar.source });
const settled = () => until(() => recordingJobsSnapshot().recording_jobs.length === 0, "take settled", 12_000);
const captureID = (events: SocketEvent[]) => (events.find(e => e.type === "state" && (e as any).capture_id !== undefined) as any)?.capture_id;

describe("VoiceBar's own recorder", () => {
  it("a sound from the first 150 ms after the key press is in the archived recording", async () => {
    const run = harness();
    const bar = new FakeVoiceBar(nextSocket(), RATE); // One second was already recorded when the daemon came.
    bar.onMessage = (command) => { if (command === "stop") { bar.play(RATE, 4000); bar.end("stopped"); } };
    expect(await record(run.take, bar)).toMatchObject({ outcome: "accept" });
    // Today's daemon never connects; it records its own silence instead, and the check below then names the marker.
    await until(() => bar.connection !== null, "daemon connected", 1500).catch(() => {});
    if (bar.connection) bar.play(0, RATE); else await until(() => captureID(run.events) !== undefined, "sox take open");
    expect(await send({ cmd: "stop", take_id: run.take, physical_press: true })).toMatchObject({ outcome: "accept" });
    await settled();
    const [take] = archived(run.since);
    const marker = sound(0, (RATE * 150) / 1000);
    expect(take.pcm.subarray(0, marker.length).equals(marker)).toBe(true);
    expect(take.pcm.equals(sound(0, RATE + 4000))).toBe(true);
    expect(run.recorders()).toEqual(["voicebar"]);
  });

  it("a stop that overtakes the sound still keeps every byte", async () => {
    const run = harness();
    const bar = new FakeVoiceBar(nextSocket());
    bar.onMessage = (command) => {
      if (command !== "stop") return;
      // The daemon is far behind: three seconds of sound arrive long after the usual 250 ms tail.
      let sent = 0;
      const timer = setInterval(() => {
        bar.play(sent, 8000); sent += 8000;
        if (sent === 48_000) { clearInterval(timer); bar.end("stopped"); }
      }, 150);
    };
    await record(run.take, bar);
    await send({ cmd: "stop", take_id: run.take }); // Same tick: the daemon was stalled for the whole press.
    await settled();
    expect(archived(run.since)[0].pcm.equals(sound(0, 48_000))).toBe(true);
  });

  it("the end of the sound waits for the stop command and its flags, and is not reported as a lost microphone", async () => {
    const run = harness();
    const bar = new FakeVoiceBar(nextSocket());
    await record(run.take, bar);
    await until(() => bar.connection !== null, "daemon connected");
    bar.play(0, RATE); bar.end("stopped");
    await Bun.sleep(400);
    expect(recordingJobsSnapshot().mic_take_id).toBe(run.take);
    await send({ cmd: "stop", take_id: run.take, physical_press: true });
    await settled();
    expect(archived(run.since)[0].pcm.equals(sound(0, RATE))).toBe(true);
    expect(run.events.some(event => event.type === "mic_disconnected")).toBe(false);
    expect(run.lifecycle.find(row => row.event === "finish")!.fields).toMatchObject({ stop_reason: "stop-signal", physical_press: true });
  });

  it("a lost stop command ends the take after five seconds, with the sound", async () => {
    const run = harness();
    const bar = new FakeVoiceBar(nextSocket());
    await record(run.take, bar);
    await until(() => bar.connection !== null, "daemon connected");
    bar.play(0, RATE); bar.end("stopped");
    await settled();
    expect(archived(run.since)[0].pcm.equals(sound(0, RATE))).toBe(true);
  }, 20_000);

  for (const [name, lose] of [
    ["VoiceBar crashes", (bar: FakeVoiceBar) => bar.connection!.destroy()],
    ["the microphone disappears", (bar: FakeVoiceBar) => bar.end("device-lost")],
  ] as const) {
    it(`${name}: the take ends by itself and keeps what was said`, async () => {
      const run = harness();
      const bar = new FakeVoiceBar(nextSocket());
      await record(run.take, bar);
      await until(() => bar.connection !== null, "daemon connected");
      bar.play(0, RATE);
      await until(() => run.lifecycle.some(row => row.event === "first-pcm"), "sound arrived");
      await Bun.sleep(100);
      lose(bar);
      await settled();
      expect(archived(run.since)[0].pcm.equals(sound(0, RATE))).toBe(true);
      expect(run.lifecycle.find(row => row.event === "finish")!.fields.stop_reason).toBe("recorder-eof");
    });
  }

  it("a cancelled take is archived with everything VoiceBar held, then the recorder is let go", async () => {
    const run = harness();
    const bar = new FakeVoiceBar(nextSocket());
    bar.onMessage = (command) => { if (command === "stop") setTimeout(() => { bar.play(0, RATE); bar.end("stopped"); }, 600); };
    await record(run.take, bar);
    await until(() => captureID(run.events) !== undefined, "capture state");
    await send({ cmd: "cancel", take_id: run.take });
    await settled();
    expect(archived(run.since)[0].pcm.equals(sound(0, RATE))).toBe(true);
  });

  it("Pause cuts where he clicked although the daemon had not read that far", async () => {
    const run = harness();
    const bar = new FakeVoiceBar(nextSocket());
    bar.onMessage = (command) => { if (command === "stop") bar.end("stopped"); };
    await record(run.take, bar);
    await until(() => captureID(run.events) !== undefined, "capture state");
    const pause = (paused: boolean, samples: number) => send({ cmd: "set_recording_pause", paused,
      capture_id: captureID(run.events), recorder_samples: samples });
    // He clicked Pause at sample 20480 and Resume at 40960; the daemon hears both before any sound.
    expect(await pause(true, 20_480)).toMatchObject({ outcome: "accept" });
    expect(await pause(false, 40_960)).toMatchObject({ outcome: "accept" });
    for (let from = 0; from < 51_200; from += 5120) bar.play(from, 5120);
    await send({ cmd: "stop", take_id: run.take });
    await settled();
    const [take] = archived(run.since);
    // 20480 samples plus the 200 ms click tail (3200), rounded up to whole 512-sample chunks.
    const kept = 20_480 + 3584;
    expect(take.pcm.equals(Buffer.concat([sound(0, kept), sound(40_960, 51_200 - 40_960)]))).toBe(true);
    expect(take.metadata.paused_spans).toMatchObject([{ audio_offset_ms: kept / 16, dropped_ms: (40_960 - kept) / 16 }]);
  });

  for (const [name, open] of [
    ["nothing listens", () => ({ source: { path: nextSocket(), token: "t" } })],
    ["the token is not known", () => { const bar = new FakeVoiceBar(nextSocket()); return { source: { ...bar.source, token: "other" } }; }],
    ["VoiceBar never answers", () => new FakeVoiceBar(nextSocket(), 0, false)],
  ] as const) {
    it(`${name}: sox records the take, as before`, async () => {
      const run = harness();
      await record(run.take, open() as FakeVoiceBar);
      await until(() => run.lifecycle.some(row => row.event === "first-pcm"), "sox sound");
      await send({ cmd: "stop", take_id: run.take });
      await settled();
      expect(run.recorders()).toEqual(["sox"]);
      expect(archived(run.since)[0].pcm.length).toBeGreaterThan(0);
    });
  }

  it("a disabled microphone never asks VoiceBar for sound", async () => {
    const run = harness();
    const bar = new FakeVoiceBar(nextSocket());
    writeFileSync(MIC_DISABLED_FILE, "test");
    expect(await record(run.take, bar)).toMatchObject({ outcome: "reject" });
    await Bun.sleep(100);
    expect(bar.connection).toBeNull();
  });

  it("writes one press-to-ready line per take, with VoiceBar's stages", async () => {
    const run = harness();
    const bar = new FakeVoiceBar(nextSocket());
    bar.onMessage = (command) => { if (command === "stop") bar.end("stopped"); };
    await record(run.take, bar);
    await until(() => bar.connection !== null, "daemon connected");
    bar.connection!.write(frame("R", { from: "key", transport: "built-in", first_sample_ms: 41.2, fetched_ms: 190 }));
    bar.play(0, 2048);
    await send({ cmd: "stop", take_id: run.take });
    await settled();
    expect(run.lifecycle.filter(row => row.event === "press-to-ready").map(row => row.fields)).toEqual([
      { take_id: run.take, from: "key", transport: "built-in", first_sample_ms: 41.2, fetched_ms: 190 }]);
  });

  it("sound split anywhere on the wire arrives whole", async () => {
    const run = harness();
    const bar = new FakeVoiceBar(nextSocket());
    await record(run.take, bar);
    await until(() => bar.connection !== null, "daemon connected");
    const wire = Buffer.concat([frame("A", sound(0, 3000)), frame("A", sound(3000, 5000)), frame("E", { reason: "stopped" })]);
    for (let at = 0; at < wire.length; at += 1777) { bar.connection!.write(wire.subarray(at, at + 1777)); await Bun.sleep(1); }
    await send({ cmd: "stop", take_id: run.take });
    await settled();
    expect(archived(run.since)[0].pcm.equals(sound(0, 8000))).toBe(true);
  });
});

it("record and Pause carry VoiceBar's recorder fields; unusable ones are left out, never the command", () => {
  const good = { path: "/state/rec-1.sock", token: "abc" };
  const recorder = (value: unknown, extra: object = { press_to_talk: true }) =>
    (parseCommand(JSON.stringify({ cmd: "record", take_id: "t", ...extra, recorder: value })) as any);
  expect(recorder(good).recorder).toEqual(good);
  expect(recorder(good, {}).recorder).toBeUndefined();
  for (const bad of [null, "x", {}, { path: "relative", token: "a" }, { path: "/" + "x".repeat(103), token: "a" }, { path: "/a", token: "" }]) {
    expect(recorder(bad).cmd).toBe("record");
    expect(recorder(bad).recorder).toBeUndefined();
  }
  const pause = (samples: unknown) => parseCommand(JSON.stringify({ cmd: "set_recording_pause", paused: true, recorder_samples: samples })) as any;
  expect(pause(480).recorder_samples).toBe(480);
  expect(pause(-1).recorder_samples).toBeUndefined();
});
