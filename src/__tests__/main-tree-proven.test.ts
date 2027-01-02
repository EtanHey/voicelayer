import { bundleFixtureRoot } from "./setup/bundle-fixtures";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";

// After a merge, main skips Swift, the models and E2E only if the PR's own run already tested the
// same files (scripts/main_tree_proven.py). The REAL script runs here against a made-up repository
// and a stand-in for GitHub's API. Every test but the first ones takes one piece of proof away and
// expects a full run on main.

const repoRoot = new URL("../..", import.meta.url).pathname;
const script = join(repoRoot, "scripts/main_tree_proven.py");
const CI = ".github/workflows/ci.yml", FORMAL = ".github/workflows/formal.yml", E2E = ".github/workflows/e2e-2.4.yml";
const TESTED = "a".repeat(40); // the merge commit GitHub made for the PR run

let root: string, work: string;
let main0: string, prHead: string, merge: string;
beforeAll(() => {
  root = mkdtempSync(join(bundleFixtureRoot(), "mtp-"));
  work = join(root, "w");
  mkdirSync(work);
  git("init", "-q", "-b", "main");
  for (const file of [CI, FORMAL, E2E]) put(file, `name: ${file}\n`);
  put("formal/one/check.sh"); put("formal/two/check.sh"); put("formal/two/deep/check.sh"); put("formal/README.md");
  put("scripts/formal-groups.json", JSON.stringify([["short", "one", 1], ["short", "two", 2]]));
  put("src/a.ts", "main\n");
  main0 = commit("base");
  git("checkout", "-q", "-b", "pr");
  put("src/a.ts", "pr\n");
  prHead = commit("pr");
  merge = mergeInto(main0, prHead);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function git(...args: string[]) {
  const r = Bun.spawnSync(["git", "-C", work, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
    stdout: "pipe", stderr: "pipe",
    env: { ...process.env, GIT_CEILING_DIRECTORIES: bundleFixtureRoot(), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
}
function put(path: string, text = "x\n") {
  mkdirSync(dirname(join(work, path)), { recursive: true });
  writeFileSync(join(work, path), text);
}
function commit(message: string) {
  git("add", "-A");
  git("commit", "-q", "-m", message);
  return git("rev-parse", "HEAD");
}
function mergeInto(main: string, head: string) {
  git("checkout", "-q", "--detach", main);
  git("merge", "-q", "--no-ff", "-m", "merge", head);
  return git("rev-parse", "HEAD");
}
const tree = (sha: string) => git("rev-parse", `${sha}^{tree}`);

// ---- GitHub's side ---------------------------------------------------------------------------

type Job = { name: string; conclusion: string | null; steps: { name: string; conclusion: string | null }[] };
type Run = { id: number; path: string; event: string; head_sha: string; run_number: number; run_attempt: number; status: string; conclusion: string | null };
type Hub = {
  runs: Run[]; jobs: Record<number, Job[]>; tested: { tree: { sha: string }; parents: { sha: string }[] };
  runsTotal?: number; jobsTotal?: number; fault?: (path: string) => Response | Promise<Response> | undefined; asked: string[];
};
const SWIFT_STEP = "Swift tests";
const DIGEST = "c".repeat(64);
const E2E_STEP = "Run bash scripts/e2e-2.4.sh --report .build.noindex/e2e-2.4/report.json";
const green = (name: string, step: string): Job => ({ name, conclusion: "success", steps: [{ name: "Set up job", conclusion: "success" }, { name: step, conclusion: "success" }] });
const stamp = (sha = TESTED): Job => green(`Tested commit ${sha}`, "Run echo");
const run = (over: Partial<Run> = {}): Run => ({ id: 7, path: CI, event: "pull_request", head_sha: prHead, run_number: 70, run_attempt: 1, status: "completed", conclusion: "success", ...over });

let hub: Hub;
let server: ReturnType<typeof Bun.serve>;
beforeEach(() => {
  hub = { runs: [run()], jobs: { 7: [stamp(), green("test", "Run tests"), green("Swift (VoiceBar)", SWIFT_STEP)] }, tested: { tree: { sha: tree(merge) }, parents: [{ sha: main0 }, { sha: prHead }] }, asked: [] };
  hub.jobs[7]![2]!.steps.push({ name: "Release toolchain " + DIGEST, conclusion: "success" });
});
beforeAll(() => {
  server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url), path = url.pathname.replace("/repos/o/r/", "");
      hub.asked.push(path);
      const fault = await hub.fault?.(path);
      if (fault) return fault;
      if (request.headers.get("authorization") !== "Bearer t") return new Response("{}", { status: 401 });
      if (path === "actions/runs") {
        const runs = hub.runs.filter((each) => each.head_sha === url.searchParams.get("head_sha"));
        return Response.json({ total_count: hub.runsTotal ?? runs.length, workflow_runs: runs });
      }
      const current = hub.runs.find((each) => path === "actions/runs/" + each.id);
      if (current) return Response.json(current);
      const jobs = path.match(/^actions\/runs\/(\d+)\/(?:attempts\/(\d+)\/)?jobs$/);
      if (jobs) { const list = hub.jobs[Number(jobs[1])] ?? []; return Response.json({ total_count: hub.jobsTotal ?? list.length, jobs: list }); }
      if (path === `git/commits/${TESTED}`) return Response.json({ sha: TESTED, ...hub.tested });
      return new Response("{}", { status: 404 });
    },
  });
});
afterAll(() => server.stop(true));

async function decide(over: { workflow?: string; sha?: string; before?: string; api?: string; digest?: string } = {}) {
  const output = join(root, "output");
  rmSync(output, { force: true });
  const child = Bun.spawn(["python3", "-I", "-B", script, "--before", over.before ?? main0, "--github-output", output], {
    cwd: work, stdout: "pipe", stderr: "pipe",
    env: { ...process.env, GITHUB_API_URL: over.api ?? `http://127.0.0.1:${server.port}`, GITHUB_REPOSITORY: "o/r", GITHUB_TOKEN: "t",
      GITHUB_SHA: over.sha ?? merge, GITHUB_WORKFLOW_REF: `o/r/${over.workflow ?? CI}@refs/heads/main`,
      SWIFT_TOOLCHAIN_DIGEST: over.digest ?? DIGEST },
  });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  let answer = "";
  try { answer = readFileSync(output, "utf8"); } catch {}
  return { code, out: out + err, answer };
}
async function expectFullRun(why: string, over: Parameters<typeof decide>[0] = {}) {
  const r = await decide(over);
  expect(r.out).toContain("FULL RUN ON MAIN");
  expect(r.out).toContain(why);
  expect({ code: r.code, answer: r.answer }).toEqual({ code: 1, answer: "" });
}

describe("proven: the PR's own run tested exactly the files now on main", () => {
  test("requires the current Mac image and toolchain on the PR run", async () => {
    await expectFullRun("Release toolchain", { digest: "d".repeat(64) });
    for (const digest of ["", "unknown"]) await expectFullRun("unknown Swift toolchain", { digest });
    hub.jobs[7]![2]!.steps.pop();
    await expectFullRun("Release toolchain");
  });
  test("ci.yml", async () => {
    const r = await decide();
    expect(r.out).toContain("SAME FILES ALREADY TESTED::run 7 tested the same files");
    expect({ code: r.code, answer: r.answer }).toEqual({ code: 0, answer: "proven=true\n" });
  });
  test("a stable successful rerun uses that attempt's jobs", async () => {
    hub.runs = [run({ run_attempt: 3 })];
    expect((await decide()).answer).toBe("proven=true\n");
    expect(hub.asked).toEqual(["actions/runs", "actions/runs/7/attempts/3/jobs", "git/commits/" + TESTED, "actions/runs/7"]);
  });
  test("e2e-2.4.yml", async () => {
    hub.runs = [run({ path: E2E })];
    hub.jobs[7] = [stamp(), green("isolated", E2E_STEP)];
    expect((await decide({ workflow: E2E })).answer).toBe("proven=true\n");
  });
  test("formal.yml, every model in the merged tree", async () => {
    hub.runs = [run({ path: FORMAL })];
    hub.jobs[7] = [stamp(), green("TLC and conformance (short)", "Check one")];
    hub.jobs[7][1]!.steps.push({ name: "Check two", conclusion: "success" });
    hub.jobs[7][1]!.steps.push({ name: "Verify every model ran", conclusion: "success" });
    const r = await decide({ workflow: FORMAL });
    expect(r.out).toContain("all 1 job(s)");
    expect(r.answer).toBe("proven=true\n");
  });
  test("the newest run counts, not an older red one", async () => {
    hub.runs = [run(), run({ id: 6, run_number: 60, conclusion: "failure" })];
    expect((await decide()).answer).toBe("proven=true\n");
  });
});

describe("a red, cancelled or missing PR run leads to a full run on main", () => {
  for (const conclusion of ["failure", "cancelled", "timed_out", "skipped"]) {
    test(`the run is ${conclusion}`, async () => { hub.runs = [run({ conclusion })]; await expectFullRun(`run 7 is ${conclusion}`); });
    test(`the Swift job is ${conclusion}`, async () => { hub.jobs[7]![2]!.conclusion = conclusion; await expectFullRun(`Swift (VoiceBar) was ${conclusion}`); });
  }
  test("the run has not finished", async () => { hub.runs = [run({ status: "in_progress", conclusion: null })]; await expectFullRun("run 7 is in_progress"); });
  test("no run at all", async () => { hub.runs = []; await expectFullRun("no pull request run"); });
  test("a newer run is red although an older one was green", async () => {
    hub.runs = [run(), run({ id: 8, run_number: 80, conclusion: "failure" })];
    await expectFullRun("run 8 is failure");
  });
  test("the job is missing", async () => { hub.jobs[7]!.pop(); await expectFullRun("Swift (VoiceBar) was missing"); });
  test("the job is there twice", async () => { hub.jobs[7]!.push(green("Swift (VoiceBar)", SWIFT_STEP)); await expectFullRun("Swift (VoiceBar)"); });
  test("a release-only PR: the job is green but its tests were skipped", async () => {
    hub.jobs[7]![2]!.steps[1]!.conclusion = "skipped";
    await expectFullRun("without running 'Swift tests'");
  });
  test("the group skipped its final audit", async () => {
    hub.runs = [run({ path: FORMAL })];
    hub.jobs[7] = [stamp(), green("TLC and conformance (short)", "Check one")];
    hub.jobs[7][1]!.steps.push({ name: "Check two", conclusion: "success" });
    await expectFullRun("without running 'Verify every model ran'", { workflow: FORMAL });
  });
  for (const result of ["missing", "skipped", "failure", "duplicate"]) test(`green group with ${result} model evidence`, async () => {
    hub.runs = [run({ path: FORMAL })];
    hub.jobs[7] = [stamp(), green("TLC and conformance (short)", "Check one")];
    const steps = hub.jobs[7][1]!.steps;
    if (result === "duplicate") steps.push(...Array(2).fill({ name: "Check two", conclusion: "success" }));
    else if (result !== "missing") steps.push({ name: "Check two", conclusion: result });
    await expectFullRun("without running 'Check two'", { workflow: FORMAL });
  });
});

describe("other files, or proof that something else wrote", () => {
  test("main moved after the PR's run: the merged files were never tested together", async () => {
    git("checkout", "-q", "--detach", main0);
    put("src/b.ts");
    const moved = commit("main moved");
    await expectFullRun("main has other files", { sha: mergeInto(moved, prHead), before: moved });
  });
  test("a PR that edits the workflow cannot vouch for itself", async () => {
    git("checkout", "-q", "--detach", main0);
    put(CI, "name: prints any commit it likes\n");
    const head = commit("edit ci"), merged = mergeInto(main0, head);
    hub.runs = [run({ head_sha: head })];
    hub.tested = { tree: { sha: tree(merged) }, parents: [{ sha: main0 }, { sha: head }] };
    await expectFullRun(`${CI} differs`, { sha: merged });
  });
  test("a branch that ran an older workflow file does not count", async () => {
    git("checkout", "-q", "--detach", main0);
    put(CI, "name: newer on main\n");
    const newer = commit("main edits ci"), merged = mergeInto(newer, prHead);
    hub.tested = { tree: { sha: tree(merged) }, parents: [{ sha: newer }, { sha: prHead }] };
    await expectFullRun(`${CI} differs`, { sha: merged, before: newer });
  });
  test("a workflow file that is gone", async () => { await expectFullRun("differs", { workflow: ".github/workflows/none.yml" }); });
  test("another workflow's green run", async () => { hub.runs = [run({ path: ".github/workflows/copy-of-ci.yml" })]; await expectFullRun("no pull request run"); });
  test("a run started by hand or by a push", async () => {
    for (const event of ["workflow_dispatch", "push"]) { hub.runs = [run({ event })]; await expectFullRun("no pull request run"); }
  });
  test("the run does not name its commit, or names two", async () => {
    hub.jobs[7]!.shift();
    await expectFullRun("does not name the commit");
    hub.jobs[7]!.push(stamp(), stamp("b".repeat(40)));
    await expectFullRun("does not name the commit");
  });
  test("the named commit is not a merge of this PR", async () => { hub.tested.parents = [{ sha: main0 }, { sha: main0 }]; await expectFullRun("is not a merge of"); });
  test("a direct push to main, or several merges at once", async () => {
    await expectFullRun("not a merge of one pull request", { sha: prHead });
    await expectFullRun("more than this one merge", { before: prHead });
  });
});

describe("a fault or a doubt", () => {
  test("pending rerun during tested commit lookup requires a full run", async () => {
    hub.fault = (path) => {
      if (path === "git/commits/" + TESTED) hub.runs = [run({ run_attempt: 2, status: "queued", conclusion: null })];
      return undefined;
    };
    await expectFullRun("run 7 changed");
  });
  test("GitHub refuses or answers nonsense, at each question", async () => {
    for (const question of ["actions/runs", "actions/runs/7/attempts/1/jobs", `git/commits/${TESTED}`, "actions/runs/7"]) {
      for (const answer of [() => new Response("no", { status: 503 }), () => new Response("<html>"), () => Response.json({})]) {
        hub.fault = (path) => (path === question ? answer() : undefined);
        await expectFullRun("");
        expect(hub.asked).toContain(question);
      }
    }
  });
  test("nobody answers", async () => { await expectFullRun("URLError", { api: "http://127.0.0.1:1" }); });
  test("a list that is not complete", async () => {
    hub.runsTotal = 101;
    await expectFullRun("returned 1 of 101 workflow_runs");
    hub.runsTotal = undefined; hub.jobsTotal = 4;
    await expectFullRun("returned 3 of 4 jobs");
  });
});

// ---- the workflows ---------------------------------------------------------------------------

type WorkflowJob = { "runs-on"?: string; name?: string; needs?: string | string[]; if?: string; permissions?: Record<string, string>; steps?: { env?: Record<string, string>; name?: string; run?: string; uses?: string; if?: string; id?: string; "continue-on-error"?: boolean; with?: Record<string, string> }[] };
const jobs = (path: string) => (Bun.YAML.parse(readFileSync(join(repoRoot, path), "utf8")) as { jobs: Record<string, WorkflowJob> }).jobs;
/** Evaluate a job condition the way GitHub does, for the few names these conditions use. */
function runs(condition: string, s: { event: string; base?: string; proven?: string; cancelled?: boolean; runners?: string; labels?: string[] }): boolean {
  const js = condition.replace(/^\$\{\{|\}\}$/g, "").replace(/github\.event_name/g, "s.event").replace(/github\.base_ref/g, "(s.base ?? '')")
    .replaceAll("contains(github.event.pull_request.labels.*.name, 'mac-models')", "(s.labels ?? []).includes('mac-models')")
    .replace(/needs\.tested\.outputs\.proven/g, "(s.proven ?? '')").replace(/needs\.runners\.result/g, "s.runners").replace(/cancelled\(\)/g, "!!s.cancelled");
  if (/github|needs/.test(js)) throw new Error(`cannot evaluate ${condition}`);
  return new Function("s", `return (${js})`)(s);
}
const SKIPPABLE = [[CI, "swift"], [E2E, "isolated"], [FORMAL, "runners"]] as const;

describe("the workflows skip on main only, and only when proven", () => {
  for (const [file, id] of SKIPPABLE) {
    test(`${file} › ${id}`, () => {
      const job = jobs(file)[id]!;
      expect([job.needs].flat()).toContain("tested");
      // A pull request always runs it, whatever `tested` says: a required check never waits or passes unproven.
      for (const proven of [undefined, "", "true"]) expect(runs(job.if!, { event: "pull_request", base: "main", proven })).toBe(true);
      // Main: only the one word skips it. A failed `tested` job has no output.
      for (const proven of [undefined, "", "false"]) expect(runs(job.if!, { event: "push", proven })).toBe(true);
      expect(runs(job.if!, { event: "push", proven: "true" })).toBe(false);
      expect(runs(job.if!, { event: "push", cancelled: true })).toBe(false);
    });
  }

  test("integration PRs need mac-models at startup for a full run", () => {
    const condition = jobs(FORMAL).runners!.if!;
    const event = { event: "pull_request", base: "integration/2.4" };
    expect(runs(condition, event)).toBe(false);
    expect(runs(condition, { ...event, labels: ["mac-models"] })).toBe(true);
  });

  test("the models follow `runners`, also when `tested` failed", () => {
    const formal = jobs(FORMAL).formal!;
    expect(formal.needs).toBe("runners");
    expect(runs(formal.if!, { event: "push", runners: "success" })).toBe(true);
    for (const result of ["skipped", "failure"]) expect(runs(formal.if!, { event: "push", runners: result })).toBe(false);
  });

  test("`tested` checks the Swift runner on main and keeps the shared proof steps", () => {
    const tested = jobs(CI).tested!;
    expect(jobs(FORMAL).tested).toEqual(jobs(E2E).tested);
    expect(tested["runs-on"]).toBe("${{ github.event_name == 'push' && 'macos-26' || 'ubuntu-latest' }}");
    expect(tested.steps!.find(step => step.id === "tools")!.run)
      .toBe(jobs(CI).swift!.steps!.find(step => step.id === "tools")!.run);
    expect(tested.steps!.find(step => step.id === "decide")!.env?.SWIFT_TOOLCHAIN_DIGEST)
      .toBe("${{ steps.tools.outcome == 'success' && steps.tools.outputs.digest || '' }}");
    expect(tested.name).toBe("Tested commit ${{ github.sha }}");
    expect(tested.if).toBeUndefined();
    expect(tested.permissions).toEqual({ contents: "read", actions: "read" });
    for (const step of tested.steps!.slice(1)) {
      expect(step.if).toBe("github.event_name == 'push' && github.ref == 'refs/heads/main'");
      expect(step["continue-on-error"]).toBe(true);
    }
    expect(tested.steps!.find((step) => step.with?.path === ".trusted")!.with!.ref).toBe("${{ github.event.before }}");
    expect(tested.steps!.find((step) => step.id === "decide")!.run).toStartWith("python3 -I -B .trusted/scripts/main_tree_proven.py ");
  });

  test("the skippable jobs test the merge commit itself, and contain the step the rule looks for", () => {
    for (const [file, id, step] of [[CI, "swift", SWIFT_STEP], [E2E, "isolated", E2E_STEP], [FORMAL, "formal", "Verify every model ran"]] as const) {
      const steps = jobs(file)[id]!.steps!;
      expect(steps.some((each) => (each.name ?? `Run ${each.run ?? each.uses}`) === step), step).toBe(true);
      expect(steps.find((each) => each.uses?.startsWith("actions/checkout@"))!.with?.ref).toBeUndefined();
    }
    expect(jobs(CI).swift!.name).toBe("Swift (VoiceBar)");
    expect(jobs(E2E).isolated!.name).toBeUndefined();
    expect(jobs(FORMAL).formal!.name).toBe("TLC and conformance (${{ matrix.group }})");
  });

  test("the Bun suite and the ratchet still run on every merge, and a release never uses the shortcut", () => {
    expect(jobs(CI).test!.needs).toEqual(["changes", "bun"]);
    expect(jobs(CI).bun!.needs).toBe("changes");
    expect(jobs(CI).bun!.if).toBe("${{ !cancelled() && needs.changes.outputs.release_only != 'true' }}");
    for (const file of ["ratchet.yml", "publish.yml"]) expect(readFileSync(join(repoRoot, ".github/workflows", file), "utf8")).not.toContain("main_tree_proven");
  });
});

// GitHub's model job runs these too. Without them here, a change to the rule fails only after the push.
test("the Python tests of the rule and the model groups pass", () => {
  const r = Bun.spawnSync(["python3", "-B", "scripts/test_formal_routing.py"], { cwd: repoRoot, stdout: "pipe", stderr: "pipe", env: process.env });
  expect(r.exitCode, r.stderr.toString()).toBe(0);
});

test("every budget has one named step that still runs after a sibling failure", () => {
  const rows: [string, string, number][] = JSON.parse(readFileSync(join(repoRoot, "scripts/formal-groups.json"), "utf8"));
  const steps = jobs(FORMAL).formal!.steps!;
  const checks = steps.filter(step => step.name?.startsWith("Check "));
  expect(checks).toHaveLength(rows.length);
  expect(new Set(rows.map(([group]) => group)).size).toBeLessThanOrEqual(8);
  for (const [, model] of rows) {
    expect(checks.filter(step => step.id === model)).toEqual([{
      name: `Check ${model}`,
      id: model,
      if: `\${{ !cancelled() && steps.setup.outcome == 'success' && contains(matrix.models, '${model}') }}`,
      run: `python3 -B scripts/formal_groups.py ${model}`,
    }]);
  }
  expect(steps.find(step => step.name === "Verify every model ran")?.if).toBe("${{ !cancelled() }}");
});
