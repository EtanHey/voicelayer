import { afterEach, beforeEach, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { testSocket } from "./setup/test-tmp";

const repo = resolve(import.meta.dir, "../..");
let parent: string;
let root: string;
function put(path: string, content: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content, { mode: 0o755 });
}
beforeEach(() => {
  // The preload's own run directory can already exceed the checkout budget.
  parent = realpathSync(mkdtempSync("/tmp/vl-pre-"));
  root = join(parent, "checkout");
  put(".github/workflows/ci.yml", "jobs:\n  test:\n    steps:\n      - uses: oven-sh/setup-bun@v2\n        with:\n          bun-version: '1.4.5'\n  swift:\n    bun-version: '1.5.0'\n");
  put("scripts/run_tests.sh", 'echo "all $*" > ran\n');
  put("scripts/queue-heavy-suite.py", 'import os, sys\nos.execvp(sys.argv[2], sys.argv[2:])\n');
  for (const file of ["pre_push_prerequisites.py", "test-socket.json", "pre_push_swift_scope.py", "pre_push_release_only.py", "release_only_diff.py"]) {
    const source = join(repo, "scripts", file);
    if (existsSync(source)) copyFileSync(source, join(root, "scripts", file));
  }
  put("package.json", JSON.stringify({ dependencies: { "@scope/pkg": "*" }, devDependencies: { compiler: "*" } }));
  put("node_modules/@scope/pkg/package.json", "{}");
  put("node_modules/compiler/package.json", "{}");
  put("bin/java", "#!/bin/sh\necho unexpected > java-called\nexit 1\n");
  put("bin/git", `#!/bin/sh
case "$1" in
  rev-parse) case "$2" in
    --local-env-vars) ;;
    --git-common-dir) echo . ;;
    *) echo abc ;;
  esac ;;
  ls-remote) echo attempt >> attempts; exec sleep 12 ;;
  status) exit 0 ;;
  *) exit 1 ;;
esac
`);
});
afterEach(() => rmSync(parent, { recursive: true, force: true }));

function hook(ref = "refs/tags/v1", old = "0".repeat(40)) {
  const start = performance.now();
  const result = Bun.spawnSync(["bash", join(repo, ".githooks/pre-push"), "origin", "fixture"], {
    cwd: root, env: { ...process.env, PATH: join(root, "bin") + ":" + process.env.PATH },
    stdin: Buffer.from(`HEAD abc ${ref} ${old}\n`), stderr: "pipe", stdout: "pipe",
  });
  const ms = Math.round(performance.now() - start);
  const ran = existsSync(join(root, "ran")) ? readFileSync(join(root, "ran"), "utf8").trim() : "none";
  console.log(`exit=${result.exitCode} runner=${ran} elapsed=${ms}ms`);
  return { code: result.exitCode, err: result.stderr.toString(), ms, ran };
}

test("Bun version gate follows a changed CI pin and refuses a missing test pin", () => {
  put("bin/bun", "#!/bin/sh\necho 1.6.2\n");
  put(".github/workflows/ci.yml", "jobs:\n  test:\n    bun-version: 1.6.7\n");
  expect(hook().code).toBe(0);
  put(".github/workflows/ci.yml", "jobs:\n  test:\n    steps: []\n  swift:\n    bun-version: 1.6.7\n");
  expect(hook().code).toBe(1);
});

for (const version of ["1.5.0", "1.4.5", "1.4.2", "unreadable", ""]) {
  test(`Bun version gate checks the test job before Git or the suite (${version || "empty"})`, () => {
    put("bin/bun", `#!/bin/sh\n[ "$1" = --version ] || exit 2\necho "${version}"\n`);
    put("scripts/guard-no-docslocal.sh", "touch guard-started\n");
    const result = hook();
    const ok = version.startsWith("1.4.");
    expect(result.code).toBe(ok ? 0 : 1);
    expect(result.ran).toBe(ok ? "all" : "none");
    expect(existsSync(join(root, "guard-started"))).toBe(ok);
    if (!ok) {
      expect(result.err).toContain(join(root, "bin/bun"));
      expect(result.err).toContain(version || "unreadable");
      expect(result.err).toContain("1.4.5");
    }
  });
}

