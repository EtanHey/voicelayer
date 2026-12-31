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
    return base, head


def changes(base, head):
    return set(subprocess.check_output(["git", "diff", "--no-renames", "--name-only", "-z",
                                        base, head]).decode().split("\0")[:-1])


def repair(name, commit, hit, scope):
    require(re.fullmatch("[0-9a-f]{40}", commit), "give a full commit on destination main")
    # Use the push URL, which may differ from the fetch URL. Verify the fetched commit locally.
    url = git("remote", "get-url", "--push", "origin")
    main = git("ls-remote", "--", url, "refs/heads/main", timeout=5) if url else None
    tip = main.split()[0] if main else None
    require(tip and git("merge-base", "--is-ancestor", commit, tip) == "",
            "repair must be on destination main (fetch origin main first)")
    require(int(git("show", "-s", "--format=%ct", commit)) > hit, "repair must postdate the second hit")
    require(changes(commit + "^1", commit).intersection(scope), f"repair must change {name} or a dependency")


def evidence(folder, name, report):
    parts = []
    # Some Bun versions omit stack frames in XML. Use the console only for
    # display context after JUnit has already identified the failed cases.
    lines = report.with_name("bun.log").read_text(errors="replace").splitlines()
    for case in ET.parse(report).iter("testcase"):
        if case.get("file") != name:
            continue
        for failure in case.findall("failure"):
            parts.extend([case.attrib["name"], failure.get("message", ""), "".join(failure.itertext())])
            for i, line in enumerate(lines):
                if "(fail)" in line and case.attrib["name"] in line:
                    parts.extend(lines[max(0, i - 24):i + 1])
                    break
    with tempfile.NamedTemporaryFile("w", dir=folder, prefix="bun-failure-", suffix=".txt", delete=False) as log:
        print(*parts, sep="\n", file=log)
    for old in sorted(folder.glob("bun-failure-*.txt"), key=lambda p: p.stat().st_mtime_ns)[:-20]:
        old.unlink()
    return log.name


def history(action, args=(), add=None):
    common = git("rev-parse", "--git-common-dir")
    require(common, "cannot locate shared git folder")
    path = Path(common).resolve() / "bun-alone.json"
    with path.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if action == "start":
            with path.open("x") as out:
                out.write("{}")
            return
        if action == "check" and not os.path.lexists(path):
            return  # A fresh clone runs the ordinary gate with no retries.
        require(not path.is_symlink() and path.is_file(), "missing or invalid retry record")
        with path.open("r+") as record:
            rows = json.load(record)
        for name, row in rows.items():
            hits = row["hits"]
            require(len(hits) in (1, 2) and all(type(t) is int and re.fullmatch("[0-9a-f]{40}", c)
                    for t, c in hits) and name in row["scope"], "invalid retry record")
        if action == "check":
            try:
                span = push_range(args[0])
            except subprocess.TimeoutExpired:
                require(not any(len(row["hits"]) == 2 for row in rows.values()),
                        "git ls-remote timed out, cannot verify the required repair")
                print("remote-timeout")
                return
            except (Refuse, ValueError):
                span = None
            for name, row in rows.items():
                hits = row["hits"]
                if len(hits) == 2 and not (span and changes(*span).intersection(row["scope"])):
                    raise Refuse(f"{name} passed only alone twice: {hits[0][1]} and {hits[1][1]}. "
                                 f"After repair run python3 -B scripts/pre_push_bun.py clear {name} <commit>")
            # Only record recoveries for the destination clear can verify.
            if span and args[0] == git("remote", "get-url", "--push", "origin") and not any(
                    len(r["hits"]) == 2 for r in rows.values()):
                print(*span)
            return
        if action == "clear":
            require(len(args) == 2, "clear requires a test and a merged repair commit")
            name, commit = args
            row = rows[name]
            require(len(row["hits"]) == 2, "no second hit")
            repair(name, commit, row["hits"][1][0], row["scope"])
            del rows[name]
        elif add:
            names, commit, scopes, report = add
            now = int(time.time())
            logs = {}
            for name in names:
                hits = rows.get(name, {}).get("hits", [])
                require(len(hits) < 2, "repair required")
                recent = [h for h in hits if now - h[0] <= WEEK] + [[now, commit]]
                rows[name] = dict(scope=scopes[name] if len(recent) == 2 else [name], hits=recent)
                logs[name] = evidence(path.parent, name, report)
        else:
            raise Refuse("unknown action")
        with tempfile.NamedTemporaryFile("w", dir=common, delete=False) as tmp:
            json.dump(rows, tmp, indent=2)
        os.replace(tmp.name, path)
        if add:
            with report.with_name("alone-summary").open("a") as out:
                for name, log in logs.items():
                    print(f"[pre-push] PASSED ONLY ALONE: {name}\n[pre-push] First failure: {log}", file=out)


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
    scopes = json.loads(subprocess.check_output(["bun", "scripts/push-imports.ts", *failed],
                                               input=json.dumps(changed), text=True))
    passed = []
    for i, name in enumerate(failed):
        require(git("rev-parse", "HEAD") == head and git("status", "--porcelain") == "", "checkout changed")
        out = report.with_name(f"alone-{i}.xml")
        env = os.environ.copy()
        if env.get("VOICELAYER_BUN_PARTS") != "1":
            env.pop("VOICELAYER_PUSH_RANGE", None)
        result = subprocess.run(["bun", "test", "./" + name, "--reporter=junit", f"--reporter-outfile={out}"], env=env)
        if result.returncode:
            continue
        alone, failures = results(out)
        if not failures and set(alone) == {name} and not (run[name] - alone[name]):
            passed.append(name)
    require(len(passed) == len(failed), "isolated run failed or missed tests")
    history("add", add=(passed, head, scopes, report))
    for name in passed:
        print(f"[pre-push] PASSED ONLY ALONE: {name}", flush=True)


if __name__ == "__main__":
    try:
        action = sys.argv[1]
        if action == "retry":
            retry(Path(sys.argv[2]))
        else:
            history(action, sys.argv[2:])
    except (Refuse, OSError, KeyError, ValueError, ET.ParseError, subprocess.SubprocessError) as error:
        print(f"[pre-push] Bun retry refused: {error}", file=sys.stderr)
        sys.exit(1)
