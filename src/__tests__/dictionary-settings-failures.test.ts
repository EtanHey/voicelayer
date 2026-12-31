import { expect, test } from "bun:test";
import { join } from "node:path";

// Keep filesystem faults and recognizer state local to one process. A test
// timeout alone cannot interrupt a synchronous loop inside addPromptTerm.
async function runCase(scenario: string, mode: "control" | "fault" | "read" | "corrupt" | "shape") {
  expect(process.env.VOICELAYER_TEST_ISOLATED).toBe("1");
  const fixture = join(import.meta.dir, "fixtures", "dictionary-settings-child.ts");
  const child = Bun.spawn([process.execPath, fixture, scenario, mode], {
    env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    child.kill("SIGKILL");
  }, 2500);
  try {
    const [exit, out, err] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    if (expired) throw new Error(`${scenario} ${mode} exceeded 2500 ms: ${err}`);
    expect({ exit, out: out.trim(), err: exit ? err : "" }).toEqual({
      exit: 0, out: `${scenario} ${mode} complete`, err: "",
    });
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child.exited;
  }
}

test("dictionary and settings / a read error aborts the edit without moving the file",
  () => runCase("toggle", "read"), 4000);

for (const mode of ["corrupt", "shape"] as const) {
  test(`dictionary and settings / toggle saves original bytes before recovery: ${mode}`,
    () => runCase("toggle", mode), 4000);
}

for (const [scenario, control, fault] of [
  ["variant", "adds a new alias", "rejects a target owned as a variant without disabling its correction"],
  ["remove", "removes selected Parakeet and switches to Whisper", "preserves selection and files on second unlink failure"],
  ["directory", "times out on a fresh lock", "bounds retries on an unremovable stale lock directory"],
  ["sync", "publishes a vocabulary edit", "closes the descriptor and removes lock names after failed fsync"],
  ["toggle", "merges a pause toggle with saved polish off", "keeps corrupt settings in place if backup fails"],
] as const) {
  test(`dictionary and settings / ${scenario} control: ${control}`, () => runCase(scenario, "control"), 4000);
  test(`dictionary and settings / ${scenario} fault: ${fault}`, () => runCase(scenario, "fault"), 4000);
}
