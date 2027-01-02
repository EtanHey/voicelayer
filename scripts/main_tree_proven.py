#!/usr/bin/env python3
"""After a merge: did the pull request's own run already test exactly these files, all green?

Run by the `tested` job of ci.yml, formal.yml and e2e-2.4.yml on a push to main. Exit 0 with
`proven=true` in --github-output lets that workflow skip the jobs listed in jobs_to_prove().
Exit 1 writes nothing, and a missing answer means those jobs run. So does every doubt: a network
fault, a surprising answer, a red, cancelled, unfinished or missing run.

How main learns what was tested. A PR run tests the merge commit GitHub made for it, and the
`tested` job carries that commit in its NAME (`Tested commit <sha>`). GitHub fills the name in from
github.sha before any code of the PR runs, and the jobs API returns it together with each job's
result. The tree of that commit is then compared with the tree now on main. No cache, no artifact.

Who could fake it. Only a workflow file that prints another name or runs less. So the workflow file
must be byte-identical in three places: main before the merge, the PR head and the merged result. A
PR that edits it, or a branch with another version of it, gets the full run. This script is taken
from main as it was BEFORE the merge, so a merge cannot change the rule that judges it.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import urllib.parse
import urllib.request

TESTED_JOB = re.compile(r"Tested commit ([0-9a-f]{40})")
API_TIMEOUT_SECONDS = 20


class Refuse(Exception):
    """Not proven: main runs everything."""


def git(*args: str) -> str:
    result = subprocess.run(["git", *args], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if result.returncode != 0:
        raise Refuse(f"git {args[0]} failed: {result.stderr.strip()[:200]}")
    return result.stdout.strip()


def api(path: str, **query: str) -> dict:
    url = f"{os.environ['GITHUB_API_URL']}/repos/{os.environ['GITHUB_REPOSITORY']}/{path}"
    request = urllib.request.Request(f"{url}?{urllib.parse.urlencode(query)}" if query else url, headers={
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {os.environ['GITHUB_TOKEN']}",
        "X-GitHub-Api-Version": "2022-11-28",
    })
    with urllib.request.urlopen(request, timeout=API_TIMEOUT_SECONDS) as response:
        return json.load(response)


def whole_list(answer: dict, key: str) -> list[dict]:
    if len(answer[key]) != answer["total_count"]:
        raise Refuse(f"GitHub returned {len(answer[key])} of {answer['total_count']} {key}")
    return answer[key]


def attempt_jobs(run: dict) -> list[dict]:
    attempt = run.get("run_attempt")
    if type(attempt) is not int or attempt < 1:
        raise Refuse("missing or invalid run attempt")
    return whole_list(api(f"actions/runs/{run['id']}/attempts/{attempt}/jobs", per_page="100"), "jobs")


def confirm_attempt(run: dict) -> None:
    # Reruns keep the run ID. Recheck after all other evidence has been read.
    current = api(f"actions/runs/{run['id']}")
    if any(current.get(key) != run[key] for key in ("id", "run_attempt", "status", "conclusion")):
        raise Refuse(f"run {run['id']} changed during verification")


def jobs_to_prove(workflow: str, sha: str) -> dict[str, list[str]]:
    """Each job main may skip, with the steps that do the testing.

    The step matters: a release-only PR reports `Swift (VoiceBar)` green without running it.
    """
    if workflow == ".github/workflows/ci.yml":
        return {"Swift (VoiceBar)": ["Swift tests"]}
    if workflow == ".github/workflows/e2e-2.4.yml":
        return {"isolated": ["Run bash scripts/e2e-2.4.sh --report .build.noindex/e2e-2.4/report.json"]}
    if workflow == ".github/workflows/formal.yml":
        files = git("ls-tree", "-r", "--name-only", sha, "--", "formal").splitlines()
        models = [match.group(1) for match in (re.fullmatch(r"formal/([^/]+)/check\.sh", path) for path in files) if match]
        # Read the merge's table as data only. Independently account for every check.sh.
        groups = {}
        listed = []
        for group, model, _ in json.loads(git("show", f"{sha}:scripts/formal-groups.json")):
            # This trusted copy runs from before the merge. Never import the PR's scheduler.
            if model == "speech-queue":
                if group != model:
                    raise Refuse("speech-queue needs its own jobs")
                for part in ("replay", "isolated", "cross-1", "cross-2", "cross-3", "cross-4"):
                    groups[f"TLC and conformance ({model}-{part})"] = [f"Check {model}"]
            else:
                if group.startswith("speech-queue-"):
                    raise Refuse("reserved speech-queue job")
                groups.setdefault(f"TLC and conformance ({group})", []).append(f"Check {model}")
            listed.append(model)
        if models and sorted(listed) == sorted(models):
            return {name: steps + ["Verify every model ran"] for name, steps in groups.items()}
    raise Refuse(f"no list of jobs to prove for {workflow}")


def prove(workflow: str, sha: str, before: str, *, swift_steps: tuple[str, ...] = (), verify_release=None) -> str:
    commits = git("rev-list", "--parents", "-n", "1", sha).split()
    if len(commits) != 3:
        raise Refuse(f"{sha[:9]} is not a merge of one pull request")
    _, main_before, pr_head = commits
    if main_before != before:
        raise Refuse("the push brought more than this one merge")

    versions = {git("ls-tree", commit, "--", workflow) for commit in (main_before, pr_head, sha)}
    if len(versions) != 1 or versions == {""}:
        raise Refuse(f"{workflow} differs between main, the pull request and the merge")

    runs = [
        run for run in whole_list(api("actions/runs", head_sha=pr_head, event="pull_request", per_page="100"), "workflow_runs")
        if run["path"] == workflow and run["event"] == "pull_request" and run["head_sha"] == pr_head
    ]
    if not runs:
        raise Refuse(f"no pull request run of {workflow} for {pr_head[:9]}")
    run = max(runs, key=lambda each: each["run_number"])
    if (run["status"], run["conclusion"]) != ("completed", "success"):
        raise Refuse(f"the newest pull request run {run['id']} is {run['conclusion'] or run['status']}")

    jobs = attempt_jobs(run)
    named = [match.group(1) for match in (TESTED_JOB.fullmatch(job["name"]) for job in jobs) if match]
    if len(named) != 1:
        raise Refuse(f"run {run['id']} does not name the commit it tested")
    tested = api(f"git/commits/{named[0]}")
    if [parent["sha"] for parent in tested["parents"]][1:] != [pr_head]:
        raise Refuse(f"the tested commit {named[0][:9]} is not a merge of {pr_head[:9]}")
    if tested["tree"]["sha"] != git("rev-parse", f"{sha}^{{tree}}"):
        raise Refuse(f"main has other files than the tested commit {named[0][:9]}")

    needed = jobs_to_prove(workflow, sha)
    if swift_steps:
        # Additional evidence for release reuse, including the runner digest.
        needed["Swift (VoiceBar)"].extend(swift_steps)
    for name, steps in needed.items():
        found = [job for job in jobs if job["name"] == name]
        if len(found) != 1 or found[0]["conclusion"] != "success":
            raise Refuse(f"{name} was {found[0]['conclusion'] if found else 'missing'} in run {run['id']}")
        for step in steps:
            if [each["conclusion"] for each in found[0]["steps"] if each["name"] == step] != ["success"]:
                raise Refuse(f"{name} was green in run {run['id']} without running '{step}'")
        if name == "Swift (VoiceBar)" and verify_release is not None:
            source = verify_release(tested["parents"][0]["sha"], pr_head, found[0]["steps"])
    if verify_release is not None:
        confirm_attempt(run)
        return f"run {run['id']} via {source}"
    confirm_attempt(run)
    return f"run {run['id']} tested the same files as {named[0][:9]} and was green in all {len(needed)} job(s) skipped here"


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--before", required=True, help="main before the push (github.event.before)")
    parser.add_argument("--github-output", required=True)
    args = parser.parse_args(argv)
    try:
        # owner/repo/.github/workflows/ci.yml@refs/heads/main
        prefix, workflow = f"{os.environ['GITHUB_REPOSITORY']}/", os.environ["GITHUB_WORKFLOW_REF"].split("@")[0]
        if not workflow.startswith(prefix):
            raise Refuse(f"unexpected workflow {workflow}")
        path = workflow[len(prefix):]
        steps = ()
        if path == ".github/workflows/ci.yml":
            digest = os.environ.get("SWIFT_TOOLCHAIN_DIGEST", "")
            if not re.fullmatch(r"[0-9a-f]{64}", digest):
                raise Refuse("unknown Swift toolchain on main")
            steps = (f"Release toolchain {digest}",)
        reason = prove(path, os.environ["GITHUB_SHA"], args.before, swift_steps=steps)
    except Exception as why:  # noqa: BLE001 - whatever went wrong, the answer is "run the tests"
        print(f"::notice title=FULL RUN ON MAIN::{type(why).__name__}: {why}")
        return 1
    with open(args.github_output, "a", encoding="utf-8") as output:
        output.write("proven=true\n")
    print(f"::notice title=SAME FILES ALREADY TESTED::{reason}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
