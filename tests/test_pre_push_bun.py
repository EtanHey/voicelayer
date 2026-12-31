"""Exercise the hook and its Bun stage in disposable repos.

--before REV compares a hook with the inline Bun stage, before scripts/pre_push_bun.py
was added (for example 53b053e9b). The old fixture omits that helper.
"""
import os
import json
import shutil
import time
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
BEFORE = sys.argv.pop(sys.argv.index("--before") + 1) if "--before" in sys.argv else None
if BEFORE:
    sys.argv.remove("--before")
    if subprocess.check_output(["git", "ls-tree", "--", BEFORE, "scripts/pre_push_bun.py"], cwd=ROOT):
        raise SystemExit(f"--before {BEFORE} contains scripts/pre_push_bun.py; use an earlier revision such as 53b053e9b")

TEST = """import {test, expect} from 'bun:test';
import {appendFileSync, existsSync} from 'node:fs';
import './helper';
const marker = '.git/' + import.meta.file;
const first = !existsSync(marker);
appendFileSync(marker, 'run\\n');
test('sample', () => { expect(first).toBe(false); });
"""


class Hook(unittest.TestCase):
    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.root, env=self.env, text=True).strip()

    def setup_repo(self, body=TEST, count=1, change="notes", start=True, broken=False, prerequisites=False):
        # Darwin's default temp root can exceed the socket budget even with no prefix.
        folder = tempfile.TemporaryDirectory(dir="/tmp" if prerequisites else None)
        self.addCleanup(folder.cleanup)
        self.root = root = Path(folder.name)
        self.env = dict(os.environ, HOME=str(root / ".git/home"), VOICELAYER_TEST_REQUIRE_SPEECH="0")
        self.git("init", "-q", "-b", "main")
        self.git("remote", "add", "origin", ".")
        self.record = root / ".git/bun-alone.json"
        bin_dir = root / ".git/bin"
        bin_dir.mkdir()
        shim = bin_dir / "bun"
        shim.write_text("""#!/usr/bin/env python3
import os, sys, json, hashlib
if sys.argv[1] == 'test':
    settings = hashlib.sha256(json.dumps({k:v for k,v in os.environ.items() if k not in ('_', 'SHLVL')}, sort_keys=True).encode()).hexdigest()
    with open('.git/settings', 'a') as out:
        print(json.dumps([settings, sys.argv[2:]]), file=out)
os.execv(BUN, [BUN, *sys.argv[1:]])
""".replace("BUN", repr(shutil.which("bun"))))
        shim.chmod(0o755)
        self.env["PATH"] = str(bin_dir) + os.pathsep + self.env["PATH"]
        self.git("config", "user.name", "Fixture")
        self.git("config", "user.email", "fixture@example.invalid")
        for directory in ["scripts", "src", "site", "formal", "tests"]:
            (root / directory).mkdir()
        (root / ".gitignore").write_text("node_modules/\n")
        (root / "node_modules").symlink_to(ROOT / "node_modules", target_is_directory=True)

        def source(path):
            if self.old:
                return subprocess.check_output(["git", "show", f"{BEFORE}:{path}"], cwd=ROOT, text=True)
            return (ROOT / path).read_text()

        (root / "hook").write_text(source(".githooks/pre-push"))
        (root / ".github/workflows").mkdir(parents=True)
        (root / ".github/workflows/ci.yml").write_text(source(".github/workflows/ci.yml"))
        scripts = ["queue-heavy-suite.py", "pre_push_release_only.py", "release_only_diff.py",
                   "pre_push_swift_scope.py"]
        if not self.old:
            scripts.extend(["pre_push_bun.py", "pre_push_parts.py", "push-imports.ts"])
            self.env["VOICELAYER_BUN_PARTS"] = "1"
            (root / "package.json").write_text(json.dumps({"scripts": {"test": "bun test ./src ./tests ./site ./formal"}}))
        for name in scripts:
            (root / "scripts" / name).write_text(source("scripts/" + name))
        if prerequisites:
            helper = "scripts/pre_push_prerequisites.py"
            (root / helper).write_text(source(helper))
            if not self.old:
                (root / "scripts/test-socket.json").write_text(source("scripts/test-socket.json"))
            if self.old:
                (root / "package.json").write_text("{}")
        # Keep the real Bun stage. No daemon, fixtures, Swift, sockets or live hook installation.
        stage = source("scripts/run_tests.sh").split("== Bun tests ==")[1].split("\n", 1)[1].split('record_status "bun test"')[0]
        (root / "scripts/run_tests.sh").write_text(
            'ROOT_DIR=$PWD\nRUN_DIR=$PWD/.git\nFIXTURE_DIR=$PWD\n' + stage +
            'echo Aggregate\n' + ('' if self.old else source("scripts/run_tests.sh").split(
                "never retain processes.\n")[1].split('  if [ "${VOICELAYER_RUN_TESTS_KEEP')[0]) +
            'exit "$bun_status"\n')
        (root / "tests/helper.ts").write_text("import './dependency';\n")
        (root / "tests/dependency.ts").write_text("export default true;\n")
        (root / "src/value.txt").write_text("good")
        (root / "scripts/load.sh").write_text("cat src/value.txt\n")
        for i in range(count):
            (root / f"tests/{i}.test.ts").write_text(body)
        self.commit()
        self.git("checkout", "-qb", "topic")
        (root / change).parent.mkdir(parents=True, exist_ok=True)
        with (root / change).open("w" if broken else "a") as f:
            f.write("export default false;\n" if broken else
                    "{}" if change == "package.json" else "\n" if change.endswith(".toml") else
                    "# change\n" if change.endswith((".py", ".sh")) else "// branch change\n")
        self.commit()
        if start:
            if self.old:
                self.record.write_text("{}")
            else:
                self.assertEqual(self.command("start").returncode, 0)

    def command(self, *args):
        return subprocess.run(["python3", "-B", "scripts/pre_push_bun.py", *args], cwd=self.root,
                              env=self.env, capture_output=True, text=True)

    def commit(self):
        self.git("add", ".")
        self.git("commit", "-qm", "fixture")
        self.head = self.git("rev-parse", "HEAD")

    def push(self, tag=False):
        refs = f"refs/heads/topic {self.head} refs/heads/topic {'0'*40}\n"
        if tag:
            refs += f"refs/tags/v1 {self.head} refs/tags/v1 {'0'*40}\n"
        result = subprocess.run(["bash", "hook", "origin", "."], cwd=self.root, env=self.env,
                                input=refs, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        self.output = result.stdout
        print("base" if self.old else "branch", self.id().split(".")[-1], "exit", result.returncode,
              *[s for s in self.output.splitlines() if "[pre-push] PASSED" in s or "PUSH BLOCKED" in s])
        return result.returncode

    old = False

    def test_before_refuses_split_hook(self):
        result = subprocess.run(
            [sys.executable, __file__, "--before", "HEAD", "Hook.test_previous_hook"],
            capture_output=True, text=True, timeout=30,
        )
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, "")
        self.assertEqual(result.stderr.splitlines(), [
            "--before HEAD contains scripts/pre_push_bun.py; use an earlier revision such as 53b053e9b"
        ])

    def test_previous_hook(self):
        self.old = True
        with patch.object(sys.modules[__name__], "BEFORE", "53b053e9b45006b4c899862c484cfde04ec76df9"):
            self.setup_repo()
        self.assertNotEqual(self.push(), 0)
        self.assertEqual(self.runs(), 1)

    def test_clear_timeout(self):
        self.setup_repo()
        name = "tests/0.test.ts"
        self.record.write_text(json.dumps({name: dict(scope=[name], hits=[[1, self.head], [2, self.head]])}))
        before = self.record.read_bytes()
        shim = self.root / ".git/bin/git"
        shim.write_text(f'#!/bin/sh\nif [ "$1" = ls-remote ]; then exec sleep 6; fi\nexec "{shutil.which("git")}" "$@"\n')
        shim.chmod(0o755)
        result = self.command("clear", name, self.head)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("timed out", result.stderr)
        self.assertNotIn("Traceback", result.stderr)
        self.assertEqual(before, self.record.read_bytes())

    def test_partial(self):
        self.setup_repo(count=2)
        (self.root / "tests/1.test.ts").write_text(TEST.replace("expect(first)", "expect(true)"))
        self.commit()
        self.git("update-ref", "refs/heads/main", self.head)
        (self.root / "notes").write_text("unrelated")
        self.commit()
        self.assertNotEqual(self.push(), 0)
        self.assertEqual([self.runs(i) for i in range(2)], [2, 2])
        self.assertEqual(json.loads(self.record.read_text()), {})
        self.assertNotIn("PASSED ONLY ALONE", self.output)

    def test_dependency(self):
        for kind in ("symlink", "python"):
            with self.subTest(kind=kind):
                self.setup_repo()
                src = self.root / "src"
                if kind == "symlink":
                    for side in ("left", "right"):
                        (src / f"{side}.ts").write_text("export default true;")
                    link = src / "retry-link.ts"
                    link.symlink_to("left.ts")
                    code = "import '../src/retry-link';"
                else:
                    (src / "worker.py").write_text("from merge_bridge import run")
                    (src / "merge_bridge.py").write_text("run = 1")
                    code = "'src/worker.py';"
                (self.root / "tests/0.test.ts").write_text(code + TEST)
                self.commit()
                self.git("update-ref", "refs/heads/main", self.head)
                if kind == "symlink":
                    link.unlink()
                    link.symlink_to("right.ts")
                else:
                    (src / "merge_bridge.py").write_text("run = 2")
                self.commit()
                self.assertNotEqual(self.push(), 0, self.output)
                self.assertEqual(self.runs(), 1)

    def runs(self, i=0):
        return (self.root / f".git/{i}.test.ts").read_text().count("run")

    def test_first_only(self):
        self.setup_repo(prerequisites=not self.old)
        if not self.old:
            (self.root / "node_modules").unlink()
            self.assertNotEqual(self.push(), 0)
            self.assertIn("node_modules is missing", self.output)
            self.assertFalse((self.root / ".git/settings").exists())
            (self.root / "node_modules").symlink_to(ROOT / "node_modules", target_is_directory=True)
        self.assertEqual(self.push(), 0, self.output)
        self.assertEqual(self.runs(), 2)
        initial, alone = map(json.loads, (self.root / ".git/settings").read_text().splitlines())
        self.assertEqual(initial[0], alone[0])
        self.assertEqual(initial[1][:4], ["./src", "./tests", "./site", "./formal"])
        self.assertEqual(alone[1][0], "./tests/0.test.ts")
        self.assertEqual(initial[1][4:-1], alone[1][1:-1])
        self.assertTrue(all(args[-1].startswith("--reporter-outfile=") for _, args in [initial, alone]))
        self.assertIn(self.head, self.record.read_text())
        self.assertIn("PASSED ONLY ALONE", self.output.split("Aggregate")[-1])
        log = Path(self.output.strip().split("First failure: ")[-1])
        self.assertIn("sample", log.read_text())
        self.assertIn("0.test.ts:", log.read_text())

    def test_multiple(self):
        self.setup_repo(count=2)
        self.assertEqual(self.push(), 0, self.output)
        for i in range(2):
            self.assertEqual(self.runs(i), 2)
            self.assertIn(f"[pre-push] PASSED ONLY ALONE: tests/{i}.test.ts", self.output)
        self.assertIn(self.head, (self.root / ".git/bun-alone.json").read_text())

    def test_always(self):
        self.setup_repo(TEST.replace("expect(first)", "expect(true)"))
        self.assertNotEqual(self.push(), 0)
        self.assertEqual(self.runs(), 2, self.output)

    def test_scope(self):
        for change in ["package.json", "bun.lock", "bunfig.toml", "tests/setup/a.ts", "tests/helpers/a.ts",
                       ".githooks/pre-push", "scripts/run_tests.sh", "scripts/queue-heavy-suite.py",
                       "scripts/pre_push_release_only.py", "scripts/push-imports.ts", "scripts/release_only_diff.py"]:
            with self.subTest(change=change):
                self.setup_repo(change=change)
                self.assertNotEqual(self.push(), 0, self.output)
                self.assertEqual(self.runs(), 1)
        for code in ["'src/value.txt'", "['src', 'value.txt']", "'value.txt'", "'scripts/load.sh'",
                     "'readdirSync(dir)'", "'Glob'", "'rglob'", "'git ls-files'", "'find .'", "'rg'", "const read = (path) => Bun.file(path)"]:
            with self.subTest(code=code):
                self.setup_repo(TEST + code + ";", change="src/value.txt")
                self.assertNotEqual(self.push(), 0, self.output)
                self.assertEqual(self.runs(), 1)

    def test_regressions(self):
        for path, statement in [
            ("tests/dependency.ts", "import ok from './dependency';"),
            ("src/value.txt", "const ok = (await Bun.file('src/value.txt').text()) === 'good';"),
        ]:
            with self.subTest(path=path):
                self.setup_repo(statement + TEST.replace("expect(first)", "expect(!ok)"), change=path, broken=True)
                self.assertNotEqual(self.push(), 0)
                self.assertEqual(self.runs(), 1)

    def test_record(self):
        self.setup_repo(start=False)
        with self.subTest("missing"):
            self.assertNotEqual(self.push(), 0)
            self.assertEqual(self.runs(), 1)
        with self.subTest("start"):
            self.assertEqual(self.command("start").returncode, 0)
            self.assertNotEqual(self.command("start").returncode, 0)
        for mode in [0o200, 0o400]:
            with self.subTest(mode=mode):
                self.record.chmod(mode)
                self.assertNotEqual(self.push(), 0)
                self.assertEqual(self.runs(), 1)
                self.record.chmod(0o600)

    def test_exclusions(self):
        for case in ["tests/0.test.ts", "tests/helper.ts", "tests/dependency.ts", "six", "tag",
                     "speech", "timeout", "crash", "missing"]:
            with self.subTest(case=case):
                body = TEST
                if case == "timeout":
                    body = TEST.split("test('sample'")[0] + "test('slow', () => new Promise(() => {}), 10);"
                if case in ("crash", "missing"):
                    body = TEST.split("test('sample'")[0] + ("process.exit(42);" if case == "crash" else "process.exit(1);")
                self.setup_repo(body=body, count=6 if case == "six" else 1,
                                change=case if case.startswith("tests/") else "notes")
                if case == "speech":
                    self.env["VOICELAYER_TEST_REQUIRE_SPEECH"] = "1"
                self.assertNotEqual(self.push(case == "tag"), 0, self.output)
                self.assertEqual(self.runs(), 1, self.output)

    def test_repeat(self):
        self.setup_repo()
        self.assertEqual(self.push(), 0, self.output)
        first = self.head
        (self.root / "notes").write_text("another change")
        self.commit()
        marker = self.root / ".git/0.test.ts"
        marker.unlink()
        self.assertEqual(self.push(), 0, self.output)
        self.assertNotEqual(self.push(), 0)
        self.assertEqual(self.runs(), 2)
        for part in [first, self.head, "clear tests/0.test.ts"]:
            self.assertIn(part, self.output)
        name = "tests/0.test.ts"
        blocked = self.record.read_bytes()

        def refused(commit, reason):
            with self.subTest(reason=reason):
                result = self.command("clear", name, commit)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(reason, result.stderr)
            self.record.write_bytes(blocked)

        refused(self.head, "destination main")
        refused(self.git("rev-parse", "main"), "postdate")
        self.env["GIT_COMMITTER_DATE"] = f"@{int(time.time()) + 60} +0000"
        (self.root / "notes").write_text("unrelated")
        self.commit()
        self.git("update-ref", "refs/heads/main", self.head)
        refused(self.head, "must change")
        (self.root / "tests/dependency.ts").write_text("export default 1;")
        self.commit()
        with self.subTest("repair branch"):
            self.assertEqual(self.push(), 0, self.output)
            self.assertEqual(self.runs(), 3)
        self.git("update-ref", "refs/heads/main", self.head)
        self.assertEqual(self.command("clear", name, self.head).returncode, 0)
        self.assertEqual(self.push(), 0, self.output)


if __name__ == "__main__":
    if BEFORE:
        class Prior(Hook):
            old = True

            def compare_retry(self):
                self.setup_repo()
                result = self.push()
                if self.runs() != 1 or "PUSH BLOCKED" not in self.output:
                    raise RuntimeError("old hook did not block after one failed run")
                self.assertEqual(result, 0, self.output)

        baseline = unittest.TextTestRunner(verbosity=2).run(Prior("compare_retry"))
        if baseline.errors or not baseline.failures:
            raise SystemExit("baseline must run the old hook and fail its retry assertion")
        del Prior
    unittest.main()
