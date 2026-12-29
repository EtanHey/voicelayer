import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";

const standIn = `
import os, sys, time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from types import SimpleNamespace

root = Path(__file__).resolve().parents[1]
stage = os.environ["STAGE"]

class APIHandler(BaseHTTPRequestHandler):
    response_generator = SimpleNamespace(cli_args=SimpleNamespace(model=sys.argv[sys.argv.index("--model") + 1]))

    def do_POST(self):
        self.rfile.read(int(self.headers["Content-Length"]))
        if stage == "answering":
            (root / "ready").write_text("answering")
            time.sleep(30)
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"choices":[{"message":{"content":"Hello."}}]}')

httpd = HTTPServer(("127.0.0.1", int(sys.argv[sys.argv.index("--port") + 1])), APIHandler)
if stage == "publishing":
    (root / "bound").touch()
    while not (root / "empty-observed").exists():
        time.sleep(0.01)
(root / "bound.tmp").write_text(str(httpd.server_port))
(root / "bound.tmp").replace(root / "bound")
if stage == "loading":
    (root / "ready").write_text("loading")
    time.sleep(30)

def main():
    httpd.serve_forever()
`;

function alive(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function launch(mode: string, stage: string, port = 0) {
  const dir = mkdtempSync(join(process.env.VOICELAYER_STATE_DIR!, "polish-parent-"));
  const path = (name: string) => join(dir, name);
  await Bun.write(path("mlx_lm.server"), "#!/usr/bin/python3\n");
  await Bun.write(path("mlx_lm/__init__.py"), "");
  await Bun.write(path("mlx_lm/server.py"), standIn);
  const parent = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures/polish-parent.ts"),
    dir, mode, stage, String(port)], { env: process.env, stderr: "inherit" });
  const pids = (): number[] => existsSync(path("children")) ? JSON.parse(readFileSync(path("children"), "utf8")) : [];
  const cleanup = async (childGone = false) => {
    if (parent.exitCode === null && !parent.signalCode) parent.kill("SIGKILL");
    await parent.exited;
    for (const pid of pids().slice(childGone ? 1 : 0)) {
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
  };
  try {
    const until = performance.now() + 10_000;
    while (parent.exitCode === null && performance.now() < until &&
      (!existsSync(path("children")) || !existsSync(path("ready")) || !readFileSync(path("ready"), "utf8"))) await Bun.sleep(10);
    expect(readFileSync(path("ready"), "utf8")).toBe(stage === "replacement" || stage === "publishing" ? "Hello." : stage);
    const [child, sibling] = pids();
    expect(alive(child) && alive(sibling)).toBe(true);
    return { parent, child, sibling, cleanup, port: Number(readFileSync(path("bound"), "utf8")) };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

test("polish waits for a complete port when bound is empty", async () => {
  const server = await launch("off", "publishing");
  try { expect(server.port).toBeGreaterThan(1023); } finally { await server.cleanup(); }
}, 15_000);

for (const mode of ["on", "off"]) {
  for (const stage of ["loading", "idle", "answering"]) {
    test(`polish ends with the daemon while ${stage} (copy-ahead ${mode})`, async () => {
      const first = await launch(mode, stage);
      let childGone = false;
      try {
        const start = performance.now();
        first.parent.kill("SIGKILL");
        await first.parent.exited;
        expect(first.parent.signalCode).toBe("SIGKILL");
        while (alive(first.child) && performance.now() - start < 2000) await Bun.sleep(10);
        const elapsed = performance.now() - start;
        expect(alive(first.sibling)).toBe(true);
        childGone = !alive(first.child);
        expect(childGone).toBe(true);
        expect(elapsed).toBeLessThan(2000);
        console.log(`${stage} ${mode} exit ${Math.round(elapsed)} ms`);
        const next = await launch(mode, "replacement", first.port);
        try { expect(next.port).toBe(first.port); } finally { await next.cleanup(); }
      } finally { await first.cleanup(childGone); }
    }, 30_000);
  }
}

test("standalone polish starts the selected command without a daemon pipe", async () => {
  const dir = mkdtempSync(join(process.env.VOICELAYER_STATE_DIR!, "polish-standalone-"));
  const binary = join(dir, "mlx_lm.server");
  await Bun.write(binary, "#!/bin/sh\nprintf '%s\\n' \"$@\"\n");
  chmodSync(binary, 0o700);
  const child = Bun.spawnSync(["/bin/bash", join(import.meta.dir, "../../scripts/start-stt-polish-server.sh")], {
    env: { ...process.env, PATH: dir, QA_VOICE_STT_POLISH_HOST: "127.0.0.1", QA_VOICE_STT_POLISH_PORT: "0",
      QA_VOICE_STT_POLISH_MODEL: "tiny" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  expect(child.exitCode).toBe(0);
  expect(child.stdout.toString().trim().split("\n")).toEqual(["--model", "tiny", "--host", "127.0.0.1", "--port", "0"]);
});
