"""One offline synthetic check with the recognizer's Python. No model assets."""
from pathlib import Path
import sys
from types import SimpleNamespace
from unittest.mock import patch

import mlx.core as mx
from mlx_audio.stt.models.parakeet import parakeet as p, rnnt
from mlx_audio import version

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import parakeet_decode as bridge

mx.random.seed(236)
model = dict.__new__(p.ParakeetTDT)
p.Model.__init__(model, SimpleNamespace(sample_rate=16000, hop_length=160))
model.encoder_config = SimpleNamespace(subsampling_factor=8)
model.vocabulary = ["▁one", "two", "<pad>", "▁three"]
model.blank_id = 4
model.durations = [0, 1, 2, 4]
model.max_symbols = 4
model.decoder = rnnt.PredictNetwork(rnnt.PredictArgs(True, 4, rnnt.PredictNetworkArgs(8, 2)))
model.joint = rnnt.JointNetwork(rnnt.JointArgs(
    4, model.vocabulary, rnnt.JointNetworkArgs(8, "tanh", 8, 8), 4))
model._compiled_tdt_step = mx.compile(model._tdt_step)
mx.eval(model.parameters())
encodes = []


def encode(x):
    encodes.append(x.shape)
    return x, mx.array([x.shape[1] - i for i in range(x.shape[0])])


model.encoder = encode
old = model.decode
with patch.object(version, "__version__", "0.6.4"):
    bridge.apply_decode_bridge(model)
    assert model.decode == old
with patch.object(bridge, "SOURCE", "changed"):
    bridge.apply_decode_bridge(model)
    assert model.decode == old
bridge.apply_decode_bridge(model)
assert model.decode != old
mx.set_cache_limit(1234567)


def compare(x):
    expected = old(x)
    actual = model.decode(x)
    assert not getattr(model, "_decode_fallback", False)
    assert actual == expected, x.shape
    assert mx.set_cache_limit(1234567) == 1234567
    return [t for row in actual for s in row.sentences for t in s.tokens]


for length in range(1, 105):
    compare(mx.random.normal((length, 8)))
compare(mx.random.normal((3, 79, 8)))


def scripted(feature, last, h, c):
    assert feature.shape == (1, 1, 8) and last.shape == (1, 1)
    assert h.shape == c.shape == (2, 1, 8)
    row = feature[0, 0]
    # Two adjacent float32 values, then a special piece, blank, and state probe.
    token = mx.argmax(row[:5]).astype(mx.int32)
    correct = (h[0, 0, 0] == 2) & (c[0, 0, 0] == 4) & (last[0, 0] == 2)
    token = mx.where(row[6] == 1, mx.where(correct, 3, 0), token)
    return token, row[5].astype(mx.int32), h + 1, c + 2


model._compiled_tdt_step = mx.compile(scripted)
probe = mx.array([[1., 1.0000001192092896, 0, 0, 0, 1, 0, 0],
                  [0., 0, 1, 0, 0, 1, 0, 0],
                  [0., 0, 0, 0, 1, 1, 0, 0],
                  [0., 0, 0, 0, 0, 3, 1, 0]])
model.max_symbols = None
assert [t.id for t in compare(probe)] == [1, 3]
assert compare(probe[2:3]) == []
good = model._compiled_tdt_step


def stale(f, last, h, c):
    return good(f, last, mx.zeros_like(h), c)


expected = old(probe)
model._compiled_tdt_step = stale
assert model.decode(probe) != expected
model._compiled_tdt_step = good
model.max_symbols = 7
assert len(compare(mx.zeros((1, 8)))) == 7
strip = mx.tile(probe[:1], (180, 1))


def waits(fn):
    with patch.object(mx, "eval", wraps=mx.eval) as calls:
        result = fn(strip)
        return calls.call_count - 1, result


before, expected = waits(old)
after, actual = waits(model.decode)
assert actual == expected and not getattr(model, "_decode_fallback", False)
assert before == 180
for label, n in (("base", before), ("branch", after)):
    print(label, n, "waits for 180 steps", "FAIL" if n >= 18 else "PASS")
assert after < 18
calls = 0


def broken(*args):
    global calls
    calls += 1
    if calls == 19:
        raise RuntimeError("synthetic")
    return good(*args)


model._compiled_tdt_step = broken
encodes.clear()
assert model.decode(strip) == expected and model._decode_fallback
assert calls == 19 + 180 and len(encodes) == 1
assert mx.set_cache_limit(1234567) == 1234567
print("PASS 104 random lengths, batch, edge cases, stale state detected, guards, replay, cache")
