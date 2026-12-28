// The "release to text" bench started for real in a throwaway checkout and home folder, with its --dry stand-ins:
// no model, no microphone, no live path. Every clip is the same two seconds of tracked speech.
import { beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { appendFileSync, readdirSync, chmodSync, cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { benchHomes } from "../scripts/bench-homes";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { testTmp } from "../src/__tests__/setup/test-tmp";

const project = resolve(import.meta.dir, ".."), base = testTmp("release-to-text"), here = join(base, "checkout"), home = join(base, "home");
const input = join(here, "src/input.ts");
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: here, env: process.env });
/** A Python that notes each start beside itself; the version files are what the bench asks a polish server for. */
function python(name: string): string {
  const path = join(home, name);
  writeFileSync(path, `#!/bin/sh\necho $$ >> "$0.log"\nPYTHONPATH="${join(home, "packages")}" exec /usr/bin/python3 "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}
/** Every process a stand-in Python was started as, so far. */
const started = (name: string) => existsSync(join(home, name + ".log")) ? readFileSync(join(home, name + ".log"), "utf8").trim().split("\n").map(Number) : [];
const everything = () => [...started("python-saved"), ...started("python3")];
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(done: () => boolean) {
  for (const end = Date.now() + 20_000; !done(); await Bun.sleep(20)) if (Date.now() > end) throw new Error("It never came to that");
}
let polishServer = "";

function setUp() {
  const speech = readFileSync(join(project, "src/__tests__/fixtures/golden-punctuation.wav"));
  const clip = { reference: "The library opens at nine", voice: "x", seconds: (speech.length - 44) / 32_000, sha256: new Bun.CryptoHasher("sha256").update(speech).digest("hex") };
  const clips = Array.from({ length: 40 }, (_, i) => ({ id: "synthetic-" + i, ...clip }));
  for (const folder of ["corpus", "home/packages/mlx_lm-1.dist-info", "home/packages/mlx-2.dist-info", "home/.local/state/voicelayer", "home/.cache/voicelayer/models/parakeet-tdt-0.6b-v3"]) mkdirSync(join(base, folder), { recursive: true });
  for (const { id } of clips) writeFileSync(join(base, "corpus", id + ".wav"), speech);
  writeFileSync(join(home, "packages/mlx_lm-1.dist-info/METADATA"), "Name: mlx-lm\nVersion: 1\n");
  writeFileSync(join(home, "packages/mlx-2.dist-info/METADATA"), "Name: mlx\nVersion: 2\n");
  for (const file of ["config.json", "model.safetensors", "tokenizer.model"]) writeFileSync(join(home, ".cache/voicelayer/models/parakeet-tdt-0.6b-v3", file), "x");
  writeFileSync(join(home, ".local/state/voicelayer/stt-settings.json"), JSON.stringify({ version: 1, recognizer: "parakeet" }));
  writeFileSync(join(home, ".local/state/voicelayer/parakeet-runtime.json"), JSON.stringify({ version: 1, python: python("python-saved") }));
  polishServer = join(home, "mlx_lm.server");
  writeFileSync(polishServer, `#!${python("python3")}\n`);
  chmodSync(polishServer, 0o755);
  cpSync(join(project, "src"), join(here, "src"), { recursive: true, filter: from => !from.endsWith("__tests__") });
  for (const name of ["scripts", "models", "package.json", ".gitignore"]) cpSync(join(project, name), join(here, name), { recursive: true });
  writeFileSync(join(here, "scripts/dictation-manifest.json"), JSON.stringify(clips));
  git("init", "-q"); git("add", "src", "scripts", "package.json", ".gitignore"); git("commit", "-q", "-m", "x");
}

function start(name: string, ...more: string[]) {
  const child = Bun.spawn([process.execPath, "--no-env-file", join(here, "scripts/bench-release-to-text.ts"), name, "--dry", "--passes", "1", "--polish-server", polishServer, ...more],
    { cwd: here, env: { ...process.env, HOME: home, VOICELAYER_BENCH_CORPUS_DIR: join(base, "corpus") }, stdout: "pipe", stderr: "pipe" });
  const file = (name_: string) => join(here, "docs.local/release-to-text", name, name_);
  const text = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]).then(parts => parts.join(""));
  const lines = (name_: string) => existsSync(file(name_)) ? readFileSync(file(name_), "utf8").trim().split("\n").filter(Boolean) : [];
  return { child, file, lines, text, end: async () => ({ code: await child.exited, text: await text }) };
}

