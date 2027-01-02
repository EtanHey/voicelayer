/**
 * An isolated run must not reach the resident clone engine or polish server,
 * whatever a test forgets. Nothing here connects to a resident port: the fence
 * is exercised on its canary port, which carries the same rule.
 */
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { sourceFiles } from "./setup/source-files";
import { basename, dirname, join, resolve, sep } from "node:path";
import { DEFAULT_POLISH_ENDPOINT } from "../stt-polish";
import { getDaemonAuthTokenFilePath } from "../tts/qwen3";
import { withChildFixtureEnv } from "./setup/child-env";
import { ENGINE_FENCE_RULES, engineFenceEnforced, FENCE_CANARY_PORT, RESIDENT_ENGINE_PORTS } from "./setup/engine-network-fence";
import { testTmp } from "./setup/test-tmp";

const repo = resolve(import.meta.dir, "../..");

const TOKEN_KEYS = ["VOICELAYER_TTS_DAEMON_SECRET_FILE", "VOICELAYER_TTS_AUTH_TOKEN_FILE"] as const;
const fenced = process.platform === "darwin" && process.env.QA_VOICE_GOLDEN_LIVE !== "1";
if (!fenced) console.error("[no-live-engine] SKIPPING kernel fence cases: macOS without QA_VOICE_GOLDEN_LIVE=1 only.");

test("the clone engine's token file points into the run folder, where none exists", () => {
  const path = getDaemonAuthTokenFilePath();
  expect(path).toStartWith(process.env.VOICELAYER_TEST_RUN_ROOT! + sep);
  expect(existsSync(path)).toBe(false);
});

test("a test that drops the token redirect gets a refusal, never the resident token", () => {
  const saved = TOKEN_KEYS.map(key => process.env[key]);
  // If the refusal is missing, the path is compared but no file is opened.
  try {
    for (const key of TOKEN_KEYS) delete process.env[key];
    expect(() => { getDaemonAuthTokenFilePath(); }).toThrow("isolated test requires VOICELAYER_TTS_AUTH_TOKEN_FILE");
  } finally {
    TOKEN_KEYS.forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; });
  }
});

test("a child with its own env and a product home still gets the redirected token file", () => {
  const code = `const { getDaemonAuthTokenFilePath } = await import("./src/tts/qwen3.ts"); console.log(getDaemonAuthTokenFilePath());`;
  // isolation-exempt: a minimal child environment proves that the preload forwards the token redirect
  const child = Bun.spawnSync([process.execPath, "-e", code], {
    cwd: repo, env: { PATH: process.env.PATH, HOME: "/synthetic-home" }, stdout: "pipe", stderr: "pipe",
  });
  expect(child.exitCode).toBe(0);
  expect(child.stdout.toString().trim()).toBe(process.env.VOICELAYER_TTS_AUTH_TOKEN_FILE!);
});

test("the controls status health probe sends nothing, even with a token in the home folder", () => {
  const home = testTmp("no-live-engine-home");
  mkdirSync(join(home, ".voicelayer"), { recursive: true });
  writeFileSync(join(home, ".voicelayer", "daemon.secret"), "synthetic-token\n", { mode: 0o600 });
  // fetch is a recorder: a tree without the redirect reports its request instead of sending it.
  const code = `
    const requests = [];
    globalThis.fetch = async url => { requests.push(String(url)); throw new Error("recorded"); };
    const { readTTSControlsStatus } = await import("./src/tts-controls-status.ts");
    readTTSControlsStatus();
    await Bun.sleep(50);
    console.log(JSON.stringify(requests));`;
  const child = Bun.spawnSync([process.execPath, "-e", code], {
    cwd: repo, env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe",
  });
  expect(child.exitCode).toBe(0);
  expect(JSON.parse(child.stdout.toString())).toEqual([]);
});

// speech-control.ts is the second token reader. These cases compare paths and open no token file.
const printSecretPath = `const { speechSecretPath } = await import(${JSON.stringify(join(repo, "src/speech-control.ts"))}); console.log(speechSecretPath());`;

