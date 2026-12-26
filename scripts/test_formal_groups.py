"""Exercise the Actions commands against temporary stand-ins only."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from formal_groups import matrix

SCRIPT = Path(__file__).resolve().with_name("formal_groups.py")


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


if __name__ == "__main__":
    unittest.main()
