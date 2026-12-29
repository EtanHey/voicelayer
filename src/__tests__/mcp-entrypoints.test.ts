import { expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { testSocket, testTmp } from "./setup/test-tmp";
import { withChildFixtureEnv } from "./setup/child-env";

const hello = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "fixture", version: "1" } } }) + "\n";

async function check(entry: string) {
  const home = mkdtempSync(testTmp("entry-"));
  const daemon = entry === "mcp-server-daemon";
  const server = daemon || entry === "mcp-server";
  const path = testSocket("boot.sock");
  const env = {
    HOME: home, TMPDIR: home, VOICELAYER_TMP_ROOT: home, VOICELAYER_STATE_DIR: join(home, "state"),
    VOICELAYER_MCP_SOCKET_PATH: path, QA_VOICE_MCP_SOCKET_PATH: path,
    QA_VOICE_MCP_PID_PATH: join(home, "pid"), VOICELAYER_ALLOW_ORPHAN_DAEMON: "1",
    QA_VOICE_STT_POLISH: "off", VOICELAYER_PARAKEET_MODEL: join(home, "absent"),
    VOICELAYER_PARAKEET_PYTHON: join(home, "missing"), QA_VOICE_WHISPER_MODEL: join(home, "missing"),
  };
  const file = join(import.meta.dir, "..", entry + ".ts");
  const proc = withChildFixtureEnv(env, () => Bun.spawn([process.execPath,
    ...(server ? [file] : ["-e", "await import(" + JSON.stringify(file) + "); console.log('loaded')"])],
    { env: process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" }));
  const errors = new Response(proc.stderr).text();
  const timer = setTimeout(() => proc.kill("SIGKILL"), 7000);
  let socket: ReturnType<typeof createConnection> | undefined;
  try {
    if (daemon) {
      while (!existsSync(path) && proc.exitCode === null) await Bun.sleep(10);
      if (!existsSync(path)) throw Error("daemon exited before listen");
      socket = createConnection(path);
      socket.setTimeout(5000, () => socket?.destroy());
      socket.write(hello);
    } else if (server) {
      proc.stdin.write(hello);
      await proc.stdin.flush();
    }
    let line = "";
    for await (const chunk of socket ?? proc.stdout) {
      line += Buffer.from(chunk).toString();
      if (line.includes("\n")) break;
    }
    if (server) expect(JSON.parse(line.split("\n")[0]!)).toMatchObject({ id: 1, result: { serverInfo: expect.anything() } });
    else expect(line.trim()).toBe("loaded");
  } catch (error) {
    proc.kill();
    throw Error(entry + ": " + error + "\n" + await errors);
  } finally {
    socket?.destroy();
    if (proc.exitCode === null) proc.kill();
    await proc.exited;
    clearTimeout(timer);
  }
}

test("both MCP entrypoints answer initialize and recognizer modules load first", async () => {
  const results = await Promise.allSettled(["mcp-server-daemon", "mcp-server", "whisper-server", "stt"].map(check));
  const errors = results.flatMap(r => r.status === "rejected" ? [String(r.reason)] : []);
  expect(errors, errors.join("\n")).toEqual([]);
}, 10000);