for (const [path, missing] of [["node_modules", "node_modules"], ["node_modules/@scope/pkg", "@scope/pkg"], ["node_modules/compiler/package.json", "compiler"]] as const) {
  test(`refuses missing ${path} before queuing`, () => {
    rmSync(join(root, path), { recursive: true });
    const result = hook();
    expect(result.ran).toBe("none");
    expect(result.code).toBe(1);
    expect(result.err).toContain(missing);
    expect(result.err).toContain("bun install");
    expect(result.ms).toBeLessThan(2000);
  });
}

const longest = "ft-timeout.sock";
for (const bytes of [103, 104, 105, 108]) {
  test(`counts UTF-8 bytes at the socket limit (${bytes})`, () => {
    const suffix = "/.test-tmp/99999-ffff/" + longest;
    const deep = join(parent, "א" + "a".repeat(bytes - Buffer.byteLength(parent + "/א" + suffix)));
    renameSync(root, deep);
    root = deep;
    const result = hook();
    const socket = () => testSocket(longest, join(root, ".test-tmp/99999-ffff"));
    expect(result.ran).toBe(bytes === 103 ? "all" : "none");
    expect(result.code).toBe(bytes === 103 ? 0 : 1);
    if (bytes === 103) {
      expect(Buffer.byteLength(socket())).toBe(103);
    } else {
      expect(socket).toThrow("sun_path");
      expect(result.err).toContain(`${bytes} bytes`);
      expect(result.err).toContain(`${bytes - 103} byte${bytes === 104 ? "" : "s"} too long`);
      expect(result.err).toContain("shorter");
      expect(result.ms).toBeLessThan(2000);
    }
  });
}

test("a 20-character worktree name fits under a 33-byte repo path", () => {
  const base = join(parent, "a".repeat(33 - Buffer.byteLength(parent) - 1));
  const deep = join(base, ".worktrees", "w".repeat(20));
  mkdirSync(dirname(deep), { recursive: true });
  renameSync(root, deep);
  root = deep;
  expect(Buffer.byteLength(root)).toBe(65);
  expect(hook().ran).toBe("all");
});

test("private directories cannot bypass the basename limit", () => {
  expect(testSocket(longest, parent)).toBe(join(parent, longest));
  expect(() => testSocket("x" + longest, parent)).toThrow("basename");
});

for (const definition of [null, "{", "{}", '{"maxNameBytes":0}', '{"maxNameBytes":true}', '{"maxNameBytes":1.5}']) {
  test(`invalid test socket definition refuses before queuing (${definition})`, () => {
    if (definition === null) rmSync(join(root, "scripts/test-socket.json"), { force: true });
    else put("scripts/test-socket.json", definition);
    const result = hook();
    expect(result.ran).toBe("none");
    expect(result.code).toBe(1);
    expect(result.err).toContain("test-socket.json");
  });
}

test("reports all missing packages on separate lines", () => {
  rmSync(join(root, "node_modules/@scope"), { recursive: true });
  rmSync(join(root, "node_modules/compiler"), { recursive: true });
  const result = hook();
  expect(result.ran).toBe("none");
  expect(result.err.split("\n").filter(line => line.includes("bun install"))).toHaveLength(2);
});

test("an approved release-only push still skips all suite prerequisites", () => {
  put("scripts/pre_push_release_only.py", "raise SystemExit(0)\n");
  rmSync(join(root, "node_modules"), { recursive: true });
  const result = hook("refs/heads/release");
  expect(result.code).toBe(0);
  expect(result.ran).toBe("none");
});

test("healthy tag runs all suites without probing Java", () => {
  expect(hook().ran).toBe("all");
  expect(existsSync(join(root, "java-called"))).toBe(false);
});

test("older checkout without the helper keeps its runner", () => {
  rmSync(join(root, "scripts/pre_push_prerequisites.py"), { force: true });
  rmSync(join(root, "node_modules"), { recursive: true });
  expect(hook().ran).toBe("all");
});

for (const old of ["0", "1"]) {
  test(`hanging ls-remote runs everything once (old tip starts with ${old})`, () => {
    if (old === "1") put("bun-alone.json", "{}");
    const result = hook("refs/heads/topic", old.repeat(40));
    expect(result.ran).toBe("all");
    expect(result.ms).toBeLessThan(9000);
    expect(result.err).toContain("timed out");
    expect(readFileSync(join(root, "attempts"), "utf8")).toBe("attempt\n");
  }, 35000);
}
