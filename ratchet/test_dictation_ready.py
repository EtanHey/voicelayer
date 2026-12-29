"""Receipt check for dictation-ready-le20s: every failure mode, on a throwaway git repo.

Unit evidence only (ratchet rule 6): these fixtures prove the check refuses bad receipts;
the row's number comes from the M1 bench. DICTATION_READY_MODULE points the suite at another
copy of the checker (used to show these tests fail on an earlier revision).
"""
import contextlib
import copy
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

MODULE = Path(os.environ.get("DICTATION_READY_MODULE") or Path(__file__).with_name("dictation_ready.py"))
spec = importlib.util.spec_from_file_location("dictation_ready", MODULE)
dr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dr)

SCRATCH = Path(__file__).resolve().parents[1] / ".build.noindex" / "test-dictation-ready"
CLIPS = [dict(id="synthetic-0", seconds=3.0), dict(id="synthetic-1", seconds=12.5),
         dict(id="synthetic-2", seconds=18.0), dict(id="synthetic-3", seconds=25.0),
         dict(id="synthetic-4", seconds=50.0)]
LE20 = ["synthetic-0", "synthetic-1", "synthetic-2"]
SECONDS = {c["id"]: c["seconds"] for c in CLIPS}
MODELS = dict(recognizer="parakeet", parakeet_weights_sha256="a" * 64, parakeet_config_sha256="c" * 64,
              parakeet_tokenizer_sha256="9" * 64, qwen_revision="b" * 40, qwen_sha256="d" * 64,
              polish_model="mlx-community/Qwen3-4B-Instruct-2507-4bit", stop="physical")
RUNTIME = dict(bun_version="1.4.5", parakeet_python_sha256="e" * 64, mlx_python_sha256="f" * 64, mlx_lm_version="0.31.3")
SETTINGS = dict(polish=True, warm_prefix=True, smart_chunks=False, outro_gate=True, coherent_paragraphs=False,
                pause_paragraphs=True, chunked_stt=False)
PINS = dict(models={k: v for k, v in MODELS.items() if k != "polish_model"}, runtime=dict(RUNTIME), settings=dict(SETTINGS))


def plan(index):
    chosen = CLIPS if index == 0 else [c for c in CLIPS if c["id"] in LE20]
    offset = (index * 7) % len(chosen)
    return [c["id"] for c in chosen[offset:] + chosen[:offset]]


def take(clip_id, value, start_wall):
    clip_ms = SECONDS[clip_id] * 1000
    end = start_wall + clip_ms - 15
    release = end + 4
    sent = round(SECONDS[clip_id] * 32000) + 9600
    return dict(id=clip_id, release_to_ready_ms=value, release_wall_ms=release, ready_wall_ms=release + value,
                first_pcm_wall_ms=start_wall, clip_end_wall_ms=end, clip_bytes_emitted=round(SECONDS[clip_id] * 32000),
                recorder_bytes_emitted=sent, captured_bytes=sent, stop_ack="accept",
                backend="parakeet-resident", polish_status="applied",
                plain=dict(backend="parakeet-resident", polish_status="applied", added=0, lost=0),
                reference=dict(added=0, missing=0), load1=3.0, tree_footprint_mb=4000)


def summary(data):
    """Recompute the receipt's own totals after a test edits its takes."""
    per_pass, groups, words = [], {"le20": [], "20to40": [], "gt40": []}, dict(added=0, lost=0)
    for run in data["passes"]:
        values = []
        for t in run["takes"]:
            if t.get("id") in SECONDS and isinstance(t.get("release_to_ready_ms"), (int, float)):
                group = dr.group_of(SECONDS[t["id"]])
                groups[group].append(t["release_to_ready_ms"])
                if group == "le20":
                    values.append(t["release_to_ready_ms"])
            plain = t.get("plain") or {}
            for key in ("added", "lost"):
                if isinstance(plain.get(key), int):
                    words[key] += plain[key]
        if values:
            per_pass.append(dr.p50(values))
    data["value_ms"] = dr.p50(per_pass) if per_pass else None
    data["plain_words"] = words
    data["groups"] = {k: dict(n=len(v), p50=dr.percentile(v, .5) if v else None, p90=dr.percentile(v, .9) if v else None)
                      for k, v in groups.items()}
    rss = [t["tree_footprint_mb"] for run in data["passes"] for t in run["takes"] if isinstance(t.get("tree_footprint_mb"), int)]
    data["memory"]["max_tree_footprint_mb"] = max(rss) if rss else None
    return data


