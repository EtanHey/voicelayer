"""Private stdio sidecar, owned exclusively by the VoiceBar-owned MCP daemon.

No listener, launch agent, downloads, prompt or audio rewriting. stdout is JSONL;
model diagnostics go to stderr. Importing this file does not import MLX/load a model.
"""
import argparse
import contextlib
import copy
import ctypes
import hashlib
import importlib.metadata
import json
import math
import os
from pathlib import Path
import platform
import select
import struct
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


TASK_VM_INFO, TASK_VM_INFO_WORDS, WORDS_WITH_SWAPINS = 22, 93, 89  # mach/task_info.h, in 32-bit words
# Where each number sits in struct task_vm_info (packed to 4 bytes): (offset, struct format).
# Not the plain `compressed` at 120: the model lives in graphics memory, and that count stays high after the
# model is back and awake (measured: 2.4 GB "compressed" while 0 MB of the graphics memory was).
TASK_VM_INFO_FIELDS = {
    "page_size": (12, "<i"),
    "ledger_tag_graphics_footprint_compressed": (280, "<q"),
    "decompressions": (344, "<i"),
    "ledger_swapins": (348, "<q"),
}


def memory_fields(info):
    """The task_vm_info numbers we use, by their names in Apple's header."""
    return {name: struct.unpack_from(kind, info, offset)[0] for name, (offset, kind) in TASK_VM_INFO_FIELDS.items()}


def memory_counts():
    """This process's bytes: graphics memory compressed now, ever decompressed, ever read back from swap. None if unknown.

    macOS compresses a resting model and may then move it to swap. Bringing it back counts as neither a page-in
    nor a disk read of this process; only the kernel's own task numbers show it. Reading them needs no root.
    """
    if sys.platform != "darwin":
        return None
    try:
        system = ctypes.CDLL(None)
        info, words = ctypes.create_string_buffer(4 * TASK_VM_INFO_WORDS), ctypes.c_uint(TASK_VM_INFO_WORDS)
        refused = system.task_info(ctypes.c_uint.in_dll(system, "mach_task_self_"), TASK_VM_INFO, info, ctypes.byref(words))
        if refused or words.value < WORDS_WITH_SWAPINS:  # An older macOS does not count these.
            return None
        now = memory_fields(info)
        return now["ledger_tag_graphics_footprint_compressed"], now["decompressions"] * now["page_size"], now["ledger_swapins"]
    except Exception:
        return None  # A number we cannot read never costs a transcript.


def memory_cost(before, after):
    """How much of the model was pushed out when a decode began, and what came back during it."""
    if before is None or after is None:
        return None
    return {"pushed_out_mb": before[0] >> 20, "decompressed_mb": (after[1] - before[1]) >> 20,
            "swapped_in_mb": (after[2] - before[2]) >> 20}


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


WINDOW_LIMIT = 24


def sample_key(pcm):
    return len(pcm), hashlib.sha256(pcm).digest()


def window_tokens(model, audio):
    result = model.decode(model._log_mel_spectrogram(audio))[0]
    return [token for sentence in result.sentences for token in sentence.tokens]


def ahead(model, mx, np, path, windows):
    start = time.monotonic()
    pcm, frames = read_pcm(path)
    if frames != int(CHUNK_SECONDS * SAMPLE_RATE):
        raise ValueError("Expected one full window")
    audio = mx.array(np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0)
    tokens = window_tokens(model, audio.astype(mx.bfloat16))
    mx.synchronize()
    mx.clear_cache()
    key = sample_key(pcm)
    windows.pop(key, None)
    windows[key] = tokens
    if len(windows) > WINDOW_LIMIT:
        del windows[next(iter(windows))]
    return {"inference_s": time.monotonic() - start}


def generate_planned(model, mx, audio, frames, chunk_callback, alignment=None, pcm=None, windows=None, hits=None):
    """The non-streaming chunk loop of mlx-audio 0.6.3 Model.generate, run over
    chunk_plan windows. Same dtype, mel, decode, offset and (bridged) merges."""
    if alignment is None:
        from mlx_audio.stt.models.nemo import alignment
    if audio.dtype != mx.bfloat16:
        audio = audio.astype(mx.bfloat16)
    tokens = []
    for start, end in chunk_plan(frames):
        chunk_callback(end, frames)
        cached = None
        if windows and end - start == int(CHUNK_SECONDS * SAMPLE_RATE):
            cached = windows.get(sample_key(memoryview(pcm)[2 * start:2 * end]))
        if cached is None:
            window = window_tokens(model, audio[start:end])
        else:
            window = copy.deepcopy(cached)
            hits.append(start)
        offset = start / SAMPLE_RATE
        for token in window:
            token.start += offset
            token.end = token.start + token.duration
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


