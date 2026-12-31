import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testTmp } from "./setup/test-tmp";
import { RecordingPauseGate } from "../recording-pause";
import { ParakeetServer } from "../parakeet-server";
import { copyWindow, RecordingWindows } from "../recording-windows";
import { createWavBuffer } from "../input";
import { sweepFileTranscriptionSnapshots } from "../file-transcription";

const servers: ParakeetServer[] = [];
afterEach(async () => { for (const server of servers.splice(0)) await server.shutdown(); });

function setup(mode = "normal") {
  const dir = testTmp(crypto.randomUUID());
  mkdirSync(dir, { recursive: true });
  const child = join(dir, "fixture.mjs");
  writeFileSync(child, `
import { createInterface } from "node:readline";
import { appendFileSync, existsSync, writeFileSync, readFileSync, statSync } from "node:fs";
const dir = process.argv[2] + "/", mode = process.argv[3];
for await (const line of createInterface({input:process.stdin})) {
  const r = JSON.parse(line);
  const out = { id:r.id, ok:true };
  appendFileSync(dir+"ops",r.op+(r.preserve_windows?"-preserve":"")+" ");
  if (r.op === "health") Object.assign(out,{pid:process.pid,protocol:1,ready:true});
  if (r.op === "ahead") {
    if (mode === "die") process.exit(2);
    const bytes = readFileSync(r.audio_path);
    writeFileSync(dir+"pcm",bytes.subarray(44));
    writeFileSync(dir+"path",r.audio_path);
    if ((statSync(r.audio_path).mode & 0o777) !== 0o600) process.exit(3);
  }
  if ((mode === "hold" && r.op === "ahead") || r.op === "preview") {
    writeFileSync(dir+"running","");
    while (!existsSync(dir+"go")) await Bun.sleep(2);
  }
  if (r.op === "transcribe") Object.assign(out,{text:"ok",complete:true,sample_rate:16000,input_frames:1,
    covered_frames:1,inference_s:0,language:null,last_token_end_s:null,windows_used:1,windows_missed:1});
  console.log(JSON.stringify(out));
}`);
  const server = new ParakeetServer({ command: [process.execPath, child, dir, mode], isBusy: () => false,
    idleSeconds: () => 600, unloadWhenIdle: () => true, wakeMs: 15001, stopMs: 1000 });
  servers.push(server);
  const windows = RecordingWindows.start(createWavBuffer, () => true, server, () => true)!;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  return {
    server, windows, chunks, dir,
    ops: () => readFileSync(join(dir, "ops"), "utf8").trim(),
    keep(chunk: Uint8Array) { chunks.push(chunk); windows.keep(chunks, bytes += chunk.length); },
    // The marker persists even when a directory notification is coalesced or lost.
    async running() {
      while (!existsSync(join(dir, "running"))) await Bun.sleep(2);
    },
    go: () => writeFileSync(join(dir, "go"), ""),
  };
}

const edge = 40.5 * 32000;
test("pause drops bytes, first and second windows use only admitted PCM, no request through 40.5 s", async () => {
  const f = setup();
  await f.server.start();
  const gate = new RecordingPauseGate(0, 0);
  function mic(n: number, value: number) {
    const kept = gate.admit(new Uint8Array(n).fill(value));
    if (kept) f.keep(kept);
  }
  mic(301234, 1);
  gate.pause(10); mic(2000000, 9); gate.resume(20, 301234 + 2000000 + 2);
  mic(4, 9);
  expect(f.chunks.at(-1)).toEqual(new Uint8Array([9, 9]));
  mic(edge - 301234 - 2, 2);
  await f.windows.settled;
  expect(f.ops()).toBe("health");
  mic(2, 3);
  await f.windows.settled;
  expect(f.ops()).toBe("health ahead");
  expect(readFileSync(join(f.dir, "pcm")).equals(Buffer.concat(f.chunks).subarray(0,960000))).toBe(true);
  mic(896000, 4);
  await f.windows.settled;
  expect(f.ops()).toBe("health ahead ahead");
  expect(readFileSync(join(f.dir, "pcm")).equals(Buffer.concat(f.chunks).subarray(896000,1856000))).toBe(true);
});

test("release while decoding preserves the running window across another take and drops queued work", async () => {
  const f = setup("hold");
  await f.server.start();
  f.keep(new Uint8Array(edge + 2));
  await f.running();
  expect(await f.server.unloadForMemoryPressure()).toBe(false);
  f.keep(new Uint8Array(896000));
  const other = f.server.foreground(() => f.server.transcribe("other"));
  f.windows.end();
  const mine = f.server.foreground(() => f.server.transcribe("mine", undefined, undefined, undefined, f.windows.counts), undefined, f.windows.counts);
  f.go();
  await Promise.all([mine, other, f.windows.settled]);
  expect(f.ops()).toBe("health ahead transcribe-preserve transcribe");
  expect(f.windows.counts).toEqual({ sent: 1, used: 1, missed: 1 });
});

test("waiting foreground wins and cancellation forgets an in-flight window", async () => {
  const f = setup("hold");
  await f.server.start();
  await f.server.foreground(async () => {
    f.keep(new Uint8Array(edge + 2));
    await f.windows.settled;
    expect(f.ops()).toBe("health");
  });
  f.keep(new Uint8Array(896000));
  await f.running();
  f.windows.finish();
  f.go();
  await f.windows.settled;
  await f.server.transcribe("next");
  expect(f.ops()).toBe("health ahead forget transcribe");
});

