"""A reused preview is the only POST for a take. Probes are not takes."""
from pathlib import Path
import sys
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import polish_copy_ahead as ahead


class Generator:
    _is_distributed = False

    def _next_request(self, timeout=None):
        pass

    def _serve_single(self, item):
        pass

    def _generate(self):
        preview = SimpleNamespace(_pause_socket=object())
        for now, request, expected in [(1, preview, 601), (590, preview, 1190),
                                       (700, preview, 1300), (800, None, 1300)]:
            with patch("time.monotonic", return_value=now):
                self._serve_single((None, request, SimpleNamespace(max_tokens=80 if request else 1)))
                assert self._hold_until == expected, (self._hold_until, expected)


mx = SimpleNamespace(device_info=lambda: {"max_recommended_working_set_size": 8 << 30},
                     get_active_memory=lambda: 128 << 20, clear_cache=lambda: None,
                     set_wired_limit=lambda limit: None)
ahead.install_hold(Generator, mx)
Generator()._generate()