describe.skipIf(process.platform !== "darwin")("a run", () => {
  beforeAll(setUp, 60_000);

  it("refuses saved pairs without a config before writing a config or pair", async () => {
    const first = start("orphan");
    try {
      await until(() => first.lines("pairs.jsonl").length > 0);
    } finally {
      first.child.kill("SIGTERM");
      await first.end();
    }
    const pair = first.lines("pairs.jsonl")[0]! + "\n";
    writeFileSync(first.file("pairs.jsonl"), pair);
    const config = readFileSync(first.file("config.json"));
    unlinkSync(first.file("config.json"));
    const run = start("orphan", "--new", "client:QA_VOICE_STT_POLISH=off");
    const { code, text } = await run.end();
    expect([code, existsSync(run.file("config.json")), readFileSync(run.file("pairs.jsonl"), "utf8") === pair]).toEqual([1, false, true]);
    expect(text).toContain("pairs.jsonl exists without config.json");

    // Even with the original config, a doubled row in an unfinished pass must stop the resume.
    writeFileSync(first.file("config.json"), config);
    appendFileSync(first.file("pairs.jsonl"), pair);
    const before = everything().length;
    const duplicate = await start("orphan").end();
    expect([duplicate.code, duplicate.text.includes("appears twice"), everything().length - before]).toEqual([1, true, 0]);
  }, 60_000);

  it("refuses a second worker on the same run name", async () => {
    const first = start("shared");
    try {
      await until(() => first.lines("servers.jsonl").length > 0);
      const second = await start("shared").end();
      expect(second.text.includes("already running")).toBe(true);
      expect(second.code).toBe(1);
    } finally {
      first.child.kill("SIGTERM");
      await first.end();
    }
  }, 90_000);

  it("keeps a blocked home marked and continues both sweep and cleanup", () => {
    const prefixes = ["a-", "b-", "c-"];
    for (const sweep of [true, false]) {
      const root = join(base, sweep ? "blocked-sweep" : "blocked-cleanup");
      const homes = benchHomes(root, prefixes);
      if (sweep) {
        execFileSync(process.execPath, ["-e", `import { benchHomes } from "./scripts/bench-homes";
          const prefixes = ${JSON.stringify(prefixes)};
          const homes = benchHomes(${JSON.stringify(root)}, prefixes);
          for (const prefix of prefixes) homes.create(prefix);`], { cwd: project, env: process.env });
      } else {
        for (const prefix of prefixes) homes.create(prefix);
      }
      const blocked = readdirSync(root).sort()[1]!;
      const folder = join(root, blocked, "locked"), marker = join(root, blocked, ".bench-owner.json");
      const owner = readFileSync(marker, "utf8");
      mkdirSync(folder);
      writeFileSync(join(folder, "file"), "keep");
      const warn = spyOn(console, "error").mockImplementation(() => {});
      try {
        chmodSync(folder, 0o500);
        if (sweep) benchHomes(root, prefixes);
        else homes.cleanup();
        expect(readdirSync(root)).toEqual([blocked]);
        expect(readFileSync(marker, "utf8")).toBe(owner);
        expect(warn).toHaveBeenCalledTimes(1);
        const line = warn.mock.calls[0]!.join(" ");
        expect(line).toContain(blocked);
        expect(line).toMatch(/EACCES|EPERM|ENOTEMPTY/);
        expect(line).not.toContain("\n");
      } finally {
        warn.mockRestore();
        chmodSync(folder, 0o700);
      }
      if (sweep) benchHomes(root, prefixes);
      else homes.cleanup();
      expect(readdirSync(root)).toEqual([]);
    }
  });

  it("removes a new home when the marker write fails", () => {
    const root = join(base, "marker-failure"), homes = benchHomes(root, ["new-"]);
    const failure = new Error("marker write failed");
    const write = spyOn(fs, "writeFileSync").mockImplementationOnce(() => { throw failure; });
    let error: unknown;
    try { homes.create("new-"); }
    catch (caught) { error = caught; }
    finally { write.mockRestore(); }
    expect(error).toBe(failure);
    expect(readdirSync(root)).toEqual([]);
  });

  it("sweeps only a dead owner's marked home, without following links", async () => {
    const root = join(base, "sweep"), prefix = "release-to-text-";
    const script = `import { benchHomes } from "./scripts/bench-homes";
      const homes = benchHomes(${JSON.stringify(root)}, ["release-to-text-"]);
      console.log(homes.create("release-to-text-"));
      setInterval(() => {}, 1000);`;
    const child = Bun.spawn([process.execPath, "-e", script], { cwd: project, env: process.env, stdout: "pipe" });
    const legacy = join(root, prefix + "legacy"), link = join(root, prefix + "link");
    let path: string;
    try {
      await until(() => existsSync(root) && readdirSync(root).some(name => existsSync(join(root, name, ".bench-owner.json"))));
      path = join(root, readdirSync(root)[0]!);
      mkdirSync(legacy);
      symlinkSync(legacy, link);
      symlinkSync(legacy, join(path, "inside"));
      benchHomes(root, [prefix]);
      expect(existsSync(path)).toBe(true);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
    expect(existsSync(path)).toBe(true);
    const linkedMarker = join(root, prefix + "linked-marker");
    mkdirSync(linkedMarker);
    symlinkSync(join(path, ".bench-owner.json"), join(linkedMarker, ".bench-owner.json"));
    benchHomes(root, [prefix]);
    expect(existsSync(path)).toBe(false);
    expect([legacy, link, linkedMarker].every(name => existsSync(name))).toBe(true);
  }, 30_000);

  it("keeps results and removes the home on completion and at the load limit", async () => {
    const root = join(here, ".build.noindex");
    const run = start("complete");
    expect((await run.end()).code).toBe(0);
    expect(run.lines("pairs.jsonl").length).toBe(40);
    expect(readdirSync(root).filter(name => name.startsWith("release-to-text-"))).toEqual([]);
    writeFileSync(run.file("busy-time.jsonl"), '{"ms":600000}\n');
    expect((await start("complete", "--level", "loaded").end()).code).toBe(77);
    expect(run.lines("pairs.jsonl").length).toBe(40);
    expect(readdirSync(root).filter(name => name.startsWith("release-to-text-"))).toEqual([]);
  }, 90_000);

  it("finishes a pass when each polish server requires its own launch credential", async () => {
    const run = start("credentials", "--today", "polish:VOICELAYER_STT_POLISH_COPY_AHEAD=0",
      "--new", "polish:VOICELAYER_STT_POLISH_COPY_AHEAD=1");
    const { code } = await run.end();
    expect(code).toBe(0);
    expect(run.lines("servers.jsonl").map(line => JSON.parse(line).generation)).toEqual(["stock", "copy"]);
    expect(run.lines("pairs.jsonl")).toHaveLength(40);
  }, 90_000);

  it("belongs to one edit of the code, not to 'uncommitted changes'", async () => {
    const source = readFileSync(input, "utf8");
    const saved = join(home, ".local/state/voicelayer/parakeet-runtime.json"), runtime = readFileSync(saved, "utf8");
    // No recognizer to load: the run is named, then ends before its first clip.
    writeFileSync(saved, JSON.stringify({ version: 1, python: join(home, "missing") }));
    try {
      writeFileSync(input, source + "\n// one edit");
      const first = await start("edits").end();
      expect(first.text).not.toContain("Use a new name");
      expect((await start("edits").end()).text).not.toContain("Use a new name");
      writeFileSync(input, source + "\n// two edits");
      expect((await start("edits").end()).text).toContain("Use a new name");
    } finally { writeFileSync(input, source); writeFileSync(saved, runtime); }
  }, 60_000);

  for (const signal of ["SIGINT", "SIGTERM"] as const) it("removes its worker home after " + signal, async () => {
    const root = join(here, ".build.noindex");
    const homes = () => existsSync(root) ? readdirSync(root).filter(name => name.startsWith("release-to-text-")) : [];
    const before = homes();
    const run = start(signal.toLowerCase());
    try {
      await until(() => run.lines("pairs.jsonl").length > 0);
      expect(homes().length).toBe(before.length + 1);
    } finally {
      run.child.kill(signal);
      await run.end();
    }
    expect(existsSync(run.file("report.md"))).toBe(true);
    expect(homes()).toEqual(before);
  }, 60_000);

  // In a dry run a file named "recording" stands for the recorder's process.
  it("loads nothing while a dictation is running", async () => {
    const before = everything().length;
    mkdirSync(join(here, "docs.local/release-to-text/early"), { recursive: true });
    writeFileSync(join(here, "docs.local/release-to-text/early/recording"), "");
    const run = start("early"), { code } = await run.end();
    expect([code, everything().length - before, run.lines("pairs.jsonl").length]).toEqual([76, 0, 0]);
  }, 60_000);

  it("stops for a dictation that starts while the models load and warm up", async () => {
    const before = everything().length, run = start("loading", "--new", "recognizer:DRY_MS=1500");
    await until(() => run.lines("servers.jsonl").length > 0);
    writeFileSync(run.file("recording"), "");
    const { code } = await run.end();
    expect([code, run.lines("pairs.jsonl").length]).toEqual([76, 0]);
    const mine = everything().slice(before);
    expect(mine.length).toBeGreaterThan(1);
    await until(() => !mine.some(alive));
  }, 60_000);

  it("starts the recognizer an arm asks for, and says in every row what ran", async () => {
    const asked = python("python-asked"), before = started("python-saved").length;
    const more = ["--new", "recognizer:VOICELAYER_PARAKEET_PYTHON=" + asked], run = start("asked", ...more);
    await until(() => run.lines("pairs.jsonl").length > 0);
    writeFileSync(run.file("recording"), "");
    await run.end();
    expect([started("python-asked").length, started("python-saved").length - before]).toEqual([1, 1]);
    const pairs = run.lines("pairs.jsonl").map(line => JSON.parse(line).ran);
    for (const { today, new: other } of pairs) {
      expect([today.recognizer.split(" ")[0], other.recognizer.split(" ")[0]]).toEqual([join(home, "python-saved"), asked].map(path => path.replace(home, "~")));
      expect(today.polish).toBe("mlx_lm.server, MLX-LM 1 with MLX 2");
    }
    expect(readFileSync(run.file("report.md"), "utf8")).toMatch(/Started for the new arm: recognizer ~\/python-asked /);
    // The app moved to another Python since: its times do not belong in the same table.
    const saved = join(home, ".local/state/voicelayer/parakeet-runtime.json"), runtime = readFileSync(saved, "utf8");
    unlinkSync(run.file("recording"));
    writeFileSync(saved, JSON.stringify({ version: 1, python: python("python-updated") }));
    try {
      const again = await start("asked", ...more).end();
      expect([again.code, again.text.includes("Use a new name"), run.lines("pairs.jsonl").length]).toEqual([1, true, pairs.length]);
    } finally { writeFileSync(saved, runtime); }
  }, 60_000);

  it("goes on after a line that was cut off in the middle", async () => {
    const whole: string[] = [];
    for (const part of [1, 2]) {
      const run = start("torn");
      await until(() => run.lines("pairs.jsonl").length > whole.length + 1);
      writeFileSync(run.file("recording"), "");
      await run.end();
      unlinkSync(run.file("recording"));
      const lines = run.lines("pairs.jsonl");
      expect(lines.slice(0, whole.length)).toEqual(whole);
      expect(new Set(lines.map(line => JSON.parse(line).id)).size).toBe(lines.length);
      whole.splice(0, whole.length, ...lines);
      if (part === 1) appendFileSync(run.file("pairs.jsonl"), lines[0]!.slice(0, 40));
    }
  }, 60_000);

  it("throws away the pair a short dictation fell into, and stops the load", async () => {
    const before = everything().length, run = start("short", "--level", "loaded", "--today", "recognizer:DRY_MS=700", "--new", "recognizer:DRY_MS=700");
    await until(() => run.lines("pairs.jsonl").length > 0);
    writeFileSync(run.file("recording"), "");
    const pairs = run.lines("pairs.jsonl").length;
    await Bun.sleep(700);
    unlinkSync(run.file("recording"));  // over before the pair is
    const { code } = await run.end();
    expect([code, run.lines("pairs.jsonl").length]).toEqual([76, pairs]);
    expect([run.lines("busy-time.jsonl").length, run.lines("loads.jsonl").length]).toEqual([1, 1]);
    await until(() => !everything().slice(before).some(alive));
  }, 90_000);
});
