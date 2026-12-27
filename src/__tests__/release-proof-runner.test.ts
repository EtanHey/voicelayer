import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { join } from "path";

const repo = join(import.meta.dir, "..", "..");
const runner = join(repo, "scripts", "release-proof", "run-try.sh");

async function runStubbed(mode: string, preSleep = "0", privateInput = true) {
  const privateRoot = join(repo, "docs.local");
  mkdirSync(privateRoot, { recursive: true });
  const root = mkdtempSync(join(privateInput ? privateRoot : repo, "runner-fixture-"));
  const bin = join(root, "bin");
  const calls = join(root, "calls");
  const collectorPids = join(root, "collector-pids");
  mkdirSync(bin);
  writeFileSync(join(root, "synthetic.txt"), "A public synthetic sentence.\n");
  writeFileSync(calls, "");
  writeFileSync(collectorPids, "");
  const stub = (name: string, script: string) =>
    writeFileSync(join(bin, name), "#!/bin/bash\n" + script, { mode: 0o755 });

  stub("sleep", "exit 0\n"); // Makes the old runner's 120 failed polls terminate promptly.
  stub("sysctl", "echo '{ 0.00 0.00 0.00 }'\n");
  if (mode === "capture-retry") {
    // Substitute only the runner's clock. Subprocess waits and ready-file timestamps stay real.
    writeFileSync(join(bin, "python3"), `#!${Bun.which("python3")}
import os, runpy, sys, time
sys.argv.pop(0)
run = runpy.run_path(sys.argv[0])["run"]
class Clock:
    offset = 0
    def monotonic(self):
        return time.monotonic() + self.offset
    def sleep(self, seconds):
        if seconds != 20:
            return time.sleep(seconds)
        with open(os.environ["FIXTURE_CALLS"], "a") as calls:
            print("sleep", seconds, file=calls)
        self.offset += seconds
    def time(self):
        return time.time()
run.__globals__["time"] = Clock()
sys.exit(run())
`, { mode: 0o755 });
  }
  stub("bun", `
echo "$$" >> "$FIXTURE_COLLECTOR_PIDS"
echo collector >> "$FIXTURE_CALLS"
[[ "$FIXTURE_MODE" != collector-refuses ]] || exit 1
while [[ $# -gt 0 ]]; do
  if [[ "$1" == --driver-ready ]]; then ready=$2; break; fi
  shift
done
[[ -n \${ready:-} ]] || exit 1
trap 'exit 0' TERM
pid=$$
[[ "$FIXTURE_MODE" != stale-ready ]] || pid=1
printf '{"collectorPid":%s,"issuedAt":%s000,"receipt":"release"}\\n' "$pid" "$(date +%s)" > "$ready.tmp"
mv "$ready.tmp" "$ready"
while [[ ! -s "\${ready%/*}/key-started" ]]; do /bin/sleep 0.05; done
if [[ "$FIXTURE_MODE" == collector-refuses-post-key ]]; then exit 1; fi
if [[ "$(wc -l < "$FIXTURE_COLLECTOR_PIDS")" -eq 1 ]]; then exit 3; fi
echo '{}' > "\${ready%/*}/t3-optf5-proof.json"
exit 0
`);
  stub("swift", `
case "$1" in
  */t3-optf5-drive.swift)
    echo driver >> "$FIXTURE_CALLS"
    [[ "$FIXTURE_MODE" != driver-refuses ]] || exit 1
    if [[ "$FIXTURE_MODE" == cancel-before-key ]]; then exec /bin/sleep 30; fi
    while [[ $# -gt 0 ]]; do
      if [[ "$1" == --admission ]]; then ready=$2; break; fi
      shift
    done
    [[ -n \${ready:-} ]] || exit 1
    printf 'started\\n' > "\${ready%/*}/key-started"
    ;;
  */release-option.swift) echo release-option >> "$FIXTURE_CALLS" ;;
  */pb-watch.swift|*/mods.swift) ;;
  *) exit 99 ;;
esac
`);
  try {
    const child = Bun.spawn(["bash", runner, root, "1"], {
      cwd: repo,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        PRE_SLEEP: preSleep,
        LOAD_MAX: "12",
        ATTEMPTS: "2",
        FIXTURE_MODE: mode,
        FIXTURE_CALLS: calls,
        FIXTURE_COLLECTOR_PIDS: collectorPids,
      },
    });
    if (mode === "cancel-before-key") {
      const deadline = Date.now() + 6000;
      while (!readFileSync(calls, "utf8").includes("driver") && child.exitCode === null && Date.now() < deadline) {
        await Bun.sleep(20);
      }
      if (child.exitCode === null) child.kill("SIGTERM");
    }
    const result = { exitCode: await child.exited, stderr: await new Response(child.stderr).text() };
    const pids = readFileSync(collectorPids, "utf8").trim().split("\n").filter(Boolean).map(Number);
    const running = pids.filter((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        return false;
      }
    });
    const privateDirs = readdirSync(root).filter((name) => name.startsWith("proof-try-"));
    const modes = privateDirs.map((name) => statSync(join(root, name)).mode & 0o777);
    const hasProof = privateDirs.some((name) => existsSync(join(root, name, "attempt-2", "t3-optf5-proof.json")));
    return { result, calls: readFileSync(calls, "utf8").trim().split("\n").filter(Boolean), running, modes, hasProof };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("collector refusal before arming calls neither input helper", async () => {
  const { result, calls, running } = await runStubbed("collector-refuses");
  expect(calls).toEqual(["collector"]);
  expect(result.exitCode).not.toBe(0);
  expect(running).toEqual([]);
}, 15_000);

