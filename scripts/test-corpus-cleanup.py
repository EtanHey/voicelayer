"""Real shell gate, synthetic runner. Run with python3 scripts/test-corpus-cleanup.py."""
import errno
import os
import runpy
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().with_name("voicelayer-verify.sh")

WRITERS = ("writer", "own-group", "orphan-group")


def await_file(path):
    deadline = time.monotonic() + 25
    while not path.exists():
        if time.monotonic() > deadline:
            raise TimeoutError(path.name)
        time.sleep(.01)  # Poll only. The file determines ordering.


def scan(family):
    """One slow ps on a loaded Mac is not a result, so try again."""
    deadline = time.monotonic() + 15
    while (live := family.scan()) is None and time.monotonic() < deadline:
        pass
    return live


def runner():
    gate = Path(os.environ["GATE"])
    work = Path(os.environ["VOICELAYER_VERIFY_WORK_DIR"])
    (work / "staged.wav").write_bytes(b"RIFF" + bytes(40))
    (work / "daemon.log").write_text("synthetic")
    # The parent of an orphan exits before the runner does, so before any drain.
    orphan = gate.name == "orphan-group"
    middle = os.fork() if orphan else None
    if middle:
        os.waitpid(middle, 0)
    writer = gate.name in WRITERS
    if writer and not middle and os.fork() == 0:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        if gate.name != "writer":
            os.setpgid(0, 0)
        (gate / "moved").touch()
        while orphan and os.getppid() != 1:
            time.sleep(.01)
        (gate / "pid").write_text(str(os.getpid()))
        await_file(gate / "write")
        (work / "control-layer").mkdir(parents=True, exist_ok=True)
        (work / "control-layer/fleet-journal.db").touch()
        (gate / "wrote").touch()
        os._exit(0)
    if middle == 0:
        await_file(gate / "moved")
        os._exit(0)
    if writer:
        await_file(gate / "pid")
    (gate / "runner-pid").write_text(str(os.getpid()))
    (gate / "work").write_text(str(work))
    (gate / "ready").touch()
    await_file(gate / "exit")
    sys.exit(7)


