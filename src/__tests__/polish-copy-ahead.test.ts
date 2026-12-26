import { expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

function run(python: string, file: string) {
  const result = Bun.spawnSync([python, "-B", join(import.meta.dir, file)], {
    env: process.env,
    stderr: "pipe",
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  if (file === "polish_request_test.py") console.log(result.stdout.toString().trim());
}

it("verifies greedy rows and cache rollback without loading MLX", () => {
  run("python3", "polish_copy_ahead_test.py");
});

// The real MLX-LM server code, with a tiny random model on the CPU. It needs
// an interpreter that has a checked MLX-LM and MLX pair.
const binary = ["/Library/Frameworks/Python.framework/Versions/3.13/bin/mlx_lm.server", "/opt/homebrew/bin/mlx_lm.server"].find(path => existsSync(path));
const python = binary && /^#!(\S+)/.exec(readFileSync(binary, "utf8"))?.[1];
const checked = python && Bun.spawnSync([python, "-B", "-c", `
import sys
from importlib.metadata import version
sys.path.insert(0, sys.argv[1])
import polish_copy_ahead
sys.exit((version("mlx-lm"), version("mlx")) not in polish_copy_ahead.CHECKED)
`, join(import.meta.dir, "..")], { env: process.env, stderr: "ignore" }).exitCode === 0;
if (!checked) console.warn("SKIP polish copy-ahead against real MLX-LM: no checked MLX pair is installed");

it.skipIf(!checked)("gives stock replies and caches through the real MLX-LM server code", () => {
  run(python!, "polish_copy_ahead_real_test.py");
}, 60_000);

it.skipIf(!checked)("admits only launch requests and retains the tiny model replies", () => {
  run(python!, "polish_request_test.py");
}, 60_000);
