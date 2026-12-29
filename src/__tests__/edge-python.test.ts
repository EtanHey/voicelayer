import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TEST_TMP } from "./setup/test-tmp";
import { checkEdgeTTSHealth, getPython3Path, resetHealthCache, resolvePython3Path, synthesizeWithRetry } from "../tts-health";

let home: string, first: string, venv: string, brew: string;
const env = { HOME: process.env.HOME, PATH: process.env.PATH };

function python(path: string, probe: string, synth = "exit 1") {
  writeFileSync(path, `#!/bin/sh
if [ "$1" = "-c" ]; then
  echo "$0" >> "$HOME/probes"
  ${probe}
else
  ${synth}
fi
`, { mode: 0o700 });
}

beforeEach(() => {
  home = mkdtempSync(join(TEST_TMP, "edge-"));
  process.env.HOME = process.env.PATH = home;
  first = join(home, "python3");
  const bin = join(home, ".voicelayer/venv/bin");
  mkdirSync(bin, { recursive: true });
  venv = join(bin, "python3");
  brew = join(home, "python3.14");
  resetHealthCache({ home, bins: [home], frameworks: home, timeout: 1500 });
});
afterEach(() => {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetHealthCache();
});

test("skips broken PATH and prefers app venv to versioned Python", async () => {
  python(first, "exit 42");
  python(venv, "echo 7.3.1");
  python(brew, "echo 7.4");
  expect(await resolvePython3Path()).toBe(venv);
  expect(getPython3Path()).toBe(venv);
});

test("one probe for concurrent requests on a working PATH", async () => {
  python(first, "echo 7.3.1");
  expect(await Promise.all([resolvePython3Path(), resolvePython3Path()])).toEqual([first, first]);
  expect(await checkEdgeTTSHealth()).toBe(true);
  expect(readFileSync(join(home, "probes"), "utf8")).toBe(first + "\n");
});

test("no eligible Python returns a fix without running synthesis", async () => {
  python(first, "exit 42");
  python(venv, "exit 42");
  const result = await synthesizeWithRetry("test", "voice", "+0%", join(home, "a.mp3"), "words");
  expect(result.error).toContain("not importable");
  expect(result.error).toContain("pip install --upgrade 'edge-tts>=7.3.1'");
  expect(result.attempts).toBe(0);
  expect(await checkEdgeTTSHealth()).toBe(false);
});

test("hung probe yields to the event loop and falls through to versioned Python", async () => {
  resetHealthCache({ home, bins: [home], frameworks: home, timeout: 600 });
  python(first, "exec /bin/sleep 10");
  python(brew, "echo 7.3.1");
  let tick = false;
  setTimeout(() => { tick = true; }, 20);
  expect(await resolvePython3Path()).toBe(brew);
  expect(tick).toBe(true);
}, 2000);

test("failed synthesis refreshes the choice before retry and returns word timings", async () => {
  python(first, "echo 7.3.1");
  expect(await resolvePython3Path()).toBe(first);
  python(first, "exit 42");
  python(venv, "echo 7.3.1", `echo '{"text":"test","offset":10000,"duration":20000}' > "$HOME/a.meta.ndjson"`);
  const result = await synthesizeWithRetry("test", "voice", "+0%", join(home, "a.mp3"), "words");
  expect(result.wordBoundaries).toEqual([{ text: "test", offset_ms: 1, duration_ms: 2 }]);
  expect(result.attempts).toBe(2);
  expect(getPython3Path()).toBe(venv);
});

test("forceFresh and cache expiry both recheck package availability", async () => {
  const clock = Date.now;
  let now = clock();
  try {
    Date.now = () => now;
    python(first, "echo 7.3.1");
    expect(await checkEdgeTTSHealth()).toBe(true);
    python(first, "exit 42");
    expect(await checkEdgeTTSHealth()).toBe(true);
    expect(await checkEdgeTTSHealth(true)).toBe(false);
    python(first, "echo 7.4");
    now += 60_000;
    expect(await checkEdgeTTSHealth()).toBe(true);
  } finally {
    Date.now = clock;
  }
});

