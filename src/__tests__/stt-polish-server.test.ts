import { useFakePolishProbe } from "./setup/fake-polish-probe";
import { sttTestPaths } from "./setup/stt-env";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { join, relative } from "node:path";
import { chmod } from "node:fs/promises";
import {
  ensureSTTPolishServer,
  polishLaunchSpec,
  onSTTPolishServerStatus,
  recoverDefaultSTTPolishServerAfterFailure,
  resetSTTPolishServerManagerForTests,
  setPolishRssProbeForTests,
  stopSTTPolishServerAndWait,
  stopSTTPolishServerForShutdown,
  type EnsureSTTPolishServerOptions,
} from "../stt-polish-server";

describe("stt-polish-server", () => {
  useFakePolishProbe();
  // A fixture PID must never reach the host's process footprint reader.
  beforeEach(() => setPolishRssProbeForTests(async () => null));
  afterEach(() => setPolishRssProbeForTests(null));

  it.each(["space", "length"])("uses the interpreter from pip's %s wrapper", async kind => {
    const root = join(import.meta.dir, "../../.build.noindex");
    mkdirSync(root, { recursive: true });
    const base = mkdtempSync(join(root, "polish-python-"));
    const dir = join(base, kind === "space" ? "Application Support" : "long-directory/".repeat(36), "bin");
    mkdirSync(dir, { recursive: true });
    const python = join(dir, "python3");
    symlinkSync(Bun.which("python3")!, python);
    const binary = join(dir, "mlx_lm.server");
    const made = Bun.spawnSync(["python3", "-B", "-c", `
import sys
try:
    from pip._vendor.distlib.scripts import ScriptMaker, enquote_executable
except ImportError:
    sys.exit(77)
maker = ScriptMaker(None, sys.argv[1])
maker.executable = enquote_executable(sys.argv[2])
maker.variants = {""}
maker.make("mlx_lm.server = mlx_lm.server:main")
`, dir, python], { env: process.env, stderr: "pipe" });
    if (made.exitCode === 77) {
      // Python distributions without pip's bundled distlib still exercise its three-line header.
      const executable = python.includes(" ") ? `"${python}"` : python;
      await Bun.write(binary, `#!/bin/sh\n'''exec' ${executable} "$0" "$@"\n' '''\n`);
      console.warn("Using a fixture header because pip's distlib is unavailable");
    } else expect(made.exitCode, made.stderr.toString()).toBe(0);
    const script = await Bun.file(binary).text();
    expect(script).toStartWith("#!/bin/sh\n'''exec' ");
    const spec = await polishLaunchSpec(binary, 0, {}, { probeCacheCaps: async () => false });
    expect(spec?.args.slice(0, 4)).toEqual([python, "-B", join(import.meta.dir, "../polish_copy_ahead.py"), binary]);
  });

  it.each(["relative path", "extra command"])("declines a wrapper containing an unsupported %s", async kind => {
    const dir = mkdtempSync(join(process.env.VOICELAYER_STATE_DIR!, "wrapped python-"));
    const binary = join(dir, "mlx_lm.server");
    const python = join(dir, "python3");
    symlinkSync(Bun.which("python3")!, python);
    const path = kind === "relative path" ? relative(process.cwd(), python) : python;
    const extra = kind === "extra command" ? "; true" : "";
    await Bun.write(binary, `#!/bin/sh\n'''exec' "${path}" "$0" "$@"${extra}\n' '''\n`);
    const spec = await polishLaunchSpec(binary, 0, {}, { probeCacheCaps: async () => false });
    expect(spec?.args).toBeUndefined();
  });

  it("copy-ahead passes both cache caps without executing --help", async () => {
    resetSTTPolishServerManagerForTests();
    const binary = join(process.env.VOICELAYER_STATE_DIR!, "copy-cap-server");
    await Bun.write(binary, '#!/usr/bin/python3\nimport sys\nopen(sys.argv[0]+".asked","w").close()\n');
    await chmod(binary, 0o755);
    const launch = await polishLaunchSpec(binary, 0, {}, {});
    expect(await Bun.file(binary + ".asked").exists()).toBe(false);
    expect(launch?.args.slice(-4)).toEqual(["--prompt-cache-size", "1", "--prompt-cache-bytes", "805306368"]);
  });

  it("stock retries a timed-out cache probe and missing usage on the next launch", async () => {
    resetSTTPolishServerManagerForTests();
    const binary = join(process.env.VOICELAYER_STATE_DIR!, "stock-cap-server");
    const messages: string[] = [];
    const launch = () => polishLaunchSpec(binary, 0, { VOICELAYER_STT_POLISH_COPY_AHEAD: "0" },
      { log: line => messages.push(line) });
    await Bun.write(binary, "#!/usr/bin/python3\nimport time\ntime.sleep(30)\n");
    await chmod(binary, 0o755);
    expect((await launch())?.args).not.toContain("--prompt-cache-size");
    await Bun.write(binary, "#!/usr/bin/python3\nprint('loading')\n");
    expect((await launch())?.args).not.toContain("--prompt-cache-size");
    await Bun.write(binary, "#!/usr/bin/python3\nprint('usage: server [--prompt-cache-size N]')\n");
    expect((await launch())?.args.slice(-2)).toEqual(["--prompt-cache-size", "1"]);
    expect(messages).toHaveLength(2);
  }, 25_000);

  it("launches copy-ahead unless it is switched off and probes the original server", async () => {
    const binary = join(process.env.VOICELAYER_STATE_DIR!, "mlx_lm.server");
    const launcher = join(import.meta.dir, "../polish_copy_ahead.py");
    const stock = [binary, "--model", "mlx-community/Qwen3-4B-Instruct-2507-4bit",
      "--host", "127.0.0.1", "--port", "0", "--prompt-cache-size", "1",
      "--prompt-cache-bytes", "805306368"];
    async function launch(value?: string) {
      resetSTTPolishServerManagerForTests();
      let ready = false;
      let command: string[] = [];
      let probed = "";
      await ensureSTTPolishServer({
        env: { ...sttTestPaths(), VOICELAYER_STT_POLISH_COPY_AHEAD: value },
        findBinary: () => binary,
        probeCacheCaps: async path => { probed = path; return true; },
        isEndpointReady: async () => ready,
        spawn: args => {
          command = args;
          ready = true;
          return { stdout: new Response("54321\n").body, pid: 456, exited: new Promise(() => {}) };
        },
        appendEvent: () => {}, sleep: async () => {}, log: () => {},
      });
      expect(probed).toBe(binary);
      return command;
    }
    await Bun.write(binary, "#!/usr/bin/python3\n");
    for (const off of ["0", "off", " No ", "FALSE", "maybe"]) {
      expect(await launch(off)).toEqual(["/usr/bin/python3", "-B", launcher, ...stock]);
    }
    for (const on of [undefined, "", " ", "1", " True ", "yes", "ON"]) {
      expect(await launch(on)).toEqual(["/usr/bin/python3", "-B", launcher, ...stock]);
    }
    expect(await Bun.file(launcher).exists()).toBe(true);
    await Bun.write(binary, "#!/bin/sh\n");
    expect(await polishLaunchSpec(binary, 0, {}, {})).toBeNull();
    resetSTTPolishServerManagerForTests();
  });

  it("forwards both copy-ahead startup outcomes from child stderr to the daemon logger", async () => {
    const binary = join(process.env.VOICELAYER_STATE_DIR!, "fixture-mlx_lm.server");
    await Bun.write(binary, "#!/usr/bin/python3\n# No server or model in this fixture.\n");
    for (const [version, expected] of [
      ["0.31.2", "copy-ahead installed"],
      ["0.32.0", "copy-ahead installed"],
      ["0.33.0", "copy-ahead off: MLX-LM 0.31.3 with MLX 0.33.0 is not a checked pair, using stock generation"],
    ]) {
      resetSTTPolishServerManagerForTests();
      const messages: string[] = [];
      const child = Bun.spawn(["python3", "-B", "-c", `
import sys
sys.path.insert(0, sys.argv.pop(1))
import polish_copy_ahead as launcher
mlx = sys.argv.pop(1)
launcher.importlib.metadata.version = {"mlx-lm": "0.31.3", "mlx": mlx}.get
launcher.install = lambda hold: None
launcher.start_server = lambda credential: None
import os, secrets
os.environ["VOICELAYER_POLISH_CREDENTIAL"] = secrets.token_hex()
launcher.begin = lambda versions: lambda: None
launcher.main()
`, join(import.meta.dir, ".."), version, binary], { env: process.env, stderr: "pipe" });
      expect(await child.exited).toBe(0);
      await ensureSTTPolishServer({
        env: { ...sttTestPaths(), VOICELAYER_STT_POLISH_COPY_AHEAD: "1" },
        findBinary: () => binary, probeCacheCaps: async () => true,
        spawn: () => ({ stdout: new Response("54321\n").body, pid: 456, stderr: child.stderr }),
        isEndpointReady: async () => messages.length > 0,
        log: line => { if (line.startsWith("[voicelayer-polish]")) messages.push(line); },
        appendEvent: () => {}, sleep: () => Bun.sleep(1), startupTimeoutMs: 500,
      });
      expect(messages).toEqual([`[voicelayer-polish] ${expected}`]);
    }
    resetSTTPolishServerManagerForTests();
  });

  it("does not restart a busy healthy owner after an unclassified failure", async () => {
    resetSTTPolishServerManagerForTests();
    let spawns = 0;
    const killed: number[] = [];
    recoverDefaultSTTPolishServerAfterFailure({ ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" }, {
      isResidentStack: () => true,
      findBinary: () => "/tmp/mlx_lm.server",
      findStalePortOwnerPids: () => [70870],
      isProcessAlive: () => true,
      isEndpointReady: async () => true,
      killProcess: (pid) => { killed.push(pid); },
      spawn: () => { spawns++; return { stdout: new Response("54321\n").body, pid: 456 }; },
      sleep: async () => {}, appendEvent: () => {},
    });
    await Bun.sleep(10);
    expect(killed).toEqual([]);
    expect(spawns).toBe(0);
    resetSTTPolishServerManagerForTests();
  });

  it.each(["timeout", "endpoint-error"] as const)("does not probe or relaunch after %s", async (failureKind) => {
    resetSTTPolishServerManagerForTests();
    let probes = 0;
    let spawns = 0;
    recoverDefaultSTTPolishServerAfterFailure({ ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" }, {
      failureKind, isEndpointReady: async () => { probes++; return false; },
      findBinary: () => "/tmp/mlx_lm.server",
      spawn: () => { spawns++; return { stdout: new Response("54321\n").body, pid: 456 }; },
      startupTimeoutMs: 1, sleep: async () => {}, appendEvent: () => {}, log: () => {},
    });
    await Bun.sleep(0);
    expect(probes).toBe(0);
    expect(spawns).toBe(0);
    resetSTTPolishServerManagerForTests();
  });

  it.each(["connection-refused", "transport-error"] as const)("coalesces %s recovery and preserves a managed child still alive after timeout", async (failureKind) => {
    resetSTTPolishServerManagerForTests();
    let spawns = 0;
    let alive = true;
    let now = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const sleeps: number[] = [];
    const exitGate = Promise.withResolvers<void>();
    let completed = false;
    let pending: ReturnType<typeof ensureSTTPolishServer> | undefined;
    const options = {
      failureKind,
      findBinary: () => "/tmp/mlx_lm.server",
      isEndpointReady: async () => false,
      isProcessAlive: () => alive,
      spawn: () => { spawns++; return { stdout: new Response("54321\n").body, pid: 456, kill: () => {} }; },
      startupTimeoutMs: 1, stopExitTimeoutMs: 1,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        if (ms < 500) await exitGate.promise;
        now += ms;
      },
      appendEvent: () => {}, log: () => {},
    };
    try {
      for (let i = 0; i < 3; i++) recoverDefaultSTTPolishServerAfterFailure({ ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" }, options);
      pending = ensureSTTPolishServer({ ...options, env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" } });
      void pending.then(() => { completed = true; });
      // Drain the async probes without advancing time or releasing exit escalation.
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(sleeps).toEqual([500, 1]);
      expect(completed).toBe(false);
      expect(spawns).toBe(1);
      exitGate.resolve();
      expect(await pending).toEqual({ status: "timeout" });
      expect(await ensureSTTPolishServer({ ...options, env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" } })).toEqual({ status: "starting", pid: 456 });
      expect(spawns).toBe(1);
      alive = false;
      await ensureSTTPolishServer({ ...options, env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" } });
      expect(spawns).toBe(2);
    } finally {
      exitGate.resolve();
      alive = false;
      await pending;
      clock.mockRestore();
      resetSTTPolishServerManagerForTests();
    }
  });

  it("retains a managed pid after SIGTERM until its exit is observed", async () => {
    resetSTTPolishServerManagerForTests();
    let probes = 0;
    let spawns = 0;
    const killed: number[] = [];
    const options = {
      env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" },
      findBinary: () => "/tmp/mlx_lm.server",
      isProcessAlive: () => true,
      isEndpointReady: async () => ++probes >= 2,
      spawn: () => { spawns++; return { stdout: new Response("54321\n").body, pid: 456, kill: () => { killed.push(456); }, exited: new Promise<number>(() => {}) }; },
      appendEvent: () => {}, sleep: async () => {}, log: () => {}, startupTimeoutMs: 1_000,
    };
    try {
      expect(await ensureSTTPolishServer(options)).toEqual({ status: "ready", pid: 456 });
      expect(await ensureSTTPolishServer({
        ...options, forceRestart: true, stopExitTimeoutMs: 2, isEndpointReady: async () => false,
      })).toEqual({ status: "starting", pid: 456 });
      expect(killed).toEqual([456, 456]);
      expect(spawns).toBe(1);
    } finally { resetSTTPolishServerManagerForTests(); }
  });

  it.each([0, 9])("publishes stopped when the current ready child exits with code %s", async code => {
    resetSTTPolishServerManagerForTests();
    const exit = Promise.withResolvers<number>();
    const statuses: string[] = [];
    let spawned = false;
    const off = onSTTPolishServerStatus(status => statuses.push(status.status));
    try {
      expect(await ensureSTTPolishServer({
        env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" }, findBinary: () => "/fixture/polish",
        isEndpointReady: async () => spawned,
        spawn: () => { spawned = true; return { stdout: new Response("54321\n").body, pid: 456, exited: exit.promise, kill: () => {} }; },
        appendEvent: () => {}, log: () => {},
      })).toEqual({ status: "ready", pid: 456 });
      exit.resolve(code); await exit.promise; await Promise.resolve();
      expect(statuses).toEqual(["ready", "stopped"]);
    } finally { off(); resetSTTPolishServerManagerForTests(); }
  });
  it("ignores a superseded child's late exit after a replacement is ready", async () => {
    resetSTTPolishServerManagerForTests();
    const oldExit = Promise.withResolvers<number>();
    const statuses: string[] = [];
    const off = onSTTPolishServerStatus(status => statuses.push(status.status));
    try {
      for (const pid of [456, 457]) {
        let spawned = false;
        if (pid === 457) resetSTTPolishServerManagerForTests();
        expect(await ensureSTTPolishServer({
          env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" }, findBinary: () => "/fixture/polish",
          isEndpointReady: async () => spawned,
          spawn: () => { spawned = true; return { stdout: new Response("54321\n").body, pid, kill: () => {},
            exited: pid === 456 ? oldExit.promise : new Promise<number>(() => {}) }; },
          appendEvent: () => {}, log: () => {},
        })).toEqual({ status: "ready", pid });
      }
      oldExit.resolve(9); await oldExit.promise; await Promise.resolve();
      expect(statuses).toEqual(["ready", "ready"]);
    } finally { off(); resetSTTPolishServerManagerForTests(); }
  });
  it("releases an unconfirmed stopping hold only after the polish child eventually exits", async () => {
    resetSTTPolishServerManagerForTests();
    let exit!: (code: number) => void;
    const exited = new Promise<number>((resolve) => { exit = resolve; });
    const signals: string[] = [];
    const statuses: string[] = [];
    let spawns = 0;
    const off = onSTTPolishServerStatus((status) => statuses.push(status.status));
    const options = {
      env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" },
      findBinary: () => "/tmp/mlx_lm.server",
      isEndpointReady: async () => spawns > 0,
      spawn: () => {
        spawns++;
        return { stdout: new Response("54321\n").body, pid: 456, exited, kill: (signal?: NodeJS.Signals) => { signals.push(signal ?? "SIGTERM"); } };
      },
      appendEvent: () => {}, log: () => {},
    };
    try {
      expect(await ensureSTTPolishServer(options)).toMatchObject({ status: "ready" });
      await expect(stopSTTPolishServerAndWait()).rejects.toThrow("unload unconfirmed");
      expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
      expect(await ensureSTTPolishServer(options)).toMatchObject({ status: "launch-failed" });
      expect(spawns).toBe(1);
      exit(0);
      await exited;
      expect(statuses.at(-1)).toBe("stopped");
      let replacementSpawns = 0;
      const replacement = {
        ...options,
        isEndpointReady: async () => replacementSpawns > 0,
        spawn: () => { replacementSpawns++; return { stdout: new Response("54321\n").body, pid: 457, exited: new Promise<number>(() => {}) }; },
      };
      expect(await ensureSTTPolishServer(replacement)).toEqual({ status: "ready", pid: 457 });
      expect(await ensureSTTPolishServer(replacement)).toEqual({ status: "already-ready", pid: 457 });
      expect(replacementSpawns).toBe(1);
    } finally {
      off();
      resetSTTPolishServerManagerForTests();
    }
  });

  it("R1 F6 escalates a startup-timeout child that ignores SIGTERM and releases custody on exit", async () => {
    resetSTTPolishServerManagerForTests();
    const signals: string[] = [];
    let exit!: (code: number) => void;
    const exited = new Promise<number>((resolve) => { exit = resolve; });
    const result = await ensureSTTPolishServer({ env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" },
      findBinary: () => "/tmp/mlx_lm.server", isEndpointReady: async () => false,
      spawn: () => ({ stdout: new Response("54321\n").body, pid: 456, exited, kill: (signal) => { signals.push(signal!); if (signal === "SIGKILL") exit(137); } }),
      startupTimeoutMs: 1, stopExitTimeoutMs: 5, sleep: async () => {}, appendEvent: () => {}, log: () => {},
    });
    expect(result).toEqual({ status: "timeout" });
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    let probes = 0, spawns = 0;
    await ensureSTTPolishServer({ env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" }, findBinary: () => "/tmp/mlx_lm.server",
      isProcessAlive: () => true, isEndpointReady: async () => ++probes > 1,
      spawn: () => { spawns++; return { stdout: new Response("54321\n").body, pid: 457 }; },
      appendEvent: () => {}, log: () => {}, sleep: async () => {},
    });
    expect(spawns).toBe(1);
    resetSTTPolishServerManagerForTests();
  });

  it("publishes later status transitions so daemon UI state can clear", async () => {
    resetSTTPolishServerManagerForTests();
    const statuses: string[] = [];
    const unsubscribe = onSTTPolishServerStatus((status) => {
      statuses.push(status.status);
    });

    try {
      await ensureSTTPolishServer({
        env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" },
        findBinary: () => null,
        isEndpointReady: async () => false,
        appendEvent: () => {},
      });
      await ensureSTTPolishServer({
        env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" },
        isEndpointReady: async () => true, findBinary: () => "/fixture/server",
        spawn: () => ({ stdout: new Response("54321\n").body, pid: 456, exited: new Promise(() => {}) }), appendEvent: () => {}, log: () => {},
      });
    } finally {
      resetSTTPolishServerManagerForTests();
      unsubscribe();
    }

    expect(statuses).toEqual(["missing-binary", "ready"]);
  });

  it("publishes a runtime recovery launch failure to daemon UI listeners", async () => {
    resetSTTPolishServerManagerForTests();
    const statuses: string[] = [];
    const unsubscribe = onSTTPolishServerStatus((status) => {
      statuses.push(status.status);
    });

    try {
      recoverDefaultSTTPolishServerAfterFailure(
        { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" },
        {
          failureKind: "connection-refused",
          findBinary: () => {
            throw new Error("runtime spawn failed");
          },
          isEndpointReady: async () => false,
        },
      );
      for (let attempts = 0; attempts < 20 && statuses.length === 0; attempts++) {
        await Bun.sleep(0);
      }
    } finally {
      unsubscribe();
    }

    expect(statuses).toEqual(["launch-failed"]);
  });

  it("does not manage a server when polish is explicitly off", async () => {
    const spawnCalls: string[][] = [];

    const result = await ensureSTTPolishServer({
      env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "off" },
      findBinary: () => "/tmp/mlx_lm.server",
      isEndpointReady: async () => false,
      spawn: (args) => {
        spawnCalls.push(args);
        return { pid: 123, exited: new Promise(() => {}) };
      },
      sleep: async () => {},
    });

    expect(result.status).toBe("disabled");
    expect(spawnCalls).toEqual([]);
  });

  it("does not manage a custom polish endpoint", async () => {
    const result = await ensureSTTPolishServer({
      env: {
        ...sttTestPaths(),
        QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_ENDPOINT: "http://127.0.0.1:9999/v1/chat/completions",
      },
      findBinary: () => "/tmp/mlx_lm.server",
      isEndpointReady: async () => false,
      spawn: () => {
        throw new Error("should not spawn");
      },
      sleep: async () => {},
    });

    expect(result.status).toBe("external");
  });

  it("starts the default local MLX polish server and logs readiness", async () => {
    resetSTTPolishServerManagerForTests();
    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const spawnCalls: string[][] = [];
    let readinessChecks = 0;

    const result = await ensureSTTPolishServer({
      env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" },
      findBinary: () => "/tmp/mlx_lm.server",
      isEndpointReady: async () => ++readinessChecks >= 2,
      spawn: (args) => {
        spawnCalls.push(args);
        return { stdout: new Response("54321\n").body, pid: 456, exited: new Promise(() => {}) };
      },
      appendEvent: (type, payload) => {
        events.push({ type, payload });
      },
      sleep: async () => {},
      startupTimeoutMs: 10_000,
    });

    expect(result).toMatchObject({ status: "ready", pid: 456 });
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]).toEqual([
      "python3", "-B", join(import.meta.dir, "../polish_copy_ahead.py"), "/tmp/mlx_lm.server",
      "--model",
      "mlx-community/Qwen3-4B-Instruct-2507-4bit",
      "--host",
      "127.0.0.1",
      "--port",
      "0", "--prompt-cache-size", "1", "--prompt-cache-bytes", "805306368",
    ]);
    expect(events.map((event) => event.type)).toEqual([
      "transcription.polish_server_starting",
      "transcription.polish_server_ready",
    ]);
    expect(events[1].payload).toMatchObject({ pid: 456, port: 54321 });
  });

  describe("legacy polish exit", () => {
    const pid = 7_070_870;
    function fixture(exitAt = Infinity) {
      resetSTTPolishServerManagerForTests();
      let now = 0, scans = 0;
      const clock = spyOn(Date, "now").mockImplementation(() => now);
      const signals: Array<[number, NodeJS.Signals | undefined]> = [];
      const spawns: Array<{ alive: boolean; port: string }> = [];
      const events: Array<{ type: string; alive: boolean; pids: unknown }> = [];
      const alive = () => now < exitAt;
      const options: EnsureSTTPolishServerOptions = {
        env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" },
        isResidentStack: () => true,
        findBinary: () => "/fixture/mlx_lm.server",
        // The old listener disappears on TERM, even if its process keeps the model.
        findStalePortOwnerPids: () => ++scans === 1 ? [0, 1, process.pid, pid, pid] : [],
        killProcess: (id, signal) => { signals.push([id, signal]); },
        isProcessAlive: id => id === pid && alive(),
        stopExitTimeoutMs: 725,
        sleep: async ms => {
          if (ms <= 0 || now + ms > 725) throw new Error("Legacy exit wait exceeded its budget");
          now += ms;
        },
        spawn: args => {
          spawns.push({ alive: alive(), port: args[args.indexOf("--port") + 1] });
          return { pid: 456, stdout: new Response("54321\n").body, exited: new Promise(() => {}) };
        },
        isEndpointReady: async () => true,
        appendEvent: (type, payload) => events.push({ type, alive: alive(), pids: payload.pids }),
        log: () => {},
      };
      return {
        options, signals, events, spawns, scans: () => scans, elapsed: () => now,
        exit: () => { exitAt = now; },
        reset: () => { clock.mockRestore(); resetSTTPolishServerManagerForTests(); },
      };
    }

    it("waits for a delayed exit before reporting cleanup or starting one private child", async () => {
      const f = fixture(650);
      try {
        const first = ensureSTTPolishServer(f.options);
        const joined = ensureSTTPolishServer({ ...f.options, forceRestart: true });
        expect(await first).toEqual({ status: "ready", pid: 456 });
        expect(await joined).toEqual({ status: "ready", pid: 456 });
        expect(f.spawns).toEqual([{ alive: false, port: "0" }]);
        expect(f.events[0]).toEqual({ type: "transcription.polish_server_stale_owner_reaped", alive: false, pids: [pid] });
        expect(f.elapsed()).toBeGreaterThanOrEqual(650);
        expect(f.elapsed()).toBeLessThanOrEqual(725);
        expect(f.signals).toEqual([[pid, "SIGTERM"]]);
        expect(f.scans()).toBe(1);
      } finally { f.reset(); }
    });

    it("reports a survivor at the deadline and blocks retries until its eventual exit", async () => {
      const f = fixture();
      try {
        const result = await ensureSTTPolishServer(f.options);
        expect(f.spawns).toEqual([]);
        expect(result).toMatchObject({ status: "launch-failed", error: expect.stringContaining("unconfirmed") });
        expect(f.elapsed()).toBe(725);
        expect(f.events).toEqual([{ type: "transcription.polish_server_stale_owner_unconfirmed", alive: true, pids: [pid] }]);
        await stopSTTPolishServerAndWait();
        expect(await ensureSTTPolishServer({ ...f.options, forceRestart: true })).toEqual(result);
        expect(f.spawns).toEqual([]);
        expect(f.elapsed()).toBe(725);
        f.exit();
        expect(await ensureSTTPolishServer(f.options)).toEqual({ status: "ready", pid: 456 });
        expect(f.spawns).toEqual([{ alive: false, port: "0" }]);
        expect(f.events.filter(e => e.type.endsWith("_reaped"))).toEqual([
          { type: "transcription.polish_server_stale_owner_reaped", alive: false, pids: [pid] },
        ]);
        expect(f.scans()).toBe(1);
        expect(f.signals).toEqual([[pid, "SIGTERM"]]);
      } finally { f.reset(); }
    });

    it("keeps a failed TERM separate from a second owner's confirmed exit", async () => {
      const f = fixture();
      try {
        const result = await ensureSTTPolishServer({
          ...f.options,
          findStalePortOwnerPids: () => [pid, pid + 1],
          killProcess: (id, signal) => {
            f.signals.push([id, signal]);
            if (id === pid) throw new Error("TERM failed");
          },
        });
        expect(result.status).toBe("launch-failed");
        expect(f.spawns).toEqual([]);
        expect(f.signals).toEqual([[pid, "SIGTERM"], [pid + 1, "SIGTERM"]]);
        expect(f.events.map(e => [e.type, e.pids])).toEqual([
          ["transcription.polish_server_stale_owner_reaped", [pid + 1]],
          ["transcription.polish_server_stale_owner_unconfirmed", [pid]],
        ]);
      } finally { f.reset(); }
    });

    it("cancels before launcher preparation if polish turns off during the exit wait", async () => {
      const f = fixture();
      const statuses: string[] = [];
      const off = onSTTPolishServerStatus(status => statuses.push(status.status));
      let prepared = false;
      try {
        const result = await ensureSTTPolishServer({
          ...f.options,
          sleep: async ms => { await f.options.sleep!(ms); await stopSTTPolishServerAndWait(); },
          probeCacheCaps: async () => { prepared = true; return true; },
        });
        expect(result).toEqual({ status: "disabled" });
        expect(prepared).toBe(false);
        expect(statuses).toEqual([]);
        expect(f.spawns).toEqual([]);
        expect(f.events).toEqual([]);
        expect(await ensureSTTPolishServer(f.options)).toMatchObject({ status: "launch-failed" });
        expect(f.signals).toEqual([[pid, "SIGTERM"]]);
        expect(f.spawns).toEqual([]);
      } finally { off(); f.reset(); }
    });
  });

  it("stops a confirmed legacy child once before the first private launch", async () => {
    resetSTTPolishServerManagerForTests();
    let alive = true;
    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const killed: Array<{ pid: number; signal?: NodeJS.Signals }> = [];
    const spawnCalls: string[][] = [];
    let readinessChecks = 0;

    const result = await ensureSTTPolishServer({
      env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" },
      findBinary: () => "/tmp/mlx_lm.server",
      isResidentStack: () => true,
      forceRestart: true,
      isProcessAlive: (pid) => pid === 70870 && alive,
      findStalePortOwnerPids: () => [70870],
      killProcess: (pid, signal) => {
        killed.push({ pid, signal });
        if (signal === "SIGTERM") alive = false;
      },
      isEndpointReady: async () => ++readinessChecks >= 2,
      spawn: (args) => {
        expect(alive).toBe(false);
        spawnCalls.push(args);
        return { stdout: new Response("54321\n").body, pid: 456, exited: new Promise(() => {}) };
      },
      appendEvent: (type, payload) => {
        events.push({ type, payload });
      },
      sleep: async () => {},
      startupTimeoutMs: 10_000,
    });

    expect(result).toMatchObject({ status: "ready", pid: 456 });
    expect(killed).toEqual([{ pid: 70870, signal: "SIGTERM" }]);
    expect(spawnCalls).toHaveLength(1);
    expect(events.map((event) => event.type)).toEqual([
      "transcription.polish_server_stale_owner_reaped",
      "transcription.polish_server_starting",
      "transcription.polish_server_ready",
    ]);
    expect(events[0].payload).toMatchObject({ port: 8080, pids: [70870] });
  });

  it("does NOT reap the live polish server when running under an isolated harness", async () => {
    resetSTTPolishServerManagerForTests();
    const killed: Array<{ pid: number; signal?: NodeJS.Signals }> = [];
    let readinessChecks = 0;
    try {
      const result = await ensureSTTPolishServer({
        env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" },
        findBinary: () => "/tmp/mlx_lm.server",
        isResidentStack: () => false,
        forceRestart: true,
        findStalePortOwnerPids: () => [70870],
        isProcessAlive: () => true,
        killProcess: (pid, signal) => {
          killed.push({ pid, signal });
        },
        isEndpointReady: async () => ++readinessChecks >= 2,
        spawn: () => ({ stdout: new Response("54321\n").body, pid: 456, exited: new Promise(() => {}) }),
        appendEvent: () => {},
        sleep: async () => {},
        startupTimeoutMs: 10_000,
      });
      expect(result).toMatchObject({ status: "ready" });
      expect(killed).toEqual([]);
    } finally {
      resetSTTPolishServerManagerForTests();
    }
  });

  it("coalesces force restart with an in-flight polish launch", async () => {
    resetSTTPolishServerManagerForTests();
    const spawnCalls: string[][] = [];
    let ready = false;
    let releaseSleep: (() => void) | undefined;

    const firstLaunch = ensureSTTPolishServer({
      env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" },
      findBinary: () => "/tmp/mlx_lm.server",
      isEndpointReady: async () => ready,
      spawn: (args) => {
        spawnCalls.push(args);
        return { stdout: new Response("54321\n").body, pid: 456, exited: new Promise(() => {}) };
      },
      appendEvent: () => {},
      sleep: async () =>
        new Promise<void>((resolve) => {
          releaseSleep = () => {
            ready = true;
            resolve();
          };
        }),
      startupTimeoutMs: 10_000,
    });

    for (let attempts = 0; attempts < 10 && !releaseSleep; attempts++) {
      await Bun.sleep(0);
    }
    if (!releaseSleep) throw new Error("first launch did not reach startup wait");

    const forcedRecovery = ensureSTTPolishServer({
      env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" },
      forceRestart: true,
      findBinary: () => {
        throw new Error("force restart should reuse in-flight launch");
      },
    });

    expect(spawnCalls).toHaveLength(1);
    releaseSleep();
    await expect(firstLaunch).resolves.toMatchObject({
      status: "ready",
      pid: 456,
    });
    await expect(forcedRecovery).resolves.toMatchObject({
      status: "ready",
      pid: 456,
    });
    expect(spawnCalls).toHaveLength(1);
  });

  it("terminates a spawned polish server when startup readiness times out", async () => {
    resetSTTPolishServerManagerForTests();
    const signals: string[] = [];

    const result = await ensureSTTPolishServer({
      env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" },
      findBinary: () => "/tmp/mlx_lm.server",
      isEndpointReady: async () => false,
      spawn: () => ({
        stdout: new Response("54321\n").body, pid: 789,
        kill: (signal?: NodeJS.Signals) => {
          signals.push(signal ?? "SIGTERM");
        },
        exited: new Promise(() => {}),
      }),
      appendEvent: () => {},
      sleep: async () => {},
      startupTimeoutMs: 1, stopExitTimeoutMs: 1,
    });

    expect(result).toEqual({ status: "timeout" });
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("logs startup timeout health details including binary pid readiness and stderr tail", async () => {
    resetSTTPolishServerManagerForTests();
    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];

    const result = await ensureSTTPolishServer({
      env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on", QA_VOICE_STT_POLISH_MODEL: "fixture-model" },
      findBinary: () => "/tmp/mlx_lm.server",
      isEndpointReady: async () => false,
      spawn: () => ({
        stdout: new Response("54321\n").body, pid: 789,
        kill: () => {},
        stderr: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("loading qwen\n"));
            controller.enqueue(new TextEncoder().encode("still warming mlx\n"));
            controller.close();
          },
        }),
        exited: new Promise(() => {}),
      }),
      appendEvent: (type, payload) => {
        events.push({ type, payload });
      },
      sleep: async () => {
        await Bun.sleep(0);
      },
      startupTimeoutMs: 1,
    });

    expect(result).toEqual({ status: "timeout" });
    const timeoutEvent = events.find(
      (event) => event.type === "transcription.polish_server_timeout",
    );
    expect(timeoutEvent?.payload).toMatchObject({
      model: "fixture-model",
      binary: "/tmp/mlx_lm.server",
      pid: 789,
      readiness_checks: expect.any(Number),
      stderr_tail: expect.stringContaining("still warming mlx"),
    });
  });

  describe("Polish toggled off while its server is starting (#146 round 2)", () => {
    function fakeProc(exitOn: (signal: string) => boolean) {
      const signals: string[] = [];
      let exit!: () => void;
      const exited = new Promise<number>((resolve) => { exit = () => resolve(0); });
      return {
        signals,
        proc: {
          stdout: new Response("54321\n").body, pid: 777,
          exited,
          kill: (signal?: NodeJS.Signals) => {
            signals.push(signal ?? "SIGTERM");
            if (exitOn(signal ?? "SIGTERM")) exit();
          },
        },
      };
    }

    it("cancels a launch after spawn and publishes no stale status", async () => {
      resetSTTPolishServerManagerForTests();
      const { signals, proc } = fakeProc(() => true);
      const statuses: string[] = [];
      const off = onSTTPolishServerStatus((status) => statuses.push(status.status));
      let spawned = false;
      const startedAt = Date.now();
      try {
        const launch = ensureSTTPolishServer({
          env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" },
          findBinary: () => "/tmp/mlx_lm.server",
          isEndpointReady: async () => false,
          spawn: () => { spawned = true; return proc; },
          appendEvent: () => {},
          sleep: () => Bun.sleep(5),
          startupTimeoutMs: 3_000,
          log: () => {},
        });
        for (let i = 0; i < 100 && !spawned; i++) await Bun.sleep(2);
        await stopSTTPolishServerAndWait();
        await launch;
        expect(signals[0]).toBe("SIGTERM");
        expect(Date.now() - startedAt).toBeLessThan(1_500);
        expect(statuses).not.toContain("timeout");
        expect(statuses).not.toContain("ready");
      } finally {
        off();
        resetSTTPolishServerManagerForTests();
      }
    });

    it("never spawns when Polish goes off during launch preparation", async () => {
      resetSTTPolishServerManagerForTests();
      const ready = Promise.withResolvers<boolean>(), entered = Promise.withResolvers<void>();
      let spawned = false;
      try {
        const launch = ensureSTTPolishServer({
          env: sttTestPaths(), findBinary: () => "/fixture/server", forceRestart: true,
          probeCacheCaps: () => { entered.resolve(); return ready.promise; },
          spawn: () => { spawned = true; return fakeProc(() => true).proc; },
        });
        await entered.promise;
        await stopSTTPolishServerAndWait();
        ready.resolve(true);
        await launch;
        expect(spawned).toBe(false);
      } finally { resetSTTPolishServerManagerForTests(); }
    });

    it("relaunches after a failed start: a settled launch is not reused (#146 round 3)", async () => {
      resetSTTPolishServerManagerForTests();
      let spawns = 0;
      const options = {
        env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" },
        findBinary: () => "/tmp/mlx_lm.server",
        isEndpointReady: async () => false,
        spawn: () => { spawns++; return fakeProc(() => true).proc; },
        appendEvent: () => {},
        sleep: async () => {},
        startupTimeoutMs: 20,
        log: () => {},
      };
      try {
        expect(await ensureSTTPolishServer(options)).toMatchObject({ status: "timeout" });
        await ensureSTTPolishServer({ ...options, forceRestart: true });
        expect(spawns).toBe(2);
      } finally {
        resetSTTPolishServerManagerForTests();
      }
    });

    it("escalates to SIGKILL when our polish server ignores SIGTERM", async () => {
      resetSTTPolishServerManagerForTests();
      const { signals, proc } = fakeProc((signal) => signal === "SIGKILL");
      let probes = 0;
      try {
        await ensureSTTPolishServer({
          env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" },
          findBinary: () => "/tmp/mlx_lm.server",
          isEndpointReady: async () => ++probes > 1,
          forceRestart: true,
          spawn: () => proc,
          appendEvent: () => {},
          sleep: async () => {},
          startupTimeoutMs: 1_000,
          log: () => {},
        });
        await stopSTTPolishServerAndWait();
        expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
      } finally {
        resetSTTPolishServerManagerForTests();
      }
    });
  });
});

describe("w45 daemon quit stops our polish child", () => {
  function launching(ignore: Array<string>, gate?: Promise<void>) {
    const signals: string[] = [];
    const exit = Promise.withResolvers<number>(), spawned = Promise.withResolvers<void>(), ready = Promise.withResolvers<boolean>();
    let alive = false, checks = 0, spawns = 0;
    const options: EnsureSTTPolishServerOptions = {
      env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" }, findBinary: () => "/tmp/mlx_lm.server",
      probeCacheCaps: async () => { await gate; return true; },
      isEndpointReady: async () => ++checks === 1 ? false : ready.promise,
      isProcessAlive: () => alive,
      spawn: () => {
        alive = true;
        spawns++;
        spawned.resolve();
        return { stdout: new Response("54321\n").body, pid: 424242, exited: exit.promise, kill: (signal: NodeJS.Signals = "SIGTERM") => {
          signals.push(signal);
          if (!ignore.includes(signal)) { alive = false; exit.resolve(0); }
        } };
      },
      sleep: async () => {}, appendEvent: () => {}, log: () => {},
    };
    return { launch: ensureSTTPolishServer(options), options, signals, spawned: spawned.promise, ready, spawns: () => spawns };
  }

  it("a quit during the launch ends a child that ignores SIGTERM with SIGKILL", async () => {
    resetSTTPolishServerManagerForTests();
    try {
      const child = launching(["SIGTERM"]);
      await child.spawned; // the launch now waits on readiness: mid-startup
      const stopped = await stopSTTPolishServerForShutdown({ stopExitTimeoutMs: 5, log: () => {} });
      child.ready.resolve(false);
      await child.launch;
      expect(stopped).toBe(true);
      expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);
    } finally { resetSTTPolishServerManagerForTests(); }
  });

  it("an exit it cannot confirm is logged, nothing more", async () => {
    resetSTTPolishServerManagerForTests();
    try {
      const child = launching(["SIGTERM", "SIGKILL"]);
      await child.spawned;
      const logs: string[] = [];
      expect(await stopSTTPolishServerForShutdown({ stopExitTimeoutMs: 5, log: line => logs.push(line) })).toBe(false);
      expect(logs).toEqual(['[voicelayer] {"event":"polish_shutdown_unconfirmed"}']);
      expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);
      child.ready.resolve(false);
      await child.launch;
    } finally { resetSTTPolishServerManagerForTests(); }
  });

  it("after shutdown began, no path starts a child: not a launch in flight, a take, or Settings On", async () => {
    resetSTTPolishServerManagerForTests();
    try {
      const probe = Promise.withResolvers<void>();
      const child = launching([], probe.promise); // held before spawn, in the cache-cap probe
      expect(await stopSTTPolishServerForShutdown({ stopExitTimeoutMs: 5, log: () => {} })).toBe(true);
      probe.resolve();
      expect(await child.launch).toEqual({ status: "disabled" });
      expect(await ensureSTTPolishServer(child.options)).toEqual({ status: "disabled" });
      expect(await ensureSTTPolishServer({ ...child.options, forceRestart: true })).toEqual({ status: "disabled" });
      child.ready.resolve(false);
      expect(child.spawns()).toBe(0);
      expect(child.signals).toEqual([]);
    } finally { resetSTTPolishServerManagerForTests(); }
  });
});
