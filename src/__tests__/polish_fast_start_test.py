"""Standard library only. The saved file by itself: what is written, what is refused, what is left behind."""
import hashlib
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import polish_fast_start as fast

WHO = {"format": 1, "mlx": "1", "files": [["model", 5, 6]]}
CHUNKS = [b"\x01\x02" * 50, b"\x03\x04" * 50]


class SavedFile(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory(dir=os.environ.get("VOICELAYER_STATE_DIR"))
        self.addCleanup(self.folder.cleanup)
        self.path = os.path.join(self.folder.name, fast.NAME)

    def write(self, head=WHO, chunks=CHUNKS):
        fast.write(self.path, head, iter(chunks))

    def names(self):
        return sorted(os.listdir(self.folder.name))

    def test_round_trip_and_rights(self):
        previous = os.umask(0)
        self.addCleanup(os.umask, previous)
        self.write()
        head, body = fast.read(self.path)
        self.assertEqual((head, bytes(body)), (WHO, b"".join(CHUNKS)))
        self.assertEqual(stat.S_IMODE(os.stat(self.path).st_mode), 0o600)
        self.assertEqual(self.names(), [fast.NAME])

    def test_any_damage_is_refused_before_anything_is_parsed(self):
        self.write()
        good = Path(self.path).read_bytes()
        flip = lambda at: good[:at] + bytes([good[at] ^ 1]) + good[at + 1:]
        cases = {"empty": b"", "tiny": b"x", "garbage": b"garbage" * 500, "cut": good[:-1], "half": good[:len(good) // 2],
                 "longer": good + b"\0", "first byte": flip(0), "head": flip(12), "middle": flip(len(good) - 100), "seal": flip(len(good) - 1)}
        with patch.object(fast.json, "loads", side_effect=AssertionError("parsed")):
            for name, data in cases.items():
                with self.subTest(name):
                    Path(self.path).write_bytes(data)
                    self.assertRaisesRegex(ValueError, "damaged", fast.read, self.path)

    def test_foreign_files_are_refused(self):
        self.write()
        self.assertRaises(FileNotFoundError, fast.read, self.path + "x")
        os.symlink(self.path, self.path + ".link")
        self.assertRaises(OSError, fast.read, self.path + ".link")
        for mode in (0o640, 0o604, 0o620):
            os.chmod(self.path, mode)
            self.assertRaisesRegex(ValueError, "not private", fast.read, self.path)
        os.chmod(self.path, 0o600)
        with patch.object(fast.os, "getuid", return_value=os.getuid() + 1):
            self.assertRaisesRegex(ValueError, "not private", fast.read, self.path)
        os.mkfifo(self.path + ".pipe", 0o600)
        self.assertRaisesRegex(ValueError, "not private", fast.read, self.path + ".pipe")

    def test_a_new_file_replaces_the_old_one_and_clears_leftovers(self):
        for name in ("999999", "888888"):
            Path(f"{self.path}.{name}").write_bytes(b"a writer that was killed")
        other = Path(self.folder.name, "recording-state.json")
        other.write_text("{}")
        self.write()
        self.write({**WHO, "mlx": "2"}, [b"zz"])
        head, body = fast.read(self.path)
        self.assertEqual((head["mlx"], bytes(body)), ("2", b"zz"))
        self.assertEqual(self.names(), [fast.NAME, other.name])

    def test_a_reader_never_sees_half_a_file(self):
        self.write()

        def slow():
            yield b"new"
            self.assertEqual(fast.read(self.path)[0], WHO)
            yield b"state"
        self.write({"format": 2}, slow())
        self.assertEqual(fast.read(self.path)[0], {"format": 2})

    def test_two_writers_leave_one_whole_file(self):
        def first():
            yield b"first"
            with patch.object(fast.os, "getpid", return_value=os.getpid() + 1):
                self.write({"format": 2}, [b"second"])
            yield b"first"
        try:
            self.write(WHO, first())
        except FileNotFoundError:
            pass
        self.assertEqual(bytes(fast.read(self.path)[1]), b"second")
        self.assertEqual(self.names(), [fast.NAME])

    def test_a_failed_write_leaves_the_old_file_and_nothing_else(self):
        self.write()

        def broken():
            yield b"half"
            raise OSError("full")
        self.assertRaises(OSError, self.write, WHO, broken())
        self.assertEqual(fast.read(self.path)[0], WHO)
        self.assertEqual(self.names(), [fast.NAME])

    def test_nothing_is_written_under_5_gib_free(self):
        for free, names in ((5 * 2**30 - 1, []), (5 * 2**30, [fast.NAME])):
            with patch.object(fast.shutil, "disk_usage", return_value=SimpleNamespace(free=free)):
                if names:
                    self.write()
                else:
                    self.assertRaisesRegex(fast.Refused, "5 GiB", self.write)
            self.assertEqual(self.names(), names)

    def test_switch_and_place(self):
        state = {"VOICELAYER_STATE_DIR": "/state"}
        for value in (None, "", "1", "true", "YES", " on "):
            env = state if value is None else {**state, "VOICELAYER_STT_POLISH_FAST_START": value}
            self.assertEqual(fast.place(env), "/state/" + fast.NAME)
        for value in ("0", "off", "no", "false", "of"):
            self.assertIsNone(fast.place({**state, "VOICELAYER_STT_POLISH_FAST_START": value}))
        self.assertEqual(fast.place({"HOME": "/home"}), "/home/.local/state/voicelayer/" + fast.NAME)
        # A test run that lost its own state folder must not reach the real one.
        self.assertIsNone(fast.place({"HOME": "/home", "VOICELAYER_TEST_ISOLATED": "1"}))

    def test_identity_follows_every_model_file(self):
        model = Path(self.folder.name, "model")
        model.mkdir()
        (model / "model.safetensors").write_bytes(b"weights")
        (model / "config.json").write_text("{}")
        one = fast.identity(str(model), "chip", ("0.31.3", "0.32.0"))
        self.assertEqual(json.loads(json.dumps(one)), one)
        self.assertEqual(fast.identity(str(model), "chip", ("0.31.3", "0.32.0")), one)
        changed = [fast.identity(str(model), "other chip", ("0.31.3", "0.32.0")), fast.identity(str(model), "chip", ("0.31.3", "0.31.2")),
                   fast.identity(str(model), "chip", ("0.31.2", "0.32.0"))]
        with patch.object(fast, "FORMAT", fast.FORMAT + 1):
            changed.append(fast.identity(str(model), "chip", ("0.31.3", "0.32.0")))
        with patch.object(fast.os, "uname", return_value=SimpleNamespace(release="next macOS")):
            changed.append(fast.identity(str(model), "chip", ("0.31.3", "0.32.0")))
        info = os.stat(model / "model.safetensors")
        (model / "model.safetensors").write_bytes(b"WEIGHTS")  # same size
        os.utime(model / "model.safetensors", ns=(info.st_atime_ns, info.st_mtime_ns + 1))
        changed.append(fast.identity(str(model), "chip", ("0.31.3", "0.32.0")))
        (model / "extra.json").write_text("{}")
        changed.append(fast.identity(str(model), "chip", ("0.31.3", "0.32.0")))
        for other in changed:
            self.assertNotEqual(other, one)


if __name__ == "__main__":
    unittest.main()