test("framework fallback works without python3 in PATH", async () => {
  const bin = join(home, "3.15/bin");
  mkdirSync(bin, { recursive: true });
  python(join(bin, "python3"), "echo 7.4");
  expect(await resolvePython3Path()).toBe(join(bin, "python3"));
});

test("cancelling a waiting chunk leaves the shared probe available", async () => {
  python(first, "echo 7.3.1");
  const controller = new AbortController();
  const pending = synthesizeWithRetry("test", "voice", "+0%", join(home, "a.mp3"), "words", 1, controller.signal);
  controller.abort();
  await expect(pending).rejects.toHaveProperty("name", "AbortError");
  expect(await resolvePython3Path()).toBe(first);
  expect(readFileSync(join(home, "probes"), "utf8")).toBe(first + "\n");
});

const speak = () => synthesizeWithRetry("test", "voice", "+0%", join(home, "a.mp3"), "words", 0);

test("B1 a stale good choice starts synthesis before a slow refresh finishes", async () => {
  const clock = Date.now;
  python(first, "echo 7.3.1");
  expect(await resolvePython3Path()).toBe(first);
  python(first, '/bin/sleep 0.6; echo done > "$HOME/finished"; echo 7.3.1', 'test ! -f "$HOME/finished"');
  Date.now = () => clock() + 61000;
  try {
    const refresh = resolvePython3Path(true);
    const result = await speak();
    await refresh;
    expect(result.success).toBe(true);
  } finally { Date.now = clock; }
});

test("B2 cold timeout still starts synthesis and does not cache a negative", async () => {
  resetHealthCache({ home, bins: [home], frameworks: home, timeout: 300 });
  python(first, "exec /bin/sleep 10", "exit 0");
  const result = await speak();
  expect(result.attempts).toBe(1);
  expect(result.success).toBe(true);
  expect(getPython3Path()).toBe(first);
});

test("B2 timeouts preserve a known good venv", async () => {
  resetHealthCache({ home, bins: [home], frameworks: home, timeout: 1500 });
  python(venv, "echo 7.3.1");
  expect(await resolvePython3Path()).toBe(venv);
  python(venv, "exec /bin/sleep 10", "exit 0");
  expect(await resolvePython3Path(true)).toBe(venv);
  expect((await speak()).success).toBe(true);
});

test("prefers compatible venv but retains an older working PATH as fallback", async () => {
  python(first, "echo 7.2.7", "exit 0");
  python(venv, "echo 7.3.1");
  expect(await resolvePython3Path()).toBe(venv);
  python(venv, "exit 42");
  expect(await resolvePython3Path(true)).toBe(first);
  expect((await speak()).success).toBe(true);
});

test("exhausted synthesis names install only after confirmed import loss", async () => {
  python(first, "echo 7.3.1");
  await resolvePython3Path();
  python(first, "exit 42");
  const result = await speak();
  expect(result.attempts).toBe(1);
  expect(result.error).toContain("pip install");
  expect(result.error).toContain("exit code 1");
  python(first, "echo 7.3.1", "exit 0");
  expect((await speak()).success).toBe(true);
});

test("exhausted synthesis names the newly discovered interpreter", async () => {
  python(first, "echo 7.3.1");
  await resolvePython3Path();
  python(first, "exit 42");
  python(venv, "echo 7.3.1");
  const result = await speak();
  expect(result.error).toContain("Switched to " + venv);
  expect(result.error).not.toContain("pip install");
});

test("inconclusive probes are retried without recommending installation", async () => {
  python(first, "exit 2");
  const result = await speak();
  expect(result.attempts).toBe(1);
  expect(result.error).not.toContain("pip install");
  expect(result.error).toContain("Could not verify");
  expect(getPython3Path()).toBeNull();
  python(first, "echo 7.3.1");
  expect(await resolvePython3Path()).toBe(first);
});

test("default isolated lookup ignores HOME venv even when executable", async () => {
  python(venv, "echo 7.3.1");
  resetHealthCache();
  expect(await resolvePython3Path()).toBeNull();
});
