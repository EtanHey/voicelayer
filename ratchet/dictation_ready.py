#!/usr/bin/env python3
"""dictation-ready-le20s: the M1-measured row whose receipt hosted CI checks.

Hosted runners have no models and are not an M1, so they never measure this row. They check
a committed receipt that the M1 bench (`scripts/bench-dictation-m1.ts <name> realtime`) wrote:

* The receipt binds to a *closure digest*: every tracked file the measured dictation path
  imports (static relative imports from the bench entrypoints, plus the non-TS files it runs),
  hashed by git blob id. A receipt measured on identical code stays valid on any commit; a
  change to any closure file makes every older receipt stale.
* A pull request that leaves the closure unchanged is judged INHERITED: its delta cannot move
  the number, so it stays mergeable without an M1 run, whatever main's own state is. A pull
  request that changes the closure needs a receipt measured on its closure, else FAIL.
* Push-to-main (no base) is judged absolutely, so a stale main is red on main itself.
* The ceiling is never invented. Until the lead sets it (`set-ceiling`), the row reports its
  value with status NO-CEILING, which is not a pass.

Receipts hold numbers and public corpus ids only: no text.
"""
import argparse
import hashlib
import json
import posixpath
import re
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
ROW = "dictation-ready-le20s"
CONFIG = "ratchet/dictation-ready.json"
RECEIPT_DIR = "ratchet/receipts/m1"
SCHEMA = 1
ENTRYPOINTS = ("scripts/bench-dictation-m1.ts", "scripts/dictation-realtime.ts",
               "src/socket-handlers.ts", "src/recording-input-device-helper.ts")
# Run by path, not imported: the recorder fixture, the private MLX launcher, the corpus,
# Parakeet's worker, the VAD weights and the dependency pins.
EXTRAS = ("scripts/dictation-paced-rec.py", "scripts/dictation-mlx.py", "scripts/dictation-manifest.json",
          "src/parakeet-worker.py", "src/parakeet_merge_bridge.py", "src/parakeet-runtime.lock",
          "models/silero_vad.onnx", "package.json", "bun.lock")
GROUPS = (("le20", 0, 20), ("20to40", 20, 40), ("gt40", 40, float("inf")))
LOADED_LOAD1 = 12
LOADED_PASSES = 3
BAD_POLISH = {"unavailable", "failed", "shadowed"}
# Per-take timing integrity, in ms. Both clocks are read in the bench process at the same
# moments; the wall clock also orders the recorder's emission against the key release.
CLOCK_AGREEMENT_MS = 25
RELEASE_SKEW_MS = 5
REALTIME_FLOOR = 0.97
IMPORT = re.compile(r"""(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+|\brequire\(\s*|new\s+URL\(\s*)["'](\.{1,2}/[^"'\s]+)["']""")


class Git:
    def __init__(self, repo=REPO):
        self.repo = Path(repo)

    def run(self, *args, check=True):
        result = subprocess.run(["git", "-C", str(self.repo), *args], capture_output=True)
        if check and result.returncode:
            raise RuntimeError("git " + args[0] + " failed: " + result.stderr.decode(errors="replace").strip())
        return result

    def sha(self, ref):
        return self.run("rev-parse", "--verify", ref + "^{commit}").stdout.decode().strip()

    def exists(self, sha):
        return self.run("cat-file", "-e", sha + "^{commit}", check=False).returncode == 0

    def tree(self, ref):
        entries = {}
        for line in self.run("ls-tree", "-r", "-z", "--full-tree", ref).stdout.split(b"\0"):
            if not line:
                continue
            meta, path = line.split(b"\t", 1)
            mode, kind, blob = meta.decode().split()
            if kind == "blob":
                entries[path.decode()] = (mode, blob)
        return entries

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
        if path in seen:
            continue
        seen.add(path)
        if not path.endswith((".ts", ".tsx", ".js", ".mjs")):
            continue
        for match in IMPORT.finditer(git.blob(tree[path][1]).decode(errors="replace")):
            target = resolve(tree, path, match.group(1))
            if target and target not in seen:
                todo.append(target)
    seen.update(path for path in EXTRAS if path in tree)
    files = sorted(seen)
    listing = "".join(f"{tree[p][0]} {tree[p][1]} {p}\n" for p in files)
    return dict(sha256=hashlib.sha256(listing.encode()).hexdigest(), files={p: tree[p][1] for p in files})


