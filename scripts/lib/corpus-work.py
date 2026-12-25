"""Own corpus staging and supervise the runner independently of its Bash parent."""
import fcntl
import os
import re
import secrets
import signal
import stat
import subprocess
import sys
import time
from contextlib import contextmanager

PREFIX = "voicelayer-corpus-verify."
MARKER = ".voicelayer-corpus-owner-v1"
# Present from before the runner starts until every descendant is known to be gone.
# Only its existence and age count, so nothing in it can be misread.
UNDRAINED = ".undrained"
UNDRAINED_SECONDS = 24 * 60 * 60
# Match terminateVerifyDaemon's grace so daemon exit hooks can reap generators.
DRAIN = [(signal.SIGTERM, 10), (signal.SIGKILL, 2)]
DIRECTORY = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY


def started(pid):
    # We rely on stable process start times only on macOS.
    # The C locale and UTC keep identities comparable across different shells.
    result = subprocess.run(["/bin/ps", "-p", str(pid), "-o", "lstart="],
                            env={"LC_ALL": "C", "TZ": "UTC"}, capture_output=True, text=True)
    if result.returncode or not result.stdout.strip():
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return None
        raise RuntimeError("cannot establish corpus owner identity")
    return result.stdout.strip()


@contextmanager
def opened(path, flags, parent=None):
    fd = os.open(path, flags, 0o600, dir_fd=parent)
    try:
        yield fd
    finally:
        os.close(fd)


def empty(directory, keep=()):
    # Keep the marker until all staged content is gone, even across SIGKILL.
    for name in os.listdir(directory):
        if name in keep:
            continue
        if stat.S_ISDIR(os.stat(name, dir_fd=directory, follow_symlinks=False).st_mode):
            with opened(name, DIRECTORY, directory) as child:
                empty(child)
            os.rmdir(name, dir_fd=directory)
        else:
            os.unlink(name, dir_fd=directory)