test("a collector ready file naming a different PID cannot arm input", async () => {
  const { result, calls, running } = await runStubbed("stale-ready");
  expect(calls).toEqual(["collector"]);
  expect(result.exitCode).not.toBe(0);
  expect(running).toEqual([]);
}, 15_000);

test("pre-key driver refusal reaps the live collector without releasing Option", async () => {
  const { result, calls, running } = await runStubbed("driver-refuses");
  expect(calls).toEqual(["collector", "driver"]);
  expect(result.exitCode).not.toBe(0);
  expect(running).toEqual([]);
}, 15_000);

test("retries a capture failure after a key and publishes the second attempt's private proof", async () => {
  const started = performance.now();
  const { result, calls, running, modes, hasProof } = await runStubbed("capture-retry");
  expect(performance.now() - started).toBeLessThan(10_000);
  expect(result.exitCode).toBe(0);
  expect(calls).toEqual(["collector", "driver", "release-option", "sleep 20", "collector", "driver", "release-option"]);
  expect(running).toEqual([]);
  expect(modes).toEqual([0o700]);
  expect(hasProof).toBe(true);
}, 35_000);

test("a post-key collector refusal cleans up Option and does not retry", async () => {
  const { result, calls, running } = await runStubbed("collector-refuses-post-key");
  expect(calls).toEqual(["collector", "driver", "release-option"]);
  expect(result.exitCode).not.toBe(0);
  expect(running).toEqual([]);
}, 15_000);

test("cancelling a pre-key driver reaps the collector without releasing Option", async () => {
  const { result, calls, running } = await runStubbed("cancel-before-key");
  expect(calls).toEqual(["collector", "driver"]);
  expect(result.stderr).toContain("cancelled");
  expect(running).toEqual([]);
}, 15_000);

test("pre-sleep must leave enough time in the try deadline", async () => {
  const { result, calls } = await runStubbed("collector-refuses", "1680");
  expect(calls).toEqual([]);
  expect(result.stderr).toContain("deadline");
}, 15_000);

test("runner refuses to write artifacts outside ignored docs.local", async () => {
  const { result, calls } = await runStubbed("collector-refuses", "0", false);
  expect(calls).toEqual([]);
  expect(result.stderr).toContain("ignored docs.local");
}, 15_000);
