import { expect, test } from "bun:test";
import { join } from "path";

test.skipIf(process.platform !== "darwin")("the recognizer raises its decode thread only when asked", async () => {
  const proc = Bun.spawn(["python3", "-B", join(import.meta.dir, "parakeet-priority.py")], { env: process.env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(stderr).toBe("");
  expect(code).toBe(0);
  expect(stdout).toContain("on is user-interactive");
});
