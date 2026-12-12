import { accessSync, constants, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runSpeechGeneration } from "./generation-process";
import { needsTempoInputDecode, noteTempoInputFallback, tempoInputDecodeArgv, tempoInputDecoder } from "./tempo-input";

/** The helper's output was reconfigured, so its previous sample timeline is invalid. */
export const NATIVE_READ_ROUTE_CHANGED = 75;
/** The helper rejected one clip before scheduling any frames. The transport is still live. */
export const NATIVE_READ_CLIP_FAILED = -1;

export interface NativeReadStart {
  epochMs: number;
  uptimeMs: number;
  /** Physical duration of the submitted buffer, at its playback rate. */
  durationMs: number;
  speech?: { startMs: number; endMs: number };
}

export interface NativeReadClip {
  pid: number;
  started: Promise<boolean>;
  audible: Promise<NativeReadStart | undefined>;
  /** True after the last decoded frame was rendered to the shared output. */
  rendered: Promise<boolean>;
  /** A drained or rejected clip, or the exit status of a stopped helper. */
  exited: Promise<number>;
  kill(signal: "SIGTERM" | "SIGKILL"): void;
}

type Transport = {
  child: Bun.Subprocess<"pipe", "pipe", "inherit">;
  clips: Map<number, {
    audible: ReturnType<typeof Promise.withResolvers<NativeReadStart | undefined>>;
    rendered: ReturnType<typeof Promise.withResolvers<boolean>>;
    exited: ReturnType<typeof Promise.withResolvers<number>>;
  }>;
  stopping: boolean;
};

type TempoPreparation = { ready: Promise<string>; consumers: number };

let loggedMissingPlayer = false;

export function nativeReadPlayerPath(): string | undefined {
  if (process.platform !== "darwin") return;
  const override = process.env.VOICELAYER_NATIVE_READ_PLAYER?.trim();
  if (process.env.VOICELAYER_TEST_ISOLATED === "1" && !override) return;
  const paths = override ? [override] : [
    "../../../MacOS/VoiceLayerReadPlayer",
    "../../.build.noindex/swift/release/VoiceLayerReadPlayer",
    "../../.build.noindex/swift/debug/VoiceLayerReadPlayer",
    "../../flow-bar/.build/release/VoiceLayerReadPlayer",
    "../../flow-bar/.build/debug/VoiceLayerReadPlayer",
  ].map(path => fileURLToPath(new URL(path, import.meta.url)));
  for (const path of paths) {
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return path;
    } catch {}
  }
  if (!loggedMissingPlayer) {
    loggedMissingPlayer = true;
    console.warn("[tts] VoiceLayerReadPlayer unavailable; using per-chunk playback. Build the checkout helper or set VOICELAYER_NATIVE_READ_PLAYER.");
  }
  return undefined;
}

/** Owns a single output timeline for one read. File preparation never submits audio to the device. */
export class NativeReadPlayer {
  private transport?: Transport;
  private readonly tempo = new Map<string, TempoPreparation>();
  private readonly preparation = new AbortController();
  private scratch?: string;
  private sequence = 0;
  private routeChanged = false;

  constructor(
    private readonly executable: string,
    private readonly muted: boolean,
    private readonly sox: string | null,
    private readonly tempoParams: readonly string[],
    /** Core Audio decoder for SoX's input; null keeps the original file as SoX input. */
    private readonly decoder: string | null = tempoInputDecoder(),
  ) {}

  supportsRate(rate: number): boolean { return !this.routeChanged && (rate === 1 || this.sox !== null); }

  useRouteFallback(): void {
    if (this.routeChanged) return;
    this.routeChanged = true;
    console.warn("[tts] Native read output changed; continuing this read with per-chunk playback.");
  }

  prepare(path: string, rate: number): void {
    if (rate !== 1 && this.supportsRate(rate)) void this.prepareTempo(path, rate).ready.catch(() => {});
  }

  start(path: string, rate: number): NativeReadClip {
    this.preparation.signal.throwIfAborted();
    const transport = this.transport ?? this.connect();
    const id = ++this.sequence;
    const clip = { audible: Promise.withResolvers<NativeReadStart | undefined>(), rendered: Promise.withResolvers<boolean>(),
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
      const key = `${rate}:${path}`;
      const preparation = this.prepareTempo(path, rate);
      preparation.consumers++;
      void (async () => {
        let audio: string | undefined;
        try {
          audio = await preparation.ready;
          submit(audio);
          await clip.audible.promise;
        } catch {
          if (!transport.stopping) this.finish(transport, id, NATIVE_READ_CLIP_FAILED);
        } finally {
          // A replacement may still be waiting for the same WAV after its predecessor stops.
          if (--preparation.consumers === 0) {
            if (this.tempo.get(key) === preparation) this.tempo.delete(key);
            if (audio) { try { rmSync(audio, { force: true }); } catch {} }
          }
        }
      })();
    }

    return { pid: transport.child.pid, started: clip.audible.promise.then(Boolean), audible: clip.audible.promise,
      rendered: clip.rendered.promise, exited: clip.exited.promise,
      kill: signal => this.stop(transport, signal) };
  }

