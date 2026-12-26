/**
 * One private worker of the "release to text" bench. It loads a recognizer and a polish server for each
 * distinct arm, then takes both arms of every clip through the product's own code (src/).
 *
 * The wait after release is imitated: it sleeps the product's 250 ms drain and half of its 50 ms poll.
 * The capture loop itself is not run here (`bench-dictation-m1.ts <name> realtime` runs it, at the pace
 * of the clip). Everything after it is the product's: archive, speech gates, recognizer, rules, polish.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { basename, join } from "node:path";
import { frozenPCM, type Clip } from "./dictation-corpus";
import { startPrivateMLX } from "./dictation-arm";
import { cutTornLine, DICTATION, sourceTree, yieldToDictation, type SourceTree } from "./bench-run";
import { shipsRecognizer } from "./dictation-realtime";
import { ARMS, passPlan, plainWords, readLines, runPair, type ArmName, type ArmSettings, type Level, type Pair, type PassLoad, type Ran, type Take } from "./release-to-text";

export const BUSY_WORKERS = 6;
export const BUSY_LIMIT_MS = 10 * 60_000;
export const CALM_IDLE = .55;
/** The worker's exit codes that are not failures: too busy for a calm pass, stopped for a dictation, load time used up. */
export const STOPPED = { busy: 75, dictation: DICTATION, limit: 77 } as const;
export interface Task {
  directory: string; clips: Clip[]; arms: Record<ArmName, ArmSettings>;
  // The checkout whose src/ each arm runs.
  code: Record<ArmName, string>;
  // What the saved rows say those checkouts hold; "new" only when it has its own.
  trees: { today: SourceTree; new?: SourceTree };
  // One mlx_lm.server for both arms, instead of the one the app would find on this Mac.
  polishServer?: string;
  // The user's own; this worker has a private one. Saved paths begin with ~ instead of it.
  homeFolder: string;
  level: Level; passes: number; beside: boolean; dry: boolean; calmWaitMs: number;
}

const sha = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
const coreTimes = () => cpus().reduce((sum, { times }) => ({
  idle: sum.idle + times.idle, all: sum.all + times.idle + times.user + times.nice + times.sys + times.irq }), { idle: 0, all: 0 });
function idleSince(start: ReturnType<typeof coreTimes>) {
  const now = coreTimes();
  return now.all > start.all ? (now.idle - start.idle) / (now.all - start.all) : 0;
}

