"""Exercise the Actions commands against temporary stand-ins only: no Java.

The side-by-side tests run the real wrapper and the real check-model.py on a toy model with a fake
TLC. The default run also plants each of FAULTS in a copy and requires the named tests to fail.
"""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest

import formal_groups as groups
from formal_groups import matrix

SCRIPT = Path(__file__).resolve().with_name("formal_groups.py")
ROOT = SCRIPT.parents[1]
SCRATCH = ROOT / ".build.noindex/side-by-side-tests"
MODEL = "press-recorder"

FAKE_TLC = '''#!PYTHON
"""Stands in for java. HANG, BREAK and SLOW name configs, separated by commas."""
import os, sys, time
from pathlib import Path
config = Path(sys.argv[sys.argv.index("-config") + 1]).stem
control = Path(os.environ["CONTROL"])
listed = lambda key: config in os.environ.get(key, "").split(",")
with (control / "started").open("a") as journal:
    journal.write(config + "\\n")
here = control / f"running-{config}"
here.write_text(str(os.getpid()))
while listed("HANG"):
    time.sleep(0.02)
if listed("SLOW"):
    time.sleep(0.7)
with (control / "together").open("a") as journal:
    journal.write(f"{len(list(control.glob('running-*')))}\\n")
here.unlink()
if config.startswith("Mut") != listed("BREAK"):
    print("Error: Invariant Safe is violated.\\n3 states generated, 2 distinct states found")
    sys.exit(12)
print("Model checking completed. No error has been found.\\n3 states generated, 2 distinct states found")
'''

# A runner that exits 0 whatever it did. SAYS maps a config to the lines it prints instead.
FAKE_RUNNER = '''import json, os, sys
from pathlib import Path
name = sys.argv[sys.argv.index("--only") + 1]
verdict = "EXPECTED_FAIL Safe" if name.startswith("Mut") else "PASS "
for said in json.loads(os.environ.get("SAYS", "{}")).get(name, [f"{name}: {verdict}"]):
    print(f"press-recorder/{said} (2 states)")
if os.environ.get("TOUCH") == name:
    with Path("formal/press-recorder/Toy.tla").open("a") as file:
        file.write("changed")
'''

# Manifest order. The table makes Long the longest, and has no number for New.
NAMES = ["Short", "MutSafe", "Long", "New", "Middle"]
SECONDS = {"Long": 50, "Middle": 20, "MutSafe": 2, "Short": 1}

