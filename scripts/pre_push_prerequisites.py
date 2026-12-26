"""Check the local prerequisites of scripts/run_tests.sh before joining its queue.

Bun reads the saved formal corpus. Neither suite runs TLC, so Java is not
a prerequisite here. Model checks are separate from the push hook.
"""
import json
import os
import sys
from pathlib import Path


def problems(root: Path):
    # setup/preload.ts uses a macOS PID (up to 99999), four hex digits
    # and v.sock or m.sock. Count filesystem bytes, not characters.
    socket = root / ".test-tmp" / "99999-ffff" / "v.sock"
    size = len(os.fsencode(socket))
    if size > 104:
        yield f"test socket path is {size} bytes (limit 104). Use a shorter worktree path."

    modules = root / "node_modules"
    if not modules.is_dir():
        yield "node_modules is missing. Run bun install in this checkout."
        return
    try:
        package = json.loads((root / "package.json").read_text(encoding="utf-8"))
        names = set(package.get("dependencies", {}).keys()) | set(package.get("devDependencies", {}).keys())
    except (OSError, ValueError, AttributeError):
        yield "Cannot read dependencies from package.json. Restore a valid package.json and run bun install."
        return
    for name in sorted(names):
        if not (modules / name / "package.json").is_file():
            yield f"node_modules is missing {name}. Run bun install in this checkout."


if __name__ == "__main__":
    errors = list(problems(Path.cwd()))
    for error in errors:
        print(f"[pre-push] {error}", file=sys.stderr)
    sys.exit(int(bool(errors)))
