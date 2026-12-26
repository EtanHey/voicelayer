import { useFakePolishProbe } from "./setup/fake-polish-probe";
import { sttTestPaths } from "./setup/stt-env";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { join } from "node:path";
import { polishWarmupMessages } from "../stt-polish";
import {
  ensureSTTPolishServer,
  recoverDefaultSTTPolishServerAfterFailure,
  resetSTTPolishServerManagerForTests,
  stopSTTPolishServerAndWait,
  type EnsureSTTPolishServerOptions,
} from "../stt-polish-server";

const isCopy = (command: string[]) => command[2]?.endsWith("/polish_copy_ahead.py") ?? false;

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
      "mlx_lm/server.py": `class ResponseGenerator:
    def _serve_single(self, item): pass
class APIHandler:
    def handle_chat_completions(self): pass
`,
      "mlx_lm/generate.py": "def generate_step(): pass\n",
      "mlx_lm/tokenizer_utils.py": "class BPEStreamingDetokenizer:\n    def __init__(self, tokenizer): pass\n",
      "mlx_lm/utils.py": "def _download(path): pass\n",
      "mlx_lm/models/__init__.py": "",
      "mlx_lm/models/cache.py": "class KVCache: pass\nclass LRUPromptCache:\n    def fetch_nearest_cache(self, model, tokens): pass\n",
      "mlx_lm/models/qwen3.py": "class Model: pass\n",
      "mlx/__init__.py": "",
      "mlx/core.py": "",
      "mlx_lm.server": `#!/usr/bin/python3
import json, sys
from mlx_lm import generate, server, tokenizer_utils, utils
from mlx_lm.models.cache import LRUPromptCache
hooks = [server.ResponseGenerator._serve_single, server.APIHandler.handle_chat_completions,
         generate.generate_step, tokenizer_utils.BPEStreamingDetokenizer.__init__]
ours = lambda *hooks: [not f.__module__.startswith("mlx_lm") for f in hooks]
print(json.dumps(dict(patched=ours(*hooks), fast=ours(utils._download, LRUPromptCache.fetch_nearest_cache), args=sys.argv[1:])))
`,
    };
    for (const [name, text] of Object.entries(files)) await Bun.write(join(dir, name), text);
    await chmod(binary, 0o755);

    async function start(lm: string, mlx: string, value?: string, fastStart?: string) {
      resetSTTPolishServerManagerForTests();
      await Bun.write(join(dir, "mlx_lm-0.dist-info/METADATA"), `Metadata-Version: 2.1\nName: mlx-lm\nVersion: ${lm}\n`);
      await Bun.write(join(dir, "mlx-0.dist-info/METADATA"), `Metadata-Version: 2.1\nName: mlx\nVersion: ${mlx}\n`);
      let ready = false, launcher = false, out = "", err = "", on: unknown;
      await ensureSTTPolishServer({
        // No key for copy-ahead reaches the launch, as on a new install. The test preload names a polish socket, which would skip the launch.
        env: { ...process.env, ...sttTestPaths(), QA_VOICE_STT_POLISH_SOCKET: undefined, VOICELAYER_STT_POLISH_COPY_AHEAD: value,
          VOICELAYER_STT_POLISH_FAST_START: fastStart },
        findBinary: () => binary, probeCacheCaps: async () => true, isEndpointReady: async () => ready,
        spawn: (args, { env }) => {
          expect(env?.VOICELAYER_STT_POLISH_COPY_AHEAD).toBe(value);
          launcher = isCopy(args);
          expect(env?.VOICELAYER_STT_POLISH_WARMUP_MESSAGES).toBe(launcher ? JSON.stringify(polishWarmupMessages(sttTestPaths())) : undefined);
          const child = Bun.spawnSync(args, { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
          out = child.stdout.toString();
          err = child.stderr.toString().trim();
          // A read can end inside a line. Real servers then log more than the tail keeps.
          const reads = [err.slice(0, 14), `${err.slice(14)}\n`, "x".repeat(3_000), "end"].map(text => new TextEncoder().encode(text));
          return { pid: 456, exited: new Promise(() => {}), stderr: new ReadableStream({
            pull(stream) { const read = reads.shift(); read ? stream.enqueue(read) : stream.close(); } }) };
        },
        appendEvent: (type, payload) => { if (type === "transcription.polish_server_ready") on = payload.copy_ahead; },
        sleep: () => Bun.sleep(1), log: line => { if (line === "[voicelayer-polish] end") ready = true; },
      });
      expect(on).toBe(err === "copy-ahead installed");
      expect(out, err).not.toBe("");
      const { patched, fast, args } = JSON.parse(out);
      expect(args.slice(0, 2)).toEqual(["--model", "mlx-community/Qwen3-4B-Instruct-2507-4bit"]);
      expect(fast[0]).toBe(fast[1]);
      return { launcher, patched, fast: fast[0], err };
    }
    const all = [true, true, true, true], none = [false, false, false, false];
    for (const mlx of ["0.31.2", "0.32.0"]) {
      expect(await start("0.31.3", mlx)).toEqual({ launcher: true, patched: all, fast: true, err: "copy-ahead installed" });
      expect(await start("0.31.3", mlx, undefined, "0")).toEqual({ launcher: true, patched: all, fast: false, err: "copy-ahead installed" });
      expect(await start("0.31.3", mlx, "0")).toEqual({ launcher: false, patched: none, fast: false, err: "" });
    }
    for (const [lm, mlx] of [["0.31.3", "0.33.0"], ["0.31.2", "0.31.2"], ["0.32.0", "0.32.0"]] as const) {
      expect(await start(lm, mlx)).toEqual({ launcher: true, patched: none, fast: false,
        err: `copy-ahead off: MLX-LM ${lm} with MLX ${mlx} is not a checked pair, using stock generation` });
    }
    expect(await start("0.31.3", "0.33.0", "off")).toEqual({ launcher: false, patched: none, fast: false, err: "" });
  });

  it("asks nothing before a copy-ahead launch and keeps no answer past a package update", async () => {
    const dir = join(process.env.VOICELAYER_STATE_DIR!, "limits-install");
    const binary = join(dir, "mlx_lm.server"), asked = join(dir, "asked");
    const size = "--prompt-cache-size", bytes = "--prompt-cache-bytes";
    // A package that knows these options and, like argparse, ends on any other.
    const install = (...options: string[]) => Bun.write(join(dir, "mlx_lm/server.py"), `OPTIONS = ${JSON.stringify(options)}\n`);
    await Bun.write(join(dir, "mlx_lm/__init__.py"), "");
    await Bun.write(binary, `#!/usr/bin/python3
import sys
from mlx_lm.server import OPTIONS
if "--help" in sys.argv:
    open(${JSON.stringify(asked)}, "a").write("x")
    print(*OPTIONS)
    sys.exit()
if {a for a in sys.argv if a.startswith("--prompt")} - set(OPTIONS):
    sys.exit("unknown option")
print("limits", *sys.argv[sys.argv.index("--port") + 2:])
`);
    await chmod(binary, 0o755);
    // One daemon all the way through. Only its server is stopped in between.
    async function launch(copyAhead: string) {
      let ready = false, out = "", on: unknown;
      await ensureSTTPolishServer({
        env: { ...process.env, ...sttTestPaths(), QA_VOICE_STT_POLISH_SOCKET: undefined, VOICELAYER_STT_POLISH_COPY_AHEAD: copyAhead,
          PYTHONDONTWRITEBYTECODE: "1" },
        findBinary: () => binary, isEndpointReady: async () => ready, findPortOwnerPids: () => ready ? [456] : [],
        spawn: (args, { env }) => {
          expect(isCopy(args)).toBe(copyAhead === "1");
          const child = Bun.spawnSync(args, { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
          out = child.stdout.toString().trim() || child.stderr.toString();
          let exit = (_: number) => {};
          return { pid: 456, exited: new Promise<number>(resolve => { exit = resolve; }), kill: () => exit(0),
            stderr: new Response(isCopy(args) ? "copy-ahead installed\n" : "stock\n").body };
        },
        appendEvent: (type, payload) => { if (type === "transcription.polish_server_ready") on = payload.copy_ahead; },
        sleep: () => Bun.sleep(1), log: line => { if (line.startsWith("[voicelayer-polish] ")) ready = true; },
      });
      // A stock server must not inherit it from the one before.
      expect(on).toBe(copyAhead === "1");
      await stopSTTPolishServerAndWait();
      return out;
    }
    const questions = () => existsSync(asked) ? readFileSync(asked, "utf8").length : 0;
    const both = `limits ${size} 1 ${bytes} 805306368`;

    await install(size, bytes);
    expect(await launch("1")).toBe(both);
    await install(size);
    expect(await launch("1")).toBe(`limits ${size} 1`);
    await install();
    expect(await launch("1")).toBe("limits");
    await install(size, bytes);
    expect(await launch("1")).toBe(both);
    expect(questions()).toBe(0);

    // A stock launch asks every time. The script itself never changes here, only the package.
    expect(await launch("0")).toBe(both);
    await install(size);
    expect(await launch("0")).toBe(`limits ${size} 1`);
    expect(questions()).toBe(2);
  });

  describe("when a server ends without being stopped", () => {
    const crash = "[voicelayer-polish] copy-ahead server exited on its own, using stock launcher until VoiceLayer restarts";

    async function manager(diesOnStart: (command: string[]) => boolean) {
      const binary = join(process.env.VOICELAYER_STATE_DIR!, "crash-fixture-mlx_lm.server");
      await Bun.write(binary, "#!/usr/bin/python3\n");
      const commands: string[][] = [], lines: string[] = [];
      let exit = () => {};
      let alive = false;
      const options: EnsureSTTPolishServerOptions = {
        env: sttTestPaths(), findBinary: () => binary, probeCacheCaps: async () => true,
        isEndpointReady: async () => alive, isProcessAlive: () => alive,
        findPortOwnerPids: () => alive ? [900 + commands.length] : [],
        spawn: args => {
          commands.push(args);
          alive = !diesOnStart(args);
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
      expect(commands.map(isCopy)).toEqual([true, false, false]);
      expect(crashes()).toBe(1);
    });

    it("replaces one that dies during startup at once", async () => {
      const { commands, options, crashes } = await manager(isCopy);
      expect(await ensureSTTPolishServer(options)).toMatchObject({ status: "ready", pid: 902 });
      expect(commands.map(isCopy)).toEqual([true, false]);
      expect(crashes()).toBe(1);
    });

    it("tries the stock server only once when that dies too", async () => {
      const { commands, options } = await manager(() => true);
      expect(await ensureSTTPolishServer(options)).toMatchObject({ status: "launch-failed" });
      expect(commands.map(isCopy)).toEqual([true, false]);
    });

    it("keeps copy-ahead after a planned stop", async () => {
      const { commands, options, crashes } = await manager(() => false);
      await ensureSTTPolishServer(options);
      await stopSTTPolishServerAndWait();
      await ensureSTTPolishServer(options);
      expect(commands.map(isCopy)).toEqual([true, true]);
      expect(crashes()).toBe(0);
    });

    it("keeps copy-ahead after the daemon stops a child that was too slow to start", async () => {
      const { commands, options, crashes } = await manager(() => false);
      const slow = { ...options, isEndpointReady: async () => false, startupTimeoutMs: 20 };
      expect(await ensureSTTPolishServer(slow)).toMatchObject({ status: "timeout" });
      expect(await ensureSTTPolishServer(options)).toMatchObject({ status: "ready" });
      expect(commands.map(isCopy)).toEqual([true, true]);
      expect(crashes()).toBe(0);
    });

    it("launches the stock server after two copy-ahead starts in a row passed the limit", async () => {
      const { commands, options, lines } = await manager(() => false);
      const slow = { ...options, isEndpointReady: async () => false, startupTimeoutMs: 20 };
      for (let i = 0; i < 2; i++) expect(await ensureSTTPolishServer(slow)).toMatchObject({ status: "timeout" });
      expect(await ensureSTTPolishServer(options)).toMatchObject({ status: "ready" });
      await stopSTTPolishServerAndWait();
      await ensureSTTPolishServer(options);
      expect(commands.map(isCopy)).toEqual([true, true, false, false]);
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
      expect(commands.map(isCopy)).toEqual([true, true, true, true]);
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
      expect(commands.map(isCopy)).toEqual([true, true]);
      expect(crashes()).toBe(0);
    });
  });
});
