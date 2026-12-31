import { expect, spyOn, test } from "bun:test";
import { createServer, type Socket } from "node:net";
import { connectToBar, disconnectFromBar, isConnected } from "../socket-client";
import { sameUserSocket } from "../socket-peer";
import { withChildFixtureEnv } from "./setup/child-env";
import { testSocket } from "./setup/test-tmp";

async function listen(name: string) {
  const path = testSocket(name);
  const sockets = new Set<Socket>();
  const frames: string[] = [];
  const server = createServer(socket => {
    sockets.add(socket);
    const attempt = frames.push("") - 1;
    socket.on("data", chunk => { frames[attempt] += chunk; });
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>(resolve => server.listen(path, resolve));
  return { path, frames, sockets, close() {
    for (const socket of sockets) socket.destroy();
    server.close();
  } };
}

async function until(done: () => boolean) {
  const deadline = performance.now() + 3000;
  while (!done() && performance.now() < deadline) await Bun.sleep(10);
  expect(done()).toBe(true);
}

test("VoiceBar hello requires the same effective user", async () => {
  const server = await listen("uid-a.sock");
  const uid = process.geteuid!();
  const identity = spyOn(process, "geteuid").mockReturnValue(uid + 1);
  try {
    connectToBar(server.path);
    await until(() => server.frames.length > 0 && (server.sockets.size === 0 || !!server.frames[0]));
    expect(server.frames[0]).toBe("");
    expect(isConnected()).toBe(false);
    identity.mockReturnValue(uid);
    await until(() => !!server.frames[1]);
    expect(JSON.parse(server.frames[1]).type).toBe("client_hello");
  } finally {
    identity.mockRestore();
    disconnectFromBar();
    server.close();
  }
});

test("bridge waits for the same effective user before sending initialize", async () => {
  const server = await listen("uid-b.sock");
  const child = withChildFixtureEnv({ VOICELAYER_MCP_SOCKET_PATH: server.path }, () =>
    Bun.spawn([process.execPath, "-e", `
      import { runBridge } from "./src/mcp-bridge";
      const uid = process.geteuid();
      let attempt = 0;
      process.geteuid = () => ++attempt <= 2 ? uid + 1 : uid;
      runBridge();
    `], { env: process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" }));
  try {
    const init = '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n';
    child.stdin.write(init);
    child.stdin.flush();
    await until(() => server.frames.some(Boolean));
    expect(server.frames).toEqual(["", "", init]);
    child.kill();
    await child.exited;
    const warnings = await new Response(child.stderr).text();
    expect(warnings.match(/same-user socket peer/g)).toHaveLength(1);
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
    server.close();
  }
});

test("socket peers require a readable identity", () => {
  expect(sameUserSocket({})).toBe(false);
  expect(sameUserSocket({ fd: -1 })).toBe(false);
  expect(sameUserSocket({ _handle: { fd: 0x7fffffff } })).toBe(false);
  expect(sameUserSocket({ get fd() { throw new Error("unavailable"); } })).toBe(false);
});
