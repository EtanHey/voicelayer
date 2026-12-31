"""Synthetic PCM only. Compare the complete worker reply, including bridged merges."""
import importlib.util
import io
import json
from pathlib import Path
import random
import sys
import types
import zlib

root = Path(__file__).parent


def load(path):
    spec = importlib.util.spec_from_file_location(path.stem, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


w = load(Path(sys.argv[1]) if len(sys.argv) > 1 else root.parent / "parakeet-worker.py")
a = load(root / "fixtures/mlx-audio-0.6.3/alignment.py")
load(root.parent / "parakeet_merge_bridge.py").apply_alignment_bridge(a)
for name in ("mlx_audio", "mlx_audio.stt", "mlx_audio.stt.models", "mlx_audio.stt.models.nemo"):
    sys.modules[name] = types.ModuleType(name)
sys.modules[name].alignment = a


class Audio:
    dtype = "bfloat16"

    def __init__(self, pcm, dtype=None):
        self.pcm = memoryview(pcm)

    def __getitem__(self, s):
        return Audio(self.pcm[s.start * 2:s.stop * 2])

    def astype(self, _):
        return self

    def __truediv__(self, _):
        return self


class Model:
    calls = 0

    def _log_mel_spectrogram(self, audio):
        return audio

    def decode(self, audio):
        self.calls += 1
        checksum = zlib.crc32(audio.pcm)
        tokens = [a.AlignedToken(checksum, f" {checksum}", 0.1, 0.01)]
        return [a.sentences_to_result(a.tokens_to_sentences(tokens))]

    def generate(self, audio, **kwargs):
        return self.decode(audio)[0]


model = Model()
mx = types.SimpleNamespace(bfloat16="bfloat16", array=lambda x: x, clear_cache=lambda: None, synchronize=lambda: None)
np = types.SimpleNamespace(float32="float32", frombuffer=Audio)
randomizer = random.Random(239)
samples = memoryview(randomizer.randbytes(600 * 32000))
w.read_pcm = lambda path: (current, len(current) // 2)
w.memory_counts = lambda: None
w.memory_cost = lambda *_: {}
size, step = 960000, 896000
current = samples[:size]


def protocol(ops):
    out = io.StringIO()

    def source():
        global current
        for i, (op, current, first) in enumerate(ops, 1):
            yield json.dumps(dict(id=i, op=op, audio_path=__file__, first=first))

    w.serve(model, mx, np, source(), out)
    return [json.loads(line) for line in out.getvalue().splitlines()]


early = ("ahead", current, True)
full = ("transcribe", samples[:45 * 32000], False)
reply, first, second = protocol([early, full, full])
assert reply.get("ok") and set(reply) == {"id", "ok", "inference_s"}, reply
assert first["windows_used"] == 1 and not second.get("windows_used")
for op in [("ahead", samples[step:step + size], True), ("ahead", samples[:4], False), ("forget", None, False)]:
    assert not protocol([early, op, full])[-1].get("windows_used")

lengths = [int(t * 16000) + delta for t in [30, 40.5, 42.5, 58, 68.5, 70.5] for delta in [-1, 0, 1]]
lengths.extend(randomizer.randint(1, 600 * 16000) for _ in range(200))
before = after = 0


def answer(store=None):
    model.calls = 0
    result = w.decode(model, mx, np, __file__, windows=store)
    for key in ["inference_s", "windows_used", "windows_missed"]:
        result.pop(key, None)
    return result, model.calls


for frames in lengths:
    current = samples[:frames * 2]
    expected, calls = answer()
    before += calls
    store = {}
    for start in range(0, frames * 2 - 1296000, step):
        current = samples[start:start + size]
        w.ahead(model, mx, np, __file__, store)
    current = samples[:frames * 2]
    actual, remaining = answer(store)
    assert actual == expected and remaining == calls - len(store), frames
    assert answer(store) == (actual, remaining), frames
    after += remaining
assert after < before
print(f"{len(lengths)} lengths twice, release calls {before} -> {after}")

store = {}
for start in [0, step]:
    current = samples[start:start + size]
    w.ahead(model, mx, np, __file__, store)
current = bytearray(samples[:90 * 32000])
current[step + 200000] ^= 1
expected, calls = answer()
assert answer(store) == (expected, calls - 1)
for index in range(w.WINDOW_LIMIT + 1):
    current = bytes([index]) * size
    w.ahead(model, mx, np, __file__, store)
assert len(store) == w.WINDOW_LIMIT and w.sample_key(bytes(size)) not in store
print("mutation missed, oldest evicted, next take/error/forget/answer cleared")
