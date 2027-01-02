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
print("frame=17 t=0.283Test Case '-[{case}]' started.", flush=True)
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
            for group, case in zip(("notch", "settings", "render", "recorder", "rest"), self.cases):
                self.assertIn(f"[{group}] frame=17 t=0.283Test Case '-[{case.replace('/', ' ')}]' started.", log.getvalue())
                self.assertIn(f"[{group}] silent for 0.5s, last started: {case}", log.getvalue())
            self.assertNotIn("passed (10 seconds)", log.getvalue())

    hook_cases = ["VoiceBarUITests.NotchSurfaceHostedFlowTests/testA",
                  "VoiceBarUITests.SettingsPolishS5Tests/testB",
                  "VoiceBarUITests.NotchHistoryCategoriesTests/testD",
                  "VoiceBarTests.PressRecorderTests/testC"]
    cases = hook_cases + ["VoiceBarTests.NewTests/testE"]

    def test_only_reviewed_classes_leave_rest(self):
        self.assertEqual(runner.RECORDER, {"PressRecorderTests", "PressCaptureTests"})
        groups = [runner.NOTCH, runner.SETTINGS, runner.RENDER, runner.RECORDER]
        self.assertEqual(len(set.union(*groups)), sum(map(len, groups)))
        cases = ["VoiceBarTests.NotchHistoryCategoriesTests/testA", "VoiceBarUITests.NewTests/testB",
                 "VoiceBarTests.AppDelegateHistoryTests/testC", "VoiceBarUITests.PressRecorderTests/testE",
                 "VoiceBarUITests.PressCaptureTests/testF"]
        self.assertEqual(runner.partition(cases)["rest"], cases)
        capture = "VoiceBarTests.PressCaptureTests/testC"
        self.assertEqual(runner.partition(self.cases + [capture])["recorder"], [self.cases[3], capture])

    def test_hook_keeps_four_processes_and_all_cases(self):
        cases = self.cases + ["VoiceBarTests.PressCaptureTests/testC"]
        groups = runner.partition(cases, hook=True)
        self.assertEqual(set(groups), {"notch", "settings", "render", "rest"})
        self.assertEqual(groups["rest"], cases[3:])
        self.assertCountEqual(sum(groups.values(), []), cases)

    def run_groups(self, change="", cases=None):
        finished = []
        barrier = threading.Barrier(5, timeout=5)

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
        for index, name in enumerate(("notch", "settings", "render", "recorder", "rest")):
            with self.subTest(name=name):
                cases = self.cases[:index] + self.cases[index + 1:]
                with contextlib.redirect_stdout(io.StringIO()) as log:
                    self.assertNotEqual(runner.run(cases, lambda *_: self.fail("started XCTest")), 0)
                self.assertIn(f"empty group: ['{name}']", log.getvalue())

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