WRAPPER = "scripts/formal_groups.py"
GREEN = r"'checked=press-recorder\\n' != ''"
# name: (file, text, replacement, the tests it must break, what each failure must say)
FAULTS = {
    "print-as-started": (WRAPPER, "= {}, {}, list(names)", "= {}, {}, list(waiting)",
                         ["test_every_check_runs_once_and_prints_in_manifest_order"], "Lists differ: .'New'"),
    "longest-last": (WRAPPER, "-seconds.get(name, math.inf)", "seconds.get(name, 0)",
                     ["test_longest_first_and_unknown_counts_as_long"], "Lists differ: .'New', 'Short'"),
    "no-limit": (WRAPPER, "len(running) < limit and ", "", ["test_never_more_together_than_allowed"], "[345] != 2"),
    "trust-exit-0": (WRAPPER, "if said != expected:", "if False:",
                     ["test_missing_doubled_unknown_or_wrong_verdict", "test_verdict_from_another_call"], GREEN),
    "only-look-for-missing": (WRAPPER, "if said != expected:",
                              "if any(row[0] not in said[name] for name, row in expected.items()):",
                              ["test_missing_doubled_unknown_or_wrong_verdict"], GREEN),
    "only-look-for-extra": (WRAPPER, "if said != expected:",
                            "if any(set(rows) - set(expected[name]) for name, rows in said.items()):",
                            ["test_missing_doubled_unknown_or_wrong_verdict"], GREEN),
    "forget-the-caller": (WRAPPER, "if said != expected:",
                          "if sorted(sum(said.values(), [])) != sorted(sum(expected.values(), [])):",
                          ["test_verdict_from_another_call"], GREEN),
    "overlook-failure": (WRAPPER, "                if child.returncode:", "                if False:",
                         ["test_failing_check_is_named_and_stops_the_rest",
                          "test_hanging_check_ends_at_its_own_limit"], "did not end|'press-recorder: failed: Middle' not found"),
    "leave-children": (WRAPPER, "        stop([child for child, _, _ in running.values()])\n", "",
                       ["test_failing_check_is_named_and_stops_the_rest",
                        "test_cancelled_run_leaves_nothing_behind"], "ProcessLookupError not raised"),
    "cancelled-is-green": (WRAPPER, "SystemExit(1 if failed else 128 + stopped[0])", "SystemExit(0)",
                           ["test_cancelled_run_leaves_nothing_behind"], "True != False"),
    "swallow-late-cancel": (WRAPPER, "    if stopped:\n        raise", "    if False:\n        raise",
                            ["test_cancelled_during_the_last_cleanup"], GREEN),
    "leave-orphaned-java": (WRAPPER, "os.killpg(child.pid, signal.SIGKILL)", "pass",
                            ["test_java_of_a_killed_runner_is_ended"], "java is still running"),
    "ignore-changed-input": (WRAPPER, "if changed:", "if False:", ["test_input_changed_between_checks"], GREEN),
    "accept-no-checks": (WRAPPER, "if not names:", "if False:", ["test_empty_or_repeating_manifest"], GREEN),
    "accept-repeated-name": (WRAPPER, ", object_pairs_hook=unique", "", ["test_empty_or_repeating_manifest"], GREEN),
    "skip-more-of-check-sh": (WRAPPER, "!= WHOLE_RUN.format(model=model)", "== None",
                              ["test_check_sh_that_does_more"], GREEN),
    "not-wired-in": (WRAPPER, "limit = at_once(model)", "limit = 0", ["test_check_chooses_by_platform_and_cores"],
                     "checks ran, 2 at a time' not found"),
    "runner-without-limit": ("formal/check-model.py", "timeout=timeout, ", "",
                             ["test_hanging_check_ends_at_its_own_limit"], "did not end"),
}


