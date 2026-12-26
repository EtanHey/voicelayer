"""Exercise scheduling without starting TLC, Swift or a GitHub runner."""
from contextlib import chdir
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import formal_groups as groups
import main_tree_proven as proof

ROOT = Path(__file__).resolve().parents[1]
MAC = {"notch-presentation", "speech-queue", "record-while-processing"}
ROWS = json.loads((ROOT / "scripts/formal-groups.json").read_text())


class Routing(unittest.TestCase):
    def test_runners(self):
        groups.check_builds(Path("formal"))
        plan = groups.matrix(ROWS, {row[1] for row in ROWS})
        linux, mac = groups.split(plan)
        self.assertEqual(set(mac), MAC)
        self.assertEqual({row["group"] for row in linux["include"]}, {
            "short", "ptt-silence-timeout", "list-delivery", "playback-session",
            "record-while-processing-runtime",
        })
        for model, entry in mac.items():
            self.assertEqual(entry["include"][0]["models"], [model])

    def test_matrix_outputs(self):
        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp) / "output"
            result = subprocess.run(
                [sys.executable, "-B", groups.__file__, "matrix", "refs/heads/main", "[]"],
                env={"GITHUB_OUTPUT": str(output), "GITHUB_STEP_SUMMARY": str(Path(temp) / "summary")},
                capture_output=True, text=True,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            entries = dict(line.split("=", 1) for line in output.read_text().splitlines())
            self.assertEqual(len(json.loads(entries["matrix"])["include"]), 5)
            self.assertEqual(set(entries) - {"matrix"}, MAC)

    def test_new_swift_build(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp) / "new"
            directory.mkdir()
            (directory / "check.sh").write_text("exec swift build --package-path flow-bar")
            with self.assertRaisesRegex(ValueError, "new"):
                groups.check_builds(Path(temp))

    def test_changed_paths(self):
        source = "flow-bar/Sources/VoiceBarUI/VoiceBarNotchPresentationModel.swift"
        self.assertEqual(groups.affected([source]), {"notch-presentation"})
        self.assertEqual(groups.affected(["formal/speech-queue/check.sh"]), {"speech-queue"})
        self.assertEqual(groups.affected(["src/tts.ts"]), {"speech-queue"})
        self.assertEqual(groups.affected(["docs/index.md"]), set())
        for path in ("formal/tlc.sh", "formal/vendor/tools.jar", "scripts/formal_groups.py",
                     "scripts/formal-groups.json", ".github/workflows/formal.yml",
                     "src/input.ts", "src/recognizer-worker.ts", "src/stt.ts", "src/whisper.cpp", "src/parakeet-worker.ts"):
            self.assertEqual(groups.affected([path]), MAC, path)

    def test_merge_uses_current_main_as_first_parent(self):
        def git(*args):
            subprocess.run(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                            "-c", "commit.gpgsign=false", *args], check=True, capture_output=True)

        ref = "refs/pull/4/merge"
        with tempfile.TemporaryDirectory() as temp, chdir(temp):
            git("init", "-b", "main")
            for model in MAC:
                path = Path("formal") / model / "checks.json"
                path.parent.mkdir(parents=True)
                path.write_bytes((ROOT / path).read_bytes())
            git("add", "formal")
            git("commit", "-m", "Base")
            git("switch", "-c", "topic")
            Path("formal/notch-presentation/check.sh").touch()
            git("add", "formal")
            git("commit", "-m", "PR changes notch only")
            git("switch", "main")
            Path("formal/speech-queue/check.sh").touch()
            git("add", "formal")
            git("commit", "-m", "Main changes speech only")
            self.assertEqual(groups.selected(ref, []), MAC)
            git("merge", "--no-edit", "topic")
            self.assertEqual(groups.selected(ref, []), {"notch-presentation"})
            self.assertEqual(groups.selected(ref, ["mac-models"]), MAC)
            self.assertEqual(groups.selected("refs/heads/main", []), MAC)
            self.assertEqual(groups.selected("refs/tags/v2", []), MAC)
            Path("formal/speech-queue/checks.json").write_text("invalid")
            self.assertEqual(groups.selected(ref, []), MAC)

    def test_git_error(self):
        with patch.object(subprocess, "check_output", side_effect=subprocess.CalledProcessError(1, "git")):
            self.assertEqual(groups.selected("refs/pull/4/merge", []), MAC)

    def test_skipped_mac_job_prevents_main_reuse(self):
        workflow = ".github/workflows/formal.yml"
        run = dict(path=workflow, event="pull_request", head_sha="head", id=7, run_number=1,
                   status="completed", conclusion="success")
        jobs = [{"name": "Tested commit " + "a"*40}]
        for group in dict.fromkeys(row[0] for row in ROWS):
            steps = ["Check " + model for key, model, _ in ROWS if key == group]
            jobs.append(dict(name=f"TLC and conformance ({group})", conclusion="success",
                             steps=[dict(name=s, conclusion="success") for s in steps + ["Verify every model ran"]]))
        answers = [dict(workflow_runs=[run], total_count=1), dict(jobs=jobs, total_count=len(jobs)),
                   dict(parents=[{"sha": "base"}, {"sha": "head"}], tree={"sha": "tree"})]
        files = "\n".join(f"formal/{model}/check.sh" for _, model, _ in ROWS)
        for skipped in (False, True):
            if skipped:
                next(job for job in jobs if "(notch-presentation)" in job["name"])["conclusion"] = "skipped"
            with patch.object(proof, "api", side_effect=answers), patch.object(proof, "git", side_effect=[
                "merge base head", "same", "same", "same", "tree", files, json.dumps(ROWS)
            ]):
                if skipped:
                    with self.assertRaisesRegex(proof.Refuse, "notch-presentation.*skipped"):
                        proof.prove(workflow, "merge", "base")
                else:
                    self.assertIn("all 8 job", proof.prove(workflow, "merge", "base"))


if __name__ == "__main__":
    unittest.main()
