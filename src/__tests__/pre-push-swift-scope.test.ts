import { bundleFixtureRoot } from "./setup/bundle-fixtures";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "fs";
import { dirname, join, relative, resolve } from "path";

// The pre-push hook skips the Swift suite for a push that cannot reach it
// (scripts/pre_push_swift_scope.py). Two things are proven here: the list of files the rule knows is
// still the list of files the Swift tests use, and the REAL hook, through a real `git push`, runs
// everything for every doubt.

const repoRoot = resolve(new URL("../..", import.meta.url).pathname);
const SUBPROCESS_TEST_TIMEOUT_MS = 60_000;
const read = (path: string) => readFileSync(join(repoRoot, path), "utf8");
const tracked = Bun.spawnSync(["git", "-C", repoRoot, "ls-files", "-z"], { env: process.env }).stdout.toString().split("\0").filter(Boolean);

/** `swift` or `other` for each path, from the rule itself. */
const answered = new Map<string, string>();
function classify(paths: string[]): Record<string, string> {
  const ask = [...new Set(paths)].filter((path) => !answered.has(path));
  if (ask.length) askRule(ask).forEach((answer, i) => answered.set(ask[i]!, answer));
  return Object.fromEntries(paths.map((path) => [path, answered.get(path)!]));
}
function askRule(paths: string[]): string[] {
  const r = Bun.spawnSync(["python3", "-B", join(repoRoot, "scripts/pre_push_swift_scope.py"), "--classify-paths"], {
    stdin: new TextEncoder().encode(paths.join("\n")), stdout: "pipe", stderr: "pipe", env: process.env,
  });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  const answers = r.stdout.toString().trim().split("\n");
  if (answers.length !== paths.length) throw new Error("one answer per path expected");
  return answers;
}

// ---- which repository files do the Swift tests use? ------------------------------------------

/** Names a Swift test mentions without reading the file. `reads` lists what it uses instead. */
const REVIEWED: Record<string, { why: string; reads?: string[] }> = {
  "CloneEngineControllerTests.swift src": { why: "hands the src folder to Fixtures/clone-engine-fake.py, which runs tts_daemon.py from it", reads: ["src/tts_daemon.py"] },
  "SpeakableSymbolsTests.swift src/input.ts": { why: "sample text to speak" },
  "VoiceBarDaemonControllerTests.swift src/mcp-server-daemon.ts": { why: "injected fileExists, no real file" },
  "VoiceBarDaemonLauncherTests.swift src/mcp-server-daemon.ts": { why: "injected fileExists, no real file" },
  "VoiceBarSnapshotTests.swift scripts/voicebar-snapshots.sh": { why: "named in a skip message" },
};

type Mention = { file: string; name: string };

