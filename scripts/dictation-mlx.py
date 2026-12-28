"""Run the installed server with a parent watchdog and an OS-assigned port."""
import http.server
import importlib.metadata
import json
import os
from pathlib import Path
import runpy
import sys
import threading
import time

owner = int(sys.argv[1])
ready = Path(sys.argv[2])
sys.argv = sys.argv[3:]
if not getattr(sys.flags, "safe_path", False):
    sys.path[0] = str(Path(sys.argv[0]).resolve().parent)


def watch_parent():
    while os.getppid() == owner:
        time.sleep(0.25)
    os._exit(1)


threading.Thread(target=watch_parent, daemon=True).start()
activate = http.server.HTTPServer.server_activate


def publish_port(server):
    activate(server)
    temporary = ready.with_suffix(".pending")
    temporary.write_text(json.dumps(dict(
        port=server.server_port, pid=os.getpid(),
        version=importlib.metadata.version("mlx-lm"), mlx=importlib.metadata.version("mlx"),
    )))
    temporary.replace(ready)


http.server.HTTPServer.server_activate = publish_port
runpy.run_path(sys.argv[0], run_name="__main__")
