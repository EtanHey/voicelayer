// Makes slow recognitions happen on purpose, one cause at a time, with today's code and with the fixes.
//   bun scripts/slow-map.ts --fixes CHECKOUT --corpus FOLDER [--name NAME] [--until 2026-12-26T06:30] [--between SCRIPT] [--dry]     (see docs/dictation-benchmark.md)
// State "lock":     the daemon's lock file is gone. A private file here; the running VoiceBar's is never touched.
// State "graphics": another program keeps the graphics chip busy (a second process, the polish model on invented text).
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dlopen, FFIType } from "bun:ffi";
import { benchHomes } from "./bench-homes";
import { join, resolve } from "node:path";
import manifest from "./dictation-manifest.json";
import { sleep } from "bun";
import { bindRun, cutTornLine, settingsHash, sha256, sourceTree, yieldToDictation } from "./bench-run";

export type Side = "today" | "fixes";
interface Decode { clip: string; ms: number; by: string; out_mb: number | null; back_mb: number | null }
interface Row { state: "lock" | "graphics"; side: Side; n: number; load_ms: number; fresh: Decode; quiet: Decode[]; tries: Decode[]; graphics_pct: number | null; polishes: number }
interface Job { state: Row["state"]; side: Side; from: number; to: number }

const SLOW = 1_000, FAST = 400;
export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b), half = sorted.length >> 1;
  return !sorted.length ? NaN : sorted.length % 2 ? sorted[half]! : (sorted[half - 1]! + sorted[half]!) / 2;
}
/** The rule, fixed before the run: half of the tries over 1 s explains; none over 1 s and a median under 0.4 s fixes. */
export function verdict(times: number[], side: Side): string {
  const slow = times.filter(ms => ms > SLOW).length;
  if (!times.length) return "not measured";
  if (side === "today") return slow * 2 >= times.length ? "explains" : "does not explain";
  return slow === 0 && median(times) < FAST ? "fixes" : "does not fix";
}
/** Each try alternates which side goes first; the graphics state runs in blocks, so one recognizer is alive at a time. */
export const jobs: Job[] = [
  ...[0, 1, 2, 3, 4].flatMap(n => (n % 2 ? ["fixes", "today"] as const : ["today", "fixes"] as const).map(side => ({ state: "lock" as const, side, from: n, to: n + 1 }))),
  ...([["today", 0], ["fixes", 0], ["fixes", 5], ["today", 5]] as const).map(([side, from]) => ({ state: "graphics" as const, side, from, to: from + 5 })),
];
const CLIPS = manifest.filter(clip => clip.seconds >= 5 && clip.seconds <= 10);
const LATE = 75;

