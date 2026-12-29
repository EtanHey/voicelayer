import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";

const server = `
import json, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
root = Path(__file__).resolve().parents[1]

class APIHandler(BaseHTTPRequestHandler):
    response_generator = SimpleNamespace(cli_args=SimpleNamespace(model=sys.argv[sys.argv.index("--model") + 1]))

    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"data":[]}')

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        with (root / "received").open("a") as log:
            log.write("W" if body["max_tokens"] == 1 else "T")
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"choices":[{"message":{"content":"Keep both."}}]}')

def main():
    with ThreadingHTTPServer(("127.0.0.1", int(sys.argv[sys.argv.index("--port") + 1])), APIHandler) as httpd:
        (root / "bound").write_text(str(httpd.server_port))
        httpd.serve_forever()
`;

test("two daemons warm and polish with their chosen models through their own listeners", async () => {
  let requests = 0;
  const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    requests++;
    return Response.json({ data: [], choices: [{ message: { content: "Keep both." } }] });
  } });
  const parents = [];
  try {
    const ports = new Set([other.port]);
    for (const mode of ["on", "off"]) {
      const dir = mkdtempSync(join(process.env.VOICELAYER_STATE_DIR!, "private-polish-"));
      await Bun.write(join(dir, "mlx_lm.server"), "#!/usr/bin/python3\n");
      await Bun.write(join(dir, "mlx_lm/__init__.py"), "");
      await Bun.write(join(dir, "mlx_lm/server.py"), server);
      const parent = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures/polish-private.ts"),
        dir, mode, String(other.port)], { env: process.env, stdin: "pipe", stderr: "inherit" });
      parents.push(parent);
      const result = join(dir, "result");
      const deadline = performance.now() + 10_000;
      while (parent.exitCode === null && !await Bun.file(result).exists() && performance.now() < deadline) await Bun.sleep(10);
      const [port, warm, text, models] = await Bun.file(result).json();
      expect(parent.exitCode).toBeNull();
      expect(port).toBe(Number(readFileSync(join(dir, "bound"), "utf8")));
      expect(ports.has(port)).toBe(false);
      ports.add(port);
      expect([warm, text]).toEqual(["warmed", "Keep both."]);
      expect(models).toEqual(Array(3).fill(`fixture-${mode}`));
      expect(readFileSync(join(dir, "received"), "utf8")).toBe("WWT");
    }
    expect(requests).toBe(0);
  } finally {
    other.stop(true);
    for (const parent of parents) parent.stdin.end();
    for (const parent of parents) expect(await parent.exited).toBe(0);
  }
}, 30_000);
