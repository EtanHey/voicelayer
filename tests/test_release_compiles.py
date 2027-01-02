"""Real Git objects, invented Actions answers. Run with python3 -B tests/test_release_compiles.py."""
from __future__ import annotations

import contextlib
import io
import os
import re
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import release_compiles as rule
import main_tree_proven as evidence

DIGEST = "e" * 64
GATE = "flow-bar/Sources/VoiceBar/UIE2EGate2245.swift"


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def commit(message, *parents):
    git("add", "-A")
    return git("commit-tree", git("write-tree"), "-m", message, *[arg for p in parents for arg in ("-p", p)])


def listing(key, *items):
    return {"total_count": len(items), key: list(items)}


def green(name):
    return {"name": name, "conclusion": "success"}


class ReleaseProof(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory(dir=ROOT)
        cls.addClassCleanup(temp.cleanup)
        cls.addClassCleanup(os.chdir, os.getcwd())
        os.chdir(temp.name)
        git("init", "-q")
        git("config", "user.email", "fixture@example.invalid")
        git("config", "user.name", "CI")
        for path in (*rule.REVIEWED, *rule.RULES, GATE):
            Path(path).parent.mkdir(parents=True, exist_ok=True)
            if (ROOT / path).is_dir():
                shutil.copytree(ROOT / path, path)
            else:
                shutil.copy2(ROOT / path, path)
        cls.before = commit("before")
        Path("README.md").write_text("merged")
        cls.pr = commit("previous PR", cls.before)
        cls.base = commit("main", cls.before, cls.pr)
        Path("README.md").write_text("docs")
        cls.head = commit("docs", cls.base)
        cls.merge = commit("candidate", cls.base, cls.head)

    def setUp(self):
        self.run = dict(id=1, run_attempt=1, event="push", path=rule.CI, status="completed", conclusion="success",
                        head_sha=self.base, head_branch="main")
        self.steps = [green(name) for name in (*rule.BUILDS, "Release toolchain " + DIGEST, "Swift tests")]
        self.swift = dict(green(rule.SWIFT), steps=self.steps)
        self.jobs = listing("jobs", self.swift)
        self.answers = [listing("workflow_runs", self.run), self.jobs, self.run]

    def prove(self, **changes):
        args = dict(base=self.base, head=self.head, merge=self.merge, digest=DIGEST)
        with patch.object(evidence, "api", side_effect=self.answers):
            return rule.prove(**{**args, **changes})

    def test_docs(self):
        self.assertEqual(self.prove(), "main push 1")

    def test_completed_rerun_cannot_replace_the_checked_attempt(self):
        self.answers[-1] = dict(self.run, run_attempt=2)
        with self.assertRaisesRegex(evidence.Refuse, "run 1 changed"):
            self.prove()

    def test_pending_rerun_as_jobs_return(self):
        requests = []

        def api(path, **query):
            requests.append(path)
            if path == "actions/runs":
                return listing("workflow_runs", self.run.copy())
            if path.endswith("/jobs"):
                self.run.update(run_attempt=2, status="queued", conclusion=None)
                return self.jobs
            self.assertEqual(path, "actions/runs/1")
            return self.run

        with patch.object(evidence, "api", side_effect=api), self.assertRaisesRegex(evidence.Refuse, "run 1 changed"):
            rule.prove(self.base, self.head, self.merge, DIGEST)
        self.assertEqual(requests, ["actions/runs", "actions/runs/1/attempts/1/jobs", "actions/runs/1"])

    def test_inputs_and_modes(self):
        for path in (GATE, "flow-bar/build-app.sh", "flow-bar/Package.swift", ".gitattributes",
                     "scripts/check-voicebar-qa-free.sh", "scripts/check-voicebar-qa-compile.sh", *rule.RULES):
            for change in ("mode", "text"):
                with self.subTest(path=path, change=change):
                    file = Path(path)
                    if change == "mode":
                        file.chmod(file.stat().st_mode ^ 0o111)
                    else:
                        file.write_text("changed")
                    head = commit("changed", self.base)
                    merge = commit("changed merge", self.base, head)
                    git("restore", "--source", self.head, "--staged", "--worktree", path)
                    with self.assertRaisesRegex(evidence.Refuse, "differ"):
                        self.prove(head=head, merge=merge)

    def test_stale_build_script_names_the_pin(self):
        path = "flow-bar/build-app.sh"
        with Path(path).open("a") as script:
            script.write("\n# changed build inputs\n")
        changed = commit("changed build script")
        git("restore", "--source", self.head, "--staged", "--worktree", path)
        with self.assertRaises(evidence.Refuse) as refusal:
            rule.check_scope(changed)
        self.assertIn("Review the build inputs", str(refusal.exception))
        self.assertIn("REVIEWED['flow-bar/build-app.sh']", str(refusal.exception))
        print(f"Expected rejection of changed fixture: {refusal.exception}")

    def test_recheck_scope_even_after_merge(self):
        for path in ("flow-bar/Package.swift", "flow-bar/Package" + "@swift-6.swift",
                     "flow-bar/Sources/a.modulemap", "scripts/.gitattributes", "flow-bar/link"):
            with self.subTest(path=path):
                if path.endswith("/link"):
                    Path(path).symlink_to("../README.md")
                else:
                    Path(path).write_text("external")
                sha = commit("new dependency")
                git("restore", "--source", self.head, "--staged", "--worktree", path)
                with self.assertRaises(evidence.Refuse):
                    rule.check_scope(sha)

    def test_step_proof(self):
        for index in range(3):
            for state in ("failure", "cancelled", "skipped", "missing", "duplicate"):
                with self.subTest(step=index, state=state):
                    steps = self.steps.copy()
                    step = steps.pop(index)
                    if state == "duplicate":
                        steps.extend([step, step])
                    elif state != "missing":
                        steps.append(dict(step, conclusion=state))
                    self.swift["steps"] = steps
                    with self.assertRaisesRegex(evidence.Refuse, "step"):
                        self.prove()

    def test_other_image_or_xcode(self):
        for digest in ("f" * 64, ""):
            with self.assertRaises(evidence.Refuse):
                self.prove(digest=digest)

    def test_run_and_job(self):
        for field, value in (("head_sha", self.head), ("head_branch", "other"), ("event", "pull_request"),
                             ("path", "other"), ("status", "queued"), ("conclusion", "failure")):
            with patch.dict(self.run, {field: value}), self.assertRaises(evidence.Refuse):
                self.prove()
        with patch.dict(self.swift, conclusion="cancelled"), self.assertRaises(evidence.Refuse):
            self.prove()
        with patch.dict(self.jobs, total_count=2), self.assertRaises(evidence.Refuse):
            self.prove()

    def test_main_reused_a_pr(self):
        self.answers[1] = listing("jobs", dict(name=rule.SWIFT, conclusion="skipped"))
        pr = dict(self.run, id=2, event="pull_request", head_sha=self.pr, run_number=2)
        self.answers[2:2] = [
            listing("workflow_runs", pr),
            listing("jobs", green("Tested commit " + self.base), self.swift),
            {"parents": [{"sha": self.before}, {"sha": self.pr}], "tree": {"sha": git("rev-parse", self.base + "^{tree}")}},
            pr,
        ]
        self.assertIn("run 2", self.prove())
        self.answers[-1] = dict(self.run, run_attempt=2, status="queued", conclusion=None)
        with self.assertRaisesRegex(evidence.Refuse, "run 1 changed"):
            self.prove()
        self.answers[-1] = self.run
        self.steps[1]["conclusion"] = "skipped"
        with self.assertRaisesRegex(evidence.Refuse, "without running"):
            self.prove()

    def test_reuse_requires_a_real_build_at_the_end(self):
        prior = dict(self.run, id=3, head_sha=self.before)
        pr = dict(self.run, id=2, event="pull_request", head_sha=self.pr, run_number=2)
        skipped = [dict(green(n), conclusion="skipped") for n in rule.BUILDS]
        steps = skipped + self.steps[2:] + [green("Did main compile these release inputs?")]
        tested = {"parents": [{"sha": self.before}, {"sha": self.pr}],
                  "tree": {"sha": git("rev-parse", self.base + "^{tree}")}}
        self.answers = [
            self.answers[0], listing("jobs", dict(name=rule.SWIFT, conclusion="skipped")),
            listing("workflow_runs", pr),
            listing("jobs", green("Tested commit " + self.base), dict(self.swift, steps=steps)),
            tested, listing("workflow_runs", prior), self.jobs, prior, pr, self.run,
        ]
        self.assertIn("main push 3", self.prove())
        for obj, change in [(prior, dict(conclusion="failure")), (pr, dict(conclusion="failure")),
                            (steps[2], dict(name="Release toolchain " + "b" * 64)),
                            (steps[0], dict(name="missing")), (self.steps[1], dict(conclusion="skipped")),
                            (tested["parents"][0], dict(sha=self.base))]:
            with patch.dict(obj, change), self.assertRaises(evidence.Refuse):
                self.prove()
        original = rule.inputs
        with patch.object(rule, "inputs", lambda sha: "changed" if sha == self.pr else original(sha)), \
                self.assertRaises(evidence.Refuse):
            self.prove()
        with patch.object(rule, "MAX_PUSHES", 1), self.assertRaises(evidence.Refuse):
            self.prove()
        with self.assertRaises(evidence.Refuse):
            rule.prove_push(self.base, DIGEST, {self.base})

    def test_unreadable_writes_no_skip(self):
        output = Path("answer")
        with patch.dict(os.environ, BASE=self.base, HEAD_SHA=self.head, GITHUB_SHA=self.merge,
                        DIGEST=DIGEST, GITHUB_OUTPUT=str(output)), contextlib.redirect_stdout(io.StringIO()):
            for answer in (OSError(), {}, None, {"total_count": 1, "workflow_runs": []}):
                with patch.object(evidence, "api", side_effect=[answer]):
                    rule.main()
                self.assertFalse(output.exists())

    def test_merge_and_head_both_matter(self):
        with self.assertRaisesRegex(evidence.Refuse, "expected PR merge"):
            self.prove(head=self.before)
        path = Path(GATE)
        path.write_text("different")
        head = commit("branch", self.base)
        git("restore", "--source", self.head, "--staged", "--worktree", GATE)
        with self.assertRaisesRegex(evidence.Refuse, "differ"):
            self.prove(head=head, merge=commit("resolved", self.base, head))
        with self.assertRaisesRegex(evidence.Refuse, "differ"):
            self.prove(merge=git("commit-tree", head + "^{tree}", "-m", "resolved", "-p", self.base, "-p", self.head))

    def test_read_set(self):
        # Discover both check scripts from the workflow and follow their source
        # statements. The reviewed object IDs also catch dynamic shell reads,
        # Package.swift changes and new includes in either C target.
        workflow = Path(rule.CI).read_text().split("\n  swift:\n")[1]
        commands = workflow.split("- name: " + rule.BUILDS[0])[1].split("- name: Corpus")[0]
        scripts = re.findall(r"bash (scripts/[\w.-]+)", commands)
        self.assertEqual(len(scripts), 2)
        for script in scripts:
            self.assertIn(script, rule.REVIEWED)
            code = re.sub(r"(?m)^\s*#.*$", "", Path(script).read_text())
            for source in re.findall(r"\bsource (\S+)", code):
                self.assertIn(source, rule.REVIEWED)
        for required in ("flow-bar/Package.swift", "flow-bar/build-app.sh", ".gitattributes"):
            self.assertIn(required, rule.REVIEWED)
        self.assertIn("for config in hide1:0 gate2246:1", Path(scripts[1]).read_text())
        self.assertIn("VOICEBAR_UIE2E_GATE2246_CAPTURE", Path(GATE).read_text())

    def test_wiring(self):
        workflow = Path(rule.CI).read_text().split("\n  swift:\n")[1]
        self.assertIn('git show "$BASE:scripts/$rule.py"', workflow)
        self.assertIn("github.base_ref == 'main'", workflow)
        self.assertIn("python3 -I -B", workflow)
        self.assertEqual(workflow.count("steps.release.outputs.reuse"), 2)
        for name in rule.BUILDS:
            block = workflow.split("- name: " + name)[1].split("\n      - ")[0]
            self.assertIn("steps.release.outputs.reuse != 'true'", block)
        self.assertLess(workflow.index(rule.BUILDS[1]), workflow.index("scripts/test-corpus-cleanup.py"))
        for tool in ("ImageOS", "ImageVersion", "uname -m", "xcodebuild -version", "swift --version",
                     "xcrun --sdk macosx --show-sdk-build-version"):
            self.assertIn(tool, workflow.split('> "$RUNNER_TEMP/release-tools"')[0])
        self.assertIn("Release toolchain ${{ steps.tools.outputs.digest }}", workflow)


if __name__ == "__main__":
    unittest.main()
