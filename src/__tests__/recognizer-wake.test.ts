import { afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { anyModelInUse, lastModelUseMs } from "../model-residency";
import { ParakeetBackend } from "../parakeet-backend";
import { parakeetServer, ParakeetServer } from "../parakeet-server";
import { getStateDir } from "../paths";
import { beginRecognizerMaintenance, configureRecognizerBusyProbe, finishRecognizerTransition, recognizerSwitchRefusal } from "../recognizer-state";
import * as recognizerWake from "../recognizer-wake";
import { testTmp } from "./setup/test-tmp";

const { wakeRecognizerAtRecordingStart, WAKE_AFTER_IDLE_MS } = recognizerWake;
const fixture = testTmp("recognizer-wake", "child.mjs");
const servers: ParakeetServer[] = [];
let rows: Record<string, unknown>[] = [];

beforeAll(() => {
  mkdirSync(testTmp("recognizer-wake"), { recursive: true });
  // Protocol-only child. Each real reply says how many silent decodes this process had served before it.
  // The cut-wake modes never answer his take, so its saved evidence shows what was left on the pipe.
  writeFileSync(fixture, `import { createInterface } from 'node:readline';
import { existsSync, writeFileSync } from 'node:fs';
let silent=0; const mode=process.argv[2]; const never=()=>new Promise(()=>{});
for await (const line of createInterface({input:process.stdin})) {
 const r=JSON.parse(line); let out={id:r.id,ok:true};
 if(r.op==='health'){
  if(mode==='slow-load'||mode==='failed-load')await Bun.sleep(150);
  if(mode==='hung-load')await never();
  if(mode==='gated-load')while(!existsSync(process.argv[3]))await Bun.sleep(2);
  out=mode==='failed-load'?{id:r.id,ok:false,code:'RuntimeError'}:{...out,ready:true,protocol:1,pid:process.pid};
 } else {
  const wake=r.audio_path.endsWith('recognizer-wake.wav'), cut=mode==='cut-wake'||mode==='late-cut-wake';
  if(r.op==='preview'){
   if(mode==='stuck-preview'){writeFileSync(process.argv[3],"preview");await never();}
   await Bun.sleep(3200);
  } else if(wake){ silent++;
   if(mode==='slow-wake')await Bun.sleep(150);
   if(mode==='stuck-wake')await never();
   if(mode==='late-cut-wake')await Bun.sleep(120);
   if(cut){process.stdout.write('{"id":'+r.id+',"ok":true,"text":"SILENT');continue;}
   if(mode==='wake-error'){process.stdout.write(JSON.stringify({id:r.id,ok:false,code:'RuntimeError'})+'\\n');continue;} }
  else if(cut)continue;
  else if(mode==='stuck-take'){ writeFileSync(process.argv[3],"decoding"); await never(); }
  else if(mode==='slow-take')await Bun.sleep(200);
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
/** His decode, held the way ParakeetBackend holds it. */
const decode = (server: ParakeetServer) => server.foreground(() => server.transcribe("take"));
/** The real backend over this server, its fallback a stand-in Whisper, and one loud second of a take. */
async function behindBackend(server: ParakeetServer) {
  const spies = [spyOn(parakeetServer, "foreground").mockImplementation((work, signal) => server.foreground(work, signal)),
    spyOn(parakeetServer, "prepareFile").mockImplementation(signal => server.prepareFile(signal))];
  const take = testTmp("recognizer-wake", "take.wav");
  await press(make()).settled; // writes the silent file, whose header the take borrows
  const wav = Buffer.from(readFileSync(join(getStateDir(), "recognizer-wake.wav")));
  for (let at = 44; at < wav.length; at += 2) wav.writeInt16LE(1000, at);
  writeFileSync(take, wav);
  const queued = Promise.withResolvers<void>();
  const requests = spyOn(parakeetServer, "transcribe").mockImplementation((...args) => {
    const result = server.transcribe(...args);
    queued.resolve();
    return result;
  });
  const backend = new ParakeetBackend({ unload: () => server.unload(),
    env: () => ({ QA_VOICE_WHISPER_LANG: "en" }), speechProbe: async () => ({ status: "UNKNOWN" }) as never,
    fallbackBackend: { name: "whisper-test", isAvailable: async () => true,
      transcribe: async () => ({ text: "Whisper kept the whole recording.", backend: "whisper-test", durationMs: 1 }) } });
  return { backend, take, queued: queued.promise, prepareFile: spies[1]!, restore: () => {
    requests.mockRestore(); for (const spy of spies) spy.mockRestore();
  } };
}
const later = (ms: number) => setSystemTime(new Date(Date.now() + ms));
const until = async (done: () => boolean) => { for (let i = 0; i < 400 && !done(); i++) await Bun.sleep(5); expect(done()).toBe(true); };

describe("wake the recognizer at recording start", () => {
  test("a slow preview keeps the same worker when nobody is waiting", async () => {
    const server = make("", { earlyYieldMs: 50, wakeMs: 6000 });
    await server.start();
    const pid = server.pid, seen: string[] = [];
    await server.wake("sample", () => true, undefined, text => seen.push(text));
    expect(seen).toEqual(["His words after 0 wakes."]);
    expect(server.pid).toBe(pid);
    expect((await decode(server)).text).toBe("His words after 0 wakes.");
    expect(server.pid).toBe(pid);
  }, 10000);

  test("a stuck preview yields a fresh worker once foreground waits", async () => {
    const marker = testTmp("recognizer-wake", "preview-started");
    const server = make("", { command: [process.execPath, fixture, "stuck-preview", marker],
      earlyYieldMs: 100, wakeMs: 6000 });
    await server.start();
    const pid = server.pid, seen: string[] = [];
    const preview = server.wake("sample", () => true, undefined, text => seen.push(text));
    await until(() => existsSync(marker));
    await Bun.sleep(150);
    const asked = performance.now();
    const words = decode(server);
    await expect(preview).rejects.toThrow("Parakeet request timeout");
    expect(performance.now() - asked).toBeGreaterThan(90);
    expect(performance.now() - asked).toBeLessThan(2000);
    expect((await words).text).toBe("His words after 0 wakes.");
    expect(server.pid).not.toBe(pid);
    expect(seen).toEqual([]);
  });

  test("a recording after a break wakes it once; the next one leaves the warm recognizer alone", async () => {
    // Model use keeps the greatest timestamp even after setSystemTime() resets.
    // End both simulated idle intervals at the present so later requests can advance it.
    later(-2 * WAKE_AFTER_IDLE_MS);
    const server = make();
    expect((await decode(server)).text).toBe("His words after 0 wakes.");
    later(WAKE_AFTER_IDLE_MS + 1000);
    const wake = press(server);
    await wake.settled;
    wake.captureEnded();
    expect(rows).toEqual([{ engine: "parakeet", status: "woken", idle_s: 121, wake_ms: expect.any(Number), before_capture_end: true, error: null }]);
    expect((await decode(server)).text).toBe("His words after 1 wakes.");
    later(WAKE_AFTER_IDLE_MS - 1000);
    await press(server).settled;
    expect(rows).toHaveLength(1);
    expect((await decode(server)).text).toBe("His words after 1 wakes.");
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
    expect((await decode(server)).text).toBe("His words after 1 wakes.");
    await wake.settled;
    expect(server.pid).toBe(pid);
    expect(rows).toMatchObject([{ status: "woken", before_capture_end: false }]);
  });

  test("a release during the load: his decode takes the loaded model and no silent decode goes first", async () => {
    const server = make("slow-load");
    const wake = press(server);
    await until(() => server.pid !== null);
    wake.captureEnded();
    expect((await decode(server)).text).toBe("His words after 0 wakes.");
    await wake.settled;
    expect(rows).toMatchObject([{ status: "loaded", before_capture_end: false }]);
  });

  test("a decode already waiting is never overtaken, even by a take still recording", async () => {
    const server = make("slow-load");
    const load = server.start(); // the previous take's decode queues behind the same load
    const wake = press(server);
    await until(() => server.pid !== null);
    const words = decode(server);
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
    expect((await decode(server)).text).toBe("His words after 1 wakes.");
    expect(server.pid).toBe(pid);
    expect(recognizerSwitchRefusal()).toBeNull();
  });

  test("a wake-up that outlives its limit retires its worker; his words come from a fresh one", async () => {
    const server = make("slow-wake", { wakeMs: 40 });
    await server.start();
    const pid = server.pid;
    await press(server).settled;
    expect(rows).toMatchObject([{ status: "failed", error: "Parakeet request timeout" }]);
    expect(server.pid).toBeNull();
    expect((await decode(server)).text).toBe("His words after 0 wakes.");
    expect(server.pid).not.toBe(pid);
  });

  test("a silent decode that never answers holds his words only for the yield limit", async () => {
    const server = make("stuck-wake", { earlyYieldMs: 100 });
    await server.start();
    const pid = server.pid, wake = press(server);
    await until(anyModelInUse);
    await Bun.sleep(30); // the silent decode is on the pipe
    wake.captureEnded();
    const asked = performance.now();
    const words = decode(server);
    await wake.settled;
    const waited = performance.now() - asked;
    expect(waited).toBeGreaterThan(90);
    expect(waited).toBeLessThan(900); // the yield limit plus stopping the worker
    expect((await words).text).toBe("His words after 0 wakes.");
    expect(server.pid).not.toBe(pid);
    expect(rows).toMatchObject([{ status: "failed", error: "Parakeet request timeout" }]);
  });

  test("his own decode may outlast the yield limit", async () => {
    const server = make("slow-take", { earlyYieldMs: 20 });
    await server.start();
    const pid = server.pid;
    await press(server).settled;
    expect((await decode(server)).text).toBe("His words after 1 wakes.");
    expect(server.pid).toBe(pid);
  });

  test("the yield limit never ends a load or his own decode", async () => {
    const phases: string[] = [];
    const server = make("slow-load", { earlyYieldMs: 20, onState: phase => { phases.push(phase); } });
    const wake = press(server);
    await until(() => server.pid !== null);
    expect((await decode(server)).text).toBe("His words after 0 wakes.");
    await wake.settled;
    expect(phases).toEqual(["loading", "ready"]);
  });

  test.each(["cut-wake", "late-cut-wake"])("%s: no byte of the silent reply reaches the evidence of his decode", async mode => {
    const server = make(mode, { wakeMs: 60, requestMs: 400 });
    await server.start();
    await press(server).settled;
    const error = await decode(server).then(() => null, cause => cause);
    expect(error).toMatchObject({ status: "TIMEOUT", attempt: { partial_stdout: "", raw_stdout_base64: "" } });
  });

  test.each(["failed-load", "hung-load"])("%s: every waiting decode goes to the fallback, one process started", async mode => {
    const phases: string[] = [];
    const server = make(mode, { startupMs: 600, onState: phase => { phases.push(phase); } });
    const { backend, take, restore } = await behindBackend(server);
    try {
      const wake = press(server);
      await until(() => server.pid !== null);
      wake.captureEnded();
      const first = backend.transcribe(take), second = backend.transcribe(take);
      expect((await first).text).toBe("Whisper kept the whole recording.");
      const firstDone = performance.now();
      expect((await second).text).toBe("Whisper kept the whole recording.");
      expect(performance.now() - firstDone).toBeLessThan(500); // under one more load limit
      expect(phases.filter(phase => phase === "loading")).toHaveLength(1);
      await wake.settled;
      // The busy stretch is over: the next take tries Parakeet again.
      await backend.transcribe(take);
      expect(phases.filter(phase => phase === "loading")).toHaveLength(2);
    } finally { restore(); }
  });

  test("a file job in front does not use up the failure", async () => {
    const phases: string[] = [];
    const server = make("failed-load", { onState: phase => { phases.push(phase); } });
    const { backend, take, restore } = await behindBackend(server);
    try {
      const wake = press(server);
      await until(() => server.pid !== null);
      wake.captureEnded();
      const file = backend.transcribe(take, { backgroundFile: true }).then(() => null, cause => cause);
      const words = backend.transcribe(take);
      expect(await file).toBeInstanceOf(Error);
      expect((await words).text).toBe("Whisper kept the whole recording.");
      expect(phases.filter(phase => phase === "loading")).toHaveLength(1);
      await wake.settled;
    } finally { restore(); }
  });

  test("a load that succeeds ends the shared failure, even in the same busy stretch", async () => {
    let mode = "failed-load", finish = () => {};
    const server = make("", { command: () => [process.execPath, fixture, mode] });
    const wake = press(server);
    await until(() => server.pid !== null);
    const stretch = server.foreground(() => new Promise<void>(resolve => { finish = resolve; }));
    await wake.settled;
    await expect(decode(server)).rejects.toThrow("Parakeet provider failure");
    mode = "";
    await server.start();
    expect((await decode(server)).text).toBe("His words after 0 wakes.");
    finish(); await stretch;
  });

  for (const sharing of [false, true]) {
    test(`live take cancellation releases only its own load hold (second waiting: ${sharing})`, async () => {
      const gate = testTmp("recognizer-wake", crypto.randomUUID());
      const loading = Promise.withResolvers<void>();
      const phases: string[] = [], decodes: boolean[] = [];
      let starts = 0;
      const server = make("", {
        command: () => [process.execPath, fixture, ++starts === 1 ? "gated-load" : "", gate],
        onState: phase => { phases.push(phase); if (phase === "loading") loading.resolve(); },
        onDecode: row => decodes.push(row.silent), wakeAbandonMs: 100, startupMs: 1500,
      });
      const { backend, take, queued, restore } = await behindBackend(server);
      const wake = press(server), cancel = new AbortController();
      try {
        await loading.promise;
        const original = server.pid;
        const first = backend.transcribe(take, { signal: cancel.signal }).catch(error => error);
        await queued;
        wake.captureEnded();
        const waiting = sharing ? backend.transcribe(take) : null;
        cancel.abort();
        const outcome = await first;
        if (sharing) writeFileSync(gate, "ready");
        await wake.settled;
        const second = await (waiting ?? backend.transcribe(take));
        expect({ phases, decodes, starts, text: second.text }).toEqual({
          phases: sharing ? ["loading", "ready"] : ["loading", "sleeping", "loading", "ready"],
          decodes: [false], starts: sharing ? 1 : 2, text: "His words after 0 wakes.",
        });
        expect(outcome).toBe(cancel.signal.reason);
        expect(server.pid === original).toBe(sharing);
      } finally { wake.captureEnded(); writeFileSync(gate, "ready"); await wake.settled; await backend.drain(); restore(); }
    });
  }

  test("live take cancellation retires only the child decoding that take", async () => {
    const marker = testTmp("recognizer-wake", crypto.randomUUID());
    let starts = 0;
    const server = make("", { command: () => [process.execPath, fixture, ++starts === 1 ? "stuck-take" : "", marker] });
    const { backend, take, restore } = await behindBackend(server);
    const cancel = new AbortController();
    try {
      const first = backend.transcribe(take, { signal: cancel.signal }).catch(error => error);
      await until(() => existsSync(marker));
      const original = server.pid;
      const second = backend.transcribe(take);
      cancel.abort();
      expect(await first).toBe(cancel.signal.reason);
      expect((await second).text).toBe("His words after 0 wakes.");
      expect(server.pid).not.toBe(original);
      expect(starts).toBe(2);
    } finally { cancel.abort(); await backend.drain(); restore(); }
  });

  test("live take cancellation during fallback unload never starts Whisper", async () => {
    const { take, restore } = await behindBackend(make());
    const unloading = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const cancel = new AbortController();
    let starts = 0;
    const backend = new ParakeetBackend({
      transcribe: async () => { throw Error("failed load"); },
      unload: () => { unloading.resolve(); return release.promise; },
      fallbackBackend: { name: "fixture", isAvailable: async () => true, transcribe: async () => {
        starts++; return { backend: "fixture", text: "unwanted", durationMs: 1 };
      } },
    });
    try {
      const result = backend.transcribe(take, { signal: cancel.signal }).catch(error => error);
      await unloading.promise;
      cancel.abort(); release.resolve();
      const outcome = await result;
      expect(starts).toBe(0);
      expect(outcome).toBe(cancel.signal.reason);
    } finally { release.resolve(); await backend.drain(); restore(); }
  });

  test("a cancelled background file no longer keeps an unwanted load going", async () => {
    const server = make("hung-load", { startupMs: 60_000, wakeAbandonMs: 100 });
    const { backend, take, prepareFile, restore } = await behindBackend(server);
    try {
      const wake = press(server), cancel = new AbortController();
      await until(() => server.pid !== null);
      const file = backend.transcribe(take, { backgroundFile: true, signal: cancel.signal }).then(() => null, cause => cause);
      await until(() => prepareFile.mock.calls.length === 1); // it now waits behind the load
      wake.captureEnded();
      await Bun.sleep(250);
      expect(server.pid).not.toBeNull(); // the file still wants the load
      cancel.abort();
      await until(() => recognizerSwitchRefusal() === null);
      await wake.settled;
      expect(await file).toBeInstanceOf(Error);
      expect(server.pid).toBeNull();
    } finally { restore(); }
  });

  test("a cancelled file gives up its own hold once, never another decode's", async () => {
    const server = make();
    await server.start();
    const cancel = new AbortController();
    let endFile = () => {}, endTake = () => {};
    const take = server.foreground(() => new Promise<void>(resolve => { endTake = resolve; }));
    const file = server.foreground(() => new Promise<void>(resolve => { endFile = resolve; }), cancel.signal);
    cancel.abort(); endFile(); await file;
    await press(server).settled;
    expect(rows).toMatchObject([{ status: "yielded" }]); // the take still holds
    endTake(); await take;
    await press(server).settled;
    expect(rows[1]).toMatchObject({ status: "woken" });
  });

  test("a load no take wants any more is given up, and the recognizer can be switched", async () => {
    const phases: string[] = [];
    const server = make("hung-load", { startupMs: 60_000, wakeAbandonMs: 100, onState: phase => { phases.push(phase); } });
    const wake = press(server);
    await until(() => server.pid !== null);
    await Bun.sleep(250);
    expect(server.pid).not.toBeNull(); // he is still talking: the load goes on
    expect(recognizerSwitchRefusal()).toBe("request-active");
    wake.captureEnded();
    await until(() => recognizerSwitchRefusal() === null);
    await wake.settled;
    expect(server.pid).toBeNull();
    expect(phases).not.toContain("error");
  });

  test("a decode that waits for the load keeps it going after the take", async () => {
    const phases: string[] = [];
    const server = make("slow-load", { wakeAbandonMs: 20, onState: phase => { phases.push(phase); } });
    const wake = press(server);
    await until(() => server.pid !== null);
    const words = decode(server);
    wake.captureEnded();
    expect((await words).text).toBe("His words after 0 wakes.");
    expect(phases).toEqual(["loading", "ready"]);
    await wake.settled;
  });

  test("it counts as in use for unload decisions and never as voice use for the away clock", async () => {
    const server = make("slow-wake");
    await server.start();
    const before = lastModelUseMs();
    later(3_600_000); // a wake must not count as a future voice request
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
    let calls = 0;
    const { settled } = press(make(), { log: () => { calls++; throw new Error("journal locked"); } });
    expect(await settled).toBeUndefined();
    expect(calls).toBe(1);
  });
});
