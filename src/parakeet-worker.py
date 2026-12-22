"""Private stdio sidecar, owned exclusively by the VoiceBar-owned MCP daemon.

No listener, launch agent, downloads, prompt or audio rewriting. stdout is JSONL;
model diagnostics go to stderr. Importing this file does not import MLX/load a model.
"""
import argparse
import contextlib
import copy
import hashlib
import json
import math
import os
from pathlib import Path
import re
import sys
import threading
import time
import wave


class ReturnedDecodeError(ValueError):
    """A provider returned bytes, but they cannot qualify as complete output."""
    def __init__(self, status, attempt):
        super().__init__("Incomplete source coverage or response")
        self.status = status
        self.attempt = attempt


def watch_parent(pid):
    while os.getppid() == pid:
        time.sleep(0.5)
    os._exit(0)  # Never outlive the exact parent that supplied our private pipes.


def read_pcm(path):
    with wave.open(str(path), "rb") as wav:
        if (wav.getnchannels(), wav.getsampwidth(), wav.getframerate(), wav.getcomptype()) != (1, 2, 16000, "NONE"):
            raise ValueError("Expected complete mono 16kHz PCM16 WAV")
        frames = wav.getnframes()
        pcm = wav.readframes(frames)
        if frames <= 0 or len(pcm) != frames * 2:
            raise ValueError("Incomplete WAV")
    return pcm, frames


SAMPLE_RATE = 16000
CHUNK_SECONDS = 30.0
OVERLAP_SECONDS = 2.0
# A final window this short is never decoded alone. Measured on real takes
# (c8 T1): 3-4 s final windows returned zero tokens where the whole-take decode
# heard 9-12, and the merge kept the earlier chunk, silently losing the last words.
MIN_FINAL_CHUNK_SECONDS = 12.5


def chunk_plan(frames, rate=SAMPLE_RATE):
    """Sample windows for one decode: mlx-audio's 30 s / 2 s boundaries, except
    that a final remainder under MIN_FINAL_CHUNK_SECONDS extends the previous
    window to the end of the input (at most 40.5 s) instead of standing alone.
    Every frame stays covered, every overlap stays 2 s; no audio is dropped."""
    size, overlap = int(CHUNK_SECONDS * rate), int(OVERLAP_SECONDS * rate)
    if frames <= size:
        return [(0, frames)]
    windows = []
    for start in range(0, frames, size - overlap):
        end = min(start + size, frames)
        windows.append((start, end))
        if end == frames:
            break
    if len(windows) > 1 and windows[-1][1] - windows[-1][0] < int(MIN_FINAL_CHUNK_SECONDS * rate):
        windows.pop()
        windows[-1] = (windows[-1][0], frames)
    return windows


def decode_window(model, audio, start):
    """One plan window, its tokens shifted to the take's timeline. The single
    decode step shared by the whole-file loop and early (prefetched) windows."""
    result = model.decode(model._log_mel_spectrogram(audio))[0]
    offset = start / SAMPLE_RATE
    window = []
    for sentence in result.sentences:
        for token in sentence.tokens:
            token.start += offset
            token.end = token.start + token.duration
            window.append(token)
    return window


def generate_planned(model, mx, audio, frames, chunk_callback, alignment=None, reuse=None):
    """The non-streaming chunk loop of mlx-audio 0.6.3 Model.generate, run over
    chunk_plan windows. Same dtype, mel, decode, offset and (bridged) merges.
    `reuse(start, end)` may hand back an identical window decoded earlier."""
    if alignment is None:
        from mlx_audio.stt.models.nemo import alignment
    if audio.dtype != mx.bfloat16:
        audio = audio.astype(mx.bfloat16)
    tokens = []
    for start, end in chunk_plan(frames):
        chunk_callback(end, frames)
        window = reuse(start, end) if reuse is not None else None
        if window is None:
            window = decode_window(model, audio[start:end], start)
        if not tokens:
            tokens = window
            continue
        try:
            tokens = alignment.merge_longest_contiguous(tokens, window, overlap_duration=OVERLAP_SECONDS)
        except RuntimeError:
            tokens = alignment.merge_longest_common_subsequence(tokens, window, overlap_duration=OVERLAP_SECONDS)
    result = alignment.sentences_to_result(alignment.tokens_to_sentences(tokens))
    mx.clear_cache()
    return result


# p1 capture decode (off unless the daemon sends prefetches). Windows of one
# dictation take decoded while it is still being recorded. An entry is reused
# only by that take's final decode, only for the identical plan window, and only
# when the final input's bytes in that window hash the same: anything else is
# decoded afresh, so a reused window cannot differ from the whole-file decode.
PREFETCH_MAX_WINDOWS = 32
PREFETCH_SESSION = re.compile(r"^[A-Za-z0-9-]{1,64}$")


