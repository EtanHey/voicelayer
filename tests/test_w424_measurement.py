"""Offline caller probes. No SSH, recorder, model or scoring dependencies."""
import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import Mock, patch

from voice_coach import loop

ROOT = Path(__file__).resolve().parents[1]


def load(relative):
    spec = importlib.util.spec_from_file_location("fixture_cli", ROOT / relative)
    module = importlib.util.module_from_spec(spec)
    with patch.object(sys, "path", sys.path.copy()):
        spec.loader.exec_module(module)
    return module


class ShardStaging(unittest.TestCase):
    def stage(self, interrupt):
        shard = load("scripts/ui-e2e-shard.py")
        guest = set()
        transfers = []

        def ssh(destination, args, **kwargs):
            self.assertEqual(destination, "admin@fake.invalid")
            if args[0] == "mkdir":
                guest.add(args[1])
            elif args[0] == "tar":
                self.assertIn(args[2], guest)
                transfers.append(args[2])
                if interrupt:
                    raise TimeoutError("interrupted after first file")
            elif args[0] == "rm":
                guest.remove(args[-1])
            else:
                self.assertEqual(args[0], "env")
            return NS(returncode=0, stderr="")

        shard.command = Mock(return_value=NS(stdout="fake.invalid"))
        shard.ssh = ssh
        transport = patch.object(shard.io, "ssh", ssh)
        transport.start()
        self.addCleanup(transport.stop)
        shard.collect_remote = lambda dest, src, target, python: target.write_text("[]")
        shard.collect_tests = lambda *args: []
        env = dict(id="fixture", kind="guest", pointer_ok=True, vm="fake",
                   tart_home="unused", developer_dir="unused")
        with tempfile.TemporaryDirectory() as root, patch.object(
            shard.shutil, "disk_usage", return_value=NS(free=shard.DISK_FLOOR + 1024)
        ):
            payload = Path(root, "payload")
            payload.mkdir()
            (payload / "first").write_text("fixture")
            try:
                result = shard.environment({"heavy": "fake"}, env, root, ["hide1"])
            except TimeoutError as error:
                result = {"exit": 1, "error": str(error)}
            self.assertEqual(len(transfers), 1)
            self.assertEqual(result["exit"], int(interrupt))
            if interrupt:
                self.assertTrue(not guest or transfers[0] in str(result),
                                "partial guest directory neither reclaimed nor reported")

    def test_successful_transfer(self):
        self.stage(False)

    def test_1_20_interrupted_transfer(self):
        self.stage(True)


class CoachRetry(unittest.TestCase):
    def drive(self, failure):
        calls = []
        delays = []

        def rec(args, **kwargs):
            self.assertEqual(args[0], "rec")
            if calls:
                raise KeyboardInterrupt  # bound the next iteration, even on a tight retry
            calls.append(args[6])
            return NS(returncode=int(failure), stderr=b"device unavailable")

        with tempfile.TemporaryDirectory() as root, patch.object(tempfile, "tempdir", root), \
                patch("voice_coach.audio.subprocess.run", side_effect=rec), \
                patch.object(loop, "speak"), patch.object(loop, "transcribe", return_value="") as decode, \
                patch("time.sleep", side_effect=delays.append):
            retried = False
            try:
                loop.run()
            except KeyboardInterrupt:
                retried = True
            self.assertEqual(len(calls), 1)
            self.assertFalse(Path(calls[0]).exists())
            if failure:
                decode.assert_not_called()
                self.assertTrue(not retried or sum(delays) > 0, "immediate recorder retry")
            else:
                decode.assert_called_once_with(calls[0])

    def test_successful_recording(self):
        self.drive(False)

    def test_2_18_failed_open(self):
        self.drive(True)


class EvaluationExit(unittest.TestCase):
    def evaluate(self, failure):
        # Import only the CLI. All optional evaluation dependencies are stand-ins.
        deps = {name: Mock() for name in ("backends", "datasets", "metrics", "report", "eval_corrector")}
        with patch.dict(sys.modules, deps):
            cli = load("eval/eval_stt.py")
        with tempfile.TemporaryDirectory() as root:
            cli.PROJECT_ROOT = cli.EVAL_DIR = root
            sample = Path(root, "sample")
            sample.write_text("fixture")
            baseline = Path(root, "baseline-results.json")
            baseline.write_text("old")
            cli.load_dataset.return_value = [NS(id="fake", language="en", source="fixture",
                                                reference_text="word", duration_ms=10, audio_path=str(sample))]
            cli.load_real_recordings.return_value = []
            cli.save_dataset_manifest.side_effect = lambda rows, path: Path(path).write_text("new")
            transcribe = Mock(return_value=("word", 1), side_effect=NotImplementedError if failure else None)
            cli.get_available_backends.return_value = [NS(name="wispr", transcribe=transcribe)]
            cli.compute_metrics.return_value = NS(wer=0, cer=0)
            cli.aggregate_metrics.return_value = NS(backend="wispr", mean_wer=0, mean_cer=0,
                                                    mean_latency_ms=1, num_samples=1)
            cli.generate_json_results.return_value = "{}"
            cli.generate_baseline_report.return_value = "report"
            code = 0
            with patch.object(sys, "argv", ["eval_stt.py", "--backend", "wispr", "--output-dir", root]):
                try:
                    cli.main()
                except SystemExit as error:
                    code = error.code
            transcribe.assert_called_once_with(str(sample), "en")
            self.assertEqual(Path(root, "dataset-manifest.json").read_text(), "new")
            if failure:
                self.assertNotIn(code, (None, 0), "all samples failed but CLI returned success")
            else:
                self.assertEqual(code, 0)
                self.assertEqual(baseline.read_text(), "{}")

    def test_successful_sample(self):
        self.evaluate(False)

    def test_2_23_no_results(self):
        self.evaluate(True)
