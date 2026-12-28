"""Opt-in hosted experiment. Run from the pinned checkout, never the PR tree."""
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time

REFERENCE = "0c63444c90239d344616c234c0f8153e90551e80"
SECOND = 1_000_000_000


def command(*args):
    return subprocess.check_output(args, text=True).strip()


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def machine():
    tools = [os.environ["ImageOS"], os.environ["ImageVersion"],
             command("uname", "-m"), command("sysctl", "-n", "hw.logicalcpu"),
             command("sw_vers"), command("xcode-select", "-p"),
             command("xcodebuild", "-version"), command("swift", "--version"),
             command("xcrun", "--sdk", "macosx", "--show-sdk-build-version"),
             command("bun", "--version")]
    if not all(tools):
        raise ValueError("missing machine identity")
    print("Machine", json.dumps(tools))
    resolved = Path("flow-bar/Package.resolved")
    return digest([tools, Path("bun.lock").read_text(),
                   resolved.read_text() if resolved.exists() else None])


def identity(runner, directory, cases):
    files = {}
    for bundle, _ in runner.by_bundle(directory, cases):
        executable = bundle / "Contents/MacOS" / bundle.stem
        if not executable.is_file():
            raise ValueError("missing XCTest executable")
        for path in bundle.rglob("*"):
            if path.is_file():
                files[str(path.relative_to(directory))] = hashlib.sha256(path.read_bytes()).hexdigest()
    if not files:
        raise ValueError("empty bundle selection")
    return digest(cases), digest(files)


def arm(runner, directory, cases, count):
    completed = {}

    def execute(name, group):
        code, outputs = 0, []
        for bundle, chosen in runner.by_bundle(directory, group):
            status, output = runner.stream(
                name, ["xcrun", "xctest", "-XCTest", ",".join(chosen), str(bundle)])
            code = code or status
            outputs.append(output)
        text = "\n".join(outputs)
        completed[name] = (group, text)
        return code, text

    start = time.monotonic_ns()
    # The pinned runner checks exits, failed cases and exact per-group multisets.
    status = runner.run(cases, execute, count)
    selected = Counter(case for group, _ in completed.values() for case in group)
    skips = sorted(f"{cls}/{method}" for _, output in completed.values()
                   for cls, method, result in runner.RESULT.findall(output) if result == "skipped")
    valid = (status == 0 and len(completed) == count + 1
             and completed.get("keepalive", ([],))[0] == [runner.KEEPALIVE]
             and all(group for group, _ in completed.values()) and selected == Counter(cases))
    return dict(groups=count, valid=valid, skipped=digest(skips), skip_count=len(skips),
                ns=time.monotonic_ns() - start)


def measure(runner, order):
    if order not in ("34", "43"):
        raise ValueError("unknown order")
    start = time.monotonic_ns()
    cases = subprocess.check_output(
        ["swift", "test", "--package-path", "flow-bar", "list"], text=True).splitlines()
    directory = Path(command("swift", "build", "--package-path", "flow-bar", "--show-bin-path"))
    selectors, bundles = identity(runner, directory, cases)
    setup = time.monotonic_ns() - start
    pair = dict(ref=REFERENCE, machine=machine(), selectors=selectors, listed=len(cases),
                bundles=bundles, setup=setup, arms=[])
    print("Setup", json.dumps(pair), flush=True)
    for count in map(int, order):
        if identity(runner, directory, cases) != (selectors, bundles):
            raise ValueError("discovery or bundle changed")
        with tempfile.TemporaryDirectory(prefix="pair-") as root:
            overrides = dict(TMPDIR=root + "/", HOME=root, CFFIXED_USER_HOME=root)
            previous = {key: os.environ.get(key) for key in overrides}
            try:
                os.environ.update(overrides)
                result = arm(runner, directory, cases, count)
            finally:
                for key, value in previous.items():
                    if value is None:
                        os.environ.pop(key, None)
                    else:
                        os.environ[key] = value
        pair["arms"].append(result)
        print("Arm", json.dumps(result), flush=True)
    return pair


