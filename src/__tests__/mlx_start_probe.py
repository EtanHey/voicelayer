"""Run with the engine's Python, e.g. mlx_start_probe.py polish checked.

Use polish or voice, checked or unchecked. Requires the checked stack with
Torch installed to prove fallback. No weights, socket or audio.
"""
import contextlib
import importlib.metadata
import io
from pathlib import Path
import runpy
import sys
import time

src = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(src))
engine, mode = sys.argv[1:]
version = importlib.metadata.version
if mode == "unchecked":
    importlib.metadata.version = lambda name: "99" if name == "transformers" else version(name)

if engine == "polish":
    sys.argv = [str(src / "polish_copy_ahead.py"), str(Path(sys.executable).with_name("mlx_lm.server")), "--help"]
else:
    sys.argv = [str(src / "tts_daemon.py"), "--help"]
with contextlib.redirect_stdout(io.StringIO()):
    try:
        runpy.run_path(sys.argv[0], run_name="__main__")
    except SystemExit as exit:
        assert exit.code == 0
importlib.metadata.version = version
if engine == "voice":
    import uvicorn
    import tts_clone_runtime
    import fastapi
    from fastapi.middleware.cors import CORSMiddleware
    from mlx_audio.tts.utils import load
    from mlx_audio.tts.models import qwen3_tts


def snapshot(stage):
    loaded = sorted(name for name, module in sys.modules.items() if module is not None and "." not in name)
    print(stage, time.monotonic_ns(), *loaded, flush=True)
    assert ("torch" in loaded) == (mode != "checked"), stage
    if mode == "checked":
        assert "sklearn" not in loaded


snapshot("ready")
if engine == "voice":
    from mlx_audio.tts.generate import generate_audio
from tokenizers import Tokenizer, models
from transformers import PreTrainedTokenizerFast

tokenizer = PreTrainedTokenizerFast(tokenizer_object=Tokenizer(models.WordLevel({"hello": 0})))
assert tokenizer.decode(tokenizer.encode("hello")) == "hello"
snapshot("first")
