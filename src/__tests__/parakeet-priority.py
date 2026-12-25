"""The recognizer's priority setting, read back from macOS. No MLX, no model."""
import importlib.util
from pathlib import Path
import threading

spec = importlib.util.spec_from_file_location("worker", Path(__file__).resolve().parent.parent / "parakeet-worker.py")
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


def on_new_thread(env):
    seen = []
    thread = threading.Thread(target=lambda: seen.append(worker.decode_priority(env)))
    thread.start()
    thread.join()
    return seen[0]


today = on_new_thread({})
assert today != "user-interactive", today
for value in ("", "0", "off", "maybe"):
    assert on_new_thread({"VOICELAYER_PARAKEET_PRIORITY": value}) == today, value
for value in ("1", " On "):
    assert on_new_thread({"VOICELAYER_PARAKEET_PRIORITY": value}) == "user-interactive", value
assert worker.decode_priority({"VOICELAYER_PARAKEET_PRIORITY": "1"}) == "user-interactive"
assert on_new_thread({}) == today, "a thread started by a raised one keeps its own class"
print("priority: off keeps", today + ", on is user-interactive")
