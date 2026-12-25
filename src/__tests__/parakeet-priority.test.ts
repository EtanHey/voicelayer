import { expect, test } from "bun:test";
import { join } from "path";

async function priorities(value: string): Promise<number[]> {
  const proc = Bun.spawn(["python3", "-B", join(import.meta.dir, "parakeet-priority.py"), value], { env: process.env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect([stderr, code]).toEqual(["", 0]);
  return stdout.trim().split(" ").map(Number);
}

test.skipIf(process.platform !== "darwin")("the recognizer's decode thread really gets a higher priority, and only when asked", async () => {
  for (const value of ["", "0", "off", "maybe"]) expect(await priorities(value)).toEqual([31, 31, 31]);
  for (const value of ["1", " On "]) expect(await priorities(value)).toEqual([31, 46, 46]);
});
