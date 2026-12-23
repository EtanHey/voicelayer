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


def remove(path, owner=None, retain_log=False):
    with owned(path, owner) as entry:
        if entry is None:
            return
        directory, record = entry
        keep = [MARKER]
        if retain_log and stat.S_ISREG(os.stat("daemon.log", dir_fd=directory, follow_symlinks=False).st_mode):
            keep.append("daemon.log")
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
                except (FileNotFoundError, NotADirectoryError, ValueError):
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


def drain(proc):
    # Match terminateVerifyDaemon's grace so daemon exit hooks can reap generators.
    for sig, seconds in [(signal.SIGTERM, 10), (signal.SIGKILL, 2)]:
        deadline = time.monotonic() + seconds
        sent = False
        while time.monotonic() < deadline:
            proc.poll()
            try:
                os.killpg(proc.pid, 0)
                if not sent:
                    os.killpg(proc.pid, sig)
                    sent = True
            except ProcessLookupError:
                proc.wait(timeout=1)
                return True
            except PermissionError:
                # Darwin also returns EPERM for zombies. Only ESRCH proves absence.
                pass
            time.sleep(.025)
    print("corpus process group did not exit", file=sys.stderr)
    return False


def run(path, owner, command):
    os.setsid()  # Terminal signals go to Bash, which requests a bounded drain.
    with owned(path, owner):
        if os.getppid() != owner:
            return 1
        proc = subprocess.Popen(command, start_new_session=True,
                                env=dict(os.environ, VOICELAYER_VERIFY_GROUP=str(os.getpid())))
        status = 1
        try:
            while os.getppid() == owner and not os.path.lexists(os.path.join(path, ".cancel")):
                try:
                    code = proc.wait(timeout=.1)
                    status = code if code >= 0 else 128 - code
                    break
                except subprocess.TimeoutExpired:
                    pass
        finally:
            drained = drain(proc)
        return status if drained or status else 1


if __name__ == "__main__":
    action, target, pid, *args = sys.argv[1:]
    if action == "create":
        create(target, int(pid))
    elif action == "run":
        sys.exit(run(target, int(pid), args))
    elif action == "remove":
        remove(target, int(pid), args == ["keep-log"])
