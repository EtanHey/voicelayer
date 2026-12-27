import { useFakePolishProbe } from "./setup/fake-polish-probe";
import { sttTestPaths } from "./setup/stt-env";
import { describe, expect, it, spyOn } from "bun:test";
import { join } from "node:path";
import { chmod } from "node:fs/promises";
import {
  ensureSTTPolishServer,
  polishLaunchSpec,
  onSTTPolishServerStatus,
  recoverDefaultSTTPolishServerAfterFailure,
  resetSTTPolishServerManagerForTests,
  stopSTTPolishServerAndWait,
  stopSTTPolishServerForShutdown,
  type EnsureSTTPolishServerOptions,
} from "../stt-polish-server";
import { createSTTPolishStatusReporter } from "../stt-polish-daemon-status";

describe("stt-polish-server", () => {
  useFakePolishProbe();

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
      "--host", "127.0.0.1", "--port", "8080", "--prompt-cache-size", "1",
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
          return { pid: 456, exited: new Promise(() => {}) };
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
launcher.main()
`, join(import.meta.dir, ".."), version, binary], { env: process.env, stderr: "pipe" });
      expect(await child.exited).toBe(0);
      await ensureSTTPolishServer({
        env: { ...sttTestPaths(), VOICELAYER_STT_POLISH_COPY_AHEAD: "1" },
        findBinary: () => binary, probeCacheCaps: async () => true,
        spawn: () => ({ pid: 456, stderr: child.stderr }),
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
      spawn: () => { spawns++; return { pid: 456 }; },
      sleep: async () => {}, appendEvent: () => {},
    });
    await Bun.sleep(10);
    expect(killed).toEqual([]);
    expect(spawns).toBe(0);
    resetSTTPolishServerManagerForTests();
  });

  it("keeps an unresponsive listening owner instead of spawning a second server", async () => {
    resetSTTPolishServerManagerForTests();
    let spawns = 0;
    const result = await ensureSTTPolishServer({
      env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" },
      findBinary: () => "/tmp/mlx_lm.server",
      isEndpointReady: async () => false,
      findPortOwnerPids: () => [70870],
      isProcessAlive: () => true,
      spawn: () => { spawns++; return { pid: 456 }; },
      startupTimeoutMs: 1, sleep: async () => {}, appendEvent: () => {},
    });
    expect(result).toEqual({ status: "starting", pid: 70870 });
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
      spawn: () => { spawns++; return { pid: 456 }; },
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
      findPortOwnerPids: () => [],
      spawn: () => { spawns++; return { pid: 456, kill: () => {} }; },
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
      findPortOwnerPids: () => spawns ? [456] : [],
      spawn: () => { spawns++; return { pid: 456, kill: () => {}, exited: new Promise<number>(() => {}) }; },
      appendEvent: () => {}, sleep: async () => {}, log: () => {}, startupTimeoutMs: 1_000,
    };
    try {
      expect(await ensureSTTPolishServer(options)).toEqual({ status: "ready", pid: 456 });
      expect(await ensureSTTPolishServer({
        ...options, forceRestart: true, isResidentStack: () => true, isEndpointReady: async () => false,
        findStalePortOwnerPids: () => [456], findPortOwnerPids: () => [],
        killProcess: (pid) => { killed.push(pid); },
      })).toEqual({ status: "starting", pid: 456 });
      expect(killed).toEqual([456]);
      expect(spawns).toBe(1);
    } finally { resetSTTPolishServerManagerForTests(); }
  });

  it("R1 F1 reports an existing unready owner as degraded after its readiness window", async () => {
    resetSTTPolishServerManagerForTests();
    const statuses: string[] = [];
    const off = onSTTPolishServerStatus((s) => statuses.push(s.status));
    try {
      await ensureSTTPolishServer({ env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" }, isEndpointReady: async () => false,
        isProcessAlive: () => true, findPortOwnerPids: () => [70870], startupTimeoutMs: 5 });
      await Bun.sleep(25);
      expect(statuses).toEqual(["starting", "timeout"]);
    } finally { off(); resetSTTPolishServerManagerForTests(); }
  });

  it("R1 F1 clears the owner watchdog when readiness is observed", async () => {
    resetSTTPolishServerManagerForTests();
    const statuses: string[] = [];
    const off = onSTTPolishServerStatus((s) => statuses.push(s.status));
    const options = { env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" }, isProcessAlive: () => true, findPortOwnerPids: () => [70870], startupTimeoutMs: 5 };
    try {
      await ensureSTTPolishServer({ ...options, isEndpointReady: async () => false });
      await ensureSTTPolishServer({ ...options, isEndpointReady: async () => true });
      await Bun.sleep(25);
      expect(statuses).toEqual(["starting", "already-ready"]);
    } finally { off(); resetSTTPolishServerManagerForTests(); }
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
        findPortOwnerPids: () => spawned ? [456] : [], isEndpointReady: async () => spawned,
        spawn: () => { spawned = true; return { pid: 456, exited: exit.promise, kill: () => {} }; },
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
          findPortOwnerPids: () => spawned ? [pid] : [], isEndpointReady: async () => spawned,
          spawn: () => { spawned = true; return { pid, kill: () => {},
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
      findPortOwnerPids: () => spawns > 0 ? [456] : [],
      spawn: () => {
        spawns++;
        return { pid: 456, exited, kill: (signal?: NodeJS.Signals) => { signals.push(signal ?? "SIGTERM"); } };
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
        findPortOwnerPids: () => replacementSpawns > 0 ? [457] : [],
        spawn: () => { replacementSpawns++; return { pid: 457, exited: new Promise<number>(() => {}) }; },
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
      findBinary: () => "/tmp/mlx_lm.server", isEndpointReady: async () => false, findPortOwnerPids: () => [],
      spawn: () => ({ pid: 456, exited, kill: (signal) => { signals.push(signal!); if (signal === "SIGKILL") exit(137); } }),
      startupTimeoutMs: 1, stopExitTimeoutMs: 5, sleep: async () => {}, appendEvent: () => {}, log: () => {},
    });
    expect(result).toEqual({ status: "timeout" });
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    let probes = 0, spawns = 0;
    await ensureSTTPolishServer({ env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" }, findBinary: () => "/tmp/mlx_lm.server",
      isProcessAlive: () => true, isEndpointReady: async () => ++probes > 1,
      findPortOwnerPids: () => spawns ? [457] : [], spawn: () => { spawns++; return { pid: 457 }; },
      appendEvent: () => {}, log: () => {}, sleep: async () => {},
    });
    expect(spawns).toBe(1);
    resetSTTPolishServerManagerForTests();
  });

  it("1b N1 clears degraded status when the watched owner recovers after its first deadline", async () => {
    resetSTTPolishServerManagerForTests();
    let ready = false;
    const statuses: string[] = [];
    const events: Array<{ type: string }> = [];
    const reporter = createSTTPolishStatusReporter((event) => events.push(event));
    const off = onSTTPolishServerStatus((status) => { statuses.push(status.status); reporter.report(status); });
    const waitFor = async (status: string) => {
      for (let i = 0; i < 100 && !statuses.includes(status); i++) await Bun.sleep(5);
      expect(statuses).toContain(status);
    };
    try {
      await ensureSTTPolishServer({ env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" }, isEndpointReady: async () => ready,
        isProcessAlive: () => true, findPortOwnerPids: () => [70870], startupTimeoutMs: 5, ownerWatchIntervalMs: 5 });
      await waitFor("timeout");
      expect(events.at(-1)?.type).toBe("polish_degraded");
      ready = true;
      await waitFor("already-ready");
      expect(events.at(-1)?.type).toBe("polish_ready");
      expect(statuses.filter((status) => status === "timeout")).toHaveLength(1);
    } finally { off(); resetSTTPolishServerManagerForTests(); }
  });

  it.each(["off", "external"])("1b N1 cancels the watch when ensure becomes %s", async (mode) => {
    resetSTTPolishServerManagerForTests();
    const statuses: string[] = [];
    const off = onSTTPolishServerStatus((status) => statuses.push(status.status));
    try {
      await ensureSTTPolishServer({ env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" }, isEndpointReady: async () => false,
        isProcessAlive: () => true, findPortOwnerPids: () => [70870], startupTimeoutMs: 5, ownerWatchIntervalMs: 5 });
      await ensureSTTPolishServer({ env: mode === "off" ? { ...sttTestPaths(), QA_VOICE_STT_POLISH: "off" } : { ...sttTestPaths(), QA_VOICE_STT_POLISH_ENDPOINT: "http://127.0.0.1:9999/v1/chat/completions" } });
      await Bun.sleep(25);
      expect(statuses).toEqual(["starting", mode === "off" ? "disabled" : "external"]);
    } finally { off(); resetSTTPolishServerManagerForTests(); }
  });

  it("1b N1 stops polling when the watched owner exits", async () => {
    resetSTTPolishServerManagerForTests();
    let alive = true, probes = 0;
    const statuses: string[] = [];
    const off = onSTTPolishServerStatus((status) => statuses.push(status.status));
    try {
      await ensureSTTPolishServer({ env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" }, isEndpointReady: async () => { probes++; return false; },
        isProcessAlive: () => alive, findPortOwnerPids: () => [70870], startupTimeoutMs: 5, ownerWatchIntervalMs: 5 });
      for (let i = 0; i < 100 && !statuses.includes("timeout"); i++) await Bun.sleep(5);
      expect(statuses).toContain("timeout");
      alive = false;
      const atExit = probes;
      await Bun.sleep(30);
      expect(probes).toBe(atExit);
      expect(statuses.filter((status) => status === "timeout")).toHaveLength(1);
    } finally { off(); resetSTTPolishServerManagerForTests(); }
  });

  it("1b N2 waits for a reaped orphan that exits more than 500ms after SIGTERM", async () => {
    resetSTTPolishServerManagerForTests();
    let alive = true, spawns = 0;
    let exitTimer: ReturnType<typeof setTimeout> | undefined;
    const signals: string[] = [];
    try {
      const result = await ensureSTTPolishServer({ env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" }, forceRestart: true,
        isResidentStack: () => true, findBinary: () => "/tmp/mlx_lm.server", isEndpointReady: async () => spawns > 0,
        isProcessAlive: (pid) => pid === 70870 && alive,
        findStalePortOwnerPids: () => [70870], findPortOwnerPids: () => alive ? [70870] : spawns ? [456] : [],
        killProcess: (_pid, signal) => { signals.push(signal!); exitTimer = setTimeout(() => { alive = false; }, 650); },
        spawn: () => { expect(alive).toBe(false); spawns++; return { pid: 456 }; },
        stopExitTimeoutMs: 1_000, sleep: Bun.sleep, appendEvent: () => {}, log: () => {},
      });
      expect(result).toEqual({ status: "ready", pid: 456 });
      expect(signals).toEqual(["SIGTERM"]);
      expect(spawns).toBe(1);
    } finally { if (exitTimer) clearTimeout(exitTimer); resetSTTPolishServerManagerForTests(); }
  });

  it.each([true, false])("1b N2 escalates a TERM-resistant orphan (exits on KILL: %s) without overlapping owners", async (exitsOnKill) => {
    resetSTTPolishServerManagerForTests();
    let alive = true, spawns = 0;
    const order: string[] = [];
    try {
      const result = await ensureSTTPolishServer({ env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" }, forceRestart: true,
        isResidentStack: () => true, findBinary: () => "/tmp/mlx_lm.server", isEndpointReady: async () => spawns > 0,
        isProcessAlive: (pid) => pid === 70870 && alive,
        findStalePortOwnerPids: () => [70870], findPortOwnerPids: () => alive && order.length === 0 ? [70870] : spawns ? [456] : [],
        killProcess: (_pid, signal) => { order.push(signal!); if (signal === "SIGKILL" && exitsOnKill) alive = false; },
        spawn: () => { expect(alive).toBe(false); order.push("spawn"); spawns++; return { pid: 456 }; },
        stopExitTimeoutMs: 5, sleep: async () => {}, appendEvent: () => {}, log: () => {},
      });
      expect(result).toEqual(exitsOnKill ? { status: "ready", pid: 456 } : { status: "starting", pid: 70870 });
      expect(order).toEqual(exitsOnKill ? ["SIGTERM", "SIGKILL", "spawn"] : ["SIGTERM", "SIGKILL"]);
      expect(spawns).toBe(exitsOnKill ? 1 : 0);
      if (!exitsOnKill) {
        await stopSTTPolishServerAndWait();
        const retry = { env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" }, findBinary: () => "/tmp/mlx_lm.server",
          isEndpointReady: async () => spawns > 0, isProcessAlive: (pid: number) => pid === 70870 && alive,
          findPortOwnerPids: () => spawns ? [456] : [],
          spawn: () => { expect(alive).toBe(false); spawns++; return { pid: 456 }; },
          appendEvent: () => {}, log: () => {}, sleep: async () => {},
        };
        expect(await ensureSTTPolishServer(retry)).toEqual({ status: "starting", pid: 70870 });
        expect(spawns).toBe(0);
        alive = false;
        expect(await ensureSTTPolishServer(retry)).toEqual({ status: "ready", pid: 456 });
        expect(spawns).toBe(1);
      }
    } finally { resetSTTPolishServerManagerForTests(); }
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
        isEndpointReady: async () => true,
      });
    } finally {
      unsubscribe();
    }

    expect(statuses).toEqual(["missing-binary", "already-ready"]);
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
        return { pid: 456, exited: new Promise(() => {}) };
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
      "8080",
      "--prompt-cache-size", "1",
      "--prompt-cache-bytes", "805306368",
    ]);
    expect(events.map((event) => event.type)).toEqual([
      "transcription.polish_server_starting",
      "transcription.polish_server_ready",
    ]);
    expect(events[1].payload).toMatchObject({ pid: 456, port: 8080 });
  });

  it("reaps stale local polish port owners on an explicit force restart", async () => {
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
        return { pid: 456, exited: new Promise(() => {}) };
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
    // 2026-09-08: corpus-replay-verify isolates sockets, roots and the whisper
    // port, but the polish port is shared — so a harness daemon SIGTERMed Etan's
    // live polish server twice in one afternoon, and the daemon only ensures
    // polish at startup, so it stayed dead and every later dictation shipped
    // unpolished. A harness always overrides the socket path; that is the signal.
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
        spawn: () => ({ pid: 456, exited: new Promise(() => {}) }),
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

  it("keeps a healthy polish owner even on an explicit user restart request", async () => {
    resetSTTPolishServerManagerForTests();
    const killed: Array<{ pid: number; signal?: NodeJS.Signals }> = [];
    const spawnCalls: string[][] = [];

    const result = await ensureSTTPolishServer({
      env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" },
      forceRestart: true,
      findBinary: () => "/tmp/mlx_lm.server",
      isResidentStack: () => true,
      findStalePortOwnerPids: () => [8080],
      killProcess: (pid, signal) => {
        killed.push({ pid, signal });
      },
      isEndpointReady: async () => true,
      spawn: (args) => {
        spawnCalls.push(args);
        return { pid: 456, exited: new Promise(() => {}) };
      },
      appendEvent: () => {},
      sleep: async () => {},
      startupTimeoutMs: 10_000,
    });

    expect(result).toMatchObject({ status: "already-ready" });
    expect(killed).toEqual([]);
    expect(spawnCalls).toHaveLength(0);
  });

  it("does not spawn a replacement while a terminated owner still serves the polish port", async () => {
    resetSTTPolishServerManagerForTests();
    let spawns = 0;
    const killed: Array<{ pid: number; signal?: NodeJS.Signals }> = [];

    const result = await ensureSTTPolishServer({
      env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" },
      forceRestart: true,
      findBinary: () => "/tmp/mlx_lm.server",
      isResidentStack: () => true,
      findStalePortOwnerPids: () => [70870],
      findPortOwnerPids: () => [70870],
      isProcessAlive: () => true,
      stopExitTimeoutMs: 1,
      killProcess: (pid, signal) => {
        killed.push({ pid, signal });
      },
      isEndpointReady: async () => false,
      spawn: () => { spawns++; return { pid: 456 }; },
      appendEvent: () => {},
      sleep: async () => {},
      startupTimeoutMs: 1,
    });

    expect(result).toEqual({ status: "starting", pid: 70870 });
    expect(killed).toEqual([{ pid: 70870, signal: "SIGTERM" }, { pid: 70870, signal: "SIGKILL" }]);
    expect(spawns).toBe(0);
    resetSTTPolishServerManagerForTests();
  });

  it("preserves a listed polish port owner after its PID is observed dead", async () => {
    resetSTTPolishServerManagerForTests();
    let spawns = 0;
    const killed: Array<{ pid: number; signal?: NodeJS.Signals }> = [];
    try {
      const result = await ensureSTTPolishServer({
        env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" },
        forceRestart: true,
        findBinary: () => "/tmp/mlx_lm.server",
        isResidentStack: () => true,
        isProcessAlive: () => false,
        findStalePortOwnerPids: () => [70870],
        findPortOwnerPids: () => [70870],
        killProcess: (pid, signal) => { killed.push({ pid, signal }); },
        isEndpointReady: async () => false,
        spawn: () => { spawns++; return { pid: 456 }; },
        appendEvent: () => {}, sleep: async () => {}, log: () => {},
        startupTimeoutMs: 1,
      });
      expect(result).toEqual({ status: "starting", pid: 70870 });
      expect(killed).toEqual([{ pid: 70870, signal: "SIGTERM" }]);
      expect(spawns).toBe(0);
    } finally { resetSTTPolishServerManagerForTests(); }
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
        return { pid: 456, exited: new Promise(() => {}) };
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
        pid: 789,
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
      env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" },
      findBinary: () => "/tmp/mlx_lm.server",
      isEndpointReady: async () => false,
      spawn: () => ({
        pid: 789,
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
          pid: 777,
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

    it("never spawns when Polish goes off during the pre-spawn reap", async () => {
      resetSTTPolishServerManagerForTests();
      let alive = true, spawned = false;
      let entered!: () => void;
      const reaping = new Promise<void>((resolve) => { entered = resolve; });
      try {
        const launch = ensureSTTPolishServer({
          env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on" }, isResidentStack: () => true,
          findBinary: () => "/tmp/mlx_lm.server", forceRestart: true,
          findStalePortOwnerPids: () => [424_242],
          killProcess: () => { entered(); }, isProcessAlive: (pid) => pid === 424_242 && alive,
          isEndpointReady: async () => false,
          spawn: () => { spawned = true; return fakeProc(() => true).proc; },
          appendEvent: () => {}, sleep: async () => {}, startupTimeoutMs: 1_000, log: () => {},
        });
        await reaping;
        await stopSTTPolishServerAndWait();
        alive = false;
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
      probeCacheCaps: async () => { await gate; return true; }, findPortOwnerPids: () => [],
      isEndpointReady: async () => ++checks === 1 ? false : ready.promise,
      isProcessAlive: () => alive,
      spawn: () => {
        alive = true;
        spawns++;
        spawned.resolve();
        return { pid: 424242, exited: exit.promise, kill: (signal: NodeJS.Signals = "SIGTERM") => {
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
