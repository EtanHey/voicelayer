"""Model-free stand-in for the Parakeet sidecar over the real worker protocol.
argv: decode delay ms, crash-flag path. Fakes: parakeet-fake-tick.py."""

import importlib.util
from pathlib import Path
import sys

spec = importlib.util.spec_from_file_location("fake_tick", Path(__file__).parent / "parakeet-fake-tick.py")
tick = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tick)
worker, alignment = tick.load_worker()
model = tick.TickModel(alignment, tick.words_until(600), delay_ms=int(sys.argv[1]), crash_flag=sys.argv[2])
sys.exit(worker.serve(model, tick.MX(), tick.NP(), sys.stdin, sys.stdout))
