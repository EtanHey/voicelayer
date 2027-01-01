import { expect, test as bunTest } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = readFileSync(new URL("../../scripts/auto-f5-verify.sh", import.meta.url), "utf8");
const helpers = [
  "log", "require_command", "prepare_textedit_sink", "read_textedit_sink",
  "run_f5_capture_cycle", "wait_for_recording_to_stop", "start_audio_loop", "stop_audio_loop",
].map((name) => {
  const match = script.match(new RegExp("^" + name + "\\(\\) \\{[^]*?^\\}", "m"));
  if (!match) throw new Error(name);
  return match[0];
}).join("\n");

// Only a hang guard: the polling clock is virtual. One case starts many processes:
// 0.4 s on a quiet Mac, over 3 s once in the full suite.
const RUN_LIMIT_MS = 20_000;
const test = (name: string, body: () => void) => bunTest(name, body, 3 * RUN_LIMIT_MS);

function run(body: string, commands: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "capture-"));
  try {
    for (const [name, code] of Object.entries(commands)) {
      writeFileSync(join(dir, name), "#!/bin/bash\n" + code, { mode: 0o700 });
    }
    // Only fakes are on PATH. Never load the verifier entry point or real senders.
    const result = Bun.spawnSync(["/bin/bash", "-c", `set -eu
      PATH="$PWD"
      WORK_DIR="$PWD"
      SINK_FILE="$PWD/test sink.txt"
      AUDIO_FILE="$PWD/silent"
      ${helpers}
      ${body}`], { cwd: dir, env: process.env, timeout: RUN_LIMIT_MS });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const sinkCommands = {
  mkdir: "exit 0",
  sleep: "exit 0",
  // Run the extracted polling code with a virtual clock. Its subprocess still
  // resolves osascript exclusively from the temporary fake directory.
  python3: `exec /usr/bin/python3 -c '
import pathlib, subprocess, sys, time
tick = pathlib.Path("tick")
time.monotonic = lambda: int(tick.read_text())
time.sleep = lambda seconds: tick.write_text(str(time.monotonic() + seconds))
# Validate the remaining virtual budget without applying it to real process
# startup. The enclosing Bash run still has a wall-clock hang guard.
real_run = subprocess.run
def run_probe(*args, timeout, **kwargs):
    if timeout != 5 - time.monotonic():
        raise AssertionError(f"unexpected probe timeout {timeout}")
    return real_run(*args, **kwargs)
subprocess.run = run_probe
exec(sys.stdin.read())
' "$2"`,
  open: 'echo opened; [[ "$MODE" != failed ]]',
  osascript: `
    code=$(/bin/cat)
    [[ "$code" != *keystroke* && "$code" != *"key code"* ]] || echo keys
    [[ "$MODE" != failed ]] || echo unexpected-script
    front="$PWD/draft.txt"
    [[ "$MODE" != correct ]] || front="$PWD/test sink.txt"
    if [[ "$MODE" == delayed && "$(<tick)" == 1 ]]; then front="$PWD/test sink.txt"; fi
    if [[ "$code" == *"path of front document"* ]]; then
      [[ "$front" == "$2" ]] || exit 1
      [[ "$code" == *"first document whose path is expectedPath"* ]] || exit 1
    fi
    if [[ "$code" == *"set text of"* ]]; then echo cleared; else echo contents; fi`,
};

for (const mode of ["failed", "wrong", "correct", "delayed"]) {
  test(`auto-F5 capture gates playback and keys on ${mode} sink`, () => {
    const output = run(`
      export MODE=${mode}
      echo 0 >tick
      start_audio_loop() { echo playback; }
      send_f5_start_locked() { echo "start $(<tick)"; exit 0; }
      if ! run_f5_capture_cycle; then echo "aborted $(<tick)"; fi
    `, sinkCommands);
    if (mode === "correct" || mode === "delayed") {
      expect(output).toContain("cleared");
      expect(output).toEndWith(`playback\nstart ${mode === "delayed" ? 1 : 0}`);
      expect(output).not.toContain("keys");
    } else {
      expect(output).toBe(`opened\naborted ${mode === "wrong" ? 5 : 0}`);
    }
  });
}

test("auto-F5 capture refuses a switched draft at readback", () => {
  expect(run('export MODE=wrong; read_textedit_sink || echo rejected', sinkCommands)).toBe("rejected");
  expect(run('export MODE=correct; read_textedit_sink', sinkCommands)).toBe("contents");
});

for (const state of ["idle", "transcribing"]) {
  test(`auto-F5 capture bounds stuck recorder in ${state}`, () => {
    const output = run(`
      echo 0 >tick
      current_recording_state() { echo ${state}; }
      if wait_for_recording_to_stop 8; then echo success; else echo timeout; fi
      echo "$(<tick)"
    `, {
      date: 'echo "$(<tick)"',
      sleep: 'echo "$(( $(<tick) + 1 ))" >tick',
      pgrep: '(( $(<tick) < 9 ))',
    });
    expect(output).toEndWith("timeout\n8");
  });
}

test("auto-F5 capture stops and waits for its own active player", () => {
  const output = run(`
    echo fixture >"$AUDIO_FILE"
    start_audio_loop
    for ((i=0; i<100; i++)); do [[ -f ready ]] && break; /bin/sleep .01; done
    [[ -f ready ]]
    stop_audio_loop
    [[ -f exited ]] && echo reaped || echo still-running
    [[ ! -f broad ]] || echo broad-kill
    : >release
    for ((i=0; i<100; i++)); do [[ -f exited ]] && break; /bin/sleep .01; done
  `, {
    pkill: ": >broad",
    afplay: `
      trap ': >exited; exit 0' TERM
      : >ready
      for ((i=0; i<150; i++)); do [[ -f release ]] && break; /bin/sleep .01; done
      : >exited`,
  });
  expect(output).toEndWith("reaped");
});
