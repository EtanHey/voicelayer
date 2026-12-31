"""Exercise the actual worker loop with a pipe and a stand-in Metal device."""
import contextlib
import importlib.metadata
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("worker", Path(__file__).parents[1] / "parakeet-worker.py")
w = importlib.util.module_from_spec(spec)
spec.loader.exec_module(w)


class Metal:
    def __init__(self):
        self.limits = []
        self.beats = 0

    def device_info(self):
        return {"max_recommended_working_set_size": 8 << 30}

    def get_active_memory(self):
        return 2 << 30

    def set_wired_limit(self, n):
        self.limits.append(n)
        return 17

    def array(self, x):
        return 1

    def eval(self, x):
        self.beats += 1


class HoldTest(unittest.TestCase):
    def setUp(self):
        self.mx = Metal()
        self.errors = io.StringIO()
        for p in (patch.dict(os.environ, VOICELAYER_STT_HOLD_MEMORY="1"),
                  patch("platform.mac_ver", return_value=("26.0", "", "")),
                  contextlib.redirect_stderr(self.errors)):
            p.__enter__()
            self.addCleanup(p.__exit__, None, None, None)

    def startup(self, version):
        key = "MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS"
        os.environ[key] = "800"
        self.mx.set_cache_limit = lambda limit: None
        self.mx.synchronize = lambda: None
        model = SimpleNamespace(preprocessor_config=SimpleNamespace(sample_rate=16000))
        modules = {
            "mlx": SimpleNamespace(core=self.mx), "mlx.core": self.mx,
            "numpy": SimpleNamespace(),
            "parakeet_merge_bridge": SimpleNamespace(apply_parakeet_bridge=lambda: None),
            "mlx_audio.stt.utils": SimpleNamespace(load_model=lambda path: model),
        }
        original = __import__
        intervals = []

        def observe(name, *args, **kwargs):
            if name == "mlx.core":
                intervals.append(os.environ.get(key, "0"))
            return original(name, *args, **kwargs)

        # The fake model has no config file for the local-import fast path.
        argv = ["worker", "--model", ".", "--parent-pid", str(os.getppid()), "--standard-imports"]
        with patch.dict(sys.modules, modules), patch.object(sys, "argv", argv), \
                patch.object(Path, "is_file", return_value=True), patch.object(w.threading, "Thread"), \
                patch.object(importlib.metadata, "version", return_value=version), \
                patch.object(w, "serve") as serve, patch("builtins.__import__", observe):
            w.main()
        return intervals, serve.call_args.args[-1]

    def test_native_refresh_only_until_expiry(self):
        self.mx.set_wired_limit = lambda n: self.mx.limits.append(n) or 0
        with patch.object(w.time, "monotonic", return_value=10) as clock:
            intervals, hold = self.startup("0.32.4")
            self.assertEqual(intervals, ["1500"])
            self.assertEqual(hold.timeout(), 600)
            clock.return_value = 609
            hold.tick()
            self.assertEqual(self.mx.beats, 0)
            self.assertEqual(self.mx.limits, [1 << 30])
            clock.return_value = 610
            hold.tick()
            self.assertIsNone(hold.timeout())
            self.assertEqual(self.mx.limits, [1 << 30, 0])
            hold.used()
            self.assertEqual(hold.timeout(), 600)
            hold.release()
            self.assertEqual(self.mx.limits, [1 << 30, 0] * 2)

    def test_fallback_clears_inherited_refresh(self):
        for version in ("0.31.2", "0.32.3", "unknown"):
            with self.subTest(version=version):
                intervals, hold = self.startup(version)
                self.assertEqual(intervals, ["0"])
                self.assertLessEqual(hold.timeout(), 0.5)
                before = self.mx.beats
                hold.tick()
                self.assertEqual(self.mx.beats, before + 1)
                hold.release()

    def test_off_before_import(self):
        os.environ["VOICELAYER_STT_HOLD_MEMORY"] = "0"
        self.assertEqual(self.startup("0.32.4"), (["0"], None))
        self.assertEqual(self.mx.limits, [])

    def test_metal_package_version(self):
        with patch.object(importlib.metadata, "version", return_value="0.32.10") as lookup:
            self.assertTrue(w.configure_refresh())
            lookup.assert_called_once_with("mlx-metal")
        with patch.object(importlib.metadata, "version", side_effect=importlib.metadata.PackageNotFoundError):
            self.assertFalse(w.configure_refresh())
            self.assertEqual(os.environ["MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS"], "0")

    def test_disabled(self):
        os.environ["VOICELAYER_STT_HOLD_MEMORY"] = "0"
        self.assertIsNone(w.start_hold(self.mx))
        self.assertEqual(self.mx.limits, [])
        self.assertEqual(self.errors.getvalue(), "")

    def test_old_system(self):
        with patch("platform.mac_ver", return_value=("14.7", "", "")):
            self.assertIsNone(w.start_hold(self.mx))
        self.assertEqual(self.mx.limits, [])
        self.assertEqual(len(self.errors.getvalue().splitlines()), 1)

    def test_retry_restore_on_quiet_pipe(self):
        hold = w.start_hold(self.mx)
        attempts = []
        now = hold.until + 1

        def restore(limit):
            self.assertEqual(limit, 17)
            attempts.append(w.time.monotonic())
            if len(attempts) <= 2:
                raise RuntimeError("restore failed")

        self.mx.set_wired_limit = restore
        read, write = os.pipe()
        with os.fdopen(read) as source, os.fdopen(write, "w"), \
                patch.object(w.time, "monotonic", return_value=now) as clock:
            def quiet(readers, writers, errors, timeout):
                if len(attempts) == 3:
                    self.assertIsNone(timeout)
                    raise EOFError
                self.assertIsNotNone(timeout, "restore pending but idle select would block forever")
                self.assertLessEqual(timeout, 0.5)
                if attempts:
                    self.assertGreater(timeout, 0)
                clock.return_value += timeout
                return [], [], []

            with patch.object(w.select, "select", quiet), self.assertRaises(EOFError):
                next(hold.lines(source))
        self.assertEqual(attempts, [now, now, now + 0.5])
        self.assertIsNone(hold.previous)

    def test_expiry_and_rearm(self):
        self.mx.get_active_memory = lambda: 100 << 20
        hold = w.start_hold(self.mx)
        self.assertEqual(self.mx.limits, [164 << 20])
        with patch.object(w.time, "monotonic", return_value=time.monotonic() + 601):
            hold.tick()
            self.assertIsNone(hold.timeout())
            self.assertEqual(self.mx.beats, 0)
            self.assertEqual(self.mx.limits[-1], 17)
            hold.used()
            self.assertEqual(self.mx.limits[-1], 164 << 20)
            self.assertGreater(hold.timeout(), 0)

    def test_failed_beat_disables_once(self):
        hold = w.start_hold(self.mx)
        self.mx.eval = lambda x: 1 / 0
        hold.tick()
        hold.used()
        self.assertIsNone(hold.timeout())
        self.assertEqual(self.mx.limits, [1 << 30, 17])
        self.assertEqual(len(self.errors.getvalue().splitlines()), 1)

    def test_failed_setup(self):
        self.mx.set_wired_limit = lambda n: 1 / 0
        self.assertIsNone(w.start_hold(self.mx))
        self.assertEqual(len(self.errors.getvalue().splitlines()), 1)

    def test_early_read_renews_hold_until_shutdown(self):
        hold = w.start_hold(self.mx)
        expiry = hold.until
        read, write = os.pipe()
        out = io.StringIO()
        with os.fdopen(read) as source, os.fdopen(write, "w"), patch.object(w, "ahead", return_value={}), \
                patch.object(w.time, "monotonic", return_value=expiry - 1):
            os.write(write, b'{"id":1,"op":"ahead","audio_path":"fixture"}\n{"id":2,"op":"shutdown"}\n')
            self.assertEqual(w.serve(object(), self.mx, None, source, out, hold), 0)
        self.assertEqual([row["ok"] for row in map(json.loads, out.getvalue().splitlines())], [True, True])
        self.assertEqual(hold.until, expiry - 1 + w.HOLD_SECONDS)
        self.assertEqual(self.mx.limits, [1 << 30, 17])

    def test_drain_buffered_commands_before_sleep(self):
        read, write = os.pipe()
        out = io.StringIO()
        with os.fdopen(read) as source, os.fdopen(write, "w"):
            os.write(write, b'{"id":1,"op":"health"}\n{"id":2,"op":"shutdown"}\n')
            self.assertEqual(w.serve(object(), self.mx, None, source, out, w.start_hold(self.mx)), 0)
        self.assertEqual([row["id"] for row in map(json.loads, out.getvalue().splitlines())], [1, 2])
        self.assertEqual(self.mx.beats, 0)

    def test_commands_arrive_mid_beat(self):
        read, write = os.pipe()
        out = io.StringIO()
        events = []

        def beat(x):
            events.append("beat")
            op = "transcribe" if len(events) == 1 else "shutdown"
            cmd = dict(id=len(events), op=op, audio_path=__file__)
            os.write(write, (json.dumps(cmd) + "\n").encode())

        def decode(*args, **kwargs):
            events.append("start")
            time.sleep(0.04)
            events.append("end")
            return {}

        self.mx.eval = beat
        with os.fdopen(read) as source, os.fdopen(write, "w"), patch.object(w, "decode", decode), \
                patch.object(w, "BEAT_SECONDS", 0.01):
            self.assertEqual(w.serve(object(), self.mx, None, source, out, w.start_hold(self.mx)), 0)
        self.assertEqual(events, ["beat", "start", "end", "beat"])
        self.assertEqual([row["ok"] for row in map(json.loads, out.getvalue().splitlines())], [True, True])
        self.assertEqual(self.mx.limits, [1 << 30, 17])


unittest.main()