/** Every repository path outside `always` that this code names, by its top-level folder or file. */
function mentions(file: string, text: string, tops: string[]): Mention[] {
  const code = text.replace(/^\s*(\/\/|#(?!")).*$/gm, "").replace(/\s\/\/ .*$/gm, "");
  const found = new Set<string>();
  for (const top of tops) {
    const name = top.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    for (const m of code.matchAll(new RegExp(`(?<![\\w.-])${name}/[\\w./@+-]*`, "g"))) found.add(m[0]);
    // A bare "folder" component, joined with the components chained onto it.
    for (const m of code.matchAll(new RegExp(`"(?:\\.\\./)*${name}"((?:[^"\\n]{0,40}\\n?\\s*\\.appendingPathComponent\\(\\s*"[^"\\\\]+")*)`, "g"))) {
      found.add([top, ...[...m[1]!.matchAll(/"([^"]+)"/g)].map((part) => part[1]!)].join("/"));
    }
  }
  return [...found].map((name) => ({ file: file.split("/").pop()!, name }));
}

const isFolder = (path: string) => existsSync(join(repoRoot, path)) && statSync(join(repoRoot, path)).isDirectory();
const isFile = (path: string) => existsSync(join(repoRoot, path)) && statSync(join(repoRoot, path)).isFile();
/** The file an import or a mention without extension means, as a repository path. */
const resolveFile = (path: string) => [path, `${path}.ts`, `${path}.tsx`, `${path}.json`, `${path}/index.ts`].find(isFile);

/** The file plus everything it imports from this repository. */
function withImports(entry: string, seen = new Set<string>()): Set<string> {
  if (seen.has(entry)) return seen;
  seen.add(entry);
  const text = read(entry);
  if (/\.tsx?$/.test(entry)) {
    for (const { path } of new Bun.Transpiler({ loader: entry.endsWith("x") ? "tsx" : "ts" }).scanImports(text)) {
      if (!path.startsWith(".")) continue;
      const target = resolveFile(relative(repoRoot, resolve(repoRoot, dirname(entry), path)));
      if (!target) throw new Error(`${entry} imports ${path}, which was not found`);
      withImports(target, seen);
    }
  } else if (entry.endsWith(".py")) {
    for (const m of text.matchAll(/^\s*(?:from|import)\s+(\w+)/gm)) {
      const target = join(dirname(entry), `${m[1]}.py`);
      if (isFile(target)) withImports(target, seen);
    }
  }
  return seen;
}

const topLevel = () => {
  const tops = [...new Set(tracked.map((path) => (path.includes("/") ? path.split("/")[0]! : path)))];
  const probe = classify(tops.map((top) => (tracked.includes(top) ? top : `${top}/any-new-file`)));
  return Object.entries(probe).filter(([, answer]) => answer === "other").map(([path]) => path.replace("/any-new-file", ""));
};

/** Problems in one test file: a name that is neither known to the rule nor reviewed. */
function unknownMentions(file: string, text: string): string[] {
  const problems: string[] = [];
  for (const { file: base, name } of mentions(file, text, topLevel())) {
    const reviewed = REVIEWED[`${base} ${name}`];
    const target = resolveFile(name);
    const reads = reviewed ? reviewed.reads ?? [] : target ? [target] : [isFolder(name) && !name.endsWith("/") ? `${name}/` : name];
    const used = reads.flatMap((path) => (isFile(path) ? [...withImports(path)] : [path]));
    const answers = used.length ? classify(used) : {};
    for (const path of used) if (answers[path] !== "swift") problems.push(`${base} names ${name}: ${path} is not in REACHES_SWIFT`);
  }
  return problems;
}

describe("the rule knows every repository file the Swift tests use", () => {
  const isTestSource = (path: string) => path.startsWith("flow-bar/Tests/") && /\.(swift|py|c|h|m|ts|js|mjs|sh)$/.test(path);
  const testCode = tracked.filter(isTestSource);

  test("script fixtures can introduce new repository dependencies", () => {
    for (const ext of ["ts", "js", "mjs", "sh"]) {
      const file = `flow-bar/Tests/Fixtures/read.${ext}`;
      expect(isTestSource(file)).toBe(true);
      expect(unknownMentions(file, '"../../src/stt.ts"')).not.toEqual([]);
    }
  });

  test("every name in the Swift test sources is known to the rule or reviewed here", () => {
    expect(testCode.length).toBeGreaterThan(300);
    expect(testCode.flatMap((file) => unknownMentions(file, read(file)))).toEqual([]);
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("a new Swift test that reads another file is found, however it builds the path", () => {
    const file = "flow-bar/Tests/VoiceBarUITests/NewTests.swift";
    for (const line of [
      'root.appendingPathComponent("docs/streaming-contract.md")',
      'root.appendingPathComponent("docs").appendingPathComponent("streaming-contract.md")',
      'root\n            .appendingPathComponent("docs")\n            .appendingPathComponent("streaming-contract.md")',
      'let docs = root.appendingPathComponent("docs")',
      'URL(fileURLWithPath: "../../../../docs/streaming-contract.md", relativeTo: here)',
      'root.appendingPathComponent("docs/\\(name).md")',
      `process.arguments = ["bun", "-e", "import {x} from './src/stt'"]`,
      'root.appendingPathComponent("README.md")',
    ]) expect(unknownMentions(file, line), line).not.toEqual([]);
    expect(unknownMentions(file, 'root.appendingPathComponent("docs/control-availability/model-table.json")')).toEqual([]);
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("every reviewed name is still there", () => {
    const names = new Set(testCode.flatMap((file) => mentions(file, read(file), topLevel())).map((m) => `${m.file} ${m.name}`));
    expect(Object.keys(REVIEWED).filter((name) => !names.has(name))).toEqual([]);
  });

  test("every file in REACHES_SWIFT exists, so a renamed one cannot stay behind", () => {
    const source = read("scripts/pre_push_swift_scope.py");
    const list = [...source.slice(source.indexOf("REACHES_SWIFT = "), source.indexOf("REGULAR_MODES")).matchAll(/^ {4}"([^"]+)",$/gm)].map((m) => m[1]!);
    expect(list.length).toBeGreaterThan(30);
    expect(list.filter((path) => !(path.endsWith("/") ? isFolder(path) : isFile(path)))).toEqual([]);
  });

  test("every script the hook starts, directly or through another script, runs the Swift suite when it changes", () => {
    const seen = new Set<string>();
    const queue = [".githooks/pre-push"];
    while (queue.length) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      if (file.endsWith(".ts")) continue; // the release gate decides release-only pushes, not Swift
      const code = read(file).replace(/^\s*#.*$/gm, "");
      for (const m of code.matchAll(/scripts\/[\w./-]+\.(?:sh|py|ts)/g)) if (isFile(m[0])) queue.push(m[0]);
      if (file.endsWith(".py")) queue.push(...withImports(file));
    }
    expect(seen.size).toBeGreaterThan(8);
    const answers = classify([...seen]);
    expect([...seen].filter((file) => answers[file] !== "swift")).toEqual([]);
  });

  test("areas that always run Swift, and unknown ones", () => {
    for (const [path, answer] of Object.entries(classify([
      "flow-bar/Sources/VoiceBarUI/New.swift", "formal/new/check.sh", "launchd/x.plist", ".githooks/pre-push", "package.json",
      "bun.lock", "bunfig.toml", "tsconfig.json", "brand-new-area/file.ts", "srcs/a.ts", "tests/fixtures/e2e-2.4/new.json",
    ]))) expect(answer, path).toBe("swift");
    for (const [path, answer] of Object.entries(classify(["src/stt.ts", "docs/README.md", "scripts/bench-dictation-m1.ts", "CLAUDE.details.md", ".github/workflows/ci.yml"]))) {
      expect(answer, path).toBe("other");
    }
  });
});

// ---- the real hook, through a real push ------------------------------------------------------

let root: string, work: string, origin: string, record: string;
beforeEach(() => {
  root = mkdtempSync(join(bundleFixtureRoot(), "swsc-"));
  work = join(root, "w");
  origin = join(root, "o.git");
  record = join(root, "suite-args");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const fixtureEnv = (): Record<string, string> => {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("GIT_")) clean[k] = v;
  return {
    ...clean, HOME: root, SUITE_RECORD: record, GIT_CEILING_DIRECTORIES: bundleFixtureRoot(),
    // Set while the real push hook runs this suite. The fixtures are not that push.
    VOICELAYER_PUSH_RANGE: "",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
  };
};
function git(...args: string[]) {
  const r = Bun.spawnSync(["git", "-C", work, "-c", "commit.gpgsign=false", "-c", "tag.gpgSign=false", ...args], { stdout: "pipe", stderr: "pipe", env: { ...process.env, ...fixtureEnv() } });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
}
function put(path: string, text = "x\n") {
  mkdirSync(dirname(join(work, path)), { recursive: true });
  writeFileSync(join(work, path), text);
}
function commit(message = "change") {
  git("add", "-A");
  git("commit", "-q", "-m", message);
  return git("rev-parse", "HEAD");
}
/** Push, and say which suites the hook started: "all", "bun" (Swift skipped) or "none". */
function push(...refspecs: string[]) {
  rmSync(record, { force: true });
  const r = Bun.spawnSync(["git", "-C", work, "push", "origin", ...refspecs], { stdout: "pipe", stderr: "pipe", env: { ...process.env, ...fixtureEnv() } });
  const args = existsSync(record) ? readFileSync(record, "utf8").trim() : undefined;
  return { code: r.exitCode, err: r.stderr.toString() + r.stdout.toString(), ran: args === undefined ? "none" : args === "" ? "all" : args === "--without-swift" ? "bun" : args };
}
/** main with the real hook and helpers, a stub suite that records its arguments, and a branch `feat`. */
function repo() {
  mkdirSync(work, { recursive: true });
  for (const args of [["init", "-q", "--bare", origin], ["init", "-q", "-b", "main", work]]) Bun.spawnSync(["git", ...args], { env: { ...process.env, ...fixtureEnv() } });
  for (const file of [".github/workflows/ci.yml", ".githooks/pre-push", "scripts/guard-no-docslocal.sh", "scripts/queue-heavy-suite.py", "scripts/release_only_diff.py", "scripts/pre_push_release_only.py", "scripts/pre_push_swift_scope.py"]) {
    mkdirSync(dirname(join(work, file)), { recursive: true });
    copyFileSync(join(repoRoot, file), join(work, file));
  }
  chmodSync(join(work, ".githooks/pre-push"), 0o755);
  put("scripts/run_tests.sh", 'printf "%s\\n" "$*" > "$SUITE_RECORD"\nprintf "%s" "$VOICELAYER_SWIFT_GROUPS" > "$SUITE_RECORD.groups"\nexit "${SUITE_STATUS:-0}"\n');
  put("src/stt.ts", "export {};\n");
  put("src/old.ts", "export const old = 'a file with enough text to be seen as renamed';\n");
  put("src/tool.sh", "true\n");
  put("src/paths.ts", "export {};\n");
  put("flow-bar/Sources/A.swift", "// a\n");
  commit("base");
  git("remote", "add", "origin", origin);
  git("push", "-q", "origin", "main"); // before the hook is installed
  git("config", "core.hooksPath", ".githooks");
  git("checkout", "-q", "-b", "feat");
}

describe("the real hook skips Swift only when nothing can reach it", () => {
  test("untracked note beside a README change still skips Swift", () => {
    repo();
    put("README.md");
    commit();
    put("note.md");
    expect(push("feat").ran).toBe("bun");
  }, SUBPROCESS_TEST_TIMEOUT_MS);
  test("added and modified files elsewhere: Bun runs, Swift is skipped, one line says why", () => {
    repo();
    put("src/stt.ts", "export const a = 1;\n");
    put("src/__tests__/new.test.ts");
    put("docs/new.md");
    commit();
    const r = push("feat");
    expect({ code: r.code, ran: r.ran }).toEqual({ code: 0, ran: "bun" });
    const lines = r.err.split("\n").filter((line) => line.includes("SWIFT SUITE SKIPPED"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("refs/heads/feat: 3 changed file(s) since main");
    expect(lines[0]).toContain("Bun runs, and GitHub runs Swift before the merge");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("a red suite still refuses the push when Swift is skipped", () => {
    repo();
    put("src/stt.ts", "export const a = 1;\n");
    put("src/__tests__/red.test.ts");
    commit();
    process.env.SUITE_STATUS = "1";
    try {
      const r = push("feat");
      expect({ code: r.code, ran: r.ran }).toEqual({ code: 1, ran: "bun" });
      expect(r.err).toContain("PUSH BLOCKED");
      expect(git("ls-remote", "origin", "refs/heads/feat")).toBe("");
    } finally { delete process.env.SUITE_STATUS; }
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  // Each row is one way back to "run everything"; `why` pins the rule that sent it there.
  const everything: [string, string, () => string[]][] = [
    ["an untracked Swift source beside a README change", "untracked", () => {
      put("README.md"); commit(); put("flow-bar/Sources/New.swift", "// new\n"); return ["feat"];
    }],
    ["a Swift source", "flow-bar/Sources/A.swift is in an area that can reach Swift", () => { put("flow-bar/Sources/A.swift", "// b\n"); commit(); return ["feat"]; }],
    ["a file a Swift test runs", "src/paths.ts is read by the Swift tests", () => { put("src/paths.ts", "export const p = 1;\n"); commit(); return ["feat"]; }],
    ["an unknown area", "new-area/x.txt is in an area that can reach Swift", () => { put("new-area/x.txt"); commit(); return ["feat"]; }],
    ["a deleted file", "src/old.ts is 'D'", () => { git("rm", "-q", "src/old.ts"); commit(); return ["feat"]; }],
    ["a renamed file", "is 'D'", () => { git("mv", "src/old.ts", "src/new.ts"); commit(); return ["feat"]; }],
    ["a changed file mode", "src/tool.sh changed git mode 100644 -> 100755", () => { chmodSync(join(work, "src/tool.sh"), 0o755); commit(); return ["feat"]; }],
    ["a symlink", "changed git mode 000000 -> 120000", () => { symlinkSync("stt.ts", join(work, "src/link.ts")); commit(); return ["feat"]; }],
    ["no change", "no change against main", () => ["feat"]],
    ["a tag beside the branch", "only branch pushes can skip Swift", () => { put("src/stt.ts"); commit(); git("tag", "scratch"); return ["feat", "scratch"]; }],
    ["a deleted ref beside the branch", "a ref deletion", () => {
      git("--git-dir", origin, "update-ref", "refs/heads/gone", git("rev-parse", "main"));
      put("src/stt.ts"); commit(); return ["feat", ":gone"];
    }],
    ["a commit that is not HEAD", "not the checked-out HEAD", () => {
      git("checkout", "-q", "-b", "swift"); put("flow-bar/Sources/A.swift", "// b\n"); commit();
      git("checkout", "-q", "feat"); put("src/stt.ts"); commit(); return ["swift"]; // HEAD alone could skip Swift
    }],
    ["a dirty tracked file", "tracked files are modified", () => { put("src/stt.ts"); commit(); put("flow-bar/Sources/A.swift", "// unsaved\n"); return ["feat"]; }],
    ["a destination without main", "cannot establish the destination's current main", () => {
      git("--git-dir", origin, "branch", "-m", "main", "other"); put("src/stt.ts"); commit(); return ["feat"];
    }],
    ["a destination main this checkout has not fetched", "is not in this checkout", () => {
      const other = join(root, "other");
      git("clone", "-q", "-b", "main", origin, other);
      writeFileSync(join(other, "src/stt.ts"), "theirs\n");
      git("-C", other, "commit", "-qam", "main moved"); git("-C", other, "push", "-q", "origin", "main");
      put("src/stt.ts"); commit(); return ["feat"];
    }],
  ];
  for (const [name, why, change] of everything) {
    test(`runs everything: ${name}`, () => {
      repo();
      const r = push(...change());
      expect({ code: r.code, ran: r.ran }).toEqual({ code: 0, ran: "all" });
      // The Swift rule's own line: the release-only check before it uses some of the same words.
      expect(r.err.split("\n").find((line) => line.includes("Swift suite RUNS: ")) ?? "").toContain(why);
      if (name === "a tag beside the branch") expect(readFileSync(record + ".groups", "utf8")).toBe("0");
    }, SUBPROCESS_TEST_TIMEOUT_MS);
  }

  test("a branch that touched Swift once runs it on every later push", () => {
    repo();
    put("flow-bar/Sources/A.swift", "// b\n");
    commit("swift");
    expect(push("feat").ran).toBe("all");
    put("src/stt.ts", "export const later = 1;\n");
    commit("not swift");
    expect(push("feat").ran).toBe("all");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("a checkout without the rule script, and a hook started by hand, run everything", () => {
    repo();
    put("src/stt.ts", "export const a = 1;\n");
    commit();
    const byHand = Bun.spawnSync(["bash", ".githooks/pre-push"], { cwd: work, stdin: new TextEncoder().encode(""), stdout: "pipe", stderr: "pipe", env: { ...process.env, ...fixtureEnv() } });
    expect(byHand.stderr.toString()).toContain("Swift suite RUNS: git sent no readable refs");
    expect(readFileSync(record, "utf8")).toBe("\n");
    git("rm", "-q", "--cached", "scripts/pre_push_swift_scope.py");
    rmSync(join(work, "scripts/pre_push_swift_scope.py"));
    commit("an older checkout");
    expect(push("feat").ran).toBe("all");
  }, SUBPROCESS_TEST_TIMEOUT_MS);
});

describe("run_tests.sh --without-swift leaves out Swift and nothing else", () => {
  /** The real runner with stand-in tools that note their calls. */
  function runner(args: string[], fail: "swift" | "bun" | "" = "") {
    for (const file of ["scripts/run_tests.sh", "scripts/swift_groups.py", "scripts/supervise-test-daemon.py", "scripts/apply-voicebar-f5-hidutil.sh", "launchd/com.voicelayer.f5-to-f18-hidutil.plist"]) {
      mkdirSync(dirname(join(work, file)), { recursive: true });
      copyFileSync(join(repoRoot, file), join(work, file));
    }
    for (const wav of ["zero_rms", "clean_speech", "high_noise"]) put(`flow-bar/Tests/VoiceBarTests/Fixtures/${wav}.wav`);
    const bin = join(root, "bin"), calls = join(root, "calls");
    mkdirSync(bin, { recursive: true });
    const tool = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/bash\n${body}`, { mode: 0o755 });
    tool("swift", `echo "swift $1" >> "${calls}"
if [[ "$*" == *--show-bin-path* ]]; then
  mkdir -p "${bin}/VoiceBarPackageTests.xctest"
  echo "${bin}"
elif [[ "$1" == test ]]; then
  echo VoiceBarUITests.NotchSurfaceHostedFlowTests/testA
  echo VoiceBarUITests.SettingsPolishS5Tests/testB
  echo VoiceBarUITests.NotchHistoryCategoriesTests/testD
  echo VoiceBarTests.NewTests/testC
fi`);
    tool("xcrun", `echo "Test Case '-[$(echo "$3" | tr / ' ')]' passed (0.001 seconds)"
if [[ "$3" == */testC && "${fail}" == swift ]]; then exit 1; fi`);
    tool("bun", `if [ "$1" = run ]; then exec python3 -c 'import os, socket, time\nfolder, name = os.path.split(os.environ["VOICELAYER_MCP_SOCKET_PATH"]); os.chdir(folder)\ns = socket.socket(socket.AF_UNIX); s.bind(name); s.listen(); time.sleep(60)'; fi\necho "bun $*" >> "${calls}"\n[ "${fail}" = bun ] && exit 1\nexit 0\n`);
    tool("plutil", "exit 0\n");
    const r = Bun.spawnSync(["bash", join(work, "scripts/run_tests.sh"), ...args], {
      stdout: "pipe", stderr: "pipe", env: { ...process.env, ...fixtureEnv(), VOICELAYER_SWIFT_GROUPS: "1", PATH: `${bin}:${process.env.PATH}`, TMPDIR: `${root}/` },
    });
    return { code: r.exitCode, out: r.stdout.toString(), calls: readFileSync(calls, "utf8").trim().split("\n") };
  }
  const bunTest = "bun test ./src ./tests ./site ./formal";

  test("without the argument: Swift build, Swift tests, then Bun", () => {
    const r = runner([]);
    expect(r.calls).toEqual(["swift build", "swift test", "swift build", bunTest]);
    expect(r.out).toContain("Swift XCTest summary (4 listed)");
    expect(r.code, r.out).toBe(0);
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("with it: the same Bun command and checks, and the skip is written down", () => {
    const r = runner(["--without-swift"]);
    expect(r.calls).toEqual([bunTest]);
    for (const line of ["[skip] swift build and swift test", "[pass] bun MCP daemon boot", "[pass] hidutil F5 relay plist", "[pass] bun test"]) expect(r.out).toContain(line);
    expect(r.code, r.out).toBe(0);
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("a red Swift or Bun suite is red", () => {
    const failed = runner([], "swift");
    expect(failed.code).toBe(1);
    expect(failed.calls.at(-1)).toBe(bunTest);
    expect(runner([], "bun").code).toBe(1);
    expect(runner(["--without-swift"], "bun").code).toBe(1);
  }, SUBPROCESS_TEST_TIMEOUT_MS);
});
