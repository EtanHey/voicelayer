/**
 * The daemon's side of VoiceBar's own recorder (w99). VoiceBar opens the microphone when the key goes down and holds
 * the sound; `record` names a private socket and a token, and the take is read from there instead of from a new sox.
 * Wire format: `flow-bar/Sources/VoiceBar/PressRecorderSocket.swift`. Model: `formal/press-recorder`.
 */
import { connect, type Socket } from "node:net";

export interface RecorderSource { path: string; token: string }

/** A header needs no microphone, only a running VoiceBar. Slower than this and sox takes over. */
export const RECORDER_HEADER_TIMEOUT_MS = 1500;
/** After a stop, or after VoiceBar ended the take by itself: how long the missing other half may take. */
export const RECORDER_END_LIMIT_MS = 5000;
const FRAME_HEAD_BYTES = 5;
const SOUND = 0x41, READY = 0x52, END = 0x45;

export interface VoiceBarRecorder {
  readonly pid?: undefined;
  readonly sampleRate: number;
  readonly channels: number;
  /** Sound VoiceBar already held when we connected, in its own bytes: how far back the take begins. */
  readonly heldBytes: number;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: null;
  /** Why the sound ended. Null while it runs, and for good if VoiceBar vanished without saying. */
  endReason(): string | null;
  /** Ask for the end: VoiceBar keeps its tail, closes the microphone, sends the rest. A repeat does nothing. */
  stop(): void;
  /** Nothing more is wanted. */
  kill(): void;
  /** Settles only on VoiceBar's word that the microphone is closed, or when its end of the socket is gone. */
  readonly exited: Promise<number>;
}

export function parseRecorderSource(value: unknown): RecorderSource | null {
  if (typeof value !== "object" || value === null) return null;
  const { path, token } = value as Record<string, unknown>;
  if (typeof path !== "string" || !path.startsWith("/") || Buffer.byteLength(path) > 103) return null;
  if (typeof token !== "string" || !token || token.length > 64) return null;
  return { path, token };
}

/** Rejects when there is no usable header in time; the caller then records with sox. */
export function openVoiceBarRecorder(
  source: RecorderSource,
  onReady: (stages: Record<string, unknown>) => void = () => {},
  timeoutMs = RECORDER_HEADER_TIMEOUT_MS,
): Promise<VoiceBarRecorder> {
  return new Promise((resolve, reject) => {
    const socket: Socket = connect({ path: source.path });
    const { promise: exited, resolve: exit } = Promise.withResolvers<number>();
    let pending: Buffer = Buffer.alloc(0);
    let opened = false, ended = false, stopped = false;
    let reason: string | null = null;
    let sound!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({ start: (controller) => { sound = controller; } });

    const fail = (error: Error) => { clearTimeout(timer); socket.destroy(); reject(error); };
    const timer = setTimeout(() => fail(new Error("no header in time")), timeoutMs);
    const finish = () => {
      if (ended) return;
      ended = true;
      try { sound.close(); } catch { /* The reader cancelled it. */ }
      exit(0);
      socket.end();
    };
    const send = (message: object) => { if (!ended && !socket.destroyed) socket.write(JSON.stringify(message) + "\n"); };

    const readHeader = (): boolean => {
      const newline = pending.indexOf(0x0a);
      if (newline < 0) return false;
      const header = JSON.parse(pending.subarray(0, newline).toString("utf8"));
      if (header.v !== 1 || !Number.isInteger(header.rate) || header.rate < 8000 || header.rate > 384_000 ||
          !Number.isInteger(header.channels) || header.channels < 1 || header.channels > 64) {
        throw new Error("unsupported header");
      }
      pending = pending.subarray(newline + 1);
      opened = true;
      clearTimeout(timer);
      resolve({
        stderr: null, stdout, exited,
        sampleRate: header.rate, channels: header.channels, heldBytes: Number(header.held_bytes) || 0,
        endReason: () => reason,
        stop: () => { if (!stopped) { stopped = true; send({ cmd: "stop" }); } },
        kill: () => send({ cmd: "close" }),
      });
      return true;
    };

    socket.on("connect", () => send({ token: source.token }));
    socket.on("data", (data: Buffer) => {
      pending = pending.length === 0 ? Buffer.from(data) : Buffer.concat([pending, data]);
      try {
        if (!opened && !readHeader()) return;
        while (!ended && pending.length >= FRAME_HEAD_BYTES) {
          const end = FRAME_HEAD_BYTES + pending.readUInt32LE(1);
          if (pending.length < end) break;
          const type = pending[0], body = pending.subarray(FRAME_HEAD_BYTES, end);
          pending = pending.subarray(end);
          if (type === SOUND) { try { sound.enqueue(new Uint8Array(body)); } catch { /* Nobody reads any more. */ } }
          else if (type === READY) onReady(JSON.parse(body.toString("utf8")));
          else if (type === END) { reason = String(JSON.parse(body.toString("utf8")).reason); finish(); }
        }
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        if (!opened) return fail(failure);
        console.error(`[voicelayer] VoiceBar's recorder sent something unreadable: ${failure.message}`);
        socket.destroy();
      }
    });
    socket.on("error", (error) => { if (!opened) fail(error); });
    // The other end is gone, so its microphone client is too: macOS closes a dead process's device.
    socket.on("close", () => { if (opened) finish(); else fail(new Error("VoiceBar refused this take")); });
  });
}
