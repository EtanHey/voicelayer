"""Run the real checkers on a toy model with a fake TLC: no Java, and graphs of a few bytes.

Each test names the mutant that breaks it. The default run also applies every mutant to the
copied runner and requires exactly that test to fail.
"""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest

FORMAL = Path(__file__).resolve().parent
SCRATCH = FORMAL.parent / ".build.noindex/graph-tests"
RUNNERS = ("check-model.py", "graph_retention.py", "tlc_support.py", "receipt_support.py",
           "legacy_receipts.py", "corpus_support.py",
           "speech-queue/supervision.py", "speech-queue/cross_tlc.py", "speech-queue/f5_checks.py")
MUTANT = None

FAKE_TLC = '''#!PYTHON
"""Stands in for java. HANG=<config> stops there, graph written, until the release file exists."""
import os, sys, time
from pathlib import Path
args = sys.argv[1:]
config = Path(args[args.index("-config") + 1]).stem
control = Path(os.environ["CONTROL"])
present = sorted(path.name for path in Path(os.environ["BUILD"]).rglob("*.dot"))
with (control / "graphs-at-start").open("a") as journal:
    journal.write(f"{config}: {present}\\n")
if "-dump" in args:
    dot = Path(args[args.index("-dump") + 2])
    dot.write_text('1 [label="x = 0"];\\n2 [label="x = 1"];\\n1 -> 2 [label="Next"];\\n')
    dot.with_name(dot.stem + "_liveness.dot").write_text("never read")
if os.environ.get("HANG") == config:
    (control / "tlc.pid").write_text(str(os.getpid()))
    (control / "hanging").touch()
    while not (control / "release").exists():
        time.sleep(0.02)
if config == "MutSafe" or os.environ.get("BREAK") == config:
    print("Error: Invariant Safe is violated.\\nState 1: <Init>\\nx = 1\\n\\n3 states generated, 2 distinct states found")
    sys.exit(12)
print("Model checking completed. No error has been found.\\n3 states generated, 2 distinct states found")
'''

READER = '''import os, sys, time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from corpus_support import graphs
control = Path(os.environ["CONTROL"])
(control / "reader-started").touch()
while os.environ.get("READER_WAITS") and not (control / "reader-release").exists():
    time.sleep(0.02)
found = graphs(Path(__file__).resolve().parent)
assert os.environ.get("BREAK") != "reader", "reader refuses this graph"
(control / "reader-result").write_text(str({key: len(graph["nodes"]) for key, graph in found.items()}))
'''

LEGACY = '''import subprocess, sys
from pathlib import Path
root = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(root / "formal"))
from graph_retention import graph_run, held_fds
with graph_run(root / ".build.noindex/formal-speech-queue") as run:
    print(f"Evidence: {run}", flush=True)
    subprocess.run(["java", "-config", "Fixed.cfg", "-dump", "dot", str(run / "Fixed.dot")], pass_fds=held_fds())
'''

# The speech-queue shape: a supervised child reads its input late, as a Bun replay may.
SPEECH = '''import os, sys
from pathlib import Path
formal = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(formal), str(formal / "speech-queue")]
from graph_retention import graph_run
from supervision import Supervisor
kind = sys.argv[1]
with Supervisor(60) as runner, graph_run(formal.parent / ".build.noindex/formal-speech-queue") as run:
    (run / "cases.json").write_text("cases")
    if kind != "quick":
        child = [sys.executable, str(formal / "toy/late.py"), str(run / "cases.json")]
        wrapper = [sys.executable, "-B", str(formal / "speech-queue/cross_tlc.py")] if kind == "wrapped" else []
        runner.run([*wrapper, *child], run / "child.log", 60, env=os.environ)
'''

LATE = '''import os, sys, time
from pathlib import Path
control = Path(os.environ["CONTROL"])
(control / "late.pid").write_text(str(os.getpid()))
(control / "wrapper.pid").write_text(str(os.getppid()))
(control / "late-started").touch()
while not (control / "late-release").exists():
    time.sleep(0.02)
found = Path(sys.argv[1])
(control / "late-read").write_text(found.read_text() if found.exists() else "gone")
'''

