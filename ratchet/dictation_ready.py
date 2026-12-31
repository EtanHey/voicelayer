#!/usr/bin/env python3
"""dictation-ready-le20s: the M1-measured row whose receipt hosted CI checks.

Hosted runners have no models and are not an M1, so they never measure this row. They check
a committed receipt that the M1 bench (`scripts/bench-dictation-m1.ts <name> realtime`) wrote:

* The receipt binds to a *closure digest*: every tracked file the measured dictation path
  imports (static relative imports from the bench entrypoints, plus the non-TS files it runs),
  hashed by git blob id, minus the speech-output files in EXCLUDED. A receipt measured on
  identical code stays valid on any commit; a change to any closure file makes it stale.
* A stale receipt that is sound in every other way is judged STALE: exit 0 with a workflow
  warning naming the measured commit and the changed closure files. STALE is never PASS, and its
  number is reported as the measured commit's (receipt_value_ms), never as this commit's value.
  `check --require-current` accepts only PASS (never inherited, STALE or NO-CEILING): before a
  release, and on any PR that claims a speed number. Over the ceiling, unsound, loosened, wrong
  model or missing still fail. A receipt counts only on the history it was measured on: its
  measured commit must be an ancestor of the judged commit.
* A pull request that changes neither the closure nor the row's policy (config, checker,
  receipts, workflow) is judged INHERITED: its delta cannot move the number, so it stays
  mergeable without an M1 run. Anything else is judged absolutely at the head, and a ceiling
  may only tighten against the current base. A PR that changes the pins or the ceiling needs PASS
  on its own head; one that changes the checker, its tests or its workflow is judged as usual and
  flagged POLICY CHANGED for a reviewer.
* Word differences against the plain path fail unless the take is an AUDITED_WORD_VARIANTS entry.
* Push-to-main (no base) is judged absolutely: a stale main is STALE (a warning), not red.
* The ceiling is never invented. Until the lead sets it (`set-ceiling`), the row reports its
  value with status NO-CEILING, which is not a pass.

Trust model: the check guards against mistakes (a smoke receipt, a stale or wrong-model run,
a broken clock, a fallback recognizer), not against someone who invents a receipt. Nothing
here is signed or witnessed. Receipts hold named numbers and public corpus ids only: no text.
"""
import argparse
import hashlib
import json
import math
import posixpath
import re
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
ROW = "dictation-ready-le20s"
CONFIG = "ratchet/dictation-ready.json"
RECEIPT_DIR = "ratchet/receipts/m1"
WORKFLOW = ".github/workflows/dictation-ready.yml"
CHECKER = "ratchet/dictation_ready.py"
TESTS = "ratchet/test_dictation_ready.py"
SCHEMA = 5
ENTRYPOINTS = ("scripts/bench-dictation-m1.ts", "scripts/dictation-realtime.ts",
               "src/socket-handlers.ts", "src/recording-input-device-helper.ts")
# Run by path, not imported: the recorder fixture, the private MLX and polish launchers, the corpus,
# Parakeet's worker, the VAD weights and the dependency pins.
EXTRAS = ("scripts/dictation-paced-rec.py", "scripts/dictation-mlx.py", "scripts/dictation-manifest.json",
          "src/polish_copy_ahead.py",
          "src/parakeet-worker.py", "src/parakeet_merge_bridge.py", "src/parakeet_decode.py", "src/parakeet-runtime.lock",
          "models/silero_vad.onnx", "package.json", "bun.lock")
