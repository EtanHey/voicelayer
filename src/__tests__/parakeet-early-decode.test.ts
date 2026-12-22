/**
 * p1 capture decode STUDY (bench-only; no daemon path sends prefetches).
 * The real ParakeetServer and worker protocol with the model-free tick decoder
 * (parakeet-fake-tick.py). Final decodes are compared with the whole-file decode.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { testTmp } from "./setup/test-tmp";
import { ParakeetServer, type ParakeetServerOptions } from "../parakeet-server";

const SR = 16000;
const root = testTmp("parakeet-early-decode");
mkdirSync(root, { recursive: true });
const crashFlag = join(root, "crash");
const servers: ParakeetServer[] = [];
afterAll(async () => { for (const instance of servers) await instance.shutdown(); });

function server(delayMs: number, options: ParakeetServerOptions = {}): ParakeetServer {
  const instance = new ParakeetServer({
    command: ["python3", "-B", join(import.meta.dir, "parakeet-early-decode-runtime.py"), String(delayMs), crashFlag],
    startupMs: 20_000, requestMs: 20_000, idleSeconds: () => 3600, unloadWhenIdle: () => false, isBusy: () => false,
    ...options,
  });
  servers.push(instance);
  return instance;
}

function tickPcm(seconds: number): Uint8Array {
  const pcm = new Uint8Array(Math.round(seconds * SR) * 2);
  const view = new DataView(pcm.buffer);
  for (let i = 0; i < pcm.byteLength / 2; i++) view.setInt16(i * 2, Math.floor(i / 160) & 0x7fff, true);
  return pcm;
}

let files = 0;
function wav(pcm: Uint8Array): string {
  const path = join(root, `input-${files++}.wav`);
  const out = new Uint8Array(44 + pcm.byteLength);
  const v = new DataView(out.buffer);
  const tag = (o: number, s: string) => { for (let i = 0; i < 4; i++) out[o + i] = s.charCodeAt(i); };
  tag(0, "RIFF"); v.setUint32(4, 36 + pcm.byteLength, true); tag(8, "WAVE"); tag(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, SR, true);
  v.setUint32(28, SR * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); tag(36, "data");
  v.setUint32(40, pcm.byteLength, true); out.set(pcm, 44);
  writeFileSync(path, out);
  return path;
}
const window0 = (pcm: Uint8Array) => wav(pcm.subarray(0, 30 * SR * 2));
const always = () => true;

test("worker: reused windows equal the whole-file decode; geometry, bytes and session must all match", async () => {
  const work = join(root, "worker"); mkdirSync(work, { recursive: true });
  const proc = Bun.spawn(["python3", "-B", join(import.meta.dir, "parakeet-early-decode.py"), work], {
    env: process.env, stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(stderr).toBe("");
  expect(code).toBe(0);
  expect(stdout).toContain("early decode: 11 groups equal the whole-file decode");
});

test("a prefetched window is reused through the server and the text equals the whole-file decode", async () => {
  const engine = server(0); await engine.start();
  const pcm = tickPcm(45);
  expect(await engine.prefetchWindow(window0(pcm), 0, "s1", always)).toMatchObject({ window: [0, 30 * SR] });
  const final = await engine.transcribe(wav(pcm), undefined, "s1");
  const whole = await engine.transcribe(wav(pcm));
  expect(final.prefetch).toEqual({ reused_windows: 1, planned_windows: 2 });
  expect(final.text).toBe(whole.text);
  expect(final.raw_token_times).toEqual(whole.raw_token_times!);
});

test("a worker crash during a prefetch leaves the whole-file decode", async () => {
  const engine = server(0); await engine.start();
  const pcm = tickPcm(45);
  writeFileSync(crashFlag, "");
  try { await expect(engine.prefetchWindow(window0(pcm), 0, "s2", always)).rejects.toThrow(); }
  finally { rmSync(crashFlag); }
  const final = await engine.transcribe(wav(pcm), undefined, "s2");
  expect(final.prefetch).toEqual({ reused_windows: 0, planned_windows: 2 });
  expect(final.text).toBe((await engine.transcribe(wav(pcm))).text);
});

test("a waiting transcription is never queued behind a prefetch; no resident model is never loaded", async () => {
  const engine = server(200); await engine.start();
  const file = engine.transcribe(wav(tickPcm(20)));
  expect(await engine.prefetchWindow(window0(tickPcm(45)), 0, "s3", always)).toBeNull();
  await file;
  const cold = server(0);
  expect(await cold.prefetchWindow(window0(tickPcm(45)), 0, "s4", always)).toBeNull();
  expect(cold.pid).toBeNull();
});

/** Review r1 finding 2: a second timed-out reply used to overwrite the only tolerated late id. */
async function expectHealthyAfterLateReplies(engine: ParakeetServer, states: string[], pid: number | null, wait: number) {
  await Bun.sleep(wait); // both late replies drain
  const after = await engine.transcribe(wav(tickPcm(20)));
  expect(after.complete).toBe(true);
  expect(states).not.toContain("error");
  expect(engine.pid).toBe(pid);
}

test("a prefetch timeout then a discard timeout leave the child healthy", async () => {
  const states: string[] = [];
  const engine = server(300, { prefetchMs: 35, onState: phase => states.push(phase) });
  await engine.start();
  const pid = engine.pid;
  await expect(engine.prefetchWindow(window0(tickPcm(45)), 0, "s5", always)).rejects.toThrow("Parakeet request timeout");
  await engine.discardPrefetch("s5"); // also times out while the prefetch reply is still owed
  await expectHealthyAfterLateReplies(engine, states, pid, 500);
});

test("a late file reply then a discard timeout leave the child healthy", async () => {
  const states: string[] = [];
  const engine = server(2300, { prefetchMs: 35, onState: phase => states.push(phase) });
  await engine.start();
  const pid = engine.pid;
  await expect(engine.transcribe(wav(tickPcm(20)), { deadline: performance.now() + 50 })).rejects.toThrow();
  await engine.discardPrefetch("s6");
  await expectHealthyAfterLateReplies(engine, states, pid, 500);
}, 20_000);
