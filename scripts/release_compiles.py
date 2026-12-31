"""PR-only proof for the release probe scan and the two QA configurations."""
from __future__ import annotations

import os
import re

import main_tree_proven as evidence
from main_tree_proven import Refuse, git

CI = ".github/workflows/ci.yml"
SWIFT = "Swift (VoiceBar)"
MAX_PUSHES = 4  # At most three push and four PR API requests per level.
BUILDS = ("Release build carries no QA probes", "QA-only UIE2E sources compile (hide1, gate2246)")
RULES = (CI, "scripts/release_compiles.py", "scripts/main_tree_proven.py")
# Reviewed Git objects. Recheck the read set before updating these pins. The manifest has
# only local targets, no plugins or dependencies. The C targets include local and SDK
# headers only. Source-only build-app returns before packaging and skips update-gate.
REVIEWED = {
    ".gitattributes": "5b533d841a44b2f2c6b8972fd08d1a78d1cc4899",
    "flow-bar/Package.swift": "1684d3a1a44ffa5d8122ec824234337ad401af06",
    "flow-bar/build-app.sh": "d37b3bed445c82ff31e0862842a75f8883a3c490",
    "flow-bar/Sources/HotkeyAtomics": "96f56d42f3863d4f372e6a959f4c56c60a1db602",
    "flow-bar/Sources/StallSampler": "fde5b393a5c28e7076d4f34f43a44f4d8474c9fe",
    "scripts/check-voicebar-qa-compile.sh": "6b621c44e0e648c31b386b31705654052d643038",
    "scripts/check-voicebar-qa-free.sh": "92fc73d1ba0c5881d08e5c199266b68f5fbcd728",
}


def inputs(commit: str) -> str:
    # Tree IDs include all descendants, names and modes. Check the PR head too:
    # a merge can hide an earlier workflow or a missing rule on a stale branch.
    external = [path for path in REVIEWED if not path.startswith("flow-bar/")]
    return git("ls-tree", commit, "--", "flow-bar", *RULES, *external)


def check_scope(commit: str) -> None:
    objects = {}
    for entry in git("ls-tree", commit, "--", *RULES, *REVIEWED).splitlines():
        mode, _, oid, name = entry.split(maxsplit=3)
        if mode in ("100644", "100755", "040000"):
            objects[name] = oid
    for name, oid in REVIEWED.items():
        if objects.get(name) != oid:
            raise Refuse(f"Review the build inputs read by {name}, then refresh "
                         f"REVIEWED['{name}'] in scripts/release_compiles.py")
    if not objects.keys() >= set(RULES):
        raise Refuse("missing workflow or release rule")

    for entry in git("ls-tree", "-r", commit).splitlines():
        mode, _, _, name = entry.split(maxsplit=3)
        if mode not in ("100644", "100755") or name.startswith('"') or name.lower().endswith("/.gitattributes"):
            raise Refuse("link, submodule or nested checkout attributes")
        # Hosted Macs use a case-insensitive checkout. A second spelling could
        # inject sources into a directory whose Git tree ID never changed.
        root = name.split("/")[0]
        if root.lower() in ("flow-bar", "scripts", ".github", ".gitattributes") and root != root.lower():
            raise Refuse("ambiguous checkout path")
        if name.startswith("flow-bar/"):
            relative = name[len("flow-bar/"):]
            if relative.lower().startswith((".build/", ".swiftpm/", "package@", "package.resolved")):
                raise Refuse("unreviewed SwiftPM inputs")
            if relative.startswith("Sources/") and not relative.endswith(".swift") and not any(
                name.startswith(path + "/") for path in REVIEWED
            ):
                raise Refuse("unreviewed native source or module map")


def prove(base: str, head: str, merge: str, digest: str) -> str:
    if not re.fullmatch("[0-9a-f]{64}", digest):
        raise Refuse("missing runner or toolchain identity")
    if git("rev-list", "--parents", "-1", merge).split() != [merge, base, head]:
        raise Refuse("checkout is not the expected PR merge")
    if len({inputs(commit) for commit in (base, head, merge)}) != 1:
        raise Refuse("release inputs, workflow or rules differ from main")
    check_scope(base)
    check_scope(merge)
    return prove_push(base, digest, set())


def prove_push(base: str, digest: str, seen: set[str]) -> str:
    if base in seen or len(seen) >= MAX_PUSHES:
        raise Refuse("repeated base or release proof too deep")
    seen.add(base)

    answer = evidence.api("actions/runs", head_sha=base, event="push", branch="main", per_page="100")
    runs = [run for run in evidence.whole_list(answer, "workflow_runs")
            if run["path"] == CI and run["head_sha"] == base and run["head_branch"] == "main"
            and run["event"] == "push"]
    if len(runs) != 1 or (runs[0]["status"], runs[0]["conclusion"]) != ("completed", "success"):
        raise Refuse("no unique successful main push for this base")
    run = runs[0]
    jobs = evidence.attempt_jobs(run)
    swift = [job for job in jobs if job["name"] == SWIFT]
    if len(swift) != 1:
        raise Refuse("missing or ambiguous Swift job")
    toolchain = "Release toolchain " + digest
    if swift[0]["conclusion"] == "skipped":
        # Only the exact-tree rule can skip this job on a successful main push.
        before = git("rev-parse", base + "^1")

        def verify_release(parent, head, steps):
            def outcomes(name):
                return [step["conclusion"] for step in steps if step["name"] == name]

            if all(outcomes(name) == ["success"] for name in BUILDS):
                return "successful release and QA builds"
            if (not all(outcomes(name) == ["skipped"] for name in BUILDS)
                    or outcomes("Did main compile these release inputs?") != ["success"]):
                raise Refuse("Swift was green without running both builds or proving reuse")
            if parent != before or len({inputs(commit) for commit in (before, head, base)}) != 1:
                raise Refuse("previous PR base or release inputs differ")
            check_scope(before)
            return prove_push(before, digest, seen)

        source = evidence.prove(CI, base, before, swift_steps=(toolchain,), verify_release=verify_release)
    else:
        if swift[0]["conclusion"] != "success":
            raise Refuse("Swift job was not green")
        for name in (*BUILDS, toolchain):
            if [step["conclusion"] for step in swift[0]["steps"] if step["name"] == name] != ["success"]:
                raise Refuse(f"missing, unsuccessful or ambiguous step: {name}")
        source = f"main push {run['id']}"
    evidence.confirm_attempt(run)
    return source


def main() -> None:
    try:
        source = prove(*(os.environ[key] for key in ("BASE", "HEAD_SHA", "GITHUB_SHA", "DIGEST")))
    except Exception as error:  # Missing data and API errors always run the builds.
        reason = str(error) if isinstance(error, Refuse) else type(error).__name__
        print(f"Build release, hide1 and gate2246. No proof: {reason}")
        return
    print(f"Skip release probe scan, hide1 and gate2246. Same inputs and toolchain verified in {source}.")
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        output.write("reuse=true\n")
