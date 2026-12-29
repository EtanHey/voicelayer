"""Exercise startup through health in fresh interpreters with a tiny fake runtime."""
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


def child(worker, root):
    sys.path.insert(0, str(root))
    spec = importlib.util.spec_from_file_location("worker", worker)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.PARAKEET_CONFIG_SHA256 = hashlib.sha256(b"{}").hexdigest()
    sys.argv = [worker, "--model", str(root), "--parent-pid", str(os.getppid()), *sys.argv[4:]]
    sys.stdin = io.StringIO('{"op":"health","id":1}\n')
    assert module.main() == 0
    print(json.dumps(sorted(name for name in sys.modules if name.startswith(("mlx_audio", "unused", "partial", "downloads")))))


if sys.argv[1] == "child":
    child(*sys.argv[2:4])
    sys.exit()


def check(case):
    with tempfile.TemporaryDirectory(dir=sys.argv[2]) as folder:
        root = Path(folder)

        def write(path, body=""):
            target = root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(body)

        write("config.json", '{"quantized":true}' if case == "other" else "{}")
        write("model.safetensors")
        write("tokenizer.model")
        write("numpy.py")
        write("mlx/__init__.py")
        write("mlx/core.py", "def set_cache_limit(n): assert n == 0\ndef synchronize(): pass")
        write("mlx_audio/__init__.py")
        write("mlx_audio/version.py", f"__version__ = '{'0.6.4' if case == 'unknown' else '0.6.3'}'")
        write("mlx_audio/stt/__init__.py", "from .utils import load_model")
        write("huggingface_hub/__init__.py", "def __getattr__(name):\n import downloads\n return lambda: None")
        write("downloads.py")
        write("unused.py")
        write("partial.py")
        write("mlx_audio/stt/models/__init__.py", "import unused")
        write("mlx_audio/stt/models/parakeet.py", "from huggingface_hub import hf_hub_download")
        write("parakeet_merge_bridge.py", """
def apply_parakeet_bridge():
    from mlx_audio.stt.models import parakeet
    parakeet.bridged = True
""")
        write("mlx_audio/stt/utils.py", f"""
import sys
from types import SimpleNamespace
from huggingface_hub import snapshot_download
def load_model(path):
    from .models import parakeet
    assert parakeet.bridged
    if {case == 'error'} and 'unused' not in sys.modules:
        import partial
        open(path + '/attempted', 'w').close()
        raise RuntimeError()
    return SimpleNamespace(preprocessor_config=SimpleNamespace(sample_rate=16000))
""")
        output = subprocess.check_output([sys.executable, "-B", __file__, "child", sys.argv[1], folder],
                                         text=True, timeout=10)
        health, modules = map(json.loads, output.splitlines())
        print(case, modules, flush=True)
        assert health["ready"] and "mlx_audio.stt.models.parakeet" in modules
        assert ("unused" in modules) == ("downloads" in modules) == (case != "plain")
        assert "partial" not in modules and (root / "attempted").exists() == (case == "error")


check("plain")
check("unknown")
check("other")
check("error")
