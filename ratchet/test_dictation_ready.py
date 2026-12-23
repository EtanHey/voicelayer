"""Receipt check for dictation-ready-le20s: every failure mode, on a throwaway git repo.

Unit evidence only (ratchet rule 6): these fixtures prove the check refuses bad receipts;
the row's number comes from the M1 bench.
"""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("dictation_ready", Path(__file__).with_name("dictation_ready.py"))
dr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dr)

SCRATCH = Path(__file__).resolve().parents[1] / ".build.noindex" / "test-dictation-ready"
CLIPS = [dict(id="synthetic-0", seconds=3.0), dict(id="synthetic-1", seconds=12.5),
         dict(id="synthetic-2", seconds=18.0), dict(id="synthetic-3", seconds=25.0),
         dict(id="synthetic-4", seconds=50.0)]
LE20 = ["synthetic-0", "synthetic-1", "synthetic-2"]
MODELS = dict(recognizer="parakeet", parakeet_sha256="a" * 64, qwen_revision="b" * 40,
              polish_model="mlx-community/Qwen3-4B-Instruct-2507-4bit", stop="physical")
PINS = {k: MODELS[k] for k in ("recognizer", "parakeet_sha256", "qwen_revision", "stop")}


def take(clip, value, start_wall=1_000_000.0):
    clip_ms = clip["seconds"] * 1000
    end = start_wall + clip_ms - 15
    release = end + 4
    return dict(id=clip["id"], release_to_ready_ms=value, release_wall_ms=release, ready_wall_ms=release + value,
                first_pcm_wall_ms=start_wall, clip_end_wall_ms=end,
                clip_bytes_emitted=round(clip["seconds"] * 32000), polish_status="applied",
                plain=dict(added=0, lost=0), reference=dict(added=0, missing=0), load1=3.0, tree_rss_mb=4000)


def receipt_for(repo, sha, values=None, passes=1, load=3.0, **overrides):
    values = values or {c["id"]: 600.0 + 10 * i for i, c in enumerate(CLIPS)}
    runs = []
    for index in range(passes):
        chosen = CLIPS if index == 0 else [c for c in CLIPS if c["id"] in LE20]
        runs.append(dict(load1_before=load, load1_after=load, takes=[take(c, values[c["id"]]) for c in chosen]))
    per_pass = [dr.p50([t["release_to_ready_ms"] for t in r["takes"] if t["id"] in LE20]) for r in runs]
    git = dr.Git(repo)
    data = dict(row=dr.ROW, schema=dr.SCHEMA, measured_sha=sha, closure_sha256=dr.closure(git, sha)["sha256"],
                closure_files=1, dirty=False, host=dict(cpu="Apple M1 Pro", memory_bytes=32 << 30),
                models=dict(MODELS), polish="on", complete=True, loaded=load > 12, measured_at="2026-12-23T12:00:00Z",
                passes=runs, value_ms=dr.p50(per_pass))
    data.update(overrides)
    return data


class Repo:
    def __init__(self):
        SCRATCH.mkdir(parents=True, exist_ok=True)
        self.path = Path(tempfile.mkdtemp(prefix="repo-", dir=SCRATCH))
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        self.env.update(GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@example.invalid",
                        GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@example.invalid")
        self.git("init", "-q", "-b", "main")
        files = {
            "scripts/bench-dictation-m1.ts": 'import { x } from "./dictation-realtime";\n',
            "scripts/dictation-realtime.ts": 'import { y } from "../src/input";\nexport const x = 1;\n',
            "src/socket-handlers.ts": 'import "./input";\n',
            "src/recording-input-device-helper.ts": "export {};\n",
            "src/input.ts": 'import { z } from "./stt-polish";\nexport const y = 1;\n',
            "src/stt-polish.ts": 'export const DEFAULT_POLISH_MODEL = "mlx-community/Qwen3-4B-Instruct-2507-4bit";\n',
            "src/tts.ts": "export const unrelated = 1;\n",
            "scripts/dictation-manifest.json": json.dumps(CLIPS),
            "package.json": "{}\n",
            "README.md": "fixture\n",
            dr.CONFIG: json.dumps(dict(row=dr.ROW, ceiling_ms=None, ceiling_receipt=None, pins=None)),
        }
        for name, text in files.items():
            self.write(name, text)
        self.commit("base")

    def git(self, *args):
        return subprocess.run(["git", "-C", str(self.path), *args], env=self.env, check=True,
                              capture_output=True).stdout.decode().strip()

    def write(self, name, text):
        target = self.path / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text)

    def commit(self, message):
        self.git("add", "-A")
        self.git("commit", "-q", "-m", message)
        return self.git("rev-parse", "HEAD")

    def receipt(self, data, name=None):
        name = name or f"{dr.RECEIPT_DIR}/{dr.ROW}-{data['measured_sha'][:12]}.json"
        self.write(name, json.dumps(data))
        return self.commit("receipt")

    def config(self, **values):
        current = json.loads((self.path / dr.CONFIG).read_text())
        current.update(values)
        self.write(dr.CONFIG, json.dumps(current))
        return self.commit("config")


