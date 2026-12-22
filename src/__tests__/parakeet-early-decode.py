"""Model-free: early window decodes (p1 capture decode) never change the final text.

The PCM carries its own clock: sample i holds (i // 160) & 0x7fff, so the fake
decoder learns a window's absolute position from its bytes alone, exactly as a
prefetched window file carries no offset. Merges are the real mlx-audio 0.6.3
functions with the V34b bridge. Every check compares a prefetched final decode
with today's whole-file decode of the same bytes.
"""

import importlib.util
import io
import json
from pathlib import Path
import struct
import sys
import types
import wave
import zlib

root = Path(__file__).parent
work = Path(sys.argv[1])


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


alignment = load("ed_alignment", root / "fixtures/mlx-audio-0.6.3/alignment.py")
load("ed_bridge", root.parent / "parakeet_merge_bridge.py").apply_alignment_bridge(alignment)
for name in ("mlx_audio", "mlx_audio.stt", "mlx_audio.stt.models", "mlx_audio.stt.models.nemo"):
    sys.modules[name] = types.ModuleType(name)
sys.modules["mlx_audio.stt.models.nemo"].alignment = alignment
worker = load("ed_worker", root.parent / "parakeet-worker.py")

SR = 16000
TICK = 160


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
        return Audio(list(struct.unpack("<%dh" % (len(pcm) // 2), pcm)))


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


class Model:
    """Hears whole words inside the window its bytes say it is."""

    def __init__(self, words):
        self.words, self.decodes = words, []

    def _log_mel_spectrogram(self, audio):
        return audio

    def decode(self, mel):
        first = mel.samples[0] & 0x7FFF
        a = first * TICK / SR
        b = a + len(mel.samples) / SR
        self.decodes.append((round(a * SR), round(b * SR)))
        tokens = [alignment.AlignedToken(id=zlib.crc32(text.encode()), text=text, start=start - a, duration=duration)
                  for text, start, duration in self.words if start >= a and start + duration <= b]
        return [types.SimpleNamespace(sentences=[types.SimpleNamespace(tokens=tokens)] if tokens else [])]

    def generate(self, audio, **_):
        raise AssertionError("takes here are all over 30 s")


def pcm_for(frames):
    return struct.pack("<%dh" % frames, *[(i // TICK) & 0x7FFF for i in range(frames)])


def wav(name, pcm):
    path = work / name
    with wave.open(str(path), "wb") as f:
        f.setnchannels(1)
        f.setsampwidth(2)
        f.setframerate(SR)
        f.writeframes(pcm)
    return path


SIZE, STEP = 30 * SR, 28 * SR


def serve(model, commands):
    out = io.StringIO()
    assert worker.serve(model, MX(), NP(), (json.dumps(c) for c in commands), out) == 0
    return [json.loads(line) for line in out.getvalue().splitlines()]


def stable_windows(captured_frames):
    """The capture-side rule: window k once captured audio reaches start + 40.5 s."""
    out, start = [], 0
    while start + int(40.5 * SR) <= captured_frames:
        out.append(start)
        start += STEP
    return out


def prefetch_commands(pcm, starts, session, first_id):
    cmds = []
    for n, start in enumerate(starts):
        path = wav(f"{session}-w{start}.wav", pcm[start * 2:(start + SIZE) * 2])
        cmds.append({"id": first_id + n, "op": "prefetch", "session": session, "audio_path": str(path), "start_frame": start})
    return cmds


def whole_file(pcm, name):
    path = wav(name, pcm)
    model = Model(WORDS)
    [reply] = serve(model, [{"id": 1, "op": "transcribe", "audio_path": str(path)}])
    assert reply["ok"], reply
    return reply, model


WORDS = words_until(200)
checks = 0

# 1. Release at the same length as the capture: every stable window is reused,
#    the final text and token times equal today's whole-file decode exactly, and
#    only the windows that were not prefetched are decoded at release.
for seconds in (45.0, 58.4, 69.0, 87.6, 120.3):
    frames = round(seconds * SR)
    pcm = pcm_for(frames)
    expected, _ = whole_file(pcm, f"whole-{frames}.wav")
    starts = stable_windows(frames)
    assert starts, seconds
    final = wav(f"final-{frames}.wav", pcm)
    model = Model(WORDS)
    replies = serve(model, prefetch_commands(pcm, starts, "take-a", 1) +
                    [{"id": 99, "op": "transcribe", "audio_path": str(final), "prefetch_session": "take-a"}])
    reply = replies[-1]
    assert all(r["ok"] for r in replies), replies
    assert reply["text"] == expected["text"] and reply["raw_token_times"] == expected["raw_token_times"], seconds
    plan = worker.chunk_plan(frames)
    assert reply["prefetch"] == {"reused_windows": len(starts), "planned_windows": len(plan)}, (seconds, reply["prefetch"])
    release_decodes = model.decodes[len(starts):]
    assert release_decodes == [w for w in plan if w[0] not in starts], (seconds, release_decodes)
    checks += 1

# 2. Physical-stop trim crossing a window: the capture saw 69.0 s, the final
#    input ends at 68.0 s, so the last prefetched window (28-58 s) would be
#    extended into 28-68 s. It must be decoded afresh, never reused.
pcm = pcm_for(round(69.0 * SR))
trimmed = pcm[:round(68.0 * SR) * 2]
expected, _ = whole_file(trimmed, "whole-trimmed.wav")
starts = stable_windows(round(69.0 * SR))
assert starts == [0, STEP], starts
assert worker.chunk_plan(round(68.0 * SR)) == [(0, SIZE), (STEP, round(68.0 * SR))]
model = Model(WORDS)
reply = serve(model, prefetch_commands(pcm, starts, "trim", 1) +
              [{"id": 9, "op": "transcribe", "audio_path": str(wav("final-trim.wav", trimmed)), "prefetch_session": "trim"}])[-1]
assert reply["text"] == expected["text"] and reply["raw_token_times"] == expected["raw_token_times"]
assert reply["prefetch"] == {"reused_windows": 1, "planned_windows": 2}, reply["prefetch"]
checks += 1

# 3. Bytes inside a prefetched window differ from the final input (a pause
#    gate or recovery rewrite): same geometry, different hash, decoded afresh.
frames = round(90.0 * SR)
pcm = pcm_for(frames)
altered = bytearray(pcm)
altered[(SIZE + 100) * 2] ^= 0x01  # inside window 1 only, past the 2 s overlap
altered = bytes(altered)
expected, _ = whole_file(altered, "whole-altered.wav")
model = Model(WORDS)
reply = serve(model, prefetch_commands(pcm, stable_windows(frames), "alt", 1) +
              [{"id": 9, "op": "transcribe", "audio_path": str(wav("final-alt.wav", altered)), "prefetch_session": "alt"}])[-1]
assert reply["text"] == expected["text"] and reply["prefetch"]["reused_windows"] == 1, reply["prefetch"]
checks += 1

# 4. Sessions: a new take's prefetch drops the old take's windows; a late
#    discard for the old take never drops the new one's; a final decode under
#    another session reuses nothing; a decode without a session ignores the
#    cache and leaves it in place for its take.
frames = round(70.0 * SR)
pcm = pcm_for(frames)
final = wav("final-sessions.wav", pcm)
model = Model(WORDS)
replies = serve(model, prefetch_commands(pcm, [0], "old", 1) + prefetch_commands(pcm, [0], "new", 2) + [
    {"id": 3, "op": "discard", "session": "old"},
    {"id": 4, "op": "transcribe", "audio_path": str(final)},
    {"id": 5, "op": "transcribe", "audio_path": str(final), "prefetch_session": "old"},
    {"id": 6, "op": "transcribe", "audio_path": str(final), "prefetch_session": "new"},
    {"id": 7, "op": "transcribe", "audio_path": str(final), "prefetch_session": "new"},
])
assert [r["ok"] for r in replies] == [True] * 7, replies
assert replies[2]["discarded"] is False
assert "prefetch" not in replies[3]
assert replies[4]["prefetch"]["reused_windows"] == 0
assert replies[5]["prefetch"]["reused_windows"] == 1
assert replies[6]["prefetch"]["reused_windows"] == 0, "a take's windows are consumed by its final decode"
assert len({r["text"] for r in replies[3:]}) == 1
checks += 1

# 5. Cancel: discard of the live take drops its windows.
replies = serve(Model(WORDS), prefetch_commands(pcm, [0], "gone", 1) + [
    {"id": 2, "op": "discard", "session": "gone"},
    {"id": 3, "op": "transcribe", "audio_path": str(final), "prefetch_session": "gone"},
])
assert replies[1]["discarded"] is True and replies[2]["prefetch"]["reused_windows"] == 0
checks += 1

# 6. Only full 30 s windows on the 28 s grid are accepted; bad sessions refused.
short = wav("short-window.wav", pcm[:(SIZE - 1) * 2])
grid = wav("grid-window.wav", pcm[:SIZE * 2])
replies = serve(Model(WORDS), [
    {"id": 1, "op": "prefetch", "session": "s", "audio_path": str(short), "start_frame": 0},
    {"id": 2, "op": "prefetch", "session": "s", "audio_path": str(grid), "start_frame": 16000},
    {"id": 3, "op": "prefetch", "session": "../x", "audio_path": str(grid), "start_frame": 0},
    {"id": 4, "op": "prefetch", "session": "s", "audio_path": str(grid), "start_frame": True},
    {"id": 5, "op": "health"},
])
assert [r["ok"] for r in replies] == [False, False, False, False, True], replies
assert all(not r.get("fatal") for r in replies)
checks += 1

# 7. Reused tokens are copies: one take's final decode cannot alter another's.
frames = round(60.0 * SR)
pcm = pcm_for(frames)
final = wav("final-copy.wav", pcm)
cache = worker.WindowCache()
model = Model(WORDS)
path = wav("copy-w0.wav", pcm[:SIZE * 2])
worker.prefetch(model, MX(), NP(), path, 0, cache, "c")
stored = [(t.text, t.start, t.end) for t in next(iter(cache.entries.values()))]
first = worker.decode(model, MX(), NP(), final, cache_entries=dict(cache.entries))
second = worker.decode(model, MX(), NP(), final, cache_entries=dict(cache.entries))
assert first["text"] == second["text"] and first["raw_token_times"] == second["raw_token_times"]
assert [(t.text, t.start, t.end) for t in next(iter(cache.entries.values()))] == stored
checks += 1

print(f"early decode: {checks} groups equal the whole-file decode")