def read_json(git, ref, path):
    entry = git.tree(ref).get(path)
    return None if entry is None else json.loads(git.blob(entry[1]))


def receipts(git, ref):
    found = []
    for path, (_, blob) in sorted(git.tree(ref).items()):
        if path.startswith(RECEIPT_DIR + "/" + ROW + "-") and path.endswith(".json"):
            try:
                found.append((path, json.loads(git.blob(blob))))
            except ValueError:
                found.append((path, None))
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


def take_failures(take, clip):
    """Integrity of one real-time take. Returns reasons, empty when sound."""
    reasons = []
    try:
        value = float(take["release_to_ready_ms"])
        release, ready = float(take["release_wall_ms"]), float(take["ready_wall_ms"])
        first, end = float(take["first_pcm_wall_ms"]), float(take["clip_end_wall_ms"])
        emitted = int(take["clip_bytes_emitted"])
    except (KeyError, TypeError, ValueError):
        return ["timing: take " + str(take.get("id")) + " lacks its clock fields"]
    clip_ms = clip["seconds"] * 1000
    if not (0 < value < 600_000):
        reasons.append("timing: take " + take["id"] + " has no positive release-to-ready value")
    if abs(value - (ready - release)) > CLOCK_AGREEMENT_MS:
        reasons.append("timing: take " + take["id"] + " clock does not start at key release")
    if release + RELEASE_SKEW_MS < end:
        reasons.append("timing: take " + take["id"] + " released before its clip finished playing")
    if end - first < REALTIME_FLOOR * clip_ms:
        reasons.append("timing: take " + take["id"] + " clip was not played at real-time pace")
    if emitted != round(clip["seconds"] * 32000):
        reasons.append("timing: take " + take["id"] + " recorder did not emit the whole clip")
    return reasons


def evaluate(receipt, clips, config, closure_now, polish_model, git=None):
    """Judge one receipt against the head's corpus, pins, closure and ceiling."""
    failures = []
    if not isinstance(receipt, dict) or receipt.get("row") != ROW or receipt.get("schema") != SCHEMA:
        return dict(status="FAIL", failures=["malformed: not a " + ROW + " schema " + str(SCHEMA) + " receipt"])
    if receipt.get("complete") is not True:
        failures.append("incomplete: a smoke or partial run never counts")
    if receipt.get("dirty") is not False:
        failures.append("dirty: measured tree had uncommitted closure changes")
    if not str(receipt.get("host", {}).get("cpu", "")).startswith("Apple M1"):
        failures.append("wrong-host: not measured on an Apple M1")
    models = receipt.get("models") or {}
    pins = config.get("pins")
    if models.get("polish_model") != polish_model:
        failures.append("wrong-model: polish model is not the product default")
    if pins:
        for key in sorted(pins):
            if models.get(key) != pins[key]:
                failures.append("wrong-model: " + key + " differs from the pinned model")
    if receipt.get("polish") != "on":
        failures.append("wrong-model: polish was not on")
    if receipt.get("closure_sha256") != closure_now["sha256"]:
        failures.append("stale: receipt measured a different dictation closure")
    elif git is not None:
        measured = str(receipt.get("measured_sha", ""))
        if not re.fullmatch(r"[0-9a-f]{40}", measured) or not git.exists(measured):
            failures.append("stale: measured commit is not in this repository")
        elif closure(git, measured)["sha256"] != receipt["closure_sha256"]:
            failures.append("forged: closure digest does not match its own measured commit")
    by_id = {clip["id"]: clip for clip in clips}
    wanted = sorted(clip["id"] for clip in clips if group_of(clip["seconds"]) == "le20")
    passes = receipt.get("passes") if isinstance(receipt.get("passes"), list) else []
    if not passes:
        failures.append("incomplete: no measured pass")
    values, groups, words, loaded = [], {name: [] for name, _, _ in GROUPS}, dict(added=0, lost=0), False
    for index, measured in enumerate(passes):
        takes = measured.get("takes") if isinstance(measured, dict) else None
        if not isinstance(takes, list):
            failures.append("malformed: pass " + str(index) + " has no takes")
            continue
        ids = sorted(take.get("id") for take in takes if take.get("id") in by_id and
                     group_of(by_id[take["id"]]["seconds"]) == "le20")
        if ids != wanted:
            failures.append("incomplete: pass " + str(index) + " does not hold every <=20 s clip exactly once")
        if any(take.get("id") not in by_id for take in takes):
            failures.append("incomplete: pass " + str(index) + " holds a clip outside the corpus")
            continue
        loads = [measured.get("load1_before"), measured.get("load1_after")]
        if not all(isinstance(x, (int, float)) for x in loads):
            failures.append("malformed: pass " + str(index) + " lacks its load average")
        elif max(loads) > LOADED_LOAD1:
            loaded = True
        le20 = []
        for take in takes:
            clip = by_id[take["id"]]
            failures.extend(take_failures(take, clip))
            if take.get("polish_status") in BAD_POLISH:
                failures.append("wrong-model: take " + take["id"] + " was not polished (" + str(take["polish_status"]) + ")")
            plain = take.get("plain") or {}
            if not all(type(plain.get(k)) is int for k in ("added", "lost")):
                failures.append("words: take " + take["id"] + " lacks its plain-path comparison")
            else:
                words["added"] += plain["added"]
                words["lost"] += plain["lost"]
            if isinstance(take.get("release_to_ready_ms"), (int, float)):
                groups[group_of(clip["seconds"])].append(float(take["release_to_ready_ms"]))
                if group_of(clip["seconds"]) == "le20":
                    le20.append(float(take["release_to_ready_ms"]))
        if le20:
            values.append(p50(le20))
    if words["added"] or words["lost"]:
        failures.append(f"words: real-time path added {words['added']} and lost {words['lost']} words against the plain path")
    if loaded and len(passes) < LOADED_PASSES:
        failures.append("loaded: 1-minute load above 12 needs " + str(LOADED_PASSES) + " passes")
    value = p50(values) if values else None
    if value is not None and receipt.get("value_ms") != value:
        failures.append("malformed: recorded value differs from its own takes")
    info = {name: dict(n=len(v), p50=p50(v) if v else None) for name, v in groups.items()}
    result = dict(value_ms=value, groups=info, plain_words=words, loaded=loaded, passes=len(passes),
                  measured_sha=receipt.get("measured_sha"), failures=failures)
    if failures:
        return dict(result, status="FAIL")
    ceiling = config_ceiling(config)
    if ceiling is None:
        return dict(result, status="NO-CEILING", ceiling_ms=None)
    result["ceiling_ms"] = ceiling
    if value > ceiling:
        return dict(result, status="FAIL", failures=["over-ceiling: p50 " + str(value) + " ms > " + str(ceiling) + " ms"])
    return dict(result, status="PASS")


