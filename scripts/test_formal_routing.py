"""Exercise scheduling without starting TLC, Swift or a GitHub runner."""
from copy import deepcopy
import json
import os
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
sys.path.insert(0, str(ROOT / "formal/speech-queue"))
import f5_checks

PARTS = ["speech-queue-isolated", *(f"speech-queue-cross-{i}" for i in range(1, 5))]


class Routing(unittest.TestCase):
    def test_speech_jobs_check_the_actual_checkout(self):
        workflow = (ROOT / ".github/workflows/formal.yml").read_text()
        setup = workflow.split("id: setup", 1)[1].split("- name: Check speech-queue", 1)[0]
        self.assertIn('test "$(git rev-parse HEAD)" = "$GITHUB_SHA"', setup)
        self.assertIn("FORMAL_GROUP: ${{ matrix.group }}", workflow)
        # Static matrix names observed in GitHub run 51983504546, including truncation.
        observed = {
            "notch-presentation": "TLC and conformance (notch-presentation) (notch-presentation, notch-presentation, true, 15)",
            "speech-queue": "TLC and conformance (speech-queue) (speech-queue, speech-queue, true, 66)",
            "record-while-processing": "TLC and conformance (record-while-processing) (record-while-processing, record-while-processing, ...",
        }
        _, mac = groups.split(groups.matrix(ROWS, {row[1] for row in ROWS}))
        for key, old in observed.items():
            with self.subTest(key=key):
                template = workflow.split(f"\n  {key}:\n    name: ")[1].splitlines()[0]
                group = mac[key]["include"][0]["group"]
                expected = "speech-queue-replay" if key == "speech-queue" else key
                # Static job names get the matrix suffix. Dynamic names are used verbatim.
                actual = (template.replace("${{ matrix.group }}", group)
                          if "${{ matrix.group }}" in template else template + old[old.index(") ") + 1:])
                self.assertEqual(actual, f"TLC and conformance ({expected})")

    def test_delegated(self):
        for path in ("formal/record-while-processing-runtime/conformance.py",
                     "formal/ptt-silence-timeout/check.sh", "src/recording-pause.ts"):
            with self.subTest(path=path):
                self.assertIn("record-while-processing", groups.affected([path]))

    def test_cross_partition(self):
        plan = f5_checks.cross_shards()
        self.assertEqual(sorted(name for shard in plan.values() for name in shard), sorted(f5_checks.MUTANTS))
        for duplicate in (False, True):
            broken = deepcopy(plan)
            name = broken["cross-1"].pop()
            if duplicate:
                broken["cross-1"].extend([name, name])
            with self.assertRaises(ValueError):
                f5_checks.validate_shards(broken)

    def test_runners(self):
        groups.check_builds(Path("formal"))
        plan = groups.matrix(ROWS, {row[1] for row in ROWS})
        linux, mac = groups.split(plan)
        self.assertEqual(set(mac), MAC)
        self.assertEqual({row["group"] for row in linux["include"]}, {
            "short", "medium", "list-delivery", "playback-session",
            "press-recorder", *PARTS,
        })
        self.assertEqual(len(linux["include"]), 10)
        by_group = {row["group"]: row["models"] for row in linux["include"]}
        self.assertEqual(by_group["press-recorder"], ["press-recorder"])
        self.assertIn("lost-connection", by_group["short"])
        self.assertEqual(sorted(by_group["medium"]), ["ptt-silence-timeout", "record-while-processing-runtime"])
        self.assertTrue(all(not row["swift"] for row in linux["include"]))
        self.assertEqual(mac["speech-queue"]["include"][0]["group"], "speech-queue-replay")
        skipped, other = groups.split(plan, MAC - {"speech-queue"})
        self.assertNotIn("speech-queue", other)
        self.assertFalse(any("speech-queue" in row["models"] for row in skipped["include"]))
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
            self.assertEqual(len(json.loads(entries["matrix"])["include"]), 10)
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
        self.addCleanup(os.chdir, os.getcwd())
        with tempfile.TemporaryDirectory() as temp:
            os.chdir(temp)
            git("init", "-b", "main")
            for model in MAC | {"record-while-processing-runtime", "ptt-silence-timeout"}:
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

    def test_main_reuse_requires_every_part_once_on_same_tree(self):
        workflow = ".github/workflows/formal.yml"
        run = dict(path=workflow, event="pull_request", head_sha="head", id=7, run_number=1,
                   run_attempt=1, status="completed", conclusion="success")
        jobs = [{"name": "Tested commit " + "a"*40}]
        for group in dict.fromkeys(row[0] for row in ROWS):
            steps = ["Check " + model for key, model, _ in ROWS if key == group]
            jobs.append(dict(name=f"TLC and conformance ({group})", conclusion="success",
                             steps=[dict(name=s, conclusion="success") for s in steps + ["Verify every model ran"]]))
        answers = [dict(workflow_runs=[run], total_count=1), dict(jobs=jobs, total_count=len(jobs)),
                   dict(parents=[{"sha": "base"}, {"sha": "head"}], tree={"sha": "tree"}), run]
        files = "\n".join(f"formal/{model}/check.sh" for _, model, _ in ROWS)
        def prove(tree="tree"):
            with patch.object(proof, "api", side_effect=answers), patch.object(proof, "git", side_effect=[
                "merge base head", "same", "same", "same", tree, files, json.dumps(ROWS)
            ]):
                return proof.prove(workflow, "merge", "base")
        with self.assertRaises(proof.Refuse):
            prove()  # Old unsplit job alone.
        replay = next(job for job in jobs if "(speech-queue)" in job["name"])
        replay["name"] = "TLC and conformance (speech-queue-replay)"
        for part in PARTS:
            jobs.append(dict(deepcopy(replay), name=f"TLC and conformance ({part})"))
        answers[1]["total_count"] = len(jobs)
        self.assertIn("all 13 job", prove())
        with self.assertRaisesRegex(proof.Refuse, "other files"):
            prove("other-tree")
        answers[3] = dict(run, run_attempt=2)
        with self.assertRaisesRegex(proof.Refuse, "changed during verification"):
            prove()
        answers[3] = run
        for job in list(jobs):
            if not any(model in job["name"] for model in ("speech-queue", "notch-presentation")):
                continue
            for change in ("missing", "duplicate", "skipped", "step"):
                altered = deepcopy(jobs)
                target = altered[jobs.index(job)]
                if change == "missing":
                    altered.remove(target)
                elif change == "duplicate":
                    altered.append(target)
                elif change == "skipped":
                    target["conclusion"] = "skipped"
                else:
                    target["steps"][0]["conclusion"] = "skipped"
                answers[1] = dict(jobs=altered, total_count=len(altered))
                with self.subTest(job=job["name"], change=change), self.assertRaises(proof.Refuse):
                    prove()


if __name__ == "__main__":
    unittest.main()