class WindowCache:
    def __init__(self):
        self.session = None
        self.entries = {}

    def reset(self, session=None):
        self.session, self.entries = session, {}

    def store(self, session, key, tokens):
        if session != self.session:
            self.reset(session)  # One take at a time: a new take drops the last.
        if key not in self.entries and len(self.entries) >= PREFETCH_MAX_WINDOWS:
            raise ValueError("Prefetch window limit")
        self.entries[key] = tokens

    def discard(self, session):
        if session != self.session:
            return False
        self.reset()
        return True

    def consume(self, session):
        """A take's final decode uses its windows once; another take's stay."""
        if session != self.session:
            return {}
        entries = self.entries
        self.reset()
        return entries


def prefetch_session(value):
    if type(value) is not str or not PREFETCH_SESSION.match(value):
        raise ValueError("Invalid prefetch session")
    return value


def prefetch(model, mx, np, path, start, cache, session):
    """Decode one full 30 s window of the plan grid from its own WAV."""
    size, step = int(CHUNK_SECONDS * SAMPLE_RATE), int((CHUNK_SECONDS - OVERLAP_SECONDS) * SAMPLE_RATE)
    if type(start) is not int or start < 0 or start % step:
        raise ValueError("Prefetch window off the plan grid")
    pcm, frames = read_pcm(path)
    if frames != size:
        raise ValueError("Prefetch window is not a full plan window")
    audio = mx.array(np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0)
    if audio.dtype != mx.bfloat16:
        audio = audio.astype(mx.bfloat16)
    began = time.monotonic()
    tokens = decode_window(model, audio, start)
    mx.synchronize()
    inference_s = time.monotonic() - began
    cache.store(session, (start, start + size, hashlib.sha256(pcm).hexdigest()), tokens)
    mx.clear_cache()
    return {"window": [start, start + size], "tokens": len(tokens), "inference_s": inference_s}


def decode(model, mx, np, path, alignment=None, deadline=None, cache_entries=None):
    pcm, frames = read_pcm(path)
    audio = mx.array(np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0)
    progress = []
    reused = []

    def check_budget():
        if deadline is not None and time.monotonic() >= deadline:
            raise TimeoutError("File transcription exceeded its budget")

    def chunk(end, total):
        check_budget()
        if total != frames or not 0 < end <= frames:
            raise ValueError("Invalid source coverage")
        progress.append(end)

    mx.synchronize()
    check_budget()
    start = time.monotonic()
    if frames <= int(CHUNK_SECONDS * SAMPLE_RATE):
        result = model.generate(audio, chunk_duration=CHUNK_SECONDS, overlap_duration=OVERLAP_SECONDS,
                                stream=False, verbose=False, chunk_callback=chunk)
    else:
        reuse = None
        if cache_entries is not None:
            def reuse(start, end):
                hit = cache_entries.get((start, end, hashlib.sha256(pcm[start * 2:end * 2]).hexdigest()))
                if hit is None:
                    return None
                reused.append((start, end))
                return copy.deepcopy(hit)
        result = generate_planned(model, mx, audio, frames, chunk, alignment, reuse)
    mx.synchronize()
    check_budget()
    # Callback is before decode; only a returned final result makes it complete.
    covered = progress[-1] if progress else (frames if frames <= 30 * 16000 else 0)
    ends = []
    raw_times = []
    times_valid = True
    for sentence in getattr(result, "sentences", []):
        for token in getattr(sentence, "tokens", []):
            start_time = getattr(token, "start", None)
            end = getattr(token, "end", None)
            valid = (isinstance(start_time, (float, int)) and isinstance(end, (float, int))
                     and math.isfinite(start_time) and math.isfinite(end)
                     and 0 <= start_time <= end <= frames / 16000)
            times_valid = times_valid and valid
            def raw_time(value):
                if value is None or isinstance(value, (str, bool)):
                    return value
                if isinstance(value, (float, int)):
                    return value if math.isfinite(value) else repr(value)
                return {"unrepresentable_type": type(value).__name__}
            timing = {"start": raw_time(start_time), "end": raw_time(end)}
            if isinstance(getattr(token, "text", None), str):
                timing["text"] = token.text
            raw_times.append(timing)
            if isinstance(end, (float, int)) and math.isfinite(end):
                ends.append(float(end))
    text = getattr(result, "text", None)
    complete = covered == frames and isinstance(text, str)
    value = {"text": text if isinstance(text, str) else None, "complete": complete, "input_frames": frames,
            "covered_frames": covered, "sample_rate": 16000,
            "last_token_end_s": max(ends) if ends else None,
            "inference_s": time.monotonic() - start,
            "language": None, "raw_token_times": raw_times,
            "attemptEvidence": {"status": ("RETURNED" if text.strip() else "EMPTY_RESPONSE") if complete else "PARTIAL",
                                "inputPath": str(path), "decodeCoverage": "FULL_INPUT" if covered == frames else "PARTIAL", "tail": "UNKNOWN", "timesValid": times_valid}}
    if cache_entries is not None:
        value["prefetch"] = {"reused_windows": len(reused),
                             "planned_windows": len(chunk_plan(frames)) if frames > int(CHUNK_SECONDS * SAMPLE_RATE) else 1}
    if not complete:
        # Retain the actual returned hypothesis/times before rejecting it. A
        # coverage failure must not erase data that already crossed the model.
        raise ReturnedDecodeError("PARTIAL" if isinstance(text, str) else "INVALID", value)
    return value


