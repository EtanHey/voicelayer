"""Only retry known, unrelated Bun failures. Keep repeat evidence across worktrees."""
from __future__ import annotations

from collections import Counter, defaultdict
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import xml.etree.ElementTree as ET

from pre_push_release_only import Refuse, git, merge_base_with_main

WEEK = 7 * 86400


def require(ok, reason):
    if not ok:
        raise Refuse(reason)


def push_range(destination):
    head = git("rev-parse", "HEAD")
    refs = [line.split() for line in sys.stdin if line.strip()]
    require(head and refs and git("status", "--porcelain") == "", "unknown refs or dirty checkout")
    for local, sha, remote, old in refs:
        require(not local.startswith("refs/tags/") and remote.startswith("refs/heads/")
                and sha == head and re.fullmatch("[0-9a-f]{40}", old), "requires a branch push of HEAD")
    base = merge_base_with_main(destination, refs[0][2], head)
    require(base != head, "empty branch diff")
    print(base, head)


def history(add=(), clear=None):
    common = git("rev-parse", "--git-common-dir")
    require(common, "cannot locate shared git folder")
    path = Path(common) / "bun-alone.json"
    with path.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        rows = json.loads(path.read_text()) if path.exists() else {}
        now = int(time.time())
        if clear is not None:
            del rows[clear]
        for name, commit in add:
            rows[name] = [r for r in rows.get(name, []) if now - r[0] <= WEEK]
            rows[name].append([now, commit])
        if add or clear is not None:
            with tempfile.NamedTemporaryFile("w", dir=common, delete=False) as tmp:
                json.dump(rows, tmp, indent=2)
            os.replace(tmp.name, path)
        # The second occurrence stops subsequent pushes even after the week expires.
        if not add and clear is None:
            for name, hits in rows.items():
                if len(hits) >= 2:
                    raise Refuse(f"{name} passed only alone twice: {hits[0][1]} and {hits[1][1]}. "
                                 f"After repair run python3 -B scripts/pre_push_bun.py clear {name}")


def results(report):
    root = ET.parse(report).getroot()
    require(root.tag == "testsuites" and root.get("name") == "bun test", "unknown report")
    for suite in [root, *root.iter("testsuite")]:
        for attr, tag in (("tests", "testcase"), ("failures", "failure"), ("skipped", "skipped")):
            require(int(suite.attrib[attr]) == len(list(suite.iter(tag))), "incomplete Bun results")
        require(int(suite.get("errors", "0")) == 0, "suite errors")
    run, failed = defaultdict(Counter), defaultdict(Counter)
    for case in root.iter("testcase"):
        name = case.attrib["file"]
        key = (case.attrib["name"], case.get("line"))
        if case.find("skipped") is None:
            run[name][key] += 1
        for failure in case.findall("failure"):
            require("timeout" not in failure.get("type", "").lower()
                    and "timed out" not in failure.get("message", "").lower(), "test timeout")
            failed[name][key] += 1
    require(root.find(".//error") is None and
            sum(sum(c.values()) for c in failed.values()) == int(root.attrib["failures"]),
            "unattributed error")
    return run, failed


def retry(report):
    base, head = os.environ["VOICELAYER_PUSH_RANGE"].split()
    require(os.environ.get("VOICELAYER_TEST_REQUIRE_SPEECH") != "1" and
            git("rev-parse", "HEAD") == head and git("status", "--porcelain") == "", "checkout changed")
    run, failed = results(report)
    require(1 <= len(failed) <= 5, "need 1 to 5 known failing files")
    for name in failed:
        require(re.fullmatch(r"(src|tests|site|formal)/[\w./-]+[._](test|spec)\.[jt]sx?", name)
                and ".." not in name.split("/") and Path(name).resolve() == Path.cwd() / name
                and Path(name).is_file() and git("ls-files", "--", name) == name, "unknown test path")
    changes = subprocess.check_output(["git", "diff", "--no-renames", "--name-status", "-z", base, head]).decode().split("\0")[:-1]
    require(changes and all(kind in ("A", "M") for kind in changes[::2]), "removed or renamed dependency")
    changed = changes[1::2]
    require(not set(changed).intersection(failed), "branch changed a failed test")
    subprocess.run(["bun", "scripts/push-imports.ts", *failed], input=json.dumps(changed),
                   text=True, check=True)
    history()
    passed = []
    for i, name in enumerate(failed):
        out = report.with_name(f"alone-{i}.xml")
        result = subprocess.run(["bun", "test", "./" + name, "--reporter=junit", f"--reporter-outfile={out}"])
        if result.returncode:
            continue
        alone, failures = results(out)
        if not failures and set(alone) == {name} and not (run[name] - alone[name]):
            history([(name, head)])
            print(f"[pre-push] PASSED ONLY ALONE: {name}", flush=True)
            passed.append(name)
    require(len(passed) == len(failed), "isolated run failed or missed tests")


if __name__ == "__main__":
    try:
        action = sys.argv[1]
        if action == "check":
            history()
        elif action == "clear":
            history(clear=sys.argv[2])
        elif action == "range":
            push_range(sys.argv[2])
        elif action == "retry":
            retry(Path(sys.argv[2]))
        else:
            raise Refuse("unknown action")
    except (Refuse, OSError, KeyError, ValueError, ET.ParseError, subprocess.CalledProcessError) as error:
        print(f"[pre-push] Bun retry refused: {error}", file=sys.stderr)
        sys.exit(1)