def receipt_for(repo, sha, passes=1, load=3.0, **overrides):
    values = {c["id"]: 600.0 + 10 * i for i, c in enumerate(CLIPS)}
    runs, clock = [], 1_000_000.0
    for index in range(passes):
        takes = []
        for clip_id in plan(index):
            takes.append(take(clip_id, values[clip_id], clock))
            clock = takes[-1]["ready_wall_ms"] + 1000
        runs.append(dict(load1_before=load, load1_after=load, takes=takes))
    git = dr.Git(repo)
    data = dict(row=dr.ROW, schema=dr.SCHEMA, measured_sha=sha, closure_sha256=dr.closure(git, sha)["sha256"],
                closure_files=len(dr.closure(git, sha)["files"]), dirty=False, host=dict(cpu="Apple M1 Pro", memory_bytes=32 << 30),
                models=dict(MODELS), runtime=dict(RUNTIME), settings=dict(SETTINGS), polish="on", complete=True,
                loaded=load > 12, measured_at="2026-12-23T12:00:00Z", passes=runs,
                memory=dict(free_percent_before=60, free_percent_after=55, max_tree_footprint_mb=4000))
    for run in runs:
        for t in run["takes"]:
            t["identity_sha256"] = dr.identity_sha256(data)
    summary(data)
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
            "src/socket-handlers.ts": 'import "./input";\nimport "./tts";\n',
            "src/recording-input-device-helper.ts": "export {};\n",
            "src/input.ts": 'import { z } from "./stt-polish";\nexport const y = 1;\n',
            "src/stt-polish.ts": 'export const DEFAULT_POLISH_MODEL = "mlx-community/Qwen3-4B-Instruct-2507-4bit";\n',
            "src/tts.ts": 'import "./tts/markdown-to-speech";\nexport const pause = 1;\n',
            "src/tts/markdown-to-speech.ts": "export const speech = 1;\n",
            "src/unrelated.ts": "export const unrelated = 1;\n",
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
        self.git("commit", "-q", "--allow-empty", "-m", message)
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
        return dr.check(dr.Git(self.repo.path), ref, base)

    def pinned(self, ceiling=1000):
        return self.repo.config(pins=PINS, ceiling_ms=ceiling)

    def assertFailure(self, result, prefix):
        self.assertEqual(result["status"], "FAIL", result)
        self.assertTrue(any(f.startswith(prefix) for f in result["failures"]), result["failures"])

    def edited(self, edit, passes=1, load=3.0, resummarize=True):
        data = receipt_for(self.repo.path, self.base, passes=passes, load=load)
        edit(data)
        if resummarize:
            summary(data)
        self.repo.receipt(data)
        self.pinned()
        return self.judge()

    # -- control ------------------------------------------------------------------------------
    def test_polish_launcher_change_invalidates_current_receipt(self):
        launcher = "src/polish_copy_ahead.py"
        self.repo.write(launcher, "generation = 1\n")
        measured = self.repo.commit("initial polish launcher")
        self.repo.receipt(receipt_for(self.repo.path, measured))
        base = self.pinned()
        self.assertEqual(self.strict()["status"], "PASS")

        self.repo.write(launcher, "generation = 2\n")
        changed = self.repo.commit("change only the polish launcher")
        self.assertNotEqual(dr.closure(self.git, measured)["sha256"], dr.closure(self.git, changed)["sha256"])
        result = self.judge(base=base)
        self.assertEqual(result["status"], "STALE")
        self.assertEqual(result["closure_changed"], [launcher])
        self.assertFailure(self.strict(base=base), "strict")

    def test_closure_follows_imports_and_ignores_unrelated_and_speech_files(self):
        files = dr.closure(self.git, "HEAD")["files"]
        self.assertIn("src/stt-polish.ts", files)
        self.assertIn("src/tts.ts", files)
        self.assertIn("scripts/dictation-manifest.json", files)
        for path in ("src/unrelated.ts", "README.md", dr.CONFIG, "src/tts/markdown-to-speech.ts"):
            self.assertNotIn(path, files)

    def test_every_exclusion_states_its_reason(self):
        for path, reason in dr.EXCLUDED.items():
            self.assertGreater(len(reason), 20, path)

    def test_real_closure_drops_speech_only_files_and_keeps_the_capture_path(self):
        files = dr.closure(dr.Git(), "HEAD")["files"]
        for path in ("src/tts/markdown-to-speech.ts", "scripts/edge-tts-words.py", "src/narration/engines.ts"):
            self.assertNotIn(path, files)
        for path in ("src/input.ts", "src/tts.ts", "src/stt-polish.ts", "src/parakeet-worker.py", "src/f5-capture.ts"):
            self.assertIn(path, files)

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
        self.assertEqual(result["groups"]["20to40"], dict(n=1, p50=630.0, p90=630.0))
        self.assertEqual(result["groups"]["gt40"], dict(n=1, p50=640.0, p90=640.0))

    def test_over_ceiling_fails(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base))
        self.pinned(ceiling=605)
        self.assertFailure(self.judge(), "over-ceiling")

    # -- the seven receipts review round 1 found passing on 99a54ce2d -------------------------
    def test_r1_missing_polish_status_fails(self):
        self.assertFailure(self.edited(lambda d: d["passes"][0]["takes"][0].pop("polish_status")), "malformed: receipt pass 0 take synthetic-0 polish_status missing")

    def test_r1_skipped_polish_fails(self):
        def skip(d):
            d["passes"][0]["takes"][1]["polish_status"] = "skipped"
        self.assertFailure(self.edited(skip), "wrong-model: take synthetic-1 timed path polish skipped")

    def test_r1_opposite_word_errors_cannot_cancel(self):
        def cancel(d):
            d["passes"][0]["takes"][0]["plain"].update(added=1, lost=-1)
            d["passes"][0]["takes"][1]["plain"].update(added=-1, lost=1)
        result = self.edited(cancel)
        self.assertFailure(result, "words: take synthetic-0")
        self.assertTrue(any(f.startswith("words: take synthetic-1") for f in result["failures"]))

    def test_r1_receipt_without_the_long_groups_fails(self):
        def short_only(d):
            d["passes"][0]["takes"] = [t for t in d["passes"][0]["takes"] if t["id"] in LE20]
        self.assertFailure(self.edited(short_only), "incomplete: pass 0 is not its plan")

    def test_r1_numeric_string_timing_fails(self):
        def stringly(d):
            d["passes"][0]["takes"][2]["release_to_ready_ms"] = "620"
        self.assertFailure(self.edited(stringly), "malformed: receipt pass 0 take synthetic-2 release_to_ready_ms has the wrong type")

    def test_r1_extra_text_field_fails(self):
        def text(d):
            d["passes"][0]["takes"][0]["transcript"] = "please move the design review"
        self.assertFailure(self.edited(text), "malformed: receipt pass 0 take synthetic-0 has unnamed field transcript")

    def test_r1_repeated_loaded_pass_counts_once(self):
        def repeat(d):
            d["passes"] = [d["passes"][0]] * 3
        self.assertFailure(self.edited(repeat, load=13.0), "incomplete: pass 1 is not its plan")

    def test_r1_copied_pass_in_the_right_order_is_still_refused(self):
        def replay(d):
            d["passes"][2] = copy.deepcopy(d["passes"][1])
            d["passes"][2]["takes"] = [next(t for t in d["passes"][1]["takes"] if t["id"] == i) for i in plan(2)]
        self.assertFailure(self.edited(replay, passes=3, load=13.0), "repeated: pass 2")

    # -- review round 2 (w23): receipts that passed on d8db68ead ------------------------------
    def test_r2_partial_pins_fail(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base, models=dict(MODELS, parakeet_weights_sha256="c" * 64),
                                      settings=dict(SETTINGS, smart_chunks=True)))
        self.repo.config(pins=dict(models=dict(recognizer="parakeet")), ceiling_ms=1000)
        with self.assertRaisesRegex(RuntimeError, "full typed set"):
            self.judge()
        self.repo.config(pins=dict(PINS, settings=dict(SETTINGS, polish="yes")), ceiling_ms=1000)
        with self.assertRaisesRegex(RuntimeError, "full typed set"):
            self.judge()

    def test_r2_group_summaries_are_exact_numbers_recomputed_from_the_takes(self):
        for name, edit in (("text", lambda d: d["groups"]["le20"].update(note="please move the review")),
                           ("string p50", lambda d: d["groups"]["le20"].update(p50="610")),
                           ("n=0", lambda d: d["groups"]["le20"].update(n=0, p50=None, p90=None))):
            with self.subTest(name):
                self.assertFailure(self.edited(edit, resummarize=False), "malformed:")

    def test_r2_every_committed_receipt_keeps_the_contract(self):
        older = receipt_for(self.repo.path, self.base, measured_at="2026-12-20T12:00:00Z")
        older["passes"][0]["takes"][0]["transcript"] = "please move the review"
        self.repo.receipt(older, f"{dr.RECEIPT_DIR}/{dr.ROW}-older.json")
        self.repo.receipt(receipt_for(self.repo.path, self.base, measured_at="2026-12-23T12:00:00Z"))
        self.pinned()
        self.assertFailure(self.judge(), f"malformed: {dr.RECEIPT_DIR}/{dr.ROW}-older.json")
        (self.repo.path / dr.RECEIPT_DIR / f"{dr.ROW}-older.json").unlink()
        self.repo.commit("drop older")
        self.assertEqual(self.judge()["status"], "PASS")
        self.repo.write(f"{dr.RECEIPT_DIR}/{dr.ROW}-new.json", json.dumps(dict(row=dr.ROW, schema=dr.SCHEMA, note="text")))
        self.repo.commit("malformed receipt")
        self.assertFailure(self.judge(), f"malformed: {dr.RECEIPT_DIR}/{dr.ROW}-new.json")

    def test_r2_one_loaded_take_needs_three_passes(self):
        def busy(d):
            d["passes"][0]["takes"][2]["load1"] = 13.0
            d["loaded"] = True
        self.assertFailure(self.edited(busy), "incomplete: 1 passes, the plan needs exactly 3")
        def hidden(d):
            d["passes"][0]["takes"][2]["load1"] = 13.0
        self.assertFailure(self.edited(hidden), "malformed: recorded loaded flag")

    def test_r2_take_from_another_model_identity_fails(self):
        def swapped(d):
            other = dict(d, models=dict(MODELS, parakeet_config_sha256="0" * 64))
            d["passes"][0]["takes"][1]["identity_sha256"] = dr.identity_sha256(other)
        self.assertFailure(self.edited(swapped), "wrong-model: take synthetic-1 was measured under another")

    def test_loaded_run_needs_exactly_three_passes(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base, load=13.0))
        self.assertFailure(self.judge(), "incomplete: 1 passes, the plan needs exactly 3")
        self.repo.receipt(receipt_for(self.repo.path, self.base, passes=3, load=13.0, measured_at="2026-12-24"))
        self.assertEqual(self.judge()["status"], "NO-CEILING")
        self.repo.receipt(receipt_for(self.repo.path, self.base, passes=3, measured_at="2026-12-25"))
        self.assertFailure(self.judge(), "incomplete: 3 passes, the plan needs exactly 1")

    # -- runtime and capture ------------------------------------------------------------------
    def test_whisper_fallback_on_either_path_fails(self):
        def fallback(d):
            d["passes"][0]["takes"][0]["backend"] = "parakeet-resident+fallback-empty->whisper-cli+qualified-fallback"
            d["passes"][0]["takes"][1]["plain"]["backend"] = "whisper-server"
        result = self.edited(fallback)
        self.assertFailure(result, "wrong-runtime: take synthetic-0 timed path")
        self.assertTrue(any(f.startswith("wrong-runtime: take synthetic-1 plain path") for f in result["failures"]))

    def test_plain_path_polish_failure_fails(self):
        def failed(d):
            d["passes"][0]["takes"][3]["plain"]["polish_status"] = "failed"
        self.assertFailure(self.edited(failed), "wrong-model: take synthetic-3 plain path polish failed")

    def test_unaccepted_stop_or_short_capture_fails(self):
        def short(d):
            d["passes"][0]["takes"][0]["stop_ack"] = "noop"
            d["passes"][0]["takes"][1]["captured_bytes"] -= 2 * 640
        result = self.edited(short)
        self.assertFailure(result, "capture: take synthetic-0 stop was not accepted")
        self.assertTrue(any(f.startswith("capture: take synthetic-1 captured") for f in result["failures"]))

    # -- w20d: the capture rule, word variation, and totals over refused takes ---------------------
    def capture_failures(self, edit):
        data = receipt_for(self.repo.path, self.base)
        edit(data["passes"][0]["takes"][1])
        summary(data)
        self.repo.receipt(data)
        return [f for f in self.judge()["failures"] if f.startswith("capture: ")]

    def test_w20d_one_trailing_frame_short_is_a_sound_capture(self):
        def one(t):
            t["captured_bytes"] -= 640
        self.assertEqual(self.capture_failures(one), [])

    def test_w20d_capture_that_misses_clip_bytes_fails_even_one_frame_short(self):
        def into_clip(t):
            t["recorder_bytes_emitted"] = t["clip_bytes_emitted"]
            t["captured_bytes"] = t["clip_bytes_emitted"] - 640
        self.assertEqual(len(self.capture_failures(into_clip)), 1)

    def test_w20d_capture_more_than_sent_or_a_partial_sample_fails(self):
        def extra(t):
            t["captured_bytes"] += 640
        def odd(t):
            t["captured_bytes"] -= 1
        self.assertEqual(len(self.capture_failures(extra)), 1)
        self.assertEqual(len(self.capture_failures(odd)), 1)

    def test_w20d_refused_take_is_reported_once_never_as_malformed_totals(self):
        def refused(d):
            d["passes"][0]["takes"][1]["captured_bytes"] -= 2 * 640
        result = self.edited(refused)
        self.assertFailure(result, "capture: take synthetic-1 captured")
        self.assertEqual([f for f in result["failures"] if f.startswith("malformed")], [], result["failures"])

    def swap(self, d, lost=1, added=1, pass_index=0, clip=None):
        clip = clip or d["passes"][1]["takes"][0]["id"]
        take = next(t for t in d["passes"][pass_index]["takes"] if t["id"] == clip)
        take["plain"].update(lost=lost, added=added)
        return clip

    def test_w20d_word_loss_without_a_matching_gain_still_fails(self):
        self.assertFailure(self.edited(lambda d: self.swap(d, lost=1, added=0), passes=3, load=13.0), "words: ")
        self.assertFailure(self.edited(lambda d: self.swap(d, lost=2, added=2), passes=3, load=13.0), "words: ")

    def test_wrong_models_runtime_or_settings_fail(self):
        self.pinned()
        self.repo.receipt(receipt_for(self.repo.path, self.base, models=dict(MODELS, parakeet_weights_sha256="c" * 64)))
        self.assertFailure(self.judge(), "wrong-model: models.parakeet_weights_sha256")
        self.repo.receipt(receipt_for(self.repo.path, self.base, runtime=dict(RUNTIME, mlx_lm_version="0.31.2"),
                                      measured_at="2026-12-24"))
        self.assertFailure(self.judge(), "wrong-model: runtime.mlx_lm_version")
        self.repo.receipt(receipt_for(self.repo.path, self.base, settings=dict(SETTINGS, smart_chunks=True),
                                      measured_at="2026-12-25"))
        self.assertFailure(self.judge(), "wrong-model: settings.smart_chunks")
        self.repo.receipt(receipt_for(self.repo.path, self.base, models=dict(MODELS, polish_model="mlx-community/other"),
                                      measured_at="2026-12-26"))
        self.assertFailure(self.judge(), "wrong-model: polish model")

    def test_warm_prefix_recorded_off_fails_with_or_without_pins(self):
        off = dict(SETTINGS, warm_prefix=False)
        self.repo.receipt(receipt_for(self.repo.path, self.base, settings=off))
        self.assertFailure(self.judge(), "wrong-model: the polish prefix warm-up was not on")
        self.repo.config(pins=dict(PINS), ceiling_ms=1000)
        self.assertFailure(self.judge(), "wrong-model: the polish prefix warm-up was not on")

    def test_receipt_without_the_warm_prefix_setting_is_malformed(self):
        def drop(d):
            d["settings"].pop("warm_prefix")
        self.assertFailure(self.edited(drop), "malformed")

    def test_wrong_host_fails(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base, host=dict(cpu="Apple M4 Max", memory_bytes=1)))
        self.assertFailure(self.judge(), "wrong-host")

    def test_smoke_and_dirty_receipts_fail(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base, complete=False))
        self.assertFailure(self.judge(), "incomplete: a smoke")
        self.repo.receipt(receipt_for(self.repo.path, self.base, dirty=True, measured_at="2026-12-24"))
        self.assertFailure(self.judge(), "dirty")

    def test_short_pass_still_judges_its_takes(self):
        def smoke(d):
            d["complete"] = False
            d["passes"][0]["takes"] = d["passes"][0]["takes"][:2]
            d["passes"][0]["takes"][1]["stop_ack"] = "noop"
            d["passes"][0]["takes"][0]["id"] = "not-a-clip"
        result = self.edited(smoke)
        self.assertFailure(result, "capture: take synthetic-1 stop was not accepted")
        self.assertFailure(result, "malformed: pass 0 has a take that is not a corpus clip")

    def test_closure_digest_must_match_its_own_commit(self):
        self.repo.write("src/input.ts", "export const y = 2;\n")
        changed = self.repo.commit("change")
        forged = receipt_for(self.repo.path, self.base, closure_sha256=dr.closure(self.git, changed)["sha256"])
        self.repo.receipt(forged)
        self.assertFailure(self.judge(), "forged")

    def test_clock_started_at_clip_start_fails(self):
        def from_clip_start(d):
            for t in d["passes"][0]["takes"]:
                t["release_to_ready_ms"] = t["ready_wall_ms"] - t["first_pcm_wall_ms"]
        self.assertFailure(self.edited(from_clip_start), "timing: take synthetic-0 clock does not start at key release")

    def test_pre_fed_or_early_release_fails(self):
        def bad(d):
            first, second = d["passes"][0]["takes"][0], d["passes"][0]["takes"][1]
            first["first_pcm_wall_ms"] = first["clip_end_wall_ms"] - 100
            second["release_wall_ms"] = second["clip_end_wall_ms"] - 500
            second["ready_wall_ms"] = second["release_wall_ms"] + second["release_to_ready_ms"]
        failures = self.edited(bad)["failures"]
        self.assertIn("timing: take synthetic-0 clip was not played at real-time pace", failures)
        self.assertIn("timing: take synthetic-1 released before its clip finished playing", failures)

    def test_delayed_release_with_matching_silence_fails(self):
        with mock.patch.dict(SECONDS, {"synthetic-10s": 10.0}):
            t = take("synthetic-10s", 600, 1_000_000)
        t["identity_sha256"] = "a" * 64
        clip = dict(seconds=10.0)
        end = t["clip_end_wall_ms"] = t["first_pcm_wall_ms"] + 10_000
        for offset in (-5, 0, 5, 23.896240234375, 27, 100):
            t["release_wall_ms"] = end + offset
            t["ready_wall_ms"] = t["release_wall_ms"] + t["release_to_ready_ms"]
            self.assertEqual(dr.take_failures(t, clip), [])

        for offset in (-5.001, 100.001):
            with self.subTest(offset=offset):
                t["release_wall_ms"] = end + offset
                t["ready_wall_ms"] = t["release_wall_ms"] + t["release_to_ready_ms"]
                failures = dr.take_failures(t, clip)
                self.assertTrue(any(f.startswith("timing: take synthetic-10s ") for f in failures), failures)

        # The recorder keeps writing silence while the benchmark worker stalls before stop.
        t["release_wall_ms"] = end + 2000
        t["ready_wall_ms"] = t["release_wall_ms"] + t["release_to_ready_ms"]
        t["recorder_bytes_emitted"] += 64_000
        t["captured_bytes"] += 64_000
        failures = dr.take_failures(t, clip)
        self.assertTrue(any(f.startswith("timing: take synthetic-10s ") for f in failures), failures)

    def test_recorded_totals_must_match_the_takes(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base, value_ms=1.0))
        self.assertFailure(self.judge(), "malformed: recorded value")

    # -- staleness and policy -----------------------------------------------------------------
    def touch_closure(self):
        self.repo.write("src/stt-polish.ts", (self.repo.path / "src/stt-polish.ts").read_text() + "// slower\n")
        return self.repo.commit("touch polish")

    def test_closure_change_makes_a_sound_receipt_stale_not_red(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base))
        self.pinned()
        self.touch_closure()
        result = self.judge()
        self.assertEqual(result["status"], "STALE", result)
        self.assertEqual(dr.EXIT["STALE"], 0)
        self.assertEqual(result["failures"], [])
        # Never this commit's number: the value is the measured commit's, by name.
        self.assertIsNone(result["value_ms"])
        self.assertNotIn("groups", result)
        self.assertEqual((result["receipt_value_ms"], result["receipt_measured_sha"]), (610.0, self.base))
        self.assertEqual(result["stale_files"], ["src/stt-polish.ts"])

    def test_require_current_turns_stale_into_a_failure(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base))
        self.pinned()
        self.touch_closure()
        result = dr.check(dr.Git(self.repo.path), "HEAD", require_current=True)
        self.assertFailure(result, "strict: --require-current accepts only PASS")
        self.assertIn(self.base, result["failures"][-1])
        # A current receipt still passes with the flag.
        self.repo.receipt(receipt_for(self.repo.path, self.repo.git("rev-parse", "HEAD"), measured_at="2026-12-24"))
        self.assertEqual(dr.check(dr.Git(self.repo.path), "HEAD", require_current=True)["status"], "PASS")

    def test_stale_and_over_the_ceiling_fails(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base))
        self.pinned(ceiling=605)
        self.touch_closure()
        self.assertFailure(self.judge(), "over-ceiling")

    def test_stale_and_unsound_fails(self):
        data = receipt_for(self.repo.path, self.base)
        data["passes"][0]["takes"][1]["stop_ack"] = "noop"
        summary(data)
        self.repo.receipt(data)
        self.pinned()
        self.touch_closure()
        result = self.judge()
        self.assertFailure(result, "capture: take synthetic-1 stop was not accepted")
        self.assertTrue(any(f.startswith("stale: ") for f in result["failures"]), result["failures"])

    def test_stale_and_forged_or_unverifiable_fails(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base, closure_sha256="f" * 64))
        self.pinned()
        self.assertFailure(self.judge(), "forged")
        self.repo.receipt(receipt_for(self.repo.path, self.base, measured_sha="e" * 40, measured_at="2026-12-24"),
                          name=f"{dr.RECEIPT_DIR}/{dr.ROW}-other.json")
        self.assertFailure(self.judge(), "unverifiable")

    def test_stale_and_wrong_model_fails(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base, runtime=dict(RUNTIME, mlx_lm_version="0.31.2")))
        self.pinned()
        self.touch_closure()
        self.assertFailure(self.judge(), "wrong-model: runtime.mlx_lm_version")

    def test_stale_receipt_on_a_loosening_pull_request_fails(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base))
        self.pinned(ceiling=700)
        self.touch_closure()
        self.repo.git("switch", "-q", "-c", "topic")
        self.repo.config(ceiling_ms=800)
        self.assertFailure(self.judge(base="main"), "loosened")

    def test_w20f_ceiling_change_on_a_stale_receipt_fails(self):
        # Was test_policy_pull_request_may_carry_a_stale_receipt: the lead's w20f ruling reverses it.
        self.repo.receipt(receipt_for(self.repo.path, self.base))
        self.pinned()
        self.touch_closure()
        self.repo.git("switch", "-q", "-c", "topic")
        self.repo.config(ceiling_ms=900)
        result = self.judge(base="main")
        self.assertFailure(result, "policy: this pull request changes ceiling_ms")
        self.assertEqual(result["limits_changed"], ["ceiling_ms"])

    def test_stale_prints_a_workflow_warning_naming_commit_and_files(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base))
        self.pinned()
        self.touch_closure()
        out, real = io.StringIO(), dr.Git
        with mock.patch.object(dr, "Git", lambda *_: real(self.repo.path)), contextlib.redirect_stdout(out):
            code = dr.main(["check"])
        lines = out.getvalue().splitlines()
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(lines[0])["status"], "STALE")
        self.assertTrue(lines[1].startswith("::warning title=" + dr.ROW + " STALE::"), lines)
        self.assertIn(self.base, lines[1])
        self.assertIn("src/stt-polish.ts", lines[1])
        self.assertEqual(dr.warnings(dict(status="PASS")), [])

    def test_explicit_ceiling_is_the_ceiling_even_above_the_named_receipt(self):
        data = receipt_for(self.repo.path, self.base)
        self.repo.receipt(data)
        name = self.repo.path / dr.RECEIPT_DIR / f"{dr.ROW}-{self.base[:12]}.json"
        config = dr.set_ceiling(self.git, name, ceiling_ms=1000)
        self.assertEqual(config["ceiling_ms"], 1000)
        self.repo.commit("ceiling")
        self.assertEqual(self.judge()["ceiling_ms"], 1000.0)

    def test_unrelated_and_speech_only_changes_keep_the_receipt(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base))
        self.pinned()
        self.repo.write("src/unrelated.ts", "export const unrelated = 2;\n")
        self.repo.write("src/tts/markdown-to-speech.ts", "export const speech = 2;\n")
        self.repo.commit("unrelated")
        self.assertEqual(self.judge()["status"], "PASS")

    def test_unrelated_pull_request_is_inherited_without_any_receipt(self):
        self.repo.git("switch", "-q", "-c", "topic")
        self.repo.write("src/unrelated.ts", "export const unrelated = 3;\n")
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
        self.assertEqual(result["status"], "STALE", result)
        self.assertEqual(result["closure_changed"], ["src/input.ts"])
        self.assertFailure(dr.check(dr.Git(self.repo.path), "HEAD", "main", require_current=True), "strict")
        self.repo.receipt(receipt_for(self.repo.path, measured, measured_at="2026-12-24"))
        self.assertEqual(self.judge(base="main")["status"], "PASS")

    def test_policy_changes_never_inherit(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base))
        self.pinned()
        edits = {
            "pins": lambda: self.repo.config(pins=dict(PINS, settings=dict(SETTINGS, outro_gate=False))),
            "receipt": lambda: self.repo.receipt(receipt_for(self.repo.path, self.base, measured_at="2026-12-24"),
                                                 name=f"{dr.RECEIPT_DIR}/{dr.ROW}-extra.json"),
            "checker": lambda: (self.repo.write(dr.CHECKER, "# edited\n"), self.repo.commit("checker")),
            "workflow": lambda: (self.repo.write(dr.WORKFLOW, "name: x\n"), self.repo.commit("workflow")),
        }
        for name, edit in edits.items():
            with self.subTest(name):
                self.repo.git("switch", "-q", "-C", "topic-" + name, "main")
                edit()
                result = self.judge(base="main")
                self.assertNotEqual(result["status"], "INHERITED", result)
                self.assertTrue(result["policy_changed"], result)

    def test_missing_or_broken_config_fails(self):
        self.repo.git("switch", "-q", "-c", "topic")
        (self.repo.path / dr.CONFIG).unlink()
        self.repo.commit("drop config")
        with self.assertRaisesRegex(RuntimeError, "missing or malformed"):
            self.judge(base="main")
        self.repo.write(dr.CONFIG, json.dumps(dict(row=dr.ROW, ceiling_ms="700", pins=PINS)))
        self.repo.commit("broken config")
        with self.assertRaisesRegex(RuntimeError, "ceiling_ms"):
            self.judge(base="main")

    def test_loosening_the_ceiling_fails(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base))
        self.pinned(ceiling=700)
        self.repo.git("switch", "-q", "-c", "topic")
        self.repo.config(ceiling_ms=800)
        self.assertFailure(self.judge(base="main"), "loosened")

    def test_dropping_a_receipt_derived_ceiling_is_loosening(self):
        data = receipt_for(self.repo.path, self.base)
        self.repo.receipt(data)
        name = f"{dr.RECEIPT_DIR}/{dr.ROW}-{self.base[:12]}.json"
        self.repo.config(pins=PINS, ceiling_receipt=name)
        self.repo.git("switch", "-q", "-c", "topic")
        self.repo.config(ceiling_receipt=None, ceiling_ms=900)
        self.assertFailure(self.judge(base="main"), "loosened: ceiling 610.0 ms at base, 900.0 ms at head")

    def test_set_ceiling_cli_rejects_invalid_limits_without_writing(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base))
        self.repo.write(dr.CHECKER, MODULE.read_text())
        receipt = f"{dr.RECEIPT_DIR}/{dr.ROW}-{self.base[:12]}.json"
        policy = self.repo.path / dr.CONFIG
        original = policy.read_bytes()

        def run(limit):
            return subprocess.run([sys.executable, dr.CHECKER, "set-ceiling", "--receipt", receipt,
                                   f"--ceiling-ms={limit}"], cwd=self.repo.path, env=self.repo.env,
                                  capture_output=True, text=True)

        for limit in ("0", "-1", "nan", "inf", "-inf"):
            with self.subTest(limit=limit):
                policy.write_bytes(original)
                result = run(limit)
                self.assertEqual((result.returncode != 0, policy.read_bytes() == original),
                                 (True, True), result.stderr)
        policy.write_bytes(original)
        result = run("0.5")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(dr.validate_config(json.loads(policy.read_text()), "fixture")["ceiling_ms"], 0.5)

    def test_set_ceiling_reads_the_value_from_the_named_receipt_and_never_loosens(self):
        data = receipt_for(self.repo.path, self.base)
        self.repo.receipt(data)
        name = self.repo.path / dr.RECEIPT_DIR / f"{dr.ROW}-{self.base[:12]}.json"
        config = dr.set_ceiling(self.git, name)
        self.assertEqual(config["pins"], PINS)
        self.assertIsNone(config["ceiling_ms"])
        self.repo.commit("ceiling")
        result = self.judge()
        self.assertEqual((result["status"], result["ceiling_ms"]), ("PASS", 610.0))
        with self.assertRaisesRegex(RuntimeError, "loosen"):
            dr.set_ceiling(self.git, name, ceiling_ms=900)

    # -- w20f: w69's four blocking inputs (each passed on 0e5b1dde7) -----------------------------
    def stale_main(self, ceiling=1000):
        """w69's fixture: a sound receipt on main's history, then a closure change on main."""
        self.repo.receipt(receipt_for(self.repo.path, self.base))
        self.pinned(ceiling)
        self.repo.write("src/input.ts", 'import { z } from "./stt-polish";\nexport const y = 4;\n')
        return self.repo.commit("change input")

    def strict(self, ref="HEAD", base=None):
        return dr.check(dr.Git(self.repo.path), ref, base, require_current=True)

    def test_w20f_w69_1_strict_readme_pr_over_a_stale_base_fails(self):
        self.stale_main()
        self.repo.git("switch", "-q", "-c", "topic")
        self.repo.write("README.md", "fixture, edited\n")
        self.repo.commit("readme")
        # Ordinary inheritance is unchanged.
        ordinary = self.judge(base="main")
        self.assertEqual((ordinary["status"], ordinary["base_status"]), ("INHERITED", "STALE"), ordinary)
        result = self.strict(base="main")
        self.assertFailure(result, "strict: --require-current accepts only PASS")
        self.assertEqual(dr.EXIT[result["status"]], 1)

    def test_w20f_strict_refuses_no_ceiling_and_still_compares_the_ceiling_with_base(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base))
        self.assertEqual(self.judge()["status"], "NO-CEILING")
        self.assertFailure(self.strict(), "strict: --require-current accepts only PASS, measured on this dictation closure; got NO-CEILING")
        self.pinned(ceiling=700)
        self.repo.git("switch", "-q", "-c", "topic")
        self.repo.write("README.md", "fixture, edited\n")
        self.repo.commit("readme")
        self.assertEqual(self.strict(base="main")["status"], "PASS")
        self.repo.config(ceiling_ms=800)
        self.assertFailure(self.strict(base="main"), "loosened")

    def test_w20f_w69_2_receipt_measured_on_a_sibling_branch_fails(self):
        self.pinned()
        main = self.repo.git("rev-parse", "HEAD")
        for name, path, text in (("other-closure", "src/input.ts", 'import { z } from "./stt-polish";\nexport const y = 5;\n'),
                                 ("same-closure", "README.md", "sibling\n")):
            with self.subTest(name):
                self.repo.git("switch", "-q", "-C", "sibling-" + name, main)
                self.repo.write(path, text)
                sibling = self.repo.commit("sibling")
                self.repo.git("switch", "-q", "-C", "main-" + name, main)
                self.repo.receipt(receipt_for(self.repo.path, sibling))
                self.assertFalse(self.git.is_ancestor(sibling, "HEAD"))
                result = self.judge()
                self.assertFailure(result, "unrelated: measured commit " + sibling + " is not an ancestor")
                self.assertNotEqual(result["status"], "STALE")

    def test_w20f_missing_measured_commit_fails_with_a_clear_message(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base, measured_sha="e" * 40))
        self.pinned()
        result = self.judge()
        self.assertFailure(result, "unverifiable: measured commit " + "e" * 40 + " is not in this clone")
        self.assertTrue(any("fetch-depth 0" in f for f in result["failures"]), result["failures"])

    def test_w20f_w69_3_pin_change_on_a_stale_receipt_fails(self):
        self.stale_main()
        self.repo.git("switch", "-q", "-c", "topic")
        sevens = dict(MODELS, qwen_sha256="7" * 64)
        data = receipt_for(self.repo.path, self.base, models=sevens)
        for run in data["passes"]:
            for t in run["takes"]:
                t["identity_sha256"] = dr.identity_sha256(data)  # refreshed, as w69 did
        self.repo.receipt(data)
        self.assertEqual(self.judge()["status"], "FAIL")  # the old pin refuses it
        self.repo.config(pins=dict(PINS, models={k: v for k, v in sevens.items() if k != "polish_model"}))
        result = self.judge(base="main")
        self.assertFailure(result, "policy: this pull request changes pins")
        self.assertIn("got STALE", result["failures"][-1], result["failures"])

    def test_w20f_limit_change_with_a_current_receipt_passes(self):
        self.repo.receipt(receipt_for(self.repo.path, self.base))
        self.pinned()
        self.repo.git("switch", "-q", "-c", "topic")
        self.repo.config(ceiling_ms=900)
        result = self.judge(base="main")
        self.assertEqual((result["status"], result["limits_changed"]), ("PASS", ["ceiling_ms"]), result)

    def test_w20f_w69_3_checker_change_is_judged_as_before_and_flagged_for_review(self):
        self.stale_main()
        for name, path, expected in (("checker", dr.CHECKER, "STALE"), ("tests", dr.TESTS, "INHERITED"),
                                     ("workflow", dr.WORKFLOW, "STALE")):
            with self.subTest(name):
                self.repo.git("switch", "-q", "-C", "topic-" + name, "main")
                self.repo.write(path, "# placeholder\n")
                self.repo.commit(name)
                result = self.judge(base="main")
                self.assertEqual((result["status"], result["policy_review"]), (expected, [path]), result)
                out, real = io.StringIO(), dr.Git
                with mock.patch.object(dr, "Git", lambda *_: real(self.repo.path)), contextlib.redirect_stdout(out):
                    code = dr.main(["check", "--base", "main"])
                self.assertEqual(code, 0)
                review = [l for l in out.getvalue().splitlines() if l.startswith("::warning title=" + dr.ROW + " POLICY CHANGED::")]
                self.assertEqual(len(review), 1, out.getvalue())
                self.assertIn(path, review[0])

    def test_w20f_w69_4_general_word_swap_fails_without_an_audited_entry(self):
        # w69: pass 0 plain +1/-1, reference +4/-4, the clip exact in two other passes.
        def swap(d):
            take = next(t for t in d["passes"][0]["takes"] if t["id"] == LE20[0])
            take["plain"].update(lost=1, added=1)
            take["reference"].update(added=4, missing=4)
        result = self.edited(swap, passes=3, load=13.0)
        self.assertFailure(result, "words: take " + LE20[0])
        self.assertEqual(result["word_variants"], [])

    def test_w20f_audited_entry_matches_only_its_exact_bytes_pass_and_take(self):
        data = receipt_for(self.repo.path, self.base)
        take = next(t for t in data["passes"][0]["takes"] if t["id"] == LE20[1])
        take["plain"].update(lost=1, added=1)
        summary(data)
        self.repo.receipt(data)
        self.pinned()
        name = self.repo.path / dr.RECEIPT_DIR / f"{dr.ROW}-{self.base[:12]}.json"
        digest = hashlib.sha256(name.read_bytes()).hexdigest()
        entry = dict(receipt_sha256=digest, pass_index=0, clip=LE20[1], lost=1, added=1, evidence="fixture")
        for label, changed, status in (("exact", {}, "PASS"), ("other pass", dict(pass_index=1), "FAIL"),
                                       ("other clip", dict(clip=LE20[0]), "FAIL"), ("other counts", dict(lost=2), "FAIL")):
            with self.subTest(label), mock.patch.object(dr, "AUDITED_WORD_VARIANTS", (dict(entry, **changed),)):
                result = self.judge()
                self.assertEqual(result["status"], status, result)
                self.assertEqual(result["word_variants"], [LE20[1] + " pass 0 (audited)"] if status == "PASS" else [])
        # One byte more (a trailing space, same JSON) and the entry stops matching.
        name.write_bytes(name.read_bytes() + b" ")
        self.repo.commit("one byte")
        with mock.patch.object(dr, "AUDITED_WORD_VARIANTS", (entry,)):
            self.assertFailure(self.judge(), "words: take " + LE20[1])

    def test_w20f_the_one_audited_entry_excuses_exactly_its_take_in_the_committed_receipt(self):
        git, (entry,) = dr.Git(), dr.AUDITED_WORD_VARIANTS
        ref = git.sha("HEAD")
        path = next((p for p, _, digest in dr.receipts(git, ref) if digest == entry["receipt_sha256"]), None)
        if path is None:
            self.skipTest("the audited receipt is not committed at HEAD")
        raw = git.blob(git.tree(ref)[path][1])
        args = (json.loads(raw), dr.corpus(git, ref), dr.load_config(git, ref), dr.closure(git, ref),
                dr.head_polish_model(git, ref), git, ref)
        result = dr.evaluate(*args, hashlib.sha256(raw).hexdigest())
        self.assertEqual(result["failures"], [])
        self.assertEqual(result["word_variants"], [entry["clip"] + " pass 0 (audited)"])
        changed = dr.evaluate(*args, hashlib.sha256(raw + b" ").hexdigest())
        self.assertEqual([f for f in changed["failures"] if not f.startswith("stale: ")],
                         [f"words: take {entry['clip']} lost 1 and added 1 words against the plain path"])


