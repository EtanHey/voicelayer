"""Process setup for VoiceLayer's standalone MLX engines only."""
import sys
from importlib.metadata import PackageNotFoundError, version


def tokenizer_only(*, voice=False):
    # Transformers probes torch with find_spec. In these dedicated MLX processes
    # we only need tokenizers. Torch generation also brings in sklearn and scipy.
    checked = {"mlx": "0.31.2", "mlx-lm": "0.31.3", "transformers": "5.12.1"}
    if voice:
        checked["mlx-audio"] = "0.4.4"
    try:
        if all(version(name) == expected for name, expected in checked.items()):
            sys.modules.setdefault("torch", None)
    except PackageNotFoundError:
        pass