class Groups(unittest.TestCase):
    def test_missing(self):
        with self.assertRaisesRegex(ValueError, "two"):
            matrix([["short", "one", 1]], {"one", "two"})

    def test_duplicate(self):
        with self.assertRaisesRegex(ValueError, "Duplicate model: one"):
            matrix([["short", "one", 1], ["other", "one", 1]], {"one"})

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def step(self, command, **inputs):
        return subprocess.run([sys.executable, "-B", SCRIPT, command], cwd=self.root,
                              env=dict(GITHUB_STEP_SUMMARY="summary", GITHUB_OUTPUT="out", **inputs),
                              capture_output=True, text=True)

    def test_no_result(self):
        for steps in ({}, {"one": {"outcome": "success", "outputs": {}}}):
            result = self.step("verify", MODELS='["one"]', STEP_RESULTS=json.dumps(steps))
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Failed or missing checks: one", result.stdout)

    def test_speech_commands_and_results_cannot_be_swapped(self):
        directory = self.root / "formal/speech-queue"
        directory.mkdir(parents=True)
        (directory / "check.sh").write_text('echo "$@" > args')
        for part in ("isolated", "cross-1", "cross-2", "cross-3", "cross-4", "replay"):
            key = "speech-queue-" + part
            result = self.step("speech-queue", FORMAL_GROUP=key)
            self.assertEqual(result.returncode, 0, result.stderr)
            expected = "--part replay" if part == "replay" else "--part models --shard " + part
            self.assertEqual((self.root / "args").read_text().strip(), expected)
            self.assertEqual((self.root / "out").read_text().splitlines()[-1], "checked=" + key)
            for checked in (key, "speech-queue", "speech-queue-replay", "speech-queue-cross-1"):
                steps = {"speech-queue": {"outcome": "success", "outputs": {"checked": checked}}}
                result = self.step("verify", FORMAL_GROUP=key, MODELS='["speech-queue"]',
                                   STEP_RESULTS=json.dumps(steps))
                self.assertEqual(result.returncode == 0, checked == key, result.stderr)

    def test_replay_job_makes_every_model_log_it_reads(self):
        directory = SCRIPT.parents[1] / "formal/speech-queue"
        code = ("import re, check, f5_conformance as f5, speech_data_conformance as data, admission_source as admission\n"
                "from pathlib import Path\n"
                "text = ''.join(Path(m.__file__).read_text() for m in (check, f5, data, admission))\n"
                "known = {p.stem for p in Path(check.SPEC).glob('*.cfg')}\n"
                "read = {n for n in known if f'graph(\"{n}\"' in text or f'\"{n}.dot\"' in text}\n"
                "loops = re.findall(r'for name in (\\([^)]*\\)|CURRENT):', text)\n"
                "assert len(loops) >= 3, loops\n"
                "for loop in loops: read |= set(check.CURRENT) if loop == 'CURRENT' else known & set(re.findall(r'\\w+', loop))\n"
                "assert read == check.REPLAY, read ^ check.REPLAY")
        result = subprocess.run([sys.executable, "-B", "-c", code], cwd=directory, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_middle_failure_and_both_replays(self):
        models = ["notch-presentation", "bad", "record-while-processing"]
        plan = matrix([["group", model, 100] for model in models], set(models))
        group, = plan["include"]
        self.assertEqual(group, dict(group="group", models=models, swift=True, minutes=27))
        steps = {}
        for model in group["models"]:
            directory = self.root / "formal" / model
            directory.mkdir(parents=True)
            (directory / "check.sh").write_text("exit 1" if model == "bad" else "exit 0")
            (directory / "conformance.sh").write_text(f"echo {model} >> replayed")
            result = self.step(model)
            self.assertEqual(result.returncode == 0, model != "bad", result.stderr)
            if result.returncode:
                self.assertRegex(result.stdout, r"bad: FAIL in [0-9.]+ s")
                steps[model] = {"outcome": "failure"}
            else:
                steps[model] = {"outcome": "success", "outputs": {"checked": model}}
        self.assertEqual((self.root / "replayed").read_text().splitlines(), models[::2])
        self.assertEqual((self.root / "out").read_text().splitlines(), ["checked=" + m for m in models[::2]])
        self.assertRegex((self.root / "summary").read_text(), r"bad: FAIL in [0-9.]+ s")
        result = self.step("verify", MODELS=json.dumps(models), STEP_RESULTS=json.dumps(steps))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Failed or missing checks: bad", result.stdout)
        result = self.step("verify", MODELS=json.dumps(models[::2]), STEP_RESULTS=json.dumps(steps))
        self.assertEqual(result.returncode, 0, result.stderr)


class SideBySide(unittest.TestCase):
    fault = None

    def setUp(self):
        SCRATCH.mkdir(parents=True, exist_ok=True)
        temporary = tempfile.TemporaryDirectory(dir=SCRATCH, ignore_cleanup_errors=True)
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name) / "worktree"
        self.control = Path(temporary.name) / "control"
        self.control.mkdir()
        self.model = self.root / "formal" / MODEL
        self.model.mkdir(parents=True)
        for path in (ROOT / "formal").glob("*.py"):
            shutil.copyfile(path, self.root / "formal" / path.name)
        (self.root / "scripts").mkdir()
        shutil.copyfile(SCRIPT, self.root / WRAPPER)
        (self.root / "scripts/press-recorder-seconds.json").write_text(json.dumps(SECONDS))
        if self.fault:
            file, before, after = FAULTS[self.fault][:3]
            source = (self.root / file).read_text()
            assert source.count(before) == 1, f"Fault anchor drift: {self.fault}"
            (self.root / file).write_text(source.replace(before, after))
        (self.root / "formal/tla.jar").write_bytes(b"fake jar")
        (self.root / "formal/tlc.lock.json").write_text(json.dumps(dict(
            version="fake", path="tla.jar", sha256=hashlib.sha256(b"fake jar").hexdigest())))
        (self.model / "Toy.tla").write_text("toy")
        # The real script, so the wrapper's idea of it cannot drift.
        shutil.copyfile(ROOT / "formal" / MODEL / "check.sh", self.model / "check.sh")
        for name in NAMES:
            (self.model / f"{name}.cfg").write_text("INVARIANTS Safe\n")
        self.manifest({name: dict(role="mutant", kind="invariant", target="Safe") if name.startswith("Mut")
                       else dict(role="positive", kind="pass", target=None) for name in NAMES})
        java = Path(temporary.name) / "bin/java"
        java.parent.mkdir()
        java.write_text(FAKE_TLC.replace("PYTHON", sys.executable, 1))
        java.chmod(0o755)
        self.env = {**os.environ, "HOME": temporary.name, "CONTROL": str(self.control),
                    "PATH": f"{java.parent}{os.pathsep}{os.environ['PATH']}", "PYTHONDONTWRITEBYTECODE": "1",
                    "GITHUB_OUTPUT": str(self.control / "out"), "GITHUB_STEP_SUMMARY": str(self.control / "summary")}

    def manifest(self, checks):
        (self.model / "checks.json").write_text(json.dumps(dict(
            module="Toy", sources=[], acceptance=["Safe"], checks=checks)))

    def fake_runner(self):
        (self.root / "formal/check-model.py").write_text(FAKE_RUNNER)

    def start(self, limit=4, platform=None, **env):
        # With a platform, check() chooses by itself. The modules it needs are loaded as on this one.
        code = ("import os, subprocess, sys, tempfile; sys.path.insert(0, 'scripts'); "
                + (f"sys.platform = '{platform}'; os.cpu_count = lambda: 2; import formal_groups as groups; " if platform
                   else f"import formal_groups as groups; groups.at_once = lambda model: {limit}; ")
                + f"groups.check('{MODEL}')")
        child = subprocess.Popen([sys.executable, "-B", "-c", code], cwd=self.root, env={**self.env, **env},
                                 stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        self.addCleanup(self.end, child)
        return child

    def end(self, child):
        child.kill()
        child.wait()
        child.stdout.close()
        for pid in self.javas():
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass

    def finish(self, child, green=False):
        try:
            output = child.communicate(timeout=15)[0]
        except subprocess.TimeoutExpired:
            self.fail("the wrapper did not end")
        out = self.control / "out"
        written = out.read_text() if out.exists() else ""
        self.assertEqual(written, f"checked={MODEL}\n" if green else "", output)
        self.assertEqual(child.returncode == 0, green, output)
        return output

    def started(self):
        journal = self.control / "started"
        return journal.read_text().split() if journal.exists() else []

    def javas(self):
        return [int(text) for text in (path.read_text() for path in self.control.glob("running-*")) if text]

    def wait_for(self, count):
        deadline = time.monotonic() + 15
        while len(self.javas()) != count:
            self.assertLess(time.monotonic(), deadline, f"never {count} checks running")
            time.sleep(0.02)
        return self.javas()

    def nothing_left(self, pids):
        for pid in pids:
            with self.subTest(pid=pid), self.assertRaises(ProcessLookupError):
                os.kill(pid, 0)

    def test_every_check_runs_once_and_prints_in_manifest_order(self):
        output = self.finish(self.start(SLOW="Short"), green=True)
        self.assertEqual(sorted(self.started()), sorted(NAMES))
        self.assertEqual(re.findall(r"^--- (\w+), [0-9.]+ s$", output, re.M), NAMES)
        self.assertEqual(re.findall(rf"^{MODEL}/(\w+): ", output, re.M), NAMES)
        self.assertIn(f"all {len(NAMES)} checks ran, 4 at a time", output)

    def test_longest_first_and_unknown_counts_as_long(self):
        self.finish(self.start(limit=1), green=True)
        self.assertEqual(self.started(), ["New", "Long", "Middle", "MutSafe", "Short"])

    def test_never_more_together_than_allowed(self):
        self.finish(self.start(limit=2, SLOW=",".join(NAMES)), green=True)
        self.assertEqual(max(map(int, (self.control / "together").read_text().split())), 2)

    def test_missing_doubled_unknown_or_wrong_verdict(self):
        self.fake_runner()
        long = f"{MODEL}/Long PASS"
        for said, printed in (([], "nothing"), (["Long: PASS", "Long: PASS"], f"{long}, {long}"),
                              (["Long: PASS", "Other: PASS"], f"{long}, {MODEL}/Other PASS"),
                              (["Long: EXPECTED_FAIL"], f"{MODEL}/Long EXPECTED_FAIL")):
            with self.subTest(said=said):
                self.assertIn(f"Wrong verdicts: call Long printed {printed}, expected {long}\n",
                              self.finish(self.start(SAYS=json.dumps({"Long": said}))))
        self.finish(self.start(), green=True)

    def test_verdict_from_another_call(self):
        self.fake_runner()
        new, long = f"{MODEL}/New PASS", f"{MODEL}/Long PASS"
        for said, in_long, in_new in (({"Long": ["New: PASS"], "New": ["Long: PASS"]}, new, long),
                                      ({"Long": ["Long: PASS", "New: PASS"], "New": []}, f"{long}, {new}", "nothing")):
            with self.subTest(said=said):
                self.assertIn(f"Wrong verdicts: call Long printed {in_long}, expected {long}; "
                              f"call New printed {in_new}, expected {new}\n",
                              self.finish(self.start(SAYS=json.dumps(said))))

    def test_failing_check_is_named_and_stops_the_rest(self):
        child = self.start(limit=2, HANG="New", SLOW="Long", BREAK="Long")
        left = self.wait_for(2)
        output = self.finish(child)
        self.assertIn(f"{MODEL}: failed: Long", output)
        self.assertIn(f"{MODEL}: stopped while running: New", output)
        self.assertIn("Unexpected result for Long", output)
        self.assertEqual(sorted(self.started()), ["Long", "New"])
        self.nothing_left(left)

    def test_hanging_check_ends_at_its_own_limit(self):
        runner = self.root / "formal/check-model.py"
        source = runner.read_text()
        self.assertEqual(source.count(f'"{MODEL}": 600'), 1)
        runner.write_text(source.replace(f'"{MODEL}": 600', f'"{MODEL}": 2'))
        output = self.finish(self.start(HANG="Middle"))
        self.assertIn(f"{MODEL}: failed: Middle", output)
        self.assertIn("timed out after 2 seconds", output)
        self.assertEqual(len(self.javas()), 1)
        self.nothing_left(self.javas())

    def test_cancelled_run_leaves_nothing_behind(self):
        for number in (signal.SIGTERM, signal.SIGINT):
            with self.subTest(signal=number):
                child = self.start(limit=3, HANG="New,Long,Middle")
                left = self.wait_for(3)
                child.send_signal(number)
                output = self.finish(child)
                self.assertEqual(child.returncode, 128 + number)
                self.assertIn("stopped while running: New, Long, Middle", output)
                self.nothing_left(left)
                for path in self.control.glob("running-*"):
                    path.unlink()

    def test_cancelled_during_the_last_cleanup(self):
        """Every check has finished, and the signal comes just before the handlers are put back."""
        self.fake_runner()
        wrapper = self.root / WRAPPER
        source, moment = wrapper.read_text(), "        signal.pthread_sigmask(signal.SIG_BLOCK, previous)\n"
        self.assertEqual(source.count(moment), 1)
        for number in (signal.SIGTERM, signal.SIGINT):
            with self.subTest(signal=number):
                wrapper.write_text(source.replace(moment, f"        os.kill(os.getpid(), {int(number)})\n" + moment))
                child = self.start()
                output = self.finish(child)
                self.assertEqual(child.returncode, 128 + number)
                self.assertEqual(re.findall(r"^--- (\w+)", output, re.M), NAMES)

    def test_check_chooses_by_platform_and_cores(self):
        self.assertIn("checks ran, 2 at a time", self.finish(self.start(platform="linux"), green=True))
        (self.control / "out").unlink()
        output = self.finish(self.start(platform="darwin"), green=True)
        self.assertNotIn("at a time", output)
        self.assertEqual(self.started()[len(NAMES):], NAMES)

    def test_java_of_a_killed_runner_is_ended(self):
        child = self.start(limit=1, HANG="New")
        java, = self.wait_for(1)
        os.kill(int(subprocess.check_output(["ps", "-o", "ppid=", "-p", str(java)])), signal.SIGKILL)
        self.assertIn(f"{MODEL}: failed: New", self.finish(child))
        # An orphan is reaped by the system, a moment after its death.
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            try:
                os.kill(java, 0)
            except ProcessLookupError:
                return
            time.sleep(0.02)
        self.fail("java is still running")

    def test_input_changed_between_checks(self):
        self.fake_runner()
        output = self.finish(self.start(limit=1, TOUCH="New"))
        self.assertIn(f"Files changed during checking: formal/{MODEL}/Toy.tla", output)

    def test_empty_or_repeating_manifest(self):
        self.fake_runner()
        whole = (self.model / "checks.json").read_text()
        row = '"Short": {"role": "positive", "kind": "pass", "target": null}, '
        self.assertEqual(whole.count(row), 1)
        (self.model / "checks.json").write_text(whole.replace(row, row + row))
        self.assertIn("Repeated in checks.json: Short", self.finish(self.start()))
        self.manifest({})
        self.assertIn(f"{MODEL} has no checks", self.finish(self.start()))

    def test_check_sh_that_does_more(self):
        with (self.model / "check.sh").open("a") as script:
            script.write(f"python3 -B formal/{MODEL}/conformance.py\n")
        self.assertIn("check.sh does more than run check-model.py", self.finish(self.start()))
        self.assertEqual(self.started(), [])

    def test_only_this_model_on_linux(self):
        self.assertEqual([groups.at_once(MODEL, "linux", cores) for cores in (None, 1, 2, 4, 64)], [1, 1, 2, 4, 4])
        self.assertEqual(groups.at_once(MODEL, "darwin", 14), 0)
        for path in (ROOT / "formal").glob("*/check.sh"):
            if path.parent.name != MODEL:
                self.assertEqual(groups.at_once(path.parent.name, "linux", 4), 0)


class PlantedFaults(unittest.TestCase):
    def test_each_is_caught(self):
        def plant(pair):
            case, result = SideBySide(pair[1]), unittest.TestResult()
            case.fault = pair[0]
            case.run(result)
            return result

        pairs = [(fault, test) for fault, row in FAULTS.items() for test in row[3]]
        with ThreadPoolExecutor(4) as pool:  # Each case has its own folder, and mostly waits.
            for (fault, test), result in zip(pairs, pool.map(plant, pairs)):
                with self.subTest(fault=fault, test=test):
                    self.assertEqual(result.errors, [])
                    self.assertTrue(result.failures, "not caught")
                    self.assertRegex(result.failures[0][1], FAULTS[fault][4])
                    print(f"caught {fault}: {result.failures[0][1].strip().splitlines()[-1][:150]}", flush=True)


if __name__ == "__main__":
    unittest.main()
