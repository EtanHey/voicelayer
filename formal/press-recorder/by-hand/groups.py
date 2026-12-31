#!/usr/bin/env python3
"""Every temporal broken variant against every Progress group: does each group still catch each one?

The shared check runs each variant once, in its own config. This runs it with the rare events of each group instead and
writes the table to by-hand/GROUPS.md, with the hash of the model it was made from. `--groups` also times the groups.
"""
import hashlib, json, re, subprocess, sys, time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

here = Path(__file__).resolve().parent
model = here.parent
work = model.parent.parent / ".build.noindex/press-recorder/groups"
checks = json.loads((model / "checks.json").read_text())["checks"]
# "alone" is not in these groups, so the one rule about it (NobodyElseEnds) is left to LeftAlone.
# UnsaidRefusalMutant needs a refused microphone, which only three groups have.
variants = [(n, c["target"]) for n, c in checks.items() if c["kind"] == "temporal" and c["target"] != "NobodyElseEnds"
            and n != "UnsaidRefusalMutant"]
groups = {p.stem: re.search(r"Rare = (\{.*?\})", p.read_text()).group(1) for p in sorted(model.glob("Progress*.cfg"))}


def tlc(name, text):
    work.mkdir(parents=True, exist_ok=True)
    (work / f"{name}.cfg").write_text(text)
    began = time.time()
    run = subprocess.run(["bash", "../tlc.sh", "-workers", "1", "-metadir", str(work / name), "-config",
                          f"../../.build.noindex/press-recorder/groups/{name}.cfg", "PressRecorder.tla"],
                         cwd=model, capture_output=True, text=True)
    (work / f"{name}.log").write_text(run.stdout + run.stderr)
    return run.returncode, run.stdout, time.time() - began


def variant(cell):
    (name, rule), group = cell
    text, n = re.subn(r"Rare = \{.*?\}", "Rare = " + groups[group], (model / f"{name}.cfg").read_text())
    code, out, _ = tlc(f"{name}-{group}", text)
    return n == 1 and code == 13 and re.findall(r"Temporal property (\w+) was violated", out) == [rule]


def group(name):
    code, out, seconds = tlc(name, (model / f"{name}.cfg").read_text())
    good = code == 0 and "No error has been found" in out
    states = (re.findall(r"([\d,]+) distinct states found", out) or ["?"])[-1]
    print(f"{name}: {'PASS' if good else f'NOT PASSED (exit {code})'}, {states} states, {seconds:.0f} s", flush=True)
    return good


with ThreadPoolExecutor(3) as pool:
    good = all(list(pool.map(group, groups))) if "--groups" in sys.argv else True
    cells = [(v, g) for v in variants for g in groups]
    caught = dict(zip(cells, pool.map(variant, cells)))
digest = hashlib.sha256((model / "PressRecorder.tla").read_bytes()).hexdigest()
lines = ["# Broken variants by group", "", f"Written by `by-hand/groups.py`. {sum(caught.values())} of {len(cells)} caught by the rule named.",
         f"`PressRecorder.tla` sha256 `{digest}`.", "", "| Variant | Rule | " + " | ".join(g.removeprefix("Progress") for g in groups) + " |",
         "| --- | --- |" + " --- |" * len(groups)]
lines += [f"| {v[0]} | `{v[1]}` | " + " | ".join("caught" if caught[(v, g)] else "**missed**" for g in groups) + " |" for v in variants]
(here / "GROUPS.md").write_text("\n".join(lines) + "\n")
print("\n".join(lines))
sys.exit(0 if good and all(caught.values()) else 1)
