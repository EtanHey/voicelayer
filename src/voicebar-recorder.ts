/**
 * The daemon's side of VoiceBar's own recorder (w99). VoiceBar opens the microphone when the key goes down and holds
 * the sound; `record` names a private socket and a token, and the take is read from there instead of from a new sox.
 * Wire format: `flow-bar/Sources/VoiceBar/PressRecorderSocket.swift`. Model: `formal/press-recorder`.
 */
import { connect, type Socket } from "node:net";

export interface RecorderSource { path: string; token: string }

// Which recorder protocol this daemon speaks. VoiceBar records from the key press only for a daemon that says so.
export const VOICEBAR_RECORDER_VERSION = 1;
// The header needs an open microphone, and a sleeping Bluetooth device can take seconds. VoiceBar holds the sound
// meanwhile, so waiting loses nothing.
export const RECORDER_HEADER_TIMEOUT_MS = 8000;
// After a stop, or after VoiceBar ended the take by itself: how long nothing at all may arrive.
export const RECORDER_END_LIMIT_MS = 5000;
const MAX_HEADER_BYTES = 4096;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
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
  /** How much sound the take has after he let go, and whether the sound at the release was his. Null: not known. */
  tail(): { ms: number | null; spokeOn: boolean | null };
  /** Ask for the end: VoiceBar waits for the last word, closes the microphone, sends the rest. A repeat does nothing. */
  stop(): void;
  /** Nothing more is wanted: VoiceBar may forget what it still holds. */
  kill(): void;
  /** Settles only on VoiceBar's word that the microphone is closed, or when its end of the socket is gone. */
  readonly exited: Promise<number>;
}

// VoiceBar did not answer in time and has not let go either, so its microphone may be open. It was told to stop.
// `late` is the take if it still comes, or null once VoiceBar has closed without one.
export class VoiceBarRecorderStuckError extends Error {
  constructor(readonly exited: Promise<number>, readonly late: Promise<VoiceBarRecorder | null>) {
    super("the microphone did not answer in time. Try again.");
  }
}

export function parseRecorderSource(value: unknown): RecorderSource | null {
  if (typeof value !== "object" || value === null) return null;
  const { path, token } = value as Record<string, unknown>;
  if (typeof path !== "string" || !path.startsWith("/") || Buffer.byteLength(path) > 103) return null;
  if (typeof token !== "string" || !token || token.length > 64) return null;
  return { path, token };
}

// Rejects with VoiceBarRecorderStuckError, or with another error once the connection is gone. Either way the start has
// failed: what VoiceBar heard, it keeps itself (`src/kept-takes.ts`).
export function openVoiceBarRecorder(
  source: RecorderSource,
  onReady: (stages: Record<string, unknown>) => void = () => {},
  timeoutMs = RECORDER_HEADER_TIMEOUT_MS,
): Promise<VoiceBarRecorder> {
  return new Promise((resolve, reject) => {
    const socket: Socket = connect({ path: source.path });
    const { promise: exited, resolve: exit } = Promise.withResolvers<number>();
    const { promise: lateTake, resolve: arrivedLate } = Promise.withResolvers<VoiceBarRecorder | null>();
    let pending: Buffer = Buffer.alloc(0);
    let opened = false, ended = false, stopped = false, late = false;
    let reason: string | null = null, tail: ReturnType<VoiceBarRecorder["tail"]> = { ms: null, spokeOn: null };
    let failure = new Error("VoiceBar no longer has it. Check History, then try again.");
    let sound!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({ start: (controller) => { sound = controller; } });

    const send = (message: object) => { if (!ended && socket.writable) socket.write(JSON.stringify(message) + "\n"); };
    const stop = () => { if (!stopped) { stopped = true; send({ cmd: "stop" }); } };
    const timer = setTimeout(() => {
      late = true;
      stop();
      reject(new VoiceBarRecorderStuckError(exited, lateTake));
    }, timeoutMs);
    const finish = () => {
      if (ended) return;
      ended = true;
      try { sound.close(); } catch { /* The reader cancelled it. */ }
      exit(0);
      socket.end();
    };

    const readHeader = (): boolean => {
      const newline = pending.indexOf(0x0a);
      if ((newline < 0 ? pending.length : newline) > MAX_HEADER_BYTES) throw new Error("header too long");
      if (newline < 0) return false;
      const header = JSON.parse(pending.subarray(0, newline).toString("utf8"));
      if (header.v !== VOICEBAR_RECORDER_VERSION ||
          !Number.isInteger(header.rate) || header.rate < 8000 || header.rate > 384_000 ||
          !Number.isInteger(header.channels) || header.channels < 1 || header.channels > 64) {
        throw new Error("unsupported header");
      }
      pending = pending.subarray(newline + 1);
      opened = true;
      clearTimeout(timer);
      const recorder: VoiceBarRecorder = {
        stderr: null, stdout, exited, stop,
        sampleRate: header.rate, channels: header.channels, heldBytes: Number(header.held_bytes) || 0,
        endReason: () => reason, tail: () => tail,
        kill: () => send({ cmd: "close" }),
      };
      if (late) arrivedLate(recorder); else resolve(recorder);
      return true;
    };

    const onData = (data: Buffer) => {
      pending = pending.length === 0 ? Buffer.from(data) : Buffer.concat([pending, data]);
      try {
        if (!opened && !readHeader()) return;
        while (!ended && pending.length >= FRAME_HEAD_BYTES) {
          const end = FRAME_HEAD_BYTES + pending.readUInt32LE(1);
          if (end > MAX_FRAME_BYTES) throw new Error("frame too long");
          if (pending.length < end) break;
          const type = pending[0], body = pending.subarray(FRAME_HEAD_BYTES, end);
          pending = pending.subarray(end);
          if (type === SOUND) { try { sound.enqueue(new Uint8Array(body)); } catch { /* Nobody reads any more. */ } }
          else if (type === READY) onReady(JSON.parse(body.toString("utf8")));
          else if (type === END) {
            const last = JSON.parse(body.toString("utf8"));
            reason = String(last.reason);
            tail = { ms: Number.isFinite(last.tail_ms) && last.tail_ms >= 0 ? last.tail_ms : null, spokeOn: typeof last.spoke_on === "boolean" ? last.spoke_on : null };
            finish();
          }
        }
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
        console.error(`[voicelayer] VoiceBar's recorder sent something unreadable: ${failure.message}`);
        // Hang up and wait: VoiceBar closes its microphone, keeps what it had not sent, then closes the connection.
        pending = Buffer.alloc(0);
        socket.off("data", onData);
        socket.resume();
        socket.end();
      }
    };
    // `reads_tail`: this daemon ends a take at END and knows `tail_ms` and `spoke_on`. Without it VoiceBar waits 250 ms.
    socket.on("connect", () => send({ token: source.token, reads_tail: true }));
    socket.on("data", onData);
    socket.on("error", () => { if (!opened) failure = new Error("VoiceBar did not send it. Check History, then try again."); });
    // The other end is gone, so its microphone client is too: macOS closes a dead process's device.
    socket.on("close", () => {
      clearTimeout(timer);
      finish();
      arrivedLate(null);
      if (!opened && !late) reject(failure);
    });
  });
}
