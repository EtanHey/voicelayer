"""Shared model-free Parakeet fakes for the early-window study tests.

The PCM carries its own clock: sample i holds (i // 160) & 0x7fff, so the fake
decoder learns a window's absolute position from its bytes alone, as a window
file carries no offset. `load_worker` returns the real worker with the real
mlx-audio 0.6.3 merges and the V34b bridge; nothing imports MLX.
"""

import importlib.util
import os
from pathlib import Path
import struct
import sys
import time
import types
import zlib

SR, TICK = 16000, 160
HERE = Path(__file__).parent


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def load_worker():
    alignment = _load("tick_alignment", HERE / "fixtures/mlx-audio-0.6.3/alignment.py")
    _load("tick_bridge", HERE.parent / "parakeet_merge_bridge.py").apply_alignment_bridge(alignment)
    for name in ("mlx_audio", "mlx_audio.stt", "mlx_audio.stt.models", "mlx_audio.stt.models.nemo"):
        sys.modules[name] = types.ModuleType(name)
    sys.modules["mlx_audio.stt.models.nemo"].alignment = alignment
    return _load("tick_worker", HERE.parent / "parakeet-worker.py"), alignment


class Audio:
    dtype = "bfloat16"

    def __init__(self, samples):
        self.samples = samples

    def __getitem__(self, s):
        return Audio(self.samples[s])

    def __truediv__(self, x):
        return self

    def astype(self, x):
        return self


class NP:
    float32 = "float32"

    def frombuffer(self, pcm, dtype):
        return Audio(struct.unpack("<%dh" % (len(pcm) // 2), pcm))


class MX:
    bfloat16 = "bfloat16"

    def array(self, x):
        return x

    def synchronize(self):
        pass

    def clear_cache(self):
        pass


def words_until(seconds):
    out, t, i = [], 0.5, 0
    while t + 0.3 <= seconds:
        out.append((f" w{i}", t, 0.3))
        t, i = t + 0.4, i + 1
    return out


def pcm_for(frames):
    return struct.pack("<%dh" % frames, *[(i // TICK) & 0x7FFF for i in range(frames)])


class TickModel:
    """Hears whole words inside the window its bytes say it is."""

    def __init__(self, alignment, words, delay_ms=0, crash_flag=None):
        self.alignment, self.words, self.delay, self.crash_flag = alignment, words, delay_ms / 1000, crash_flag
        self.decodes = []

    def _log_mel_spectrogram(self, audio):
        return audio

    def decode(self, mel):
        if self.crash_flag and Path(self.crash_flag).exists():
            os._exit(9)
        time.sleep(self.delay)
        a = (mel.samples[0] & 0x7FFF) * TICK / SR
        b = a + len(mel.samples) / SR
        self.decodes.append((round(a * SR), round(b * SR)))
        tokens = [self.alignment.AlignedToken(id=zlib.crc32(text.encode()), text=text, start=start - a, duration=duration)
                  for text, start, duration in self.words if start >= a and start + duration <= b]
        return [types.SimpleNamespace(sentences=[types.SimpleNamespace(tokens=tokens)] if tokens else [])]

    def generate(self, audio, chunk_callback=None, **_):
        r = self.decode(audio)[0]
        return self.alignment.sentences_to_result(self.alignment.tokens_to_sentences(
            [t for s in r.sentences for t in s.tokens]))
