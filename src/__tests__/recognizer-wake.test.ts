import { afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import * as input from "../input";
import { anyModelInUse, lastModelUseMs } from "../model-residency";
import { ParakeetServer } from "../parakeet-server";
import { getStateDir } from "../paths";
import { beginRecognizerMaintenance, configureRecognizerBusyProbe, finishRecognizerTransition, recognizerSwitchRefusal } from "../recognizer-state";
import * as recognizerWake from "../recognizer-wake";
import * as socket from "../socket-client";
import { testTmp } from "./setup/test-tmp";

const { wakeRecognizerAtRecordingStart, WAKE_AFTER_IDLE_MS } = recognizerWake;
const fixture = testTmp("recognizer-wake", "child.mjs");
const servers: ParakeetServer[] = [];
let rows: Record<string, unknown>[] = [];

beforeAll(() => {
  mkdirSync(testTmp("recognizer-wake"), { recursive: true });
  // Protocol-only child. Each real reply says how many silent decodes this process had served before it.
  writeFileSync(fixture, `import { createInterface } from 'node:readline';
let silent=0; const mode=process.argv[2];
for await (const line of createInterface({input:process.stdin})) {
 const r=JSON.parse(line); let out={id:r.id,ok:true};
 if(r.op==='health'){ if(mode==='slow-load')await Bun.sleep(150); out={...out,ready:true,protocol:1,pid:process.pid}; }
 else {
  const wake=r.audio_path.endsWith('recognizer-wake.wav');
  if(wake){ silent++;
   if(mode==='slow-wake')await Bun.sleep(150);
   if(mode==='wake-error'){process.stdout.write(JSON.stringify({id:r.id,ok:false,code:'RuntimeError'})+'\\n');continue;} }
  out={...out,text:wake?'':'His words after '+silent+' wakes.',complete:true,input_frames:16000,covered_frames:16000,sample_rate:16000,last_token_end_s:wake?null:1,inference_s:0.01,language:null};
 }
 process.stdout.write(JSON.stringify(out)+'\\n');
}`);
});
beforeEach(() => { rows = []; });
afterEach(async () => {
  setSystemTime();
  configureRecognizerBusyProbe(() => null);
  for (const server of servers.splice(0)) await server.shutdown();
});

function make(mode = "", options: ConstructorParameters<typeof ParakeetServer>[0] = {}): ParakeetServer {
  const server = new ParakeetServer({ command: [process.execPath, fixture, mode], startupMs: 3000, requestMs: 1000,
    stopMs: 1000, unloadWhenIdle: () => false, isBusy: () => false, ...options });
  servers.push(server);
  return server;
}
const press = (parakeet: ParakeetServer, overrides: Partial<recognizerWake.RecognizerWakeDeps> = {}) =>
  wakeRecognizerAtRecordingStart({ engine: () => "parakeet", parakeet, log: row => { rows.push(row); }, ...overrides });
const later = (ms: number) => setSystemTime(new Date(Date.now() + ms));
const until = async (done: () => boolean) => { for (let i = 0; i < 400 && !done(); i++) await Bun.sleep(5); expect(done()).toBe(true); };

describe("wake the recognizer at the press", () => {
  test("a press after a break wakes it once; the next press leaves the warm recognizer alone", async () => {
    const server = make();
    expect((await server.transcribe("take")).text).toBe("His words after 0 wakes.");
    later(WAKE_AFTER_IDLE_MS + 1000);
    const wake = press(server);
    await wake.settled;
    wake.captureEnded();
    expect(rows).toEqual([{ engine: "parakeet", status: "woken", idle_s: 121, wake_ms: expect.any(Number), before_capture_end: true, error: null }]);
    expect((await server.transcribe("take")).text).toBe("His words after 1 wakes.");
    later(WAKE_AFTER_IDLE_MS - 1000);
    await press(server).settled;
    expect(rows).toHaveLength(1);
    expect((await server.transcribe("take")).text).toBe("His words after 1 wakes.");
  });

  test("a model that was loaded but never used is cold: it is woken", async () => {
    const server = make();
    await server.start();
    await press(server).settled;
    expect(rows[0]).toMatchObject({ status: "woken", idle_s: null });
  });

  test("an unloaded model is loaded and woken", async () => {
    const server = make();
    await press(server).settled;
    expect(rows[0]).toMatchObject({ status: "loaded-and-woken", idle_s: null, before_capture_end: true });
    expect(server.pid).not.toBeNull();
  });

  test("the silent file is one second of 16 kHz mono PCM16 zeros", async () => {
    await press(make()).settled;
    const wav = readFileSync(join(getStateDir(), "recognizer-wake.wav"));
    expect(wav.byteLength).toBe(32_044);
    expect([wav.toString("latin1", 0, 4), wav.readUInt32LE(24), wav.readUInt16LE(22), wav.readUInt16LE(34), wav.readUInt32LE(40)])
      .toEqual(["RIFF", 16_000, 1, 16, 32_000]);
    expect(wav.subarray(44).every(byte => byte === 0)).toBe(true);
  });

  test("a release before the wake-up ends still returns his words, on the same model", async () => {
    const server = make("slow-wake");
    await server.start();
    const pid = server.pid;
    const wake = press(server);
    await until(anyModelInUse);
    await Bun.sleep(30); // the silent decode is on the pipe
    wake.captureEnded();
    expect((await server.transcribe("take")).text).toBe("His words after 1 wakes.");
    await wake.settled;
    expect(server.pid).toBe(pid);
    expect(rows).toMatchObject([{ status: "woken", before_capture_end: false }]);
  });

  test("a release during the load: his decode takes the loaded model and no silent decode goes first", async () => {
    const server = make("slow-load");
    const wake = press(server);
    await until(() => server.pid !== null);
    wake.captureEnded();
    expect((await server.transcribe("take")).text).toBe("His words after 0 wakes.");
    await wake.settled;
    expect(rows).toMatchObject([{ status: "loaded", before_capture_end: false }]);
  });

  test("a decode already waiting is never overtaken, even by a take still recording", async () => {
    const server = make("slow-load");
    const load = server.start(); // the previous take's decode queues behind the same load
    const wake = press(server);
    await until(() => server.pid !== null);
    const words = server.transcribe("take");
    expect((await words).text).toBe("His words after 0 wakes.");
    await Promise.all([load, wake.settled]);
    expect(rows).toMatchObject([{ status: "yielded" }]);
  });

  test("a take cancelled at once wakes nothing", async () => {
    const server = make();
    const wake = press(server);
    wake.captureEnded();
    await wake.settled;
    expect(server.pid).toBeNull();
    expect(rows).toEqual([]);
  });

  test("a take cancelled while a load is under way stops waiting for it", async () => {
    const server = make();
    beginRecognizerMaintenance();
    try {
      const wake = press(server);
      await until(() => recognizerSwitchRefusal() === "request-active");
      wake.captureEnded();
      await wake.settled;
      expect(server.pid).toBeNull();
      expect(rows).toMatchObject([{ status: "yielded", error: null }]);
    } finally { finishRecognizerTransition(); }
    expect(recognizerSwitchRefusal()).toBeNull();
  });

  test("a failed wake-up is one row; the same model still returns his words", async () => {
    const server = make("wake-error");
    await server.start();
    const pid = server.pid;
    await press(server).settled;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "failed", error: "Parakeet provider failure" });
    expect((await server.transcribe("take")).text).toBe("His words after 1 wakes.");
    expect(server.pid).toBe(pid);
    expect(recognizerSwitchRefusal()).toBeNull();
  });

  test("a wake-up that outlives its limit frees the queue and its late reply harms nothing", async () => {
    const server = make("slow-wake", { wakeMs: 40 });
    await server.start();
    const pid = server.pid;
    await press(server).settled;
    expect(rows).toMatchObject([{ status: "failed", error: "Parakeet request timeout" }]);
    expect((await server.transcribe("take")).text).toBe("His words after 1 wakes.");
    expect((await server.transcribe("take")).text).toBe("His words after 1 wakes.");
    expect(server.pid).toBe(pid);
  });

  test("it counts as in use for unload decisions and never as voice use for the away clock", async () => {
    const server = make("slow-wake");
    await server.start();
    const before = lastModelUseMs();
    later(3_600_000); // past every clock the earlier tests set
    const wake = press(server);
    await until(anyModelInUse);
    expect(await server.unloadForMemoryPressure()).toBe(false);
    expect(recognizerSwitchRefusal()).toBe("request-active");
    await wake.settled;
    expect(anyModelInUse()).toBe(false);
    expect(lastModelUseMs()).toBe(before);
    expect(await server.unloadForMemoryPressure()).toBe(true);
  });

  test("Whisper: a sleeping server is loaded, a running one is left alone", async () => {
    let asleep = true, loads = 0;
    const whisper = { engine: () => "whisper" as const, whisperAsleep: () => asleep, loadWhisper: async () => { loads++; asleep = false; } };
    await press(make(), whisper).settled;
    await press(make(), whisper).settled;
    expect(loads).toBe(1);
    expect(rows).toMatchObject([{ engine: "whisper", status: "loaded" }]);
  });

  test("a row that cannot be written stays out of the take", async () => {
    await press(make(), { log: () => { throw new Error("journal locked"); } }).settled;
  });
});

test("waitForInput wakes once per recording, without waiting, and ends it with the capture", async () => {
  const order: string[] = [];
  const spies = [
    spyOn(socket, "broadcast").mockImplementation(() => {}),
    spyOn(recognizerWake, "wakeRecognizerAtRecordingStart").mockImplementation(() => {
      order.push("wake");
      return { captureEnded: () => { order.push("ended"); }, settled: new Promise<void>(() => {}) };
    }),
    spyOn(input, "recordToBuffer").mockImplementation(async () => { order.push("record"); return null; }),
  ];
  try {
    expect(await input.waitForInput(30, "standard", true)).toBeNull();
    spies[2]!.mockImplementation((async () => { order.push("record"); throw new Error("Synthetic recorder failure"); }) as never);
    await expect(input.waitForInput(30, "standard", true)).rejects.toThrow("Synthetic recorder failure");
    expect(order).toEqual(["wake", "record", "ended", "wake", "record", "ended"]);
  } finally { for (const spy of spies) spy.mockRestore(); }
});
