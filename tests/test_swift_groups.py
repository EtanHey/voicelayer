"""Exercise the CI runner on Linux without Swift or AppKit."""
import contextlib
import io
import os
import signal
import time
from pathlib import Path
import sys
import threading
import unittest
import subprocess
import tempfile
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import swift_groups as runner


class SwiftGroups(unittest.TestCase):
    def test_stream_complete(self):
        case = "Test Case '-[VoiceBarTests.NewTests testC]' passed (0.001 seconds)"
        with contextlib.redirect_stdout(io.StringIO()) as log:
            code, output = runner.stream("rest", [sys.executable, "-c", f"print({case!r})"])
        self.assertEqual(code, 0)
        self.assertEqual(runner.RESULT.findall(output), [("VoiceBarTests.NewTests", "testC", "passed")])
        self.assertIn("[rest] " + case, log.getvalue())

    def test_silence(self):
        with tempfile.TemporaryDirectory() as root:
            (Path(root) / "VoiceBarPackageTests.xctest").mkdir()
            log = io.StringIO()
            original = subprocess.Popen
            children = []

            def running(pid):
                # A killed orphan can remain a zombie until the CI container's PID 1 reaps it.
                state = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)],
                                       capture_output=True, text=True, timeout=2).stdout.strip()
                try:
                    os.kill(pid, 0)
                except ProcessLookupError:
                    return False
                return not state.startswith("Z")

            def stand_in(args, **kwargs):
                case = args[3].replace("/", " ")
                command = f"""import os, subprocess, sys, time
worker = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(15)"])
with open(str(os.getpid()), "w") as f:
    print(worker.pid, file=f)
print("Test Case '-[{case}]' started.", flush=True)
time.sleep(10)
print("Test Case '-[{case}]' passed (10 seconds)", flush=True)
"""
                child = original([sys.executable, "-c", command], cwd=root, **kwargs)
                children.append(child)
                return child

            started = time.monotonic()
            try:
                with patch.object(subprocess, "check_output", side_effect=["\n".join(self.cases), root]), \
                        patch.object(subprocess, "Popen", side_effect=stand_in), \
                        patch.object(runner, "SILENCE", 0.5), contextlib.redirect_stdout(log):
                    self.assertEqual(runner.main(), 1)
                self.assertLess(time.monotonic() - started, 5)
                self.assertEqual(len(children), len(self.cases))
                for child in children:
                    self.assertEqual(child.poll(), -signal.SIGKILL)
                    pid = int((Path(root) / str(child.pid)).read_text())
                    deadline = time.monotonic() + 1
                    while running(pid) and time.monotonic() < deadline:
                        time.sleep(0.02)
                    self.assertFalse(running(pid), f"grandchild {pid} survived silence timeout")
            finally:
                for child in children:
                    with contextlib.suppress(ProcessLookupError):
                        os.killpg(child.pid, signal.SIGKILL)
                    child.wait(timeout=2)
            for group, case in zip(("notch", "settings", "rest"), self.cases):
                self.assertIn(f"[{group}] Test Case '-[{case.replace('/', ' ')}]' started.", log.getvalue())
                self.assertIn(f"[{group}] silent for 0.5s, last started: {case}", log.getvalue())
            self.assertNotIn("passed (10 seconds)", log.getvalue())

    cases = ["VoiceBarUITests.NotchSurfaceHostedFlowTests/testA",
             "VoiceBarUITests.SettingsPolishS5Tests/testB",
             "VoiceBarTests.NewTests/testC"]

    def run_groups(self, change="", cases=None):
        finished = []
        barrier = threading.Barrier(3, timeout=5)

        def execute(name, group):
            barrier.wait()
            case, method = group[0].split("/")
            outcome = "skipped" if method == "testB" else "passed"
            if change == "failure" and method == "testA":
                outcome = "failed"
            result = f"Test Case '-[{case} {method}]' {outcome} (0.001 seconds)\n"
            if method == "testA":
                if change == "failed-with-zero":
                    result = result.replace("passed", "failed")
                if change == "missing":
                    result = ""
                if change == "double":
                    result *= 2
            finished.extend(group)
            return (1 if outcome == "failed" or (change == "exit" and method == "testB") else 0, result)

        log = io.StringIO()
        with contextlib.redirect_stdout(log):
            code = runner.run(self.cases if cases is None else cases, execute)
        if cases is None:
            self.assertCountEqual(finished, self.cases)
        return code, log.getvalue()

    def test_complete_including_skip_and_new_class(self):
        self.assertEqual(self.run_groups()[0], 0)

    def test_missing(self):
        code, log = self.run_groups("missing")
        self.assertNotEqual(code, 0)
        self.assertIn("missing " + self.cases[0], log)

    def test_doubled(self):
        code, log = self.run_groups("double")
        self.assertNotEqual(code, 0)
        self.assertIn("extra " + self.cases[0], log)

    def test_empty_group(self):
        code, log = self.run_groups(cases=self.cases[:2])
        self.assertNotEqual(code, 0)
        self.assertIn("empty", log)

    def test_failed_case_named_after_all_finish(self):
        code, log = self.run_groups("failure")
        self.assertNotEqual(code, 0)
        self.assertIn("failed " + self.cases[0], log.splitlines()[-1])

    def test_nonzero_even_if_every_case_passed_or_skipped(self):
        self.assertNotEqual(self.run_groups("exit")[0], 0)

    def test_failed_case_even_if_process_returns_zero(self):
        self.assertNotEqual(self.run_groups("failed-with-zero")[0], 0)

    def test_duplicate_discovery_fails_before_execution(self):
        self.assertNotEqual(self.run_groups(cases=self.cases * 2)[0], 0)


if __name__ == "__main__":
    unittest.main()
