import { expect, test } from "bun:test";
import { cpSync, readdirSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import manifest from "../scripts/dictation-manifest.json";
import { jobs, median, verdict } from "../scripts/slow-map";
import { benchHomes } from "../scripts/bench-homes";
import { testTmp } from "../src/__tests__/setup/test-tmp";

test("half of the tries over a second explains a state; a fix needs all of them under it and a fast median", () => {
  expect(verdict([1_200, 1_100, 300, 200], "today")).toBe("explains");
  expect(verdict([1_200, 1_000, 300, 200], "today")).toBe("does not explain");
  expect(verdict([300, 350, 900], "fixes")).toBe("fixes");
  expect(verdict([300, 350, 1_001], "fixes")).toBe("does not fix");
  expect(verdict([400, 400, 400], "fixes")).toBe("does not fix");
  expect(verdict([], "today")).toBe("not measured");
  expect(median([3, 1, 2, 10])).toBe(2.5);
});

test("both sides get the same tries: 5 with the lock file gone, 10 with the graphics chip busy", () => {
  const tries = (state: string, side: string) => jobs.filter(job => job.state === state && job.side === side)
    .flatMap(job => Array.from({ length: job.to - job.from }, (_, i) => job.from + i)).sort((a, b) => a - b);
  for (const side of ["today", "fixes"]) {
    expect(tries("lock", side)).toEqual([0, 1, 2, 3, 4]);
    expect(tries("graphics", side)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  }
});

// The real script in a throwaway checkout, so its rows are not this checkout's. No model: either every row is
// already there, or the run ends before the first one.
const git = (root: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: root, env: process.env });
function checkout(name: string, source: string): string {
  const root = testTmp("slow-map", name);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src/recognizer-wake.ts"), source);
  git(root, "init", "-q"); git(root, "add", "src"); git(root, "commit", "-q", "-m", "x");
  return root;
}
function bench(name: string) {
  const here = checkout(name, "// today");
  cpSync(resolve(import.meta.dir, "../scripts"), join(here, "scripts"), { recursive: true });
  const corpus = join(here, "clips"), out = join(here, "docs.local/slow-map"), dry = join(out, "dry");
  mkdirSync(corpus); mkdirSync(dry, { recursive: true });
  for (const clip of manifest) writeFileSync(join(corpus, clip.id + ".wav"), clip.id);
  const start = (fixes: string, ...more: string[]) => Bun.spawn([process.execPath, "--no-env-file", join(here, "scripts/slow-map.ts"), "--fixes", fixes, "--corpus", corpus, ...more],
    { env: process.env, stdout: "pipe", stderr: "pipe" });
  const run = async (fixes: string, ...more: string[]) => {
    const child = start(fixes, ...more);
    const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code, text: out + error };
  };
  return { here, corpus, out, dry, start, run };
}
const finished = jobs.map(job => JSON.stringify({ state: job.state, side: job.side, n: job.from, load_ms: 1, fresh: { ms: 1 }, quiet: [{ ms: 100 }, { ms: 100 }],
  tries: Array.from({ length: Math.max(2, job.to - job.from) }, () => ({ ms: job.side === "today" ? 2_000 : 90 })), graphics_pct: null, polishes: 0 }) + "\n").join("");

test("a failed side leaves no worker home", async () => {
  const { here, run } = bench("missing-source");
  // This checkout deliberately lacks the recognizer implementation.
  const result = await run(here, "--dry");
  expect(result.code).toBe(1);
  expect(result.text).toContain("ended with");
  expect(readdirSync(join(here, ".build.noindex/map")).filter(name => name.startsWith("side-"))).toEqual([]);
}, 60_000);

