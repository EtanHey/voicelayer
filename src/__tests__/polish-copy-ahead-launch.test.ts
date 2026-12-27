import { useFakePolishProbe } from "./setup/fake-polish-probe";
import { sttTestPaths } from "./setup/stt-env";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmod } from "node:fs/promises";
import { join } from "node:path";
import {
  ensureSTTPolishServer,
  recoverDefaultSTTPolishServerAfterFailure,
  resetSTTPolishServerManagerForTests,
  stopSTTPolishServerAndWait,
  type EnsureSTTPolishServerOptions,
} from "../stt-polish-server";

const isLauncher = (command: string[]) => command[2]?.endsWith("/polish_copy_ahead.py") ?? false;

describe("copy-ahead launch", () => {
  useFakePolishProbe();
  beforeEach(() => resetSTTPolishServerManagerForTests());
  afterEach(() => resetSTTPolishServerManagerForTests());

  it("is used on a fresh install for a listed version pair only, and the off switch wins", async () => {
    // Stand-in packages beside the server script. The launcher reads their real
    // metadata and patches their real modules; nothing about versions is mocked.
    const dir = join(process.env.VOICELAYER_STATE_DIR!, "copy-ahead-install");
    const binary = join(dir, "mlx_lm.server");
    const files: Record<string, string> = {
      "mlx_lm/__init__.py": "",
      "mlx_lm/server.py": `from argparse import ArgumentParser
ArgumentParser().add_argument("--prompt-cache-size")
# parser.add_argument("--prompt-cache-bytes")
class ResponseGenerator:
    def _generate(self): pass
    def _next_request(self, timeout=None): pass
    def _serve_single(self, item): pass
class APIHandler:
    def parse_request(self): pass
    def send_header(self, keyword, value): pass
    def handle_chat_completions(self): pass
def main():
    import json, os, sys
    from mlx_lm import generate, tokenizer_utils
    assert "VOICELAYER_POLISH_CREDENTIAL" not in os.environ
    assert APIHandler.parse_request.__module__ != __name__
    hooks = [ResponseGenerator._serve_single, APIHandler.handle_chat_completions,
             generate.generate_step, tokenizer_utils.BPEStreamingDetokenizer.__init__]
    print(json.dumps(dict(patched=[not f.__module__.startswith("mlx_lm") for f in hooks], args=sys.argv[1:])))
`,
      "mlx_lm/generate.py": "def generate_step(): pass\n",
      "mlx_lm/tokenizer_utils.py": "class BPEStreamingDetokenizer:\n    def __init__(self, tokenizer): pass\n",
      "mlx_lm/models/__init__.py": "",
      "mlx_lm/models/cache.py": "class KVCache: pass\n",
      "mlx_lm/models/qwen3.py": "class Model: pass\n",
      "mlx/__init__.py": "",
      "mlx/core.py": "",
      "mlx_lm.server": `#!/usr/bin/python3
raise AssertionError("expected module entrypoint")
`,
    };
    for (const [name, text] of Object.entries(files)) await Bun.write(join(dir, name), text);
    await chmod(binary, 0o755);

    async function start(lm: string, mlx: string, value?: string) {
      resetSTTPolishServerManagerForTests();
      await Bun.write(join(dir, "mlx_lm-0.dist-info/METADATA"), `Metadata-Version: 2.1\nName: mlx-lm\nVersion: ${lm}\n`);
      await Bun.write(join(dir, "mlx-0.dist-info/METADATA"), `Metadata-Version: 2.1\nName: mlx\nVersion: ${mlx}\n`);
      let ready = false, launcher = false, out = "", err = "";
      let finished: Promise<void> | undefined;
      await ensureSTTPolishServer({
        // No key for copy-ahead reaches the launch, as on a new install. The test preload names a polish socket, which would skip the launch.
        env: { ...process.env, ...sttTestPaths(), QA_VOICE_STT_POLISH_SOCKET: undefined, VOICELAYER_STT_POLISH_COPY_AHEAD: value },
        findBinary: () => binary, probeCacheCaps: async () => true, isEndpointReady: async () => ready,
        spawn: (args, pipes) => {
          const { env } = pipes;
          expect(env?.VOICELAYER_STT_POLISH_COPY_AHEAD).toBe(value);
          launcher = isLauncher(args);
          const child = Bun.spawn(args, { ...pipes, env: { ...process.env, ...env } });
          finished = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
            .then(([stdout, stderr, code]) => {
              expect(code).toBe(0);
              out = stdout;
              err = stderr.trim();
            });
          ready = true;
          return { pid: 456, exited: new Promise(() => {}) };
        },
        appendEvent: () => {}, sleep: async () => {}, log: () => {},
      });
      await finished;
      expect(out, err).not.toBe("");
      const { patched, args } = JSON.parse(out);
      expect(args.slice(0, 2)).toEqual(["--model", "mlx-community/Qwen3-4B-Instruct-2507-4bit"]);
      expect(args).toContain("--prompt-cache-size");
      if (value === undefined) expect(args).not.toContain("--prompt-cache-bytes");
      return { launcher, patched, err };
    }
    const all = [true, true, true, true], none = [false, false, false, false];
    for (const mlx of ["0.31.2", "0.32.0"]) {
      expect(await start("0.31.3", mlx)).toEqual({ launcher: true, patched: all, err: "copy-ahead installed" });
      expect(await start("0.31.3", mlx, "0")).toEqual({ launcher: true, patched: none, err: "copy-ahead stock generation, memory hold off" });
    }
    for (const [lm, mlx] of [["0.31.3", "0.33.0"], ["0.31.2", "0.31.2"], ["0.32.0", "0.32.0"]] as const) {
      expect(await start(lm, mlx)).toEqual({ launcher: true, patched: none,
        err: `copy-ahead off: MLX-LM ${lm} with MLX ${mlx} is not a checked pair, using stock generation` });
    }
    expect(await start("0.31.3", "0.33.0", "off")).toEqual({ launcher: true, patched: none, err: "copy-ahead stock generation, memory hold off" });
  });

  describe("when a server ends without being stopped", () => {
    const crash = "[voicelayer-polish] copy-ahead server exited on its own, using stock launcher until VoiceLayer restarts";

    async function manager(diesOnStart: (copy: boolean) => boolean) {
      const binary = join(process.env.VOICELAYER_STATE_DIR!, "crash-fixture-mlx_lm.server");
      await Bun.write(binary, "#!/usr/bin/python3\n");
      const credentials = new Set<string>();
      const commands: boolean[] = [], lines: string[] = [];
      let exit = () => {};
      let alive = false;
      const options: EnsureSTTPolishServerOptions = {
        env: sttTestPaths(), findBinary: () => binary, probeCacheCaps: async () => true,
        isEndpointReady: async () => alive, isProcessAlive: () => alive,
        findPortOwnerPids: () => alive ? [900 + commands.length] : [],
        spawn: (args, { env }) => {
          const credential = env.VOICELAYER_POLISH_CREDENTIAL;
          expect(isLauncher(args)).toBe(true);
          expect(credential?.length).toBe(64);
          expect(credentials.has(credential)).toBe(false);
          expect(args.join(" ").includes(credential)).toBe(false);
          credentials.add(credential);
          const copy = env.VOICELAYER_POLISH_GENERATION === "copy";
          commands.push(copy);
          alive = !diesOnStart(copy);
          const exited = alive ? new Promise<number>(resolve => { exit = () => { alive = false; resolve(1); }; }) : Promise.resolve(1);
          return { pid: 900 + commands.length, exited, kill: () => exit() };
        },
        appendEvent: () => {}, sleep: () => Bun.sleep(1), log: line => { lines.push(line); },
      };
      return { commands, options, lines, exit: async () => { exit(); await Bun.sleep(1); }, crashes: () => lines.filter(line => line === crash).length };
    }

    it("launches the stock server for the next take and stays with it", async () => {
      const { commands, options, exit, crashes } = await manager(() => false);
      expect(await ensureSTTPolishServer(options)).toMatchObject({ status: "ready" });
      await exit();
      // What the finalizer does after delivering a take whose polish lost its server.
      const { env, ...rest } = options;
      recoverDefaultSTTPolishServerAfterFailure(env, { ...rest, failureKind: "transport-error" });
      expect(await ensureSTTPolishServer(options)).toMatchObject({ status: "ready" });
      await exit();
      expect(await ensureSTTPolishServer(options)).toMatchObject({ status: "ready" });
      expect(commands).toEqual([true, false, false]);
      expect(crashes()).toBe(1);
    });

    it("replaces one that dies during startup at once", async () => {
      const { commands, options, crashes } = await manager(copy => copy);
      expect(await ensureSTTPolishServer(options)).toMatchObject({ status: "ready", pid: 902 });
      expect(commands).toEqual([true, false]);
      expect(crashes()).toBe(1);
    });

    it("tries the stock server only once when that dies too", async () => {
      const { commands, options } = await manager(() => true);
      expect(await ensureSTTPolishServer(options)).toMatchObject({ status: "launch-failed" });
      expect(commands).toEqual([true, false]);
    });

    it("keeps copy-ahead after a planned stop", async () => {
      const { commands, options, crashes } = await manager(() => false);
      await ensureSTTPolishServer(options);
      await stopSTTPolishServerAndWait();
      await ensureSTTPolishServer(options);
      expect(commands).toEqual([true, true]);
      expect(crashes()).toBe(0);
    });

    it("keeps copy-ahead after the daemon stops a child that was too slow to start", async () => {
      const { commands, options, crashes } = await manager(() => false);
      const slow = { ...options, isEndpointReady: async () => false, startupTimeoutMs: 20 };
      expect(await ensureSTTPolishServer(slow)).toMatchObject({ status: "timeout" });
      expect(await ensureSTTPolishServer(options)).toMatchObject({ status: "ready" });
      expect(commands).toEqual([true, true]);
      expect(crashes()).toBe(0);
    });

    it("launches the stock server after two copy-ahead starts in a row passed the limit", async () => {
      const { commands, options, lines } = await manager(() => false);
      const slow = { ...options, isEndpointReady: async () => false, startupTimeoutMs: 20 };
      for (let i = 0; i < 2; i++) expect(await ensureSTTPolishServer(slow)).toMatchObject({ status: "timeout" });
      expect(await ensureSTTPolishServer(options)).toMatchObject({ status: "ready" });
      await stopSTTPolishServerAndWait();
      await ensureSTTPolishServer(options);
      expect(commands).toEqual([true, true, false, false]);
      expect(lines.filter(line => line.includes("not ready in time twice in a row"))).toHaveLength(1);
    });

    it("counts slow starts from zero again once a server was ready", async () => {
      const { commands, options } = await manager(() => false);
      const slow = { ...options, isEndpointReady: async () => false, startupTimeoutMs: 20 };
      expect(await ensureSTTPolishServer(slow)).toMatchObject({ status: "timeout" });
      expect(await ensureSTTPolishServer(options)).toMatchObject({ status: "ready" });
      await stopSTTPolishServerAndWait();
      expect(await ensureSTTPolishServer(slow)).toMatchObject({ status: "timeout" });
      expect(await ensureSTTPolishServer(options)).toMatchObject({ status: "ready" });
      expect(commands).toEqual([true, true, true, true]);
    });

    it("keeps copy-ahead after a forced restart of its own silent server", async () => {
      const { commands, options, exit, crashes } = await manager(() => false);
      await ensureSTTPolishServer(options);
      const signals: [number, unknown][] = [];
      await ensureSTTPolishServer({
        ...options, forceRestart: true, isResidentStack: () => true, findStalePortOwnerPids: () => [901],
        isEndpointReady: async () => commands.length > 1,
        killProcess: (pid, signal) => { signals.push([pid, signal]); void exit(); },
      });
      expect(signals).toEqual([[901, "SIGTERM"]]);
      expect(commands).toEqual([true, true]);
      expect(crashes()).toBe(0);
    });
  });
});
