"""Supervise one Option+F5 proof try and keep all artifacts private."""

from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import time

SCRIPTS = Path(__file__).resolve().parent
REPO = SCRIPTS.parent.parent
TRY_SECONDS = 28 * 60
READY_SECONDS = 120
CAPTURE_SECONDS = 10 * 60  # Includes the collector's 570 s window and finish checks.
DRIVER_SECONDS = 90
RETRY_PAUSE_SECONDS = 20
CAPTURE_RETRY = 3  # t3-optf5-proof.ts run, after start succeeded.
spawning = False
cancel_after_spawn = None


class Refused(Exception):
    pass


def setting(name, default):
    value = os.environ.get(name, str(default))
    if not re.fullmatch(r"[0-9]{1,6}", value):
        raise Refused(f"{name} must be a nonnegative integer")
    return int(value)


def private_try_dir(raw_dir, number):
    release_dir = Path(raw_dir).resolve(strict=True)
    private_root = REPO / "docs.local"
    if private_root.resolve() != private_root or private_root not in release_dir.parents:
        raise Refused("RELEASE_DIR must be inside this checkout's ignored docs.local")
    expected = release_dir / "synthetic.txt"
    if not expected.is_file() or not expected.stat().st_size:
        raise Refused("RELEASE_DIR needs a nonempty synthetic.txt")
    output = Path(tempfile.mkdtemp(prefix=f"proof-try-{number}-", dir=release_dir))
    try:
        ignored = subprocess.run(
            ["git", "check-ignore", "-q", "--", str(output.relative_to(REPO))],
            cwd=REPO, timeout=5,
        )
        if ignored.returncode != 0:
            raise Refused("proof artifact directory is not ignored by Git")
    except BaseException:
        output.rmdir()
        raise
    print(f"Private proof artifacts: {output}", flush=True)
    return output, expected


def remaining(deadline):
    seconds = deadline - time.monotonic()
    if seconds <= 0:
        raise Refused("deadline reached")
    return seconds


def stop(child):
    if child.poll() is not None:
        return
    try:
        os.killpg(child.pid, signal.SIGTERM)
        child.wait(timeout=2)
    except ProcessLookupError:
        child.wait(timeout=2)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        child.wait(timeout=2)


@contextmanager
def process(command, log):
    global spawning
    child = None
    try:
        # Defer cancellation until Popen has returned the owned process group.
        spawning = True
        with log.open("xb") as stream:
            child = subprocess.Popen(
                command, cwd=REPO, stdin=subprocess.DEVNULL, stdout=stream,
                stderr=subprocess.STDOUT, start_new_session=True,
            )
        spawning = False
        if cancel_after_spawn is not None:
            cancelled(cancel_after_spawn, None)
        yield child
    finally:
        spawning = False
        if child is not None:
            stop(child)


def wait_ready(collector, path, deadline):
    while not path.is_file():
        if collector.poll() is not None:
            raise Refused("collector refused before arming; see collector.log")
        time.sleep(min(0.1, remaining(deadline)))
    try:
        ready = json.loads(path.read_text())
        age = time.time() * 1000 - ready["issuedAt"]
        valid = (ready["collectorPid"] == collector.pid and ready["receipt"] == "release"
                 and 0 <= age < READY_SECONDS * 1000)
    except (ValueError, KeyError, TypeError):
        valid = False
    if not valid or collector.poll() is not None:
        raise Refused("collector readiness is stale, invalid, or no longer live")
    remaining(deadline)


def wait_load(limit, deadline):
    while True:
        load = subprocess.run(
            ["sysctl", "-n", "vm.loadavg"], check=True, capture_output=True, text=True,
            timeout=min(5, remaining(deadline)),
        )
        if float(load.stdout.split()[1]) < limit:
            return
        time.sleep(min(15, remaining(deadline)))


