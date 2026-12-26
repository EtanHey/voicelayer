"""Exercise the hook and its Bun stage in disposable repos. Optional --before REV compares old behavior."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
BEFORE = sys.argv.pop(sys.argv.index("--before") + 1) if "--before" in sys.argv else None
if BEFORE:
    sys.argv.remove("--before")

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

    def setup_repo(self, before=None, body=TEST, count=1, change="notes"):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = root = Path(folder.name)
        self.env = dict(os.environ, HOME=str(root / ".git/home"), VOICELAYER_TEST_REQUIRE_SPEECH="0")
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.name", "Fixture")
        self.git("config", "user.email", "fixture@example.invalid")
        for directory in ["scripts", "src", "site", "formal", "tests"]:
            (root / directory).mkdir()
        (root / ".gitignore").write_text("node_modules/\n")
        (root / "node_modules").symlink_to(ROOT / "node_modules", target_is_directory=True)

        def source(path):
            if before:
                return subprocess.check_output(["git", "show", f"{before}:{path}"], cwd=ROOT, text=True)
            return (ROOT / path).read_text()

        (root / "hook").write_text(source(".githooks/pre-push"))
        for name in ["queue-heavy-suite.py", "pre_push_release_only.py", "release_only_diff.py",
                     "pre_push_swift_scope.py", *([] if before else ["pre_push_bun.py", "push-imports.ts"])]:
            (root / "scripts" / name).write_text(source("scripts/" + name))
        # Keep the real Bun stage. No daemon, fixtures, Swift, sockets or live hook installation.
        stage = source("scripts/run_tests.sh").split("== Bun tests ==")[1].split("\n", 1)[1].split('record_status "bun test"')[0]
        (root / "scripts/run_tests.sh").write_text(
            'ROOT_DIR=$PWD\nRUN_DIR=$PWD/.git\nFIXTURE_DIR=$PWD\n' + stage + 'exit "$bun_status"\n')
        (root / "tests/helper.ts").write_text("import './dependency';\n")
        (root / "tests/dependency.ts").write_text("export {};\n")
        for i in range(count):
            (root / f"tests/{i}.test.ts").write_text(body)
        self.commit()
        self.git("checkout", "-qb", "topic")
        with (root / change).open("a") as f:
            f.write("// branch change\n")
        self.commit()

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

    def runs(self, i=0):
        return (self.root / f".git/{i}.test.ts").read_text().count("run")

    def test_first_only(self):
        if BEFORE:
            self.old = True
            self.setup_repo(BEFORE)
            self.assertNotEqual(self.push(), 0)
            self.assertEqual(self.runs(), 1)
        self.old = False
        self.setup_repo()
        self.assertEqual(self.push(), 0, self.output)
        self.assertEqual(self.runs(), 2)
        self.assertIn(self.head, (self.root / ".git/bun-alone.json").read_text())

    def test_multiple(self):
        self.setup_repo(count=2)
        self.assertEqual(self.push(), 0, self.output)
        for i in range(2):
            self.assertEqual(self.runs(i), 2)
            self.assertIn(f"[pre-push] PASSED ONLY ALONE: tests/{i}.test.ts", self.output)
        self.assertIn(self.head, (self.root / ".git/bun-alone.json").read_text())

    def test_always(self):
        for rev in ([BEFORE, None] if BEFORE else [None]):
            self.old = bool(rev)
            self.setup_repo(rev, TEST.replace("expect(first)", "expect(true)"))
            self.assertNotEqual(self.push(), 0)
            self.assertEqual(self.runs(), 1 if rev else 2, self.output)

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
        subprocess.check_call(["python3", "-B", "scripts/pre_push_bun.py", "clear", "tests/0.test.ts"],
                              cwd=self.root, env=self.env)
        self.assertEqual(self.push(), 0, self.output)


if __name__ == "__main__":
    unittest.main()
