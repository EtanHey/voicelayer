"""Unit regression checks for harness failure paths; never real row receipts."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location("harness", Path(__file__).with_name("run.py"))
harness = importlib.util.module_from_spec(spec)
spec.loader.exec_module(harness)


class HarnessTests(unittest.TestCase):
    def test_late_pressure_burst_gets_the_full_frame_handling_window(self):
        # A connected fixture produces the two burst markers just before 10 s.
        # Its third frame and handling arrive one second later, as in the preload.
        # Simulated time keeps the ordering independent of runner scheduling.
        elapsed = 0.0

        def advance(seconds):
            nonlocal elapsed
            elapsed += seconds

        def log(name="app"):
            if name == "daemon":
                return ("[ratchet] frame_bytes=5000\n" * 2 if elapsed >= 9.75 else "") + (
                    "[ratchet] sent=3\n" if elapsed >= 10.75 else "")
            return "role: ratchet-0, role: ratchet-1, role: ratchet-2," if elapsed >= 10.75 else ""

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ("v.sock", "m.sock"):
                (root / name).touch()
            cap = Mock()
            cap.budget.side_effect = lambda seconds: seconds
            cap.wait.side_effect = harness.wait
            run = SimpleNamespace(root=root, source=root, output=root / "row.build.log",
                                  app=Mock(), daemon=Mock(return_value=cap), log=log)
            listener = Mock()
            listener.accept.return_value = (Mock(), None)
            clock = SimpleNamespace(monotonic=lambda: elapsed, sleep=advance)
            # The existing pressure oracle has its own tests. This test drives
            # phase ordering only, with no network or product processes.
            with patch.object(harness, "time", clock), patch.object(harness.socket, "socket", return_value=listener), \
                    patch.object(harness, "connect"), patch.object(harness.threading, "Thread"), \
                    patch.object(harness.fcntl, "ioctl"), \
                    patch.object(harness, "pressure_evidence", return_value={"exercised": True}):
                self.assertEqual(harness.wire_row(run, "ndjson-partial-write"), 0)

    def test_recents_readiness_requires_the_owned_daemon_registered_for_commands(self):
        hello = "[VoiceBar] Client hello (fd: 8, role: mcp-daemon, pid: 42, acceptsCommands: true)"
        self.assertTrue(harness.command_client_registered(hello, 42))
        for log in ("Server listening", '{"type":"client_hello","accepts_commands":true}',
                    hello.replace("true", "false"), hello.replace("mcp-daemon", "observer"),
                    hello.replace("pid: 42", "pid: 142")):
            with self.subTest(log=log):
                self.assertFalse(harness.command_client_registered(log, 42))

    def test_archived_transport_log_preserves_dropped_command_diagnostics(self):
        run = harness.Run.__new__(harness.Run)
        dropped = "[VoiceBar] No command client registered; dropping command type=retry id=none bytes=12"
        with patch.object(run, "log", return_value=dropped + "\nprivate unrelated diagnostic"):
            self.assertEqual(run.transport_log(), dropped + "\n")

    def test_whisper_fixture_supports_stdout_and_requested_segment_json(self):
        fixture = Path(__file__).with_name("fixture-whisper.py")
        with tempfile.TemporaryDirectory() as directory:
            prefix = str(Path(directory) / "decode")
            for args in ([], ["-oj", "-of", prefix]):
                result = subprocess.run([sys.executable, str(fixture), *args],
                                        check=True, capture_output=True, text=True)
                self.assertEqual(result.stdout, "Recovered synthetic answer.\n")
            self.assertEqual(json.loads(Path(prefix + ".json").read_text()), {
                "transcription": [{"text": "Recovered synthetic answer.",
                                   "offsets": {"from": 0, "to": 1000}}]})

    def test_recents_row_pins_first_parent_and_counts_order_age_and_missing_rows(self):
        self.assertEqual(harness.ROWS["recents-newest-after-retranscribe"], ("2f2de18c^1", "2f2de18c"))
        expected = [{"path": "/synthetic/new.wav", "created_at": "2026-08-21T10:00:00.000Z"},
                    {"path": "/synthetic/old.wav", "created_at": "2026-08-20T10:00:00.000Z"}]
        self.assertEqual(harness.recents_violations(expected, expected), 0)
        for actual in (expected[::-1], expected[:1], [],
                       [dict(expected[0], created_at="2026-08-22T10:00:00.000Z"), expected[1]],
                       expected + [expected[0]]):
            with self.subTest(actual=actual):
                self.assertGreater(harness.recents_violations(actual, expected), 0)

    def test_failed_install_removes_real_registered_worktree_and_temp_root(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = Path(directory)
            repo, root = fixture / "repo", fixture / "vlr-failed"
            env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
            execute = subprocess.run
            def git(*args):
                return subprocess.check_output(["git", "-C", str(repo), *args], env=env)
            repo.mkdir()
            git("init", "--quiet")
            git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                "commit", "--allow-empty", "--quiet", "-m", "synthetic")
            before = git("worktree", "list", "--porcelain")
            def failing_install(argv, **kwargs):
                if argv[0] == "bun":
                    self.assertIn(str(root / "source"), git("worktree", "list", "--porcelain").decode())
                    raise subprocess.CalledProcessError(23, argv)
                return execute(argv, **kwargs)
            root.mkdir()
            try:
                with patch.object(harness, "REPO", repo), patch.object(harness.tempfile, "mkdtemp", return_value=str(root)), \
                        patch.object(harness.subprocess, "run", side_effect=failing_install):
                    with self.assertRaises(subprocess.CalledProcessError) as error:
                        harness.Run("HEAD", fixture / "setup.log")
                self.assertEqual(error.exception.returncode, 23)
                self.assertEqual(git("worktree", "list", "--porcelain"), before)
                self.assertFalse(root.exists())
            finally:
                if root.exists():
                    execute(["git", "-C", str(repo), "worktree", "remove", "--force", str(root / "source")], env=env)

    def test_delayed_split_event_and_late_duplicate_are_both_counted(self):
        wire = harness.Wire()
        event = json.dumps(dict(type="archive_metadata_updated", recording_path="/fixture/audio.wav")).encode() + b"\n"
        def producer():
            time.sleep(.6)  # Beyond the old fixed .5-second snapshot.
            wire.feed(event[:10])
            time.sleep(.02)
            wire.feed(event[10:])
            time.sleep(.05)
            wire.feed(event)
        thread = threading.Thread(target=producer)
        thread.start()
        try:
            # Leave ample scheduling margin after each feed, including the duplicate.
            frames, observed, quiet = wire.archive("/fixture/audio.wav", timeout=3, quiet=1.5)
            self.assertTrue(observed and quiet)
            self.assertEqual(sum(frame["type"] == "archive_metadata_updated" for frame in frames), 2)
        finally:
            thread.join(5)

    def test_missing_or_incomplete_event_fails_with_bounded_wait(self):
        wire = harness.Wire()
        wire.feed(b'{"type":"archive_metadata_updated"')
        frames, observed, quiet = wire.archive("/fixture/audio.wav", timeout=.05, quiet=.05)
        self.assertEqual(frames, [])
        self.assertFalse(observed or quiet)

    def test_pressure_requires_fragmentation_and_a_stalled_small_buffer(self):
        raw = b'{"payload":"' + b"x" * 12000 + b'"}\n'
        chunks = [raw[i:i + 4093] for i in range(0, len(raw), 4093)]
        evidence = harness.pressure_evidence(chunks, [len(raw)], 4096, .5, 4096)
        harness.require_pressure(evidence)
        self.assertGreaterEqual(evidence["split_frames"], 1)
        for parts, sizes, queued, stall, buffer in (([raw], [len(raw)], 4096, .5, 4096),
                (chunks, [], 4096, .5, 4096), (chunks, [len(raw)], 4095, .5, 4096),
                (chunks, [len(raw)], 4096, 0, 4096), (chunks, [len(raw)], 4096, .5, len(raw) * 2)):
            with self.subTest(queued=queued, stall=stall, buffer=buffer, sizes=sizes), \
                    self.assertRaisesRegex(RuntimeError, "pressure not exercised"):
                harness.require_pressure(harness.pressure_evidence(parts, sizes, queued, stall, buffer))


if __name__ == "__main__":
    unittest.main()