# name: (file, text, replacement, the test it must break)
MUTANTS = {
    "keep-until-the-end": ("check-model.py", "            done_with(run, name)\n", "",
                           "test_success_deletes_each_graph_once_read"),
    "keep-after-failure": ("graph_retention.py", "def delete_graphs(run):\n",
                           "def delete_graphs(run):\n    import sys\n    if sys.exc_info()[0]: return\n",
                           "test_failure_keeps_logs_not_graphs"),
    "ignore-stops": ("graph_retention.py", "STOPS = (signal.SIGTERM, signal.SIGINT)", "STOPS = ()",
                     "test_handled_stop_deletes_graphs"),
    "no-sweep-of-other-models": ("graph_retention.py", "        for run in dead_runs(root):\n            delete_graphs(run)\n", "",
                                 "test_next_run_of_any_model_sweeps_a_killed_run"),
    "orphan-tlc-looks-dead": ("graph_retention.py", "return tuple(_owned.values())", "return ()",
                              "test_killed_checker_with_tlc_still_writing_is_live"),
    "every-run-looks-dead": ("graph_retention.py", "        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)\n", "",
                             "test_two_runs_at_once_leave_each_other_alone"),
    "delete-before-reader": ("check-model.py", "    for reader in args.reader:\n",
                             "    for graph in run.glob('*-graph.json'): graph.unlink()\n    for reader in args.reader:\n",
                             "test_late_reader_still_finds_its_graph"),
    "legacy-stop-abandons-runner": ("legacy_receipts.py", "            child.terminate()\n",
                                    "            raise\n", "test_stop_reaches_a_preserved_runner"),
    "follow-model-link": ("graph_retention.py", "    for folder in (root.parent, root):\n", "    for folder in ():\n",
                          "test_linked_model_folder_is_untouched_by_its_own_check"),
    "clean-through-model-link": ("graph_retention.py", "        if skip_link(root):\n            continue\n",
                                 "        root = root.resolve()\n",
                                 "test_linked_model_folder_is_untouched_by_another_check"),
    "clean-through-build-link": ("graph_retention.py", "if not skip_link(base) and base.is_dir()", "if base.is_dir()",
                                 "test_linked_build_folder_is_untouched"),
    "name-is-proof-enough": ("graph_retention.py", "if os.read(fd, 4096) != ownership(run.name):", "if False:",
                             "test_folders_without_proof_survive"),
    "supervised-children-hold-nothing": ("speech-queue/supervision.py", 'kwargs.setdefault("pass_fds", held_fds())', "pass",
                                         "test_child_keeps_its_input_after_the_checker_is_killed"),
    "wrapper-drops-the-lock": ("speech-queue/cross_tlc.py", "close_fds=False", "close_fds=True",
                               "test_wrapped_child_keeps_its_input_after_checker_and_wrapper_are_killed"),
}


