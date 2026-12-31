/**
 * "Release to text" on this Mac, calm and busy: two arms of the same code, clip by clip.
 *
 *   bun --no-env-file scripts/bench-release-to-text.ts NAME [--level calm|loaded] [--passes 3]
 *     [--today TARGET:NAME=value] [--new TARGET:NAME=value] [--new-code CHECKOUT] [--polish-server FILE] [--beside] [--dry]
 *   bun --no-env-file scripts/bench-release-to-text.ts NAME --report
 *
 * --new-code runs the new arm from another checkout's src/; the bench itself and the clips stay this one's.
 * --polish-server names the mlx_lm.server of both arms; without it each arm takes the first the app would find.
 * The worker has an empty home folder, so Python packages in the user's own folder are not seen by that one.
 * TARGET is recognizer, polish or client. With no --new, both arms are today's code and the
 * difference is the bench's own noise. A second start with the same words continues the run.
 * Models, sockets, state and archive are private. Nothing is sent to 8080 or 8880.
 * Exit 75: not calm enough. 76: a dictation is running. 77: the ten minutes of load are used up.
 */
import { dlopen, FFIType } from "bun:ffi";
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { benchHomes } from "./bench-homes";
import { isolatedWorker } from "./bench-dictation-m1";
import { dictating, sourceTree, treeName } from "./bench-run";
import { corpus } from "./dictation-corpus";
import { ARMS, clipsByPass, LEVELS, parseSettings, readLines, report, TARGETS, type ArmName, type ArmSettings, type Level, type Pair, type PassLoad } from "./release-to-text";
import { STOPPED, type Task } from "./release-to-text-arm";

const project = resolve(import.meta.dir, "..");
const root = join(project, ".build.noindex");

export function parseArgs(argv: string[]) {
  const [name, ...rest] = argv;
  if (!/^[a-z0-9-]{1,48}$/.test(name ?? "")) throw new Error("Expected a run name of small letters, digits and dashes");
  const options = { name: name!, level: "calm" as Level, passes: 3, today: [] as string[], new: [] as string[], beside: false, dry: false, report: false, newCode: undefined as string | undefined, polishServer: undefined as string | undefined };
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i]!;
    if (flag === "--beside" || flag === "--dry" || flag === "--report") { options[flag.slice(2) as "beside" | "dry" | "report"] = true; continue; }
    const value = rest[++i];
    if (value === undefined) throw new Error("Missing value for " + flag);
    if (flag === "--level" && LEVELS.includes(value as Level)) options.level = value as Level;
    else if (flag === "--passes" && /^[1-9]$/.test(value)) options.passes = Number(value);
    else if (flag === "--today") options.today.push(value);
    else if (flag === "--new") options.new.push(value);
    else if (flag === "--new-code") options.newCode = resolve(value);
    else if (flag === "--polish-server") options.polishServer = resolve(value);
    else throw new Error("Unknown option: " + flag);
  }
  return { ...options, arms: { today: parseSettings(options.today), new: parseSettings(options.new) } };
}

