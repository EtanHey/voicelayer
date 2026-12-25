"""Delete generated TLC state graphs as soon as nobody needs them; keep logs and receipts.

A graph lives in one run directory, owned by one live process. That process and every child
using the run's files hold a lock on its ownership file. The kernel drops the lock when the
last holder dies, even by SIGKILL, so a later run can tell leftovers from live work.
Only folders carrying that ownership file are ever cleaned; older or foreign ones are left alone.
"""
from contextlib import contextmanager
import fcntl
import os
from pathlib import Path
import shutil
import signal
import sys
import tempfile
import threading

MARKER = "FAILED-RUN"
OWNER = ".owner.lock"
READER_ENV = "VOICELAYER_FORMAL_GRAPHS"
STOPS = (signal.SIGTERM, signal.SIGINT)
_owned = {}


def delete_graphs(run):
    for pattern in ("*.dot", "*-graph.json"):
        for graph in run.rglob(pattern):
            graph.unlink(missing_ok=True)


def done_with(run, name):
    """Call after the last read. TLC also writes a _liveness.dot, which nothing reads."""
    for graph in (f"{name}.dot", f"{name}_liveness.dot"):
        (run / graph).unlink(missing_ok=True)


def reader_graph(policy):
    """Path of a graph handed to a reader by check-model.py --reader."""
    folder = os.environ.get(READER_ENV)
    path = Path(folder) / f"{policy.lower()}-graph.json" if folder else None
    if path is None or not path.is_file():
        raise SystemExit(f"The {policy} graph is not kept after a check. Run this model's check.sh, "
                         "which starts its readers while the graph still exists.")
    return path


def held_fds():
    """Pass to every child that uses a run's files: the run stays live while any of them does."""
    return tuple(_owned.values())


def refuse_links(root):
    """Stop before touching a build or model folder that is a link into someone else's tree."""
    for folder in (root.parent, root):
        if folder.is_symlink():
            raise SystemExit(f"{folder} is a link, so this check could write or delete outside its worktree. "
                             "Nothing was changed. Remove the link and run again.")


def ownership(name):
    return f"voicelayer formal check run v1: {name}\n".encode()


def claim(run):
    """Mark a folder this process just created, and hold it until the last holder exits."""
    fd = os.open(run / OWNER, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    fcntl.flock(fd, fcntl.LOCK_EX)
    os.write(fd, ownership(run.name))
    return fd


def is_dead_run(run):
    """True only for a folder `claim` marked and nobody holds. Any doubt keeps the folder."""
    if run.is_symlink() or not run.is_dir():
        return False
    try:
        fd = os.open(run / OWNER, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return False
    try:
        if os.read(fd, 4096) != ownership(run.name):
            return False
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return True
    except OSError:
        return False
    finally:
        os.close(fd)


def dead_runs(root):
    if root.is_symlink() or not root.is_dir():
        return []
    return [path for path in root.iterdir() if path.name.startswith(("run-", "tlc-")) and is_dead_run(path)]


def sweep(root, keep_runs, keep=None):
    """Clear graphs from every dead run, then rotate the remaining logs and metadata."""
    runs = dead_runs(root)
    marked = sorted((path for path in runs if (path / MARKER).is_file()),
                    key=lambda path: ((path / MARKER).stat().st_mtime_ns, path.name), reverse=True)
    keep = keep or (marked[0] if marked else None)
    for run in runs:
        delete_graphs(run)
        if run != keep:
            (run / MARKER).unlink(missing_ok=True)
    # Keep recent logs without ever rotating out the newest failure.
    newest = set(sorted(runs, key=lambda path: path.stat().st_mtime_ns, reverse=True)[:keep_runs])
    for run in runs:
        if run != keep and run not in newest:
            shutil.rmtree(run)


@contextmanager
def sweep_lock(folder):
    """Serialize sweeping with run creation, so a run is never seen before it is owned."""
    fd = os.open(folder / ".graph-sweep.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def skip_link(folder):
    if folder.is_symlink():
        # stderr, because tlc.sh reads the jar path from stdout.
        print(f"Not cleaning {folder}: it is a link", file=sys.stderr, flush=True)
        return True
    return False


def sweep_models(worktree):
    """Clear dead runs' graphs for every model of this worktree. Caller holds the sweep lock."""
    base = worktree / ".build.noindex"
    models = [path.name for path in (worktree / "formal").iterdir() if path.is_dir()]
    for root in (base / name for name in ("formal-speech-queue", *models)):
        if skip_link(root):
            continue
        for run in dead_runs(root):
            delete_graphs(run)


def sweep_worktree(worktree):
    base = worktree / ".build.noindex"
    if not skip_link(base) and base.is_dir():
        with sweep_lock(base):
            sweep_models(worktree)


@contextmanager
def handled_stops():
    """Turn a default SIGTERM/SIGINT into SystemExit so cleanup runs; keep a caller's own handler."""
    previous = {}

    def stop(number, _frame):
        raise SystemExit(128 + number)

    if threading.current_thread() is threading.main_thread():
        for number in STOPS:
            if signal.getsignal(number) in (signal.SIG_DFL, signal.default_int_handler):
                previous[number] = signal.signal(number, stop)
    try:
        yield
    finally:
        for number, handler in previous.items():
            signal.signal(number, handler)


@contextmanager
def stops_deferred():
    """A second stop waits until cleanup is finished."""
    before = signal.pthread_sigmask(signal.SIG_BLOCK, STOPS)
    try:
        yield
    finally:
        signal.pthread_sigmask(signal.SIG_SETMASK, before)


@contextmanager
def graph_run(root, prefix="run-", keep_runs=3):
    root = Path(root).absolute()
    refuse_links(root)
    root.mkdir(parents=True, exist_ok=True)
    base = root.parent
    in_worktree = base.name == ".build.noindex" and (base.parent / "formal").is_dir()
    lock_folder = base if in_worktree else root
    with handled_stops():
        with sweep_lock(lock_folder):
            sweep(root, keep_runs)
            if in_worktree:
                sweep_models(base.parent)
            run = Path(tempfile.mkdtemp(prefix=prefix, dir=root))
            _owned[run] = claim(run)
        succeeded = False
        try:
            yield run
            succeeded = True
        finally:
            with stops_deferred():
                try:
                    delete_graphs(run)
                except OSError:
                    succeeded = False
                    raise
                finally:
                    if not succeeded:
                        (run / MARKER).write_text("Failed run: logs kept until the next failure; graphs deleted.\n")
                    os.close(_owned.pop(run))
                    with sweep_lock(lock_folder):
                        sweep(root, keep_runs, keep=None if succeeded else run)
