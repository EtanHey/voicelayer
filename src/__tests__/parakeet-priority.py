"""The recognizer's priority setting, read back from the scheduler on the main thread, where decodes run.
The setting changes the whole process, so each value needs its own. No MLX, no model."""
import importlib.util
from pathlib import Path
import sys

spec = importlib.util.spec_from_file_location("worker", Path(__file__).resolve().parent.parent / "parakeet-worker.py")
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)
print(worker.decode_priority({}), worker.decode_priority({"VOICELAYER_PARAKEET_PRIORITY": sys.argv[1]}), worker.decode_priority({}))