def decode(model, mx, np, path, alignment=None, deadline=None, windows=None):
    pcm, frames = read_pcm(path)
    audio = mx.array(np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0)
    progress = []
    hits = []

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
        result = generate_planned(model, mx, audio, frames, chunk, alignment, pcm, windows, hits)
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
    if windows is not None:
        value["windows_used"] = len(hits)
        value["windows_missed"] = len(chunk_plan(frames)) - len(hits)
    if not complete:
        # Retain the actual returned hypothesis/times before rejecting it. A
        # coverage failure must not erase data that already crossed the model.
        raise ReturnedDecodeError("PARTIAL" if isinstance(text, str) else "INVALID", value)
    return value


BEAT_SECONDS = 0.5
HOLD_SECONDS = 600


def configure_refresh():
    # Metal reads this once at device construction. Own the setting in this
    # private process so an inherited value cannot enable a second heartbeat.
    key = "MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS"
    os.environ[key] = "0"
    if os.environ.get("VOICELAYER_STT_HOLD_MEMORY") == "0":
        return False
    try:
        version = importlib.metadata.version("mlx-metal")
        release = tuple(map(int, version.split(".")))
        if len(release) == 3 and release >= (0, 32, 4):
            os.environ[key] = "1500"
            return True
    except (importlib.metadata.PackageNotFoundError, OSError, ValueError, AttributeError):
        pass
    return False


class MemoryHold:
    def __init__(self, mx, limit, native_refresh):
        self.mx = mx
        self.native_refresh = native_refresh
        self.limit = limit
        self.previous = None
        self.used()

    def used(self):
        if self.limit is None:
            return
        try:
            if self.previous is None:
                self.previous = self.mx.set_wired_limit(self.limit)
            self.until = time.monotonic() + HOLD_SECONDS
            if not self.native_refresh:
                self.next_beat = time.monotonic() + BEAT_SECONDS
        except Exception:
            self.disable()

    def release(self):
        if self.previous is not None:
            self.mx.set_wired_limit(self.previous)
            self.previous = None

    def disable(self):
        self.limit = None
        with contextlib.suppress(Exception):
            self.release()
        print("Parakeet memory hold unavailable", file=sys.stderr)

    def timeout(self):
        if self.previous is None:
            return None
        if self.limit is None:
            return BEAT_SECONDS
        wake = self.until if self.native_refresh else min(self.next_beat, self.until)
        return max(0, wake - time.monotonic())

    def tick(self):
        if self.limit is None:
            # The hold is disabled but Metal may still owe us a restore.
            with contextlib.suppress(Exception):
                self.release()
            return
        try:
            if time.monotonic() >= self.until:
                # MLX's thread outlives the hold but skips empty residency sets.
                self.release()
            elif not self.native_refresh:
                # MLX 0.32.4 Metal attaches residency sets at command commit.
                # Submit on the decode thread's default GPU stream.
                self.mx.eval(self.mx.array([1]) + 1)
                self.next_beat = time.monotonic() + BEAT_SECONDS
        except Exception:
            self.disable()

    def lines(self, source):
        # TextIOWrapper can read ahead past a newline, hiding queued requests
        # from select. Drain complete commands before waiting for another beat.
        fd = source.fileno()
        pending = b""
        while True:
            if not select.select([fd], [], [], self.timeout())[0]:
                self.tick()
                continue
            data = os.read(fd, 65536)
            if not data:
                if pending:
                    yield pending.decode("utf-8", "surrogateescape")
                return
            *lines, pending = (pending + data).split(b"\n")
            for line in lines:
                yield line.decode("utf-8", "surrogateescape") + "\n"


def start_hold(mx, native_refresh=False):
    if os.environ.get("VOICELAYER_STT_HOLD_MEMORY") == "0":
        return None
    try:
        if int(platform.mac_ver()[0].split(".")[0]) < 15:
            raise RuntimeError("Metal residency requires macOS 15")
        # Allow 64 MiB for heap and allocation rounding, capped at one eighth.
        cap = mx.device_info()["max_recommended_working_set_size"] // 8
        active = mx.get_active_memory()
        if min(cap, active) <= 0:
            raise ValueError("No working set")
        hold = MemoryHold(mx, min(active + (64 << 20), cap), native_refresh)
        return hold if hold.limit is not None else None
    except Exception:
        print("Parakeet memory hold unavailable", file=sys.stderr)
        return None


def serve(model, mx, np, source, output, hold=None):
    if hold is None:
        return serve_commands(model, mx, np, source, output, None)
    try:
        return serve_commands(model, mx, np, hold.lines(source), output, hold)
    finally:
        with contextlib.suppress(Exception):
            hold.release()