test("a child cannot name its own speech-control token file", () => {
  const child = Bun.spawnSync([process.execPath, "-e", printSecretPath], {
    cwd: repo, env: { ...process.env, VOICELAYER_DAEMON_SECRET_PATH: "/synthetic-home/.voicelayer/daemon.secret" },
    stdout: "pipe", stderr: "pipe",
  });
  expect(child.exitCode).toBe(0);
  expect(child.stdout.toString().trim()).toBe(join(process.env.VOICELAYER_STATE_DIR!, "daemon.secret"));
});

test("a run started with a state dir outside the test run folders gets its own", () => {
  const runRoot = process.env.VOICELAYER_TEST_RUN_ROOT!;
  // Beside the run folders, not in one: it stands in for a real home.
  const home = mkdtempSync(join(dirname(runRoot), "synthetic-home-"));
  const outside = join(home, ".voicelayer"), linked = join(runRoot, "state-link"), kept = join(runRoot, "state-kept");
  const secretPath = (state: string) => {
    const child = withChildFixtureEnv({ VOICELAYER_STATE_DIR: state }, () => Bun.spawnSync(
      [process.execPath, "--preload", join(import.meta.dir, "setup/preload.ts"), "-e", printSecretPath],
      { cwd: repo, env: process.env, stdout: "pipe", stderr: "pipe" }));
    expect(child.exitCode).toBe(0);
    return child.stdout.toString().trim();
  };
  try {
    mkdirSync(outside);
    symlinkSync(outside, linked);
    for (const state of [outside, linked, `${runRoot}/../${basename(home)}/.voicelayer`]) {
      expect(secretPath(state)).toMatch(/\/\.test-tmp\/\d+-[a-f0-9]{4}\/state\/daemon\.secret$/);
    }
    // A fixture directory inside a run folder is still honoured.
    expect(secretPath(kept)).toBe(join(kept, "daemon.secret"));
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 60_000);

test("only the refused canary connect proves the fence", () => {
  const refusal = (error: string) => `/bin/bash: connect: ${error}\n/bin/bash: /dev/tcp/127.0.0.1/${FENCE_CANARY_PORT}: ${error}\n`;
  const answers = (exitCode: number | null, stderr: string) =>
    engineFenceEnforced((() => ({ exitCode, stderr: Buffer.from(stderr) })) as unknown as typeof Bun.spawnSync, 1);
  expect(answers(1, refusal("Operation not permitted"))).toBe(true);
  expect(answers(1, refusal("Connection refused"))).toBe(false);
  expect(answers(1, "startup: Operation not permitted\n")).toBe(false);
  expect(answers(null, refusal("Operation not permitted"))).toBe(false);
});

test.skipIf(!fenced)("the fence probe runs no inherited BASH_ENV script", () => {
  const script = testTmp("bash-env.sh"), ran = testTmp("bash-env.ran");
  writeFileSync(script, `: > "${ran}"\necho "startup: Operation not permitted" >&2\nexit 1\n`);
  expect(withChildFixtureEnv({ BASH_ENV: script }, () => engineFenceEnforced(Bun.spawnSync, 10_000))).toBe(true);
  expect(existsSync(ran)).toBe(false);
});

test.skipIf(!fenced)("an inherited policy without the port rules is not accepted", () => {
  // This process is fenced, so its children are too. Only the port probe's answer is replaced; every
  // other check of the inherited policy is real. A process gets one policy, so refusing the inherited
  // one ends in the kernel's refusal of a second.
  const install = (stderr: string | null) => {
    const root = mkdtempSync(join(process.env.VOICELAYER_TEST_RUN_ROOT!, "v3-"));
    const code = `
      const real = Bun.spawnSync, stderr = ${JSON.stringify(stderr)};
      if (stderr !== null) Bun.spawnSync = (command, options) => command[0] === "/bin/bash"
        ? { exitCode: 1, stderr: Buffer.from(stderr) } : real(command, options);
      const { installSttSpawnGuard } = await import(${JSON.stringify(join(import.meta.dir, "setup/stt-spawn-guard.ts"))});
      installSttSpawnGuard(${JSON.stringify(root)}, process.env.VOICELAYER_TEST_RUN_ROOT);
      console.log("ACCEPTED");`;
    const child = Bun.spawnSync([process.execPath, "-e", code], { cwd: repo, env: process.env, stdout: "pipe", stderr: "pipe" });
    return { accepted: child.stdout.toString().includes("ACCEPTED"),
      refused: child.stderr.toString().includes("STT guard kernel policy failed") };
  };
  expect(install(null)).toEqual({ accepted: true, refused: false });
  const open = `/bin/bash: connect: Connection refused\n/bin/bash: /dev/tcp/127.0.0.1/${FENCE_CANARY_PORT}: Connection refused\n`;
  for (const stderr of [open, "startup: Operation not permitted\n"]) {
    expect(install(stderr)).toEqual({ accepted: false, refused: true });
  }
}, 60_000);

test("the fence names every fixed loopback port that product TypeScript requests", () => {
  const src = join(import.meta.dir, "..");
  const files = [...sourceFiles(src)]
    .filter(name => name.endsWith(".ts") && !name.includes("__tests__") && !name.endsWith(".test.ts"));
  const ports = new Set<number>([Number(new URL(DEFAULT_POLISH_ENDPOINT).port)]);
  for (const name of files) {
    for (const match of readFileSync(join(src, name), "utf8").matchAll(/https?:\/\/(?:127\.0\.0\.1|localhost):(\d+)/g)) {
      ports.add(Number(match[1]));
    }
  }
  // The voice-review web tool's optional LiteRT server; its tests inject fetchImpl. Not VoiceBar's.
  expect(ports.delete(9379)).toBe(true);
  expect([...ports].sort()).toEqual([...RESIDENT_ENGINE_PORTS]);
  for (const port of ports) expect(ENGINE_FENCE_RULES).toContain(`(deny network-outbound (remote tcp "*:${port}"))`);
});

test.skipIf(!fenced)("the kernel refuses a fenced port to this process and to every kind of child", async () => {
  let served = 0;
  const handler = { fetch: () => { served++; return new Response("REACHED"); } };
  const open = Bun.serve({ ...handler, hostname: "127.0.0.1", port: 0 });
  let canary: ReturnType<typeof Bun.serve> | undefined;
  // Another checkout's run may hold the canary port; its listener serves this check as well.
  try { canary = Bun.serve({ ...handler, hostname: "127.0.0.1", port: FENCE_CANARY_PORT }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error; }
  const get = `const [url] = process.argv.slice(-1);`;
  const clients: Record<string, (port: number) => string[]> = {
    curl: port => ["/usr/bin/curl", "-q", "-s", "--max-time", "5", `http://127.0.0.1:${port}/`],
    "curl via localhost": port => ["/usr/bin/curl", "-q", "-s", "--max-time", "5", `http://localhost:${port}/`],
    "bun fetch": port => [process.execPath, "-e", `${get} console.log(await (await fetch(url)).text());`, `http://127.0.0.1:${port}/`],
    "node:http in a shell": port => ["/bin/sh", "-c", `exec "$0" -e "$1" "$2"`, process.execPath,
      `${get} require("node:http").get(url, r => r.pipe(process.stdout));`, `http://127.0.0.1:${port}/`],
    python: port => ["python3", "-c", "import sys, urllib.request as u; print(u.urlopen(sys.argv[1], timeout=5).read().decode())",
      `http://127.0.0.1:${port}/`],
  };
  const run = async (command: string[]) => {
    const child = Bun.spawn(command, { env: process.env, stdout: "pipe", stderr: "ignore" });
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return { reached: out.includes("REACHED"), ok: code === 0 };
  };
  try {
    // Positive control: every client works against a port that is not fenced.
    expect(await (await fetch(`http://127.0.0.1:${open.port}/`)).text()).toBe("REACHED");
    for (const [name, command] of Object.entries(clients)) {
      expect({ name, ...await run(command(open.port!)) }).toEqual({ name, reached: true, ok: true });
    }
    served = 0;
    await expect(fetch(`http://127.0.0.1:${FENCE_CANARY_PORT}/`)).rejects.toThrow();
    for (const [name, command] of Object.entries(clients)) {
      expect({ name, ...await run(command(FENCE_CANARY_PORT)) }).toEqual({ name, reached: false, ok: false });
    }
    expect(served).toBe(0);
  } finally { await Promise.all([open.stop(true), canary?.stop(true)]); }
}, 60_000);
