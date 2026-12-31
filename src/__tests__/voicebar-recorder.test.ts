// w99: VoiceBar's own recorder starts at the key press and the daemon reads the take from it.
// Real socket handler, capture and archive code. VoiceBar's side is a socket fixture; nothing opens a microphone.
import { afterEach, expect, it, spyOn } from "bun:test";
import { describeMicTouching as describe } from "./setup/live-host-guard";
import { testSocket } from "./setup/test-tmp";
import { RecordingWindows } from "../recording-windows";
import * as recognizerWake from "../recognizer-wake";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import * as stt from "../stt";
import * as vad from "../vad";
import { createWavBuffer, lateSoundRetry } from "../input";
import { STOP_POLL_MS } from "../physical-stop-input";
import { openVoiceBarRecorder } from "../voicebar-recorder";
import * as socketClient from "../socket-client";
import * as trace from "../capture-lifecycle";
import * as controlLayer from "../control-layer-journal";
import { MIC_DISABLED_FILE, retainedRecordingFilePath } from "../paths";
import { handleSocketCommand } from "../socket-handlers";
import { parseCommand } from "../socket-protocol";
import { setRecordingState } from "../recording-state";
import { recordingJobsSnapshot } from "../recording-jobs";
import { speechAroundTheRelease } from "./made-up-sound";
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
  hello: Record<string, unknown> = {};
  connection: Socket | null = null;
  // Connected with the right token; no header sent yet.
  waiting: Socket | null = null;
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
            if (message.token !== this.token) { socket.destroy(); return; }
            this.waiting = socket;
            this.hello = message;
            if (!this.answers) continue;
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
  end(reason: string, after: { tail_ms?: unknown; spoke_on?: boolean | null } = {}) { this.connection!.write(frame("E", { reason, ...after })); }
  // The header, sent late: this bar was built with `answers = false`.
  answer(heldSamples = 0) {
    this.waiting!.write(JSON.stringify({ v: 1, rate: RATE, channels: 1, transport: "bluetooth", held_bytes: heldSamples * 2 }) + "\n");
    this.connection = this.waiting;
  }
  close() { this.waiting?.destroy(); this.connection?.destroy(); this.server.close(); }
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
  const heard: Buffer[] = []; // What the recognizer got.
  const write = trace.captureLifecycle;
  spies.push(spyOn(trace, "captureLifecycle").mockImplementation((event, fields) => { lifecycle.push({ event, fields }); write(event, fields); }));
  spies.push(spyOn(socketClient, "broadcast").mockImplementation(event => { events.push(event); }));
  spies.push(spyOn(stt, "getBackend").mockResolvedValue({ name: "synthetic", isAvailable: async () => true,
    transcribe: async (path: string) => { heard.push(readFileSync(path).subarray(44)); return { text: "", backend: "synthetic", durationMs: 0 }; } }));
  return { events, lifecycle, heard, since: Date.now() - 1, take: randomUUID(),
    recorders: () => lifecycle.filter(row => row.event === "spawn").map(row => row.fields.recorder) };
}
/** Through the wire format, as VoiceBar sends it. */
async function send(command: Record<string, unknown>) {
  const parsed = parseCommand(JSON.stringify({ id: randomUUID(), ...command }));
  expect(parsed).not.toBeNull();
  return await handleSocketCommand(parsed!) as { outcome?: string } | undefined;
}
const record = (take: string, bar: FakeVoiceBar) => send({ cmd: "record", take_id: take, press_to_talk: true, recorder: bar.source });
// Made-up sound is no speech to Silero, which would keep it from the recognizer.
const soundsLikeSpeech = () => spies.push(spyOn(vad, "processVADChunk").mockResolvedValue(0.9));
const finished = (run: ReturnType<typeof harness>, take: string) =>
  run.lifecycle.find(row => row.event === "finish" && row.fields.take_id === take);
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

  async function reachSilenceLimit() {
    const run = harness();
    const bar = new FakeVoiceBar(nextSocket());
    const real = globalThis.setTimeout;
    let expire: (() => void) | undefined;
    spies.push(spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms: number, ...args: unknown[]) => {
      if (ms === 600_000 && fn.name === "onTimeout") expire = fn;
      return real(fn, ms, ...args);
    }) as typeof setTimeout));
    const classify = spyOn(vad, "processVADChunk").mockResolvedValue(0);
    spies.push(classify);
    await record(run.take, bar);
    await until(() => bar.connection !== null && !!expire, "silence timer");
    bar.play(0, 512);
    await until(() => classify.mock.calls.length > 0, "first sound classified");
    const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 600_001);
    try { expire!(); } finally { clock.mockRestore(); }
    await until(() => bar.messages.length > 0, "recorder command");
    expect(bar.messages).toEqual(["stop"]);
    expect(finished(run, run.take)).toBeUndefined();
    return { run, bar, classify };
  }

  it("the silence deadline drains VoiceBar's held samples into the same take", async () => {
    const { run, bar, classify } = await reachSilenceLimit();
    bar.play(512, 7001);
    bar.end("stopped");
    await settled();
    expect(run.lifecycle.filter(row => row.event === "finish").map(row => row.fields.silence_timeout)).toEqual([true]);
    expect(archived(run.since).map(file => file.pcm)).toEqual([sound(0, 7513)]);
    expect(classify.mock.calls).toHaveLength(15); // Includes the short final block.
    expect(run.heard).toEqual([]);
  });

  for (const mode of ["immediate", "delayed", "quiet", "failed", "stop", "cancel"] as const) {
    it(`silence limit with held sound and ${mode} END`, async () => {
      const { run, bar, classify } = await reachSilenceLimit();
      const gate = Promise.withResolvers<void>();
      classify.mockImplementation(async () => {
        if (mode === "stop" || mode === "cancel") await gate.promise;
        await Bun.sleep(5);
        if (mode === "failed") throw new Error("synthetic VAD failure");
        return mode === "quiet" ? 0 : 0.9;
      });
      bar.play(512, 7168);
      if (mode === "delayed") await Bun.sleep(400);
      bar.end("stopped");
      if (mode === "stop" || mode === "cancel") {
        try {
          await until(() => classify.mock.calls.length > 1 || !!finished(run, run.take), "held sound");
          expect(finished(run, run.take)).toBeUndefined();
          await send({ cmd: mode, take_id: run.take });
          await until(() => !!finished(run, run.take), "finish before VAD returns", 1000);
        } finally { gate.resolve(); }
      }
      await settled();
      expect(run.lifecycle.filter(row => row.event === "finish")).toHaveLength(1);
      expect(archived(run.since).map(file => file.pcm)).toEqual([sound(0, 7680)]);
      if (mode === "quiet") expect(classify.mock.calls).toHaveLength(15);
      expect(run.heard.map(bytes => bytes.length)).toEqual(mode === "quiet" || mode === "cancel" ? [] : [15360]);
      if (run.heard.length) expect(run.heard[0]).toEqual(sound(0, 7680));
    });
  }

  it("silence limit keeps the received samples once on a closed connection", async () => {
    const { run, bar, classify } = await reachSilenceLimit();
    classify.mockResolvedValue(0.9);
    bar.play(512, 7168);
    bar.connection!.end();
    await settled();
    expect(run.lifecycle.filter(row => row.event === "finish")).toHaveLength(1);
    expect(archived(run.since).map(file => file.pcm)).toEqual([sound(0, 7680)]);
    expect(run.heard).toEqual([sound(0, 7680)]);
  });

  it("silence limit keeps the full decode if classification exceeds the drain limit", async () => {
    const { run, bar, classify } = await reachSilenceLimit();
    const gate = Promise.withResolvers<number>();
    classify.mockImplementation(() => gate.promise);
    bar.play(512, 7168);
    bar.end("stopped");
    try {
      await until(() => classify.mock.calls.length > 1, "pending classification");
      await until(() => !!finished(run, run.take), "bounded finish", 6500);
    } finally { gate.resolve(0); }
    await settled();
    expect(run.heard).toEqual([sound(0, 7680)]);
  }, 9000);

  it("ordinary Stop finishes at END while Silero is still busy", async () => {
    const run = harness(), bar = new FakeVoiceBar(nextSocket());
    const gate = Promise.withResolvers<number>();
    const classify = spyOn(vad, "processVADChunk").mockImplementationOnce(() => gate.promise).mockResolvedValue(0.9);
    spies.push(classify);
    await record(run.take, bar);
    await until(() => !!bar.connection, "connected");
    bar.play(0, RATE);
    try {
      await until(() => classify.mock.calls.length > 0, "busy VAD");
      await send({ cmd: "stop", take_id: run.take });
      await until(() => bar.messages.includes("stop"), "stop");
      bar.end("stopped");
      await until(() => !!finished(run, run.take), "finish before VAD returns", 1000);
    } finally { gate.resolve(0.9); }
    await settled();
    expect(run.lifecycle.filter(row => row.event === "finish")).toHaveLength(1);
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

  // w146: VoiceBar decides how long the microphone stays open after the release; the daemon adds no wait of its own.
  it("the take ends at VoiceBar's end signal, not after a wait of the daemon's own", async () => {
    const run = harness();
    const waits: number[] = [];
    for (let round = 0; round < 3; round++) { // The best of three, so a busy Mac does not decide.
      const take = randomUUID();
      const bar = new FakeVoiceBar(nextSocket());
      bar.onMessage = (command) => { if (command === "stop") setTimeout(() => bar.end("stopped", { tail_ms: 40 }), 40); };
      await record(take, bar);
      await until(() => bar.connection !== null, "daemon connected");
      bar.play(0, RATE);
      const stopped = performance.now();
      await send({ cmd: "stop", take_id: take });
      await until(() => finished(run, take) !== undefined, "finished");
      waits.push(performance.now() - stopped);
      await settled();
    }
    expect(Math.min(...waits)).toBeLessThan(150);
    expect(archived(run.since).map(take => take.pcm.equals(sound(0, RATE)))).toEqual([true, true, true]);
  });

  it("a longer wait of VoiceBar's is waited for: he was still speaking", async () => {
    const run = harness();
    soundsLikeSpeech();
    const bar = new FakeVoiceBar(nextSocket());
    bar.onMessage = (command) => { if (command === "stop") setTimeout(() => { bar.play(RATE, 9600); bar.end("stopped", { tail_ms: 600, spoke_on: true }); }, 600); };
    await record(run.take, bar);
    await until(() => bar.connection !== null, "daemon connected");
    bar.play(0, RATE);
    await send({ cmd: "stop", take_id: run.take, physical_press: true });
    await settled();
    const complete = sound(0, RATE + 9600);
    expect(archived(run.since)[0].pcm.equals(complete)).toBe(true);
    expect(run.heard).toHaveLength(1);
    expect(run.heard[0]!.equals(complete)).toBe(true);
  });

  it("an end signal that comes before the stop command ends the take as soon as the command is there", async () => {
    const run = harness();
    const waits: number[] = [];
    for (let round = 0; round < 5; round++) {
      const take = randomUUID();
      const bar = new FakeVoiceBar(nextSocket());
      await record(take, bar);
      await until(() => bar.connection !== null, "daemon connected");
      bar.play(0, RATE); bar.end("stopped", { tail_ms: 40 });
      await Bun.sleep(120);
      expect(finished(run, take)).toBeUndefined();
      const stopped = performance.now();
      await send({ cmd: "stop", take_id: take, physical_press: true });
      await until(() => finished(run, take) !== undefined, "finished");
      waits.push(performance.now() - stopped);
      expect(finished(run, take)!.fields).toMatchObject({ stop_reason: "stop-signal", physical_press: true });
      await settled();
    }
    expect(Math.min(...waits)).toBeLessThan(150);
  }, 10_000);

  // The daemon looks for a stop at an interval. Here a look happens only when the test asks for one, so no clock decides.
  const looksByHand = (...held: number[]) => {
    const looks: { ms: number; look: () => void }[] = [];
    const real = globalThis.setInterval;
    spies.push(spyOn(globalThis, "setInterval").mockImplementation(((look: () => void, ms: number) => {
      if (!held.includes(ms)) return real(look, ms);
      looks.push({ ms, look });
      return real(() => {}, 1_000_000);
    }) as typeof setInterval));
    return looks;
  };

  it("VoiceBar's end signal ends the take by itself, without the next look for a stop", async () => {
    const looks = looksByHand(STOP_POLL_MS);
    const run = harness();
    const bar = new FakeVoiceBar(nextSocket());
    bar.onMessage = (command) => { if (command === "stop") bar.end("stopped", { tail_ms: 80 }); };
    await record(run.take, bar);
    await until(() => bar.connection !== null && looks.length > 0, "recording");
    bar.play(0, 200); // Less than one chunk: the sound loop, which looks after every chunk, has nothing to do.
    await until(() => run.lifecycle.some(row => row.event === "first-pcm"), "sound arrived");
    await send({ cmd: "stop", take_id: run.take });
    looks.at(-1)!.look();
    await until(() => finished(run, run.take) !== undefined, "finished without another look", 3000);
    await settled();
    expect(archived(run.since)[0].pcm.equals(sound(0, 200))).toBe(true);
  });

  it("with VoiceBar's end already here, the look that finds the stop ends the take", async () => {
    const looks = looksByHand(STOP_POLL_MS, 5);
    const run = harness();
    const log = spyOn(console, "error");
    spies.push(log);
    const bar = new FakeVoiceBar(nextSocket());
    await record(run.take, bar);
    await until(() => bar.connection !== null, "daemon connected");
    bar.play(0, 200); bar.end("stopped", { tail_ms: 80 });
    await until(() => looks.some(({ ms }) => ms === 5), "the end was read");
    expect(finished(run, run.take)).toBeUndefined();
    await send({ cmd: "stop", take_id: run.take });
    looks.at(-1)!.look();
    await until(() => finished(run, run.take) !== undefined, "finished without another look", 3000);
    await settled();
    expect(archived(run.since)[0].pcm.equals(sound(0, 200))).toBe(true);
    const marker = ` take_id=${run.take} stage_timings_ms=`;
    const timings = () => log.mock.calls.map(([line]) => String(line)).filter(line => line.includes(marker));
    await until(() => timings().length > 0, "timing for the stopped take");
    expect(timings()).toHaveLength(1);
    expect(JSON.parse(timings()[0]!.split(marker)[1]!).stop_seen_to_capture_end).toBeGreaterThanOrEqual(0);
  });

  // A final "t": 20 ms of noise after a closure, 200 ms before the end of the take. The key made no sound.
  for (const [name, after, click, removedMs] of [
    ["a short wait: the sound 200 ms before the end is his", { tail_ms: 80, spoke_on: false }, 200, 0],
    ["the length after the release is not known", {}, 200, 0],
    ["he spoke on after the release", { tail_ms: 250, spoke_on: true }, 200, 0],
    ["the wait ran out before it was quiet", { tail_ms: 250, spoke_on: null }, 250, 0],
    ["a short wait that ended in quiet: the key's click at the release goes", { tail_ms: 80, spoke_on: false }, 80, 85],
    ["the full wait that ended in quiet: the key's click goes", { tail_ms: 250, spoke_on: false }, 250, 255],
  ] as const) {
    it(`the click cut follows the real wait (${name})`, async () => {
      const run = harness();
      const events = spyOn(controlLayer, "appendControlLayerEvent");
      spies.push(events);
      soundsLikeSpeech();
      const bar = new FakeVoiceBar(nextSocket());
      const pcm = Buffer.alloc(RATE * 2 * 2);
      for (let i = 0; i < RATE * 2; i++) {
        const age = i - (2000 - click) * 16;
        const voice = i < RATE * 1.6 ? Math.sin(i * Math.PI / 40) * 1500 : 10;
        pcm.writeInt16LE(Math.trunc(voice + (age >= 0 && age < 320 ? (i % 2 ? -1 : 1) * 9000 * Math.exp(-age / 55) : 0)), i * 2);
      }
      bar.onMessage = (command) => { if (command === "stop") bar.end("stopped", after); };
      await record(run.take, bar);
      await until(() => bar.connection !== null, "daemon connected");
      bar.connection!.write(frame("A", pcm));
      await until(() => run.lifecycle.some(row => row.event === "first-pcm"), "sound arrived");
      await send({ cmd: "stop", take_id: run.take, physical_press: true });
      await settled();
      const cut = events.mock.calls.find(([event]) => event === "capture.physical_stop_input")![1] as any;
      expect(cut.removed_frames / 16).toBe(removedMs);
      expect(archived(run.since)[0].pcm.equals(pcm)).toBe(true);
      expect(run.heard[0]!.equals(pcm.subarray(0, pcm.length - removedMs * 32))).toBe(true);
    });
  }

  // w175: with the search limited to the time around the release, 255 ms of his words were cut from the recognizer's copy.
  for (const [hum, tail_ms] of [[true, 250], [false, 240]] as const) {
    it(`a sound just before the release keeps the recognizer's copy whole (his voice after it: ${hum})`, async () => {
      const run = harness();
      soundsLikeSpeech();
      const bar = new FakeVoiceBar(nextSocket());
      const pcm = speechAroundTheRelease(hum);
      bar.onMessage = (command) => { if (command === "stop") bar.end("stopped", { tail_ms, spoke_on: false }); };
      await record(run.take, bar);
      await until(() => bar.connection !== null, "daemon connected");
      bar.connection!.write(frame("A", pcm));
      await until(() => run.lifecycle.some(row => row.event === "first-pcm"), "sound arrived");
      await send({ cmd: "stop", take_id: run.take, physical_press: true });
      await settled();
      expect(run.heard.map(heard => heard.length)).toEqual([pcm.length]);
      expect(run.heard[0]!.equals(pcm)).toBe(true);
      expect(archived(run.since)[0].pcm.equals(pcm)).toBe(true);
    });
  }

  it("tells VoiceBar that it knows a wait that is not 250 ms", async () => {
    const run = harness();
    const bar = new FakeVoiceBar(nextSocket());
    bar.onMessage = (command) => { if (command === "stop") bar.end("stopped"); };
    await record(run.take, bar);
    await until(() => bar.connection !== null, "daemon connected");
    expect(bar.hello).toEqual({ token: bar.token, reads_tail: true });
    bar.play(0, RATE);
    await send({ cmd: "stop", take_id: run.take });
    await settled();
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

  for (const [name, end, message] of [
    ["he stops it", "stopped", "no sound arrived yet. Try again."],
    ["VoiceBar gives up on a microphone it cannot use", "no-usable-sound", "the microphone gave no sound. Check the microphone."],
    ["the microphone disappears", "device-lost", "the microphone gave no sound. Check the microphone."],
    ["he cancels it", "stopped", null], ["he paused all of it", "stopped", null],
  ] as const) {
    it(`a take without any sound says so (${name})`, async () => {
      const run = harness();
      const bar = new FakeVoiceBar(nextSocket());
      bar.onMessage = (command) => { if (command === "stop") bar.end(end); };
      await record(run.take, bar);
      await until(() => captureID(run.events) !== undefined, "capture state");
      if (name === "he paused all of it") {
        await send({ cmd: "set_recording_pause", paused: true, capture_id: captureID(run.events), recorder_samples: 0 });
        bar.play(0, RATE);
        await until(() => run.lifecycle.some(row => row.event === "first-pcm"), "sound arrived");
      }
      if (end === "stopped") await send({ cmd: name === "he cancels it" ? "cancel" : "stop", take_id: run.take });
      else bar.end(end);
      await settled();
      expect(run.events.filter(event => event.type === "error").map(event => (event as any).message)).toEqual(
        message ? [`Recording failed: ${message}`] : []);
      expect(run.recorders()).toEqual(["voicebar"]);
      expect(recordingJobsSnapshot().mic_take_id).toBeNull();
    });
  }

  it("a take whose sound has not come five seconds after Stop says so, and what still comes is kept", async () => {
    const run = harness();
    const bar = new FakeVoiceBar(nextSocket());
    await record(run.take, bar);
    await until(() => captureID(run.events) !== undefined, "capture state");
    await send({ cmd: "stop", take_id: run.take });
    await until(() => run.events.some(event => event.type === "error"), "he is told", 8_000);
    expect(run.events.filter(event => event.type === "error").map(event => (event as any).message))
      .toEqual(["Recording failed: the microphone did not answer in time. Try again."]);
    bar.play(0, RATE);
    bar.end("stopped");
    await settled();
    await until(() => archived(run.since).some(row => row.pcm.equals(sound(0, RATE))), "the late sound is archived");
    expect(bar.messages).not.toContain("close");
  }, 20_000);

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
  ] as const) {
    it(`${name}: the start fails with its reason, and no second recorder opens`, async () => {
      const run = harness();
      void Promise.resolve(record(run.take, open() as FakeVoiceBar)).catch(() => {});
      await until(() => run.events.some(event => event.type === "error") || run.recorders().length > 0, "the start is over");
      expect(run.recorders()).toEqual([]);
      await settled();
      expect(run.events.filter(event => event.type === "error").map(event => (event as any).message)).toEqual([
        name === "nothing listens" ? "Recording failed: VoiceBar did not send it. Check History, then try again." : "Recording failed: VoiceBar no longer has it. Check History, then try again."]);
      expect(recordingJobsSnapshot().mic_take_id).toBeNull();
    });
  }

  it("without an offer from VoiceBar sox records, as before", async () => {
    const run = harness();
    await send({ cmd: "record", take_id: run.take, press_to_talk: true });
    await until(() => run.lifecycle.some(row => row.event === "first-pcm"), "sox sound");
    await send({ cmd: "stop", take_id: run.take });
    await settled();
    expect(run.recorders()).toEqual(["sox"]);
  });

  it("a microphone that opens after three seconds costs nothing: no sox, and the whole take", async () => {
    const run = harness();
    const bar = new FakeVoiceBar(nextSocket(), 0, false);
    bar.onMessage = (command) => { if (command === "stop") bar.end("stopped"); };
    void record(run.take, bar);
    await until(() => bar.waiting !== null, "daemon connected");
    await Bun.sleep(3000);
    expect(run.recorders()).toEqual([]);
    bar.answer(RATE);
    bar.play(0, RATE);
    await send({ cmd: "stop", take_id: run.take });
    await settled();
    expect(run.recorders()).toEqual(["voicebar"]);
    expect(archived(run.since)[0].pcm.equals(sound(0, RATE))).toBe(true);
  }, 20_000);

  it("VoiceBar never answers: no second microphone, it is told to stop, and a take that still comes is kept", async () => {
    const run = harness();
    const bar = new FakeVoiceBar(nextSocket(), 0, false);
    void Promise.resolve(record(run.take, bar)).catch(() => {});
    // An earlier take's recovery file is still there. It is not this take's sound.
    writeFileSync(retainedRecordingFilePath(), createWavBuffer(new Uint8Array(sound(7, RATE))));
    await until(() => bar.messages.includes("stop"), "told to stop", 12_000);
    const toldToStop = Date.now();
    const shown = () => run.events.filter(event => event.type === "error").map(event => (event as any).message);
    await until(() => shown().length > 0, "the failure is shown", 12_000);
    expect(Date.now() - toldToStop).toBeLessThan(1500);
    expect(run.recorders()).toEqual([]);
    // The microphone may still be open there, so nothing else may open one.
    expect(await send({ cmd: "record", take_id: randomUUID(), press_to_talk: true })).toMatchObject({ outcome: "reject" });
    expect(shown()).toEqual(["Recording failed: the microphone did not answer in time. Try again."]);
    expect(recordingJobsSnapshot().capture_error).toBe("Recording failed: the microphone did not answer in time. Try again. Recorder exit unconfirmed.");
    bar.answer(RATE);
    bar.play(0, RATE);
    bar.end("stopped");
    await until(() => archived(run.since).some(take => take.pcm.equals(sound(0, RATE))), "the late take is archived");
    await settled();
  }, 40_000);

  // Archive timestamps can overlap between cases. Give each late take distinct PCM.
  for (const [name, from, late] of [
    ["the rest of a take after the wait", 1, async (run: ReturnType<typeof harness>, bar: FakeVoiceBar) => {
      await record(run.take, bar);
      await until(() => bar.connection !== null, "daemon connected");
      bar.play(RATE, RATE);
      await send({ cmd: "stop", take_id: run.take });
      await until(() => run.lifecycle.some(row => row.event === "finish"), "gave up waiting", 10_000);
      await until(() => archived(run.since).length === 1, "the first part is archived");
    }],
    ["a whole take whose header came too late", 2, async (run: ReturnType<typeof harness>, bar: FakeVoiceBar) => {
      void Promise.resolve(record(run.take, bar)).catch(() => {});
      await until(() => bar.messages.includes("stop"), "told to stop", 12_000);
      await until(() => run.events.some(event => event.type === "error"), "the failure is shown", 12_000);
      bar.answer();
    }],
  ] as const) {
    it(`${name}: a failed archive write leaves it in a file, and the next daemon start archives it`, async () => {
      const run = harness();
      const { archiveKeptTakes } = await import("../kept-takes");
      const folder = join(process.env.VOICELAYER_STATE_DIR!, "kept-takes");
      const files = () => { try { return readdirSync(folder); } catch { return []; } };
      const before = files();
      const kept = () => files().filter(file => !before.includes(file));
      const bar = new FakeVoiceBar(nextSocket(), 0, name.startsWith("the rest"));
      await late(run, bar);
      const recordings = process.env.QA_VOICE_RECORDINGS_DIR!;
      const blocked = join(process.env.VOICELAYER_STATE_DIR!, "not-a-folder");
      writeFileSync(blocked, "");
      process.env.QA_VOICE_RECORDINGS_DIR = blocked;
      try {
        bar.play(from, 7001); bar.end("stopped");
        await settled();
        await until(() => kept().length === 1 && kept()[0].endsWith(".wav"), "kept in a file", 2000);
      } finally { process.env.QA_VOICE_RECORDINGS_DIR = recordings; rmSync(blocked, { force: true }); }
      const file = join(folder, kept()[0]);
      expect(readFileSync(file).subarray(44).equals(sound(from, 7001))).toBe(true);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      const same = () => archived(run.since).filter(take => take.pcm.equals(sound(from, 7001)));
      expect(same()).toEqual([]);
      archiveKeptTakes();
      expect(same().map(take => take.metadata.transcription_status)).toEqual(["captured"]);
      expect(kept()).toEqual([]);
    }, 40_000);
  }

  for (const [name, archiveFailsToo] of [
    ["the archive still gets it", false],
    ["with the archive failing too, it stays in memory and is tried again until it is archived", true],
  ] as const) {
    it(`late sound whose file cannot be written: ${name}`, async () => {
      const run = harness();
      const state = process.env.VOICELAYER_STATE_DIR!, recordings = process.env.QA_VOICE_RECORDINGS_DIR!;
      const bar = new FakeVoiceBar(nextSocket());
      await record(run.take, bar);
      await until(() => bar.connection !== null, "daemon connected");
      bar.play(RATE, RATE);
      await send({ cmd: "stop", take_id: run.take });
      await until(() => run.lifecycle.some(row => row.event === "finish"), "gave up waiting", 10_000);
      await until(() => archived(run.since).length === 1, "the first part is archived");
      const same = () => archived(run.since).filter(take => take.pcm.equals(sound(0, 7001)));
      // A full disk refuses both writes. Here a file stands where each folder has to be.
      const folder = join(state, "kept-takes"), aside = join(state, "kept-takes-aside"), blocked = join(state, "not-a-folder");
      mkdirSync(folder, { recursive: true });
      renameSync(folder, aside);
      writeFileSync(folder, "");
      writeFileSync(blocked, "");
      const retryMs = lateSoundRetry.ms;
      lateSoundRetry.ms = 100;
      const said: string[] = [];
      const log = spyOn(console, "error").mockImplementation((...line) => { said.push(line.join(" ")); });
      const refused = () => said.filter(line => line.includes("could not be archived")).length;
      const cameAfter = Date.now();
      let refusedBy = Infinity;
      try {
        if (archiveFailsToo) process.env.QA_VOICE_RECORDINGS_DIR = blocked;
        bar.play(0, 7001); bar.end("stopped");
        await settled();
        if (archiveFailsToo) {
          await until(() => refused() >= 1, "both writes refused", 3000);
          refusedBy = Date.now();
          expect(same()).toEqual([]);
          await until(() => refused() >= 2, "tried again while the disk is still full", 3000);
          process.env.QA_VOICE_RECORDINGS_DIR = recordings;
        }
        await until(() => same().length === 1, "archived", 3000);
        const tries = refused();
        await Bun.sleep(350);
        expect([same().length, refused()]).toEqual([1, tries]); // Once, and then it is over.
        expect(same()[0].metadata.transcription_status).toBe("captured");
        // The time it came, not the time the disk had room again.
        const createdAt = Date.parse(same()[0].metadata.created_at);
        expect(createdAt).toBeGreaterThanOrEqual(cameAfter);
        expect(createdAt).toBeLessThanOrEqual(refusedBy);
      } finally {
        lateSoundRetry.ms = retryMs;
        log.mockRestore();
        process.env.QA_VOICE_RECORDINGS_DIR = recordings;
        rmSync(folder, { force: true });
        rmSync(blocked, { force: true });
        renameSync(aside, folder);
      }
    }, 30_000);
  }

  it("sound that trickles in for longer than five seconds after Stop belongs to the take", async () => {
    const run = harness();
    const bar = new FakeVoiceBar(nextSocket());
    let sent = 0;
    bar.onMessage = (command) => {
      if (command !== "stop") return;
      const timer = setInterval(() => {
        bar.play(sent, 8000); sent += 8000;
        if (sent === 56_000) { clearInterval(timer); bar.end("stopped"); }
      }, 1000);
    };
    await record(run.take, bar);
    await send({ cmd: "stop", take_id: run.take });
    await until(() => recordingJobsSnapshot().recording_jobs.length === 0, "take settled", 20_000);
    expect(archived(run.since).map(take => take.pcm.equals(sound(0, 56_000)))).toEqual([true]);
  }, 30_000);

  it("the rest of a take that comes after the wait is its own recording, and VoiceBar is never told to forget it", async () => {
    const run = harness();
    const bar = new FakeVoiceBar(nextSocket());
    await record(run.take, bar);
    await until(() => bar.connection !== null, "daemon connected");
    bar.play(0, RATE);
    await send({ cmd: "stop", take_id: run.take });
    await until(() => run.lifecycle.some(row => row.event === "finish"), "gave up waiting", 10_000);
    bar.play(RATE, 7001);
    bar.end("stopped");
    await until(() => archived(run.since).length === 2, "both parts archived");
    const parts = archived(run.since).map(take => take.pcm).sort((a, b) => b.length - a.length);
    expect(parts[0].equals(sound(0, RATE))).toBe(true);
    expect(parts[1].equals(sound(RATE, 7001))).toBe(true);
    expect(bar.messages).toEqual(["stop"]);
    await settled();
  }, 30_000);

  it("Resume inside a chunk keeps every sample after the click", async () => {
    const run = harness();
    const bar = new FakeVoiceBar(nextSocket(), 20_480);
    const wakeEvents: string[] = [];
    spies.push(spyOn(recognizerWake, "wakeRecognizerAtRecordingStart").mockImplementation(() => {
      wakeEvents.push("wake");
      return { captureEnded: () => wakeEvents.push("end"), settled: Promise.resolve() };
    }));
    const windows = spyOn(RecordingWindows.prototype, "keep");
    spies.push(windows);
    bar.onMessage = (command) => { if (command === "stop") bar.end("stopped"); };
    await record(run.take, bar);
    await until(() => captureID(run.events) !== undefined, "capture state");
    const pause = (paused: boolean, samples: number) => send({ cmd: "set_recording_pause", paused,
      capture_id: captureID(run.events), recorder_samples: samples });
    await pause(true, 20_480);
    await pause(false, 40_961); // One sample into a chunk of 512.
    for (let from = 0; from < 51_200; from += 5120) bar.play(from, 5120);
    const expected = Buffer.concat([sound(0, 20_480 + 3584), sound(40_961, 51_200 - 40_961)]);
    try {
      await until(() => windows.mock.calls.at(-1)?.[1] === expected.length, "all kept audio reaches early recognition");
      expect(Buffer.concat(windows.mock.calls.at(-1)![0]).equals(expected)).toBe(true);
      expect(wakeEvents).toEqual(["wake"]);
    } finally {
      await send({ cmd: "stop", take_id: run.take });
      await settled();
    }
    expect(wakeEvents).toEqual(["wake", "end"]);
    expect(archived(run.since)[0].pcm.equals(expected)).toBe(true);
  }, 15_000);

  for (const [name, bytes] of [
    ["a header without an end", Buffer.alloc(5000, 0x20)],
    ["a frame of four gigabytes", Buffer.concat([Buffer.from(JSON.stringify({ v: 1, rate: RATE, channels: 1 }) + "\n"), Buffer.from([0x41, 0xff, 0xff, 0xff, 0xff])])],
  ] as const) {
    it(`${name}: the connection ends instead of filling the memory`, async () => {
      let hungUp = false;
      const path = nextSocket();
      const server = createServer({ allowHalfOpen: true }, (socket) => {
        socket.on("error", () => {});
        socket.on("data", () => {});
        socket.on("end", () => { hungUp = true; socket.end(); });
        socket.write(bytes);
      });
      server.listen(path);
      const opened = openVoiceBarRecorder({ path, token: "t" }, () => {}, 3000);
      if (name.startsWith("a header")) await expect(opened).rejects.toThrow("header too long");
      else expect(await (await opened).exited).toBe(0);
      expect(hungUp).toBe(true);
      server.close();
    });
  }

  it("a dictation VoiceBar kept reaches the archive with its time and reason, and only then leaves the folder", async () => {
    const run = harness();
    const { archiveKeptTakes } = await import("../kept-takes");
    const directory = join(process.env.VOICELAYER_STATE_DIR!, "kept-takes");
    mkdirSync(directory, { recursive: true });
    const stereo = Buffer.alloc(RATE * 4);
    sound(0, RATE).forEach((byte, at) => { const frame = Math.floor(at / 2) * 4 + at % 2; stereo[frame] = byte; stereo[frame + 2] = byte; });
    const wav = (pcm: Buffer, channels: number) => {
      const head = Buffer.from(createWavBuffer(new Uint8Array(pcm)).subarray(0, 44));
      head.writeUInt16LE(channels, 22);
      return Buffer.concat([head, pcm]);
    };
    const when = Date.now() - 60_000;
    writeFileSync(join(directory, `kept-${when}-cancelled-A1.wav`), wav(stereo, 2));
    writeFileSync(join(directory, `kept-${when + 5}-captured-B2.wav`), wav(sound(RATE, 9000), 1));
    writeFileSync(join(directory, `kept-${when}-captured-C3.wav`), "not a recording");
    writeFileSync(join(directory, `kept-${when}-captured-D4.wav.partial`), "still being written");
    expect(await send({ cmd: "archive_kept_takes" })).toMatchObject({ outcome: "accept" });
    const takes = archived(run.since).sort((a, b) => b.pcm.length - a.pcm.length);
    expect(takes.map(take => [take.metadata.transcription_status, take.metadata.created_at])).toEqual([
      ["cancelled", new Date(when).toISOString()], ["captured", new Date(when + 5).toISOString()]]);
    expect(takes[0].pcm.equals(sound(0, RATE))).toBe(true);
    expect(takes[1].pcm.equals(sound(RATE, 9000))).toBe(true);
    expect(readdirSync(directory).sort()).toEqual([`kept-${when}-captured-C3.wav`, `kept-${when}-captured-D4.wav.partial`]);
    expect(run.events.filter(event => event.type === "archive_metadata_updated")).toHaveLength(2);
    expect(archiveKeptTakes()).toBe(0);
  });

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
