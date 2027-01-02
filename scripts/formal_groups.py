"""Schedule measured model checks and audit the results of their individual Actions steps."""
from collections import Counter
import hashlib
import json
import math
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import time

REPLAYS = {"record-while-processing", "notch-presentation"}
SWIFT = REPLAYS | {"speech-queue"}
SPEECH = "speech-queue"
# Models whose checks may run side by side on Linux, with each check's measured seconds on GitHub.
SIDE_BY_SIDE = {"press-recorder": Path(__file__).with_name("press-recorder-seconds.json")}
# The whole of such a model's check.sh. Anything more there would be skipped by `side_by_side`.
WHOLE_RUN = """#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
exec python3 -B formal/check-model.py formal/{model}
"""


def speech_budgets():
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "formal/speech-queue"))
    from f5_checks import cross_shards
    shards = cross_shards()
    # M4 stage times in check.py. Replay regenerates at most the isolated set.
    return {"replay": 195.936 + 74.705, "isolated": 74.705,
            **{key: 451.087 / len(shards) for key in shards}}


def budget(seconds, minimum=15):
    return max(minimum, math.ceil(seconds * 3.6 * 1.5 / 60))


def matrix(rows, found):
    groups = {}
    seen = set()
    for group, model, seconds in rows:
        if not all(re.fullmatch("[a-z][a-z0-9-]*", key) for key in (model, group)) or not seconds > 0:
            raise ValueError(f"Invalid budget: {group} {model} {seconds}")
        if model in seen:
            raise ValueError(f"Duplicate model: {model}")
        seen.add(model)
        groups.setdefault(group, {})[model] = seconds
    if not groups or seen != found:
        raise ValueError(f"Models and budgets disagree: {sorted(seen ^ found)}")
    return {"include": [
        dict(group=group, models=list(models), swift=bool(SWIFT.intersection(models)),
             minutes=budget(sum(models.values()), 20 if "playback-session" in models else 15))
        for group, models in groups.items()
    ]}


def split(plan, picked=SWIFT):
    linux, mac = [], {}
    for row in plan["include"]:
        if not row["swift"]:
            linux.append(row)
        elif row["models"] == [row["group"]]:
            mac[row["group"]] = {"include": [row]}
        else:
            raise ValueError("Each Swift model needs a job of its own")
    if set(mac) != SWIFT:
        raise ValueError("Swift jobs and budgets disagree")
    if SPEECH in picked:
        for part, seconds in speech_budgets().items():
            row = dict(group=f"{SPEECH}-{part}", models=[SPEECH], swift=part == "replay",
                       minutes=budget(seconds))
            if row["swift"]:
                mac[SPEECH] = {"include": [row]}
            else:
                linux.append(row)
    else:
        del mac[SPEECH]
    names = [row["group"] for row in linux] + [entry["include"][0]["group"] for entry in mac.values()]
    if len(set(names)) != len(names):
        raise ValueError("Duplicate formal job")
    return {"include": linux}, mac


def check_builds(root):
    # Include Python helpers such as speech-queue's conformance drivers.
    command = re.compile(r"""\b(?:swiftc|xcodebuild)\b|\bswift["',\s]+(?:build|test|run)\b""")
    for runner in root.glob("*/check.sh"):
        if runner.parent.name in SWIFT:
            continue
        for path in runner.parent.rglob("*"):
            if path.suffix in {".py", ".sh", ".ts"} and command.search(path.read_text()):
                raise ValueError(f"Unlisted Swift build in {path}. Update SWIFT and formal.yml")


def affected(paths):
    shared = {".github/workflows/formal.yml", "scripts/formal_groups.py",
              "scripts/formal-groups.json", "scripts/press-recorder-seconds.json", "scripts/test_formal_groups.py",
              "scripts/test_formal_routing.py", "src/input.ts"}
    if any(path in shared or path.startswith(("src/parakeet", "src/recognizer", "src/stt", "src/whisper", "formal/vendor/"))
           or Path(path).parent == Path("formal") for path in paths):
        return SWIFT
    picked = set()
    # record-while-processing/check.sh runs both delegated checks before the union report.
    owners = {model: model for model in SWIFT}
    owners.update(dict.fromkeys(("record-while-processing-runtime", "ptt-silence-timeout"),
                                "record-while-processing"))
    for model, owner in owners.items():
        directory = Path("formal") / model
        sources = json.loads((directory / "checks.json").read_text())["sources"]
        if not isinstance(sources, list) or not sources or not all(isinstance(s, str) and s for s in sources):
            raise ValueError(f"Invalid sources for {model}")
        if any(path in sources or path.startswith(f"{directory}/") for path in paths):
            picked.add(owner)
    return picked