def positive(value):
    return type(value) is int and 0 < value < 2**63


def validate(pair, order):
    if (pair["ref"] != REFERENCE or not positive(pair["setup"])
            or not positive(pair["listed"]) or pair["listed"] < 5 or type(pair["arms"]) is not list
            or len(pair["arms"]) != 2):
        raise ValueError("incomplete pair")
    for key in ("machine", "selectors", "bundles"):
        if not re.fullmatch("[0-9a-f]{64}", pair[key]):
            raise ValueError("missing identity")
    totals = {}
    for count, row in zip(order, pair["arms"]):
        if (row["valid"] is not True or not positive(row["ns"])
                or not positive(row["groups"]) or row["groups"] != count
                or type(row["skip_count"]) is not int
                or not 0 <= row["skip_count"] <= pair["listed"]
                or not re.fullmatch("[0-9a-f]{64}", row["skipped"])):
            raise ValueError("invalid arm")
        totals[count] = pair["setup"] + row["ns"]
    return totals


def compare(first, second):
    try:
        pairs = [json.loads(first), json.loads(second)]
        totals = [validate(pairs[0], (3, 4)), validate(pairs[1], (4, 3))]
        # Independent builds can have different Mach-O UUIDs. Bundle hashes
        # establish reuse within a job. Discovery must match across both.
        if any(pairs[0][k] != pairs[1][k] for k in ("machine", "selectors", "listed")):
            raise ValueError("different machines, dependencies or discovery")
        if len({(a["skip_count"], a["skipped"]) for p in pairs for a in p["arms"]}) != 1:
            raise ValueError("different skipped selectors")
    except (KeyError, TypeError, ValueError) as error:
        return "inconclusive", str(error)

    measured = [{row["groups"]: row["ns"] for row in pair["arms"]} for pair in pairs]
    differences = [times[4] - times[3] for times in measured]
    lines = [f"{order}: estimated three {t[3]/SECOND:.9f}s, four {t[4]/SECOND:.9f}s, "
             f"four minus three {delta/SECOND:+.9f}s"
             for order, t, delta in zip(("3 then 4", "4 then 3"), totals, differences)]
    verdict = "inconclusive"
    if any(delta > 0 for delta in differences) or all(delta > -60 * SECOND for delta in differences):
        verdict = "fail"
    elif all(delta <= -60 * SECOND for delta in differences):
        verdict = "pass"
    return verdict, "\n\n".join(lines)


def main():
    if os.environ.get("GITHUB_ACTIONS") != "true" or os.environ.get("GITHUB_RUN_ATTEMPT") != "1":
        raise SystemExit("First hosted attempt only")
    if sys.argv[1:] == ["compare"]:
        if os.environ.get("FIRST_STATUS") == os.environ.get("SECOND_STATUS") == "success":
            verdict, details = compare(os.environ.get("FIRST"), os.environ.get("SECOND"))
        else:
            verdict, details = "inconclusive", "Forward job or reverse measurement did not succeed."
        summary = f"## Paired Swift schedules — {verdict}\n\n{details}"
        print(summary)
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as out:
            print(summary, file=out)
        return int(verdict != "pass")
    if sys.argv[1:] != ["measure"] or command("git", "rev-parse", "HEAD") != REFERENCE:
        raise SystemExit("Expected pinned Swift checkout")
    sys.path.insert(0, str(Path("scripts").resolve()))
    import swift_groups
    pair = measure(swift_groups, os.environ["ORDER"])
    with open(os.environ["GITHUB_OUTPUT"], "a") as out:
        print("pair=" + json.dumps(pair), file=out)
    return int(any(not row["valid"] for row in pair["arms"]))


if __name__ == "__main__":
    raise SystemExit(main())