for (const [signal, code, delay, target] of [
  ["SIGTERM", 143, 120, "side"], ["SIGINT", 130, 120, "side"],
  ["SIGTERM", 143, 1600, "side"], ["SIGINT", 130, 120, "polish"],
  ["SIGINT", 130, 1600, "both"],
  ["SIGTERM", 143, 120, "nested"], ["SIGINT", 130, 120, "nested"],
  ["SIGTERM", 143, 1600, "nested"],
] as const) {
  test(`stop signal ${signal} during a ${delay} ms final write by ${target}`, async () => {
    const { here, start } = bench(`stop-${signal}-${delay}-${target}`);
    const trace = join(here, "trace");
    const writer = (polish: boolean, path: string, ms: number) => `
      import { appendFileSync, existsSync, writeFileSync } from "node:fs";
      import { dirname, join } from "node:path";
      const home = dirname(${polish ? "process.argv[4]" : "process.env.QA_VOICE_MCP_PID_PATH"});
      const note = event => appendFileSync(${JSON.stringify(path)}, event + "\\n");
      process.on("exit", () => note(existsSync(home) ? "exit" : "removed before exit"));
      const parent = process.ppid;
      process.once("SIGTERM", async () => {
        ${target === "nested" ? 'while (process.ppid === parent) await Bun.sleep(10); note("side exited");' : ""}
        note("stop");
        Bun.sleepSync(${ms});
        try { writeFileSync(join(home, "last"), "done"); note("write"); }
        catch { note("home gone"); }
        process.exit(0);
      });
      setTimeout(() => process.exit(2), 3500);
      writeFileSync(${JSON.stringify(path + "-home")}, home);
      note("ready");
      ${polish && target === "both" ? 'writeFileSync(process.argv[4], JSON.stringify({ pid: process.pid, port: 54321 }));' : ""}
      await new Promise(() => {});
    `;
    // Hold the side inside its first import, or finish the lock rows and stop the
    // polish writer between spawn and readiness. Neither path loads a backend.
    if (target === "side") writeFileSync(join(here, "src/process-lock.ts"), writer(false, trace, delay));
    else if (target === "nested") {
      writeFileSync(join(here, "src/writer.ts"), writer(false, trace, delay));
      writeFileSync(join(here, "src/process-lock.ts"), `
        const nested = Bun.spawn([process.execPath, "--no-env-file", import.meta.dir + "/writer.ts"],
          { env: process.env, stdout: "ignore", stderr: "ignore" });
        process.on("exit", () => nested.kill("SIGTERM"));
        process.once("SIGTERM", () => process.exit(143));
        setTimeout(() => process.exit(2), 4500);
        await nested.exited;
        process.exit(1);
      `);
    } else {
      const stub = (name: string, text: string) => writeFileSync(join(here, "src", name + ".ts"), text);
      stub("process-lock", `
        const { state, side, from } = JSON.parse(process.env.SLOW_MAP_JOB);
        if (state === "graphics") await import("./side");
        console.log("ROW " + JSON.stringify({ state, side, n: from, fresh: {}, quiet: [], tries: [] }));
        process.exit(0);
      `);
      stub("side", writer(false, trace, delay));
      stub("writer", writer(true, target === "both" ? trace + "-polish" : trace, 120));
      stub("stt-decode-benchmark", "export const normalizeWords = () => [];");
      stub("take-stage-timings", "export const TakeStageTimings = {}, withTakeStageTimings = {}, measureTakeStage = {}, measureTakeStageAsync = {};");
      stub("stt-polish", "export const DEFAULT_POLISH_MODEL = 'stub', bindPolishLaunch = () => {};");
      stub("processing-settings", "export const processingEnv = () => ({});");
      stub("stt-polish-server", `
        export const findPolishServerBinary = () => process.execPath;
        export const polishLaunchSpec = () => ({ args: [process.execPath, import.meta.dir + "/writer.ts"], childEnv: process.env });
      `);
    }
    const events = () => existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n") : [];
    const proc = start(here, "--dry");
    const output = new Response(proc.stderr).text();
    try {
      for (let i = 0; i < 180 && !events().includes("ready"); i++) await Bun.sleep(20);
      expect(events()).toEqual(["ready"]);
      const scratch = join(here, ".build.noindex/map");
      const home = readFileSync(trace + "-home", "utf8");
      expect(home.startsWith(join(scratch, target === "polish" ? "polish-" : "side-"))).toBe(true);
      proc.kill(signal);
      expect(await Promise.race([proc.exited, Bun.sleep(2500).then(() => -1)])).toBe(code);
      const retained = existsSync(home);
      const atReturn = events();
      if (target === "both") {
        expect(readFileSync(trace + "-polish", "utf8")).toBe("ready\nstop\nwrite\nexit\n");
        expect(readdirSync(scratch).filter(name => /^(side|polish)-/.test(name))).toEqual([home.slice(scratch.length + 1)]);
      }
      if (retained) benchHomes(scratch, ["side-", "polish-"]); // Another run starts during the late write.
      for (let i = 0; i < 100 && !events().includes("exit"); i++) await Bun.sleep(20);
      expect(events()).toEqual(["ready", ...(target === "nested" ? ["side exited"] : []), "stop", "write", "exit"]);
      expect(retained).toBe(delay > 1000);
      const warnings = (await output).trim().split("\n").filter(Boolean);
      if (retained) {
        expect(atReturn).not.toContain("write");
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain(home);
        expect(readFileSync(join(home, "last"), "utf8")).toBe("done");
      } else {
        expect(readdirSync(scratch).filter(name => /^(side|polish)-/.test(name))).toEqual([]);
        expect(atReturn).toContain("exit");
        expect(warnings).toEqual([]);
      }
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
    }
  }, 9000);
}

