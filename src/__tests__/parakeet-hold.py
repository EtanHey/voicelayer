"""Exercise the actual worker loop with a pipe and a stand-in Metal device."""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import time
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