# Speech output only. The bench plays no speech: a take runs no synthesis, no read and no
# narration archive, so these cannot move the number. Each entry is a path or a directory
# prefix ending in "/", with its reason. An excluded file is neither hashed nor followed.
SPEECH = "speech output only; a bench take synthesizes and plays nothing"
EXCLUDED = {
    "src/narration/": "speech synthesis requests (NarrationSource adapters, Ask prompt utterances); " + SPEECH,
    "scripts/edge-tts-words.py": "edge-tts word timings for spoken reads; " + SPEECH,
    "src/speakable-text.ts": "text shaping before synthesis; " + SPEECH,
    "src/pronunciation.ts": "pronunciation overrides for synthesis; " + SPEECH,
    "src/tts-language.ts": "voice language choice for synthesis; " + SPEECH,
    "src/speak-archive.ts": "Narration history archive; dictations use the recordings archive; " + SPEECH,
    "src/speak-archive-store.ts": "Narration history archive store; " + SPEECH,
    "src/speech-archive-directory.ts": "Narration history archive; " + SPEECH,
    "src/speech-archive-legacy-migration.ts": "Narration history archive migration; " + SPEECH,
    "src/speech-archive-live.ts": "Narration history archive writer; " + SPEECH,
    "src/speech-archive-recovery-worker.ts": "Narration history archive recovery; " + SPEECH,
    "src/speech-archive-worker.ts": "Narration history archive worker; " + SPEECH,
    "src/speech-archive-writer.ts": "Narration history archive writer; " + SPEECH,
    "src/tts/markdown-to-speech.ts": "markdown to spoken text; " + SPEECH,
    "src/tts/structured-speech.ts": "structured spoken text; " + SPEECH,
    "src/tts/structured-display.ts": "teleprompter display of spoken text; " + SPEECH,
    "src/tts/display-tokens.ts": "teleprompter tokens; " + SPEECH,
    "src/tts/sections.ts": "read sections; " + SPEECH,
    "src/tts/inline-code-spans.ts": "spoken code spans; " + SPEECH,
    "src/tts/speech-words.ts": "spoken word timings; " + SPEECH,
    "src/tts/truncate.ts": "spoken text truncation; " + SPEECH,
    "src/tts/prosody.ts": "speech prosody; " + SPEECH,
    "src/tts/prosody-pcm.ts": "speech prosody; " + SPEECH,
    "src/tts/prosody-read.ts": "speech prosody; " + SPEECH,
    "src/tts/prosody-schedule.ts": "speech prosody; " + SPEECH,
    "src/tts/qwen3.ts": "clone voice synthesis engine; " + SPEECH,
    "src/tts/xtts.ts": "XTTS synthesis engine; " + SPEECH,
    "src/tts/f5tts.ts": "F5-TTS synthesis engine; " + SPEECH,
    "src/tts/clone-alignment.ts": "clone word alignment; " + SPEECH,
    "src/tts/clone-read-buffer.ts": "clone read buffering; " + SPEECH,
    "src/tts/clone-timing.ts": "clone timings; " + SPEECH,
    "src/tts/generation-process.ts": "synthesis child processes; " + SPEECH,
    "src/tts/long-read.ts": "long reads; " + SPEECH,
    "src/tts/long-read-audio.ts": "long read audio; " + SPEECH,
    "src/tts/retained-readback.ts": "retained readback; " + SPEECH,
    "src/tts/selection-read-preparation.ts": "selection read preparation; " + SPEECH,
    "src/tts/tempo-input.ts": "read speed rendering; " + SPEECH,
    "src/tts/seek-audio.ts": "read seek slices; " + SPEECH,
    "src/tts/history-timings.ts": "read history timings; " + SPEECH,
}
POLICY_PATHS = (CONFIG, CHECKER, WORKFLOW, RECEIPT_DIR + "/")
# Changes to how the row is judged: the base checker judges them as usual and the result says the
# policy itself changed, for a reviewer. Pins and the ceiling are stricter (judge()).
REVIEWED_PATHS = (CHECKER, TESTS, WORKFLOW)
LIMIT_KEYS = ("pins", "ceiling_ms", "ceiling_receipt")
GROUPS = (("le20", 0, 20), ("20to40", 20, 40), ("gt40", 40, float("inf")))
LOADED_LOAD1 = 12
LOADED_PASSES = 3
GOOD_POLISH = "applied"  # a reply equal to the cleaned text is also "applied" (src/stt-polish.ts)
RECOGNIZER = "parakeet-resident"
# The paced recorder writes 20 ms frames to one pipe, in order (scripts/dictation-paced-rec.py). The
# product reads that pipe in order and archives every chunk it read, in order, for a push-to-talk take
# (src/input.ts pipeReader and drainPendingCapturedPcm; selectedChunks is capturedChunks). Its only drop
# is at the end: a read that lands after teardown begins, i.e. the frame in flight when Stop landed.
# So a capture short of what was sent is short at its end, and the end is the recorder's silence once
# the whole clip was captured. The rule: every clip byte captured, nothing extra, and at most one frame
# missing. Verified by content on w20-quiet-71c9c00b4: all 138 archives start with their exact clip
# and are silence after it (.build.noindex/w20/verify_capture.py in the measuring worktree).
RECORDER_FRAME_BYTES = 640
# Any word difference against the plain path fails, in any receipt, unless it is listed here: one take
# of one receipt, named by the SHA-256 of the receipt file's exact bytes (one changed byte and the entry
# stops matching), its pass, its clip and its exact counts. There is no general rule; bag counts cannot
# tell a swapped word from a lost word plus an unrelated gain. A new entry needs stage evidence (the raw
# recognizer text of both decodes, polish unchanged, the archive complete) and a reviewer (README).
AUDITED_WORD_VARIANTS = (
    dict(receipt_sha256="e0bc9be1a8a10f9f378a4598c72a73c137bac00ee0a5f7d3acc04a96d4088e40", pass_index=0,
         clip="5639-40744-0002", lost=1, added=1,
         evidence="w20-quiet-71c9c00b4: Parakeet's raw text spelled one public LibriSpeech name two ways on the "
                  "live and plain decodes; polish left both unchanged; the archive held the exact clip; the live "
                  "input's silence tail was 20 ms shorter (collab 03:46, rechecked by w69 04:05)"),
)
# Per-take timing integrity, in ms. Both clocks are read in the bench process at the same
# moments; the wall clock also orders the recorder's emission against the key release.
CLOCK_AGREEMENT_MS = 25
RELEASE_SKEW_MS = 5
# Public takes reached 23.9 ms even when idle. Allow scheduling jitter on a busy
# host, but reject long stalls that feed untimed silence before the stop request.
MAX_RELEASE_DELAY_MS = 100
REALTIME_TOLERANCE = 0.03
IMPORT = re.compile(r"""(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+|\brequire\(\s*|new\s+URL\(\s*)["'](\.{1,2}/[^"'\s]+)["']""")
LABEL = re.compile(r"[a-z0-9][a-z0-9+_.()|>-]{0,159}")
HEX64 = re.compile(r"[0-9a-f]{64}")
POLISH_STATUSES = {"skipped", "unavailable", "shadowed", "applied", "partial", "rejected", "failed", "warmed", "none"}


def excluded(path):
    return any(path == rule or (rule.endswith("/") and path.startswith(rule)) for rule in EXCLUDED)


