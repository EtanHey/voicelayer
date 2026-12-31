"""Check the local prerequisites of scripts/run_tests.sh before joining its queue.

Bun reads the saved formal corpus. Neither suite runs TLC, so Java is not
a prerequisite here. Model checks are separate from the push hook.
"""
import json
import os
import sys
from pathlib import Path


def problems(root: Path):
    # Reserve the terminating NUL in macOS's 104-byte sun_path, as testSocket does.
    limit = 103
    try:
        definition = Path(__file__).with_name("test-socket.json")
        name_bytes = json.loads(definition.read_text(encoding="utf-8"))["maxNameBytes"]
        if type(name_bytes) is not int or not 6 <= name_bytes <= limit:
            raise ValueError
    except (OSError, ValueError, KeyError, TypeError):
        yield "Restore scripts/test-socket.json with a valid maxNameBytes (integer 6–103)."
    else:
        # Longest macOS PID and the preload's four hex digits, plus the final slash.
        size = len(os.fsencode(root / ".test-tmp" / "99999-ffff")) + 1 + name_bytes
        excess = size - limit
        if excess > 0:
            unit = "byte" if excess == 1 else "bytes"
            yield (f"test socket path is {size} bytes (limit {limit}). "
                   f"Worktree path is {excess} {unit} too long. Use a shorter worktree path.")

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