class GraphCleanupTests(unittest.TestCase):
    def setUp(self):
        SCRATCH.mkdir(parents=True, exist_ok=True)
        temporary = tempfile.TemporaryDirectory(dir=SCRATCH)
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name) / "worktree"
        self.build = self.root / ".build.noindex"
        self.control = Path(temporary.name) / "control"
        self.control.mkdir()
        formal = self.root / "formal"
        formal.mkdir(parents=True)
        for name in RUNNERS:
            (formal / name).parent.mkdir(exist_ok=True)
            shutil.copyfile(FORMAL / name, formal / name)
        if MUTANT:
            file, before, after, _ = MUTANTS[MUTANT]
            source = (formal / file).read_text()
            assert source.count(before) == 1, f"Mutant anchor drift: {MUTANT}"
            (formal / file).write_text(source.replace(before, after))
        (formal / "tla.jar").write_text("fake jar")
        (formal / "tlc.lock.json").write_text(json.dumps(dict(
            version="fake", path="tla.jar", sha256=hashlib.sha256(b"fake jar").hexdigest())))
        for model in ("toy", "other"):
            directory = formal / model
            directory.mkdir()
            (directory / "Toy.tla").write_text("toy")
            (directory / "reader.py").write_text(READER)
            for config in ("Current", "Fixed", "MutSafe"):
                (directory / f"{config}.cfg").write_text("INVARIANTS Safe\n")
            positive = dict(role="positive", kind="pass", target=None)
            (directory / "checks.json").write_text(json.dumps(dict(
                module="Toy", sources=[], acceptance=["Safe"], checks=dict(
                    Current=positive, Fixed=positive, MutSafe=dict(role="mutant", kind="invariant", target="Safe")))))
        java = Path(temporary.name) / "bin/java"
        java.parent.mkdir()
        java.write_text(FAKE_TLC.replace("PYTHON", sys.executable, 1))
        java.chmod(0o755)
        self.env = {**os.environ, "HOME": temporary.name, "CONTROL": str(self.control), "BUILD": str(self.build),
                    "PATH": f"{java.parent}{os.pathsep}{os.environ['PATH']}", "PYTHONDONTWRITEBYTECODE": "1"}

    def start(self, model="toy", *args, **env):
        child = subprocess.Popen([sys.executable, "-B", "formal/check-model.py", f"formal/{model}", *args],
                                 cwd=self.root, env={**self.env, **env}, stdout=subprocess.DEVNULL,
                                 stderr=subprocess.DEVNULL, start_new_session=True,
                                 # A shell's background job inherits an ignored SIGINT, which the runner respects.
                                 preexec_fn=lambda: signal.signal(signal.SIGINT, signal.default_int_handler))
        self.addCleanup(self.kill_group, child)
        return child

    @staticmethod
    def kill_group(child):
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
        child.wait()

    def finish(self, child):
        try:
            return child.wait(timeout=20)
        except subprocess.TimeoutExpired:
            self.fail("the check did not end")

    def wait_for(self, condition, what):
        deadline = time.monotonic() + 20
        while not condition():
            self.assertLess(time.monotonic(), deadline, f"never happened: {what}")
            time.sleep(0.02)

    def wait_file(self, name):
        self.wait_for((self.control / name).exists, name)

    def graphs(self):
        return sorted(path.name for pattern in ("*.dot", "*-graph.json", "*-states.json")
                      for path in self.build.rglob(pattern))

    def reader(self, model="toy"):
        return "--reader", f"formal/{model}/reader.py"

    def test_success_deletes_each_graph_once_read(self):
        """Mutant: keep-until-the-end."""
        self.assertEqual(self.finish(self.start()), 0)
        self.assertEqual(self.graphs(), [])
        # TLC for the next config starts only after the previous graph has gone.
        self.assertEqual((self.control / "graphs-at-start").read_text(), "Current: []\nFixed: []\nMutSafe: []\n")
        receipt = json.loads((self.build / "toy/run.json").read_text())
        expected = json.dumps(dict(nodes={"1": "x = 0", "2": "x = 1"}, edges=[("1", "2")]))
        self.assertEqual(receipt["graphHashes"], dict.fromkeys(("Current", "Fixed"), hashlib.sha256(expected.encode()).hexdigest()))
        self.assertEqual({path.stem for path in (self.build / "toy").glob("*.log")}, {"Current", "Fixed", "MutSafe"})

    def test_failure_keeps_logs_not_graphs(self):
        """Mutant: keep-after-failure."""
        for case, args in (("Fixed", ()), ("reader", self.reader())):
            with self.subTest(case=case):
                self.assertNotEqual(self.finish(self.start("toy", *args, BREAK=case)), 0)
                self.assertEqual(self.graphs(), [])
                self.assertTrue((self.build / "toy/Fixed.log").read_text())

    def test_handled_stop_deletes_graphs(self):
        """Mutant: ignore-stops."""
        for number in (signal.SIGTERM, signal.SIGINT):
            with self.subTest(signal=number):
                (self.control / "hanging").unlink(missing_ok=True)
                child = self.start(HANG="Fixed")
                self.wait_file("hanging")
                self.assertIn("Fixed.dot", self.graphs())
                child.send_signal(number)
                self.assertEqual(self.finish(child), 128 + number)
                self.assertEqual(self.graphs(), [])
                with self.assertRaises(ProcessLookupError):
                    os.kill(int((self.control / "tlc.pid").read_text()), 0)

    def test_next_run_of_any_model_sweeps_a_killed_run(self):
        """Mutant: no-sweep-of-other-models."""
        child = self.start(HANG="Fixed")
        self.wait_file("hanging")
        self.kill_group(child)
        self.assertIn("Fixed.dot", self.graphs())
        self.assertEqual(self.finish(self.start("other")), 0)
        self.assertEqual(self.graphs(), [])
        self.assertTrue((self.build / "toy/Current.log").is_file())

    def test_killed_checker_with_tlc_still_writing_is_live(self):
        """Mutant: orphan-tlc-looks-dead."""
        child = self.start(HANG="Fixed")
        self.wait_file("hanging")
        child.kill()
        child.wait()
        self.assertEqual(self.finish(self.start("other")), 0)
        self.assertIn("Fixed.dot", self.graphs())
        self.kill_group(child)
        orphan = int((self.control / "tlc.pid").read_text())
        self.wait_for(lambda: not self.alive(orphan), "orphan exit")
        self.assertEqual(self.finish(self.start("other")), 0)
        self.assertEqual(self.graphs(), [])

    @staticmethod
    def alive(pid):
        try:
            os.kill(pid, 0)
            return True
        except ProcessLookupError:
            return False

    def test_two_runs_at_once_leave_each_other_alone(self):
        """Mutant: every-run-looks-dead."""
        first = self.start(HANG="Fixed")
        self.wait_file("hanging")
        for model in ("toy", "other"):
            self.assertEqual(self.finish(self.start(model)), 0)
            self.assertEqual(self.graphs(), ["Fixed.dot", "Fixed_liveness.dot"])
        (self.control / "release").touch()
        self.assertEqual(self.finish(first), 0)
        self.assertEqual(self.graphs(), [])

    def test_late_reader_still_finds_its_graph(self):
        """Mutant: delete-before-reader."""
        child = self.start("toy", *self.reader(), READER_WAITS="1")
        self.wait_file("reader-started")
        for model in ("toy", "other"):
            self.assertEqual(self.finish(self.start(model)), 0)
        (self.control / "reader-release").touch()
        self.assertEqual(self.finish(child), 0)
        self.assertEqual((self.control / "reader-result").read_text(), "{'Current': 2, 'Fixed': 2}")
        self.assertEqual(self.graphs(), [])
        # After the check it is too late, and the reader says what to do instead.
        late = subprocess.run([sys.executable, "-B", "formal/toy/reader.py"], cwd=self.root, env=self.env,
                              capture_output=True, text=True)
        self.assertEqual(late.returncode, 1)
        self.assertIn("Run this model's check.sh", late.stderr)

    def test_stop_reaches_a_preserved_runner(self):
        """Mutant: legacy-stop-abandons-runner."""
        directory = self.root / "formal/toy"
        manifest = json.loads((directory / "checks.json").read_text())
        (directory / "checks.json").write_text(json.dumps({**manifest, "receiptRunner": True}))
        (directory / "check.py").write_text(LEGACY)
        (directory / "check.sh").write_text(f'exec "{sys.executable}" -B formal/toy/check.py\n')
        child = self.start(HANG="Fixed")
        self.wait_file("hanging")
        child.terminate()
        self.assertEqual(self.finish(child), 128 + signal.SIGTERM)
        self.assertEqual(self.graphs(), [])

    def link(self, folder, inside="."):
        """Link `folder` to a second worktree that holds old files and a dead run with real proof."""
        second = self.root.parent / "second"
        cache = second / inside
        run = cache / "tlc-theirs"
        run.mkdir(parents=True)
        (run / ".owner.lock").write_text("voicelayer formal check run v1: tlc-theirs\n")
        for file in (run / "Fixed.dot", run / "marker.txt", cache / "run.json", cache / "fixed-graph.json"):
            file.write_text("theirs")
        for path in (*second.rglob("*"), second):
            os.utime(path, (1, 1))
        folder.parent.mkdir(parents=True, exist_ok=True)
        folder.symlink_to(second, target_is_directory=True)
        return lambda: {str(path.relative_to(second)): (path.stat().st_mtime, path.is_file() and path.read_text())
                        for path in second.rglob("*")}

    def test_linked_model_folder_is_untouched_by_its_own_check(self):
        """Mutant: follow-model-link."""
        contents = self.link(self.build / "toy")
        before = contents()
        code = self.finish(self.start("toy"))
        self.assertEqual(contents(), before)
        self.assertEqual(code, 1)

    def test_linked_model_folder_is_untouched_by_another_check(self):
        """Mutant: clean-through-model-link."""
        contents = self.link(self.build / "toy")
        before = contents()
        self.assertEqual(self.finish(self.start("other")), 0)
        self.assertEqual(contents(), before)

    def test_linked_build_folder_is_untouched(self):
        """Mutant: clean-through-build-link."""
        contents = self.link(self.build, "toy")
        before = contents()
        code = self.finish(self.start("toy"))
        self.assertEqual(contents(), before)
        self.assertEqual(code, 1)
        # Models with their own runner only ask for the jar. That works, without cleaning.
        jar = subprocess.run([sys.executable, "-B", "formal/tlc_support.py"], cwd=self.root, env=self.env,
                             capture_output=True, text=True)
        self.assertEqual((jar.returncode, len(jar.stdout.splitlines())), (0, 1))
        self.assertEqual(contents(), before)
        self.assertIn("it is a link", jar.stderr)

    def test_folders_without_proof_survive(self):
        """Mutant: name-is-proof-enough."""
        locks = {"run-notes": None, "run-empty-lock": "", "tlc-other-format": "4711\n",
                 "run-copied": "voicelayer formal check run v1: run-original\n"}
        for name, lock in locks.items():
            folder = self.build / "toy" / name
            folder.mkdir(parents=True)
            for file in ("notes.txt", "Fixed.dot"):
                (folder / file).write_text("mine")
            if lock is not None:
                (folder / ".owner.lock").write_text(lock)
            for path in (*folder.iterdir(), folder):
                os.utime(path, (1, 1))
        for model in ("toy", "other"):
            self.assertEqual(self.finish(self.start(model)), 0)
        for name in locks:
            for file in ("notes.txt", "Fixed.dot"):
                self.assertTrue((self.build / "toy" / name / file).is_file(), f"{name}/{file} was deleted")

    def speech(self, kind):
        (self.root / "formal/toy/speech.py").write_text(SPEECH)
        (self.root / "formal/toy/late.py").write_text(LATE)
        child = subprocess.Popen([sys.executable, "-B", "formal/toy/speech.py", kind], cwd=self.root, env=self.env,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        self.addCleanup(self.kill_group, child)
        return child

    @staticmethod
    def kill_pid(pid):
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass

    def outlive(self, kind):
        checker = self.speech(kind)
        self.wait_file("late-started")
        late = int((self.control / "late.pid").read_text())
        self.addCleanup(self.kill_pid, late)
        checker.kill()
        checker.wait()
        if kind == "wrapped":
            wrapper = int((self.control / "wrapper.pid").read_text())
            self.kill_pid(wrapper)
            self.wait_for(lambda: not self.alive(wrapper), "wrapper exit")
        run, = (path for path in (self.build / "formal-speech-queue").iterdir() if path.is_dir())
        for _ in range(3):
            self.assertEqual(self.finish(self.speech("quick")), 0)
        self.assertTrue(run.is_dir(), "the child's input folder was deleted")
        (self.control / "late-release").touch()
        self.wait_for(lambda: not self.alive(late), "late child exit")
        self.assertEqual((self.control / "late-read").read_text(), "cases")
        self.assertEqual(self.finish(self.speech("quick")), 0)
        self.assertFalse(run.exists())

    def test_child_keeps_its_input_after_the_checker_is_killed(self):
        """Mutant: supervised-children-hold-nothing."""
        self.outlive("direct")

    def test_wrapped_child_keeps_its_input_after_checker_and_wrapper_are_killed(self):
        """Mutant: wrapper-drops-the-lock."""
        self.outlive("wrapped")


def run(names=None):
    loader = unittest.defaultTestLoader
    suite = loader.loadTestsFromNames(names, sys.modules[__name__]) if names else loader.loadTestsFromTestCase(GraphCleanupTests)
    return unittest.TextTestRunner(verbosity=2).run(suite)


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--mutant":
        MUTANT = sys.argv[2]
        outcome = run([f"GraphCleanupTests.{MUTANTS[MUTANT][3]}"])
        raise SystemExit(1 if outcome.failures and not outcome.errors else 2 if outcome.errors else 0)
    assert {row[3] for row in MUTANTS.values()} == {
        name for name in dir(GraphCleanupTests) if name.startswith("test_")}, "Every test needs a mutant"
    if not run().wasSuccessful():
        raise SystemExit(1)
    def check_mutant(name):
        return name, subprocess.run([sys.executable, "-B", __file__, "--mutant", name], env=os.environ,
                                    capture_output=True, text=True)
    with ThreadPoolExecutor(max_workers=3) as pool:  # Each has its own scratch worktree.
        for name, outcome in pool.map(check_mutant, MUTANTS):
            assert outcome.returncode == 1, f"Mutant survived or errored: {name}\n{outcome.stderr}"
            print(f"PASS: mutant {name} breaks {MUTANTS[name][3]}", flush=True)
