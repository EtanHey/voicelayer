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
        with open(os.environ["GITHUB_OUTPUT"], "a") as output:
            print("matrix=" + json.dumps(plan), file=output)
    elif sys.argv[1] == "verify":
        verify(json.loads(os.environ["MODELS"]), json.loads(os.environ["STEP_RESULTS"]))
    else:
        check(sys.argv[1])