def config_ceiling(config):
    """The lead's number, else the value of the receipt the lead named. Never a guess."""
    if not config.get("pins"):
        return None
    if isinstance(config.get("ceiling_ms"), (int, float)):
        return float(config["ceiling_ms"])
    named = config.get("_ceiling_receipt_data") or {}
    return float(named["value_ms"]) if isinstance(named.get("value_ms"), (int, float)) else None


def load_config(git, ref):
    config = read_json(git, ref, CONFIG)
    if not isinstance(config, dict) or config.get("row") != ROW:
        raise RuntimeError("row config " + CONFIG + " missing or malformed at " + ref)
    named = config.get("ceiling_receipt")
    if named:
        data = read_json(git, ref, named)
        config["_ceiling_receipt_data"] = data if isinstance(data, dict) and data.get("row") == ROW else None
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
    """Ceilings only tighten (ratchet rule 5). A lead ruling in the PR body overrides by hand."""
    try:
        before, after = load_config(git, base), load_config(git, head)
    except RuntimeError:
        return None
    old, new = config_ceiling(before), config_ceiling(after)
    if old is not None and (new is None or new > old):
        return f"loosened: ceiling {old} ms at base, {new} ms at head"
    return None


def absolute(git, ref):
    clips, config, model = corpus(git, ref), load_config(git, ref), head_polish_model(git, ref)
    now = closure(git, ref)
    found = receipts(git, ref)
    base = dict(row=ROW, kind="measured", measured_ref=git.sha(ref), closure_sha256=now["sha256"],
                closure_files=len(now["files"]))
    if not found:
        return dict(base, status="FAIL", value_ms=None, failures=["missing: no committed " + ROW + " receipt"])
    judged = []
    for path, receipt in found:
        verdict = evaluate(receipt, clips, config, now, model, git)
        judged.append((path, receipt, verdict))
    current = [item for item in judged if isinstance(item[1], dict) and item[1].get("closure_sha256") == now["sha256"]]
    pool = current or judged
    # Newest measurement on this closure decides; older ones are history.
    path, receipt, verdict = max(pool, key=lambda item: str((item[1] or {}).get("measured_at", "")))
    return dict(base, receipt=path, **verdict)