class HookGroups(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        # macOS reaches its temporary folder through a link; the shell under test prints the real path.
        self.root = Path(tmp.name).resolve()
        scripts = self.root / "scripts"
        scripts.mkdir()
        source = Path(runner.__file__).parent
        # Exercise the real shell traps and Swift stage, stopping before daemon boot.
        shell = (source / "run_tests.sh").read_text().split("# Start exactly once, after Swift")[0]
        (scripts / "run_tests.sh").write_text(shell + '\nexit "$exit_status"\n')
        (scripts / "swift_groups.py").write_text(
            (source / "swift_groups.py").read_text().replace("SILENCE = 600", "SILENCE = 2"))
        (scripts / "supervise-test-daemon.py").write_text("""
import os, sys, time
from pathlib import Path
if not sys.argv[1].startswith("--"):
    (Path(sys.argv[2]) / "supervisor-ready").touch()
    while os.getppid() == int(sys.argv[1]):
        time.sleep(.05)
""")
        fixtures = self.root / "flow-bar/Tests/VoiceBarTests/Fixtures"
        fixtures.mkdir(parents=True)
        for name in ("zero_rms", "clean_speech", "high_noise"):
            (fixtures / (name + ".wav")).touch()
        (self.root / "VoiceBarPackageTests.xctest").mkdir()
        for tool in ("swift", "xcrun"):
            path = self.root / tool
            path.write_text("#!" + sys.executable + "\n" + """
import os, subprocess, sys, time
from pathlib import Path
root = Path(__file__).parent
# Both spellings of the option mean the same to Swift.
args = " ".join(sys.argv[1:]).replace("--scratch-path=", "--scratch-path ").split(" ")
if Path(__file__).name == "swift":
    assert args[1:5] == ["--scratch-path", str(root / ".build.noindex/swift"),
                         "--package-path", str(root / "flow-bar")]
    with (root / "calls").open("a") as log:
        print(args[0], *args[5:], file=log)
    if "--show-bin-path" in args:
        print(root)
    elif "list" in args:
        for case in """ + repr(SwiftGroups.hook_cases) + """:
            print(case)
    sys.exit(0)
assert args[:2] == ["xctest", "-XCTest"]
bundle = Path(args[3])
assert bundle.is_dir() and bundle.stem in ("VoiceBarPackageTests", args[2].split(".")[0])
assert os.environ["VOICEBAR_SNAPSHOTS"] == "1"
assert os.environ["VOICEBAR_SNAPSHOTS_RECORD"] == "0"
case = args[2].replace("/", " ")
name = case.split()[1]
mode = os.environ["CASE"]
if mode == "abort" or (mode == "hang" and name == "testB"):
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(15)"])
    (root / name).write_text(f"{os.getpid()} {child.pid}")
    time.sleep(15)
if mode == "missing" and name == "testC":
    sys.exit(0)
outcome = "failed" if name == mode else "passed"
print(f"Test Case '-[{case}]' {outcome} (0.01 seconds)")
""")
            path.chmod(0o755)

    def launch(self, mode, groups="1"):
        return subprocess.Popen(["bash", "scripts/run_tests.sh"], cwd=self.root,
            env=dict(os.environ, PATH=str(self.root) + os.pathsep + os.environ["PATH"],
                     TMPDIR=str(self.root), CASE=mode, VOICELAYER_SWIFT_GROUPS=groups),
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)

    def test_switch(self):
        with self.launch("pass", "0") as child:
            output = child.communicate(timeout=10)[0]
            self.assertEqual(child.returncode, 0, output)
            self.assertEqual((self.root / "calls").read_text().splitlines(), ["build", "test"])

    def test_build_once(self):
        with self.launch("pass") as child:
            output = child.communicate(timeout=10)[0]
            self.assertEqual(child.returncode, 0, output)
            self.assertEqual((self.root / "calls").read_text().splitlines(),
                             ["build --build-tests", "test list --skip-build", "build --show-bin-path"])
            self.assertIn("Swift XCTest summary (4 listed)", output)

    def test_one_bundle_per_target(self):
        (self.root / "VoiceBarPackageTests.xctest").rmdir()
        for target in ("VoiceBarTests", "VoiceBarUITests"):
            (self.root / (target + ".xctest")).mkdir()
        with self.launch("pass") as child:
            output = child.communicate(timeout=10)[0]
            self.assertEqual(child.returncode, 0, output)
            self.assertIn("Swift XCTest summary (4 listed)", output)

    def test_bundle_choice(self):
        mixed = ["VoiceBarTests.A/a", "VoiceBarUITests.B/b", "VoiceBarTests.A/c"]
        whole = self.root / "VoiceBarPackageTests.xctest"
        self.assertEqual(runner.by_bundle(self.root, mixed), [(whole, mixed)])
        unit = self.root / "VoiceBarTests.xctest"
        unit.mkdir()
        # A build by another Swift version left in the folder: neither kind is trusted.
        with self.assertRaisesRegex(SystemExit, "Two kinds .*VoiceBarTests.xctest. Clear"):
            runner.by_bundle(self.root, mixed)
        whole.rmdir()
        # One target's bundle alone never stands in for the other target.
        with self.assertRaisesRegex(SystemExit, "Missing XCTest bundle .*VoiceBarUITests"):
            runner.by_bundle(self.root, mixed)
        ui = self.root / "VoiceBarUITests.xctest"
        ui.mkdir()
        self.assertEqual(runner.by_bundle(self.root, mixed),
                         [(unit, [mixed[0], mixed[2]]), (ui, [mixed[1]])])

    def test_each_failure_and_missing(self):
        for mode in ("testA", "testB", "testC", "testD", "missing"):
            with self.subTest(mode=mode), self.launch(mode) as child:
                output = child.communicate(timeout=10)[0]
                self.assertNotEqual(child.returncode, 0, output)
                case = next(c for c in SwiftGroups.cases if c.endswith(mode if mode != "missing" else "testC"))
                self.assertIn(("missing " if mode == "missing" else "failed ") + case, output)

    def assert_gone(self, count):
        pids = [pid for path in self.root.glob("test?") for pid in path.read_text().split()]
        self.assertEqual(len(pids), count)
        for _ in range(50):
            rows = subprocess.run(["ps", "-p", ",".join(pids), "-o", "stat="],
                                  text=True, capture_output=True)
            if not any("Z" not in s for s in rows.stdout.split()):
                self.assertIn(rows.returncode, (0, 1))
                self.assertFalse(rows.stderr)
                return
            time.sleep(.05)
        self.fail("live fixture processes " + rows.stdout)

    def test_one_hang(self):
        with self.launch("hang") as child:
            output = child.communicate(timeout=10)[0]
            self.assertNotEqual(child.returncode, 0, output)
            self.assertIn("[settings] silent for 2s", output)
            self.assert_gone(2)

    def test_shell_abort(self):
        for sig in (signal.SIGTERM, signal.SIGKILL):
            with self.subTest(sig=sig), self.launch("abort") as child:
                for _ in range(100):
                    if child.poll() is not None or len(list(self.root.glob("test?"))) == 4:
                        break
                    time.sleep(.02)
                child.send_signal(sig)
                output = child.communicate(timeout=5)[0]
                self.assertEqual(child.returncode, 143 if sig == signal.SIGTERM else -9, output)
                self.assert_gone(8)
                for path in self.root.glob("test?"):
                    path.unlink()


if __name__ == "__main__":
    unittest.main()
