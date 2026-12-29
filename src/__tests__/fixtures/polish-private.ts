import { join } from "node:path";
import { renameSync, writeFileSync } from "node:fs";
import { ensureSTTPolishServer, stopSTTPolishServerForShutdown } from "../../stt-polish-server";
import { polishTranscriptionText, warmPolishEndpoint } from "../../stt-polish";
import { sttTestPaths } from "../setup/stt-env";

const [dir, mode, other] = process.argv.slice(2);
const env = { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on", VOICELAYER_STT_POLISH_COPY_AHEAD: mode,
  QA_VOICE_STT_POLISH_MODEL: `  fixture-${mode}  ` };
const send = globalThis.fetch;
// Route the conventional address to the unrelated fixture without touching a resident port.
globalThis.fetch = Object.assign((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.port === "8080") url.port = other;
  return send(url, init);
}, { preconnect: send.preconnect });

let port: unknown;
const models: unknown[] = [];
try {
  const launched = await ensureSTTPolishServer({
    env, findBinary: () => join(dir, "mlx_lm.server"), probeCacheCaps: async () => false,
    startupTimeoutMs: 5_000, isResidentStack: () => false,
    log: line => {
      if (line.includes("Starting STT polish server")) models.push(line.split(" with model ")[1]);
    },
    appendEvent: (type, payload) => {
      if (type === "transcription.polish_server_starting" || type === "transcription.polish_server_ready") models.push(payload.model);
      if (type === "transcription.polish_server_ready") port = payload.port;
    },
    spawn(args, pipes) {
      if (args[args.indexOf("--port") + 1] !== "0") throw new Error("Expected a private port");
      return Bun.spawn(args, { ...pipes, env: { ...process.env, ...pipes.env } });
    },
  });
  if (launched.status !== "ready") throw new Error(launched.status);
  const warm = await warmPolishEndpoint(env);
  const take = await polishTranscriptionText({ rawText: "keep both", cleanedText: "keep both", env });
  writeFileSync(join(dir, "pending"), JSON.stringify([port, warm.status, take.text, models]));
  renameSync(join(dir, "pending"), join(dir, "result"));
  await Bun.stdin.text();
} finally {
  if (!await stopSTTPolishServerForShutdown()) throw new Error("Child exit unconfirmed");
}
