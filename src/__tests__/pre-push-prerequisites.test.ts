import { afterEach, beforeEach, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "../..");
let parent: string;
let root: string;
function put(path: string, content: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content, { mode: 0o755 });
}
beforeEach(() => {
  // The preload's own run directory can already exceed the checkout budget.
  parent = realpathSync(mkdtempSync("/tmp/vl-preflight-"));
  root = join(parent, "checkout");
  put("scripts/run_tests.sh", 'echo "all $*" > ran\n');
  put("scripts/queue-heavy-suite.py", 'import os, sys\nos.execvp(sys.argv[2], sys.argv[2:])\n');
  for (const file of ["pre_push_prerequisites.py", "pre_push_swift_scope.py", "pre_push_release_only.py", "release_only_diff.py"]) {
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

for (const bytes of [104, 105]) {
  test(`counts UTF-8 bytes at the socket limit (${bytes})`, () => {
    const suffix = "/.test-tmp/99999-ffff/v.sock";
    const deep = join(parent, "é" + "a".repeat(bytes - Buffer.byteLength(parent + "/é" + suffix)));
    renameSync(root, deep);
    root = deep;
    const result = hook();
    expect(result.ran).toBe(bytes === 104 ? "all" : "none");
    expect(result.code).toBe(bytes === 104 ? 0 : 1);
    if (bytes === 105) {
      expect(result.err).toContain("105 bytes");
      expect(result.err).toContain("shorter");
      expect(result.ms).toBeLessThan(2000);
    }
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