class Git:
    def __init__(self, repo=REPO):
        self.repo = Path(repo)
        self.trees = {}

    def run(self, *args, check=True):
        result = subprocess.run(["git", "-C", str(self.repo), *args], capture_output=True)
        if check and result.returncode:
            raise RuntimeError("git " + args[0] + " failed: " + result.stderr.decode(errors="replace").strip())
        return result

    def sha(self, ref):
        return self.run("rev-parse", "--verify", ref + "^{commit}").stdout.decode().strip()

    def exists(self, sha):
        return self.run("cat-file", "-e", sha + "^{commit}", check=False).returncode == 0

    def is_ancestor(self, older, newer):
        code = self.run("merge-base", "--is-ancestor", older, newer, check=False).returncode
        if code not in (0, 1):
            raise RuntimeError("git merge-base --is-ancestor failed for " + older + " and " + newer)
        return code == 0

    def tree(self, ref):
        sha = self.sha(ref)
        if sha not in self.trees:
            entries = {}
            for line in self.run("ls-tree", "-r", "-z", "--full-tree", sha).stdout.split(b"\0"):
                if not line:
                    continue
                meta, path = line.split(b"\t", 1)
                mode, kind, blob = meta.decode().split()
                if kind == "blob":
                    entries[path.decode()] = (mode, blob)
            self.trees[sha] = entries
        return self.trees[sha]

    def blob(self, blob):
        return self.run("cat-file", "blob", blob).stdout

    def merge_base(self, a, b):
        return self.run("merge-base", a, b).stdout.decode().strip()


def resolve(tree, source, specifier):
    base = posixpath.normpath(posixpath.join(posixpath.dirname(source), specifier))
    for candidate in (base, base + ".ts", base + ".tsx", base + ".js", base + "/index.ts"):
        if candidate in tree:
            return candidate
    return None


def closure(git, ref):
    """Tracked files the measured path depends on at `ref`, with a digest over mode+blob+path."""
    tree = git.tree(ref)
    missing = [path for path in ENTRYPOINTS if path not in tree]
    if missing:
        raise RuntimeError("closure entrypoint missing at " + ref + ": " + ", ".join(missing))
    seen, todo = set(), list(ENTRYPOINTS)
    while todo:
        path = todo.pop()
        if path in seen or excluded(path):
            continue
        seen.add(path)
        if not path.endswith((".ts", ".tsx", ".js", ".mjs")):
            continue
        for match in IMPORT.finditer(git.blob(tree[path][1]).decode(errors="replace")):
            target = resolve(tree, path, match.group(1))
            if target and target not in seen:
                todo.append(target)
    seen.update(path for path in EXTRAS if path in tree and not excluded(path))
    files = sorted(seen)
    listing = "".join(f"{tree[p][0]} {tree[p][1]} {p}\n" for p in files)
    return dict(sha256=hashlib.sha256(listing.encode()).hexdigest(), files={p: tree[p][1] for p in files})


def read_json(git, ref, path):
    entry = git.tree(ref).get(path)
    return None if entry is None else json.loads(git.blob(entry[1]))


def receipts(git, ref):
    """(path, parsed receipt or None, SHA-256 of the file's exact bytes) for every committed receipt."""
    found = []
    for path, (_, blob) in sorted(git.tree(ref).items()):
        if path.startswith(RECEIPT_DIR + "/" + ROW + "-") and path.endswith(".json"):
            raw = git.blob(blob)
            try:
                data = json.loads(raw)
            except ValueError:
                data = None
            found.append((path, data, hashlib.sha256(raw).hexdigest()))
    return found


def group_of(seconds):
    for name, low, high in GROUPS:
        if low < seconds <= high or (low == 0 and seconds <= high):
            return name
    raise ValueError("invalid clip length")


