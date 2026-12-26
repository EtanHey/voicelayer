import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const read = (name: string) => readFileSync(join(root, name), "utf8");
const orphan = "tests/hook-orphan-daemon.test.ts";

function derive() {
  const git = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: root, env: process.env });
  expect(git.exitCode).toBe(0);
  const tracked = git.stdout.toString().split("\0").filter(Boolean);
  const candidates = new Map<string, string[]>();
  for (const p of tracked) {
    if (/^(scripts|tests|launchd|release-proofs|flow-bar\/Tests\/VoiceBarTests\/Fixtures)\//.test(p))
      candidates.set(basename(p), [...candidates.get(basename(p)) ?? [], p]);
  }
  const queue = [".githooks/pre-push", orphan, ".github/workflows/ci.yml", "package.json",
    "bun.lock", "tsconfig.json", "bunfig.toml", "src/bunfig.toml", "tests/bunfig.toml", "src/__tests__/bunfig.toml"];
  const seen = new Set<string>();
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    // Product imports stop at the daemon entry, booted on every push by run_tests.sh.
    if (file.startsWith("src/") && !file.startsWith("src/__tests__/setup/") && !file.endsWith(".toml")) continue;
    if (!/\.(sh|ts|py|toml|c)$|\/pre-push$/.test(file)) continue;
    // Path tables are policy, never inputs to this independent traversal.
    const code = read(file).replace(/^(?:REACHES_SWIFT|REACHES_ORPHAN) = frozenset\(\{[^]*?^\}\)/gm, "")
      .replace(/^const USAGE = [^]*?;\s*$/gm, "")
      .replace(/^\s*(?:#(?!include)|\/\/|\*).*$/gm, "").replace(/"""[^]*?"""/g, "");
    for (const match of code.matchAll(/[\w.-]+\.(?:py|ts|js|sh|c|wav|json|plist|toml)\b/g)) {
      const name = match[0];
      queue.push(...candidates.get(name) ?? []);
      const local = join(dirname(file), name);
      if (tracked.includes(local)) queue.push(local);
    }
    for (const m of code.matchAll(/\b(?:from|import)\s+([\w.]+)/g)) {
      for (const dir of [dirname(file), "scripts", "tests"]) {
        const path = join(dir, m[1]!.replaceAll(".", "/") + ".py");
        if (tracked.includes(path)) queue.push(path);
      }
    }
    for (const m of code.matchAll(/(?:^|[\s"'])(?:\.\/)?(src\/[\w./-]+\.(?:ts|py))\b/gm)) {
      if (tracked.includes(m[1]!)) queue.push(m[1]!);
    }
    for (const m of code.matchAll(/(?:from\s*|import\()["'](\.[^"']+)["']/g)) {
      const path = join(dirname(file), m[1]!);
      for (const suffix of ["", ".ts", "/index.ts"]) if (tracked.includes(path + suffix)) queue.push(path + suffix);
    }
  }
  return seen;
}

test("hook and orphan fixture dependencies are covered even after helper changes", () => {
  const source = read("scripts/pre_push_parts.py");
  const table = source.split("REACHES_ORPHAN = frozenset({")[1]!.split("})")[0]!;
  const listed = [...table.matchAll(/"([^"]+)"/g)].map(m => m[1]!);
  if (/\bORPHAN,/.test(table)) listed.push(orphan);
  expect(listed.filter(p => !existsSync(join(root, p)))).toEqual([]);
  const required = derive();
  for (const file of ["tests/hook_fixture_registry_cleanup_test.py", "scripts/supervise-test-daemon.py",
    "scripts/pre_push_parts.py", "tests/hook-term-sender.c", "src/__tests__/setup/preload.ts",
    "src/mcp-server-daemon.ts", "flow-bar/Tests/VoiceBarTests/Fixtures/high_noise.wav"]) {
    expect(required.has(file)).toBe(true);
  }
  const missing = (names: string[]) => [...required].filter(path =>
    !names.some(name => name.endsWith("/") ? path.startsWith(name) : name === path));
  expect(missing(listed)).toEqual([]);
  const removed = "tests/hook_fixture_registry.py";
  expect(missing(listed.filter(p => p !== removed))).toEqual([removed]);
});
