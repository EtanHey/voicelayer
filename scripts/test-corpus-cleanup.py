"""Real shell gate, synthetic runner. Run with python3 scripts/test-corpus-cleanup.py."""
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest

SCRIPT = Path(__file__).resolve().with_name("voicelayer-verify.sh")


def await_file(path):
    deadline = time.monotonic() + 10
    while not path.exists():
        if time.monotonic() > deadline:
            raise TimeoutError(path.name)
        time.sleep(.01)  # Poll only. The file determines ordering.


def runner():
    gate = Path(os.environ["GATE"])
    work = Path(os.environ["VOICELAYER_VERIFY_WORK_DIR"])
    (work / "staged.wav").write_bytes(b"RIFF" + bytes(40))
    (work / "daemon.log").write_text("synthetic")
    if gate.name == "writer" and os.fork() == 0:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        (gate / "pid").write_text(str(os.getpid()))
        await_file(gate / "write")
        (work / "control-layer").mkdir(parents=True, exist_ok=True)
        (work / "control-layer/fleet-journal.db").touch()
        (gate / "wrote").touch()
        os._exit(0)
    if gate.name == "writer":
        await_file(gate / "pid")
    (gate / "runner-pid").write_text(str(os.getpid()))
    (gate / "work").write_text(str(work))
    (gate / "ready").touch()
    await_file(gate / "exit")
    sys.exit(7)


class Cleanup(unittest.TestCase):
    def setUp(self):
        base = Path.home() / ".build.noindex"
        base.mkdir(exist_ok=True)
        tmp = tempfile.TemporaryDirectory(dir=base)
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.repo = self.root / "repo"
        self.repo.mkdir()
        self.env = dict(HOME=str(self.root), TMPDIR=str(self.root), PATH=os.environ["PATH"],
                        GIT_CONFIG_NOSYSTEM="1", VOICELAYER_VERIFY_REPO_ROOT=str(self.repo),
                        VOICELAYER_VERIFY_CORPUS_ROOT=str(self.root / "synthetic"),
                        VOICELAYER_VERIFY_LIVE_WHISPER_PIDS_CMD="/usr/bin/true",
                        VOICELAYER_VERIFY_CHANGED_FILES_FILE="/dev/null",
                        VOICELAYER_VERIFY_CORPUS_RUNNER=str(self.root / "runner"))
        for args in [["init", "-q"], ["-c", "user.name=Fixture", "-c", "user.email=test@example.com",
                                     "commit", "-qm", "fixture", "--allow-empty"]]:
            subprocess.run(["git", *args], cwd=self.repo, env=self.env, check=True)
        (self.repo / ".git/info/exclude").write_text(".verified/\n")
        stub = self.root / "runner"
        stub.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{Path(__file__).resolve()}" runner\n')
        stub.chmod(0o700)

    def start(self, name):
        gate = self.root / name
        gate.mkdir()
        with (gate / "output").open("w") as output:
            proc = subprocess.Popen(["bash", SCRIPT, "--force", "--corpus", "1"],
                                    env=dict(self.env, GATE=str(gate)), stdout=output, stderr=output)
        self.addCleanup(proc.wait, timeout=10)
        self.addCleanup((gate / "exit").touch)
        await_file(gate / "ready")
        return proc, Path((gate / "work").read_text())

    def finish(self, proc, name):
        (self.root / name / "exit").touch()
        self.assertEqual(proc.wait(timeout=10), 7)

    def test_writer(self):
        proc, work = self.start("writer")
        self.finish(proc, "writer")
        gate = self.root / "writer"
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
        self.assertEqual([p.read_text() for p in logs], ["synthetic"])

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
