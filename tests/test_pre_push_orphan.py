"""Run the real hook's Bun stage in a disposable repo and test cleanup independently."""
import os
import runpy
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import test_pre_push_bun as fixtures

ROOT = fixtures.ROOT
sys.path.insert(0, str(ROOT / "scripts"))
import pre_push_parts as parts

ORPHAN = "tests/hook-orphan-daemon.test.ts"
SKIP = "Skipping " + ORPHAN


def source(path):
    if fixtures.BEFORE:
        return subprocess.check_output(["git", "show", f"{fixtures.BEFORE}:{path}"], cwd=ROOT, text=True)
    return (ROOT / path).read_text()


class Scope(unittest.TestCase):
    def fixture(self, change="src/stt-polish.ts"):
        hook = fixtures.Hook()
        self.addCleanup(hook.doCleanups)
        hook.setup_repo(count=4, body="import {test} from 'bun:test'; test('pass', () => {});")
        hook.env["VOICELAYER_BUN_PARTS"] = "2"
        root = hook.root
        for name in ("pre_push_parts.py", "pre_push_swift_scope.py"):
            (root / "scripts" / name).write_text(source("scripts/" + name))
        (root / ORPHAN).write_text("""import {test} from 'bun:test';
test('slow', () => console.log('SLOW FILE RAN'));""")
        (root / "tests/hook_fixture_abort_test.py").write_text("""
import unittest
class SupervisorCompletion(unittest.TestCase):
    def test_darwin_empty_system_environment_waits_without_signalling(self):
        with open('.git/retained', 'a') as out: print('class', file=out)
if __name__ == '__main__': unittest.main()
""")
        (root / "tests/test_hook_orphan_daemon.sh").write_text(
            'test "$1" = --native-check || exit 2\necho native >> .git/retained\nexit "${NATIVE_RESULT:-0}"\n')
        hook.commit()
        hook.git("checkout", "-q", "main")
        hook.git("merge", "--ff-only", "topic")
        hook.git("checkout", "-q", "topic")
        with (root / change).open("a") as out:
            out.write("\n# change\n" if change.endswith(".py") else "\n// change\n")
        hook.commit()
        return hook

    def test_push(self):
        hook = self.fixture()
        self.assertEqual(hook.push(), 0, hook.output)
        self.assertEqual(hook.output.count(SKIP), 1, hook.output)
        self.assertIn("GitHub runs it on non-release PRs.", hook.output)
        self.assertNotIn("SLOW FILE RAN", hook.output)
        self.assertEqual((hook.root / ".git/retained").read_text().splitlines(), ["class", "native"])
        for tag in (True, False):
            if not tag:
                hook.env["VOICELAYER_BUN_PARTS"] = "1"
            self.assertEqual(hook.push(tag=tag), 0, hook.output)
            self.assertNotIn(SKIP, hook.output)
            self.assertIn("SLOW FILE RAN", hook.output)

    def test_reached(self):
        hook = self.fixture("scripts/supervise-test-daemon.py")
        self.assertEqual(hook.push(), 0, hook.output)
        self.assertNotIn(SKIP, hook.output)
        self.assertIn("SLOW FILE RAN", hook.output)
        self.assertFalse((hook.root / ".git/retained").exists())

    def test_refused_native(self):
        hook = self.fixture()
        hook.env["NATIVE_RESULT"] = "77"
        self.assertNotEqual(hook.push(), 0, hook.output)
        self.assertNotIn(SKIP, hook.output)
        self.assertNotIn("SLOW FILE RAN", hook.output)

    def test_missing_second_file(self):
        files = [ORPHAN, "a.test.ts", "b.test.ts", "c.test.ts"]
        parts.check(files, [files[1:2], files[2:]], omitted=True)
        with self.assertRaisesRegex(parts.Refuse, "missing or duplicate"):
            parts.check(files, [files[1:2], files[2:3]], omitted=True)

    def test_skip_or_zero(self):
        for report in ("Ran 0 tests in 0.1s\nOK", "Ran 1 test in 0.1s\nOK (skipped=1)"):
            with patch.object(sys, "platform", "darwin"), patch.object(subprocess, "run") as run:
                run.return_value = subprocess.CompletedProcess([], 0, stderr=report)
                with self.assertRaises(parts.Refuse):
                    parts.retained_checks()
                run.assert_called_once()

    def test_uncertain(self):
        with patch.dict(os.environ, VOICELAYER_PUSH_RANGE="a" * 40 + " " + "b" * 40), \
                patch.object(parts, "git", side_effect=lambda *args: "b" * 40 if args[0] == "rev-parse" else ""), \
                patch("pre_push_swift_scope.diff_entries") as diff:
            for entries in ([], [("D", "src/deleted.ts", "100644", "000000")],
                            [("M", "src/mode.ts", "100644", "100755")],
                            [("M", "release-proofs/v1.json", "100644", "100644")]):
                diff.return_value = entries
                self.assertFalse(parts.can_omit_orphan())

    def test_run_path_boundary(self):
        check = runpy.run_path(str(ROOT / "scripts/supervise-test-daemon.py"))["check_run_path"]
        folder = b"/fixture/voicelayer-run-tests.1234"
        with patch.object(subprocess, "check_output") as snapshot, patch.object(subprocess, "run") as name, \
                patch("time.monotonic", side_effect=[0, 6] * 6):
            name.return_value.stdout = b"helper"
            snapshot.return_value = b"123 helper " + folder + b"5/bun.log"
            check(folder)
            for suffix in (b"", b"/bun.log", b'"', b" --flag", b":/other"):
                snapshot.return_value = b"123 helper " + folder + suffix
                with self.assertRaisesRegex(RuntimeError, "pid=123 "):
                    check(folder)

    def test_exiting_helper(self):
        with tempfile.TemporaryDirectory() as tmp:
            script = Path(tmp) / "supervisor.py"
            script.write_text(source("scripts/supervise-test-daemon.py"))
            folder = Path(tmp) / "unique-run"
            folder.mkdir()
            with subprocess.Popen([sys.executable, "-c", "import time; print('ready', flush=True); time.sleep(1)",
                                   str(folder / "bun.log")], start_new_session=True, stdout=subprocess.PIPE) as helper:
                self.assertEqual(helper.stdout.readline(), b"ready\n")
                result = subprocess.run([sys.executable, "-B", script, "--cleanup", folder, "--check-run"],
                                        text=True, capture_output=True, timeout=10)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(helper.wait(timeout=3), 0)

    def test_other_group(self):
        with tempfile.TemporaryDirectory() as tmp:
            script = Path(tmp) / "supervisor.py"
            script.write_text(source("scripts/supervise-test-daemon.py"))
            folder = Path(tmp) / "unique-run"
            folder.mkdir()
            def check():
                return subprocess.run([sys.executable, "-B", script, "--cleanup", folder, "--check-run"],
                                      text=True, capture_output=True, timeout=10)
            with subprocess.Popen([sys.executable, "-c", "import sys; print('ready',flush=True); sys.stdin.read()",
                                   str(folder / "helper"), "ARG_CANARY"], start_new_session=True,
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE) as helper:
                try:
                    self.assertEqual(helper.stdout.readline(), b"ready\n")
                    self.assertNotEqual(os.getpgid(helper.pid), os.getpgrp())
                    result = check()
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(f"pid={helper.pid} name=", result.stderr)
                    self.assertNotIn("ARG_CANARY", result.stderr + result.stdout)
                    self.assertIsNone(helper.poll())
                finally:
                    helper.stdin.close()
                    helper.wait(timeout=5)
            result = check()
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('--cleanup "$RUN_DIR" --check-run', source("scripts/run_tests.sh"))


if __name__ == "__main__":
    unittest.main()
