import { createConnection } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { FILE_TRANSCRIPTION_COMMAND, isFileLanguage, isFileRefusal, TRANSCRIPT_FORMAT,
  type FileLanguage, type FileRefusal, type FileTranscript } from "../file-transcription-protocol";
import { NDJSONByteFramer } from "../ndjson-byte-framer";
import { getMcpSocketPath } from "../paths";
import { readSpeechSecret } from "../speech-control";

export type LocalFileReason = "no-daemon" | "old-daemon" | Exclude<FileRefusal, "busy">;

export async function requestFileTranscription(path: string, language: FileLanguage | undefined,
  interrupted: AbortSignal, timeoutMs = 600_000): Promise<FileTranscript | LocalFileReason> {
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([interrupted, deadline]);
  let retryMs = 100;
  let busy = false;
  try {
    while (true) {
      const result = await sendFileRequest(path, language, signal);
      if (result !== "busy") return result;
      busy = true;
      await delay(retryMs, undefined, { signal });
      retryMs = Math.min(2000, retryMs * 2);
    }
  } catch (error) {
    if (deadline.aborted && !interrupted.aborted) {
      if (busy) throw new Error("VoiceLayer is still busy; file transcription timed out");
      throw new Error("Daemon file transcription timed out");
    }
    throw error;
  }
}

function sendFileRequest(path: string, language: FileLanguage | undefined, signal: AbortSignal): Promise<FileTranscript | LocalFileReason | "busy"> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const socket = createConnection(getMcpSocketPath());
    const framer = new NDJSONByteFramer();
    let connected = false;
    const abort = () => fail(signal.reason);
    const cleanup = () => {
      signal.removeEventListener("abort", abort);
      socket.destroy();
    };
    const fail = (error: unknown) => { cleanup(); reject(error); };
    signal.addEventListener("abort", abort, { once: true });
    socket.on("connect", () => {
      connected = true;
      try {
        socket.write(JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "voicelayer/speech",
          params: { cmd: FILE_TRANSCRIPTION_COMMAND, path, language, token: readSpeechSecret() },
        }) + "\n");
      } catch (error) { fail(error); }
    });
    socket.on("data", chunk => {
      const { lines, overflow } = framer.append(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      if (overflow) { fail(new Error("Oversized daemon file transcription response")); return; }
      for (const line of lines) {
        try {
          const reply = JSON.parse(line);
          if (reply.id !== 1) continue;
          if (reply.error) {
            const refusal = reply.error.data?.fileRefusal;
            if (reply.error.code === -32000 && isFileRefusal(refusal)) {
              cleanup();
              resolve(refusal);
              return;
            }
            if (reply.error.code === -32601 ||
                (reply.error.code === -32000 && reply.error.message === "Invalid speech command")) {
              cleanup();
              resolve("old-daemon");
              return;
            }
            throw new Error(String(reply.error.message));
          }
          const result = reply.result;
          if (result?.format !== TRANSCRIPT_FORMAT || typeof result.text !== "string" ||
              typeof result.backend !== "string" || typeof result.model !== "string" || !isFileLanguage(result.language)) {
            throw new Error("Invalid daemon file transcription response");
          }
          cleanup();
          resolve(result);
        } catch (error) { fail(error); }
        return;
      }
    });
    socket.on("error", error => {
      const code = (error as NodeJS.ErrnoException).code;
      if (!connected && (code === "ENOENT" || code === "ECONNREFUSED")) {
        cleanup();
        resolve("no-daemon");
      } else fail(error);
    });
    socket.on("close", () => fail(new Error("Daemon closed before returning file transcription")));
  });
}
