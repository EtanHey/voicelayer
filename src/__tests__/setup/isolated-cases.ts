import { test } from "bun:test";

// Bun starts the test timeout before a case can take a slot. Allow for the
// queue, but still enforce the original budget on each case's own work.
export function isolatedCases(timeout: number) {
  let free = 4;
  const waiting: Array<() => void> = [];
  return (name: string, body: () => Promise<void>) => test.concurrent(name, async () => {
    if (free) free--;
    else await new Promise<void>(resolve => waiting.push(resolve));
    const started = performance.now();
    try {
      await body();
      if (performance.now() - started > timeout) throw Error(`Case exceeded ${timeout} ms`);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free++;
    }
  }, timeout * 10);
}

export async function runIsolated(command: string[], env: NodeJS.ProcessEnv, timeout?: number) {
  const child = Bun.spawn(command, {
    env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe", timeout,
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}