/** Sets variables while `run` starts something that reads them, then puts the old ones back. */
async function withEnv<T>(values: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const before = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  try { return await run(); } finally {
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}

/** The command a checkout's daemon would launch its polish server with under these settings, never run
 * and never asked of 8080: the launch is refused at the moment it would start. */
export async function polishLaunch(settings: Record<string, string>, root = join(import.meta.dir, ".."), binary?: string) {
  const { ensureSTTPolishServer } = await import(join(root, "src/stt-polish-server")) as typeof import("../src/stt-polish-server");
  const env: Record<string, string> = { QA_VOICE_STT_POLISH: "on" };
  for (const [key, value] of Object.entries({ ...process.env, ...settings })) {
    // Either of these two names another owner's server, and then there is nothing to launch.
    if (value !== undefined && !["QA_VOICE_STT_POLISH_ENDPOINT", "QA_VOICE_STT_POLISH_SOCKET"].includes(key)) env[key] = value;
  }
  let command: string[] | undefined;
  const outcome = await ensureSTTPolishServer({ env, isEndpointReady: async () => false, startupTimeoutMs: 1, appendEvent: () => {}, log: () => {},
    ...(binary ? { findBinary: () => binary } : {}),
    spawn: args => { command ??= args; throw new Error("captured"); } }).then(status => status.status, error => String(error));
  if (!command) throw new Error("This checkout did not name a polish server to launch: " + outcome);
  const port = command.indexOf("--port");
  if (port < 0) throw new Error("The polish server's launch has no --port to replace");
  const args = [...command];
  args[port + 1] = "0";
  if (/^python/i.test(basename(args[0]!))) {
    const python = args.shift()!;
    while (/^-[uBI]+$/.test(args[0] ?? "")) args.shift();
    if (!args[0]?.endsWith(".py") && !existsSync(args[0] ?? "")) throw new Error("The polish server's launch is not a script");
    return { python, args };
  }
  return { python: readFileSync(args[0]!, "utf8").split("\n")[0]!.slice(2).trim(), args };
}

// One checkout's own modules, from its src/. Two checkouts in one process share only the private state folder.
async function product(root: string) {
  const load = (name: string) => import(join(root, "src", name));
  return {
    input: await load("input") as typeof import("../src/input"),
    physical: await load("physical-stop-input") as typeof import("../src/physical-stop-input"),
    processing: await load("processing-settings") as typeof import("../src/processing-settings"),
    server: await load("parakeet-server") as typeof import("../src/parakeet-server"),
    backend: await load("parakeet-backend") as typeof import("../src/parakeet-backend"),
    polish: await load("stt-polish") as typeof import("../src/stt-polish"),
    timings: await load("take-stage-timings") as typeof import("../src/take-stage-timings"),
  };
}

function startBusyWorkers(ms: number, dry: boolean) {
  // Each ends by itself at the limit, or as soon as this process is gone, however it went.
  const code = "import os,sys,time\nparent=int(sys.argv[1]);end=time.monotonic()+float(sys.argv[2])\n" +
    "while os.getppid()==parent and time.monotonic()<end:\n " + (dry ? "time.sleep(.05)" : "for _ in range(200000): pass");
  const workers = Array.from({ length: BUSY_WORKERS }, () => Bun.spawn(["/usr/bin/python3", "-I", "-c", code, String(process.pid), String(ms / 1000)],
    { env: process.env, stdin: "ignore", stdout: "ignore", stderr: "ignore" }));
  return { alive: () => workers.filter(worker => worker.exitCode === null).length,
    stop: () => workers.forEach(worker => { if (worker.exitCode === null) worker.kill("SIGKILL"); }) };
}

// Imported only by a fresh child with isolated HOME and state already installed.
export async function releaseToTextArm() {
  const home = process.env.HOME!;
  const parent = Number(process.env.BENCH_PARENT);
  if (process.env.VOICELAYER_STATE_DIR !== join(home, "state") || process.env.QA_VOICE_RECORDINGS_DIR !== join(home, "archive") ||
      process.env.VOICELAYER_TMP_ROOT !== join(home, "tmp") || process.ppid !== parent) throw new Error("Missing benchmark isolation");
  setInterval(() => { if (process.ppid !== parent) process.exit(1); }, 500).unref();
  const task: Task = JSON.parse(readFileSync(join(home, "task.json"), "utf8"));
  const file = (name: string) => join(task.directory, name);
  const look = await yieldToDictation(task.dry ? file("recording") : undefined);
  for (const name of ["pairs", "loads", "servers", "busy-time", "changed-words"]) cutTornLine(file(name + ".jsonl"));
  const lines = <T>(name: string) => existsSync(file(name)) ? readLines<T>(readFileSync(file(name), "utf8")) : [];

  const products = new Map<string, Awaited<ReturnType<typeof product>>>();
  for (const root of Object.values(task.code)) if (!products.has(root)) products.set(root, await product(root));
  // The imitated wait is this checkout's and the same for both arms, whatever wait either checkout ships.
  const { STOP_CAPTURE_DRAIN_MS, STOP_POLL_MS } = await import("../src/physical-stop-input");
  process.env.QA_VOICE_STT_POLISH = "on";

  type Product = Awaited<ReturnType<typeof product>>;
  type Recognizer = { command: string[]; engine: InstanceType<Product["server"]["ParakeetServer"]>; backend: InstanceType<Product["backend"]["ParakeetBackend"]> };
  type Polish = { server: ReturnType<typeof Bun.spawn>; endpoint: string; ran: string };
  const recognizers = new Map<string, Recognizer>(), polishers = new Map<string, Polish>();
  let busy: ReturnType<typeof startBusyWorkers> | undefined;
  // Also run from the exit handler, so a pass that is stopped and continued has a load line for each part.
  let endPass: (() => void) | undefined;
  const stop = () => {
    endPass?.();
    busy?.stop();
    for (const { engine } of recognizers.values()) engine.killOnExit();
    for (const { server } of polishers.values()) if (server.exitCode === null) server.kill();
  };
  process.on("exit", stop);
  process.on("SIGTERM", () => process.exit(143));
  process.on("SIGINT", () => process.exit(130));

  const standIn = join(import.meta.dir, "release-to-text-standin.py");
  const arms = {} as Record<ArmName, { product: Product; recognizer: Recognizer; polish: Polish; client: Record<string, string> }>;
  try {
    for (const name of ARMS) {
      const settings = task.arms[name], root = task.code[name], own = products.get(root)!;
      const r = root + JSON.stringify(settings.recognizer), p = root + JSON.stringify(settings.polish);
      if (!recognizers.has(r)) {
        // Chosen under the arm's own settings: two of them name the Python and the model, and nothing later can change that.
        const command = await withEnv(settings.recognizer, async () => own.server.parakeetCommand());
        if (!command) throw new Error("Configured Parakeet runtime or model missing");
        if (task.dry) command.splice(2, command.length - 2, standIn, "recognizer", join(import.meta.dir, "dictation-manifest.json"));
        const engine = new own.server.ParakeetServer({ command });
        // Whisper stepping in would be another recognizer's time, so it ends the run instead.
        const fallbackBackend = { name: "none", isAvailable: async () => false,
          transcribe: async (): Promise<never> => { throw new Error("The recognizer fell back to Whisper"); } };
        recognizers.set(r, { command, engine, backend: new own.backend.ParakeetBackend({ transcribe: path => engine.transcribe(path),
          unload: () => engine.unload(), isAvailable: () => true, fallbackBackend }) });
        await withEnv(settings.recognizer, () => engine.start());
      }
      if (!polishers.has(p)) {
        const launch = await polishLaunch(settings.polish, root, task.polishServer);
        const launched = basename(launch.args[0]!), tag = String(polishers.size);
        if (task.dry) launch.args.splice(0, launch.args.length, standIn, "polish");
        const { server, endpoint, version, mlx } = await startPrivateMLX(home, own.polish.DEFAULT_POLISH_MODEL, [], { launch, tag, env: { ...process.env, ...settings.polish } });
        polishers.set(p, { server, endpoint, ran: `${launched}, MLX-LM ${version} with MLX ${mlx}` });
        await own.polish.requestPolishWarmupOverHttp(endpoint, own.processing.processingEnv(), 120_000);
        // The launcher falls back to stock generation by itself, and then both arms would be the same.
        const copyAhead = /^copy-ahead .*$/m.exec(readFileSync(join(home, `mlx${tag}.log`), "utf8"))?.[0];
        appendFileSync(file("servers.jsonl"), JSON.stringify({ arm: name, launched, mlx_lm: version, mlx, ...(copyAhead ? { log: copyAhead } : {}) }) + "\n");
        if (!task.dry && /copy_ahead/.test(launched) && copyAhead !== "copy-ahead installed") throw new Error("The polish server started without copy-ahead: " + copyAhead);
      }
      arms[name] = { product: own, recognizer: recognizers.get(r)!, polish: polishers.get(p)!, client: settings.client };
    }
    // Everything both arms run is in memory now. An edit since the run was named would be another version under its name.
    const now = { today: sourceTree(task.code.today, "src", "scripts"), ...(task.trees.new ? { new: sourceTree(task.code.new, "src") } : {}) };
    if (JSON.stringify(now) !== JSON.stringify(task.trees)) throw new Error("The code changed while it was loading");
    console.log("Loaded", recognizers.size, "recognizer(s) and", polishers.size, "polish server(s):",
      [...polishers.values()].map(p => p.ran).join("; "));
    const shown = (path: string) => path.replace(task.homeFolder, "~");
    const ran = Object.fromEntries(ARMS.map(name => [name, { recognizer: arms[name].recognizer.command.filter(part => part.startsWith("/")).map(shown).join(" "), polish: arms[name].polish.ran }])) as Record<ArmName, Ran>;
    if (lines<Pair>("pairs.jsonl").some(pair => JSON.stringify(pair.ran) !== JSON.stringify(ran))) {
      console.log("Refused: the saved pairs were taken with another recognizer or polish server. Use a new name.");
      process.exitCode = 1;
      return;
    }

    const texts = new Map<ArmName, string>();
    const byId = new Map(task.clips.map(clip => [clip.id, clip]));
    const polishOf = ({ input, processing, timings }: Product, raw: string, path: string, result: { segments?: unknown; segmentsAudioSha256?: unknown }) => async () => {
      const env = processing.processingEnv();
      const boundary = input.shouldBuildBoundaryContext(raw, env)
        ? await timings.measureTakeStageAsync("dictionary_rules", () => input.buildBoundaryContext(path,
            result.segments as Parameters<typeof input.buildBoundaryContext>[1],
            result.segmentsAudioSha256 as Parameters<typeof input.buildBoundaryContext>[2], env)) : undefined;
      return input.finalizeTranscriptionResultForSurface(raw, "dictation", env, boundary);
    };
    const take = (name: ArmName, id: string): Promise<Take> => {
      const arm = arms[name], clip = byId.get(id)!;
      const { input, physical, processing, polish, timings: { TakeStageTimings, withTakeStageTimings, measureTakeStage, measureTakeStageAsync } } = arm.product;
      return withEnv({ ...arm.client, QA_VOICE_STT_POLISH_ENDPOINT: arm.polish.endpoint }, async () => {
        const pcm = frozenPCM(clip);
        const path = join(home, "tmp", clip.id + ".wav");
        const warm = await polish.warmPolishEndpoint(processing.processingEnv());
        if (warm.status !== "warmed" && process.env.QA_VOICE_STT_POLISH !== "off") throw new Error("The polish warm-up before a take ended as " + warm.status);
        const released = performance.now();
        await Bun.sleep((STOP_CAPTURE_DRAIN_MS + STOP_POLL_MS / 2) / (task.dry ? 10 : 1));
        const wait = performance.now() - released;
        const timing = new TakeStageTimings();
        const done = await withTakeStageTimings(timing, async () => {
          timing.captureEnded();
          const retained = input.createWavBuffer(pcm);
          const press = physical.physicalStopInput(pcm, true);
          const archive = input.archiveVoiceBarUntranscribedRecording({ audioBytes: retained, source: "voicebar", silenceMode: "quick",
            pushToEnd: true, durationMs: pcm.length / 32, transcribedDurationMs: press.pcmData.length / 32,
            backend: "not-transcribed", reason: "captured" });
          const energy = measureTakeStage("gates", () => input.evaluateNoSpeechGate(press.pcmData));
          const speech = await measureTakeStageAsync("gates", () => input.evaluatePushToEndSpeechGate(press.pcmData));
          if (!energy.allowed || !speech.detected) throw new Error("Speech gate rejected " + clip.id);
          input.retainLastCaptureForRecovery(retained, "dictation");
          input.linkRetainedCaptureToArchive(join(archive, "audio.wav"));
          writeFileSync(path, press.reason === "cut" ? input.createWavBuffer(press.pcmData) : retained);
          const result = await measureTakeStageAsync("decode", () => arm.recognizer.backend.transcribe(path));
          if (!shipsRecognizer(result.backend)) throw new Error("Another recognizer answered: " + String(result.backend).slice(0, 80));
          return { result, final: await polishOf(arm.product, result.text, path, result)() };
        });
        texts.set(name, done.final.text);
        const stages = timing.snapshot();
        const total = performance.now() - released;
        let beside: Take["beside"];
        if (task.beside && clip.seconds <= 20) {
          const recognitions: number[] = [];
          let polishing = true;
          const start = performance.now();
          const polished = polishOf(arm.product, done.result.text, path, done.result)().then(() => performance.now() - start).finally(() => { polishing = false; });
          while (polishing) {
            const at = performance.now();
            await arm.recognizer.backend.transcribe(path);
            recognitions.push(performance.now() - at);
          }
          beside = { polish: await polished, recognitions };
        }
        return { total, wait, recognition: stages.decode, polish: stages.polish, text: sha(done.final.text), words: sha(plainWords(done.final.text)), raw: sha(done.result.text),
          polish_status: done.final.polishStatus ?? "unknown", ...(beside ? { beside } : {}) };
      });
    };

    // The first take after a load is slow for reasons a user meets once, so each arm drops two: the shortest clip and one of about 20 s.
    const sorted = [...task.clips].sort((a, b) => a.seconds - b.seconds);
    const primers = [sorted[0]!, sorted.filter(clip => clip.seconds <= 20).at(-1)!];
    for (const name of ARMS) for (const clip of primers) await take(name, clip.id);

    let limit = Infinity;
    const used = lines<{ ms: number }>("busy-time.jsonl").reduce((sum, line) => sum + line.ms, 0);
    const started = performance.now();
    if (task.level === "loaded") {
      const left = BUSY_LIMIT_MS - used;
      if (left <= 0) { console.log("The 10 minutes of load are used up for this run"); process.exitCode = STOPPED.limit; return; }
      busy = startBusyWorkers(left, task.dry);
      limit = started + left;
      process.on("exit", () => appendFileSync(file("busy-time.jsonl"), JSON.stringify({ ms: Math.round(performance.now() - started) }) + "\n"));
    }
    for (let pass = 0; pass < task.passes; pass++) {
      const saved = new Set(lines<Pair>("pairs.jsonl").filter(p => p.level === task.level && p.pass === pass).map(p => p.id));
      const plan = passPlan(task.clips.map(clip => clip.id), pass).filter(entry => !saved.has(entry.id));
      if (!plan.length) continue;
      const settled = performance.now() + task.calmWaitMs;
      let idle: number;
      for (;;) {
        const sample = coreTimes();
        await Bun.sleep(task.dry ? 300 : 3000);
        idle = idleSince(sample);
        if (task.dry || task.level !== "calm" || idle >= CALM_IDLE || performance.now() > settled) break;
      }
      const load: PassLoad = { level: task.level, pass, idle_before: idle, idle_during: null, load1_before: loadavg()[0]!, load1_after: null };
      console.log(`${task.level} pass ${pass + 1}: ${Math.round(idle * 100)}% idle, load ${load.load1_before.toFixed(1)}`);
      if (!task.dry && task.level === "calm" && idle < CALM_IDLE) {
        console.log(`Refused: a calm pass needs ${CALM_IDLE * 100}% idle`);
        process.exitCode = STOPPED.busy;
        return;
      }
      const during = coreTimes();
      endPass = () => {
        endPass = undefined;
        load.idle_during = idleSince(during);
        load.load1_after = loadavg()[0]!;
        appendFileSync(file("loads.jsonl"), JSON.stringify(load) + "\n");
        console.log(`${task.level} pass ${pass + 1} ended: ${Math.round(load.idle_during * 100)}% idle during, load ${load.load1_after.toFixed(1)}`);
      };
      try {
        for (const entry of plan) {
          const pair = await runPair(entry, task.level, pass, take);
          await look();  // A pair with a dictation in it is not saved.
          if (pair.today.words !== pair.new.words) {  // Public clips, so the texts themselves may be kept.
            appendFileSync(file("changed-words.jsonl"), JSON.stringify({ level: task.level, pass, id: entry.id, today: texts.get("today"), new: texts.get("new") }) + "\n");
          }
          if (busy && (performance.now() > limit || busy.alive() !== BUSY_WORKERS)) {
            console.log("Stopped: the 10 minutes of load are over, or a busy worker ended early");
            process.exitCode = STOPPED.limit;
            return;
          }
          appendFileSync(file("pairs.jsonl"), JSON.stringify({ ...pair, ran }) + "\n");
        }
      } finally {
        endPass?.();
      }
    }
  } finally {
    busy?.stop();
    for (const { engine } of recognizers.values()) await engine.shutdown().catch(() => {});
    stop();
    await Promise.all([...polishers.values()].map(({ server }) => server.exited));
  }
}