// ---- one side's own process: the daemon's recognizer path of that checkout, with a private lock file ----
async function child() {
  const credential = process.env.VOICELAYER_POLISH_CREDENTIAL;
  delete process.env.VOICELAYER_POLISH_CREDENTIAL;
  const { root, corpus, state, side, from, to, dry, recording }: Job & { root: string; corpus: string; dry: boolean; recording?: string } = JSON.parse(process.env.SLOW_MAP_JOB!);
  const load = (name: string) => import(join(root, "src", name + ".ts"));
  const parent = process.ppid;
  setInterval(() => { if (process.ppid !== parent) process.exit(1); }, 500).unref();
  await yieldToDictation(recording);
  let memory: { pushed_out_mb: number | null; decompressed_mb: number | null } | undefined;
  console.error = (...text: unknown[]) => {  // Only the fixes write this line; everything else stays quiet.
    const at = String(text[0]).indexOf('{"event":"recognizer_decode"');
    if (at >= 0) memory = JSON.parse(String(text[0]).slice(at));
  };
  const { acquireProcessLock, isCurrentProcessLockOwner } = await load("process-lock");
  const { parakeetServer, registerParakeetDaemonOwner } = await load("parakeet-server");
  const stt = await load("stt");
  process.on("exit", () => parakeetServer.killOnExit());
  process.on("SIGTERM", () => process.exit(143));
  if (dry) stt.WhisperCppBackend.prototype.transcribe = async () => { await sleep(60); return { text: "Whisper stand-in.", backend: "whisper-dry", durationMs: 60 }; };
  acquireProcessLock();
  if (!registerParakeetDaemonOwner() || !isCurrentProcessLockOwner()) throw new Error("The private daemon owner was refused");
  const backend = await stt.getBackend();
  const wake = side === "fixes" ? (await load("recognizer-wake")).wakeRecognizerAtRecordingStart : null;
  const decoded = (clip: { id: string }, start: number, result: { backend: unknown }): Decode => ({ clip: clip.id, ms: Math.round(performance.now() - start),
    by: String(result.backend).slice(0, 80), out_mb: memory?.pushed_out_mb ?? null, back_mb: memory?.decompressed_mb ?? null });
  /** One dictation: the recording takes as long as the clip (the fixes may wake the model there), then the release. */
  const dictate = async (n: number): Promise<Decode> => {
    const clip = CLIPS[n % CLIPS.length]!, waking = wake?.();
    await sleep(dry ? 20 : clip.seconds * 1_000);
    waking?.captureEnded();
    memory = undefined;
    const start = performance.now();
    return decoded(clip, start, await backend.transcribe(join(corpus, clip.id + ".wav")));
  };
  const started = performance.now();
  await parakeetServer.start();
  const load_ms = Math.round(performance.now() - started);
  const at = performance.now(), first = CLIPS[from % CLIPS.length]!;
  const fresh = decoded(first, at, await backend.transcribe(join(corpus, first.id + ".wav")));
  const quiet = [await dictate(from + 1), await dictate(from + 2)], tries: Decode[] = [], shares: number[] = [];
  let polishes = 0, busy = true, loop: Promise<unknown> = Promise.resolve();
  if (state === "lock") {
    unlinkSync(process.env.QA_VOICE_MCP_PID_PATH!);  // What macOS's nightly cleaner does, to this process's own file.
    tries.push(await dictate(from), await dictate(from + 1));
  } else {
    const stop = new AbortController();
    const text = "So we should move the meeting to Thursday, and ask Dana to bring the drawings for the new kitchen, because the old ones show the wrong wall. ".repeat(6);
    loop = (async () => { while (busy) {
      const answer = await fetch(process.env.SLOW_MAP_POLISH!, { method: "POST", signal: stop.signal, redirect: "error",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + credential },
        body: JSON.stringify({ model: process.env.SLOW_MAP_MODEL, temperature: 0, max_tokens: 600, messages: [{ role: "user", content: `Rewrite this in three long paragraphs, attempt ${polishes}:\n${text}` }] }) });
      if (!answer.ok) throw new Error("The polish server answered " + answer.status);
      await answer.json(); polishes++;
    } })().catch(error => { if (busy) { console.log(String(error)); process.exit(1); } });
    const share = setInterval(() => { void new Response(Bun.spawn(["/usr/sbin/ioreg", "-r", "-d", "1", "-c", "IOAccelerator"], { env: process.env, stdout: "pipe" }).stdout).text()
      .then(out => { const pct = /"Device Utilization %"=(\d+)/.exec(out); if (pct) shares.push(Number(pct[1])); }); }, 2_000);
    await sleep(dry ? 50 : 2_000);
    for (let n = from; n < to; n++) tries.push(await dictate(n));
    busy = false; clearInterval(share); stop.abort(); await loop;
  }
  const row: Row = { state, side, n: from, load_ms, fresh, quiet, tries, graphics_pct: shares.length ? median(shares) : null, polishes };
  await parakeetServer.shutdown();
  console.log("ROW " + JSON.stringify(row));
  process.exit(0);
}

// ---- the run ----
const option = (name: string) => { const at = Bun.argv.indexOf(name); return at < 0 ? undefined : Bun.argv[at + 1]; };
async function main() {
  const dry = Bun.argv.includes("--dry"), fixes = option("--fixes"), corpus = option("--corpus"), here = resolve(import.meta.dir, "..");
  if (!fixes || !existsSync(join(fixes, "src/recognizer-wake.ts"))) throw new Error("--fixes needs a checkout with the fixes");
  if (!corpus || CLIPS.some(clip => !existsSync(join(corpus, clip.id + ".wav")))) throw new Error("--corpus needs the folder of prepared clips");
  const name = option("--name") ?? "rows";
  if (!/^[a-z0-9-]{1,48}$/.test(name)) throw new Error("--name takes small letters, digits and dashes");
  const out = join(here, "docs.local/slow-map", dry ? "dry" : ""), scratch = join(here, ".build.noindex/map");
  mkdirSync(out, { recursive: true });
  // Serialize the entire resume decision, including dry-run deletion. Never
  // unlink the lock inode: the kernel releases it even on process exit.
  const lock = openSync(join(out, name + ".lock"), "a+", 0o600);
  try {
    const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    });
    try {
      const LOCK_EX = 2, LOCK_NB = 4;
      if (libc.symbols.flock(lock, LOCK_EX | LOCK_NB) !== 0) {
        throw new Error(`Cannot acquire the run lock for ${name}. Check whether another worker is already running.`);
      }
    } finally { libc.close(); }
    await run(name, dry, fixes, corpus, here, out, scratch);
  } finally { closeSync(lock); }
}