test("cold, ended, deselected or disabled never send", async () => {
  const f = setup();
  f.keep(new Uint8Array(edge + 2));
  await f.windows.settled;
  expect(f.server.pid).toBeNull();
  await f.server.start();
  f.keep(new Uint8Array(896000));
  f.windows.end();
  await f.windows.settled;
  const off = RecordingWindows.start(createWavBuffer, () => true, f.server, () => false)!;
  off.keep(f.chunks, edge + 2);
  await off.settled;
  const old = process.env.VOICELAYER_STT_WINDOWS_AHEAD;
  try {
    process.env.VOICELAYER_STT_WINDOWS_AHEAD = "0";
    expect(RecordingWindows.start(createWavBuffer, () => true)).toBeUndefined();
  } finally {
    if (old === undefined) delete process.env.VOICELAYER_STT_WINDOWS_AHEAD;
    else process.env.VOICELAYER_STT_WINDOWS_AHEAD = old;
  }
  expect(f.ops()).toBe("health");
});

test("lost child does not relaunch until a real decode", async () => {
  const f = setup("die");
  await f.server.start();
  f.keep(new Uint8Array(edge + 2));
  await f.windows.settled;
  expect(f.ops()).toBe("health ahead");
  expect((await f.server.transcribe("mine")).text).toBe("ok");
  expect(f.ops()).toBe("health ahead health transcribe");
});

test("measure 960 kB assembly from 32 ms chunks", () => {
  const chunks = Array.from({ length: 940 }, () => new Uint8Array(1024));
  const times = Array.from({length: 31}, () => {
    const t = performance.now();
    const wav = createWavBuffer(copyWindow(chunks, 0, 128));
    const elapsed = performance.now() - t;
    expect(wav.length).toBe(960044);
    return elapsed;
  }).sort((a,b) => a-b);
  console.log("assembly ms median", times[15], "max", times.at(-1));
});

test("worker matches ordinary recognition on synthetic PCM", async () => {
  const child = Bun.spawn(["python3", "-B", join(import.meta.dir, "windows-ahead.py")],
    { env: process.env, stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  console.log(out);
  if (code) throw new Error(err);
  expect(code).toBe(0);
}, 60000);

// Drive the actual deadline callbacks while the protocol child is latched. Separate
// the timers armed before release from the one armed by foreground admission.
for (const scenario of ["recording", "owner", "other", "deadline", "preview", "owner with preview queued"]) {
  test(`window deadline: ${scenario}`, async () => {
    const f = setup(scenario === "preview" ? "normal" : "hold");
    await f.server.start();
    const pid = f.server.pid;
    const original = globalThis.setTimeout;
    const timers: { ms: number; fire: () => void }[] = [];
    globalThis.setTimeout = ((fire: () => void, ms: number, ...args: unknown[]) => {
      if (ms !== 3000 && ms !== 15001) return original(fire, ms, ...args);
      timers.push({ ms, fire });
      return undefined;
    }) as typeof setTimeout;
    const owner = scenario === "other" ? { sent: 0, used: 0, missed: 0 } : f.windows.counts;
    const release = () => {
      f.windows.end();
      return f.server.foreground(() => f.server.transcribe("take", undefined, undefined, undefined, owner), undefined, owner);
    };
    try {
      f.keep(new Uint8Array(edge + 2));
      if (scenario === "preview") await f.windows.settled;
      const preview = () => f.server.wake("preview", () => true, undefined, () => {
        throw new Error("preview should never return text");
      });
      const hanging = scenario === "preview" ? preview().catch(error => error.status) : undefined;
      await f.running();
      const windowTimer = timers.shift()!;
      const queued = scenario === "owner with preview queued" ? preview() : undefined;
      expect(windowTimer.ms).toBe(15001);
      if (hanging) expect(timers.shift()!.ms).toBe(15001);
      let take;
      if (scenario === "recording") {
        if (windowTimer.ms <= 3000) windowTimer.fire();
        take = release();
      } else {
        take = release();
        const foreground = timers.shift()!;
        expect(foreground.ms).toBe(3000);
        foreground.fire();
        if (scenario === "deadline") {
          expect(windowTimer.ms).toBe(15001);
          windowTimer.fire();
        }
      }
      globalThis.setTimeout = original;
      const reuse = scenario === "recording" || scenario === "owner" || !!queued;
      if (reuse) f.go();
      await f.windows.settled;
      if (hanging) expect(await hanging).toBe("TIMEOUT");
      if (queued) expect(await queued).toBe("yielded");
      expect((await take).text).toBe("ok");
      expect(f.ops()).toBe(hanging ? "health ahead preview health transcribe" :
        reuse ? "health ahead transcribe" : "health ahead health transcribe");
      expect(f.server.pid === pid).toBe(reuse);
      expect(owner.used).toBe(reuse ? 1 : 0);
    } finally {
      globalThis.setTimeout = original;
      f.go();
    }
  });
}

test("startup sweep finds a window left between write and unlink", async () => {
  const f = setup("hold");
  await f.server.start();
  f.keep(new Uint8Array(edge + 2));
  await f.running();
  const path = readFileSync(join(f.dir, "path"), "utf8");
  try {
    expect(existsSync(path)).toBe(true);
    await sweepFileTranscriptionSnapshots();
    expect(existsSync(path)).toBe(false);
  } finally {
    f.go();
    await f.windows.settled;
  }
});
