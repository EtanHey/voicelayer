#!/usr/bin/env python3
"""Pre-push: can this push reach the Swift suite? If not, the hook runs only the rest.

Called by .githooks/pre-push after the release-only check, with the same stdin and arguments.
Exit 0 = nothing in the push can reach the Swift build or a Swift test, so run_tests.sh is started
with --without-swift. Exit 1 = run Swift. Bun scope is decided separately. GitHub's required
`Swift (VoiceBar)` job still runs the Swift suite on every PR before it can merge.

The question is asked about the whole branch, never about the last push: the diff goes from the
merge base with the destination's CURRENT main to the pushed commit. Only the net diff counts. Swift changes
that have been fully reverted or are already on main need not trigger Swift again.

Swift is skipped only if every changed path is an added or modified regular file in an area listed
below AND is not one of the files the Swift tests read. Everything else runs everything: a tag, a
deleted ref, a deleted, renamed or retyped file, a changed file mode, an area nobody listed, an
empty diff, a main that is not in this checkout, tracked edits, untracked Swift inputs,
a commit that is not HEAD.

src/__tests__/pre-push-swift-scope.test.ts reads the Swift tests and the hook again on every Bun
run and fails if one of them names a file that REACHES_SWIFT misses.
"""
from __future__ import annotations

import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from pre_push_release_only import ZERO, Refuse, git, merge_base_with_main  # noqa: E402
from release_only_diff import ALLOWED_STATUSES, diff_entries  # noqa: E402

# Areas that reach Swift only through REACHES_SWIFT. An area that is not here (flow-bar, formal,
# launchd, .githooks, package.json, bun.lock, anything new) always runs Swift.
OTHER_AREAS = (
    ".github/", "docs/", "eval/", "landing/", "ratchet/", "release-proofs/", "scripts/", "site/", "src/", "tests/",
    "AGENTS.md", "CHANGELOG.md", "CLAUDE.details.md", "CLAUDE.md", "CONTRIBUTING.md", "README.md", "ROADMAP.md",
)

# Files in those areas that a Swift test reads or runs, or that decide how the hook runs the Swift
# suite. A name that ends in "/" covers the whole folder.
REACHES_SWIFT = frozenset({
    # Read as data by a Swift test.
    "docs/control-availability/model-table.json",
    "scripts/apply-voicebar-f5-hidutil.sh",
    "scripts/capture-notch-morph-prototypes.sh",
    "scripts/verify-notch-glass-readability.sh",
    "scripts/verify-notch-teleprompter-dismissal.sh",
    "tests/fixtures/e2e-2.4/",
    # Run by the clone engine fixture (Fixtures/clone-engine-fake.py).
    "src/mlx_start.py",
    "src/tts_clone_runtime.py",
    "src/tts_daemon.py",
    "src/tts_stream.py",
    # Run through `bun -e` by a Swift test, with everything these files import.
    "src/abort.ts",
    "src/bun-test-process.ts",
    "src/mic-disconnect.ts",
    "src/model-residency.ts",
    "src/paths.ts",
    "src/playback-amplitude.ts",
    "src/playback/session.ts",
    "src/processing-settings.ts",
    "src/resolve-binary.ts",
    "src/socket-protocol.ts",
    "src/speakable-text.ts",
    "src/test-isolation.ts",
    "src/tts-settings.ts",
    "src/tts/display-tokens.ts",
    "src/tts/inline-code-spans.ts",
    "src/tts/markdown-to-speech.ts",
    "src/tts/qwen3.ts",
    "src/tts/sections.ts",
    "src/tts/structured-display.ts",
    "src/tts/structured-speech.ts",
    "src/update-gate-admission.ts",
    "src/update-gate-owner.ts",
    "src/update-gate-storage.ts",
    "src/update-gate.ts",
    "src/voicebar-recorder.ts",
    # The hook and the runner.
    "scripts/guard-no-docslocal.sh",
    "scripts/guard-no-personal-device-names.sh",
    "scripts/pre_push_prerequisites.py",
    "scripts/pre_push_release_only.py",
    "scripts/pre_push_bun.py",
    "scripts/pre_push_parts.py",
    "scripts/bun-seconds.json",
    "scripts/push-imports.ts",
    "scripts/pre_push_swift_scope.py",
    "scripts/queue-heavy-suite.py",
    "scripts/release_only_diff.py",
    "scripts/run_tests.sh",
    "scripts/swift_groups.py",
    "scripts/supervise-test-daemon.py",
    "scripts/t3-optf5-proof.ts",
})
REGULAR_MODES = frozenset({"100644", "100755"})