def p50(values):
    """Nearest rank, lower middle; the same rule as scripts/dictation-stats.ts percentile()."""
    ordered = sorted(values)
    return ordered[-(-len(ordered) // 2) - 1]


def pass_plan(clips, index):
    """The bench's order (scripts/dictation-realtime.ts passPlan): pass 0 every clip, later passes
    only the <=20 s clips, each rotated by 7 per pass so a repeated pass cannot match."""
    chosen = clips if index == 0 else [c for c in clips if group_of(c["seconds"]) == "le20"]
    offset = (index * 7) % max(1, len(chosen))
    return [c["id"] for c in chosen[offset:] + chosen[:offset]]


# Field schemas. "f": finite number (int or float, never bool or string); "i": int; "i?": int or
# null; "s": a fixed label; dicts nest. Unknown keys fail: receipts carry named numbers only.
TAKE = {"id": "s", "release_to_ready_ms": "f", "release_wall_ms": "f", "ready_wall_ms": "f",
        "first_pcm_wall_ms": "f", "clip_end_wall_ms": "f", "clip_bytes_emitted": "i",
        "recorder_bytes_emitted": "i", "captured_bytes": "i", "stop_ack": "s", "backend": "s",
        "polish_status": "s", "plain": {"backend": "s", "polish_status": "s", "added": "i", "lost": "i"},
        "reference": {"added": "i", "missing": "i"}, "load1": "f", "tree_footprint_mb": "i?", "identity_sha256": "s"}
PASS = {"load1_before": "f", "load1_after": "f", "takes": "list"}
SETTINGS = {key: "b" for key in ("polish", "warm_prefix", "smart_chunks", "outro_gate", "coherent_paragraphs",
                                    "pause_paragraphs", "chunked_stt")}
SETTING_KEYS = set(SETTINGS)
MODELS = {"recognizer": "s", "parakeet_weights_sha256": "s", "parakeet_config_sha256": "s",
          "parakeet_tokenizer_sha256": "s", "qwen_revision": "s", "qwen_sha256": "s", "polish_model": "t", "stop": "s"}
RUNTIME = {"bun_version": "s", "parakeet_python_sha256": "s", "mlx_python_sha256": "s", "mlx_lm_version": "s"}
# The full pin set set-ceiling writes; a pinned config must carry exactly this, nothing less.
PINS = {"models": {k: v for k, v in MODELS.items() if k != "polish_model"}, "runtime": RUNTIME, "settings": SETTINGS}
GROUP = {"n": "i", "p50": "f?", "p90": "f?"}
TOP = {"row": "s", "schema": "i", "measured_sha": "s", "closure_sha256": "s", "closure_files": "i",
       "dirty": "b", "host": {"cpu": "t", "memory_bytes": "i"}, "models": MODELS, "runtime": RUNTIME,
       "settings": SETTINGS, "polish": "s", "complete": "b", "loaded": "b", "measured_at": "t",
       "passes": "list", "value_ms": "f?", "groups": {name: GROUP for name, _, _ in GROUPS},
       "plain_words": {"added": "i", "lost": "i"},
       "memory": {"free_percent_before": "i?", "free_percent_after": "i?", "max_tree_footprint_mb": "i?"}}


def identity_sha256(receipt):
    """What a worker really loaded: models, runtime and switches, as canonical JSON (the bench's
    identityDigest() in scripts/dictation-realtime.ts). Every take must carry the receipt's own."""
    body = {key: receipt[key] for key in ("models", "runtime", "settings")}
    return hashlib.sha256(json.dumps(body, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def percentile(values, p):
    """Nearest rank, the same rule as scripts/dictation-stats.ts percentile()."""
    ordered = sorted(values)
    return ordered[math.ceil(len(ordered) * p) - 1]


def public_shape(receipt):
    """Reasons a committed receipt breaks the numbers-only contract, judged apart from its result."""
    if not isinstance(receipt, dict):
        return ["is not a JSON object"]
    reasons = shape(receipt, TOP, "")
    for index, measured in enumerate(receipt.get("passes") if isinstance(receipt.get("passes"), list) else []):
        reasons += ["pass " + str(index) + " " + r for r in shape(measured, PASS, "")]
        takes = measured.get("takes") if isinstance(measured, dict) else None
        for take in takes if isinstance(takes, list) else []:
            name = take.get("id") if isinstance(take, dict) and isinstance(take.get("id"), str) else "?"
            reasons += ["pass " + str(index) + " take " + name[:40] + " " + r for r in shape(take, TAKE, "")]
    return reasons


def finite(value):
    return type(value) in (int, float) and math.isfinite(value)


def shape(value, schema, where):
    """Reasons a value breaks its schema; empty when it fits exactly."""
    if isinstance(schema, dict):
        if not isinstance(value, dict):
            return [(where or "value") + " is not an object"]
        reasons = [(where + " " if where else "") + "has unnamed field " + key for key in sorted(set(value) - set(schema))]
        for key, sub in schema.items():
            path = (where + "." if where else "") + key
            reasons.extend([path + " missing"] if key not in value else shape(value[key], sub, path))
        return reasons
    ok = {"f": finite(value), "f?": value is None or finite(value), "i": type(value) is int,
          "i?": value is None or type(value) is int, "b": type(value) is bool,
          "s": isinstance(value, str) and bool(LABEL.fullmatch(value)),
          "t": isinstance(value, str) and 0 < len(value) <= 80 and value.isprintable(),
          "list": isinstance(value, list)}[schema]
    return [] if ok else [where + " has the wrong type"]


def take_failures(take, clip):
    """Integrity of one real-time take. Returns reasons, empty when sound."""
    name = str(take.get("id")) if isinstance(take, dict) else "?"
    reasons = ["malformed: take " + name + " " + r for r in shape(take, TAKE, "")]
    if reasons:
        return reasons
    value, release, ready = take["release_to_ready_ms"], take["release_wall_ms"], take["ready_wall_ms"]
    first, end = take["first_pcm_wall_ms"], take["clip_end_wall_ms"]
    clip_ms = clip["seconds"] * 1000
    if not (0 < value < 600_000):
        reasons.append("timing: take " + name + " has no positive release-to-ready value")
    if abs(value - (ready - release)) > CLOCK_AGREEMENT_MS:
        reasons.append("timing: take " + name + " clock does not start at key release")
    if release + RELEASE_SKEW_MS < end:
        reasons.append("timing: take " + name + " released before its clip finished playing")
    if release > end + MAX_RELEASE_DELAY_MS:
        reasons.append(f"timing: take {name} released more than {MAX_RELEASE_DELAY_MS} ms after clip end")
    if abs(end - first - clip_ms) > REALTIME_TOLERANCE * clip_ms:
        reasons.append("timing: take " + name + " clip was not played at real-time pace")
    if take["clip_bytes_emitted"] != round(clip["seconds"] * 32000):
        reasons.append("timing: take " + name + " recorder did not emit the whole clip")
    if take["stop_ack"] != "accept":
        reasons.append("capture: take " + name + " stop was not accepted")
    got, sent = take["captured_bytes"], take["recorder_bytes_emitted"]
    if got < take["clip_bytes_emitted"] or got > sent or sent - got > RECORDER_FRAME_BYTES or got % 2:
        reasons.append(f"capture: take {name} captured {got} of {sent} bytes sent (clip {take['clip_bytes_emitted']}; "
                       f"at most one {RECORDER_FRAME_BYTES}-byte frame may be missing, after the whole clip)")
    for path, label in (("timed", take["backend"]), ("plain", take["plain"]["backend"])):
        if not label.startswith(RECOGNIZER) or "whisper" in label or "fallback" in label or "mixed(" in label:
            reasons.append("wrong-runtime: take " + name + " " + path + " path used " + label)
    for path, status in (("timed", take["polish_status"]), ("plain", take["plain"]["polish_status"])):
        if status != GOOD_POLISH:
            reasons.append("wrong-model: take " + name + " " + path + " path polish " + status)
    plain = take["plain"]
    if plain["added"] != 0 or plain["lost"] != 0:
        reasons.append(f"words: take {name} lost {plain['lost']} and added {plain['added']} words against the plain path")
    return reasons


def evaluate(receipt, clips, config, closure_now, polish_model, git=None, ref=None, receipt_sha256=None):
    """Judge one receipt against the head's corpus, pins, closure and ceiling. With `git`, `ref` is the
    judged commit: the receipt's measured commit must be in its history. `receipt_sha256` is the
    digest of the receipt file's bytes, the only key an audited word variant matches on."""
    if not isinstance(receipt, dict) or receipt.get("row") != ROW or receipt.get("schema") != SCHEMA:
        return dict(status="FAIL", failures=["malformed: not a " + ROW + " schema " + str(SCHEMA) + " receipt"])
    failures = ["malformed: receipt " + r for r in public_shape(receipt)]
    if failures:
        return dict(status="FAIL", failures=failures)
    identity = identity_sha256(receipt)
    if receipt["complete"] is not True:
        failures.append("incomplete: a smoke or partial run never counts")
    if receipt["dirty"] is not False:
        failures.append("dirty: measured tree had uncommitted closure changes")
    if not receipt["host"]["cpu"].startswith("Apple M1"):
        failures.append("wrong-host: not measured on an Apple M1")
    if receipt["models"]["polish_model"] != polish_model:
        failures.append("wrong-model: polish model is not the product default")
    if receipt["models"]["recognizer"] != "parakeet":
        failures.append("wrong-runtime: recognizer is not Parakeet")
    if not receipt["settings"]["polish"] or receipt["polish"] != "on":
        failures.append("wrong-model: polish was not on")
    if not receipt["settings"]["warm_prefix"]:
        # 2.4.21 primes the polish prompt prefix before every take; without it a take pays ~5 s more.
        failures.append("wrong-model: the polish prefix warm-up was not on")
    pins = config.get("pins")
    if pins:
        for section in sorted(pins):
            for key in sorted(pins[section]):
                if receipt.get(section, {}).get(key) != pins[section][key]:
                    failures.append("wrong-model: " + section + "." + key + " differs from the pin")
    stale = receipt["closure_sha256"] != closure_now["sha256"]
    stale_files = None
    if git is None:
        if stale:
            failures.append("stale: receipt measured a different dictation closure")
    else:
        # A stale receipt is still checked against its own measured commit, like a current one.
        measured = receipt["measured_sha"]
        if not re.fullmatch(r"[0-9a-f]{40}", measured):
            failures.append("unverifiable: measured_sha is not a full commit id")
        elif not git.exists(measured):
            failures.append("unverifiable: measured commit " + measured + " is not in this clone; the check "
                            "needs full history (the workflow fetches with fetch-depth 0)")
        elif ref is None or not git.is_ancestor(measured, ref):
            failures.append("unrelated: measured commit " + measured + " is not an ancestor of the judged commit "
                            + str(ref) + "; a receipt counts only on the history it was measured on")
        elif closure(git, measured)["sha256"] != receipt["closure_sha256"]:
            failures.append("forged: closure digest does not match its own measured commit")
        elif len(closure(git, measured)["files"]) != receipt["closure_files"]:
            failures.append("malformed: recorded closure file count differs from its own measured commit")
        elif stale:
            stale_files = sorted(closure_files_diff(git, measured, closure_now))
    by_id = {clip["id"]: clip for clip in clips}
    passes = receipt["passes"]
    groups, words, loaded = {name: [] for name, _, _ in GROUPS}, dict(added=0, lost=0), False
    rss, judged, variants, le20s = [], [], [], {}
    for index, measured in enumerate(passes):
        problems = shape(measured, PASS, "")
        if problems:
            failures.extend("malformed: pass " + str(index) + " " + p for p in problems)
            continue
        loaded |= max(measured["load1_before"], measured["load1_after"]) > LOADED_LOAD1
        takes = measured["takes"]
        ids = [take.get("id") if isinstance(take, dict) else None for take in takes]
        if ids != pass_plan(clips, index):
            failures.append("incomplete: pass " + str(index) + " is not its plan (every clip in pass 0, "
                            "the <=20 s clips later, each in its rotated order)")
            # Still judge the takes it has, so a smoke run reports their integrity too.
        # Every take's own 1-minute load counts, not only the pass endpoints.
        loaded |= any(take["load1"] > LOADED_LOAD1 for take in takes)
        for take in takes:
            clip = by_id.get(take.get("id")) if isinstance(take, dict) else None
            if clip is None:
                failures.append("malformed: pass " + str(index) + " has a take that is not a corpus clip")
                continue
            problems = take_failures(take, clip)
            if take.get("identity_sha256") != identity:
                problems.append("wrong-model: take " + take["id"] + " was measured under another model, runtime or "
                                "switch identity than the receipt names")
            judged.append((index, take, clip, problems))
    # A word difference is excused only by an audited entry for exactly this receipt, pass and take.
    for index, take, clip, problems in judged:
        if not (problems and all(p.startswith("words: ") for p in problems)):
            continue
        for entry in AUDITED_WORD_VARIANTS:
            if (receipt_sha256 is not None and entry["receipt_sha256"] == receipt_sha256 and
                    entry["pass_index"] == index and entry["clip"] == take["id"] and
                    entry["lost"] == take["plain"]["lost"] and entry["added"] == take["plain"]["added"]):
                variants.append(take["id"] + " pass " + str(index) + " (audited)")
                problems.clear()
                break
    previous_ready = None
    for index, take, clip, problems in judged:
        failures.extend(problems)
        if any(p.startswith("malformed: ") for p in problems):
            continue
        # Totals cover every well-formed take, so a refused take is reported once, as itself.
        if take["tree_footprint_mb"] is not None:
            rss.append(take["tree_footprint_mb"])
        words["added"] += take["plain"]["added"]
        words["lost"] += take["plain"]["lost"]
        groups[group_of(clip["seconds"])].append(float(take["release_to_ready_ms"]))
        if group_of(clip["seconds"]) == "le20":
            le20s.setdefault(index, []).append(float(take["release_to_ready_ms"]))
        if problems:
            continue
        if previous_ready is not None and take["first_pcm_wall_ms"] <= previous_ready:
            failures.append("repeated: pass " + str(index) + " take " + take["id"] + " overlaps an earlier take")
        previous_ready = take["ready_wall_ms"]
    values = [p50(v) for _, v in sorted(le20s.items())]
    needed = LOADED_PASSES if loaded else 1
    if len(passes) != needed:
        failures.append(f"incomplete: {len(passes)} passes, the plan needs exactly {needed}"
                        + (" (1-minute load above 12)" if loaded else ""))
    if receipt["loaded"] is not loaded:
        failures.append("malformed: recorded loaded flag differs from its passes")
    value = p50(values) if values else None
    if receipt["value_ms"] != value:
        failures.append("malformed: recorded value differs from its own takes")
    if receipt["plain_words"] != words:
        failures.append("malformed: recorded word totals differ from its own takes")
    info = {name: dict(n=len(v), p50=percentile(v, .5) if v else None, p90=percentile(v, .9) if v else None)
            for name, v in groups.items()}
    if receipt["groups"] != info:
        failures.append("malformed: recorded group summaries differ from its own takes")
    memory = receipt["memory"]
    if memory["max_tree_footprint_mb"] != (max(rss) if rss else None) or not all(
            v is None or 0 <= v <= 100 for v in (memory["free_percent_before"], memory["free_percent_after"])):
        failures.append("malformed: recorded memory differs from its own takes or is not a percentage")
    result = dict(value_ms=value, groups=info, plain_words=words, loaded=loaded, passes=len(passes),
                  measured_sha=receipt["measured_sha"], word_variants=variants, failures=failures)
    if stale and (failures or stale_files is None) and not any(f.startswith("stale: ") for f in failures):
        failures.append("stale: receipt measured a different dictation closure")
    if failures:
        return dict(result, status="FAIL")
    ceiling = config_ceiling(config)
    if ceiling is None:
        return dict(result, status="NO-CEILING", ceiling_ms=None)
    result["ceiling_ms"] = ceiling
    if value > ceiling:
        return dict(result, status="FAIL", failures=["over-ceiling: p50 " + str(value) + " ms > " + str(ceiling) + " ms"])
    if stale:
        # Sound, under the ceiling, but measured on other code: the number belongs to that commit.
        result = {k: v for k, v in result.items() if k not in ("value_ms", "groups")}
        return dict(result, status="STALE", value_ms=None, receipt_value_ms=value, receipt_groups=info,
                    receipt_measured_sha=receipt["measured_sha"], stale_files=stale_files)
    return dict(result, status="PASS")


def config_ceiling(config):
    """The lead's number, else the value of the receipt the lead named. Never a guess."""
    if not config.get("pins"):
        return None
    if finite(config.get("ceiling_ms")):
        return float(config["ceiling_ms"])
    named = config.get("_ceiling_receipt_data") or {}
    return float(named["value_ms"]) if finite(named.get("value_ms")) else None


def validate_config(config, where):
    if not isinstance(config, dict) or config.get("row") != ROW:
        raise RuntimeError("row config " + CONFIG + " missing or malformed at " + where)
    allowed = {"row", "description", "ceiling_ms", "ceiling_receipt", "pins"}
    if set(config) - allowed:
        raise RuntimeError("row config has unnamed fields at " + where)
    if config.get("ceiling_ms") is not None and not (finite(config["ceiling_ms"]) and config["ceiling_ms"] > 0):
        raise RuntimeError("row config ceiling_ms is not a positive number at " + where)
    pins = config.get("pins")
    if pins is not None and shape(pins, PINS, "pins"):
        raise RuntimeError("row config pins are not the full typed set set-ceiling writes at " + where
                           + " (" + "; ".join(shape(pins, PINS, "pins")[:3]) + ")")
    if (config.get("ceiling_ms") is not None or config.get("ceiling_receipt")) and not pins:
        raise RuntimeError("row config has a ceiling without pins at " + where)
    return config


def load_config(git, ref):
    config = validate_config(read_json(git, ref, CONFIG), ref)
    named = config.get("ceiling_receipt")
    if named:
        data = read_json(git, ref, named)
        if not (isinstance(data, dict) and data.get("row") == ROW and finite(data.get("value_ms"))):
            raise RuntimeError("ceiling receipt " + str(named) + " missing or malformed at " + ref)
        config["_ceiling_receipt_data"] = data
    return config


def head_polish_model(git, ref):
    entry = git.tree(ref).get("src/stt-polish.ts")
    match = entry and re.search(r'DEFAULT_POLISH_MODEL\s*=\s*"([^"]+)"', git.blob(entry[1]).decode())
    return match.group(1) if match else None


def corpus(git, ref):
    clips = read_json(git, ref, "scripts/dictation-manifest.json")
    if not isinstance(clips, list) or not clips:
        raise RuntimeError("corpus manifest missing at " + ref)
    return [dict(id=c["id"], seconds=float(c["seconds"])) for c in clips]


def loosened(git, base, head):
    """Ceilings only tighten (ratchet rule 5) against the current base, receipt-derived included.
    A base without the row (bootstrap) has no ceiling to loosen; a broken one is an error."""
    if CONFIG not in git.tree(base):
        return None
    old, new = config_ceiling(load_config(git, base)), config_ceiling(load_config(git, head))
    if old is not None and (new is None or new > old):
        return f"loosened: ceiling {old} ms at base, {new} ms at head"
    return None


def policy_changes(git, base, head):
    before, after = git.tree(base), git.tree(head)
    paths = set(before) | set(after)
    return sorted(p for p in paths if (p in POLICY_PATHS or (p.startswith(RECEIPT_DIR + "/")))
                  and before.get(p) != after.get(p))


def absolute(git, ref):
    clips, config, model = corpus(git, ref), load_config(git, ref), head_polish_model(git, ref)
    now = closure(git, ref)
    found = receipts(git, ref)
    base = dict(row=ROW, kind="measured", measured_ref=git.sha(ref), closure_sha256=now["sha256"],
                closure_files=len(now["files"]))
    if not found:
        return dict(base, status="FAIL", value_ms=None, failures=["missing: no committed " + ROW + " receipt"])
    head = git.sha(ref)
    judged = [(path, receipt, evaluate(receipt, clips, config, now, model, git, head, digest))
              for path, receipt, digest in found]
    current = [item for item in judged if isinstance(item[1], dict) and item[1].get("closure_sha256") == now["sha256"]]
    pool = current or judged
    # Newest measurement on this closure decides; older ones are history.
    path, receipt, verdict = max(pool, key=lambda item: str((item[1] if isinstance(item[1], dict) else {}).get("measured_at", "")))
    # Every committed receipt keeps the numbers-only contract, whichever one decides the row.
    broken = [f"malformed: {other} {reason}" for other, data, _ in found
              for reason in (["is not a schema " + str(SCHEMA) + " " + ROW + " receipt"]
                             if not (isinstance(data, dict) and data.get("row") == ROW and data.get("schema") == SCHEMA)
                             else public_shape(data))]
    if broken:
        verdict = dict(verdict, status="FAIL", failures=verdict.get("failures", []) + broken)
    return dict(base, receipt=path, **verdict)


def check(git, ref, base=None, require_current=False):
    """Judge `ref`. With `require_current` (a release, a speed claim) only PASS passes: the head is judged
    absolutely, never inherited, the ceiling is still compared with the base, and STALE, NO-CEILING
    or anything else is a failure."""
    result = judge(git, ref, base, inherit=not require_current)
    if require_current and result["status"] != "PASS":
        reason = ("--require-current accepts only PASS, measured on this dictation closure; got " + result["status"]
                  + (" (receipt measured at " + result["receipt_measured_sha"] + ")" if result.get("receipt_measured_sha") else ""))
        result = dict(result, status="FAIL", failures=result.get("failures", []) + ["strict: " + reason])
    return result


def warnings(result):
    """Workflow annotations: a STALE result (measured commit and changed closure files), and a pull
    request that changes how the row itself is judged (checker, its tests, its workflow)."""
    lines = []
    if result.get("status") == "STALE":
        files = result.get("stale_files") or []
        shown = ", ".join(files[:20]) + (f" (+{len(files) - 20} more)" if len(files) > 20 else "")
        lines.append(f"::warning title={ROW} STALE::receipt measured at {result['receipt_measured_sha']} on another "
                     f"dictation closure; changed: {shown or 'none listed'}. Its number is that commit's, not this one's. "
                     f"Re-measure on the M1 before a release or a speed claim (check --require-current).")
    if result.get("policy_review"):
        lines.append(f"::warning title={ROW} POLICY CHANGED::this pull request changes how the row is judged "
                     f"({', '.join(result['policy_review'])}). It was judged by the base checker; the change itself "
                     f"needs a reviewer's eyes before merge.")
    return lines


def limits_changed(git, older, newer):
    """Which of the row's limits (pins, ceiling, ceiling receipt) differ; a base without the row counts."""
    before = read_json(git, older, CONFIG) if CONFIG in git.tree(older) else {}
    after = read_json(git, newer, CONFIG)
    before, after = (value if isinstance(value, dict) else {} for value in (before, after))
    return [key for key in LIMIT_KEYS if before.get(key) != after.get(key)]


def judge(git, ref, base=None, inherit=True):
    load_config(git, ref)  # missing or broken config fails before anything can inherit
    if base is None:
        return absolute(git, ref)
    merge = git.merge_base(base, ref)
    now = closure(git, ref)
    try:
        before = closure(git, merge)["sha256"]
    except RuntimeError:
        before = None
    policy = policy_changes(git, merge, ref)
    problem = loosened(git, base, ref)
    review = [p for p in REVIEWED_PATHS if git.tree(merge).get(p) != git.tree(ref).get(p)]
    if inherit and before == now["sha256"] and not policy and problem is None:
        try:
            main = absolute(git, merge)
        except RuntimeError as error:
            main = dict(status="FAIL", failures=[str(error)])
        return dict(row=ROW, kind="measured", status="INHERITED", measured_ref=git.sha(ref), base_ref=merge,
                    closure_sha256=now["sha256"], value_ms=main.get("value_ms"),
                    base_status=main.get("status"), failures=main.get("failures", []), policy_review=review,
                    note="this change touches neither the dictation closure nor the row's policy; base status is shown, not judged")
    result = absolute(git, ref)
    if problem:
        result = dict(result, status="FAIL", failures=result.get("failures", []) + [problem])
    limits = limits_changed(git, merge, ref)
    if limits and result["status"] != "PASS":
        # A new pin or ceiling must rest on a measurement of this head, not an older commit's.
        result = dict(result, status="FAIL", failures=result.get("failures", []) + [
            "policy: this pull request changes " + ", ".join(limits) + "; that needs a receipt measured on its own "
            "dictation closure that passes, got " + result["status"]])
    result.update(base_ref=merge, policy_changed=policy, limits_changed=limits, policy_review=review,
                  closure_changed=sorted(closure_files_diff(git, merge, now)))
    return result


def closure_files_diff(git, base, now):
    try:
        before = closure(git, base)["files"]
    except RuntimeError:
        return list(now["files"])
    return [p for p in set(before) | set(now["files"]) if before.get(p) != now["files"].get(p)]


EXIT = {"PASS": 0, "INHERITED": 0, "STALE": 0, "NO-CEILING": 3, "FAIL": 1}


def set_ceiling(git, receipt_path, ceiling_ms=None):
    """Lead action: pin the models, runtime and settings of a complete receipt and read the
    ceiling from it (or from an explicit number). Refuses to loosen the effective ceiling."""
    path = Path(receipt_path).resolve()
    relative = path.relative_to(git.repo.resolve()).as_posix()
    if not relative.startswith(RECEIPT_DIR + "/" + ROW + "-"):
        raise RuntimeError("ceiling receipts live under " + RECEIPT_DIR)
    raw = path.read_bytes()
    receipt = json.loads(raw)
    config_path = git.repo / CONFIG
    config = validate_config(json.loads(config_path.read_text()), "working tree")
    measured = receipt["measured_sha"]
    verdict = evaluate(receipt, corpus(git, measured), dict(config, pins=None), closure(git, measured),
                       head_polish_model(git, measured), git, git.sha("HEAD"), hashlib.sha256(raw).hexdigest())
    if verdict["status"] == "FAIL":
        raise RuntimeError("receipt cannot set a ceiling: " + "; ".join(verdict["failures"]))
    current = dict(config)
    if config.get("ceiling_receipt"):
        current["_ceiling_receipt_data"] = json.loads((git.repo / config["ceiling_receipt"]).read_text())
    old = config_ceiling(current)
    new = ceiling_ms if ceiling_ms is not None else verdict["value_ms"]
    if old is not None and new > old:
        raise RuntimeError("refusing to loosen the ceiling without a lead ruling")
    config["pins"] = {section: {key: receipt[section][key] for key in fields} for section, fields in PINS.items()}
    config["ceiling_receipt"] = relative
    config["ceiling_ms"] = ceiling_ms
    validate_config(config, "proposed ceiling")
    config_path.write_text(json.dumps(config, indent=2, allow_nan=False) + "\n")
    return config


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = parser.add_subparsers(dest="action", required=True)
    one = sub.add_parser("check")
    one.add_argument("--ref", default="HEAD")
    one.add_argument("--base")
    one.add_argument("--output", type=Path)
    one.add_argument("--require-current", action="store_true",
                     help="only PASS passes (never inherited, STALE or NO-CEILING): before a release and on a "
                          "PR that claims a speed number")
    digest = sub.add_parser("closure")
    digest.add_argument("--ref", default="HEAD")
    digest.add_argument("--files", action="store_true")
    take = sub.add_parser("check-take", help="validate one take JSON from stdin (bench self-test)")
    take.add_argument("--seconds", type=float, required=True)
    local = sub.add_parser("check-receipt", help="judge an uncommitted receipt file against HEAD")
    local.add_argument("--file", type=Path, required=True)
    ceiling = sub.add_parser("set-ceiling")
    ceiling.add_argument("--receipt", required=True)
    ceiling.add_argument("--ceiling-ms", type=float)
    args = parser.parse_args(argv)
    git = Git()
    if args.action == "closure":
        result = closure(git, args.ref)
        print(json.dumps(result if args.files else dict(sha256=result["sha256"], files=len(result["files"]))))
        return 0
    if args.action == "check-take":
        reasons = take_failures(json.load(sys.stdin), dict(seconds=args.seconds))
        print(json.dumps(dict(failures=reasons)))
        return 1 if reasons else 0
    if args.action == "check-receipt":
        raw = args.file.read_bytes()
        try:
            receipt = json.loads(raw)
        except ValueError:
            receipt = None
        result = evaluate(receipt, corpus(git, "HEAD"), load_config(git, "HEAD"), closure(git, "HEAD"),
                          head_polish_model(git, "HEAD"), git, git.sha("HEAD"), hashlib.sha256(raw).hexdigest())
        print(json.dumps(result), flush=True)
        return EXIT[result["status"]]
    if args.action == "set-ceiling":
        print(json.dumps(set_ceiling(git, args.receipt, args.ceiling_ms), indent=2))
        return 0
    try:
        result = check(git, args.ref, args.base, require_current=args.require_current)
    except RuntimeError as error:
        result = dict(row=ROW, kind="measured", status="FAIL", value_ms=None, failures=[str(error)])
    print(json.dumps(result), flush=True)
    for note in warnings(result):
        print(note, flush=True)
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(result, indent=2) + "\n")
    return EXIT[result["status"]]


if __name__ == "__main__":
    raise SystemExit(main())
