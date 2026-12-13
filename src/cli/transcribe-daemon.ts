import { createConnection } from "node:net";
import { FILE_TRANSCRIPTION_COMMAND, isFileLanguage, TRANSCRIPT_FORMAT, type FileLanguage, type FileTranscript } from "../file-transcription";
import { NDJSONByteFramer } from "../ndjson-byte-framer";
import { getMcpSocketPath } from "../paths";
import { readSpeechSecret } from "../speech-control";

/** undefined means nothing was sent because no daemon was listening. */
export function requestFileTranscription(path: string, language: FileLanguage | undefined, signal: AbortSignal): Promise<FileTranscript | undefined> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const socket = createConnection(getMcpSocketPath());
    const framer = new NDJSONByteFramer();
    let connected = false;
    const deadline = setTimeout(() => fail(new Error("Daemon file transcription timed out")), 600_000);
    const abort = () => fail(new Error("Daemon file transcription interrupted"));
    const cleanup = () => {
      clearTimeout(deadline);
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
            const message = reply.error.message;
            throw new Error(message === "Invalid speech command" ? "The running VoiceLayer daemon needs file transcription support; update VoiceBar" : String(message));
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
        resolve(undefined);
      } else fail(error);
    });
    socket.on("close", () => fail(new Error("Daemon closed before returning file transcription")));
  });
}