def covers(names, path: str) -> bool:
    return any(path.startswith(name) if name.endswith("/") else path == name for name in names)


def uncertain_entry(status: str, path: str, old_mode: str, new_mode: str) -> str | None:
    if status not in ALLOWED_STATUSES:
        return f"{path} is {status!r} (only added or modified files can skip Swift)"
    if new_mode not in REGULAR_MODES or (status == "M" and old_mode != new_mode):
        return f"{path} changed git mode {old_mode} -> {new_mode}"
    return None


def why_swift(status: str, path: str, old_mode: str, new_mode: str) -> str | None:
    """Why this diff entry needs the Swift suite, or None if it cannot reach it."""
    reason = uncertain_entry(status, path, old_mode, new_mode)
    if reason:
        return reason
    if covers(REACHES_SWIFT, path):
        return f"{path} is read by the Swift tests or runs them"
    if not covers(OTHER_AREAS, path):
        return f"{path} is in an area that can reach Swift"
    return None


def check_ref(destination: str, local_ref: str, local_sha: str, remote_ref: str, head: str) -> str:
    if local_sha == ZERO:
        raise Refuse(f"{remote_ref}: a ref deletion")
    if not remote_ref.startswith("refs/heads/"):
        raise Refuse(f"{remote_ref}: only branch pushes can skip Swift")
    if git("rev-parse", "--verify", "-q", f"{local_sha}^{{commit}}") != head:
        raise Refuse(f"{local_ref}: the pushed commit is not the checked-out HEAD (the suites test the working tree)")
    base = merge_base_with_main(destination, remote_ref, head)
    entries = diff_entries(".", base, head, require_ancestor=True)
    if not entries:
        raise Refuse(f"{remote_ref}: no change against main to judge")
    for entry in entries:
        reason = why_swift(*entry)
        if reason:
            raise Refuse(f"{remote_ref}: {reason}")
    return f"{remote_ref}: {len(entries)} changed file(s) since main {base[:8]}, none can reach Swift"


def main(argv: list[str]) -> int:
    if argv[1:] == ["--classify-paths"]:
        # For the test that reads the Swift tests: one path per line in, `swift` or `other` out.
        for path in sys.stdin.read().splitlines():
            print("swift" if why_swift("A", path, "000000", "100644") else "other")
        return 0
    destination = argv[2] if len(argv) > 2 else ""
    try:
        lines = [line.split() for line in sys.stdin.read().splitlines() if line.strip()]
        if not lines or any(len(fields) != 4 for fields in lines):
            raise Refuse("git sent no readable refs on stdin")
        head = git("rev-parse", "HEAD")
        if not head:
            raise Refuse("cannot read HEAD")
        if git("status", "--porcelain", "--untracked-files=no") != "":
            raise Refuse("tracked files are modified (or git status failed)")
        if git("ls-files", "--others", "--exclude-standard", "--", "flow-bar/", *REACHES_SWIFT) != "":
            raise Refuse("untracked Swift inputs (or git ls-files failed)")
        reasons = [check_ref(destination, *fields[:3], head) for fields in lines]
    except subprocess.TimeoutExpired:
        print("[pre-push] Swift suite RUNS: git ls-remote timed out", file=sys.stderr)
        return 1
    except (Refuse, OSError, RuntimeError, ValueError) as why:
        print(f"[pre-push] Swift suite RUNS: {why}", file=sys.stderr)
        return 1
    print(
        "[pre-push] SWIFT SUITE SKIPPED by rule, not by --no-verify; Bun runs, and GitHub runs Swift before the merge. "
        + "; ".join(reasons),
        file=sys.stderr,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