async function run(name: string, dry: boolean, fixes: string, corpus: string, here: string, out: string, scratch: string) {
  const homes = benchHomes(scratch, ["side-", "polish-"]);
  const file = join(out, name + ".jsonl"), about = join(out, name + ".run.json");
  if (dry && existsSync(file)) {  // A dry run starts afresh, but only over a dry run's own rows.
    if (!existsSync(about) || JSON.parse(readFileSync(about, "utf8")).dry !== true) throw new Error("These rows are not a dry run's. Use a new name.");
    unlinkSync(file);
  }
  const settings = settingsHash(), identity = () => ({ dry, today: sourceTree(here, "src", "scripts"), fixes: sourceTree(resolve(fixes), "src"),
    clips: Object.fromEntries(CLIPS.map(clip => [clip.id, sha256(readFileSync(join(corpus, clip.id + ".wav")))])), settings, bun: Bun.version });
  const mine = identity();
  bindRun(about, file, mine);
  cutTornLine(file);
  // Every try is a new process that reads the code again, so an edit during the run would mix two versions too.
  const unchanged = () => { if (JSON.stringify(identity()) !== JSON.stringify(mine)) { console.log("Stopped: the code or the clips changed during the run"); process.exit(1); } };
  const began = Date.now(), LAST = Date.parse(option("--until") ?? "9999-01-01");
  if (Number.isNaN(LAST)) throw new Error("--until takes a date and time");
  if (began > LAST) { console.log("No start after --until"); process.exit(LATE); }
  const end = Math.min(LAST, began + 21 * 60_000);
  const read = () => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Row) : [];
  let polish: { server: ReturnType<typeof Bun.spawn>; endpoint: string } | undefined, model = "";
  let credential: string | undefined;
  let helper: ReturnType<typeof Bun.spawn> | undefined;
  const endHelper = () => {  // It leads its own process group, so what it started ends with it.
    const group = helper?.pid;
    helper = undefined;
    if (group) try { process.kill(-group, "SIGTERM"); Bun.sleepSync(500); process.kill(-group, "SIGKILL"); } catch { /* All of it is gone. */ }
  };
  // After a side exits its private group can still contain a recognizer.
  // A group number is only for existence checks, never for termination.
  const writers = new Map<string, ReturnType<typeof Bun.spawn> | number>();
  function groupGone(group: number) {
    try { process.kill(-group, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  }
  function track(home: string, proc: ReturnType<typeof Bun.spawn>, ownGroup = false) {
    writers.set(home, proc);
    void proc.exited.then(() => {
      if (ownGroup && !groupGone(proc.pid)) writers.set(home, proc.pid);
      else writers.delete(home);
    }, () => {}); // Only a confirmed exit releases the home.
  }
  let stopping = false;
  function terminateWriters() {
    for (const proc of writers.values()) {
      if (typeof proc === "number") continue;
      try { proc.kill("SIGTERM"); } catch { /* Still require exit confirmation. */ }
    }
  }
  process.on("exit", () => {
    // A synchronous exit (for example, giving way to dictation) cannot await a writer.
    if (!stopping) terminateWriters();
    endHelper();
    for (const [home, writer] of writers) {
      if (typeof writer === "number" && groupGone(writer)) continue;
      homes.retain(home);
      console.error(`Child exit unconfirmed. Kept benchmark home ${home}`);
    }
    homes.cleanup();
  });
  async function stop(code: number) {
    if (stopping) return;
    stopping = true;
    terminateWriters();
    const deadline = performance.now() + 1000;
    const exits = [...writers.values()].flatMap(proc => typeof proc === "number" ? [] : [proc.exited]);
    await Promise.race([Promise.allSettled(exits), sleep(1000)]);
    while (writers.size && performance.now() < deadline) {
      for (const [home, writer] of writers) {
        if (typeof writer === "number" && groupGone(writer)) writers.delete(home);
      }
      if (writers.size) await sleep(20);
    }
    process.exit(code);
  }
  process.on("SIGTERM", () => void stop(143));
  process.on("SIGINT", () => void stop(130));
  const standIn = join(import.meta.dir, "release-to-text-standin.py"), shim = join(scratch, "standin-python");
  if (dry) { writeFileSync(shim, `#!/bin/sh\nexec /usr/bin/python3 "${standIn}" recognizer "${join(import.meta.dir, "dictation-manifest.json")}"\n`); chmodSync(shim, 0o755); }
  const missing = (job: Job) => !read().some(row => row.state === job.state && row.side === job.side && row.n === job.from);
  const recording = dry ? join(out, "recording") : undefined, look = jobs.some(missing) ? await yieldToDictation(recording) : async () => {};
  for (const job of jobs) {
    if (stopping) return;
    if (!missing(job)) continue;
    const inTime = () => { if (Date.now() >= end) { console.log("Time is up before", job); process.exit(LATE); } };
    inTime();
    const between = option("--between");  // Something else's turn, while no try of this run is under way. It gets the time that is left.
    if (between) {
      helper = Bun.spawn(["/bin/bash", between], { env: process.env, stdout: "ignore", stderr: "ignore", detached: true });
      const limit = setTimeout(endHelper, end - Date.now());
      await helper.exited;
      clearTimeout(limit);
      if (stopping) return;
      endHelper();  // Also what it left in the background: that would be in the next try's way.
      inTime();
    }
    if (job.state === "graphics" && !polish) {
      const home = homes.create("polish-");
      Object.assign(process.env, { VOICELAYER_STATE_DIR: join(home, "state"), VOICELAYER_TMP_ROOT: join(home, "tmp"), QA_VOICE_RECORDINGS_DIR: join(home, "archive") });
      const { startPrivateMLX, polishLaunch } = await import("./dictation-arm");
      model = (await import("../src/stt-polish")).DEFAULT_POLISH_MODEL;
      const launch = await polishLaunch({});  // The daemon's own command, on a free private port.
      if (stopping) return;
      polish = await startPrivateMLX(home, { log: false, launch, standIn: dry ? standIn : undefined,
        writerLock: homes.writer(home), onSpawn: server => track(home, server) }).catch(error => {
          if (!stopping) throw error;
          return undefined;
        });
      if (stopping) return;
      credential = launch.childEnv.VOICELAYER_POLISH_CREDENTIAL;
    }
    unchanged();
    const home = homes.create("side-"), root = job.side === "today" ? here : resolve(fixes);
    const at = (name: string) => join(home, name);
    for (const name of ["state", "archive", "tmp"]) mkdirSync(at(name));
    inTime();  // The polish server's start and the hashing take time too.
    const proc = Bun.spawn([process.execPath, "--no-env-file", import.meta.path, "--child"], { cwd: root, stdin: homes.writer(home), detached: true, stdout: "pipe", stderr: "ignore", env: { ...process.env,
      SLOW_MAP_JOB: JSON.stringify({ ...job, root, corpus: resolve(corpus), dry, recording }), ...(polish ? { SLOW_MAP_POLISH: polish.endpoint, SLOW_MAP_MODEL: model, VOICELAYER_POLISH_CREDENTIAL: credential } : {}),
      ...(dry ? { VOICELAYER_PARAKEET_PYTHON: shim } : {}), QA_VOICE_STT_BACKEND: "parakeet", VOICEBAR_PARENT_PID: String(process.pid), QA_VOICE_MCP_PID_PATH: at("daemon.pid"),
      VOICELAYER_STATE_DIR: at("state"), QA_VOICE_RECORDINGS_DIR: at("archive"), VOICELAYER_TMP_ROOT: at("tmp"), VOICELAYER_SOCKET_PATH: at("bar.sock"), VOICELAYER_MCP_SOCKET_PATH: at("mcp.sock") } });
    track(home, proc, true);
    homes.trackGroup(home, proc.pid);
    const text = await new Response(proc.stdout).text(), code = await proc.exited, line = text.split("\n").find(part => part.startsWith("ROW "));
    if (stopping) return;
    if (!line) { console.log(`${job.state} ${job.side} ${job.from} ended with ${code}:`, text.slice(0, 300)); return stop(code || 1); }
    unchanged();
    await look();  // A try with a dictation in it is not saved.
    if (stopping) return;
    appendFileSync(file, line.slice(4) + "\n");
    const row = JSON.parse(line.slice(4)) as Row;
    console.log(new Date().toTimeString().slice(0, 8), row.state, row.side, row.n, "load", row.load_ms, "fresh", row.fresh.ms, "out", row.fresh.out_mb, "quiet", row.quiet.map(d => d.ms), "tries", row.tries.map(d => [d.ms, d.by]), "graphics", row.graphics_pct, "polishes", row.polishes);
  }
  const rows = read(), of = (state: Row["state"], side: Side, pick: (row: Row) => number[]) => rows.filter(row => row.state === state && row.side === side).flatMap(pick);
  console.log("\n| State | Side | Tries | Median ms | Slowest ms | Over 1 s | Verdict |\n|---|---|---:|---:|---:|---:|---|");
  for (const [name, state, pick] of [["lock file gone, first", "lock", row => [row.tries[0]!.ms]], ["lock file gone, second", "lock", row => [row.tries[1]!.ms]],
    ["graphics chip busy", "graphics", row => row.tries.map(d => d.ms)], ["same process, quiet", "graphics", row => row.quiet.map(d => d.ms)]] as [string, Row["state"], (row: Row) => number[]][])
    for (const side of ["today", "fixes"] as const) { const ms = of(state, side, pick); console.log(`| ${name} | ${side} | ${ms.length} | ${Math.round(median(ms))} | ${Math.max(...ms)} | ${ms.filter(v => v > SLOW).length} | ${verdict(ms, side)} |`); }
  await stop(0);
}
if (import.meta.main) await (Bun.argv.includes("--child") ? child() : main());
