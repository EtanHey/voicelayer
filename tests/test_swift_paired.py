"""Synthetic results only. Requires the reference commit in local git history."""
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import swift_paired as bench


class Accounting(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        source = self.root / "reference.py"
        source.write_bytes(subprocess.check_output(
            ["git", "show", bench.REFERENCE + ":scripts/swift_groups.py"], cwd=ROOT))
        spec = importlib.util.spec_from_file_location("reference", source)
        self.runner = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.runner)
        binary = self.root / "VoiceBarPackageTests.xctest/Contents/MacOS/VoiceBarPackageTests"
        binary.parent.mkdir(parents=True)
        binary.write_bytes(b"fixture")
        self.binary = binary
        self.cases = ["VoiceBarUITests.NotchSurfaceHostedFlowTests/testA",
                      "VoiceBarUITests.SettingsPolishS5Tests/testB",
                      "VoiceBarUITests.PasteFeedbackLayoutTests/testC",
                      "VoiceBarTests.NewTests/testD", self.runner.KEEPALIVE]

    def stream(self, name, cmd):
        lines = [f"Test Case '-[{case.replace('/', ' ')}]' passed (0.1 seconds)"
                 for case in cmd[3].split(",")]
        return 0, "\n".join(lines)

    def test_exactly_once_and_zero_exit(self):
        for mode in ("ok", "missing", "duplicate", "failed", "exit"):
            def fake(name, cmd):
                code, text = self.stream(name, cmd)
                if name == "rest":
                    text = {"missing": "", "duplicate": text + "\n" + text,
                            "failed": text.replace("passed", "failed")}.get(mode, text)
                    code = int(mode == "exit")
                return code, text

            with self.subTest(mode=mode), patch.object(self.runner, "stream", fake):
                result = bench.arm(self.runner, self.root, self.cases, 4)
                self.assertEqual(result["valid"], mode == "ok")

    def test_setup_once_and_time_through_accounting(self):
        events = []
        run = self.runner.run

        def timed_run(cases, execute, count):
            events.append(count)
            result = run(cases, execute, count)
            events.append("accounted")
            return result

        ticks = iter([0, 10, 20, 50, 60, 100])

        def clock():
            events.append("clock")
            return next(ticks)

        with patch.object(bench.subprocess, "check_output",
                          side_effect=["\n".join(self.cases), str(self.root)]), \
                patch.object(bench, "machine", return_value="a" * 64), \
                patch.object(bench.time, "monotonic_ns", clock), \
                patch.object(self.runner, "run", timed_run), \
                patch.object(self.runner, "stream", self.stream):
            pair = bench.measure(self.runner, "43")
        self.assertEqual(events, ["clock", "clock", "clock", 4, "accounted", "clock",
                                  "clock", 3, "accounted", "clock"])
        self.assertEqual(pair["setup"], 10)
        self.assertEqual([row["ns"] for row in pair["arms"]], [30, 40])
        self.assertTrue(all(row["valid"] for row in pair["arms"]))

    def test_identity_detects_reordering_and_bundle_changes(self):
        original = bench.identity(self.runner, self.root, self.cases)
        self.assertNotEqual(original, bench.identity(self.runner, self.root, self.cases[::-1]))
        self.binary.write_bytes(b"changed")
        self.assertNotEqual(original, bench.identity(self.runner, self.root, self.cases))


def pair(order, savings=60 * bench.SECOND):
    return dict(ref=bench.REFERENCE, machine="a" * 64, selectors="b" * 64,
                listed=10, bundles="c" * 64, setup=3 * bench.SECOND,
                arms=[dict(groups=n, valid=True, skipped=bench.digest(["T.A/a"]), skip_count=1,
                           ns=900 * bench.SECOND - (savings if n == 4 else 0)) for n in order])


class Verdict(unittest.TestCase):
    def test_boundary_and_direction(self):
        goal = 60 * bench.SECOND
        for left, right, expected in [
            (goal, goal, "pass"),
            (goal + 1, goal + 1, "pass"),
            (goal - 1, goal - 1, "fail"),
            (goal, goal - 1, "inconclusive"),
            (goal - 1, goal + 1, "inconclusive"),
            (goal, 0, "inconclusive"),
            (0, goal, "inconclusive"),
            (0, 0, "fail"),
            (-1, goal, "fail"),
            (goal, -1, "fail"),
        ]:
            with self.subTest(left=left, right=right):
                a, b = pair([3, 4], left), pair([4, 3], right)
                a["setup"] = 1200 * bench.SECOND
                self.assertEqual(bench.compare(json.dumps(a), json.dumps(b))[0], expected)

    def test_invalid_beats_timing(self):
        first = json.dumps(pair([3, 4]))
        b = pair([4, 3])
        for raw in ("", "{", "null", "[]", json.dumps(pair([3, 4])),
                    json.dumps(pair([4])), json.dumps(dict(b, setup=True)),
                    json.dumps(dict(b, selectors="e" * 64)), json.dumps(dict(b, machine="f" * 64))):
            self.assertEqual(bench.compare(first, raw)[0], "inconclusive")
        for change in (dict(valid=False), dict(ns=-1), dict(ns=float("nan")),
                       dict(skipped=bench.digest(["T.A/b"]))):
            other = pair([4, 3])
            other["arms"][0].update(change)
            self.assertEqual(bench.compare(first, json.dumps(other))[0], "inconclusive")
        for row in b["arms"]:
            row["skipped"] = bench.digest(["T.A/b"])
        self.assertEqual(bench.compare(first, json.dumps(b))[0], "inconclusive")


if __name__ == "__main__":
    unittest.main()
