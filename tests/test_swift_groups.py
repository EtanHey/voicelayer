"""Exercise the CI runner on Linux without Swift or AppKit."""
import contextlib
import io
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
        import os
        import signal
        import time

        with tempfile.TemporaryDirectory() as root:
            (Path(root) / "VoiceBarPackageTests.xctest").mkdir()
            log = io.StringIO()
            original = subprocess.Popen
            def stand_in(args, **kwargs):
                case = args[3].replace("/", " ")
                command = f"""import os, subprocess, sys, time
grandchild = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
with open({str(Path(root) / (case + ".pids"))!r}, "w") as out:
    print(os.getpid(), grandchild.pid, file=out)
print("frame=17 t=0.283Test Case '-[{case}]' started.", flush=True)
time.sleep(2)
print("Test Case '-[{case}]' passed (2 seconds)", flush=True)
"""
                return original([sys.executable, "-c", command], **kwargs)
            with patch.object(subprocess, "check_output", side_effect=["\n".join(self.cases), root]), \
                    patch.object(subprocess, "Popen", side_effect=stand_in), \
                    patch.object(runner, "SILENCE", 0.5, create=True), contextlib.redirect_stdout(log):
                result = runner.main()
            # The runner reaps the stand-in. Allow the OS to reap its orphan too.
            def alive(pid):
                try:
                    os.kill(pid, 0)
                    return True
                except ProcessLookupError:
                    return False

            pairs = [list(map(int, path.read_text().split())) for path in Path(root).glob("*.pids")]
            remaining = {pid for pair in pairs for pid in pair}
            deadline = time.monotonic() + 1
            while remaining and time.monotonic() < deadline:
                remaining = {pid for pid in remaining if alive(pid)}
                if remaining:
                    time.sleep(0.01)
            for pid in remaining:
                with contextlib.suppress(ProcessLookupError):
                    os.kill(pid, signal.SIGKILL)
            self.assertFalse(remaining, f"processes survived silence timeout: {remaining}")
            self.assertEqual([len(pair) for pair in pairs], [2] * len(self.cases))
            self.assertEqual(result, 1)
            for group, case in zip(("notch", "settings", "rest"), self.cases):
                self.assertIn(f"[{group}] frame=17 t=0.283Test Case '-[{case.replace('/', ' ')}]' started.", log.getvalue())
                self.assertIn(f"[{group}] silent for 0.5s, last started: {case}", log.getvalue())
            self.assertNotIn("passed (2 seconds)", log.getvalue())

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
                if change == "glued-failure":
                    result = result.replace("passed", "failed")
                if change.startswith("glued"):
                    result = "frame=17 t=0.283" + result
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

    def test_result_glued_to_a_tests_own_output(self):
        self.assertEqual(self.run_groups("glued")[0], 0)

    def test_failure_glued_to_a_tests_own_output(self):
        code, log = self.run_groups("glued-failure")
        self.assertNotEqual(code, 0)
        self.assertIn("failed " + self.cases[0], log.splitlines()[-1])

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