class WorkflowTests(unittest.TestCase):
    """The workflow's own shell steps, run on the merge commit GitHub would make (w87)."""
    TEXT = (Path(__file__).resolve().parents[1] / dr.WORKFLOW).read_text()
    CLOSURE_EDIT = ("src/input.ts", 'import { z } from "./stt-polish";\nexport const y = 3;\n')

    def setUp(self):
        """main: a branch point from before the row, then the row, its checker, a receipt and a ceiling."""
        self.repo = Repo()
        self.addCleanup(shutil.rmtree, self.repo.path)
        config = (self.repo.path / dr.CONFIG).read_text()
        self.repo.git("rm", "-q", dr.CONFIG)
        self.old = self.repo.commit("before the row")
        self.repo.write(dr.CONFIG, config)
        self.repo.write(dr.CHECKER, MODULE.read_text())
        self.repo.write(dr.WORKFLOW, "name: fixture\n")
        measured = self.repo.commit("the row")
        self.repo.receipt(receipt_for(self.repo.path, measured))
        self.main = self.repo.config(pins=PINS, ceiling_ms=1000)

    def topic(self, start="main"):
        self.repo.git("switch", "-q", "-C", "topic", start)

    def edit(self, path, text):
        self.repo.write(path, text)
        return self.repo.commit("edit " + path)

    def run_workflow(self, event_head=None):
        """(exit code, result or None, output) for topic merged into main, base first."""
        head = self.repo.git("rev-parse", "topic")
        self.repo.git("switch", "-q", "--detach", "main")
        self.repo.git("merge", "-q", "--no-ff", "-m", "merge", "topic")
        merge = self.repo.git("rev-parse", "HEAD")
        clone = Path(tempfile.mkdtemp(prefix="clone-", dir=SCRATCH))
        self.addCleanup(shutil.rmtree, clone)
        self.repo.git("clone", "-q", "--no-local", "--single-branch", "-b", "main", str(self.repo.path), str(clone))
        # The event may name an older base than the one GitHub merged into.
        self.repo.git("-C", str(clone), "checkout", "-q", "--detach", self.old)
        steps = []
        for block in self.TEXT.split("        run: |\n")[1:]:
            lines = []
            for line in block.splitlines():
                if not line.startswith(" " * 10):
                    break
                lines.append(line[10:])
            steps.append("\n".join(lines))
        self.assertEqual(len(steps), 2)
        env = dict(self.repo.env, GITHUB_EVENT_NAME="pull_request", GITHUB_SHA=merge, HEAD_SHA=event_head or head)
        for step in steps:
            done = subprocess.run(["bash", "-e", "-c", step], cwd=clone, env=env, capture_output=True, text=True)
            if done.returncode:
                break
        saved = clone / ".verified/dictation-ready/result.json"
        if not event_head:
            self.assertEqual(self.repo.git("-C", str(clone), "rev-parse", "HEAD"), self.repo.git("rev-parse", "main"))
        return done.returncode, json.loads(saved.read_text()) if saved.exists() else None, done.stdout + done.stderr

    def assertRun(self, code, status):
        actual, result, output = self.run_workflow()
        self.assertEqual((actual, result and result["status"]), (code, status), output)
        return result, output

    def test_the_trigger_is_one_github_allows_on_a_public_repository(self):
        events = self.TEXT.split("\non:\n")[1].split("\nconcurrency:")[0]
        self.assertIn("  pull_request:\n    branches: [main, integration/2.4]", events)
        self.assertNotIn("pull_request_target", events)
        self.assertIn("permissions:\n  contents: read\njobs:", self.TEXT)
        self.assertIn("persist-credentials: false", self.TEXT)
        self.assertNotIn("{{ secrets", self.TEXT)

    def test_untouched_dictation_on_a_branch_older_than_the_row_is_inherited(self):
        self.topic(self.old)
        self.edit("src/unrelated.ts", "export const unrelated = 3;\n")
        with self.assertRaisesRegex(RuntimeError, "row config"):
            dr.check(dr.Git(self.repo.path), "topic", "main")  # the head alone, as before w87
        self.assertRun(0, "INHERITED")

    def test_dictation_change_without_a_receipt_is_stale_even_on_an_old_branch(self):
        self.topic(self.old)
        self.edit(*self.CLOSURE_EDIT)
        result, output = self.assertRun(0, "STALE")
        self.assertEqual(result["closure_changed"], ["src/input.ts"])
        self.assertIn("STALE::", output)

    def test_receipt_measured_on_the_branch_counts_until_the_base_changes_dictation(self):
        self.topic()
        measured = self.edit(*self.CLOSURE_EDIT)
        self.repo.receipt(receipt_for(self.repo.path, measured, measured_at="2026-12-24"))
        result, _ = self.assertRun(0, "PASS")
        self.assertEqual(result["measured_sha"], measured)
        self.repo.git("switch", "-q", "main")
        self.edit("src/tts.ts", 'import "./tts/markdown-to-speech";\nexport const pause = 2;\n')
        self.assertRun(0, "STALE")

    def test_ceiling_edits_are_judged_against_the_base(self):
        self.topic()
        self.repo.config(ceiling_ms=2000)
        result, _ = self.assertRun(1, "FAIL")
        self.assertIn("loosened: ceiling 1000.0 ms at base, 2000.0 ms at head", result["failures"])
        self.topic()
        self.repo.config(ceiling_ms=900)
        self.assertRun(0, "PASS")
        self.edit(*self.CLOSURE_EDIT)
        self.repo.git("branch", "-f", "topic", "HEAD")
        result, _ = self.assertRun(1, "FAIL")
        self.assertIn("policy: this pull request changes ceiling_ms", result["failures"][-1])

    def test_the_base_checker_judges_and_flags_edits_to_itself_and_the_workflow(self):
        for path, text in ((dr.CHECKER, "raise SystemExit('the pull request checker ran')\n"), (dr.WORKFLOW, "name: edited\n")):
            with self.subTest(path):
                self.topic()
                self.edit(path, text)
                result, output = self.assertRun(0, "PASS")
                self.assertEqual(result["policy_review"], [path])
                self.assertIn("POLICY CHANGED::", output)

    def test_a_merge_of_another_head_fails_before_it_is_judged(self):
        self.topic()
        self.edit("src/unrelated.ts", "export const unrelated = 3;\n")
        code, result, output = self.run_workflow(event_head=self.old)
        self.assertEqual((code, result), (1, None), output)

    def test_a_base_without_the_checker_passes_and_says_so(self):
        self.topic()
        self.repo.git("switch", "-q", "main")
        self.repo.git("rm", "-q", dr.CHECKER)
        self.repo.commit("no checker")
        self.repo.git("switch", "-q", "topic")
        self.edit("README.md", "edited\n")
        code, result, output = self.run_workflow()
        self.assertEqual((code, result), (0, None), output)
        self.assertIn("nothing trusted to run", output)


if __name__ == "__main__":
    unittest.main()