test("a dictation keeps the first try from starting", async () => {
  const { dry, run } = bench("dictation"), fixes = checkout("dictation-fix", "// one");
  writeFileSync(join(dry, "recording"), "");  // stands for the recorder's process in a dry run
  const { code, text } = await run(fixes, "--dry");
  expect([code, text.trim(), existsSync(join(dry, "rows.jsonl"))]).toEqual([76, "Stopped: a dictation is running", false]);
}, 60_000);

/** A helper that would take a minute, with a child of its own that ignores a polite stop. */
function helper(root: string) {
  const script = join(root, "between.sh"), log = join(root, "pids");
  writeFileSync(script, `/bin/bash -c 'trap "" TERM; echo $$ >> "${log}"; for i in $(seq 600); do sleep 0.1; done' &\necho $$ >> "${log}"\nwait\n`);
  const pids = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(Number) : [];
  return { script, pids, alive: () => pids().filter(pid => { try { process.kill(pid, 0); return true; } catch { return false; } }) };
}
async function until(done: () => boolean) {
  for (const end = Date.now() + 10_000; !done(); await Bun.sleep(20)) if (Date.now() > end) throw new Error("It never came to that");
}

test("the helper between two tries ends with the time that is left, and no try starts after it", async () => {
  const { here, dry, run } = bench("late"), fixes = checkout("late-fix", "// one"), between = helper(here);
  const began = Date.now(), { code, text } = await run(fixes, "--dry", "--until", new Date(began + 4_000).toISOString(), "--between", between.script);
  expect([code, text.includes("Time is up"), existsSync(join(dry, "rows.jsonl"))]).toEqual([75, true, false]);
  expect(between.pids().length).toBe(2);
  await until(() => !between.alive().length);
  expect(Date.now() - began).toBeLessThan(15_000);
}, 90_000);

test("the helper and what it started end with the run", async () => {
  const { here, dry, start } = bench("stopped"), fixes = checkout("stopped-fix", "// one"), between = helper(here);
  const child = start(fixes, "--dry", "--between", between.script);
  await until(() => between.pids().length === 2);
  writeFileSync(join(dry, "recording"), "");
  expect(await child.exited).toBe(76);
  await until(() => !between.alive().length);
}, 90_000);

test("what a helper leaves behind ends when it returns, before the next try", async () => {
  const { here, run } = bench("returned"), fixes = checkout("returned-fix", "// one"), between = helper(here);
  writeFileSync(between.script, readFileSync(between.script, "utf8").replace(/wait\n$/, `until [ $(wc -l < "${join(here, "pids")}") -eq 2 ]; do sleep 0.05; done\n`));
  // This throwaway checkout has no recognizer, so the first try itself fails at once.
  expect((await run(fixes, "--dry", "--between", between.script)).text).toContain("lock today 0 ended with 1");
  expect([between.pids().length, between.alive()]).toEqual([2, []]);
}, 60_000);