/** A setting this checkout never reads would compare today with today and call it a result. */
export function unknownSettings(arms: Record<ArmName, ArmSettings>, sources: Record<ArmName, string[]>): string[] {
  return [...new Set(ARMS.flatMap(arm => TARGETS.flatMap(target => Object.keys(arms[arm][target]))
    .filter(name => /^(VOICELAYER|QA_VOICE)_/.test(name) && !sources[arm].some(source => source.includes(name)))))];
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const directory = join(project, "docs.local/release-to-text", options.name);
  const file = (name: string) => join(directory, name);
  const saved = <T>(name: string) => existsSync(file(name)) ? readLines<T>(readFileSync(file(name), "utf8")) : [];
  const show = () => {
    const config = JSON.parse(readFileSync(file("config.json"), "utf8"));
    const arm = (settings: ArmSettings) => TARGETS.flatMap(target => Object.entries(settings[target]).map(([k, v]) => `${target}:${k}=${v}`)).join(" ") || "no setting";
    const text = report({ pairs: saved<Pair>("pairs.jsonl"), loads: saved<PassLoad>("loads.jsonl"), clips: config.clips, header: [
      `# Release to text: ${options.name}${config.dry ? " (DRY: stand-ins, no real time in here)" : ""}`, "",
      `${config.cpu}, commit ${treeName(config)}. Today: ${arm(config.arms.today)}. New: ${config.newCode ? `the code of ${treeName(config.newCode)}, ` : ""}${arm(config.arms.new)}.`,
      ...(config.polishServer ? [`Both arms use the polish server ${config.polishServer.replace(homedir(), "~")}.`] : []),
      ...new Set(saved<{ arm: string; mlx_lm: string; mlx: string; log?: string }>("servers.jsonl")
        .map(s => `Polish server first started for the ${s.arm} arm, by its own start: MLX-LM ${s.mlx_lm} with MLX ${s.mlx}${s.log ? `, "${s.log}"` : ""}.`)),
      "The wait after release is imitated and the same for both arms: a 250 ms drain plus half of a 50 ms poll.",
    ] });
    writeFileSync(file("report.md"), text);
    console.log(text);
  };
  if (options.report) return show();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  // Keep the same inode across restarts. The kernel releases the lock when both processes exit.
  const lock = openSync(file("run.lock"), "a+", 0o600);
  const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  });
  const LOCK_EX = 2, LOCK_NB = 4;
  if (symbols.flock(lock, LOCK_EX | LOCK_NB) !== 0) throw new Error("A worker is already running under this name. Wait for it to finish.");
  if (existsSync(file("pairs.jsonl")) && !existsSync(file("config.json"))) {
    throw new Error("pairs.jsonl exists without config.json. Use a new run name.");
  }
  const pairs = saved<Pair>("pairs.jsonl");
  for (const level of LEVELS) clipsByPass(pairs, level);
  const homes = benchHomes(root, ["release-to-text-"]);

  if (await dictating(options.dry ? file("recording") : undefined)) { console.log("Not started: a dictation is running"); process.exitCode = STOPPED.dictation; return; }
  const code = { today: project, new: options.newCode ?? project };
  const read = (root: string) => [...new Bun.Glob("*.{ts,py}").scanSync({ cwd: join(root, "src") })].map(name => readFileSync(join(root, "src", name), "utf8"));
  const sources = { today: read(code.today), new: read(code.new) };
  const unknown = unknownSettings(options.arms, sources);
  if (unknown.length) throw new Error("The arm's checkout does not read " + unknown.join(", ") + ", so the setting would do nothing");
  const clips = (await corpus(root)).map(({ id, seconds, sha256 }) => ({ id, seconds, sha256 }));
  const trees = { today: sourceTree(project, "src", "scripts"), ...(options.newCode ? { new: sourceTree(options.newCode, "src") } : {}) };
  const config = JSON.stringify({ ...trees.today, ...(trees.new ? { newCode: trees.new } : {}), ...(options.polishServer ? { polishServer: options.polishServer } : {}),
    cpu: execFileSync("/usr/sbin/sysctl", ["-n", "machdep.cpu.brand_string"]).toString().trim(), bun: Bun.version,
    arms: options.arms, beside: options.beside, dry: options.dry, clips }, null, 2);
  if (!existsSync(file("config.json"))) writeFileSync(file("config.json"), config, { flag: "wx" });
  if (readFileSync(file("config.json"), "utf8") !== config) throw new Error("The code, arms or clips changed since this run began. Use a new name.");

  const taskClips = await corpus(root);
  let child: ReturnType<typeof Bun.spawn> | undefined;
  const stop = () => { if (child?.exitCode === null) child.kill("SIGTERM"); };
  process.on("exit", () => { stop(); homes.cleanup(); });
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, stop);
  const { home, env } = isolatedWorker("release-to-text-", {
    VOICELAYER_STT_POLISH_WARMUP_TIMEOUT_MS: "30000",
    ...(options.dry ? { DRY_MS: "20" } : {}),
  }, { processing: false, createHome: homes.create });
  const task: Task = { directory, clips: taskClips, arms: options.arms, code, trees, polishServer: options.polishServer, level: options.level, passes: options.passes,
    homeFolder: homedir(), beside: options.beside, dry: options.dry, calmWaitMs: 180_000 };
  writeFileSync(join(home, "task.json"), JSON.stringify(task));
  // Allowlist only: no user token, live path, dotenv, saved setting or personal word reaches the worker.
  // Its log can carry text, so only its own numbered lines are shown and errors are cut short.
  // The worker reads no stdin. Inherit the lock there so it survives a parent crash until the worker stops.
  child = Bun.spawn([process.execPath, "--no-env-file", "-e", 'import {releaseToTextArm} from "./scripts/release-to-text-arm"; await releaseToTextArm()'],
    { cwd: project, env, stdin: lock, stdout: "inherit", stderr: Bun.file(join(home, "worker.log")) });
  const status = await child.exited;
  if (existsSync(file("pairs.jsonl"))) show();
  const stopped = Object.values(STOPPED).includes(status as 75);
  if (status !== 0 && !stopped) console.error(`The worker ended with ${status}. Its private log is discarded.`);
  process.exitCode = status;
}

if (import.meta.main) await main();
