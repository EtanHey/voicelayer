"""No MLX, ports or sleeps. The next generation waits on a single forward."""
import importlib.util
import socket
import sys
from pathlib import Path
from threading import Event, Thread
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location("launcher", sys.argv[1] if len(sys.argv)>1 else Path(__file__).parents[1]/"polish_copy_ahead.py")
launcher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launcher)
started, release = Event(), Event()
client, server = socket.socketpair()
steps = []
owner = SimpleNamespace(prompt_cache=SimpleNamespace(insert_cache=lambda *a: steps.append("published")),
                        model_provider=SimpleNamespace())
request = SimpleNamespace(_pause_socket=server)

def run():
    def single(worker, item):
        for n in range(20):
            launcher.check_connection()
            started.set()
            assert release.wait(2)
            steps.append(n)
        worker.prompt_cache.insert_cache()
    try:
        def serve(worker, item):
            launcher.serve_single(single, worker, item, lambda: None)
        launcher.pause_request(serve, owner, (None, request, None))
    except launcher.Disconnected:
        pass
    steps.append("next")

if not hasattr(launcher, "pause_request"):
    # Stock nonstreaming generation has no disconnect observation.
    launcher.pause_request = lambda fn, worker, item: fn(worker,item)
    launcher.check_connection = lambda: None
thread = Thread(target=run)
thread.start()
assert started.wait(2)
client.close()
release.set()
thread.join(2)
server.close()
print("steps and queue:", steps)
assert steps == [0, "next"], steps
