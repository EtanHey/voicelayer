"""Schedule measured model checks and audit the results of their individual Actions steps."""
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import time

REPLAYS = {"record-while-processing", "notch-presentation"}
SWIFT = REPLAYS | {"speech-queue"}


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
             minutes=max(20 if "playback-session" in models else 15,
                         math.ceil(sum(models.values()) * 3.6 * 1.5 / 60)))
        for group, models in groups.items()
    ]}


def split(plan):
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
              "scripts/formal-groups.json", "scripts/test_formal_groups.py",
              "scripts/test_formal_routing.py", "src/input.ts"}
    if any(path in shared or path.startswith(("src/parakeet", "src/recognizer", "src/stt", "src/whisper", "formal/vendor/"))
           or Path(path).parent == Path("formal") for path in paths):
        return SWIFT
    picked = set()
    for model in SWIFT:
        directory = Path("formal") / model
        sources = json.loads((directory / "checks.json").read_text())["sources"]
        if not isinstance(sources, list) or not sources or not all(isinstance(s, str) and s for s in sources):
            raise ValueError(f"Invalid sources for {model}")
        if any(path in sources or path.startswith(f"{directory}/") for path in paths):
            picked.add(model)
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


def check(model):
    start = time.monotonic()
    passed = False
    try:
        for script in (["check.sh", "conformance.sh"] if model in REPLAYS else ["check.sh"]):
            subprocess.run(["bash", f"formal/{model}/{script}"], check=True)
        passed = True
    finally:
        report(f"{model}: {'PASS' if passed else 'FAIL'} in {time.monotonic() - start:.2f} s")
    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
        print(f"checked={model}", file=output)


def verify(models, steps):
    failed = []
    for model in models:
        step = steps.get(model, {})
        if step.get("outcome") != "success" or step.get("outputs", {}).get("checked") != model:
            failed.append(model)
    if failed:
        report("Failed or missing checks: " + ", ".join(failed))
        raise SystemExit(1)


if __name__ == "__main__":
    if sys.argv[1] == "matrix":
        rows = json.loads(Path("scripts/formal-groups.json").read_text())
        plan = matrix(rows, {p.parent.name for p in Path("formal").glob("*/check.sh")})
        check_builds(Path("formal"))
        linux, mac = split(plan)
        picked = selected(sys.argv[2], json.loads(sys.argv[3]))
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
