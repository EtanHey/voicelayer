"""Model-free stand-in for the Parakeet sidecar: the real worker protocol and
merges, a fake decoder that reads each window's absolute position from its
PCM (sample i holds (i // 160) & 0x7fff). argv: worker path, alignment
fixture, bridge path, decode delay ms, crash-flag path.
"""

import importlib.util
import os
from pathlib import Path
import sys
import time
import types
import zlib


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


worker_path, alignment_path, bridge_path, delay_ms, crash_flag = sys.argv[1:6]
alignment = load("rt_alignment", alignment_path)
load("rt_bridge", bridge_path).apply_alignment_bridge(alignment)
for name in ("mlx_audio", "mlx_audio.stt", "mlx_audio.stt.models", "mlx_audio.stt.models.nemo"):
    sys.modules[name] = types.ModuleType(name)
sys.modules["mlx_audio.stt.models.nemo"].alignment = alignment
worker = load("rt_worker", worker_path)
SR, TICK = 16000, 160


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
        import struct
        return Audio(struct.unpack("<%dh" % (len(pcm) // 2), pcm))


class MX:
    bfloat16 = "bfloat16"

    def array(self, x):
        return x

    def synchronize(self):
        pass

    def clear_cache(self):
        pass


WORDS = []
t, i = 0.5, 0
while t < 600:
    WORDS.append((f" w{i}", t, 0.3))
    t, i = t + 0.4, i + 1


class Model:
    def _log_mel_spectrogram(self, audio):
        return audio

    def decode(self, mel):
        if Path(crash_flag).exists():
            os._exit(9)
        time.sleep(int(delay_ms) / 1000)
        a = (mel.samples[0] & 0x7FFF) * TICK / SR
        b = a + len(mel.samples) / SR
        tokens = [alignment.AlignedToken(id=zlib.crc32(text.encode()), text=text, start=start - a, duration=duration)
                  for text, start, duration in WORDS if start >= a and start + duration <= b]
        return [types.SimpleNamespace(sentences=[types.SimpleNamespace(tokens=tokens)] if tokens else [])]

    def generate(self, audio, **_):
        r = self.decode(audio)[0]
        return alignment.sentences_to_result(alignment.tokens_to_sentences([t for s in r.sentences for t in s.tokens]))


sys.exit(worker.serve(Model(), MX(), NP(), sys.stdin, sys.stdout))
