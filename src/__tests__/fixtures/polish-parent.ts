import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withSTTPolishServer } from "../../stt-polish-server";
import { DEFAULT_POLISH_ENDPOINT, DEFAULT_POLISH_MODEL, polishHttpOptions } from "../../stt-polish";
import { sttTestPaths } from "../setup/stt-env";

const [dir, mode, stage, port] = process.argv.slice(2);
const path = (name: string) => join(dir, name);
let pid = 0;
const env = { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on", VOICELAYER_STT_POLISH_COPY_AHEAD: mode };
await withSTTPolishServer(async () => {
  if (!existsSync(path("bound"))) throw new Error("No private server");
  const actual = Number(readFileSync(path("bound"), "utf8"));
  if (!Number.isInteger(actual) || actual < 1024 || [8080, 8880].includes(actual)) throw new Error("Invalid port");
  if (stage === "idle") writeFileSync(path("ready"), "idle");
  else {
    const response = await fetch(`http://127.0.0.1:${actual}/v1/chat/completions`, {
      method: "POST", ...polishHttpOptions(DEFAULT_POLISH_ENDPOINT, true),
      body: JSON.stringify({ model: DEFAULT_POLISH_MODEL, messages: [{ role: "user", content: "hello" }] }),
    });
    if (!response.ok) throw new Error("Fixture request failed");
    writeFileSync(path("ready"), (await response.json()).choices[0].message.content);
  }
}, {
  env, findBinary: () => path("mlx_lm.server"), probeCacheCaps: async () => false,
  isEndpointReady: async () => {
    if (!pid || stage === "loading" || !existsSync(path("bound"))) return false;
    if (readFileSync(path("bound"), "utf8").trim()) return true;
    if (stage === "publishing") writeFileSync(path("empty-observed"), "");
    return false;
  },
  findPortOwnerPids: () => pid ? [pid] : [], polishDeadline: performance.now() + 30_000,
  sleep: () => Bun.sleep(10), log: () => {}, appendEvent: () => {},
  spawn(args, options) {
    args[args.indexOf("--port") + 1] = port;
    const child = Bun.spawn(args, { ...options, env: { ...process.env, ...options.env, STAGE: stage } });
    pid = child.pid;
    // Spawn after the server so the writer exists when this sibling starts.
    const sibling = Bun.spawn(["/bin/sleep", "45"], { env: process.env });
    writeFileSync(path("children"), JSON.stringify([pid, sibling.pid]));
    return child;
  },
});
setInterval(() => {}, 1000);