def serve_commands(model, mx, np, source, output, hold):
    if type(model).__name__ == "ParakeetTDT":
        from parakeet_decode import apply_decode_bridge
        apply_decode_bridge(model)
    windows = {}
    for line in source:
        request_id = None
        op = None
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
            elif op == "forget":
                windows.clear()
                value = {}
            elif op == "ahead":
                if request.get("first"):
                    windows.clear()
                with contextlib.redirect_stdout(sys.stderr):
                    value = ahead(model, mx, np, request["audio_path"], windows)
            elif op == "preview":
                with contextlib.redirect_stdout(sys.stderr):
                    path = Path(request["audio_path"])
                    pcm, frames = read_pcm(path)
                    known = all(sample_key(memoryview(pcm)[2*a:2*b]) in windows
                                for a, b in chunk_plan(frames)[:-1])
                    value = decode(model, mx, np, path, windows=windows) if known else {}
            elif op == "transcribe":
                budget_ms = request.get("budget_ms")
                if budget_ms is not None and (type(budget_ms) is not int or not 0 < budget_ms <= 8000):
                    raise ValueError("Invalid file transcription budget")
                deadline = None if budget_ms is None else time.monotonic() + budget_ms / 1000
                before = memory_counts()
                with contextlib.redirect_stdout(sys.stderr):
                    path = Path(request["audio_path"]).resolve(strict=True)
                    if windows and not request.get("preserve_windows"):
                        value = decode(model, mx, np, path, deadline=deadline, windows=windows)
                        windows.clear()
                    else:
                        value = decode(model, mx, np, path, deadline=deadline)
                value["memory"] = memory_cost(before, memory_counts())
            elif op == "shutdown":
                output.write(json.dumps({"id": request_id, "ok": True}) + "\n")
                output.flush()
                return 0
            else:
                raise ValueError("Unknown command")
            response = {"id": request_id, "ok": True, **value}
        except BaseException as error:
            windows.clear()
            fatal = isinstance(error, (MemoryError, KeyboardInterrupt, SystemExit))
            # No private audio/transcript/exception message is echoed into logs.
            response = {"id": request_id, "ok": False, "code": type(error).__name__, "fatal": fatal}
            if isinstance(error, ReturnedDecodeError):
                response.update({"status": error.status, "attempt": error.attempt})
        finally:
            if hold is not None and op in ("transcribe", "ahead") and not fatal:
                hold.used()
        if getattr(model, "_decode_fallback", False):
            response["decode_fallback"] = True
            model._decode_fallback = False
        output.write(json.dumps(response, allow_nan=False) + "\n")
        output.flush()
        if fatal:
            return 1
    return 0  # EOF means parent closed the private channel.


# Exact plain v3 config from recognizer-download-manifest.ts.
PARAKEET_CONFIG_SHA256 = "f320f1292511f34ec47f513755fe20fd01dbfc09a925d42730e66059a6e1ef4c"


def prepare_local_imports(model_path):
    import hashlib
    import importlib.util

    if hashlib.sha256((model_path / "config.json").read_bytes()).hexdigest() != PARAKEET_CONFIG_SHA256:
        return False
    from mlx_audio.version import __version__
    if __version__ != "0.6.3":
        return False

    # Both modules import Hub downloads even for local paths. Let them bind
    # forwarding functions, then restore the Hub's own lazy attribute lookup.
    import huggingface_hub as hub
    deferred = {
        "snapshot_download": lambda *a, **kw: hub.snapshot_download(*a, **kw),
        "hf_hub_download": lambda *a, **kw: hub.hf_hub_download(*a, **kw),
    }
    for name, forward in deferred.items():
        vars(hub).setdefault(name, forward)
    try:
        import mlx_audio.stt
        # Use the installed package path and loader without executing its
        # eager family imports. The bridge itself needs Nemo and Parakeet.
        name = "mlx_audio.stt.models"
        if name in sys.modules:
            raise RuntimeError("Models already imported")
        package = importlib.util.module_from_spec(importlib.util.find_spec(name))
        sys.modules[name] = mlx_audio.stt.models = package
        import mlx_audio.stt.models.parakeet
    finally:
        for name, forward in deferred.items():
            if vars(hub).get(name) is forward:
                delattr(hub, name)
    return True


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--parent-pid", required=True, type=int)
    parser.add_argument("--standard-imports", action="store_true", help=argparse.SUPPRESS)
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
        native_refresh = configure_refresh()
        import mlx.core as mx
        import numpy as np
        from parakeet_merge_bridge import apply_parakeet_bridge
        retry = not args.standard_imports
        try:
            if retry:
                retry = prepare_local_imports(model_path)
            apply_parakeet_bridge()
            from mlx_audio.stt.utils import load_model
            # Buffers freed by a decode go back to macOS. MLX otherwise keeps up to
            # 2.6 GiB of them after short takes.
            mx.set_cache_limit(0)
            model = load_model(str(model_path))
            if getattr(getattr(model, "preprocessor_config", None), "sample_rate", None) != 16000:
                raise ValueError("Expected the 16kHz Parakeet model")
            mx.synchronize()
        except Exception:
            if not retry:
                raise
            # Drop even native module state, keeping the PID, pipes and parent.
            os.execv(sys.executable, [sys.executable, *sys.orig_argv[1:], "--standard-imports"])
    return serve(model, mx, np, sys.stdin, sys.stdout, start_hold(mx, native_refresh))


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:
        print("Parakeet startup failed: " + type(error).__name__, file=sys.stderr)
        sys.exit(1)