@contextmanager
def owned(path, owner):
    with opened(path, DIRECTORY) as directory:
        info = os.fstat(directory)
        if info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError("not a private corpus directory")
        with opened(MARKER, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, directory) as marker:
            meta = os.fstat(marker)
            if not stat.S_ISREG(meta.st_mode) or meta.st_uid != os.getuid() or meta.st_nlink != 1:
                raise ValueError("invalid marker")
            record = os.read(marker, 256)
            pid, birth, identity = record.decode("ascii").split("\n")
            if (not pid.isdecimal() or not 1 < int(pid) < 2**31 or identity != str(info.st_ino)
                    or not re.fullmatch(r"[A-Za-z]{3} [A-Za-z]{3} [ 0-9]\d \d\d:\d\d:\d\d \d{4}", birth)):
                raise ValueError("invalid owner")
            current = started(int(pid))
            if owner is None:
                if current == birth:
                    yield None
                    return
            elif str(owner) != pid or current != birth:
                raise ValueError("corpus owner changed")
            # A killed shell may still have a watchdog draining its process group.
            deadline = time.monotonic() + 14
            while True:
                try:
                    fcntl.flock(marker, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        raise
                    time.sleep(.025)
            if not os.path.samestat(meta, os.stat(MARKER, dir_fd=directory, follow_symlinks=False)):
                raise ValueError("marker changed")
            yield directory, record


def undrained(directory):
    try:
        info = os.stat(UNDRAINED, dir_fd=directory, follow_symlinks=False)
    except FileNotFoundError:
        return False
    return time.time() - info.st_mtime < UNDRAINED_SECONDS  # A future date is kept too.


def remove(path, owner=None, retain_log=False):
    with owned(path, owner) as entry:
        if entry is None:
            return
        directory, record = entry
        keep = [MARKER]
        if retain_log and stat.S_ISREG(os.stat("daemon.log", dir_fd=directory, follow_symlinks=False).st_mode):
            keep.append("daemon.log")
        if undrained(directory):
            # A process we lost could recreate a removed folder without a marker.
            # Drop the audio now. A check a day after the run removes the rest.
            if owner is None:
                keep.append("daemon.log")  # Its owner may have failed to archive it.
            empty(directory, keep + [UNDRAINED])
            print("corpus processes may still be running; keeping the marked directory", file=sys.stderr)
            return
        empty(directory, keep)
        if not os.path.samestat(os.fstat(directory), os.lstat(path)):
            raise ValueError("corpus directory changed")
        os.unlink(MARKER, dir_fd=directory)
        if len(keep) == 1:
            try:
                os.rmdir(path)
            except OSError:
                # A late writer can race the last unlink. Leave the next sweep
                # the validated record, without overwriting a new marker.
                with opened(MARKER, os.O_CREAT | os.O_EXCL | os.O_WRONLY, directory) as marker:
                    os.write(marker, record)
                raise


def create(root, owner):
    root = root.rstrip("/") or "/"
    if sys.platform == "darwin" and root == "/tmp":
        root = "/private/tmp"
    with opened(root, DIRECTORY) as directory:
        for name in os.listdir(directory):
            if re.fullmatch(re.escape(PREFIX) + r"[a-zA-Z0-9_-]{6}", name):
                try:
                    remove(os.path.join(root, name))
                except (FileNotFoundError, NotADirectoryError, RuntimeError, ValueError):
                    continue
                except OSError as error:
                    print(f"Skipping corpus directory ({error.strerror})", file=sys.stderr)
    birth = started(owner)
    if not birth:
        raise RuntimeError("corpus owner exited")
    # Preserve the original six-character suffix for Darwin socket paths.
    path = os.path.join(root, PREFIX + secrets.token_hex(3))
    os.mkdir(path, 0o700)
    with opened(path, DIRECTORY) as directory:
        with opened(MARKER, os.O_CREAT | os.O_EXCL | os.O_WRONLY, directory) as marker:
            os.write(marker, f"{owner}\n{birth}\n{os.fstat(directory).st_ino}".encode("ascii"))
    print(path)


def exited(pid):
    """Whether our child has exited, without reaping it."""
    if hasattr(os, "waitid"):
        return os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None
    try:
        os.getsid(pid)  # Older macOS Pythons lack waitid. Darwin finds no zombie here.
        return False
    except ProcessLookupError:
        return True


class Family:
    """Live descendants of proc, which must lead its own session and stay unreaped.

    Unreaped, it keeps its number, so no other group or session can take it. Only
    fork adds a process to an existing session, so whatever shares one with a proven
    descendant is a descendant too, even in its own group and after its parent died.
    A descendant that starts its own session is proven by its parent, so a scan has
    to see it while that parent is alive.
    """

    def __init__(self, proc):
        self.proc = proc
        self.known = {}  # pid -> start time, so a reused pid never matches

    def scan(self):
        """Return {pid: pgid}, or None if the process table could not be read."""
        rows = {}
        try:
            table = subprocess.run(["/bin/ps", "-axo", "pid=,ppid=,pgid=,stat=,lstart="], check=True, timeout=1,
                                   env={"LC_ALL": "C", "TZ": "UTC"}, capture_output=True, text=True).stdout
            for line in table.splitlines():
                pid, ppid, pgid, state, birth = line.split(None, 4)
                try:
                    session = os.getsid(int(pid))
                    if os.getpgid(int(pid)) != int(pgid):
                        continue  # Moved or reused since ps ran. The next scan has the truth.
                except ProcessLookupError:
                    continue
                if state[0] != "Z" and session != os.getsid(0):
                    rows[int(pid)] = int(ppid), int(pgid), session, birth.strip()
        except (OSError, ValueError, subprocess.SubprocessError):
            return None
        live = {pid for pid, row in rows.items() if self.known.get(pid) == row[3]}
        while True:
            sessions = {self.proc.pid} | {rows[pid][2] for pid in live}
            grown = live | {pid for pid, row in rows.items() if row[0] in live or row[2] in sessions}
            if grown == live:
                break
            live = grown
        self.known.update((pid, rows[pid][3]) for pid in live)
        return {pid: rows[pid][1] for pid in live}


def drain(proc, family=None):
    """Stop every descendant. Two empty scans in a row prove it: the last one could
    fork and exit after ps ran, and only a fresh ps shows its child."""
    family = family or Family(proc)
    empty = 0
    for sig, seconds in DRAIN:
        deadline = time.monotonic() + seconds
        sent = False
        signalled = set()
        while time.monotonic() < deadline:
            # Scan before signalling, while parents still prove their children.
            live = family.scan()
            empty = empty + 1 if live == {} else 0
            if empty == 2:
                return True
            try:
                if not sent:
                    os.killpg(proc.pid, sig)
                    sent = True
            except (ProcessLookupError, PermissionError):
                pass  # Darwin returns EPERM when only zombies are left in the group.
            for pid, pgid in (live or {}).items():
                # The group signal covers its members. A second TERM could cut
                # short a daemon's exit hooks.
                if pgid != proc.pid and pid not in signalled:
                    try:
                        os.kill(pid, sig)
                        signalled.add(pid)
                    except (ProcessLookupError, PermissionError):
                        pass
            time.sleep(.025)
    print("corpus processes did not exit", file=sys.stderr)
    return False


def run(path, owner, command):
    os.setsid()  # Terminal signals go to Bash, which requests a bounded drain.
    signal.signal(signal.SIGCHLD, signal.SIG_DFL)  # If ignored, the kernel would reap proc.
    with owned(path, owner):
        if os.getppid() != owner:
            return 1
        flag = os.path.join(path, UNDRAINED)
        os.mkdir(flag)
        try:
            proc = subprocess.Popen(command, start_new_session=True,
                                    env=dict(os.environ, VOICELAYER_VERIFY_GROUP=str(os.getpid())))
        except OSError:
            os.rmdir(flag)
            raise
        family = Family(proc)
        finished = False
        try:
            while not finished and os.getppid() == owner and not os.path.lexists(os.path.join(path, ".cancel")):
                family.scan()
                finished = exited(proc.pid)
                if not finished:
                    time.sleep(.2)
        finally:
            drained = drain(proc, family)
        if drained:
            os.rmdir(flag)
        code = proc.wait() if finished else 1
        status = code if code >= 0 else 128 - code
        return status if drained or status else 1


if __name__ == "__main__":
    action, target, pid, *args = sys.argv[1:]
    if action == "create":
        create(target, int(pid))
    elif action == "run":
        sys.exit(run(target, int(pid), args))
    elif action == "remove":
        remove(target, int(pid), args == ["keep-log"])