def selected(ref, labels):
    if not ref.startswith("refs/pull/") or "mac-models" in labels:
        return SWIFT
    try:
        parents = subprocess.check_output(["git", "show", "-s", "--format=%P", "HEAD"]).split()
        if len(parents) != 2:
            return SWIFT
        # Checkout is GitHub's merge commit. Include both sides of renames and deletions.
        raw = subprocess.check_output(["git", "diff", "--no-renames", "--name-only", "-z", "HEAD^1", "HEAD", "--"])
        if not raw.endswith(b"\0"):
            return SWIFT
        return affected(raw[:-1].decode().split("\0"))
    except (OSError, subprocess.CalledProcessError, KeyError, ValueError, TypeError) as error:
        print(f"Running all Swift models because selection failed: {error}")
        return SWIFT


def report(message):
    print(message, flush=True)
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as summary:
        print(f"- {message}", file=summary)


def identity(model):
    if model != SPEECH:
        return model
    group = os.environ["FORMAL_GROUP"]
    if group not in {f"{SPEECH}-{part}" for part in speech_budgets()}:
        raise ValueError(f"Unknown speech-queue job: {group}")
    return group


def at_once(model, platform=sys.platform, cores=os.cpu_count()):
    """How many checks of this model may run together. 0: one ordinary whole run."""
    return min(4, cores or 1) if model in SIDE_BY_SIDE and platform == "linux" else 0


def inputs(directory):
    """Hash every file that decides a result. Listed again each time, so a new config counts too."""
    sys.path.insert(0, str(Path("formal").resolve()))
    from receipt_support import tracked_files
    root = Path.cwd()
    manifest = json.loads((directory / "checks.json").read_text())
    files = {*tracked_files(root / directory, root, manifest), *root.glob("formal/*.py"),
             root / "formal/tlc.lock.json", root / directory / "check.sh"}
    return {str(path.relative_to(root)): hashlib.sha256(path.read_bytes()).hexdigest() for path in files}


def unique(pairs):
    repeated = [key for key, count in Counter(key for key, _ in pairs).items() if count > 1]
    if repeated:
        raise ValueError(f"Repeated in checks.json: {', '.join(repeated)}")
    return dict(pairs)


def stop(children, patience=5):
    """End check runners and their java. Each runner gets time to delete its graphs first."""
    for child in children:
        if child.poll() is None:
            child.terminate()
    limit = time.monotonic() + patience
    for child in children:
        try:
            child.wait(max(0, limit - time.monotonic()))
        except subprocess.TimeoutExpired:
            pass
        # The group is the runner and its java. It can outlive a runner that died abruptly.
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):  # macOS answers EPERM for a group of zombies.
            pass
        child.wait()


