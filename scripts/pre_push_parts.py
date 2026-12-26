"""Run ordered Bun file lists in two independent process groups."""
from collections import Counter, defaultdict
import json
import math
import os
from pathlib import Path
import re
import shutil
import signal
from statistics import median
import subprocess
import sys
import time
import xml.etree.ElementTree as ET

from pre_push_bun import Refuse, require, results

WEIGHTS = Path(__file__).with_name("bun-seconds.json")
PIN = re.compile(r"hook|pre-push|preload|orphan|update-gate|corpus-replay|test-isolation|private-corpus|noindex")
SIGNALS = (signal.SIGHUP, signal.SIGINT, signal.SIGTERM)


def discover():
    command = json.loads(Path("package.json").read_text())["scripts"]["test"].split()
    require(command == "bun test ./src ./tests ./site ./formal".split(), "unexpected Bun roots")
    files = []
    for root in command[2:]:
        dirs = [Path(root)]
        for directory in dirs:
            for path in directory.iterdir():
                if path.name.startswith(".") or path.name == "node_modules":
                    continue
                if path.is_dir():
                    require(not path.is_symlink(), f"linked directory {path}")
                    dirs.append(path)
                elif re.search(r"[._](test|spec)\.[jt]sx?$", path.name):
                    require(path.is_file() and not path.is_symlink(), f"invalid file {path}")
                    files.append(str(path))
    require(files and len(set(files)) == len(files), "empty or duplicate inventory")
    return files


def partition(files):
    try:
        weights = json.loads(WEIGHTS.read_text())
        if not isinstance(weights, dict) or not all(isinstance(v, (int, float)) and
                                                   math.isfinite(v) and v >= 0 for v in weights.values()):
            weights = {}
    except (ValueError, OSError, OverflowError):
        weights = {}
    middle = median(weights.values()) if weights else 1
    cost = {name: weights.get(name, middle) for name in files}
    first = {name for name in files if PIN.search(name)}
    totals = [sum(cost[name] for name in first), 0]
    for name in sorted((n for n in files if n not in first), key=cost.get, reverse=True):
        slot = int(totals[0] > totals[1])
        totals[slot] += max(cost[name], .001)
        if slot == 0:
            first.add(name)
    return [[n for n in files if (n in first) == flag] for flag in (True, False)]


def check(files, parts):
    require(len(parts) == 2 and all(parts) and Counter(parts[0] + parts[1]) == Counter(files),
            "missing or duplicate Bun input")
    for part in parts:
        selected = set(part)
        require(part == [f for f in files if f in selected], "Bun order changed")
    require(not any(PIN.search(f) for f in parts[1]), "shared fixture split")


def seconds(root):
    times = defaultdict(float)
    for suite in root.findall("testsuite"):
        times[suite.attrib["file"]] += float(suite.get("time", "0"))
    return {name: round(value, 3) for name, value in times.items()}


def validate(report, names, code):
    _, failed = results(report)
    root = ET.parse(report).getroot()
    actual = {case.attrib["file"] for case in root.iter("testcase")}
    listed = [s.attrib["file"] for s in root.findall("testsuite")]
    require(listed == names, f"suite report differs in order or membership: {report}, "
            f"missing {sorted(set(names) - set(listed))}, extra {sorted(set(listed) - set(names))}")
    require(actual == set(names), f"report differs: {sorted(actual.symmetric_difference(names))}")
    require(code in (0, 1) and bool(failed) == (code == 1), f"abnormal Bun exit {code}")
    return root


def join(directory, parts, codes):
    merged = ET.Element("testsuites", name="bun test")
    roots = [validate(directory / f"{i}.xml", names, codes[i]) for i, names in enumerate(parts)]
    for root in roots:
        merged.extend(root)
    for attr in ("tests", "failures", "skipped"):
        merged.set(attr, str(sum(int(root.attrib[attr]) for root in roots)))
    report = directory / "bun.xml"
    ET.ElementTree(merged).write(report, encoding="utf-8", xml_declaration=True)
    validate(report, parts[0] + parts[1], max(codes))
    return max(codes)


def stop(children):
    errors = []
    for child in children:
        if child.returncode is not None:
            continue
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        except OSError as error:
            errors.append(error)
    for child in children:
        try:
            child.wait(timeout=3)
        except subprocess.TimeoutExpired as error:
            errors.append(error)
    require(not errors, f"cannot stop Bun groups: {errors}")


def run(directory):
    files = discover()
    parts = partition(files)
    check(files, parts)
    print(f"[pre-push] Bun inventory: {len(files)} files ({len(parts[0])} + {len(parts[1])})", flush=True)
    children, starts, elapsed = [], [], {}
    cancelled = []

    def cancel(sig, frame):
        cancelled.append(sig)

    for sig in SIGNALS:
        signal.signal(sig, cancel)
    env = os.environ.copy()
    env.pop("VOICELAYER_PUSH_RANGE", None)  # Nested hook fixtures have no branch range.
    try:
        for i, names in enumerate(parts):
            if cancelled:
                break
            with (directory / f"{i}.log").open("xb") as log:
                starts.append(time.monotonic())
                children.append(subprocess.Popen(
                    ["bun", "test", *("./" + n for n in names), "--reporter=junit",
                     f"--reporter-outfile={directory / f'{i}.xml'}"],
                    env=env, start_new_session=True, stdout=log, stderr=subprocess.STDOUT))
        while not cancelled and len(elapsed) < len(children):
            for i, child in enumerate(children):
                # Keep the leader unreaped while its peer runs. A remaining
                # group still belongs to us and its ID cannot be recycled.
                if i not in elapsed and os.waitid(os.P_PID, child.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT):
                    elapsed[i] = time.monotonic() - starts[i]
            time.sleep(.05)
    finally:
        if cancelled or len(elapsed) < len(children):
            stop(children)
    if cancelled:
        return 128 + cancelled[0]
    for child in children:
        child.wait(timeout=3)
    with (directory / "bun.log").open("wb") as combined:
        for i, child in enumerate(children):
            print(f"[pre-push] Bun part {i+1}: {elapsed[i]:.2f}s exit {child.returncode}", flush=True)
            with (directory / f"{i}.log").open("rb") as log:
                shutil.copyfileobj(log, sys.stdout.buffer)
                sys.stdout.flush()
                log.seek(0)
                shutil.copyfileobj(log, combined)
            try:
                times = seconds(ET.parse(directory / f"{i}.xml"))
                for name in sorted(times, key=times.get, reverse=True)[:10]:
                    print(f"  {times[name]:.3f}s {name}", flush=True)
            except (OSError, ET.ParseError, KeyError, ValueError):
                print("Bun timings unavailable", flush=True)
    code = join(directory, parts, [c.returncode for c in children])
    return 128 + cancelled[0] if cancelled else code


if __name__ == "__main__":
    try:
        if sys.argv[1] == "weights":
            print(json.dumps(seconds(ET.parse(sys.argv[2])), sort_keys=True, indent=2))
        elif sys.argv[1] == "whole":
            validate(Path(sys.argv[2]), discover(), int(sys.argv[3]))
        else:
            code = run(Path(sys.argv[1]))
            sys.exit(10 if code == 1 else code)
    except (Refuse, OSError, KeyError, ValueError, ET.ParseError, subprocess.SubprocessError) as error:
        print(f"[pre-push] Bun parts refused: {error}", file=sys.stderr)
        sys.exit(2)