class DictationReadyTests(unittest.TestCase):
    def setUp(self):
        self.repo = Repo()
        self.git = dr.Git(self.repo.path)
        self.base = self.repo.git("rev-parse", "HEAD")

    def tearDown(self):
        shutil.rmtree(self.repo.path)

    def judge(self, ref="HEAD", base=None):
        return dr.check(self.git, ref, base)

    def pinned(self, ceiling=1000):
        return self.repo.config(pins=PINS, ceiling_ms=ceiling)

    def assertFailure(self, result, prefix):
        self.assertEqual(result["status"], "FAIL", result)
        self.assertTrue(any(f.startswith(prefix) for f in result["failures"]), result["failures"])

    def test_closure_follows_imports_and_ignores_unrelated_files(self):
        files = dr.closure(self.git, "HEAD")["files"]
        self.assertIn("src/stt-polish.ts", files)
        self.assertIn("scripts/dictation-manifest.json", files)
        self.assertNotIn("src/tts.ts", files)
        self.assertNotIn("README.md", files)
        self.assertNotIn(dr.CONFIG, files)

    def test_missing_receipt_fails(self):
        self.assertFailure(self.judge(), "missing")

    def test_complete_receipt_without_a_ceiling_is_not_a_pass(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base))
        result = self.judge()
        self.assertEqual(result["status"], "NO-CEILING", result)
        self.assertEqual(dr.EXIT[result["status"]], 3)
        self.assertEqual(result["value_ms"], 610.0)

    def test_pinned_receipt_within_ceiling_passes_and_reports_information_groups(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base))
        self.pinned()
        result = self.judge()
        self.assertEqual(result["status"], "PASS", result)
        self.assertEqual(result["groups"]["20to40"], dict(n=1, p50=630.0))
        self.assertEqual(result["groups"]["gt40"], dict(n=1, p50=640.0))
        self.assertEqual(result["plain_words"], dict(added=0, lost=0))

    def test_over_ceiling_fails(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base))
        self.pinned(ceiling=605)
        self.assertFailure(self.judge(), "over-ceiling")

    def test_closure_change_makes_the_receipt_stale(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base))
        self.pinned()
        self.repo.write("src/stt-polish.ts", self.repo.path.joinpath("src/stt-polish.ts").read_text() + "// slower\n")
        self.repo.commit("touch polish")
        self.assertFailure(self.judge(), "stale")

    def test_unrelated_change_keeps_the_receipt(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base))
        self.pinned()
        self.repo.write("src/tts.ts", "export const unrelated = 2;\n")
        self.repo.commit("unrelated")
        self.assertEqual(self.judge()["status"], "PASS")

    def test_wrong_models_fail(self):
        self.pinned()
        bad = dict(MODELS, parakeet_sha256="c" * 64)
        self.repo.receipt(receipt_for(self.repo.path, self.base, models=bad))
        self.assertFailure(self.judge(), "wrong-model: parakeet_sha256")
        other = dict(MODELS, polish_model="mlx-community/other")
        self.repo.receipt(receipt_for(self.repo.path, self.base, models=other, measured_at="2026-12-24"))
        self.assertFailure(self.judge(), "wrong-model: polish model")

    def test_unpolished_take_fails(self):
        data = receipt_for(self.repo.path, self.base)
        data["passes"][0]["takes"][0]["polish_status"] = "unavailable"
        self.repo.receipt(data)
        self.assertFailure(self.judge(), "wrong-model: take")

    def test_wrong_host_fails(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base, host=dict(cpu="Apple M4 Max")))
        self.assertFailure(self.judge(), "wrong-host")

    def test_smoke_and_partial_receipts_fail(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base, complete=False))
        self.assertFailure(self.judge(), "incomplete")
        data = receipt_for(self.repo.path, self.base, measured_at="2026-12-24")
        data["passes"][0]["takes"] = data["passes"][0]["takes"][:1]
        data["value_ms"] = 600.0
        self.repo.receipt(data)
        self.assertFailure(self.judge(), "incomplete: pass 0")

    def test_dirty_receipt_fails(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base, dirty=True))
        self.assertFailure(self.judge(), "dirty")

    def test_closure_digest_must_match_its_own_commit(self):
        self.repo.write("src/input.ts", "export const y = 2;\n")
        changed = self.repo.commit("change")
        forged = receipt_for(self.repo.path, self.base, closure_sha256=dr.closure(self.git, changed)["sha256"])
        self.repo.receipt(forged)
        self.assertFailure(self.judge(), "forged")

    def test_clock_started_at_clip_start_fails(self):
        data = receipt_for(self.repo.path, self.base)
        for t in data["passes"][0]["takes"]:
            t["release_to_ready_ms"] = t["ready_wall_ms"] - t["first_pcm_wall_ms"]
        data["value_ms"] = dr.p50([t["release_to_ready_ms"] for t in data["passes"][0]["takes"] if t["id"] in LE20])
        self.repo.receipt(data)
        self.assertFailure(self.judge(), "timing: take synthetic-0 clock does not start at key release")

    def test_pre_fed_or_early_release_fails(self):
        data = receipt_for(self.repo.path, self.base)
        first = data["passes"][0]["takes"][0]
        first["first_pcm_wall_ms"] = first["clip_end_wall_ms"] - 100
        second = data["passes"][0]["takes"][1]
        second["release_wall_ms"] = second["clip_end_wall_ms"] - 500
        second["ready_wall_ms"] = second["release_wall_ms"] + second["release_to_ready_ms"]
        self.repo.receipt(data)
        failures = self.judge()["failures"]
        self.assertIn("timing: take synthetic-0 clip was not played at real-time pace", failures)
        self.assertIn("timing: take synthetic-1 released before its clip finished playing", failures)

    def test_lost_or_added_words_against_the_plain_path_fail(self):
        data = receipt_for(self.repo.path, self.base)
        data["passes"][0]["takes"][3]["plain"] = dict(added=1, lost=2)
        self.repo.receipt(data)
        self.assertFailure(self.judge(), "words: real-time path added 1 and lost 2")

    def test_loaded_run_needs_three_passes(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base, load=13.0))
        self.assertFailure(self.judge(), "loaded")
        self.repo.receipt(receipt_for(self.repo.path, self.base, passes=3, load=13.0, measured_at="2026-12-24"))
        self.assertEqual(self.judge()["status"], "NO-CEILING")

    def test_recorded_value_must_match_its_takes(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base, value_ms=1.0))
        self.assertFailure(self.judge(), "malformed: recorded value")

    def test_unrelated_pull_request_is_inherited_without_any_receipt(self):
        self.repo.git("switch", "-q", "-c", "topic")
        self.repo.write("src/tts.ts", "export const unrelated = 3;\n")
        self.repo.commit("unrelated")
        result = self.judge(base="main")
        self.assertEqual(result["status"], "INHERITED", result)
        self.assertEqual(result["base_status"], "FAIL")

    def test_pull_request_touching_the_closure_needs_its_own_receipt(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base))
        self.pinned()
        self.repo.git("switch", "-q", "-c", "topic")
        self.repo.write("src/input.ts", 'import { z } from "./stt-polish";\nexport const y = 3;\n')
        measured = self.repo.commit("faster")
        result = self.judge(base="main")
        self.assertFailure(result, "stale")
        self.assertEqual(result["closure_changed"], ["src/input.ts"])
        self.repo.receipt(receipt_for(self.repo.path, measured, measured_at="2026-12-24"))
        self.assertEqual(self.judge(base="main")["status"], "PASS")

    def test_loosening_the_ceiling_fails(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base))
        self.pinned(ceiling=700)
        self.repo.git("switch", "-q", "-c", "topic")
        self.repo.config(ceiling_ms=800)
        self.assertFailure(self.judge(base="main"), "loosened")

    def test_set_ceiling_reads_the_value_from_the_named_receipt(self):
        data = receipt_for(self.repo.path, self.base)
        self.repo.receipt(data)
        name = self.repo.path / dr.RECEIPT_DIR / f"{dr.ROW}-{self.base[:12]}.json"
        config = dr.set_ceiling(self.git, name)
        self.assertEqual(config["pins"], PINS)
        self.assertIsNone(config["ceiling_ms"])
        self.repo.commit("ceiling")
        result = self.judge()
        self.assertEqual((result["status"], result["ceiling_ms"]), ("PASS", 610.0))
        self.repo.config(ceiling_ms=500)
        with self.assertRaisesRegex(RuntimeError, "loosen"):
            dr.set_ceiling(self.git, name, ceiling_ms=900)


if __name__ == "__main__":
    unittest.main()