class Cleanup(unittest.TestCase):
    def setUp(self):
        base = SCRIPT.parent.parent / ".build.noindex"
        base.mkdir(exist_ok=True)
        tmp = tempfile.TemporaryDirectory(dir=base)
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.repo = self.root / "repo"
        self.repo.mkdir()
        # The script runs in repo/. Keep socket names short even in deep worktrees.
        self.env = dict(HOME=str(self.root), TMPDIR="..", PATH=os.environ["PATH"],
                        GIT_CONFIG_NOSYSTEM="1", VOICELAYER_VERIFY_REPO_ROOT=str(self.repo),
                        VOICELAYER_VERIFY_CORPUS_ROOT=str(self.root / "synthetic"),
                        VOICELAYER_VERIFY_LIVE_WHISPER_PIDS_CMD="/usr/bin/true",
                        VOICELAYER_VERIFY_CHANGED_FILES_FILE="/dev/null",
                        VOICELAYER_VERIFY_CORPUS_RUNNER=str(self.root / "runner"))
        for args in [["init", "-q"], ["-c", "user.name=Fixture", "-c", "user.email=test@example.com",
                                     "commit", "-qm", "fixture", "--allow-empty"]]:
            subprocess.run(["git", *args], cwd=self.repo, env=dict(self.env, TMPDIR=str(self.root)), check=True)
        (self.repo / ".git/info/exclude").write_text(".verified/\n")
        stub = self.root / "runner"
        stub.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{Path(__file__).resolve()}" runner\n')
        stub.chmod(0o700)

    def start(self, name):
        gate = self.root / name
        gate.mkdir()
        with (gate / "output").open("w") as output:
            proc = subprocess.Popen(["bash", SCRIPT, "--force", "--corpus", "1"],
                                    cwd=self.repo, env=dict(self.env, GATE=str(gate)), stdout=output, stderr=output)
        self.addCleanup(proc.wait, timeout=20)
        self.addCleanup((gate / "exit").touch)
        await_file(gate / "ready")
        return proc, (self.repo / (gate / "work").read_text()).resolve()

    def finish(self, proc, name):
        (self.root / name / "exit").touch()
        self.assertEqual(proc.wait(timeout=20), 7)

    def test_writers(self):
        # Each one ignores TERM, so run their ten-second drains side by side.
        started = {name: self.start(name) for name in WRITERS}
        for name in WRITERS:
            (self.root / name / "exit").touch()
        for name, (proc, work) in started.items():
            with self.subTest(name):
                self.finish(proc, name)
                gate = self.root / name
                try:
                    os.kill(int((gate / "pid").read_text()), 0)
                except ProcessLookupError:
                    pass
                else:
                    (gate / "write").touch()
                    await_file(gate / "wrote")
                    self.fail("writer survived exit and recreated control-layer/fleet-journal.db")
                self.assertFalse(work.exists())
        logs = list(self.repo.glob(".verified/failed-corpus-*/daemon.log"))
        self.assertEqual([p.read_text() for p in logs], ["synthetic"] * len(WRITERS))

    def killed(self):
        proc, work = self.start("killed")
        proc.kill()
        self.assertEqual(proc.wait(timeout=5), -9)
        return work

    def test_killed(self):
        work = self.killed()
        self.finish(self.start("next")[0], "next")
        self.assertFalse((work / "staged.wav").exists(), "killed run left staged audio")
        self.assertFalse(work.exists())
        with self.assertRaises(ProcessLookupError):
            os.kill(int((self.root / "killed/runner-pid").read_text()), 0)

    def test_only_descendants(self):
        helper = runpy.run_path(str(SCRIPT.parent / "lib/corpus-work.py"))
        sleeper = ["/bin/sleep", "60"]
        with subprocess.Popen(sleeper) as same_group, \
                subprocess.Popen(sleeper, start_new_session=True) as stranger, \
                subprocess.Popen(sleeper, start_new_session=True) as check:
            try:
                family = helper["Family"](check)
                family.known = {stranger.pid: "Mon Jan  1 00:00:00 1990"}
                self.assertEqual(scan(family), {check.pid: check.pid}, "a reused pid passed as a descendant")
                self.assertTrue(helper["drain"](check, family))
                self.assertIsNotNone(check.poll())
                self.assertIsNone(same_group.poll())
                self.assertIsNone(stranger.poll())
            finally:
                for proc in (same_group, stranger, check):
                    proc.kill()

    def test_orphan_session(self):
        helper = runpy.run_path(str(SCRIPT.parent / "lib/corpus-work.py"))
        # The child leaves the session. Its parent exits only once a scan has seen it.
        code = """import os, sys, time
if os.fork() == 0:
    os.setsid()
    print(os.getpid(), flush=True)
    time.sleep(60)
sys.stdin.read()"""
        with subprocess.Popen([sys.executable, "-B", "-c", code], start_new_session=True,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE) as check:
            child = int(check.stdout.readline())
            family = helper["Family"](check)
            self.assertIn(child, scan(family))
            check.stdin.close()
            deadline = time.monotonic() + 5
            while check.pid in scan(family) and time.monotonic() < deadline:
                time.sleep(.01)
            self.assertEqual(set(scan(family)), {child})
            self.assertTrue(helper["drain"](check, family))
            self.assertEqual(scan(family), {})

    def test_late_fork(self):
        helper = runpy.run_path(str(SCRIPT.parent / "lib/corpus-work.py"))
        # The leader exits. Its last child forks a writer and exits when told to.
        code = """import os, sys, time
if os.fork() == 0:
    print(os.getpid(), flush=True)
    sys.stdin.readline()
    if os.fork() == 0:
        print(os.getpid(), flush=True)
        time.sleep(60)
    os._exit(0)"""
        with subprocess.Popen([sys.executable, "-B", "-c", code], start_new_session=True,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE) as check:
            last = int(check.stdout.readline())
            family = helper["Family"](check)
            deadline = time.monotonic() + 15
            while set(scan(family)) != {last} and time.monotonic() < deadline:
                time.sleep(.01)
            run, writer = subprocess.run, []

            def fork_after_ps(args, **kwargs):
                table = run(args, **kwargs)
                if not writer:
                    check.stdin.write(b"\n")
                    check.stdin.flush()
                    writer.append(int(check.stdout.readline()))
                    with self.assertRaises(ProcessLookupError):
                        while time.monotonic() < deadline:
                            os.getsid(last)
                return table

            try:
                with patch.object(subprocess, "run", fork_after_ps):
                    self.assertTrue(helper["drain"](check, family))
                self.assertEqual(scan(helper["Family"](check)), {}, "a late fork survived the drain")
            finally:
                try:
                    os.killpg(check.pid, signal.SIGKILL)  # Unreaped, so the group is still ours.
                except PermissionError:
                    pass

    def test_pid_reused_during_scan(self):
        helper = runpy.run_path(str(SCRIPT.parent / "lib/corpus-work.py"))
        with subprocess.Popen(["/bin/sleep", "60"], start_new_session=True) as stranger, \
                subprocess.Popen(["/bin/sh", "-c", "sleep 60 >/dev/null & echo $!; wait"],
                                 start_new_session=True, stdout=subprocess.PIPE) as check:
            try:
                child = int(check.stdout.readline())
                family = helper["Family"](check)
                self.assertEqual(set(scan(family)), {check.pid, child})
                # After ps ran, the child's number goes to a process in the stranger's session.
                getsid, getpgid = os.getsid, os.getpgid
                with patch.object(os, "getsid", lambda pid: getsid(stranger.pid if pid == child else pid)), \
                        patch.object(os, "getpgid", lambda pid: getpgid(stranger.pid if pid == child else pid)):
                    self.assertEqual(set(scan(family)), {check.pid}, "a stranger's session was admitted")
                self.assertEqual(set(scan(family)), {check.pid, child})
            finally:
                stranger.kill()
                os.killpg(check.pid, signal.SIGKILL)

    def supervise(self, patch, command, phase):
        """Run the real supervisor on a new folder, with patch applied to its module."""
        helper = SCRIPT.parent / "lib/corpus-work.py"
        create = [sys.executable, "-B", helper, "create", self.root, str(os.getpid())]
        work = Path(subprocess.run(create, check=True, capture_output=True, text=True).stdout.strip())
        (work / "staged.wav").write_bytes(b"RIFF" + bytes(40))
        code = f"""import os, runpy, subprocess, sys
helper = runpy.run_path(sys.argv[1])
helper["drain"].__globals__["DRAIN"] = [(15, {phase}), (9, {phase})]
{patch}
sys.exit(helper["run"](sys.argv[2], os.getppid(), sys.argv[3:]))"""
        run = subprocess.run([sys.executable, "-B", "-c", code, helper, work, *command],
                             capture_output=True, text=True, timeout=20)
        remove = [sys.executable, "-B", helper, "remove", work, str(os.getpid()), "discard"]
        return work, run, lambda: subprocess.run(remove, check=True, capture_output=True)

    def test_leader_keeps_its_number(self):
        # While the leader is an unreaped zombie, the kernel cannot give its number
        # to a stranger's process, group or session.
        held = """
scan, killpg = helper["Family"].scan, os.killpg
def check(call):
    def checked(*args):
        try:
            os.kill(args[0].proc.pid if call is scan else args[0], 0)
        except ProcessLookupError:
            print("leader reaped before the drain ended", file=sys.stderr, flush=True)
            os._exit(99)
        return call(*args)
    return checked
helper["Family"].scan, os.killpg = check(scan), check(killpg)"""
        orphan = "sleep 60 >/dev/null 2>&1 & exit 7"
        work, run, remove = self.supervise(held, ["/bin/sh", "-c", orphan], 8)
        self.assertEqual(run.returncode, 7, run.stderr)
        remove()
        self.assertFalse(work.exists())

    def test_undrained(self):
        blind = """
real = subprocess.run
def no_table(args, **kwargs):
    if "-axo" in args:
        raise OSError("no process table")
    return real(args, **kwargs)
subprocess.run = no_table"""
        # The writer leaves the group, so without a scan nothing can find or stop it.
        code = """import os, sys, time
if os.fork() == 0:
    os.setpgid(0, 0)
    os.closerange(0, 3)
    with open(sys.argv[1] + ".new", "w") as record:
        record.write(str(os.getpid()))
    os.rename(sys.argv[1] + ".new", sys.argv[1])
    time.sleep(60)
while not os.path.exists(sys.argv[1]):
    time.sleep(.01)"""
        pidfile = self.root / "writer-pid"
        work, run, remove = self.supervise(blind, [sys.executable, "-B", "-c", code, pidfile], .3)
        try:
            self.assertEqual(run.returncode, 1, run.stderr)
            remove()
            self.assertTrue((work / ".voicelayer-corpus-owner-v1").is_file(), "undrained folder lost its marker")
            self.assertFalse((work / "staged.wav").exists())
        finally:
            os.kill(int(pidfile.read_text()), signal.SIGKILL)
        # Setting the clock back 25 hours dates the flag that far ahead.
        ahead = time.time() + 25 * 60 * 60
        os.utime(work / ".undrained", (ahead, ahead))
        remove()
        self.assertTrue((work / ".voicelayer-corpus-owner-v1").is_file(), "a clock set back expired the flag")
        os.utime(work / ".undrained", (0, 0))
        remove()
        self.assertFalse(work.exists())

    def test_bad_records(self):
        helper = SCRIPT.parent / "lib/corpus-work.py"
        flag = runpy.run_path(str(helper))["UNDRAINED"]
        make = {
            "text": lambda path: path.write_text("not a pid\n"),
            "oversized": lambda path: path.write_text("9" * 30 + " x\n"),
            "empty": lambda path: path.touch(),
            "symlink": lambda path: path.symlink_to(self.root / "absent"),
            "fifo": os.mkfifo,
            "none": lambda path: None,
        }
        folders = {}
        for index, (name, record) in enumerate(make.items()):
            work = folders[name] = self.root / f"voicelayer-corpus-verify.00000{index}"
            work.mkdir(mode=0o700)
            # A live PID with another birth time stands in for an owner that died.
            (work / ".voicelayer-corpus-owner-v1").write_text(
                f"{os.getpid()}\nMon Jan  1 00:00:00 1990\n{work.stat().st_ino}")
            (work / "staged.wav").touch()
            (work / "daemon.log").touch()
            record(work / flag)
        create = [sys.executable, "-B", helper, "create", self.root, str(os.getpid())]
        sweep = subprocess.run(create, capture_output=True, text=True, timeout=20)
        self.assertEqual(sweep.returncode, 0, sweep.stderr)
        self.assertFalse(folders.pop("none").exists(), "a bad record stopped the sweep of a dead folder")
        for name, work in folders.items():
            with self.subTest(name):
                self.assertEqual({p.name for p in work.iterdir()},
                                 {".voicelayer-corpus-owner-v1", flag, "daemon.log"})
            os.utime(work / flag, (0, 0), follow_symlinks=False)
        subprocess.run(create, check=True, capture_output=True, timeout=20)
        self.assertEqual([name for name, work in folders.items() if work.exists()], [])

    @unittest.skipUnless(sys.platform == "darwin", "Darwin zombie group semantics")
    def test_unreaped_group(self):
        helper = runpy.run_path(str(SCRIPT.parent / "lib/corpus-work.py"))
        with subprocess.Popen(["/usr/bin/true"], start_new_session=True) as leader:
            deadline = time.monotonic() + 5
            while not helper["exited"](leader.pid) and time.monotonic() < deadline:
                time.sleep(.01)
            with self.assertRaises(PermissionError):
                os.killpg(leader.pid, 0)
            self.assertTrue(helper["drain"](leader), "a zombie group counted as running")

    def test_late_write(self):
        helper = runpy.run_path(str(SCRIPT.parent / "lib/corpus-work.py"))
        work = self.killed()
        marker = work / helper["MARKER"]
        original = marker.read_bytes()
        rmdir = os.rmdir

        def late_write(path, **kwargs):
            if path == str(work):
                (work / "late.wav").write_bytes(b"RIFF" + bytes(40))
            return rmdir(path, **kwargs)

        with patch.object(os, "rmdir", late_write):
            with self.assertRaises(OSError) as failure:
                helper["remove"](str(work))
        self.assertEqual(failure.exception.errno, errno.ENOTEMPTY)
        self.assertTrue(marker.is_file(), "late write left staging without an owner marker")
        self.assertEqual(marker.read_bytes(), original)
        self.finish(self.start("next")[0], "next")
        self.assertFalse(work.exists())

    def test_archive_failure(self):
        proc, work = self.start("archive")
        (self.repo / ".verified").touch()
        self.finish(proc, "archive")
        self.assertEqual(list(work.iterdir()), [work / "daemon.log"])
        self.assertEqual((work / "daemon.log").read_text(), "synthetic")

    def test_signals(self):
        for sig in (signal.SIGINT, signal.SIGTERM):
            proc, work = self.start(sig.name)
            proc.send_signal(sig)
            self.assertEqual(proc.wait(timeout=6), 128 + sig)
            self.assertFalse(work.exists())

    def test_sweep_boundaries(self):
        old = self.killed()
        marker = old / ".voicelayer-corpus-owner-v1"
        # Simulate reuse by a live PID whose birth time differs.
        marker.write_text(f"{os.getpid()}\nMon Jan  1 00:00:00 1990\n{old.stat().st_ino}")
        unmarked = self.root / "voicelayer-corpus-verify.abcdef"
        unmarked.mkdir(mode=0o700)
        sentinel = unmarked / "untouched"
        sentinel.touch()
        (old / "link").symlink_to(unmarked)
        link = self.root / "voicelayer-corpus-verify.123456"
        link.symlink_to(unmarked)
        fake = self.root / "voicelayer-corpus-verify.bcdefa"
        fake.mkdir(mode=0o700)
        (fake / marker.name).symlink_to(sentinel)
        self.finish(self.start("next")[0], "next")
        self.assertFalse(old.exists())
        self.assertTrue(sentinel.exists())
        self.assertTrue(link.is_symlink())
        self.assertTrue((fake / marker.name).is_symlink())

    def test_concurrent(self):
        live, work = self.start("live")
        dead = self.killed()
        self.finish(self.start("next")[0], "next")
        self.assertTrue((work / "staged.wav").is_file())
        self.assertFalse(dead.exists(), "dead sibling survived alongside live run")
        self.finish(live, "live")


if __name__ == "__main__":
    if sys.argv[1:] == ["runner"]:
        runner()
    unittest.main(verbosity=2)