  private connect(): Transport {
    const child = Bun.spawn([this.executable, ...(this.muted ? ["--muted"] : [])],
      { env: process.env, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    const transport: Transport = { child, clips: new Map(), stopping: false };
    this.transport = transport;
    const events = this.readEvents(transport).catch(() => this.stop(transport, "SIGKILL"));
    void Promise.all([child.exited, events]).then(([code]) => {
      if (this.transport === transport) this.transport = undefined;
      if (!transport.stopping && code === NATIVE_READ_ROUTE_CHANGED) this.useRouteFallback();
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
        const [phase, token, ...fields] = line.split(" ");
        const id = Number(token);
        const clip = transport.clips.get(id);
        if (!clip || transport.stopping) continue;
        if (phase === "audible") {
          const [epochMs, uptimeMs, durationMs, startMs, endMs] = fields.map(Number);
          if (fields.length !== 5 || fields.some(field => field === "") ||
              ![epochMs, uptimeMs, durationMs, startMs, endMs].every(Number.isFinite) ||
              epochMs <= 0 || uptimeMs < 0 || durationMs <= 0) continue;
          const speech = startMs >= 0 && endMs > startMs && endMs <= durationMs ? { startMs, endMs } : undefined;
          clip.audible.resolve({ epochMs, uptimeMs, durationMs, speech });
        }
        if (phase === "rendered") clip.rendered.resolve(true);
        if (phase === "drained") this.finish(transport, id, 0);
        if (phase === "failed") this.finish(transport, id, NATIVE_READ_CLIP_FAILED);
      }
    }
  }

  private finish(transport: Transport, id: number, code: number): void {
    const clip = transport.clips.get(id);
    if (!clip) return;
    transport.clips.delete(id);
    clip.audible.resolve(undefined);
    clip.rendered.resolve(false);
    clip.exited.resolve(code);
  }

  private stop(transport: Transport, signal: "SIGTERM" | "SIGKILL"): void {
    transport.stopping = true;
    if (this.transport === transport) this.transport = undefined;
    try { transport.child.kill(signal); } catch {}
  }

  private prepareTempo(path: string, rate: number): TempoPreparation {
    const key = `${rate}:${path}`;
    const existing = this.tempo.get(key);
    if (existing) return existing;
    const ready = Promise.resolve().then(async () => {
      this.scratch ??= mkdtempSync(join(tmpdir(), "voicelayer-tempo-"));
      const output = join(this.scratch, `${++this.sequence}.wav`);
      const input = await this.decodeTempoInput(path, this.scratch);
      try {
        const exit = await runSpeechGeneration([this.sox!, input, "-e", "floating-point", "-b", "32", output,
          "tempo", "-s", String(rate), ...this.tempoParams], this.preparation.signal);
        if (exit !== 0) throw new Error("Could not render SoX playback tempo");
      } finally {
        if (input !== path) { try { rmSync(input, { force: true }); } catch {} }
      }
      return output;
    });
    const preparation = { ready, consumers: 0 };
    this.tempo.set(key, preparation);
    return preparation;
  }

  /** w11: SoX ignores the MP3 gapless tag, so it tempo-scales Core Audio's decode (see tempo-input.ts). */
  private async decodeTempoInput(path: string, scratch: string): Promise<string> {
    if (!needsTempoInputDecode(path)) return path;
    if (!this.decoder) { noteTempoInputFallback("afconvert unavailable"); return path; }
    const decoded = join(scratch, `${++this.sequence}.decoded.wav`);
    let exit: number;
    try {
      exit = await runSpeechGeneration(tempoInputDecodeArgv(this.decoder, path, decoded), this.preparation.signal);
    } catch (error) {
      try { rmSync(decoded, { force: true }); } catch {}
      throw error;
    }
    if (exit === 0) return decoded;
    try { rmSync(decoded, { force: true }); } catch {}
    noteTempoInputFallback(`afconvert exited ${exit}`);
    return path;
  }

  async close(): Promise<void> {
    const transport = this.transport;
    if (transport) this.stop(transport, "SIGTERM");
    this.preparation.abort();
    await Promise.allSettled([transport?.child.exited, ...Array.from(this.tempo.values(), preparation => preparation.ready)]);
    if (this.scratch) rmSync(this.scratch, { recursive: true, force: true });
  }
}
