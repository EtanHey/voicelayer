import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import * as ffi from "bun:ffi";
import { z } from "zod";
import ts from "typescript";
import { bindRun, cutTornLine } from "../../scripts/bench-run";
import { TEST_TMP } from "./setup/test-tmp";

// These CLIs have private main functions and process-wide effects. Load each
// caller with its own fake runtime and a closed list of imports. Never install
// global module mocks or invoke a child, a model, a port or a live-state check.
function caller(name: string, modules: Record<string, unknown>, runtime: Record<string, unknown>,
                stop = "if (import.meta.main)", suffix = "") {
  const source = fs.readFileSync(path.join(import.meta.dir, "../../scripts", name + ".ts"), "utf8")
    .replace(/^#![^\n]*/, ""); // Function bodies cannot start with a CLI shebang.
  const cut = source.lastIndexOf(stop);
  if (cut < 0) throw Error("CLI entry changed: " + name);
  const code = ts.transpileModule((source.slice(0, cut) + suffix).replaceAll("import.meta", "meta"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText;
  const allowed: Record<string, unknown> = { path, "node:path": path, ...modules };
  const load = (id: string) => {
    if (!Object.hasOwn(allowed, id)) throw Error("Unexpected import " + id);
    return allowed[id];
  };
  const scope = { Bun: {}, process: { env: {} }, fetch: () => { throw Error("no network"); },
    console: { log() {}, error() {} }, meta: { dir: "/fixture/scripts" }, ...runtime };
  return new Function("require", "exports", ...Object.keys(scope),
    code + "\nreturn {main, ...exports};")(load, {}, ...Object.values(scope));
}

const noop = () => {};
const sleep = async () => {};
const stream = (text: string) => new Response(text).body!;

// 1.21 = 2.20. First CLI owns the default listener in withTempWhisperServer.
// A second main launches another child on 18893. Health still comes from #1.
async function ab(collision: boolean, listener = collision ? 41 : 42, args: string[] = []) {
  const sent: number[] = [], reports: string[] = [];
  let finish!: (code: number) => void;
  const exited = new Promise<number>(resolve => { finish = resolve; });
  if (collision) finish(1);
  const child = { pid: 42, exitCode: collision ? 1 : null, kill: () => finish(0),
    exited, stdout: stream(""), stderr: stream("") };
  const cli = caller("stt-long-dictation-ab", {
    fs: { existsSync: () => true, mkdirSync: noop, writeFileSync: (_: string, text: string) => reports.push(text) },
    "./benchmark-stt-decode": {
      requiredValue: (argv: string[], i: number) => argv[i], resolveBinary: () => "fake",
      resolveModel: () => "fake", buildWhisperEnv: () => ({}), readStream: sleep,
      waitForHealthy: async (port: number) => { expect(port).toBe(18893); },
    },
    "../src/stt": { WhisperServerBackend: class {
      constructor(private options: { transcribeViaServer: (data: Uint8Array) => Promise<string> }) {}
      async transcribe() { return { text: await this.options.transcribeViaServer(new Uint8Array()) }; }
    } },
    "../src/whisper-server": { transcribeViaServer: async (_: unknown, port: number) => {
      sent.push(port); return collision ? "other server" : "own server";
    } },
    "../src/stt-decode-benchmark": { buildWhisperServerArgs: () => ["fake"],
      scoreTranscript: () => ({ repeatedTail: {}, expectedPhraseHits: {} }) },
  }, { Bun: { argv: ["bun", "ab", "--audio", "fixture.wav", ...args], sleep,
    spawnSync: () => ({ exitCode: 0, stdout: String(listener) }),
    file: () => ({ arrayBuffer: async () => new ArrayBuffer(0) }), spawn: () => child } });
  let error;
  try { await cli.main(); } catch (e) { error = e; }
  return { sent, reports, error };
}

for (const port of [8080, 8880]) test("A/B refuses resident port " + port, async () => {
  const result = await ab(false, 42, ["--port", String(port)]);
  expect(String(result.error)).toContain("Reserved port: " + port);
  expect(result.sent).toEqual([]);
  expect(result.reports).toEqual([]);
});

test("A/B control: own server serves both arms", async () => {
  const result = await ab(false);
  expect(result.error).toBeUndefined();
  expect(result.sent).toEqual([18893, 18893]);
  expect(JSON.parse(result.reports[0]).results.map((r: { text: string }) => r.text))
    .toEqual(["own server", "own server"]);
}, 2000);

test("1.21 / 2.20: failed bind must not send or report against a healthy stranger", async () => {
  const result = await ab(true);
  expect(result.sent).toEqual([]);
  expect(result.reports).toEqual([]);
  expect(result.error).toBeInstanceOf(Error);
}, 2000);

test("1.21 / 2.20: reject another listener even before child exit is visible", async () => {
  const result = await ab(false, 41);
  expect(result.sent).toEqual([]);
  expect(result.reports).toEqual([]);
  expect(result.error).toBeInstanceOf(Error);
}, 2000);

async function polish(log: string) {
  let pid = 0, listener = 0, samples = 0;
  const reports: string[] = [];
  const cli = caller("measure-polish-cache", {
    "../src/stt-polish": { DEFAULT_POLISH_MODEL: "fake" },
    "../src/stt-polish-server": {
      POLISH_CACHE_GROWTH_BUDGET_BYTES: 768 * 1024 * 1024, polishCacheArgs: () => [],
      polishCacheResetNeeded: (base: number, current: number) => current - base > 768,
      processFootprintMb: () => pid === 1 && samples++ > 0 ? 1100 : 100,
    },
  }, {
    process: { env: { POLISH_HF_HOME: "fixture" } },
    console: { log: (value: string) => reports.push(value), error: noop },
    fetch: async () => new Response("{}"),
    Bun: { sleep, spawnSync: () => ({ stdout: String(listener || "") }), spawn: () => {
      if (++pid > 2) throw Error("unexpected restart");
      listener = pid;
      return { pid, exitCode: null, stderr: stream(pid === 1 ? "Prompt Cache: 4 sequences, 1 GB\n" : log),
        exited: Promise.resolve(0), kill: () => { listener = 0; } };
    } },
  }, "process.exit(await");
  const code = await cli.main();
  const checks = JSON.parse(reports.at(-1)!).checks;
  expect(checks.previous_retains_over_budget).toBe(true);
  expect(checks.ours_retained_growth_within_budget).toBe(true);
  return { code, proved: checks.ours_one_sequence };
}

test("polish control: one observed sequence passes, two fail", async () => {
  expect(await polish("Prompt Cache: 1 sequences, 0.1 GB\n")).toEqual({ code: 0, proved: true });
  expect(await polish("Prompt Cache: 2 sequences, 0.1 GB\n")).toEqual({ code: 1, proved: false });
}, 2000);

test.each(["", "Prompt Cache: count unavailable\n"])("2.24: missing cache evidence %s", async log => {
  const result = await polish(log);
  expect(result.proved).not.toBe(true);
  expect(result.code).not.toBe(0);
}, 2000);

// Stop main immediately after it computes the actual CLI identity, before
// priority checks, storage, imports of recognizers, or any idle-state probes.
async function identity(changed = "") {
  const content = (file: string) => path.basename(file) === changed ? "changed fixture" : "fixture";
  const cli = caller("dictation-loss-eval", {
    "node:crypto": crypto, zod: { z }, "node:os": {}, "node:net": {},
    "../src/dictation-loss-eval": {}, "../src/stt-decode-benchmark": {},
    "node:fs": { readFileSync: content, realpathSync: (s: string) => s,
      statSync: (file: string) => ({ size: content(file).length, mtimeMs: 1 }) },
  }, { process: { argv: ["bun", "eval", "--archive", "/fixture/samples", "--start", "take",
    "--output", "/fixture/output", "--python", "/fixture/python", "--parakeet-model", "/fixture/model",
    "--whisper-model", "/fixture/whisper", "--polish-model", "/fixture/polish"] } },
  "if (getPriority()", "return decodeIdentity;\n}");
  return { decodeIdentity: await cli.main(), parse: cli.parseDecodeCache };
}

async function resume(change: string) {
  const before = await identity(), after = await identity(change);
  const cached = { decodeIdentity: before.decodeIdentity, hash: "same", nativeError: null,
    native: { text: "old boundary", last_token_end_s: 60, input_frames: 960000,
      covered_frames: 960000, complete: true }, reference: "boundary", gated: "boundary",
    outro: "boundary", segments: [{ text: "boundary", startS: 27.9, endS: 28.1 }] };
  return () => after.parse(cached, { decodeIdentity: after.decodeIdentity, hash: "same" });
}

test("cache control: unchanged hit, decoder change refused", async () => {
  expect((await resume(""))().native.text).toBe("old boundary");
  expect(await resume("parakeet_decode.py")).toThrow(/does not match/);
}, 3000);

test.each([["1.23", "tokenizer.model"], ["2.22", "parakeet_merge_bridge.py"]])(
  "%s: changing only %s must invalidate the saved decode", async (_, file) => {
    expect(await resume(file)).toThrow(/does not match/);
  }, 2000);

// Two independent slow-map main() calls share only the run directory. The
// second starts while the first is at --between, after missing(job) was true.
async function slowMap(overlap: boolean) {
  if (process.env.VOICELAYER_TEST_ISOLATED !== "1") throw Error("requires preload");
  const root = fs.mkdtempSync(path.join(TEST_TMP, "slow-map-"));
  const scripts = path.join(root, "scripts");
  fs.mkdirSync(scripts);
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src/recognizer-wake.ts"), "");
  fs.writeFileSync(path.join(root, "clip.wav"), "fake");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let arrivals = 0;
  const row = { state: "lock", side: "today", n: 0, fresh: { ms: 1 },
    quiet: [], tries: [{ ms: 2 }, { ms: 3 }] };
  const start = () => {
    const cli = caller("slow-map", {
      "bun:ffi": ffi,
      "node:fs": fs, bun: { sleep }, "./dictation-manifest.json": [{ id: "clip", seconds: 6 }],
      "./bench-homes": { benchHomes: () => ({
        create: () => fs.mkdtempSync(path.join(root, "worker-")), cleanup: noop, retain: noop, writer: () => "ignore", trackGroup: noop,
      }) },
      "./bench-run": { bindRun, cutTornLine, sourceTree: () => "same", sha256: () => "same",
        settingsHash: () => "same", yieldToDictation: async () => sleep },
    }, {
      meta: { dir: scripts, path: path.join(scripts, "slow-map.ts") },
      process: { platform: process.platform, env: {}, on: noop, exit: (code: number) => { if (code) throw Error(String(code)); },
        kill: () => { throw Object.assign(Error("gone"), { code: "ESRCH" }); } },
      Bun: { argv: ["bun", "slow-map", "--fixes", root, "--corpus", root, "--between", "gate"],
        spawn: (args: string[]) => {
          if (args[0] === "/bin/bash") {
            if (++arrivals === (overlap ? 2 : 1)) release();
            return { exited: gate };
          }
          if (!args.includes("--child")) throw Error("unexpected worker");
          return { pid: 10, kill: noop, stdout: stream("ROW " + JSON.stringify(row) + "\n"),
            exited: Promise.resolve(0) };
        } },
    });
    cli.jobs.splice(1); // only the first lock trial, never the graphics path
    return cli.main();
  };
  const timer = setTimeout(release, 500);
  try {
    const first = start();
    if (overlap) {
      const outcomes = await Promise.allSettled([first, start()]);
      for (const outcome of outcomes) {
        if (outcome.status === "rejected" && !/locked|already running/i.test(String(outcome.reason))) {
          throw outcome.reason;
        }
      }
    }
    else { await first; await start(); }
    const file = path.join(root, "docs.local/slow-map/rows.jsonl");
    return fs.readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
  } finally {
    clearTimeout(timer);
    release();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("slow-map control: serial resume skips the saved trial", async () => {
  const rows = await slowMap(false);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ state: "lock", side: "today", n: 0 });
}, 2500);

test("1.22: overlapping same-name callers save the trial once", async () => {
  expect(await slowMap(true)).toHaveLength(1);
}, 2500);