test("no try starts when the time ran out while it was being prepared", async () => {
  const { here, run } = bench("prepared"), fixes = checkout("prepared-fix", "// one"), slow = join(here, "slow");
  const bin = join(here, "bin"), path = process.env.PATH, script = join(here, "between.sh");
  mkdirSync(bin);  // The first git call after the helper takes longer than the time that is left.
  writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ -e "${slow}" ]; then rm "${slow}"; sleep 6; fi\nexec "${Bun.which("git")}" "$@"\n`, { mode: 0o755 });
  writeFileSync(script, `touch "${slow}"\n`);
  process.env.PATH = bin + ":" + path;
  try {
    const { code, text } = await run(fixes, "--dry", "--until", new Date(Date.now() + 5_000).toISOString(), "--between", script);
    expect([code, text.trim().slice(0, 17)]).toEqual([75, "Time is up before"]);
  } finally { process.env.PATH = path; }
}, 60_000);

test("a dry run and a real run never share rows, whatever their names", async () => {
  const { dry, out, run } = bench("modes"), fixes = checkout("modes-fix", "// one"), early = ["--until", "2020-01-01T00:00"];
  await run(fixes, "--name", "dry-x", ...early);
  writeFileSync(join(out, "dry-x.jsonl"), finished);
  await run(fixes, "--dry", "--name", "x", ...early);
  expect(existsSync(join(out, "dry-x.jsonl"))).toBe(true);
  expect(readFileSync(join(out, "dry-x.jsonl"), "utf8")).toBe(finished);
  // Moved by hand into the other mode's place, rows still say which mode they come from.
  for (const end of ["jsonl", "run.json"]) cpSync(join(out, "dry-x." + end), join(dry, "y." + end));
  expect((await run(fixes, "--dry", "--name", "y", ...early)).text).toContain("not a dry run's");
  expect(readFileSync(join(dry, "y.jsonl"), "utf8")).toBe(finished);
  await run(fixes, "--dry", "--name", "z", ...early);
  writeFileSync(join(out, "z.jsonl"), finished);
  cpSync(join(dry, "z.run.json"), join(out, "z.run.json"));
  const { code, text } = await run(fixes, "--name", "z");
  expect([code, text.includes("| Verdict |"), text.includes("belong to another run")]).toEqual([1, false, true]);
}, 60_000);

test("saved rows never decide for other code, other clips or other settings", async () => {
  const { here, corpus, out, run } = bench("bound"), first = checkout("first-fix", "// one"), other = checkout("other-fix", "// two");
  // A run that is over before its first row still says what its rows belong to.
  expect((await run(first, "--until", "2020-01-01T00:00")).code).toBe(75);
  writeFileSync(join(out, "rows.jsonl"), finished);
  const same = await run(first);
  expect(same.text).toContain("| lock file gone, first | fixes | 5 | 90 | 90 | 0 | fixes |");
  expect(same.code).toBe(0);
  const refused = async (what: string, result: Promise<{ code: number; text: string }>) => {
    const { code, text } = await result;
    expect({ what, code: code !== 0, verdict: text.includes("| Verdict |"), why: text.includes("belong to another run") }).toEqual({ what, code: true, verdict: false, why: true });
  };
  await refused("another checkout", run(other));
  writeFileSync(join(first, "src/recognizer-wake.ts"), "// one, edited");
  await refused("the same commit, edited", run(first));
  git(first, "checkout", "-q", "--", "src");
  writeFileSync(join(here, "src/recognizer-wake.ts"), "// today, edited");
  await refused("this checkout, edited", run(first));
  git(here, "checkout", "-q", "--", "src");
  const clip = manifest.find(clip => clip.seconds >= 5 && clip.seconds <= 10)!.id + ".wav";
  writeFileSync(join(corpus, clip), "other sound");
  await refused("another clip", run(first));
  writeFileSync(join(corpus, clip), clip.slice(0, -4));
  process.env.VOICELAYER_PARAKEET_PYTHON_FOR_THIS_TEST = "x";
  try { await refused("another setting", run(first)); } finally { delete process.env.VOICELAYER_PARAKEET_PYTHON_FOR_THIS_TEST; }
  // A stop in the middle of a write leaves half a line. It is cut off, and the whole rows stay.
  writeFileSync(join(out, "rows.jsonl"), finished + '{"state":"lo');
  expect((await run(first)).code).toBe(0);
  expect(readFileSync(join(out, "rows.jsonl"), "utf8")).toBe(finished);
}, 60_000);
