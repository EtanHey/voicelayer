import { accessSync, constants, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runSpeechGeneration } from "./generation-process";

export interface NativeReadClip {
  pid: number;
  started: Promise<boolean>;
  /** True after the last decoded frame was rendered to the shared output. */
  rendered: Promise<boolean>;
  /** The device drained the clip, or the helper exited after being stopped. */
  exited: Promise<number>;
  kill(signal: "SIGTERM" | "SIGKILL"): void;
}

type Transport = {
  child: Bun.Subprocess<"pipe", "pipe", "inherit">;
  clips: Map<number, {
    started: ReturnType<typeof Promise.withResolvers<boolean>>;
    rendered: ReturnType<typeof Promise.withResolvers<boolean>>;
    exited: ReturnType<typeof Promise.withResolvers<number>>;
  }>;
  stopping: boolean;
};

export function nativeReadPlayerPath(): string | undefined {
  if (process.platform !== "darwin") return;
  const path = process.env.VOICELAYER_NATIVE_READ_PLAYER ??
    fileURLToPath(new URL("../../../MacOS/VoiceLayerReadPlayer", import.meta.url));
  try { accessSync(path, constants.X_OK); return path; }
  catch { return undefined; }
}

/** Owns a single output timeline for one read. File preparation never submits audio to the device. */
export class NativeReadPlayer {
  private transport?: Transport;
  private readonly tempo = new Map<string, Promise<string>>();
  private readonly preparation = new AbortController();
  private scratch?: string;
  private sequence = 0;

  constructor(
    private readonly executable: string,
    private readonly muted: boolean,
    private readonly sox: string | null,
    private readonly tempoParams: readonly string[],
  ) {}

  supportsRate(rate: number): boolean { return rate === 1 || this.sox !== null; }

  prepare(path: string, rate: number): void {
    if (rate !== 1 && this.supportsRate(rate)) void this.prepareTempo(path, rate).catch(() => {});
  }

  start(path: string, rate: number): NativeReadClip {
    this.preparation.signal.throwIfAborted();
    const transport = this.transport ?? this.connect();
    const id = ++this.sequence;
    const clip = { started: Promise.withResolvers<boolean>(), rendered: Promise.withResolvers<boolean>(),
      exited: Promise.withResolvers<number>() };
    transport.clips.set(id, clip);
    const submit = (audio: string) => {
      if (transport.stopping || !transport.clips.has(id)) return;
      try {
        transport.child.stdin.write(JSON.stringify({ id, path: audio }) + "\n");
        void Promise.resolve(transport.child.stdin.flush()).catch(() => this.stop(transport, "SIGKILL"));
      } catch { this.stop(transport, "SIGKILL"); }
    };
    if (rate === 1) submit(path);
    else {
      const preparation = this.prepareTempo(path, rate);
      void preparation.then(async audio => {
        submit(audio);
        // Once the helper has decoded the PCM, a later seek can regenerate it.
        await clip.started.promise;
        const key = `${rate}:${path}`;
        if (this.tempo.get(key) === preparation) this.tempo.delete(key);
        try { rmSync(audio, { force: true }); } catch {}
      }, () => this.finish(transport, id, 1));
    }

    return { pid: transport.child.pid, started: clip.started.promise, rendered: clip.rendered.promise, exited: clip.exited.promise,
      kill: signal => this.stop(transport, signal) };
  }

  private connect(): Transport {
    const child = Bun.spawn([this.executable, ...(this.muted ? ["--muted"] : [])],
      { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    const transport: Transport = { child, clips: new Map(), stopping: false };
    this.transport = transport;
    const events = this.readEvents(transport).catch(() => this.stop(transport, "SIGKILL"));
    void Promise.all([child.exited, events]).then(([code]) => {
      if (this.transport === transport) this.transport = undefined;
      for (const id of transport.clips.keys()) this.finish(transport, id, code || 1);
    });
    return transport;
  }

  private async readEvents(transport: Transport): Promise<void> {
    const decoder = new TextDecoder();
    let pending = "";
    for await (const bytes of transport.child.stdout) {
      const lines = (pending + decoder.decode(bytes, { stream: true })).split("\n");
      pending = lines.pop()!;
      for (const line of lines) {
        const [phase, token] = line.split(" ");
        const id = Number(token);
        const clip = transport.clips.get(id);
        if (!clip || transport.stopping) continue;
        if (phase === "started") clip.started.resolve(true);
        if (phase === "rendered") clip.rendered.resolve(true);
        if (phase === "drained") this.finish(transport, id, 0);
      }
    }
  }

  private finish(transport: Transport, id: number, code: number): void {
    const clip = transport.clips.get(id);
    if (!clip) return;
    transport.clips.delete(id);
    clip.started.resolve(false);
    clip.rendered.resolve(false);
    clip.exited.resolve(code);
  }

  private stop(transport: Transport, signal: "SIGTERM" | "SIGKILL"): void {
    transport.stopping = true;
    if (this.transport === transport) this.transport = undefined;
    try { transport.child.kill(signal); } catch {}
  }

  private prepareTempo(path: string, rate: number): Promise<string> {
    const key = `${rate}:${path}`;
    const existing = this.tempo.get(key);
    if (existing) return existing;
    const preparation = Promise.resolve().then(async () => {
      this.scratch ??= mkdtempSync(join(tmpdir(), "voicelayer-tempo-"));
      const output = join(this.scratch, `${++this.sequence}.wav`);
      const exit = await runSpeechGeneration([this.sox!, path, "-e", "floating-point", "-b", "32", output,
        "tempo", "-s", String(rate), ...this.tempoParams], this.preparation.signal);
      if (exit !== 0) throw new Error("Could not render SoX playback tempo");
      return output;
    });
    this.tempo.set(key, preparation);
    return preparation;
  }

  async close(): Promise<void> {
    const transport = this.transport;
    if (transport) this.stop(transport, "SIGTERM");
    this.preparation.abort();
    await Promise.allSettled([transport?.child.exited, ...this.tempo.values()]);
    if (this.scratch) rmSync(this.scratch, { recursive: true, force: true });
  }
}
