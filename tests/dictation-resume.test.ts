import { expect, it } from "bun:test";
import { cpSync, symlinkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compare } from "../scripts/compare-dictation";
import manifest from "../scripts/dictation-manifest.json";
import { buildReceipt, receiptTake, type RealtimeTake } from "../scripts/dictation-realtime";
import { report } from "../scripts/dictation-report";
import { conditions, prefixConditions, schedule, scoreWords, type Condition } from "../scripts/dictation-stats";
import { testTmp } from "../src/__tests__/setup/test-tmp";

const clips = manifest.map(c => ({ ...c, reference: "sample", wav: "" }));

// Exercise the CLI with a synthetic HOME. Replace health and corpus before
// starting it so even a broken lock cannot reach an engine or a recording.
function fakeBench() {
  const project = mkdtempSync(testTmp("bench-run-"));
  const scripts = join(project, "scripts");
  symlinkSync(join(import.meta.dir, "../src"), join(project, "src"));
  cpSync(join(import.meta.dir, "../scripts"), scripts, { recursive: true });
  const cli = join(scripts, "bench-dictation-m1.ts");
  writeFileSync(cli, readFileSync(cli, "utf8").replace(/function health\(\) \{[^]*?\n\}/, "function health() {}")
    .replaceAll("await corpus(root)", "[]"));
  expect(readFileSync(cli, "utf8")).toContain("function health() {}");
  expect(readFileSync(cli, "utf8")).not.toContain("await corpus(");
  const state = join(project, ".local/state/voicelayer");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "stt-settings.json"), JSON.stringify({ version: 1, recognizer: "parakeet" }));
  writeFileSync(join(state, "parakeet-runtime.json"), '{"python":"/usr/bin/false"}');
  const directory = join(project, "docs.local/p1-bench/results/example");
  mkdirSync(directory, { recursive: true });
  const start = () => Bun.spawn([process.execPath, "--no-env-file", cli, "example", "realtime", "--preflight"], {
    cwd: project, env: { ...process.env, HOME: project }, stdout: "pipe", stderr: "pipe",
  });
  return { project, scripts, directory, start };
}

it("refuses a second realtime run and resumes after the lock holder dies", async () => {
  const { scripts, start } = fakeBench();
  // Gate at the parent's health call, before any worker starts.
  const cli = join(scripts, "bench-dictation-m1.ts");
  const source = readFileSync(cli, "utf8");
  writeFileSync(cli, source.replace("function health() {}", 'function health() { console.log("locked"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000); }'));
  const first = start();
  try {
    const ready = await first.stdout.getReader().read();
    if (ready.done) throw Error(await new Response(first.stderr).text());
    expect(new TextDecoder().decode(ready.value)).toContain("locked");
    writeFileSync(cli, source.replace("function health() {}", 'function health() { process.exit(0); }'));
    const second = start();
    expect(await second.exited).toBe(1);
    expect((await new Response(second.stderr).text()).trim()).toBe("Another benchmark is running in this folder.");
  } finally {
    first.kill("SIGKILL");
    await first.exited;
  }
  expect(await start().exited).toBe(0);
});

