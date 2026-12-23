import { throwIfAbortedSafe } from "../abort";
/** Keep corpus generators in the watchdog group. Otherwise own the group here. */
export async function runSpeechGeneration(argv: string[], signal?: AbortSignal, timeoutMs = 60_000,
  onSpawn?: (pid: number) => void): Promise<number> {
  throwIfAbortedSafe(signal);
  const supervised = process.env.VOICELAYER_CORPUS_RUNNER_PID === String(process.ppid);
  const proc = Bun.spawn(argv, { env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" }, detached: !supervised, stdout: "ignore", stderr: "pipe" });
  const stderr = (async () => {
    let tail = "";
    const decoder = new TextDecoder();
    for await (const chunk of proc.stderr) tail = (tail + decoder.decode(chunk, { stream: true })).slice(-4096);
    return tail;
  })();
  const kill = () => { try { if (supervised) proc.kill("SIGKILL"); else process.kill(-proc.pid, "SIGKILL"); } catch {} };
  process.once("exit", kill);
  const timeout = setTimeout(kill, timeoutMs);
  signal?.addEventListener("abort", kill, { once: true });
  try {
    onSpawn?.(proc.pid);
    if (signal?.aborted) kill();
    const code = await proc.exited;
    const tail = await stderr;
    if (code !== 0) console.error(`[speech] generator exited ${code}: ${tail}`);
    throwIfAbortedSafe(signal);
    return code;
  } finally {
    process.removeListener("exit", kill);
    clearTimeout(timeout); signal?.removeEventListener("abort", kill);
  }
}