def serve(model, mx, np, source, output):
    cache = WindowCache()
    for line in source:
        request_id = None
        fatal = False
        try:
            if len(line) > 65536:
                raise ValueError("Oversized command")
            request = json.loads(line)
            request_id = request["id"]
            if type(request_id) is not int or request_id <= 0:
                raise ValueError("Invalid request id")
            op = request["op"]
            if op == "health":
                value = {"ready": True, "protocol": 1, "pid": os.getpid()}
            elif op == "transcribe":
                budget_ms = request.get("budget_ms")
                if budget_ms is not None and (type(budget_ms) is not int or not 0 < budget_ms <= 8000):
                    raise ValueError("Invalid file transcription budget")
                deadline = None if budget_ms is None else time.monotonic() + budget_ms / 1000
                entries = None
                if "prefetch_session" in request:
                    entries = cache.consume(prefetch_session(request["prefetch_session"]))
                with contextlib.redirect_stdout(sys.stderr):
                    value = decode(model, mx, np, Path(request["audio_path"]).resolve(strict=True), deadline=deadline,
                                   cache_entries=entries)
            elif op == "prefetch":
                session = prefetch_session(request.get("session"))
                with contextlib.redirect_stdout(sys.stderr):
                    value = prefetch(model, mx, np, Path(request["audio_path"]).resolve(strict=True),
                                     request.get("start_frame"), cache, session)
            elif op == "discard":
                value = {"discarded": cache.discard(prefetch_session(request.get("session")))}
            elif op == "shutdown":
                output.write(json.dumps({"id": request_id, "ok": True}) + "\n")
                output.flush()
                return 0
            else:
                raise ValueError("Unknown command")
            response = {"id": request_id, "ok": True, **value}
        except BaseException as error:
            fatal = isinstance(error, (MemoryError, KeyboardInterrupt, SystemExit))
            # No private audio/transcript/exception message is echoed into logs.
            response = {"id": request_id, "ok": False, "code": type(error).__name__, "fatal": fatal}
            if isinstance(error, ReturnedDecodeError):
                response.update({"status": error.status, "attempt": error.attempt})
        output.write(json.dumps(response, allow_nan=False) + "\n")
        output.flush()
        if fatal:
            return 1
    return 0  # EOF means parent closed the private channel.


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--parent-pid", required=True, type=int)
    args = parser.parse_args()
    if os.getppid() != args.parent_pid:
        return 1
    threading.Thread(target=watch_parent, args=(args.parent_pid,), daemon=True).start()
    model_path = Path(args.model).resolve(strict=True)
    # Local assets only: never treat a missing path as a Hub repo/download request.
    for name in ("config.json", "model.safetensors", "tokenizer.model"):
        if not (model_path / name).is_file():
            raise ValueError("Missing local model assets")
    with contextlib.redirect_stdout(sys.stderr):
        import mlx.core as mx
        import numpy as np
        from parakeet_merge_bridge import apply_parakeet_bridge
        apply_parakeet_bridge()
        from mlx_audio.stt.utils import load_model
        model = load_model(str(model_path))
        if getattr(getattr(model, "preprocessor_config", None), "sample_rate", None) != 16000:
            raise ValueError("Expected the 16kHz Parakeet model")
        mx.synchronize()
    return serve(model, mx, np, sys.stdin, sys.stdout)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:
        print("Parakeet startup failed: " + type(error).__name__, file=sys.stderr)
        sys.exit(1)
