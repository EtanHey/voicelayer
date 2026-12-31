import { afterEach, expect, it, spyOn } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { polishWarmupMessages, requestPolishWarmupOverHttp } from "../stt-polish";
import { sttTestPaths } from "./setup/stt-env";

const spies: Array<{ mockRestore(): void }> = [];
afterEach(() => { for (const spy of spies.splice(0)) spy.mockRestore(); });

function python(command: string, ...args: string[]) {
  const result = Bun.spawnSync([command, "-B", ...args], { env: process.env, stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString();
}

it("writes, checks and replaces the saved file without loading MLX", () => {
  python("python3", join(import.meta.dir, "polish_fast_start_test.py"));
});

it("tells the launcher the exact messages the daemon sends at a launch", async () => {
  let sent: { max_tokens: number; messages: Array<{ role: string; content: string }> } | undefined;
  spies.push(spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (_: unknown, init?: RequestInit) => {
    sent = JSON.parse(String(init?.body));
    return Response.json({ choices: [{ message: { content: "Warm" } }] });
  }, { preconnect: globalThis.fetch.preconnect })));
  await requestPolishWarmupOverHttp("http://127.0.0.1:9/v1/chat/completions", sttTestPaths(), 1_000, new AbortController().signal);
  expect(sent?.messages).toEqual(polishWarmupMessages(sttTestPaths()));
  const fields = python("python3", "-c", "import sys; sys.path.insert(0, sys.argv[1]); import polish_fast_start as f; print(*sorted(f.FIELDS))", join(import.meta.dir, ".."));
  expect(Object.keys(sent!).sort()).toEqual(fields.trim().split(" "));
  expect(sent?.messages.map(({ role }) => role)).toEqual(["system", "user"]);
  // The launcher finds the end of the fixed text by these words.
  expect(sent?.messages[0]!.content).not.toContain("Warm up.");
  expect(sent?.messages[1]!.content).toContain("Warm up.");
  expect(sent?.max_tokens).toBe(1);
});

// The real MLX-LM server code, with a tiny random model on the CPU, as in polish-copy-ahead.test.ts.
const binary = ["/Library/Frameworks/Python.framework/Versions/3.13/bin/mlx_lm.server", "/opt/homebrew/bin/mlx_lm.server"].find(path => existsSync(path));
const interpreter = binary && /^#!(\S+)/.exec(readFileSync(binary, "utf8"))?.[1];
const checked = interpreter && Bun.spawnSync([interpreter, "-B", "-c", `
import sys
from importlib.metadata import version
sys.path.insert(0, sys.argv[1])
import polish_copy_ahead
sys.exit((version("mlx-lm"), version("mlx")) not in polish_copy_ahead.CHECKED)
`, join(import.meta.dir, "..")], { env: process.env, stderr: "ignore" }).exitCode === 0;
if (!checked) console.warn("SKIP polish fast start against real MLX-LM: no checked MLX pair is installed");

it.skipIf(!checked)("starts from the saved file with the same replies through the real MLX-LM server code", () => {
  python(interpreter!, join(import.meta.dir, "polish_fast_start_real_test.py"));
}, 60_000);