def run_attempt(directory, expected, app, deadline):
    directory.mkdir(mode=0o700)
    admission = directory / "driver-ready.json"
    key_started = directory / "key-started"
    proof = directory / "t3-optf5-proof.json"
    collector_command = [
        "bun", "scripts/t3-optf5-proof.ts", "run", "--t3-app", app,
        "--state", str(directory / "state.json"), "--expected-text-file", str(expected),
        "--out", str(proof), "--driver-ready", str(admission),
    ]
    with process(collector_command, directory / "collector.log") as collector:
        wait_ready(collector, admission, min(deadline, time.monotonic() + READY_SECONDS))
        capture_deadline = min(deadline, time.monotonic() + CAPTURE_SECONDS)
        try:
            driver_command = [
                "swift", str(SCRIPTS / "t3-optf5-drive.swift"),
                "--expected-text-file", str(expected), "--t3-app", app,
                "--admission", str(admission), "--collector-pid", str(collector.pid),
            ]
            with process(driver_command, directory / "driver.log") as driver:
                driver_exit = driver.wait(timeout=min(DRIVER_SECONDS, remaining(capture_deadline)))
        finally:
            if key_started.is_file() and key_started.stat().st_size:
                # Reserve a short cleanup window even when the driver was cancelled.
                command = ["swift", str(SCRIPTS / "release-option.swift")]
                with process(command, directory / "release-option.log") as cleanup:
                    if cleanup.wait(timeout=10) != 0:
                        raise Refused("Option cleanup failed; see release-option.log")
        if driver_exit != 0 or not key_started.is_file() or not key_started.stat().st_size:
            raise Refused("driver refused or did not confirm a press; see driver.log")
        status = collector.wait(timeout=remaining(capture_deadline))
        if status == 0 and proof.is_file():
            print(f"PASS {proof}", flush=True)
            return True
        if status != CAPTURE_RETRY:
            raise Refused("collector refused the proof; see collector.log")
        print("Capture failed after the press; see collector.log", flush=True)
        return False


def run():
    deadline = time.monotonic() + TRY_SECONDS
    if len(sys.argv) != 3 or not re.fullmatch(r"[0-9]{1,6}", sys.argv[2]):
        raise Refused("usage: run-try.sh RELEASE_DIR TRY_NUMBER")
    os.chdir(REPO)
    os.umask(0o077)
    attempts = setting("ATTEMPTS", 2)
    if attempts not in (1, 2):
        raise Refused("ATTEMPTS must be 1 or 2")
    per_attempt = READY_SECONDS + CAPTURE_SECONDS + 15
    load_deadline = deadline - (per_attempt * attempts + RETRY_PAUSE_SECONDS * (attempts - 1))
    pre_sleep = setting("PRE_SLEEP", 75)
    if pre_sleep >= remaining(load_deadline):
        raise Refused("PRE_SLEEP leaves insufficient time before the try deadline")
    output, expected = private_try_dir(sys.argv[1], sys.argv[2])
    time.sleep(pre_sleep)
    wait_load(setting("LOAD_MAX", 12), load_deadline)
    t3_app = os.environ.get("T3_APP") or "/Applications/T3 Code (Nightly).app"
    watcher = ["swift", str(SCRIPTS / "pb-watch.swift"), str(TRY_SECONDS)]
    with process(watcher, output / "pbwatch.log"):
        for attempt in range(1, attempts + 1):
            if time.monotonic() + per_attempt > deadline:
                raise Refused("insufficient time for another attempt before the try deadline")
            if run_attempt(output / f"attempt-{attempt}", expected, t3_app, deadline):
                return 0
            if attempt < attempts:
                time.sleep(min(RETRY_PAUSE_SECONDS, remaining(deadline)))
    raise Refused("capture attempts exhausted")


def cancelled(signum, _frame):
    global cancel_after_spawn
    if spawning:
        cancel_after_spawn = signum
        return
    cancel_after_spawn = None
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    raise Refused(f"try cancelled (signal {signum})")


if __name__ == "__main__":
    signal.signal(signal.SIGINT, cancelled)
    signal.signal(signal.SIGTERM, cancelled)
    try:
        sys.exit(run())
    except (Refused, OSError, ValueError, IndexError, subprocess.SubprocessError) as error:
        print(f"[run-try] REFUSED: {error}", file=sys.stderr)
        sys.exit(1)