for (const pass of ["realtime", "probe"]) it(`removes ${pass} worker homes after saving rows`, async () => {
  const { project, scripts, directory } = fakeBench();
  const cli = join(scripts, "bench-dictation-m1.ts");
  writeFileSync(cli, readFileSync(cli, "utf8")
    .replace(/const cpu = .*;/g, 'const cpu = "Apple M1";')
    .replace(/return execFileSync\("\/usr\/bin\/memory_pressure".*;/, 'return "free";'));
  const worker = `
    import { readFileSync, readdirSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    export function arm() {
      const root = join(import.meta.dir, "../.build.noindex");
      const folders = readdirSync(root).filter(name => name.startsWith("dictation-"));
      if (folders.length !== 1) throw Error("Expected one isolated worker folder");
      const task = JSON.parse(readFileSync(join(root, folders[0], "task.json"), "utf8"));
      writeFileSync(join(task.directory, "sample-row"), "saved");
    }
  `;
  writeFileSync(join(scripts, "dictation-arm.ts"), worker);
  // Keep the parent's imports intact, substitute only the launched arm.
  writeFileSync(cli, readFileSync(cli, "utf8").replace('import {realtimeArm} from "./scripts/dictation-realtime"; await realtimeArm()',
    'import {arm} from "./scripts/dictation-arm"; await arm()'));
  expect(readFileSync(cli, "utf8")).not.toContain("await realtimeArm()");
  const child = Bun.spawn([process.execPath, "--no-env-file", cli, "example", pass, ...(pass === "realtime" ? ["--preflight"] : [])], {
    cwd: project, env: { ...process.env, HOME: project }, stdout: "ignore", stderr: "pipe",
  });
  expect(await child.exited, await new Response(child.stderr).text()).toBe(0);
  expect(readFileSync(join(directory, "sample-row"), "utf8")).toBe("saved");
  expect(readdirSync(join(project, ".build.noindex")).filter(name => /^dictation-(rt|pass)-/.test(name))).toEqual([]);
});
const take: RealtimeTake = {
  id: "clip", pass: 0, index: 0, worker: "w", warmup: false, stop_ack: "accept",
  first_pcm_wall_ms: 11000, clip_end_wall_ms: 21000, release_wall_ms: 21000,
  ready_wall_ms: 21500, release_to_ready_ms: 500, clip_bytes_emitted: 320000,
  recorder_bytes_emitted: 320000, captured_bytes: 320000, backend: "parakeet-resident",
  polish_status: "applied", plain: { backend: "parakeet-resident", polish_status: "applied", added: 0, lost: 0 },
  reference: { added: 0, missing: 0 }, load1: 2, tree_footprint_mb: 100, identity_sha256: "0".repeat(64),
};

it("rejects a ten-second take stretched to twenty seconds", () => {
  function check(first_pcm_wall_ms: number) {
    const result = Bun.spawnSync(["python3", "-B", join(import.meta.dir, "../ratchet/dictation_ready.py"),
      "check-take", "--seconds", "10"], {
      env: process.env, stdin: Buffer.from(JSON.stringify(receiptTake({ ...take, first_pcm_wall_ms }))),
    });
    return JSON.parse(result.stdout.toString()).failures;
  }
  expect(check(11000)).toEqual([]);
  expect(check(10700)).toEqual([]);
  expect(check(11300)).toEqual([]);
  expect(check(11301)).toContain("timing: take clip clip was not played at real-time pace");
  expect(check(1000)).toContain("timing: take clip clip was not played at real-time pace");
});

it("keeps the original timestamp and memory when all observations are reused", () => {
  const selected = [{ ...clips[0], id: take.id, seconds: 10 }];
  const input = { clips: selected, selected, settings: {} as never,
    passes: [{ load1_before: 2, load1_after: 2, takes: [take] }],
    provenance: { measured_at: "2026-01-01T00:00:00.000Z" },
    memory: { free_percent_before: 51, free_percent_after: 42 } };
  const original = buildReceipt(input);
  expect(original.complete).toBe(true);
  const resume = { ...input, previous: original, provenance: { measured_at: "2026-01-03T00:00:00.000Z" },
    memory: { free_percent_before: 33, free_percent_after: 30 } };
  const reused = buildReceipt(resume);
  expect(reused).toEqual(original);
  expect(String(reused.measured_at) < "2026-01-02T00:00:00.000Z").toBe(true);
  expect(() => buildReceipt({ ...resume, previous: { ...original, passes: [] } })).toThrow("saved observations");
  expect(buildReceipt({ ...resume, previous: undefined })).toMatchObject({
    measured_at: resume.provenance.measured_at, memory: resume.memory,
  });
});

it("repeating an earlier pass keeps both reports complete", () => {
  const dir = mkdtempSync(testTmp("resume-"));
  writeFileSync(join(dir, "settings.json"), "{}");
  writeFileSync(join(dir, "provenance.json"), JSON.stringify({ cpu: "synthetic" }));
  for (const round of [0, 1, 2]) {
    for (const [i, { condition, clip }] of schedule(round).entries()) {
      writeFileSync(join(dir, `take-${round}-${i}.json`), JSON.stringify({
        condition, round, id: clips[clip].id, stage_timings_ms: { total: 10, polish: 3 },
        backend: "test", polishStatus: "applied", words: scoreWords("sample", "sample"),
        load1: 2, warmup: { status: "ok" }, requests: [], transcript: "sample", raw: "sample",
      }));
      if (round === 2 && i === 0) {
        report(dir, clips, 0);
        expect(JSON.parse(readFileSync(join(dir, "dictation.json"), "utf8")).status).toBe("INTERIM");
      }
    }
  }
  for (const round of [2, 0, 1]) {
    report(dir, clips, round);
    const data = JSON.parse(readFileSync(join(dir, "dictation.json"), "utf8"));
    expect(data.status).toBe("COMPLETE");
    expect(data.arms.map((a: { n: number }) => a.n)).toEqual([80, 80, 80]);
    expect(readFileSync(join(dir, "dictation.md"), "utf8")).toContain("COMPLETE");
  }
});

it("compares each prefix arm to itself and refuses mixed experiments", () => {
  const run = (modes: readonly Condition[]) => ({ status: "COMPLETE", clips,
    arms: modes.map(condition => ({ condition, takes: clips.flatMap(({ id }) =>
      [1, 2].map(round => ({ condition, id, round, transcript: "sample", stage_timings_ms: { total: 10 } }))) })) });
  const prefix = run(prefixConditions);
  const result = compare(prefix, prefix);
  expect(result.map(a => a.condition)).toEqual([...prefixConditions]);
  for (const arm of result) expect(arm.pairs.map(p => p.deltaMs)).toEqual(Array(80).fill(0));
  expect(() => compare(prefix, run(conditions))).toThrow();
  const ordinary = run(conditions);
  expect(compare(ordinary, ordinary).map(a => a.condition)).toEqual([...conditions]);
});