def check(git, ref, base=None):
    if base is None:
        return absolute(git, ref)
    merge = git.merge_base(base, ref)
    problem = loosened(git, merge, ref)
    try:
        before = closure(git, merge)["sha256"]
    except RuntimeError:
        before = None
    now = closure(git, ref)
    if before == now["sha256"] and problem is None:
        try:
            main = absolute(git, merge)
        except RuntimeError as error:
            main = dict(status="FAIL", failures=[str(error)])
        return dict(row=ROW, kind="measured", status="INHERITED", measured_ref=git.sha(ref), base_ref=merge,
                    closure_sha256=now["sha256"], value_ms=main.get("value_ms"),
                    base_status=main.get("status"), failures=main.get("failures", []),
                    note="this change leaves the dictation closure untouched; base status is shown, not judged")
    result = absolute(git, ref)
    if problem:
        result = dict(result, status="FAIL", failures=result.get("failures", []) + [problem])
    result["base_ref"] = merge
    result["closure_changed"] = sorted(set(closure_files_diff(git, merge, now)))
    return result


def closure_files_diff(git, base, now):
    try:
        before = closure(git, base)["files"]
    except RuntimeError:
        return list(now["files"])
    return [p for p in set(before) | set(now["files"]) if before.get(p) != now["files"].get(p)]


EXIT = {"PASS": 0, "INHERITED": 0, "NO-CEILING": 3, "FAIL": 1}


def set_ceiling(git, receipt_path, ceiling_ms=None):
    """Lead action: pin the models of a complete receipt and read the ceiling from it."""
    path = Path(receipt_path).resolve()
    relative = path.relative_to(git.repo.resolve()).as_posix()
    if not relative.startswith(RECEIPT_DIR + "/" + ROW + "-"):
        raise RuntimeError("ceiling receipts live under " + RECEIPT_DIR)
    receipt = json.loads(path.read_text())
    config_path = git.repo / CONFIG
    config = json.loads(config_path.read_text())
    probe = dict(config, pins=None)
    measured = receipt["measured_sha"]
    verdict = evaluate(receipt, corpus(git, measured), probe, closure(git, measured),
                       head_polish_model(git, measured), git)
    if verdict["status"] == "FAIL":
        raise RuntimeError("receipt cannot set a ceiling: " + "; ".join(verdict["failures"]))
    old = config.get("ceiling_ms")
    new = ceiling_ms if ceiling_ms is not None else verdict["value_ms"]
    if isinstance(old, (int, float)) and new > old:
        raise RuntimeError("refusing to loosen the ceiling without a lead ruling")
    config["pins"] = {key: receipt["models"][key] for key in ("recognizer", "parakeet_sha256", "qwen_revision", "stop")}
    config["ceiling_receipt"] = relative
    config["ceiling_ms"] = ceiling_ms
    config_path.write_text(json.dumps(config, indent=2) + "\n")
    return config


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = parser.add_subparsers(dest="action", required=True)
    one = sub.add_parser("check")
    one.add_argument("--ref", default="HEAD")
    one.add_argument("--base")
    one.add_argument("--output", type=Path)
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
        try:
            receipt = json.loads(args.file.read_text())
        except ValueError:
            receipt = None
        result = evaluate(receipt, corpus(git, "HEAD"), load_config(git, "HEAD"), closure(git, "HEAD"),
                          head_polish_model(git, "HEAD"), git)
        print(json.dumps(result), flush=True)
        return EXIT[result["status"]]
    if args.action == "set-ceiling":
        print(json.dumps(set_ceiling(git, args.receipt, args.ceiling_ms), indent=2))
        return 0
    try:
        result = check(git, args.ref, args.base)
    except RuntimeError as error:
        result = dict(row=ROW, kind="measured", status="FAIL", value_ms=None, failures=[str(error)])
    print(json.dumps(result), flush=True)
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(result, indent=2) + "\n")
    return EXIT[result["status"]]


if __name__ == "__main__":
    raise SystemExit(main())
