"""The worker's own memory numbers, against memory that really is allocated here. No MLX, no model."""
import importlib.util
import json
from pathlib import Path
import sys

spec = importlib.util.spec_from_file_location("worker", Path(__file__).resolve().parent.parent / "parakeet-worker.py")
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)
start = worker.memory_counts()
block = bytearray(b"\x01" * (64 << 20))
grown = worker.memory_counts()
print(json.dumps({"start": start, "grown": grown, "bytes": len(block),
                  "cost": worker.memory_cost((3 << 20, 10 << 20, 1 << 20), (1 << 20, 510 << 20, 201 << 20)), "unknown": worker.memory_cost(None, start)}))
