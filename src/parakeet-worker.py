"""Private stdio sidecar, owned exclusively by the VoiceBar-owned MCP daemon.

No listener, launch agent, downloads, prompt or audio rewriting. stdout is JSONL;
model diagnostics go to stderr. Importing this file does not import MLX/load a model.
"""
import argparse
import contextlib
import ctypes
import json
import math
import os
from pathlib import Path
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


QOS_USER_INTERACTIVE = 0x21  # sys/qos.h
TASK_CATEGORY_POLICY, TASK_DEFAULT_APPLICATION = 1, 7  # mach/task_policy.h
THREAD_EXTENDED_INFO, BASE_PRIORITY_WORD, THREAD_EXTENDED_WORDS = 5, 10, 28  # mach/thread_info.h, 32-bit words


def decode_priority(env=os.environ):
    """This thread's base priority in the macOS scheduler, raised first when VOICELAYER_PARAKEET_PRIORITY asks.

    Off by default, where it is 31, like any other program's. MLX prepares a decode's GPU work on the calling
    thread, so the thread that serves requests is the one that waits for a core on a busy Mac. The class alone
    changes nothing: macOS lowers it to the default for a process without an application role, so both are
    asked for (46). It needs no root and ends with this process. MLX's own threads keep the default class,
    and the GPU has no priority to ask for. If macOS refuses, the priority stays as it was.
    """
    if sys.platform != "darwin":
        return None
    system = ctypes.CDLL(None)
    system.mach_thread_self.restype = ctypes.c_uint
    if env.get("VOICELAYER_PARAKEET_PRIORITY", "").strip().lower() in ("1", "true", "on", "yes"):
        role = ctypes.c_int(TASK_DEFAULT_APPLICATION)
        system.task_policy_set(ctypes.c_uint.in_dll(system, "mach_task_self_"), TASK_CATEGORY_POLICY, ctypes.byref(role), 1)
        system.pthread_set_qos_class_self_np(ctypes.c_uint(QOS_USER_INTERACTIVE), ctypes.c_int(0))
    info, size = (ctypes.c_int32 * THREAD_EXTENDED_WORDS)(), ctypes.c_uint(THREAD_EXTENDED_WORDS)
    refused = system.thread_info(ctypes.c_uint(system.mach_thread_self()), THREAD_EXTENDED_INFO, info, ctypes.byref(size))
    return None if refused else info[BASE_PRIORITY_WORD]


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


def generate_planned(model, mx, audio, frames, chunk_callback, alignment=None):
    """The non-streaming chunk loop of mlx-audio 0.6.3 Model.generate, run over
    chunk_plan windows. Same dtype, mel, decode, offset and (bridged) merges."""
    if alignment is None:
        from mlx_audio.stt.models.nemo import alignment
    if audio.dtype != mx.bfloat16:
        audio = audio.astype(mx.bfloat16)
    tokens = []
    for start, end in chunk_plan(frames):
        chunk_callback(end, frames)
        result = model.decode(model._log_mel_spectrogram(audio[start:end]))[0]
        offset = start / SAMPLE_RATE
        window = []
        for sentence in result.sentences:
            for token in sentence.tokens:
                token.start += offset
                token.end = token.start + token.duration
                window.append(token)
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


def decode(model, mx, np, path, alignment=None, deadline=None):
    pcm, frames = read_pcm(path)
    audio = mx.array(np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0)
    progress = []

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
        result = generate_planned(model, mx, audio, frames, chunk, alignment)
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
    if not complete:
        # Retain the actual returned hypothesis/times before rejecting it. A
        # coverage failure must not erase data that already crossed the model.
        raise ReturnedDecodeError("PARTIAL" if isinstance(text, str) else "INVALID", value)
    return value


def serve(model, mx, np, source, output, priority=None):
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
                value = {"ready": True, "protocol": 1, "pid": os.getpid(), "decode_priority": priority}
            elif op == "transcribe":
                budget_ms = request.get("budget_ms")
                if budget_ms is not None and (type(budget_ms) is not int or not 0 < budget_ms <= 8000):
                    raise ValueError("Invalid file transcription budget")
                deadline = None if budget_ms is None else time.monotonic() + budget_ms / 1000
                with contextlib.redirect_stdout(sys.stderr):
                    value = decode(model, mx, np, Path(request["audio_path"]).resolve(strict=True), deadline=deadline)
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
    priority = decode_priority()  # This thread loads the model and serves every decode.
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
        # Buffers freed by a decode go back to macOS. MLX otherwise keeps up to
        # 2.6 GiB of them after short takes.
        mx.set_cache_limit(0)
        model = load_model(str(model_path))
        if getattr(getattr(model, "preprocessor_config", None), "sample_rate", None) != 16000:
            raise ValueError("Expected the 16kHz Parakeet model")
        mx.synchronize()
    return serve(model, mx, np, sys.stdin, sys.stdout, priority)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:
        print("Parakeet startup failed: " + type(error).__name__, file=sys.stderr)
        sys.exit(1)