def side_by_side(model, limit):
    """Run each check of a model as its own `check-model.py --only`, and lose nothing of a whole run.

    One call makes every assertion of a whole run except two, which are made here: every check in
    checks.json ran exactly once with the verdict its role demands, and no input changed meanwhile.
    The calls overwrite each other's incomplete run.json. Nothing reads it for these models.
    """
    directory = Path("formal") / model
    if (directory / "check.sh").read_text() != WHOLE_RUN.format(model=model):
        raise ValueError(f"{directory}/check.sh does more than run check-model.py, and that would be skipped")
    before = inputs(directory)
    manifest = json.loads((directory / "checks.json").read_text(), object_pairs_hook=unique)
    names = list(manifest["checks"])
    if not names:
        raise ValueError(f"{model} has no checks")
    seconds = json.loads(SIDE_BY_SIDE[model].read_text())
    waiting = sorted(names, key=lambda name: -seconds.get(name, math.inf))
    running, outputs, unprinted = {}, {}, list(names)
    stopped = []

    def show(everything=False):
        while unprinted and (everything or unprinted[0] in outputs):
            name = unprinted.pop(0)
            if name in outputs:
                took, text = outputs[name]
                print(f"--- {name}, {took:.1f} s\n{text.rstrip()}", flush=True)

    # Signals only leave a note, so none can arrive between starting a child and remembering it.
    previous = {number: signal.signal(number, lambda number, _: stopped.append(number))
                for number in (signal.SIGTERM, signal.SIGINT)}
    try:
        while waiting or running:
            while waiting and len(running) < limit and not stopped:
                name = waiting.pop(0)
                output = tempfile.TemporaryFile()
                child = subprocess.Popen(
                    [sys.executable, "-B", "formal/check-model.py", str(directory), "--only", name],
                    stdout=output, stderr=subprocess.STDOUT, start_new_session=True)
                running[name] = child, output, time.monotonic()
            failed = []
            for name, (child, output, start) in list(running.items()):
                if child.poll() is None:
                    continue
                del running[name]
                stop([child])
                output.seek(0)
                outputs[name] = time.monotonic() - start, output.read().decode(errors="replace")
                output.close()
                if child.returncode:
                    failed.append(name)
            if stopped or failed:
                show(everything=True)
                if running:
                    report(f"{model}: stopped while running: {', '.join(running)}")
                if failed:
                    report(f"{model}: failed: {', '.join(failed)}")
                raise SystemExit(1 if failed else 128 + stopped[0])
            show()
            time.sleep(0.05)
    finally:
        stop([child for child, _, _ in running.values()])
        # Held back meanwhile, a signal is either noted in `stopped` or ends this process afterwards.
        signal.pthread_sigmask(signal.SIG_BLOCK, previous)
        for number, handler in previous.items():
            signal.signal(number, handler)
        signal.pthread_sigmask(signal.SIG_UNBLOCK, previous)
    if stopped:
        raise SystemExit(128 + stopped[0])
    # Each call must itself have printed its own verdict, and nothing else.
    said = {name: re.findall(r"^([\w-]+/\S+): (PASS|EXPECTED_FAIL)\b", text, re.M)
            for name, (_, text) in outputs.items()}
    expected = {name: [(f"{model}/{name}", "EXPECTED_FAIL" if row["target"] else "PASS")]
                for name, row in manifest["checks"].items()}
    if said != expected:
        listed = lambda rows: ", ".join(" ".join(row) for row in rows or []) or "nothing"
        raise ValueError("Wrong verdicts: " + "; ".join(
            f"call {name} printed {listed(said.get(name))}, expected {listed(expected.get(name))}"
            for name in {**expected, **said} if said.get(name) != expected.get(name)))
    after = inputs(directory)
    changed = sorted(path for path in before.keys() | after.keys() if before.get(path) != after.get(path))
    if changed:
        raise ValueError(f"Files changed during checking: {', '.join(changed)}")
    report(f"{model}: all {len(names)} checks ran, {limit} at a time")


def check(model):
    key = identity(model)
    args = []
    if model == SPEECH:
        part = key.removeprefix(SPEECH + "-")
        args = ["--part", "replay"] if part == "replay" else ["--part", "models", "--shard", part]
    start = time.monotonic()
    passed = False
    try:
        limit = at_once(model)
        if limit:
            side_by_side(model, limit)
        else:
            for script in (["check.sh", "conformance.sh"] if model in REPLAYS else ["check.sh"]):
                subprocess.run(["bash", f"formal/{model}/{script}", *args], check=True)
        passed = True
    finally:
        report(f"{key}: {'PASS' if passed else 'FAIL'} in {time.monotonic() - start:.2f} s")
    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
        print(f"checked={key}", file=output)


def verify(models, steps):
    if not models or len(models) != len(set(models)):
        raise ValueError("Missing or repeated model")
    failed = []
    for model in models:
        step = steps.get(model, {})
        if step.get("outcome") != "success" or step.get("outputs", {}).get("checked") != identity(model):
            failed.append(model)
    if failed:
        report("Failed or missing checks: " + ", ".join(failed))
        raise SystemExit(1)


if __name__ == "__main__":
    if sys.argv[1] == "matrix":
        rows = json.loads(Path("scripts/formal-groups.json").read_text())
        plan = matrix(rows, {p.parent.name for p in Path("formal").glob("*/check.sh")})
        check_builds(Path("formal"))
        picked = selected(sys.argv[2], json.loads(sys.argv[3]))
        linux, mac = split(plan, picked)
        for model in sorted(SWIFT - picked):
            report(f"Skipped {model} because this pull request changes none of its inputs.")
        with open(os.environ["GITHUB_OUTPUT"], "a") as output:
            print("matrix=" + json.dumps(linux), file=output)
            for model in sorted(picked):
                print(f"{model}=" + json.dumps(mac[model]), file=output)
    elif sys.argv[1] == "verify":
        verify(json.loads(os.environ["MODELS"]), json.loads(os.environ["STEP_RESULTS"]))
    else:
        check(sys.argv[1])
